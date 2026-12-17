// ─────────────────────────────────────────────────────────────
// src/services/externalInvitationService.js  —  participant invitations (Phase 5.3)
// ─────────────────────────────────────────────────────────────
// Invitations for an externally linked meeting reuse the row Connect already
// uses: `meeting_invites`. There is no second invitation system and no second
// guest flow. A guest invitation is exactly the personal guest link that the
// Connect UI already creates (a 43-character `guest_token`); the source system
// sends that link to its own customer.
//
// Not done here, on purpose:
//   • no email is sent (the existing mailer is not used by this API)
//   • no notification is pushed to Connect's bell
//   • no LiveKit token is issued
//   • no principal, identity, membership or workspace is created
//   • no knock or waiting-room rule is bypassed
//
// Idempotency: `external_meeting_invitations` has UNIQUE (link_id,
// external_invitation_ref). The same body returns the same invitation; a
// different body for the same reference is a 409, never an overwrite.
// ─────────────────────────────────────────────────────────────

const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const audit = require('./auditService');
const access = require('./accessService');
const serviceIdentity = require('./serviceIdentity');
const { fromDb } = require('./fsTime');

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/;
const clean = (v, max) => String(v ?? '').trim().slice(0, max);
// The same shape `secretToken()` makes in meetController: 32 random bytes,
// base64url, 43 characters, which is what meeting_invites.guest_token holds.
const guestToken = () => crypto.randomBytes(32).toString('base64url');
const hash = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');

async function loadLink(service, ref) {
  const [[row]] = await pool.query(
    `SELECT l.*, m.id AS meeting_id, m.code, m.title, m.status AS meeting_status, m.workspace_id
       FROM external_meeting_links l
       JOIN meetings m ON m.id = l.meeting_id
      WHERE l.source_system = ? AND l.source_tenant_id = ? AND l.external_meeting_ref = ?
        AND l.status = 'active'`,
    [service.sourceSystem, service.sourceTenantId, ref],
  );
  return row || null;
}

/**
 * The inviter must be a mapped source user who is host or co-host of this
 * meeting, still active, still a member, and allowed to invite participants.
 *
 * CRM delegation (Phase 5.4-A): a mapped CRM actor who is NOT host/co-host may
 * invite/revoke on a CRM-originated meeting when the request names the
 * creator in sourceUserId and the actor in onBehalfOfSourceUserId. The
 * creator's host rule is still proven, the actor needs the invite permission,
 * and both identities are audited. HRMS gets no delegation.
 */
async function authorizeInviter(service, link, body) {
  const sourceUserId = clean(body?.sourceUserId, 191);
  if (!sourceUserId) throw new AppError('sourceUserId is required.', 400, 'SOURCE_USER_REQUIRED');
  const actorId = clean(body?.onBehalfOfSourceUserId ?? body?.on_behalf_of_source_user_id, 191);

  const user = await serviceIdentity.resolveSourceUser({
    sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId, sourceUserId,
  });
  if (!user || user.status === 'unmapped') throw new AppError('That source user is not mapped to a Connect account.', 403, 'SOURCE_USER_UNMAPPED');
  if (user.status !== 'verified') throw new AppError('That source user mapping is not verified.', 403, 'SOURCE_USER_UNVERIFIED');
  if (user.principalStatus !== 'active') throw new AppError('That Connect account is not active.', 403, 'PRINCIPAL_INACTIVE');
  if (!user.membership || user.membership.status !== 'active') throw new AppError('That Connect account is not an active member of the workspace.', 403, 'MEMBERSHIP_REQUIRED');

  const [[invite]] = await pool.query(
    "SELECT role FROM meeting_invites WHERE meeting_id = ? AND user_id = ? AND role IN ('host','cohost')",
    [link.meeting_id, user.principalId],
  );
  if (!invite) throw new AppError('That Connect account is not a host of this meeting.', 403, 'MEETING_NOT_OWNED');

  const who = await access.getAccess(user.principalId);
  if (!who || who.isActive === false) throw new AppError('That Connect account is not active.', 403, 'PRINCIPAL_INACTIVE');
  if (!who.fullAccess && !who.permissions.has('meetings.notify')) {
    throw new AppError('That Connect role may not invite participants.', 403, 'MEETING_ACTION_NOT_ALLOWED');
  }
  if (!actorId || actorId === sourceUserId) {
    return { sourceUserId, principalId: user.principalId, workspaceId: link.workspace_id, delegated: false, actorSourceUserId: null, actorPrincipalId: null };
  }
  // Delegated path: creator (sourceUserId) stays the proven host above; the
  // actor must be an eligible mapped CRM principal with invite permission.
  if (service.sourceSystem !== 'CRM' || link.source_system !== 'CRM') {
    throw new AppError('CRM delegation is not available for this meeting.', 403, 'DELEGATION_NOT_ALLOWED');
  }
  if (link.source_tenant_id !== service.sourceTenantId) {
    throw new AppError('CRM delegation is not available for this meeting.', 403, 'DELEGATION_NOT_ALLOWED');
  }
  if (sourceUserId !== link.created_by_source_user_id) {
    throw new AppError('That source user did not create this meeting.', 403, 'MEETING_NOT_OWNED');
  }
  const actor = await serviceIdentity.resolveSourceUser({
    sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId, sourceUserId: actorId,
  });
  if (!actor || actor.status === 'unmapped') throw new AppError('That source user is not mapped to a Connect account.', 403, 'SOURCE_USER_UNMAPPED');
  if (actor.status !== 'verified') throw new AppError('That source user mapping is not verified.', 403, 'SOURCE_USER_UNVERIFIED');
  if (actor.principalStatus !== 'active') throw new AppError('That Connect account is not active.', 403, 'PRINCIPAL_INACTIVE');
  if (!actor.membership || actor.membership.status !== 'active') throw new AppError('That Connect account is not an active member of the workspace.', 403, 'MEMBERSHIP_REQUIRED');
  const actorWho = await access.getAccess(actor.principalId);
  if (!actorWho || actorWho.isActive === false) throw new AppError('That Connect account is not active.', 403, 'PRINCIPAL_INACTIVE');
  if (!actorWho.fullAccess && !actorWho.permissions.has('meetings.notify')) {
    throw new AppError('That Connect role may not invite participants.', 403, 'MEETING_ACTION_NOT_ALLOWED');
  }
  return {
    sourceUserId, principalId: user.principalId, workspaceId: link.workspace_id,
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

function parseInvitation(body = {}, link) {
  const externalInvitationRef = clean(body.externalInvitationRef, 191);
  if (!externalInvitationRef) throw new AppError('externalInvitationRef is required.', 400, 'INVITATION_REFERENCE_REQUIRED');
  if (!REF_RE.test(externalInvitationRef)) throw new AppError('externalInvitationRef may use letters, digits, dot, colon, underscore and hyphen.', 400, 'INVITATION_REFERENCE_INVALID');

  const participantType = String(body.participantType || '').toLowerCase();
  if (!['internal', 'guest'].includes(participantType)) {
    throw new AppError('participantType must be internal or guest.', 400, 'PARTICIPANT_TYPE_INVALID');
  }

  if (participantType === 'internal') {
    const participantSourceUserId = clean(body.participantSourceUserId, 191);
    if (!participantSourceUserId) throw new AppError('participantSourceUserId is required for an internal participant.', 400, 'PARTICIPANT_USER_REQUIRED');
    return { externalInvitationRef, participantType, participantSourceUserId, email: null, name: null };
  }

  const email = clean(body.email, 255).toLowerCase();
  if (!EMAIL.test(email)) throw new AppError('A valid email is required for a guest participant.', 400, 'GUEST_EMAIL_INVALID');
  return { externalInvitationRef, participantType, participantSourceUserId: null, email, name: clean(body.name, 150) || null, linkRef: link.external_meeting_ref };
}

const shape = (row, meeting, extra = {}) => ({
  externalInvitationRef: row.external_invitation_ref,
  participantKind: row.participant_kind,
  connectInvitationId: row.invite_id,
  status: row.status,
  externalMeetingRef: meeting.external_meeting_ref,
  connectMeetingId: meeting.meeting_id,
  createdAt: fromDb(row.created_at),
  ...extra,
});

async function loadMapping(link, ref) {
  const [[row]] = await pool.query(
    'SELECT * FROM external_meeting_invitations WHERE link_id = ? AND external_invitation_ref = ?',
    [link.id, ref],
  );
  return row || null;
}

async function invite(service, ref, body, { ip = null } = {}) {
  const link = await loadLink(service, ref);
  if (!link) throw new AppError('Meeting not found.', 404, 'EXTERNAL_MEETING_NOT_FOUND');
  if (['ended', 'cancelled'].includes(link.meeting_status)) {
    throw new AppError('This meeting is over.', 409, 'MEETING_NOT_INVITABLE');
  }

  const input = parseInvitation(body || {}, link);
  const inviter = await authorizeInviter(service, link, body);

  const print = hash({
    externalInvitationRef: input.externalInvitationRef,
    participantType: input.participantType,
    participantSourceUserId: input.participantSourceUserId,
    email: input.email,
    name: input.name,
  });

  const existing = await loadMapping(link, input.externalInvitationRef);
  if (existing) {
    if (existing.request_fingerprint !== print) {
      throw new AppError('That invitation reference is already used for a different request.', 409, 'INVITATION_REFERENCE_CONFLICT');
    }
    if (existing.status === 'revoked') {
      throw new AppError('That invitation was revoked. Use a new reference.', 409, 'INVITATION_REVOKED');
    }
    // A retry gives the guest the same link back; nothing is regenerated.
    if (existing.participant_kind === 'guest') {
      const [[row]] = await pool.query('SELECT guest_token FROM meeting_invites WHERE id = ?', [existing.invite_id]);
      if (row?.guest_token) {
        return {
          invitation: shape(existing, link, {
            joinUrl: require('../controllers/meetController').linkOf({ code: link.code }, row.guest_token),
          }),
          replayed: true,
        };
      }
    }
    return { invitation: shape(existing, link), replayed: true };
  }

  let inviteId;
  let joinUrl = null;

  if (input.participantType === 'internal') {
    const user = await serviceIdentity.resolveSourceUser({
      sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId, sourceUserId: input.participantSourceUserId,
    });
    if (!user || user.status === 'unmapped') throw new AppError('That source user is not mapped to a Connect account.', 403, 'SOURCE_USER_UNMAPPED');
    if (user.status !== 'verified') throw new AppError('That source user mapping is not verified.', 403, 'SOURCE_USER_UNVERIFIED');
    if (user.principalStatus !== 'active') throw new AppError('That Connect account is not active.', 403, 'PRINCIPAL_INACTIVE');
    if (!user.membership || user.membership.status !== 'active') throw new AppError('That Connect account is not an active member of the workspace.', 403, 'MEMBERSHIP_REQUIRED');
    if (user.principalId === inviter.principalId) throw new AppError('The inviter is already in the meeting.', 400, 'PARTICIPANT_IS_INVITER');

    await pool.query(
      "INSERT IGNORE INTO meeting_invites (id, meeting_id, user_id, role, response) VALUES (?, ?, ?, 'attendee', 'none')",
      [uuidv4(), link.meeting_id, user.principalId],
    );
    const [[row]] = await pool.query('SELECT id FROM meeting_invites WHERE meeting_id = ? AND user_id = ?', [link.meeting_id, user.principalId]);
    inviteId = row.id;
  } else {
    // The same personal guest link the Connect UI creates: one row per email.
    const [[byEmail]] = await pool.query(
      'SELECT id, guest_token FROM meeting_invites WHERE meeting_id = ? AND email = ? AND user_id IS NULL',
      [link.meeting_id, input.email],
    );
    let token = byEmail?.guest_token;
    if (byEmail) {
      inviteId = byEmail.id;
      if (!token) {
        token = guestToken();
        await pool.query("UPDATE meeting_invites SET guest_token = ?, response = 'none' WHERE id = ?", [token, inviteId]);
      }
    } else {
      const id = uuidv4();
      token = guestToken();
      await pool.query(
        "INSERT INTO meeting_invites (id, meeting_id, email, name, role, guest_token) VALUES (?, ?, ?, ?, 'attendee', ?)",
        [id, link.meeting_id, input.email, input.name, token],
      );
      inviteId = id;
    }
    joinUrl = require('../controllers/meetController').linkOf({ code: link.code }, token);
  }

  const id = uuidv4();
  try {
    await pool.execute(
      `INSERT INTO external_meeting_invitations
         (id, link_id, external_invitation_ref, participant_kind, source_user_id, email, invite_id,
          request_fingerprint, status, created_by_source_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      [id, link.id, input.externalInvitationRef, input.participantType, input.participantSourceUserId,
        input.email, inviteId, print, inviter.sourceUserId],
    );
  } catch (e) {
    if (e.code !== 'ER_DUP_ENTRY') throw e;
    const row = await loadMapping(link, input.externalInvitationRef);
    if (row && row.request_fingerprint === print) return { invitation: shape(row, link, { joinUrl }), replayed: true };
    throw new AppError('That invitation reference is already used for a different request.', 409, 'INVITATION_REFERENCE_CONFLICT');
  }

  const row = await loadMapping(link, input.externalInvitationRef);
  await audit.record({
    workspaceId: link.workspace_id, actorPrincipalId: inviter.principalId, action: 'meeting.invitation_external',
    targetType: 'meeting', targetId: link.meeting_id,
    detail: {
      sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId, externalMeetingRef: ref,
      externalInvitationRef: input.externalInvitationRef, participantKind: input.participantType, credentialId: service.credentialId,
      ...delegationAudit(inviter),
    },
    ip,
  });

  return { invitation: shape(row, link, { joinUrl }), replayed: false };
}

async function revoke(service, ref, invitationRef, body, { ip = null } = {}) {
  const link = await loadLink(service, ref);
  if (!link) throw new AppError('Meeting not found.', 404, 'EXTERNAL_MEETING_NOT_FOUND');

  const inviter = await authorizeInviter(service, link, body);
  const mapping = await loadMapping(link, String(invitationRef || ''));
  if (!mapping) throw new AppError('Invitation not found.', 404, 'INVITATION_NOT_FOUND');

  if (mapping.status === 'revoked') {
    return { invitation: shape(mapping, link), revoked: false, alreadyRevoked: true };
  }

  if (mapping.participant_kind === 'internal') {
    await pool.query('DELETE FROM meeting_invites WHERE id = ?', [mapping.invite_id]);
  } else {
    // Their link and any email code stop working; the invited row stays for history.
    await pool.query("UPDATE meeting_invites SET guest_token = NULL, response = 'no' WHERE id = ?", [mapping.invite_id]);
  }
  await pool.query(
    "UPDATE external_meeting_invitations SET status = 'revoked', revoked_at = NOW() WHERE id = ?",
    [mapping.id],
  );

  const fresh = await loadMapping(link, mapping.external_invitation_ref);
  await audit.record({
    workspaceId: link.workspace_id, actorPrincipalId: inviter.principalId, action: 'meeting.invitation_revoked_external',
    targetType: 'meeting', targetId: link.meeting_id,
    detail: {
      sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId, externalMeetingRef: ref,
      externalInvitationRef: mapping.external_invitation_ref, participantKind: mapping.participant_kind, credentialId: service.credentialId,
      ...delegationAudit(inviter),
    },
    ip,
  });

  return { invitation: shape(fresh, link), revoked: true, alreadyRevoked: false };
}

module.exports = { invite, revoke, REF_RE, authorizeInviter };
