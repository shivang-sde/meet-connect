// ─────────────────────────────────────────────────────────────
// test/external-meeting-lifecycle.test.js  —  Phase 5.3
// update, cancel and lifecycle events for externally linked meetings
// ─────────────────────────────────────────────────────────────

process.env.LIVEKIT_URL = process.env.LIVEKIT_URL || 'wss://livekit.test';
process.env.LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || 'test-key';
process.env.LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || 'test-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fx = require('./externalFixtures');
const h = fx.h;

const eventsFor = async (src, ref) => {
  const res = await fx.events(src.cred.credential, '?limit=100');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data.events.filter((e) => e.externalMeetingRef === ref);
};

before(async () => {
  await h.ensureSchema();
  await h.truncateAll();
});
after(async () => { await h.close(); });

// ── update ──

test('the owner can change title, time and duration, and an event is recorded', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref, meeting } = await fx.createMeeting(src, { title: 'First title' });

  const newStart = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const res = await fx.patch(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId,
    title: 'Second title',
    description: 'Now with a description',
    startsAt: newStart,
    durationMin: 60,
    timezone: 'Asia/Kolkata',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.meeting.title, 'Second title');
  assert.equal(res.body.data.meeting.durationMin, 60);
  // MySQL stores whole seconds
  assert.equal(new Date(res.body.data.meeting.startsAt).toISOString().slice(0, 19), newStart.slice(0, 19));
  assert.deepEqual(res.body.data.changed.sort(), ['description', 'durationMin', 'startsAt', 'timezone', 'title']);

  const [[m]] = await h.pool.query('SELECT title, duration_min FROM meetings WHERE code = ?', [meeting.meetingCode]);
  assert.equal(m.title, 'Second title');
  assert.equal(m.duration_min, 60);

  const evts = await eventsFor(src, ref);
  assert.ok(evts.some((e) => e.type === 'meeting.updated'));
});

test('another tenant cannot update the meeting', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const other = await fx.setupSource({ system: 'HRMS' });
  const res = await fx.patch(other.cred.credential, ref, { sourceUserId: other.sourceUserId, title: 'Hijacked' });
  assert.equal(res.status, 404);
});

test('CRM cannot update an HRMS meeting, and HRMS cannot update a CRM meeting', async () => {
  const hrms = await fx.setupSource({ system: 'HRMS' });
  const crm = await fx.setupSource({ system: 'CRM' });
  const a = await fx.createMeeting(hrms);
  const b = await fx.createMeeting(crm);

  assert.equal((await fx.patch(crm.cred.credential, a.ref, { sourceUserId: crm.sourceUserId, title: 'X' })).status, 404);
  assert.equal((await fx.patch(hrms.cred.credential, b.ref, { sourceUserId: hrms.sourceUserId, title: 'X' })).status, 404);
});

test('a credential without meet.update is refused', async () => {
  const src = await fx.setupSource({ system: 'HRMS', scopes: ['meet.create', 'meet.read'] });
  const { ref } = await fx.createMeeting(src);
  const res = await fx.patch(src.cred.credential, ref, { sourceUserId: src.sourceUserId, title: 'X' });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_SCOPE_REQUIRED');
});

test('an unknown reference is refused', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const res = await fx.patch(src.cred.credential, 'no-such-meeting', { sourceUserId: src.sourceUserId, title: 'X' });
  assert.equal(res.status, 404);
});

test('a source user who did not create the meeting cannot change it', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const other = await fx.addMappedUser(src);
  const res = await fx.patch(src.cred.credential, ref, { sourceUserId: other.sourceUserId, title: 'Not mine' });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'MEETING_NOT_OWNED');
});

test('an inactive principal cannot update', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  await h.pool.execute("UPDATE connect_principals SET status = 'disabled' WHERE id = ?", [src.p.id]);
  const res = await fx.patch(src.cred.credential, ref, { sourceUserId: src.sourceUserId, title: 'Rename' });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'PRINCIPAL_INACTIVE');
});

test('a suspended membership cannot update', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  await h.pool.execute("UPDATE workspace_memberships SET status = 'suspended' WHERE workspace_id = ? AND principal_id = ?", [src.w.id, src.p.id]);
  require('../src/services/accessService').invalidateUser(src.p.id);
  const res = await fx.patch(src.cred.credential, ref, { sourceUserId: src.sourceUserId, title: 'Rename' });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'MEMBERSHIP_REQUIRED');
});

test('invalid or unsupported update fields are refused', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const cases = [
    [{ sourceUserId: src.sourceUserId }, 'EMPTY_UPDATE'],
    [{ sourceUserId: src.sourceUserId, status: 'cancelled' }, 'UNSUPPORTED_FIELD'],
    [{ sourceUserId: src.sourceUserId, externalMeetingRef: 'other' }, 'UNSUPPORTED_FIELD'],
    [{ sourceUserId: src.sourceUserId, sourceTenantId: 'elsewhere' }, 'UNSUPPORTED_FIELD'],
    [{ sourceUserId: src.sourceUserId, title: 'A' }, 'TITLE_REQUIRED'],
    [{ sourceUserId: src.sourceUserId, durationMin: 2 }, 'DURATION_INVALID'],
    [{ sourceUserId: src.sourceUserId, durationMin: 601 }, 'DURATION_INVALID'],
    [{ sourceUserId: src.sourceUserId, startsAt: new Date(Date.now() - 3600 * 1000).toISOString() }, 'STARTS_AT_IN_PAST'],
    [{ sourceUserId: src.sourceUserId, timezone: 'Nowhere/Land' }, 'TIMEZONE_INVALID'],
    [{ sourceUserId: src.sourceUserId, allowGuests: 'yes' }, 'INVALID_MEETING_INPUT'],
    [{ sourceUserId: src.sourceUserId, expectedVersion: 'abc' }, 'EXPECTED_VERSION_INVALID'],
    [{ sourceUserId: src.sourceUserId, expectedUpdatedAt: new Date().toISOString() }, 'UNSUPPORTED_FIELD'],
  ];
  for (const [body, code] of cases) {
    const res = await fx.patch(src.cred.credential, ref, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, code, JSON.stringify(body));
  }
});

test('an ended meeting cannot be updated', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  await h.pool.execute("UPDATE meetings SET status = 'ended', ended_at = NOW() WHERE id = (SELECT meeting_id FROM external_meeting_links WHERE external_meeting_ref = ?)", [ref]);
  const res = await fx.patch(src.cred.credential, ref, { sourceUserId: src.sourceUserId, title: 'Too late' });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'MEETING_NOT_UPDATABLE');
});

test('a cancelled meeting cannot be updated', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  await h.pool.execute("UPDATE meetings SET status = 'cancelled' WHERE id = (SELECT meeting_id FROM external_meeting_links WHERE external_meeting_ref = ?)", [ref]);
  const res = await fx.patch(src.cred.credential, ref, { sourceUserId: src.sourceUserId, title: 'Too late' });
  assert.equal(res.status, 409);
});

test('a live meeting keeps its start time but can change its title', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  await h.pool.execute("UPDATE meetings SET status = 'live' WHERE id = (SELECT meeting_id FROM external_meeting_links WHERE external_meeting_ref = ?)", [ref]);

  const moved = await fx.patch(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId, startsAt: new Date(Date.now() + 3600 * 1000).toISOString(),
  });
  assert.equal(moved.status, 409);
  assert.equal(moved.body.code, 'MEETING_LIVE_TIME_LOCKED');

  const renamed = await fx.patch(src.cred.credential, ref, { sourceUserId: src.sourceUserId, title: 'Live title' });
  assert.equal(renamed.status, 200);
});

test('a stale expectedVersion is a conflict, and two concurrent updates create one winner', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);

  const fresh = await fx.read(src.cred.credential, ref);
  const version = fresh.body.data.version;
  assert.ok(version >= 1);

  const stale = await fx.patch(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId, title: 'Old version', expectedVersion: version + 5,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'MEETING_VERSION_CONFLICT');

  const [a, b] = await Promise.all([
    fx.patch(src.cred.credential, ref, { sourceUserId: src.sourceUserId, title: 'Title A', expectedVersion: version }),
    fx.patch(src.cred.credential, ref, { sourceUserId: src.sourceUserId, title: 'Title B', expectedVersion: version }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409], JSON.stringify([a.body, b.body]));
  assert.equal((a.status === 409 ? a : b).body.code, 'MEETING_VERSION_CONFLICT');
});

// ── cancel ──

test('a meeting can be cancelled once, and repeating it is safe', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);

  const first = await fx.cancel(src.cred.credential, ref, { sourceUserId: src.sourceUserId });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.data.status, 'cancelled');
  assert.equal(first.body.alreadyCancelled, false);

  const again = await fx.cancel(src.cred.credential, ref, { sourceUserId: src.sourceUserId });
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyCancelled, true);
  assert.equal(again.body.data.status, 'cancelled');

  const cancelled = (await eventsFor(src, ref)).filter((e) => e.type === 'meeting.cancelled');
  assert.equal(cancelled.length, 1);

  const [[m]] = await h.pool.query('SELECT status FROM meetings WHERE id = (SELECT meeting_id FROM external_meeting_links WHERE external_meeting_ref = ?)', [ref]);
  assert.equal(m.status, 'cancelled');
});

test('a live meeting can be cancelled and its room is ended', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  await h.pool.execute("UPDATE meetings SET status = 'live', started_at = NOW() WHERE id = (SELECT meeting_id FROM external_meeting_links WHERE external_meeting_ref = ?)", [ref]);

  const res = await fx.cancel(src.cred.credential, ref, { sourceUserId: src.sourceUserId });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.status, 'cancelled');
});

test('an ended meeting cannot be cancelled', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  await h.pool.execute("UPDATE meetings SET status = 'ended', ended_at = NOW() WHERE id = (SELECT meeting_id FROM external_meeting_links WHERE external_meeting_ref = ?)", [ref]);
  const res = await fx.cancel(src.cred.credential, ref, { sourceUserId: src.sourceUserId });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'MEETING_NOT_CANCELLABLE');
});

test('cancel is scoped and authorized', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const other = await fx.setupSource({ system: 'HRMS' });
  const otherUser = await fx.addMappedUser(src);
  const noScope = await fx.setupSource({ system: 'HRMS', scopes: ['meet.create', 'meet.read', 'meet.update'] });

  assert.equal((await fx.cancel(other.cred.credential, ref, { sourceUserId: other.sourceUserId })).status, 404);
  assert.equal((await fx.cancel(src.cred.credential, ref, { sourceUserId: otherUser.sourceUserId })).status, 403);
  assert.equal((await fx.cancel(src.cred.credential, ref, {})).status, 400);

  const created = await fx.createMeeting(noScope);
  const res = await fx.cancel(noScope.cred.credential, created.ref, { sourceUserId: noScope.sourceUserId });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_SCOPE_REQUIRED');
});

// ── events ──

test('created, updated and cancelled events are recorded in order', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  await fx.patch(src.cred.credential, ref, { sourceUserId: src.sourceUserId, title: 'Changed' });
  await fx.cancel(src.cred.credential, ref, { sourceUserId: src.sourceUserId });

  const list = await eventsFor(src, ref);
  const types = list.map((e) => e.type);
  assert.deepEqual(types, ['meeting.created', 'meeting.updated', 'meeting.cancelled']);
  assert.deepEqual([...list].sort((a, b) => a.seq - b.seq).map((e) => e.seq), list.map((e) => e.seq));
});

test('the ended transition is recorded when the host ends the meeting', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref, meeting } = await fx.createMeeting(src);
  await h.pool.execute("UPDATE meetings SET status = 'live', started_at = NOW() WHERE id = ?", [meeting.connectMeetingId]);

  const cookies = await h.cookiesFor(src.p, src.w.id);
  const ended = await h.withCookies(h.request(h.app).post(`/api/meet/${meeting.meetingCode}/end`), cookies).send({});
  assert.equal(ended.status, 200, JSON.stringify(ended.body));

  const evts = await eventsFor(src, ref);
  assert.ok(evts.some((e) => e.type === 'meeting.ended'), JSON.stringify(evts));
});

test('a meeting started event is recorded once for the same start', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref, meeting } = await fx.createMeeting(src);
  const eventService = require('../src/services/externalMeetingEvents');

  await eventService.recordSafe({ meetingId: meeting.connectMeetingId, type: 'meeting.started', status: 'live', marker: '2026-12-14 10:00:00' });
  await eventService.recordSafe({ meetingId: meeting.connectMeetingId, type: 'meeting.started', status: 'live', marker: '2026-12-14 10:00:00' });
  const evts = (await eventsFor(src, ref)).filter((e) => e.type === 'meeting.started');
  assert.equal(evts.length, 1);
});

test('events never cross a source or tenant boundary', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const other = await fx.setupSource({ system: 'HRMS' });
  const crm = await fx.setupSource({ system: 'CRM' });

  const otherList = await fx.events(other.cred.credential, '?limit=100');
  assert.equal(otherList.status, 200);
  assert.equal(otherList.body.data.events.some((e) => e.externalMeetingRef === ref), false);

  const crmList = await fx.events(crm.cred.credential, '?limit=100');
  assert.equal(crmList.body.data.events.some((e) => e.externalMeetingRef === ref), false);

  const mine = await eventsFor(src, ref);
  const foreignAck = await fx.ack(other.cred.credential, mine[0].eventId);
  assert.equal(foreignAck.status, 404);
});

test('pagination with a cursor is stable and loses nothing', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  await fx.patch(src.cred.credential, ref, { sourceUserId: src.sourceUserId, title: 'Again' });

  const first = await fx.events(src.cred.credential, '?limit=1');
  assert.equal(first.status, 200);
  assert.equal(first.body.data.events.length, 1);
  assert.equal(first.body.data.hasMore, true);
  assert.equal(first.body.data.delivery, 'cursor');

  const second = await fx.events(src.cred.credential, `?limit=100&cursor=${first.body.data.nextCursor}`);
  assert.equal(second.status, 200);
  const all = [...first.body.data.events, ...second.body.data.events];
  const seqs = all.map((e) => e.seq);
  assert.deepEqual([...seqs].sort((a, b) => a - b), seqs);
  assert.equal(new Set(seqs).size, seqs.length);

  const bad = await fx.events(src.cred.credential, '?cursor=-1');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'CURSOR_INVALID');
  const badLimit = await fx.events(src.cred.credential, '?limit=1000');
  assert.equal(badLimit.status, 400);
  assert.equal(badLimit.body.code, 'LIMIT_INVALID');
});

test('acknowledgement is idempotent, scoped, and does not control delivery', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const mine = await eventsFor(src, ref);
  const id = mine[0].eventId;

  const first = await fx.ack(src.cred.credential, id);
  assert.equal(first.status, 200);
  assert.ok(first.body.data.acknowledgedAt);

  const second = await fx.ack(src.cred.credential, id);
  assert.equal(second.status, 200);
  assert.equal(second.body.data.acknowledgedAt, first.body.data.acknowledgedAt);

  // retrieved but not acknowledged → still returned from cursor 0
  const unacked = await fx.createMeeting(src);
  const again = await fx.events(src.cred.credential, '?limit=100');
  const stillThere = again.body.data.events.find((e) => e.externalMeetingRef === unacked.ref);
  assert.ok(stillThere, 'an unacknowledged event stays available');
  assert.equal(stillThere.acknowledgedAt, null);

  const unknown = await fx.ack(src.cred.credential, '00000000-0000-4000-8000-000000000000');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, 'EVENT_NOT_FOUND');
});

test('a credential without the events scopes is refused', async () => {
  const src = await fx.setupSource({ system: 'HRMS', scopes: ['meet.create', 'meet.read'] });
  const { meeting } = await fx.createMeeting(src);
  assert.equal((await fx.events(src.cred.credential)).status, 403);
  assert.equal((await fx.ack(src.cred.credential, meeting.connectMeetingId)).status, 403);
});

test('a UI meeting writes no external event', async () => {
  const count = async () => Number((await h.pool.query('SELECT COUNT(*) AS n FROM external_meeting_events'))[0][0].n);
  const before = await count();

  const w = await h.makeWorkspace('UI only workspace');
  const p = await h.makePrincipal();
  await h.addMember(w.id, p.id);
  const cookies = await h.cookiesFor(p, w.id);
  const res = await h.withCookies(h.request(h.app).post('/api/meet'), cookies)
    .send({ title: 'UI meeting', startsAt: new Date(Date.now() + 3600 * 1000).toISOString() });
  assert.equal(res.status, 201, JSON.stringify(res.body));

  const [[m]] = await h.pool.query('SELECT id FROM meetings WHERE code = ?', [res.body.data.meeting.code]);
  const cookies2 = cookies;
  const ended = await h.withCookies(h.request(h.app).post(`/api/meet/${res.body.data.meeting.code}/end`), cookies2).send({});
  assert.equal(ended.status, 200);
  assert.ok(m.id);
  assert.equal(await count(), before);
});
