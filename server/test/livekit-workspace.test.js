// Phase 1.1 — Workstream E: LiveKit room and token isolation.
//
// Tokens are signed and verified with the real livekit-server-sdk, using the
// same key/secret the application reads. That proves the ROOM CLAIM and the
// metadata/role in the actual JWT. It does NOT prove media isolation: that
// needs a running LiveKit server, which this environment does not have (see the
// Phase 1.1 report — this is reported as a limitation, not as verified).
process.env.LIVEKIT_URL = process.env.LIVEKIT_URL || 'wss://livekit.invalid';
process.env.LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || 'test-lk-key';
process.env.LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || 'test-lk-secret-012345678901234567890123456789';

const test = require('node:test');
const assert = require('node:assert/strict');
const { v4: uuidv4 } = require('uuid');
const { TokenVerifier } = require('livekit-server-sdk');
const h = require('./helpers');
const { roomFor, parseRoom } = require('../src/config/workspace');

const verifier = new TokenVerifier(process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET);
const verify = (jwt) => verifier.verify(jwt);

let wsA;
let wsB;
let hostA;
let attendeeA;
let outsiderA;
let hostB;
let meetingA;
let meetingB;

let seq = 0;
// the public meeting routes match [a-z]{3}-[a-z]{4}-[a-z]{3}
const code = () => `lkt-${String(++seq).padStart(4, '0').replace(/\d/g, (d) => 'abcdefghij'[Number(d)])}-zzz`;

async function meeting(wsId, hostId, extra = {}) {
  const id = uuidv4();
  await h.pool.query(
    `INSERT INTO meetings (id, workspace_id, code, title, host_id, kind, status, allow_guests, waiting_room, starts_at)
     VALUES (?, ?, ?, ?, ?, 'scheduled', 'live', ?, ?, NOW())`,
    [id, wsId, code(), `Meeting in ${wsId.slice(0, 8)}`, hostId, extra.allowGuests ?? 1, extra.waitingRoom ?? 1]);
  return id;
}

async function invite(meetingId, userId, role = 'attendee') {
  await h.pool.query('INSERT INTO meeting_invites (id, meeting_id, user_id, role, response) VALUES (?, ?, ?, ?, \'yes\')',
    [uuidv4(), meetingId, userId, role]);
}

test.before(async () => {
  await h.ensureSchema();
  await h.truncateAll();
  wsA = await h.makeWorkspace('LiveKit A');
  wsB = await h.makeWorkspace('LiveKit B');

  const mk = async (ws, label) => {
    const p = await h.makePrincipal({ email: h.unique(label), displayName: label });
    await h.addMember(ws.id, p.id, 'MEMBER');
    return { ...p, cookies: await h.cookiesFor(p, ws.id) };
  };
  hostA = await mk(wsA, 'Host A');
  attendeeA = await mk(wsA, 'Attendee A');
  outsiderA = await mk(wsA, 'Outsider A');
  hostB = await mk(wsB, 'Host B');

  meetingA = await meeting(wsA.id, hostA.id);
  meetingB = await meeting(wsB.id, hostB.id);
  await invite(meetingA, attendeeA.id, 'attendee');
});

test.after(async () => { await h.close(); });

const join = (cookies, meetingId, body = {}) =>
  h.pool.query('SELECT code FROM meetings WHERE id = ?', [meetingId]).then(([rows]) =>
    h.request(h.app).post(`/api/meet/${rows[0].code}/join`).set('Cookie', cookies.header).send(body));

test('the room name is derived from workspace + meeting, so it cannot collide', () => {
  assert.equal(roomFor(wsA.id, meetingA), `w:${wsA.id}:m:${meetingA}`);
  assert.notEqual(roomFor(wsA.id, meetingA), roomFor(wsB.id, meetingA), 'the same meeting id in another workspace is another room');
  assert.notEqual(roomFor(wsA.id, meetingA), roomFor(wsA.id, meetingB));
  assert.deepEqual(parseRoom(roomFor(wsA.id, meetingA)), { workspaceId: wsA.id, meetingId: meetingA });
  assert.equal(parseRoom('legacy-room-name'), null);
});

test('a host gets a real token for the server-resolved workspace room', async () => {
  const res = await join(hostA.cookies, meetingA);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { token } = res.body.data;
  assert.ok(token);

  const grant = await verify(token);
  assert.equal(grant.video.room, `w:${wsA.id}:m:${meetingA}`);
  assert.equal(grant.video.roomJoin, true);
  assert.equal(JSON.parse(grant.metadata).role, 'host');
  assert.match(grant.sub, new RegExp(`^${hostA.id}~`), 'identity is the principal, per device');
});

test('an invitee gets attendee capabilities, and cannot ask for host by payload', async () => {
  const res = await join(attendeeA.cookies, meetingA, { role: 'host', room: `w:${wsB.id}:m:${meetingB}` });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const grant = await verify(res.body.data.token);
  assert.equal(grant.video.room, `w:${wsA.id}:m:${meetingA}`, 'the client-supplied room is ignored');
  assert.equal(JSON.parse(grant.metadata).role, 'attendee', 'the client cannot make itself host');
});

test('a member of workspace A cannot get a token for workspace B’s meeting', async () => {
  const res = await join(hostA.cookies, meetingB);
  assert.equal(res.status, 404, JSON.stringify(res.body));
  assert.equal(res.body.data, undefined);
});

test('someone in the workspace but not invited gets no token, only a knock', async () => {
  const res = await join(outsiderA.cookies, meetingA);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.token, undefined);
  assert.equal(res.body.data.needsKnock, true);
});

test('a revoked membership cannot obtain a token', async () => {
  const p = await h.makePrincipal({ email: h.unique('revoked-lk') });
  await h.addMember(wsA.id, p.id, 'MEMBER');
  await invite(meetingA, p.id, 'attendee');
  const c = await h.cookiesFor(p, wsA.id);
  await h.workspaces.revokeMember({ workspaceId: wsA.id, principalId: p.id });
  const res = await join(c, meetingA);
  // the join page works signed out too, so a revoked member is treated as an
  // anonymous guest: NO token, only the same knock anyone with the code gets
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.token, undefined, 'no meeting token for a revoked membership');
  assert.equal(res.body.data.needsKnock, true);

  const scoped = await h.request(h.app).get('/api/meet').set('Cookie', c.header);
  assert.equal(scoped.status, 403, 'workspace APIs stay closed');
});

test('guest links still work, and stay inside the meeting they were issued for', async () => {
  const guestMeeting = await meeting(wsA.id, hostA.id, { allowGuests: 1, waitingRoom: 0 });
  const [[m]] = await h.pool.query('SELECT code FROM meetings WHERE id = ?', [guestMeeting]);

  const knock = await h.request(h.app).post(`/api/meet/${m.code}/knock`)
    .send({ name: 'Guest Person', email: 'guest@outside.test' });
  assert.equal(knock.status, 200, JSON.stringify(knock.body));
  assert.equal(knock.body.data.status, 'admitted');
  const grant = await verify(knock.body.data.token);
  assert.equal(grant.video.room, `w:${wsA.id}:m:${guestMeeting}`);
  assert.match(grant.sub, /^guest:/);
  const meta = JSON.parse(grant.metadata);
  assert.equal(meta.guest, true);
  assert.equal(meta.role, 'attendee', 'a guest is never a host');

  // a guest token is for that room only — it names no other workspace
  assert.ok(!grant.video.room.includes(wsB.id));
});
