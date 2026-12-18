const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const h = require('./helpers');
const crmKeys = require('../src/services/crmHandoffKeys');

const ISSUER = 'sellspark-crm-integration';
const AUDIENCE = 'connect';
const KID = 'crm-test-kid-001';

let keyPair;
let privateKey;
let publicKey;
let principal;
let workspace;
let sourceTenantId;
let sourceUserId;

test.before(async () => {
  await h.ensureSchema();
  await h.truncateAll();

  // Generate RSA key pair
  keyPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  privateKey = keyPair.privateKey;
  publicKey = keyPair.publicKey;

  // Set CRM trusted keys
  const pemPublic = publicKey.export({ type: 'spki', format: 'pem' });
  crmKeys.setKeys({ [KID]: pemPublic });

  // Create source tenant (UUID char(36) primary key)
  const uuid = crypto.randomUUID();
  await h.pool.query(
    'INSERT INTO source_tenants (id, source_system, source_tenant_id, status) VALUES (?, ?, ?, ?)',
    [uuid, 'CRM', 'crm-tenant-1', 'active']
  );
  sourceTenantId = uuid;

  // Create workspace
  workspace = await h.makeWorkspace('CRM Test Workspace', [{ system: 'CRM', tenantId: 'crm-tenant-1' }]);

  // Create principal
  principal = await h.makePrincipal({ email: h.unique('crm'), displayName: 'CRM Person' });
  await h.addMember(workspace.id, principal.id);

  // Create verified external identity
  await h.pool.query(
    `INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status, verification_method, verified_at, verified_by)
     VALUES (?, ?, ?, ?, 'verified', 'admin_link', NOW(), ?)`,
    [crypto.randomUUID(), sourceTenantId, 'crm-user-1', principal.id, principal.id]
  );

  sourceUserId = 'crm-user-1';
});

test.after(async () => { await h.close(); });

function signToken(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: overrides.sub || sourceUserId,
    tenant: overrides.tenant || 'crm-tenant-1',
    iat: overrides.iat !== undefined ? overrides.iat : now,
    exp: overrides.exp !== undefined ? overrides.exp : now + 300,
    jti: overrides.jti || crypto.randomUUID(),
    ...overrides.extra,
  };
  const header = { alg: 'RS256', typ: 'JWT' };
  if (overrides.kid !== undefined) {
    header.kid = overrides.kid;
  } else {
    header.kid = KID;
  }
  if (overrides.kid === null) {
    delete header.kid;
  }
  return jwt.sign(payload, privateKey, { algorithm: 'RS256', header });
}

test('valid CRM RS256 token succeeds', async () => {
  const token = signToken();
  const res = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.principalId, principal.id);
  assert.equal(res.body.data.workspaceId, workspace.id);
  assert.ok(res.body.data.sessionToken);
});

test('invalid signature rejected', async () => {
  const token = signToken();
  // Tamper with token
  const parts = token.split('.');
  const tampered = parts[0] + '.' + parts[1] + '.' + 'a'.repeat(parts[2].length);
  const res = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token: tampered });
  assert.equal(res.status, 401);
});

test('unsupported algorithm rejected', async () => {
  const token = jwt.sign({ iss: ISSUER, aud: AUDIENCE, sub: sourceUserId, tenant: 'crm-tenant-1', iat: Math.floor(Date.now()/1000), exp: Math.floor(Date.now()/1000)+300, jti: crypto.randomUUID() }, 'symmetric-secret-key-for-hs256-test', { algorithm: 'HS256', header: { alg: 'HS256', kid: KID, typ: 'JWT' } });
  const res = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token });
  assert.equal(res.status, 401);
});

test('unknown kid rejected', async () => {
  const token = signToken({ kid: 'unknown-kid' });
  const res = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token });
  assert.equal(res.status, 401);
});

test('missing kid rejected', async () => {
  const token = signToken({ kid: null });
  const res = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token });
  assert.equal(res.status, 401);
});

test('incorrect CRM issuer rejected', async () => {
  const token = signToken({ extra: { iss: 'wrong-issuer' } });
  // Override issuer in payload
  const parts = token.split('.');
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  payload.iss = 'wrong-issuer';
  const newToken = parts[0] + '.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.' + parts[2];
  const res = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token: newToken });
  assert.equal(res.status, 401);
});

test('incorrect audience rejected', async () => {
  const token = signToken({ extra: { aud: 'wrong-audience' } });
  const parts = token.split('.');
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  payload.aud = 'wrong-audience';
  const newToken = parts[0] + '.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.' + parts[2];
  const res = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token: newToken });
  assert.equal(res.status, 401);
});

test('expired token rejected', async () => {
  const token = signToken({ exp: Math.floor(Date.now() / 1000) - 100 });
  const res = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token });
  assert.equal(res.status, 401);
});

test('future-issued token beyond skew rejected', async () => {
  const token = signToken({ iat: Math.floor(Date.now() / 1000) + 120 });
  const res = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token });
  assert.equal(res.status, 401);
});

test('lifetime exceeding 300 seconds rejected', async () => {
  const now = Math.floor(Date.now() / 1000);
  const token = signToken({ iat: now, exp: now + 400 });
  const res = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token });
  assert.equal(res.status, 401);
});

test('malformed token rejected', async () => {
  const res = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token: 'not.a.valid.token' });
  assert.equal(res.status, 400);
});

test('replayed jti rejected', async () => {
  const jti = crypto.randomUUID();
  const token = signToken({ jti });
  const res1 = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token });
  assert.equal(res1.status, 200, JSON.stringify(res1.body));

  const res2 = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token });
  assert.equal(res2.status, 401);
  assert.equal(res2.body.error, 'replayed_handoff');
});

test('unknown CRM source tenant is auto-provisioned for an eligible administrator', async () => {
  const token = signToken({ tenant: 'nonexistent-tenant', extra: { role: 'ADMIN' } });
  const res = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.data.workspaceId);
});

test('concurrent first launches create exactly one workspace', async () => {
  const tenant = `concurrent-tenant-${crypto.randomUUID()}`;
  const user = `concurrent-user-${crypto.randomUUID()}`;
  const token1 = signToken({ sub: user, tenant, jti: crypto.randomUUID(), extra: { role: 'ADMIN' } });
  const token2 = signToken({ sub: user, tenant, jti: crypto.randomUUID(), extra: { role: 'ADMIN' } });
  const [res1, res2] = await Promise.all([
    h.request(h.app).post('/api/connect/exchange-crm-handoff')
      .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
      .send({ token: token1 }),
    h.request(h.app).post('/api/connect/exchange-crm-handoff')
      .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
      .send({ token: token2 }),
  ]);
  assert.equal(res1.status, 200, JSON.stringify(res1.body));
  assert.equal(res2.status, 200, JSON.stringify(res2.body));
  assert.equal(res1.body.data.workspaceId, res2.body.data.workspaceId);

  const [[tenantRow]] = await h.pool.query(
    "SELECT id FROM source_tenants WHERE source_system = 'CRM' AND source_tenant_id = ?", [tenant]);
  const [[linkCount]] = await h.pool.query(
    'SELECT COUNT(*) AS n FROM workspace_source_links WHERE source_tenant_id = ?', [tenantRow.id]);
  assert.equal(Number(linkCount.n), 1);
});

test('unverified identity rejected', async () => {
  // Create a separate principal for unverified identity
  const unverifiedPrincipal = await h.makePrincipal({ email: h.unique('unverified'), displayName: 'Unverified Person' });
  await h.addMember(workspace.id, unverifiedPrincipal.id);
  // Create unverified identity
  await h.pool.query(
    `INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status, verification_method)
     VALUES (?, ?, ?, ?, 'pending', 'admin_link')`,
    [crypto.randomUUID(), sourceTenantId, 'unverified-user', unverifiedPrincipal.id]
  );
  const token = signToken({ sub: 'unverified-user' });
  const res = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token });
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'unverified_identity');
});

test('HRMS source cannot satisfy CRM lookup', async () => {
  // Create HRMS source tenant with same tenant id
  await h.pool.query(
    'INSERT IGNORE INTO source_tenants (source_system, source_tenant_id, status) VALUES (?, ?, ?)',
    ['HRMS', 'crm-tenant-1', 'active']
  );
  // The CRM exchange only looks up source_system='CRM', so this should still work for CRM
  // But an HRMS token should not work on CRM exchange (different issuer)
  const hrmsToken = jwt.sign(
    { iss: 'sellspark-hrms-integration', aud: 'connect', sub: sourceUserId, tenant: 'crm-tenant-1', iat: Math.floor(Date.now()/1000), exp: Math.floor(Date.now()/1000)+300, jti: crypto.randomUUID() },
    privateKey, { algorithm: 'RS256', header: { alg: 'RS256', kid: KID, typ: 'JWT' } }
  );
  const res = await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token: hrmsToken });
  assert.equal(res.status, 401);
});

test('CRM token cannot authenticate through HRMS exchange', async () => {
  const token = signToken();
  const res = await h.request(h.app).post('/api/connect/exchange-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token });
  assert.equal(res.status, 401);
});

test('rejected exchange creates no session', async () => {
  const before = await h.pool.query('SELECT COUNT(*) AS n FROM auth_sessions');
  const beforeCount = Number(before[0][0].n);

  // Send invalid token
  await h.request(h.app).post('/api/connect/exchange-crm-handoff')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET || 'test-connect-secret')
    .send({ token: 'invalid.token.here' });

  const after = await h.pool.query('SELECT COUNT(*) AS n FROM auth_sessions');
  const afterCount = Number(after[0][0].n);
  assert.equal(afterCount, beforeCount);
});

test('standalone login still works', async () => {
  const p = await h.makePrincipal({ email: h.unique('login'), displayName: 'Login Person' });
  const login = await h.request(h.app).post('/api/auth/login').send({ email: p.email, password: p.plainPassword });
  assert.equal(login.status, 200, JSON.stringify(login.body));
});

test('standalone session refresh still works', async () => {
  const p = await h.makePrincipal({ email: h.unique('refresh'), displayName: 'Refresh Person' });
  const c = await h.cookiesFor(p, null);
  const refreshed = await h.request(h.app).post('/api/auth/refresh').set('Cookie', `refresh_token=${c.refresh}`);
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
});
