// Phase 3.5-A local verification seed (throwaway). Points the Connect services at a
// separate local database and creates the states the admin screens must show.
process.env.TEST_DB_NAME = process.env.TEST_DB_NAME || 'allatone_connect_verify';
const h = require('../server/test/helpers');
const crypto = require('crypto');

(async () => {
  await h.ensureSchema();
  await h.truncateAll();

  const admin = await h.makePrincipal({ email: 'verify-admin@local.test', displayName: 'Verify Admin', platformAdmin: true, password: 'VerifyPass123!' });
  const member = await h.makePrincipal({ email: 'verify-member@local.test', displayName: 'Verify Member', password: 'VerifyPass123!' });
  const crmPerson = await h.makePrincipal({ email: 'verify-crm-person@local.test', displayName: 'CRM Person', password: 'VerifyPass123!' });
  const crmVerified = await h.makePrincipal({ email: 'verify-crm-verified@local.test', displayName: 'CRM Verified', password: 'VerifyPass123!' });

  const ws = await h.makeWorkspace('Verify Workspace');
  await h.addMember(ws.id, admin.id, 'WORKSPACE_ADMIN');
  await h.addMember(ws.id, member.id, 'MEMBER');
  await h.addMember(ws.id, crmPerson.id, 'MEMBER');
  await h.addMember(ws.id, crmVerified.id, 'MEMBER');

  const linked = await h.workspaces.registerCrmSourceTenant({ sourceTenantId: 'crm-verify-tenant-a' });
  await h.workspaces.linkCrmSourceTenant({ workspaceId: ws.id, sourceTenantId: 'crm-verify-tenant-a' });
  await h.workspaces.registerCrmSourceTenant({ sourceTenantId: 'crm-verify-tenant-b' });

  await h.identity.registerCrmIdentity({ principalId: crmPerson.id, sourceTenantId: 'crm-verify-tenant-a', sourceUserId: 'crm-user-pending' });
  const verified = await h.identity.registerCrmIdentity({ principalId: crmVerified.id, sourceTenantId: 'crm-verify-tenant-a', sourceUserId: 'crm-user-verified' });
  await h.identity.setIdentityVerification(verified.id, { verified: true, actorPrincipalId: admin.id, method: 'admin_link' });

  const row = await h.pool.query('SELECT id FROM source_tenants WHERE source_tenant_id = ?', ['crm-verify-tenant-a']);
  const sourceRowId = row[0][0].id;

  await h.pool.query(
    `INSERT INTO crm_directory_sync_batches
       (id, source_tenant_id, batch_key, sync_id, status, snapshot_complete, page_has_more, tenant_status,
        received_count, created_count, updated_count, unchanged_count, rejected_count, lifecycle_count,
        missing_count, pending_reconciliation, outcome, started_at, completed_at)
     VALUES (?, ?, 'verify-batch-1', 'verify-sync-1', 'completed', 1, 0, 'active', 5, 2, 2, 1, 1, 1, 0, 1, 'success', NOW() - INTERVAL 2 HOUR, NOW() - INTERVAL 2 HOUR)`,
    [crypto.randomUUID(), sourceRowId],
  );
  await h.pool.query(
    `INSERT INTO crm_directory_sync_batches
       (id, source_tenant_id, batch_key, sync_id, status, snapshot_complete, page_has_more, tenant_status,
        received_count, created_count, updated_count, unchanged_count, rejected_count, lifecycle_count,
        missing_count, pending_reconciliation, outcome, started_at, completed_at)
     VALUES (?, ?, 'verify-batch-2', 'verify-sync-2', 'partial', 0, 1, 'active', 3, 0, 1, 1, 1, 0, 0, 0, 'partial', NOW() - INTERVAL 1 HOUR, NOW() - INTERVAL 1 HOUR)`,
    [crypto.randomUUID(), sourceRowId],
  );
  await h.pool.query(
    `INSERT INTO crm_directory_records
       (source_tenant_id, source_user_id, lifecycle_status, source_updated_at, last_sync_id, pending_reconciliation, reconciliation_reason)
     VALUES (?, 'crm-user-pending', 'inactive', NOW(), 'verify-sync-1', 1, 'lifecycle_inactive')`,
    [sourceRowId],
  );
  await h.pool.query(
    `INSERT INTO crm_directory_records
       (source_tenant_id, source_user_id, lifecycle_status, last_sync_id, pending_reconciliation)
     VALUES (?, 'crm-user-verified', 'active', 'verify-sync-1', 0)`,
    [sourceRowId],
  );

  // an HRMS source + identity: must never appear in the CRM administration views
  const hrmsRow = crypto.randomUUID();
  await h.pool.query('INSERT INTO source_tenants (id, source_system, source_tenant_id, status) VALUES (?, ?, ?, ?)',
    [hrmsRow, 'HRMS', 'hrms-verify-tenant', 'active']);
  await h.pool.query(
    'INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status, verification_method) VALUES (?, ?, ?, ?, ?, ?)',
    [crypto.randomUUID(), hrmsRow, 'hrms-user-1', member.id, 'verified', 'hrms_directory'],
  );

  console.log(JSON.stringify({
    database: 'allatone_connect_verify',
    workspace: ws.id,
    accounts: {
      admin: 'verify-admin@local.test / VerifyPass123!',
      member: 'verify-member@local.test / VerifyPass123!',
    },
    linkedTenant: 'crm-verify-tenant-a',
    unlinkedTenant: 'crm-verify-tenant-b',
  }, null, 2));
  await h.close();
})().catch((err) => { console.error(err); process.exit(1); });
