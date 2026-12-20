// Phase 2C — mapping approval, correction, revocation and durable sync retry.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { v4: uuidv4 } = require('uuid');
const h = require('./helpers');
const cm = require('../src/services/companyMappingService');
const syncState = require('../src/services/directorySyncState');
const reconcile = require('../src/services/hrmsDirectoryReconcile');
const crmSync = require('../src/services/crmDirectorySync');
const hrmsSync = require('../src/services/hrmsDirectorySync');

let fakeHrms;
let fakeHrmsPort;
const hrmsMode = { fail: false, records: [] };

test.before(async () => {
  await h.ensureSchema();
  fakeHrms = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (hrmsMode.fail) {
      res.statusCode = 500;
      res.end(JSON.stringify({ message: 'HRMS unavailable' }));
      return;
    }
    res.end(JSON.stringify({ sourceSystem: 'HRMS', cursor: null, hasMore: false, records: hrmsMode.records }));
  });
  await new Promise((resolve) => fakeHrms.listen(0, '127.0.0.1', resolve));
  fakeHrmsPort = fakeHrms.address().port;
  process.env.HRMS_API_URL = `http://127.0.0.1:${fakeHrmsPort}`;
  process.env.HRMS_DIRECTORY_KEY = 'phase2c-test-key';
});

test.beforeEach(async () => {
  await h.truncateAll();
  hrmsMode.fail = false;
  hrmsMode.records = [];
});

test.after(async () => {
  if (fakeHrms) fakeHrms.close();
  await h.close();
});

async function tenant(system, ext = uuidv4()) {
  const id = uuidv4();
  await h.pool.query('INSERT INTO source_tenants (id, source_system, source_tenant_id, status) VALUES (?,?,?,?)',
    [id, system, ext, 'active']);
  return { id, ext };
}

async function fixture() {
  const ws = await h.makeWorkspace(`Phase2C ${uuidv4()}`);
  const hrms = await tenant('HRMS', `hrms-${uuidv4()}`);
  const crm = await tenant('CRM', `crm-${uuidv4()}`);
  const mapping = await cm.create({ workspaceId: ws.id, hrmsSourceTenantId: hrms.id, crmSourceTenantId: crm.id });
  return { ws, hrms, crm, mapping };
}

async function verifiedFixture() {
  const f = await fixture();
  f.mapping = await cm.verify({ mappingId: f.mapping.id, method: 'admin_verified' });
  return f;
}

async function seedUsers(f, { h1 = true, h2 = true, c1 = true } = {}) {
  if (h1 || h2) {
    const records = [];
    if (h1) records.push({ sourceUserId: 'h1', workEmail: `${uuidv4()}@h.test`, displayName: 'H One', status: 'ACTIVE', systemRole: 'EMPLOYEE' });
    if (h2) records.push({ sourceUserId: 'h2', workEmail: `${uuidv4()}@h.test`, displayName: 'H Two', status: 'ACTIVE', systemRole: 'EMPLOYEE' });
    await reconcile.reconcileSnapshot({ sourceTenantId: f.hrms.ext, records, complete: true, hasMore: false });
  }
  if (c1) {
    const res = await crmSync.syncSnapshot({
      sourceTenantId: f.crm.ext, syncId: `seed-${uuidv4()}`, batchId: `seed-${uuidv4()}`,
      complete: true, hasMore: false,
      records: [{ sourceUserId: 'c1', email: `${uuidv4()}@c.test`, displayName: 'C One', roleName: 'SALES', status: 'active' }],
    });
    assert.equal(res.outcome, 'success');
  }
}

test('mapping endpoints reject ordinary users and non-platform workspace admins', async () => {
  const f = await fixture();
  const platform = await h.makePrincipal({ platformAdmin: true });
  const pc = await h.cookiesFor(platform);
  const member = await h.makePrincipal();
  await h.addMember(f.ws.id, member.id, 'WORKSPACE_ADMIN');
  const mc = await h.cookiesFor(member, f.ws.id);

  for (const url of ['/api/admin/company-mappings', `/api/admin/company-mappings/${f.mapping.id}`, `/api/admin/company-mappings/${f.mapping.id}/sync-status`]) {
    const res = await h.request(h.app).get(url).set('Cookie', mc.header);
    assert.equal(res.status, 403, url);
    assert.equal(res.body.code, 'PLATFORM_ADMIN_REQUIRED');
  }
  const mutate = await h.request(h.app).post(`/api/admin/company-mappings/${f.mapping.id}/verify`)
    .set('Cookie', mc.header).send({ method: 'admin_verified' });
  assert.equal(mutate.status, 403);

  // A workspace admin cannot link a raw source tenant around company approval.
  const link = await h.request(h.app).post(`/api/workspaces/${f.ws.id}/sources`)
    .set('Cookie', mc.header).send({ sourceSystem: 'CRM', sourceTenantId: `crm-${uuidv4()}` });
  assert.equal(link.status, 403);
  assert.equal(link.body.code, 'PLATFORM_ADMIN_REQUIRED');

  const list = await h.request(h.app).get('/api/admin/company-mappings').set('Cookie', pc.header);
  assert.equal(list.status, 200);
  assert.ok(list.body.data.mappings.some((m) => m.id === f.mapping.id));
});

test('verification records actor, timestamp, source tenants, workspace and method', async () => {
  const f = await fixture();
  const platform = await h.makePrincipal({ platformAdmin: true });
  const pc = await h.cookiesFor(platform);
  const verified = await h.request(h.app).post(`/api/admin/company-mappings/${f.mapping.id}/verify`)
    .set('Cookie', pc.header).send({ method: 'admin_verified' });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(verified.body.data.mapping.verification_status, 'verified');

  const [[row]] = await h.pool.query(
    "SELECT * FROM audit_log WHERE action = 'company_mapping.verified' AND target_id = ? ORDER BY created_at DESC LIMIT 1",
    [f.mapping.id]);
  assert.ok(row);
  assert.equal(row.actor_principal_id, platform.id);
  assert.equal(row.workspace_id, f.ws.id);
  assert.ok(row.created_at);
  const d = typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail;
  assert.equal(d.workspaceId, f.ws.id);
  assert.equal(d.hrmsSourceTenantId, f.hrms.id);
  assert.equal(d.crmSourceTenantId, f.crm.id);
  assert.equal(d.verificationMethod, 'admin_verified');
  assert.equal(d.verificationStatus, 'verified');

  const [[stateCount]] = await h.pool.query('SELECT COUNT(*) AS n FROM directory_sync_state WHERE source_tenant_id IN (?,?)', [f.hrms.id, f.crm.id]);
  assert.equal(Number(stateCount.n), 2);
});

test('verified mapping is immutable until an explicit audited correction resets it to pending', async () => {
  const f = await verifiedFixture();
  const platform = await h.makePrincipal({ platformAdmin: true });
  const pc = await h.cookiesFor(platform);
  const ws2 = await h.makeWorkspace(`Correction target ${uuidv4()}`);
  const newCrm = await tenant('CRM', `crm-new-${uuidv4()}`);

  const editWs = await h.request(h.app).post(`/api/admin/company-mappings/${f.mapping.id}/workspace`)
    .set('Cookie', pc.header).send({ workspaceId: ws2.id });
  assert.equal(editWs.status, 409);
  assert.equal(editWs.body.code, 'MAPPING_NOT_EDITABLE');

  const editSource = await h.request(h.app).post(`/api/admin/company-mappings/${f.mapping.id}/source`)
    .set('Cookie', pc.header).send({ system: 'CRM', sourceTenantId: newCrm.id });
  assert.equal(editSource.status, 409);
  assert.equal(editSource.body.code, 'MAPPING_NOT_EDITABLE');

  const noReason = await h.request(h.app).post(`/api/admin/company-mappings/${f.mapping.id}/correct`)
    .set('Cookie', pc.header).send({ crmSourceTenantId: newCrm.id });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, 'CORRECTION_REASON_REQUIRED');

  const corrected = await h.request(h.app).post(`/api/admin/company-mappings/${f.mapping.id}/correct`)
    .set('Cookie', pc.header).send({ reason: 'Wrong CRM tenant, replace with the approved one', crmSourceTenantId: newCrm.id });
  assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
  assert.equal(corrected.body.data.mapping.verification_status, 'pending');
  assert.equal(corrected.body.data.mapping.crm_source_tenant_id, newCrm.id);
  assert.equal(corrected.body.data.mapping.workspace_id, f.ws.id);

  const [[oldLink]] = await h.pool.query('SELECT COUNT(*) AS n FROM workspace_source_links WHERE workspace_id = ? AND source_tenant_id = ?', [f.ws.id, f.crm.id]);
  assert.equal(Number(oldLink.n), 0, 'replaced tenant link is removed');

  const [[auditRow]] = await h.pool.query(
    "SELECT * FROM audit_log WHERE action = 'company_mapping.corrected' AND target_id = ? ORDER BY created_at DESC LIMIT 1", [f.mapping.id]);
  assert.ok(auditRow);
  assert.equal(auditRow.actor_principal_id, platform.id);
  const d = typeof auditRow.detail === 'string' ? JSON.parse(auditRow.detail) : auditRow.detail;
  assert.match(d.reason, /Wrong CRM tenant/);
  assert.equal(d.before.crmSourceTenantId, f.crm.id);
  assert.equal(d.after.crmSourceTenantId, newCrm.id);
  assert.equal(d.after.verificationStatus, 'pending');

  const reverified = await h.request(h.app).post(`/api/admin/company-mappings/${f.mapping.id}/verify`)
    .set('Cookie', pc.header).send({ method: 'admin_verified' });
  assert.equal(reverified.status, 200);
  const [links] = await h.pool.query('SELECT source_tenant_id FROM workspace_source_links WHERE workspace_id = ?', [f.ws.id]);
  assert.deepEqual(new Set(links.map((l) => l.source_tenant_id)), new Set([f.hrms.id, newCrm.id]));
});

test('first admin handoff bootstraps only its own single-source mapping and creates no cross-source relationship', async () => {
  const hrmsExt = `bootstrap-hrms-${uuidv4()}`;
  const crmExt = `bootstrap-crm-${uuidv4()}`;
  const hRes = await h.workspaces.ensureHandoffWorkspace({
    sourceSystem: 'HRMS', sourceTenantExternalId: hrmsExt, sub: 'boot-h-admin', isAdmin: true,
    email: 'boot-h-admin@phase2c.test', displayName: 'Bootstrap HRMS Admin',
  });
  const cRes = await h.workspaces.ensureHandoffWorkspace({
    sourceSystem: 'CRM', sourceTenantExternalId: crmExt, sub: 'boot-c-admin', isAdmin: true,
    email: 'boot-c-admin@phase2c.test', displayName: 'Bootstrap CRM Admin',
  });
  assert.notEqual(hRes.workspaceId, cRes.workspaceId, 'unlinked org admins do not share an unapproved workspace');
  const [[hm]] = await h.pool.query("SELECT * FROM company_mappings WHERE workspace_id = ?", [hRes.workspaceId]);
  const [[cmap]] = await h.pool.query("SELECT * FROM company_mappings WHERE workspace_id = ?", [cRes.workspaceId]);
  assert.equal(hm.verification_status, 'verified');
  assert.equal(hm.verification_method, 'bootstrap_handoff');
  assert.ok(hm.hrms_source_tenant_id);
  assert.equal(hm.crm_source_tenant_id, null, 'bootstrap creates only the HRMS side');
  assert.ok(cmap.crm_source_tenant_id);
  assert.equal(cmap.hrms_source_tenant_id, null, 'bootstrap creates only the CRM side');
  const [hLinks] = await h.pool.query('SELECT source_tenant_id FROM workspace_source_links WHERE workspace_id = ?', [hRes.workspaceId]);
  assert.equal(hLinks.length, 1);
  const [cLinks] = await h.pool.query('SELECT source_tenant_id FROM workspace_source_links WHERE workspace_id = ?', [cRes.workspaceId]);
  assert.equal(cLinks.length, 1);
});

test('pending, suspended and revoked mappings block handoff and directory sync without creating a fallback workspace', async () => {
  const wsCount = async () => Number((await h.pool.query('SELECT COUNT(*) AS n FROM connect_workspaces'))[0][0].n);
  const pending = await fixture();
  const before = await wsCount();
  await assert.rejects(
    () => h.workspaces.ensureHandoffWorkspace({ sourceSystem: 'HRMS', sourceTenantExternalId: pending.hrms.ext, sub: 'new-user', isAdmin: true }),
    (e) => e.code === 'company_mapping_not_verified');
  assert.equal(await wsCount(), before, 'pending mapping never creates another workspace');
  await assert.rejects(
    () => reconcile.reconcileSnapshot({ sourceTenantId: pending.hrms.ext, records: [], complete: true, hasMore: false }),
    (e) => e.code === 'company_mapping_not_verified');

  const verified = await verifiedFixture();
  await h.pool.query("UPDATE company_mappings SET status = 'suspended' WHERE id = ?", [verified.mapping.id]);
  await assert.rejects(
    () => h.workspaces.ensureHandoffWorkspace({ sourceSystem: 'HRMS', sourceTenantExternalId: verified.hrms.ext, sub: 'new-user', isAdmin: true }),
    (e) => e.code === 'company_mapping_not_verified');
  await assert.rejects(
    () => reconcile.reconcileSnapshot({ sourceTenantId: verified.hrms.ext, records: [], complete: true, hasMore: false }),
    (e) => e.code === 'company_mapping_not_verified');
  await h.pool.query("UPDATE company_mappings SET status = 'active' WHERE id = ?", [verified.mapping.id]);

  await cm.revoke({ mappingId: verified.mapping.id });
  await assert.rejects(
    () => h.workspaces.ensureHandoffWorkspace({ sourceSystem: 'CRM', sourceTenantExternalId: verified.crm.ext, sub: 'new-user', isAdmin: true }),
    (e) => e.code === 'company_mapping_not_verified');
  await assert.rejects(
    () => reconcile.reconcileSnapshot({ sourceTenantId: verified.hrms.ext, records: [], complete: true, hasMore: false }),
    (e) => e.code === 'company_mapping_not_verified');
  const state = await syncState.listForTenants([verified.hrms.id, verified.crm.id]);
  assert.equal(state.get(verified.hrms.id).status, 'blocked');
  assert.equal(state.get(verified.crm.id).status, 'blocked');
});

test('sync status is independent per source tenant and admin retry re-queues only the selected source', async () => {
  const f = await verifiedFixture();
  const platform = await h.makePrincipal({ platformAdmin: true });
  const pc = await h.cookiesFor(platform);

  await syncState.markSucceeded(f.hrms.id);
  await syncState.markFailed(f.crm.id, 'CRM export failed');
  const status = await h.request(h.app).get(`/api/admin/company-mappings/${f.mapping.id}/sync-status`).set('Cookie', pc.header);
  assert.equal(status.status, 200, JSON.stringify(status.body));
  const bySystem = Object.fromEntries(status.body.data.sources.map((s) => [s.sourceSystem, s]));
  assert.equal(bySystem.HRMS.status, 'succeeded');
  assert.ok(bySystem.HRMS.lastSuccessAt);
  assert.equal(bySystem.CRM.status, 'failed');
  assert.equal(bySystem.CRM.lastError, 'CRM export failed');
  assert.equal(bySystem.CRM.lastSuccessAt, null);

  const retry = await h.request(h.app).post(`/api/admin/company-mappings/${f.mapping.id}/sync`)
    .set('Cookie', pc.header).send({ sourceSystem: 'CRM' });
  assert.equal(retry.status, 202, JSON.stringify(retry.body));
  const after = Object.fromEntries(retry.body.data.sources.map((s) => [s.sourceSystem, s]));
  assert.equal(after.CRM.status, 'pending');
  assert.equal(after.HRMS.status, 'succeeded', 'HRMS status is not changed by a CRM retry');

  const again = await h.request(h.app).post(`/api/admin/company-mappings/${f.mapping.id}/sync`)
    .set('Cookie', pc.header).send({ sourceSystem: 'CRM' });
  assert.equal(again.status, 202);
  const [[rows]] = await h.pool.query('SELECT COUNT(*) AS n FROM directory_sync_state WHERE source_tenant_id IN (?,?)', [f.hrms.id, f.crm.id]);
  assert.equal(Number(rows.n), 2, 'retries are idempotent and create no duplicate state rows');
  const [[audit]] = await h.pool.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'company_mapping.sync_requested' AND target_id = ?", [f.mapping.id]);
  assert.equal(Number(audit.n), 2);
});

test('failed HRMS sync is observable, retryable, idempotent and never deactivates CRM users', async () => {
  const f = await verifiedFixture();
  await seedUsers(f);

  hrmsMode.fail = true;
  const failed = await hrmsSync.triggerForTenant(f.hrms.ext);
  assert.match(failed.error, /HRMS unavailable/);
  const states = await syncState.listForTenants([f.hrms.id, f.crm.id]);
  assert.equal(states.get(f.hrms.id).status, 'failed');
  assert.match(states.get(f.hrms.id).last_error, /HRMS unavailable/);
  assert.equal(states.get(f.hrms.id).last_success_at, null);
  assert.equal(states.get(f.crm.id).status, 'succeeded', 'CRM status stays independent');

  hrmsMode.fail = false;
  hrmsMode.records = [{ sourceUserId: 'h1', workEmail: 'h1@phase2c.test', displayName: 'H One', status: 'ACTIVE', systemRole: 'EMPLOYEE' }];
  const ok1 = await hrmsSync.triggerForTenant(f.hrms.ext);
  assert.equal(ok1.error, undefined, JSON.stringify(ok1));
  const after = (await syncState.listForTenants([f.hrms.id])) .get(f.hrms.id);
  assert.equal(after.status, 'succeeded');
  assert.ok(after.last_success_at);
  assert.equal(after.last_error, null);
  assert.equal(Number(after.retry_count), 0);

  const pid = await h.identity.verifiedPrincipalFor(f.hrms.id, 'h1');
  assert.ok(pid);
  const counts = async () => Number((await h.pool.query('SELECT COUNT(*) AS n FROM workspace_memberships WHERE workspace_id = ? AND principal_id = ?', [f.ws.id, pid]))[0][0].n);
  assert.equal(await counts(), 1);
  const ok2 = await hrmsSync.triggerForTenant(f.hrms.ext);
  assert.equal(ok2.error, undefined, JSON.stringify(ok2));
  assert.equal(await counts(), 1, 'repeated retry is idempotent');

  const cpid = await h.identity.verifiedPrincipalFor(f.crm.id, 'c1');
  assert.equal((await h.identity.get(cpid)).status, 'active');
  assert.equal((await h.workspaces.membership(cpid, f.ws.id, { fresh: true })).status, 'active');
});

test('incomplete snapshots never deactivate and one source cannot deactivate the other source users', async () => {
  const f = await verifiedFixture();
  await seedUsers(f);
  const pid = async (system, id) => {
    const tid = system === 'HRMS' ? f.hrms.id : f.crm.id;
    return h.identity.verifiedPrincipalFor(tid, id);
  };
  const active = async (p) => (await h.identity.get(p)).status === 'active'
    && (await h.workspaces.membership(p, f.ws.id, { fresh: true })).status === 'active';

  const h1 = await pid('HRMS', 'h1');
  const h2 = await pid('HRMS', 'h2');
  const c1 = await pid('CRM', 'c1');
  assert.ok(h1 && h2 && c1);

  await reconcile.reconcileSnapshot({ sourceTenantId: f.hrms.ext, records: [], complete: false, hasMore: true });
  await crmSync.syncSnapshot({
    sourceTenantId: f.crm.ext, syncId: `partial-${uuidv4()}`, batchId: `partial-${uuidv4()}`,
    records: [], complete: false, hasMore: true,
  });
  assert.ok(await active(h1) && await active(h2) && await active(c1), 'incomplete snapshots do not deactivate');

  await crmSync.syncSnapshot({
    sourceTenantId: f.crm.ext, syncId: `crm-empty-${uuidv4()}`, batchId: `crm-empty-${uuidv4()}`,
    records: [], complete: true, hasMore: false,
  });
  assert.equal((await h.identity.get(c1)).status, 'suspended');
  assert.ok(await active(h1) && await active(h2), 'CRM complete snapshot does not deactivate HRMS users');

  await crmSync.syncSnapshot({
    sourceTenantId: f.crm.ext, syncId: `crm-return-${uuidv4()}`, batchId: `crm-return-${uuidv4()}`,
    records: [{ sourceUserId: 'c1', email: 'c1@phase2c.test', displayName: 'C One', roleName: 'SALES', status: 'active' }],
    complete: true, hasMore: false,
  });
  assert.ok(await active(c1), 'CRM user can return safely');

  await reconcile.reconcileSnapshot({ sourceTenantId: f.hrms.ext, records: [], complete: true, hasMore: false });
  assert.equal((await h.identity.get(h1)).status, 'suspended');
  assert.equal((await h.identity.get(h2)).status, 'suspended');
  assert.ok(await active(c1), 'HRMS complete snapshot does not deactivate CRM users');
});
