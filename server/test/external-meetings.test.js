// ─────────────────────────────────────────────────────────────
// test/external-meetings.test.js  —  Phase 5.2 external meeting API
// ─────────────────────────────────────────────────────────────
// Real database, real app, real service credentials, real meeting rows.
// LiveKit is not contacted: only the "is it configured" check is used, so a
// fake URL and keys are enough.
// ─────────────────────────────────────────────────────────────

process.env.LIVEKIT_URL = process.env.LIVEKIT_URL || 'wss://livekit.test';
process.env.LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || 'test-key';
process.env.LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || 'test-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { v4: uuidv4 } = require('uuid');
const h = require('./helpers');
const credentials = require('../src/services/integrationCredentialService');

const CREATE = '/api/service/v1/meetings';
const GET = (ref) => `/api/service/v1/meetings/${encodeURIComponent(ref)}`;

const post = (credential, body) => {
  const req = h.request(h.app).post(CREATE);
  return (credential ? req.set('X-Connect-Service-Credential', credential) : req).send(body);
};
const get = (credential, ref) => {
  const req = h.request(h.app).get(GET(ref));
  return credential ? req.set('X-Connect-Service-Credential', credential) : req;
};

let seq = 0;
const uniq = (p = 'ref') => `${p}-${Date.now()}-${++seq}`;

/**
 * A workspace linked to one source tenant, one member with a verified identity,
 * and a credential with every Meet scope.
 */
async function setupSource({ system = 'HRMS', tenant = uniq('tenant'), workspaceName = 'External meet workspace', scopes } = {}) {
  const w = await h.makeWorkspace(workspaceName);
  await h.workspaces.linkSource({ workspaceId: w.id, sourceSystem: system, sourceTenantId: tenant });
  const p = await h.makePrincipal();
  await h.addMember(w.id, p.id);
  const [[t]] = await h.pool.query('SELECT id FROM source_tenants WHERE source_system = ? AND source_tenant_id = ?', [system, tenant]);
  const sourceUserId = uniq('src-user');
  await h.pool.execute(
    "INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status) VALUES (?, ?, ?, ?, 'verified')",
    [uuidv4(), t.id, sourceUserId, p.id],
  );
  const cred = await credentials.issue({ sourceSystem: system, sourceTenantId: tenant, scopes, label: `${system} test` });
  return { w, p, tenant, tenantRowId: t.id, sourceUserId, cred };
}

const meetingBody = (over = {}) => ({
  externalMeetingRef: uniq('ext'),
  title: 'Integration meeting',
  startsAt: new Date(Date.now() + 3600 * 1000).toISOString(),
  durationMin: 30,
  timezone: 'Asia/Kolkata',
  ...over,
});

const attachUser = (src, body = {}) => ({ ...body, sourceUserId: src.sourceUserId });
// Meetings created through the API for one reference — tests share a database, so
// a global count would include meetings made by earlier tests.
const countForRef = async (ref) => Number((await h.pool.query(
  'SELECT COUNT(*) AS n FROM external_meeting_links WHERE external_meeting_ref = ? AND meeting_id IS NOT NULL', [ref]))[0][0].n);
const countAll = async () => Number((await h.pool.query('SELECT COUNT(*) AS n FROM meetings'))[0][0].n);
const titleForRef = async (ref) => (await h.pool.query(
  'SELECT m.title FROM external_meeting_links l JOIN meetings m ON m.id = l.meeting_id WHERE l.external_meeting_ref = ?', [ref]))[0][0]?.title;

before(async () => {
  await h.ensureSchema();
  await h.truncateAll();
});

after(async () => { await h.close(); });

// ── creation ──

test('a valid HRMS request creates one scheduled meeting', async () => {
  const src = await setupSource({ system: 'HRMS' });
  const body = attachUser(src, meetingBody({ description: 'Kick-off' }));
  const res = await post(src.cred.credential, body);

  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.externalMeetingRef, body.externalMeetingRef);
  assert.equal(res.body.data.sourceSystem, 'HRMS');
  assert.equal(res.body.data.status, 'scheduled');
  assert.equal(res.body.data.workspaceId, src.w.id);
  assert.match(res.body.data.meetingCode, /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
  assert.equal(res.body.data.createdBySourceUserId, src.sourceUserId);
  assert.ok(res.body.data.joinUrl);

  const [[row]] = await h.pool.query('SELECT host_id, workspace_id, title FROM meetings WHERE id = ?', [res.body.data.connectMeetingId]);
  assert.equal(row.host_id, src.p.id);
  assert.equal(row.workspace_id, src.w.id);
  assert.equal(row.title, body.title);
});

test('a valid CRM request creates one meeting in the CRM workspace', async () => {
  const src = await setupSource({ system: 'CRM' });
  const res = await post(src.cred.credential, attachUser(src, meetingBody({ title: 'CRM meeting' })));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.sourceSystem, 'CRM');
  assert.equal(res.body.data.workspaceId, src.w.id);
});

test('an immediate meeting (no start time) is created as instant', async () => {
  const src = await setupSource({ system: 'HRMS' });
  const body = attachUser(src, { externalMeetingRef: uniq('now'), title: 'Call now' });
  const res = await post(src.cred.credential, body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.kind, 'instant');
  assert.equal(res.body.data.startsAt, null);
});

test('a registered tenant with no workspace is refused, and nothing is created', async () => {
  const tenant = uniq('lonely');
  await h.pool.execute('INSERT INTO source_tenants (id, source_system, source_tenant_id) VALUES (?, ?, ?)', [uuidv4(), 'HRMS', tenant]);
  const cred = await credentials.issue({ sourceSystem: 'HRMS', sourceTenantId: tenant });
  const before = await countAll();
  const ref = uniq('ext');

  const res = await post(cred.credential, {
    externalMeetingRef: ref, title: 'No workspace', sourceUserId: 'someone',
  });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'TENANT_NOT_MAPPED');
  assert.equal(await countAll(), before);
  assert.equal(await countForRef(ref), 0);
});

test('an unmapped source user is refused', async () => {
  const src = await setupSource({ system: 'HRMS' });
  const before = await countAll();
  const res = await post(src.cred.credential, {
    ...meetingBody(), sourceUserId: 'nobody-here',
  });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SOURCE_USER_UNMAPPED');
  assert.equal(await countAll(), before);
});

test('an unverified identity mapping is refused', async () => {
  const src = await setupSource({ system: 'CRM' });
  await h.pool.execute("UPDATE external_identities SET verification_status = 'pending' WHERE source_user_id = ?", [src.sourceUserId]);
  const res = await post(src.cred.credential, attachUser(src, meetingBody()));
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SOURCE_USER_UNVERIFIED');
});

test('an inactive principal is refused', async () => {
  const src = await setupSource({ system: 'HRMS' });
  await h.pool.execute("UPDATE connect_principals SET status = 'disabled' WHERE id = ?", [src.p.id]);
  const res = await post(src.cred.credential, attachUser(src, meetingBody()));
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'PRINCIPAL_INACTIVE');
  await h.pool.execute("UPDATE connect_principals SET status = 'active' WHERE id = ?", [src.p.id]);
});

test('an inactive membership is refused', async () => {
  const src = await setupSource({ system: 'HRMS' });
  await h.pool.execute("UPDATE workspace_memberships SET status = 'suspended' WHERE workspace_id = ? AND principal_id = ?", [src.w.id, src.p.id]);
  h.workspaces.forget(src.p.id, src.w.id);
  const res = await post(src.cred.credential, attachUser(src, meetingBody()));
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'MEMBERSHIP_REQUIRED');
});

test('a principal without meetings.create is refused', async () => {
  const src = await setupSource({ system: 'HRMS' });
  // A people-copy row (the HRMS mirror) with no meeting permission takes
  // precedence in accessService, so the role decides.
  await h.pool.execute(
    "INSERT INTO users (id, email, first_name, last_name, role, permissions, is_active) VALUES (?, ?, 'No', 'Meetings', 'intern', JSON_ARRAY(), 1)",
    [src.p.id, `${src.p.id}@example.test`],
  );
  require('../src/services/accessService').invalidateUser(src.p.id);

  const res = await post(src.cred.credential, attachUser(src, meetingBody()));
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'MEETING_CREATION_NOT_ALLOWED');
});

test('invalid input is rejected before anything is created', async () => {
  const src = await setupSource({ system: 'HRMS' });
  const before = await countAll();
  const cases = [
    [{ title: 'No reference' }, 'EXTERNAL_REFERENCE_REQUIRED'],
    [{ externalMeetingRef: 'bad ref!', title: 'Bad reference' }, 'EXTERNAL_REFERENCE_INVALID'],
    [{ externalMeetingRef: uniq('x'), title: 'A' }, 'TITLE_REQUIRED'],
    [{ externalMeetingRef: uniq('x'), title: 'Past', startsAt: new Date(Date.now() - 3600 * 1000).toISOString() }, 'STARTS_AT_IN_PAST'],
    [{ externalMeetingRef: uniq('x'), title: 'Bad date', startsAt: 'tomorrow' }, 'STARTS_AT_INVALID'],
    [{ externalMeetingRef: uniq('x'), title: 'Bad zone', timezone: 'Mars/Olympus' }, 'TIMEZONE_INVALID'],
    [{ externalMeetingRef: uniq('x'), title: 'Bad duration', durationMin: 0 }, 'DURATION_INVALID'],
  ];
  for (const [body, code] of cases) {
    const res = await post(src.cred.credential, attachUser(src, body));
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, code, JSON.stringify(body));
  }
  assert.equal(await countAll(), before);
});

// ── idempotency ──

test('the same reference and body returns the same meeting', async () => {
  const src = await setupSource({ system: 'HRMS' });
  const body = attachUser(src, meetingBody());
  const first = await post(src.cred.credential, body);
  assert.equal(first.status, 201);

  const second = await post(src.cred.credential, body);
  assert.equal(second.status, 200);
  assert.equal(second.body.data.connectMeetingId, first.body.data.connectMeetingId);
  assert.equal(await countForRef(body.externalMeetingRef), 1);
});

test('the same reference with a different body is a conflict, not an overwrite', async () => {
  const src = await setupSource({ system: 'CRM' });
  const body = attachUser(src, meetingBody());
  await post(src.cred.credential, body);

  const changed = await post(src.cred.credential, { ...body, title: 'Different title' });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.code, 'EXTERNAL_REFERENCE_CONFLICT');
  assert.equal(await titleForRef(body.externalMeetingRef), body.title);
});

test('two concurrent requests create one meeting', async () => {
  const src = await setupSource({ system: 'HRMS' });
  const body = attachUser(src, meetingBody());
  const [a, b] = await Promise.all([post(src.cred.credential, body), post(src.cred.credential, body)]);

  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 409], JSON.stringify([a.body, b.body]));
  const loser = a.status === 409 ? a : b;
  assert.equal(loser.body.code, 'MEETING_CREATION_IN_PROGRESS');

  const retry = await post(src.cred.credential, body);
  assert.equal(retry.status, 200);
  assert.equal(await countForRef(body.externalMeetingRef), 1);
});

// ── retrieval ──

test('a meeting can be read back by its own source and tenant only', async () => {
  const hrms = await setupSource({ system: 'HRMS' });
  const crm = await setupSource({ system: 'CRM' });
  const hrmsBody = attachUser(hrms, meetingBody());
  const crmBody = attachUser(crm, meetingBody());
  const created = await post(hrms.cred.credential, hrmsBody);
  await post(crm.cred.credential, crmBody);
  assert.equal(created.status, 201);

  const own = await get(hrms.cred.credential, hrmsBody.externalMeetingRef);
  assert.equal(own.status, 200);
  assert.equal(own.body.data.connectMeetingId, created.body.data.connectMeetingId);

  // CRM credential on an HRMS reference, and HRMS on a CRM reference
  assert.equal((await get(crm.cred.credential, hrmsBody.externalMeetingRef)).status, 404);
  assert.equal((await get(hrms.cred.credential, crmBody.externalMeetingRef)).status, 404);

  // same source system, another tenant
  const otherTenant = await setupSource({ system: 'HRMS' });
  assert.equal((await get(otherTenant.cred.credential, hrmsBody.externalMeetingRef)).status, 404);

  const unknown = await get(hrms.cred.credential, 'no-such-reference');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, 'EXTERNAL_MEETING_NOT_FOUND');
});

test('the response carries no LiveKit token and no participant data', async () => {
  const src = await setupSource({ system: 'HRMS' });
  const body = attachUser(src, meetingBody());
  const created = await post(src.cred.credential, body);
  const read = await get(src.cred.credential, body.externalMeetingRef);

  for (const res of [created, read]) {
    const text = JSON.stringify(res.body);
    assert.equal(text.includes('livekit'), false);
    assert.equal(text.includes('"token"'), false);
    assert.equal(text.includes('eyJ'), false);       // a JWT starts like this
    assert.equal(Object.keys(res.body.data).includes('token'), false);
    assert.equal(Object.keys(res.body.data).includes('participants'), false);
    assert.equal(Object.keys(res.body.data).includes('hostId'), false);
  }
});

// ── scope and credential checks on the v1 routes ──

test('a credential without meet.create cannot create', async () => {
  const src = await setupSource({ system: 'HRMS', scopes: ['meet.integration', 'meet.read'] });
  const res = await post(src.cred.credential, attachUser(src, meetingBody()));
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_SCOPE_REQUIRED');
});

test('a credential without meet.read cannot read', async () => {
  const src = await setupSource({ system: 'HRMS', scopes: ['meet.integration', 'meet.create'] });
  const body = attachUser(src, meetingBody());
  const created = await post(src.cred.credential, body);
  assert.equal(created.status, 201);
  const res = await get(src.cred.credential, body.externalMeetingRef);
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_SCOPE_REQUIRED');
});

test('a revoked credential is refused on the v1 routes', async () => {
  const src = await setupSource({ system: 'HRMS' });
  await credentials.revoke({ keyId: src.cred.keyId });
  const res = await post(src.cred.credential, attachUser(src, meetingBody()));
  assert.equal(res.status, 401);
});

test('an expired credential is refused on the v1 routes', async () => {
  const src = await setupSource({ system: 'CRM' });
  await h.pool.execute('UPDATE integration_service_credentials SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id = ?', [src.cred.id]);
  const res = await post(src.cred.credential, attachUser(src, meetingBody()));
  assert.equal(res.status, 401);
});

test('a missing credential is refused on the v1 routes', async () => {
  const res = await h.request(h.app).post(CREATE).send({});
  assert.equal(res.status, 401);
  assert.equal(res.body.code, 'SERVICE_AUTH_REQUIRED');
});

// ── regression: existing Meet behavior ──

test('the existing signed-in meeting creation still works', async () => {
  const w = await h.makeWorkspace('UI meet workspace');
  const p = await h.makePrincipal();
  await h.addMember(w.id, p.id);
  const cookies = await h.cookiesFor(p, w.id);

  const res = await h.withCookies(h.request(h.app).post('/api/meet'), cookies)
    .send({ title: 'Scheduled from the UI', startsAt: new Date(Date.now() + 3600 * 1000).toISOString(), durationMin: 30 });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.meeting.title, 'Scheduled from the UI');
});

test('the existing interview integration is unchanged', async () => {
  const res = await h.request(h.app)
    .post('/api/integration/meetings/interview')
    .set('X-Connect-Secret', process.env.CONNECT_SHARED_SECRET)
    .send({ hostUserId: 'someone', interviewId: 'i-2', title: 'Interview', date: '2027-02-10', time: '10:00', candidate: { email: 'c@example.test', name: 'C' } });
  assert.equal(res.status, 200);

  const missingSecret = await h.request(h.app).post('/api/integration/meetings/interview').send({});
  assert.equal(missingSecret.status, 404);
});

// ── Phase 1: shared credential tenant scoping ──

test('a shared HRMS credential is scoped to its X-Connect-Source-Tenant tenant', async () => {
  const shared = await credentials.issue({ sourceSystem: 'HRMS', shared: true, label: 'shared meeting test' });
  const a = await setupSource();
  const b = await setupSource();
  const reqWith = (r, tenant) => r
    .set('X-Connect-Service-Credential', shared.credential)
    .set('X-Connect-Source-Tenant', tenant);

  const body = attachUser(a, meetingBody());
  const created = await reqWith(h.request(h.app).post(CREATE), a.tenant).send(body);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const ref = body.externalMeetingRef;

  // The same shared credential works for tenant A.
  assert.equal((await reqWith(h.request(h.app).get(GET(ref)), a.tenant)).status, 200);

  // Tenant B cannot read, update or cancel tenant A's meeting.
  const readByB = await reqWith(h.request(h.app).get(GET(ref)), b.tenant);
  assert.equal(readByB.status, 404);
  const patchByB = await reqWith(h.request(h.app).patch(GET(ref)), b.tenant).send({ title: 'Hijacked' });
  assert.equal(patchByB.status, 404);
  const cancelByB = await reqWith(h.request(h.app).post(`${GET(ref)}/cancel`), b.tenant).send({ sourceUserId: b.sourceUserId });
  assert.equal(cancelByB.status, 404);

  // No tenant header is refused.
  const noTenant = await h.request(h.app).get(GET(ref))
    .set('X-Connect-Service-Credential', shared.credential);
  assert.equal(noTenant.status, 403);
  assert.equal(noTenant.body.code, 'SERVICE_TENANT_REQUIRED');
});
