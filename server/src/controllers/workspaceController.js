// ─────────────────────────────────────────────────────────────
// src/controllers/workspaceController.js  —  workspace administration (Phase 1)
// ─────────────────────────────────────────────────────────────
// Two surfaces, deliberately separate:
//
//   /api/workspaces/*   a signed-in principal working inside a workspace it
//                       belongs to. Membership management needs WORKSPACE_ADMIN
//                       *of that workspace* (middleware/workspace.js → inWorkspace).
//
//   /api/admin/*        platform provisioning (creating workspaces, registering
//                       principals and source tenants). Needs is_platform_admin,
//                       which is NOT a workspace role and cannot be granted
//                       through the membership API.
//
// Every privileged change is audited. Nothing here creates a workspace or a
// membership as a side effect of signing in, and no endpoint accepts a
// workspace id it has not verified.
// ─────────────────────────────────────────────────────────────

const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const audit = require('../services/auditService');
const identity = require('../services/identityService');
const workspaces = require('../services/workspaceService');
const { WORKSPACE_ROLES, isWorkspaceRole, MEMBERSHIP_STATUS } = require('../config/workspace');

const REMIND_MAX = 180;

// ── helpers ──

async function adminCount(workspaceId) {
  const [[r]] = await pool.query(
    "SELECT COUNT(*) AS n FROM workspace_memberships WHERE workspace_id = ? AND role = 'WORKSPACE_ADMIN' AND status = 'active'", [workspaceId]);
  return Number(r?.n || 0);
}

// A workspace must always keep one active admin, or nobody can administer it.
async function guardLastAdmin(workspaceId, principalId, { role, status }) {
  const [[m]] = await pool.query(
    'SELECT role, status FROM workspace_memberships WHERE workspace_id = ? AND principal_id = ?', [workspaceId, principalId]);
  if (!m) return;
  const stillAdmin = (role ?? m.role) === WORKSPACE_ROLES.WORKSPACE_ADMIN
    && (status ?? m.status) === MEMBERSHIP_STATUS.ACTIVE;
  const wasAdmin = m.role === WORKSPACE_ROLES.WORKSPACE_ADMIN && m.status === MEMBERSHIP_STATUS.ACTIVE;
  if (wasAdmin && !stillAdmin && (await adminCount(workspaceId)) <= 1) {
    throw new AppError('This is the only workspace admin — make someone else an admin first', 409, 'LAST_WORKSPACE_ADMIN');
  }
}

// ── workspace (any member) ──

async function mine(req, res, next) {
  try {
    res.json({ success: true, data: { workspaces: await workspaces.listForPrincipal(req.user.principalId) } });
  } catch (err) { next(err); }
}

async function one(req, res, next) {
  try {
    const [sources, members] = await Promise.all([
      workspaces.listSources(req.workspace.id),
      workspaces.listMembers(req.workspace.id),
    ]);
    res.json({
      success: true,
      data: {
        workspace: { ...req.workspace, sources, memberCount: members.filter((m) => m.status === 'active').length },
      },
    });
  } catch (err) { next(err); }
}

async function members(req, res, next) {
  try {
    res.json({ success: true, data: { members: await workspaces.listMembers(req.workspace.id) } });
  } catch (err) { next(err); }
}

async function sources(req, res, next) {
  try {
    if (!req.user?.isPlatformAdmin) throw new AppError('Viewing source mapping administration requires platform administration.', 403, 'PLATFORM_ADMIN_REQUIRED');
    res.json({ success: true, data: { sources: await workspaces.listSources(req.workspace.id) } });
  } catch (err) { next(err); }
}

// ── membership administration (WORKSPACE_ADMIN) ──

async function addMember(req, res, next) {
  try {
    const workspaceId = req.workspace.id;
    const role = req.body?.role ?? WORKSPACE_ROLES.MEMBER;
    if (!isWorkspaceRole(role)) throw new AppError('Only WORKSPACE_ADMIN and MEMBER exist as workspace roles', 400);

    let principalId = req.body?.principalId ? String(req.body.principalId) : null;
    let created = null;

    if (!principalId) {
      // Provision an independent Connect member: own password, no email merge.
      const email = String(req.body?.email || '').trim().toLowerCase();
      if (!email) throw new AppError('Give the person an email address, or the id of an existing Connect account', 400);
      const [[existing]] = await pool.query('SELECT id FROM connect_principals WHERE email = ? LIMIT 1', [email]);
      if (existing) {
        throw new AppError('A Connect account already uses that email — add it by principalId instead', 409, 'PRINCIPAL_EXISTS');
      }
      created = await identity.create({
        email,
        displayName: req.body?.displayName || req.body?.name || '',
        password: req.body?.password,
        independent: true,
      });
      principalId = created.id;
      await audit.record({
        workspaceId, ...audit.fromReq(req), action: 'principal.created', targetType: 'principal', targetId: principalId,
        detail: { email, independent: true },
      });
    } else {
      const p = await identity.get(principalId);
      if (!p) throw new AppError('That Connect account does not exist', 404);
    }

    const m = await workspaces.addMember({
      workspaceId, principalId, role, actorPrincipalId: req.user.principalId, ip: req.ip,
      status: MEMBERSHIP_STATUS.ACTIVE,
    });
    res.status(201).json({
      success: true, message: 'Member added',
      data: { membership: m, principal: await identity.get(principalId), created: !!created },
    });
  } catch (err) { next(err); }
}

async function updateMember(req, res, next) {
  try {
    const workspaceId = req.workspace.id;
    const principalId = String(req.params.principalId);
    const role = req.body?.role;
    const status = req.body?.status;
    if (role !== undefined && !isWorkspaceRole(role)) throw new AppError('Only WORKSPACE_ADMIN and MEMBER exist as workspace roles', 400);
    if (status !== undefined && !Object.values(MEMBERSHIP_STATUS).includes(status)) throw new AppError('Unknown membership status', 400);
    await guardLastAdmin(workspaceId, principalId, { role, status });
    const m = await workspaces.updateMember({
      workspaceId, principalId, role, status, actorPrincipalId: req.user.principalId, ip: req.ip,
    });
    res.json({ success: true, message: 'Membership updated', data: { membership: m } });
  } catch (err) { next(err); }
}

async function removeMember(req, res, next) {
  try {
    const workspaceId = req.workspace.id;
    const principalId = String(req.params.principalId);
    await guardLastAdmin(workspaceId, principalId, { status: MEMBERSHIP_STATUS.REVOKED });
    const m = await workspaces.revokeMember({ workspaceId, principalId, actorPrincipalId: req.user.principalId, ip: req.ip });
    res.json({ success: true, message: 'Membership revoked', data: { membership: m } });
  } catch (err) { next(err); }
}

async function linkSource(req, res, next) {
  try {
    // Linking a raw source tenant bypasses company mapping approval. Platform
    // administrators link sources through /api/admin/company-mappings.
    if (!req.user?.isPlatformAdmin) throw new AppError('Linking source tenants requires platform administration.', 403, 'PLATFORM_ADMIN_REQUIRED');
    const list = await workspaces.linkSource({
      workspaceId: req.workspace.id,
      sourceSystem: req.body?.sourceSystem,
      sourceTenantId: req.body?.sourceTenantId ?? req.body?.sourceTenant,
      actorPrincipalId: req.user.principalId,
      ip: req.ip,
    });
    res.status(201).json({ success: true, message: 'Source linked', data: { sources: list } });
  } catch (err) { next(err); }
}

async function unlinkSource(req, res, next) {
  try {
    if (!req.user?.isPlatformAdmin) throw new AppError('Unlinking source tenants requires platform administration.', 403, 'PLATFORM_ADMIN_REQUIRED');
    const list = await workspaces.unlinkSource({
      workspaceId: req.workspace.id, linkId: String(req.params.linkId),
      actorPrincipalId: req.user.principalId, ip: req.ip,
    });
    res.json({ success: true, message: 'Source unlinked', data: { sources: list } });
  } catch (err) { next(err); }
}

async function rename(req, res, next) {
  try {
    const w = await workspaces.update(req.workspace.id, { name: req.body?.name }, { actorPrincipalId: req.user.principalId, ip: req.ip });
    res.json({ success: true, message: 'Workspace updated', data: { workspace: { id: w.id, name: w.name, status: w.status } } });
  } catch (err) { next(err); }
}

// ── workspace settings (meeting reminders) ──

async function getMeetingSettings(req, res, next) {
  try {
    const row = await workspaces.meetingSettings(req.workspace.id);
    res.json({
      success: true,
      data: {
        remindMin: row ? Number(row.remind_min) : 10,
        remindEmail: row ? !!row.remind_email : true,
        remindNotify: row ? !!row.remind_notify : true,
        remindHost: row ? !!row.remind_host : true,
        canEdit: req.workspace.role === WORKSPACE_ROLES.WORKSPACE_ADMIN || !!req.user.permissions?.has('settings.edit'),
      },
    });
  } catch (err) { next(err); }
}

async function saveMeetingSettings(req, res, next) {
  try {
    const canEdit = req.workspace.role === WORKSPACE_ROLES.WORKSPACE_ADMIN || !!req.user.permissions?.has('settings.edit');
    if (!canEdit) throw new AppError('Only a workspace admin can change meeting settings', 403, 'WORKSPACE_ADMIN_REQUIRED');
    const b = req.body || {};
    const min = Number(b.remindMin);
    if (!Number.isInteger(min) || min < 0 || min > REMIND_MAX) throw new AppError(`Reminder: 0 to ${REMIND_MAX} minutes`, 400);
    const row = await workspaces.saveMeetingSettings(req.workspace.id, {
      remindMin: min, remindEmail: b.remindEmail !== false, remindNotify: b.remindNotify !== false,
      remindHost: b.remindHost !== false, updatedBy: req.user.principalId,
    });
    await audit.record({
      workspaceId: req.workspace.id, ...audit.fromReq(req), action: 'workspace.settings_changed',
      targetType: 'workspace', targetId: req.workspace.id, detail: { meetingReminders: true },
    });
    res.json({
      success: true, message: 'Saved',
      data: { remindMin: Number(row.remind_min), remindEmail: !!row.remind_email, remindNotify: !!row.remind_notify, remindHost: !!row.remind_host, canEdit: true },
    });
  } catch (err) { next(err); }
}

// ── platform provisioning (/api/admin) ──

async function adminListWorkspaces(req, res, next) {
  try {
    const list = await workspaces.listAll();
    const out = [];
    for (const w of list) {
      out.push({ ...w, sources: await workspaces.listSources(w.id) });
    }
    res.json({ success: true, data: { workspaces: out } });
  } catch (err) { next(err); }
}

async function adminOneWorkspace(req, res, next) {
  try {
    const w = await workspaces.requireWorkspace(String(req.params.id));
    res.json({
      success: true,
      data: {
        workspace: w,
        sources: await workspaces.listSources(w.id),
        members: await workspaces.listMembers(w.id),
      },
    });
  } catch (err) { next(err); }
}

/**
 * Provision a workspace: name, optionally one or both sources, and optionally
 * the first members. The whole operation is ONE database transaction
 * (workspaceService.provision) — a failure at any step leaves nothing behind,
 * so retrying the same request is safe.
 */
async function adminCreateWorkspace(req, res, next) {
  try {
    const result = await workspaces.provision({
      name: req.body?.name,
      sources: Array.isArray(req.body?.sources) ? req.body.sources : [],
      members: Array.isArray(req.body?.members) ? req.body.members : [],
      actorPrincipalId: req.user.principalId,
      ip: req.ip,
    });
    res.status(201).json({ success: true, message: 'Workspace provisioned', data: result });
  } catch (err) { next(err); }
}

async function adminCreatePrincipal(req, res, next) {
  try {
    const p = await identity.create({
      email: req.body?.email,
      displayName: req.body?.displayName || req.body?.name || '',
      password: req.body?.password,
      independent: req.body?.independent !== false,
    });
    await audit.record({
      ...audit.fromReq(req), action: 'principal.created', targetType: 'principal', targetId: p.id,
      detail: { email: p.email, independent: !!p.is_independent },
    });
    res.status(201).json({ success: true, data: { principal: p } });
  } catch (err) { next(err); }
}

async function adminGetPrincipal(req, res, next) {
  try {
    const p = await identity.get(String(req.params.id));
    if (!p) throw new AppError('Principal not found', 404);
    res.json({ success: true, data: { principal: p, identities: await identity.listExternal(p.id) } });
  } catch (err) { next(err); }
}

async function adminUpdatePrincipal(req, res, next) {
  try {
    const id = String(req.params.id);
    const p = await identity.get(id);
    if (!p) throw new AppError('Principal not found', 404);
    let out = p;
    if (req.body?.status !== undefined) {
      out = await identity.setStatus(id, req.body.status);
      await audit.record({
        ...audit.fromReq(req), action: 'principal.status_changed', targetType: 'principal', targetId: id,
        detail: { from: p.status, to: req.body.status },
      });
    }
    if (req.body?.isPlatformAdmin !== undefined) {
      out = await identity.setPlatformAdmin(id, !!req.body.isPlatformAdmin);
      await audit.record({
        ...audit.fromReq(req), action: 'principal.platform_admin_changed', targetType: 'principal', targetId: id,
        detail: { to: !!req.body.isPlatformAdmin },
      });
    }
    if (req.body?.password !== undefined) {
      await identity.setPassword(id, req.body.password);
      await require('../services/sessionService').revokeAllForPrincipal(id, 'password_changed');
      await audit.record({ ...audit.fromReq(req), action: 'principal.password_set', targetType: 'principal', targetId: id });
      out = await identity.get(id);
    }
    res.json({ success: true, message: 'Principal updated', data: { principal: out } });
  } catch (err) { next(err); }
}

// Register a source tenant without linking it yet (kept separate so linking is
// always an explicit, audited operation).
async function adminListSources(req, res, next) {
  try {
    const [rows] = await pool.query('SELECT * FROM source_tenants ORDER BY source_system, created_at');
    res.json({ success: true, data: { sourceTenants: rows } });
  } catch (err) { next(err); }
}

// Register a CRM source tenant (does not create a workspace or link).
async function adminRegisterCrmSourceTenant(req, res, next) {
  try {
    const sourceTenantId = String(req.body?.sourceTenantId || req.body?.sourceTenant || '').trim();
    if (!sourceTenantId || sourceTenantId.length > 191) throw new AppError('A source tenant id is needed (1-191 chars)', 400);
    const status = req.body?.status === 'inactive' ? 'inactive' : 'active';
    const result = await workspaces.registerCrmSourceTenant({
      sourceTenantId,
      status,
      actorPrincipalId: req.user.principalId,
      ip: req.ip,
    });
    res.status(201).json({ success: true, message: 'CRM source tenant registered', data: result });
  } catch (err) { next(err); }
}

// Link a registered CRM source tenant to an existing workspace.
async function adminLinkCrmSourceTenant(req, res, next) {
  try {
    const workspaceId = String(req.params.workspaceId);
    const sourceTenantId = String(req.body?.sourceTenantId || req.body?.sourceTenant || '').trim();
    if (!sourceTenantId) throw new AppError('A source tenant id is needed', 400);
    const sources = await workspaces.linkCrmSourceTenant({
      workspaceId,
      sourceTenantId,
      actorPrincipalId: req.user.principalId,
      ip: req.ip,
    });
    res.status(201).json({ success: true, message: 'CRM source tenant linked', data: { sources } });
  } catch (err) { next(err); }
}

// Register a CRM identity against an existing Connect principal (status pending).
async function adminRegisterCrmIdentity(req, res, next) {
  try {
    const principalId = String(req.params.principalId);
    const sourceTenantId = String(req.body?.sourceTenantId || req.body?.sourceTenant || '').trim();
    const sourceUserId = String(req.body?.sourceUserId || '').trim();
    if (!sourceTenantId) throw new AppError('A source tenant id is needed', 400);
    if (!sourceUserId) throw new AppError('A source user id is needed', 400);
    const row = await identity.registerCrmIdentity({
      principalId,
      sourceTenantId,
      sourceUserId,
      actorPrincipalId: req.user.principalId,
      verificationMethod: req.body?.verificationMethod || 'admin_link',
    });
    await audit.record({
      ...audit.fromReq(req), action: 'identity.crm_registered', targetType: 'identity', targetId: row.id,
      detail: { principalId, sourceTenantId, sourceUserId, verification_status: row.verification_status },
    });
    res.status(201).json({ success: true, message: 'CRM identity registered (pending verification)', data: { identity: row } });
  } catch (err) { next(err); }
}

async function adminLinkIdentity(req, res, next) {
  try {
    const principalId = String(req.params.id);
    const p = await identity.get(principalId);
    if (!p) throw new AppError('Principal not found', 404);
    const row = await identity.linkExternal({
      principalId,
      sourceTenantId: String(req.body?.sourceTenantId || ''),
      sourceUserId: req.body?.sourceUserId,
      verificationMethod: req.body?.verificationMethod || 'admin_link',
      verifiedBy: req.user.principalId,
      verified: req.body?.verified === true,
    });
    await audit.record({
      ...audit.fromReq(req), action: 'identity.linked', targetType: 'principal', targetId: principalId,
      detail: { identityId: row.id, verified: row.verification_status === 'verified' },
    });
    res.status(201).json({ success: true, message: 'Identity linked', data: { identity: row } });
  } catch (err) { next(err); }
}

async function adminVerifyIdentity(req, res, next) {
  try {
    const row = await identity.setIdentityVerification(String(req.params.id), {
      verified: req.body?.verified !== false,
      actorPrincipalId: req.user.principalId,
      method: req.body?.verificationMethod || 'admin_link',
    });
    await audit.record({
      ...audit.fromReq(req), action: 'identity.verification_changed', targetType: 'identity', targetId: row.id,
      detail: { principalId: row.principal_id, status: row.verification_status },
    });
    res.json({ success: true, message: 'Identity updated', data: { identity: row } });
  } catch (err) { next(err); }
}

async function adminRemoveIdentity(req, res, next) {
  try {
    await identity.removeIdentity(String(req.params.id));
    await audit.record({
      ...audit.fromReq(req), action: 'identity.removed', targetType: 'identity', targetId: String(req.params.id),
    });
    res.json({ success: true, message: 'Identity removed' });
  } catch (err) { next(err); }
}

async function adminAudit(req, res, next) {
  try {
    const limit = Math.min(Math.max(Number(req.query?.limit) || 50, 1), 500);
    const where = [];
    const vals = [];
    if (req.query?.workspaceId) { where.push('workspace_id = ?'); vals.push(String(req.query.workspaceId)); }
    if (req.query?.action) { where.push('action = ?'); vals.push(String(req.query.action)); }
    vals.push(limit);
    const [rows] = await pool.query(
      `SELECT id, workspace_id, actor_principal_id, action, target_type, target_id, outcome, detail, created_at
         FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`, vals);
    res.json({ success: true, data: { entries: rows } });
  } catch (err) { next(err); }
}

module.exports = {
  mine, one, members, sources, addMember, updateMember, removeMember, linkSource, unlinkSource, rename,
  getMeetingSettings, saveMeetingSettings,
  adminListWorkspaces, adminOneWorkspace, adminCreateWorkspace, adminCreatePrincipal,
  adminGetPrincipal, adminUpdatePrincipal, adminListSources, adminLinkIdentity,
  adminVerifyIdentity, adminRemoveIdentity, adminAudit,
  adminRegisterCrmSourceTenant, adminLinkCrmSourceTenant, adminRegisterCrmIdentity,
};
