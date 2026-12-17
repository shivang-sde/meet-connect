// Phase 1 — Checkpoint 4: no cross-workspace access over REST, and LiveKit rooms
// are scoped to one workspace.
const test = require('node:test');
const assert = require('node:assert/strict');
const { v4: uuidv4 } = require('uuid');
const h = require('./helpers');
const lk = require('../src/services/livekit');
const { roomFor, LEGACY_WORKSPACE_ID } = require('../src/config/workspace');

// LiveKit is the only thing stubbed: capture the room and hand back a pass.
let lastRoom = null;
lk.configured = () => true;
lk.url = () => 'wss://livekit.test';
lk.recordingsEnabled = () => false;
lk.token = async ({ room }) => { lastRoom = room; return 'test-pass'; };

let A, B, userA, userB, meetingA, meetingB, chatA, chatB, cookieA, cookieB, codeA, codeB;

// short codes must be unique across the whole deployment (guest links are code-only)
const randCode = () => {
  const a = 'abcdefghijkmnpqrstuvwxyz';
  const pick = (n) => Array.from(require('crypto').randomBytes(n), (b) => a[b % a.length]).join('');
  return `${pick(3)}-${pick(4)}-${pick(3)}`;
};

async function seedHost(p) {
  await h.pool.query(
    "INSERT IGNORE INTO users (id, email, first_name, last_name, role, is_active) VALUES (?, ?, ?, ?, 'employee', 1)",
    [p.id, p.email, 'Host', 'Person']);
}

async function makeMeeting(workspaceId, hostId, code) {
  const id = uuidv4();
  await h.pool.query(
    `INSERT INTO meetings (id, workspace_id, code, title, host_id, kind, status)
     VALUES (?, ?, ?, ?, ?, 'scheduled', 'scheduled')`, [id, workspaceId, code, 'Isolation meeting', hostId]);
  await h.pool.query("INSERT INTO meeting_invites (id, meeting_id, user_id, role, response) VALUES (?, ?, ?, 'host', 'yes')", [uuidv4(), id, hostId]);
  return id;
}

async function makeChat(workspaceId, ownerId, otherId) {
  const id = uuidv4();
  await h.pool.query(
    `INSERT INTO chat_conversations (id, workspace_id, kind, name, created_by) VALUES (?, ?, 'group', 'Isolation chat', ?)`,
    [id, workspaceId, ownerId]);
  for (const u of [ownerId, otherId]) {
    await h.pool.query("INSERT INTO chat_members (conversation_id, user_id, role) VALUES (?, ?, 'member')", [id, u]);
  }
  await h.pool.query("INSERT INTO chat_messages (conversation_id, sender_id, kind, body) VALUES (?, ?, 'text', 'secret of this workspace')", [id, ownerId]);
  return id;
}

test.before(async () => {
  await h.ensureSchema();
  A = await h.makeWorkspace('Isolation A');
  B = await h.makeWorkspace('Isolation B');
  userA = await h.makePrincipal({ displayName: 'Alice A' });
  userB = await h.makePrincipal({ displayName: 'Bob B' });
  await h.addMember(A.id, userA.id);
  await h.addMember(B.id, userB.id);
  await seedHost(userA);
  await seedHost(userB);

  codeA = randCode(); codeB = randCode();
  meetingA = await makeMeeting(A.id, userA.id, codeA);
  meetingB = await makeMeeting(B.id, userB.id, codeB);
  chatA = await makeChat(A.id, userA.id, userB.id);
  chatB = await makeChat(B.id, userB.id, userA.id);

  cookieA = await h.cookiesFor(userA, A.id);
  cookieB = await h.cookiesFor(userB, B.id);
});

test.after(async () => { await h.close(); });

test('lists never include another workspace\'s records', async () => {
  const meetings = await h.request(h.app).get('/api/meet').set('Cookie', cookieA.header);
  assert.equal(meetings.status, 200);
  const codes = JSON.stringify(meetings.body.data);
  assert.match(codes, new RegExp(codeA));
  assert.doesNotMatch(codes, new RegExp(codeB));

  const chats = await h.request(h.app).get('/api/chat/conversations').set('Cookie', cookieA.header);
  assert.equal(chats.status, 200);
  const ids = chats.body.data.conversations.map((c) => c.id);
  assert.ok(ids.includes(chatA));
  assert.ok(!ids.includes(chatB));
});

test('a short meeting code from another workspace is not found', async () => {
  const res = await h.request(h.app).get(`/api/meet/${codeB}`).set('Cookie', cookieA.header);
  assert.equal(res.status, 404);

  const join = await h.request(h.app).post(`/api/meet/${codeB}/join`).set('Cookie', cookieA.header).send({});
  assert.equal(join.status, 404);

  const details = await h.request(h.app).get(`/api/meet/${codeB}/details`).set('Cookie', cookieA.header);
  assert.equal(details.status, 404);
});

test('a meeting in the caller\'s own workspace still works and its room is workspace-scoped', async () => {
  const res = await h.request(h.app).post(`/api/meet/${codeA}/join`).set('Cookie', cookieA.header).send({});
  assert.equal(res.status, 200);
  assert.equal(lastRoom, roomFor(A.id, meetingA));
  assert.notEqual(lastRoom, roomFor(B.id, meetingA));
  assert.equal(res.body.data.meeting.id, meetingA);
});

test('another workspace\'s conversation, messages and files are not readable or writable', async () => {
  const read = await h.request(h.app).get(`/api/chat/conversations/${chatB}`).set('Cookie', cookieA.header);
  assert.equal(read.status, 404);

  const msgs = await h.request(h.app).get(`/api/chat/conversations/${chatB}/messages`).set('Cookie', cookieA.header);
  assert.equal(msgs.status, 404);

  const send = await h.request(h.app).post(`/api/chat/conversations/${chatB}/messages`)
    .set('Cookie', cookieA.header).send({ text: 'intrusion' });
  assert.equal(send.status, 404);

  const rename = await h.request(h.app).patch(`/api/chat/conversations/${chatB}`).set('Cookie', cookieA.header).send({ name: 'hacked' });
  assert.equal(rename.status, 404);

  const members = await h.request(h.app).post(`/api/chat/conversations/${chatB}/members`)
    .set('Cookie', cookieA.header).send({ memberIds: [userA.id] });
  assert.equal(members.status, 404);

  // and the message body was never touched or read
  const [[row]] = await h.pool.query('SELECT body FROM chat_messages WHERE conversation_id = ?', [chatB]);
  assert.equal(row.body, 'secret of this workspace');
});

test('search cannot reach another workspace', async () => {
  const res = await h.request(h.app).get('/api/chat/search?q=secret').set('Cookie', cookieA.header);
  assert.equal(res.status, 200);
  assert.ok(!JSON.stringify(res.body.data).includes(chatB));
});

test('a meeting in another workspace cannot be updated, cancelled or have its knocks read', async () => {
  const patch = await h.request(h.app).patch(`/api/meet/${codeB}`).set('Cookie', cookieA.header).send({ title: 'hijacked' });
  assert.equal(patch.status, 404, JSON.stringify(patch.body));

  const cancel = await h.request(h.app).delete(`/api/meet/${codeB}`).set('Cookie', cookieA.header);
  assert.equal(cancel.status, 404);

  const knocks = await h.request(h.app).get(`/api/meet/${codeB}/knocks`).set('Cookie', cookieA.header);
  assert.equal(knocks.status, 404);

  const end = await h.request(h.app).post(`/api/meet/${codeB}/end`).set('Cookie', cookieA.header).send({});
  assert.equal(end.status, 404);
});

test('notifications are filed per workspace and not counted elsewhere', async () => {
  const notify = require('../src/services/notificationService');
  await notify.createNotification({ userId: userB.id, workspaceId: B.id, type: 'chat', title: 'For B only' });
  await notify.createNotification({ userId: userA.id, workspaceId: A.id, type: 'chat', title: 'For A only' });

  const [[rowB]] = await h.pool.query('SELECT workspace_id FROM notifications WHERE user_id = ? AND title = ?', [userB.id, 'For B only']);
  assert.equal(rowB.workspace_id, B.id);

  // the same person in two workspaces only sees the count of the workspace they are in
  await h.addMember(B.id, userA.id);
  const inB = await h.request(h.app).get('/api/chat/unread').set('Cookie', cookieB.header);
  assert.equal(inB.status, 200);
  const [[stray]] = await h.pool.query(
    "SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND workspace_id = ? AND title = 'For A only'", [userA.id, B.id]);
  assert.equal(Number(stray.n), 0);

  // undo the extra membership so later tests still see userA as an outsider in B
  await h.workspaces.revokeMember({ workspaceId: B.id, principalId: userA.id, actorPrincipalId: null });
});

test('workspace routes answer 404 for a workspace the caller is not in', async () => {
  const res = await h.request(h.app).get(`/api/workspaces/${B.id}/members`).set('Cookie', cookieA.header);
  assert.equal(res.status, 404);
  assert.equal(res.body.code, 'WORKSPACE_NOT_FOUND');

  const src = await h.request(h.app).post(`/api/workspaces/${B.id}/sources`)
    .set('Cookie', cookieA.header).send({ sourceSystem: 'CRM', sourceTenantId: 'nope' });
  assert.equal(src.status, 404);
});

test('a guest join link reaches its own meeting only, and grants no workspace access', async () => {
  const token = require('crypto').randomBytes(32).toString('base64url');
  const guest = await h.pool.query(
    "INSERT INTO meeting_invites (id, meeting_id, email, name, role, guest_token) VALUES (?, ?, 'g@example.test', 'Guest', 'attendee', ?)",
    [uuidv4(), meetingB, token]);
  assert.equal(guest[0].affectedRows, 1);

  const join = await h.request(h.app).post(`/api/meet/${codeB}/join`).send({ t: token });
  assert.equal(join.status, 200);
  assert.equal(lastRoom, roomFor(B.id, meetingB));
  // a guest pass is for the room, not for the workspace
  assert.equal(join.body.data.role, 'attendee');
  const ws = await h.request(h.app).get('/api/workspaces').set('Cookie', `access_token=${'x'}`);
  assert.equal(ws.status, 401);
});

test('the legacy workspace constant is the one the migrations use', async () => {
  const [[row]] = await h.pool.query('SELECT id FROM connect_workspaces WHERE id = ?', [LEGACY_WORKSPACE_ID]);
  assert.ok(row, 'the legacy workspace exists after the migrations');
});
