// ─────────────────────────────────────────────────────────────
// src/services/chatCalls.js  —  Allatone Connect calls: 1-to-1, growing into group calls
// ─────────────────────────────────────────────────────────────
// The sound / video goes browser to browser (WebRTC). A call starts 1-to-1
// from a direct chat; anyone in it can add people (up to MAX_PEOPLE) — the
// call simply grows, like WhatsApp: nobody is moved anywhere, nothing drops.
// Every pair of people has its own connection (a small "mesh"); a newcomer
// connects to everyone already in the call. This server only:
//   rings     call:start → the other person's tabs get call:incoming (offline →
//             "offline", on another call → "busy"); call:add rings more people
//             (call:incoming with `group`); no answer in 35 s → missed
//   connects  call:accept → ack { members already in } → the newcomer sends each
//             of them an offer; call:signal { to, data } passes connection details
//             between two people of the call; call:media mic / camera / screen
//   tells     call:joined · call:left · call:members (who is in / still ringing)
//   ends      call:decline · call:cancel · call:end (I leave) · a tab closing;
//             when one person is left the call ends
// Every call is kept in chat_calls and shown as a line in the chat it started
// in (missed calls also ring the bell). Network help: STUN (CHAT_STUN_URLS,
// default Google's) and TURN (CHAT_TURN_URLS with CHAT_TURN_SECRET for coturn's
// time-limited passwords, or CHAT_TURN_USERNAME / CHAT_TURN_PASSWORD).
// Phones (Allatone for Android, pushService): an incoming call also rings the
// phone — full-screen, Answer / Decline — even when no tab is open; a tab that
// connects while a call rings for that person gets call:incoming then; Decline
// on the phone ends it for them (declineByToken); the ring stops when they answer
// anywhere or the call ends.
// ─────────────────────────────────────────────────────────────

const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { toDb } = require('./fsTime');

const RING_MS = 35000;
const MAX_PEOPLE = 6;          // everyone in a call (each pair has its own connection)
const push = require('./pushService');
const DROP_GRACE = 30000;   // a call in progress survives a dropped live connection this long
const jwt = require('jsonwebtoken');
let ioRef = null;   // for declines from a phone (no socket)
// callId → { id, conversationId, hostId, calleeId (the first person called), video, startedAt, answeredAt,
//   from, members: Map(userId → { id, name, state: ringing | joined | left | declined | missed, socket, joinedAt, seconds, invitedBy, timer, drop, phoneStopped }) }
const calls = new Map();

const live = (m) => m.state === 'ringing' || m.state === 'joined';
const joined = (c) => [...c.members.values()].filter((m) => m.state === 'joined');
const inCall = (userId) => [...calls.values()].some((c) => { const m = c.members.get(userId); return m && live(m); });
// talking now (ringing doesn't count) — for the status people see
const onCall = (userId) => [...calls.values()].some((c) => c.members.get(userId)?.state === 'joined');
const peopleOnCalls = () => [...calls.values()].flatMap((c) => joined(c).map((m) => m.id));
const fmt = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const peopleOf = (c) => [...c.members.values()].filter(live).map((m) => ({ id: m.id, name: m.name, state: m.state }));
// each person's time in the call: segments [{ join, leave }] (epoch ms) — someone can leave and be added again
function joinSeg(m) { m.segments = m.segments || []; m.segments.push({ join: Date.now() }); }
function leaveSeg(m) { const last = m.segments?.[m.segments.length - 1]; if (last && !last.leave) last.leave = Date.now(); }
// everyone ever rung into the call, for the People panel: who started it, who added whom, joins / leaves
const historyOf = (c) => [...c.members.values()].map((m) => ({
  id: m.id, name: m.name, state: m.state, host: m.id === c.hostId,
  invitedBy: m.invitedBy && m.invitedBy !== m.id ? (c.members.get(m.invitedBy)?.name || null) : null, invitedById: m.invitedBy || null,
  invitedAt: m.invitedAt || null, endedAt: m.endedAt || null, segments: m.segments || [],
  invites: (m.invites || []).map((i) => ({ by: i.by, byName: c.members.get(i.by)?.name || null, at: i.at })),
}));
const isGroup = (c) => c.members.size > 2;

function iceServers(userId) {
  const list = [];
  const stun = (process.env.CHAT_STUN_URLS ?? 'stun:stun.l.google.com:19302').split(',').map((x) => x.trim()).filter(Boolean);
  if (stun.length) list.push({ urls: stun });
  const turn = String(process.env.CHAT_TURN_URLS || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (turn.length) {
    if (process.env.CHAT_TURN_SECRET) {
      const username = `${Math.floor(Date.now() / 1000) + 12 * 3600}:${userId}`;
      const credential = crypto.createHmac('sha1', process.env.CHAT_TURN_SECRET).update(username).digest('base64');
      list.push({ urls: turn, username, credential });
    } else if (process.env.CHAT_TURN_USERNAME) {
      list.push({ urls: turn, username: process.env.CHAT_TURN_USERNAME, credential: process.env.CHAT_TURN_PASSWORD || '' });
    }
  }
  return list;
}

async function chatBase(userId) {
  const [[u]] = await pool.query('SELECT role FROM users WHERE id = ?', [userId]);
  return ['client_admin', 'client_user'].includes(u?.role) ? '/portal/chat' : u?.role === 'intern' ? '/intern/chat' : '/chat';
}
async function nameOf(userId) {
  const [[u]] = await pool.query("SELECT CONCAT(first_name, ' ', last_name) AS name FROM users WHERE id = ?", [userId]);
  if (u && String(u.name || '').trim()) return u.name;
  // Synced CRM/source members have a principal but no HRMS users row.
  const [[p]] = await pool.query('SELECT display_name, email FROM connect_principals WHERE id = ?', [userId]);
  return (p && (p.display_name || p.email)) || 'Someone';
}

// a missed call → the bell (the person who was rung)
async function missedBell(call, userId, group) {
  try {
    const kind = call.video ? 'video call' : 'voice call';
    const base = await chatBase(userId);
    require('./notificationService').createNotification({
      userId, workspaceId: call.workspaceId, type: 'chat', title: `Missed ${group ? 'group ' : ''}${kind} from ${call.from?.name || 'someone'}`,
      message: group ? 'They tried to add you to a call' : 'Open the chat to call back',
      link: call.conversationId && !group ? `${base}?c=${call.conversationId}` : base, entityType: 'chat', entityId: null,
    });
  } catch { /* the bell is best effort */ }
}

// The call line in the chat it started in (+ bell for a missed 1-to-1 call) and everyone's day log
async function finish(call, status, reason) {
  if (call.done) return;
  call.done = true;
  clearTimeout(call.timer);
  for (const m of call.members.values()) {
    clearTimeout(m.timer); clearTimeout(m.drop);
    if (m.state === 'joined') leaveSeg(m);
    if (m.state === 'joined' && m.joinedAt) m.seconds = (m.seconds || 0) + Math.round((Date.now() - m.joinedAt) / 1000);
    if (m.state === 'ringing' && !m.phoneStopped) { m.phoneStopped = true; push.stopRing([m.id], call.id).catch(() => {}); }
  }
  calls.delete(call.id);
  const rt = require('./chatRealtime');
  const duration = call.answeredAt ? Math.max(0, Math.round((Date.now() - call.answeredAt) / 1000)) : null;
  const everyone = [...call.members.values()].filter((m) => m.seconds > 0 || m.id === call.hostId);
  const group = [...call.members.values()].filter((m) => m.seconds > 0).length > 2;
  const kind = `${group ? 'Group ' : ''}${call.video ? (group ? 'video call' : 'Video call') : (group ? 'voice call' : 'Voice call')}`;
  const body = status === 'answered' ? `${kind} · ${fmt(duration || 0)}${group ? ` · ${[...call.members.values()].filter((m) => m.seconds > 0).length} people` : ''}`
    : status === 'declined' ? `${kind} — declined`
      : status === 'busy' ? `${kind} — busy`
        : status === 'failed' ? `${kind} — couldn’t connect`
          : status === 'cancelled' ? `${kind} — cancelled`
            : `Missed ${kind.toLowerCase()}`;
  try {
    const [r] = await pool.query("INSERT INTO chat_messages (created_at, conversation_id, sender_id, kind, body) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, 'call', ?)", [call.conversationId, call.hostId, body]);
    const msgId = r.insertId;
    await pool.query(
      `INSERT INTO chat_calls (id, conversation_id, caller_id, callee_id, video, status, started_at, answered_at, ended_at, duration_sec, end_reason, message_id)
       VALUES (?, ?, ?, ?, ?, ?, (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE) - INTERVAL ? SECOND, ?, (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, ?)`,
      [call.id, call.conversationId, call.hostId, call.calleeId, call.video ? 1 : 0, status, Math.round((Date.now() - call.startedAt) / 1000),
        call.answeredAt ? toDb(new Date(call.answeredAt)) : null,   // DB wall clock, like NOW()
        duration, reason || null, msgId]);
    await pool.query('UPDATE chat_conversations SET last_message_id = GREATEST(COALESCE(last_message_id, 0), ?), last_message_at = (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE) WHERE id = ?', [msgId, call.conversationId]);
    // everyone's day log: the time they talked (group: each person their own minutes)
    if (status === 'answered') {
      if (group) await require('./meetingWorkLog').logGroupCall({ callId: call.id, video: call.video, people: everyone.filter((m) => m.seconds > 0).map((m) => ({ id: m.id, seconds: m.seconds })) });
      else await require('./meetingWorkLog').logCall({ callId: call.id, callerId: call.hostId, calleeId: call.calleeId, video: call.video, durationSec: duration });
    }
    await pool.query('UPDATE chat_members SET hidden = 0 WHERE conversation_id = ?', [call.conversationId]);
    const callee = call.members.get(call.calleeId);
    const seen = ['missed', 'offline', 'busy'].includes(status) ? [call.hostId] : [call.hostId, call.calleeId];
    await pool.query('UPDATE chat_members SET last_read_id = GREATEST(last_read_id, ?) WHERE conversation_id = ? AND user_id IN (?)', [msgId, call.conversationId, seen]);
    const [[row]] = await pool.query('SELECT * FROM chat_messages WHERE id = ?', [msgId]);
    const [msg] = await require('../controllers/chatController').shapeMessages([row]);
    rt.emitToUsers([call.hostId, call.calleeId], 'message:new', msg, call.workspaceId);
    if (['missed', 'offline'].includes(status) && callee) await missedBell(call, call.calleeId, false);
    // who was in the call, and when (the call's details; group calls in each person's call history)
    for (const m of call.members.values()) {
      const segs = (m.segments || []).filter((x) => x.join);
      const end = m.id === call.hostId ? 'host' : m.state === 'joined' || m.state === 'left' ? (m.state === 'joined' ? 'joined' : 'left')
        : m.state === 'ringing' ? (['offline', 'busy'].includes(status) ? status : status === 'missed' ? 'missed' : 'cancelled') : m.state;
      const at = (ms) => (ms ? toDb(new Date(ms)) : null);
      await pool.query(
        `INSERT INTO chat_call_people (call_id, user_id, invited_by, invited_at, first_join, last_leave, segments, seconds, status, invites) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE segments = VALUES(segments), seconds = VALUES(seconds), status = VALUES(status), last_leave = VALUES(last_leave), invites = VALUES(invites)`,
        [call.id, m.id, m.invites?.[0]?.by || m.invitedBy || null, at(m.invites?.[0]?.at || m.invitedAt || call.startedAt), at(segs[0]?.join), at(segs[segs.length - 1]?.leave), JSON.stringify(segs), m.seconds || 0, end, JSON.stringify(m.invites || [])]).catch((e) => console.warn('call people:', e.message));
    }
  } catch (e) { console.warn('call log:', e.message); }
}

// Socket handlers for one connected tab
function attach(io, socket) {
  ioRef = io;
  const me = socket.data.userId;
  const ws = socket.data.user?.workspaceId;   // a call never leaves its workspace
  const toSocket = (sid, event, data) => sid && io.to(sid).emit(event, data);
  const toUser = (uid, event, data) => io.to(`w:${ws}:u:${uid}`).emit(event, data);
  const ok = (ack, data) => typeof ack === 'function' && ack(data);
  const mine = (callId) => {
    const c = calls.get(String(callId || ''));
    // A socket belongs to exactly one workspace; a call id from another
    // workspace is never controllable through this connection.
    return c && c.workspaceId === ws && c.members.get(me) && live(c.members.get(me)) ? c : null;
  };
  // tell everyone in the call (joined) — except one
  const toJoined = (c, event, data, except = null) => { for (const m of joined(c)) if (m.id !== except) toSocket(m.socket, event, data); };
  const members = (c) => toJoined(c, 'call:members', { callId: c.id, members: peopleOf(c), history: historyOf(c), startedAt: c.answeredAt || null });
  // An app opened before group calls existed (the phone app kept running through an
  // update) can't take part in one — it would leave the others stuck on "Connecting…".
  // Up-to-date tabs say so when they connect (call:caps).
  socket.on('call:caps', (m) => { socket.data.callCaps = m && typeof m === 'object' ? m : {}; });
  const groupReady = (sid) => !!io.sockets.sockets.get(sid)?.data?.callCaps?.group;

  // ring one person into the call (the first callee, or someone added)
  async function ringOne(c, m, inviter, others) {
    const phone = await push.hasDevices(m.id).catch(() => false);
    const group = isGroup(c);
    const incoming = { callId: c.id, conversationId: group ? null : c.conversationId, video: c.video, from: inviter, ...(group ? { group: true, with: others } : {}) };
    toUser(m.id, 'call:incoming', incoming);
    m.incoming = incoming;
    if (phone) {
      const base = await chatBase(m.id);
      push.ring([m.id], {
        kind: 'call', id: c.id, title: group ? `${inviter.name} — group call` : inviter.name,
        body: group ? `With ${others.map((o) => o.name.split(' ')[0]).join(', ')}` : c.video ? 'Video call' : 'Voice call', video: c.video,
        link: group ? `${base}?answer=${c.id}` : `${base}?c=${c.conversationId}&answer=${c.id}`,
        declineToken: jwt.sign({ k: 'decline', c: c.id, u: m.id }, process.env.JWT_ACCESS_SECRET, { expiresIn: '2m' }),
      }).catch(() => {});
    }
    m.timer = setTimeout(() => {
      if (c.done || m.state !== 'ringing') return;
      m.state = 'missed'; m.endedAt = Date.now();
      toUser(m.id, 'call:ended', { callId: c.id, reason: 'missed' });
      if (!m.phoneStopped) { m.phoneStopped = true; push.stopRing([m.id], c.id).catch(() => {}); }
      if (!c.answeredAt) {   // nobody ever answered the 1-to-1 call
        toJoined(c, 'call:ended', { callId: c.id, reason: 'no_answer' });
        finish(c, 'missed', 'no_answer');
      } else { members(c); missedBell(c, m.id, true); }
    }, RING_MS);
  }

  // call:start { conversationId, video } → ack { callId, iceServers } | { error }
  socket.on('call:start', async (msg, ack) => {
    try {
      const cid = String(msg?.conversationId || '');
      const [rows] = await pool.query(
        `SELECT c.kind, c.workspace_id, m.user_id FROM chat_conversations c INNER JOIN chat_members m ON m.conversation_id = c.id AND m.left_at IS NULL WHERE c.id = ? AND c.workspace_id = ?`, [cid, ws]);
      if (!rows.length || !rows.some((r) => r.user_id === me)) return ok(ack, { error: 'Chat not found' });
      if (rows[0].kind !== 'direct') return ok(ack, { error: 'Start a call from a 1-to-1 chat, then add people' });
      const calleeId = rows.find((r) => r.user_id !== me)?.user_id;
      if (!calleeId) return ok(ack, { error: 'Nobody to call' });
      const [[calleeMember]] = await pool.query(
        "SELECT 1 AS ok FROM workspace_memberships WHERE workspace_id = ? AND principal_id = ? AND status = 'active'",
        [rows[0].workspace_id || ws, calleeId]);
      if (!calleeMember) return ok(ack, { error: 'offline' });
      if (inCall(me)) return ok(ack, { error: 'You are already on a call' });
      const rt = require('./chatRealtime');
      const from = { id: me, name: await nameOf(me) };
      const call = { id: uuidv4(), conversationId: cid, workspaceId: rows[0].workspace_id || ws, hostId: me, calleeId, video: !!msg?.video, startedAt: Date.now(), from, members: new Map() };
      call.members.set(me, { id: me, name: from.name, state: 'joined', socket: socket.id, joinedAt: Date.now(), invitedAt: Date.now(), segments: [{ join: Date.now() }] });
      call.members.set(calleeId, { id: calleeId, name: await nameOf(calleeId), state: 'ringing', invitedBy: me, invitedAt: Date.now(), invites: [{ by: me, at: Date.now() }] });
      const phone = await push.hasDevices(calleeId).catch(() => false);
      if (!rt.isOnline(calleeId) && !phone) { await finish(call, 'offline', 'offline'); return ok(ack, { error: 'offline' }); }
      if (inCall(calleeId)) { await finish(call, 'busy', 'busy'); return ok(ack, { error: 'busy' }); }
      calls.set(call.id, call);
      await ringOne(call, call.members.get(calleeId), from, []);
      ok(ack, { callId: call.id, iceServers: iceServers(me), max: MAX_PEOPLE, history: historyOf(call) });
    } catch (e) { ok(ack, { error: 'Could not start the call' }); }
  });

  // call:add { callId, userIds } — someone in the call adds people → ack { added: [{ id, name }], skipped: [{ name, why }] }
  socket.on('call:add', async (msg, ack) => {
    try {
      const c = mine(msg?.callId);
      if (!c || c.members.get(me).state !== 'joined' || !c.answeredAt) return ok(ack, { error: 'Add people once the call has started' });
      const ids = [...new Set((Array.isArray(msg?.userIds) ? msg.userIds : []).map(String))].filter((x) => x !== me);
      if (!ids.length) return ok(ack, { error: 'Pick someone' });
      const stale = joined(c).filter((x) => !groupReady(x.socket));
      if (stale.length) return ok(ack, { error: `${stale.map((x) => (x.id === me ? 'Your' : `${x.name.split(' ')[0]}’s`)).join(', ')} Sellspark is an older version — close and reopen the app (or refresh the page) to add people to a call` });
      const [rows] = await pool.query(
        `SELECT u.id, CONCAT(u.first_name, ' ', u.last_name) AS name, u.role, u.is_active
           FROM users u WHERE u.id IN (?)
         UNION ALL
         SELECT p.id, COALESCE(p.display_name, p.email) AS name, 'employee' AS role, IF(p.status = 'active', 1, 0) AS is_active
           FROM connect_principals p
          WHERE p.id IN (?) AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p.id)`, [ids, ids]);
      // Only active members of this call's workspace can be added.
      const [memberRows] = await pool.query(
        "SELECT principal_id FROM workspace_memberships WHERE workspace_id = ? AND principal_id IN (?) AND status = 'active'",
        [c.workspaceId || ws, ids]);
      const memberSet = new Set(memberRows.map((r) => r.principal_id));
      const eligible = rows.filter((u) => memberSet.has(u.id));
      const rt = require('./chatRealtime');
      const inviter = { id: me, name: c.members.get(me).name };
      const added = []; const skipped = [];
      for (const u of eligible) {
        const cur = c.members.get(u.id);
        if (cur && live(cur)) { skipped.push({ name: u.name, why: cur.state === 'ringing' ? 'already ringing' : 'already in the call' }); continue; }
        if (!u.is_active || ['client_admin', 'client_user', 'vendor'].includes(u.role)) { skipped.push({ name: u.name, why: 'can’t be added' }); continue; }
        if ([...c.members.values()].filter(live).length >= MAX_PEOPLE) { skipped.push({ name: u.name, why: `a call holds ${MAX_PEOPLE} people` }); continue; }
        if (inCall(u.id)) { skipped.push({ name: u.name, why: 'on another call' }); continue; }
        if (!rt.isOnline(u.id) && !(await push.hasDevices(u.id).catch(() => false))) { skipped.push({ name: u.name, why: 'offline' }); continue; }
        // someone who was in earlier (left / declined) keeps their time; the ring starts fresh
        c.members.set(u.id, { id: u.id, name: u.name, state: 'ringing', invitedBy: me, invitedAt: Date.now(), seconds: cur?.seconds || 0, segments: cur?.segments || [], invites: [...(cur?.invites || []), { by: me, at: Date.now() }] });
        added.push({ id: u.id, name: u.name });
      }
      // everyone already there sees who is being rung; the new people see who is in
      for (const a of added) await ringOne(c, c.members.get(a.id), inviter, joined(c).filter((m) => m.id !== me).map((m) => ({ id: m.id, name: m.name })));
      if (added.length) members(c);
      ok(ack, { added, skipped });
    } catch (e) { ok(ack, { error: 'Couldn’t add people' }); }
  });

  // call:accept { callId } → ack { iceServers, members: [{ id, name }] (already in — I send each an offer), elapsedMs } | { error }
  socket.on('call:accept', (msg, ack) => {
    const c = mine(msg?.callId);
    const m = c?.members.get(me);
    if (!c || !m) return ok(ack, { error: 'This call has ended' });
    if (m.state !== 'ringing') return ok(ack, { error: 'Answered on another device' });
    if (isGroup(c) && !groupReady(socket.id)) return ok(ack, { error: 'Sellspark has been updated — close and reopen the app (or refresh the page), then answer again' });
    const others = joined(c).map((x) => ({ id: x.id, name: x.name }));
    m.state = 'joined'; m.socket = socket.id; m.joinedAt = Date.now(); m.endedAt = null; joinSeg(m);
    clearTimeout(m.timer);
    if (!c.answeredAt) c.answeredAt = Date.now();
    if (!m.phoneStopped) { m.phoneStopped = true; push.stopRing([me], c.id).catch(() => {}); }   // answered here → the phone stops ringing
    socket.to(`w:${ws}:u:${me}`).emit('call:ended', { callId: c.id, reason: 'answered_elsewhere' });   // stop ringing in my other tabs
    toJoined(c, 'call:joined', { callId: c.id, user: { id: me, name: m.name } }, me);
    toJoined(c, 'call:accepted', { callId: c.id }, me);   // the caller of a 1-to-1 call stops its ringtone
    members(c);
    ok(ack, { iceServers: iceServers(me), members: others, elapsedMs: Date.now() - c.answeredAt, max: MAX_PEOPLE, history: historyOf(c) });
  });

  // I say no: a 1-to-1 call ends; in a group call the others just see I declined
  socket.on('call:decline', (msg) => {
    const c = mine(msg?.callId);
    const m = c?.members.get(me);
    if (!c || !m || m.state !== 'ringing') return;
    m.state = 'declined'; m.endedAt = Date.now(); clearTimeout(m.timer);
    if (!m.phoneStopped) { m.phoneStopped = true; push.stopRing([me], c.id).catch(() => {}); }
    socket.to(`w:${ws}:u:${me}`).emit('call:ended', { callId: c.id, reason: 'declined' });
    if (!c.answeredAt) { toJoined(c, 'call:ended', { callId: c.id, reason: 'declined' }); finish(c, 'declined', 'declined'); return; }
    toJoined(c, 'call:declined', { callId: c.id, user: { id: me, name: m.name } });
    members(c);
  });

  // the caller hangs up while it still rings
  socket.on('call:cancel', (msg) => {
    const c = mine(msg?.callId);
    if (!c || c.hostId !== me || c.answeredAt) return;
    for (const m of c.members.values()) if (m.state === 'ringing') toUser(m.id, 'call:ended', { callId: c.id, reason: 'cancelled' });
    finish(c, 'cancelled', 'cancelled');
  });

  // I leave: the others carry on; one person left → the call ends
  function leave(c, uid, reason) {
    const m = c.members.get(uid);
    if (!m || c.done) return;
    if (!c.answeredAt) {   // still ringing (1-to-1) — the caller cancelled
      for (const x of c.members.values()) if (x.state === 'ringing') toUser(x.id, 'call:ended', { callId: c.id, reason: 'cancelled' });
      finish(c, 'cancelled', 'cancelled');
      return;
    }
    if (m.state === 'joined' && m.joinedAt) m.seconds = (m.seconds || 0) + Math.round((Date.now() - m.joinedAt) / 1000);
    if (m.state === 'joined') leaveSeg(m);
    m.state = 'left'; m.endedAt = Date.now(); clearTimeout(m.drop);
    const rest = joined(c);
    if (rest.length <= 1) {
      for (const x of rest) toSocket(x.socket, 'call:ended', { callId: c.id, reason });
      for (const x of c.members.values()) if (x.state === 'ringing') { toUser(x.id, 'call:ended', { callId: c.id, reason: 'cancelled' }); if (!x.phoneStopped) { x.phoneStopped = true; push.stopRing([x.id], c.id).catch(() => {}); } }
      finish(c, reason === 'failed' && !c.answeredAt ? 'failed' : 'answered', reason);
      return;
    }
    toJoined(c, 'call:left', { callId: c.id, user: { id: uid, name: m.name }, reason });
    members(c);
  }

  socket.on('call:end', (msg) => {
    const c = mine(msg?.callId);
    if (!c) return;
    const m = c.members.get(me);
    if (m.state === 'ringing') {   // "ended" while it rang for me = decline
      m.state = 'declined'; m.endedAt = Date.now(); clearTimeout(m.timer);
      socket.to(`u:${me}`).emit('call:ended', { callId: c.id, reason: 'declined' });
      if (!c.answeredAt) { toJoined(c, 'call:ended', { callId: c.id, reason: 'declined' }); finish(c, 'declined', 'declined'); return; }
      toJoined(c, 'call:declined', { callId: c.id, user: { id: me, name: m.name } }); members(c);
      return;
    }
    leave(c, me, msg?.failed ? 'failed' : 'hung_up');
  });

  // connection details between two people of the call: { callId, to, data }
  // call:chat { callId } → ack { conversationId }: the chat with everyone in this call. A 1-to-1
  // call has its chat already; a group call gets one group, shared by everyone in it.
  socket.on('call:chat', async (msg, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    try {
      const c = mine(msg?.callId);
      if (!c || !live(c.members.get(me) || {})) return reply({ error: 'This call has ended' });
      if (!isGroup(c) && c.conversationId) return reply({ conversationId: c.conversationId });
      const { addMembers, systemLine } = require('../controllers/chatController');   // lazy: avoids a require loop
      const people = [...c.members.values()].filter(live);
      if (!c.chatId) {
        const id = uuidv4();
        const names = people.map((p) => String(p.name || '').split(' ')[0]).filter(Boolean).join(', ').slice(0, 80);
        await pool.query("INSERT INTO chat_conversations (created_at, id, workspace_id, kind, name, description, created_by) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, 'group', ?, ?, ?)", [id, c.workspaceId || ws, `Call: ${names}`, 'Chat from a group call', me]);
        c.chatId = id;
        await addMembers(id, [me], 'owner');
        await systemLine(id, 'Chat for this group call');
      }
      const [have] = await pool.query('SELECT user_id FROM chat_members WHERE conversation_id = ? AND left_at IS NULL', [c.chatId]);
      const add = people.map((p) => p.id).filter((u) => !have.some((h) => h.user_id === u));
      if (add.length) await addMembers(c.chatId, add);
      return reply({ conversationId: c.chatId });
    } catch (e) { console.warn('call:chat', e.message); return reply({ error: 'Could not open the chat' }); }
  });

  socket.on('call:signal', (msg) => {
    const c = mine(msg?.callId);
    const m = c?.members.get(me);
    if (!c || m.state !== 'joined' || m.socket !== socket.id) return;
    const to = c.members.get(String(msg?.to || '')) || (!isGroup(c) ? joined(c).find((x) => x.id !== me) : null);   // older 1-to-1 tabs send no `to`
    if (!to || to.state !== 'joined') return;
    toSocket(to.socket, 'call:signal', { callId: c.id, from: me, data: msg.data });
  });

  // mic / camera / screen changes → everyone else's display
  socket.on('call:media', (msg) => {
    const c = mine(msg?.callId);
    if (!c || c.members.get(me).state !== 'joined') return;
    toJoined(c, 'call:media', { callId: c.id, from: me, mic: !!msg.mic, camera: !!msg.camera, screen: !!msg.screen }, me);
  });

  // a call already ringing for me (e.g. I opened the app from the phone's ring) → this tab rings too
  for (const c of calls.values()) {
    const m = c.members.get(me);
    if (m?.state === 'ringing' && m.incoming) socket.emit('call:incoming', m.incoming);
  }

  // the live connection dropped. A ringing call I started ends; in a call in progress
  // I have DROP_GRACE to come back (the phone app in the background, a network blip —
  // the sound goes person-to-person and usually keeps going): my new connection sends
  // call:resume. Not back in time → I leave the call.
  socket.on('disconnect', () => {
    for (const c of [...calls.values()]) {
      const m = c.members.get(me);
      if (!m || m.socket !== socket.id || m.state !== 'joined') continue;
      if (!c.answeredAt) { leave(c, me, 'cancelled'); continue; }
      clearTimeout(m.drop);
      m.drop = setTimeout(() => {
        if (c.done || m.socket !== socket.id || m.state !== 'joined') return;   // came back meanwhile
        leave(c, me, 'disconnected');
      }, DROP_GRACE);
    }
  });
  // call:resume { callId } — back after a dropped connection: this connection carries the call now
  socket.on('call:resume', (msg, ack) => {
    const c = mine(msg?.callId);
    const m = c?.members.get(me);
    if (!c || c.done || !m || m.state !== 'joined') return ok(ack, { ok: false });
    m.socket = socket.id;
    clearTimeout(m.drop);
    ok(ack, { ok: true });
  });
}

// Decline from the phone's ringing screen (signed token in the push — no session)
function declineByToken(token) {
  let t;
  try { t = jwt.verify(String(token || ''), process.env.JWT_ACCESS_SECRET); } catch { return false; }
  if (t.k !== 'decline') return false;
  const c = calls.get(String(t.c || ''));
  const m = c?.members.get(t.u);
  if (!c || !m || m.state !== 'ringing') return false;
  m.state = 'declined'; m.endedAt = Date.now(); clearTimeout(m.timer); m.phoneStopped = true;
  if (ioRef) {
    ioRef.to(`w:${c.workspaceId}:u:${t.u}`).emit('call:ended', { callId: c.id, reason: 'declined' });
    if (!c.answeredAt) {
      for (const x of joined(c)) ioRef.to(x.socket).emit('call:ended', { callId: c.id, reason: 'declined' });
    } else {
      for (const x of joined(c)) { ioRef.to(x.socket).emit('call:declined', { callId: c.id, user: { id: m.id, name: m.name } }); ioRef.to(x.socket).emit('call:members', { callId: c.id, members: peopleOf(c), history: historyOf(c), startedAt: c.answeredAt || null }); }
    }
  }
  if (!c.answeredAt) finish(c, 'declined', 'declined');
  return true;
}

module.exports = { attach, iceServers, declineByToken, activeCalls: () => calls.size, onCall, peopleOnCalls, MAX_PEOPLE };
