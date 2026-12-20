// ─────────────────────────────────────────────────────────────
// src/services/companyMappingService.js  —  explicit company ↔ tenant mapping
// ─────────────────────────────────────────────────────────────
// A verified company resolves to exactly one Connect workspace. HRMS and CRM
// tenants are linked to that company through an explicit, administrator-
// approved mapping — never by name, domain or email matching.
//
// Rules:
//   • one active mapping per HRMS source tenant
//   • one active mapping per CRM source tenant
//   • one mapping per workspace
//   • a tenant is never silently reassigned
//   • revocation/correction only through this service (audited)
// ─────────────────────────────────────────────────────────────

const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const audit = require('./auditService');
const syncState = require('./directorySyncState');

const METHOD_RE = /^[a-z0-9][a-z0-9_.:-]{0,59}$/;
function normalizeMethod(method = 'admin_verified') {
  const value = String(method ?? '').trim().toLowerCase();
  if (!METHOD_RE.test(value)) {
    throw new AppError('Verification method must be a short code (letters, numbers, dot, colon, dash or underscore).', 400, 'invalid_verification_method');
  }
  return value;
}

const VERIFICATION = Object.freeze({ PENDING: 'pending', VERIFIED: 'verified', REVOKED: 'revoked' });
const STATUS = Object.freeze({ ACTIVE: 'active', SUSPENDED: 'suspended', REVOKED: 'revoked' });

async function get(id) {
  const [[row]] = await pool.query('SELECT * FROM company_mappings WHERE id = ?', [id]);
  return row || null;
}

async function listAll() {
  const [rows] = await pool.query('SELECT * FROM company_mappings ORDER BY created_at DESC');
  return rows;
}

async function getForWorkspace(workspaceId) {
  const [[row]] = await pool.query('SELECT * FROM company_mappings WHERE workspace_id = ?', [workspaceId]);
  return row || null;
}

async function getForSourceTenant(sourceTenantId) {
  const [[row]] = await pool.query(
    'SELECT * FROM company_mappings WHERE hrms_source_tenant_id = ? OR crm_source_tenant_id = ?',
    [sourceTenantId, sourceTenantId]);
  return row || null;
}

// Resolve the verified workspace for a source tenant, or null if no verified
// mapping exists. Used by handoff to avoid creating a second workspace.
async function hasVerifiedCrossSource(workspaceId, hrmsSourceTenantId, crmSourceTenantId) {
  if (!workspaceId || !hrmsSourceTenantId || !crmSourceTenantId) return false;
  const [[row]] = await pool.query(
    `SELECT id FROM company_mappings
      WHERE workspace_id = ? AND hrms_source_tenant_id = ? AND crm_source_tenant_id = ?
        AND verification_status = 'verified' AND status = 'active'`,
    [workspaceId, hrmsSourceTenantId, crmSourceTenantId]);
  return !!row;
}

async function verifiedWorkspaceForSourceTenant(sourceTenantId) {
  const m = await getForSourceTenant(sourceTenantId);
  if (!m) return null;
  if (m.verification_status !== 'verified' || m.status !== 'active') return null;
  return m.workspace_id || null;
}

// Directory sync resolves a source tenant to a workspace only through a
// verified, active mapping. A pending, suspended or revoked mapping never
// falls back to workspace creation or to an old source link. Tenants without
// any mapping keep the legacy Phase 1 source-link behaviour.
async function resolveSyncWorkspace(sourceTenantId) {
  const m = await getForSourceTenant(sourceTenantId);
  if (m) {
    if (m.status === 'active' && m.verification_status === 'verified' && m.workspace_id) {
      return m.workspace_id;
    }
    throw new AppError('The company mapping is not verified. Directory synchronization is blocked until an administrator completes company linking.', 409, 'company_mapping_not_verified');
  }
  const [[link]] = await pool.query(
    'SELECT workspace_id FROM workspace_source_links WHERE source_tenant_id = ?', [sourceTenantId]);
  return link?.workspace_id || null;
}

async function create({ workspaceId = null, hrmsSourceTenantId = null, crmSourceTenantId = null, actorPrincipalId = null, ip = null }) {
  if (!hrmsSourceTenantId && !crmSourceTenantId) {
    throw new AppError('A mapping needs at least one source tenant (HRMS or CRM).', 400);
  }
  if (workspaceId) {
    const [[w]] = await pool.query('SELECT id FROM connect_workspaces WHERE id = ?', [workspaceId]);
    if (!w) throw new AppError('Workspace not found.', 404);
    const existing = await getForWorkspace(workspaceId);
    if (existing) throw new AppError('That workspace already has a company mapping.', 409);
  }
  // Validate source tenants and uniqueness.
  for (const [system, id] of [['HRMS', hrmsSourceTenantId], ['CRM', crmSourceTenantId]]) {
    if (!id) continue;
    const [[t]] = await pool.query('SELECT id, source_system FROM source_tenants WHERE id = ?', [id]);
    if (!t) throw new AppError('Source tenant not found.', 404);
    if (t.source_system !== system) throw new AppError(`Source tenant must be ${system}.`, 400);
    const m = await getForSourceTenant(id);
    if (m) throw new AppError(`That ${system} source tenant is already mapped to another company.`, 409);
  }

  const id = uuidv4();
  await pool.execute(
    `INSERT INTO company_mappings (id, workspace_id, hrms_source_tenant_id, crm_source_tenant_id, verification_status, status, created_by)
     VALUES (?, ?, ?, ?, 'pending', 'active', ?)`,
    [id, workspaceId, hrmsSourceTenantId, crmSourceTenantId, actorPrincipalId]);
  await audit.record({ workspaceId, actorPrincipalId, action: 'company_mapping.created', targetType: 'company_mapping', targetId: id,
    detail: { workspaceId, hrmsSourceTenantId, crmSourceTenantId, status: 'pending', verificationStatus: 'pending' }, ip });
  return get(id);
}

// Ensure both linked source tenants point at the mapped workspace so the
// directory sync/reconcile services can resolve the workspace. Only called for
// verified/active mappings.
async function ensureLinksForMapping(m, conn = null) {
  if (!m || !m.workspace_id || m.status !== 'active' || m.verification_status !== 'verified') return;
  const db = conn || pool;
  for (const tid of [m.hrms_source_tenant_id, m.crm_source_tenant_id]) {
    if (!tid) continue;
    await db.query(
      'INSERT IGNORE INTO workspace_source_links (id, workspace_id, source_tenant_id, linked_by) VALUES (?, ?, ?, ?)',
      [uuidv4(), m.workspace_id, tid, null]);
  }
}

// Start an immediate best-effort run after a mapping change or an admin retry.
// The durable pending row written in the mapping transaction is the source of
// truth: a crash, restart or failed network call leaves work for the existing
// schedulers and the admin retry endpoint. This function never blocks the API
// response and never hides a failure (it records per-tenant status).
async function triggerDirectorySync(m, { systems = ['HRMS', 'CRM'] } = {}) {
  if (!m || m.status !== 'active' || m.verification_status !== 'verified') return { skipped: 'not_verified' };
  if (process.env.NODE_ENV === 'test') return { skipped: 'test_environment' };
  const tasks = [];
  if (systems.includes('HRMS') && m.hrms_source_tenant_id) {
    tasks.push((async () => {
      try {
        const [[t]] = await pool.query(
          "SELECT source_tenant_id FROM source_tenants WHERE id = ? AND source_system = 'HRMS'", [m.hrms_source_tenant_id]);
        if (t?.source_tenant_id) await require('./hrmsDirectorySync').triggerForTenant(t.source_tenant_id);
      } catch (e) {
        await syncState.markFailed(m.hrms_source_tenant_id, e).catch(() => {});
      }
    })());
  }
  if (systems.includes('CRM') && m.crm_source_tenant_id) {
    tasks.push((async () => {
      try {
        const result = await require('./crmDirectoryExport').runCrmExport('mapping');
        if (!result || result.status !== 'completed') {
          await syncState.markFailed(m.crm_source_tenant_id, result?.error || 'CRM directory export failed').catch(() => {});
        } else {
          await syncState.markSucceeded(m.crm_source_tenant_id, { syncId: result.snapshotId }).catch(() => {});
        }
      } catch (e) {
        await syncState.markFailed(m.crm_source_tenant_id, e).catch(() => {});
      }
    })());
  }
  await Promise.allSettled(tasks);
  return { triggered: tasks.length };
}

async function verify({ mappingId, actorPrincipalId = null, method = 'admin_verified', ip = null }) {
  const m = await get(mappingId);
  if (!m) throw new AppError('Company mapping not found.', 404);
  if (!m.workspace_id) throw new AppError('Link a workspace before verifying the mapping.', 400, 'WORKSPACE_REQUIRED');
  const normalized = normalizeMethod(method);
  if (m.status !== 'active') throw new AppError('Cannot verify a non-active mapping.', 400);
  if (m.verification_status === 'verified') return m;
  if (m.verification_status !== 'pending') throw new AppError('Only a pending mapping can be verified.', 409, 'MAPPING_STATE_CONFLICT');
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [r] = await conn.execute(
      `UPDATE company_mappings
          SET verification_status = 'verified', verification_method = ?, verified_at = NOW(), verified_by = ?
        WHERE id = ? AND status = 'active' AND verification_status = 'pending'`,
      [normalized, actorPrincipalId, mappingId]);
    if (!r.affectedRows) {
      await conn.rollback();
      const again = await get(mappingId);
      if (again?.status === 'active' && again.verification_status === 'verified') return again;
      throw new AppError('The mapping changed while it was being verified. Reload and try again.', 409, 'MAPPING_STATE_CONFLICT');
    }
    await audit.record({ workspaceId: m.workspace_id, actorPrincipalId, action: 'company_mapping.verified', targetType: 'company_mapping', targetId: mappingId, ip, conn,
      detail: { workspaceId: m.workspace_id, hrmsSourceTenantId: m.hrms_source_tenant_id, crmSourceTenantId: m.crm_source_tenant_id,
        verificationMethod: normalized, previousVerificationStatus: 'pending', verificationStatus: 'verified', status: 'active' } });
    await ensureLinksForMapping({ ...m, verification_status: 'verified', status: 'active' }, conn);
    await syncState.requestForTenants([m.hrms_source_tenant_id, m.crm_source_tenant_id], { requestedBy: actorPrincipalId, conn });
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally { conn.release(); }
  const updated = await get(mappingId);
  triggerDirectorySync(updated).catch(() => {});
  return updated;
}

async function revoke({ mappingId, actorPrincipalId = null, ip = null }) {
  const m = await get(mappingId);
  if (!m) throw new AppError('Company mapping not found.', 404);
  if (m.status === 'revoked' && m.verification_status === 'revoked') return m;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute(
      `UPDATE company_mappings SET verification_status = 'revoked', status = 'revoked' WHERE id = ?`, [mappingId]);
    await audit.record({ workspaceId: m.workspace_id, actorPrincipalId, action: 'company_mapping.revoked', targetType: 'company_mapping', targetId: mappingId, ip, conn,
      detail: { workspaceId: m.workspace_id, hrmsSourceTenantId: m.hrms_source_tenant_id, crmSourceTenantId: m.crm_source_tenant_id,
        previousStatus: m.status, previousVerificationStatus: m.verification_status, verificationMethod: m.verification_method || null,
        verificationStatus: 'revoked', status: 'revoked' } });
    await syncState.markBlockedForTenants([m.hrms_source_tenant_id, m.crm_source_tenant_id], 'Company mapping revoked', { conn });
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally { conn.release(); }
  return get(mappingId);
}

function assertEditable(m) {
  if (m.status !== 'active' || m.verification_status !== 'pending') {
    throw new AppError('A verified or revoked mapping cannot be edited directly. Use the explicit correction workflow.', 409, 'MAPPING_NOT_EDITABLE');
  }
}

async function linkWorkspace({ mappingId, workspaceId, actorPrincipalId = null, ip = null }) {
  const m = await get(mappingId);
  if (!m) throw new AppError('Company mapping not found.', 404);
  assertEditable(m);
  if (!workspaceId) throw new AppError('A workspace id is required.', 400);
  const [[w]] = await pool.query('SELECT id FROM connect_workspaces WHERE id = ?', [workspaceId]);
  if (!w) throw new AppError('Workspace not found.', 404);
  const existing = await getForWorkspace(workspaceId);
  if (existing && existing.id !== mappingId) throw new AppError('That workspace already has a company mapping.', 409);
  if (m.workspace_id === workspaceId) return m;
  await pool.execute('UPDATE company_mappings SET workspace_id = ? WHERE id = ?', [workspaceId, mappingId]);
  await audit.record({ workspaceId, actorPrincipalId, action: 'company_mapping.workspace_linked', targetType: 'company_mapping', targetId: mappingId, ip,
    detail: { previousWorkspaceId: m.workspace_id || null, workspaceId, hrmsSourceTenantId: m.hrms_source_tenant_id, crmSourceTenantId: m.crm_source_tenant_id } });
  return get(mappingId);
}

async function linkSourceTenant({ mappingId, system, sourceTenantId, actorPrincipalId = null, ip = null }) {
  const m = await get(mappingId);
  if (!m) throw new AppError('Company mapping not found.', 404);
  assertEditable(m);
  const sys = String(system || '').toUpperCase();
  if (sys !== 'HRMS' && sys !== 'CRM') throw new AppError('Source system must be HRMS or CRM.', 400);
  if (!sourceTenantId) throw new AppError('A source tenant id is required.', 400);
  const [[t]] = await pool.query('SELECT id, source_system FROM source_tenants WHERE id = ?', [sourceTenantId]);
  if (!t) throw new AppError('Source tenant not found.', 404);
  if (t.source_system !== sys) throw new AppError(`Source tenant must be ${sys}.`, 400);
  const other = await getForSourceTenant(sourceTenantId);
  if (other && other.id !== mappingId) throw new AppError('That source tenant is already mapped to another company.', 409);
  const col = sys === 'HRMS' ? 'hrms_source_tenant_id' : 'crm_source_tenant_id';
  const previous = m[col] || null;
  if (previous === sourceTenantId) return m;
  await pool.execute(`UPDATE company_mappings SET ${col} = ? WHERE id = ?`, [sourceTenantId, mappingId]);
  await audit.record({ workspaceId: m.workspace_id, actorPrincipalId, action: 'company_mapping.source_linked', targetType: 'company_mapping', targetId: mappingId, ip,
    detail: { system: sys, sourceTenantId, previousSourceTenantId: previous, workspaceId: m.workspace_id || null } });
  return get(mappingId);
}

// Explicit platform-admin correction workflow. A verified or revoked mapping
// cannot be edited through the normal link routes; this endpoint requires a
// reason, validates uniqueness, removes stale links for replaced tenants,
// resets the mapping to pending and records the complete before/after state.
// The mapping must be verified again before it can be used.
async function correct({ mappingId, reason, workspaceId, hrmsSourceTenantId, crmSourceTenantId, actorPrincipalId = null, ip = null }) {
  const m = await get(mappingId);
  if (!m) throw new AppError('Company mapping not found.', 404);
  const why = String(reason || '').trim();
  if (why.length < 5 || why.length > 500) throw new AppError('A correction reason of 5 to 500 characters is required.', 400, 'CORRECTION_REASON_REQUIRED');
  const normalizeId = (v) => (v === undefined ? undefined : (v === null || String(v).trim() === '' ? null : String(v).trim()));
  const targetWorkspace = workspaceId === undefined ? m.workspace_id : normalizeId(workspaceId);
  const targetHrms = hrmsSourceTenantId === undefined ? m.hrms_source_tenant_id : normalizeId(hrmsSourceTenantId);
  const targetCrm = crmSourceTenantId === undefined ? m.crm_source_tenant_id : normalizeId(crmSourceTenantId);
  if (!targetWorkspace) throw new AppError('A workspace id is required for the corrected mapping.', 400, 'WORKSPACE_REQUIRED');
  if (!targetHrms && !targetCrm) throw new AppError('A mapping needs at least one source tenant (HRMS or CRM).', 400);
  const [[w]] = await pool.query('SELECT id FROM connect_workspaces WHERE id = ?', [targetWorkspace]);
  if (!w) throw new AppError('Workspace not found.', 404);
  const sameWorkspace = await getForWorkspace(targetWorkspace);
  if (sameWorkspace && sameWorkspace.id !== mappingId) throw new AppError('That workspace already has a company mapping.', 409);
  for (const [system, id] of [['HRMS', targetHrms], ['CRM', targetCrm]]) {
    if (!id) continue;
    const [[t]] = await pool.query('SELECT id, source_system FROM source_tenants WHERE id = ?', [id]);
    if (!t) throw new AppError('Source tenant not found.', 404);
    if (t.source_system !== system) throw new AppError(`Source tenant must be ${system}.`, 400);
    const other = await getForSourceTenant(id);
    if (other && other.id !== mappingId) throw new AppError(`That ${system} source tenant is already mapped to another company.`, 409);
  }
  const oldTenants = [m.hrms_source_tenant_id, m.crm_source_tenant_id].filter(Boolean);
  const newSet = new Set([targetHrms, targetCrm].filter(Boolean));
  const unlink = oldTenants.filter((id) => !newSet.has(id) || (m.workspace_id && m.workspace_id !== targetWorkspace));
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    if (m.workspace_id && unlink.length) {
      await conn.query('DELETE FROM workspace_source_links WHERE workspace_id = ? AND source_tenant_id IN (?)', [m.workspace_id, unlink]);
    }
    await conn.execute(
      `UPDATE company_mappings
          SET workspace_id = ?, hrms_source_tenant_id = ?, crm_source_tenant_id = ?,
              verification_status = 'pending', verification_method = NULL, verified_at = NULL, verified_by = NULL,
              status = 'active'
        WHERE id = ?`,
      [targetWorkspace, targetHrms, targetCrm, mappingId]);
    await audit.record({ workspaceId: targetWorkspace, actorPrincipalId, action: 'company_mapping.corrected', targetType: 'company_mapping', targetId: mappingId, ip, conn,
      detail: { reason: why, before: { workspaceId: m.workspace_id, hrmsSourceTenantId: m.hrms_source_tenant_id, crmSourceTenantId: m.crm_source_tenant_id,
        verificationStatus: m.verification_status, status: m.status, verificationMethod: m.verification_method || null },
      after: { workspaceId: targetWorkspace, hrmsSourceTenantId: targetHrms, crmSourceTenantId: targetCrm, verificationStatus: 'pending', status: 'active' } } });
    await syncState.markBlockedForTenants([...oldTenants, ...newSet], 'Company mapping corrected; verification required', { conn });
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally { conn.release(); }
  return get(mappingId);
}

async function syncStatusForMapping(mappingId) {
  const m = await get(mappingId);
  if (!m) return null;
  const ids = [m.hrms_source_tenant_id, m.crm_source_tenant_id].filter(Boolean);
  const rows = await syncState.listForTenants(ids);
  return {
    mapping: {
      id: m.id, workspaceId: m.workspace_id, status: m.status, verificationStatus: m.verification_status,
      verificationMethod: m.verification_method || null, verifiedAt: m.verified_at || null, verifiedBy: m.verified_by || null,
      hrmsSourceTenantId: m.hrms_source_tenant_id, crmSourceTenantId: m.crm_source_tenant_id,
    },
    sources: ids.map((id) => {
      const r = rows.get(id) || {};
      return {
        sourceTenantId: id, sourceSystem: r.source_system || null, externalTenantId: r.external_tenant_id || null,
        sourceTenantStatus: r.source_tenant_status || null, status: r.status || 'pending',
        requestedAt: r.requested_at || null, requestedBy: r.requested_by || null,
        lastAttemptAt: r.last_attempt_at || null, lastAttemptOutcome: r.last_attempt_outcome || null,
        lastSuccessAt: r.last_success_at || null, lastError: r.last_error || null,
        lastSyncId: r.last_sync_id || null, retryCount: Number(r.retry_count || 0), updatedAt: r.updated_at || null,
      };
    }),
  };
}

async function retrySync({ mappingId, sourceSystem = null, actorPrincipalId = null, ip = null }) {
  const m = await get(mappingId);
  if (!m) throw new AppError('Company mapping not found.', 404);
  if (m.status !== 'active' || m.verification_status !== 'verified' || !m.workspace_id) {
    throw new AppError('Directory sync can run only for a verified, active company mapping.', 409, 'company_mapping_not_verified');
  }
  const requested = sourceSystem ? String(sourceSystem).toUpperCase() : null;
  if (requested && requested !== 'HRMS' && requested !== 'CRM') throw new AppError('Source system must be HRMS or CRM.', 400);
  const ids = requested === 'HRMS' ? [m.hrms_source_tenant_id].filter(Boolean)
    : requested === 'CRM' ? [m.crm_source_tenant_id].filter(Boolean)
      : [m.hrms_source_tenant_id, m.crm_source_tenant_id].filter(Boolean);
  if (!ids.length) throw new AppError('That source is not linked to this mapping.', 400);
  await syncState.requestForTenants(ids, { requestedBy: actorPrincipalId });
  await audit.record({ workspaceId: m.workspace_id, actorPrincipalId, action: 'company_mapping.sync_requested', targetType: 'company_mapping', targetId: mappingId, ip,
    detail: { sourceSystem: requested || 'ALL', sourceTenantIds: ids, retry: true } });
  triggerDirectorySync(m, { systems: requested ? [requested] : ['HRMS', 'CRM'] }).catch(() => {});
  return syncStatusForMapping(mappingId);
}

module.exports = {
  VERIFICATION, STATUS,
  get, listAll, getForWorkspace, getForSourceTenant, verifiedWorkspaceForSourceTenant, resolveSyncWorkspace,
  hasVerifiedCrossSource,
  create, verify, revoke, linkWorkspace, linkSourceTenant, correct, syncStatusForMapping, retrySync,
  triggerDirectorySync, ensureLinksForMapping,
};
