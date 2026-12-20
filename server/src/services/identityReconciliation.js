const { pool } = require('../config/db');
const companyMappings = require('./companyMappingService');

const locks = new Map();

async function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  let resolveLock;
  const next = new Promise((r) => { resolveLock = r; });
  locks.set(key, next);
  try {
    await prev;
    return await fn();
  } finally {
    resolveLock();
    if (locks.get(key) === next) locks.delete(key);
  }
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

async function verifiedCounterpartPrincipal({ email, workspaceId, sourceTenantId, currentSystem }) {
  const addr = normalizeEmail(email);
  if (!addr || !addr.includes('@')) return null;
  const mapping = await companyMappings.getForSourceTenant(sourceTenantId);
  if (!mapping || mapping.status !== 'active' || mapping.verification_status !== 'verified') return null;
  if (mapping.workspace_id !== workspaceId) return null;
  const counterpartId = currentSystem === 'HRMS'
    ? mapping.crm_source_tenant_id
    : mapping.hrms_source_tenant_id;
  if (!counterpartId) return null;
  const [[row]] = await pool.query(
    `SELECT p.id FROM connect_principals p
       JOIN external_identities e ON e.principal_id = p.id
      WHERE p.email = ? AND e.source_tenant_id = ? AND e.verification_status = 'verified'`,
    [addr, counterpartId]);
  return row?.id || null;
}

async function hasActiveCounterpartSource(principalId, currentSourceTenantId) {
  if (!principalId || !currentSourceTenantId) return false;
  const mapping = await companyMappings.getForSourceTenant(currentSourceTenantId);
  if (!mapping || mapping.status !== 'active' || mapping.verification_status !== 'verified') return false;
  const counterpartIds = [mapping.hrms_source_tenant_id, mapping.crm_source_tenant_id]
    .filter((id) => id && id !== currentSourceTenantId);
  if (!counterpartIds.length) return false;
  const [rows] = await pool.query(
    `SELECT 1 FROM external_identities
      WHERE principal_id = ? AND verification_status = 'verified' AND source_active = 1
        AND source_tenant_id IN (?)`,
    [principalId, counterpartIds]);
  return rows.length > 0;
}

async function linkExternalIdentityIfMissing({ sourceTenantId, sourceUserId, principalId, sourceActive = 1 }) {
  const sid = String(sourceUserId || '').trim().slice(0, 191);
  const [[existing]] = await pool.query(
    'SELECT id, principal_id FROM external_identities WHERE source_tenant_id = ? AND source_user_id = ?',
    [sourceTenantId, sid]);
  if (existing) return existing;
  try {
    await pool.execute(
      `INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status, source_active, verification_method, verified_at, verified_by)
       VALUES (?, ?, ?, ?, 'verified', ?, 'directory_sync', NOW(), NULL)`,
      [require('uuid').v4(), sourceTenantId, sid, principalId, sourceActive ? 1 : 0]);
  } catch (e) {
    if (e && e.code !== 'ER_DUP_ENTRY') throw e;
  }
  const [[again]] = await pool.query(
    'SELECT id, principal_id FROM external_identities WHERE source_tenant_id = ? AND source_user_id = ?',
    [sourceTenantId, sid]);
  return again || null;
}

module.exports = {
  normalizeEmail,
  withLock,
  verifiedCounterpartPrincipal,
  hasActiveCounterpartSource,
  linkExternalIdentityIfMissing,
};