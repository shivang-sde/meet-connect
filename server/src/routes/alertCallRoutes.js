// ─────────────────────────────────────────────────────────────
// src/routes/alertCallRoutes.js  —  /api/alert-calls (services/alertCalls.js)
// ─────────────────────────────────────────────────────────────
//   GET  /settings · PUT /settings (settings.edit)   ring-again minutes, quiet hours, on / off
//   POST /test                                        ring myself (check the phone / desktop rings)
//   GET  /:id · POST /:id/ack · /:id/decline · /:id/join   for the people rung
// ─────────────────────────────────────────────────────────────

const express = require('express');
const { authenticate } = require('../middleware/auth');
const { requireWorkspace } = require('../middleware/workspace');
const { AppError } = require('../middleware/errorHandler');
const { can } = require('../services/accessService');
const { pool } = require('../config/db');
const ac = require('../services/alertCalls');

const router = express.Router();
router.use(authenticate);
router.use(requireWorkspace);
const wrap = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (e) { next(e); } };
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

router.get('/settings', wrap(async (req, res) => {
  const { GROUPS, canRing } = require('../config/notificationPrefs');
  const topics = GROUPS.map((g) => ({ key: g.key, label: g.label, items: g.items.filter(canRing).map((i) => ({ key: i.key, label: i.label, describe: i.describe || '' })) })).filter((g) => g.items.length);
  res.json({ success: true, data: { ...(await ac.settings()), topics, canEdit: can(req, 'settings.edit') } });
}));
router.put('/settings', wrap(async (req, res) => {
  if (!can(req, 'settings.edit')) throw new AppError('You can’t change alert call settings', 403);
  const b = req.body || {};
  const retry = Number(b.retryMin);
  if (!Number.isInteger(retry) || retry < 1 || retry > 60) throw new AppError('Ring again after 1 to 60 minutes', 400);
  const qf = b.quietFrom ? String(b.quietFrom) : null; const qt = b.quietTo ? String(b.quietTo) : null;
  if ((qf && !HHMM.test(qf)) || (qt && !HHMM.test(qt)) || (!!qf !== !!qt)) throw new AppError('Quiet hours: give both times (HH:MM), or neither', 400);
  await pool.query(
    `INSERT INTO alert_call_settings (id, enabled, retry_min, quiet_from, quiet_to, updated_by) VALUES (1, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), retry_min = VALUES(retry_min), quiet_from = VALUES(quiet_from), quiet_to = VALUES(quiet_to), updated_by = VALUES(updated_by)`,
    [b.enabled === false ? 0 : 1, retry, qf, qt, req.user.userId]);
  if (Array.isArray(b.ringTopics)) {   // which alerts ring as a call (company default; each person can change it for themselves)
    const { BY_KEY, canRing } = require('../config/notificationPrefs');
    const keys = [...new Set(b.ringTopics.map(String))].filter((k) => BY_KEY[k] && canRing(BY_KEY[k]));
    await pool.query('UPDATE alert_call_settings SET ring_topics = ? WHERE id = 1', [JSON.stringify(keys)]);
  }
  ac.forgetSettings();
  res.json({ success: true, message: 'Saved', data: await ac.settings() });
}));
router.post('/test', wrap(async (req, res) => {
  const id = await ac.start({ kind: 'test', title: 'Test alert call', body: 'This is only a test — press Acknowledge.', userIds: [req.user.userId], mode: 'first' });
  if (!id) throw new AppError('Alert calls are off, it’s quiet hours, or this account can’t be rung', 400);
  res.json({ success: true, message: 'Ringing you now', data: { id } });
}));
router.get('/:id', wrap(async (req, res) => res.json({ success: true, data: await ac.detail(req.params.id, req.user.userId) })));
router.post('/:id/ack', wrap(async (req, res) => res.json({ success: true, message: 'Acknowledged', data: await ac.acknowledge(req.params.id, req.user.userId) })));
router.post('/:id/decline', wrap(async (req, res) => res.json({ success: true, data: await ac.decline(req.params.id, req.user.userId) })));
router.post('/:id/snooze', wrap(async (req, res) => { const r = await require('../services/reminders').snooze(req.params.id, req.user.userId, req.body?.minutes); res.json({ success: true, message: `Snoozed — rings again in ${r.minutes} min`, data: r }); }));
router.post('/:id/join', wrap(async (req, res) => res.json({ success: true, data: { meetingCode: await ac.join(req.params.id, req.user.userId) } })));

module.exports = router;
