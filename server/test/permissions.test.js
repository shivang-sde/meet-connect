// Phase 1.1 — Workstream G: Connect-owned baseline permissions.
//
// The fixed baseline (meetings.create / edit / notify, recordings view / create)
// must be enforced on the server, must not be self-assignable from a request
// body, must not make a MEMBER a workspace admin, and must stay separate from
// meeting-level host/cohost.
const test = require('node:test');
const assert = require('node:assert/strict');

// create() refuses to run without LiveKit credentials, before it reaches the
// permission check. Dummy values let the gate itself be exercised; no LiveKit
// call is made by the create path.
process.env.LIVEKIT_URL = process.env.LIVEKIT_URL || 'ws://127.0.0.1:7880';
process.env.LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || 'test-key';
process.env.LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || 'test-secret-0123456789012345678901';

const h = require('./helpers');

const BASELINE = ['meetings.create', 'meetings.edit', 'meetings.notify', 'meeting_recordings.view', 'meeting_recordings.create'];

let ws;
let member;
let memberCookies;

test.before(async () => {
  await h.ensureSchema();
  await h.truncateAll();
  ws = await h.makeWorkspace('Permissions workspace');
  member = await h.makePrincipal({ email: h.unique('perm-member') });
  await h.addMember(ws.id, member.id, 'MEMBER');
  memberCookies = await h.cookiesFor(member, ws.id);
});

test.after(async () => { await h.close(); });

let seq = 0;
const code = () => `prm-${String(++seq).padStart(4, '0')}-abc`;

// A carried-over (HRMS-derived) person with an explicit permission list.
async function legacyPerson(permissions) {
  const id = require('uuid').v4();
  const email = h.unique('legacy');
  await h.pool.query(
    `INSERT INTO connect_principals (id, email, display_name, status, is_independent) VALUES (?, ?, 'Legacy Person', 'active', 0)`,
    [id, email]);
  await h.pool.query(
    `INSERT INTO users (id, email, first_name, last_name, role, permissions, is_active, created_at)
     VALUES (?, ?, 'Legacy', 'Person', 'employee', ?, 1, NOW())`, [id, email, JSON.stringify(permissions)]);
  await h.addMember(ws.id, id, 'MEMBER');
  return { id, email, cookies: await h.cookiesFor({ id, email }, ws.id) };
}

async function meetingHostedBy(hostId, title = 'Hosted meeting') {
  const id = require('uuid').v4();
  await h.pool.query(
    `INSERT INTO meetings (id, workspace_id, code, title, host_id, kind, status, starts_at)
     VALUES (?, ?, ?, ?, ?, 'scheduled', 'scheduled', NOW())`,
    [id, ws.id, code(), title, hostId]);
  return id;
}

test('a Connect-owned account receives exactly the documented baseline permissions', async () => {
  const me = await h.request(h.app).get('/api/auth/me').set('Cookie', memberCookies.header);
  assert.equal(me.status, 200);
  assert.deepEqual(me.body.data.user.permissions.sort(), [...BASELINE].sort());
  assert.equal(me.body.data.user.role, 'member');
  assert.equal(me.body.data.user.workspace.role, 'MEMBER');
  assert.equal(me.body.data.user.isPlatformAdmin, false);
  assert.equal(me.body.data.user.independent, true);
});

test('baseline permissions let a member schedule a meeting, but not administer the workspace', async () => {
  const created = await h.request(h.app).post('/api/meet')
    .set('Cookie', memberCookies.header).send({ title: 'Member meeting', sendInvites: false });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const addMember = await h.request(h.app).post(`/api/workspaces/${ws.id}/members`)
    .set('Cookie', memberCookies.header).send({ email: h.unique('nope'), password: 'CorrectHorse123' });
  assert.equal(addMember.status, 403, 'a feature permission is not a workspace role');
  assert.equal(addMember.body.code, 'WORKSPACE_ADMIN_REQUIRED');

  const settings = await h.request(h.app).put(`/api/workspaces/${ws.id}/settings/meetings`)
    .set('Cookie', memberCookies.header).send({ remindMin: 5 });
  assert.equal(settings.status, 403, 'meetings.create does not imply settings.edit or WORKSPACE_ADMIN');
});

test('a principal without meetings.create is refused by the server', async () => {
  const nobody = await legacyPerson([]);
  const denied = await h.request(h.app).post('/api/meet')
    .set('Cookie', nobody.cookies.header).send({ title: 'Nope', sendInvites: false });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));

  // reading its own workspace meetings is still allowed — the refusal is narrow
  const list = await h.request(h.app).get('/api/meet').set('Cookie', nobody.cookies.header);
  assert.equal(list.status, 200);
});

test('a request body cannot grant permissions, a workspace role or platform admin', async () => {
  const res = await h.request(h.app).post('/api/meet').set('Cookie', memberCookies.header).send({
    title: 'Trying to escalate', sendInvites: false,
    permissions: ['settings.edit', 'retention.edit'], role: 'WORKSPACE_ADMIN', isPlatformAdmin: true,
    workspaceRole: 'WORKSPACE_ADMIN',
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));

  const me = await h.request(h.app).get('/api/auth/me').set('Cookie', memberCookies.header);
  assert.deepEqual(me.body.data.user.permissions.sort(), [...BASELINE].sort());
  assert.equal(me.body.data.user.workspace.role, 'MEMBER');
  assert.equal(me.body.data.user.isPlatformAdmin, false);

  // and the workspace admin surface is still closed
  const admin = await h.request(h.app).post('/api/workspaces')
    .set('Cookie', memberCookies.header).send({ name: 'Sneaky workspace' });
  assert.ok([403, 404].includes(admin.status));
});

test('recording needs meeting_recordings.create, checked before anything else', async () => {
  const nobody = await legacyPerson([]);
  const meetingId = await meetingHostedBy(nobody.id, 'Unrecordable');
  const [[m]] = await h.pool.query('SELECT code FROM meetings WHERE id = ?', [meetingId]);
  const denied = await h.request(h.app).post(`/api/meet/${m.code}/record`).set('Cookie', nobody.cookies.header);
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.match(denied.body.message, /record/i);
});

test('ending a meeting for everyone needs meetings.edit even for the host', async () => {
  const hostNoEdit = await legacyPerson([]);
  const withEdit = await legacyPerson(['meetings.edit']);

  const aId = await meetingHostedBy(hostNoEdit.id, 'No edit');
  const bId = await meetingHostedBy(withEdit.id, 'Can edit');
  const [[a]] = await h.pool.query('SELECT code FROM meetings WHERE id = ?', [aId]);
  const [[b]] = await h.pool.query('SELECT code FROM meetings WHERE id = ?', [bId]);

  const denied = await h.request(h.app).post(`/api/meet/${a.code}/end`).set('Cookie', hostNoEdit.cookies.header);
  assert.equal(denied.status, 403, JSON.stringify(denied.body));

  const allowed = await h.request(h.app).post(`/api/meet/${b.code}/end`).set('Cookie', withEdit.cookies.header);
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
});

test('meeting host is a meeting capability, not a workspace role', async () => {
  // the workspace admin is not the host, and is not invited: it cannot edit or
  // co-host the meeting merely because it administers the workspace
  const admin = await h.makePrincipal({ email: h.unique('perm-admin') });
  await h.addMember(ws.id, admin.id, 'WORKSPACE_ADMIN');
  const adminCookies = await h.cookiesFor(admin, ws.id);

  const meetingId = await meetingHostedBy(member.id, 'Member is host');
  const [[m]] = await h.pool.query('SELECT code FROM meetings WHERE id = ?', [meetingId]);

  const edit = await h.request(h.app).patch(`/api/meet/${m.code}`)
    .set('Cookie', adminCookies.header).send({ title: 'Hijacked' });
  assert.equal(edit.status, 403, JSON.stringify(edit.body));

  const cohost = await h.request(h.app).post(`/api/meet/${m.code}/cohost`)
    .set('Cookie', adminCookies.header).send({ userId: admin.id, on: true });
  assert.equal(cohost.status, 403, JSON.stringify(cohost.body));

  // the actual host (a plain MEMBER with baseline permissions) can edit it
  const hostEdit = await h.request(h.app).patch(`/api/meet/${m.code}`)
    .set('Cookie', memberCookies.header).send({ title: 'Renamed by host' });
  assert.equal(hostEdit.status, 200, JSON.stringify(hostEdit.body));
});

test('a synced member without a legacy user row gets baseline permissions and can start a meeting', async () => {
  const id = require('uuid').v4();
  const email = h.unique('synced');
  await h.pool.query(
    `INSERT INTO connect_principals (id, email, display_name, status, is_independent) VALUES (?, ?, 'Synced Member', 'active', 0)`,
    [id, email]);
  await h.addMember(ws.id, id, 'MEMBER');
  const cookies = await h.cookiesFor({ id, email }, ws.id);

  const me = await h.request(h.app).get('/api/auth/me').set('Cookie', cookies.header);
  assert.equal(me.status, 200);
  assert.deepEqual(me.body.data.user.permissions.sort(), [...BASELINE].sort());

  const created = await h.request(h.app).post('/api/meet')
    .set('Cookie', cookies.header).send({ title: 'Synced member meeting', sendInvites: false });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const addMember = await h.request(h.app).post(`/api/workspaces/${ws.id}/members`)
    .set('Cookie', cookies.header).send({ email: h.unique('nope'), password: 'CorrectHorse123' });
  assert.equal(addMember.status, 403);
  assert.equal(addMember.body.code, 'WORKSPACE_ADMIN_REQUIRED');
});
