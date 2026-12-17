// ─────────────────────────────────────────────────────────────
// src/controllers/crmAdminController.js  —  CRM integration administration (Phase 3.5)
// ─────────────────────────────────────────────────────────────
// Read-only views for the Connect administrator UI, on top of the Phase 3.3
// provisioning APIs and the Phase 3.4 directory-sync tables.
//
// Nothing here grants, verifies, revokes or reconciles anything:
//   listSourceTenants   registered CRM sources, their workspace link, counts
//   listIdentities      CRM-linked identities + lifecycle state from 3.4
//   listSyncBatches     what Connect actually received, and the outcome
//   listDiscrepancies   CRM records pending reconciliation, with the reason
//   searchPrincipals    find the existing principal an identity is registered to
//   unlinkSourceTenant  remove a CRM tenant ↔ workspace link (access is not granted)
//
// Directory discovery is not authorization: an unverified identity, a missing
// membership, or a non-active lifecycle all remain visible facts here and none
// of them is changed by reading or by linking.
//
// Every route lives under /api/admin, which is platform-admin only
// (middleware/workspace.js → requirePlatformAdmin). No workspace-scoped caller
// can reach these payloads.
// ─────────────────────────────────────────────────────────────

const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const workspaces = require('../services/workspaceService');

const MAX_IDENTITIES = 200;
const MAX_BATCHES = 50;
const MAX_DISCREPANCIES = 200;

const str = (v) => (v === null || v === undefined ? null : String(v));
const num = (v) => Number(v || 0);

// ── CRM source tenants ──

async function listSourceTenants(req, res, next) {
  try {
    const [rows] = await pool.query(
      `SELECT t.id, t.source_system, t.source_tenant_id, t.status, t.created_at, t.updated_at,
              l.id AS link_id, l.linked_at,
              w.id AS workspace_id, w.name AS workspace_name, w.status AS workspace_status,
              (SELECT COUNT(*) FROM external_identities e WHERE e.source_tenant_id = t.id) AS identity_count,
              (SELECT COUNT(*) FROM external_identities e WHERE e.source_tenant_id = t.id
                 AND e.verification_status = 'verified') AS verified_identity_count,
              (SELECT COUNT(*) FROM crm_directory_records d WHERE d.source_tenant_id = t.id) AS directory_record_count,
              (SELECT COUNT(*) FROM crm_directory_records d WHERE d.source_tenant_id = t.id
                 AND d.pending_reconciliation = 1) AS pending_reconciliation_count,
              (SELECT MAX(b.completed_at) FROM crm_directory_sync_batches b
                 WHERE b.source_tenant_id = t.id AND b.status IN ('completed','partial')) AS last_sync_completed_at
         FROM source_tenants t
         LEFT JOIN workspace_source_links l ON l.source_tenant_id = t.id
         LEFT JOIN connect_workspaces w ON w.id = l.workspace_id
        WHERE t.source_system = 'CRM'
        ORDER BY t.created_at DESC`,
    );

    res.json({
      success: true,
      data: {
        sourceTenants: rows.map((r) => ({
          id: str(r.id),
          sourceSystem: str(r.source_system),
          sourceTenantId: str(r.source_tenant_id),
          status: str(r.status),
          registeredAt: r.created_at,
          updatedAt: r.updated_at,
          link: r.link_id
            ? {
                linkId: str(r.link_id),
                linkedAt: r.linked_at,
                workspaceId: str(r.workspace_id),
                workspaceName: str(r.workspace_name),
                workspaceStatus: str(r.workspace_status),
              }
            : null,
          identityCount: num(r.identity_count),
          verifiedIdentityCount: num(r.verified_identity_count),
          directoryRecordCount: num(r.directory_record_count),
          pendingReconciliationCount: num(r.pending_reconciliation_count),
          lastSyncCompletedAt: r.last_sync_completed_at || null,
        })),
      },
    });
  } catch (err) { next(err); }
}

// ── CRM identities ──

async function listIdentities(req, res, next) {
  try {
    const [rows] = await pool.query(
      `SELECT e.id, e.source_user_id, e.verification_status, e.verification_method, e.verified_at, e.created_at,
              t.id AS source_tenant_row_id, t.source_tenant_id AS crm_tenant_id, t.status AS source_tenant_status,
              p.id AS principal_id, p.email AS principal_email, p.display_name AS principal_name, p.status AS principal_status,
              w.id AS workspace_id, w.name AS workspace_name, w.status AS workspace_status,
              m.status AS membership_status, m.role AS membership_role,
              d.lifecycle_status, d.pending_reconciliation, d.reconciliation_reason,
              d.source_updated_at, d.last_seen_at, d.last_sync_id
         FROM external_identities e
         JOIN source_tenants t ON t.id = e.source_tenant_id AND t.source_system = 'CRM'
         JOIN connect_principals p ON p.id = e.principal_id
         LEFT JOIN workspace_source_links l ON l.source_tenant_id = t.id
         LEFT JOIN connect_workspaces w ON w.id = l.workspace_id
         LEFT JOIN workspace_memberships m ON m.workspace_id = l.workspace_id AND m.principal_id = e.principal_id
         LEFT JOIN crm_directory_records d ON d.source_tenant_id = e.source_tenant_id AND d.source_user_id = e.source_user_id
        ORDER BY t.source_tenant_id, e.source_user_id
        LIMIT ?`,
      [MAX_IDENTITIES],
    );

    res.json({
      success: true,
      data: {
        identities: rows.map((r) => ({
          id: str(r.id),
          sourceUserId: str(r.source_user_id),
          crmTenant: {
            sourceTenantRowId: str(r.source_tenant_row_id),
            crmTenantId: str(r.crm_tenant_id),
            status: str(r.source_tenant_status),
          },
          principal: {
            id: str(r.principal_id),
            email: str(r.principal_email),
            displayName: str(r.principal_name),
            status: str(r.principal_status),
          },
          verification: {
            status: str(r.verification_status),
            method: r.verification_method ? String(r.verification_method) : null,
            verifiedAt: r.verified_at || null,
            registeredAt: r.created_at,
            // An identity is usable for handoff exchange only when verified. This
            // mirrors the exchange check; it does not change it.
            canCompleteHandoff: r.verification_status === 'verified'
              && r.principal_status === 'active'
              && r.membership_status === 'active'
              && r.workspace_status === 'active',
          },
          workspace: r.workspace_id
            ? {
                id: str(r.workspace_id),
                name: str(r.workspace_name),
                status: str(r.workspace_status),
                membershipStatus: str(r.membership_status),
                membershipRole: str(r.membership_role),
              }
            : null,
          lifecycle: r.lifecycle_status
            ? {
                status: str(r.lifecycle_status),
                pendingReconciliation: !!r.pending_reconciliation,
                reason: r.reconciliation_reason ? String(r.reconciliation_reason) : null,
                sourceUpdatedAt: r.source_updated_at || null,
                lastSeenAt: r.last_seen_at || null,
                lastSyncId: r.last_sync_id ? String(r.last_sync_id) : null,
              }
            : null,
        })),
        truncated: rows.length === MAX_IDENTITIES,
      },
    });
  } catch (err) { next(err); }
}

// ── directory synchronization batches ──

async function listSyncBatches(req, res, next) {
  try {
    const [rows] = await pool.query(
      `SELECT b.id, b.batch_key, b.sync_id, b.status, b.snapshot_complete, b.page_has_more,
              b.tenant_status, b.received_count, b.created_count, b.updated_count, b.unchanged_count,
              b.rejected_count, b.lifecycle_count, b.missing_count, b.pending_reconciliation,
              b.outcome, b.failure_reason, b.started_at, b.completed_at, b.updated_at,
              t.id AS source_tenant_row_id, t.source_tenant_id AS crm_tenant_id
         FROM crm_directory_sync_batches b
         JOIN source_tenants t ON t.id = b.source_tenant_id AND t.source_system = 'CRM'
        ORDER BY b.started_at DESC
        LIMIT ?`,
      [MAX_BATCHES],
    );

    res.json({
      success: true,
      data: {
        batches: rows.map((r) => ({
          id: str(r.id),
          batchKey: str(r.batch_key),
          syncId: str(r.sync_id),
          sourceTenant: { sourceTenantRowId: str(r.source_tenant_row_id), crmTenantId: str(r.crm_tenant_id) },
          status: str(r.status),
          outcome: r.outcome ? String(r.outcome) : null,
          snapshotComplete: !!r.snapshot_complete,
          hasMore: !!r.page_has_more,
          tenantStatus: r.tenant_status ? String(r.tenant_status) : null,
          counts: {
            received: num(r.received_count),
            created: num(r.created_count),
            updated: num(r.updated_count),
            unchanged: num(r.unchanged_count),
            rejected: num(r.rejected_count),
            lifecycle: num(r.lifecycle_count),
            missing: num(r.missing_count),
            pendingReconciliation: num(r.pending_reconciliation),
          },
          failureReason: r.failure_reason ? String(r.failure_reason) : null,
          startedAt: r.started_at,
          completedAt: r.completed_at || null,
          updatedAt: r.updated_at,
        })),
        truncated: rows.length === MAX_BATCHES,
      },
    });
  } catch (err) { next(err); }
}

// ── pending lifecycle discrepancies ──

async function listDiscrepancies(req, res, next) {
  try {
    const [rows] = await pool.query(
      `SELECT d.source_tenant_id, d.source_user_id, d.lifecycle_status, d.reconciliation_reason,
              d.source_updated_at, d.last_seen_at, d.last_sync_id, d.updated_at,
              t.source_tenant_id AS crm_tenant_id, t.status AS source_tenant_status,
              e.id AS identity_id, e.verification_status, e.principal_id,
              p.email AS principal_email, p.display_name AS principal_name, p.status AS principal_status
         FROM crm_directory_records d
         JOIN source_tenants t ON t.id = d.source_tenant_id AND t.source_system = 'CRM'
         LEFT JOIN external_identities e
                ON e.source_tenant_id = d.source_tenant_id AND e.source_user_id = d.source_user_id
         LEFT JOIN connect_principals p ON p.id = e.principal_id
        WHERE d.pending_reconciliation = 1
        ORDER BY d.updated_at DESC
        LIMIT ?`,
      [MAX_DISCREPANCIES],
    );

    res.json({
      success: true,
      data: {
        discrepancies: rows.map((r) => ({
          sourceTenant: { sourceTenantRowId: str(r.source_tenant_id), crmTenantId: str(r.crm_tenant_id), status: str(r.source_tenant_status) },
          sourceUserId: str(r.source_user_id),
          sourceLifecycle: str(r.lifecycle_status),
          reason: r.reconciliation_reason ? String(r.reconciliation_reason) : null,
          sourceUpdatedAt: r.source_updated_at || null,
          lastSeenAt: r.last_seen_at || null,
          lastSyncId: r.last_sync_id ? String(r.last_sync_id) : null,
          identity: r.identity_id
            ? {
                id: str(r.identity_id),
                verificationStatus: str(r.verification_status),
                principalId: str(r.principal_id),
                principalEmail: r.principal_email ? String(r.principal_email) : null,
                principalName: r.principal_name ? String(r.principal_name) : null,
                principalStatus: str(r.principal_status),
              }
            : null,
          // No revoke/suspend/transfer is offered: the product decision is open.
          actionRequired: 'administrator_policy_pending',
        })),
        truncated: rows.length === MAX_DISCREPANCIES,
      },
    });
  } catch (err) { next(err); }
}

// ── principal lookup (for registering an identity) ──

async function searchPrincipals(req, res, next) {
  try {
    const q = String(req.query?.q || '').trim().toLowerCase();
    if (q.length < 2) throw new AppError('Type at least 2 characters to search Connect accounts', 400);
    const like = `%${q.replace(/[%_]/g, '')}%`;
    const [rows] = await pool.query(
      `SELECT p.id, p.email, p.display_name, p.status, p.is_platform_admin,
              (SELECT COUNT(*) FROM workspace_memberships m WHERE m.principal_id = p.id AND m.status = 'active') AS active_memberships
         FROM connect_principals p
        WHERE LOWER(p.email) LIKE ? OR LOWER(COALESCE(p.display_name, '')) LIKE ?
        ORDER BY p.email
        LIMIT 20`,
      [like, like],
    );
    res.json({
      success: true,
      data: {
        principals: rows.map((r) => ({
          id: str(r.id),
          email: str(r.email),
          displayName: r.display_name ? String(r.display_name) : null,
          status: str(r.status),
          isPlatformAdmin: !!r.is_platform_admin,
          activeMemberships: num(r.active_memberships),
        })),
      },
    });
  } catch (err) { next(err); }
}

// ── unlink a CRM source tenant from its workspace ──

async function unlinkSourceTenant(req, res, next) {
  try {
    const linkId = String(req.params.linkId || '').trim();
    if (!linkId) throw new AppError('A link id is needed', 400);
    const [[link]] = await pool.query(
      `SELECT l.id, l.workspace_id, t.source_system, t.source_tenant_id
         FROM workspace_source_links l JOIN source_tenants t ON t.id = l.source_tenant_id
        WHERE l.id = ?`,
      [linkId],
    );
    if (!link || link.source_system !== 'CRM') throw new AppError('That CRM source link was not found', 404);
    await workspaces.unlinkCrmSourceTenant({
      workspaceId: link.workspace_id,
      linkId,
      actorPrincipalId: req.user.principalId,
      ip: req.ip,
    });
    res.json({
      success: true,
      message: 'CRM source tenant unlinked from the workspace. Identities and memberships were not changed.',
    });
  } catch (err) { next(err); }
}

module.exports = {
  listSourceTenants, listIdentities, listSyncBatches, listDiscrepancies,
  searchPrincipals, unlinkSourceTenant,
};
