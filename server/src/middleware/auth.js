// ─────────────────────────────────────────────────────────────
// src/middleware/auth.js  —  signed in to Allatone Connect, and where?
// ─────────────────────────────────────────────────────────────
// Reads Connect's own access_token cookie, resolves the Connect principal, and
// then resolves the workspace context:
//
//   1. the workspace already selected in the token (`ws`), or
//   2. an X-Workspace-Id request header, or
//   3. the principal's only active membership (D-9).
//
// Whichever way a workspace id arrives, it is only CONTEXT: it is checked
// against an active membership here, on every request. A client cannot talk
// its way into a workspace it does not belong to, and a stale token for a
// workspace that has since been revoked is rejected.
//
// req.user = { principalId, userId, email, firstName, lastName, role, ownRole,
//              roleId, roleName, permissions:Set, isActive, isPlatformAdmin,
//              workspaceId, workspaceRole }
// req.user.userId stays the principal id, which for accounts carried over from
// before workspaces is the same id their old content already uses.
// ─────────────────────────────────────────────────────────────

const { verifyAccessToken } = require('../utils/token');
const { pool } = require('../config/db');
const { getAccess, CONNECT_MEMBER_PERMISSIONS, MEMBER_COLLAB_PERMISSIONS } = require('../services/accessService');
const { WORKSPACE_ROLES } = require('../config/workspace');
const identity = require('../services/identityService');
const workspaces = require('../services/workspaceService');
const { AppError } = require('./errorHandler');

function unauthorized(message = 'Not authenticated. Please log in.', code = null) {
  return new AppError(message, 401, code);
}

/**
 * The principal + workspace behind a cookie value, or throws.
 * Also used by the meeting join page, which works signed in or not.
 */
async function resolve(cookieHeader, workspaceHint = null) {
  const token = cookieHeader;
  if (!token) throw unauthorized();
  let decoded;
  try {
    decoded = verifyAccessToken(token);
  } catch (err) {
    if (err.name === 'TokenExpiredError') throw unauthorized('Token expired. Please refresh.', 'TOKEN_EXPIRED');
    throw unauthorized('Invalid token.');
  }

  const principal = await identity.get(decoded.userId);
  if (!principal) throw unauthorized('Your Connect account was not found. Please log in again.', 'ACCOUNT_REMOVED');
  if (principal.status !== 'active') {
    throw unauthorized('Your account is not active. Please contact your administrator.', 'ACCOUNT_INACTIVE');
  }

  // HRMS-derived business role and permission keys. Absent for an independent
  // Connect account, which is normal (it has no HRMS account behind it).
  const access = await getAccess(principal.id);
  if (access && access.isActive === false) {
    throw unauthorized('Your account is not active. Please contact your administrator.', 'ACCOUNT_INACTIVE');
  }

  // ── workspace context ──
  let workspaceId = decoded.ws || null;
  if (workspaceHint) workspaceId = String(workspaceHint);
  let membership = null;

  if (workspaceId) {
    membership = await workspaces.membership(principal.id, workspaceId);
    if (!membership || membership.status !== 'active' || membership.workspace_status !== 'active') {
      throw new AppError('You do not have access to that workspace.', 403, 'WORKSPACE_ACCESS_DENIED');
    }
  } else {
    const mine = await workspaces.listForPrincipal(principal.id);
    if (mine.length === 1) {
      membership = await workspaces.membership(principal.id, mine[0].id);
    }
    // 0 memberships → no workspace; more than one → the client must choose.
    // Neither is an error here: the scoped routes say what is missing.
  }

  // Every active workspace member (admin or ordinary MEMBER) has the ordinary
  // collaboration permissions: meetings, chat, calls, file sharing. A member
  // provisioned from a linked source (verified external identity) gets these
  // too, because its legacy HRMS projection carries no Connect permission keys.
  // Workspace administration stays gated by the membership role, never by
  // these keys; recording keeps its own permission and policy check.
  const permissions = new Set(access?.permissions || []);
  if (membership && membership.status === 'active') {
    if (membership.role === WORKSPACE_ROLES.WORKSPACE_ADMIN) {
      for (const key of CONNECT_MEMBER_PERMISSIONS) permissions.add(key);
    } else {
      const [[ext]] = await pool.query(
        "SELECT 1 AS ok FROM external_identities WHERE principal_id = ? AND verification_status = 'verified' LIMIT 1",
        [principal.id]);
      if (ext) {
        for (const key of MEMBER_COLLAB_PERMISSIONS) permissions.add(key);
      }
    }
  }

  return {
    principalId: principal.id,
    userId: principal.id,
    email: principal.email || decoded.email || null,
    firstName: decoded.first_name || '',
    lastName: decoded.last_name || '',
    role: access?.role || 'member',
    ownRole: access?.ownRole || null,
    roleId: access?.roleId || null,
    roleName: access?.roleName || null,
    permissions,
    isActive: true,
    sessionId: decoded.sid || null,
    isPlatformAdmin: !!principal.is_platform_admin,
    workspaceId: membership?.workspace_id || null,
    workspaceRole: membership?.role || null,
  };
}

function authenticate(req, res, next) {
  resolve(req.cookies?.access_token, req.get('x-workspace-id') || null)
    .then((user) => { req.user = user; next(); })
    .catch(next);
}

// Signed in? → req.user; not signed in (or a stale cookie) → guest.
async function optionalUser(req, res, next) {
  const token = req.cookies?.access_token;
  if (!token) return next();
  try {
    req.user = await resolve(token, req.get('x-workspace-id') || null);
  } catch { /* expired / invalid / no access → carry on as a guest */ }
  next();
}

module.exports = { authenticate, optionalUser, resolve };
