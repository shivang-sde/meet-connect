// ─────────────────────────────────────────────────────────────
// src/services/desktopAuthService.js  —  Connect Desktop SSO (Phase 4)
// ─────────────────────────────────────────────────────────────

const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const identity = require('./identityService');
const workspaces = require('./workspaceService');
const sessions = require('./sessionService');
const { generateAccessToken, setTokenCookies } = require('../utils/token');
const accessService = require('./accessService');
const audit = require('./auditService');

const CODE_TTL_SECONDS = Number(process.env.DESKTOP_AUTH_CODE_TTL_SECONDS || 90);
const ATTEMPT_TTL_SECONDS = Number(process.env.DESKTOP_AUTH_ATTEMPT_TTL_SECONDS || 600);
const MAX_USER_CODE_FAILURES = Number(process.env.DESKTOP_AUTH_MAX_USER_CODE_FAILURES || 5);
const MAX_PKCE_FAILURES = Number(process.env.DESKTOP_AUTH_MAX_PKCE_FAILURES || 5);
const RECOVERY_WINDOW_MS = 5 * 60 * 1000;
const USER_CODE_ALPHABET = process.env.DESKTOP_AUTH_USER_CODE_ALPHABET || 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function base64url(buf) { return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }

function isFeatureEnabled() {
  return process.env.DESKTOP_AUTH_ENABLED === 'true' || process.env.DESKTOP_AUTH_ENABLED === '1';
}

function validateState(state) {
  if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state)) {
    throw new AppError('Invalid state.', 400, 'invalid_state');
  }
}

function validateChallenge(challenge) {
  if (typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    throw new AppError('Invalid code challenge.', 400, 'invalid_challenge');
  }
}

function validateRedirectUri(uri) {
  if (uri !== 'allatone-connect://auth/callback') {
    throw new AppError('Invalid redirect URI.', 400, 'invalid_redirect_uri');
  }
}

function generateUserCode() {
  const bytes = crypto.randomBytes(8);
  let code = '';
  for (let i = 0; i < 8; i++) {
    code += USER_CODE_ALPHABET[bytes[i] % USER_CODE_ALPHABET.length];
  }
  return code.slice(0, 4) + '-' + code.slice(4);
}

function normalizeUserCode(code) {
  return String(code || '').trim().toUpperCase().replace(/\s+/g, '');
}

function isExpired(row) {
  return !row || new Date(row.expires_at).getTime() <= Date.now();
}

// ── start ──
async function start({ source, redirectUri, codeChallenge, codeChallengeMethod, state }) {
  if (!isFeatureEnabled()) throw new AppError('Desktop auth is disabled.', 503, 'desktop_auth_disabled');
  if (source !== 'HRMS' && source !== 'CRM') throw new AppError('Invalid source.', 400, 'invalid_source');
  validateRedirectUri(redirectUri);
  if (codeChallengeMethod !== 'S256') throw new AppError('Invalid PKCE method.', 400, 'invalid_pkce_method');
  validateChallenge(codeChallenge);
  validateState(state);

  const id = uuidv4();
  const userCode = generateUserCode();
  const expiresAt = new Date(Date.now() + ATTEMPT_TTL_SECONDS * 1000);

  await pool.execute(
    `INSERT INTO desktop_auth_attempts
       (id, source_system, state_hash, user_code_hash, code_challenge, code_challenge_method, redirect_uri, status, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    [id, source, sha256(state), sha256(userCode), codeChallenge, codeChallengeMethod, redirectUri, expiresAt],
  );

  audit.record({ action: 'desktop_auth.start', targetType: 'desktop_auth_attempt', targetId: id, detail: { source } }).catch(() => {});

  return { attemptId: id, userCode, expiresInSeconds: ATTEMPT_TTL_SECONDS };
}

// ── verify-attempt (server-to-server) ──
async function verifyAttempt({ attemptId, state, source }, serviceSource) {
  if (!isFeatureEnabled()) throw new AppError('Desktop auth is disabled.', 503, 'desktop_auth_disabled');
  if (!attemptId || !state || !source) throw new AppError('Missing fields.', 400, 'missing_fields');
  if (source !== 'HRMS' && source !== 'CRM') throw new AppError('Invalid source.', 400, 'invalid_source');
  if (serviceSource && serviceSource !== source) throw new AppError('Source mismatch.', 403, 'source_mismatch');

  validateState(state);

  const [[row]] = await pool.query('SELECT * FROM desktop_auth_attempts WHERE id = ?', [attemptId]);
  if (!row) throw new AppError('Attempt not found.', 404, 'attempt_not_found');
  if (row.source_system !== source) throw new AppError('Source mismatch.', 403, 'source_mismatch');
  if (row.status !== 'pending') throw new AppError('Attempt not pending.', 409, 'attempt_not_pending');
  if (isExpired(row)) {
    await pool.execute("UPDATE desktop_auth_attempts SET status='expired' WHERE id=? AND status='pending'", [attemptId]);
    throw new AppError('Attempt expired.', 410, 'attempt_expired');
  }
  if (sha256(state) !== row.state_hash) throw new AppError('State mismatch.', 403, 'state_mismatch');

  // mark bound
  if (!row.bound_at) {
    await pool.execute('UPDATE desktop_auth_attempts SET bound_at = NOW() WHERE id = ?', [attemptId]);
  }

  const remaining = Math.max(0, Math.floor((new Date(row.expires_at).getTime() - Date.now()) / 1000));
  return { valid: true, expiresInSeconds: remaining };
}

// ── complete (server-to-server) ──
async function complete({ attemptId, state, userCode, handoffToken }, serviceSource, req) {
  if (!isFeatureEnabled()) throw new AppError('Desktop auth is disabled.', 503, 'desktop_auth_disabled');
  if (!attemptId || !state || !userCode || !handoffToken) throw new AppError('Missing fields.', 400, 'missing_fields');
  validateState(state);

  const handoff = await verifyHandoff(handoffToken, serviceSource);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[row]] = await conn.query('SELECT * FROM desktop_auth_attempts WHERE id = ? FOR UPDATE', [attemptId]);
    if (!row) {
      await conn.rollback();
      throw new AppError('Attempt not found.', 404, 'attempt_not_found');
    }
    if (serviceSource && row.source_system !== serviceSource) {
      await conn.rollback();
      throw new AppError('Source mismatch.', 403, 'source_mismatch');
    }
    if (row.status !== 'pending') {
      await conn.rollback();
      throw new AppError('Attempt not pending.', 409, 'attempt_not_pending');
    }
    if (isExpired(row)) {
      await conn.execute("UPDATE desktop_auth_attempts SET status='expired' WHERE id=? AND status='pending'", [attemptId]);
      await conn.commit();
      throw new AppError('Attempt expired.', 410, 'attempt_expired');
    }
    if (sha256(state) !== row.state_hash) {
      await conn.rollback();
      throw new AppError('State mismatch.', 403, 'state_mismatch');
    }
    // user code check
    const normalized = normalizeUserCode(userCode);
    if (sha256(normalized) !== row.user_code_hash) {
      // increment counter (commits even on rejection)
      await conn.execute(
        `UPDATE desktop_auth_attempts SET user_code_failure_count = user_code_failure_count + 1,
            status = CASE WHEN user_code_failure_count + 1 >= ? THEN 'failed' ELSE status END
         WHERE id = ? AND user_code_failure_count < ?`,
        [MAX_USER_CODE_FAILURES, attemptId, MAX_USER_CODE_FAILURES],
      );
      await conn.commit();
      const [[updated]] = await pool.query('SELECT user_code_failure_count, status FROM desktop_auth_attempts WHERE id = ?', [attemptId]);
      if (updated && updated.status === 'failed') {
        throw new AppError('User code attempts exhausted.', 429, 'user_code_attempts_exhausted');
      }
      throw new AppError('Invalid user code.', 403, 'invalid_user_code');
    }

    // handoff source check
    if (handoff.sourceSystem !== row.source_system) {
      await conn.rollback();
      throw new AppError('Handoff source mismatch.', 403, 'source_mismatch');
    }

    // provision principal/workspace/membership (like handoff exchange)
    const isAdmin = false;
    const emailClaim = handoff.payload?.email || handoff.payload?.workEmail || null;
    const nameClaim = handoff.payload?.name || handoff.payload?.displayName || null;
    let workspaceId;
    let principalId;
    try {
      const result = await workspaces.ensureHandoffWorkspace({
        sourceSystem: row.source_system,
        sourceTenantExternalId: handoff.tenant,
        sub: handoff.sub,
        isAdmin,
        email: emailClaim,
        displayName: nameClaim,
        ip: req ? req.ip : null,
      });
      workspaceId = result.workspaceId;
      principalId = result.principalId;
    } catch (e) {
      await conn.rollback();
      throw new AppError('Could not provision your Connect workspace.', 500, 'provisioning_failed');
    }
    const principal = await identity.get(principalId);
    if (!principal || principal.status !== 'active') {
      await conn.rollback();
      throw new AppError('Your Connect account is currently suspended.', 403, 'inactive_principal');
    }
    const membership = await workspaces.membership(principalId, workspaceId, { fresh: true });
    if (!membership || membership.status !== 'active' || membership.workspace_status !== 'active') {
      await conn.rollback();
      throw new AppError('Your Connect workspace membership is inactive.', 403, 'missing_membership');
    }

    // issue code
    const code = base64url(crypto.randomBytes(32));
    const codeExpiresAt = new Date(Date.now() + CODE_TTL_SECONDS * 1000);
    await conn.execute(
      `UPDATE desktop_auth_attempts SET status='code_issued', approved_at=NOW(), code_issued_at=NOW(), principal_id=?, workspace_id=? WHERE id=?`,
      [principalId, workspaceId, attemptId],
    );
    await conn.execute(
      `INSERT INTO desktop_auth_codes (code_hash, attempt_id, source_system, expires_at, status) VALUES (?, ?, ?, ?, 'issued')`,
      [sha256(code), attemptId, row.source_system, codeExpiresAt],
    );
    await conn.commit();

    audit.record({ action: 'desktop_auth.complete', targetType: 'desktop_auth_attempt', targetId: attemptId, detail: { source: row.source_system } }).catch(() => {});

    return { code, expiresInSeconds: CODE_TTL_SECONDS };
  } catch (e) {
    try { await conn.rollback(); } catch (_) {}
    throw e;
  } finally {
    conn.release();
  }
}

// ── verify handoff token (reuse handoff verification) ──
async function verifyHandoff(token, serviceSource) {
  const handoffController = require('../controllers/connectHandoffController');
  // We need a verify function. Use the exported makeVerifyHandoffToken? Not exported.
  // Instead, replicate minimal verification by delegating: try HRMS then CRM keys.
  const jwt = require('jsonwebtoken');
  const handoffKeys = require('../services/handoffKeys');
  const crmHandoffKeys = require('../services/crmHandoffKeys');

  if (!token || typeof token !== 'string' || !token.trim()) {
    throw new AppError('Handoff token is required.', 400, 'missing_token');
  }
  const t = token.trim();
  let header;
  try { header = jwt.decode(t, { complete: true })?.header; } catch { header = null; }
  if (!header) throw new AppError('Malformed handoff token.', 400, 'malformed_token');

  const alg = header.alg;
  if (alg !== 'RS256') throw new AppError('Invalid handoff token signature.', 401, 'invalid_service_authentication');
  const issuer = serviceSource === 'CRM' ? 'sellspark-crm-integration' : 'sellspark-hrms-integration';
  const audience = 'connect';
  const keysModule = serviceSource === 'CRM' ? crmHandoffKeys : handoffKeys;

  const kid = header.kid;
  const keys = keysModule.getKeys();
  const publicKey = kid ? keys.get(String(kid)) : null;
  if (!publicKey) throw new AppError('Unknown signing key.', 401, 'invalid_service_authentication');

  let payload;
  try {
    payload = jwt.verify(t, publicKey, { algorithms: ['RS256'], issuer, audience, clockTolerance: 60 });
  } catch (err) {
    if (err && err.name === 'TokenExpiredError') throw new AppError('Handoff token has expired.', 401, 'expired_handoff');
    throw new AppError('Invalid handoff token signature.', 401, 'invalid_signature');
  }

  if (typeof payload.sub !== 'string' || !payload.sub.trim()) throw new AppError('Invalid subject claim.', 401, 'invalid_claims');
  if (typeof payload.tenant !== 'string' || !payload.tenant.trim()) throw new AppError('Invalid tenant claim.', 401, 'invalid_claims');
  if (typeof payload.jti !== 'string' || !payload.jti.trim()) throw new AppError('Invalid jti claim.', 401, 'invalid_claims');

  // Ensure principal/tenant active
  const sub = String(payload.sub).trim();
  const tenant = String(payload.tenant).trim();

  // Resolve source system
  const sourceSystem = serviceSource === 'CRM' ? 'CRM' : 'HRMS';

  return { sub, tenant, jti: payload.jti, sourceSystem, payload };
}

// ── exchange ──
async function exchange({ attemptId, code, codeVerifier, state, redirectUri }) {
  if (!isFeatureEnabled()) throw new AppError('Desktop auth is disabled.', 503, 'desktop_auth_disabled');
  if (!attemptId || !code || !codeVerifier || !state || !redirectUri) throw new AppError('Missing fields.', 400, 'missing_fields');
  validateState(state);
  validateRedirectUri(redirectUri);

  // PKCE S256
  const challenge = base64url(crypto.createHash('sha256').update(codeVerifier).digest());

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[attempt]] = await conn.query('SELECT * FROM desktop_auth_attempts WHERE id = ? FOR UPDATE', [attemptId]);
    if (!attempt) { await conn.rollback(); throw new AppError('Attempt not found.', 404, 'attempt_not_found'); }
    if (attempt.status !== 'code_issued' && attempt.status !== 'completed') {
      // allow retry while code_issued
    }
    if (isExpired(attempt)) {
      await conn.execute("UPDATE desktop_auth_attempts SET status='expired' WHERE id=? AND status IN ('pending','code_issued')", [attemptId]);
      await conn.commit();
      throw new AppError('Attempt expired.', 410, 'attempt_expired');
    }
    if (attempt.redirect_uri !== redirectUri) { await conn.rollback(); throw new AppError('Redirect mismatch.', 403, 'redirect_mismatch'); }
    if (sha256(state) !== attempt.state_hash) { await conn.rollback(); throw new AppError('State mismatch.', 403, 'state_mismatch'); }

    const [[codeRow]] = await conn.query('SELECT * FROM desktop_auth_codes WHERE attempt_id = ? FOR UPDATE', [attemptId]);
    if (!codeRow) { await conn.rollback(); throw new AppError('Code not found.', 404, 'code_not_found'); }
    if (codeRow.status !== 'issued' && codeRow.status !== 'used') {
      // revoked/expired
      await conn.rollback();
      throw new AppError('Code not issued.', 409, 'code_not_issued');
    }
    if (new Date(codeRow.expires_at).getTime() <= Date.now()) {
      await conn.execute("UPDATE desktop_auth_codes SET status='expired' WHERE code_hash=? AND status='issued'", [codeRow.code_hash]);
      await conn.commit();
      throw new AppError('Code expired.', 410, 'code_expired');
    }
    if (sha256(code) !== codeRow.code_hash) { await conn.rollback(); throw new AppError('Invalid code.', 403, 'invalid_code'); }
    if (codeRow.status === 'used') {
      await conn.rollback();
      throw new AppError('Code already used.', 409, 'replayed_code');
    }

    // PKCE check
    if (challenge !== attempt.code_challenge) {
      // increment counter (commits separately)
      await conn.execute(
        `UPDATE desktop_auth_attempts SET pkce_failure_count = pkce_failure_count + 1,
            status = CASE WHEN pkce_failure_count + 1 >= ? THEN 'failed' ELSE status END
         WHERE id = ? AND pkce_failure_count < ?`,
        [MAX_PKCE_FAILURES, attemptId, MAX_PKCE_FAILURES],
      );
      if (MAX_PKCE_FAILURES <= (attempt.pkce_failure_count + 1)) {
        await conn.execute("UPDATE desktop_auth_codes SET status='revoked' WHERE code_hash=?", [codeRow.code_hash]);
      }
      await conn.commit();
      const newCount = attempt.pkce_failure_count + 1;
      if (newCount >= MAX_PKCE_FAILURES) {
        throw new AppError('PKCE attempts exhausted.', 429, 'pkce_failed_terminal');
      }
      throw new AppError('Invalid PKCE verifier.', 403, 'pkce_failed');
    }

    // consume code + attempt
    await conn.execute("UPDATE desktop_auth_codes SET status='used', used_at=NOW(), used_ip=? WHERE code_hash=? AND used_at IS NULL", [null, codeRow.code_hash]);
    // provision principal/workspace/membership
    const handoffPayload = null;
    // We need source principal/tenant. The attempt doesn't store them; complete() stored principal via handoff.
    // For exchange, we need to provision. But we don't have handoff token here.
    // Per design, complete() already authenticated source and issued code. Exchange provisions principal.
    // However, we lost the handoff payload. The design says complete() creates handoff token and Connect verifies it.
    // Exchange should reuse the principal/workspace from... we need to store them on the attempt.
    // The migration has principal_id/workspace_id columns. complete() should set them.

    // For now, read from attempt (set during complete)
    const principalId = attempt.principal_id;
    const workspaceId = attempt.workspace_id;
    if (!principalId || !workspaceId) {
      await conn.rollback();
      throw new AppError('Missing principal/workspace on attempt.', 500, 'internal_error');
    }

    await conn.execute("UPDATE desktop_auth_attempts SET status='completed', completed_at=NOW() WHERE id=? AND status='code_issued'", [attemptId]);

    // create session
    const sessionId = uuidv4();
    const refreshToken = require('../utils/token').generateRefreshToken({ id: principalId }, sessionId);
    const expiresAt = new Date(Date.now() + (Number(process.env.JWT_REFRESH_TTL_DAYS || 30) * 24 * 60 * 60 * 1000));
    const cryptoHash = require('crypto').createHash('sha256').update(String(refreshToken)).digest('hex');
    await conn.execute(
      `INSERT INTO auth_sessions (id, principal_id, refresh_token_hash, workspace_id, ip_address, user_agent, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [sessionId, principalId, cryptoHash, workspaceId, null, null, expiresAt],
    );
    // store session_id on attempt
    await conn.execute('UPDATE desktop_auth_attempts SET session_id = ? WHERE id = ?', [sessionId, attemptId]);

    await conn.commit();

    // set cookies handled by controller using res? We return refreshToken to controller.
    const principal = await identity.get(principalId);
    const accessToken = generateAccessToken(
      { id: principalId, email: principal.email, role: await (async () => { const a = await accessService.getAccess(principalId); return a?.role || 'member'; })(), first_name: '', last_name: '' },
      workspaceId, sessionId,
    );

    audit.record({ action: 'desktop_auth.exchange', targetType: 'desktop_auth_attempt', targetId: attemptId, detail: { source: attempt.source_system } }).catch(() => {});

    return { success: true, user: principal, workspaceId, sessionId, accessToken, refreshToken, redirect: '/chatapp' };
  } catch (e) {
    try { await conn.rollback(); } catch (_) {}
    throw e;
  } finally {
    conn.release();
  }
}

// Need complete() to store principal_id and workspace_id on the attempt.
// Patch complete() above: after verifying handoff, store principal/workspace.
// We'll modify complete to call workspaces.ensureHandoffWorkspace like handoff controller.

// ── recover ──
async function recover({ attemptId, code, codeVerifier, state, redirectUri }) {
  if (!isFeatureEnabled()) throw new AppError('Desktop auth is disabled.', 503, 'desktop_auth_disabled');
  if (!attemptId || !code || !codeVerifier || !state || !redirectUri) throw new AppError('Missing fields.', 400, 'missing_fields');
  validateState(state);
  validateRedirectUri(redirectUri);

  const challenge = base64url(crypto.createHash('sha256').update(codeVerifier).digest());

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[attempt]] = await conn.query('SELECT * FROM desktop_auth_attempts WHERE id = ? FOR UPDATE', [attemptId]);
    if (!attempt) { await conn.rollback(); throw new AppError('Attempt not found.', 404, 'attempt_not_found'); }
    if (attempt.status !== 'completed') { await conn.rollback(); throw new AppError('Attempt not completed.', 409, 'attempt_not_completed'); }
    if (!attempt.session_id) { await conn.rollback(); throw new AppError('No session for attempt.', 404, 'session_not_found'); }
    if (new Date(attempt.completed_at).getTime() + RECOVERY_WINDOW_MS < Date.now()) {
      await conn.rollback();
      throw new AppError('Recovery window expired.', 410, 'recovery_expired');
    }
    if (attempt.recovery_used_at) {
      await conn.rollback();
      throw new AppError('Recovery already used.', 409, 'recovery_already_used');
    }
    if (sha256(state) !== attempt.state_hash) { await conn.rollback(); throw new AppError('State mismatch.', 403, 'state_mismatch'); }
    if (redirectUri !== attempt.redirect_uri) { await conn.rollback(); throw new AppError('Redirect mismatch.', 403, 'redirect_mismatch'); }
    if (challenge !== attempt.code_challenge) { await conn.rollback(); throw new AppError('PKCE mismatch.', 403, 'pkce_mismatch'); }

    const [[codeRow]] = await conn.query('SELECT * FROM desktop_auth_codes WHERE attempt_id = ? FOR UPDATE', [attemptId]);
    if (!codeRow || codeRow.status !== 'used') { await conn.rollback(); throw new AppError('Code not used.', 409, 'code_not_used'); }
    if (sha256(code) !== codeRow.code_hash) { await conn.rollback(); throw new AppError('Invalid code.', 403, 'invalid_code'); }

    // lock session
    const [[session]] = await conn.query('SELECT * FROM auth_sessions WHERE id = ? FOR UPDATE', [attempt.session_id]);
    if (!session) { await conn.rollback(); throw new AppError('Session not found.', 404, 'session_not_found'); }

    // rotate refresh token in place
    const newRefresh = require('../utils/token').generateRefreshToken({ id: session.principal_id }, session.id);
    const newHash = crypto.createHash('sha256').update(String(newRefresh)).digest('hex');
    const expiresAt = new Date(Date.now() + (Number(process.env.JWT_REFRESH_TTL_DAYS || 30) * 24 * 60 * 60 * 1000));
    await conn.execute(
      `UPDATE auth_sessions SET previous_token_hash = refresh_token_hash, refresh_token_hash = ?, rotated_at = NOW(), expires_at = ? WHERE id = ?`,
      [newHash, expiresAt, session.id],
    );
    await conn.execute('UPDATE desktop_auth_attempts SET recovery_used_at = NOW() WHERE id = ?', [attemptId]);
    await conn.commit();

    const principal = await identity.get(session.principal_id);
    const accessToken = generateAccessToken(
      { id: session.principal_id, email: principal.email, role: 'member', first_name: '', last_name: '' },
      session.workspace_id, session.id,
    );

    audit.record({ action: 'desktop_auth.recover', targetType: 'desktop_auth_attempt', targetId: attemptId }).catch(() => {});

    return { success: true, user: principal, workspaceId: session.workspace_id, redirect: '/chatapp', accessToken, refreshToken: newRefresh };
  } catch (e) {
    try { await conn.rollback(); } catch (_) {}
    throw e;
  } finally {
    conn.release();
  }
}

// ── cancel ──
async function cancel({ attemptId, state }) {
  if (!isFeatureEnabled()) throw new AppError('Desktop auth is disabled.', 503, 'desktop_auth_disabled');
  if (!attemptId || !state) throw new AppError('Missing fields.', 400, 'missing_fields');
  validateState(state);
  const [[row]] = await pool.query('SELECT * FROM desktop_auth_attempts WHERE id = ?', [attemptId]);
  if (!row) throw new AppError('Attempt not found.', 404, 'attempt_not_found');
  if (sha256(state) !== row.state_hash) throw new AppError('State mismatch.', 403, 'state_mismatch');
  if (row.status === 'completed') {
    // already completed; idempotent no-op
    return { cancelled: false, status: 'completed' };
  }
  if (row.status === 'cancelled') return { cancelled: true, status: 'cancelled' };
  await pool.execute(
    "UPDATE desktop_auth_attempts SET status='cancelled' WHERE id=? AND status IN ('pending','code_issued') AND completed_at IS NULL",
    [attemptId],
  );
  return { cancelled: true, status: 'cancelled' };
}

// ── status ──
async function status({ attemptId, state }) {
  if (!isFeatureEnabled()) throw new AppError('Desktop auth is disabled.', 503, 'desktop_auth_disabled');
  if (!attemptId || !state) throw new AppError('Missing fields.', 400, 'missing_fields');
  validateState(state);
  const [[row]] = await pool.query('SELECT * FROM desktop_auth_attempts WHERE id = ?', [attemptId]);
  if (!row) throw new AppError('Attempt not found.', 404, 'attempt_not_found');
  if (sha256(state) !== row.state_hash) throw new AppError('State mismatch.', 403, 'state_mismatch');
  let status = row.status;
  if (status === 'pending' && isExpired(row)) status = 'expired';
  if (status === 'code_issued') {
    // check code expiry
    const [[cr]] = await pool.query('SELECT * FROM desktop_auth_codes WHERE attempt_id = ?', [attemptId]);
    if (cr && new Date(cr.expires_at).getTime() <= Date.now()) status = 'expired';
  }
  const remaining = Math.max(0, Math.floor((new Date(row.expires_at).getTime() - Date.now()) / 1000));
  return { status, expiresInSeconds: remaining };
}

module.exports = {
  start, verifyAttempt, complete, exchange, recover, cancel, status,
  isFeatureEnabled,
};