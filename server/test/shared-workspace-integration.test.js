// Phase 2B — cross-application shared workspace integration.
// One verified company links an HRMS tenant and a CRM tenant to ONE Connect
// workspace. All eligible users from both sources are provisioned, discoverable
// and able to use ordinary collaboration features. Unrelated companies stay
// isolated. Ordinary members cannot administer the workspace.
process.env.LIVEKIT_URL = process.env.LIVEKIT_URL || 'wss://livekit.invalid';
process.env.LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || 'test-lk-key';
process.env.LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || 'test-lk-secret-012345678901234567890123456789';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const h = require('./helpers');
const reconcile = require('../src/services/hrmsDirectoryReconcile');
const crmSync = require('../src/services/crmDirectorySync');
const cm = require('../src/services/companyMappingService');
const access = require('../src/services/accessService');

const { io } = require(require.resolve('socket.io-client', { paths: [path.join(__dirname, '..', '..', 'client')] }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tenantId(system, external) {
  const [[row]] = await h.pool.query(
    'SELECT id FROM source_tenants WHERE source_system = ? AND source_tenant_id = ?', [system, external]);
  return row.id;
}

async function linkCompany(wsId, hrmsExt, crmExt) {
  const mapping = await cm.create({
    workspaceId: wsId,
    hrmsSourceTenantId: await tenantId('HRMS', hrmsExt),
    crmSourceTenantId: await tenantId('CRM', crmExt),
  });
  return cm.verify({ mappingId: mapping.id, method: 'test' });
}

async function userFor(internal, sourceUserId) {
  const id = await h.identity.verifiedPrincipalFor(internal, sourceUserId);
  const p = await h.identity.get(id);
  return { id, email: p.email, cookies: await h.cookiesFor({ id, email: p.email }, null) };
}

let server;
let port;
let companyA;
let companyB;

test.before(async () => {
  await h.ensureSchema();
  await h.truncateAll();

  companyA = await h.makeWorkspace('Company A', [
    { system: 'HRMS', tenantId: 'org-a' },
  ]);
  await h.workspaces.registerCrmSourceTenant({ sourceTenantId: 'crm-a' });
  companyA.hrmsInternal = await tenantId('HRMS', 'org-a');
  companyA.crmInternal = await tenantId('CRM', 'crm-a');
  companyA.mapping = await linkCompany(companyA.id, 'org-a', 'crm-a');

  // Provision all six eligible users: HRMS admin + A/B, CRM admin + A/B.
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-a',
    complete: true,
    hasMore: false,
    records: [
      { sourceUserId: 'h-admin', workEmail: 'h-admin@a.test', displayName: 'HRMS Admin', status: 'ACTIVE', systemRole: 'ORG_ADMIN' },
      { sourceUserId: 'h-a', workEmail: 'h-a@a.test', displayName: 'HRMS Employee A', status: 'ACTIVE', systemRole: 'EMPLOYEE' },
      { sourceUserId: 'h-b', workEmail: 'h-b@a.test', displayName: 'HRMS Employee B', status: 'ACTIVE', systemRole: 'EMPLOYEE' },
    ],
  });
  await crmSync.syncSnapshot({
    sourceTenantId: 'crm-a',
    syncId: 'sync-a-1',
    batchId: 'sync-a-1:p0',
    complete: true,
    hasMore: false,
    records: [
      { sourceUserId: 'c-admin', email: 'c-admin@a.test', displayName: 'CRM Admin', roleName: 'ADMIN', status: 'active' },
      { sourceUserId: 'c-a', email: 'c-a@a.test', displayName: 'CRM User A', roleName: 'SALES', status: 'active' },
      { sourceUserId: 'c-b', email: 'c-b@a.test', displayName: 'CRM User B', roleName: 'SALES', status: 'active' },
    ],
  });

  companyA.users = {
    hAdmin: await userFor(companyA.hrmsInternal, 'h-admin'),
    hA: await userFor(companyA.hrmsInternal, 'h-a'),
    hB: await userFor(companyA.hrmsInternal, 'h-b'),
    cAdmin: await userFor(companyA.crmInternal, 'c-admin'),
    cA: await userFor(companyA.crmInternal, 'c-a'),
    cB: await userFor(companyA.crmInternal, 'c-b'),
  };
  for (const u of Object.values(companyA.users)) {
    const p = await h.identity.get(u.id);
    u.cookies = await h.cookiesFor({ id: u.id, email: p.email }, companyA.id);
  }

  // Unrelated company B with its own linked mapping + user.
  companyB = await h.makeWorkspace('Company B', [
    { system: 'HRMS', tenantId: 'org-b' },
  ]);
  await h.workspaces.registerCrmSourceTenant({ sourceTenantId: 'crm-b' });
  companyB.hrmsInternal = await tenantId('HRMS', 'org-b');
  companyB.crmInternal = await tenantId('CRM', 'crm-b');
  await linkCompany(companyB.id, 'org-b', 'crm-b');
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-b',
    complete: true,
    hasMore: false,
    records: [
      { sourceUserId: 'b-emp', workEmail: 'b-emp@b.test', displayName: 'Other Company Employee', status: 'ACTIVE', systemRole: 'EMPLOYEE' },
    ],
  });
  companyB.users = {
    bEmp: await userFor(companyB.hrmsInternal, 'b-emp'),
  };
  {
    const p = await h.identity.get(companyB.users.bEmp.id);
    companyB.users.bEmp.cookies = await h.cookiesFor({ id: p.id, email: p.email }, companyB.id);
  }

  server = http.createServer(h.app);
  require('../src/services/chatRealtime').init(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await h.close();
});

// ── 1. all six users resolve to the same workspace ─────────────────────────
test('all six eligible HRMS and CRM users are provisioned into the same workspace', async () => {
  const all = Object.values(companyA.users);
  assert.equal(all.length, 6);
  for (const u of all) {
    const m = await h.workspaces.membership(u.id, companyA.id, { fresh: true });
    assert.ok(m, `principal ${u.id} has a membership`);
    assert.equal(m.status, 'active');
  }
  const [[count]] = await h.pool.query(
    'SELECT COUNT(*) AS n FROM workspace_memberships WHERE workspace_id = ? AND status = ?', [companyA.id, 'active']);
  assert.equal(Number(count.n), 6);
  assert.equal((await h.workspaces.membership(companyA.users.hAdmin.id, companyA.id, { fresh: true })).role, 'WORKSPACE_ADMIN');
  assert.equal((await h.workspaces.membership(companyA.users.cAdmin.id, companyA.id, { fresh: true })).role, 'WORKSPACE_ADMIN');
  for (const key of ['hA', 'hB', 'cA', 'cB']) {
    assert.equal((await h.workspaces.membership(companyA.users[key].id, companyA.id, { fresh: true })).role, 'MEMBER');
  }
  // both source tenants are linked to the same workspace
  const [links] = await h.pool.query(
    'SELECT source_tenant_id FROM workspace_source_links WHERE workspace_id = ?', [companyA.id]);
  assert.equal(links.length, 2);
  assert.equal(companyA.mapping.verification_status, 'verified');
});

// ── 2-4. cross-source discovery in both directions ─────────────────────────
test('HRMS employee A discovers HRMS employee B and both CRM users; CRM user A discovers HRMS employees', async () => {
  const search = async (cookies, q) => {
    const res = await h.request(h.app).get(`/api/chat/people?q=${encodeURIComponent(q)}`)
      .set('Cookie', cookies.header);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.data;
  };

  // HRMS employee A -> HRMS employee B
  const hrmsB = await search(companyA.users.hA.cookies, 'HRMS Employee B');
  assert.ok(hrmsB.some((p) => p.id === companyA.users.hB.id), 'HRMS A finds HRMS B');

  // HRMS employee A -> CRM user A
  const crmAFromHrms = await search(companyA.users.hA.cookies, 'CRM User A');
  assert.ok(crmAFromHrms.some((p) => p.id === companyA.users.cA.id), 'HRMS A finds CRM A');

  // CRM user A -> HRMS employee A
  const hrmsAFromCrm = await search(companyA.users.cA.cookies, 'HRMS Employee A');
  assert.ok(hrmsAFromCrm.some((p) => p.id === companyA.users.hA.id), 'CRM A finds HRMS A');

  // list without a query returns all colleagues in the workspace
  const everyone = await search(companyA.users.hA.cookies, '');
  const ids = new Set(everyone.map((p) => p.id));
  for (const key of ['hAdmin', 'hB', 'cAdmin', 'cA', 'cB']) {
    assert.ok(ids.has(companyA.users[key].id), `HRMS A sees ${key}`);
  }
  assert.ok(!ids.has(companyA.users.hA.id), 'self is not listed');
});

// ── 5. cross-source meetings ────────────────────────────────────────────────
test('HRMS employee A can create a meeting inviting CRM user A, who can join', async () => {
  const created = await h.request(h.app).post('/api/meet')
    .set('Cookie', companyA.users.hA.cookies.header)
    .send({ title: 'Cross-source sync', invitees: [companyA.users.cA.id], sendInvites: false });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const code = created.body.data.meeting.code;

  const joined = await h.request(h.app).post(`/api/meet/${code}/join`)
    .set('Cookie', companyA.users.cA.cookies.header).send({});
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.ok(joined.body.data.token, 'invitee gets a LiveKit token');
});

// ── 6. cross-source messaging ───────────────────────────────────────────────
test('HRMS employee A and CRM user A can message each other in a direct chat', async () => {
  const direct = await h.request(h.app).post('/api/chat/direct')
    .set('Cookie', companyA.users.hA.cookies.header)
    .send({ userId: companyA.users.cA.id });
  assert.ok([200, 201].includes(direct.status), JSON.stringify(direct.body));
  const convId = direct.body.data.id;

  const sent = await h.request(h.app).post(`/api/chat/conversations/${convId}/messages`)
    .set('Cookie', companyA.users.hA.cookies.header).send({ text: 'Hello from HRMS' });
  assert.ok([200, 201].includes(sent.status), JSON.stringify(sent.body));

  const reply = await h.request(h.app).post(`/api/chat/conversations/${convId}/messages`)
    .set('Cookie', companyA.users.cA.cookies.header).send({ text: 'Hello from CRM' });
  assert.ok([200, 201].includes(reply.status), JSON.stringify(reply.body));

  const list = await h.request(h.app).get(`/api/chat/conversations/${convId}/messages`)
    .set('Cookie', companyA.users.cA.cookies.header);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const bodies = (list.body.data.messages || list.body.data).map((m) => m.body || m.text);
  assert.ok(bodies.includes('Hello from HRMS'));
});

// ── 7. eligible cross-source calls (Socket.IO) ──────────────────────────────
function connectSocket(cookies) {
  return new Promise((resolve) => {
    const socket = io(`http://127.0.0.1:${port}`, {
      path: '/api/socket', transports: ['websocket'], reconnection: false, forceNew: true, timeout: 3000,
      extraHeaders: { Cookie: cookies.header },
    });
    const done = (v) => { socket.removeAllListeners('connect'); socket.removeAllListeners('connect_error'); resolve(v); };
    socket.once('connect', () => done({ socket }));
    socket.once('connect_error', (err) => done({ socket, error: err.message }));
  });
}
const once = (socket, event, ms = 3000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => { socket.off(event, on); reject(new Error(`timed out waiting for ${event}`)); }, ms);
  const on = (d) => { clearTimeout(t); socket.off(event, on); resolve(d); };
  socket.on(event, on);
});
const emitAck = (socket, event, data) => new Promise((resolve) => socket.emit(event, data, resolve));

test('an HRMS member can call a CRM member from their direct chat', async () => {
  const direct = await h.request(h.app).post('/api/chat/direct')
    .set('Cookie', companyA.users.hA.cookies.header)
    .send({ userId: companyA.users.cB.id });
  assert.ok([200, 201].includes(direct.status), JSON.stringify(direct.body));
  const convId = direct.body.data.id;

  const caller = await connectSocket(companyA.users.hA.cookies);
  const callee = await connectSocket(companyA.users.cB.cookies);
  assert.equal(caller.error, undefined, 'caller socket connects');
  assert.equal(callee.error, undefined, 'callee socket connects');
  await sleep(150);

  const incoming = once(callee.socket, 'call:incoming');
  const ack = await emitAck(caller.socket, 'call:start', { conversationId: convId, video: false });
  assert.ok(ack && ack.callId, JSON.stringify(ack));
  const ring = await incoming;
  assert.equal(ring.callId, ack.callId);

  const accepted = await emitAck(callee.socket, 'call:accept', { callId: ack.callId });
  assert.ok(!accepted.error, JSON.stringify(accepted));
  caller.socket.emit('call:end', { callId: ack.callId });
  caller.socket.disconnect();
  callee.socket.disconnect();
});

// ── 8. file sharing ─────────────────────────────────────────────────────────
test('HRMS employee A can share a file with CRM user A, who can download it', async () => {
  const direct = await h.request(h.app).post('/api/chat/direct')
    .set('Cookie', companyA.users.hA.cookies.header)
    .send({ userId: companyA.users.cA.id });
  const convId = direct.body.data.id;

  const sent = await h.request(h.app).post(`/api/chat/conversations/${convId}/messages`)
    .set('Cookie', companyA.users.hA.cookies.header)
    .field('text', 'Shared file')
    .attach('files', Buffer.from('hello file contents'), 'note.txt');
  assert.ok([200, 201].includes(sent.status), JSON.stringify(sent.body));

  const msgs = await h.request(h.app).get(`/api/chat/conversations/${convId}/messages`)
    .set('Cookie', companyA.users.cA.cookies.header);
  const list = msgs.body.data.messages || msgs.body.data;
  const withFile = list.find((m) => (m.attachments || []).length);
  assert.ok(withFile, 'attachment is visible to the other side');

  const file = await h.request(h.app).get(`/api/chat/files/${withFile.attachments[0].id}`)
    .set('Cookie', companyA.users.cA.cookies.header);
  assert.equal(file.status, 200, JSON.stringify(file.body));
});

// ── 9. cross-company isolation ──────────────────────────────────────────────
test('an unrelated company stays isolated: no discovery, no chat, no meeting access', async () => {
  const other = companyB.users.bEmp;

  const people = await h.request(h.app).get('/api/chat/people?q=Other%20Company')
    .set('Cookie', companyA.users.hA.cookies.header);
  assert.equal(people.status, 200);
  assert.ok(!people.body.data.some((p) => p.id === other.id), 'other company user is not discoverable');

  const direct = await h.request(h.app).post('/api/chat/direct')
    .set('Cookie', companyA.users.hA.cookies.header).send({ userId: other.id });
  assert.equal(direct.status, 403, 'cannot start a chat with another company');

  const meet = await h.request(h.app).post('/api/meet')
    .set('Cookie', companyA.users.hA.cookies.header)
    .send({ title: 'Cross-company invite', invitees: [other.id], sendInvites: false });
  assert.equal(meet.status, 403, 'cannot invite another company user');

  // another company's user querying their own workspace does not see company A people
  const otherPeople = await h.request(h.app).get('/api/chat/people?q=HRMS')
    .set('Cookie', other.cookies.header);
  assert.ok(!otherPeople.body.data.some((p) => p.id === companyA.users.hA.id));
});

// ── 10. ordinary members cannot administer ──────────────────────────────────
test('ordinary members cannot change roles, membership, settings or company mappings', async () => {
  const memberCookie = companyA.users.hA.cookies;
  const role = await h.request(h.app).patch(`/api/workspaces/${companyA.id}/members/${companyA.users.cA.id}`)
    .set('Cookie', memberCookie.header).send({ role: 'WORKSPACE_ADMIN' });
  assert.equal(role.status, 403);
  assert.equal(role.body.code, 'WORKSPACE_ADMIN_REQUIRED');

  const add = await h.request(h.app).post(`/api/workspaces/${companyA.id}/members`)
    .set('Cookie', memberCookie.header).send({ email: h.unique('nope'), password: 'CorrectHorse123' });
  assert.equal(add.status, 403);

  const rename = await h.request(h.app).patch(`/api/workspaces/${companyA.id}`)
    .set('Cookie', memberCookie.header).send({ name: 'Hijacked' });
  assert.equal(rename.status, 403);

  const map = await h.request(h.app).post(`/api/admin/company-mappings/${companyA.mapping.id}/revoke`)
    .set('Cookie', memberCookie.header).send({});
  assert.equal(map.status, 403);
});

// ── member permissions ──────────────────────────────────────────────────────
test('HRMS and CRM ordinary members receive baseline collaboration permissions', async () => {
  for (const key of ['hA', 'hB', 'cA', 'cB']) {
    const me = await h.request(h.app).get('/api/auth/me')
      .set('Cookie', companyA.users[key].cookies.header);
    assert.equal(me.status, 200, JSON.stringify(me.body));
    const perms = me.body.data.user.permissions;
    assert.ok(perms.includes('meetings.create'), `${key} can create meetings`);
    assert.ok(perms.includes('meetings.edit'), `${key} can edit meetings`);
    assert.ok(perms.includes('meetings.notify'), `${key} can invite`);
    assert.equal(perms.includes('settings.edit'), false, `${key} has no admin settings`);
    assert.equal(me.body.data.user.workspace.role, 'MEMBER');
  }
});
