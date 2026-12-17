// ─────────────────────────────────────────────────────────────
// src/controllers/authController.js  —  signing in to Allatone Connect
// ─────────────────────────────────────────────────────────────
// Two ways in, one session model:
//
//   • an INDEPENDENT Connect account (provisioned by a workspace admin) — the
//     email and password are checked here, against Connect's own bcrypt hash;
//   • a carried-over HRMS account — unchanged: HRMS checks the email, password
//     and its authenticator code (services/hrms.js → login / mfa), with HRMS's
//     lockout, deactivation and audit log.
//
// In both cases Connect then keeps its OWN session (auth_sessions, hashed
// refresh token, rotation, reuse detection). No password or hash is ever copied
// from HRMS, and successful authentication never creates a workspace membership.
//
//   POST /api/auth/login              { email, password } → user | { mfaRequired, mfaToken }
//   POST /api/auth/refresh            rotate · reuse detection · new access token
//   POST /api/auth/logout
//   GET  /api/auth/me                 profile + memberships + current workspace
//   GET  /api/auth/workspaces         the workspaces this principal may enter
//   POST /api/auth/workspace          { workspaceId } choose the active workspace
// ─────────────────────────────────────────────────────────────

const { pool } = require('../config/db');
const { generateAccessToken, setTokenCookies, clearTokenCookies, verifyRefreshToken } = require('../utils/token');
const { getAccess } = require('../services/accessService');
const { AppError } = require('../middleware/errorHandler');
const identity = require('../services/identityService');
const audit = require('../services/auditService');
const sessions = require('../services/sessionService');
const workspaces = require('../services/workspaceService');

const meta = (req) => ({ ip: req.ip, userAgent: String(req.headers['user-agent'] || '').slice(0, 500) });
const normEmail = (e) => String(e || '').trim().toLowerCase();

async function userRow(id) {
  const [[u]] = await pool.query('SELECT * FROM users WHERE id = ?', [id]);
  return u || null;
}

function splitName(displayName, email) {
  const clean = String(displayName || '').trim();
  if (clean) {
    const [first, ...rest] = clean.split(/\s+/);
    return { firstName: first, lastName: rest.join(' ') };
  }
  return { firstName: String(email || '').split('@')[0] || '', lastName: '' };
}

// The shape the website already expects, plus the workspace facts it now needs.
async function profileOf(principal, workspaceId = null) {
  const access = await getAccess(principal.id);
  const u = await userRow(principal.id);
  const name = u
    ? { firstName: u.first_name, middleName: u.middle_name || '', lastName: u.last_name }
    : splitName(principal.display_name, principal.email);
  let entityType = null;
  if (u && ['client_admin', 'client_user'].includes(u.role)) {
    const [[cc]] = await pool.query('SELECT cc.entity_type FROM client_users cu JOIN client_companies cc ON cc.id = cu.company_id WHERE cu.user_id = ? LIMIT 1', [u.id]);
    entityType = cc?.entity_type || null;
  }
  const mine = await workspaces.listForPrincipal(principal.id);
  const current = workspaceId ? mine.find((w) => w.id === workspaceId) || null : (mine.length === 1 ? mine[0] : null);
  return {
    id: principal.id,
    email: u?.email || principal.email,
    firstName: name.firstName, middleName: name.middleName || '', lastName: name.lastName,
    role: access?.role || u?.role || 'member',
    ownRole: access?.ownRole || u?.role || null,
    roleId: access?.roleId || null,
    roleName: access?.roleName || (u?.role || null),
    permissions: access ? [...access.permissions] : [],
    entityType, startPage: null,
    isPlatformAdmin: !!principal.is_platform_admin,
    independent: !!principal.is_independent,
    workspace: current ? { id: current.id, name: current.name, role: current.role } : null,
    workspaces: mine.map((w) => ({ id: w.id, name: w.name, role: w.role })),
    needsWorkspaceSelection: !current && mine.length > 1,
    hasWorkspace: !!current || mine.length === 1,
  };
}

// Sign-in succeeded (either way) → Connect session + cookies.
async function startSession(req, res, principal) {
  const mine = await workspaces.listForPrincipal(principal.id);
  // D-9: exactly one active membership → select it; several → let the person
  // choose; none → signed in, but no workspace until an admin adds them.
  const selected = mine.length === 1 ? mine[0].id : null;
  const session = await sessions.issue({ principalId: principal.id, workspaceId: selected, req });
  const tokenUser = { id: principal.id, email: principal.email, role: await roleFor(principal), first_name: '', last_name: '' };
  const accessToken = generateAccessToken(tokenUser, selected, session.sessionId);
  setTokenCookies(res, accessToken, session.refreshToken);
  return { session, selected, profile: await profileOf(principal, selected) };
}

async function roleFor(principal) {
  const access = await getAccess(principal.id);
  return access?.role || 'member';
}

// ── sign in: Connect-owned password ──

async function loginIndependent(req, res, email, password, principal) {
  if (principal.status !== 'active') throw new AppError('This account is not active. Please contact your administrator.', 403, 'ACCOUNT_INACTIVE');
  const ok = await identity.verifyPassword(principal.id, password);
  if (!ok) {
    await audit.record({
      actorPrincipalId: principal.id, action: 'auth.login_failed', targetType: 'principal', targetId: principal.id,
      outcome: 'failure', detail: { method: 'password' }, ip: req.ip,
    });
    throw new AppError('Email or password is not correct', 401, 'BAD_CREDENTIALS');
  }
  const { profile, session, selected } = await startSession(req, res, principal);
  await audit.record({
    workspaceId: selected, actorPrincipalId: principal.id, action: 'auth.login', targetType: 'principal',
    targetId: principal.id, detail: { method: 'password' }, ip: req.ip,
  });
  return res.json({ success: true, message: 'Login successful', data: { user: profile, sessionId: session.sessionId } });
}

// Legacy HRMS password-forwarding authentication is retired (Phase 2.16).
// HRMS-linked accounts now authenticate via the approved JWT handoff initiated from HRMS.
// Connect standalone accounts authenticate against Connect's own password hash.

async function login(req, res, next) {
  try {
    const email = normEmail(req.body?.email);
    const password = String(req.body?.password || '');
    if (!email || !password) throw new AppError('Enter your email and password', 400);

    // A Connect-owned account is checked here and nowhere else.
    const [local] = await pool.query(
      'SELECT * FROM connect_principals WHERE email = ? AND password_hash IS NOT NULL LIMIT 2', [email]);
    if (local.length > 1) throw new AppError('That email is set up more than once — contact your administrator', 409, 'AMBIGUOUS_EMAIL');
    if (local.length === 1) return await loginIndependent(req, res, email, password, local[0]);

    // No Connect-owned account: HRMS-linked accounts must use the HRMS sign-in (JWT handoff).
    throw new AppError('This account signs in through Sellspark HRMS. Use the HRMS sign-in.', 401, 'USE_HRMS_HANDOFF');
  } catch (err) { next(err); }
}

// ── refresh ──

async function refresh(req, res, next) {
  try {
    const token = req.cookies?.refresh_token;
    if (!token) return res.status(401).json({ success: false, message: 'No refresh token. Please log in.', code: 'NO_REFRESH_TOKEN' });

    let rotated;
    try {
      rotated = await sessions.rotate({ refreshToken: token, req });
    } catch (e) {
      clearTokenCookies(res);
      return res.status(e.statusCode || 401).json({ success: false, message: e.message, code: e.code || 'SESSION_INVALID' });
    }

    const principal = await identity.get(rotated.principalId);
    if (!principal || principal.status !== 'active') {
      await sessions.revoke(rotated.sessionId, 'principal_inactive');
      clearTokenCookies(res);
      return res.status(401).json({ success: false, message: 'Your account is not active. Please contact your administrator.', code: 'ACCOUNT_INACTIVE' });
    }

    // The selected workspace is re-checked here: a membership revoked since the
    // last refresh must not survive into a new access token.
    let workspaceId = rotated.workspaceId;
    if (workspaceId) {
      const m = await workspaces.membership(principal.id, workspaceId, { fresh: true });
      if (!m || m.status !== 'active' || m.workspace_status !== 'active') {
        workspaceId = null;
        await sessions.setWorkspace(rotated.sessionId, null);
      }
    }

    const tokenUser = { id: principal.id, email: principal.email, role: await roleFor(principal), first_name: '', last_name: '' };
    setTokenCookies(res, generateAccessToken(tokenUser, workspaceId, rotated.sessionId), rotated.refreshToken);
    res.json({
      success: true, message: 'Token refreshed',
      data: { user: await profileOf(principal, workspaceId), sessionId: rotated.sessionId },
    });
  } catch (err) { next(err); }
}

// ── logout / revoke ──

async function logout(req, res, next) {
  try {
    const token = req.cookies?.refresh_token;
    if (token) {
      try {
        const d = verifyRefreshToken(token);
        await sessions.revoke(d.sessionId, 'logout');
        // a session created before this phase lives in the old table
        await pool.query('UPDATE sessions SET revoked_at = NOW() WHERE id = ? AND revoked_at IS NULL', [d.sessionId]).catch(() => {});
      } catch { /* already gone */ }
    }
    clearTokenCookies(res);
    res.json({ success: true, message: 'Logged out successfully' });
  } catch (err) { next(err); }
}

// HRMS deactivated the account / changed the password → everything signed out
async function revokeAll(principalId) {
  await sessions.revokeAllForPrincipal(principalId, 'revoked_by_source');
  await pool.query('UPDATE sessions SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL', [principalId]).catch(() => {});
}

// ── me / workspace ──

async function me(req, res, next) {
  try {
    const principal = await identity.get(req.user.principalId);
    if (!principal) throw new AppError('User not found', 404);
    res.json({ success: true, data: { user: await profileOf(principal, req.user.workspaceId) } });
  } catch (err) { next(err); }
}

async function listWorkspaces(req, res, next) {
  try {
    res.json({ success: true, data: { workspaces: await workspaces.listForPrincipal(req.user.principalId) } });
  } catch (err) { next(err); }
}

async function selectWorkspace(req, res, next) {
  try {
    const workspaceId = String(req.body?.workspaceId || '');
    if (!workspaceId) throw new AppError('Choose a workspace', 400);

    const m = await workspaces.membership(req.user.principalId, workspaceId);
    if (!m || m.status !== 'active' || m.workspace_status !== 'active') {
      throw new AppError('You do not have access to that workspace.', 403, 'WORKSPACE_ACCESS_DENIED');
    }

    // A session may only ever point at a workspace its principal belongs to.
    const decoded = req.user.sessionId ? { sessionId: req.user.sessionId } : null;
    if (decoded) await sessions.setWorkspace(decoded.sessionId, workspaceId);
    else {
      // access token without a session claim (issued before this phase):
      // bind the workspace to the session named by the refresh cookie instead.
      const rt = req.cookies?.refresh_token;
      if (rt) { try { const d = verifyRefreshToken(rt); await sessions.setWorkspace(d.sessionId, workspaceId); } catch { /* ignore */ } }
    }

    const principal = await identity.get(req.user.principalId);
    const tokenUser = { id: principal.id, email: principal.email, role: await roleFor(principal), first_name: '', last_name: '' };
    setTokenCookies(res, generateAccessToken(tokenUser, workspaceId, req.user.sessionId || null), req.cookies?.refresh_token);
    res.json({ success: true, message: 'Workspace selected', data: { user: await profileOf(principal, workspaceId) } });
  } catch (err) { next(err); }
}

module.exports = {
  login, refresh, logout, me, revokeAll, listWorkspaces, selectWorkspace, profileOf,
};
