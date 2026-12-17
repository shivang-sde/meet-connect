// ─────────────────────────────────────────────────────────────
// src/services/sessionService.js  —  Connect-owned sessions (Phase 1)
// ─────────────────────────────────────────────────────────────
// Refresh tokens are stored as SHA-256 hashes only. Every refresh rotates the
// token; presenting the previous one again is treated as reuse and revokes the
// session. Sessions belong to a principal, and remember the selected workspace
// so a reload keeps the same context.
//
// Pre-workspace sessions (the old `sessions` table, which stored the raw JWT)
// are not abandoned: the first refresh through this module moves them to
// auth_sessions with a hashed token and revokes the old row, so people already
// signed in stay signed in.
// ─────────────────────────────────────────────────────────────

const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const { generateRefreshToken, verifyRefreshToken } = require('../utils/token');

const DAY_MS = 24 * 60 * 60 * 1000;
const REFRESH_TTL_MS = Number(process.env.JWT_REFRESH_TTL_DAYS || 30) * DAY_MS;

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const ua = (req) => String(req?.headers?.['user-agent'] || '').slice(0, 500);
const ipOf = (req) => String(req?.ip || '').slice(0, 64) || null;

async function issue({ principalId, workspaceId = null, req = null }) {
  const sessionId = uuidv4();
  const refreshToken = generateRefreshToken({ id: principalId }, sessionId);
  const expiresAt = new Date(Date.now() + REFRESH_TTL_MS);
  await pool.execute(
    `INSERT INTO auth_sessions (id, principal_id, refresh_token_hash, workspace_id, ip_address, user_agent, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [sessionId, principalId, hashToken(refreshToken), workspaceId, ipOf(req), ua(req), expiresAt]);
  return { sessionId, refreshToken, expiresAt };
}

async function revoke(sessionId, reason = 'logout') {
  await pool.execute(
    'UPDATE auth_sessions SET revoked_at = NOW(), revoked_reason = ? WHERE id = ? AND revoked_at IS NULL',
    [String(reason).slice(0, 60), sessionId]);
}

async function revokeAllForPrincipal(principalId, reason = 'revoked') {
  await pool.execute(
    'UPDATE auth_sessions SET revoked_at = NOW(), revoked_reason = ? WHERE principal_id = ? AND revoked_at IS NULL',
    [String(reason).slice(0, 60), principalId]);
}

async function setWorkspace(sessionId, workspaceId) {
  await pool.execute('UPDATE auth_sessions SET workspace_id = ? WHERE id = ?', [workspaceId, sessionId]);
}

async function get(sessionId) {
  const [[s]] = await pool.query('SELECT * FROM auth_sessions WHERE id = ?', [sessionId]);
  return s || null;
}

// Old rows (raw JWT in `sessions`). Move the person onto a hashed session.
async function rollLegacy({ decoded, refreshToken, req }) {
  const [[old]] = await pool.query('SELECT * FROM sessions WHERE id = ? AND user_id = ?', [decoded.sessionId, decoded.userId]);
  if (!old || old.revoked_at || old.refresh_token !== refreshToken) return null;
  if (new Date(old.expires_at) <= new Date()) return null;

  const refresh = generateRefreshToken({ id: decoded.userId }, decoded.sessionId);
  const expiresAt = new Date(Date.now() + REFRESH_TTL_MS);
  await pool.execute(
    `INSERT INTO auth_sessions (id, principal_id, refresh_token_hash, workspace_id, ip_address, user_agent, expires_at)
     VALUES (?, ?, ?, NULL, ?, ?, ?)
     ON DUPLICATE KEY UPDATE refresh_token_hash = VALUES(refresh_token_hash), expires_at = VALUES(expires_at)`,
    [decoded.sessionId, decoded.userId, hashToken(refresh), ipOf(req), ua(req), expiresAt]);
  await pool.execute('UPDATE sessions SET revoked_at = NOW() WHERE id = ?', [decoded.sessionId]);
  return { sessionId: decoded.sessionId, principalId: decoded.userId, workspaceId: null, refreshToken: refresh, expiresAt, migrated: true };
}

/**
 * Verify and rotate. Returns { principalId, sessionId, workspaceId, refreshToken }.
 * Throws 401 with a stable code on any failure.
 */
async function rotate({ refreshToken, req }) {
  let decoded;
  try {
    decoded = verifyRefreshToken(refreshToken);
  } catch {
    throw new AppError('Session expired. Please log in again.', 401, 'SESSION_INVALID');
  }

  const session = await get(decoded.sessionId);
  if (!session) {
    const migrated = await rollLegacy({ decoded, refreshToken, req });
    if (migrated) return migrated;
    throw new AppError('Session expired. Please log in again.', 401, 'SESSION_INVALID');
  }

  // A token for someone else's session is never valid.
  if (session.principal_id !== decoded.userId) {
    await revoke(session.id, 'principal_mismatch');
    throw new AppError('Session expired. Please log in again.', 401, 'SESSION_INVALID');
  }
  if (session.revoked_at) {
    throw new AppError('Session expired. Please log in again.', 401, 'SESSION_REVOKED');
  }
  if (new Date(session.expires_at) <= new Date()) {
    await revoke(session.id, 'expired');
    throw new AppError('Session expired. Please log in again.', 401, 'SESSION_EXPIRED');
  }

  const presented = hashToken(refreshToken);
  if (presented !== session.refresh_token_hash) {
    if (session.previous_token_hash && presented === session.previous_token_hash) {
      // The old token came back: someone is replaying it. End the session.
      await revoke(session.id, 'reuse_detected');
      throw new AppError('For your security this session was ended. Please log in again.', 401, 'SESSION_REUSE');
    }
    await revoke(session.id, 'token_mismatch');
    throw new AppError('Session expired. Please log in again.', 401, 'SESSION_INVALID');
  }

  const refresh = generateRefreshToken({ id: session.principal_id }, session.id);
  const expiresAt = new Date(Date.now() + REFRESH_TTL_MS);
  await pool.execute(
    `UPDATE auth_sessions
        SET previous_token_hash = refresh_token_hash, refresh_token_hash = ?, rotated_at = NOW(),
            expires_at = ?, ip_address = ?, user_agent = ?
      WHERE id = ?`,
    [hashToken(refresh), expiresAt, ipOf(req), ua(req), session.id]);

  return { sessionId: session.id, principalId: session.principal_id, workspaceId: session.workspace_id, refreshToken: refresh, expiresAt };
}

module.exports = {
  issue, rotate, revoke, revokeAllForPrincipal, setWorkspace, get, hashToken, REFRESH_TTL_MS,
};
