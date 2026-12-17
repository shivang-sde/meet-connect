// ─────────────────────────────────────────────────────────────
// src/middleware/workspace.js  —  workspace-scoped authorization (Phase 1)
// ─────────────────────────────────────────────────────────────
// requireWorkspace       the request must carry a workspace context
// requireWorkspaceAdmin  … and the caller must be WORKSPACE_ADMIN in it
// requirePlatformAdmin   platform operator only (provisioning)
// inWorkspace(':id')     the :id in the URL must be a workspace the caller
//                        actively belongs to; puts it on req.workspace
//
// Not belonging to a workspace answers 404, not 403, so the response does not
// confirm that someone else's workspace exists.
// ─────────────────────────────────────────────────────────────

const { AppError } = require('./errorHandler');
const workspaces = require('../services/workspaceService');
const audit = require('../services/auditService');
const { WORKSPACE_ROLES } = require('../config/workspace');

function requireWorkspace(req, res, next) {
  if (req.user?.workspaceId) return next();
  next(new AppError('Choose a workspace to continue.', 403, 'WORKSPACE_REQUIRED'));
}

function requireWorkspaceAdmin(req, res, next) {
  if (!req.user?.workspaceId) return next(new AppError('Choose a workspace to continue.', 403, 'WORKSPACE_REQUIRED'));
  if (req.user.workspaceRole !== WORKSPACE_ROLES.WORKSPACE_ADMIN) {
    audit.record({
      ...audit.fromReq(req), action: 'access.denied', targetType: 'workspace', targetId: req.user.workspaceId,
      outcome: 'denied', detail: { required: 'WORKSPACE_ADMIN', had: req.user.workspaceRole, path: req.path },
    });
    return next(new AppError('Only a workspace admin can do that.', 403, 'WORKSPACE_ADMIN_REQUIRED'));
  }
  next();
}

function requirePlatformAdmin(req, res, next) {
  if (req.user?.isPlatformAdmin) return next();
  audit.record({
    ...audit.fromReq(req), action: 'access.denied', targetType: 'platform', targetId: null,
    outcome: 'denied', detail: { required: 'PLATFORM_ADMIN', path: req.path },
  });
  next(new AppError('That is a platform administration action.', 403, 'PLATFORM_ADMIN_REQUIRED'));
}

/**
 * Loads the membership for a workspace id taken from the URL.
 * `role` optionally requires a workspace role on that specific workspace —
 * independent of whichever workspace the token happens to have selected.
 */
const inWorkspace = (param = 'id', role = null) => async (req, res, next) => {
  try {
    const workspaceId = String(req.params[param] || '');
    const membership = await workspaces.membership(req.user?.principalId, workspaceId);
    if (!membership || membership.status !== 'active' || membership.workspace_status !== 'active') {
      audit.record({
        ...audit.fromReq(req), action: 'access.denied', targetType: 'workspace', targetId: workspaceId,
        outcome: 'denied', detail: { path: req.path },
      });
      return next(new AppError('Workspace not found.', 404, 'WORKSPACE_NOT_FOUND'));
    }
    if (role && membership.role !== role) {
      audit.record({
        workspaceId, actorPrincipalId: req.user?.principalId || null, ip: req.ip,
        action: 'access.denied', targetType: 'workspace', targetId: workspaceId,
        outcome: 'denied', detail: { required: role, had: membership.role, path: req.path },
      });
      return next(new AppError('Only a workspace admin can do that.', 403, 'WORKSPACE_ADMIN_REQUIRED'));
    }
    req.workspace = {
      id: membership.workspace_id,
      name: membership.workspace_name,
      role: membership.role,
      status: membership.workspace_status,
    };
    next();
  } catch (err) { next(err); }
};

module.exports = { requireWorkspace, requireWorkspaceAdmin, requirePlatformAdmin, inWorkspace };
