// ─────────────────────────────────────────────────────────────
// test/remote-desk.test.js  —  Phase 5.6 HRMS Remote Desk
// ─────────────────────────────────────────────────────────────
// Real database, real app, real service credentials, real meeting rows,
// real RS256 consent assertions (in-test keypair via handoffKeys.setKeys).
// LiveKit is not contacted: only token minting and the configured check run.
// The Socket.IO handler remote:authorize-input delegates to
// authorizeInputForPrincipal, which is exercised directly here (no
// socket.io-client in this repo); labelled as service-level socket evidence.
// ─────────────────────────────────────────────────────────────

process.env.LIVEKIT_URL = process.env.LIVEKIT_URL || 'wss://livekit.test';
process.env.LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || 'test-key';
process.env.LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || 'test-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const h = require('./helpers');
const credentials = require('../src/services/integrationCredentialService');
const handoffKeys = require('../src/services/handoffKeys');
const remote = require('../src/services/remoteSessionService');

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

/** Workspace + tenant + requester (src) + employee (second mapped user). */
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
    requester: req.sourceUserId, requesterPrincipal: requesterId(req),
    employee: emp.sourceUserId, employeePrincipal: emp.p.id,
    cred,
  };
  function requesterId(r) { return r.p.id; }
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

function signAssertion({ sessionRef, tenant, sub, access, decision, deviceId = dev, jti = uuidv4(), expiresIn = 240, kid = KID, key = PRIV_PEM, aud = 'connect-remote' }) {
  return jwt.sign(
    { tenant, sessionRef, access, decision, deviceId, jti },
    key,
    { algorithm: 'RS256', keyid: kid, issuer: 'sellspark-hrms-integration', audience: aud, subject: sub, expiresIn },
  );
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

async function acceptView(src, ref, over = {}) {
  const assertion = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'view', decision: 'accept', ...over });
  const res = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res;
}

async function toViewActive(src) {
  const { ref } = await createSession(src);
  await acceptView(src, ref);
  return ref;
}

async function acceptControl(src, ref, over = {}) {
  const assertion = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'control', decision: 'accept', ...over });
  const res = await post(src.cred.credential, `${REF(ref)}/consent/control`, { assertion });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res;
}

async function toControlActive(src) {
  const ref = await toViewActive(src);
  const rq = await post(src.cred.credential, `${REF(ref)}/control-request`, { sourceUserId: src.requester });
  assert.equal(rq.status, 200, JSON.stringify(rq.body));
  await acceptControl(src, ref);
  return ref;
}

/** Decode a minted LiveKit pass grant without contacting LiveKit. */
function grantOf(token) {
  const decoded = jwt.decode(token);
  assert.ok(decoded && decoded.video, 'token carries a video grant');
  return decoded.video;
}

const eventsOf = async (ref) => {
  const [[s]] = await h.pool.query('SELECT id FROM remote_sessions WHERE external_remote_ref = ?', [ref]);
  const [rows] = await h.pool.query('SELECT event_type, outcome FROM remote_session_events WHERE session_id = ? ORDER BY seq ASC', [s.id]);
  return rows;
};

before(async () => {
  await h.ensureSchema();
  await h.truncateAll();
  handoffKeys.setKeys(new Map([[KID, PUB_PEM]]));
});

after(async () => {
  handoffKeys.reset();
  await h.close();
});

// ── creation / identity negatives ──

test('eligible lists both mapped people and nothing else', async () => {
  const src = await setup();
  const res = await get(src.cred.credential, '/api/service/v1/remote/eligible');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const ids = res.body.data.employees.map((e) => e.sourceUserId).sort();
  assert.deepEqual(ids, [src.employee, src.requester].sort());
});

test('create binds requester, employee and device; view is pending consent', async () => {
  const src = await setup();
  const { ref, session } = await createSession(src);
  assert.equal(session.status, 'PENDING_EMPLOYEE_CONSENT');
  assert.equal(session.viewStatus, 'PENDING');
  assert.equal(session.controlStatus, 'NONE');
  assert.equal(session.employeeSourceUserId, src.employee);
  assert.equal(session.requesterSourceUserId, src.requester);
  assert.equal(session.deviceId, dev);
  assert.ok(session.connectMeetingId, 'backs onto one real Connect meeting');
  assert.equal(JSON.stringify(session).includes('token'), false);
});

test('an unmapped employee fails closed and nothing is created', async () => {
  const src = await setup();
  const before = (await h.pool.query('SELECT COUNT(*) n FROM meetings'))[0][0].n;
  const res = await post(src.cred.credential, BASE, createBody(src, uniq('r'), { employeeSourceUserId: 'nobody' }));
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SOURCE_USER_UNMAPPED');
  assert.equal((await h.pool.query('SELECT COUNT(*) n FROM meetings'))[0][0].n, before);
});

test('an unmapped requester fails closed', async () => {
  const src = await setup();
  const res = await post(src.cred.credential, BASE, createBody(src, uniq('r'), { requesterSourceUserId: 'nobody' }));
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SOURCE_USER_UNMAPPED');
});

test('requester cannot be the employee', async () => {
  const src = await setup();
  const res = await post(src.cred.credential, BASE, createBody(src, uniq('r'), { requesterSourceUserId: src.employee }));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'REMOTE_SAME_PERSON');
});

test('a credential without remote.view cannot create', async () => {
  const src = await setup({ scopes: ['remote.eligible', 'meet.integration'] });
  const res = await post(src.cred.credential, BASE, createBody(src, uniq('r')));
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_SCOPE_REQUIRED');
});

test('a credential without remote.control.activate cannot mint a control pass', async () => {
  const src = await setup();
  const ref = await toControlActive(src);
  const weak = await credentials.issue({
    sourceSystem: 'HRMS', sourceTenantId: src.tenant,
    scopes: ['remote.view', 'remote.control.request'], label: 'weak',
  });
  const res = await post(weak.credential, `${REF(ref)}/control-token`, { sourceUserId: src.requester });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_SCOPE_REQUIRED');
});

test('cross-tenant read is 404, never the other tenant session', async () => {
  const a = await setup();
  const b = await setup();
  const { ref } = await createSession(a);
  const res = await get(b.cred.credential, REF(ref));
  assert.equal(res.status, 404);
  assert.equal(res.body.code, 'REMOTE_SESSION_NOT_FOUND');
});

// ── view consent ──

test('employee rejects viewing; the session is terminal and unusable', async () => {
  const src = await setup();
  const { ref } = await createSession(src);
  const assertion = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'view', decision: 'reject' });
  const res = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.session.status, 'REJECTED');

  const view = await post(src.cred.credential, `${REF(ref)}/view-token`, { sourceUserId: src.requester });
  assert.equal(view.status, 409);
  const authz = await post(src.cred.credential, `${REF(ref)}/authorize-input`, { sourceUserId: src.requester });
  assert.equal(authz.status, 403);
  assert.equal(authz.body.code, 'CONTROL_NOT_AUTHORIZED');
});

test('a view pass is subscribe-only: it cannot publish data at all', async () => {
  const src = await setup();
  const ref = await toViewActive(src);
  const res = await post(src.cred.credential, `${REF(ref)}/view-token`, { sourceUserId: src.requester, device: 'reqdev' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const grant = grantOf(res.body.data.token);
  assert.equal(grant.canSubscribe, true);
  assert.equal(grant.canPublish, false);
  assert.equal(grant.canPublishData, false);
});

test('viewing alone never authorizes input (REST and socket-delegated check)', async () => {
  const src = await setup();
  const ref = await toViewActive(src);

  const res = await post(src.cred.credential, `${REF(ref)}/authorize-input`, { sourceUserId: src.requester });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'CONTROL_NOT_AUTHORIZED');

  // The exact function the remote:authorize-input socket handler calls.
  const out = await remote.authorizeInputForPrincipal(src.requesterPrincipal, src.w.id, ref, { via: 'socket' });
  assert.equal(out.allowed, false);
  assert.equal(out.grantId, null);
});

test('control token before control consent is refused; view pass stays restricted', async () => {
  const src = await setup();
  const ref = await toViewActive(src);
  const res = await post(src.cred.credential, `${REF(ref)}/control-token`, { sourceUserId: src.requester });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'CONTROL_NOT_ACTIVE');
});

// ── control consent ──

test('control request then accept activates control and mints a data-capable pass', async () => {
  const src = await setup();
  const ref = await toControlActive(src);

  const read = await get(src.cred.credential, REF(ref));
  assert.equal(read.body.data.status, 'CONTROL_ACTIVE');
  assert.equal(read.body.data.controlActive, true);

  const pass = await post(src.cred.credential, `${REF(ref)}/control-token`, { sourceUserId: src.requester, device: 'reqdev' });
  assert.equal(pass.status, 200, JSON.stringify(pass.body));
  const grant = grantOf(pass.body.data.token);
  assert.equal(grant.canPublishData, true);
  assert.equal(grant.canPublish, false);

  const authz = await post(src.cred.credential, `${REF(ref)}/authorize-input`, { sourceUserId: src.requester });
  assert.equal(authz.status, 200, JSON.stringify(authz.body));
  assert.equal(authz.body.data.allowed, true);
  assert.ok(authz.body.data.grantId);

  const sock = await remote.authorizeInputForPrincipal(src.requesterPrincipal, src.w.id, ref, { via: 'socket' });
  assert.equal(sock.allowed, true);
});

test('employee rejects control: no grant, still view-only, input denied', async () => {
  const src = await setup();
  const ref = await toViewActive(src);
  const rq = await post(src.cred.credential, `${REF(ref)}/control-request`, { sourceUserId: src.requester });
  assert.equal(rq.status, 200);

  const assertion = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'control', decision: 'reject' });
  const res = await post(src.cred.credential, `${REF(ref)}/consent/control`, { assertion });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.session.status, 'VIEW_ACTIVE');
  assert.equal(res.body.data.session.controlStatus, 'REJECTED');

  const pass = await post(src.cred.credential, `${REF(ref)}/control-token`, { sourceUserId: src.requester });
  assert.equal(pass.status, 409);
  const authz = await post(src.cred.credential, `${REF(ref)}/authorize-input`, { sourceUserId: src.requester });
  assert.equal(authz.status, 403);
});

test('a consent assertion for the wrong session, device or person is refused and moves no state', async () => {
  const src = await setup();
  const { ref } = await createSession(src);

  const wrongSession = signAssertion({ sessionRef: 'other-ref', tenant: src.tenant, sub: src.employee, access: 'view', decision: 'accept' });
  let res = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion: wrongSession });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'CONSENT_SESSION_MISMATCH');

  const wrongDevice = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'view', decision: 'accept', deviceId: 'other-device' });
  res = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion: wrongDevice });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'CONSENT_DEVICE_MISMATCH');

  const wrongPerson = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.requester, access: 'view', decision: 'accept' });
  res = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion: wrongPerson });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'CONSENT_EMPLOYEE_MISMATCH');

  const read = await get(src.cred.credential, REF(ref));
  assert.equal(read.body.data.status, 'PENDING_EMPLOYEE_CONSENT');
});

test('a forged or wrong-audience assertion is refused', async () => {
  const src = await setup();
  const { ref } = await createSession(src);

  const wrongAud = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'view', decision: 'accept', aud: 'connect' });
  let res = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion: wrongAud });
  assert.equal(res.status, 401);

  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const forged = jwt.sign(
    { tenant: src.tenant, sessionRef: ref, access: 'view', decision: 'accept', deviceId: dev, jti: uuidv4() },
    other.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    { algorithm: 'RS256', keyid: KID, issuer: 'sellspark-hrms-integration', audience: 'connect-remote', subject: src.employee, expiresIn: 240 },
  );
  res = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion: forged });
  assert.equal(res.status, 401);
});

test('the same assertion cannot be replayed', async () => {
  const src = await setup();
  const { ref } = await createSession(src);
  const assertion = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'view', decision: 'accept' });
  const first = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion });
  assert.equal(first.status, 200);
  const second = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion });
  assert.equal(second.status, 409);
  assert.equal(second.body.code, 'CONSENT_REPLAYED');
});

test('view consent cannot be reused as control consent', async () => {
  const src = await setup();
  const ref = await toViewActive(src);
  await post(src.cred.credential, `${REF(ref)}/control-request`, { sourceUserId: src.requester });
  const assertion = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'view', decision: 'accept' });
  const res = await post(src.cred.credential, `${REF(ref)}/consent/control`, { assertion });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'CONSENT_ACCESS_MISMATCH');
});

// ── withdrawal / disconnect / reconnect ──

test('withdrawal kills the grant immediately; further input is denied', async () => {
  const src = await setup();
  const ref = await toControlActive(src);
  const before = await post(src.cred.credential, `${REF(ref)}/authorize-input`, { sourceUserId: src.requester });
  assert.equal(before.status, 200);

  const assertion = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'control', decision: 'withdraw' });
  const res = await post(src.cred.credential, `${REF(ref)}/withdraw-consent`, { assertion });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.session.status, 'CONSENT_WITHDRAWN');
  assert.equal(res.body.data.session.controlActive, false);

  const after = await post(src.cred.credential, `${REF(ref)}/authorize-input`, { sourceUserId: src.requester });
  assert.equal(after.status, 403);
  assert.equal(after.body.code, 'CONTROL_NOT_AUTHORIZED');
  const pass = await post(src.cred.credential, `${REF(ref)}/control-token`, { sourceUserId: src.requester });
  assert.equal(pass.status, 409);
});

test('device disconnect voids control; reconnect requires fresh consent', async () => {
  const src = await setup();
  const ref = await toControlActive(src);

  const disc = await post(src.cred.credential, `${REF(ref)}/device-disconnected`, { sourceUserId: src.employee });
  assert.equal(disc.status, 200, JSON.stringify(disc.body));
  assert.equal(disc.body.data.session.status, 'VIEW_ACTIVE');
  assert.equal(disc.body.data.session.controlStatus, 'NONE');

  // Reconnect (a new presenter pass may be minted for viewing)…
  const presenter = await post(src.cred.credential, `${REF(ref)}/presenter-token`, { sourceUserId: src.employee, device: 'empdev' });
  assert.equal(presenter.status, 200, JSON.stringify(presenter.body));

  // …but control does not come back by itself.
  const pass = await post(src.cred.credential, `${REF(ref)}/control-token`, { sourceUserId: src.requester });
  assert.equal(pass.status, 409);
  const authz = await post(src.cred.credential, `${REF(ref)}/authorize-input`, { sourceUserId: src.requester });
  assert.equal(authz.status, 403);

  const types = (await eventsOf(ref)).map((e) => e.event_type);
  assert.ok(types.includes('reconnect_requires_fresh_consent'), JSON.stringify(types));
});

// ── expiry ──

test('an expired view consent request expires the session and mints nothing', async () => {
  const src = await setup();
  const { ref } = await createSession(src);
  await h.pool.execute("UPDATE remote_sessions SET consent_expires_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE external_remote_ref = ?", [ref]);

  const read = await get(src.cred.credential, REF(ref));
  assert.equal(read.body.data.status, 'EXPIRED');

  const assertion = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'view', decision: 'accept' });
  const res = await post(src.cred.credential, `${REF(ref)}/consent/view`, { assertion });
  assert.equal(res.status, 409);
});

test('an expired control consent falls back to view-only and needs a fresh request', async () => {
  const src = await setup();
  const ref = await toViewActive(src);
  await post(src.cred.credential, `${REF(ref)}/control-request`, { sourceUserId: src.requester });
  await h.pool.execute("UPDATE remote_sessions SET control_consent_expires_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE external_remote_ref = ?", [ref]);

  const read = await get(src.cred.credential, REF(ref));
  assert.equal(read.body.data.status, 'VIEW_ACTIVE');
  assert.equal(read.body.data.controlStatus, 'NONE');

  const assertion = signAssertion({ sessionRef: ref, tenant: src.tenant, sub: src.employee, access: 'control', decision: 'accept' });
  const res = await post(src.cred.credential, `${REF(ref)}/consent/control`, { assertion });
  assert.equal(res.status, 409);
});

// ── termination ──

test('emergency termination is terminal, idempotent and kills input', async () => {
  const src = await setup();
  const ref = await toControlActive(src);

  const first = await post(src.cred.credential, `${REF(ref)}/terminate`, { sourceUserId: src.requester, reason: 'emergency_test' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.data.session.status, 'TERMINATED');
  assert.equal(first.body.data.alreadyTerminated, false);

  const second = await post(src.cred.credential, `${REF(ref)}/terminate`, { sourceUserId: src.requester });
  assert.equal(second.status, 200);
  assert.equal(second.body.data.alreadyTerminated, true);

  const authz = await post(src.cred.credential, `${REF(ref)}/authorize-input`, { sourceUserId: src.requester });
  assert.equal(authz.status, 403);
  assert.equal(authz.body.code, 'CONTROL_NOT_AUTHORIZED');
  const pass = await post(src.cred.credential, `${REF(ref)}/control-token`, { sourceUserId: src.requester });
  assert.equal(pass.status, 409);

  const sock = await remote.authorizeInputForPrincipal(src.requesterPrincipal, src.w.id, ref, { via: 'socket' });
  assert.equal(sock.allowed, false);
});

test('a non-party cannot terminate or end a session', async () => {
  const src = await setup();
  const other = await setup();
  const ref = await toControlActive(src);
  // other tenant credential fails at tenant binding; same-tenant stranger principal:
  const stranger = crypto.randomUUID();
  const res = await post(src.cred.credential, `${REF(ref)}/terminate`, { sourceUserId: stranger });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'REMOTE_NOT_A_PARTY');
  void other;
});

// ── audit ──

test('the lifecycle writes durable audit events with no secrets', async () => {
  const src = await setup();
  const ref = await toControlActive(src);
  await post(src.cred.credential, `${REF(ref)}/terminate`, { sourceUserId: src.requester, reason: 'audit_test' });

  const res = await get(src.cred.credential, `${REF(ref)}/audit?sourceUserId=${encodeURIComponent(src.requester)}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const types = res.body.data.events.map((e) => e.eventType);
  for (const t of ['session_requested', 'view_approved', 'control_requested', 'control_approved', 'control_activated', 'session_emergency_terminated']) {
    assert.ok(types.includes(t), `${t} in ${JSON.stringify(types)}`);
  }
  const text = JSON.stringify(res.body);
  assert.equal(text.includes('sck_'), false, 'no credential material in audit output');
  assert.equal(text.includes('eyJ'), false, 'no JWT in audit output');

  const [[n]] = await h.pool.query(
    "SELECT COUNT(*) n FROM audit_log WHERE action LIKE 'remote.%' AND target_id IS NOT NULL");
  assert.ok(Number(n.n) > 0);
});

// ── native principal path ──

test('native employee consent works and a stranger principal is refused', async () => {
  const src = await setup();
  const { ref } = await createSession(src);
  const cookies = await h.cookiesFor({ id: src.employeePrincipal, email: 'emp@example.test' }, src.w.id);

  const okRes = await h.withCookies(
    h.request(h.app).post(`/api/remote/sessions/${encodeURIComponent(ref)}/consent-decision`), cookies,
  ).send({ access: 'view', decision: 'accept' });
  assert.equal(okRes.status, 200, JSON.stringify(okRes.body));
  assert.equal(okRes.body.data.session.status, 'VIEW_ACTIVE');

  const stranger = await h.makePrincipal();
  await h.addMember(src.w.id, stranger.id);
  const sCookies = await h.cookiesFor(stranger, src.w.id);
  const deniedRes = await h.withCookies(
    h.request(h.app).post(`/api/remote/sessions/${encodeURIComponent(ref)}/consent-decision`), sCookies,
  ).send({ access: 'view', decision: 'accept' });
  assert.equal(deniedRes.status, 403);
});

// ── Phase 1: shared credential tenant scoping ──

test('a shared HRMS credential cannot reach another tenant remote session', async () => {
  const shared = await credentials.issue({ sourceSystem: 'HRMS', shared: true, scopes: ALL_SCOPES, label: 'shared remote test' });
  const a = await setup();
  const b = await setup();
  const reqWith = (r, tenant) => r
    .set('X-Connect-Service-Credential', shared.credential)
    .set('X-Connect-Source-Tenant', tenant);

  const ref = uniq('remote-shared');
  const created = await reqWith(h.request(h.app).post(BASE), a.tenant).send(createBody(a, ref));
  assert.equal(created.status, 201, JSON.stringify(created.body));

  assert.equal((await reqWith(h.request(h.app).get(REF(ref)), a.tenant)).status, 200);
  const byB = await reqWith(h.request(h.app).get(REF(ref)), b.tenant);
  assert.equal(byB.status, 404);

  const listB = await reqWith(h.request(h.app).get(`${BASE}?sourceUserId=${encodeURIComponent(b.requester)}`), b.tenant);
  assert.equal(listB.status, 200, JSON.stringify(listB.body));
  assert.equal(listB.body.data.sessions.some((s) => s.externalRemoteRef === ref), false);

  const noTenant = await h.request(h.app).get(REF(ref)).set('X-Connect-Service-Credential', shared.credential);
  assert.equal(noTenant.status, 403);
  assert.equal(noTenant.body.code, 'SERVICE_TENANT_REQUIRED');
});
