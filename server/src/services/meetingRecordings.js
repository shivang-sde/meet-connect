// ─────────────────────────────────────────────────────────────
// src/services/meetingRecordings.js  —  recording Allatone Connect meetings
// ─────────────────────────────────────────────────────────────
// The host presses Record → LiveKit Egress joins the room as a hidden
// viewer and writes one MP4 (speaker layout) into a folder it shares
// with HRMS. When it finishes (Stop, or the meeting ends) LiveKit sends
// egress_ended → HRMS uploads the file to the Oracle bucket and deletes
// the local copy. Everyone in the room sees "● Recording" while it runs.
//
//   bucket   RECORDINGS_BUCKET (default hrms-recordings), objects
//            recordings/<yyyy-mm>/<meeting code>-<id>.mp4
//   folder   RECORDINGS_DIR (HRMS side) = EGRESS_OUTPUT_DIR (Egress side)
// A file whose upload failed stays on disk and is retried every 10 min.
// How long recordings are kept: Settings → Data retention.
// 1:1 calls are peer-to-peer (never pass through a server), so only
// meetings can be recorded.
// ─────────────────────────────────────────────────────────────

const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const lk = require('./livekit');
const storage = require('./objectStorage');
const { fromDb } = require('./fsTime');
const { roomFor } = require('../config/workspace');

const BUCKET = () => process.env.RECORDINGS_BUCKET || 'hrms-recordings';
const PREFIX = 'recordings/';

function shape(r) {
  return {
    id: r.id, meetingId: r.meeting_id, status: r.status,
    startedAt: fromDb(r.started_at), endedAt: fromDb(r.ended_at),
    durationSec: r.duration_sec, size: r.size_bytes != null ? Number(r.size_bytes) : null,
    startedBy: r.started_by_name || null, error: r.status === 'failed' ? r.error : undefined,
    url: r.status === 'ready' ? `/api/meet/recordings/${r.id}/file` : null,
  };
}

async function list(meetingId) {
  const [rows] = await pool.query(
    `SELECT r.*, CONCAT(u.first_name, ' ', u.last_name) AS started_by_name
       FROM meeting_recordings r LEFT JOIN users u ON u.id = r.started_by
      WHERE r.meeting_id = ? AND r.status <> 'deleted' ORDER BY r.started_at DESC`, [meetingId]);
  return rows.map(shape);
}

async function byId(id) {
  const [[r]] = await pool.query('SELECT * FROM meeting_recordings WHERE id = ?', [id]);
  if (!r || r.status === 'deleted') throw new AppError('Recording not found', 404);
  return r;
}

// ── start / stop (host) ──
async function start(m, userId) {
  if (!lk.recordingsEnabled()) throw new AppError('Recording isn’t set up on this server', 503);
  if (!storage.isConfigured()) throw new AppError('Recording needs Oracle Cloud storage — it isn’t set up', 503);
  if (m.status !== 'live') throw new AppError('Recording starts once the meeting is running', 409);
  const [[busy]] = await pool.query("SELECT id FROM meeting_recordings WHERE meeting_id = ? AND status IN ('starting', 'recording')", [m.id]);
  if (busy) throw new AppError('This meeting is already being recorded', 409);
  const id = uuidv4();
  await pool.query("INSERT INTO meeting_recordings (id, meeting_id, started_by, status) VALUES (?, ?, ?, 'starting')", [id, m.id, userId]);
  try {
    const info = await lk.startRecording(roomFor(m.workspace_id, m.id), `${m.code}-${id}`);
    await pool.query("UPDATE meeting_recordings SET egress_id = ?, status = 'recording' WHERE id = ? AND status = 'starting'", [info.egressId, id]);
  } catch (e) {
    await pool.query("UPDATE meeting_recordings SET status = 'failed', error = ?, ended_at = NOW() WHERE id = ?", [String(e.message || e).slice(0, 500), id]);
    throw new AppError(/no.*egress|not connected|unavailable|ECONNREFUSED|503/i.test(e.message || '') ? 'The recorder isn’t running — ask your administrator to start LiveKit Egress' : 'Couldn’t start the recording', 502);
  }
  return id;
}

async function stop(m) {
  const [rows] = await pool.query("SELECT * FROM meeting_recordings WHERE meeting_id = ? AND status IN ('starting', 'recording')", [m.id]);
  if (!rows.length) throw new AppError('This meeting isn’t being recorded', 409);
  for (const r of rows) {
    if (r.egress_id) await lk.stopRecording(r.egress_id);
    await pool.query("UPDATE meeting_recordings SET status = 'processing', ended_at = COALESCE(ended_at, NOW()) WHERE id = ? AND status IN ('starting', 'recording')", [r.id]);
  }
  return rows.length;
}

// ── LiveKit webhook: egress_started / egress_updated / egress_ended ──
const NS = 1e9;
async function onEgress(event, info) {
  if (!info?.egressId) return;
  const [[r]] = await pool.query('SELECT * FROM meeting_recordings WHERE egress_id = ?', [info.egressId]);
  if (!r || r.status === 'deleted') return;
  if (event !== 'egress_ended') {
    if (r.status === 'starting') await pool.query("UPDATE meeting_recordings SET status = 'recording' WHERE id = ?", [r.id]);
    return;
  }
  const file = (info.fileResults && info.fileResults[0]) || info.file || null;
  if (!file?.filename || info.error) {
    await pool.query("UPDATE meeting_recordings SET status = 'failed', error = ?, ended_at = COALESCE(ended_at, NOW()) WHERE id = ?",
      [String(info.error || 'The recorder didn’t produce a file').slice(0, 500), r.id]);
    return;
  }
  const local = path.join(lk.recordingsDir(), path.basename(file.filename));
  await pool.query(
    "UPDATE meeting_recordings SET status = 'processing', ended_at = COALESCE(ended_at, NOW()), duration_sec = ?, size_bytes = ?, local_file = ? WHERE id = ?",
    [Math.round(Number(file.duration || 0) / NS) || null, Number(file.size || 0) || null, local, r.id]);
  upload(r.id).catch(() => {});   // the webhook answers at once; the upload runs on
}

// ── to the bucket ──
const uploading = new Set();
async function upload(id) {
  if (uploading.has(id)) return;
  uploading.add(id);
  try {
    const [[r]] = await pool.query(
      'SELECT r.*, m.code FROM meeting_recordings r INNER JOIN meetings m ON m.id = r.meeting_id WHERE r.id = ?', [id]);
    if (!r || r.status !== 'processing' || !r.local_file) return;
    if (!fs.existsSync(r.local_file)) {
      // Egress may still be closing the file — give it up to an hour
      if (Date.now() - new Date(fromDb(r.ended_at) || Date.now()).getTime() > 3600000) {
        await pool.query("UPDATE meeting_recordings SET status = 'failed', error = 'The recording file wasn’t found on the server' WHERE id = ?", [id]);
      }
      return;
    }
    const month = new Date(fromDb(r.started_at)).toISOString().slice(0, 7);
    const objectName = `${PREFIX}${month}/${r.code}-${r.id}.mp4`;
    await storage.ensureBucket(BUCKET());
    const { size } = await storage.uploadFile(BUCKET(), objectName, r.local_file, 'video/mp4');
    await pool.query("UPDATE meeting_recordings SET status = 'ready', bucket = ?, object_name = ?, size_bytes = ?, error = NULL WHERE id = ?", [BUCKET(), objectName, size, id]);
    fs.promises.unlink(r.local_file).catch(() => {});
    announce(id).catch((e) => console.warn('recording chat message:', e.message));
  } catch (e) {
    await pool.query('UPDATE meeting_recordings SET error = ? WHERE id = ?', [`Upload failed (will retry): ${String(e.message || e).slice(0, 400)}`, id]).catch(() => {});
  } finally { uploading.delete(id); }
}
// ── "Recording ready" in chat, with a download link ──
// Posted by whoever pressed Record: in the meeting's chat, or — a meeting
// without a chat — in their 1:1 chat with each invited colleague. The link
// is the HRMS file address: it opens only for signed-in people invited to
// the meeting (and downloads the MP4).
const APP = () => (process.env.FRONTEND_URL || process.env.CLIENT_URL || '').replace(/\/$/, '');
const mb = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1048576))} MB`);
async function say(conversationId, senderId, body) {
  const live = require('./chatRealtime');
  const chat = require('../controllers/chatController');
  const [ins] = await pool.query("INSERT INTO chat_messages (created_at, conversation_id, sender_id, kind, body) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, 'text', ?)", [conversationId, senderId, body]);
  await pool.query('UPDATE chat_conversations SET last_message_id = ?, last_message_at = (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE) WHERE id = ?', [ins.insertId, conversationId]);
  await pool.query('UPDATE chat_members SET hidden = 0 WHERE conversation_id = ?', [conversationId]);
  await pool.query('UPDATE chat_members SET last_read_id = GREATEST(last_read_id, ?) WHERE conversation_id = ? AND user_id = ?', [ins.insertId, conversationId, senderId]);
  const [[row]] = await pool.query('SELECT * FROM chat_messages WHERE id = ?', [ins.insertId]);
  const [msg] = await chat.shapeMessages([row]);
  live.emitToUsers(await live.members(conversationId), 'message:new', msg);
}
async function announce(id) {
  const [[r]] = await pool.query(
    `SELECT r.id, r.size_bytes, r.started_by, TIMESTAMPDIFF(SECOND, r.started_at, r.ended_at) AS secs,
            m.id AS meeting_id, m.title, m.host_id, m.conversation_id
       FROM meeting_recordings r INNER JOIN meetings m ON m.id = r.meeting_id WHERE r.id = ? AND r.status = 'ready'`, [id]);
  if (!r) return;
  const from = r.started_by || r.host_id;
  const mins = r.secs > 0 ? `${Math.max(1, Math.round(r.secs / 60))} min · ` : '';
  const body = `🎥 Recording of “${r.title}” is ready (${mins}${mb(Number(r.size_bytes) || 0)})\nDownload: ${APP()}/api/meet/recordings/${r.id}/file?download=1`;
  if (r.conversation_id) return say(r.conversation_id, from, body);
  const chat = require('../controllers/chatController');
  const [inv] = await pool.query(
    "SELECT DISTINCT i.user_id FROM meeting_invites i INNER JOIN users u ON u.id = i.user_id AND u.is_active = 1 WHERE i.meeting_id = ? AND i.user_id IS NOT NULL AND i.user_id <> ?", [r.meeting_id, from]);
  for (const i of inv) {
    const them = await chat.who(i.user_id);
    if (them?.kind !== 'staff') continue;   // outside guests / clients: through the meeting page
    const { id: cid } = await chat.directWith(from, i.user_id, { showBoth: true });
    await say(cid, from, body);
  }
}

// files still waiting for the bucket (an upload that failed, or a restart mid-upload)
async function retryPending() {
  await settleLost();
  const [rows] = await pool.query("SELECT id FROM meeting_recordings WHERE status = 'processing' AND local_file IS NOT NULL LIMIT 20");
  for (const r of rows) await upload(r.id);
}
// "recording" rows whose recorder is gone (Egress restarted, a webhook lost):
// keep the file if one was written, otherwise mark them failed — so the
// host can record again
async function settleLost() {
  const [rows] = await pool.query(
    "SELECT r.*, m.code, m.workspace_id FROM meeting_recordings r INNER JOIN meetings m ON m.id = r.meeting_id WHERE r.status IN ('starting', 'recording') AND r.started_at < NOW() - INTERVAL 5 MINUTE LIMIT 20");
  for (const r of rows) {
    let active;
    try { active = (await lk.activeRecordings(roomFor(r.workspace_id, r.meeting_id))).some((e) => e.egressId === r.egress_id); } catch { continue; }   // LiveKit unreachable — next time
    if (active) continue;
    const local = path.join(lk.recordingsDir(), `${r.code}-${r.id}.mp4`);
    if (fs.existsSync(local)) {
      await pool.query("UPDATE meeting_recordings SET status = 'processing', ended_at = COALESCE(ended_at, NOW()), local_file = ?, size_bytes = ? WHERE id = ?", [local, fs.statSync(local).size, r.id]);
    } else {
      await pool.query("UPDATE meeting_recordings SET status = 'failed', ended_at = COALESCE(ended_at, NOW()), error = 'The recorder stopped unexpectedly' WHERE id = ?", [r.id]);
    }
  }
  // stopped (or the meeting ended) but LiveKit's "finished" message never came:
  // once the recorder is gone, upload the file it wrote
  const [waiting] = await pool.query(
    "SELECT r.*, m.code, m.workspace_id, r.ended_at < NOW() - INTERVAL 30 MINUTE AS stale FROM meeting_recordings r INNER JOIN meetings m ON m.id = r.meeting_id WHERE r.status = 'processing' AND r.local_file IS NULL AND r.ended_at < NOW() - INTERVAL 3 MINUTE LIMIT 20");
  for (const r of waiting) {
    let active;
    try { active = (await lk.activeRecordings(roomFor(r.workspace_id, r.meeting_id))).some((e) => e.egressId === r.egress_id); } catch { continue; }
    if (active) continue;
    const local = path.join(lk.recordingsDir(), `${r.code}-${r.id}.mp4`);
    if (fs.existsSync(local)) await pool.query("UPDATE meeting_recordings SET local_file = ?, size_bytes = ? WHERE id = ? AND local_file IS NULL", [local, fs.statSync(local).size, r.id]);
    else if (Number(r.stale)) await pool.query("UPDATE meeting_recordings SET status = 'failed', error = 'The recording file was never written' WHERE id = ?", [r.id]);
  }
}

// The meeting ended (everyone left, or ended for all): stop any recording
// still running so its file is finished and uploaded — nobody has to press Stop
async function stopAll(m) {
  try { await stop(m); } catch (e) { if (e.statusCode !== 409) console.warn('stop recordings at meeting end:', e.message); }
}

// ── watch / download ──
async function sendFile(req, res, r, download = false) {
  if (r.status !== 'ready') throw new AppError('The recording is still being prepared', 409);
  try {
    const f = await storage.download(r.bucket, r.object_name, req.get('Range'));
    res.status(f.partial ? 206 : 200);
    res.set({ 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' });
    if (f.contentLength != null) res.set('Content-Length', String(f.contentLength));
    if (f.contentRange) res.set('Content-Range', f.contentRange);
    if (download) res.set('Content-Disposition', `attachment; filename="recording-${r.id.slice(0, 8)}.mp4"`);
    f.stream.on('error', () => res.destroy());
    f.stream.pipe(res);
  } catch (e) {
    if (e.statusCode === 416) { res.status(416).set('Content-Range', `bytes */${e.size}`).end(); return; }
    if (e.statusCode === 404) throw new AppError('The recording file is missing from storage', 404);
    throw e;
  }
}

// ── delete (host, or the retention clean-up) ──
async function remove(r, reason) {
  if (r.bucket && r.object_name) {
    await storage.remove(r.bucket, r.object_name).catch((e) => { if (e.statusCode !== 404) throw e; });
  }
  if (r.local_file) await fs.promises.unlink(r.local_file).catch(() => {});
  await pool.query("UPDATE meeting_recordings SET status = 'deleted', deleted_at = (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), deleted_reason = ?, local_file = NULL WHERE id = ?", [String(reason).slice(0, 100), r.id]);
}

module.exports = { BUCKET, list, byId, start, stop, stopAll, onEgress, upload, retryPending, sendFile, remove, announce, say };
