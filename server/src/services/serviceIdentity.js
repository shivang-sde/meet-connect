// ─────────────────────────────────────────────────────────────
// src/services/serviceIdentity.js  —  source tenant / user resolution (Phase 5.1)
// ─────────────────────────────────────────────────────────────
// Read-only lookups that later phases build on. A service credential names a
// source system and a source tenant; the tenant becomes a Connect workspace
// only through the existing workspace_source_links row, and a source user
// becomes a Connect principal only through an existing verified
// external_identities row.
//
// Nothing in this file creates, repairs or provisions anything. An unmapped
// tenant or an unknown source user is a normal answer, not an error, and it
// grants nothing.
// ─────────────────────────────────────────────────────────────

const { pool } = require('../config/db');

/**
 * The registered source tenant and the workspace it is linked to, if any.
 * Returns null when the tenant was never registered for that source system.
 */
async function tenantContext({ sourceSystem, sourceTenantId }) {
  const system = String(sourceSystem || '').toUpperCase();
  const ext = String(sourceTenantId || '').trim();
  if (!ext || !['HRMS', 'CRM'].includes(system)) return null;

  const [[row]] = await pool.query(
    `SELECT t.id AS tenant_row_id, t.source_system, t.source_tenant_id, t.status AS tenant_status,
            l.workspace_id, w.name AS workspace_name, w.status AS workspace_status
       FROM source_tenants t
       LEFT JOIN workspace_source_links l ON l.source_tenant_id = t.id
       LEFT JOIN connect_workspaces w ON w.id = l.workspace_id
      WHERE t.source_system = ? AND t.source_tenant_id = ?`,
    [system, ext],
  );
  if (!row) return null;

  return {
    tenantRowId: row.tenant_row_id,
    sourceSystem: row.source_system,
    sourceTenantId: row.source_tenant_id,
    tenantStatus: row.tenant_status,
    workspace: row.workspace_id
      ? { id: row.workspace_id, name: row.workspace_name, status: row.workspace_status }
      : null,
  };
}

/**
 * The Connect principal behind a source user, with that principal's membership
 * in the tenant's workspace. Read-only; an unknown user returns status 'unmapped'.
 *
 * An email address is never used here: the mapping must already exist.
 */
async function resolveSourceUser({ sourceSystem, sourceTenantId, sourceUserId }) {
  const system = String(sourceSystem || '').toUpperCase();
  const ext = String(sourceTenantId || '').trim();
  const user = String(sourceUserId || '').trim();
  if (!ext || !user || !['HRMS', 'CRM'].includes(system)) return { status: 'unmapped' };

  const [[row]] = await pool.query(
    `SELECT e.verification_status, e.principal_id, p.status AS principal_status,
            m.status AS membership_status, m.role AS membership_role
       FROM source_tenants t
       JOIN external_identities e ON e.source_tenant_id = t.id AND e.source_user_id = ?
       JOIN connect_principals p ON p.id = e.principal_id
       LEFT JOIN workspace_source_links l ON l.source_tenant_id = t.id
       LEFT JOIN workspace_memberships m ON m.workspace_id = l.workspace_id AND m.principal_id = e.principal_id
      WHERE t.source_system = ? AND t.source_tenant_id = ?
      LIMIT 1`,
    [user, system, ext],
  );
  if (!row) return { status: 'unmapped' };

  return {
    status: row.verification_status,           // pending | verified | revoked
    principalId: row.principal_id,
    principalStatus: row.principal_status,
    membership: row.membership_status ? { status: row.membership_status, role: row.membership_role } : null,
  };
}

module.exports = { tenantContext, resolveSourceUser };
