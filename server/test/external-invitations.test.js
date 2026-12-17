// ─────────────────────────────────────────────────────────────
// test/external-invitations.test.js  —  Phase 5.3
// participant invitations for externally linked meetings
// ─────────────────────────────────────────────────────────────

process.env.LIVEKIT_URL = process.env.LIVEKIT_URL || 'wss://livekit.test';
process.env.LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || 'test-key';
process.env.LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || 'test-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fx = require('./externalFixtures');
const h = fx.h;

const counts = async () => {
  const q = async (t) => Number((await h.pool.query(`SELECT COUNT(*) AS n FROM ${t}`))[0][0].n);
  return { principals: await q('connect_principals'), memberships: await q('workspace_memberships') };
};

const inviteRow = async (inviteId) => (await h.pool.query('SELECT * FROM meeting_invites WHERE id = ?', [inviteId]))[0][0] || null;

before(async () => {
  await h.ensureSchema();
  await h.truncateAll();
});
after(async () => { await h.close(); });

test('an internal participant is invited with an existing Connect row and no new account', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const colleague = await fx.addMappedUser(src);
  const before = await counts();

  const res = await fx.invite(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId,
    participantType: 'internal',
    participantSourceUserId: colleague.sourceUserId,
    externalInvitationRef: 'inv-internal-1',
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.participantKind, 'internal');
  assert.equal(res.body.data.status, 'active');
  assert.equal(res.body.data.joinUrl, null);

  const row = await inviteRow(res.body.data.connectInvitationId);
  assert.ok(row);
  assert.equal(row.user_id, colleague.p.id);
  assert.equal(row.role, 'attendee');
  assert.equal(row.guest_token, null);

  assert.deepEqual(await counts(), before, 'no principal or membership is created');
  assert.equal(JSON.stringify(res.body).includes('token'), false);
});

test('a retry with the same reference and body returns the same invitation', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const colleague = await fx.addMappedUser(src);
  const body = {
    sourceUserId: src.sourceUserId,
    participantType: 'internal',
    participantSourceUserId: colleague.sourceUserId,
    externalInvitationRef: 'inv-retry-1',
  };

  const first = await fx.invite(src.cred.credential, ref, body);
  assert.equal(first.status, 201);
  const again = await fx.invite(src.cred.credential, ref, body);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.data.connectInvitationId, first.body.data.connectInvitationId);

  const [[count]] = await h.pool.query('SELECT COUNT(*) AS n FROM meeting_invites WHERE meeting_id = ? AND user_id = ?', [first.body.data.connectMeetingId, colleague.p.id]);
  assert.equal(Number(count.n), 1);
});

test('the same reference with a different body is a conflict', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const a = await fx.addMappedUser(src);
  const b = await fx.addMappedUser(src);

  const first = await fx.invite(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId, participantType: 'internal', participantSourceUserId: a.sourceUserId, externalInvitationRef: 'inv-conflict-1',
  });
  assert.equal(first.status, 201);

  const conflict = await fx.invite(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId, participantType: 'internal', participantSourceUserId: b.sourceUserId, externalInvitationRef: 'inv-conflict-1',
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'INVITATION_REFERENCE_CONFLICT');
});

test('a guest invitation reuses the personal guest link and creates no account', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const before = await counts();

  const res = await fx.invite(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId,
    participantType: 'guest',
    email: 'Customer@Example.com',
    name: 'Customer One',
    externalInvitationRef: 'inv-guest-1',
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.participantKind, 'guest');
  assert.match(res.body.data.joinUrl, /[?&]t=[A-Za-z0-9_-]{43}$/);

  const row = await inviteRow(res.body.data.connectInvitationId);
  assert.equal(row.email, 'customer@example.com');
  assert.equal(row.user_id, null);
  assert.equal((row.guest_token || '').length, 43);

  assert.deepEqual(await counts(), before, 'a guest gets no principal and no membership');
});

test('a guest invitation retry returns the same link and token', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const body = {
    sourceUserId: src.sourceUserId, participantType: 'guest', email: 'repeat@example.com', externalInvitationRef: 'inv-guest-retry',
  };
  const first = await fx.invite(src.cred.credential, ref, body);
  assert.equal(first.status, 201);
  const again = await fx.invite(src.cred.credential, ref, body);
  assert.equal(again.status, 200);
  assert.equal(again.body.data.joinUrl, first.body.data.joinUrl);

  const [[n]] = await h.pool.query('SELECT COUNT(*) AS n FROM meeting_invites WHERE meeting_id = ? AND email = ?', [first.body.data.connectMeetingId, 'repeat@example.com']);
  assert.equal(Number(n.n), 1);
});

test('the guest link works before revocation and stops after it', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { meeting } = await fx.createMeeting(src);
  const created = await fx.invite(src.cred.credential, meeting.externalMeetingRef, {
    sourceUserId: src.sourceUserId, participantType: 'guest', email: 'guest-flow@example.com', externalInvitationRef: 'inv-guest-flow',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const token = created.body.data.joinUrl.split('t=')[1];

  const joined = await h.request(h.app).post(`/api/meet/${meeting.meetingCode}/join`).send({ t: token });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.ok(joined.body.data.token, 'the existing join route issues a token, not the invitation API');

  const revoked = await fx.revokeInvite(src.cred.credential, meeting.externalMeetingRef, 'inv-guest-flow', { sourceUserId: src.sourceUserId });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal(revoked.body.data.invitation.status, 'revoked');

  const after = await h.request(h.app).post(`/api/meet/${meeting.meetingCode}/join`).send({ t: token });
  assert.equal(after.status, 403);

  const again = await fx.revokeInvite(src.cred.credential, meeting.externalMeetingRef, 'inv-guest-flow', { sourceUserId: src.sourceUserId });
  assert.equal(again.status, 200);
  assert.equal(again.body.data.alreadyRevoked, true);
});

test('revoking an internal invitation removes the meeting invite', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const colleague = await fx.addMappedUser(src);
  const created = await fx.invite(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId, participantType: 'internal', participantSourceUserId: colleague.sourceUserId, externalInvitationRef: 'inv-internal-revoke',
  });
  assert.equal(created.status, 201);

  const res = await fx.revokeInvite(src.cred.credential, ref, 'inv-internal-revoke', { sourceUserId: src.sourceUserId });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.invitation.status, 'revoked');
  assert.equal(await inviteRow(created.body.data.connectInvitationId), null);

  const again = await fx.revokeInvite(src.cred.credential, ref, 'inv-internal-revoke', { sourceUserId: src.sourceUserId });
  assert.equal(again.status, 200);
  assert.equal(again.body.data.alreadyRevoked, true);

  const unknown = await fx.revokeInvite(src.cred.credential, ref, 'no-such-invitation', { sourceUserId: src.sourceUserId });
  assert.equal(unknown.status, 404);
});

test('an unmapped or inactive participant is refused', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);

  const unmapped = await fx.invite(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId, participantType: 'internal', participantSourceUserId: 'not-mapped-anywhere', externalInvitationRef: 'inv-unmapped',
  });
  assert.equal(unmapped.status, 403);
  assert.equal(unmapped.body.code, 'SOURCE_USER_UNMAPPED');

  const colleague = await fx.addMappedUser(src, { verify: 'pending' });
  const unverified = await fx.invite(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId, participantType: 'internal', participantSourceUserId: colleague.sourceUserId, externalInvitationRef: 'inv-unverified',
  });
  assert.equal(unverified.status, 403);
  assert.equal(unverified.body.code, 'SOURCE_USER_UNVERIFIED');

  const inactive = await fx.addMappedUser(src);
  await h.pool.execute("UPDATE connect_principals SET status = 'disabled' WHERE id = ?", [inactive.p.id]);
  const res = await fx.invite(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId, participantType: 'internal', participantSourceUserId: inactive.sourceUserId, externalInvitationRef: 'inv-inactive',
  });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'PRINCIPAL_INACTIVE');
});

test('only a host of the meeting may invite, and the scopes are enforced', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const notHost = await fx.addMappedUser(src);

  const res = await fx.invite(src.cred.credential, ref, {
    sourceUserId: notHost.sourceUserId, participantType: 'guest', email: 'x@example.com', externalInvitationRef: 'inv-not-host',
  });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'MEETING_NOT_OWNED');

  const noScope = await fx.setupSource({ system: 'HRMS', scopes: ['meet.create', 'meet.read', 'meet.update', 'meet.cancel'] });
  const created = await fx.createMeeting(noScope);
  const denied = await fx.invite(noScope.cred.credential, created.ref, {
    sourceUserId: noScope.sourceUserId, participantType: 'guest', email: 'y@example.com', externalInvitationRef: 'inv-no-scope',
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'SERVICE_SCOPE_REQUIRED');
});

test('invitations never cross a source or tenant boundary', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const other = await fx.setupSource({ system: 'HRMS' });
  const crm = await fx.setupSource({ system: 'CRM' });

  const body = (s, r) => ({
    sourceUserId: s.sourceUserId, participantType: 'guest', email: 'iso@example.com', externalInvitationRef: r,
  });
  assert.equal((await fx.invite(other.cred.credential, ref, body(other, 'inv-other-tenant'))).status, 404);
  assert.equal((await fx.invite(crm.cred.credential, ref, body(crm, 'inv-other-source'))).status, 404);

  const mine = await fx.invite(src.cred.credential, ref, body(src, 'inv-mine'));
  assert.equal(mine.status, 201);
  assert.equal((await fx.revokeInvite(other.cred.credential, ref, 'inv-mine', { sourceUserId: other.sourceUserId })).status, 404);
});

test('an invitation cannot be added to an ended meeting', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  await h.pool.execute("UPDATE meetings SET status = 'ended', ended_at = NOW() WHERE id = (SELECT meeting_id FROM external_meeting_links WHERE external_meeting_ref = ?)", [ref]);
  const res = await fx.invite(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId, participantType: 'guest', email: 'late@example.com', externalInvitationRef: 'inv-late',
  });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'MEETING_NOT_INVITABLE');
});

test('an invalid invitation request is refused', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const cases = [
    [{ sourceUserId: src.sourceUserId, externalInvitationRef: 'r1' }, 'PARTICIPANT_TYPE_INVALID'],
    [{ sourceUserId: src.sourceUserId, participantType: 'internal', externalInvitationRef: 'r2' }, 'PARTICIPANT_USER_REQUIRED'],
    [{ sourceUserId: src.sourceUserId, participantType: 'guest', email: 'bad', externalInvitationRef: 'r3' }, 'GUEST_EMAIL_INVALID'],
    [{ sourceUserId: src.sourceUserId, participantType: 'guest', email: 'a@b.co' }, 'INVITATION_REFERENCE_REQUIRED'],
    [{ sourceUserId: src.sourceUserId, participantType: 'guest', email: 'a@b.co', externalInvitationRef: 'has space' }, 'INVITATION_REFERENCE_INVALID'],
  ];
  for (const [body, code] of cases) {
    const res = await fx.invite(src.cred.credential, ref, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, code, JSON.stringify(body));
  }
  const missingSourceUser = await fx.invite(src.cred.credential, ref, {
    participantType: 'guest', email: 'a@b.co', externalInvitationRef: 'r9',
  });
  assert.equal(missingSourceUser.status, 400);
  assert.equal(missingSourceUser.body.code, 'SOURCE_USER_REQUIRED');
});

test('existing guest knock behaviour is unchanged', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { meeting } = await fx.createMeeting(src, { allowGuests: true, waitingRoom: true });

  const knock = await h.request(h.app).post(`/api/meet/${meeting.meetingCode}/knock`).send({ name: 'Lobby Guest' });
  assert.equal(knock.status, 202, JSON.stringify(knock.body));
  assert.equal(knock.body.data.status, 'waiting');

  const [[row]] = await h.pool.query('SELECT status FROM meeting_knocks WHERE meeting_id = ?', [meeting.connectMeetingId]);
  assert.equal(row.status, 'waiting');
});
