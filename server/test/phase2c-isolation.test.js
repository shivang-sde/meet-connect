// Phase 2C — object-level workspace isolation for a principal in two workspaces.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const h = require('./helpers');

const { io } = require(require.resolve('socket.io-client', { paths: [path.join(__dirname, '..', '..', 'client')] }));

let server;
let port;

test.before(async () => {
  await h.ensureSchema();
  server = http.createServer(h.app);
  require('../src/services/chatRealtime').init(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

test.beforeEach(async () => { await h.truncateAll(); });

test.after(async () => {
  require('../src/services/presence').stop();
  if (server) await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => setTimeout(resolve, 150));
  await h.close();
});

async function seed(workspaceId, hostId, userId, tag) {
  const conv = uuidv4();
  const meeting = uuidv4();
  const code = `${tag}-abc-defg-hij`.slice(0, 3) + `-${uuidv4().slice(0, 4)}` + '-xyz';
  const call = uuidv4();
  const fileId = uuidv4();
  await h.pool.query(
    `INSERT INTO chat_conversations (id, workspace_id, kind, direct_key, created_by) VALUES (?, ?, 'direct', ?, ?)`,
    [conv, workspaceId, `${tag}-${conv}`, hostId]);
  await h.pool.query(
    "INSERT INTO chat_members (conversation_id, user_id, role) VALUES (?, ?, 'owner'), (?, ?, 'member')",
    [conv, hostId, conv, userId]);
  const [msg] = await h.pool.query(
    "INSERT INTO chat_messages (conversation_id, sender_id, kind, body) VALUES (?, ?, 'file', 'phase2c file')",
    [conv, hostId]);
  await h.pool.query(
    `INSERT INTO chat_attachments (id, message_id, conversation_id, file_name, content_type, size, stored_path)
     VALUES (?, ?, ?, 'phase2c-secret.txt', 'text/plain', 10, 'chat/phase2c.txt')`,
    [fileId, msg.insertId, conv]);
  await h.pool.query(
    `INSERT INTO chat_calls (id, conversation_id, caller_id, callee_id, video, status, duration_sec)
     VALUES (?, ?, ?, ?, 0, 'answered', 5)`,
    [call, conv, hostId, userId]);
  await h.pool.query("INSERT INTO chat_call_people (call_id, user_id, status, seconds) VALUES (?, ?, 'joined', 5)", [call, userId]);
  await h.pool.query(
    `INSERT INTO meetings (id, workspace_id, code, title, host_id, kind, status, starts_at)
     VALUES (?, ?, ?, 'Phase2C meeting', ?, 'scheduled', 'scheduled', NOW())`,
    [meeting, workspaceId, code, hostId]);
  await h.pool.query(
    "INSERT INTO meeting_invites (id, meeting_id, user_id, role, response) VALUES (?, ?, ?, 'attendee', 'yes')",
    [uuidv4(), meeting, userId]);
  await h.pool.query(
    `INSERT INTO notifications (id, user_id, workspace_id, type, title, message, is_read)
     VALUES (?, ?, ?, 'chat', ?, 'phase2c only', 0)`,
    [uuidv4(), userId, workspaceId, `Phase2C notice ${tag}`]);
  return { conv, meeting, code, call, fileId };
}

test('same principal in two workspaces cannot read the other workspace call, file, notification or calendar in the selected one', async () => {
  const p = await h.makePrincipal();
  const A = await h.makeWorkspace(`Iso A ${uuidv4()}`);
  const B = await h.makeWorkspace(`Iso B ${uuidv4()}`);
  await h.addMember(A.id, p.id, 'MEMBER');
  await h.addMember(B.id, p.id, 'MEMBER');
  const b2 = await h.makePrincipal();
  await h.addMember(B.id, b2.id, 'MEMBER');
  const s = await seed(B.id, b2.id, p.id, 'zzz');

  const a = await h.cookiesFor(p, A.id);
  const b = await h.cookiesFor(p, B.id);

  const callsA = await h.request(h.app).get('/api/chat/calls').set('Cookie', a.header);
  assert.equal(callsA.status, 200, JSON.stringify(callsA.body));
  assert.ok(!callsA.body.data.some((c) => c.id === s.call), 'call history is workspace scoped');
  const callsB = await h.request(h.app).get('/api/chat/calls').set('Cookie', b.header);
  assert.ok(callsB.body.data.some((c) => c.id === s.call));

  const detailA = await h.request(h.app).get(`/api/chat/calls/${s.call}`).set('Cookie', a.header);
  assert.equal(detailA.status, 404, 'call detail from another workspace is not found');
  const detailB = await h.request(h.app).get(`/api/chat/calls/${s.call}`).set('Cookie', b.header);
  assert.equal(detailB.status, 200, JSON.stringify(detailB.body));

  const filesA = await h.request(h.app).get('/api/chat/files').set('Cookie', a.header);
  assert.ok(!filesA.body.data.files.some((f) => f.id === s.fileId), 'file list is workspace scoped');
  const filesB = await h.request(h.app).get('/api/chat/files').set('Cookie', b.header);
  assert.ok(filesB.body.data.files.some((f) => f.id === s.fileId));
  const fileA = await h.request(h.app).get(`/api/chat/files/${s.fileId}`).set('Cookie', a.header);
  assert.equal(fileA.status, 404, 'file download from another workspace is refused');

  const activityA = await h.request(h.app).get('/api/chat/activity').set('Cookie', a.header);
  assert.ok(!activityA.body.data.items.some((i) => i.title === 'Phase2C notice zzz'), 'activity is workspace scoped');
  const activityB = await h.request(h.app).get('/api/chat/activity').set('Cookie', b.header);
  assert.ok(activityB.body.data.items.some((i) => i.title === 'Phase2C notice zzz'));

  const calA = await h.request(h.app).get('/api/meet/calendar').set('Cookie', a.header);
  assert.equal(calA.status, 200, JSON.stringify(calA.body));
  assert.ok(!calA.body.data.some((m) => m.code === s.code), 'calendar is workspace scoped');
  const calB = await h.request(h.app).get('/api/meet/calendar').set('Cookie', b.header);
  assert.ok(calB.body.data.some((m) => m.code === s.code));
});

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a realtime socket selected in workspace A cannot accept, resume or add to a call in workspace B', async () => {
  const p = await h.makePrincipal();
  const A = await h.makeWorkspace(`Iso A ${uuidv4()}`);
  const B = await h.makeWorkspace(`Iso B ${uuidv4()}`);
  await h.addMember(A.id, p.id, 'MEMBER');
  await h.addMember(B.id, p.id, 'MEMBER');
  const b2 = await h.makePrincipal();
  await h.addMember(B.id, b2.id, 'MEMBER');
  const conv = uuidv4();
  await h.pool.query(
    `INSERT INTO chat_conversations (id, workspace_id, kind, direct_key, created_by) VALUES (?, ?, 'direct', ?, ?)`,
    [conv, B.id, `sock-${conv}`, b2.id]);
  await h.pool.query(
    "INSERT INTO chat_members (conversation_id, user_id, role) VALUES (?, ?, 'owner'), (?, ?, 'member')",
    [conv, b2.id, conv, p.id]);

  const pA = await connectSocket(await h.cookiesFor(p, A.id));
  const pB = await connectSocket(await h.cookiesFor(p, B.id));
  const caller = await connectSocket(await h.cookiesFor(b2, B.id));
  assert.equal(pA.error, undefined, pA.error);
  assert.equal(pB.error, undefined, pB.error);
  assert.equal(caller.error, undefined, caller.error);
  await sleep(150);
  try {
    const incoming = once(pB.socket, 'call:incoming');
    const started = await emitAck(caller.socket, 'call:start', { conversationId: conv, video: false });
    assert.ok(started && started.callId, JSON.stringify(started));
    const ring = await incoming;
    assert.equal(ring.callId, started.callId);

    const wrongAccept = await emitAck(pA.socket, 'call:accept', { callId: started.callId });
    assert.ok(wrongAccept.error, 'workspace A socket cannot accept workspace B call');
    const wrongResume = await emitAck(pA.socket, 'call:resume', { callId: started.callId });
    assert.equal(wrongResume.ok, false);
    const wrongAdd = await emitAck(pA.socket, 'call:add', { callId: started.callId, userIds: [b2.id] });
    assert.ok(wrongAdd.error, 'workspace A socket cannot add participants to workspace B call');

    const accepted = await emitAck(pB.socket, 'call:accept', { callId: started.callId });
    assert.equal(accepted.error, undefined, JSON.stringify(accepted));
    caller.socket.emit('call:end', { callId: started.callId });
  } finally {
    pA.socket.disconnect();
    pB.socket.disconnect();
    caller.socket.disconnect();
  }
});
