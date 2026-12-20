// ─────────────────────────────────────────────────────────────
// src/services/presence.js  —  everyone's status, like Teams
// ─────────────────────────────────────────────────────────────
// One status per person, worked out here and nowhere else. First match wins:
//   Appear offline (set by them)   Offline, to everyone else
//   Do not disturb (set by them)   stays on through calls and meetings
//   in a call · in a meeting       automatic, from the live call / LiveKit attendance
//   On leave (set by them)         even when signed out
//   not connected                  On leave if an approved leave covers now, otherwise Offline
//   anything else set by them      Available · Busy · Be right back · Away
//   approved leave today           On leave, until its last day
//   no mouse / keys for 5 minutes  Away (each open app reports presence:idle)
//   otherwise                      Available
// What someone set by hand ends at `until`, or when they reset it (user_presence).
// A sweep every few seconds sends only what changed: socket event "presence".
// Staff see everyone; clients / vendors only their contacts, and not a leave's dates.
// Which leave it is never leaves this file: "On leave", nothing about the type or reason.
// ─────────────────────────────────────────────────────────────

const { pool } = require('../config/db');

const CAN_SET = ['available', 'busy', 'dnd', 'brb', 'away', 'on_leave', 'offline'];
const SWEEP_MS = 5000;
const MEETINGS_MS = 10000;
const SLOW_MS = 60000;      // what's set by hand and today's leave (changes reach this process at once when set here)
const HALF_DAY_AT = 13;     // a half-day leave: morning before this hour (IST), afternoon from it
const MAX_DAYS = 366;

const manual = new Map();   // userId → { status, until: Date | null }
let onLeave = new Map();    // userId → last day of the leave, 'YYYY-MM-DD'
let inMeeting = new Set();
const awake = new Map();    // userId → Set of socket ids not reporting idle
const sent = new Map();     // userId → what everyone last heard
let sweeping = null;
let lastMeetings = 0;
let lastSlow = 0;

const live = () => require('./chatRealtime');
const calls = () => require('./chatCalls');

function istNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) % 24 };
}

const activeManual = (id) => {
  const m = manual.get(id);
  return m && (!m.until || m.until > new Date()) ? m : null;
};
const hidden = (id) => activeManual(id)?.status === 'offline';
const showsOnline = (id) => live().isOnline(id) && !hidden(id);

function statusOf(id) {
  const m = activeManual(id);
  const until = m?.until ? m.until.toISOString() : null;
  if (m?.status === 'offline') return { status: 'offline', until: null };
  const online = live().isOnline(id);
  const call = calls().onCall(id);
  const meeting = inMeeting.has(id);
  if (m?.status === 'dnd' && (online || call || meeting)) return { status: 'dnd', until };
  if (call) return { status: 'in_call', until: null };
  if (meeting) return { status: 'in_meeting', until: null };
  if (m?.status === 'on_leave') return { status: 'on_leave', until };
  const leave = onLeave.get(id);
  if (!online) return leave ? { status: 'on_leave', until: leave } : { status: 'offline', until: null };
  if (m) return { status: m.status, until };
  if (leave) return { status: 'on_leave', until: leave };
  return { status: awake.get(id)?.size ? 'available' : 'away', until: null };
}

// What someone sees about this person. outside = a client or vendor looking
function read(id, { outside = false } = {}) {
  const s = statusOf(id);
  return { online: showsOnline(id), seenAt: hidden(id) ? null : live().seenAt(id), status: s.status, until: outside && s.status === 'on_leave' ? null : s.until };
}

function publish(id) {
  const s = read(id);
  const key = `${s.status}|${s.online}|${s.until}`;
  const before = sent.get(id);
  if (before === key) return;
  sent.set(id, key);
  if (before === undefined && s.status === 'offline') return;   // nothing new: they were offline already
  live().emitPresence(id, { userId: id, ...s }, { userId: id, ...read(id, { outside: true }) }).catch(() => {});
}

async function loadMeetings() {
  const [rows] = await pool.query(
    `SELECT DISTINCT SUBSTRING_INDEX(a.identity, '~', 1) AS id
       FROM meetings m INNER JOIN meeting_attendance a ON a.meeting_id = m.id
      WHERE m.status = 'live' AND a.left_at IS NULL AND a.joined_at > NOW() - INTERVAL 12 HOUR`);
  inMeeting = new Set(rows.map((r) => r.id));
  lastMeetings = Date.now();
}

async function loadSlow() {
  const { day, hour } = istNow();
  const [rows] = await pool.query(
    `SELECT user_id, session, start_date = end_date AS one_day, DATE_FORMAT(end_date, '%Y-%m-%d') AS last_day
       FROM leave_requests WHERE status = 'approved' AND start_date <= ? AND end_date >= ?`, [day, day]);
  const next = new Map();
  for (const r of rows) {
    if (r.one_day && r.session === 'first_half' && hour >= HALF_DAY_AT) continue;
    if (r.one_day && r.session === 'second_half' && hour < HALF_DAY_AT) continue;
    if (!next.has(r.user_id) || next.get(r.user_id) < r.last_day) next.set(r.user_id, r.last_day);
  }
  onLeave = next;
  const [set] = await pool.query('SELECT user_id, status, until_at FROM user_presence');
  manual.clear();
  const ended = [];
  for (const r of set) {
    const until = r.until_at ? new Date(r.until_at) : null;
    if (until && until <= new Date()) ended.push(r.user_id); else manual.set(r.user_id, { status: r.status, until });
  }
  if (ended.length) await pool.query('DELETE FROM user_presence WHERE user_id IN (?) AND until_at IS NOT NULL', [ended]);
  lastSlow = Date.now();
}

async function sweep() {
  if (Date.now() - lastMeetings >= MEETINGS_MS) await loadMeetings().catch((e) => console.warn('presence meetings:', e.message));
  if (Date.now() - lastSlow >= SLOW_MS) {
    lastSlow = Date.now();   // tried: before the migration this would otherwise run every sweep
    await loadSlow().catch((e) => console.warn('presence:', e.message));
  }
  for (const id of new Set([...sent.keys(), ...manual.keys(), ...onLeave.keys(), ...inMeeting, ...awake.keys()])) publish(id);
  for (const id of calls().peopleOnCalls()) publish(id);
}

function start() {
  if (sweeping) return;
  sweep().catch(() => {});
  sweeping = setInterval(() => sweep().catch(() => {}), SWEEP_MS);
  sweeping.unref?.();
}

function stop() {
  if (sweeping) { clearInterval(sweeping); sweeping = null; }
}

// a socket came or went (chatRealtime)
function attach(socket) {
  const me = socket.data.userId;
  if (!awake.has(me)) awake.set(me, new Set());
  awake.get(me).add(socket.id);
  publish(me);
  socket.on('presence:idle', (idle) => {
    const set = awake.get(me);
    if (!set) return;
    if (idle) set.delete(socket.id); else set.add(socket.id);
    publish(me);
  });
  socket.on('disconnect', () => {
    const set = awake.get(me);
    if (set) { set.delete(socket.id); }
    setImmediate(() => publish(me));   // after chatRealtime has counted this socket out
  });
}

// LiveKit said someone joined or left: no need to wait for the next sweep
async function meetingChanged() {
  await loadMeetings();
  for (const id of new Set([...sent.keys(), ...inMeeting])) publish(id);
}

// GET /presence/me
function mine(id) {
  const m = activeManual(id);
  return { ...read(id), manual: m ? { status: m.status, until: m.until ? m.until.toISOString() : null } : null };
}

// PUT /presence/me { status: one of CAN_SET, or null to go back to automatic; until: ISO time or null }
async function setMine(id, status, untilRaw) {
  if (!status) {
    await pool.query('DELETE FROM user_presence WHERE user_id = ?', [id]);
    manual.delete(id);
  } else {
    if (!CAN_SET.includes(status)) return { error: 'Choose a status from the list' };
    let until = null;
    if (untilRaw) {
      until = new Date(untilRaw);
      if (Number.isNaN(until.getTime()) || until <= new Date()) return { error: 'Choose a time in the future' };
      if (until.getTime() - Date.now() > MAX_DAYS * 86400000) return { error: 'Choose a date within the next year' };
    }
    await pool.query('INSERT INTO user_presence (user_id, status, until_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE status = VALUES(status), until_at = VALUES(until_at)', [id, status, until]);
    manual.set(id, { status, until });
  }
  publish(id);
  return { data: mine(id) };
}

module.exports = { start, stop, attach, read, showsOnline, mine, setMine, meetingChanged, CAN_SET };
