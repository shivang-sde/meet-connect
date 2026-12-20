// ─────────────────────────────────────────────────────────────
// src/services/identityService.js  —  Connect-owned principals (Phase 1)
// ─────────────────────────────────────────────────────────────
// A principal is Connect's own account. It is NOT an HRMS user and NOT a CRM
// user, and carrying over a legacy users.id is a compatibility detail only:
// it proves no identity and grants no access.
//
// Rules enforced here:
//   • one email address maps to at most one principal — an address is never
//     used to merge two people or to attach someone to an existing account;
//   • an external identity is unverified unless an admin explicitly verifies it;
//   • an identity mapping never creates a membership (workspaceService does that,
//     as a separate audited operation);
//   • passwords are Connect-owned, bcrypt-hashed, and never logged or returned.
// ─────────────────────────────────────────────────────────────

const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const { PRINCIPAL_STATUS } = require('../config/workspace');

const BCRYPT_ROUNDS = 12;
const MIN_PASSWORD = 10;

const normEmail = (email) => String(email || '').trim().toLowerCase();

function assertPassword(password) {
  const p = String(password || '');
  if (p.length < MIN_PASSWORD) throw new AppError(`Use at least ${MIN_PASSWORD} characters`, 400);
  if (p.length > 200) throw new AppError('That password is too long', 400);
}

async function get(principalId, conn = pool) {
  if (!principalId) return null;
  const [[p]] = await conn.query(
    'SELECT id, email, display_name, status, is_independent, is_platform_admin, password_hash, password_set_at FROM connect_principals WHERE id = ?',
    [principalId]);
  return p || null;
}

async function emailTaken(email, exceptId = null) {
  const [[row]] = await pool.query(
    'SELECT id FROM connect_principals WHERE email = ? AND (? IS NULL OR id <> ?) LIMIT 1',
    [normEmail(email), exceptId, exceptId]);
  return !!row;
}

// `conn` lets provisioning create a principal inside its own transaction; the
// duplicate check and the read-back then use that same connection, so they see
// the row before it is committed (and disappear with it if it rolls back).
async function create({ email, displayName = '', password = null, independent = true, isPlatformAdmin = false, uniqueEmail = true }, conn = pool) {
  const addr = normEmail(email);
  if (!addr || !addr.includes('@')) throw new AppError('A valid email address is needed', 400);
  if (uniqueEmail) {
    const [[dup]] = await conn.query('SELECT id FROM connect_principals WHERE email = ? LIMIT 1', [addr]);
    if (dup) throw new AppError('That email address is already used by another Connect account', 409);
  }
  let hash = null;
  if (independent) {
    assertPassword(password);
    hash = await bcrypt.hash(String(password), BCRYPT_ROUNDS);
  }
  const id = uuidv4();
  try {
    await conn.execute(
      `INSERT INTO connect_principals (id, email, display_name, status, is_independent, is_platform_admin, password_hash, password_set_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?)`,
      [id, addr, String(displayName || '').slice(0, 200), independent ? 1 : 0, isPlatformAdmin ? 1 : 0, hash, hash ? new Date() : null]);
  } catch (e) {
    // Two concurrent first launches can pass the lookup above together.
    if (e && e.code === 'ER_DUP_ENTRY') {
      throw new AppError('That email address is already used by another Connect account', 409);
    }
    throw e;
  }
  return get(id, conn);
}

async function setPassword(principalId, password) {
  assertPassword(password);
  const hash = await bcrypt.hash(String(password), BCRYPT_ROUNDS);
  await pool.execute('UPDATE connect_principals SET password_hash = ?, password_set_at = NOW(), is_independent = 1 WHERE id = ?', [hash, principalId]);
}

async function verifyPassword(principalId, password) {
  const [[p]] = await pool.query('SELECT password_hash FROM connect_principals WHERE id = ?', [principalId]);
  if (!p?.password_hash) return false;
  return bcrypt.compare(String(password || ''), p.password_hash);
}

async function setStatus(principalId, status) {
  if (!Object.values(PRINCIPAL_STATUS).includes(status)) throw new AppError('Unknown account status', 400);
  const [r] = await pool.execute('UPDATE connect_principals SET status = ? WHERE id = ?', [status, principalId]);
  if (!r.affectedRows) throw new AppError('Account not found', 404);
  return get(principalId);
}

async function setPlatformAdmin(principalId, on) {
  await pool.execute('UPDATE connect_principals SET is_platform_admin = ? WHERE id = ?', [on ? 1 : 0, principalId]);
  return get(principalId);
}

// ── external identities ──
async function linkExternal({ principalId, sourceTenantId, sourceUserId, verificationMethod = 'admin_link', verifiedBy = null, verified = false }) {
  const sid = String(sourceUserId || '').trim();
  if (!sid) throw new AppError('A source user id is needed', 400);
  const [[tenant]] = await pool.query('SELECT id, source_system FROM source_tenants WHERE id = ?', [sourceTenantId]);
  if (!tenant) throw new AppError('That source tenant is not registered', 404);
  const [[clash]] = await pool.query(
    'SELECT id, principal_id FROM external_identities WHERE source_tenant_id = ? AND source_user_id = ?', [sourceTenantId, sid]);
  if (clash) {
    throw new AppError(clash.principal_id === principalId
      ? 'That source account is already linked to this Connect account'
      : 'That source account is already linked to a different Connect account', 409);
  }
  const [[dup]] = await pool.query(
    'SELECT id FROM external_identities WHERE source_tenant_id = ? AND principal_id = ?', [sourceTenantId, principalId]);
  if (dup) throw new AppError('This Connect account already has a mapping for that source', 409);

  const id = uuidv4();
  await pool.execute(
    `INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status, verification_method, verified_at, verified_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, sourceTenantId, sid.slice(0, 191), principalId, verified ? 'verified' : 'pending',
      verificationMethod, verified ? new Date() : null, verified ? verifiedBy : null]);
  return getIdentity(id);
}

// Register a CRM external identity against an existing principal (verification_status = pending).
async function registerCrmIdentity({ principalId, sourceTenantId, sourceUserId, verificationMethod = 'admin_link', actorPrincipalId = null }) {
  const sid = String(sourceUserId || '').trim();
  const stid = String(sourceTenantId || '').trim();
  if (!sid) throw new AppError('A source user id is needed', 400);
  if (!stid) throw new AppError('A source tenant id is needed', 400);
  const [[tenant]] = await pool.query('SELECT id, source_system FROM source_tenants WHERE source_tenant_id = ? AND source_system = ?', [stid, 'CRM']);
  if (!tenant) throw new AppError('That source tenant is not registered', 404);
  if (tenant.source_system !== 'CRM') throw new AppError('Source tenant must have source_system = CRM', 400);
  const [[clash]] = await pool.query(
    'SELECT id, principal_id FROM external_identities WHERE source_tenant_id = ? AND source_user_id = ?', [tenant.id, sid]);
  if (clash && clash.principal_id !== principalId) {
    throw new AppError('That source account is already linked to a different Connect account', 409);
  }
  const [[dup]] = await pool.query(
    'SELECT id FROM external_identities WHERE source_tenant_id = ? AND principal_id = ?', [tenant.id, principalId]);
  if (dup) throw new AppError('This Connect account already has a mapping for that source identity', 409);

  try {
    const id = uuidv4();
    await pool.execute(
      `INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status, verification_method, verified_at, verified_by)
       VALUES (?, ?, ?, ?, 'pending', ?, NULL, NULL)`,
      [id, tenant.id, sid, principalId, verificationMethod]);
    return getIdentity(id);
  } catch (e) {
    if (e.code === 'ER_NO_REFERENCED_ROW_2' || e.code === 'ER_DUP_ENTRY' || e.message?.includes('fk_ext_principal')) {
      throw new AppError('Principal or source tenant not found', 404);
    }
    throw e;
  }
}

async function getIdentity(id) {
  const [[row]] = await pool.query('SELECT * FROM external_identities WHERE id = ?', [id]);
  return row || null;
}

async function listExternal(principalId) {
  const [rows] = await pool.query(
    `SELECT e.id, e.source_user_id, e.verification_status, e.verification_method, e.verified_at,
            t.id AS source_tenant_id, t.source_system, t.source_tenant_id AS external_tenant_id
       FROM external_identities e JOIN source_tenants t ON t.id = e.source_tenant_id
      WHERE e.principal_id = ? ORDER BY t.source_system`, [principalId]);
  return rows;
}

async function setIdentityVerification(identityId, { verified, actorPrincipalId, method = 'admin_link' }) {
  const [[row]] = await pool.query('SELECT id, principal_id FROM external_identities WHERE id = ?', [identityId]);
  if (!row) throw new AppError('Identity mapping not found', 404);
  await pool.execute(
    `UPDATE external_identities
        SET verification_status = ?, verification_method = ?, verified_at = ?, verified_by = ?
      WHERE id = ?`,
    [verified ? 'verified' : 'pending', verified ? method : null, verified ? new Date() : null, verified ? actorPrincipalId : null, identityId]);
  return getIdentity(identityId);
}

async function removeIdentity(identityId) {
  const [r] = await pool.execute('DELETE FROM external_identities WHERE id = ?', [identityId]);
  if (!r.affectedRows) throw new AppError('Identity mapping not found', 404);
}

// The principal a verified source account maps to, or null.
// Unverified mappings are ignored on purpose: they are not an authentication.
async function verifiedPrincipalFor(sourceTenantId, sourceUserId) {
  const [[row]] = await pool.query(
    `SELECT principal_id FROM external_identities
      WHERE source_tenant_id = ? AND source_user_id = ? AND verification_status = 'verified'`, [sourceTenantId, sourceUserId]);
  return row?.principal_id || null;
}

module.exports = {
  get, create, setPassword, verifyPassword, setStatus, setPlatformAdmin, emailTaken,
  normalizeEmail: normEmail,
  linkExternal, getIdentity, listExternal, setIdentityVerification, removeIdentity, registerCrmIdentity, verifiedPrincipalFor,
  MIN_PASSWORD,
};

