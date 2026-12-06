// ─────────────────────────────────────────────────────────────
// src/controllers/authController.js  —  signing in to Allatone Connect
// ─────────────────────────────────────────────────────────────
// One account for both apps: the email and password (and the authenticator code,
// when two-factor is on) are checked by HRMS (services/hrms.js → login / mfa) —
// with HRMS's lockout, deactivation and audit log. Connect then keeps its own
// session and cookies (utils/token.js), so it stays signed in without HRMS.
//   POST /api/auth/login        { email, password } → user | { mfaRequired, mfaToken }
//   POST /api/auth/mfa/verify   { mfaToken, code }  → user
//   POST /api/auth/refresh      new access token (refresh cookie, Connect's session)
//   POST /api/auth/logout
//   GET  /api/auth/me
// The person must already be in Connect's people copy (directory.js); a brand-new
// account is fetched from HRMS on the spot.
// ─────────────────────────────────────────────────────────────

const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { generateAccessToken, generateRefreshToken, verifyRefreshToken, setTokenCookies, clearTokenCookies } = require('../utils/token');
const { getAccess, invalidateUser } = require('../services/accessService');
const { AppError } = require('../middleware/errorHandler');
const hrms = require('../services/hrms');

const meta = (req) => ({ ip: req.ip, userAgent: String(req.headers['user-agent'] || '').slice(0, 500) });

async function userRow(id) {
  const [[u]] = await pool.query('SELECT * FROM users WHERE id = ?', [id]);
  return u || null;
}
async function profileOf(u) {
  const acc = await getAccess(u.id);
  let entityType = null;
  if (['client_admin', 'client_user'].includes(u.role)) {
    const [[cc]] = await pool.query('SELECT cc.entity_type FROM client_users cu JOIN client_companies cc ON cc.id = cu.company_id WHERE cu.user_id = ? LIMIT 1', [u.id]);
    entityType = cc?.entity_type || null;
  }
  return {
    id: u.id, email: u.email, firstName: u.first_name, middleName: u.middle_name || '', lastName: u.last_name,
    role: acc?.role || u.role, ownRole: u.role, roleId: acc?.roleId || null, roleName: acc?.roleName || u.role,
    permissions: acc ? [...acc.permissions] : [], entityType, startPage: null,
  };
}

// HRMS said yes → our copy of the person (fetched now if the copy hasn't got them yet) → session
async function finish(req, res, hrmsUser) {
  let u = await userRow(hrmsUser.id);
  if (!u || !u.is_active) {
    await require('../services/directory').syncNow('sign-in').catch((e) => console.warn('directory on sign-in:', e.message));
    invalidateUser(hrmsUser.id);
    u = await userRow(hrmsUser.id);
  }
  if (!u) throw new AppError('Your account isn’t in Allatone Connect yet — try again in a minute', 503);
  if (!u.is_active) throw new AppError('Account is deactivated. Contact admin.', 403);
  const sessionId = uuidv4();
  const accessToken = generateAccessToken(u);
  const refreshToken = generateRefreshToken(u, sessionId);
  await pool.execute('INSERT INTO sessions (id, user_id, refresh_token, ip_address, user_agent, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    [sessionId, u.id, refreshToken, req.ip || null, String(req.headers['user-agent'] || '').slice(0, 500), new Date(Date.now() + 30 * 86400000)]);
  setTokenCookies(res, accessToken, refreshToken);
  res.json({ success: true, message: 'Login successful', data: { user: await profileOf(u) } });
}

// HRMS's answer (status + message) → the same answer here
const passOn = (e) => (e instanceof hrms.HrmsError ? new AppError(e.status >= 500 ? 'Sign-in isn’t available right now — try again in a minute' : e.message, e.status >= 500 ? 503 : e.status) : e);

async function login(req, res, next) {
  try {
    const email = String(req.body?.email || '').trim();
    const password = String(req.body?.password || '');
    if (!email || !password) throw new AppError('Enter your email and password', 400);
    let r;
    try { r = await hrms.login(email, password, meta(req)); } catch (e) { throw passOn(e); }
    if (r.mfaRequired) return res.json({ success: true, message: 'Enter the code from your authenticator app', data: { mfaRequired: true, mfaToken: r.mfaToken } });
    await finish(req, res, r.user);
  } catch (err) { next(err); }
}

async function mfaVerify(req, res, next) {
  try {
    let r;
    try { r = await hrms.mfa(String(req.body?.mfaToken || ''), String(req.body?.code || ''), meta(req)); } catch (e) { throw passOn(e); }
    await finish(req, res, r.user);
  } catch (err) { next(err); }
}

async function refresh(req, res, next) {
  try {
    const token = req.cookies?.refresh_token;
    if (!token) return res.status(401).json({ success: false, message: 'No refresh token. Please log in.' });
    let decoded;
    try { decoded = verifyRefreshToken(token); } catch { clearTokenCookies(res); return res.status(401).json({ success: false, message: 'Session expired. Please log in again.' }); }
    const [[s]] = await pool.query('SELECT * FROM sessions WHERE id = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > NOW()', [decoded.sessionId, decoded.userId]);
    if (!s || s.refresh_token !== token) { clearTokenCookies(res); return res.status(401).json({ success: false, message: 'Session expired. Please log in again.' }); }
    const u = await userRow(decoded.userId);
    if (!u || !u.is_active) { clearTokenCookies(res); return res.status(401).json({ success: false, message: 'Your account is not active. Please contact your administrator.', code: 'ACCOUNT_INACTIVE' }); }
    const accessToken = generateAccessToken(u);
    const newRefresh = generateRefreshToken(u, s.id);
    await pool.query('UPDATE sessions SET refresh_token = ?, expires_at = ? WHERE id = ?', [newRefresh, new Date(Date.now() + 30 * 86400000), s.id]);
    setTokenCookies(res, accessToken, newRefresh);
    res.json({ success: true, message: 'Token refreshed', data: { user: await profileOf(u) } });
  } catch (err) { next(err); }
}

async function logout(req, res, next) {
  try {
    const token = req.cookies?.refresh_token;
    if (token) {
      try { const d = verifyRefreshToken(token); await pool.query('UPDATE sessions SET revoked_at = NOW() WHERE id = ?', [d.sessionId]); } catch { /* already gone */ }
    }
    clearTokenCookies(res);
    res.json({ success: true, message: 'Logged out successfully' });
  } catch (err) { next(err); }
}

async function me(req, res, next) {
  try {
    const u = await userRow(req.user.userId);
    if (!u) throw new AppError('User not found', 404);
    res.json({ success: true, data: { user: await profileOf(u) } });
  } catch (err) { next(err); }
}

// signed out everywhere (HRMS deactivated the account / changed the password)
async function revokeAll(userId) {
  await pool.query('UPDATE sessions SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL', [userId]);
}

module.exports = { login, mfaVerify, refresh, logout, me, revokeAll };
