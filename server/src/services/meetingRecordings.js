// ─────────────────────────────────────────────────────────────
// src/services/meetingRecordings.js  —  recording Allatone Connect meetings
// ─────────────────────────────────────────────────────────────
// LiveKit Egress writes an MP4 into the shared recordings folder. Connect
// stores metadata, makes the file available, enforces retention (24 or 72 h)
// and deletes expired media through a durable worker.
//
// Statuses: REQUESTED, RECORDING, PROCESSING, AVAILABLE, FAILED, EXPIRED, DELETED

const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const lk = require('./livekit');
const storage = require('./objectStorage');
const { fromDb } = require('./fsTime');
const { roomFor } = require('../config/workspace');
const notify = require('./notificationService');

const BUCKET = () => process.env.RECORDINGS_BUCKET || 'hrms-recordings';
const PREFIX = 'recordings/';
const MAX_DELETE_ATTEMPTS = 5;

function retentionHours() {
  const n = Number(process.env.RECORDING_RETENTION_HOURS || 72);
  return n === 24 ? 24 : 72;
}

function storageProvider() {
  return storage.isConfigured() ? 'oci' : 'local';
}

function localPath(code, id) {
  const dir = lk.recordingsDir();
  return path.join(dir, `${code}-${id}.mp4`);
}

function shape(r) {
  const availableAt = r.available_at ? new Date(r.available_at) : null;
  const expiresAt = r.expires_at ? new Date(r.expires_at) : null;
  const expired = !!expiresAt && expiresAt.getTime() <= Date.now() && r.status === 'AVAILABLE';
  const remainingMs = expiresAt ? Math.max(0, expiresAt.getTime() - Date.now()) : null;
  return {
    id: r.id,
    meetingId: r.meeting_id,
    meetingTitle: r.meeting_title || r.title || null,
    workspaceId: r.workspace_id,
    status: r.status,
    startedAt: r.started_at ? fromDb(r.started_at) : null,
    endedAt: r.ended_at ? fromDb(r.ended_at) : null,
    availableAt,
    expiresAt,
    expiredAt: r.expired_at ? new Date(r.expired_at) : null,
    durationSec: r.duration_sec,
    size: r.size_bytes != null ? Number(r.size_bytes) : null,
    startedBy: r.started_by_name || null,
    organizer: r.host_name || null,
    error: ['FAILED', 'EXPIRED'].includes(r.status) ? r.error || r.last_delete_error : undefined,
    deleteError: r.last_delete_error || null,
    deleteAttempts: Number(r.delete_attempts || 0),
    retentionHours: Number(r.retention_hours || retentionHours()),
    storageProvider: r.storage_provider || 'local',
    expired,
    remainingMs,
    url: r.status === 'AVAILABLE' && !expired ? `/api/meet/recordings/${r.id}/file` : null,
  };
}

async function audit(recordingId, meetingId, workspaceId, actorUserId, eventType, details) {
  try {
    await pool.query(
      `INSERT INTO meeting_recording_events (id, recording_id, meeting_id, workspace_id, actor_user_id, event_type, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [uuidv4(), recordingId || null, meetingId, workspaceId || null, actorUserId || null, eventType, details ? JSON.stringify(details) : null]
    );
  } catch (e) {
    console.warn('[recording audit] failed:', e && e.message);
  }
}

async function list(meetingId) {
  const [rows] = await pool.query(
    `SELECT r.*, CONCAT(u.first_name, ' ', u.last_name) AS started_by_name,
            m.title AS meeting_title, m.workspace_id AS meeting_workspace_id,
            COALESCE(CONCAT(h.first_name, ' ', h.last_name), cp.display_name, '') AS host_name
       FROM meeting_recordings r
       LEFT JOIN users u ON u.id = r.started_by
       INNER JOIN meetings m ON m.id = r.meeting_id
       LEFT JOIN users h ON h.id = m.host_id
       LEFT JOIN connect_principals cp ON cp.id = m.host_id
      WHERE r.meeting_id = ? AND r.status <> 'DELETED' ORDER BY r.started_at DESC`,
    [meetingId]
  );
  return rows.map(shape);
}

async function listAll(userId, workspaceId, isAdmin) {
  const params = [workspaceId];
  let scope = 'm.workspace_id = ?';
  if (!isAdmin) {
    scope += ` AND (m.host_id = ? OR EXISTS (SELECT 1 FROM meeting_invites i WHERE i.meeting_id = m.id AND i.user_id = ?) OR EXISTS (SELECT 1 FROM chat_members cm WHERE cm.conversation_id = m.conversation_id AND cm.user_id = ? AND cm.left_at IS NULL))`;
    params.push(userId, userId, userId);
  }
  const [rows] = await pool.query(
    `SELECT r.*, CONCAT(u.first_name, ' ', u.last_name) AS started_by_name,
            m.title AS meeting_title, m.workspace_id AS meeting_workspace_id,
            COALESCE(CONCAT(h.first_name, ' ', h.last_name), cp.display_name, '') AS host_name
       FROM meeting_recordings r
       INNER JOIN meetings m ON m.id = r.meeting_id
       LEFT JOIN users u ON u.id = r.started_by
       LEFT JOIN users h ON h.id = m.host_id
       LEFT JOIN connect_principals cp ON cp.id = m.host_id
      WHERE ${scope} AND r.status <> 'DELETED'
      ORDER BY COALESCE(r.available_at, r.started_at) DESC
      LIMIT 200`,
    params
  );
  return rows.map(shape);
}

async function byId(id) {
  const [[r]] = await pool.query(
    `SELECT r.*, m.code, m.workspace_id AS meeting_workspace_id, m.title AS meeting_title,
            COALESCE(CONCAT(h.first_name, ' ', h.last_name), cp.display_name, '') AS host_name
       FROM meeting_recordings r INNER JOIN meetings m ON m.id = r.meeting_id
       LEFT JOIN users h ON h.id = m.host_id
       LEFT JOIN connect_principals cp ON cp.id = m.host_id
      WHERE r.id = ?`,
    [id]
  );
  if (!r || r.status === 'DELETED') throw new AppError('Recording not found', 404);
  return r;
}

async function meetingParticipants(meetingId) {
  const [rows] = await pool.query(
    `SELECT i.user_id, i.email, i.name, u.email AS user_email, u.first_name,
            CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM meeting_invites i LEFT JOIN users u ON u.id = i.user_id
      WHERE i.meeting_id = ?`,
    [meetingId]
  );
  return rows;
}

async function enqueueEmail(meeting, recordingId, type, recipients) {
  try {
    const emailDelivery = require('./emailDelivery');
    const keyMap = {
      started: 'meeting.recording.started',
      available: 'meeting.recording.available',
      expiring: 'meeting.recording.expiring',
    };
    const key = keyMap[type];
    for (const r of recipients) {
      const to = r.user_email || r.email;
      if (!to) continue;
      const idempotencyKey = `recording-${type}:${recordingId}:${String(to).toLowerCase()}`;
      await emailDelivery.enqueue({
        meetingId: meeting.id,
        notificationType: `recording.${type}`,
        recipientEmail: to,
        idempotencyKey,
        payload: {
          key,
          to,
          vars: {
            first_name: String(r.first_name || r.name || '').trim().split(/\s+/)[0] || 'there',
            title: meeting.title,
            host_name: meeting.host_name,
            retention_hours: retentionHours(),
          },
          opts: {
            url: `/meet/${meeting.code}`,
          },
        },
      });
    }
  } catch (e) {
    console.warn('[recording email] enqueue failed:', e && e.message);
  }
}

async function notifyInApp(meeting, type, userIds) {
  for (const uid of userIds) {
    try {
      notify.createNotification({
        workspaceId: meeting.workspace_id,
        userId: uid,
        type: 'meeting',
        title: type === 'started' ? `Recording started: ${meeting.title}` : type === 'available' ? `Recording available: ${meeting.title}` : `Recording expiring soon: ${meeting.title}`,
        message: type === 'available' ? `Available for ${retentionHours()} hours` : '',
        link: `/chat?tab=meetings&meet=${meeting.code}`,
        entityType: 'recording',
        entityId: null,
      });
    } catch (e) { /* ignore */ }
  }
}

// ── start / stop ──
async function start(m, userId) {
  if (!lk.recordingsEnabled()) throw new AppError('Recording isn’t set up on this server', 503);
  if (m.status !== 'live') throw new AppError('Recording starts once the meeting is running', 409);
  const [[busy]] = await pool.query(
    "SELECT id FROM meeting_recordings WHERE meeting_id = ? AND status IN ('REQUESTED', 'RECORDING')",
    [m.id]
  );
  if (busy) throw new AppError('This meeting is already being recorded', 409);

  const id = uuidv4();
  const provider = storageProvider();
  const hours = retentionHours();
  await pool.query(
    `INSERT INTO meeting_recordings (id, meeting_id, workspace_id, started_by, status, retention_hours, storage_provider)
     VALUES (?, ?, ?, ?, 'REQUESTED', ?, ?)`,
    [id, m.id, m.workspace_id, userId, hours, provider]
  );
  await audit(id, m.id, m.workspace_id, userId, 'RECORDING_REQUESTED', { retentionHours: hours, provider });

  // Notify participants that recording is about to begin.
  const participants = await meetingParticipants(m.id);
  const userIds = participants.map((p) => p.user_id).filter(Boolean);
  notifyInApp(m, 'started', userIds);
  await enqueueEmail(m, id, 'started', participants);

  // Best-effort broadcast to the room (consent/notice).
  try {
    await lk.broadcast(roomFor(m.workspace_id, m.id), 'recording:notice', {
      recordingId: id, retentionHours: hours, message: `Recording is starting. It is temporary and will be deleted after ${hours} hours.`,
    });
  } catch (e) { /* ignore */ }

  try {
    const info = await lk.startRecording(roomFor(m.workspace_id, m.id), `${m.code}-${id}`);
    await pool.query(
      "UPDATE meeting_recordings SET egress_id = ?, status = 'RECORDING', started_at = COALESCE(started_at, UTC_TIMESTAMP()) WHERE id = ? AND status = 'REQUESTED'",
      [info.egressId, id]
    );
    await audit(id, m.id, m.workspace_id, userId, 'RECORDING_STARTED', { egressId: info.egressId });
  } catch (e) {
    await pool.query(
      "UPDATE meeting_recordings SET status = 'FAILED', error = ?, ended_at = UTC_TIMESTAMP() WHERE id = ?",
      [String(e.message || e).slice(0, 500), id]
    );
    await audit(id, m.id, m.workspace_id, userId, 'RECORDING_FAILED', { error: String(e.message || e).slice(0, 500) });
    throw new AppError(/no.*egress|not connected|unavailable|ECONNREFUSED|503/i.test(e.message || '')
      ? 'The recorder isn’t running — ask your administrator to start LiveKit Egress'
      : 'Couldn’t start the recording', 502);
  }
  return id;
}

async function stop(m) {
  const [rows] = await pool.query(
    "SELECT * FROM meeting_recordings WHERE meeting_id = ? AND status IN ('REQUESTED', 'RECORDING')",
    [m.id]
  );
  if (!rows.length) throw new AppError('This meeting isn’t being recorded', 409);
  for (const r of rows) {
    if (r.egress_id) await lk.stopRecording(r.egress_id);
    await pool.query(
      "UPDATE meeting_recordings SET status = 'PROCESSING', ended_at = COALESCE(ended_at, UTC_TIMESTAMP()) WHERE id = ? AND status IN ('REQUESTED', 'RECORDING')",
      [r.id]
    );
    await audit(r.id, m.id, m.workspace_id, null, 'RECORDING_STOPPED', {});
  }
  return rows.length;
}

// ── LiveKit webhook ──
const NS = 1e9;
async function onEgress(event, info) {
  if (!info?.egressId) return;
  const [[r]] = await pool.query('SELECT * FROM meeting_recordings WHERE egress_id = ?', [info.egressId]);
  if (!r || r.status === 'DELETED') return;
  if (r.status === 'AVAILABLE' || r.status === 'FAILED') return; // duplicate callback / already settled

  if (event !== 'egress_ended') {
    if (r.status === 'REQUESTED') {
      await pool.query("UPDATE meeting_recordings SET status = 'RECORDING' WHERE id = ?", [r.id]);
    }
    return;
  }

  const file = (info.fileResults && info.fileResults[0]) || info.file || null;
  if (!file?.filename || info.error) {
    await pool.query(
      "UPDATE meeting_recordings SET status = 'FAILED', error = ?, ended_at = COALESCE(ended_at, UTC_TIMESTAMP()) WHERE id = ?",
      [String(info.error || 'The recorder didn’t produce a file').slice(0, 500), r.id]
    );
    await audit(r.id, r.meeting_id, r.workspace_id, null, 'RECORDING_FAILED', { error: String(info.error || 'no file').slice(0, 500) });
    return;
  }

  const local = path.join(lk.recordingsDir(), path.basename(file.filename));
  await pool.query(
    `UPDATE meeting_recordings
        SET status = 'PROCESSING', ended_at = COALESCE(ended_at, UTC_TIMESTAMP()),
            duration_sec = ?, size_bytes = ?, local_file = ?
      WHERE id = ?`,
    [Math.round(Number(file.duration || 0) / NS) || null, Number(file.size || 0) || null, local, r.id]
  );
  await audit(r.id, r.meeting_id, r.workspace_id, null, 'EGRESS_ENDED', { file: path.basename(file.filename) });
  upload(r.id).catch(() => {});
}

// ── availability upload ──
const uploading = new Set();
async function upload(id) {
  if (uploading.has(id)) return;
  uploading.add(id);
  try {
    const [[r]] = await pool.query(
      `SELECT r.*, m.code, m.title, m.workspace_id AS meeting_workspace_id,
              COALESCE(CONCAT(h.first_name, ' ', h.last_name), cp.display_name, '') AS host_name
         FROM meeting_recordings r INNER JOIN meetings m ON m.id = r.meeting_id
         LEFT JOIN users h ON h.id = m.host_id
         LEFT JOIN connect_principals cp ON cp.id = m.host_id
        WHERE r.id = ?`,
      [id]
    );
    if (!r || r.status !== 'PROCESSING' || !r.local_file) return;
    if (!fs.existsSync(r.local_file)) {
      if (Date.now() - new Date(r.ended_at || Date.now()).getTime() > 3600000) {
        await pool.query("UPDATE meeting_recordings SET status = 'FAILED', error = 'The recording file wasn’t found on the server' WHERE id = ?", [id]);
        await audit(id, r.meeting_id, r.workspace_id, null, 'RECORDING_FAILED', { error: 'file not found' });
      }
      return;
    }

    const hours = Number(r.retention_hours || retentionHours());
    const size = fs.statSync(r.local_file).size;
    const provider = r.storage_provider || storageProvider();

    if (provider === 'oci' && storage.isConfigured()) {
      const month = new Date().toISOString().slice(0, 7);
      const objectName = `${PREFIX}${month}/${r.code}-${r.id}.mp4`;
      await storage.ensureBucket(BUCKET());
      const up = await storage.uploadFile(BUCKET(), objectName, r.local_file, 'video/mp4');
      await pool.query(
        `UPDATE meeting_recordings
            SET status = 'AVAILABLE', bucket = ?, object_name = ?, storage_key = ?, size_bytes = ?,
                available_at = UTC_TIMESTAMP(), expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? HOUR),
                error = NULL, local_file = NULL
          WHERE id = ?`,
        [BUCKET(), objectName, objectName, up.size || size, hours, id]
      );
      fs.promises.unlink(r.local_file).catch(() => {});
    } else {
      await pool.query(
        `UPDATE meeting_recordings
            SET status = 'AVAILABLE', storage_provider = 'local', storage_key = ?, size_bytes = ?,
                available_at = UTC_TIMESTAMP(), expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? HOUR),
                error = NULL, local_file = ?
          WHERE id = ?`,
        [r.local_file, size, hours, r.local_file, id]
      );
    }

    await audit(id, r.meeting_id, r.workspace_id, r.started_by, 'RECORDING_AVAILABLE', { expiresHours: hours });

    // Notify participants.
    const participants = await meetingParticipants(r.meeting_id);
    const userIds = participants.map((p) => p.user_id).filter(Boolean);
    const meeting = { id: r.meeting_id, code: r.code, title: r.title || 'Meeting', host_name: r.host_name, workspace_id: r.workspace_id };
    notifyInApp(meeting, 'available', userIds);
    await enqueueEmail(meeting, id, 'available', participants);

    // Chat announcement.
    await announce(id).catch((e) => console.warn('recording chat message:', e && e.message));
  } catch (e) {
    await pool.query(
      'UPDATE meeting_recordings SET error = ? WHERE id = ?',
      [`Upload failed (will retry): ${String(e.message || e).slice(0, 400)}`, id]
    ).catch(() => {});
    await audit(id, null, null, null, 'RECORDING_UPLOAD_FAILED', { error: String(e.message || e).slice(0, 400) }).catch(() => {});
  } finally {
    uploading.delete(id);
  }
}

// ── recovery ──
async function settleLost() {
  const [rows] = await pool.query(
    `SELECT r.*, m.code, m.workspace_id
       FROM meeting_recordings r INNER JOIN meetings m ON m.id = r.meeting_id
      WHERE r.status IN ('REQUESTED', 'RECORDING') AND r.started_at < UTC_TIMESTAMP() - INTERVAL 5 MINUTE
      LIMIT 20`
  );
  for (const r of rows) {
    let active = false;
    try {
      active = (await lk.activeRecordings(roomFor(r.workspace_id, r.meeting_id))).some((e) => e.egressId === r.egress_id);
    } catch (e) {
      continue;
    }
    if (active) continue;
    const local = path.join(lk.recordingsDir(), `${r.code}-${r.id}.mp4`);
    if (fs.existsSync(local)) {
      await pool.query(
        "UPDATE meeting_recordings SET status = 'PROCESSING', ended_at = COALESCE(ended_at, UTC_TIMESTAMP()), local_file = ?, size_bytes = ? WHERE id = ?",
        [local, fs.statSync(local).size, r.id]
      );
    } else {
      await pool.query(
        "UPDATE meeting_recordings SET status = 'FAILED', ended_at = COALESCE(ended_at, UTC_TIMESTAMP()), error = 'The recorder stopped unexpectedly' WHERE id = ?",
        [r.id]
      );
      await audit(r.id, r.meeting_id, r.workspace_id, null, 'RECORDING_FAILED', { error: 'recorder stopped unexpectedly' });
    }
  }

  const [waiting] = await pool.query(
    `SELECT r.*, m.code, m.workspace_id
       FROM meeting_recordings r INNER JOIN meetings m ON m.id = r.meeting_id
      WHERE r.status = 'PROCESSING' AND r.local_file IS NULL
        AND r.ended_at < UTC_TIMESTAMP() - INTERVAL 3 MINUTE
      LIMIT 20`
  );
  for (const r of waiting) {
    let active = false;
    try {
      active = (await lk.activeRecordings(roomFor(r.workspace_id, r.meeting_id))).some((e) => e.egressId === r.egress_id);
    } catch (e) {
      continue;
    }
    if (active) continue;
    const local = path.join(lk.recordingsDir(), `${r.code}-${r.id}.mp4`);
    if (fs.existsSync(local)) {
      await pool.query(
        "UPDATE meeting_recordings SET local_file = ?, size_bytes = ? WHERE id = ? AND local_file IS NULL",
        [local, fs.statSync(local).size, r.id]
      );
    } else if (r.ended_at && Date.now() - new Date(r.ended_at).getTime() > 30 * 60000) {
      await pool.query("UPDATE meeting_recordings SET status = 'FAILED', error = 'The recording file was never written' WHERE id = ?", [r.id]);
    }
  }
}

async function retryPending() {
  await settleLost();
  const [rows] = await pool.query("SELECT id FROM meeting_recordings WHERE status = 'PROCESSING' AND local_file IS NOT NULL LIMIT 20");
  for (const r of rows) await upload(r.id);
  await deleteExpired();
}

// ── expiration / deletion ──
async function deleteMedia(r) {
  if (r.storage_provider === 'oci' || r.bucket) {
    if (r.bucket && (r.storage_key || r.object_name)) {
      await storage.remove(r.bucket, r.storage_key || r.object_name);
    }
  } else {
    const file = r.storage_key || r.local_file;
    if (file) await fs.promises.unlink(file).catch((e) => { if (e.code !== 'ENOENT') throw e; });
  }
  if (r.local_file) await fs.promises.unlink(r.local_file).catch(() => {});
}

async function deleteExpired() {
  const [rows] = await pool.query(
    `SELECT r.*, m.code, m.workspace_id, m.title
       FROM meeting_recordings r INNER JOIN meetings m ON m.id = r.meeting_id
      WHERE r.status = 'AVAILABLE' AND r.expires_at IS NOT NULL
        AND r.expires_at <= UTC_TIMESTAMP()
      LIMIT 20`
  );
  for (const r of rows) {
    await pool.query(
      "UPDATE meeting_recordings SET status = 'EXPIRED', expired_at = COALESCE(expired_at, UTC_TIMESTAMP()) WHERE id = ? AND status = 'AVAILABLE'",
      [r.id]
    );
    await audit(r.id, r.meeting_id, r.workspace_id, null, 'RECORDING_EXPIRED', { expiredAt: r.expires_at });

    // Reminder is sent before expiry; still best-effort here if missed.
    // Deletion attempt.
    try {
      await deleteMedia(r);
      await pool.query(
        `UPDATE meeting_recordings
            SET status = 'DELETED', deleted_at = UTC_TIMESTAMP(), deleted_reason = 'retention expired',
                download_revoked_at = UTC_TIMESTAMP(), local_file = NULL, storage_key = NULL,
                last_delete_error = NULL
          WHERE id = ?`,
        [r.id]
      );
      await audit(r.id, r.meeting_id, r.workspace_id, null, 'RECORDING_DELETED', { reason: 'retention expired' });
    } catch (e) {
      const attempts = Number(r.delete_attempts || 0) + 1;
      const msg = String(e.message || e).slice(0, 500);
      if (attempts >= MAX_DELETE_ATTEMPTS) {
        await pool.query(
          "UPDATE meeting_recordings SET delete_attempts = ?, last_delete_error = ?, status = 'FAILED' WHERE id = ?",
          [attempts, msg, r.id]
        );
        await audit(r.id, r.meeting_id, r.workspace_id, null, 'RECORDING_DELETION_FAILED', { error: msg, attempts });
      } else {
        await pool.query(
          "UPDATE meeting_recordings SET delete_attempts = ?, last_delete_error = ? WHERE id = ?",
          [attempts, msg, r.id]
        );
      }
    }
  }

  // Expiry reminders (1 hour before).
  const [remindRows] = await pool.query(
    `SELECT r.*, m.code, m.title, m.workspace_id
       FROM meeting_recordings r INNER JOIN meetings m ON m.id = r.meeting_id
      WHERE r.status = 'AVAILABLE' AND r.expires_at IS NOT NULL
        AND r.reminder_sent_at IS NULL
        AND r.expires_at BETWEEN UTC_TIMESTAMP() AND (UTC_TIMESTAMP() + INTERVAL 1 HOUR)
      LIMIT 20`
  );
  for (const r of remindRows) {
    const participants = await meetingParticipants(r.meeting_id);
    const meeting = { id: r.meeting_id, code: r.code, title: r.title || 'Meeting', host_name: null, workspace_id: r.workspace_id };
    notifyInApp(meeting, 'expiring', participants.map((p) => p.user_id).filter(Boolean));
    await enqueueEmail(meeting, r.id, 'expiring', participants);
    await pool.query("UPDATE meeting_recordings SET reminder_sent_at = UTC_TIMESTAMP() WHERE id = ?", [r.id]);
    await audit(r.id, r.meeting_id, r.workspace_id, null, 'RECORDING_EXPIRY_REMINDER', {});
  }
}

// ── meeting end ──
async function stopAll(m) {
  try { await stop(m); } catch (e) { if (e.statusCode !== 409) console.warn('stop recordings at meeting end:', e && e.message); }
}

// ── watch / download ──
async function sendFile(req, res, r, download = false) {
  if (r.status !== 'AVAILABLE') throw new AppError('The recording is still being prepared', 409);
  if (r.expires_at && new Date(r.expires_at).getTime() <= Date.now()) {
    throw new AppError('This recording has expired', 410);
  }

  const provider = r.storage_provider || (r.bucket ? 'oci' : 'local');
  if (provider === 'oci' && r.bucket && (r.storage_key || r.object_name)) {
    try {
      const f = await storage.download(r.bucket, r.storage_key || r.object_name, req.get('Range'));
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
    return;
  }

  // Local file streaming with Range support.
  const file = r.storage_key || r.local_file;
  if (!file || !fs.existsSync(file)) throw new AppError('The recording file is missing from storage', 404);
  const stat = fs.statSync(file);
  const range = req.get('Range');
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(range || '').trim());
  let start = 0;
  let end = stat.size - 1;
  let partial = false;
  if (m && (m[1] || m[2])) {
    start = m[1] ? Number(m[1]) : Math.max(0, stat.size - Number(m[2]));
    end = m[1] && m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
    if (start >= stat.size || start > end) {
      res.status(416).set('Content-Range', `bytes */${stat.size}`).end();
      return;
    }
    partial = true;
  }
  res.status(partial ? 206 : 200);
  res.set({
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'Content-Length': String(end - start + 1),
  });
  if (partial) res.set('Content-Range', `bytes ${start}-${end}/${stat.size}`);
  if (download) res.set('Content-Disposition', `attachment; filename="recording-${r.id.slice(0, 8)}.mp4"`);
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

// ── delete (host or retention) ──
async function remove(r, reason) {
  await deleteMedia(r);
  await pool.query(
    `UPDATE meeting_recordings
        SET status = 'DELETED', deleted_at = UTC_TIMESTAMP(), deleted_reason = ?, download_revoked_at = UTC_TIMESTAMP(),
            local_file = NULL, storage_key = NULL
      WHERE id = ?`,
    [String(reason).slice(0, 100), r.id]
  );
  await audit(r.id, r.meeting_id, r.workspace_id, null, 'RECORDING_DELETED', { reason: String(reason).slice(0, 100) });
}

// ── chat announcement ──
const APP = () => (process.env.FRONTEND_URL || process.env.CLIENT_URL || '').replace(/\/$/, '');
const mb = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1048576))} MB`);
async function say(conversationId, senderId, body) {
  const live = require('./chatRealtime');
  const chat = require('../controllers/chatController');
  const [ins] = await pool.query(
    "INSERT INTO chat_messages (created_at, conversation_id, sender_id, kind, body) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, 'text', ?)",
    [conversationId, senderId, body]
  );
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
       FROM meeting_recordings r INNER JOIN meetings m ON m.id = r.meeting_id
      WHERE r.id = ? AND r.status = 'AVAILABLE'`,
    [id]
  );
  if (!r) return;
  const from = r.started_by || r.host_id;
  const mins = r.secs > 0 ? `${Math.max(1, Math.round(r.secs / 60))} min · ` : '';
  const body = `🎥 Recording of “${r.title}” is ready (${mins}${mb(Number(r.size_bytes) || 0)})\nDownload: ${APP()}/api/meet/recordings/${r.id}/file?download=1`;
  if (r.conversation_id) return say(r.conversation_id, from, body);
  const chat = require('../controllers/chatController');
  const [inv] = await pool.query(
    "SELECT DISTINCT i.user_id FROM meeting_invites i INNER JOIN users u ON u.id = i.user_id AND u.is_active = 1 WHERE i.meeting_id = ? AND i.user_id IS NOT NULL AND i.user_id <> ?",
    [r.meeting_id, from]
  );
  for (const i of inv) {
    const them = await chat.who(i.user_id);
    if (them?.kind !== 'staff') continue;
    const { id: cid } = await chat.directWith(from, i.user_id, { showBoth: true });
    await say(cid, from, body);
  }
}

// Expiry worker handle.
let expiryTimer = null;
function initRetentionWorker(intervalMs = 30000) {
  if (expiryTimer) return;
  const tick = async () => {
    try { await retryPending(); } catch (e) { console.warn('[recording retention] tick failed:', e && e.message); }
  };
  tick().catch(() => {});
  expiryTimer = setInterval(tick, intervalMs);
  if (expiryTimer.unref) expiryTimer.unref();
}

function stopRetentionWorker() {
  if (expiryTimer) { clearInterval(expiryTimer); expiryTimer = null; }
}

module.exports = {
  BUCKET, list, listAll, byId, start, stop, stopAll, onEgress, upload, retryPending,
  sendFile, remove, announce, say, deleteExpired, initRetentionWorker, stopRetentionWorker,
  retentionHours, storageProvider, audit,
};
