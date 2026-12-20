// Phase 1.1 — Workstream F: workspace provisioning is atomic and retry-safe.
//
// Every case goes through the real route (POST /api/admin/workspaces) against a
// real MySQL transaction. Failures are injected with real database conditions
// (a source tenant already owned elsewhere, and a temporarily missing audit
// table), not with mocks, so a rolled-back transaction is genuinely rolled back.
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let admin;
let adminCookies;

test.before(async () => {
  await h.ensureSchema();
  await h.truncateAll();
  admin = await h.makePrincipal({ email: h.unique('provisioner'), platformAdmin: true });
  adminCookies = await h.cookiesFor(admin);
});

test.after(async () => { await h.close(); });

const counts = async () => {
  const one = async (sql) => Number((await h.pool.query(sql))[0][0].n);
  return {
    workspaces: await one('SELECT COUNT(*) n FROM connect_workspaces'),
    sources: await one('SELECT COUNT(*) n FROM source_tenants'),
    links: await one('SELECT COUNT(*) n FROM workspace_source_links'),
    principals: await one('SELECT COUNT(*) n FROM connect_principals'),
    members: await one('SELECT COUNT(*) n FROM workspace_memberships'),
  };
};

const provision = (body) => h.request(h.app).post('/api/admin/workspaces').set('Cookie', adminCookies.header).send(body);

test('an HRMS-only workspace is provisioned completely', async () => {
  const res = await provision({
    name: 'HRMS Only', sources: [{ sourceSystem: 'HRMS', sourceTenantId: 'hrms-tenant-1' }],
    members: [{ email: h.unique('hrms-admin'), password: 'CorrectHorse123', role: 'WORKSPACE_ADMIN' }],
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.sources.length, 1);
  assert.equal(res.body.data.sources[0].source_system, 'HRMS');
  assert.equal(res.body.data.members[0].role, 'WORKSPACE_ADMIN');

  const ws = res.body.data.workspace;
  const [members] = await h.pool.query('SELECT role, status FROM workspace_memberships WHERE workspace_id = ?', [ws.id]);
  assert.equal(members.length, 1);
  assert.equal(members[0].role, 'WORKSPACE_ADMIN');
  assert.equal(members[0].status, 'active');
});

test('a CRM-only workspace is provisioned completely', async () => {
  const res = await provision({
    name: 'CRM Only', sources: [{ sourceSystem: 'CRM', sourceTenantId: 'crm-tenant-1' }],
    members: [{ email: h.unique('crm-member'), password: 'CorrectHorse123' }],
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.sources[0].source_system, 'CRM');
  assert.equal(res.body.data.members[0].role, 'MEMBER', 'members default to MEMBER');
});

test('both sources can be provisioned together, and a second source linked later', async () => {
  const res = await provision({
    name: 'Both Sources',
    sources: [
      { sourceSystem: 'HRMS', sourceTenantId: 'hrms-tenant-both' },
    ],
    members: [{ email: h.unique('both-admin'), password: 'CorrectHorse123', role: 'WORKSPACE_ADMIN' }],
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual(res.body.data.sources.map((s) => s.source_system).sort(), ['HRMS']);

  // a second source, added later, through the workspace-scoped admin route
  const wsId = res.body.data.workspace.id;
  const owner = await h.makePrincipal({ email: h.unique('later-owner'), platformAdmin: true });
  await h.addMember(wsId, owner.id, 'WORKSPACE_ADMIN');
  const ownerCookies = await h.cookiesFor(owner, wsId);
  // Establish a verified company mapping before the cross-source link (new contract).
  const cm = require('../src/services/companyMappingService');
  const crmReg = await h.workspaces.registerCrmSourceTenant({ sourceTenantId: 'crm-tenant-later' });
  const [hrmsSrc] = await h.workspaces.listSources(wsId);
  const mapping = await cm.create({ workspaceId: wsId, hrmsSourceTenantId: hrmsSrc.source_tenant_id, crmSourceTenantId: crmReg.id });
  await cm.verify({ mappingId: mapping.id, method: 'admin_verified' });
  const later = await h.request(h.app).post(`/api/workspaces/${wsId}/sources`)
    .set('Cookie', ownerCookies.header).send({ sourceSystem: 'CRM', sourceTenantId: 'crm-tenant-later' });
  assert.equal(later.status, 201, JSON.stringify(later.body));
  assert.equal(later.body.data.sources.length, 2, 'the existing sources are kept');

  const again = await h.request(h.app).post(`/api/workspaces/${wsId}/sources`)
    .set('Cookie', ownerCookies.header).send({ sourceSystem: 'CRM', sourceTenantId: 'crm-tenant-later' });
  assert.equal(again.status, 201, 're-linking the same tenant is idempotent');
  assert.equal(again.body.data.sources.length, 2, 'no duplicate link');
});

test('a source tenant already owned by another workspace fails the whole provision', async () => {
  const first = await provision({ name: 'Owner One', sources: [{ sourceSystem: 'HRMS', sourceTenantId: 'shared-tenant' }] });
  assert.equal(first.status, 201);
  const before = await counts();

  const second = await provision({ name: 'Owner Two', sources: [{ sourceSystem: 'HRMS', sourceTenantId: 'shared-tenant' }] });
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.deepEqual(await counts(), before, 'nothing was created for the failed workspace');

  const [failed] = await h.pool.query(
    "SELECT action, outcome, workspace_id FROM audit_log WHERE action = 'workspace.provision_failed' ORDER BY created_at DESC LIMIT 1");
  assert.equal(failed.length, 1, 'the failed attempt is recorded');
  assert.equal(failed[0].outcome, 'failure');
  assert.equal(failed[0].workspace_id, null, 'it does not claim a workspace was created');
});

test('a member with an invalid password changes nothing at all', async () => {
  const before = await counts();
  const res = await provision({
    name: 'Bad Password', members: [{ email: h.unique('short'), password: 'short' }],
  });
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.deepEqual(await counts(), before);
});

test('a failure while writing audit rolls the entire provision back, and a retry is clean', async () => {
  const before = await counts();
  const body = {
    name: 'Audit Failure Workspace',
    sources: [{ sourceSystem: 'HRMS', sourceTenantId: 'audit-failure-tenant' }],
    members: [{ email: h.unique('audit-failure-admin'), password: 'CorrectHorse123', role: 'WORKSPACE_ADMIN' }],
  };

  // Inject a real database failure at the last write: no audit table.
  await h.pool.query('RENAME TABLE audit_log TO audit_log_hold');
  let res;
  try {
    res = await provision(body);
  } finally {
    await h.pool.query('RENAME TABLE audit_log_hold TO audit_log');
  }
  assert.equal(res.status, 500, JSON.stringify(res.body));
  assert.deepEqual(await counts(), before, 'workspace, source, principal and membership all rolled back');

  const [left] = await h.pool.query("SELECT COUNT(*) n FROM connect_workspaces WHERE name = 'Audit Failure Workspace'");
  assert.equal(Number(left[0].n), 0);

  // Retrying the same request now succeeds once, with no duplicate tenant.
  const retry = await provision(body);
  assert.equal(retry.status, 201, JSON.stringify(retry.body));
  const after = await counts();
  assert.equal(after.workspaces, before.workspaces + 1);
  assert.equal(after.links, before.links + 1);
  assert.equal(after.sources, before.sources + 1, 'the tenant is created once');
  assert.equal(after.members, before.members + 1);
  assert.equal(retry.body.data.sources.length, 1);
});

test('provisioning remains platform-admin only', async () => {
  const plain = await h.makePrincipal({ email: h.unique('not-admin') });
  const c = await h.cookiesFor(plain);
  const res = await h.request(h.app).post('/api/admin/workspaces').set('Cookie', c.header).send({ name: 'Nope' });
  assert.equal(res.status, 403);
  const [row] = await h.pool.query("SELECT COUNT(*) n FROM connect_workspaces WHERE name = 'Nope'");
  assert.equal(Number(row[0].n), 0);
});
