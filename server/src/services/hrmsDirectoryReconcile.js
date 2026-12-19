// ─────────────────────────────────────────────────────────────
// src/services/hrmsDirectoryReconcile.js  —  HRMS → Connect directory sync
// ─────────────────────────────────────────────────────────────
// Consumes HRMS directory snapshots (stable source identifiers only) and reconciles
// Connect principals, verified external identities and workspace memberships.
// Email is display-only and never used for matching.
// ─────────────────────────────────────────────────────────────

const { pool } = require('../config/db');
const identity = require('./identityService');
const workspaces = require('./workspaceService');
const sessions = require('./sessionService');
const { AppError } = require('../middleware/errorHandler');
const { WORKSPACE_ROLES } = require('../config/workspace');

const SOURCE_SYSTEM = 'HRMS';

// Explicit source-role policy. Unknown or missing roles fail closed, and the
// system account role is never provisioned into Connect. SUPER_ADMIN is a
// workspace admin only; it never grants a Connect platform-admin flag.
function classifySourceRole(record) {
  const raw = record?.systemRole ?? record?.system_role ?? record?.role ?? record?.roleName ?? record?.role_name;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { eligible: false, role: null, reason: 'missing_role' };
  }
  const role = String(raw).trim().toUpperCase().replace(/^ROLE_/, '');
  if (role === 'SYSTEM_ACCOUNT') return { eligible: false, role: null, reason: 'system_account' };
  if (role === 'ORG_ADMIN' || role === 'SUPER_ADMIN') {
    return { eligible: true, role: WORKSPACE_ROLES.WORKSPACE_ADMIN, reason: null };
  }
  if (role === 'EMPLOYEE' || role === 'ACCOUNTANT') {
    return { eligible: true, role: WORKSPACE_ROLES.MEMBER, reason: null };
  }
  return { eligible: false, role: null, reason: 'unsupported_role' };
}

async function ensureActiveMembership(workspaceId, principalId, role) {
  if (!workspaceId) return false;
  const current = await workspaces.membership(principalId, workspaceId, { fresh: true });
  const wantedRole = role || current?.role || WORKSPACE_ROLES.MEMBER;
  if (!current) {
    await workspaces.addMember({ workspaceId, principalId, role: wantedRole, status: 'active' });
    return true;
  }
  if (current.status !== 'active' || current.role !== wantedRole) {
    await workspaces.updateMember({ workspaceId, principalId, role: wantedRole, status: 'active' });
    return true;
  }
  return false;
}

function isActiveStatus(status) {
  return String(status || '').toUpperCase() === 'ACTIVE';
}

async function resolveSourceTenant(externalTenantId) {
  const ext = String(externalTenantId || '').trim();
  if (!ext) throw new AppError('sourceTenantId is required', 400);
  const [[row]] = await pool.query(
    'SELECT id, source_system, source_tenant_id, status FROM source_tenants WHERE source_system = ? AND source_tenant_id = ?',
    [SOURCE_SYSTEM, ext]);
  if (!row) throw new AppError('Unknown source tenant.', 404, 'unknown_source_tenant');
  return row;
}

async function linkedWorkspaceId(sourceTenantId) {
  const [[row]] = await pool.query(
    'SELECT workspace_id FROM workspace_source_links WHERE source_tenant_id = ?', [sourceTenantId]);
  return row ? row.workspace_id : null;
}

async function revokePrincipalAccess(principalId, reason) {
  if (!principalId) return;
  try { await identity.setStatus(principalId, 'suspended'); } catch (e) { /* may already be suspended */ }
  await sessions.revokeAllForPrincipal(principalId, reason || 'source_deactivated').catch(() => {});
}

async function revokeMembershipsForPrincipalInWorkspace(principalId, workspaceId, reason) {
  if (!principalId || !workspaceId) return;
  try {
    await workspaces.updateMember({ workspaceId, principalId, status: 'revoked' });
  } catch (e) {
    // not a member → nothing to revoke
  }
}

async function workspaceActive(workspaceId) {
  if (!workspaceId) return true;
  const [[w]] = await pool.query('SELECT status FROM connect_workspaces WHERE id = ?', [workspaceId]);
  return !w || w.status === 'active';
}

async function reconcileOne(sourceTenant, workspaceId, record, orgSuspended) {
  const sourceUserId = String(record?.sourceUserId || record?.source_user_id || '').trim();
  if (!sourceUserId) throw new AppError('sourceUserId is required for every record', 400);

  const result = { created: false, updated: false, suspended: false, revokedMembership: false };

  // find existing verified (or any) identity
  const [[existing]] = await pool.query(
    'SELECT id, principal_id, verification_status FROM external_identities WHERE source_tenant_id = ? AND source_user_id = ?',
    [sourceTenant.id, sourceUserId]);

  const active = isActiveStatus(record.status);
  const rolePolicy = classifySourceRole(record);

  // Organisation suspension takes precedence: never reactivate or grant access while suspended.
  if (orgSuspended) {
    if (existing) {
      await revokePrincipalAccess(existing.principal_id, 'organisation_suspended');
      if (workspaceId) await revokeMembershipsForPrincipalInWorkspace(existing.principal_id, workspaceId, 'organisation_suspended');
    }
    result.suspended = true;
    result.revokedMembership = true;
    result.updated = true;
    return result;
  }

  if (existing) {
    const principal = await identity.get(existing.principal_id);
    if (principal) {
      if (active && rolePolicy.eligible) {
        if (principal.status !== 'active') {
          await identity.setStatus(existing.principal_id, 'active').catch(() => {});
          result.updated = true;
        }
        // Keep an active employee in the shared workspace (reactivate after a
        // temporary suspension, reuse the existing membership row). Never
        // demote an existing workspace admin to MEMBER solely because the
        // current source role is not ORG_ADMIN.
        if (workspaceId) {
          const current = await workspaces.membership(existing.principal_id, workspaceId, { fresh: true });
          const keepAdmin = current?.role === WORKSPACE_ROLES.WORKSPACE_ADMIN
            && rolePolicy.role === WORKSPACE_ROLES.MEMBER;
          const effectiveRole = keepAdmin ? WORKSPACE_ROLES.WORKSPACE_ADMIN : rolePolicy.role;
          if (await ensureActiveMembership(workspaceId, existing.principal_id, effectiveRole)) {
            result.updated = true;
          }
        }
      } else {
        // Inactive/deleted, system account or unsupported role: revoke access.
        const reason = !active ? 'source_inactive' : (rolePolicy.reason || 'source_role_ineligible');
        await revokePrincipalAccess(existing.principal_id, reason);
        result.suspended = true;
        if (workspaceId) {
          await revokeMembershipsForPrincipalInWorkspace(existing.principal_id, workspaceId, reason);
          result.revokedMembership = true;
        }
      }
    }
    result.updated = true;
    return result;
  }

  // Never create a principal, identity or membership for excluded roles.
  if (!rolePolicy.eligible) {
    return result;
  }

  // create new principal + verified identity (HRMS is authoritative)
  const email = String(record.workEmail || record.work_email || '').trim().toLowerCase();
  if (!email || !email.includes('@')) {
    throw new AppError('workEmail is required to provision a principal', 400);
  }
  const displayName = String(record.displayName || record.display_name || '').trim();
  const principal = await identity.create({
    email,
    displayName: displayName || email,
    password: null,
    independent: false,
  });
  await identity.setStatus(principal.id, active ? 'active' : 'suspended').catch(() => {});

  await pool.execute(
    `INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status, verification_method, verified_at, verified_by)
     VALUES (?, ?, ?, ?, 'verified', 'directory_sync', NOW(), NULL)`,
    [require('uuid').v4(), sourceTenant.id, sourceUserId.slice(0, 191), principal.id]);

  // provision membership to linked workspace (active only if source active)
  if (workspaceId) {
    try {
      await workspaces.addMember({
        workspaceId,
        principalId: principal.id,
        role: rolePolicy.role,
        status: active ? 'active' : 'revoked',
      });
    } catch (e) {
      // idempotent: ignore duplicate
    }
  }

  if (!active) {
    await sessions.revokeAllForPrincipal(principal.id, 'source_inactive').catch(() => {});
    result.suspended = true;
  }
  result.created = true;
  return result;
}

async function reconcileSnapshot({ sourceTenantId: externalTenantId, records, complete, hasMore }) {
  const sourceTenant = await resolveSourceTenant(externalTenantId);
  const workspaceId = await linkedWorkspaceId(sourceTenant.id);

  // Missing-record detection (bulk suspension) is permitted ONLY when the snapshot
  // is explicitly marked complete AND has no further pages. Missing flags are never
  // treated as complete; invalid flag types are rejected.
  if (complete !== undefined && typeof complete !== 'boolean') {
    throw new AppError('complete must be a boolean', 400, 'invalid_request');
  }
  if (hasMore !== undefined && typeof hasMore !== 'boolean') {
    throw new AppError('hasMore must be a boolean', 400, 'invalid_request');
  }
  const pageHasMore = hasMore === true;
  const isComplete = complete === true && hasMore === false;

  const orgSuspended = !(await workspaceActive(workspaceId));

  const list = Array.isArray(records) ? records : [];
  const seen = new Set();
  let created = 0, updated = 0, suspended = 0, revokedMemberships = 0;

  for (const rec of list) {
    const r = await reconcileOne(sourceTenant, workspaceId, rec, orgSuspended);
    const sid = String((rec && (rec.sourceUserId || rec.source_user_id)) || '').trim();
    if (sid) seen.add(sid);
    if (r.created) created++;
    if (r.updated) updated++;
    if (r.suspended) suspended++;
    if (r.revokedMembership) revokedMemberships++;
  }

  // Missing-record detection ONLY after a complete, final snapshot. Never on a partial page.
  let missing = 0;
  if (isComplete) {
    const [existingIds] = await pool.query(
      `SELECT source_user_id, principal_id FROM external_identities WHERE source_tenant_id = ? AND verification_status = 'verified'`,
      [sourceTenant.id]);
    for (const row of existingIds) {
      if (seen.has(String(row.source_user_id))) continue;
      missing++;
      await revokePrincipalAccess(row.principal_id, 'source_missing');
      if (workspaceId) {
        await revokeMembershipsForPrincipalInWorkspace(row.principal_id, workspaceId, 'source_missing');
      }
    }
  }

  return {
    sourceTenantId: externalTenantId,
    workspaceId,
    processed: list.length,
    created,
    updated,
    suspended,
    revokedMemberships,
    missing,
    complete: isComplete,
    hasMore: pageHasMore,
  };
}

async function suspendOrganisation(externalTenantId) {
  const sourceTenant = await resolveSourceTenant(externalTenantId);
  const workspaceId = await linkedWorkspaceId(sourceTenant.id);

  const [rows] = await pool.query(
    `SELECT principal_id FROM external_identities WHERE source_tenant_id = ? AND verification_status = 'verified'`,
    [sourceTenant.id]);

  let count = 0;
  for (const row of rows) {
    await revokePrincipalAccess(row.principal_id, 'organisation_suspended');
    if (workspaceId) {
      await revokeMembershipsForPrincipalInWorkspace(row.principal_id, workspaceId, 'organisation_suspended');
    }
    count++;
  }

  // also suspend the workspace itself
  if (workspaceId) {
    try { await workspaces.update(workspaceId, { status: 'suspended' }, { actorPrincipalId: null }); } catch (e) { /* ignore */ }
  }

  return { sourceTenantId: externalTenantId, workspaceId, affectedPrincipals: count };
}

async function cleanupExpiredReplayRecords() {
  const [res] = await pool.execute(
    "DELETE FROM handoff_replay_records WHERE expires_at < UTC_TIMESTAMP() - INTERVAL 180 SECOND");
  return res && typeof res.affectedRows === 'number' ? res.affectedRows : 0;
}

module.exports = {
  reconcileSnapshot,
  suspendOrganisation,
  cleanupExpiredReplayRecords,
  resolveSourceTenant,
};
