// ─────────────────────────────────────────────────────────────
// src/services/alertCalls.js  —  Alert calls (Allatone Connect)
// ─────────────────────────────────────────────────────────────
// An alert that rings like a call — on every open tab (alert:ring), the desktop app
// and the phone (pushService.ring) — with Acknowledge · Join incident room · Dismiss.
//   URL Monitor: a URL in a project group goes DOWN → the project team is rung (mode
//     'first': the first Acknowledge stops it for everyone and is posted in
//     #allatone-alert); it comes back up → the call ends.
//   Urgent broadcast → every staff recipient is rung (mode 'each': each acknowledges).
//   Any other alert (notificationService.createNotification) → that person, when its topic is set
//     to ring (Settings → Meetings → Alert calls, or the person's own My notifications): Open · Dismiss.
//   Reminder (services/reminders.js) → its people at the set time (mode 'each', force:
//     rings even when alert calls are off / in quiet hours; Done · Snooze).
// Nobody acknowledges → rung again after retry_min; still nobody (mode first) → the
// URL's owner is rung; then it ends. Join → the incident room (a Connect meeting,
// made on the first Join, everyone rung is invited). Quiet hours → no ringing
// (the bell / email / channel still say it).
//   start({...})  acknowledge / decline / join / detail  ·  endFor(kind, refId)  ·  tick()
// ─────────────────────────────────────────────────────────────

const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const live = require('./chatRealtime');
const push = require('./pushService');
const { LEGACY_WORKSPACE_ID } = require('../config/workspace');

const STAFF = ['super_admin', 'hr_manager', 'finance', 'employee', 'intern'];
const DEFAULTS = { enabled: true, retryMin: 5, quietFrom: null, quietTo: null, ringTopics: [] };
let cache = null; let cacheAt = 0;
const chat = () => require('../controllers/chatController');

async function settings() {
  if (cache && Date.now() - cacheAt < 30000) return cache;
  try {
    const [[r]] = await pool.query('SELECT * FROM alert_call_settings WHERE id = 1');
    let topics = []; try { topics = typeof r?.ring_topics === 'string' ? JSON.parse(r.ring_topics) : r?.ring_topics || []; } catch { topics = []; }
    cache = r ? { enabled: !!r.enabled, retryMin: Number(r.retry_min) || 5, quietFrom: r.quiet_from || null, quietTo: r.quiet_to || null, ringTopics: Array.isArray(topics) ? topics : [] } : { ...DEFAULTS };
  } catch { cache = { ...DEFAULTS }; }   // before the migration
  cacheAt = Date.now();
  return cache;
}
const forgetSettings = () => { cache = null; };

// quiet hours, IST — "22:00"–"07:00" wraps past midnight
function quietNow(s, at = new Date()) {
  if (!s.quietFrom || !s.quietTo || s.quietFrom === s.quietTo) return false;
  const now = at.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
  return s.quietFrom < s.quietTo ? now >= s.quietFrom && now < s.quietTo : now >= s.quietFrom || now < s.quietTo;
}

const payload = (c) => ({ id: c.id, kind: c.kind, title: c.title, body: c.body || '', mode: c.mode, meetingCode: c.meeting_code || null, link: c.link || null });
function ringUsers(c, ids) {
  if (!ids.length) return;
  live.emitToUsers(ids, 'alert:ring', payload(c));
  push.ring(ids, { kind: 'meet', id: c.id, title: c.kind === 'monitor' ? '🔴 Alert — site down' : c.kind === 'test' ? '🔔 Test alert call' : c.kind === 'reminder' ? '⏰ Reminder' : c.kind === 'notify' ? '🔔 Alert' : '🚨 Urgent', body: c.title, link: `/alert-call/${c.id}` }).catch(() => {});
}
function stopFor(c, ids, by = null) {
  if (!ids.length) return;
  live.emitToUsers(ids, 'alert:stop', { id: c.id, by });
  push.stopRing(ids, c.id).catch(() => {});
}
async function load(id) {
  const [[c]] = await pool.query('SELECT * FROM alert_calls WHERE id = ?', [String(id)]);
  return c || null;
}
async function targetsOf(id, states = null) {
  const [rows] = await pool.query(`SELECT user_id FROM alert_call_targets WHERE alert_call_id = ? ${states ? 'AND state IN (?)' : ''}`, states ? [id, states] : [id]);
  return rows.map((r) => r.user_id);
}
async function post(c, userId, text) {
  if (!c.channel_id) return;
  try {
    if (!userId) { await chat().postSystem(c.channel_id, text); return; }   // nobody did it: the system name
    if (c.kind === 'monitor') await chat().alertChannel(c.sender_id || userId, [userId]);   // the poster is in the channel
    await chat().postBroadcast(c.channel_id, userId, text);
  } catch (e) { console.warn('alert call → channel:', e.message); }
}

// ring people; returns the alert call id (null: nobody to ring / switched off / quiet hours)
async function start({ kind, refId = null, title, body = '', userIds = [], mode = 'first', ownerId = null, senderId = null, channelId = null, force = false, link = null }) {
  try {
    const s = await settings();
    if (!force && (!s.enabled || quietNow(s))) return null;
    const want = [...new Set(userIds.filter(Boolean))];
    if (!want.length) return null;
    const [people] = await pool.query('SELECT id FROM users WHERE id IN (?) AND is_active = 1 AND role IN (?)', [want, STAFF]);
    const ids = people.map((p) => p.id);
    if (!ids.length) return null;
    const id = uuidv4();
    await pool.query(
      `INSERT INTO alert_calls (id, workspace_id, kind, ref_id, title, body, mode, owner_id, sender_id, channel_id, next_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW() + INTERVAL ? MINUTE)`,
      // Alert calls are started by HRMS (URL monitor, broadcasts, reminders): the legacy workspace in Phase 1.
      [id, LEGACY_WORKSPACE_ID, kind, refId, String(title).slice(0, 300), String(body || '').slice(0, 1000), mode, ownerId, senderId, channelId, s.retryMin]);
    if (link) await pool.query('UPDATE alert_calls SET link = ? WHERE id = ?', [String(link).slice(0, 500), id]);
    await pool.query('INSERT INTO alert_call_targets (alert_call_id, user_id) VALUES ?', [ids.map((u) => [id, u])]);
    ringUsers(await load(id), ids);
    return id;
  } catch (e) { console.error('Alert call failed:', e.message); return null; }
}

async function mine(id, userId) {
  const c = await load(id);
  if (!c) throw new AppError('Alert not found', 404);
  const [[t]] = await pool.query('SELECT * FROM alert_call_targets WHERE alert_call_id = ? AND user_id = ?', [c.id, userId]);
  if (!t) throw new AppError('Alert not found', 404);
  return { c, t };
}

async function acknowledge(id, userId) {
  const { c } = await mine(id, userId);
  const me = await chat().who(userId);
  await pool.query("UPDATE alert_call_targets SET state = 'acknowledged', acted_at = NOW() WHERE alert_call_id = ? AND user_id = ? AND state <> 'acknowledged'", [c.id, userId]);
  if (c.mode === 'first') {
    const [r] = await pool.query("UPDATE alert_calls SET status = 'acknowledged', acknowledged_by = ?, acknowledged_at = NOW(), next_at = NULL WHERE id = ? AND status = 'ringing'", [userId, c.id]);
    if (r.affectedRows) {
      stopFor(c, await targetsOf(c.id), me?.name || null);
      await post(c, userId, `✅ ${me?.name || 'Someone'} is on it — ${c.title}`);
    }
  } else {
    stopFor(c, [userId], me?.name || null);
    const left = await targetsOf(c.id, ['ringing']);
    if (!left.length) await pool.query("UPDATE alert_calls SET status = 'acknowledged', next_at = NULL WHERE id = ? AND status = 'ringing'", [c.id]);
  }
  return detail(c.id, userId);
}

async function decline(id, userId) {
  const { c } = await mine(id, userId);
  await pool.query("UPDATE alert_call_targets SET state = 'declined', acted_at = NOW() WHERE alert_call_id = ? AND user_id = ? AND state = 'ringing'", [c.id, userId]);
  stopFor(c, [userId]);
  return { ok: true };
}

// the incident room: made on the first Join (everyone rung is invited), then shared
const making = new Map();
async function join(id, userId) {
  const { c } = await mine(id, userId);
  if (c.status === 'ringing' && c.mode === 'first') await acknowledge(id, userId);
  else await pool.query("UPDATE alert_call_targets SET state = 'acknowledged', acted_at = COALESCE(acted_at, NOW()) WHERE alert_call_id = ? AND user_id = ? AND state <> 'acknowledged'", [c.id, userId]).then(() => stopFor(c, [userId]));
  await pool.query('UPDATE alert_call_targets SET joined = 1 WHERE alert_call_id = ? AND user_id = ?', [c.id, userId]);
  const fresh = await load(c.id);
  if (fresh.meeting_code) return fresh.meeting_code;
  if (!making.has(c.id)) {
    making.set(c.id, (async () => {
      const meet = require('../controllers/meetController');
      const me = await chat().who(userId);
      const invitees = (await targetsOf(c.id)).filter((u) => u !== userId).map((u) => ({ id: u }));
      const { meeting } = await meet.createMeeting({ host: me, title: `${c.kind === 'monitor' ? 'Incident' : 'Urgent'}: ${c.title}`.slice(0, 200), kind: 'instant', invitees, sendInvites: false, allowGuests: false });
      await pool.query('UPDATE alert_calls SET meeting_code = ? WHERE id = ? AND meeting_code IS NULL', [meeting.code, c.id]);
      const code = (await load(c.id)).meeting_code;
      live.emitToUsers(await targetsOf(c.id), 'alert:room', { id: c.id, meetingCode: code, by: me?.name || null });
      const base = String(process.env.CLIENT_URL || '').replace(/\/$/, '');
      await post(c, userId, `📹 ${me?.name || 'Someone'} opened the incident room — ${base}/meet/${code}`);
      return code;
    })().finally(() => setTimeout(() => making.delete(c.id), 5000)));
  }
  return making.get(c.id);
}

async function detail(id, userId) {
  const { c, t } = await mine(id, userId);
  const [people] = await pool.query(
    `SELECT t.user_id AS id, CONCAT(u.first_name, ' ', u.last_name) AS name, t.state, t.joined, t.acted_at
       FROM alert_call_targets t JOIN users u ON u.id = t.user_id WHERE t.alert_call_id = ? ORDER BY t.state = 'acknowledged' DESC, u.first_name`, [c.id]);
  const by = c.acknowledged_by ? people.find((p) => p.id === c.acknowledged_by)?.name || null : null;
  return { ...payload(c), status: c.status, createdAt: c.created_at, acknowledgedBy: by, acknowledgedAt: c.acknowledged_at, myState: t.state, people: people.map((p) => ({ ...p, joined: !!p.joined })) };
}

// a notification was just made for someone: ring them too when its topic rings — the company
// default (ring_topics) unless they chose for themselves (My notifications). One ring at a time:
// another alert within a minute only goes to the bell.
const SKIP = /^(reminder|monitor_|broadcast_urgent|chat|alert)/;
async function ringForNotification({ userId, type, title, message, link }) {
  try {
    if (!userId || !type || SKIP.test(type)) return;
    const { topicOf, canRing } = require('../config/notificationPrefs');
    const topic = topicOf(type);
    if (!topic || !canRing(topic)) return;
    const s = await settings();
    const mine = (await require('./notifyPrefs').get(userId))[topic.key] || {};
    if (mine.inapp === false) return;
    if (!(mine.ring === true || (mine.ring !== false && s.ringTopics.includes(topic.key)))) return;
    const [[recent]] = await pool.query(
      `SELECT 1 AS ok FROM alert_calls c JOIN alert_call_targets t ON t.alert_call_id = c.id AND t.user_id = ?
        WHERE c.kind = 'notify' AND c.status = 'ringing' AND c.created_at > NOW() - INTERVAL 1 MINUTE LIMIT 1`, [userId]);
    if (recent) return;
    await start({ kind: 'notify', title, body: message || topic.label, userIds: [userId], mode: 'each', link: link || '/notifications' });
  } catch (e) { console.warn('ring for notification:', e.message); }
}

// the URL came back up (or the alert is over some other way) → stop ringing
async function endFor(kind, refId) {
  try {
    const [rows] = await pool.query("SELECT * FROM alert_calls WHERE kind = ? AND ref_id = ? AND status = 'ringing'", [kind, refId]);
    for (const c of rows) {
      await pool.query("UPDATE alert_calls SET status = 'ended', ended_at = NOW(), next_at = NULL WHERE id = ?", [c.id]);
      stopFor(c, await targetsOf(c.id, ['ringing']));
    }
  } catch (e) { console.warn('alert call end:', e.message); }
}

// every 30 s: nobody acknowledged → ring again → ring the owner → end
async function tick() {
  let rows;
  try { [rows] = await pool.query("SELECT * FROM alert_calls WHERE status = 'ringing' AND next_at IS NOT NULL AND next_at <= NOW() LIMIT 50"); } catch { return; }
  const s = await settings();
  for (const c of rows) {
    try {
      const waiting = await targetsOf(c.id, ['ringing']);
      if (c.round === 1 && waiting.length && (c.kind === 'reminder' || !quietNow(s))) {
        await pool.query('UPDATE alert_calls SET round = 2, next_at = NOW() + INTERVAL ? MINUTE WHERE id = ?', [s.retryMin, c.id]);
        ringUsers(c, waiting);
      } else if (c.round <= 2 && c.mode === 'first' && c.owner_id && !quietNow(s)) {
        await pool.query("INSERT INTO alert_call_targets (alert_call_id, user_id, state) VALUES (?, ?, 'ringing') ON DUPLICATE KEY UPDATE state = 'ringing'", [c.id, c.owner_id]);
        await pool.query('UPDATE alert_calls SET round = 3, next_at = NOW() + INTERVAL ? MINUTE WHERE id = ?', [s.retryMin, c.id]);
        ringUsers(c, [c.owner_id]);
        require('./notificationService').createNotification({ workspaceId: c.workspace_id, userId: c.owner_id, type: 'monitor_down', title: `Nobody answered: ${c.title}`, message: 'The project team didn’t acknowledge the alert call — you are being rung now.', link: `/alert-call/${c.id}`, entityType: 'alert_call', entityId: c.id }).catch(() => {});
      } else {
        await pool.query("UPDATE alert_calls SET status = 'ended', ended_at = NOW(), next_at = NULL WHERE id = ?", [c.id]);
        stopFor(c, waiting);
        if (c.mode === 'first') await post(c, null, `⚠️ Nobody acknowledged the alert call — ${c.title}`);
      }
    } catch (e) { console.warn('alert call tick:', e.message); }
  }
}
let timer = null;
function initAlertCalls() { if (!timer) timer = setInterval(() => tick().catch(() => {}), 30000); }

module.exports = { settings, forgetSettings, quietNow, start, mine, ringForNotification, acknowledge, decline, join, detail, endFor, tick, initAlertCalls };
