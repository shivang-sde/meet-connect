// ─────────────────────────────────────────────────────────────
// test/service-credentials.test.js  —  Phase 5.1/5.2 service authentication
// ─────────────────────────────────────────────────────────────
// Real database, real app through supertest, real credentials. Nothing here
// mocks the credential check.
//
// Phase 5.2 policy used throughout: a credential is bound to a REGISTERED source
// tenant and always expires (90 days by default).
// ─────────────────────────────────────────────────────────────

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const h = require('./helpers');
const credentials = require('../src/services/integrationCredentialService');
const { requireService } = require('../src/middleware/serviceAuth');
const { tenantContext, resolveSourceUser } = require('../src/services/serviceIdentity');

const WHOAMI = '/api/service/whoami';
const withCredential = (credential) => {
  const req = h.request(h.app).get(WHOAMI);
  return credential ? req.set('X-Connect-Service-Credential', credential) : req;
};

const HRMS_TENANT = 'tenant-hrms';
const CRM_TENANT = 'tenant-crm';
let HRMS_CRED;
let CRM_CRED;

before(async () => {
  await h.ensureSchema();
  await h.truncateAll();
  // The only way a tenant becomes usable: it is registered by an admin action.
  // Source linking writes the source_tenants row when it does not exist.
  const w = await h.makeWorkspace('Credential base workspace');
  await h.workspaces.linkSource({ workspaceId: w.id, sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT });
  const w2 = await h.makeWorkspace('Credential base workspace 2');
  await h.workspaces.linkSource({ workspaceId: w2.id, sourceSystem: 'CRM', sourceTenantId: CRM_TENANT });

  HRMS_CRED = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT, label: 'HRMS Meet' });
  CRM_CRED = await credentials.issue({ sourceSystem: 'CRM', sourceTenantId: CRM_TENANT, label: 'CRM Meet' });
});

after(async () => { await h.close(); });

test('a valid HRMS credential is accepted', async () => {
  const res = await withCredential(HRMS_CRED.credential);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.credential.sourceSystem, 'HRMS');
  assert.equal(res.body.data.credential.tenantBinding, 'bound');
  assert.deepEqual([...res.body.data.credential.scopes].sort(), [
    'desktop.auth',
    'meet.cancel', 'meet.create', 'meet.end', 'meet.events.ack', 'meet.events.read',
    'meet.integration', 'meet.invite', 'meet.join', 'meet.read', 'meet.update',
    'remote.audit.read', 'remote.control.activate', 'remote.control.request',
    'remote.eligible', 'remote.session.end', 'remote.session.terminate', 'remote.view',
  ]);
  assert.equal(res.body.data.tenant.sourceTenantId, HRMS_TENANT);
});

test('a valid CRM credential is accepted', async () => {
  const res = await withCredential(CRM_CRED.credential);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.credential.sourceSystem, 'CRM');
  assert.equal(res.body.data.tenant.sourceTenantId, CRM_TENANT);
});

test('a missing credential is refused and grants nothing', async () => {
  const res = await withCredential(null);
  assert.equal(res.status, 401);
  assert.equal(res.body.code, 'SERVICE_AUTH_REQUIRED');
});

test('an invalid secret is refused', async () => {
  const keyId = HRMS_CRED.credential.split('.')[0];
  const res = await withCredential(`${keyId}.${'A'.repeat(43)}`);
  assert.equal(res.status, 401);
  assert.equal(res.body.code, 'SERVICE_AUTH_FAILED');
});

test('a malformed credential is refused', async () => {
  for (const bad of ['not-a-credential', 'sck_hrms_zzzzzzzzzzzz.secretsecretsecretsecretsecret', '.', 'sck_hrms_0123456789ab.short']) {
    const res = await withCredential(bad);
    assert.equal(res.status, 401, bad);
  }
});

test('a revoked credential is refused', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT });
  await credentials.revoke({ keyId: c.keyId, reason: 'test' });
  assert.equal((await withCredential(c.credential)).status, 401);
});

test('an expired credential is refused', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT });
  await h.pool.execute('UPDATE integration_service_credentials SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id = ?', [c.id]);
  assert.equal((await withCredential(c.credential)).status, 401);
});

test('a credential with no expiry at all is refused', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT });
  await h.pool.execute('UPDATE integration_service_credentials SET expires_at = NULL WHERE id = ?', [c.id]);
  assert.equal((await withCredential(c.credential)).status, 401);
});

test('a disabled credential is refused, and can be enabled again', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT });
  await credentials.setStatus({ keyId: c.keyId, status: 'disabled' });
  assert.equal((await withCredential(c.credential)).status, 401);

  await credentials.setStatus({ keyId: c.keyId, status: 'active' });
  assert.equal((await withCredential(c.credential)).status, 200);
});

test('a credential cannot be used as the other source system', async () => {
  await assert.rejects(
    () => credentials.authenticate({
      header: CRM_CRED.credential, requiredSource: 'HRMS', requiredScope: 'meet.integration',
    }),
    (e) => e.statusCode === 403 && e.code === 'SERVICE_SOURCE_MISMATCH',
  );
});

test('a tenant-bound credential cannot act for another tenant', async () => {
  const res = await withCredential(HRMS_CRED.credential).set('X-Connect-Source-Tenant', CRM_TENANT);
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_TENANT_MISMATCH');

  const same = await withCredential(HRMS_CRED.credential).set('X-Connect-Source-Tenant', HRMS_TENANT);
  assert.equal(same.status, 200);
});

test('a tenant that arrives only in the request body is not accepted as authority', async () => {
  const res = await withCredential(HRMS_CRED.credential)
    .set('X-Connect-Source-Tenant', HRMS_TENANT)
    .send({ sourceTenantId: CRM_TENANT });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.credential.tenantBinding, 'bound');
  assert.equal(res.body.data.tenant.sourceTenantId, HRMS_TENANT);
});

test('a credential without the required scope is refused', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT });
  await h.pool.execute('DELETE FROM integration_service_credential_scopes WHERE credential_id = ?', [c.id]);
  await h.pool.execute("INSERT INTO integration_service_credential_scopes (credential_id, scope) VALUES (?, 'meet.other')", [c.id]);

  const res = await withCredential(c.credential);
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_SCOPE_REQUIRED');
});

test('rotation issues a working credential and revokes the old one', async () => {
  const old = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT, label: 'to rotate' });
  const rotated = await credentials.rotate({ keyId: old.keyId });

  assert.notEqual(rotated.credential, old.credential);
  assert.equal(rotated.sourceSystem, 'HRMS');
  assert.equal(rotated.sourceTenantId, HRMS_TENANT);
  assert.equal(rotated.replaced, old.keyId);

  assert.equal((await withCredential(old.credential)).status, 401);
  assert.equal((await withCredential(rotated.credential)).status, 200);

  const row = await credentials.getByKeyId(old.keyId);
  assert.equal(row.status, 'revoked');
});

test('rotation with keep-old leaves both credentials working', async () => {
  const old = await credentials.issue({ sourceSystem: 'CRM', sourceTenantId: CRM_TENANT });
  const rotated = await credentials.rotate({ keyId: old.keyId, keepOld: true });
  assert.equal((await withCredential(old.credential)).status, 200);
  assert.equal((await withCredential(rotated.credential)).status, 200);
});

test('a revoked credential cannot be re-enabled', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT });
  await credentials.revoke({ keyId: c.keyId });
  await assert.rejects(
    () => credentials.setStatus({ keyId: c.keyId, status: 'active' }),
    (e) => e.statusCode === 409,
  );
});

// ── Phase 5.2 policy ──

test('a credential cannot be issued without a source tenant', async () => {
  await assert.rejects(
    () => credentials.issue({ sourceSystem: 'HRMS' }),
    (e) => e.statusCode === 400 && e.code === 'TENANT_REQUIRED',
  );
});

test('a credential cannot be issued for an unregistered tenant', async () => {
  await assert.rejects(
    () => credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: 'tenant-never-registered' }),
    (e) => e.statusCode === 400 && e.code === 'TENANT_NOT_REGISTERED',
  );
});

test('a CRM credential cannot be issued for an HRMS tenant', async () => {
  await assert.rejects(
    () => credentials.issue({ sourceSystem: 'CRM', sourceTenantId: HRMS_TENANT }),
    (e) => e.statusCode === 400 && e.code === 'TENANT_NOT_REGISTERED',
  );
});

test('every new credential expires in 90 days by default', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT });
  const [[row]] = await h.pool.query('SELECT expires_at FROM integration_service_credentials WHERE id = ?', [c.id]);
  assert.ok(row.expires_at, 'expires_at is set');
  const days = (new Date(row.expires_at).getTime() - Date.now()) / 86400000;
  assert.ok(days > 89 && days < 91, `about 90 days, got ${days}`);
});

test('an expiry beyond the policy maximum is refused', async () => {
  await assert.rejects(
    () => credentials.issue({
      sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT,
      expiresAt: new Date(Date.now() + 400 * 86400000).toISOString(),
    }),
    (e) => e.statusCode === 400 && e.code === 'EXPIRY_TOO_LONG',
  );
});

test('an expiry inside the policy is accepted', async () => {
  const at = new Date(Date.now() + 30 * 86400000);
  const c = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT, expiresAt: at.toISOString() });
  assert.equal(new Date(c.expiresAt).toISOString().slice(0, 10), at.toISOString().slice(0, 10));
});

// ── secrecy and read-only lookups ──

test('a plaintext secret never appears in a response or in a log line', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT });
  const secret = c.credential.split('.')[1];

  const seen = [];
  const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const k of Object.keys(orig)) console[k] = (...a) => seen.push(a.map(String).join(' '));
  let res;
  try {
    res = await withCredential(c.credential);
    await withCredential(`${c.keyId}.${'B'.repeat(43)}`);
  } finally {
    Object.assign(console, orig);
  }

  const body = JSON.stringify(res.body);
  assert.equal(body.includes(secret), false);
  assert.equal(body.includes(c.credential), false);
  assert.equal(Object.keys(res.body.data.credential).includes('secret'), false);
  assert.equal(Object.keys(res.body.data.credential).includes('credential'), false);
  for (const line of seen) assert.equal(line.includes(secret), false, 'a log line carried the secret');
});

test('the stored row holds a hash, never the secret', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT });
  const secret = c.credential.split('.')[1];
  const [[row]] = await h.pool.query('SELECT secret_hash FROM integration_service_credentials WHERE id = ?', [c.id]);
  assert.equal(row.secret_hash.length, 64);
  assert.equal(row.secret_hash.includes(secret), false);
});

test('source tenant and source user resolution is read-only', async () => {
  const w = await h.makeWorkspace('Credential tenant workspace');
  await h.workspaces.linkSource({ workspaceId: w.id, sourceSystem: 'HRMS', sourceTenantId: 'tenant-hrms-1' });

  const tenant = await tenantContext({ sourceSystem: 'HRMS', sourceTenantId: 'tenant-hrms-1' });
  assert.equal(tenant.workspace.id, w.id);

  const missing = await tenantContext({ sourceSystem: 'HRMS', sourceTenantId: 'tenant-unknown' });
  assert.equal(missing, null);

  const user = await resolveSourceUser({ sourceSystem: 'HRMS', sourceTenantId: 'tenant-hrms-1', sourceUserId: 'nobody' });
  assert.equal(user.status, 'unmapped');
  const count = async (t) => Number((await h.pool.query(`SELECT COUNT(*) AS n FROM ${t}`))[0][0].n);
  assert.equal(await count('connect_principals'), 0);
  assert.equal(await count('external_identities'), 0);
  assert.equal(await count('workspace_memberships'), 0);
});

test('a Connect session cookie alone does not open a service route', async () => {
  const p = await h.makePrincipal();
  const cookies = await h.cookiesFor(p);
  const res = await h.withCookies(h.request(h.app).get(WHOAMI), cookies);
  assert.equal(res.status, 401);
  assert.equal(res.body.code, 'SERVICE_AUTH_REQUIRED');
});

test('the existing X-Connect-Secret integration path still works', async () => {
  const ok = await h.request(h.app)
    .post('/api/integration/meetings/interview')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET)
    .send({ hostUserId: 'someone', interviewId: 'i-1', title: 'Interview', date: '2027-01-10', time: '10:00', candidate: { email: 'c@example.test', name: 'C' } });
  assert.equal(ok.status, 200);

  const denied = await h.request(h.app).post('/api/integration/meetings/interview').send({});
  assert.equal(denied.status, 404);

  const wrong = await h.request(h.app)
    .post('/api/integration/meetings/interview')
    .set('X-Connect-Secret', 'not-the-secret')
    .send({});
  assert.equal(wrong.status, 404);
});

test('the existing signed-in Meet routes still work and are unchanged', async () => {
  const p = await h.makePrincipal();
  const w = await h.makeWorkspace('Meet workspace');
  await h.addMember(w.id, p.id);
  const cookies = await h.cookiesFor(p, w.id);

  const list = await h.withCookies(h.request(h.app).get('/api/meet'), cookies);
  assert.equal(list.status, 200);
  assert.equal(Array.isArray(list.body.data.upcoming), true);

  const missing = await h.withCookies(h.request(h.app).get('/api/meet/abc-defg-hij'), cookies);
  assert.equal(missing.status, 404);

  // and no service credential can replace a session on the signed-in Meet routes
  const viaService = await h.request(h.app).get('/api/meet').set('X-Connect-Service-Credential', HRMS_CRED.credential);
  assert.equal(viaService.status, 401);
});

test('the middleware refuses a route that declares no scope', async () => {
  const mw = requireService({ scope: null });
  const err = await new Promise((resolve) => mw({ get: () => null, ip: null }, {}, resolve));
  assert.equal(err.statusCode, 500);
  assert.equal(err.code, 'SERVICE_SCOPE_UNDECLARED');
});

// ── Phase 1: shared HRMS credential ──

let sharedSeq = 0;
const newTenantName = (p = 'tenant-shared') => `${p}-${Date.now()}-${++sharedSeq}`;

/** A registered HRMS tenant linked to a workspace, with optional non-active state. */
async function makeTenant({ tenantStatus = 'active', workspaceStatus = 'active', mapped = true } = {}) {
  const ext = newTenantName();
  if (!mapped) {
    // Registered tenant with no workspace_source_links row.
    const id = crypto.randomUUID();
    await h.pool.execute('INSERT INTO source_tenants (id, source_system, source_tenant_id, status) VALUES (?, ?, ?, ?)', [id, 'HRMS', ext, tenantStatus]);
    return { ext, tenantRowId: id, workspaceId: null };
  }
  const w = await h.makeWorkspace('Shared credential workspace');
  await h.workspaces.linkSource({ workspaceId: w.id, sourceSystem: 'HRMS', sourceTenantId: ext });
  const [[t]] = await h.pool.query('SELECT id FROM source_tenants WHERE source_system = ? AND source_tenant_id = ?', ['HRMS', ext]);
  if (tenantStatus !== 'active') await h.pool.execute('UPDATE source_tenants SET status = ? WHERE id = ?', [tenantStatus, t.id]);
  if (workspaceStatus !== 'active') await h.pool.execute('UPDATE connect_workspaces SET status = ? WHERE id = ?', [workspaceStatus, w.id]);
  return { ext, tenantRowId: t.id, workspaceId: w.id };
}

const withCredentialAndTenant = (credential, tenant) => {
  const req = h.request(h.app).get(WHOAMI).set('X-Connect-Service-Credential', credential);
  return tenant === undefined || tenant === null ? req : req.set('X-Connect-Source-Tenant', tenant);
};

test('a shared HRMS credential is issued with source_tenant_id NULL', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', shared: true, label: 'HRMS shared' });
  assert.equal(c.shared, true);
  assert.equal(c.sourceTenantId, null);
  const [[row]] = await h.pool.query('SELECT source_tenant_id FROM integration_service_credentials WHERE id = ?', [c.id]);
  assert.equal(row.source_tenant_id, null);
});

test('a shared CRM credential is refused and CRM behavior is unchanged', async () => {
  await assert.rejects(
    () => credentials.issue({ sourceSystem: 'CRM', shared: true }),
    (e) => e.statusCode === 400 && e.code === 'SHARED_NOT_SUPPORTED',
  );
  await assert.rejects(
    () => credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT, shared: true }),
    (e) => e.statusCode === 400 && e.code === 'TENANT_NOT_ALLOWED',
  );
  // Bound CRM credential keeps working exactly as before.
  const res = await withCredential(CRM_CRED.credential);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.tenant.sourceTenantId, CRM_TENANT);
});

test('one shared HRMS credential serves multiple registered active HRMS tenants', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', shared: true });
  const a = await makeTenant();
  const b = await makeTenant();

  const resA = await withCredentialAndTenant(c.credential, a.ext);
  assert.equal(resA.status, 200, JSON.stringify(resA.body));
  assert.equal(resA.body.data.credential.tenantBinding, 'claimed');
  assert.equal(resA.body.data.credential.sourceSystem, 'HRMS');
  assert.equal(resA.body.data.tenant.sourceTenantId, a.ext);
  assert.equal(resA.body.data.tenant.workspace.id, a.workspaceId);

  const resB = await withCredentialAndTenant(c.credential, b.ext);
  assert.equal(resB.status, 200, JSON.stringify(resB.body));
  assert.equal(resB.body.data.tenant.sourceTenantId, b.ext);
  assert.equal(resB.body.data.tenant.workspace.id, b.workspaceId);
});

test('a shared HRMS credential without a tenant header is rejected', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', shared: true });
  const res = await withCredentialAndTenant(c.credential);
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_TENANT_REQUIRED');
});

test('a shared HRMS credential rejects an unregistered tenant', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', shared: true });
  const res = await withCredentialAndTenant(c.credential, 'tenant-never-registered-shared');
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_TENANT_NOT_REGISTERED');
});

test('a shared HRMS credential rejects an inactive tenant', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', shared: true });
  const t = await makeTenant({ tenantStatus: 'inactive' });
  const res = await withCredentialAndTenant(c.credential, t.ext);
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_TENANT_INACTIVE');
});

test('a shared HRMS credential rejects a tenant with no workspace mapping', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', shared: true });
  const t = await makeTenant({ mapped: false });
  const res = await withCredentialAndTenant(c.credential, t.ext);
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_TENANT_NOT_MAPPED');
});

test('a shared HRMS credential rejects an inactive workspace', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', shared: true });
  const t = await makeTenant({ workspaceStatus: 'suspended' });
  const res = await withCredentialAndTenant(c.credential, t.ext);
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_WORKSPACE_INACTIVE');
});

test('a shared HRMS credential still enforces scopes', async () => {
  const c = await credentials.issue({ sourceSystem: 'HRMS', shared: true, scopes: ['meet.read'] });
  const t = await makeTenant();
  const res = await withCredentialAndTenant(c.credential, t.ext);
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_SCOPE_REQUIRED');
});

test('rotating a shared credential preserves shared mode and tenant binding', async () => {
  const old = await credentials.issue({ sourceSystem: 'HRMS', shared: true });
  const rotated = await credentials.rotate({ keyId: old.keyId });
  assert.equal(rotated.shared, true);
  assert.equal(rotated.sourceTenantId, null);
  const [[row]] = await h.pool.query('SELECT source_tenant_id FROM integration_service_credentials WHERE id = ?', [rotated.id]);
  assert.equal(row.source_tenant_id, null);
  assert.equal((await withCredential(old.credential)).status, 401);

  const t = await makeTenant();
  assert.equal((await withCredentialAndTenant(rotated.credential, t.ext)).status, 200);
});

test('rotating a tenant-bound credential stays bound to the same tenant', async () => {
  const old = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: HRMS_TENANT });
  const rotated = await credentials.rotate({ keyId: old.keyId });
  assert.equal(rotated.shared, false);
  assert.equal(rotated.sourceTenantId, HRMS_TENANT);
  const res = await withCredential(rotated.credential);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.credential.tenantBinding, 'bound');
});

test('a tenant-bound HRMS credential still rejects another tenant and still works without a header', async () => {
  const res = await withCredentialAndTenant(HRMS_CRED.credential, HRMS_TENANT);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.credential.tenantBinding, 'bound');
  const mismatch = await withCredentialAndTenant(HRMS_CRED.credential, CRM_TENANT);
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.body.code, 'SERVICE_TENANT_MISMATCH');
});

test('the credential CLI issues a shared HRMS credential with --shared', async () => {
  const script = path.join(__dirname, '..', 'scripts', 'integration-credential.js');
  const out = execFileSync(process.execPath, [script, 'issue', '--source', 'HRMS', '--shared', '--label', 'cli shared test'], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8', env: process.env,
  });
  const keyId = (out.match(/key id\s*:\s*(sck_hrms_[a-f0-9]{12})/) || [])[1];
  assert.ok(keyId, 'CLI printed a key id');
  assert.match(out, /any tenant/);
  const row = await credentials.getByKeyId(keyId);
  assert.equal(row.source_tenant_id, null);
  assert.equal(row.source_system, 'HRMS');
  await credentials.revoke({ keyId, reason: 'test cleanup' });
});

test('the credential CLI refuses --shared for CRM', async () => {
  const script = path.join(__dirname, '..', 'scripts', 'integration-credential.js');
  assert.throws(() => execFileSync(process.execPath, [script, 'issue', '--source', 'CRM', '--shared'], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8', env: process.env, stdio: 'pipe',
  }));
});
