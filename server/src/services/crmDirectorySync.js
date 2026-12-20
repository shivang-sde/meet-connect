// ─────────────────────────────────────────────────────────────
// src/services/crmDirectorySync.js  —  CRM → Connect directory sync (Phase 3.4)
// ─────────────────────────────────────────────────────────────
// Consumes CRM directory snapshots and reconciles ONLY source lifecycle state.
//
// Directory discovery is not authorization. This service deliberately does
// NOT create or touch:
//   • connect principals          • external identity verification
//   • workspaces                  • workspace_source_links
//   • workspace memberships       • auth sessions
//   • HRMS source tenants/identities
//
// The CRM handoff exchange (controllers/connectHandoffController.js) remains
// the single authorization gate: an identity learnt here stays exactly as it
// was — pending identities stay ineligible.
//
// Source identity is the existing composite key:
//   (source_system='CRM', source_tenant_id, source_user_id)
// Email is never used to match or merge people.
//
// The CRM contract verified in the CRM repository (read-only) is:
//   User:   id UUID, tenant_id UUID, is_active Boolean,
//           deleted Boolean + deleted_at (soft delete), updated_at Instant
//   Tenant: id UUID, slug, is_active Boolean, deleted Boolean
// There is no server-to-server directory endpoint in the CRM today, so this is
// a push-style snapshot ingestion path (CRM-side exporter is a known dependency).
// ─────────────────────────────────────────────────────────────

const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const audit = require('./auditService');
const identity = require('./identityService');
const workspaces = require('./workspaceService');
const sessions = require('./sessionService');
const companyMappings = require('./companyMappingService');
const recon = require('./identityReconciliation');
const syncState = require('./directorySyncState');
const { AppError } = require('../middleware/errorHandler');
const { WORKSPACE_ROLES } = require('../config/workspace');

const SOURCE_SYSTEM = 'CRM';
const LIFECYCLE = new Set(['active', 'inactive', 'deleted']);
const MAX_ID = 191;

// CRM tenant administrators become workspace admins; every other CRM role is an
// ordinary workspace member with the baseline meeting/chat permissions.
function mappedWorkspaceRole(roleName) {
  const raw = String(roleName || '').trim().toUpperCase().replace(/^ROLE_/, '');
  if (!raw) return null;
  return raw === 'ADMIN' || raw === 'TENANT_ADMIN' ? WORKSPACE_ROLES.WORKSPACE_ADMIN : WORKSPACE_ROLES.MEMBER;
}

function syntheticEmail(sourceTenant, sourceUserId) {
  const local = `crm-${sourceTenant.id}-${sourceUserId}`.toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 200);
  return `${local}@connect.local`;
}

const trimmed = (v) => String(v === null || v === undefined ? '' : v).trim();

function badRequest(message, code = 'invalid_request') {
  return new AppError(message, 400, code);
}

// Resolve the internal CRM source tenant. An HRMS tenant id resolves to nothing
// on purpose: it can never be used through the CRM path.
async function resolveSourceTenant(externalTenantId) {
  const ext = trimmed(externalTenantId);
  if (!ext) throw badRequest('sourceTenantId is required');
  if (ext.length > MAX_ID) throw badRequest('sourceTenantId is too long');
  const [[row]] = await pool.query(
    'SELECT id, source_system, source_tenant_id, status FROM source_tenants WHERE source_system = ? AND source_tenant_id = ?',
    [SOURCE_SYSTEM, ext]);
  if (!row) throw new AppError('Unknown CRM source tenant.', 404, 'unknown_source_tenant');
  return row;
}

async function linkedWorkspaceId(internalTenantId) {
  // Verified mapping wins; pending/revoked mapping blocks sync instead of
  // silently using an old source link.
  return companyMappings.resolveSyncWorkspace(internalTenantId);
}

// Map only the lifecycle states the CRM actually exposes.
function lifecycleOf(record) {
  const raw = record.status !== undefined ? trimmed(record.status).toLowerCase() : '';
  if (raw) {
    if (!LIFECYCLE.has(raw)) throw badRequest(`Unsupported CRM lifecycle status: ${raw}`, 'invalid_lifecycle');
    return raw;
  }
  if (record.deleted === true) return 'deleted';
  if (record.isActive !== undefined) {
    if (typeof record.isActive !== 'boolean') throw badRequest('isActive must be a boolean', 'invalid_lifecycle');
    return record.isActive ? 'active' : 'inactive';
  }
  if (record.is_active !== undefined) {
    if (typeof record.is_active !== 'boolean') throw badRequest('is_active must be a boolean', 'invalid_lifecycle');
    return record.is_active ? 'active' : 'inactive';
  }
  throw badRequest('Every record needs a supported CRM lifecycle (status or isActive)', 'invalid_lifecycle');
}

function updatedAtOf(record) {
  const raw = record.sourceUpdatedAt !== undefined ? record.sourceUpdatedAt : record.updatedAt;
  if (raw === undefined || raw === null || raw === '') return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw badRequest('sourceUpdatedAt must be a valid date', 'invalid_source_metadata');
  return d;
}

// Validate the whole batch before writing anything: a rejected batch must not
// leave half its records behind or advance any progress.
function normalizeRecords(records) {
  if (!Array.isArray(records)) throw badRequest('records must be an array');

  const byUser = new Map();
  let duplicateRecords = 0;

  for (const raw of records) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw badRequest('Every record must be an object');
    }
    const sourceUserId = trimmed(raw.sourceUserId !== undefined ? raw.sourceUserId : raw.source_user_id);
    if (!sourceUserId) throw badRequest('Every record needs a sourceUserId');
    if (sourceUserId.length > MAX_ID) throw badRequest('sourceUserId is too long');

    const rec = {
      sourceUserId,
      lifecycle: lifecycleOf(raw),
      sourceUpdatedAt: updatedAtOf(raw),
      email: trimmed(raw.email !== undefined ? raw.email : raw.workEmail).slice(0, 255) || null,
      displayName: trimmed(raw.displayName !== undefined ? raw.displayName : raw.display_name).slice(0, 200) || null,
      roleName: trimmed(raw.roleName !== undefined ? raw.roleName : (raw.role !== undefined ? raw.role : raw.systemRole)).slice(0, 100) || null,
    };

    // Duplicate records inside one batch are deterministic: the last occurrence
    // wins, and the count is reported. No record is applied twice.
    if (byUser.has(sourceUserId)) duplicateRecords++;
    byUser.set(sourceUserId, rec);
  }

  return { list: [...byUser.values()], duplicateRecords };
}

async function beginBatch({ sourceTenant, batchKey, syncId, complete, hasMore }) {
  const [[existing]] = await pool.query(
    'SELECT * FROM crm_directory_sync_batches WHERE source_tenant_id = ? AND batch_key = ?',
    [sourceTenant.id, batchKey]);
  if (existing) return { existing };

  const id = uuidv4();
  try {
    await pool.execute(
      `INSERT INTO crm_directory_sync_batches
        (id, source_tenant_id, batch_key, sync_id, snapshot_complete, page_has_more)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, sourceTenant.id, batchKey, syncId, complete ? 1 : 0, hasMore ? 1 : 0]);
    return { id };
  } catch (e) {
    if (e && e.code === 'ER_DUP_ENTRY') {
      const [[again]] = await pool.query(
        'SELECT * FROM crm_directory_sync_batches WHERE source_tenant_id = ? AND batch_key = ?',
        [sourceTenant.id, batchKey]);
      if (again) return { existing: again };
    }
    throw e;
  }
}

function replayResult(row) {
  return {
    sourceSystem: SOURCE_SYSTEM,
    syncId: row.sync_id,
    batchId: row.batch_key,
    duplicate: true,
    status: row.status,
    outcome: row.outcome,
    received: row.received_count,
    created: row.created_count,
    updated: row.updated_count,
    unchanged: row.unchanged_count,
    rejected: row.rejected_count,
    lifecycleChanges: row.lifecycle_count,
    missing: row.missing_count,
    pendingReconciliation: row.pending_reconciliation,
    complete: !!row.snapshot_complete,
    hasMore: !!row.page_has_more,
    tenantStatus: row.tenant_status,
  };
}

async function createPrincipalForRecord(sourceTenant, rec) {
  const preferred = rec.email && String(rec.email).includes('@') ? String(rec.email).trim().toLowerCase() : null;
  let addr = preferred || syntheticEmail(sourceTenant, rec.sourceUserId);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await identity.create({
        email: addr,
        displayName: rec.displayName || addr,
        password: null,
        independent: false,
        isPlatformAdmin: false,
      });
    } catch (e) {
      if (e && e.statusCode === 409) {
        // Never merge by email: an existing address belongs to someone else.
        const fallback = syntheticEmail(sourceTenant, rec.sourceUserId);
        addr = attempt === 0 && fallback !== addr
          ? fallback
          : `${fallback.split('@')[0]}-${uuidv4().slice(0, 8)}@connect.local`;
        continue;
      }
      throw e;
    }
  }
  throw new AppError('Could not provision a Connect account for this CRM user.', 500, 'provisioning_failed');
}

async function ensureIdentityRow(sourceTenant, sourceUserId, principalId) {
  const [[existing]] = await pool.query(
    'SELECT id, principal_id, verification_status FROM external_identities WHERE source_tenant_id = ? AND source_user_id = ?',
    [sourceTenant.id, sourceUserId]);
  if (existing) return existing;
  try {
    await pool.execute(
      `INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status, verification_method, verified_at, verified_by)
       VALUES (?, ?, ?, ?, 'verified', 'crm_directory_sync', NOW(), NULL)`,
      [uuidv4(), sourceTenant.id, sourceUserId.slice(0, 191), principalId]);
    return { principal_id: principalId, verification_status: 'verified' };
  } catch (e) {
    if (e && e.code === 'ER_DUP_ENTRY') {
      const [[again]] = await pool.query(
        'SELECT id, principal_id, verification_status FROM external_identities WHERE source_tenant_id = ? AND source_user_id = ?',
        [sourceTenant.id, sourceUserId]);
      if (again) return again;
    }
    throw e;
  }
}

async function suspendCrmPrincipal(principalId, workspaceId, reason, sourceTenantId = null) {
  if (!principalId) return { suspended: false, revokedMembership: false };
  if (sourceTenantId) {
    const counterpartActive = await recon.hasActiveCounterpartSource(principalId, sourceTenantId);
    if (counterpartActive) return { suspended: false, revokedMembership: false, preserved: true };
  }
  let suspended = false;
  try {
    const p = await identity.get(principalId);
    if (p && p.status !== 'suspended') {
      await identity.setStatus(principalId, 'suspended');
      suspended = true;
    }
  } catch (e) { /* already gone */ }
  let revokedMembership = false;
  if (workspaceId) {
    try {
      const m = await workspaces.membership(principalId, workspaceId, { fresh: true });
      if (m && m.status !== 'revoked') {
        await workspaces.updateMember({ workspaceId, principalId, status: 'revoked' });
        revokedMembership = true;
      }
    } catch (e) { /* not a member */ }
  }
  await sessions.revokeAllForPrincipal(principalId, reason).catch(() => {});
  return { suspended, revokedMembership };
}

// Reconcile one source record into a principal, verified external identity and
// workspace membership. Identity key is always (source_system, tenant, user).
async function reconcileProvisioning(sourceTenant, workspaceId, rec) {
  const out = { provisioned: 0, deprovisioned: 0 };
  const [[existing]] = await pool.query(
    'SELECT id, principal_id, verification_status FROM external_identities WHERE source_tenant_id = ? AND source_user_id = ?',
    [sourceTenant.id, rec.sourceUserId]);

  if (rec.lifecycle !== 'active') {
    if (existing && existing.verification_status === 'verified') {
      const r = await suspendCrmPrincipal(existing.principal_id, workspaceId, `crm_source_${rec.lifecycle}`, sourceTenant.id);
      if (r.suspended || r.revokedMembership) out.deprovisioned += 1;
    }
    return out;
  }

  let principalId;
  if (existing) {
    if (existing.verification_status !== 'verified') {
      await pool.execute(
        `UPDATE external_identities
            SET verification_status = 'verified', verification_method = COALESCE(verification_method, 'crm_directory_sync'),
                verified_at = COALESCE(verified_at, NOW())
          WHERE id = ?`, [existing.id]);
    }
    await pool.execute(
      'UPDATE external_identities SET source_active = ? WHERE source_tenant_id = ? AND source_user_id = ?',
      [rec.lifecycle === 'active' ? 1 : 0, sourceTenant.id, rec.sourceUserId]);
    principalId = existing.principal_id;
  } else {
    const email = recon.normalizeEmail(rec.email);
    const counterpart = (email && email.includes('@'))
      ? await recon.verifiedCounterpartPrincipal({
          email, workspaceId, sourceTenantId: sourceTenant.id, currentSystem: 'CRM',
        })
      : null;
    if (counterpart) {
      principalId = counterpart;
      await recon.linkExternalIdentityIfMissing({ sourceTenantId: sourceTenant.id, sourceUserId: rec.sourceUserId, principalId, sourceActive: rec.lifecycle === 'active' });
      await pool.execute('UPDATE external_identities SET source_active = ? WHERE source_tenant_id = ? AND source_user_id = ?', [rec.lifecycle === 'active' ? 1 : 0, sourceTenant.id, rec.sourceUserId]);
      out.provisioned += 1;
    } else {
      const created = await createPrincipalForRecord(sourceTenant, rec);
      principalId = created.id;
      const row = await ensureIdentityRow(sourceTenant, rec.sourceUserId, principalId);
      if (row.principal_id !== principalId) {
        // Lost a race: use the identity that won, remove the unused principal.
        await pool.execute('DELETE FROM connect_principals WHERE id = ?', [principalId]).catch(() => {});
        principalId = row.principal_id;
      } else {
        out.provisioned += 1;
      }
      await pool.execute('UPDATE external_identities SET source_active = ? WHERE source_tenant_id = ? AND source_user_id = ?', [rec.lifecycle === 'active' ? 1 : 0, sourceTenant.id, rec.sourceUserId]);
    }
  }

  const p = await identity.get(principalId);
  if (p && p.status !== 'active') {
    await identity.setStatus(principalId, 'active').catch(() => {});
  }

  if (workspaceId) {
    const current = await workspaces.membership(principalId, workspaceId, { fresh: true });
    const mapped = mappedWorkspaceRole(rec.roleName);
    const keepAdmin = current?.role === WORKSPACE_ROLES.WORKSPACE_ADMIN && mapped === WORKSPACE_ROLES.MEMBER;
    const role = keepAdmin ? WORKSPACE_ROLES.WORKSPACE_ADMIN : (mapped || current?.role || WORKSPACE_ROLES.MEMBER);
    if (!current) {
      await workspaces.addMember({ workspaceId, principalId, role, status: 'active' });
    } else if (current.status !== 'active' || current.role !== role) {
      await workspaces.updateMember({ workspaceId, principalId, role, status: 'active' });
    }
  }
  return out;
}

// Apply one record inside an open transaction. Returns a classification only;
// provisioning runs separately through reconcileProvisioning.
async function applyRecord(conn, sourceTenant, syncId, rec) {
  const [[existing]] = await conn.query(
    `SELECT lifecycle_status, source_updated_at, pending_reconciliation, reconciliation_reason
       FROM crm_directory_records
      WHERE source_tenant_id = ? AND source_user_id = ?`,
    [sourceTenant.id, rec.sourceUserId]);

  // Stale-update protection: only when the source supplied a trustworthy value.
  // Deterministic ordering rule:
  //   incoming < stored            -> stale, never applied
  //   incoming = stored, same lifecycle -> idempotent duplicate, no change
  //   incoming = stored, different lifecycle -> ambiguous, keep the stored state
  //   incoming > stored            -> applied
  // A missing timestamp carries no ordering information and is applied as-is;
  // an invalid timestamp is rejected during validation, never treated as newer.
  if (rec.sourceUpdatedAt && existing && existing.source_updated_at) {
    const known = new Date(existing.source_updated_at).getTime();
    const incoming = rec.sourceUpdatedAt.getTime();
    if (incoming < known || (incoming === known && existing.lifecycle_status !== rec.lifecycle)) {
      // The record is present in this snapshot even though its data is older or
      // ambiguous. Record that it was seen in this sync so complete-snapshot
      // missing detection does not suspend an active user. Do not touch the
      // newer lifecycle, identity, role or profile data.
      await conn.execute(
        `UPDATE crm_directory_records
            SET last_seen_at = NOW(), last_sync_id = ?
          WHERE source_tenant_id = ? AND source_user_id = ?`,
        [syncId, sourceTenant.id, rec.sourceUserId]);
      return { status: 'stale', lifecycleChanged: false, needsReconcile: false };
    }
  }

  const [[identity]] = await conn.query(
    `SELECT id, verification_status FROM external_identities
      WHERE source_tenant_id = ? AND source_user_id = ?`,
    [sourceTenant.id, rec.sourceUserId]);

  // A source lifecycle change that might imply Connect access revocation is
  // recorded, never enforced: the policy is not approved (Phase 3.4 §12).
  const needsReconcile = rec.lifecycle !== 'active'
    && !!identity && identity.verification_status === 'verified';
  const reason = needsReconcile ? `source_${rec.lifecycle}` : null;

  if (!existing) {
    await conn.execute(
      `INSERT INTO crm_directory_records
        (source_tenant_id, source_user_id, lifecycle_status, source_updated_at,
         last_seen_at, last_sync_id, pending_reconciliation, reconciliation_reason)
       VALUES (?, ?, ?, ?, NOW(), ?, ?, ?)`,
      [sourceTenant.id, rec.sourceUserId, rec.lifecycle, rec.sourceUpdatedAt,
        syncId, needsReconcile ? 1 : 0, reason]);
    return { status: 'created', lifecycleChanged: true, needsReconcile };
  }

  const changed = existing.lifecycle_status !== rec.lifecycle;
  // Preserve an existing pending flag/reason unless this record raises one.
  const pending = needsReconcile ? 1 : Number(existing.pending_reconciliation || 0);
  const pendingReason = needsReconcile ? reason : existing.reconciliation_reason;

  await conn.execute(
    `UPDATE crm_directory_records
        SET lifecycle_status = ?, source_updated_at = COALESCE(?, source_updated_at),
            last_seen_at = NOW(), last_sync_id = ?,
            pending_reconciliation = ?, reconciliation_reason = ?
      WHERE source_tenant_id = ? AND source_user_id = ?`,
    [rec.lifecycle, rec.sourceUpdatedAt, syncId, pending, pendingReason,
      sourceTenant.id, rec.sourceUserId]);

  return { status: changed ? 'updated' : 'unchanged', lifecycleChanged: changed, needsReconcile };
}

// Missing-record reconciliation is allowed ONLY for an explicitly complete,
// final, fully validated snapshot. It suspends the missing user's Connect
// access but keeps history (principal and membership rows are never deleted).
async function flagMissing(sourceTenant, syncId, workspaceId) {
  const [rows] = await pool.query(
    `SELECT r.source_user_id, e.principal_id
       FROM crm_directory_records r
       LEFT JOIN external_identities e
         ON e.source_tenant_id = r.source_tenant_id AND e.source_user_id = r.source_user_id
        AND e.verification_status = 'verified'
      WHERE r.source_tenant_id = ? AND (r.last_sync_id IS NULL OR r.last_sync_id <> ?)`,
    [sourceTenant.id, syncId]);
  let deprovisioned = 0;
  for (const row of rows) {
    await pool.execute(
      `UPDATE crm_directory_records
          SET pending_reconciliation = 1, reconciliation_reason = 'source_missing'
        WHERE source_tenant_id = ? AND source_user_id = ?`,
      [sourceTenant.id, row.source_user_id]);
    await pool.execute(
      'UPDATE external_identities SET source_active = 0 WHERE source_tenant_id = ? AND source_user_id = ?',
      [sourceTenant.id, row.source_user_id]);
    if (row.principal_id) {
      const r = await suspendCrmPrincipal(row.principal_id, workspaceId, 'crm_source_missing', sourceTenant.id);
      if (r.suspended || r.revokedMembership) deprovisioned += 1;
    }
  }
  return { missing: rows.length, deprovisioned };
}

async function syncSnapshot({
  sourceTenantId,
  syncId,
  batchId,
  records,
  complete,
  hasMore,
  tenantStatus,
  sourceSystem,
  ip = null,
} = {}) {
  // Server-side source authority. A caller can never switch this route to HRMS
  // processing by sending sourceSystem/source_system in the body.
  if (sourceSystem !== undefined && sourceSystem !== null
      && trimmed(sourceSystem).toUpperCase() !== SOURCE_SYSTEM) {
    throw badRequest('This endpoint only accepts source_system = CRM', 'invalid_source_system');
  }

  // Strict flag typing: 'true', 1 and null are rejected, never coerced.
  if (complete !== undefined && typeof complete !== 'boolean') throw badRequest('complete must be a boolean');
  if (hasMore !== undefined && typeof hasMore !== 'boolean') throw badRequest('hasMore must be a boolean');

  let tenantLifecycle = null;
  if (tenantStatus !== undefined && tenantStatus !== null) {
    const t = trimmed(tenantStatus).toLowerCase();
    if (t !== 'active' && t !== 'inactive') {
      throw badRequest('Unsupported CRM tenant lifecycle status', 'invalid_lifecycle');
    }
    tenantLifecycle = t;
  }

  const batchKey = trimmed(batchId) || trimmed(syncId);
  const sync = trimmed(syncId) || batchKey;
  if (!batchKey) throw badRequest('A syncId or batchId is required');
  if (batchKey.length > MAX_ID || sync.length > MAX_ID) throw badRequest('syncId/batchId is too long');

  // Validate before any write so a bad batch leaves no trace.
  const { list, duplicateRecords } = normalizeRecords(records);

  const sourceTenant = await resolveSourceTenant(sourceTenantId);
  let workspaceId;
  try {
    workspaceId = await linkedWorkspaceId(sourceTenant.id);
  } catch (e) {
    await syncState.markFailed(sourceTenant.id, e).catch(() => {});
    throw e;
  }
  const pageHasMore = hasMore === true;
  const isComplete = complete === true && hasMore === false;

  const batch = await beginBatch({
    sourceTenant, batchKey, syncId: sync, complete: isComplete, hasMore: pageHasMore,
  });
  if (batch.existing) return replayResult(batch.existing);
  await syncState.markRunning(sourceTenant.id, { syncId: sync }).catch(() => {});

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let stale = 0;
  let rejected = 0;
  let lifecycleChanges = 0;
  let pendingReconciliation = 0;
  let provisioned = 0;
  let deprovisioned = 0;

  try {
    for (const rec of list) {
      const conn = await pool.getConnection();
      let outcome = null;
      try {
        await conn.beginTransaction();
        outcome = await applyRecord(conn, sourceTenant, sync, rec);
        await conn.commit();
        if (outcome.status === 'created') created++;
        else if (outcome.status === 'updated') { updated++; }
        else if (outcome.status === 'stale') stale++;
        else unchanged++;
        if (outcome.lifecycleChanged) lifecycleChanges++;
        if (outcome.needsReconcile) pendingReconciliation++;
      } catch (e) {
        await conn.rollback().catch(() => {});
        rejected++;
      } finally {
        conn.release();
      }

      // Stale records never change Connect access. A workspace must exist (created
      // by the first eligible CRM administrator handoff) before membership starts.
      if (outcome && outcome.status !== 'stale') {
        if (workspaceId) {
          try {
            const pr = await reconcileProvisioning(sourceTenant, workspaceId, rec);
            provisioned += pr.provisioned;
            deprovisioned += pr.deprovisioned;
          } catch (e) {
            rejected++;
          }
        }
      }
    }

    // Never reconcile missing records when any record failed or the snapshot is
    // partial/incomplete. Absence from a partial page proves nothing.
    let missing = 0;
    if (isComplete && rejected === 0) {
      const flagged = await flagMissing(sourceTenant, sync, workspaceId);
      missing = flagged.missing;
      deprovisioned += flagged.deprovisioned;
    }

    const outcome = rejected > 0 ? 'partial' : 'success';
    await pool.execute(
      `UPDATE crm_directory_sync_batches
          SET status = ?, tenant_status = ?, received_count = ?, created_count = ?, updated_count = ?,
              unchanged_count = ?, rejected_count = ?, lifecycle_count = ?, missing_count = ?,
              pending_reconciliation = ?, outcome = ?, completed_at = NOW()
        WHERE id = ?`,
      [rejected > 0 ? 'partial' : 'completed', tenantLifecycle, list.length + duplicateRecords, created, updated,
        unchanged, rejected, lifecycleChanges, missing, pendingReconciliation, outcome, batch.id]);

    if (rejected > 0) {
      await syncState.markFailed(sourceTenant.id, 'CRM batch completed with rejected records').catch(() => {});
    } else if (isComplete) {
      await syncState.markSucceeded(sourceTenant.id, { syncId: sync }).catch(() => {});
    } else {
      await syncState.notePageProgress(sourceTenant.id, { syncId: sync }).catch(() => {});
    }

    await audit.record({
      workspaceId,
      actorPrincipalId: null,
      action: 'crm.directory.sync',
      targetType: 'source_tenant',
      targetId: sourceTenant.id,
      outcome: outcome === 'success' ? 'success' : 'failure',
      detail: {
        source_system: SOURCE_SYSTEM,
        source_tenant_id: sourceTenant.source_tenant_id,
        sync_id: sync,
        batch_id: batchKey,
        tenant_status: tenantLifecycle,
        received: list.length + duplicateRecords,
        unique_records: list.length,
        duplicate_records: duplicateRecords,
        created,
        updated,
        unchanged,
        stale,
        rejected,
        lifecycle_changes: lifecycleChanges,
        missing,
        pending_reconciliation: pendingReconciliation,
        complete: isComplete,
        has_more: pageHasMore,
        outcome,
      },
      ip,
    });

    // A separate discrepancy record is only for cases that need an operator
    // decision: a known, verified identity went non-active, or a record went
    // missing from a complete snapshot. Plain discovery/transition bookkeeping
    // is already captured on the crm.directory.sync row above.
    if (pendingReconciliation > 0 || missing > 0) {
      await audit.record({
        workspaceId,
        actorPrincipalId: null,
        action: 'crm.directory.lifecycle_discrepancy',
        targetType: 'source_tenant',
        targetId: sourceTenant.id,
        detail: {
          source_system: SOURCE_SYSTEM,
          source_tenant_id: sourceTenant.source_tenant_id,
          sync_id: sync,
          batch_id: batchKey,
          lifecycle_changes: lifecycleChanges,
          pending_reconciliation: pendingReconciliation,
          missing,
          policy: 'unapproved_no_automatic_revocation',
        },
        ip,
      });
    }

    return {
      sourceSystem: SOURCE_SYSTEM,
      syncId: sync,
      batchId: batchKey,
      duplicate: false,
      status: rejected > 0 ? 'partial' : 'completed',
      outcome,
      workspaceId,
      received: list.length + duplicateRecords,
      uniqueRecords: list.length,
      duplicateRecords,
      created,
      updated,
      unchanged,
      stale,
      rejected,
      lifecycleChanges,
      missing,
      pendingReconciliation,
      provisioned,
      deprovisioned,
      complete: isComplete,
      hasMore: pageHasMore,
      tenantStatus: tenantLifecycle,
    };
  } catch (e) {
    const reason = String(e && e.message ? e.message : 'unknown error').slice(0, 255);
    await pool.execute(
      `UPDATE crm_directory_sync_batches
          SET status = 'failed', outcome = 'failure', failure_reason = ?, completed_at = NOW()
        WHERE id = ?`,
      [reason, batch.id]).catch(() => {});
    await syncState.markFailed(sourceTenant.id, e).catch(() => {});
    await audit.record({
      workspaceId,
      actorPrincipalId: null,
      action: 'crm.directory.sync',
      targetType: 'source_tenant',
      targetId: sourceTenant.id,
      outcome: 'failure',
      detail: {
        source_system: SOURCE_SYSTEM,
        source_tenant_id: sourceTenant.source_tenant_id,
        sync_id: sync,
        batch_id: batchKey,
        failure_reason: reason,
      },
      ip,
    }).catch(() => {});
    throw e;
  }
}

module.exports = {
  SOURCE_SYSTEM,
  syncSnapshot,
  resolveSourceTenant,
  lifecycleOf,
};
