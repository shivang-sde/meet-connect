const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const h = require('./helpers');
const credentials = require('../src/services/integrationCredentialService');
const handoffKeys = require('../src/services/handoffKeys');
const remote = require('../src/services/remoteSessionService');
const serviceIdentity = require('../src/services/serviceIdentity');

const KID = 'remote-test-kid';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUB_PEM = publicKey.export({ type: 'spki', format: 'pem' });
const PRIV_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });

const BASE = '/api/service/v1/remote/sessions';
const ALL_SCOPES = [
  'remote.eligible', 'remote.view', 'remote.control.request', 'remote.control.activate',
  'remote.session.end', 'remote.session.terminate', 'remote.audit.read',
  'meet.integration', 'meet.read',
];

let seq = 0;
const uniq = (p = 'ref') => `${p}-${Date.now()}-${++seq}`;

async function setup({ scopes = ALL_SCOPES } = {}) {
  const w = await h.makeWorkspace('Remote desk workspace');
  const tenant = uniq('tenant');
  await h.workspaces.linkSource({ workspaceId: w.id, sourceSystem: 'HRMS', sourceTenantId: tenant });
  const [[t]] = await h.pool.query('SELECT id FROM source_tenants WHERE source_system = ? AND source_tenant_id = ?', ['HRMS', tenant]);

  const mkUser = async (label) => {
    const p = await h.makePrincipal();
    await h.addMember(w.id, p.id);
    const sourceUserId = uniq(label);
    await h.pool.execute(
      "INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status) VALUES (?, ?, ?, ?, 'verified')",
      [uuidv4(), t.id, sourceUserId, p.id],
    );
    return { p, sourceUserId };
  };
  const req = await mkUser('req');
  const emp = await mkUser('emp');
  const cred = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: tenant, scopes, label: 'remote test' });
  return {
    w, tenant, tenantRowId: t.id,
    requester: req.sourceUserId, requesterPrincipal: req.p.id,
    employee: emp.sourceUserId, employeePrincipal: emp.p.id,
    cred,
  };
}

const dev = 'dev-laptop-1';
const REF = (s) => `/api/service/v1/remote/sessions/${encodeURIComponent(s)}`;
const post = (cred, path, body) => {
  const r = h.request(h.app).post(path);
  return (cred ? r.set('X-Connect-Service-Credential', cred) : r).send(body || {});
};
const get = (cred, path) => {
  const r = h.request(h.app).get(path);
  return cred ? r.set('X-Connect-Service-Credential', cred) : r;
};

function signAssertion({ sessionRef, tenant, sub, access, decision, deviceId = dev, jti = uuidv4(), expiresIn = 240, kid = KID, key = PRIV_PEM, aud = 'connect-remote', iat }) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { tenant, sessionRef, access, decision, deviceId, jti };
  if (iat) payload.iat = iat;
  return jwt.sign(payload, key, {
    algorithm: 'RS256', keyid: kid, issuer: 'sellspark-hrms-integration', audience: aud, subject: sub,
    ...(iat ? { expiresIn } : { expiresIn }),
  });
}

const createBody = (src, ref, over = {}) => ({
  externalRemoteRef: ref,
  requesterSourceUserId: src.requester,
  employeeSourceUserId: src.employee,
  deviceId: dev,
  requestedAccess: 'view',
  ...over,
});

async function createSession(src, over = {}) {
  const ref = uniq('remote');
  const res = await post(src.cred.credential, BASE, createBody(src, ref, over));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { ref, session: res.body.data };
}

before(async () => {
  handoffKeys.setKeys(new Map([[KID, PUB_PEM]]));
  await h.ensureSchema();
  await h.truncateAll();
});
after(async () => { await h.close(); });

test('an expired consent assertion is rejected', async () => {
  const src = await setup();
  const { ref } = await createSession(src);
  const assertion = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'view', decision: 'accept', expiresIn: -120 });
  const res = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion });
  assert.equal(res.status, 401);
  assert.equal(res.body.code, 'CONSENT_ASSERTION_EXPIRED');
});

test('an assertion with a future iat is rejected', async () => {
  const src = await setup();
  const { ref } = await createSession(src);
  const futureIat = Math.floor(Date.now() / 1000) + 3600;
  const assertion = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'view', decision: 'accept', iat: futureIat, expiresIn: 240 });
  const res = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion });
  assert.equal(res.status, 401);
  assert.equal(res.body.code, 'CONSENT_ASSERTION_INVALID');
});

test('an assertion signed by an unknown key id is rejected', async () => {
  const src = await setup();
  const { ref } = await createSession(src);
  const assertion = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'view', decision: 'accept', kid: 'unknown-kid' });
  const res = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion });
  assert.equal(res.status, 401);
  assert.equal(res.body.code, 'CONSENT_ASSERTION_INVALID');
});

test('an assertion using alg none is rejected', async () => {
  const src = await setup();
  const { ref } = await createSession(src);
  const assertion = jwt.sign(
    { tenant: src.tenant, sessionRef: ref, access: 'view', decision: 'accept', deviceId: dev, jti: uuidv4() },
    null,
    { algorithm: 'none', issuer: 'sellspark-hrms-integration', audience: 'connect-remote', subject: src.employee, expiresIn: 240 },
  );
  const res = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion });
  assert.equal(res.status, 401);
});

test('a cross-tenant assertion is rejected', async () => {
  const a = await setup();
  const b = await setup();
  const { ref } = await createSession(a);
  const assertion = signAssertion({ sessionRef: ref, tenant: b.tenant, sub: a.employee, access: 'view', decision: 'accept' });
  const res = await post(a.cred.credential, `${REF(ref)}/consent/view`, { assertion });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'CONSENT_EMPLOYEE_MISMATCH');
});

test('a rejected view consent cannot be reused by a new assertion', async () => {
  const src = await setup();
  const { ref } = await createSession(src);
  const rejectAssertion = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'view', decision: 'reject' });
  const first = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion: rejectAssertion });
  assert.equal(first.status, 200);

  const acceptAssertion = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'view', decision: 'accept' });
  const second = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion: acceptAssertion });
  assert.equal(second.status, 409);
});

test('a withdrawn control consent cannot be reused by a new assertion', async () => {
  const src = await setup();
  const ref = await (async () => {
    const r = await createSession(src);
    const accept = signAssertion({ sessionRef: r.ref, tenant: src.tenant, sub: src.employee, access: 'view', decision: 'accept' });
    await post(src.cred.credential, `${REF(r.ref)}/consent/view`, { assertion: accept });
    await post(src.cred.credential, `${REF(r.ref)}/control-request`, { sourceUserId: src.requester });
    const withdraw = signAssertion({ sessionRef: r.ref, tenant: src.tenant, sub: src.employee, access: 'control', decision: 'withdraw' });
    await post(src.cred.credential, `${REF(r.ref)}/withdraw-consent`, { assertion: withdraw });
    return r.ref;
  })();

  await post(src.cred.credential, `${REF(ref)}/control-request`, { sourceUserId: src.requester }).catch(() => {});
  const acceptControl = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'control', decision: 'accept' });
  const res = await post(src.cred.credential, `${REF(ref)}/consent/control`, { assertion: acceptControl });
  assert.ok(res.status === 409 || res.status === 403);
});

test('a native consent in another workspace cannot see the session', async () => {
  const src = await setup();
  const { ref } = await createSession(src);
  const otherWorkspace = await h.makeWorkspace('Other workspace');
  await h.addMember(otherWorkspace.id, src.employeePrincipal);
  const cookies = await h.cookiesFor({ id: src.employeePrincipal, email: 'emp@example.test' }, otherWorkspace.id);
  const res = await h.withCookies(
    h.request(h.app).post(`/api/remote/sessions/${encodeURIComponent(ref)}/consent-decision`), cookies,
  ).send({ access: 'view', decision: 'accept' });
  assert.equal(res.status, 404);
});

test('a pending source mapping denies remote access', async () => {
  const src = await setup();
  await h.pool.execute("UPDATE external_identities SET verification_status='pending' WHERE source_user_id=?", [src.employee]);
  const res = await post(src.cred.credential, BASE, createBody(src, uniq('r')));
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SOURCE_USER_UNVERIFIED');
});

test('a suspended Connect principal denies remote access', async () => {
  const src = await setup();
  await h.pool.execute("UPDATE connect_principals SET status='suspended' WHERE id=?", [src.employeePrincipal]);
  const res = await post(src.cred.credential, BASE, createBody(src, uniq('r')));
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'PRINCIPAL_INACTIVE');
});

test('a revoked workspace membership denies remote access', async () => {
  const src = await setup();
  await h.pool.execute("UPDATE workspace_memberships SET status='revoked' WHERE principal_id=?", [src.employeePrincipal]);
  const res = await post(src.cred.credential, BASE, createBody(src, uniq('r')));
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'MEMBERSHIP_REQUIRED');
});

test('source identity resolution does not use email and is tenant scoped', async () => {
  const src = await setup();
  const wrongTenant = await serviceIdentity.resolveSourceUser({ sourceSystem: 'HRMS', sourceTenantId: 'wrong-tenant', sourceUserId: src.employee });
  assert.equal(wrongTenant.status, 'unmapped');
  const right = await serviceIdentity.resolveSourceUser({ sourceSystem: 'HRMS', sourceTenantId: src.tenant, sourceUserId: src.employee });
  assert.equal(right.status, 'verified');
  assert.equal(right.principalId, src.employeePrincipal);
});
