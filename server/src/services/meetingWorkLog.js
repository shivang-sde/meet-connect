// ─────────────────────────────────────────────────────────────
// src/services/meetingWorkLog.js  —  meetings and calls in the day log (HRMS)
// ─────────────────────────────────────────────────────────────
// Connect works out the time (from its meeting_attendance / call records, as before);
// HRMS writes the line in the person's day log for today (POST work-log), keeping the
// person's own wording if they changed it, and only for the roles that keep a day log.
//   logMeeting(m, identity) · logMeetingAll(m) · logCall({...}) · logGroupCall({...})
// ─────────────────────────────────────────────────────────────

const { pool } = require('../config/db');
const hrms = require('./hrms');

const LOG_ROLES = ['employee'];
const hoursOf = (min) => Math.min(24, Math.max(0.1, Math.round((min / 60) * 10) / 10));
const minLabel = (min) => (min >= 60 ? `${Math.floor(min / 60)} h ${Math.round(min % 60) ? `${Math.round(min % 60)} min` : ''}`.trim() : `${Math.max(1, Math.round(min))} min`);
const clock = (d) => new Date(d).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });   // DATETIMEs hold IST wall-clock

// → HRMS: { userId, ref, description, autoPrefix, minutes, projectId, source }
async function upsert(entry) {
  const [[u]] = await pool.query('SELECT role FROM users WHERE id = ?', [entry.userId]);
  if (!u || !LOG_ROLES.includes(u.role)) return null;
  return hrms.workLog(entry);
}

// Someone (identity = user id) left meeting `m`: total time in it today (devices merged)
async function logMeeting(m, identity) {
  try {
    if (!identity || String(identity).startsWith('guest:')) return null;
    const [rows] = await pool.query(
      `SELECT joined_at AS i, COALESCE(left_at, NOW()) AS o FROM meeting_attendance
        WHERE meeting_id = ? AND SUBSTRING_INDEX(identity, '~', 1) = ? AND DATE(COALESCE(left_at, NOW())) = CURDATE() ORDER BY joined_at`, [m.id, identity]);
    let secs = 0; let curIn = null; let curOut = null;
    for (const r of rows) {
      const i = new Date(r.i).getTime(); const o = new Date(r.o).getTime();
      if (curOut === null || i > curOut) { if (curOut !== null) secs += (curOut - curIn) / 1000; curIn = i; curOut = o; } else if (o > curOut) curOut = o;
    }
    if (curOut !== null) secs += (curOut - curIn) / 1000;
    const a = rows.length ? { first_in: rows[0].i, last_out: rows.reduce((x, r) => (new Date(r.o) > new Date(x) ? r.o : x), rows[0].o), secs } : null;
    if (!a?.first_in || !(a.secs > 0)) return null;
    const minutes = a.secs / 60;
    const what = m.kind === 'interview' ? 'Interview' : 'Meeting';
    const autoPrefix = `${what}: ${m.title}`;
    return await upsert({
      userId: identity, ref: `meet:${m.id}`, source: 'meeting', projectId: m.project_id, minutes, autoPrefix,
      description: `${autoPrefix} · ${clock(a.first_in)} – ${clock(a.last_out)} (${minLabel(minutes)})`.slice(0, 500),
    });
  } catch (err) { console.error('Daily log (meeting) failed:', err.message); return null; }
}

async function logMeetingAll(m) {
  try {
    const [rows] = await pool.query("SELECT DISTINCT SUBSTRING_INDEX(identity, '~', 1) AS identity FROM meeting_attendance WHERE meeting_id = ? AND identity NOT LIKE 'guest:%' AND DATE(COALESCE(left_at, NOW())) = CURDATE()", [m.id]);
    for (const r of rows) await logMeeting(m, r.identity);
  } catch (err) { console.error('Daily log (meeting) failed:', err.message); }
}

async function logCall({ callId, callerId, calleeId, video, durationSec }) {
  if (!(durationSec > 0)) return;
  try {
    const [people] = await pool.query("SELECT id, CONCAT(first_name, ' ', last_name) AS name FROM users WHERE id IN (?, ?)", [callerId, calleeId]);
    const name = (id) => people.find((p) => p.id === id)?.name || 'a colleague';
    const kind = video ? 'Video call' : 'Voice call';
    const minutes = durationSec / 60;
    for (const [me, other] of [[callerId, calleeId], [calleeId, callerId]]) {
      const autoPrefix = `${kind} with ${name(other)}`;
      await upsert({ userId: me, ref: `call:${callId}`, source: 'call', minutes, autoPrefix, description: `${autoPrefix} · ${minLabel(minutes)}` });
    }
  } catch (err) { console.error('Daily log (call) failed:', err.message); }
}

async function logGroupCall({ callId, video, people }) {
  try {
    const list = (people || []).filter((p) => p.seconds > 0);
    if (list.length < 2) return;
    const [rows] = await pool.query("SELECT id, CONCAT(first_name, ' ', last_name) AS name FROM users WHERE id IN (?)", [list.map((p) => p.id)]);
    const name = (id) => rows.find((r) => r.id === id)?.name || 'a colleague';
    const kind = video ? 'Group video call' : 'Group call';
    for (const p of list) {
      const minutes = p.seconds / 60;
      const others = list.filter((o) => o.id !== p.id).map((o) => name(o.id));
      const autoPrefix = `${kind} with ${others.join(', ')}`;
      await upsert({ userId: p.id, ref: `call:${callId}`, source: 'call', minutes, autoPrefix, description: `${autoPrefix} · ${minLabel(minutes)}` });
    }
  } catch (err) { console.error('Daily log (group call) failed:', err.message); }
}

module.exports = { logMeeting, logMeetingAll, logCall, logGroupCall, hoursOf };
