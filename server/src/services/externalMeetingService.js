// ─────────────────────────────────────────────────────────────
// src/services/externalMeetingService.js  —  meetings for HRMS and CRM (Phase 5.2)
// ─────────────────────────────────────────────────────────────
// Creates and reads the ONE kind of Connect meeting that already exists. It
// calls meetController.createMeeting, so the meeting row, its short code, its
// workspace, its LiveKit room name, its invites and its guest flows are the
// same as a meeting made in the Connect UI. Nothing here is a second meeting
// system, and nothing here issues a LiveKit token.
//
// Authorization (all must pass, in this order):
//   1. the caller already passed requireService (credential, scope, source)
//   2. the source tenant is registered and linked to an active workspace
//   3. the source user maps to a principal through a VERIFIED external identity
//   4. the principal is active
//   5. the membership in that workspace is active
//   6. the existing Connect permission `meetings.create` allows this principal
//   7. the principal is a staff-side account for meetings (chat.who kind staff)
//
// A failure makes no change. No workspace, principal, identity, membership or
// invitee is ever created, and the caller is never joined to a room.
//
// Idempotency: `external_meeting_links` has a UNIQUE key on
// (source_system, source_tenant_id, external_meeting_ref). The row is inserted
// as a claim BEFORE the meeting is made, so two concurrent requests cannot both
// create a meeting. Same reference + same request body → the existing meeting.
// Same reference + different body → 409, nothing overwritten.
// ─────────────────────────────────────────────────────────────

const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const audit = require('./auditService');
const access = require('./accessService');
const serviceIdentity = require('./serviceIdentity');
const mt = require('./meetingTime');
const { toDb, fromDb } = require('./fsTime');

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/;
const MAX_DESCRIPTION = 2000;
const MAX_DURATION_MIN = 24 * 60;

const clean = (v, max) => String(v ?? '').trim().slice(0, max);

const badRequest = (message, code = 'INVALID_MEETING_INPUT') => new AppError(message, 400, code);

// The contract status is the stored Connect status. Sources map it; they never
// set it. This function exists so the mapping is stated in one place.
const contractStatus = (status) => (['scheduled', 'live', 'ended', 'cancelled'].includes(status) ? status : 'scheduled');

function normalizeInput(body = {}) {
  const externalRef = clean(body.externalMeetingRef ?? body.external_meeting_ref, 191);
  if (!externalRef) throw badRequest('externalMeetingRef is required', 'EXTERNAL_REFERENCE_REQUIRED');
  if (!REF_RE.test(externalRef)) throw badRequest('externalMeetingRef may use letters, digits, dot, colon, underscore and hyphen', 'EXTERNAL_REFERENCE_INVALID');

  const title = clean(body.title, 200);
  if (title.length < 2) throw badRequest('title is required (2-200 characters)', 'TITLE_REQUIRED');

  const description = body.description === undefined || body.description === null ? null : clean(body.description, MAX_DESCRIPTION);
  if (description === '') { /* empty means none */ }

  const timezone = body.timezone ? clean(body.timezone, 64) : mt.DEFAULT_TZ;
  if (body.timezone && !mt.zoneOk(timezone)) throw badRequest('timezone is not a known IANA time zone', 'TIMEZONE_INVALID');

  let startsAt = null;
  if (body.startsAt !== undefined && body.startsAt !== null && body.startsAt !== '') {
    startsAt = new Date(body.startsAt);
    if (Number.isNaN(startsAt.getTime())) throw badRequest('startsAt is not a date', 'STARTS_AT_INVALID');
    if (startsAt.getTime() < Date.now() - 60000) throw badRequest('startsAt must not be in the past', 'STARTS_AT_IN_PAST');
  }

  let durationMin = 30;
  if (body.durationMin !== undefined && body.durationMin !== null && body.durationMin !== '') {
    durationMin = Number(body.durationMin);
    if (!Number.isInteger(durationMin) || durationMin < 1 || durationMin > MAX_DURATION_MIN) {
      throw badRequest(`durationMin must be a whole number of minutes (1-${MAX_DURATION_MIN})`, 'DURATION_INVALID');
    }
  }

  const allowGuests = body.allowGuests === undefined ? true : body.allowGuests === true;
  const waitingRoom = body.waitingRoom === undefined ? true : body.waitingRoom === true;

  return {
    externalRef,
    title,
    description: description === '' ? null : description,
    timezone: mt.zone(timezone),
    startsAt,
    durationMin,
    allowGuests,
    waitingRoom,
    sourceUserId: clean(body.sourceUserId ?? body.source_user_id, 191),
  };
}

// Same request → same hash. A retry with any different material field is a
// conflict, not a silent update.
function fingerprint(input) {
  const canonical = JSON.stringify({
    externalMeetingRef: input.externalRef,
    title: input.title,
    description: input.description,
    startsAt: input.startsAt ? input.startsAt.toISOString() : null,
    durationMin: input.durationMin,
    timezone: input.timezone,
    allowGuests: input.allowGuests,
    waitingRoom: input.waitingRoom,
    sourceUserId: input.sourceUserId,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

const shapeRow = (link, m) => ({
  externalMeetingRef: link.external_meeting_ref,
  sourceSystem: link.source_system,
  sourceTenantId: link.source_tenant_id,
  connectMeetingId: m.id,
  meetingCode: m.code,
  workspaceId: m.workspace_id,
  title: m.title,
  description: m.description || null,
  status: contractStatus(m.status),
  kind: m.kind,
  startsAt: fromDb(m.starts_at),
  durationMin: m.duration_min,
  timezone: m.timezone || mt.DEFAULT_TZ,
  allowGuests: !!m.allow_guests,
  waitingRoom: !!m.waiting_room,
  joinUrl: require('../controllers/meetController').linkOf(m),
  createdBySourceUserId: link.created_by_source_user_id,
  createdAt: fromDb(link.created_at),
  // A version token, not a wall-clock time: it is compared as-is by PATCH
  // (expectedUpdatedAt) and is never shifted by the Files timezone helper.
  updatedAt: m.updated_at ? new Date(m.updated_at).toISOString() : (link.updated_at ? new Date(link.updated_at).toISOString() : null),
  // Send this back as expectedVersion on PATCH to prevent a lost update.
  version: link.version ?? link.link_version ?? null,
});

async function loadLink(service, ref) {
  const [[row]] = await pool.query(
    `SELECT l.*, m.id AS m_id FROM external_meeting_links l
       LEFT JOIN meetings m ON m.id = l.meeting_id
      WHERE l.source_system = ? AND l.source_tenant_id = ? AND l.external_meeting_ref = ?`,
    [service.sourceSystem, service.sourceTenantId, ref],
  );
  return row || null;
}

async function loadActive(service, ref) {
  const [[row]] = await pool.query(
    `SELECT             l.id AS link_id, l.version AS link_version, l.external_meeting_ref, l.source_system, l.source_tenant_id, l.created_by_source_user_id,
            l.request_fingerprint, l.status AS link_status,
            m.id, m.code, m.workspace_id, m.title, m.description, m.status, m.kind, m.starts_at,
            m.duration_min, m.timezone, m.allow_guests, m.waiting_room,
            m.updated_at, l.created_at AS created_at
       FROM external_meeting_links l
       INNER JOIN meetings m ON m.id = l.meeting_id
      WHERE l.source_system = ? AND l.source_tenant_id = ? AND l.external_meeting_ref = ?
        AND l.status = 'active'`,
    [service.sourceSystem, service.sourceTenantId, ref],
  );
  return row || null;
}

// Steps 2-7 above. Read-only: every failure has made no change.
async function authorizeCreation(service, input) {
  const tenant = await serviceIdentity.tenantContext({
    sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId,
  });
  if (!tenant) throw new AppError('That source tenant is not registered in Connect.', 409, 'TENANT_NOT_MAPPED');
  if (!tenant.workspace) throw new AppError('That source tenant is not mapped to a Connect workspace.', 409, 'TENANT_NOT_MAPPED');
  if (tenant.workspace.status !== 'active') throw new AppError('That Connect workspace is not active.', 409, 'WORKSPACE_NOT_ACTIVE');

  const sourceUserId = input.sourceUserId;
  if (!sourceUserId) throw new AppError('sourceUserId is required.', 400, 'SOURCE_USER_REQUIRED');

  const user = await serviceIdentity.resolveSourceUser({
    sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId, sourceUserId,
  });
  if (!user || user.status === 'unmapped') throw new AppError('That source user is not mapped to a Connect account.', 403, 'SOURCE_USER_UNMAPPED');
  if (user.status !== 'verified') throw new AppError('That source user mapping is not verified.', 403, 'SOURCE_USER_UNVERIFIED');
  if (user.principalStatus !== 'active') throw new AppError('That Connect account is not active.', 403, 'PRINCIPAL_INACTIVE');
  if (!user.membership || user.membership.status !== 'active') throw new AppError('That Connect account is not an active member of the workspace.', 403, 'MEMBERSHIP_REQUIRED');

  const who = await access.getAccess(user.principalId);
  if (!who || who.isActive === false) throw new AppError('That Connect account is not active.', 403, 'PRINCIPAL_INACTIVE');
  if (!who.fullAccess && !who.permissions.has('meetings.create')) {
    throw new AppError('That Connect account may not create meetings.', 403, 'MEETING_CREATION_NOT_ALLOWED');
  }

  const chat = require('../controllers/chatController');
  const host = await chat.who(user.principalId);
  if (!host) throw new AppError('That Connect account was not found.', 403, 'SOURCE_USER_UNMAPPED');
  if (host.kind !== 'staff') throw new AppError('That Connect account may not host meetings.', 403, 'MEETING_CREATION_NOT_ALLOWED');

  // A meeting nobody can join is worse than a clear error. Same rule as the
  // signed-in creation route.
  if (!require('./livekit').configured()) {
    throw new AppError('Meetings are not set up on this Connect server.', 503, 'MEETINGS_NOT_CONFIGURED');
  }

  return { tenant, principalId: user.principalId, host };
}

async function create(service, body, { ip = null } = {}) {
  const input = normalizeInput(body);
  const { tenant, principalId, host } = await authorizeCreation(service, input);
  const print = fingerprint(input);

  // Idempotent replay before any claim, so the common retry is cheap.
  const existing = await loadActive(service, input.externalRef);
  if (existing) {
    if (existing.request_fingerprint === print) return { meeting: shapeRow(existing, existing), replayed: true };
    throw new AppError('That external meeting reference is already used for a different request.', 409, 'EXTERNAL_REFERENCE_CONFLICT');
  }

  // Claim the reference. This INSERT is the concurrency guard: the unique key
  // makes the second request fail, whatever the timing.
  const linkId = uuidv4();
  try {
    await pool.execute(
      `INSERT INTO external_meeting_links
         (id, source_system, source_tenant_id, source_tenant_row_id, external_meeting_ref, workspace_id,
          created_by_source_user_id, status, request_fingerprint)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'claiming', ?)`,
      [linkId, service.sourceSystem, service.sourceTenantId, tenant.tenantRowId ?? null, input.externalRef,
        tenant.workspace.id, input.sourceUserId, print],
    );
  } catch (e) {
    if (e.code !== 'ER_DUP_ENTRY') throw e;
    const row = await loadLink(service, input.externalRef);
    if (row && row.status === 'active') {
      const [[m]] = await pool.query('SELECT * FROM meetings WHERE id = ?', [row.meeting_id]);
      if (m && row.request_fingerprint === print) return { meeting: shapeRow(row, m), replayed: true };
      throw new AppError('That external meeting reference is already used for a different request.', 409, 'EXTERNAL_REFERENCE_CONFLICT');
    }
    throw new AppError('A meeting for that reference is being created. Retry in a moment.', 409, 'MEETING_CREATION_IN_PROGRESS');
  }

  // Claim taken. Everything below either fills it in or removes it.
  let meeting;
  try {
    const created = await require('../controllers/meetController').createMeeting({
      host,
      title: input.title,
      description: input.description,
      startsAt: input.startsAt,
      durationMin: input.durationMin,
      kind: input.startsAt ? 'scheduled' : 'instant',
      allowGuests: input.allowGuests,
      waitingRoom: input.waitingRoom,
      timezone: input.timezone,
      sendInvites: false,
      workspaceId: tenant.workspace.id,
    });
    meeting = created.meeting;
  } catch (e) {
    await pool.execute("DELETE FROM external_meeting_links WHERE id = ? AND status = 'claiming'", [linkId]).catch(() => {});
    throw e;
  }

  try {
    await pool.execute(
      "UPDATE external_meeting_links SET meeting_id = ?, status = 'active', last_synced_at = NOW() WHERE id = ?",
      [meeting.id, linkId],
    );
  } catch (e) {
    // The unique key still points at the claim; remove it so a retry can work,
    // but never leave the meeting unmapped while the claim claims it is mapped.
    await pool.execute('DELETE FROM external_meeting_links WHERE id = ?', [linkId]).catch(() => {});
    throw e;
  }

  const link = await loadLink(service, input.externalRef);

  await require('./externalMeetingEvents').recordSafe({
    meetingId: meeting.id, type: 'meeting.created', status: meeting.status, marker: 'created',
    payload: { externalMeetingRef: input.externalRef },
  });

  await audit.record({
    workspaceId: tenant.workspace.id,
    actorPrincipalId: principalId,
    action: 'meeting.created_external',
    targetType: 'meeting',
    targetId: meeting.id,
    detail: {
      sourceSystem: service.sourceSystem,
      sourceTenantId: service.sourceTenantId,
      externalMeetingRef: input.externalRef,
      credentialId: service.credentialId,
      kind: meeting.kind,
      startsAt: input.startsAt ? input.startsAt.toISOString() : null,
    },
    ip,
  });

  return { meeting: shapeRow(link, meeting), replayed: false };
}

async function get(service, ref) {
  if (!ref || !REF_RE.test(String(ref))) throw new AppError('Meeting not found.', 404, 'EXTERNAL_MEETING_NOT_FOUND');
  const row = await loadActive(service, String(ref));
  if (!row) throw new AppError('Meeting not found.', 404, 'EXTERNAL_MEETING_NOT_FOUND');
  return shapeRow(row, row);
}

// ── update and cancel (Phase 5.3); CRM delegation (Phase 5.4-A) ──

// Delegated operations (CRM only): update, cancel, invitation create/revoke.
// The actor is a CRM user who is NOT the meeting creator. Connect validates
// the actor's mapping, the credential's tenant binding (already proven by
// requireService + loadActive scoping to that tenant) and the meeting's
// source system/tenant/ref. The original creator stays host and is still the
// principal the meeting controller runs as. Both identities go to audit.
const DELEGATION_NOT_ALLOWED = () => new AppError('CRM delegation is not available for this meeting.', 403, 'DELEGATION_NOT_ALLOWED');

async function resolveEligibleActor(service, sourceUserId) {
  const user = await serviceIdentity.resolveSourceUser({
    sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId, sourceUserId,
  });
  if (!user || user.status === 'unmapped') throw new AppError('That source user is not mapped to a Connect account.', 403, 'SOURCE_USER_UNMAPPED');
  if (user.status !== 'verified') throw new AppError('That source user mapping is not verified.', 403, 'SOURCE_USER_UNVERIFIED');
  if (user.principalStatus !== 'active') throw new AppError('That Connect account is not active.', 403, 'PRINCIPAL_INACTIVE');
  if (!user.membership || user.membership.status !== 'active') throw new AppError('That Connect account is not an active member of the workspace.', 403, 'MEMBERSHIP_REQUIRED');
  return user;
}

async function requirePermission(principalId, permission) {
  const who = await access.getAccess(principalId);
  if (!who || who.isActive === false) throw new AppError('That Connect account is not active.', 403, 'PRINCIPAL_INACTIVE');
  if (!who.fullAccess && !who.permissions.has(permission)) {
    throw new AppError(`That Connect role does not allow ${permission}.`, 403, 'MEETING_ACTION_NOT_ALLOWED');
  }
  return who;
}

/**
 * Resolve who may act on this meeting. Returns the creator principal (used
 * to run the meeting controller) plus, for delegation, the acting CRM user.
 * Non-delegated calls keep the Phase 5.3 creator-only rule exactly.
 */
async function authorizeActing(service, link, body, permission) {
  const actorId = clean(body?.onBehalfOfSourceUserId ?? body?.on_behalf_of_source_user_id, 191);
  const sourceUserId = clean(body?.sourceUserId ?? body?.source_user_id, 191);
  if (!sourceUserId) throw new AppError('sourceUserId is required.', 400, 'SOURCE_USER_REQUIRED');
  if (!actorId || actorId === sourceUserId) {
    const owner = await authorizeOwner(service, link, body, permission);
    return { ...owner, delegated: false, actorSourceUserId: null, actorPrincipalId: null };
  }
  // Delegation: CRM-originated meetings only, same tenant (loadActive already
  // scopes by the credential's source system + tenant).
  if (service.sourceSystem !== 'CRM' || link.source_system !== 'CRM') throw DELEGATION_NOT_ALLOWED();
  if (link.source_tenant_id !== service.sourceTenantId) throw DELEGATION_NOT_ALLOWED();
  if (sourceUserId !== link.created_by_source_user_id) {
    throw new AppError('That source user did not create this meeting.', 403, 'MEETING_NOT_OWNED');
  }
  const creator = await resolveEligibleActor(service, sourceUserId);
  const actor = await resolveEligibleActor(service, actorId);
  const [[m]] = await pool.query('SELECT host_id, workspace_id FROM meetings WHERE id = ?', [link.id]);
  if (!m) throw new AppError('Meeting not found.', 404, 'EXTERNAL_MEETING_NOT_FOUND');
  if (m.host_id !== creator.principalId) throw new AppError('That source user is not the host of this meeting.', 403, 'MEETING_NOT_OWNED');
  await requirePermission(actor.principalId, permission);
  return {
    sourceUserId, principalId: creator.principalId, workspaceId: m.workspace_id,
    delegated: true, actorSourceUserId: actorId, actorPrincipalId: actor.principalId,
  };
}

const delegationAudit = (authz) => (authz.delegated ? {
  delegated: true,
  actorSourceUserId: authz.actorSourceUserId,
  actorPrincipalId: authz.actorPrincipalId,
  creatorSourceUserId: authz.sourceUserId,
  creatorPrincipalId: authz.principalId,
} : {});

/**
 * Run one existing meetController handler with a synthetic request. This is the
 * same pattern integrationRoutes already uses: the controller keeps every rule
 * it has today (host check, reschedule rules, notifications, LiveKit room end).
 */
function callController(fn, { code, user, body = {} }) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload }); return this; },
    };
    const req = { params: { code }, body, user, query: {}, get: () => undefined, ip: null };
    fn(req, res, (err) => reject(err));
  });
}

/**
 * The source user must be the one that created the meeting, must still map to a
 * verified active principal with an active membership, must still be the host,
 * and must hold the existing Connect permission the operation needs.
 */
async function authorizeOwner(service, link, body, permission) {
  const sourceUserId = clean(body?.sourceUserId ?? body?.source_user_id, 191);
  if (!sourceUserId) throw new AppError('sourceUserId is required.', 400, 'SOURCE_USER_REQUIRED');
  if (sourceUserId !== link.created_by_source_user_id) {
    throw new AppError('That source user did not create this meeting.', 403, 'MEETING_NOT_OWNED');
  }

  const user = await serviceIdentity.resolveSourceUser({
    sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId, sourceUserId,
  });
  if (!user || user.status === 'unmapped') throw new AppError('That source user is not mapped to a Connect account.', 403, 'SOURCE_USER_UNMAPPED');
  if (user.status !== 'verified') throw new AppError('That source user mapping is not verified.', 403, 'SOURCE_USER_UNVERIFIED');
  if (user.principalStatus !== 'active') throw new AppError('That Connect account is not active.', 403, 'PRINCIPAL_INACTIVE');
  if (!user.membership || user.membership.status !== 'active') throw new AppError('That Connect account is not an active member of the workspace.', 403, 'MEMBERSHIP_REQUIRED');

  const [[m]] = await pool.query('SELECT host_id, workspace_id FROM meetings WHERE id = ?', [link.id]);
  if (!m) throw new AppError('Meeting not found.', 404, 'EXTERNAL_MEETING_NOT_FOUND');
  if (m.host_id !== user.principalId) throw new AppError('That source user is not the host of this meeting.', 403, 'MEETING_NOT_OWNED');

  const who = await access.getAccess(user.principalId);
  if (!who || who.isActive === false) throw new AppError('That Connect account is not active.', 403, 'PRINCIPAL_INACTIVE');
  if (!who.fullAccess && !who.permissions.has(permission)) {
    throw new AppError(`That Connect role does not allow ${permission}.`, 403, 'MEETING_ACTION_NOT_ALLOWED');
  }
  return { sourceUserId, principalId: user.principalId, workspaceId: m.workspace_id };
}

// One Connect server process handles this API. A short in-process lock keeps two
// simultaneous PATCH/POST calls for the same meeting from both reading the same
// `updated_at`; the version check then makes the loser fail with 409 instead of
// silently overwriting. Across processes only the version check applies.
const locks = new Map();
async function withMeetingLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const mine = prev.then(() => current);
  locks.set(key, mine);
  await prev;
  try { return await fn(); } finally {
    release();
    if (locks.get(key) === mine) locks.delete(key);
  }
}

const UPDATE_FIELDS = ['title', 'description', 'startsAt', 'durationMin', 'timezone', 'allowGuests', 'waitingRoom'];
const UNSUPPORTED = ['sourceSystem', 'sourceTenantId', 'externalMeetingRef', 'status', 'workspaceId', 'hostId', 'reschedule'];

function buildPatch(body = {}) {
  for (const k of Object.keys(body)) {
    if (UPDATE_FIELDS.includes(k) || k === 'sourceUserId' || k === 'expectedVersion' || k === 'onBehalfOfSourceUserId') continue;
    if (UNSUPPORTED.includes(k)) throw new AppError(`${k} cannot be changed through this API.`, 400, 'UNSUPPORTED_FIELD');
    throw new AppError(`Unknown field: ${k}`, 400, 'UNSUPPORTED_FIELD');
  }

  const patch = {};
  if (body.title !== undefined) {
    const title = clean(body.title, 200);
    if (title.length < 2) throw badRequest('title must be 2-200 characters', 'TITLE_REQUIRED');
    patch.title = title;
  }
  if (body.description !== undefined) patch.description = body.description === null ? '' : clean(body.description, MAX_DESCRIPTION);
  if (body.startsAt !== undefined) {
    if (body.startsAt === null) throw badRequest('startsAt cannot be cleared', 'STARTS_AT_INVALID');
    const at = new Date(body.startsAt);
    if (Number.isNaN(at.getTime())) throw badRequest('startsAt is not a date', 'STARTS_AT_INVALID');
    if (at.getTime() < Date.now() - 60000) throw badRequest('startsAt must not be in the past', 'STARTS_AT_IN_PAST');
    patch.startsAt = at.toISOString();
  }
  if (body.durationMin !== undefined) {
    const n = Number(body.durationMin);
    // The existing Meet update rule is 5-600 minutes; a larger value would be
    // silently clamped, so it is refused instead.
    if (!Number.isInteger(n) || n < 5 || n > 600) throw badRequest('durationMin must be a whole number 5-600 for an update', 'DURATION_INVALID');
    patch.durationMin = n;
  }
  if (body.timezone !== undefined) {
    const tz = clean(body.timezone, 64);
    if (!mt.zoneOk(tz)) throw badRequest('timezone is not a known IANA time zone', 'TIMEZONE_INVALID');
    patch.timezone = tz;
  }
  if (body.allowGuests !== undefined) {
    if (typeof body.allowGuests !== 'boolean') throw badRequest('allowGuests must be true or false', 'INVALID_MEETING_INPUT');
    patch.allowGuests = body.allowGuests;
  }
  if (body.waitingRoom !== undefined) {
    if (typeof body.waitingRoom !== 'boolean') throw badRequest('waitingRoom must be true or false', 'INVALID_MEETING_INPUT');
    patch.waitingRoom = body.waitingRoom;
  }
  if (body.expectedVersion !== undefined && (!Number.isInteger(Number(body.expectedVersion)) || Number(body.expectedVersion) < 1)) {
    throw badRequest('expectedVersion must be a whole number 1 or more', 'EXPECTED_VERSION_INVALID');
  }
  if (!Object.keys(patch).length) throw new AppError('Nothing to update.', 400, 'EMPTY_UPDATE');
  return patch;
}

async function update(service, ref, body, { ip = null } = {}) {
  const known = await loadActive(service, ref);
  if (!known) throw new AppError('Meeting not found.', 404, 'EXTERNAL_MEETING_NOT_FOUND');
  return withMeetingLock(`m:${known.link_id}`, () => updateLocked(service, ref, body, { ip }));
}

async function updateLocked(service, ref, body, { ip = null } = {}) {
  const link = await loadActive(service, ref);
  if (!link) throw new AppError('Meeting not found.', 404, 'EXTERNAL_MEETING_NOT_FOUND');

  const patch = buildPatch(body || {});
  const owner = await authorizeActing(service, link, body, 'meetings.edit');

  if (['ended', 'cancelled'].includes(link.status)) {
    throw new AppError('This meeting is over and cannot be changed.', 409, 'MEETING_NOT_UPDATABLE');
  }
  if (link.status === 'live' && patch.startsAt) {
    throw new AppError('The start time cannot change while the meeting is running.', 409, 'MEETING_LIVE_TIME_LOCKED');
  }

  if (body.expectedVersion !== undefined && Number(body.expectedVersion) !== Number(link.link_version)) {
    throw new AppError('The meeting changed since it was read. Read it again.', 409, 'MEETING_VERSION_CONFLICT');
  }

  const result = await callController(require('../controllers/meetController').update, {
    code: link.meeting_code || link.code,
    user: { userId: owner.principalId, workspaceId: owner.workspaceId, permissions: new Set() },
    body: { ...patch, sendInvites: false },
  });
  if (result.status >= 400) throw new AppError(result.body?.message || 'Update failed', result.status);

  await pool.query('UPDATE external_meeting_links SET version = version + 1 WHERE id = ?', [link.link_id]);
  const [[fresh]] = await pool.query('SELECT * FROM meetings WHERE id = ?', [link.id]);
  const freshLink = await loadLink(service, ref);

  await require('./externalMeetingEvents').recordSafe({
    meetingId: link.id, type: 'meeting.updated', status: fresh.status,
    marker: String(fresh.updated_at),
    payload: { fields: Object.keys(patch) },
  });

  await audit.record({
    workspaceId: owner.workspaceId, actorPrincipalId: owner.principalId, action: 'meeting.updated_external',
    targetType: 'meeting', targetId: link.id,
    detail: { sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId, externalMeetingRef: ref, fields: Object.keys(patch), credentialId: service.credentialId, ...delegationAudit(owner) }, ip,
  });

  return { meeting: shapeRow(freshLink, fresh), changed: Object.keys(patch) };
}

async function cancel(service, ref, body, { ip = null } = {}) {
  const known = await loadActive(service, ref);
  if (!known) throw new AppError('Meeting not found.', 404, 'EXTERNAL_MEETING_NOT_FOUND');
  return withMeetingLock(`m:${known.link_id}`, () => cancelLocked(service, ref, body, { ip }));
}

async function cancelLocked(service, ref, body, { ip = null } = {}) {
  const link = await loadActive(service, ref);
  if (!link) throw new AppError('Meeting not found.', 404, 'EXTERNAL_MEETING_NOT_FOUND');

  const owner = await authorizeActing(service, link, body, 'meetings.edit');

  if (link.status === 'cancelled') {
    const [[m]] = await pool.query('SELECT * FROM meetings WHERE id = ?', [link.id]);
    const currentLink = await loadLink(service, ref);
    return { meeting: shapeRow(currentLink, m), alreadyCancelled: true };
  }
  if (link.status === 'ended') {
    throw new AppError('An ended meeting cannot be cancelled.', 409, 'MEETING_NOT_CANCELLABLE');
  }

  const result = await callController(require('../controllers/meetController').cancel, {
    code: link.meeting_code || link.code,
    user: { userId: owner.principalId, workspaceId: owner.workspaceId, permissions: new Set() },
    body: {},
  });
  if (result.status >= 400) throw new AppError(result.body?.message || 'Cancel failed', result.status);

  await pool.query('UPDATE external_meeting_links SET version = version + 1 WHERE id = ?', [link.link_id]);
  const [[fresh]] = await pool.query('SELECT * FROM meetings WHERE id = ?', [link.id]);
  const freshLink = await loadLink(service, ref);

  await require('./externalMeetingEvents').recordSafe({
    meetingId: link.id, type: 'meeting.cancelled', status: fresh.status, marker: 'cancelled',
  });

  await audit.record({
    workspaceId: owner.workspaceId, actorPrincipalId: owner.principalId, action: 'meeting.cancelled_external',
    targetType: 'meeting', targetId: link.id,
    detail: { sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId, externalMeetingRef: ref, credentialId: service.credentialId, ...delegationAudit(owner) }, ip,
  });

  return { meeting: shapeRow(freshLink, fresh), alreadyCancelled: false };
}

// ── list / join-token / end (Phase 5.5, HRMS Meet) ──
//
// The list and join-token routes serve browser-facing integrations (HRMS)
// that must show a user only meetings they may attend or host, and hand the
// browser a short-lived LiveKit pass instead of a Connect session. Every
// check from create/get/update/cancel applies here too, plus a meeting-role
// check for joining. Nothing is created implicitly: no membership, invite,
// or meeting is made by list/join/end, and join-token mints a pass only.

function sanitizeDevice(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 16);
}

async function displayNameFor(principalId) {
  const [[u]] = await pool.query(
    "SELECT COALESCE(CONCAT(u.first_name, ' ', u.last_name), '') AS n FROM users u WHERE u.id = ?", [principalId]);
  if (u && String(u.n || '').trim()) return String(u.n).trim();
  const [[p]] = await pool.query('SELECT display_name FROM connect_principals WHERE id = ?', [principalId]);
  return p?.display_name || 'Participant';
}

// The meeting role of a principal, exactly as meetController.roleOf computes
// it for a signed-in caller (host row, invite row, or chat membership).
async function meetingRoleOf(meetingId, hostId, conversationId, principalId) {
  if (!principalId) return null;
  if (hostId === principalId) return 'host';
  const [[i]] = await pool.query('SELECT role FROM meeting_invites WHERE meeting_id = ? AND user_id = ?', [meetingId, principalId]);
  if (i) return i.role;
  if (conversationId) {
    const [[cm]] = await pool.query('SELECT 1 AS ok FROM chat_members WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL', [conversationId, principalId]);
    if (cm) return 'attendee';
  }
  return null;
}

// Resolve a verified, active source user for a plain read/join (no Connect
// permission needed: attending is governed by the meeting role below).
async function resolveAttendee(service, sourceUserId) {
  const user = await serviceIdentity.resolveSourceUser({
    sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId, sourceUserId,
  });
  if (!user || user.status === 'unmapped') throw new AppError('That source user is not mapped to a Connect account.', 403, 'SOURCE_USER_UNMAPPED');
  if (user.status !== 'verified') throw new AppError('That source user mapping is not verified.', 403, 'SOURCE_USER_UNVERIFIED');
  if (user.principalStatus !== 'active') throw new AppError('That Connect account is not active.', 403, 'PRINCIPAL_INACTIVE');
  if (!user.membership || user.membership.status !== 'active') throw new AppError('That Connect account is not an active member of the workspace.', 403, 'MEMBERSHIP_REQUIRED');
  return user;
}

async function list(service, { sourceUserId = '', status = null } = {}) {
  const uid = clean(sourceUserId, 191);
  if (!uid) throw new AppError('sourceUserId is required.', 400, 'SOURCE_USER_REQUIRED');
  const user = await resolveAttendee(service, uid);

  const wanted = status ? contractStatus(String(status)) : null;
  const [rows] = await pool.query(
    `SELECT l.*, m.id AS m_id, m.code AS meeting_code, m.title, m.description, m.status AS meeting_status,
            m.kind, m.starts_at, m.duration_min, m.timezone, m.allow_guests, m.waiting_room,
            m.updated_at AS meeting_updated_at, m.host_id, m.conversation_id,
            (m.host_id = ?) AS is_host,
            (SELECT role FROM meeting_invites WHERE meeting_id = m.id AND user_id = ?) AS invite_role
       FROM external_meeting_links l
       INNER JOIN meetings m ON m.id = l.meeting_id
      WHERE l.source_system = ? AND l.source_tenant_id = ? AND l.status = 'active'
        AND (m.host_id = ?
             OR EXISTS (SELECT 1 FROM meeting_invites i WHERE i.meeting_id = m.id AND i.user_id = ?)
             OR (m.conversation_id IS NOT NULL AND EXISTS (SELECT 1 FROM chat_members cm WHERE cm.conversation_id = m.conversation_id AND cm.user_id = ? AND cm.left_at IS NULL)))
      ORDER BY COALESCE(m.starts_at, m.created_at) DESC
      LIMIT 200`,
    [user.principalId, user.principalId, service.sourceSystem, service.sourceTenantId,
     user.principalId, user.principalId, user.principalId],
  );

  const meetings = rows
    .filter((r) => !wanted || contractStatus(r.meeting_status) === wanted)
    .map((r) => ({
      ...shapeRow(
        { ...r, version: r.version, link_version: r.version },
        { ...r, id: r.m_id, code: r.meeting_code, status: r.meeting_status, starts_at: r.starts_at,
          duration_min: r.duration_min, timezone: r.timezone, allow_guests: r.allow_guests,
          waiting_room: r.waiting_room, updated_at: r.meeting_updated_at, workspace_id: r.workspace_id },
      ),
      myRole: r.is_host ? 'host' : (r.invite_role || 'attendee'),
    }));
  return { meetings, total: meetings.length };
}

async function joinToken(service, ref, body = {}, { ip = null } = {}) {
  const link = await loadActive(service, String(ref || ''));
  if (!link) throw new AppError('Meeting not found.', 404, 'EXTERNAL_MEETING_NOT_FOUND');

  const sourceUserId = clean(body?.sourceUserId ?? body?.source_user_id, 191);
  if (!sourceUserId) throw new AppError('sourceUserId is required.', 400, 'SOURCE_USER_REQUIRED');
  const user = await resolveAttendee(service, sourceUserId);

  const [[m]] = await pool.query('SELECT id, code, title, status, host_id, conversation_id, workspace_id FROM meetings WHERE id = ?', [link.id]);
  if (!m) throw new AppError('Meeting not found.', 404, 'EXTERNAL_MEETING_NOT_FOUND');

  const role = await meetingRoleOf(m.id, m.host_id, m.conversation_id, user.principalId);
  if (!role) throw new AppError('You are not invited to this meeting.', 403, 'MEETING_NOT_INVITED');

  const lk = require('./livekit');
  if (!lk.configured()) throw new AppError('Meetings are not set up on this Connect server.', 503, 'MEETINGS_NOT_CONFIGURED');

  // Mirror the signed-in join rules (meetController.join / checkOpen):
  // cancelled is closed to everyone; an ended meeting reopens only for host.
  if (m.status === 'cancelled') throw new AppError('This meeting was cancelled.', 410, 'MEETING_CANCELLED');
  if (m.status === 'ended') {
    if (role !== 'host' && role !== 'cohost') throw new AppError('This meeting has ended.', 410, 'MEETING_ENDED');
    await pool.query("UPDATE meetings SET status = 'live', ended_at = NULL WHERE id = ? AND status = 'ended'", [m.id]);
    m.status = 'live';
  }

  const device = sanitizeDevice(body?.device) || crypto.randomBytes(4).toString('hex');
  const name = await displayNameFor(user.principalId);
  const { roomFor } = require('../config/workspace');
  const token = await lk.token({
    room: roomFor(m.workspace_id, m.id),
    identity: `${user.principalId}~${device}`,
    name, role, ttl: '2h',
  });

  await audit.record({
    workspaceId: m.workspace_id, actorPrincipalId: user.principalId, action: 'meeting.join_token_issued_external',
    targetType: 'meeting', targetId: m.id,
    detail: { sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId, externalMeetingRef: String(ref), credentialId: service.credentialId, role }, ip,
  });

  return {
    token, url: lk.url(), role,
    meeting: { id: m.id, code: m.code, title: m.title, status: m.status },
    expiresInSeconds: 2 * 60 * 60,
  };
}

async function endMeeting(service, ref, body = {}, { ip = null } = {}) {
  const known = await loadActive(service, String(ref || ''));
  if (!known) throw new AppError('Meeting not found.', 404, 'EXTERNAL_MEETING_NOT_FOUND');
  return withMeetingLock(`m:${known.link_id}`, async () => {
    const link = await loadActive(service, String(ref));
    if (!link) throw new AppError('Meeting not found.', 404, 'EXTERNAL_MEETING_NOT_FOUND');

    const owner = await authorizeOwner(service, link, body, 'meetings.edit');

    // loadActive exposes the MEETING status as `status` (link state is
    // `link_status`, already filtered to 'active' by the query).
    if (link.status === 'ended') {
      const [[m]] = await pool.query('SELECT * FROM meetings WHERE id = ?', [link.id]);
      const currentLink = await loadLink(service, String(ref));
      return { meeting: shapeRow(currentLink, m), alreadyEnded: true };
    }
    if (link.status === 'cancelled') {
      throw new AppError('A cancelled meeting cannot be ended.', 409, 'MEETING_NOT_ENDABLE');
    }

    const who = await access.getAccess(owner.principalId);
    const result = await callController(require('../controllers/meetController').endMeeting, {
      code: link.meeting_code || link.code,
      user: { userId: owner.principalId, workspaceId: owner.workspaceId, permissions: who ? who.permissions : new Set() },
      body: {},
    });
    if (result.status >= 400) throw new AppError(result.body?.message || 'End meeting failed', result.status);

    await pool.query('UPDATE external_meeting_links SET version = version + 1 WHERE id = ?', [link.link_id]);
    const [[fresh]] = await pool.query('SELECT * FROM meetings WHERE id = ?', [link.id]);
    const freshLink = await loadLink(service, String(ref));

    await require('./externalMeetingEvents').recordSafe({
      meetingId: link.id, type: 'meeting.ended', status: fresh.status, marker: 'ended',
    });

    await audit.record({
      workspaceId: owner.workspaceId, actorPrincipalId: owner.principalId, action: 'meeting.ended_external',
      targetType: 'meeting', targetId: link.id,
      detail: { sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId, externalMeetingRef: String(ref), credentialId: service.credentialId }, ip,
    });

    return { meeting: shapeRow(freshLink, fresh), alreadyEnded: false };
  });
}

module.exports = { create, get, update, cancel, list, joinToken, endMeeting, normalizeInput, fingerprint, contractStatus, REF_RE, loadActive, authorizeOwner, authorizeActing, resolveEligibleActor, callController };
