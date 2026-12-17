const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const h = require('./helpers');

// ── Phase 3.5: the Connect administrator views for the CRM integration ──────
// These endpoints only read. The tests below also prove that reading changes
// no access: an identity stays pending, a membership stays what it was, and a
// lifecycle discrepancy stays pending.

const CRM_TENANT = 'crm-ux-tenant-1';
const HRMS_TENANT = 'hrms-ux-tenant-1';

let admin;
let outsider;
let workspace;
let workspace2;
let crmSourceRowId;
let principal;
let identityId;
let linkId;

const as = (who) => ({
  get: (url) => h.request(h.app).get(url).set('Cookie', who.cookie.header),
  post: (url, body) => h.request(h.app).post(url).set('Cookie', who.cookie.header).send(body),
  del: (url) => h.request(h.app).delete(url).set('Cookie', who.cookie.header),
});

test.before(async () => {
  await h.ensureSchema();
  await h.truncateAll();

  admin = await h.makePrincipal({ email: h.unique('crm-admin'), displayName: 'Platform Admin', platformAdmin: true });
  admin.cookie = await h.cookiesFor(admin);

  outsider = await h.makePrincipal({ email: h.unique('crm-outsider'), displayName: 'Workspace Member' });
  outsider.cookie = await h.cookiesFor(outsider);

  workspace = await h.makeWorkspace('CRM UX Workspace');
  workspace2 = await h.makeWorkspace('CRM UX Other Workspace');
  await h.addMember(workspace.id, admin.id);
  await h.addMember(workspace.id, outsider.id);

  // A CRM source tenant registered + linked through the existing Phase 3.3 APIs.
  const reg = await as(admin).post('/api/admin/source-tenants/crm', { sourceTenantId: CRM_TENANT });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  crmSourceRowId = reg.body.data.id;

  const link = await as(admin).post(`/api/admin/workspaces/${workspace.id}/source-tenants/crm`, { sourceTenantId: CRM_TENANT });
  assert.equal(link.status, 201, JSON.stringify(link.body));

  // An HRMS source tenant with one identity, to prove source isolation.
  const hrmsRowId = crypto.randomUUID();
  await h.pool.query(
    'INSERT INTO source_tenants (id, source_system, source_tenant_id, status) VALUES (?, ?, ?, ?)',
    [hrmsRowId, 'HRMS', HRMS_TENANT, 'active'],
  );
  const hrmsPrincipal = await h.makePrincipal({ email: h.unique('hrms-person') });
  const hrmsIdentityId = crypto.randomUUID();
  await h.pool.query(
    'INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status, verification_method) VALUES (?, ?, ?, ?, ?, ?)',
    [hrmsIdentityId, hrmsRowId, 'hrms-user-1', hrmsPrincipal.id, 'verified', 'hrms_directory'],
  );

  // A Connect principal for the CRM identity, a member of the linked workspace.
  principal = await h.makePrincipal({ email: h.unique('crm-person'), displayName: 'CRM Person' });
  await h.addMember(workspace.id, principal.id);

  const registered = await as(admin).post(`/api/admin/principals/${principal.id}/identities/crm`, {
    sourceTenantId: CRM_TENANT,
    sourceUserId: 'crm-user-1',
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  identityId = registered.body.data.identity.id;

  // Phase 3.4 state: a completed batch, and one record pending reconciliation.
  const batchId = crypto.randomUUID();
  await h.pool.query(
    `INSERT INTO crm_directory_sync_batches
       (id, source_tenant_id, batch_key, sync_id, status, snapshot_complete, page_has_more, tenant_status,
        received_count, created_count, updated_count, unchanged_count, rejected_count, lifecycle_count,
        missing_count, pending_reconciliation, outcome, started_at, completed_at)
     VALUES (?, ?, ?, ?, 'completed', 1, 0, 'active', 4, 1, 2, 1, 1, 1, 0, 1, 'success', NOW(), NOW())`,
    [batchId, crmSourceRowId, 'batch-ux-1', 'sync-ux-1'],
  );
  await h.pool.query(
    `INSERT INTO crm_directory_records
       (source_tenant_id, source_user_id, lifecycle_status, source_updated_at, last_sync_id, pending_reconciliation, reconciliation_reason)
     VALUES (?, ?, 'inactive', NOW(), 'sync-ux-1', 1, 'lifecycle_inactive')`,
    [crmSourceRowId, 'crm-user-1'],
  );
  await h.pool.query(
    `INSERT INTO crm_directory_records
       (source_tenant_id, source_user_id, lifecycle_status, last_sync_id, pending_reconciliation)
     VALUES (?, ?, 'active', 'sync-ux-1', 0)`,
    [crmSourceRowId, 'crm-user-2'],
  );
});

test.after(async () => { await h.close(); });

test('the CRM administration views require a signed-in platform administrator', async () => {
  for (const url of ['/api/admin/crm/source-tenants', '/api/admin/crm/identities',
    '/api/admin/crm/sync-batches', '/api/admin/crm/discrepancies']) {
    const anonymous = await h.request(h.app).get(url);
    assert.equal(anonymous.status, 401, `${url} without a session`);

    const denied = await as(outsider).get(url);
    assert.equal(denied.status, 403, `${url} for a non-admin`);
    assert.equal(denied.body.code, 'PLATFORM_ADMIN_REQUIRED');
  }
  const searchDenied = await as(outsider).get('/api/admin/principals?q=person');
  assert.equal(searchDenied.status, 403);
});

test('registered CRM source tenants are listed with their workspace link and counts', async () => {
  const res = await as(admin).get('/api/admin/crm/source-tenants');
  assert.equal(res.status, 200);

  const crm = res.body.data.sourceTenants.find((t) => t.sourceTenantId === CRM_TENANT);
  assert.ok(crm, 'the CRM tenant is listed');
  assert.equal(crm.sourceSystem, 'CRM');
  assert.equal(crm.status, 'active');
  assert.equal(crm.link.workspaceId, workspace.id);
  assert.equal(crm.link.workspaceName, 'CRM UX Workspace');
  assert.equal(crm.identityCount, 1);
  assert.equal(crm.verifiedIdentityCount, 0);
  assert.equal(crm.directoryRecordCount, 2);
  assert.equal(crm.pendingReconciliationCount, 1);
  assert.ok(crm.lastSyncCompletedAt, 'the last completed batch time is shown');

  // HRMS sources belong to the HRMS surface, not this one.
  assert.equal(res.body.data.sourceTenants.some((t) => t.sourceTenantId === HRMS_TENANT), false);
});

test('CRM identities show verification, membership and lifecycle without granting anything', async () => {
  const res = await as(admin).get('/api/admin/crm/identities');
  assert.equal(res.status, 200);

  assert.equal(res.body.data.identities.some((i) => i.sourceUserId === 'hrms-user-1'), false, 'HRMS identities are not shown here');

  const row = res.body.data.identities.find((i) => i.id === identityId);
  assert.ok(row);
  assert.equal(row.sourceUserId, 'crm-user-1');
  assert.equal(row.crmTenant.crmTenantId, CRM_TENANT);
  assert.equal(row.principal.id, principal.id);
  assert.equal(row.verification.status, 'pending');
  assert.equal(row.verification.canCompleteHandoff, false, 'a pending identity cannot complete handoff exchange');
  assert.equal(row.workspace.id, workspace.id);
  assert.equal(row.workspace.membershipStatus, 'active');
  assert.equal(row.lifecycle.status, 'inactive');
  assert.equal(row.lifecycle.pendingReconciliation, true);
  assert.equal(row.lifecycle.reason, 'lifecycle_inactive');

  // Reading did not verify the identity or reconcile the lifecycle.
  const [[after]] = await h.pool.query('SELECT verification_status FROM external_identities WHERE id = ?', [identityId]);
  assert.equal(after.verification_status, 'pending');
  const [[record]] = await h.pool.query(
    'SELECT pending_reconciliation FROM crm_directory_records WHERE source_tenant_id = ? AND source_user_id = ?',
    [crmSourceRowId, 'crm-user-1'],
  );
  assert.equal(record.pending_reconciliation, 1);
});

test('sync batches report what was received and how it ended', async () => {
  const res = await as(admin).get('/api/admin/crm/sync-batches');
  assert.equal(res.status, 200);

  const batch = res.body.data.batches.find((b) => b.batchKey === 'batch-ux-1');
  assert.ok(batch);
  assert.equal(batch.syncId, 'sync-ux-1');
  assert.equal(batch.status, 'completed');
  assert.equal(batch.outcome, 'success');
  assert.equal(batch.snapshotComplete, true);
  assert.equal(batch.hasMore, false);
  assert.deepEqual(batch.counts, {
    received: 4, created: 1, updated: 2, unchanged: 1, rejected: 1,
    lifecycle: 1, missing: 0, pendingReconciliation: 1,
  });
});

test('pending lifecycle discrepancies are listed with their source state', async () => {
  const res = await as(admin).get('/api/admin/crm/discrepancies');
  assert.equal(res.status, 200);

  const rows = res.body.data.discrepancies;
  assert.equal(rows.length, 1, 'only the pending record is listed');
  assert.equal(rows[0].sourceUserId, 'crm-user-1');
  assert.equal(rows[0].sourceLifecycle, 'inactive');
  assert.equal(rows[0].reason, 'lifecycle_inactive');
  assert.equal(rows[0].identity.verificationStatus, 'pending');
  assert.equal(rows[0].actionRequired, 'administrator_policy_pending');
});

test('principal lookup backs identity registration and validates its query', async () => {
  const short = await as(admin).get('/api/admin/principals?q=a');
  assert.equal(short.status, 400);

  const found = await as(admin).get(`/api/admin/principals?q=${encodeURIComponent('crm-person')}`);
  assert.equal(found.status, 200);
  const hit = found.body.data.principals.find((p) => p.id === principal.id);
  assert.ok(hit);
  assert.equal(hit.email, principal.email);
  assert.equal(hit.activeMemberships, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(hit, 'password_hash'), false);
});

test('duplicate registration and a second linking are refused, not silently accepted', async () => {
  const duplicateTenant = await as(admin).post('/api/admin/source-tenants/crm', { sourceTenantId: CRM_TENANT });
  assert.equal(duplicateTenant.status, 409);

  const secondLink = await as(admin).post(`/api/admin/workspaces/${workspace2.id}/source-tenants/crm`, { sourceTenantId: CRM_TENANT });
  assert.equal(secondLink.status, 409);

  const duplicateIdentity = await as(admin).post(`/api/admin/principals/${principal.id}/identities/crm`, {
    sourceTenantId: CRM_TENANT, sourceUserId: 'crm-user-1',
  });
  assert.equal(duplicateIdentity.status, 409);
});

test('unlinking a workspace removes the link only — identities and memberships stay', async () => {
  const list = await as(admin).get('/api/admin/crm/source-tenants');
  linkId = list.body.data.sourceTenants.find((t) => t.sourceTenantId === CRM_TENANT).link.linkId;

  const unknown = await as(admin).del(`/api/admin/crm/source-tenants/${crypto.randomUUID()}`);
  assert.equal(unknown.status, 404);

  const res = await as(admin).del(`/api/admin/crm/source-tenants/${linkId}`);
  assert.equal(res.status, 200);

  const after = await as(admin).get('/api/admin/crm/source-tenants');
  const crm = after.body.data.sourceTenants.find((t) => t.sourceTenantId === CRM_TENANT);
  assert.equal(crm.link, null, 'the link is gone');
  assert.equal(crm.identityCount, 1, 'the identity remains registered');

  const [[membership]] = await h.pool.query(
    'SELECT status FROM workspace_memberships WHERE workspace_id = ? AND principal_id = ?',
    [workspace.id, principal.id],
  );
  assert.equal(membership.status, 'active', 'no membership was revoked by unlinking');

  const identity = await as(admin).get('/api/admin/crm/identities');
  const row = identity.body.data.identities.find((i) => i.id === identityId);
  assert.equal(row.verification.status, 'pending', 'no verification happened');
  assert.equal(row.workspace, null, 'with no link there is no workspace association to show');
  assert.equal(row.verification.canCompleteHandoff, false);
});
