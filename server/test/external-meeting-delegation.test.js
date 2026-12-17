// ─────────────────────────────────────────────────────────────
// test/external-meeting-delegation.test.js  —  Phase 5.4-A
// CRM delegation: a mapped, authorized CRM actor who is not the creator may
// update/cancel/invite/revoke a CRM-originated meeting. The creator stays
// host. HRMS and standalone Connect ownership are unchanged.
// ─────────────────────────────────────────────────────────────

process.env.LIVEKIT_URL = process.env.LIVEKIT_URL || 'wss://livekit.test';
process.env.LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || 'test-key';
process.env.LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || 'test-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fx = require('./externalFixtures');
const h = fx.h;

before(async () => { await h.ensureSchema(); await h.truncateAll(); });
after(async () => { await h.close(); });

const hostOf = async (ref) => {
  const [[m]] = await h.pool.query(
    'SELECT host_id FROM meetings WHERE id = (SELECT meeting_id FROM external_meeting_links WHERE external_meeting_ref = ?)', [ref]);
  return m.host_id;
};
const auditFor = async (action, ref) => {
  const [rows] = await h.pool.query(
    "SELECT detail FROM audit_log WHERE action = ? AND detail LIKE ? ORDER BY created_at DESC LIMIT 5",
    [action, `%${ref}%`]);
  return rows.map((r) => (typeof r.detail === 'string' ? JSON.parse(r.detail) : r.detail));
};

test('CRM delegated update is accepted and the creator/host stay unchanged', async () => {
  const src = await fx.setupSource({ system: 'CRM' });
  const { ref, meeting } = await fx.createMeeting(src);
  const actor = await fx.addMappedUser(src);

  const res = await fx.patch(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId,
    onBehalfOfSourceUserId: actor.sourceUserId,
    title: 'Delegated title',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.meeting.title, 'Delegated title');
  assert.equal(res.body.data.meeting.createdBySourceUserId, src.sourceUserId);
  assert.equal(await hostOf(ref), src.p.id);
  assert.equal(meeting.connectMeetingId ? await hostOf(ref) : src.p.id, src.p.id);

  const audits = await auditFor('meeting.updated_external', ref);
  assert.ok(audits.some((d) => d.delegated === true
    && d.actorSourceUserId === actor.sourceUserId
    && d.creatorSourceUserId === src.sourceUserId), JSON.stringify(audits));
});

test('CRM delegated cancel is accepted and repeated cancel is safe', async () => {
  const src = await fx.setupSource({ system: 'CRM' });
  const { ref } = await fx.createMeeting(src);
  const actor = await fx.addMappedUser(src);
  const body = { sourceUserId: src.sourceUserId, onBehalfOfSourceUserId: actor.sourceUserId };

  const first = await fx.cancel(src.cred.credential, ref, body);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.data.status, 'cancelled');
  assert.equal(await hostOf(ref), src.p.id);

  const again = await fx.cancel(src.cred.credential, ref, body);
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyCancelled, true);
});

test('CRM delegated guest invitation and revocation are accepted', async () => {
  const src = await fx.setupSource({ system: 'CRM' });
  const { ref } = await fx.createMeeting(src);
  const actor = await fx.addMappedUser(src);

  const created = await fx.invite(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId,
    onBehalfOfSourceUserId: actor.sourceUserId,
    participantType: 'guest', email: 'delegated-guest@example.com', externalInvitationRef: 'inv-delegated-1',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.ok(created.body.data.joinUrl);

  const revoked = await fx.revokeInvite(src.cred.credential, ref, 'inv-delegated-1', {
    sourceUserId: src.sourceUserId, onBehalfOfSourceUserId: actor.sourceUserId,
  });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal(revoked.body.data.invitation.status, 'revoked');
  assert.equal(await hostOf(ref), src.p.id);
});

test('without delegation a non-creator is still rejected (standalone rule unchanged)', async () => {
  const src = await fx.setupSource({ system: 'CRM' });
  const { ref } = await fx.createMeeting(src);
  const other = await fx.addMappedUser(src);
  const res = await fx.patch(src.cred.credential, ref, { sourceUserId: other.sourceUserId, title: 'Not mine' });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'MEETING_NOT_OWNED');
});

test('HRMS meetings cannot use CRM delegation', async () => {
  const src = await fx.setupSource({ system: 'HRMS' });
  const { ref } = await fx.createMeeting(src);
  const actor = await fx.addMappedUser(src);
  const res = await fx.patch(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId, onBehalfOfSourceUserId: actor.sourceUserId, title: 'No delegation',
  });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'DELEGATION_NOT_ALLOWED');
});

test('an unknown or inactive delegated actor is rejected', async () => {
  const src = await fx.setupSource({ system: 'CRM' });
  const { ref } = await fx.createMeeting(src);

  const unknown = await fx.patch(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId, onBehalfOfSourceUserId: 'nobody-mapped', title: 'Unknown actor',
  });
  assert.equal(unknown.status, 403);
  assert.equal(unknown.body.code, 'SOURCE_USER_UNMAPPED');

  const inactive = await fx.addMappedUser(src);
  await h.pool.execute("UPDATE connect_principals SET status = 'disabled' WHERE id = ?", [inactive.p.id]);
  const res = await fx.patch(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId, onBehalfOfSourceUserId: inactive.sourceUserId, title: 'Inactive actor',
  });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'PRINCIPAL_INACTIVE');
});

test('the named source user must be the creator, and another tenant gets 404', async () => {
  const src = await fx.setupSource({ system: 'CRM' });
  const { ref } = await fx.createMeeting(src);
  const actor = await fx.addMappedUser(src);

  const wrongCreator = await fx.patch(src.cred.credential, ref, {
    sourceUserId: actor.sourceUserId, onBehalfOfSourceUserId: src.sourceUserId, title: 'Swap',
  });
  assert.equal(wrongCreator.status, 403);
  assert.equal(wrongCreator.body.code, 'MEETING_NOT_OWNED');

  const other = await fx.setupSource({ system: 'CRM' });
  const cross = await fx.patch(other.cred.credential, ref, {
    sourceUserId: src.sourceUserId, onBehalfOfSourceUserId: other.sourceUserId, title: 'Cross tenant',
  });
  assert.equal(cross.status, 404);
});

test('a credential without the operation scope cannot delegate', async () => {
  const src = await fx.setupSource({ system: 'CRM', scopes: ['meet.create', 'meet.read', 'meet.cancel', 'meet.invite'] });
  const { ref } = await fx.createMeeting(src);
  const actor = await fx.addMappedUser(src);
  const res = await fx.patch(src.cred.credential, ref, {
    sourceUserId: src.sourceUserId, onBehalfOfSourceUserId: actor.sourceUserId, title: 'No scope',
  });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'SERVICE_SCOPE_REQUIRED');
});
