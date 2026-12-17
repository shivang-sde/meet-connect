// ─────────────────────────────────────────────────────────────
// src/routes/integrationRoutes.js  —  /api/integration: what HRMS asks Connect to do
// ─────────────────────────────────────────────────────────────
// Server to server only: every request carries X-Connect-Secret (CONNECT_SHARED_SECRET,
// the same in both .env files). The host nginx should not expose this path publicly
// (it answers 404 without the secret anyway).
//   POST /directory/changed        { signedOut?: [userId] }   people / roles / projects changed → sync now
//   POST /chat/post-text           { senderId, conversationIds, userIds, text }   ticket "Share to chat"
//   POST /chat/post-broadcast      { conversationId, senderId, text }             a broadcast in a group
//   POST /chat/alert-channel       { ownerId, memberIds, text }                    #allatone-alert (URL monitor)
//   POST /chat/groups              { ids? , search? }   groups / channels (broadcast "Send to groups")
//   POST /chat/group-members       { ids }              active members of those groups
//   POST /chat/can-reach           { fromId, toIds }    who of them this person may message
//   POST /share-file   (multipart) senderId, conversationIds, userIds, text, file | link   a Drive file into chats
//   POST /alert-calls/start · /alert-calls/end · /alert-calls/ring-for-notification · GET /alert-calls/settings
//   POST /project-chat             { op: created|memberAdded|memberRemoved|renamed|deleted, ... }
//   GET  /project-chat/for-viewer?projectId&userId
//   POST /calls/decline            { token }            "Decline" on the phone's ringing screen
//   POST /meetings/interview       { hostUserId, interviewId, title, date, time, candidate }
//   POST /stats/meetings           { ids, from, to }    meetings per person (monthly performance)
//   GET  /status                   sync state (for checks)
// ─────────────────────────────────────────────────────────────

const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const directory = require('../services/directory');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 26 * 1024 * 1024, files: 1 } });
const wrap = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (e) { next(e); } };
const chat = () => require('../controllers/chatController');
const ac = () => require('../services/alertCalls');

// the shared secret (constant-time compare); wrong / missing → looks like there's nothing here
router.use((req, res, next) => {
  const want = Buffer.from(String(process.env.CONNECT_SHARED_SECRET || ''));
  const got = Buffer.from(String(req.headers['x-connect-secret'] || ''));
  if (!want.length || want.length !== got.length || !crypto.timingSafeEqual(want, got)) return res.status(404).json({ success: false, message: 'Not found' });
  next();
});
const ok = (res, data, message) => res.json({ success: true, ...(message ? { message } : {}), data: data === undefined ? null : data });
const fresh = () => directory.syncNow('integration').catch((e) => console.warn('directory (integration):', e.message));

router.get('/status', wrap(async (req, res) => ok(res, { directory: directory.status() })));

router.post('/directory/snapshot', wrap(async (req, res) => {
  const b = req.body || {};
  const result = await require('../services/hrmsDirectoryReconcile').reconcileSnapshot({
    sourceTenantId: b.sourceTenantId || b.source_tenant_id || b.sourceTenant,
    records: Array.isArray(b.records) ? b.records : (Array.isArray(b.people) ? b.people : []),
    hasMore: b.hasMore,
    complete: b.complete,
  });
  ok(res, result);
}));

// ── CRM directory (Phase 3.4) ─────────────────────────────────────────
// CRM-only. Source-system authority is enforced server-side in the service: a
// caller-supplied sourceSystem can never switch this route to HRMS processing.
// Nothing here grants access — the CRM handoff exchange remains the gate.
router.post('/crm/directory/snapshot', wrap(async (req, res) => {
  const b = req.body || {};
  const result = await require('../services/crmDirectorySync').syncSnapshot({
    sourceTenantId: b.sourceTenantId || b.source_tenant_id || b.sourceTenant,
    syncId: b.syncId !== undefined ? b.syncId : b.sync_id,
    batchId: b.batchId !== undefined ? b.batchId : b.batch_id,
    records: b.records,
    complete: b.complete,
    hasMore: b.hasMore,
    tenantStatus: b.tenantStatus !== undefined ? b.tenantStatus : b.tenant_status,
    sourceSystem: b.sourceSystem !== undefined ? b.sourceSystem : b.source_system,
    ip: req.ip,
  });
  ok(res, result);
}));

// Explicit trigger for the CRM directory export producer (Phase 3.7-E.8).
router.post('/crm/directory/export-run', wrap(async (req, res) => {
  const result = await require('../services/crmDirectoryExport').runCrmExport('manual');
  ok(res, result);
}));

router.post('/organisation/suspended', wrap(async (req, res) => {
  const b = req.body || {};
  const result = await require('../services/hrmsDirectoryReconcile').suspendOrganisation(
    b.sourceTenantId || b.source_tenant_id || b.sourceTenant);
  ok(res, result);
}));

router.post('/handoff/replay-cleanup', wrap(async (req, res) => {
  const n = await require('../services/hrmsDirectoryReconcile').cleanupExpiredReplayRecords();
  ok(res, { deleted: n });
}));

router.post('/directory/changed', wrap(async (req, res) => {
  const off = Array.isArray(req.body?.signedOut) ? req.body.signedOut.map(String) : [];
  for (const id of off) {
    await require('../controllers/authController').revokeAll(id);
    require('../services/chatRealtime').kick(id);
  }
  fresh().then(() => require('../services/chatRealtime').accessChanged(Array.isArray(req.body?.userIds) ? req.body.userIds : null));
  ok(res, { queued: true });
}));

// ── chat ──
router.post('/chat/post-text', wrap(async (req, res) => {
  const me = await chat().who(String(req.body?.senderId || ''));
  if (!me) throw new AppError('Sender not found', 404);
  const chats = await chat().postText(me, req.body?.conversationIds || [], req.body?.userIds || [], String(req.body?.text || ''));
  ok(res, { conversationIds: chats.map((c) => c.id) });
}));
router.post('/chat/post-broadcast', wrap(async (req, res) => ok(res, { posted: await chat().postBroadcast(String(req.body?.conversationId || ''), String(req.body?.senderId || ''), String(req.body?.text || '')) })));
router.post('/chat/alert-channel', wrap(async (req, res) => {
  const channel = await chat().alertChannel(String(req.body?.ownerId || ''), Array.isArray(req.body?.memberIds) ? req.body.memberIds : []);
  if (req.body?.text) await chat().postSystem(channel, String(req.body.text));
  ok(res, { channelId: channel });
}));
router.post('/chat/groups', wrap(async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : null;
  const [rows] = await pool.query(
    `SELECT c.id, c.kind, c.name, c.project_id, c.archived_at, p.name AS project_name,
            (SELECT COUNT(*) FROM chat_members m JOIN users u ON u.id = m.user_id AND u.is_active = 1 WHERE m.conversation_id = c.id AND m.left_at IS NULL) AS members
       FROM chat_conversations c LEFT JOIN projects p ON p.id = c.project_id
      WHERE c.kind IN ('group', 'channel') ${ids ? 'AND c.id IN (?)' : 'AND c.archived_at IS NULL'} ORDER BY c.name LIMIT 1000`, ids ? [ids.length ? ids : ['-']] : []);
  ok(res, rows);
}));
router.post('/chat/group-members', wrap(async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
  if (!ids.length) return ok(res, []);
  const [rows] = await pool.query(
    `SELECT DISTINCT m.user_id AS id FROM chat_members m JOIN users u ON u.id = m.user_id AND u.is_active = 1
       JOIN chat_conversations c ON c.id = m.conversation_id AND c.kind IN ('group', 'channel') AND c.archived_at IS NULL
      WHERE m.conversation_id IN (?) AND m.left_at IS NULL`, [ids]);
  ok(res, rows.map((r) => r.id));
}));
router.post('/chat/can-reach', wrap(async (req, res) => {
  const me = await chat().who(String(req.body?.fromId || ''));
  if (!me) return ok(res, []);
  const out = [];
  for (const id of (Array.isArray(req.body?.toIds) ? req.body.toIds : []).map(String)) {
    const them = await chat().who(id);
    if (them && (them.id === me.id || await chat().canReach(me, them))) out.push(id);
  }
  ok(res, out);
}));
router.post('/share-file', upload.single('file'), wrap(async (req, res) => {
  req.user = { userId: String(req.body?.senderId || '') };
  await new Promise((resolve, reject) => { chat().shareFromDrive(req, res, (e) => (e ? reject(e) : resolve())).then(resolve, reject); });
}));

// ── alert calls ──
router.post('/alert-calls/start', wrap(async (req, res) => {
  const b = req.body || {};
  const id = await ac().start({ kind: b.kind, refId: b.refId || null, title: b.title, body: b.body || '', userIds: b.userIds || [], mode: b.mode || 'first', ownerId: b.ownerId || null, senderId: b.senderId || null, channelId: b.channelId || null, force: !!b.force, link: b.link || null });
  ok(res, { id });
}));
router.post('/alert-calls/end', wrap(async (req, res) => { await ac().endFor(String(req.body?.kind || ''), String(req.body?.refId || '')); ok(res, { ended: true }); }));
router.post('/alert-calls/ring-for-notification', wrap(async (req, res) => { ac().ringForNotification(req.body || {}).catch(() => {}); ok(res, { queued: true }); }));
router.get('/alert-calls/settings', wrap(async (req, res) => ok(res, await ac().settings())));

// ── project team chats (the project / its team must be in the copy first) ──
router.post('/project-chat', wrap(async (req, res) => {
  const b = req.body || {};
  const pc = require('../services/projectChat');
  await fresh();
  if (b.op === 'created') await pc.created(String(b.projectId), b.actorId || null);
  else if (b.op === 'memberAdded') await pc.memberAdded(String(b.projectId), String(b.userId), b.role || null);
  else if (b.op === 'memberRemoved') await pc.memberRemoved(String(b.projectId), String(b.userId));
  else if (b.op === 'renamed') await pc.renamed(String(b.projectId), String(b.name || ''));
  else if (b.op === 'deleted') await pc.deleted(String(b.projectId), String(b.name || ''));
  else throw new AppError('Unknown project chat change', 400);
  ok(res, { done: b.op });
}));
router.get('/project-chat/for-viewer', wrap(async (req, res) => ok(res, { chatId: await require('../services/projectChat').forViewer(String(req.query.projectId || ''), String(req.query.userId || '')) })));

// ── calls & meetings ──
router.post('/calls/decline', wrap(async (req, res) => ok(res, { declined: require('../services/chatCalls').declineByToken(req.body?.token) })));
router.post('/meetings/interview', wrap(async (req, res) => {
  await fresh();
  ok(res, { link: await require('../controllers/meetController').interviewMeeting(req.body || {}) });
}));
router.post('/stats/meetings', wrap(async (req, res) => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(String);
  const from = req.body?.from; const toNext = req.body?.to;
  if (!ids.length || !from || !toNext) return ok(res, { inv: [], joinedRows: [], joinedInvited: [], hosted: [] });
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  // the same queries monthly performance ran in HRMS (services/monthlyPerformance.js)
  ok(res, {
    inv: await q(`SELECT i.user_id AS uid, COUNT(DISTINCT m.id) AS n FROM meeting_invites i JOIN meetings m ON m.id = i.meeting_id
      WHERE i.user_id IN (?) AND i.response <> 'no' AND m.status IN ('live', 'ended') AND m.started_at >= ? AND m.started_at < ? GROUP BY i.user_id`, [ids, from, toNext]),
    joinedRows: await q(`SELECT SUBSTRING_INDEX(a.identity, '~', 1) AS uid, COUNT(DISTINCT a.meeting_id) AS n,
            SUM(GREATEST(0, TIMESTAMPDIFF(MINUTE, a.joined_at, COALESCE(a.left_at, a.joined_at)))) AS mins
       FROM meeting_attendance a WHERE SUBSTRING_INDEX(a.identity, '~', 1) IN (?) AND a.joined_at >= ? AND a.joined_at < ? GROUP BY SUBSTRING_INDEX(a.identity, '~', 1)`, [ids, from, toNext]),
    joinedInvited: await q(`SELECT i.user_id AS uid, COUNT(DISTINCT m.id) AS n FROM meeting_invites i JOIN meetings m ON m.id = i.meeting_id
       JOIN meeting_attendance a ON a.meeting_id = m.id AND SUBSTRING_INDEX(a.identity, '~', 1) = i.user_id
      WHERE i.user_id IN (?) AND i.response <> 'no' AND m.status IN ('live', 'ended') AND m.started_at >= ? AND m.started_at < ? GROUP BY i.user_id`, [ids, from, toNext]),
    hosted: await q(`SELECT host_id AS uid, COUNT(*) AS n FROM meetings WHERE host_id IN (?) AND status IN ('live', 'ended') AND started_at >= ? AND started_at < ? GROUP BY host_id`, [ids, from, toNext]),
  });
}));

module.exports = router;
