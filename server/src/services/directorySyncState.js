// ─────────────────────────────────────────────────────────────
// src/services/directorySyncState.js — durable per-source-tenant sync status
// ─────────────────────────────────────────────────────────────
// One row per source tenant. A mapping verification writes a pending row for
// each linked source in the same transaction before any network call, so a
// crash or failed request can never lose the sync request. The existing
// schedulers retry pending/failed rows and an administrator can retry through
// the mapping API. The row records last attempt, last success, last error and
// retry count independently for HRMS and CRM.
// ─────────────────────────────────────────────────────────────

const { pool } = require('../config/db');

const MAX_ERROR = 500;

async function upsertRequest(sourceTenantId, { requestedBy = null, conn = null } = {}) {
  const db = conn || pool;
  await db.execute(
    `INSERT INTO directory_sync_state
       (source_tenant_id, source_system, status, requested_at, requested_by)
     SELECT id, source_system, 'pending', NOW(), ?
       FROM source_tenants WHERE id = ?
     ON DUPLICATE KEY UPDATE
       status = IF(directory_sync_state.status = 'running', 'running', 'pending'),
       requested_at = NOW(),
       requested_by = VALUES(requested_by)`,
    [requestedBy, sourceTenantId],
  );
}

async function requestForTenants(sourceTenantIds, { requestedBy = null, conn = null } = {}) {
  for (const id of [...new Set((sourceTenantIds || []).filter(Boolean))]) {
    await upsertRequest(id, { requestedBy, conn });
  }
}

async function markRunning(sourceTenantId, { syncId = null } = {}) {
  await pool.execute(
    `INSERT INTO directory_sync_state
       (source_tenant_id, source_system, status, last_attempt_at, last_attempt_outcome, last_error)
     SELECT id, source_system, 'running', NOW(), 'running', NULL
       FROM source_tenants WHERE id = ?
     ON DUPLICATE KEY UPDATE
       status = 'running', last_attempt_at = NOW(), last_attempt_outcome = 'running',
       last_error = NULL, last_sync_id = COALESCE(?, last_sync_id)`,
    [sourceTenantId, syncId],
  );
}

async function notePageProgress(sourceTenantId, { syncId = null } = {}) {
  await pool.execute(
    `INSERT INTO directory_sync_state
       (source_tenant_id, source_system, status, last_attempt_at, last_attempt_outcome, last_error, last_sync_id)
     SELECT id, source_system, 'running', NOW(), 'in_progress', NULL, ?
       FROM source_tenants WHERE id = ?
     ON DUPLICATE KEY UPDATE
       status = 'running', last_attempt_at = NOW(), last_attempt_outcome = 'in_progress',
       last_error = NULL, last_sync_id = COALESCE(?, last_sync_id)`,
    [syncId, sourceTenantId, syncId],
  );
}

async function markSucceeded(sourceTenantId, { syncId = null } = {}) {
  await pool.execute(
    `INSERT INTO directory_sync_state
       (source_tenant_id, source_system, status, last_attempt_at, last_attempt_outcome,
        last_success_at, last_error, last_sync_id, retry_count, requested_at)
     SELECT id, source_system, 'succeeded', NOW(), 'success', NOW(), NULL, ?, 0, NULL
       FROM source_tenants WHERE id = ?
     ON DUPLICATE KEY UPDATE
       status = 'succeeded', last_attempt_at = NOW(), last_attempt_outcome = 'success',
       last_success_at = NOW(), last_error = NULL,
       last_sync_id = COALESCE(?, last_sync_id), retry_count = 0, requested_at = NULL`,
    [syncId, sourceTenantId, syncId],
  );
}

async function markFailed(sourceTenantId, error) {
  const message = String(error && error.message ? error.message : (error || 'Synchronization failed')).slice(0, MAX_ERROR);
  await pool.execute(
    `INSERT INTO directory_sync_state
       (source_tenant_id, source_system, status, last_attempt_at, last_attempt_outcome, last_error, retry_count)
     SELECT id, source_system, 'failed', NOW(), 'failure', ?, 1
       FROM source_tenants WHERE id = ?
     ON DUPLICATE KEY UPDATE
       status = 'failed', last_attempt_at = NOW(), last_attempt_outcome = 'failure',
       last_error = ?, retry_count = retry_count + 1`,
    [message, sourceTenantId, message],
  );
}

async function markBlocked(sourceTenantId, reason) {
  const message = String(reason || 'Company mapping is not verified.').slice(0, MAX_ERROR);
  await pool.execute(
    `INSERT INTO directory_sync_state
       (source_tenant_id, source_system, status, requested_at, last_error)
     SELECT id, source_system, 'blocked', NULL, ?
       FROM source_tenants WHERE id = ?
     ON DUPLICATE KEY UPDATE
       status = 'blocked', requested_at = NULL, last_error = ?`,
    [message, sourceTenantId, message],
  );
}

async function markBlockedForTenants(sourceTenantIds, reason, { conn = null } = {}) {
  const db = conn || pool;
  const message = String(reason || 'Company mapping is not verified.').slice(0, MAX_ERROR);
  for (const id of [...new Set((sourceTenantIds || []).filter(Boolean))]) {
    await db.execute(
      `INSERT INTO directory_sync_state
         (source_tenant_id, source_system, status, requested_at, last_error)
       SELECT id, source_system, 'blocked', NULL, ?
         FROM source_tenants WHERE id = ?
       ON DUPLICATE KEY UPDATE
         status = 'blocked', requested_at = NULL, last_error = ?`,
      [message, id, message],
    );
  }
}

async function listForTenants(sourceTenantIds) {
  const ids = [...new Set((sourceTenantIds || []).filter(Boolean))];
  if (!ids.length) return new Map();
  const [rows] = await pool.query(
    `SELECT t.id AS source_tenant_id, t.source_system, t.source_tenant_id AS external_tenant_id,
            t.status AS source_tenant_status,
            COALESCE(s.status, 'pending') AS status,
            s.requested_at, s.requested_by, s.last_attempt_at, s.last_attempt_outcome,
            s.last_success_at, s.last_error, s.last_sync_id, COALESCE(s.retry_count, 0) AS retry_count,
            s.updated_at
       FROM source_tenants t
       LEFT JOIN directory_sync_state s ON s.source_tenant_id = t.id
      WHERE t.id IN (?)`,
    [ids],
  );
  return new Map(rows.map((r) => [r.source_tenant_id, r]));
}

async function tenantRowId(sourceSystem, externalTenantId) {
  const [[row]] = await pool.query(
    'SELECT id FROM source_tenants WHERE source_system = ? AND source_tenant_id = ?',
    [sourceSystem, String(externalTenantId || '')],
  );
  return row?.id || null;
}

module.exports = {
  upsertRequest,
  requestForTenants,
  markRunning,
  notePageProgress,
  markSucceeded,
  markFailed,
  markBlocked,
  markBlockedForTenants,
  listForTenants,
  tenantRowId,
};
