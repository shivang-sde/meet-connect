// ─────────────────────────────────────────────────────────────
// src/controllers/meetController.js  —  /api/meet  (Allatone Connect meetings)
// ─────────────────────────────────────────────────────────────
// Group video meetings on the self-hosted LiveKit server.
//   schedule   staff: title, time, length, people (HRMS users — same
//              "who can talk to whom" rules as chat) and outside guests
//              by email (each gets a personal link); in-app + email
//              invitations with a calendar file; reminder 10 min before
//   meet now   in a group / channel: everyone in it can join; the chat
//              shows "… started a meeting · Join" and members get a pop-up
//   join       /meet/<code>: invited people, the host and chat members get
//              a LiveKit pass at once; people with only the link (guests)
//              "ask to join" and wait until a host lets them in (waiting
//              room on) — or come straight in (waiting room off)
//   host       let in / turn away, mute someone's mic, remove someone,
//              end the meeting for everyone; edit or cancel a scheduled one
//   LiveKit    webhooks keep live / ended and who joined (attendance)
// Times in `meetings` are IST wall clock (like NOW()); see fsTime.
// ─────────────────────────────────────────────────────────────

const crypto = require('crypto');
const cron = require('node-cron');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const lk = require('../services/livekit');
const live = require('../services/chatRealtime');
const presence = require('../services/presence');
const notify = require('../services/notificationService');
const { toDb, fromDb } = require('../services/fsTime');
const chat = require('./chatController');
const mt = require('../services/meetingTime');
const { STAFF_ROLES: STAFF } = require('../config/roles');
const workLog = require('../services/meetingWorkLog');
const recordings = require('../services/meetingRecordings');
const { can } = require('../services/accessService');
const { roomFor, parseRoom, LEGACY_WORKSPACE_ID } = require('../config/workspace');
const workspaceSvc = require('../services/workspaceService');

const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TICKET_DONE = ['resolved', 'closed', 'completed', 'rejected'];   // same as "not open" in tickets
const APP = () => (process.env.FRONTEND_URL || process.env.CLIENT_URL || 'http://localhost:5173').replace(/\/$/, '');
const linkOf = (m, token) => `${APP()}/meet/${m.code}${token ? `?t=${token}` : ''}`;
// "now" on the clock starts_at is written in (toDb: FS_DB_OFFSET_MINUTES, IST by default),
// whatever time zone the database itself runs in
// attendance of the current occurrence of a (repeating) meeting: from its start (or an hour before the planned time)
const SINCE_START = "joined_at >= COALESCE((SELECT started_at FROM meetings mm WHERE mm.id = meeting_attendance.meeting_id), (SELECT starts_at - INTERVAL 1 HOUR FROM meetings mm WHERE mm.id = meeting_attendance.meeting_id), '2000-01-01')";
// the notification link of a person's own app (staff / intern / client portal)
const baseOf = (u) => (u?.kind === 'staff' ? (u.role === 'intern' ? '/intern/chat' : '/chat') : '/portal/chat');
const DB_NOW = `(NOW() + INTERVAL (${Number(process.env.FS_DB_OFFSET_MINUTES ?? 330) || 0} - TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(), NOW())) MINUTE)`;
const secretToken = () => crypto.randomBytes(32).toString('base64url');   // 43 chars

function newCode() {
  const a = 'abcdefghijkmnpqrstuvwxyz';
  const pick = (n) => Array.from(crypto.randomBytes(n), (b) => a[b % a.length]).join('');
  return `${pick(3)}-${pick(4)}-${pick(3)}`;
}

function requireLiveKit() {
  if (!lk.configured()) throw new AppError('Meetings aren’t set up yet — the LiveKit server address and keys are missing (LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET)', 503);
}

// A short code is unique inside a workspace, not globally, so a signed-in caller
// only ever finds a meeting in the workspace it is actually in. A caller with no
// workspace context (a guest following their link) is matched on the code alone:
// for a guest the link IS the credential, and guests never enter a workspace.
async function byCode(code, req = null) {
  const scope = req?.user?.workspaceId || null;
  const vals = [String(code || '').toLowerCase()];
  if (scope) vals.push(scope);
  const [[m]] = await pool.query(
    `SELECT m.*, COALESCE(CONCAT(h.first_name, ' ', h.last_name), cp.display_name, '') AS host_name, COALESCE(h.email, cp.email) AS host_email, p.name AS project_name, cc.company_name, t.ticket_number
       FROM meetings m LEFT JOIN users h ON h.id = m.host_id LEFT JOIN connect_principals cp ON cp.id = m.host_id LEFT JOIN projects p ON p.id = m.project_id LEFT JOIN tickets t ON t.id = m.ticket_id LEFT JOIN client_companies cc ON cc.id = m.company_id
      WHERE m.code = ?${scope ? ' AND m.workspace_id = ?' : ''}`, vals);
  if (!m) throw new AppError('Meeting not found — check the link', 404);
  return m;
}

// Every LiveKit room belongs to exactly one workspace and one meeting, so the
// same meeting id can never open a room in another workspace.
const roomOf = (m) => roomFor(m.workspace_id, m.id);

// The person's role in this meeting (null = not invited)
async function roleOf(m, userId) {
  if (!userId) return null;
  if (m.host_id === userId) return 'host';
  const [[i]] = await pool.query('SELECT role FROM meeting_invites WHERE meeting_id = ? AND user_id = ?', [m.id, userId]);
  if (i) return i.role;
  if (m.conversation_id) {
    const [[cm]] = await pool.query('SELECT 1 AS ok FROM chat_members WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL', [m.conversation_id, userId]);
    if (cm) return 'attendee';
  }
  return null;
}
const isHost = (role) => role === 'host' || role === 'cohost';

const recOf = (m) => { const r = m?.recurrence; if (!r) return null; try { return typeof r === 'string' ? JSON.parse(r) : r; } catch { return null; } };
const agendaOf = (m) => { try { const a = typeof m.agenda === 'string' ? JSON.parse(m.agenda) : m.agenda; return Array.isArray(a) ? a : []; } catch { return []; } };
function shape(m, extra = {}) {
  return {
    id: m.id, code: m.code, title: m.title, description: m.description, kind: m.kind, status: m.status,
    hostId: m.host_id, hostName: m.host_name, conversationId: m.conversation_id,
    startsAt: fromDb(m.starts_at), durationMin: m.duration_min, allowGuests: !!m.allow_guests, waitingRoom: !!m.waiting_room,
    startedAt: fromDb(m.started_at), endedAt: fromDb(m.ended_at), link: linkOf(m),
    projectId: m.project_id || null, projectName: m.project_name || null, companyId: m.company_id || null, companyName: m.company_name || null, ticketId: m.ticket_id || null, ticketNumber: m.ticket_number || null,
    timezone: mt.zone(m.timezone), recurrence: recOf(m), repeats: mt.describe(recOf(m), fromDb(m.starts_at), m.timezone) || null,
    remindMin: m.remind_min ?? 10, audioOnly: !!m.audio_only,
    hostEmail: m.host_email || null, createdAt: fromDb(m.created_at), updatedAt: fromDb(m.updated_at), agenda: agendaOf(m),
    ...extra,
  };
}

// ── calendar file for invitations ──
// (SEQUENCE grows with every send, so calendars take a new time over the old; a
// cancellation is METHOD:CANCEL, which removes the event from their calendar)
function ics(m, startsAt, link, cancelled = false) {
  const z = (d) => new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const end = new Date(new Date(startsAt).getTime() + (m.duration_min || 30) * 60000);
  const text = (s) => String(s || '').replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\n/g, '\\n');
  return Buffer.from([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Allatone//Allatone Connect//EN', `METHOD:${cancelled ? 'CANCEL' : 'REQUEST'}`, 'BEGIN:VEVENT',
    `UID:${m.id}@baatcheet.allatone`, `SEQUENCE:${Math.floor(Date.now() / 1000) - 1700000000}`, `DTSTAMP:${z(new Date())}`, `DTSTART:${z(startsAt)}`, `DTEND:${z(end)}`, ...(mt.rrule(recOf(m), m.timezone) ? [mt.rrule(recOf(m), m.timezone)] : []),
    `SUMMARY:${text(m.title)}`, `DESCRIPTION:${text(`Join on Allatone Connect: ${link}`)}`, `LOCATION:${text(link)}`, `STATUS:${cancelled ? 'CANCELLED' : 'CONFIRMED'}`,
    `ORGANIZER;CN=${text(m.host_name)}:mailto:${m.host_email}`, 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n'));
}

// Accept / Maybe / Decline in the invitation email: a signed link for this address. It opens a page;
// only a press on that page answers (mail scanners open every link in an email).
const rsvpToken = (m, to) => require('jsonwebtoken').sign({ k: 'mrsvp', m: m.id, to: String(to || '').toLowerCase() }, process.env.JWT_ACCESS_SECRET, { expiresIn: '180d' });
function rsvpButtons(m, to) {
  const t = rsvpToken(m, to);
  const btn = (r, label, color) => `<a href="${APP()}/meeting-response/${t}?r=${r}" style="display:inline-block;margin:0 4px 6px 0;padding:10px 18px;border-radius:10px;background:${color};color:#ffffff;font-weight:700;font-size:14px;text-decoration:none;">${label}</a>`;
  return `<p style="margin:16px 0 4px;font-size:14px;color:#334155;font-weight:600;">Will you attend?</p><p style="margin:0 0 12px;">${btn('yes', 'Accept', '#059669')}${btn('maybe', 'Maybe', '#d97706')}${btn('no', 'Decline', '#e11d48')}</p>`;
}
const RESPONSE_WORD = { yes: 'accepted', maybe: 'answered maybe to', no: 'declined' };

// Save an answer; the organiser gets a bell and an email when it's new
async function saveResponse(m, inv, response, personName) {
  if (inv.response === response) return false;
  await pool.query('UPDATE meeting_invites SET response = ?, responded_at = NOW() WHERE id = ?', [response, inv.id]);
  if (inv.user_id && inv.user_id === m.host_id) return true;
  const when = m.starts_at ? mt.when(fromDb(m.starts_at), m.timezone, false) : '';
  const [[host]] = await pool.query('SELECT id, email, first_name, role FROM users WHERE id = ?', [m.host_id]);
  if (!host) return true;
  const base = ['client_admin', 'client_user'].includes(host.role) ? '/portal/chat' : host.role === 'intern' ? '/intern/chat' : '/chat';
  notify.createNotification({ workspaceId: m.workspace_id, userId: host.id, type: 'meeting', title: `${personName} ${RESPONSE_WORD[response]}: ${m.title}`, message: when, link: `${base}?tab=meetings&meet=${m.code}`, entityType: 'meeting', entityId: null });
  require('../services/mailTemplate').send('meeting.response', host.email, { first_name: host.first_name, person: personName, answer: RESPONSE_WORD[response], title: m.title, when }, { url: `${base}?tab=meetings&meet=${m.code}` }).catch((e) => { console.warn('[meeting response email] failed:', e && e.message); });
  return true;
}
async function rsvpOf(token) {
  let t;
  try { t = require('jsonwebtoken').verify(String(token || ''), process.env.JWT_ACCESS_SECRET); } catch { throw new AppError('This link has expired — ask the organiser to send the invitation again', 410); }
  if (t.k !== 'mrsvp') throw new AppError('This link doesn’t work', 400);
  const [[m]] = await pool.query("SELECT m.*, COALESCE(CONCAT(h.first_name, ' ', h.last_name), cp.display_name, '') AS host_name FROM meetings m LEFT JOIN users h ON h.id = m.host_id LEFT JOIN connect_principals cp ON cp.id = m.host_id WHERE m.id = ?", [t.m]);
  if (!m) throw new AppError('This meeting no longer exists', 404);
  const [[inv]] = await pool.query(
    `SELECT i.id, i.user_id, i.name, i.response, i.guest_token, i.email, u.first_name, u.last_name FROM meeting_invites i LEFT JOIN users u ON u.id = i.user_id
      WHERE i.meeting_id = ? AND (LOWER(i.email) = ? OR LOWER(u.email) = ?) LIMIT 1`, [m.id, t.to, t.to]);
  if (!inv || (!inv.user_id && !inv.guest_token)) throw new AppError('You’re no longer invited to this meeting', 403);
  return { m, inv, name: `${inv.first_name || ''} ${inv.last_name || ''}`.trim() || inv.name || inv.email || t.to };
}
const ANSWERS = ['yes', 'maybe', 'no'];
const stillOpen = (m) => { if (['ended', 'cancelled'].includes(m.status)) throw new AppError(m.status === 'cancelled' ? 'This meeting was cancelled' : 'This meeting is over', 409); };

// GET /meet/rsvp/:token  ·  POST /meet/rsvp/:token { response }  (no sign-in: the signed link is the key)
async function rsvpInfo(req, res, next) {
  try {
    const { m, inv, name } = await rsvpOf(req.params.token);
    res.json({ success: true, data: {
      title: m.title, hostName: m.host_name, name: name.split(' ')[0], response: inv.response === 'none' ? null : inv.response,
      when: m.starts_at ? `${mt.when(fromDb(m.starts_at), m.timezone)} · ${m.duration_min} min` : '',
      over: ['ended', 'cancelled'].includes(m.status), joinLink: linkOf(m, inv.guest_token),
    } });
  } catch (err) { next(err); }
}
async function rsvpSet(req, res, next) {
  try {
    const response = String(req.body?.response || '');
    if (!ANSWERS.includes(response)) throw new AppError('Choose accept, maybe or decline', 400);
    const { m, inv, name } = await rsvpOf(req.params.token);
    stillOpen(m);
    await saveResponse(m, inv, response, name);
    res.json({ success: true, data: { response } });
  } catch (err) { next(err); }
}
// POST /meet/:code/respond { response }  — signed in: my own invitation
async function respond(req, res, next) {
  try {
    const response = String(req.body?.response || '');
    if (!ANSWERS.includes(response)) throw new AppError('Choose accept, maybe or decline', 400);
    const m = await byCode(req.params.code, req);
    stillOpen(m);
    const [[inv]] = await pool.query('SELECT id, user_id, response, role FROM meeting_invites WHERE meeting_id = ? AND user_id = ?', [m.id, req.user.userId]);
    if (!inv) throw new AppError('You’re not invited to this meeting', 403);
    if (inv.role === 'host') throw new AppError('You’re the organiser', 400);
    await saveResponse(m, inv, response, `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || req.user.email || 'Someone');
    res.json({ success: true, message: 'Your answer was sent to the organiser', data: { response } });
  } catch (err) { next(err); }
}

async function invite(m, { to, name, token, startsAt, cancelled = false }) {
  const link = linkOf(m, token);
  const when = mt.when(startsAt, m.timezone);
  const repeats = mt.describe(recOf(m), startsAt, m.timezone);
  const rows = [['When', `${when} · ${m.duration_min} min`], ['Repeats', repeats ? repeats.replace(/^Repeats /, '') : ''], ['Where', `Allatone Connect ${m.audio_only ? 'audio call' : 'video meeting'}`], ['Host', m.host_name]];
  const vars = {
    first_name: String(name || '').trim().split(/\s+/)[0] || 'there', host_name: m.host_name, title: m.title, when, duration: `${m.duration_min} minutes`, description: m.description || '',
    link_note: token ? 'This link is personal — please don’t share it. Open it a minute early in Chrome, Edge or Safari to check your camera and microphone.'
      : 'Not signed in to Allatone? On the meeting page, enter your name and this email address — we’ll email you a code to join.',
  };
  // Durable delivery: enqueue instead of sending directly.
  // The worker processes the queue and calls mailTemplate.send().
  try {
    const emailDelivery = require('../services/emailDelivery');
    const icsContent = startsAt ? ics(m, startsAt, link, cancelled) : null;
    const payload = {
      key: cancelled ? 'meeting.invite:cancelled' : 'meeting.invite',
      to: to,
      vars: vars,
      opts: {
        rows: rows,
        url: cancelled ? '' : link,
        html: !cancelled && startsAt && to ? rsvpButtons(m, to) : '',
        attachments: startsAt ? [{ name: cancelled ? 'cancel.ics' : 'invite.ics', contentType: `text/calendar; method=${cancelled ? 'CANCEL' : 'REQUEST'}`, contentBase64: Buffer.isBuffer(icsContent) ? icsContent.toString('base64') : null }] : [],
      },
    };
    const idempotencyKey = `meeting-invite:${m.id}:${String(to).toLowerCase()}:${cancelled ? 'cancel' : 'invite'}:${startsAt ? new Date(startsAt).getTime() : 0}`;
    await emailDelivery.enqueue({
      meetingId: m.id,
      notificationType: cancelled ? 'meeting.invite.cancelled' : 'meeting.invite',
      recipientEmail: to,
      idempotencyKey: idempotencyKey,
      payload: payload,
    });
  } catch (e) {
    console.warn('[meeting invite email] enqueue failed for recipient (masked):', String(to || '').replace(/(^.).*(@.*)$/, '$1***$2'), ':', e && e.message);
  }

// ═══════════════════════════════════════════════════════════

}
// LIST / CREATE / EDIT / CANCEL
// ═══════════════════════════════════════════════════════════
async function config(req, res) {
  res.json({ success: true, data: { configured: lk.configured(), recording: lk.recordingsEnabled() } });
}

// GET /meet  — my meetings (host, invited, or in the chat it started from)
async function list(req, res, next) {
  try {
    const me = req.user.userId;
    const [rows] = await pool.query(
      `SELECT DISTINCT m.*, COALESCE(CONCAT(h.first_name, ' ', h.last_name), cp.display_name, '') AS host_name, i.role AS my_role, p.name AS project_name, cc.company_name, t.ticket_number,
              (m.status IN ('scheduled', 'live') AND (m.starts_at IS NULL OR m.starts_at + INTERVAL m.duration_min MINUTE > NOW() - INTERVAL 2 HOUR)) AS upcoming
         FROM meetings m LEFT JOIN users h ON h.id = m.host_id LEFT JOIN connect_principals cp ON cp.id = m.host_id
         LEFT JOIN projects p ON p.id = m.project_id LEFT JOIN tickets t ON t.id = m.ticket_id LEFT JOIN client_companies cc ON cc.id = m.company_id
         LEFT JOIN meeting_invites i ON i.meeting_id = m.id AND i.user_id = ?
         LEFT JOIN chat_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ? AND cm.left_at IS NULL
        WHERE m.workspace_id = ?
          AND (m.host_id = ? OR i.id IS NOT NULL OR cm.user_id IS NOT NULL)
          AND NOT (m.kind = 'instant' AND m.conversation_id IS NULL AND m.started_at IS NULL)   -- "New meeting" nobody entered
        ORDER BY COALESCE(m.starts_at, m.created_at) DESC LIMIT 200`, [me, me, req.user.workspaceId, me]);
    const all = rows.map((m) => shape(m, { myRole: m.host_id === me ? 'host' : m.my_role || 'attendee', upcoming: !!m.upcoming }));
    res.json({ success: true, data: {
      configured: lk.configured(), canCreate: can(req, 'meetings.create'),
      upcoming: all.filter((m) => m.upcoming).sort((a, b) => new Date(a.startsAt || 0) - new Date(b.startsAt || 0)),
      past: all.filter((m) => !m.upcoming).slice(0, 50),
    } });
  } catch (err) { next(err); }
}

// GET /meet/:code/details  — invitees (host / invited)
async function details(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    const role = await roleOf(m, req.user.userId);
    if (!role) throw new AppError('You’re not invited to this meeting', 403);
    const [inv] = await pool.query(
      `SELECT i.id, i.user_id, i.email, i.name, i.role, i.response, i.responded_at, ${isHost(role) ? 'i.guest_token' : 'NULL AS guest_token'},
              CONCAT(u.first_name, ' ', u.last_name) AS user_name, u.email AS user_email
         FROM meeting_invites i LEFT JOIN users u ON u.id = i.user_id WHERE i.meeting_id = ? ORDER BY i.role = 'host' DESC, user_name, i.name`, [m.id]);
    const [att] = await pool.query(`SELECT SUBSTRING_INDEX(identity, '~', 1) AS identity, MAX(name) AS name, MIN(joined_at) AS first_joined, MAX(COALESCE(left_at, NOW())) AS last_left FROM meeting_attendance WHERE meeting_id = ? AND ${SINCE_START} GROUP BY SUBSTRING_INDEX(identity, '~', 1)`, [m.id]);   // one line a person (any number of devices)
    res.json({ success: true, data: {
      meeting: shape(m, { myRole: role, canTeam: !!(req.user && (await notesAllowed(m, req.user.userId))) }),   // canTeam: agenda / notes
      invitees: inv.map((i) => ({ id: i.id, userId: i.user_id, name: i.user_name || i.name || i.email, email: i.user_email || i.email, role: i.role, guest: !i.user_id, response: i.response, respondedAt: i.responded_at ? fromDb(i.responded_at) : null, link: i.guest_token ? linkOf(m, i.guest_token) : undefined })),
      attendance: att.map((a) => ({ identity: a.identity, name: a.name, joinedAt: fromDb(a.first_joined), leftAt: fromDb(a.last_left) })),
      recordings: can(req, 'meeting_recordings.view') || can(req, 'retention.view') ? await recordings.list(m.id) : [],
      can: {
        create: can(req, 'meetings.create'), invite: can(req, 'meetings.notify'),
        watch: can(req, 'meeting_recordings.view') || can(req, 'retention.view'),
        deleteRecordings: mayDeleteRecordings(req, m),
      },
    } });
  } catch (err) { next(err); }
}

// Only the organiser deletes a meeting's recordings (with the permission);
// data-retention admins may delete any
const mayDeleteRecordings = (req, m) => (m.host_id === req.user?.userId && can(req, 'meeting_recordings.delete')) || can(req, 'retention.edit');
const needs = (req, key, msg) => { if (!can(req, key)) throw new AppError(msg, 403); };

// Create (used by POST /meet, "meet now" and recruitment interviews)
async function createMeeting({ host, title, description, startsAt, durationMin = 30, kind = 'scheduled', conversationId = null, interviewId = null, projectId = null, ticketId = null, companyId = null, invitees = [], guests = [], allowGuests = true, waitingRoom = true, sendInvites = true, timezone = mt.DEFAULT_TZ, recurrence = null, remindMin = null, audioOnly = false, workspaceId = LEGACY_WORKSPACE_ID }) {
  if (remindMin === null || remindMin === undefined) remindMin = (await reminderSettings(workspaceId)).remindMin;
  const id = uuidv4();
  let code;
  // The short code identifies a guest's link on its own, so it must not repeat
  // anywhere in the deployment (see sql/migrations/004).
  for (let i = 0; i < 5; i++) {
    code = newCode();
    const [[dup]] = await pool.query('SELECT id FROM meetings WHERE code = ?', [code]);
    if (!dup) break;
  }
  await pool.query(
    `INSERT INTO meetings (id, workspace_id, code, title, description, host_id, kind, conversation_id, interview_id, project_id, company_id, ticket_id, starts_at, duration_min, timezone, recurrence, remind_min, audio_only, allow_guests, waiting_room, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, workspaceId, code, title, description || null, host.id, kind, conversationId, interviewId, projectId, companyId, ticketId, startsAt ? toDb(startsAt) : null, durationMin,
      mt.zone(timezone), startsAt && recurrence ? JSON.stringify(recurrence) : null, remindMin, audioOnly ? 1 : 0, allowGuests ? 1 : 0, waitingRoom ? 1 : 0, kind === 'instant' && conversationId ? 'live' : 'scheduled']);
  await pool.query("INSERT INTO meeting_invites (id, meeting_id, user_id, role, response) VALUES (?, ?, ?, 'host', 'yes')", [uuidv4(), id, host.id]);
  const m = await byCode(code, { user: { workspaceId } });
  for (const u of invitees) {
    await pool.query("INSERT IGNORE INTO meeting_invites (id, meeting_id, user_id, role) VALUES (?, ?, ?, ?)", [uuidv4(), id, u.id, u.role === 'cohost' ? 'cohost' : 'attendee']);
    if (sendInvites) {
      const base = u.kind === 'staff' ? (u.role === 'intern' ? '/intern/chat' : '/chat') : '/portal/chat';
      notify.createNotification({ workspaceId: m.workspace_id, userId: u.id, type: 'meeting', title: `${host.name} invited you: ${title}`, message: startsAt ? `${mt.when(startsAt, timezone, false)}${recurrence ? ' · repeats' : ''}` : 'Now', link: `${base}?tab=meetings&meet=${code}`, entityType: 'meeting', entityId: null });
      if (u.email) await invite(m, { to: u.email, name: u.first_name || u.name, startsAt });
    }
  }
  const guestLinks = [];
  for (const g of guests) {
    const token = secretToken();
    await pool.query('INSERT INTO meeting_invites (id, meeting_id, email, name, role, guest_token) VALUES (?, ?, ?, ?, ?, ?)', [uuidv4(), id, g.email, g.name || null, 'attendee', token]);
    guestLinks.push({ email: g.email, link: linkOf(m, token) });
    if (sendInvites) await invite(m, { to: g.email, name: g.name, token, startsAt });
  }
  return { meeting: m, guestLinks };
}

// Invitees from the request: HRMS people this host may reach + outside emails
async function peopleFrom(req, me) {
  const ids = [...new Set((Array.isArray(req.body?.invitees) ? req.body.invitees : []).map(String))].filter((x) => x !== me.id).slice(0, 200);
  const users = [];
  for (const id of ids) {
    const u = await chat.who(id);
    if (!(await chat.canReach(me, u, req.user.workspaceId))) throw new AppError('You can’t invite one of these people', 403);
    users.push({ ...u, role: (req.body?.cohosts || []).includes(id) && u.kind === 'staff' ? 'cohost' : 'attendee' });
  }
  const guests = [];
  for (const g of (Array.isArray(req.body?.guests) ? req.body.guests : []).slice(0, 50)) {
    const email = clean(g?.email, 255).toLowerCase();
    if (!EMAIL.test(email)) throw new AppError(`“${email || 'a guest'}” isn’t an email address`, 400);
    if (!guests.some((x) => x.email === email)) guests.push({ email, name: clean(g?.name, 150) || null });
  }
  return { users, guests };
}

// The client company / project / ticket a meeting is about (must exist); a project
// fills in its company, and must belong to the company picked
async function linksFrom(req) {
  let projectId = req.body?.projectId ? String(req.body.projectId) : null;
  let ticketId = req.body?.ticketId ? String(req.body.ticketId) : null;
  let companyId = req.body?.companyId ? String(req.body.companyId) : null;
  if (projectId) {
    const [[p]] = await pool.query('SELECT id, company_id FROM projects WHERE id = ?', [projectId]);
    if (!p) throw new AppError('That project doesn’t exist', 400);
    if (companyId && p.company_id && p.company_id !== companyId) throw new AppError('That project belongs to another company', 400);
    companyId = companyId || p.company_id || null;
  }
  if (companyId) { const [[c]] = await pool.query('SELECT id FROM client_companies WHERE id = ?', [companyId]); if (!c) throw new AppError('Pick a company from the list', 400); }
  if (ticketId) {
    const [[t]] = await pool.query('SELECT id, project_id, ticket_number, status FROM tickets WHERE id = ?', [ticketId]);
    if (!t) throw new AppError('That ticket doesn’t exist', 400);
    // a finished ticket (resolved / closed / completed / rejected) takes no new meetings — reopen it first
    if (TICKET_DONE.includes(t.status)) throw new AppError(`${t.ticket_number} is ${t.status.replace('_', ' ')} — reopen the ticket to schedule a meeting`, 409);
    if (!projectId && t.project_id) projectId = t.project_id;
    if (!companyId && t.project_id) { const [[p]] = await pool.query('SELECT company_id FROM projects WHERE id = ?', [t.project_id]); companyId = p?.company_id || null; }
  }
  return { projectId, ticketId, companyId };
}

// POST /meet { title, description, startsAt, durationMin, invitees[], cohosts[], guests[{email,name}], allowGuests, waitingRoom, projectId?, ticketId? }
const REMIND_MAX = 24 * 60;   // up to a day ahead; 0 = no reminder

// ── Settings → Meetings: "Starting soon" reminders, one set per workspace ──
const REMIND_DEFAULTS = { remindMin: 5, remindEmail: true, remindNotify: true, remindHost: true };
const remindCache = new Map();   // workspaceId → { at, value }
async function reminderSettings(workspaceId) {
  if (!workspaceId) return { ...REMIND_DEFAULTS };
  const hit = remindCache.get(workspaceId);
  if (hit && Date.now() - hit.at < 30000) return hit.value;
  let value;
  try {
    const r = await workspaceSvc.meetingSettings(workspaceId);
    value = r
      ? { remindMin: Number(r.remind_min), remindEmail: !!r.remind_email, remindNotify: !!r.remind_notify, remindHost: !!r.remind_host }
      : { ...REMIND_DEFAULTS };
  } catch { value = { ...REMIND_DEFAULTS }; }
  remindCache.set(workspaceId, { at: Date.now(), value });
  return value;
}
const canEditMeetingSettings = (req) => can(req, 'settings.edit') || req.user?.workspaceRole === 'WORKSPACE_ADMIN';
// GET /meet/settings  — everyone (the schedule form starts with the default)
async function getSettings(req, res, next) {
  try {
    res.json({ success: true, data: { ...(await reminderSettings(req.user.workspaceId)), canEdit: canEditMeetingSettings(req) } });
  } catch (err) { next(err); }
}
// PUT /meet/settings { remindMin, remindEmail, remindNotify, remindHost }
async function saveSettings(req, res, next) {
  try {
    if (!canEditMeetingSettings(req)) throw new AppError('You can’t change meeting settings', 403);
    const b = req.body || {};
    const min = Number(b.remindMin);
    if (!Number.isInteger(min) || min < 0 || min > REMIND_MAX) throw new AppError(`Reminder: 0 to ${REMIND_MAX} minutes`, 400);
    await workspaceSvc.saveMeetingSettings(req.user.workspaceId, {
      remindMin: min, remindEmail: b.remindEmail !== false, remindNotify: b.remindNotify !== false,
      remindHost: b.remindHost !== false, updatedBy: req.user.userId,
    });
    remindCache.delete(req.user.workspaceId);
    res.json({ success: true, data: await reminderSettings(req.user.workspaceId) });
  } catch (err) { next(err); }
}
// time zone, repeat, reminder, audio only, emails — from the schedule form
function optionsFrom(req, startsAt, current = null) {
  const b = req.body || {};
  const timezone = b.timezone !== undefined ? b.timezone : current?.timezone;
  if (b.timezone !== undefined && !mt.zoneOk(timezone)) throw new AppError('Choose a valid time zone', 400);
  const tz = mt.zone(timezone);
  let recurrence;
  try { recurrence = b.recurrence !== undefined ? (startsAt ? mt.recurrenceFrom(b.recurrence, startsAt, tz) : null) : undefined; } catch (e) { throw new AppError(e.message, e.statusCode || 400); }
  const remindMin = b.remindMin !== undefined ? Number(b.remindMin) : undefined;
  if (remindMin !== undefined && (!Number.isInteger(remindMin) || remindMin < 0 || remindMin > REMIND_MAX)) throw new AppError(`Reminder: 0 to ${REMIND_MAX} minutes before`, 400);
  return { timezone: tz, recurrence, remindMin, audioOnly: typeof b.audioOnly === 'boolean' ? b.audioOnly : undefined, sendInvites: b.sendInvites !== false };
}

async function create(req, res, next) {
  try {
    requireLiveKit();
    const me = await chat.who(req.user.userId);
    if (me.kind !== 'staff') throw new AppError('Only staff can schedule meetings', 403);
    const title = clean(req.body?.title, 200);
    needs(req, 'meetings.create', 'Your role can’t schedule meetings — ask your administrator');
    if (title.length < 2) throw new AppError('Give the meeting a title', 400);
    const startsAt = req.body?.startsAt ? new Date(req.body.startsAt) : null;
    if (startsAt && Number.isNaN(startsAt.getTime())) throw new AppError('Choose a valid date and time', 400);
    if (startsAt && startsAt.getTime() < Date.now() - 10 * 60000) throw new AppError('That time has already passed', 400);
    const durationMin = Math.min(600, Math.max(5, Math.round(Number(req.body?.durationMin) || 30)));
    const { users, guests } = await peopleFrom(req, me);
    if (guests.length) needs(req, 'meetings.notify', 'Your role can’t invite outside guests — ask your administrator');
    const { projectId, ticketId, companyId } = await linksFrom(req);
    let conv = null;
    if (req.body?.conversationId) {
      const [[c]] = await pool.query(
        'SELECT c.id, c.kind, c.name FROM chat_conversations c INNER JOIN chat_members m ON m.conversation_id = c.id AND m.user_id = ? AND m.left_at IS NULL WHERE c.id = ? AND c.workspace_id = ?', [me.id, String(req.body.conversationId), req.user.workspaceId]);
      if (!c) throw new AppError('Chat not found', 404);
      conv = c;
    }
    const o = optionsFrom(req, startsAt);
    const { meeting, guestLinks } = await createMeeting({
      host: me, title, description: clean(req.body?.description, 2000), startsAt, durationMin, kind: startsAt ? 'scheduled' : 'instant',
      projectId, ticketId, companyId, conversationId: conv?.id || null, invitees: users, guests, allowGuests: req.body?.allowGuests !== false, waitingRoom: req.body?.waitingRoom !== false,
      timezone: o.timezone, recurrence: o.recurrence || null, remindMin: o.remindMin, audioOnly: !!o.audioOnly, sendInvites: o.sendInvites,
      workspaceId: req.user.workspaceId,
    });
    if (conv) await postToChat(conv.id, me, `${me.name} scheduled a meeting`, meeting.id);
    else if (startsAt) {
      const g = await projectGroupFor(projectId, me.id, users.map((u) => u.id)).catch(() => null);
      if (g) await postToChat(g, me, `${me.name} scheduled a meeting`, meeting.id).catch(() => {});
    }
    const n = users.length + guests.length;
    res.status(201).json({ success: true, message: n ? `Meeting ${startsAt ? 'scheduled' : 'started'} — ${n} ${o.sendInvites ? `invitation${n === 1 ? '' : 's'} sent` : `${n === 1 ? 'person' : 'people'} added (no emails)`}` : 'Meeting created', data: { meeting: shape(meeting, { myRole: 'host' }), guestLinks } });
  } catch (err) { next(err); }
}

// PATCH /meet/:code { title, description, startsAt, durationMin, allowGuests, waitingRoom, invitees[], guests[] (added) }
//   reschedule: true — a meeting that is over (ended / cancelled) gets a new time: the same
//   meeting and link, back to "scheduled"; everyone invited gets the new time. One started
//   on the spot (instant) becomes a scheduled meeting; a past one nobody joined just moves
async function update(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    const role = await roleOf(m, req.user.userId);
    if (!isHost(role)) throw new AppError('Only the host can change the meeting', 403);
    const reschedule = req.body?.reschedule === true && ['ended', 'cancelled'].includes(m.status);
    if (['ended', 'cancelled'].includes(m.status) && !reschedule) throw new AppError('This meeting is over — reschedule it to meet again', 409);
    const sets = []; const vals = [];
    if (reschedule) {
      const at = req.body?.startsAt ? new Date(req.body.startsAt) : null;
      if (!at || Number.isNaN(at.getTime())) throw new AppError('Pick the new date and time', 400);
      if (at.getTime() < Date.now() - 60000) throw new AppError('Pick a time that hasn’t passed', 400);
      sets.push("status = 'scheduled'", 'started_at = NULL', 'ended_at = NULL');
    }
    if (req.body?.reschedule === true && m.kind === 'instant' && m.status !== 'live' && req.body?.startsAt) sets.push("kind = 'scheduled'");
    if (req.body?.title !== undefined) { const t = clean(req.body.title, 200); if (t.length < 2) throw new AppError('Give the meeting a title', 400); sets.push('title = ?'); vals.push(t); }
    if (req.body?.description !== undefined) { sets.push('description = ?'); vals.push(clean(req.body.description, 2000) || null); }
    let moved = false;
    if (req.body?.startsAt !== undefined) {
      const d = new Date(req.body.startsAt);
      if (Number.isNaN(d.getTime())) throw new AppError('Choose a valid date and time', 400);
      if (toDb(d) !== (m.starts_at ? toDb(fromDb(m.starts_at)) : null)) { sets.push('starts_at = ?', 'reminded_at = NULL'); vals.push(toDb(d)); moved = true; }
    }
    if (req.body?.durationMin !== undefined) { sets.push('duration_min = ?'); vals.push(Math.min(600, Math.max(5, Math.round(Number(req.body.durationMin) || 30)))); }
    const o = optionsFrom(req, req.body?.startsAt !== undefined ? new Date(req.body.startsAt) : fromDb(m.starts_at), m);
    if (req.body?.timezone !== undefined) { sets.push('timezone = ?'); vals.push(o.timezone); }
    if (o.recurrence !== undefined) { sets.push('recurrence = ?'); vals.push(o.recurrence ? JSON.stringify(o.recurrence) : null); }
    if (o.remindMin !== undefined && o.remindMin !== m.remind_min) { sets.push('remind_min = ?', 'reminded_at = NULL'); vals.push(o.remindMin); }
    if (o.audioOnly !== undefined) { sets.push('audio_only = ?'); vals.push(o.audioOnly ? 1 : 0); }
    if (typeof req.body?.allowGuests === 'boolean') { sets.push('allow_guests = ?'); vals.push(req.body.allowGuests ? 1 : 0); }
    if (typeof req.body?.waitingRoom === 'boolean') { sets.push('waiting_room = ?'); vals.push(req.body.waitingRoom ? 1 : 0); }
    if (req.body?.projectId !== undefined || req.body?.ticketId !== undefined || req.body?.companyId !== undefined) {
      const { projectId, ticketId, companyId } = await linksFrom(req);
      sets.push('project_id = ?', 'ticket_id = ?', 'company_id = ?'); vals.push(projectId, ticketId, companyId);
    }
    if (sets.length) await pool.query(`UPDATE meetings SET ${sets.join(', ')} WHERE id = ?`, [...vals, m.id]);
    const me = await chat.who(req.user.userId);
    const { users, guests } = await peopleFrom(req, me);
    if (guests.length) needs(req, 'meetings.notify', 'Your role can’t invite outside guests — ask your administrator');
    const fresh = await byCode(m.code);
    const startsAt = fromDb(fresh.starts_at);
    for (const u of users) {
      const [r] = await pool.query('INSERT IGNORE INTO meeting_invites (id, meeting_id, user_id, role) VALUES (?, ?, ?, ?)', [uuidv4(), m.id, u.id, u.role]);
      if (r.affectedRows) { notify.createNotification({ workspaceId: m.workspace_id, userId: u.id, type: 'meeting', title: `${me.name} invited you: ${fresh.title}`, message: 'Allatone Connect meeting', link: `${baseOf(u)}?tab=meetings&meet=${m.code}`, entityType: 'meeting', entityId: null }); if (u.email && o.sendInvites) await invite(fresh, { to: u.email, name: u.first_name, startsAt }); }
    }
    for (const g of guests) {
      const [[dup]] = await pool.query('SELECT id FROM meeting_invites WHERE meeting_id = ? AND email = ?', [m.id, g.email]);
      if (dup) continue;
      const token = secretToken();
      await pool.query('INSERT INTO meeting_invites (id, meeting_id, email, name, role, guest_token) VALUES (?, ?, ?, ?, ?, ?)', [uuidv4(), m.id, g.email, g.name, 'attendee', token]);
      if (o.sendInvites) await invite(fresh, { to: g.email, name: g.name, token, startsAt });
    }
    if (moved) {
      // a new time: earlier answers no longer hold, everyone is asked again
      await pool.query("UPDATE meeting_invites SET response = 'none', responded_at = NULL WHERE meeting_id = ? AND role <> 'host' AND response <> 'none'", [fresh.id]);
    }
    if (moved) {   // the chat / project group that has its card: the new time there too
      const g = await chatOfMeeting(fresh).catch(() => null);
      if (g) await postToChat(g, me, `${me.name} ${reschedule ? 'rescheduled' : 'moved'} the meeting`, fresh.id).catch(() => {});
    }
    if (moved) {   // tell everyone the new time
      const [inv] = await pool.query('SELECT i.user_id, i.email, i.name, i.guest_token, u.email AS user_email, u.first_name FROM meeting_invites i LEFT JOIN users u ON u.id = i.user_id WHERE i.meeting_id = ? AND i.role <> \'host\'', [m.id]);
      for (const i of inv) {
        if (i.user_id) notify.createNotification({ workspaceId: m.workspace_id, userId: i.user_id, type: 'meeting', title: `${reschedule ? 'Rescheduled' : 'New time'}: ${fresh.title}`, message: mt.when(startsAt, fresh.timezone, false), link: `${baseOf(await chat.who(i.user_id))}?tab=meetings&meet=${m.code}`, entityType: 'meeting', entityId: null });
        const to = i.user_email || i.email;
        if (to) await invite(fresh, { to, name: i.first_name || i.name, token: i.guest_token, startsAt });
      }
    }
    res.json({ success: true, message: reschedule ? 'Meeting rescheduled — everyone invited has the new time' : 'Meeting updated', data: shape(fresh, { myRole: role }) });
  } catch (err) { next(err); }
}

// DELETE /meet/:code  — cancel (everyone is told)
async function cancel(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    if (!isHost(await roleOf(m, req.user.userId))) throw new AppError('Only the host can cancel the meeting', 403);
    if (m.status === 'cancelled') return res.json({ success: true });
    await pool.query("UPDATE meetings SET status = 'cancelled' WHERE id = ?", [m.id]);
    await lk.endRoom(roomOf(m)).catch(() => {});
    try { require('../services/emailDelivery').cancelPending(m.id); } catch (e) { console.warn('cancel pending email:', e && e.message); }
    const [inv] = await pool.query("SELECT i.user_id, i.email, i.name, u.email AS user_email, u.first_name FROM meeting_invites i LEFT JOIN users u ON u.id = i.user_id WHERE i.meeting_id = ? AND i.role <> 'host'", [m.id]);
    for (const i of inv) {
      if (i.user_id) notify.createNotification({ workspaceId: m.workspace_id, userId: i.user_id, type: 'meeting', title: `Cancelled: ${m.title}`, message: `${m.host_name} cancelled the meeting`, link: '/chat?tab=meetings', entityType: 'meeting', entityId: null });
      const to = i.user_email || i.email;
      if (to && m.starts_at) await invite(m, { to, name: i.first_name || i.name, startsAt: fromDb(m.starts_at), cancelled: true });
    }
    res.json({ success: true, message: 'Meeting cancelled — everyone was told' });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════
// MEET NOW (from a group / channel)
// ═══════════════════════════════════════════════════════════
// A meeting card in the chat ("… started / scheduled a meeting")
async function postToChat(conversationId, me, text, meetingId) {
  const [r] = await pool.query("INSERT INTO chat_messages (created_at, conversation_id, sender_id, kind, body, meeting_id) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, 'meeting', ?, ?)", [conversationId, me.id, text, meetingId]);
  await pool.query('UPDATE chat_conversations SET last_message_id = ?, last_message_at = (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE) WHERE id = ?', [r.insertId, conversationId]);
  await pool.query('UPDATE chat_members SET last_read_id = GREATEST(last_read_id, ?) WHERE conversation_id = ? AND user_id = ?', [r.insertId, conversationId, me.id]);
  const [[row]] = await pool.query('SELECT * FROM chat_messages WHERE id = ?', [r.insertId]);
  const [msg] = await chat.shapeMessages([row]);
  const members = await live.members(conversationId);
  live.emitToUsers(members, 'message:new', msg);
  return members;
}

// A meeting for a project → its card in the project's Connect group too, when the organiser
// and at least one person invited are in that group (members see the time and join from it)
async function projectGroupFor(projectId, hostId, inviteeIds) {
  if (!projectId) return null;
  const [[g]] = await pool.query('SELECT id FROM chat_conversations WHERE project_id = ? AND archived_at IS NULL', [projectId]);
  if (!g) return null;
  const [rows] = await pool.query('SELECT user_id FROM chat_members WHERE conversation_id = ? AND left_at IS NULL', [g.id]);
  const inGroup = new Set(rows.map((r) => r.user_id));
  return inGroup.has(hostId) && inviteeIds.some((id) => inGroup.has(id)) ? g.id : null;
}
// where a meeting's card lives: the chat it was made in, else its project's group
async function chatOfMeeting(m) {
  if (m.conversation_id) return m.conversation_id;
  const [inv] = await pool.query('SELECT user_id FROM meeting_invites WHERE meeting_id = ? AND user_id IS NOT NULL', [m.id]);
  return projectGroupFor(m.project_id, m.host_id, inv.map((r) => r.user_id).filter((u) => u !== m.host_id));
}

async function meetNow(req, res, next) {
  try {
    requireLiveKit();
    needs(req, 'meetings.create', 'Your role can’t start meetings — ask your administrator');
    const me = await chat.who(req.user.userId);
    const cid = String(req.body?.conversationId || '');
    let conv = null;
    if (cid) {
      const [[c]] = await pool.query(
        `SELECT c.id, c.kind, c.name FROM chat_conversations c INNER JOIN chat_members m ON m.conversation_id = c.id AND m.user_id = ? AND m.left_at IS NULL WHERE c.id = ? AND c.workspace_id = ?`, [me.id, cid, req.user.workspaceId]);
      if (!c) throw new AppError('Chat not found', 404);
      conv = c;
      // one live meeting per chat — join it instead
      const [[running]] = await pool.query("SELECT code FROM meetings WHERE conversation_id = ? AND workspace_id = ? AND status = 'live' AND created_at > NOW() - INTERVAL 12 HOUR ORDER BY created_at DESC LIMIT 1", [c.id, req.user.workspaceId]);
      if (running) return res.json({ success: true, data: { code: running.code, joined: true } });
    } else if (me.kind !== 'staff') throw new AppError('Start a meeting from a chat', 403);
    const title = conv ? (conv.kind === 'channel' ? `#${conv.name}` : conv.kind === 'direct' ? `${me.name}’s call` : conv.name || 'Meeting') : clean(req.body?.title, 200) || `${me.name}’s meeting`;
    const { meeting } = await createMeeting({ host: me, title, kind: 'instant', conversationId: conv?.id || null, allowGuests: !conv, waitingRoom: true, sendInvites: false, workspaceId: req.user.workspaceId });
    if (conv) {
      const members = await postToChat(conv.id, me, `${me.name} started a meeting`, meeting.id);
      // quiet: a 1:1 call turning into a meeting — the people are rung instead (pull)
      if (req.body?.quiet !== true) live.emitToUsers(members.filter((u) => u !== me.id), 'meet:started', { code: meeting.code, title, from: { id: me.id, name: me.name }, conversationId: conv.id });
    }
    res.status(201).json({ success: true, data: { code: meeting.code } });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════
// JOIN (public page — signed in or not)
// ═══════════════════════════════════════════════════════════
// GET /meet/:code  — what the join page shows
async function info(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    const role = req.user ? await roleOf(m, req.user.userId) : null;
    let guest = null;
    if (req.query.t) {
      const [[i]] = await pool.query('SELECT name, email FROM meeting_invites WHERE meeting_id = ? AND guest_token = ?', [m.id, String(req.query.t)]);
      if (i) guest = { name: i.name || '', email: i.email };
    }
    res.json({ success: true, data: {
      code: m.code, title: m.title, hostName: m.host_name, status: m.status, kind: m.kind, startsAt: fromDb(m.starts_at), durationMin: m.duration_min,
      allowGuests: !!m.allow_guests, waitingRoom: !!m.waiting_room, configured: lk.configured(), canRecord: lk.recordingsEnabled() && can(req, 'meeting_recordings.create'), canEnd: can(req, 'meetings.edit'), canInvite: can(req, 'meetings.notify'),
      canNotes: !!(role && req.user && (await notesAllowed(m, req.user.userId))),
      audioOnly: !!m.audio_only, repeats: mt.describe(recOf(m), fromDb(m.starts_at), m.timezone) || null, timezone: mt.zone(m.timezone),
      me: req.user ? { name: `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim(), invited: !!role, role } : null,
      guest,
    } });
  } catch (err) { next(err); }
}

// this device's own identity in the room: "<user id>~<device>" (the app keeps a
// device id; a rejoin from the same device replaces its old connection, another
// device — laptop + phone — joins next to it)
const deviceOf = (req) => String(req.body?.device || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) || crypto.randomBytes(4).toString('hex');
const identityFor = (userId, req) => `${userId}~${deviceOf(req)}`;
async function pass(m, { identity, name, role, guest }) {
  return { token: await lk.token({ room: roomOf(m), identity, name, role, guest }), url: lk.url(), role, meeting: { code: m.code, title: m.title, id: m.id } };
}
function checkOpen(m, role) {
  if (m.status === 'cancelled') throw new AppError('This meeting was cancelled', 410);
  if (m.status === 'ended' && !isHost(role)) throw new AppError('This meeting has ended', 410);
}

// POST /meet/:code/join { t? }  — invited people (signed in) or a personal guest link
async function join(req, res, next) {
  try {
    requireLiveKit();
    const m = await byCode(req.params.code, req);
    const role = req.user ? await roleOf(m, req.user.userId) : null;
    checkOpen(m, role);
    if (role) {
      if (m.status === 'ended') await pool.query("UPDATE meetings SET status = 'live', ended_at = NULL WHERE id = ?", [m.id]);   // the host starts it again (checkOpen: hosts only)
      const name = `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || req.user.email;
      return res.json({ success: true, data: await pass(m, { identity: identityFor(req.user.userId, req), name, role }) });
    }
    if (req.body?.t) {
      const [[i]] = await pool.query('SELECT id, name, email FROM meeting_invites WHERE meeting_id = ? AND guest_token = ? AND user_id IS NULL', [m.id, String(req.body.t)]);
      if (!i) throw new AppError('This personal link isn’t valid any more', 403);
      const name = clean(req.body?.name, 100) || i.name || i.email.split('@')[0];
      if (!i.name && req.body?.name) await pool.query('UPDATE meeting_invites SET name = ? WHERE id = ?', [name, i.id]);
      return res.json({ success: true, data: await pass(m, { identity: `guest:${i.id}`, name, role: 'attendee', guest: true }) });
    }
    res.json({ success: true, data: { needsKnock: true, allowGuests: !!m.allow_guests } });
  } catch (err) { next(err); }
}

// POST /meet/:code/knock { name }  — someone with only the link
const knockRate = new Map();
async function knock(req, res, next) {
  try {
    requireLiveKit();
    const ip = req.ip || 'x';
    const r = knockRate.get(ip) || { n: 0, at: Date.now() };
    if (Date.now() - r.at > 10 * 60000) { r.n = 0; r.at = Date.now(); }
    r.n += 1; knockRate.set(ip, r);
    if (r.n > 20) throw new AppError('Too many tries — wait a few minutes', 429);
    const m = await byCode(req.params.code, req);
    checkOpen(m, null);
    if (!m.allow_guests && !req.skipWaiting) throw new AppError('This meeting is for invited people only — ask the host for an invitation', 403);
    const name = clean(req.body?.name, 100);
    if (name.length < 2) throw new AppError('Enter your name', 400);
    const email = clean(req.body?.email, 255).toLowerCase();
    if (email && !EMAIL.test(email)) throw new AppError('Enter a valid email address', 400);
    const id = uuidv4(); const secret = secretToken();
    const status = m.waiting_room && !req.skipWaiting ? 'waiting' : 'admitted';
    await pool.query('INSERT INTO meeting_knocks (id, meeting_id, name, email, secret, status) VALUES (?, ?, ?, ?, ?, ?)', [id, m.id, name, email || null, secret, status]);
    if (status === 'admitted') return res.json({ success: true, data: { knockId: id, secret, status, ...(await pass(m, { identity: `guest:${id}`, name, role: 'attendee', guest: true })) } });
    // tell the hosts
    const [hosts] = await pool.query("SELECT user_id FROM meeting_invites WHERE meeting_id = ? AND role IN ('host', 'cohost') AND user_id IS NOT NULL", [m.id]);
    live.emitToUsers(hosts.map((h) => h.user_id), 'meet:knock', { code: m.code, knockId: id, name, email: email || null });
    for (const h of hosts) {
      notify.createNotification({ workspaceId: m.workspace_id, userId: h.user_id, type: 'chat', title: `${name} asked to join ${m.title}`, message: email || 'Waiting in the lobby', link: `/meet/${m.code}`, entityType: 'meeting_knock', entityId: null }).catch(() => {});
    }
    res.status(202).json({ success: true, data: { knockId: id, secret, status } });
  } catch (err) { next(err); }
}

// GET /meet/:code/knock/:id?secret=  — the waiting guest asks "am I in?"
async function knockStatus(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    const [[k]] = await pool.query('SELECT * FROM meeting_knocks WHERE id = ? AND meeting_id = ?', [req.params.id, m.id]);
    if (!k || !crypto.timingSafeEqual(Buffer.from(String(req.query.secret || '').padEnd(43).slice(0, 43)), Buffer.from(k.secret))) throw new AppError('Request not found', 404);
    await pool.query('UPDATE meeting_knocks SET last_seen = NOW() WHERE id = ?', [k.id]);
    if (k.status === 'admitted' && !['ended', 'cancelled'].includes(m.status)) return res.json({ success: true, data: { status: 'admitted', ...(await pass(m, { identity: `guest:${k.id}`, name: k.name, role: 'attendee', guest: true })) } });
    res.json({ success: true, data: { status: m.status === 'ended' || m.status === 'cancelled' ? 'closed' : k.status } });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════
// HOST CONTROLS
// ═══════════════════════════════════════════════════════════
async function hostOnly(req) {
  const m = await byCode(req.params.code, req);
  const role = await roleOf(m, req.user.userId);
  if (!isHost(role)) throw new AppError('Only the host can do this', 403);
  return m;
}

// GET /meet/:code/knocks
async function knocks(req, res, next) {
  try {
    const m = await hostOnly(req);
    const [rows] = await pool.query("SELECT id, name, email, created_at FROM meeting_knocks WHERE meeting_id = ? AND status = 'waiting' AND last_seen > NOW() - INTERVAL 30 SECOND ORDER BY created_at", [m.id]);
    res.json({ success: true, data: rows.map((r) => ({ id: r.id, name: r.name, email: r.email, at: fromDb(r.created_at) })) });
  } catch (err) { next(err); }
}
// POST /meet/:code/knocks/:id { admit }
async function decide(req, res, next) {
  try {
    const m = await hostOnly(req);
    const admit = req.body?.admit !== false;
    const [r] = await pool.query("UPDATE meeting_knocks SET status = ?, decided_by = ? WHERE id = ? AND meeting_id = ? AND status = 'waiting'", [admit ? 'admitted' : 'denied', req.user.userId, req.params.id, m.id]);
    if (!r.affectedRows) throw new AppError('Already decided', 409);
    const [hosts] = await pool.query("SELECT user_id FROM meeting_invites WHERE meeting_id = ? AND role IN ('host', 'cohost') AND user_id IS NOT NULL", [m.id]);
    live.emitToUsers(hosts.map((h) => h.user_id), 'meet:knock:done', { code: m.code, knockId: req.params.id });
    res.json({ success: true, message: admit ? 'Let in' : 'Turned away' });
  } catch (err) { next(err); }
}
// POST /meet/:code/mute { identity } · /remove { identity }
async function muteSomeone(req, res, next) {
  try {
    const m = await hostOnly(req);
    const ok = await lk.mute(roomOf(m), String(req.body?.identity || ''));
    res.json({ success: true, message: ok ? 'Muted' : 'Their microphone is already off' });
  } catch (err) { next(new AppError('Couldn’t mute them', 502)); }
}
// ═══════════════════════════════════════════════════════════
// PULL SOMEONE IN — anyone from the Allatone team in the meeting rings
// colleagues: they become invited (straight in, no waiting room) and get
// a ringing pop-up (+ a bell if they're away). A 1:1 call that grows
// into a meeting uses this too (fromCall).
// POST /meet/:code/pull { userIds, fromCall } · POST /meet/:code/ring-answer { fromId, accepted }
// ═══════════════════════════════════════════════════════════
async function pull(req, res, next) {
  try {
    requireLiveKit();
    const m = await byCode(req.params.code, req);
    if (['ended', 'cancelled'].includes(m.status)) throw new AppError('This meeting has ended', 410);
    const me = await chat.who(req.user.userId);
    if (me?.kind !== 'staff' || !(await roleOf(m, me.id))) throw new AppError('Only the Sellspark team in this meeting can add people', 403);
    const ids = [...new Set((Array.isArray(req.body?.userIds) ? req.body.userIds : []).map(String))].filter((x) => x && x !== me.id).slice(0, 20);
    if (!ids.length) throw new AppError('Pick who to add', 400);
    const added = [];
    for (const id of ids) {
      const them = await chat.who(id);
      if (!them || !them.is_active || !(await chat.canReach(me, them, req.user.workspaceId))) continue;
      const [[inv]] = await pool.query('SELECT id FROM meeting_invites WHERE meeting_id = ? AND user_id = ?', [m.id, id]);
      if (!inv) await pool.query("INSERT INTO meeting_invites (id, meeting_id, user_id, role, response) VALUES (?, ?, ?, 'attendee', 'yes')", [uuidv4(), m.id, id]);
      added.push(them);
    }
    if (!added.length) throw new AppError('You can’t add these people', 403);
    // history: a meeting card in my 1:1 chat with each of them (Join while
    // it runs, "Ended · N min" after) — unless the meeting's own chat
    // already has them (e.g. the other person of a call that became a meeting)
    for (const u of added) {
      try {
        if (m.conversation_id) {
          const [[inConv]] = await pool.query('SELECT 1 AS ok FROM chat_members WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL', [m.conversation_id, u.id]);
          if (inConv) continue;
        }
        const { id: cid } = await chat.directWith(me.id, u.id, { showBoth: true, workspaceId: req.user.workspaceId });
        await postToChat(cid, me, `${me.name} called ${u.name.split(' ')[0]} into a meeting`, m.id);
      } catch (e) { console.warn('pull history:', e.message); }
    }
    live.emitToUsers(added.map((u) => u.id), 'meet:ring', { code: m.code, title: m.title, from: { id: me.id, name: me.name }, fromCall: !!req.body?.fromCall, conversationId: m.conversation_id || null });
    require('../services/pushService').ring(added.map((u) => u.id), { kind: 'meet', id: m.code, title: me.name, body: `is calling you into “${m.title || 'a meeting'}”`, link: `/meet/${m.code}` }).catch(() => {});
    for (const u of added) {
      notify.createNotification({ workspaceId: m.workspace_id, userId: u.id, type: 'chat', title: `${me.name} is calling you into a meeting`, message: m.title, link: `/meet/${m.code}`, entityType: 'meeting', entityId: null }).catch(() => {});
    }
    res.json({ success: true, message: `Calling ${added.map((u) => u.name.split(' ')[0]).join(', ')}…`, data: { added: added.map((u) => ({ id: u.id, name: u.name })) } });
  } catch (err) { next(err); }
}
async function ringAnswer(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    const me = await chat.who(req.user.userId);
    const to = String(req.body?.fromId || '');
    if (to) live.emitToUsers([to], 'meet:ring:answer', { code: m.code, name: me?.name || 'Someone', accepted: !!req.body?.accepted, busy: !req.body?.accepted && !!req.body?.busy });
    res.json({ success: true });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════
// MEETING CHAT — saved with the meeting, files too, for everyone in the
// room (staff and outside guests). In the room people prove who they are
// with their meeting pass (x-meet-token); afterwards the invited Allatone
// team reads it on the meeting page (signed in). New messages reach the
// room as a LiveKit data message (topic 'allatone-chat').
// GET/POST /meet/:code/chat · GET /meet/:code/chat/:id/file[?download=1]
// ═══════════════════════════════════════════════════════════
const MEET_FILE_MAX = 25 * 1024 * 1024;
const CHAT_BUCKET = () => process.env.ATTACHMENTS_BUCKET || 'hrms-attachments';
const objectStore = require('../services/objectStorage');
async function chatWho(req, m) {
  const pass = req.get('x-meet-token') || req.query.mt;
  if (pass) {
    try {
      const p = await lk.verifyPass(pass);
      // the pass must be for THIS meeting AND this workspace's room
      if (p.room === roomOf(m)) {
        const guest = String(p.identity).startsWith('guest:');
        const id = guest ? p.identity : lk.uidOf(p.identity);   // chat is per person, not per device
        return { identity: id, name: p.name, userId: guest ? null : id };
      }
    } catch { /* forged / expired → try the sign-in */ }
  }
  if (req.user && (await roleOf(m, req.user.userId))) {
    const u = await chat.who(req.user.userId);
    return { identity: u.id, name: u.name, userId: u.id };
  }
  throw new AppError('Only people in this meeting can see its chat', 403);
}
const shapeMsg = (r) => ({
  id: Number(r.id), identity: r.sender_identity, name: r.sender_name, body: r.body, at: fromDb(r.created_at),
  to: r.to_identity || null, toName: r.to_name || null, system: r.sender_identity === 'system',
  file: r.object_name ? { name: r.file_name, type: r.file_type, size: r.file_size } : null,
});
// "Rahul joined" / "Rahul left" in the meeting chat (not the recorder)
async function chatLine(m, p, what) {
  try {
    if (!p?.identity || /^EG_/.test(p.identity) || Number(p.kind) === 3) return;
    const [ins] = await pool.query("INSERT INTO meeting_messages (created_at, meeting_id, sender_identity, body) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, 'system', ?)", [m.id, `${p.name || 'Someone'} ${what}`]);
    const [[row]] = await pool.query('SELECT * FROM meeting_messages WHERE id = ?', [ins.insertId]);
    await lk.broadcast(roomOf(m), 'allatone-chat', shapeMsg(row));
  } catch (e) { /* the chat line is a nicety */ }
}
async function chatList(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    const me = await chatWho(req, m);
    // private messages: only the two people see them
    const [rows] = await pool.query('SELECT * FROM meeting_messages WHERE meeting_id = ? AND (to_identity IS NULL OR to_identity = ? OR sender_identity = ?) ORDER BY id LIMIT 2000', [m.id, me.identity, me.identity]);
    res.json({ success: true, data: { me: me.identity, messages: rows.map(shapeMsg) } });
  } catch (err) { next(err); }
}
async function chatSend(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    if (['ended', 'cancelled'].includes(m.status)) throw new AppError('This meeting has ended — its chat is read-only', 410);
    const me = await chatWho(req, m);
    const text = String(req.body?.text || '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
    const to = String(req.body?.to || '').slice(0, 80) || null;   // a private message to one person
    if (to && to === me.identity) throw new AppError('Pick someone else for a private message', 400);
    const toName = to ? String(req.body?.toName || '').slice(0, 150) || null : null;
    const f = req.file;
    if (!text && !f) throw new AppError('Write something or attach a file', 400);
    let file = {};
    if (f) {
      if (!objectStore.isConfigured()) throw new AppError('Sharing files needs Oracle storage — it isn’t set up', 503);
      const safe = String(f.originalname || 'file').replace(/[^\w.\- ()]/g, '_').slice(-120);
      const objectName = `meetings/${m.code}/${Date.now()}-${safe}`;
      await objectStore.ensureBucket(CHAT_BUCKET());
      await objectStore.putObject(CHAT_BUCKET(), objectName, f.buffer, f.mimetype);
      file = { name: String(f.originalname || 'file').slice(0, 255), type: String(f.mimetype || '').slice(0, 120), size: f.size, bucket: CHAT_BUCKET(), objectName };
    }
    const [ins] = await pool.query(
      'INSERT INTO meeting_messages (created_at, meeting_id, sender_identity, sender_name, to_identity, to_name, body, file_name, file_type, file_size, bucket, object_name) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [m.id, me.identity, me.name, to, toName, text || null, file.name || null, file.type || null, file.size || null, file.bucket || null, file.objectName || null]);
    const [[row]] = await pool.query('SELECT * FROM meeting_messages WHERE id = ?', [ins.insertId]);
    const msg = shapeMsg(row);
    // a private message reaches every device of both people
    (to ? lk.identitiesFor(roomOf(m), [to, me.identity]) : Promise.resolve(null))
      .then((ids) => lk.broadcast(roomOf(m), 'allatone-chat', msg, ids)).catch((e) => console.warn('meeting chat broadcast:', e.message));
    res.status(201).json({ success: true, data: msg });
  } catch (err) { next(err); }
}
async function chatFile(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    const [[r]] = await pool.query('SELECT * FROM meeting_messages WHERE id = ? AND meeting_id = ?', [req.params.id, m.id]);
    if (!r?.object_name) throw new AppError('File not found', 404);
    const me = await chatWho(req, m);
    if (r.to_identity && ![r.to_identity, r.sender_identity].includes(me.identity)) throw new AppError('File not found', 404);
    const d = await objectStore.download(r.bucket, r.object_name);
    const ascii = String(r.file_name).replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
    res.set('Content-Type', d.contentType || r.file_type || 'application/octet-stream');
    if (d.contentLength != null) res.set('Content-Length', String(d.contentLength));
    res.set('Content-Disposition', `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(r.file_name)}`);
    d.stream.pipe(res);
  } catch (err) { next(err); }
}

// ── co-hosts: the host gives (or takes back) every owner right ──
// POST /meet/:code/cohost { userId, on } · GET /meet/:code/cohosts
async function cohost(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    if ((await roleOf(m, req.user.userId)) !== 'host') throw new AppError('Only the host can choose co-hosts', 403);
    const target = lk.uidOf(req.body?.userId);   // a person, whichever device they're on
    if (!target || target === m.host_id) throw new AppError('Pick someone in the meeting', 400);
    const them = await chat.who(target);
    if (!them || them.kind !== 'staff') throw new AppError('Only Sellspark staff can be co-hosts', 400);
    const on = req.body?.on !== false;
    const role = on ? 'cohost' : 'attendee';
    const [[inv]] = await pool.query('SELECT id FROM meeting_invites WHERE meeting_id = ? AND user_id = ?', [m.id, target]);
    if (inv) await pool.query('UPDATE meeting_invites SET role = ? WHERE id = ?', [role, inv.id]);
    else await pool.query("INSERT INTO meeting_invites (id, meeting_id, user_id, role, response) VALUES (?, ?, ?, ?, 'yes')", [uuidv4(), m.id, target, role]);
    await lk.setRole(roomOf(m), target, role);
    live.emitToUsers([target], 'meet:role', { code: m.code, role });
    res.json({ success: true, message: on ? `${them.name} is now a co-host` : `${them.name} is no longer a co-host`, data: { userId: target, role } });
  } catch (err) { next(err); }
}
async function cohosts(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    if (!(await roleOf(m, req.user.userId))) throw new AppError('Access denied', 403);
    const [rows] = await pool.query("SELECT user_id FROM meeting_invites WHERE meeting_id = ? AND role = 'cohost' AND user_id IS NOT NULL", [m.id]);
    res.json({ success: true, data: rows.map((r) => r.user_id) });
  } catch (err) { next(err); }
}

// ── agenda: the Allatone team in the meeting keeps a checklist ──
// PUT /meet/:code/agenda { items: [{ text, done }] }
async function saveAgenda(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    if (!(await notesAllowed(m, req.user.userId))) throw new AppError('The agenda is for the Sellspark team in this meeting', 403);
    const items = (Array.isArray(req.body?.items) ? req.body.items : []).slice(0, 50)
      .map((i) => ({ text: clean(i?.text, 300), done: !!i?.done })).filter((i) => i.text);
    await pool.query('UPDATE meetings SET agenda = ? WHERE id = ?', [JSON.stringify(items), m.id]);
    res.json({ success: true, data: { agenda: items } });
  } catch (err) { next(err); }
}

// ── the host's guest link: anyone with it joins with a name, no waiting ──
// POST /meet/:code/guest-link { on } → { link } (same link until turned off)
async function guestLink(req, res, next) {
  try {
    needs(req, 'meetings.notify', 'Your role can’t invite outside guests — ask your administrator');
    const m = await hostOnly(req);
    if (req.body?.on === false) {
      await pool.query('UPDATE meetings SET guest_link_token = NULL WHERE id = ?', [m.id]);
      return res.json({ success: true, message: 'Guest link turned off', data: { link: null } });
    }
    let token = m.guest_link_token;
    if (!token) { token = secretToken(); await pool.query('UPDATE meetings SET guest_link_token = ? WHERE id = ?', [token, m.id]); }
    res.json({ success: true, message: 'Guest link ready', data: { link: `${APP()}/meet/${m.code}?g=${token}` } });
  } catch (err) { next(err); }
}

// ── invite by email during the meeting ──
// A colleague's email → invited + rung + emailed; anyone else → a personal
// guest link by email (straight in, no waiting room).
// POST /meet/:code/invite-email { email, name }
async function inviteEmail(req, res, next) {
  try {
    needs(req, 'meetings.notify', 'Your role can’t invite outside guests — ask your administrator');
    const m = await byCode(req.params.code, req);
    if (['ended', 'cancelled'].includes(m.status)) throw new AppError('This meeting has ended', 410);
    const me = await chat.who(req.user.userId);
    if (me?.kind !== 'staff' || !(await roleOf(m, me.id))) throw new AppError('Only the Sellspark team in this meeting can invite people', 403);
    const email = clean(req.body?.email, 255).toLowerCase();
    if (!EMAIL.test(email)) throw new AppError('Enter a valid email address', 400);
    const name = clean(req.body?.name, 100) || null;
    const startsAt = fromDb(m.starts_at) || new Date().toISOString();
    const [[u]] = await pool.query('SELECT id, first_name FROM users WHERE email = ? AND is_active = 1', [email]);
    if (u) {
      if (!(await chat.canReach(me, await chat.who(u.id), req.user.workspaceId))) throw new AppError('You can’t invite this person', 403);
      const [[inv]] = await pool.query('SELECT id FROM meeting_invites WHERE meeting_id = ? AND user_id = ?', [m.id, u.id]);
      if (!inv) await pool.query("INSERT INTO meeting_invites (id, meeting_id, user_id, role, response) VALUES (?, ?, ?, 'attendee', 'yes')", [uuidv4(), m.id, u.id]);
      await invite(m, { to: email, name: u.first_name, startsAt });
      live.emitToUsers([u.id], 'meet:ring', { code: m.code, title: m.title, from: { id: me.id, name: me.name }, conversationId: m.conversation_id || null });
    } else {
      const [[g]] = await pool.query('SELECT guest_token FROM meeting_invites WHERE meeting_id = ? AND email = ?', [m.id, email]);
      let token = g?.guest_token;
      if (!token) {
        token = secretToken();
        await pool.query("INSERT INTO meeting_invites (id, meeting_id, email, name, role, guest_token) VALUES (?, ?, ?, ?, 'attendee', ?)", [uuidv4(), m.id, email, name, token]);
      }
      await invite(m, { to: email, name, token, startsAt });
    }
    res.json({ success: true, message: `Invitation sent to ${email}` });
  } catch (err) { next(err); }
}

// POST /meet/:code/lower-hand { identity }
async function lowerHand(req, res, next) {
  try {
    const m = await hostOnly(req);
    await lk.lowerHand(roomOf(m), String(req.body?.identity || ''));
    res.json({ success: true, message: 'Hand lowered' });
  } catch (err) { if (err.statusCode) return next(err); next(new AppError('Couldn’t lower their hand', 502)); }
}
async function removeSomeone(req, res, next) {
  try {
    const m = await hostOnly(req);
    const identity = String(req.body?.identity || '');
    if (lk.uidOf(identity) === m.host_id) throw new AppError('The host can’t be removed', 400);
    if (identity.startsWith('guest:')) {   // first: their way back in is closed, whatever LiveKit says
      await pool.query("UPDATE meeting_knocks SET status = 'denied' WHERE id = ?", [identity.slice(6)]);
      await pool.query('UPDATE meeting_invites SET guest_token = NULL, response = \'no\' WHERE id = ? AND user_id IS NULL', [identity.slice(6)]);   // their link and email code stop working
    }
    // a person: every device they're in on (laptop + phone …); a guest: that one
    const out = identity.startsWith('guest:') ? [identity] : await lk.identitiesFor(roomOf(m), [lk.uidOf(identity)]);
    let gone = 0; let last = null;
    for (const id of new Set([identity, ...out])) { try { await lk.kick(roomOf(m), id); gone++; } catch (e) { last = e; } }
    if (!gone && last) throw last;
    res.json({ success: true, message: 'Removed from the meeting' });
  } catch (err) { if (err.statusCode) return next(err); next(new AppError('Couldn’t remove them', 502)); }
}
// POST /meet/:code/end
async function endMeeting(req, res, next) {
  try {
    // Look the meeting up inside the caller's workspace first, then check the role:
    // a foreign meeting answers 404 like any other, not "you lack permission".
    const m = await hostOnly(req);
    needs(req, 'meetings.edit', 'Your role can’t end a meeting for everyone — it ends when the last person leaves');
    await lk.endRoom(roomOf(m)).catch(() => {});
    await finishMeeting(m, { force: true });
    res.json({ success: true, message: 'Meeting ended for everyone' });
  } catch (err) { next(err); }
}

// ── Recording (host): POST /meet/:code/record · /record/stop ──
async function startRecording(req, res, next) {
  try {
    needs(req, 'meeting_recordings.create', 'Your role can’t record meetings — ask your administrator');
    const m = await hostOnly(req);
    await recordings.start(m, req.user.userId);
    res.status(201).json({ success: true, message: 'Recording started — everyone in the meeting can see it' });
  } catch (err) { next(err); }
}
async function stopRecording(req, res, next) {
  try {
    const m = await hostOnly(req);
    await recordings.stop(m);
    res.json({ success: true, message: 'Recording stopped — it will appear on the meeting in a few minutes' });
  } catch (err) { next(err); }
}
// GET /meet/:code/recordings — anyone in the meeting
async function listRecordings(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    if (!(await roleOf(m, req.user.userId)) && !can(req, 'retention.view')) throw new AppError('You’re not invited to this meeting', 403);
    if (!can(req, 'meeting_recordings.view') && !can(req, 'retention.view')) throw new AppError('Your role can’t watch recordings', 403);
    res.json({ success: true, data: await recordings.list(m.id) });
  } catch (err) { next(err); }
}
// GET /meet/recordings — central recordings panel (all accessible to the user)
async function listAllRecordings(req, res, next) {
  try {
    if (!can(req, 'meeting_recordings.view') && !can(req, 'retention.view')) throw new AppError('Your role can’t watch recordings', 403);
    const isAdmin = can(req, 'retention.view');
    res.json({ success: true, data: await recordings.listAll(req.user.userId, req.user.workspaceId, isAdmin) });
  } catch (err) { next(err); }
}
// The recording + may this person watch it / delete it
async function recordingFor(req) {
  const rec = await recordings.byId(req.params.id);
  const [[m]] = await pool.query('SELECT * FROM meetings WHERE id = ?', [rec.meeting_id]);
  if (!m) throw new AppError('Recording not found', 404);
  // A retention administrator may audit any workspace; a normal signed-in user
  // sees a recording only inside the workspace selected in the session.
  if (m.workspace_id !== req.user.workspaceId && !can(req, 'retention.view')) {
    throw new AppError('Recording not found', 404);
  }
  const role = await roleOf(m, req.user.userId);
  return { r: rec, m, role };
}
// GET /meet/recordings/:id/file[?download=1]
async function recordingFile(req, res, next) {
  try {
    const { r, role } = await recordingFor(req);
    if (!role && !can(req, 'retention.view')) throw new AppError('You’re not invited to this meeting', 403);
    if (!can(req, 'meeting_recordings.view') && !can(req, 'retention.view')) throw new AppError('Your role can’t watch recordings', 403);
    await recordings.sendFile(req, res, r, req.query.download === '1');
  } catch (err) { next(err); }
}
// DELETE /meet/recordings/:id
async function deleteRecording(req, res, next) {
  try {
    const { r, m } = await recordingFor(req);
    if (!mayDeleteRecordings(req, m)) throw new AppError('Only the meeting’s organiser can delete its recordings', 403);
    if (['REQUESTED', 'RECORDING'].includes(r.status)) throw new AppError('Stop the recording first', 409);
    await recordings.remove(r, `deleted by ${req.user.email || req.user.userId}`);
    res.json({ success: true, message: 'Recording deleted' });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════
// SHARED NOTES — staff in the meeting write them together (never guests,
// clients or candidates). GET /meet/:code/notes · PUT { body, version }
// ═══════════════════════════════════════════════════════════
const NOTES_MAX = 100000;
async function notesAllowed(m, userId) {
  if (!(await roleOf(m, userId))) return false;
  const u = await chat.who(userId);
  return u?.kind === 'staff';
}
async function notesFor(m) {
  const [[n]] = await pool.query(
    `SELECT n.body, n.version, n.updated_at, CONCAT(u.first_name, ' ', u.last_name) AS by_name
       FROM meeting_notes n LEFT JOIN users u ON u.id = n.updated_by WHERE n.meeting_id = ?`, [m.id]);
  return { body: n?.body || '', version: n?.version || 0, updatedAt: fromDb(n?.updated_at) || null, updatedBy: n?.by_name || null };
}
// the staff who can see the notes (to send live changes to)
async function notesPeople(m) {
  const [rows] = await pool.query(
    `SELECT DISTINCT x.uid FROM (SELECT m.host_id AS uid FROM meetings m WHERE m.id = ?
        UNION SELECT i.user_id FROM meeting_invites i WHERE i.meeting_id = ? AND i.user_id IS NOT NULL
        UNION SELECT cm.user_id FROM chat_members cm INNER JOIN meetings mm ON mm.conversation_id = cm.conversation_id WHERE mm.id = ? AND cm.left_at IS NULL) x
       INNER JOIN users u ON u.id = x.uid AND u.role IN (?)`, [m.id, m.id, m.id, STAFF]);
  return rows.map((r) => r.uid);
}
async function getNotes(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    if (!(await notesAllowed(m, req.user.userId))) throw new AppError('Meeting notes are for the Sellspark team in this meeting', 403);
    res.json({ success: true, data: await notesFor(m) });
  } catch (err) { next(err); }
}
async function saveNotes(req, res, next) {
  try {
    const m = await byCode(req.params.code, req);
    if (!(await notesAllowed(m, req.user.userId))) throw new AppError('Meeting notes are for the Sellspark team in this meeting', 403);
    const body = String(req.body?.body ?? '').replace(/\r\n/g, '\n');
    if (body.length > NOTES_MAX) throw new AppError('The notes are too long (100,000 characters at most)', 400);
    const version = Number(req.body?.version) || 0;
    // only on top of the version the writer started from — else they get the newer notes back
    const [r] = version === 0
      ? await pool.query('INSERT IGNORE INTO meeting_notes (meeting_id, body, version, updated_by) VALUES (?, ?, 1, ?)', [m.id, body, req.user.userId])
      : await pool.query('UPDATE meeting_notes SET body = ?, version = version + 1, updated_by = ? WHERE meeting_id = ? AND version = ?', [body, req.user.userId, m.id, version]);
    const now = await notesFor(m);
    if (!r.affectedRows) return res.status(409).json({ success: false, message: 'Someone else changed the notes just now', data: now });
    live.emitToUsers((await notesPeople(m)).filter((u) => u !== req.user.userId), 'meet:notes', { code: m.code, ...now });
    res.json({ success: true, data: now });
  } catch (err) { next(err); }
}

// "Meeting ended" in chat with a link to everything it left behind
// (recordings, saved chat, notes): the meeting's chat, or — no chat — the
// host's 1:1 chat with each invited colleague. Only if someone joined.
async function summaryToChat(m) {
  const [[a]] = await pool.query(`SELECT COUNT(DISTINCT SUBSTRING_INDEX(identity, '~', 1)) AS people, TIMESTAMPDIFF(MINUTE, MIN(joined_at), MAX(COALESCE(left_at, NOW()))) AS mins FROM meeting_attendance WHERE meeting_id = ? AND ${SINCE_START}`, [m.id]);
  if (!a?.people) return;
  const [[n]] = await pool.query('SELECT (SELECT COUNT(*) FROM meeting_messages WHERE meeting_id = ?) AS msgs, (SELECT COUNT(*) FROM meeting_notes WHERE meeting_id = ? AND body <> \'\') AS notes', [m.id, m.id]).catch(() => [[{}]]);
  const has = [n?.msgs ? 'chat' : null, n?.notes ? 'notes' : null].filter(Boolean);
  const body = `📋 Meeting “${m.title}” ended · ${Math.max(1, a.mins || 1)} min · ${a.people} ${a.people === 1 ? 'person' : 'people'}\nRecordings${has.length ? `, ${has.join(' and ')}` : ''}: ${APP()}/chat?tab=meetings&meet=${m.code}`;
  if (m.conversation_id) return recordings.say(m.conversation_id, m.host_id, body);
  const [inv] = await pool.query("SELECT DISTINCT i.user_id FROM meeting_invites i INNER JOIN users u ON u.id = i.user_id AND u.is_active = 1 WHERE i.meeting_id = ? AND i.user_id IS NOT NULL AND i.user_id <> ?", [m.id, m.host_id]);
  for (const i of inv) {
    const them = await chat.who(i.user_id);
    if (them?.kind !== 'staff') continue;
    const { id: cid } = await chat.directWith(m.host_id, i.user_id, { showBoth: true });
    await recordings.say(cid, m.host_id, body);
  }
}

// force: the host ended it (a meeting that never went live ends too). Otherwise the
// room emptying ends only a live meeting; a room someone looked into well before a
// scheduled start (camera check) just goes quiet and the meeting stays scheduled.
async function finishMeeting(m, { force = false } = {}) {
  await recordings.stopAll(m);   // a recording still running is finished and saved to the bucket
  const [r] = await pool.query(force ? "UPDATE meetings SET status = 'ended', ended_at = NOW() WHERE id = ? AND status IN ('live', 'scheduled')"
    : "UPDATE meetings SET status = 'ended', ended_at = NOW() WHERE id = ? AND status = 'live'", [m.id]);
  if (r.affectedRows) {
    // externally linked meetings only; a UI meeting writes nothing here
    const [[done]] = await pool.query('SELECT status, ended_at FROM meetings WHERE id = ?', [m.id]);
    await require('../services/externalMeetingEvents').recordSafe({
      meetingId: m.id, type: 'meeting.ended', status: done?.status, marker: String(done?.ended_at || 'ended'),
    });
  }
  await pool.query("UPDATE meeting_attendance SET left_at = NOW() WHERE meeting_id = ? AND left_at IS NULL", [m.id]);
  await workLog.logMeetingAll(m);   // everyone's day log: time in this meeting
  if (r.affectedRows) summaryToChat(m).catch((e) => console.warn('meeting summary:', e.message));
  await pool.query("UPDATE meeting_knocks SET status = 'left' WHERE meeting_id = ? AND status = 'waiting'", [m.id]);
  if (!r.affectedRows || !m.conversation_id) return;
  // the chat's "started a meeting" line now says it ended
  const [[msgRow]] = await pool.query("SELECT * FROM chat_messages WHERE meeting_id = ? AND kind = 'meeting' LIMIT 1", [m.id]);
  if (msgRow) { const [msg] = await chat.shapeMessages([msgRow]); await live.emitToConversation(m.conversation_id, 'message:update', msg); }
}

// ═══════════════════════════════════════════════════════════
// LIVEKIT WEBHOOK  POST /meet/webhook (signed by LiveKit)
// ═══════════════════════════════════════════════════════════
async function webhook(req, res) {
  try {
    let ev;
    try { ev = await lk.webhook(typeof req.body === 'string' ? req.body : req.body?.toString?.() || '', req.get('Authorization')); } catch (e) { e.signature = true; throw e; }
    if (String(ev.event).startsWith('egress_')) { await recordings.onEgress(ev.event, ev.egressInfo); return res.sendStatus(200); }
    // The room carries its workspace: w:<workspace>:m:<meeting id>.
    const roomName = ev.room?.name;
    if (!roomName) return res.sendStatus(200);
    const room = parseRoom(roomName) || { meetingId: roomName, workspaceId: null };
    const [[m]] = await pool.query('SELECT * FROM meetings WHERE id = ?', [room.meetingId]);
    if (!m) return res.sendStatus(200);
    if (room.workspaceId && room.workspaceId !== m.workspace_id) return res.sendStatus(200);   // not this workspace's room
    // live from the room opening — unless that's well before a scheduled start (someone checking their camera)
    if (ev.event === 'room_started') {
      await pool.query(`UPDATE meetings SET status = IF(status = 'cancelled' OR (status = 'scheduled' AND starts_at > ${DB_NOW} + INTERVAL 15 MINUTE), status, 'live'), started_at = COALESCE(started_at, NOW()) WHERE id = ?`, [m.id]);
      const [[st]] = await pool.query('SELECT status, started_at FROM meetings WHERE id = ?', [m.id]);
      if (st?.status === 'live') {
        await require('../services/externalMeetingEvents').recordSafe({
          meetingId: m.id, type: 'meeting.started', status: 'live', marker: String(st.started_at),
        });
      }
    }
    if (ev.event === 'participant_joined' && ev.participant) {
      // a retried / reordered webhook never leaves two open rows for one person
      await pool.query('UPDATE meeting_attendance SET left_at = NOW() WHERE meeting_id = ? AND identity = ? AND left_at IS NULL', [m.id, ev.participant.identity]);
      await pool.query('INSERT INTO meeting_attendance (meeting_id, identity, name) VALUES (?, ?, ?)', [m.id, ev.participant.identity, ev.participant.name || null]);
      chatLine(m, ev.participant, 'joined');
      presence.meetingChanged().catch(() => {});
    }
    if (ev.event === 'participant_left' && ev.participant) {
      await pool.query('UPDATE meeting_attendance SET left_at = NOW() WHERE meeting_id = ? AND identity = ? AND left_at IS NULL', [m.id, ev.participant.identity]);
      await workLog.logMeeting(m, lk.uidOf(ev.participant.identity));   // their day log: time in this meeting (all their devices)
      chatLine(m, ev.participant, 'left');
      presence.meetingChanged().catch(() => {});
    }
    if (ev.event === 'room_finished') {
      await finishMeeting(m);
      // a scheduled meeting whose room was only looked into: forget that start
      await pool.query("UPDATE meetings SET started_at = NULL WHERE id = ? AND status = 'scheduled'", [m.id]);
      presence.meetingChanged().catch(() => {});
    }
    res.sendStatus(200);
  } catch (e) {
    if (e.signature) return res.status(401).send('bad signature');
    console.warn('meet webhook:', e.message);
    res.status(500).send('error');   // LiveKit retries it
  }
}

// ═══════════════════════════════════════════════════════════
// REMINDERS — every minute: meetings starting in the next 10 minutes;
// every 5 minutes: "live" meetings nobody has been in for 30 minutes end
// (e.g. "meet now" that nobody entered — LiveKit never reports those)
// ═══════════════════════════════════════════════════════════
let sweepAt = 0;
async function sweep() {
  if (Date.now() - sweepAt < 5 * 60000 || !lk.configured()) return;
  sweepAt = Date.now();
  const [stale] = await pool.query(
    `SELECT m.* FROM meetings m WHERE m.status = 'live' AND m.created_at < NOW() - INTERVAL 30 MINUTE
        AND NOT EXISTS (SELECT 1 FROM meeting_attendance a WHERE a.meeting_id = m.id AND (a.left_at IS NULL OR a.left_at > NOW() - INTERVAL 30 MINUTE))`);
  for (const m of stale) {
    try { if (!(await lk.participants(roomOf(m))).length) await finishMeeting(m); } catch { /* LiveKit unreachable — try next time */ }
  }
}
// Repeating meetings: once an occurrence is over (ended, or its time has
// passed), the same meeting — same link — moves to the next date
async function rollRecurring() {
  await require('../services/workingDays').ready();
  const [rows] = await pool.query(
    `SELECT * FROM meetings WHERE recurrence IS NOT NULL AND JSON_EXTRACT(recurrence, '$.done') IS NULL AND status IN ('scheduled', 'ended')
        AND starts_at + INTERVAL duration_min MINUTE < NOW() LIMIT 50`);
  for (const m of rows) {
    const rec = recOf(m);
    let next = mt.nextOccurrence(rec, fromDb(m.starts_at), m.timezone);
    while (next && next.getTime() + m.duration_min * 60000 < Date.now()) next = mt.nextOccurrence(rec, next, m.timezone);   // skip ones missed while down
    if (!next) {
      await pool.query("UPDATE meetings SET recurrence = JSON_SET(recurrence, '$.done', true), status = IF(status = 'scheduled', 'ended', status) WHERE id = ?", [m.id]);
      continue;
    }
    await pool.query("UPDATE meetings SET starts_at = ?, status = 'scheduled', started_at = NULL, ended_at = NULL, reminded_at = NULL WHERE id = ? AND status IN ('scheduled', 'ended')", [toDb(next), m.id]);
  }
}

let retryAt = 0;
async function remind() {
  try {
    await sweep();
    await rollRecurring();
    if (Date.now() - retryAt > 3 * 60000) { retryAt = Date.now(); recordings.retryPending().catch(() => {}); }
    const [due] = await pool.query(
      `SELECT m.* FROM meetings m WHERE m.status IN ('scheduled', 'live') AND m.reminded_at IS NULL AND m.remind_min > 0 AND m.starts_at BETWEEN ${DB_NOW} AND ${DB_NOW} + INTERVAL m.remind_min MINUTE`);
    for (const m of due) {
      const [claimed] = await pool.query('UPDATE meetings SET reminded_at = NOW() WHERE id = ? AND reminded_at IS NULL', [m.id]);
      if (!claimed.affectedRows) continue;
      const set = await reminderSettings(m.workspace_id);   // each workspace has its own defaults
      await remindOne(m, set).catch((e) => console.warn('meeting reminder:', e.message));
    }
  } catch (e) { console.warn('meeting reminders:', e.message); }
}
async function remindOne(m, set) {
  const [inv] = await pool.query(
    `SELECT i.user_id, i.email, i.name, i.guest_token, i.response, u.role, u.email AS user_email, u.first_name FROM meeting_invites i
       LEFT JOIN users u ON u.id = i.user_id WHERE i.meeting_id = ? AND i.response <> 'no'`, [m.id]);
  const [[host]] = await pool.query('SELECT id, role, email, first_name, CONCAT(first_name, \' \', last_name) AS name FROM users WHERE id = ?', [m.host_id]);
  const people = inv.filter((i) => i.user_id !== m.host_id);
  if (set.remindHost && host) people.push({ user_id: host.id, role: host.role, user_email: host.email, first_name: host.first_name });
  const startsAt = fromDb(m.starts_at);
  const at = new Date(startsAt).toLocaleTimeString('en-IN', { timeZone: mt.zone(m.timezone), hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  const mins = Math.max(1, Math.round((new Date(startsAt).getTime() - Date.now()) / 60000));
  const users = people.filter((p) => p.user_id);
  if (set.remindNotify && users.length) {
    for (const p of users) {
      const base = ['client_admin', 'client_user'].includes(p.role) ? '/portal/chat' : p.role === 'intern' ? '/intern/chat' : '/chat';
      notify.createNotification({ workspaceId: m.workspace_id, userId: p.user_id, type: 'meeting', title: `Starting soon: ${m.title}`, message: `At ${at} — join from Allatone Connect`, link: `${base}?tab=meetings&meet=${m.code}`, entityType: 'meeting', entityId: null });
    }
    live.emitToUsers(users.map((p) => p.user_id), 'meet:soon', { code: m.code, title: m.title, startsAt });
  }
  if (!set.remindEmail) return;
  const tpl = require('../services/mailTemplate');
  const when = mt.when(startsAt, m.timezone);
  const rows = [['When', `${when} · ${m.duration_min} min`], ['Where', `Allatone Connect ${m.audio_only ? 'audio call' : 'video meeting'}`], ['Host', host?.name || '']];
  const seen = new Set();
  for (const p of people) {
    const to = (p.user_email || p.email || '').toLowerCase();
    if (!to || seen.has(to)) continue;
    seen.add(to);
    const link = linkOf(m, p.user_id ? null : p.guest_token);
    await tpl.send('meeting.reminder', to, {
      first_name: p.first_name || String(p.name || '').trim().split(/\s+/)[0] || 'there',
      title: m.title, when, time: at, minutes: String(mins), host_name: host?.name || '',
    }, { rows, url: link }).catch(() => {});
  }
}

let started = false;
function initMeetingJobs() {
  if (started) return;
  started = true;
  cron.schedule('* * * * *', remind);
}

// Recruitment: a video interview without a link → a Allatone Connect meeting; the
// candidate's personal link is returned for the interview email (sent there)
async function interviewMeeting({ hostUserId, interviewId, title, date, time, candidate }) {
  if (!lk.configured() || !candidate?.email) return null;
  const host = await chat.who(hostUserId);
  if (!host || host.kind !== 'staff') return null;
  const startsAt = new Date(`${String(date).slice(0, 10)}T${String(time || '10:00').slice(0, 5)}:00+05:30`);
  const { guestLinks } = await createMeeting({
    host, title, startsAt: Number.isNaN(startsAt.getTime()) ? null : startsAt, durationMin: 45, kind: 'interview', interviewId,
    guests: [{ email: String(candidate.email).toLowerCase(), name: candidate.name || null }], allowGuests: true, waitingRoom: true, sendInvites: false,
  });
  return guestLinks[0]?.link || null;
}

// ═══════════════════════════════════════════════════════════
// GUESTS WITH THE GENERAL LINK: name + email
// ═══════════════════════════════════════════════════════════
// POST /meet/:code/guest { name, email }
//   the email is invited (as a guest, or as a client / staff user) → a
//   6-digit code is emailed (10 minutes) → POST …/guest/verify → in
//   otherwise → the waiting room (the host sees name + email)
const codeHash = (id, code) => crypto.createHash('sha256').update(`${id}:${code}`).digest('hex');
async function inviteByEmail(m, email) {
  const [[i]] = await pool.query(
    `SELECT i.id, i.user_id, i.role, i.name, COALESCE(u.email, i.email) AS email, CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM meeting_invites i LEFT JOIN users u ON u.id = i.user_id
      WHERE i.meeting_id = ? AND LOWER(COALESCE(u.email, i.email)) = ? LIMIT 1`, [m.id, email]);
  return i || null;
}
async function guestStart(req, res, next) {
  try {
    requireLiveKit();
    const ip = req.ip || 'x';
    const r = knockRate.get(ip) || { n: 0, at: Date.now() };
    if (Date.now() - r.at > 10 * 60000) { r.n = 0; r.at = Date.now(); }
    r.n += 1; knockRate.set(ip, r);
    if (r.n > 20) throw new AppError('Too many tries — wait a few minutes', 429);
    const m = await byCode(req.params.code, req);
    checkOpen(m, null);
    const name = clean(req.body?.name, 100);
    const email = clean(req.body?.email, 255).toLowerCase();
    if (name.length < 2) throw new AppError('Enter your name', 400);
    // the host's guest link (?g=…): straight in with just a name
    const g = String(req.body?.g || '');
    if (g && m.guest_link_token && g.length === m.guest_link_token.length && crypto.timingSafeEqual(Buffer.from(g), Buffer.from(m.guest_link_token))) { req.skipWaiting = true; return knock(req, res, next); }
    if (!email) return knock(req, res, next);   // just a name → the waiting room
    if (!EMAIL.test(email)) throw new AppError('Enter a valid email address', 400);
    const inv = await inviteByEmail(m, email);
    if (!inv) {
      if (!m.allow_guests) throw new AppError('This email isn’t invited to this meeting — use the email the invitation was sent to, or ask the host', 403);
      return knock(req, res, next);   // waiting room, with the email
    }
    const [[recent]] = await pool.query('SELECT COUNT(*) AS n FROM meeting_email_codes WHERE meeting_id = ? AND email = ? AND created_at > NOW() - INTERVAL 10 MINUTE', [m.id, email]);
    if (Number(recent.n) >= 3) throw new AppError('A code was already sent — check your inbox (and spam), or wait a few minutes', 429);
    const id = uuidv4();
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    await pool.query('INSERT INTO meeting_email_codes (id, meeting_id, invite_id, email, name, code_hash, expires_at) VALUES (?, ?, ?, ?, ?, ?, NOW() + INTERVAL 10 MINUTE)',
      [id, m.id, inv.id, email, name, codeHash(id, code)]);
    await require('../services/mailTemplate').send('meeting.code', email, { first_name: String(name || '').split(' ')[0] || 'there', title: m.title, code }, { code });
    res.json({ success: true, data: { needCode: true, requestId: id, email } });
  } catch (err) { next(err); }
}

// POST /meet/:code/guest/verify { requestId, code }
async function guestVerify(req, res, next) {
  try {
    requireLiveKit();
    const m = await byCode(req.params.code, req);
    checkOpen(m, null);
    const [[row]] = await pool.query('SELECT *, expires_at < NOW() AS expired FROM meeting_email_codes WHERE id = ? AND meeting_id = ?', [String(req.body?.requestId || ''), m.id]);
    if (!row || row.used_at) throw new AppError('Ask for a new code', 400);
    if (Number(row.expired)) throw new AppError('That code has expired — ask for a new one', 400);
    if (row.attempts >= 5) throw new AppError('Too many wrong codes — ask for a new one', 429);
    const code = String(req.body?.code || '').replace(/\D/g, '');
    if (!crypto.timingSafeEqual(Buffer.from(codeHash(row.id, code)), Buffer.from(row.code_hash))) {
      await pool.query('UPDATE meeting_email_codes SET attempts = attempts + 1 WHERE id = ?', [row.id]);
      throw new AppError('That code isn’t right', 400);
    }
    await pool.query('UPDATE meeting_email_codes SET used_at = NOW() WHERE id = ?', [row.id]);
    const [[inv]] = await pool.query(
      `SELECT i.id, i.user_id, i.role, i.name, i.guest_token, CONCAT(u.first_name, ' ', u.last_name) AS user_name FROM meeting_invites i LEFT JOIN users u ON u.id = i.user_id WHERE i.id = ?`, [row.invite_id]);
    if (!inv || (!inv.user_id && !inv.guest_token)) throw new AppError('This invitation was removed', 403);
    if (!inv.user_id && !inv.name) await pool.query('UPDATE meeting_invites SET name = ? WHERE id = ?', [row.name, inv.id]);
    const data = inv.user_id
      ? await pass(m, { identity: identityFor(inv.user_id, req), name: (inv.user_name || row.name).trim(), role: inv.role })
      : await pass(m, { identity: `guest:${inv.id}`, name: row.name, role: 'attendee', guest: true });
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════
// GROUPS TO INVITE FROM (scheduling)
// ═══════════════════════════════════════════════════════════
// GET /meet/groups → projects (team + client contacts), my chat groups / channels
async function groups(req, res, next) {
  try {
    const me = await chat.who(req.user.userId);
    if (me.kind !== 'staff') throw new AppError('Only staff can schedule meetings', 403);
    const [projects] = await pool.query(
      `SELECT p.id, p.name, p.code, p.status, cc.company_name,
              (SELECT COUNT(*) FROM project_members pm INNER JOIN users u ON u.id = pm.user_id AND u.is_active = 1 WHERE pm.project_id = p.id) AS team,
              (SELECT COUNT(*) FROM client_users cu INNER JOIN users u ON u.id = cu.user_id AND u.is_active = 1 WHERE cu.company_id = p.company_id) AS clients
         FROM projects p LEFT JOIN client_companies cc ON cc.id = p.company_id
        WHERE p.status IN ('planning', 'active', 'on_hold') ORDER BY p.name LIMIT 300`).catch(() => [[]]);
    const [chats] = await pool.query(
      `SELECT c.id, c.kind, c.name, c.project_id, (SELECT COUNT(*) FROM chat_members x WHERE x.conversation_id = c.id AND x.left_at IS NULL) AS members
         FROM chat_conversations c INNER JOIN chat_members m ON m.conversation_id = c.id AND m.user_id = ? AND m.left_at IS NULL
        WHERE c.kind IN ('group', 'channel') AND c.archived_at IS NULL AND c.workspace_id = ? ORDER BY c.name`, [me.id, req.user.workspaceId]);
    // who is in each (Schedule a meeting → "Post in group" suggests the groups everyone invited is in)
    const ids = chats.map((c) => c.id);
    const [mem] = ids.length ? await pool.query('SELECT conversation_id, user_id FROM chat_members WHERE conversation_id IN (?) AND left_at IS NULL', [ids]) : [[]];
    const membersOf = new Map();
    for (const r of mem) membersOf.set(r.conversation_id, [...(membersOf.get(r.conversation_id) || []), r.user_id]);
    res.json({ success: true, data: {
      projects: projects.map((p) => ({ id: p.id, name: p.name, code: p.code, company: p.company_name, team: Number(p.team), clients: Number(p.clients) })),
      chats: chats.map((c) => ({ id: c.id, name: c.kind === 'channel' ? `#${c.name}` : c.name, kind: c.kind, members: Number(c.members), projectId: c.project_id || null, memberIds: membersOf.get(c.id) || [] })),
    } });
  } catch (err) { next(err); }
}

// GET /meet/groups/:kind/:id  (kind: project | chat | ticket) → people the host can invite
async function groupPeople(req, res, next) {
  try {
    const me = await chat.who(req.user.userId);
    if (me.kind !== 'staff') throw new AppError('Only staff can schedule meetings', 403);
    const { kind, id } = req.params;
    let rows = [];
    if (kind === 'project') {
      [rows] = await pool.query(
        `SELECT pm.user_id AS id, 'team' AS part, pm.role AS project_role FROM project_members pm WHERE pm.project_id = ?
         UNION SELECT cu.user_id, 'client', NULL FROM client_users cu INNER JOIN projects p ON p.company_id = cu.company_id WHERE p.id = ?`, [id, id]);
    } else if (kind === 'chat') {
      const [[mine]] = await pool.query(
        `SELECT 1 AS ok FROM chat_members cm INNER JOIN chat_conversations c ON c.id = cm.conversation_id
          WHERE cm.conversation_id = ? AND cm.user_id = ? AND cm.left_at IS NULL AND c.workspace_id = ?`,
        [id, me.id, req.user.workspaceId]);
      if (!mine) throw new AppError('Chat not found', 404);
      [rows] = await pool.query("SELECT user_id AS id, 'member' AS part, NULL AS project_role FROM chat_members WHERE conversation_id = ? AND left_at IS NULL", [id]);
    } else if (kind === 'ticket') {
      [rows] = await pool.query(
        `SELECT x.id, x.part, NULL AS project_role FROM (
            SELECT created_by AS id, 'requester' AS part FROM tickets WHERE id = ?
            UNION SELECT assigned_to, 'assignee' FROM tickets WHERE id = ? AND assigned_to IS NOT NULL
            UNION SELECT cu.user_id, 'client' FROM client_users cu INNER JOIN tickets t ON t.company_id = cu.company_id WHERE t.id = ?) x`, [id, id, id]);
    } else throw new AppError('Unknown group', 400);
    const ids = [...new Set(rows.map((r) => r.id).filter((x) => x && x !== me.id))];
    if (!ids.length) return res.json({ success: true, data: [] });
    const [users] = await pool.query(
      `SELECT u.id, CONCAT(u.first_name, ' ', u.last_name) AS name, u.email, u.role, ep.designation, cc.company_name, cc.entity_type
         FROM users u LEFT JOIN employee_profiles ep ON ep.user_id = u.id LEFT JOIN client_users cu ON cu.user_id = u.id LEFT JOIN client_companies cc ON cc.id = cu.company_id
        WHERE u.id IN (?) AND u.is_active = 1`, [ids]);
    const partOf = {};
    for (const r of rows) if (r.id && !partOf[r.id]) partOf[r.id] = r;   // first label wins (requester / team before client)
    const out = [];
    for (const u of users) {
      const w = await chat.who(u.id);
      if (!(await chat.canReach(me, w, req.user.workspaceId))) continue;
      out.push({ id: u.id, name: u.name.trim() || u.email, email: u.email, designation: u.designation, company: u.company_name,
        kind: ['client_admin', 'client_user'].includes(u.role) ? (u.entity_type === 'vendor' ? 'vendor' : 'client') : 'staff',
        part: partOf[u.id]?.part, projectRole: partOf[u.id]?.project_role || null });
    }
    out.sort((a, b) => (a.kind === 'staff' ? 0 : 1) - (b.kind === 'staff' ? 0 : 1) || a.name.localeCompare(b.name));
    res.json({ success: true, data: out });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════
// MEETINGS OF A PROJECT / TICKET, CALENDAR
// ═══════════════════════════════════════════════════════════
// GET /meet/for?projectId= | ?ticketId=   — staff: all; clients: the ones they're invited to
async function forItem(req, res, next) {
  try {
    const me = await chat.who(req.user.userId);
    const col = req.query.projectId ? 'project_id' : req.query.ticketId ? 'ticket_id' : req.query.conversationId ? 'conversation_id' : null;
    if (!col) throw new AppError('Choose a project, ticket or chat', 400);
    const val = String(req.query.projectId || req.query.ticketId || req.query.conversationId);
    if (col === 'conversation_id') {
      const [[mine]] = await pool.query(
        `SELECT 1 AS ok FROM chat_members cm INNER JOIN chat_conversations c ON c.id = cm.conversation_id
          WHERE cm.conversation_id = ? AND cm.user_id = ? AND cm.left_at IS NULL AND c.workspace_id = ?`,
        [val, me.id, req.user.workspaceId]);
      if (!mine) throw new AppError('Chat not found', 404);
    }
    const staffSee = (me.kind === 'staff' && me.role !== 'intern') || col === 'conversation_id';   // everyone in the chat sees its meetings
    const [rows] = await pool.query(
      `SELECT m.*, COALESCE(CONCAT(h.first_name, ' ', h.last_name), cp.display_name, '') AS host_name, p.name AS project_name, cc.company_name, t.ticket_number, i.role AS my_role
         FROM meetings m LEFT JOIN users h ON h.id = m.host_id LEFT JOIN connect_principals cp ON cp.id = m.host_id LEFT JOIN projects p ON p.id = m.project_id LEFT JOIN tickets t ON t.id = m.ticket_id LEFT JOIN client_companies cc ON cc.id = m.company_id
         LEFT JOIN meeting_invites i ON i.meeting_id = m.id AND i.user_id = ?
        WHERE m.${col} = ? AND m.workspace_id = ? AND m.status <> 'cancelled' ${staffSee ? '' : 'AND (i.id IS NOT NULL OR m.host_id = ?)'}
        ORDER BY COALESCE(m.starts_at, m.created_at) DESC LIMIT 50`, staffSee ? [me.id, val, req.user.workspaceId] : [me.id, val, req.user.workspaceId, me.id]);
    res.json({ success: true, data: rows.map((m) => shape(m, { myRole: m.host_id === me.id ? 'host' : m.my_role || null })) });
  } catch (err) { next(err); }
}

// GET /meet/calendar?from=YYYY-MM-DD&to=YYYY-MM-DD — my scheduled meetings for the calendar
async function calendar(req, res, next) {
  try {
    const me = req.user.userId;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : null;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : null;
    const [rows] = await pool.query(
      `SELECT DISTINCT m.*, COALESCE(CONCAT(h.first_name, ' ', h.last_name), cp.display_name, '') AS host_name, p.name AS project_name, cc.company_name, t.ticket_number
         FROM meetings m LEFT JOIN users h ON h.id = m.host_id LEFT JOIN connect_principals cp ON cp.id = m.host_id LEFT JOIN projects p ON p.id = m.project_id LEFT JOIN tickets t ON t.id = m.ticket_id LEFT JOIN client_companies cc ON cc.id = m.company_id
         LEFT JOIN meeting_invites i ON i.meeting_id = m.id AND i.user_id = ?
        WHERE m.workspace_id = ? AND (m.host_id = ? OR i.id IS NOT NULL) AND m.starts_at IS NOT NULL AND m.status <> 'cancelled'
          ${from ? 'AND (m.starts_at >= ? OR m.recurrence IS NOT NULL)' : ''} ${to ? 'AND m.starts_at < DATE_ADD(?, INTERVAL 1 DAY)' : ''}
        ORDER BY m.starts_at LIMIT 500`, [me, req.user.workspaceId, me, ...(from ? [from] : []), ...(to ? [to] : [])]);
    // a repeating meeting shows on each of its dates (same link)
    await require('../services/workingDays').ready();
    const fromT = from ? new Date(`${from}T00:00:00+05:30`) : new Date(0);
    const toT = to ? new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 86400000) : new Date(Date.now() + 90 * 86400000);
    const out = [];
    for (const m of rows) {
      const base = shape(m);
      const rec = recOf(m);
      if (!rec || rec.done) { if (new Date(base.startsAt) >= fromT) out.push(base); continue; }
      for (const t of mt.occurrences(rec, fromDb(m.starts_at), m.timezone, toT)) {
        if (t < fromT) continue;
        const first = t.getTime() === new Date(base.startsAt).getTime();
        out.push(first ? base : { ...base, startsAt: t.toISOString(), status: 'scheduled', occurrence: true });
      }
    }
    out.sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));
    res.json({ success: true, data: out.slice(0, 500) });
  } catch (err) { next(err); }
}

module.exports = {
  rsvpInfo, rsvpSet, respond,
  guestStart, guestVerify, groups, groupPeople, forItem, calendar,
  interviewMeeting,
  config, list, details, create, update, cancel, meetNow, info, join, knock, knockStatus, knocks, decide, muteSomeone, lowerHand, pull, ringAnswer, removeSomeone, chatList, chatSend, chatFile, cohost, cohosts, inviteEmail, guestLink, saveAgenda, MEET_FILE_MAX, endMeeting,
  startRecording, stopRecording, listRecordings, listAllRecordings, recordingFile, deleteRecording, getNotes, saveNotes,
  getSettings, saveSettings, reminderSettings,
  webhook, createMeeting, initMeetingJobs, linkOf, remind, rollRecurring,   // remind / rollRecurring: the minute job (exported for tests)
};
