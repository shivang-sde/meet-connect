// Phase 1.1 — Workstream D: REAL Socket.IO isolation.
//
// A real HTTP server, the real chatRealtime server and real socket.io clients,
// with real access-token cookies. Two workspaces hold similarly shaped people
// and conversations; every test proves an event in one never reaches the other.
//
//   node --test test/socket-isolation.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const h = require('./helpers');

// the client is already a project dependency (client/package.json); no new one
const { io } = require(require.resolve('socket.io-client', { paths: [path.join(__dirname, '..', '..', 'client')] }));

let server;
let port;
let wsA;
let wsB;
let convA;
let convB;

const people = {}; // name → { id, email, cookies }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(cookie, { origin = null, token = null } = {}) {
  return new Promise((resolve) => {
    const socket = io(`http://127.0.0.1:${port}`, {
      path: '/api/socket',
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      timeout: 3000,
      extraHeaders: { Cookie: token ? `access_token=${token}` : cookie.header, ...(origin ? { Origin: origin } : {}) },
    });
    const done = (value) => { socket.removeAllListeners('connect'); socket.removeAllListeners('connect_error'); resolve(value); };
    socket.once('connect', () => done({ socket }));
    socket.once('connect_error', (err) => done({ socket, error: err.message }));
  });
}

const next = (socket, event, ms = 3000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => { socket.off(event, on); reject(new Error(`timed out waiting for ${event}`)); }, ms);
  const on = (data) => { clearTimeout(t); socket.off(event, on); resolve(data); };
  socket.on(event, on);
});
const silence = (socket, event, ms = 800) => new Promise((resolve, reject) => {
  const t = setTimeout(() => { socket.off(event, on); resolve(); }, ms);
  const on = (data) => { clearTimeout(t); socket.off(event, on); reject(new Error(`unexpected ${event}: ${JSON.stringify(data)}`)); };
  socket.on(event, on);
});
const rest = (method, url, cookies) => h.request(h.app)[method](url).set('Cookie', cookies.header);

async function legacyPerson(wsId, role = 'employee') {
  const id = uuidv4();
  const email = h.unique(role);
  await h.pool.query(`INSERT INTO connect_principals (id, email, display_name, status, is_independent) VALUES (?, ?, ?, 'active', 0)`,
    [id, email, `Legacy ${role}`]);
  await h.pool.query(`INSERT INTO users (id, email, first_name, last_name, role, is_active, created_at) VALUES (?, ?, 'Legacy', ?, ?, 1, NOW())`,
    [id, email, role, role]);
  await h.addMember(wsId, id, 'MEMBER');
  return { id, email, cookies: await h.cookiesFor({ id, email }, wsId) };
}

async function conversation(wsId, kind, memberIds, extra = {}) {
  const id = uuidv4();
  await h.pool.query(
    `INSERT INTO chat_conversations (id, workspace_id, kind, name, direct_key, created_by) VALUES (?, ?, ?, ?, ?, ?)`,
    [id, wsId, kind, extra.name ?? null, extra.directKey ?? null, memberIds[0]]);
  for (const uid of memberIds) {
    await h.pool.query(`INSERT INTO chat_members (conversation_id, user_id, role) VALUES (?, ?, 'member')`, [id, uid]);
  }
  return id;
}

test.before(async () => {
  await h.ensureSchema();
  await h.truncateAll();

  wsA = await h.makeWorkspace('Socket A');
  wsB = await h.makeWorkspace('Socket B');

  for (const [name, ws] of [['a1', wsA], ['a2', wsA], ['b1', wsB], ['b2', wsB]]) {
    const p = await h.makePrincipal({ email: h.unique(`socket-${name}`), displayName: `Person ${name.toUpperCase()}` });
    await h.addMember(ws.id, p.id, 'MEMBER');
    people[name] = { ...p, cookies: await h.cookiesFor(p, ws.id) };
  }
  // legacy (staff-role) people, for the workspace-room broadcast path and presence
  people.sa = await legacyPerson(wsA.id);
  people.sa2 = await legacyPerson(wsA.id);
  people.sb = await legacyPerson(wsB.id);
  people.sb2 = await legacyPerson(wsB.id);

  convA = await conversation(wsA.id, 'group', [people.a1.id, people.a2.id], { name: 'Group A' });
  convB = await conversation(wsB.id, 'group', [people.b1.id, people.b2.id], { name: 'Group B' });
  // direct chats, so presence reaches a contact
  await conversation(wsA.id, 'direct', [people.sa.id, people.sa2.id], { directKey: [people.sa.id, people.sa2.id].sort().join('|') });
  await conversation(wsB.id, 'direct', [people.sb.id, people.sb2.id], { directKey: [people.sb.id, people.sb2.id].sort().join('|') });

  server = http.createServer(h.app);
  require('../src/services/chatRealtime').init(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await h.close();
});

test('D2 — connection authentication', async (t) => {
  await t.test('a valid cookie connects', async () => {
    const { socket, error } = await connect(people.a1.cookies);
    assert.equal(error, undefined);
    assert.equal(socket.connected, true);
    socket.disconnect();
  });

  await t.test('an invalid token is refused', async () => {
    const { socket, error } = await connect(null, { token: 'not-a-real-token' });
    assert.equal(error, 'signed_out');
    socket.disconnect();
  });

  await t.test('a revoked membership is refused, not silently downgraded', async () => {
    const p = await h.makePrincipal({ email: h.unique('revoked-at-connect') });
    const ws = await h.makeWorkspace('Revoked connect');
    await h.addMember(ws.id, p.id, 'MEMBER');
    const c = await h.cookiesFor(p, ws.id);
    await h.workspaces.revokeMember({ workspaceId: ws.id, principalId: p.id });
    await sleep(30);
    const { socket, error } = await connect(c);
    assert.equal(error, 'workspace_denied');
    socket.disconnect();
  });

  await t.test('several memberships with none chosen asks for a workspace', async () => {
    const p = await h.makePrincipal({ email: h.unique('two-memberships') });
    await h.addMember(wsA.id, p.id, 'MEMBER');
    await h.addMember(wsB.id, p.id, 'MEMBER');
    const c = await h.cookiesFor(p, null);
    const { socket, error } = await connect(c);
    assert.equal(error, 'workspace_required');
    socket.disconnect();
  });

  await t.test('a disallowed Origin cannot open a socket', async () => {
    const { error } = await connect(people.a1.cookies, { origin: 'http://evil.example' });
    assert.ok(error, 'the connection was refused');
    assert.notEqual(error, undefined);
  });
});

test('D3/D4 — events in workspace A never reach workspace B', async (t) => {
  const a1 = (await connect(people.a1.cookies)).socket;
  const a2 = (await connect(people.a2.cookies)).socket;
  const b1 = (await connect(people.b1.cookies)).socket;

  try {
    await t.test('a chat message reaches its own workspace only', async () => {
      const gotA = next(a2, 'message:new');
      const gotB = silence(b1, 'message:new', 1200);
      const res = await h.request(h.app).post(`/api/chat/conversations/${convA}/messages`)
        .set('Cookie', people.a1.cookies.header).send({ text: 'hello workspace A' });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal((await gotA).body, 'hello workspace A');
      await gotB;
    });

    await t.test('a broadcast to a user stays inside that user’s workspace', async () => {
      const live = require('../src/services/chatRealtime');
      const gotB = next(b1, 'meet:ring');
      const notA = silence(a1, 'meet:ring');
      const notA2 = silence(a2, 'meet:ring');
      await live.emitToUsers([people.b1.id], 'meet:ring', { code: 'aaa-bbbb-ccc' }, wsB.id);
      assert.deepEqual(await gotB, { code: 'aaa-bbbb-ccc' });
      await notA; await notA2;
    });

    await t.test('the same person in two workspaces is addressed per membership', async () => {
      const live = require('../src/services/chatRealtime');
      const multi = await h.makePrincipal({ email: h.unique('multi') });
      await h.addMember(wsA.id, multi.id, 'MEMBER');
      await h.addMember(wsB.id, multi.id, 'MEMBER');
      const mA = (await connect(await h.cookiesFor(multi, wsA.id))).socket;
      const mB = (await connect(await h.cookiesFor(multi, wsB.id))).socket;
      try {
        const gotA = next(mA, 'notify:changed');
        const notB = silence(mB, 'notify:changed');
        await live.emitToUsers([multi.id], 'notify:changed', {}, wsA.id);
        await gotA;
        await notB;
      } finally { mA.disconnect(); mB.disconnect(); }
    });

    await t.test('a member cannot subscribe to another workspace by asking', async () => {
      const live = require('../src/services/chatRealtime');
      // no join handler exists; this is the arbitrary-room attempt
      a1.emit('join', `w:${wsB.id}`);
      a1.emit('join', `w:${wsB.id}:u:${people.b1.id}`);
      await sleep(100);
      const gotBOnly = next(b1, 'notify:changed');
      const notA = silence(a1, 'notify:changed');
      await live.emitToUsers([people.b1.id], 'notify:changed', {}, wsB.id);
      await gotBOnly;
      await notA;
    });

    await t.test('typing in another workspace’s conversation is ignored', async () => {
      const notB = silence(b1, 'typing', 1000);
      a1.emit('typing', { conversationId: convB });
      await notB;
    });

    await t.test('typing in one’s own conversation reaches its members', async () => {
      await sleep(1700); // the server rate-limits typing per socket
      const gotA2 = next(a2, 'typing');
      a1.emit('typing', { conversationId: convA });
      const evt = await gotA2;
      assert.equal(evt.conversationId, convA);
      assert.equal(evt.userId, people.a1.id);
    });

    await t.test('a workspace broadcast reaches its staff sockets only, never the other workspace', async () => {
      const live = require('../src/services/chatRealtime');
      const sa = (await connect(people.sa.cookies)).socket;
      const sb = (await connect(people.sb.cookies)).socket;
      try {
        const gotA = next(sa, 'access:changed');
        const gotA1 = next(a1, 'access:changed'); // a Connect member is staff-equivalent
        const notSb = silence(sb, 'access:changed');
        await live.emitToWorkspace(wsA.id, 'access:changed', {});
        await gotA;
        await gotA1;
        await notSb;
      } finally { sa.disconnect(); sb.disconnect(); }
    });

    await t.test('presence reaches a contact in the same workspace only', async () => {
      const live = require('../src/services/chatRealtime');
      const realtime = live;
      const sa = (await connect(people.sa.cookies)).socket;
      const sa2 = (await connect(people.sa2.cookies)).socket;
      const sb = (await connect(people.sb.cookies)).socket;
      try {
        // presence chatter for other people is normal; what must never happen is
        // workspace A's person appearing on a workspace B socket
        assert.ok(realtime.getIO().sockets.adapter.rooms.has(`w:${wsA.id}:u:${people.sa2.id}`), 'sa2 is in its personal room');
        assert.deepEqual(await realtime.workspaceIdsOf(people.sa2.id), [wsA.id]);
        const [contacts] = await h.pool.query(
          `SELECT DISTINCT b.user_id FROM chat_members a INNER JOIN chat_conversations c ON c.id = a.conversation_id AND c.kind = 'direct'
             INNER JOIN chat_members b ON b.conversation_id = a.conversation_id AND b.user_id <> a.user_id
            WHERE a.user_id = ?`, [people.sa.id]);
        assert.deepEqual(contacts.map((r) => r.user_id), [people.sa2.id], 'the direct chat is the contact link');
        const seenBySa2 = [];
        const seenBySb = [];
        sa2.on('presence', (d) => seenBySa2.push(d));
        sb.on('presence', (d) => seenBySb.push(d));
        await live.emitPresence(people.sa.id, { userId: people.sa.id, status: 'available' }, { userId: people.sa.id, status: 'available' });
        await sleep(500);
        assert.ok(seenBySa2.some((d) => d.userId === people.sa.id), `the contact learns the status: ${JSON.stringify(seenBySa2)}`);
        assert.ok(!seenBySb.some((d) => d.userId === people.sa.id), 'the other workspace never does');
      } finally { sa.disconnect(); sa2.disconnect(); sb.disconnect(); }
    });

    await t.test('presence:ask never discloses another workspace’s people', async () => {
      const reply = new Promise((resolve) => a1.emit('presence:ask', [people.b1.id, people.a2.id], resolve));
      const map = await reply;
      assert.equal(map[people.b1.id], undefined, 'a foreign principal is not disclosed');
      assert.ok(people.a2.id in map, 'a workspace member is answered');
    });
  } finally {
    a1.disconnect(); a2.disconnect(); b1.disconnect();
  }
});

test('D5 — revoking a membership disconnects that workspace’s socket at once', async () => {
  const p = await h.makePrincipal({ email: h.unique('to-revoke') });
  await h.addMember(wsA.id, p.id, 'MEMBER');
  const c = await h.cookiesFor(p, wsA.id);
  const { socket, error } = await connect(c);
  assert.equal(error, undefined);

  const gone = next(socket, 'disconnect');
  await h.workspaces.revokeMember({ workspaceId: wsA.id, principalId: p.id });
  await gone;
  assert.equal(socket.connected, false);

  // the stale token cannot reconnect
  const retry = await connect(c);
  assert.equal(retry.error, 'workspace_denied');
  retry.socket.disconnect();
});

test('D6 — no global room leaks (the old staff room is gone)', async () => {
  const realtime = require('../src/services/chatRealtime');
  const sockets = [];
  try {
    for (const key of ['a1', 'b1', 'sa', 'sb']) sockets.push((await connect(people[key].cookies)).socket);
    await sleep(120);

    const ioServer = realtime.getIO();
    assert.ok(ioServer, 'the realtime server is initialised');
    // the adapter knows room names: every non-socket room must be workspace-scoped
    const rooms = [...ioServer.sockets.adapter.rooms.keys()];
    assert.ok(rooms.length > 0, 'clients are in rooms');
    assert.ok(!rooms.includes('staff'), 'the global staff room is not joined');
    for (const room of rooms) {
      if (ioServer.sockets.sockets.has(room)) continue;   // a socket's own private room
      assert.match(room, /^w:[^:]+(:[uc]:.+)?$/, `room ${room} is workspace-scoped`);
    }
  } finally {
    for (const s of sockets) s.disconnect();
  }
});

test('D3 — localized rooms are named per workspace', async () => {
  const realtime = require('../src/services/chatRealtime');
  const a1 = (await connect(people.a1.cookies)).socket;
  const b1 = (await connect(people.b1.cookies)).socket;
  try {
    await sleep(100);
    const adapter = realtime.getIO().sockets.adapter;
    assert.ok(adapter.rooms.has(`w:${wsA.id}:u:${people.a1.id}`));
    assert.ok(adapter.rooms.has(`w:${wsB.id}:u:${people.b1.id}`));
    assert.ok(!adapter.rooms.has(`w:${wsA.id}:u:${people.b1.id}`), 'B is not in a personal room of A');

    const roomA = adapter.rooms.get(`w:${wsA.id}:u:${people.a1.id}`);
    const roomB = adapter.rooms.get(`w:${wsB.id}:u:${people.b1.id}`);
    assert.notEqual([...roomA][0], [...roomB][0]);
    assert.ok(![...roomA].some((id) => [...roomB].includes(id)), 'the two workspaces share no socket');
  } finally { a1.disconnect(); b1.disconnect(); }
});
