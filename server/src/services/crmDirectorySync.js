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
const { AppError } = require('../middleware/errorHandler');

const SOURCE_SYSTEM = 'CRM';
const LIFECYCLE = new Set(['active', 'inactive', 'deleted']);
const MAX_ID = 191;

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
  const [[row]] = await pool.query(
    'SELECT workspace_id FROM workspace_source_links WHERE source_tenant_id = ?', [internalTenantId]);
  return row ? row.workspace_id : null;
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

// Apply one record inside an open transaction. Returns a classification only;
// it never changes verification, principal status, memberships or sessions.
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
    if (incoming < known) {
      return { status: 'stale', lifecycleChanged: false, needsReconcile: false };
    }
    if (incoming === known && existing.lifecycle_status !== rec.lifecycle) {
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
// final, fully validated snapshot. It flags a discrepancy; it never revokes.
async function flagMissing(sourceTenant, syncId) {
  const [rows] = await pool.query(
    `SELECT source_user_id FROM crm_directory_records
      WHERE source_tenant_id = ? AND (last_sync_id IS NULL OR last_sync_id <> ?)`,
    [sourceTenant.id, syncId]);
  for (const row of rows) {
    await pool.execute(
      `UPDATE crm_directory_records
          SET pending_reconciliation = 1, reconciliation_reason = 'source_missing'
        WHERE source_tenant_id = ? AND source_user_id = ?`,
      [sourceTenant.id, row.source_user_id]);
  }
  return rows.length;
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
  const workspaceId = await linkedWorkspaceId(sourceTenant.id);
  const pageHasMore = hasMore === true;
  const isComplete = complete === true && hasMore === false;

  const batch = await beginBatch({
    sourceTenant, batchKey, syncId: sync, complete: isComplete, hasMore: pageHasMore,
  });
  if (batch.existing) return replayResult(batch.existing);

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let stale = 0;
  let rejected = 0;
  let lifecycleChanges = 0;
  let pendingReconciliation = 0;

  try {
    for (const rec of list) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const outcome = await applyRecord(conn, sourceTenant, sync, rec);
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
    }

    // Never reconcile missing records when any record failed or the snapshot is
    // partial/incomplete. Absence from a partial page proves nothing.
    let missing = 0;
    if (isComplete && rejected === 0) {
      missing = await flagMissing(sourceTenant, sync);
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
