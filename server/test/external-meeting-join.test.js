// Phase 5.5 — service list / join-token / end endpoints.
// LiveKit token signing needs no server (JWT signed with test key), so the
// join-token grant can be verified locally. endMeeting calls LiveKit
// deleteRoom; with fake config it is swallowed by the controller catch.
process.env.LIVEKIT_URL = process.env.LIVEKIT_URL || 'ws://localhost:7880';
process.env.LIVEKIT_API_URL = process.env.LIVEKIT_API_URL || 'http://localhost:7880';
process.env.LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || 'testkey';
process.env.LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || 'testsecret0123456789abcdefghij';

const test = require('node:test');
const assert = require('node:assert/strict');
const fx = require('./externalFixtures');

const { h } = fx;
const joinToken = (cred, ref, body) => fx.auth(h.request(h.app).post(`${fx.BASE}/${encodeURIComponent(ref)}/join-token`), cred).send(body);
const end = (cred, ref, body = {}) => fx.auth(h.request(h.app).post(`${fx.BASE}/${encodeURIComponent(ref)}/end`), cred).send(body);
const listMeetings = (cred, q = '') => fx.auth(h.request(h.app).get(`${fx.BASE}${q}`), cred);

function decodeJwt(token) {
  const parts = String(token).split('.');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

test.before(async () => { await h.ensureSchema(); });
test.after(async () => { await h.close(); });
test.beforeEach(async () => { await h.truncateAll(); });

test('list returns own meeting with myRole host; empty for unmapped user', async () => {
  const src = await fx.setupSource({});
  const { ref } = await fx.createMeeting(src);

  const mine = await listMeetings(src.cred.credential, `?sourceUserId=${encodeURIComponent(src.sourceUserId)}`);
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(mine.body.data.meetings.length, 1);
  assert.equal(mine.body.data.meetings[0].externalMeetingRef, ref);
  assert.equal(mine.body.data.meetings[0].myRole, 'host');

  const unmapped = await listMeetings(src.cred.credential, '?sourceUserId=nobody-here');
  assert.equal(unmapped.status, 403);
  assert.equal(unmapped.body.code, 'SOURCE_USER_UNMAPPED');

  const other = await fx.addMappedUser(src);
  const theirs = await listMeetings(src.cred.credential, `?sourceUserId=${encodeURIComponent(other.sourceUserId)}`);
  assert.equal(theirs.status, 200);
  assert.equal(theirs.body.data.meetings.length, 0, 'uninvited user sees no meetings');
});

test('join-token issues scoped pass for host; refuses non-invitee and foreign tenant ref', async () => {
  const src = await fx.setupSource({});
  const { ref, meeting } = await fx.createMeeting(src);

  const res = await joinToken(src.cred.credential, ref, { sourceUserId: src.sourceUserId, device: 'browser1' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.data.token);
  assert.equal(res.body.data.role, 'host');
  assert.equal(res.body.data.expiresInSeconds, 7200);
  const claims = decodeJwt(res.body.data.token);
  assert.equal(claims.video.roomJoin, true);
  assert.ok(String(claims.video.room).includes(meeting.connectMeetingId), 'room scoped to this meeting');
  assert.equal(claims.sub, `${claims.sub.split('~')[0]}~browser1`);

  const other = await fx.addMappedUser(src);
  const denied = await joinToken(src.cred.credential, ref, { sourceUserId: other.sourceUserId });
  assert.equal(denied.status, 403);

  // Another tenant's credential cannot read this ref (404, source-scoped).
  const src2 = await fx.setupSource({});
  const foreign = await joinToken(src2.cred.credential, ref, { sourceUserId: src2.sourceUserId });
  assert.equal(foreign.status, 404);
});

test('join-token for cancelled meeting is refused; end requires owner', async () => {
  const src = await fx.setupSource({});
  const a = await fx.createMeeting(src);
  const b = await fx.createMeeting(src);

  const cancelRes = await fx.cancel(src.cred.credential, a.ref, { sourceUserId: src.sourceUserId });
  assert.equal(cancelRes.status, 200, JSON.stringify(cancelRes.body));
  const jt = await joinToken(src.cred.credential, a.ref, { sourceUserId: src.sourceUserId });
  assert.equal(jt.status, 410);

  const other = await fx.addMappedUser(src);
  const badEnd = await end(src.cred.credential, b.ref, { sourceUserId: other.sourceUserId });
  assert.equal(badEnd.status, 403);

  const goodEnd = await end(src.cred.credential, b.ref, { sourceUserId: src.sourceUserId });
  assert.equal(goodEnd.status, 200, JSON.stringify(goodEnd.body));
  assert.equal(goodEnd.body.data.status, 'ended');
});

test('missing new scopes fail closed: credential without meet.join cannot mint pass', async () => {
  const src = await fx.setupSource({ scopes: ['meet.create', 'meet.read', 'meet.cancel'] });
  const { ref } = await fx.createMeeting(src);
  const res = await joinToken(src.cred.credential, ref, { sourceUserId: src.sourceUserId });
  assert.equal(res.status, 403);
  const endRes = await end(src.cred.credential, ref, { sourceUserId: src.sourceUserId });
  assert.equal(endRes.status, 403);
});
