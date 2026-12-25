// ─────────────────────────────────────────────────────────────
// src/services/remoteSessionService.js  —  HRMS Remote Desk (Phase 5.6)
// ─────────────────────────────────────────────────────────────
// Connect is the execution backend; HRMS is the authorization authority for
// HRMS users. This service is the server-side security boundary:
//
//   * A remote session is a row in remote_sessions bound to exactly one
//     requester, one employee, one device label, one workspace/tenant, one
//     access level at a time, and one existing Connect meeting (its LiveKit
//     room). Nothing is created implicitly: both people must already have a
//     verified source mapping and an active workspace membership.
//   * Viewing and controlling are separate grants. `view_status` becomes
//     ACTIVE only after an explicit employee view-consent decision.
//     `control_status` becomes ACTIVE only after a SECOND, explicit employee
//     control-consent decision for the same session. A view grant never sets
//     a control grant, and no token issued for viewing can publish data.
//   * Consent decisions arrive either (a) as a short-lived RS256 assertion
//     signed by the HRMS backend for the logged-in employee (aud
//     connect-remote, replay-protected, bound to session/access/device), or
//     (b) from an authenticated Connect principal session (native Connect
//     consent). Both land in applyDecision(), which validates the binding
//     server-side again before any state moves.
//   * Expiry is applied lazily on every read/write (sweepRow) using SQL NOW()
//     comparisons, so an expired grant can never authorize a token or input
//     even if nobody polls.
//   * Withdrawal, device disconnect, emergency termination and ending all
//     revoke the control grant in the database FIRST, then best-effort kick
//     the controller out of the LiveKit room and close the room. Because
//     tokens are only minted from valid states, a kicked controller cannot
//     re-enter or regain input by reconnecting.
//
// LiveKit data packets are peer-to-peer through the SFU, so the server
// cannot inspect each packet. Enforcement is therefore: restricted token
// grants (view passes cannot publish data at all), the authorizeInput check
// below (REST + Socket.IO, consulted before input is applied), and room
// removal + state revocation on any terminal/withdrawn transition.
// ─────────────────────────────────────────────────────────────

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const audit = require('./auditService');
const serviceIdentity = require('./serviceIdentity');
const handoffKeys = require('./handoffKeys');
const lk = require('./livekit');
const { roomFor } = require('../config/workspace');

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/;
const DEVICE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const CONSENT_ASSERTION_ISSUER = 'sellspark-hrms-integration';
const CONSENT_ASSERTION_AUDIENCE = 'connect-remote';
const CONSENT_ASSERTION_MAX_SECONDS = 300;
const CLOCK_SKEW_SECONDS = 60;
const VIEW_CONSENT_MINUTES = 10;
const CONTROL_CONSENT_MINUTES = 10;
const SESSION_MINUTES = 4 * 60;
const TOKEN_TTL = '1h';

const TERMINAL = ['REJECTED', 'CONSENT_WITHDRAWN', 'ENDED', 'EXPIRED', 'TERMINATED', 'FAILED'];
const isTerminal = (status) => TERMINAL.includes(status);

const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const badRequest = (message, code = 'INVALID_REMOTE_INPUT') => new AppError(message, 400, code);
const denied = (message, code = 'REMOTE_ACCESS_DENIED') => new AppError(message, 403, code);
const notFound = () => new AppError('Remote session not found.', 404, 'REMOTE_SESSION_NOT_FOUND');
const conflict = (message, code = 'REMOTE_SESSION_CONFLICT') => new AppError(message, 409, code);

function notifyState(row) {
  try {
    require('./chatRealtime').emitToUsers(
      [row.requester_principal_id, row.employee_principal_id],
      'remote:session-changed',
      { sessionRef: row.external_remote_ref, status: row.status, viewStatus: row.view_status, controlStatus: row.control_status },
      row.workspace_id,
    ).catch(() => {});
  } catch { /* realtime is best-effort; state is read from the database */ }
}

async function recordEvent(row, { action, eventType, actorPrincipalId = null, actorKind = 'service', outcome = 'success', detail = {}, ip = null }) {
  await pool.execute(
    `INSERT INTO remote_session_events
       (id, session_id, workspace_id, source_system, source_tenant_id, actor_principal_id, actor_kind, event_type, outcome, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [uuidv4(), row.id, row.workspace_id, row.source_system, row.source_tenant_id,
      actorPrincipalId, actorKind, eventType, outcome, JSON.stringify(detail)],
  );
  await audit.record({
    workspaceId: row.workspace_id, actorPrincipalId, action,
    targetType: 'remote_session', targetId: row.id, outcome,
    detail: {
      externalRemoteRef: row.external_remote_ref, sourceSystem: row.source_system,
      sourceTenantId: row.source_tenant_id, deviceId: row.device_id,
      requesterPrincipalId: row.requester_principal_id, employeePrincipalId: row.employee_principal_id,
      requesterSourceUserId: row.requester_source_user_id, employeeSourceUserId: row.employee_source_user_id,
      status: row.status, viewStatus: row.view_status, controlStatus: row.control_status, ...detail,
    }, ip,
  });
}

async function displayNameFor(principalId) {
  const [[u]] = await pool.query(
    "SELECT COALESCE(CONCAT(u.first_name, ' ', u.last_name), '') AS n FROM users u WHERE u.id = ?", [principalId]);
  if (u && String(u.n || '').trim()) return String(u.n).trim();
  const [[p]] = await pool.query('SELECT display_name FROM connect_principals WHERE id = ?', [principalId]);
  return p?.display_name || 'Participant';
}

async function emailFor(principalId) {
  const [[u]] = await pool.query('SELECT email FROM users WHERE id = ?', [principalId]);
  if (u && u.email) return String(u.email).trim();
  const [[p]] = await pool.query('SELECT email FROM connect_principals WHERE id = ?', [principalId]);
  return p?.email ? String(p.email).trim() : '';
}

function shape(row) {
  return {
    externalRemoteRef: row.external_remote_ref,
    sourceSystem: row.source_system,
    sourceTenantId: row.source_tenant_id,
    workspaceId: row.workspace_id,
    connectMeetingId: row.meeting_id || null,
    requesterSourceUserId: row.requester_source_user_id,
    requesterPrincipalId: row.requester_principal_id,
    employeeSourceUserId: row.employee_source_user_id,
    employeePrincipalId: row.employee_principal_id,
    deviceId: row.device_id,
    status: row.status,
    viewStatus: row.view_status,
    controlStatus: row.control_status,
    requestedAccess: row.requested_access,
    viewActive: row.view_status === 'ACTIVE' && !isTerminal(row.status),
    controlActive: row.control_status === 'ACTIVE' && row.status === 'CONTROL_ACTIVE',
    consentExpiresAt: row.consent_expires_at ? new Date(row.consent_expires_at).toISOString() : null,
    controlConsentExpiresAt: row.control_consent_expires_at ? new Date(row.control_consent_expires_at).toISOString() : null,
    sessionExpiresAt: row.session_expires_at ? new Date(row.session_expires_at).toISOString() : null,
    viewGrantedAt: row.view_granted_at ? new Date(row.view_granted_at).toISOString() : null,
    controlGrantedAt: row.control_granted_at ? new Date(row.control_granted_at).toISOString() : null,
    endedAt: row.ended_at ? new Date(row.ended_at).toISOString() : null,
    endReason: row.end_reason || null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

async function loadRow(service, ref) {
  const [[row]] = await pool.query(
    `SELECT * FROM remote_sessions
      WHERE source_system = ? AND source_tenant_id = ? AND external_remote_ref = ?`,
    [service.sourceSystem, service.sourceTenantId, String(ref || '')],
  );
  return row || null;
}

async function endRoomSafe(row) {
  if (!row.meeting_id || !lk.configured()) return;
  await lk.endRoom(roomFor(row.workspace_id, row.meeting_id)).catch(() => {});
}

async function kickPrincipalSafe(row, principalId) {
  if (!row.meeting_id || !lk.configured() || !principalId) return;
  const room = roomFor(row.workspace_id, row.meeting_id);
  for (const identity of await lk.identitiesFor(room, [principalId]).catch(() => [])) {
    await lk.kick(room, identity).catch(() => {});
  }
}

// Lazy expiry. All comparisons happen in SQL against NOW(), the same clock
// that stamped the deadline rows, so timezone handling cannot resurrect a
// grant. Returns the fresh row.
async function sweepRow(row) {
  if (!row || isTerminal(row.status)) return row;

  // Whole-session deadline first: anything overdue ends everywhere.
  let [res] = await pool.query(
    `UPDATE remote_sessions
        SET status = 'EXPIRED', view_status = 'ENDED', control_status = 'ENDED',
            ended_at = NOW(), end_reason = 'session_expired', control_grant_id = NULL
      WHERE id = ? AND session_expires_at IS NOT NULL AND session_expires_at < NOW()
        AND status NOT IN ('REJECTED','CONSENT_WITHDRAWN','ENDED','EXPIRED','TERMINATED','FAILED')`,
    [row.id],
  );
  if (res.affectedRows) {
    const [[fresh]] = await pool.query('SELECT * FROM remote_sessions WHERE id = ?', [row.id]);
    await recordEvent(fresh, { action: 'remote.session_expired', eventType: 'session_expired', detail: { reason: 'session_expired' } });
    await endRoomSafe(fresh);
    notifyState(fresh);
    return fresh;
  }

  // Unanswered view consent.
  [res] = await pool.query(
    `UPDATE remote_sessions
        SET status = 'EXPIRED', view_status = 'ENDED', ended_at = NOW(), end_reason = 'view_consent_expired'
      WHERE id = ? AND status = 'PENDING_EMPLOYEE_CONSENT' AND view_status = 'PENDING'
        AND consent_expires_at IS NOT NULL AND consent_expires_at < NOW()`,
    [row.id],
  );
  if (res.affectedRows) {
    const [[fresh]] = await pool.query('SELECT * FROM remote_sessions WHERE id = ?', [row.id]);
    await recordEvent(fresh, { action: 'remote.view_consent_expired', eventType: 'view_consent_expired', detail: { reason: 'view_consent_expired' } });
    await endRoomSafe(fresh);
    notifyState(fresh);
    return fresh;
  }

  // Unanswered control consent: the session falls back to view-only and
  // control can be requested again (fresh consent), never silently granted.
  [res] = await pool.query(
    `UPDATE remote_sessions
        SET status = 'VIEW_ACTIVE', control_status = 'NONE', control_consent_expires_at = NULL
      WHERE id = ? AND status = 'CONTROL_PENDING' AND control_status = 'PENDING'
        AND control_consent_expires_at IS NOT NULL AND control_consent_expires_at < NOW()`,
    [row.id],
  );
  if (res.affectedRows) {
    const [[fresh]] = await pool.query('SELECT * FROM remote_sessions WHERE id = ?', [row.id]);
    await recordEvent(fresh, { action: 'remote.control_consent_expired', eventType: 'control_consent_expired', detail: { reason: 'control_consent_expired' } });
    notifyState(fresh);
    return fresh;
  }

  // An active control grant whose own deadline passed loses control only.
  [res] = await pool.query(
    `UPDATE remote_sessions
        SET status = 'VIEW_ACTIVE', control_status = 'ENDED',
            control_consent_expires_at = NULL, control_grant_id = NULL
      WHERE id = ? AND status = 'CONTROL_ACTIVE' AND control_status = 'ACTIVE'
        AND control_consent_expires_at IS NOT NULL AND control_consent_expires_at < NOW()
        AND (session_expires_at IS NULL OR session_expires_at >= NOW())`,
    [row.id],
  );
  if (res.affectedRows) {
    const [[fresh]] = await pool.query('SELECT * FROM remote_sessions WHERE id = ?', [row.id]);
    await recordEvent(fresh, { action: 'remote.control_expired', eventType: 'control_expired', detail: { reason: 'control_expired' } });
    await kickPrincipalSafe(fresh, fresh.requester_principal_id);
    notifyState(fresh);
    return fresh;
  }

  return row;
}

async function loadSwept(service, ref) {
  const row = await loadRow(service, ref);
  if (!row) throw notFound();
  return sweepRow(row);
}

async function sweepTenant(service) {
  const [rows] = await pool.query(
    `SELECT id FROM remote_sessions
      WHERE source_system = ? AND source_tenant_id = ?
        AND status NOT IN ('REJECTED','CONSENT_WITHDRAWN','ENDED','EXPIRED','TERMINATED','FAILED')
        AND ((consent_expires_at IS NOT NULL AND consent_expires_at < NOW())
          OR (control_consent_expires_at IS NOT NULL AND control_consent_expires_at < NOW())
          OR (session_expires_at IS NOT NULL AND session_expires_at < NOW())) LIMIT 200`,
    [service.sourceSystem, service.sourceTenantId],
  );
  for (const r of rows) {
    const [[row]] = await pool.query('SELECT * FROM remote_sessions WHERE id = ?', [r.id]);
    if (row) await sweepRow(row);
  }
}

// Resolve one verified, active source user (requester or employee). This is
// deliberately the same fail-closed resolution the meeting API uses: an
// unmapped, unverified, inactive or non-member user is a refusal, and no
// mapping is ever created here.
async function resolveParty(service, sourceUserId) {
  const user = await serviceIdentity.resolveSourceUser({
    sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId, sourceUserId,
  });
  if (!user || user.status === 'unmapped') throw denied('That source user is not mapped to a Connect account.', 'SOURCE_USER_UNMAPPED');
  if (user.status !== 'verified') throw denied('That source user mapping is not verified.', 'SOURCE_USER_UNVERIFIED');
  if (user.principalStatus !== 'active') throw denied('That Connect account is not active.', 'PRINCIPAL_INACTIVE');
  if (!user.membership || user.membership.status !== 'active') throw denied('That Connect account is not an active member of the workspace.', 'MEMBERSHIP_REQUIRED');
  return user;
}

async function tenantWorkspace(service) {
  const tenant = await serviceIdentity.tenantContext({
    sourceSystem: service.sourceSystem, sourceTenantId: service.sourceTenantId,
  });
  if (!tenant || !tenant.workspace) throw conflict('That source tenant is not mapped to a Connect workspace.', 'TENANT_NOT_MAPPED');
  if (tenant.workspace.status !== 'active') throw conflict('That Connect workspace is not active.', 'WORKSPACE_NOT_ACTIVE');
  return tenant;
}

function requireParty(row, sourceUserId) {
  const uid = clean(sourceUserId, 191);
  if (!uid) throw badRequest('sourceUserId is required.', 'SOURCE_USER_REQUIRED');
  if (uid !== row.requester_source_user_id && uid !== row.employee_source_user_id) {
    throw denied('That user is not a party to this remote session.', 'REMOTE_NOT_A_PARTY');
  }
  return uid;
}

function requireRequester(row, sourceUserId) {
  const uid = clean(sourceUserId, 191);
  if (!uid) throw badRequest('sourceUserId is required.', 'SOURCE_USER_REQUIRED');
  if (uid !== row.requester_source_user_id) {
    throw denied('Only the session requester may do this.', 'REMOTE_NOT_REQUESTER');
  }
  return uid;
}

function requireEmployee(row, sourceUserId) {
  const uid = clean(sourceUserId, 191);
  if (!uid) throw badRequest('sourceUserId is required.', 'SOURCE_USER_REQUIRED');
  if (uid !== row.employee_source_user_id) {
    throw denied('Only the session employee may consent.', 'REMOTE_NOT_EMPLOYEE');
  }
  return uid;
}

const VALID_VIEW_STATES = ['VIEW_ACTIVE', 'CONTROL_PENDING', 'CONTROL_ACTIVE'];

// ── eligible employees ─────────────────────────────────────────
// Read-only list of verified mapped people in the tenant workspace. HRMS
// shows only these; a person absent here fails closed at create time too.
async function eligible(service, query = '') {
  const tenant = await tenantWorkspace(service);
  const [rows] = await pool.query(
    `SELECT e.source_user_id, e.principal_id
       FROM external_identities e
       JOIN source_tenants t ON t.id = e.source_tenant_id
       JOIN connect_principals p ON p.id = e.principal_id AND p.status = 'active'
       JOIN workspace_memberships m ON m.workspace_id = ? AND m.principal_id = e.principal_id AND m.status = 'active'
      WHERE t.source_system = ? AND t.source_tenant_id = ? AND e.verification_status = 'verified'
      ORDER BY e.source_user_id LIMIT 500`,
    [tenant.workspace.id, service.sourceSystem, service.sourceTenantId],
  );
  const needle = String(query || '').trim().toLowerCase();
  const employees = [];
  for (const r of rows) {
    const displayName = await displayNameFor(r.principal_id);
    const email = await emailFor(r.principal_id);
    if (needle) {
      const haystack = [r.source_user_id, displayName, email].join(' ').toLowerCase();
      if (!haystack.includes(needle)) continue;
    }
    employees.push({
      sourceUserId: r.source_user_id,
      principalId: r.principal_id,
      displayName,
      email,
    });
  }
  return { employees, total: employees.length, query: String(query || '').trim() };
}

// ── create ─────────────────────────────────────────────────────
async function create(service, body = {}, { ip = null } = {}) {
  const ref = clean(body.externalRemoteRef ?? body.external_remote_ref, 191);
  if (!ref || !REF_RE.test(ref)) throw badRequest('externalRemoteRef is required and may use letters, digits, dot, colon, underscore and hyphen', 'REMOTE_REFERENCE_INVALID');
  const requesterSourceUserId = clean(body.requesterSourceUserId ?? body.requester_source_user_id, 191);
  const employeeSourceUserId = clean(body.employeeSourceUserId ?? body.employee_source_user_id, 191);
  if (!requesterSourceUserId) throw badRequest('requesterSourceUserId is required.', 'SOURCE_USER_REQUIRED');
  if (!employeeSourceUserId) throw badRequest('employeeSourceUserId is required.', 'SOURCE_USER_REQUIRED');
  if (requesterSourceUserId === employeeSourceUserId) throw badRequest('The requester and the employee must be different people.', 'REMOTE_SAME_PERSON');
  const deviceId = clean(body.deviceId ?? body.device_id, 64);
  if (!deviceId || !DEVICE_RE.test(deviceId)) throw badRequest('deviceId is required (letters, digits, dot, colon, underscore, hyphen)', 'DEVICE_INVALID');
  const requestedAccess = clean(body.requestedAccess ?? body.requested_access ?? 'view', 20);
  if (!['view', 'control'].includes(requestedAccess)) throw badRequest('requestedAccess must be view or control', 'ACCESS_INVALID');

  const tenant = await tenantWorkspace(service);
  const requester = await resolveParty(service, requesterSourceUserId);
  const employee = await resolveParty(service, employeeSourceUserId);

  // Idempotent replay: same ref + same binding returns the same session.
  const existingRaw = await loadRow(service, ref);
  if (existingRaw) {
    const existing = await sweepRow(existingRaw);
    const same = existing.requester_source_user_id === requesterSourceUserId
      && existing.employee_source_user_id === employeeSourceUserId
      && existing.device_id === deviceId
      && existing.requested_access === requestedAccess;
    if (!same) throw conflict('That external remote reference is already used for a different request.', 'REMOTE_REFERENCE_CONFLICT');
    return { session: shape(existing), replayed: true };
  }

  // The employee is the meeting host/presenter of the one Connect meeting
  // that backs this session. Reuse the existing meeting engine as-is.
  const host = await require('../controllers/chatController').who(employee.principalId);
  if (!host) throw denied('That source user is not mapped to a Connect account.', 'SOURCE_USER_UNMAPPED');
  if (host.kind !== 'staff') throw denied('That Connect account may not present a remote session.', 'REMOTE_PRESENTER_NOT_ALLOWED');
  if (!lk.configured()) throw new AppError('Remote Desk is not set up on this Connect server.', 503, 'REMOTE_NOT_CONFIGURED');

  const id = uuidv4();
  // Claim the reference first (unique key), then create the meeting, so a
  // concurrent duplicate cannot leave an orphan meeting behind.
  await pool.execute(
    `INSERT INTO remote_sessions
       (id, source_system, source_tenant_id, source_tenant_row_id, external_remote_ref, workspace_id, meeting_id,
        requester_source_user_id, requester_principal_id, employee_source_user_id, employee_principal_id,
        device_id, status, view_status, control_status, requested_access, consent_expires_at, session_expires_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'PENDING_EMPLOYEE_CONSENT', 'PENDING', 'NONE', ?,
        NOW() + INTERVAL ? MINUTE, NOW() + INTERVAL ? MINUTE)`,
    [id, service.sourceSystem, service.sourceTenantId, tenant.tenantRowId, ref, tenant.workspace.id,
      requesterSourceUserId, requester.principalId, employeeSourceUserId, employee.principalId,
      deviceId, requestedAccess, VIEW_CONSENT_MINUTES, SESSION_MINUTES],
  );

  let meeting;
  try {
    ({ meeting } = await require('../controllers/meetController').createMeeting({
      host,
      title: `Remote support ${ref}`,
      description: 'HRMS Remote Desk session (Phase 5.6). Screen sharing starts only after employee consent.',
      kind: 'instant',
      allowGuests: false,
      waitingRoom: false,
      sendInvites: false,
      workspaceId: tenant.workspace.id,
    }));
  } catch (e) {
    await pool.execute('DELETE FROM remote_sessions WHERE id = ?', [id]).catch(() => {});
    throw e;
  }
  await pool.execute('UPDATE remote_sessions SET meeting_id = ? WHERE id = ?', [meeting.id, id]);

  const [[row]] = await pool.query('SELECT * FROM remote_sessions WHERE id = ?', [id]);
  await recordEvent(row, {
    action: 'remote.session_requested', eventType: 'session_requested', actorPrincipalId: requester.principalId,
    detail: { requestedAccess, credentialId: service.credentialId }, ip,
  });
  await recordEvent(row, {
    action: 'remote.view_consent_requested', eventType: 'view_consent_requested', actorPrincipalId: requester.principalId,
    detail: { requestedAccess, consentMinutes: VIEW_CONSENT_MINUTES }, ip,
  });
  notifyState(row);
  return { session: shape(row), replayed: false };
}

async function get(service, ref, sourceUserId) {
  await sweepTenant(service);
  const row = await loadSwept(service, ref);
  if (sourceUserId !== undefined) requireParty(row, sourceUserId);
  return shape(row);
}

async function listMine(service, sourceUserId) {
  const uid = clean(sourceUserId, 191);
  if (!uid) throw badRequest('sourceUserId is required.', 'SOURCE_USER_REQUIRED');
  await resolveParty(service, uid);
  await sweepTenant(service);
  const [rows] = await pool.query(
    `SELECT * FROM remote_sessions
      WHERE source_system = ? AND source_tenant_id = ?
        AND (requester_source_user_id = ? OR employee_source_user_id = ?)
      ORDER BY created_at DESC LIMIT 200`,
    [service.sourceSystem, service.sourceTenantId, uid, uid],
  );
  return { sessions: rows.map(shape) };
}

// ── control request (separate from viewing) ───────────────────
async function requestControl(service, ref, body = {}, { ip = null } = {}) {
  const row0 = await loadSwept(service, ref);
  requireRequester(row0, body.sourceUserId);
  const requester = await resolveParty(service, row0.requester_source_user_id);

  let row = row0;
  if (row.status === 'CONTROL_PENDING' && row.control_status === 'PENDING') {
    return { session: shape(row), replayed: true };
  }
  if (row.status !== 'VIEW_ACTIVE' || !['NONE', 'REJECTED'].includes(row.control_status)) {
    throw conflict('Control can only be requested from an active viewing session with no pending control request.', 'CONTROL_NOT_REQUESTABLE');
  }
  const [res] = await pool.query(
    `UPDATE remote_sessions
        SET status = 'CONTROL_PENDING', control_status = 'PENDING', requested_access = 'control',
            control_consent_expires_at = NOW() + INTERVAL ? MINUTE
      WHERE id = ? AND status = 'VIEW_ACTIVE' AND control_status IN ('NONE','REJECTED')`,
    [CONTROL_CONSENT_MINUTES, row.id],
  );
  if (!res.affectedRows) throw conflict('The session changed. Read it again.', 'REMOTE_SESSION_CONFLICT');
  const [[fresh]] = await pool.query('SELECT * FROM remote_sessions WHERE id = ?', [row.id]);
  row = fresh;
  await recordEvent(row, {
    action: 'remote.control_requested', eventType: 'control_requested', actorPrincipalId: requester.principalId,
    detail: { credentialId: service.credentialId, consentMinutes: CONTROL_CONSENT_MINUTES }, ip,
  });
  notifyState(row);
  return { session: shape(row), replayed: false };
}

// ── consent decisions ──────────────────────────────────────────
// One funnel for every consent path. `actorSourceUserId` is the employee as
// established by the caller channel (signed assertion sub, or the native
// principal session mapped back to a source user); it is re-checked against
// the session binding here.
async function applyDecision(row, { access, decision, actorPrincipalId, actorKind = 'service', ip = null }) {
  const valid = {
    view: ['accept', 'reject'],
    control: ['accept', 'reject', 'withdraw'],
  };
  if (!valid[access] || !valid[access].includes(decision)) {
    throw badRequest('decision must be accept or reject (withdraw is control-only)', 'DECISION_INVALID');
  }

  if (access === 'view') {
    if (row.status !== 'PENDING_EMPLOYEE_CONSENT' || row.view_status !== 'PENDING') {
      throw conflict('This viewing request is not waiting for a consent decision.', 'VIEW_CONSENT_NOT_PENDING');
    }
    if (decision === 'accept') {
      await pool.query(
        "UPDATE remote_sessions SET status = 'VIEW_ACTIVE', view_status = 'ACTIVE', view_granted_at = NOW(), consent_expires_at = NULL WHERE id = ?",
        [row.id],
      );
      const [[fresh]] = await pool.query('SELECT * FROM remote_sessions WHERE id = ?', [row.id]);
      await recordEvent(fresh, { action: 'remote.view_approved', eventType: 'view_approved', actorPrincipalId, actorKind, ip });
      notifyState(fresh);
      return shape(fresh);
    }
    await pool.query(
      "UPDATE remote_sessions SET status = 'REJECTED', view_status = 'REJECTED', consent_expires_at = NULL, ended_at = NOW(), end_reason = 'view_rejected' WHERE id = ?",
      [row.id],
    );
    const [[fresh]] = await pool.query('SELECT * FROM remote_sessions WHERE id = ?', [row.id]);
    await recordEvent(fresh, { action: 'remote.view_rejected', eventType: 'view_rejected', actorPrincipalId, actorKind, outcome: 'denied', ip });
    await endRoomSafe(fresh);
    notifyState(fresh);
    return shape(fresh);
  }

  // control
  if (decision === 'withdraw') return withdrawInternal(row, { actorPrincipalId, actorKind, ip, viaDecision: true });

  if (row.status !== 'CONTROL_PENDING' || row.control_status !== 'PENDING') {
    throw conflict('This control request is not waiting for a consent decision.', 'CONTROL_CONSENT_NOT_PENDING');
  }
  if (decision === 'accept') {
    const grantId = uuidv4();
    await pool.query(
      `UPDATE remote_sessions
          SET status = 'CONTROL_ACTIVE', control_status = 'ACTIVE', control_granted_at = NOW(),
              control_grant_id = ?, control_consent_expires_at = session_expires_at
        WHERE id = ?`,
      [grantId, row.id],
    );
    const [[fresh]] = await pool.query('SELECT * FROM remote_sessions WHERE id = ?', [row.id]);
    await recordEvent(fresh, { action: 'remote.control_approved', eventType: 'control_approved', actorPrincipalId, actorKind, ip });
    await recordEvent(fresh, { action: 'remote.control_activated', eventType: 'control_activated', actorPrincipalId, actorKind, detail: { grantId }, ip });
    notifyState(fresh);
    return shape(fresh);
  }
  await pool.query(
    "UPDATE remote_sessions SET status = 'VIEW_ACTIVE', control_status = 'REJECTED', control_consent_expires_at = NULL WHERE id = ?",
    [row.id],
  );
  const [[fresh]] = await pool.query('SELECT * FROM remote_sessions WHERE id = ?', [row.id]);
  await recordEvent(fresh, { action: 'remote.control_rejected', eventType: 'control_rejected', actorPrincipalId, actorKind, outcome: 'denied', ip });
  notifyState(fresh);
  return shape(fresh);
}

async function withdrawInternal(row, { actorPrincipalId = null, actorKind = 'service', ip = null, viaDecision = false } = {}) {
  if (isTerminal(row.status) && row.status !== 'ENDED') {
    throw conflict('This remote session is already over.', 'REMOTE_SESSION_ENDED');
  }
  if (row.status === 'ENDED') return shape(row);
  if (!['PENDING', 'ACTIVE'].includes(row.control_status)) {
    // Withdrawing is only meaningful while control is pending/active.
    throw conflict('Remote control is not active for this session.', 'CONTROL_NOT_ACTIVE');
  }
  await pool.query(
    `UPDATE remote_sessions
        SET status = 'CONSENT_WITHDRAWN', view_status = 'ENDED', control_status = 'WITHDRAWN',
            control_grant_id = NULL, control_consent_expires_at = NULL,
            ended_at = NOW(), end_reason = 'consent_withdrawn'
      WHERE id = ?`,
    [row.id],
  );
  const [[fresh]] = await pool.query('SELECT * FROM remote_sessions WHERE id = ?', [row.id]);
  await recordEvent(fresh, { action: 'remote.consent_withdrawn', eventType: 'consent_withdrawn', actorPrincipalId, actorKind, ip });
  await recordEvent(fresh, { action: 'remote.control_revoked', eventType: 'control_revoked', actorPrincipalId, actorKind, detail: { reason: 'consent_withdrawn' }, ip });
  await kickPrincipalSafe(fresh, fresh.requester_principal_id);
  await endRoomSafe(fresh);
  notifyState(fresh);
  return shape(fresh);
}

// Signed employee assertion (HRMS backend -> Connect). Verified with the
// same trusted HRMS keys as the handoff, a different audience, and a
// separate replay table. Claims are all required; anything missing or
// mismatched is a refusal and moves no state.
function verifyConsentAssertion(token) {
  const t = String(token || '').trim();
  if (!t) throw new AppError('Consent assertion is required.', 400, 'CONSENT_ASSERTION_REQUIRED');
  let header;
  try { header = jwt.decode(t, { complete: true })?.header; } catch { header = null; }
  if (!header || header.alg !== 'RS256') throw new AppError('Invalid consent assertion signature.', 401, 'CONSENT_ASSERTION_INVALID');
  const publicKey = header.kid ? handoffKeys.getKeys().get(String(header.kid)) : null;
  if (!publicKey) throw new AppError('Unknown signing key.', 401, 'CONSENT_ASSERTION_INVALID');
  let payload;
  try {
    payload = jwt.verify(t, publicKey, {
      algorithms: ['RS256'], issuer: CONSENT_ASSERTION_ISSUER,
      audience: CONSENT_ASSERTION_AUDIENCE, clockTolerance: CLOCK_SKEW_SECONDS,
    });
  } catch (e) {
    if (e && e.name === 'TokenExpiredError') throw new AppError('Consent assertion has expired.', 401, 'CONSENT_ASSERTION_EXPIRED');
    throw new AppError('Invalid consent assertion signature.', 401, 'CONSENT_ASSERTION_INVALID');
  }
  for (const k of ['sub', 'tenant', 'jti', 'sessionRef', 'access', 'decision', 'deviceId']) {
    if (typeof payload[k] !== 'string' || !payload[k].trim()) {
      throw new AppError('Invalid consent assertion claims.', 401, 'CONSENT_ASSERTION_INVALID');
    }
  }
  if (!Number.isInteger(payload.iat) || !Number.isInteger(payload.exp)
    || payload.exp - payload.iat > CONSENT_ASSERTION_MAX_SECONDS
    || payload.iat > Math.floor(Date.now() / 1000) + CLOCK_SKEW_SECONDS) {
    throw new AppError('Invalid consent assertion claims.', 401, 'CONSENT_ASSERTION_INVALID');
  }
  if (!['view', 'control'].includes(payload.access) || !['accept', 'reject', 'withdraw'].includes(payload.decision)) {
    throw new AppError('Invalid consent assertion claims.', 401, 'CONSENT_ASSERTION_INVALID');
  }
  return payload;
}

async function consumeAssertionJti(payload, sessionId) {
  try {
    await pool.execute(
      'INSERT INTO remote_consent_replays (jti, session_id, sub, tenant, expires_at) VALUES (?, ?, ?, ?, ?)',
      [payload.jti, sessionId, payload.sub, payload.tenant, new Date(payload.exp * 1000)],
    );
  } catch (e) {
    if (e && (e.code === 'ER_DUP_ENTRY' || /duplicate/i.test(String(e.message || '')))) {
      throw conflict('This consent decision has already been recorded.', 'CONSENT_REPLAYED');
    }
    throw e;
  }
}

// Service-channel consent decision (HRMS forwards the employee assertion).
async function consentDecision(service, ref, body = {}, expectedAccess, { ip = null } = {}) {
  const row0 = await loadSwept(service, ref);
  const payload = verifyConsentAssertion(body.assertion || body.consentAssertion || body.consent_assertion);
  if (payload.sessionRef !== row0.external_remote_ref) throw denied('Consent assertion is for a different session.', 'CONSENT_SESSION_MISMATCH');
  if (payload.tenant !== row0.source_tenant_id || payload.sub !== row0.employee_source_user_id) {
    throw denied('Consent assertion does not belong to this session employee.', 'CONSENT_EMPLOYEE_MISMATCH');
  }
  if (payload.deviceId !== row0.device_id) throw denied('Consent assertion is for a different device.', 'CONSENT_DEVICE_MISMATCH');
  if (payload.access !== expectedAccess) throw denied('Consent assertion access level does not match this operation.', 'CONSENT_ACCESS_MISMATCH');
  if (payload.sub !== row0.employee_source_user_id || row0.source_system !== service.sourceSystem) {
    throw denied('Consent assertion does not belong to this session.', 'CONSENT_BINDING_MISMATCH');
  }
  await consumeAssertionJti(payload, row0.id);
  const session = await applyDecision(row0, {
    access: payload.access, decision: payload.decision,
    actorPrincipalId: row0.employee_principal_id, actorKind: 'employee_assertion', ip,
  });
  return { session };
}

// Native Connect principal consent decision (employee signed in to Connect).
async function consentDecisionForPrincipal(principalId, workspaceId, ref, body = {}, { ip = null } = {}) {
  const [[row]] = await pool.query(
    'SELECT * FROM remote_sessions WHERE external_remote_ref = ? AND workspace_id = ?',
    [String(ref || ''), workspaceId],
  );
  if (!row) throw notFound();
  const swept = await sweepRow(row);
  if (swept.employee_principal_id !== principalId) throw denied('Only the session employee may consent.', 'REMOTE_NOT_EMPLOYEE');
  const access = clean(body.access, 20);
  const decision = clean(body.decision, 20);
  const session = await applyDecision(swept, {
    access, decision, actorPrincipalId: principalId, actorKind: 'connect_principal', ip,
  });
  return { session };
}

async function withdrawForPrincipal(principalId, workspaceId, ref, { ip = null } = {}) {
  const [[row]] = await pool.query(
    'SELECT * FROM remote_sessions WHERE external_remote_ref = ? AND workspace_id = ?',
    [String(ref || ''), workspaceId],
  );
  if (!row) throw notFound();
  const swept = await sweepRow(row);
  if (swept.employee_principal_id !== principalId) throw denied('Only the session employee may withdraw consent.', 'REMOTE_NOT_EMPLOYEE');
  return { session: await withdrawInternal(swept, { actorPrincipalId: principalId, actorKind: 'connect_principal', ip }) };
}

async function withdrawConsent(service, ref, body = {}, { ip = null } = {}) {
  const row = await loadSwept(service, ref);
  requireEmployee(row, body.sourceUserId);
  await resolveParty(service, row.employee_source_user_id);
  return { session: await withdrawInternal(row, { actorPrincipalId: row.employee_principal_id, actorKind: 'service', ip }) };
}

// ── join passes ────────────────────────────────────────────────
function sanitizeDevice(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 16);
}

async function presenterToken(service, ref, body = {}, { ip = null } = {}) {
  const row = await loadSwept(service, ref);
  requireEmployee(row, body.sourceUserId);
  await resolveParty(service, row.employee_source_user_id);
  if (!VALID_VIEW_STATES.includes(row.status)) {
    throw conflict('Screen sharing is not available until viewing consent is active.', 'VIEW_NOT_ACTIVE');
  }
  const device = sanitizeDevice(body.device) || crypto.randomBytes(4).toString('hex');
  const name = await displayNameFor(row.employee_principal_id);
  const token = await lk.token({
    room: roomFor(row.workspace_id, row.meeting_id),
    identity: `${row.employee_principal_id}~${device}`,
    name, role: 'presenter', ttl: TOKEN_TTL,
    canPublish: true, canPublishData: true, canSubscribe: true,
  });
  await recordEvent(row, {
    action: 'remote.presenter_pass_issued', eventType: 'presenter_pass_issued',
    actorPrincipalId: row.employee_principal_id, detail: { device }, ip,
  });
  return { token, url: lk.url(), role: 'presenter', session: shape(row), expiresInSeconds: 3600 };
}

// mode: 'view' mints a subscribe-only pass (cannot publish data/input);
// mode 'control' requires CONTROL_ACTIVE and mints only the data channel.
async function viewerToken(service, ref, body = {}, { ip = null, mode = 'view' } = {}) {
  const row = await loadSwept(service, ref);
  requireRequester(row, body.sourceUserId);
  await resolveParty(service, row.requester_source_user_id);

  if (mode === 'control') {
    if (row.status !== 'CONTROL_ACTIVE' || row.control_status !== 'ACTIVE') {
      throw conflict('Remote control is not active for this session.', 'CONTROL_NOT_ACTIVE');
    }
  } else if (!VALID_VIEW_STATES.includes(row.status)) {
    throw conflict('Viewing is not active for this session.', 'VIEW_NOT_ACTIVE');
  }

  const device = sanitizeDevice(body.device) || crypto.randomBytes(4).toString('hex');
  const name = await displayNameFor(row.requester_principal_id);
  const control = mode === 'control';
  const token = await lk.token({
    room: roomFor(row.workspace_id, row.meeting_id),
    identity: `${row.requester_principal_id}~${device}`,
    name, role: control ? 'controller' : 'viewer', ttl: TOKEN_TTL,
    canPublish: false, canSubscribe: true, canPublishData: control,
  });
  await recordEvent(row, {
    action: control ? 'remote.control_pass_issued' : 'remote.view_pass_issued',
    eventType: control ? 'control_pass_issued' : 'view_pass_issued',
    actorPrincipalId: row.requester_principal_id,
    detail: { device, controlGrantId: control ? row.control_grant_id : null }, ip,
  });
  if (!control) {
    await recordEvent(row, {
      action: 'remote.viewing_started', eventType: 'viewing_started',
      actorPrincipalId: row.requester_principal_id, detail: { device }, ip,
    });
  }
  return {
    token, url: lk.url(), role: control ? 'controller' : 'viewer', mode,
    controlActive: control, session: shape(row), expiresInSeconds: 3600,
  };
}

// ── input authorization (the per-action server check) ─────────
// Consulted by the presenter/helper before applying keyboard/mouse input
// and by the Socket.IO handler. True only for the bound requester, in
// CONTROL_ACTIVE, with a live grant. Everything else is a refusal that is
// also written to the audit trail.
async function authorizeInputInternal(row, principalId, { ip = null, via = 'rest' } = {}) {
  const swept = await sweepRow(row);
  const allowed = swept.status === 'CONTROL_ACTIVE'
    && swept.control_status === 'ACTIVE'
    && !!swept.control_grant_id
    && swept.requester_principal_id === principalId;
  if (!allowed) {
    await recordEvent(swept, {
      action: 'remote.input_denied', eventType: 'input_denied', actorPrincipalId: principalId,
      actorKind: via, outcome: 'denied',
      detail: { status: swept.status, controlStatus: swept.control_status }, ip,
    }).catch(() => {});
  }
  return { allowed, grantId: allowed ? swept.control_grant_id : null, session: shape(swept) };
}

async function authorizeInput(service, ref, body = {}, { ip = null } = {}) {
  const row = await loadSwept(service, ref);
  requireRequester(row, body.sourceUserId);
  const result = await authorizeInputInternal(row, row.requester_principal_id, { ip, via: 'rest' });
  if (!result.allowed) throw denied('Remote control is not authorized for this session.', 'CONTROL_NOT_AUTHORIZED');
  return result;
}

async function authorizeInputForPrincipal(principalId, workspaceId, ref, { ip = null, via = 'socket' } = {}) {
  const [[row]] = await pool.query(
    'SELECT * FROM remote_sessions WHERE external_remote_ref = ? AND workspace_id = ?',
    [String(ref || ''), workspaceId],
  );
  if (!row) return { allowed: false, grantId: null, session: null };
  return authorizeInputInternal(row, principalId, { ip, via });
}

// Read-only session lookup for a signed-in party (no audit side effects).
async function sessionForPrincipal(principalId, workspaceId, ref) {
  const [[row]] = await pool.query(
    'SELECT * FROM remote_sessions WHERE external_remote_ref = ? AND workspace_id = ?',
    [String(ref || ''), workspaceId],
  );
  if (!row) return null;
  return shape(await sweepRow(row));
}

// ── device disconnect / reconnect ─────────────────────────────
// The employee device going away voids any control grant immediately.
// Reconnection can restore viewing (presenter pass), but control stays off
// until a fresh CONTROL_PENDING + explicit consent. There is no silent
// control restore anywhere in this service.
async function disconnectInternal(row, { actorPrincipalId, actorKind = 'service', ip = null } = {}) {
  const hadControl = ['CONTROL_PENDING', 'CONTROL_ACTIVE'].includes(row.status) || ['PENDING', 'ACTIVE'].includes(row.control_status);
  if (hadControl) {
    await pool.query(
      `UPDATE remote_sessions
          SET status = 'VIEW_ACTIVE', control_status = 'NONE',
              control_consent_expires_at = NULL, control_grant_id = NULL
        WHERE id = ?`,
      [row.id],
    );
  }
  const [[fresh]] = await pool.query('SELECT * FROM remote_sessions WHERE id = ?', [row.id]);
  await recordEvent(fresh, {
    action: 'remote.device_disconnected', eventType: 'device_disconnected',
    actorPrincipalId, actorKind, detail: { hadControl }, ip,
  });
  if (hadControl) {
    await recordEvent(fresh, {
      action: 'remote.control_revoked', eventType: 'control_revoked',
      actorPrincipalId, actorKind, detail: { reason: 'device_disconnected' }, ip,
    });
    await recordEvent(fresh, {
      action: 'remote.reconnect_requires_fresh_consent', eventType: 'reconnect_requires_fresh_consent',
      actorPrincipalId, actorKind, ip,
    });
    await kickPrincipalSafe(fresh, fresh.requester_principal_id);
  }
  notifyState(fresh);
  return shape(fresh);
}

async function deviceDisconnected(service, ref, body = {}, { ip = null } = {}) {
  const row = await loadSwept(service, ref);
  requireEmployee(row, body.sourceUserId);
  // A disconnect of an already-terminal session changes nothing.
  if (isTerminal(row.status)) return { session: shape(row) };
  return { session: await disconnectInternal(row, { actorPrincipalId: row.employee_principal_id, ip }) };
}

async function deviceDisconnectedForPrincipal(principalId, workspaceId, ref, { ip = null } = {}) {
  const [[row]] = await pool.query(
    'SELECT * FROM remote_sessions WHERE external_remote_ref = ? AND workspace_id = ?',
    [String(ref || ''), workspaceId],
  );
  if (!row) throw notFound();
  const swept = await sweepRow(row);
  if (swept.employee_principal_id !== principalId) throw denied('Only the session employee may report a disconnect.', 'REMOTE_NOT_EMPLOYEE');
  if (isTerminal(swept.status)) return { session: shape(swept) };
  return { session: await disconnectInternal(swept, { actorPrincipalId: principalId, actorKind: 'connect_principal', ip }) };
}

// ── end / emergency terminate ──────────────────────────────────
async function endInternal(row, { status, reason, action, eventType, actorPrincipalId, actorKind = 'service', ip = null }) {
  await pool.query(
    `UPDATE remote_sessions
        SET status = ?, view_status = 'ENDED', control_status = 'ENDED',
            control_grant_id = NULL, control_consent_expires_at = NULL, consent_expires_at = NULL,
            ended_at = NOW(), end_reason = ?
      WHERE id = ?`,
    [status, String(reason || status.toLowerCase()).slice(0, 191), row.id],
  );
  const [[fresh]] = await pool.query('SELECT * FROM remote_sessions WHERE id = ?', [row.id]);
  await recordEvent(fresh, { action, eventType, actorPrincipalId, actorKind, detail: { reason: String(reason || '').slice(0, 191) }, ip });
  if (['CONTROL_ACTIVE', 'CONTROL_PENDING'].includes(row.status) || ['ACTIVE', 'PENDING'].includes(row.control_status)) {
    await recordEvent(fresh, {
      action: 'remote.control_revoked', eventType: 'control_revoked',
      actorPrincipalId, actorKind, detail: { reason: String(reason || status).slice(0, 191) }, ip,
    });
  }
  await kickPrincipalSafe(fresh, fresh.requester_principal_id);
  await kickPrincipalSafe(fresh, fresh.employee_principal_id);
  await endRoomSafe(fresh);
  notifyState(fresh);
  return shape(fresh);
}

async function endSession(service, ref, body = {}, { ip = null } = {}) {
  const row = await loadSwept(service, ref);
  requireParty(row, body.sourceUserId);
  await resolveParty(service, row.requester_source_user_id);
  if (row.status === 'ENDED' || row.status === 'TERMINATED') return { session: shape(row), alreadyEnded: true };
  if (isTerminal(row.status)) return { session: shape(row), alreadyEnded: true };
  const session = await endInternal(row, {
    status: 'ENDED', reason: clean(body.reason, 191) || 'ended', action: 'remote.session_ended',
    eventType: 'session_ended', actorPrincipalId: row.requester_principal_id, ip,
  });
  return { session, alreadyEnded: false };
}

// Emergency termination: terminal, idempotent, auditable. The database
// grant is revoked first; room removal follows best-effort. Because passes
// are minted only from live states, no reconnect can resurrect input.
async function terminateSession(service, ref, body = {}, { ip = null, emergency = true } = {}) {
  const row = await loadSwept(service, ref);
  requireParty(row, body.sourceUserId);
  const requester = await resolveParty(service, row.requester_source_user_id);
  if (row.status === 'TERMINATED') return { session: shape(row), alreadyTerminated: true };
  if (isTerminal(row.status)) return { session: shape(row), alreadyTerminated: true };
  const reason = clean(body.reason, 191) || (emergency ? 'emergency_termination' : 'terminated');
  const session = await endInternal(row, {
    status: 'TERMINATED', reason,
    action: emergency ? 'remote.session_emergency_terminated' : 'remote.session_terminated',
    eventType: emergency ? 'session_emergency_terminated' : 'session_terminated',
    actorPrincipalId: requester.principalId, ip,
  });
  return { session, alreadyTerminated: false };
}

// ── audit history ──────────────────────────────────────────────
async function auditHistory(service, ref, sourceUserId) {
  const row = await loadSwept(service, ref);
  requireParty(row, sourceUserId);
  const [events] = await pool.query(
    `SELECT seq, id, actor_principal_id, actor_kind, event_type, outcome, detail, created_at
       FROM remote_session_events WHERE session_id = ? ORDER BY seq ASC LIMIT 500`,
    [row.id],
  );
  return {
    session: shape(row),
    events: events.map((e) => ({
      seq: Number(e.seq), id: e.id, actorPrincipalId: e.actor_principal_id,
      actorKind: e.actor_kind, eventType: e.event_type, outcome: e.outcome,
      detail: typeof e.detail === 'string' ? safeJson(e.detail) : (e.detail || null),
      createdAt: e.created_at ? new Date(e.created_at).toISOString() : null,
    })),
  };
}

function safeJson(s) { try { return JSON.parse(s); } catch { return null; } }

module.exports = {
  REF_RE, DEVICE_RE, TERMINAL, isTerminal, shape,
  eligible, create, get, listMine, requestControl,
  consentDecision, consentDecisionForPrincipal,
  withdrawConsent, withdrawForPrincipal,
  presenterToken, viewerToken,
  authorizeInput, authorizeInputForPrincipal, sessionForPrincipal,
  deviceDisconnected, deviceDisconnectedForPrincipal,
  endSession, terminateSession, auditHistory,
  sweepRow, sweepTenant, loadSwept, verifyConsentAssertion,
};
