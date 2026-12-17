// ─────────────────────────────────────────────────────────────
// src/routes/reminderRoutes.js  —  /api/reminders: my reminders (they live in HRMS)
// ─────────────────────────────────────────────────────────────
// Connect's Reminders tab. HRMS keeps and rings them (asking Connect to ring at the time);
// here each request is passed on for the signed-in person (staff only).
//   GET / · POST / · PUT /:id · DELETE /:id   — same answers as HRMS's /api/reminders
// ─────────────────────────────────────────────────────────────

const express = require('express');
const { authenticate } = require('../middleware/auth');
const { AppError } = require('../middleware/errorHandler');
const { STAFF_ROLES } = require('../config/roles');
const hrms = require('../services/hrms');

const router = express.Router();
router.use(authenticate);
router.use((req, res, next) => (STAFF_ROLES.includes(req.user.role) ? next() : next(new AppError('Reminders are for the Sellspark team', 403))));
const pass = (op, msg, status = 200) => async (req, res, next) => {
  try {
    const data = await hrms.call('/reminders', { body: { op, userId: req.user.userId, id: req.params.id, data: req.body || {} } });
    res.status(status).json({ success: true, ...(msg ? { message: msg } : {}), data });
  } catch (e) { next(e instanceof hrms.HrmsError ? new AppError(e.status >= 500 ? 'Reminders aren’t available right now — try again in a minute' : e.message, e.status >= 500 ? 503 : e.status) : e); }
};

router.get('/', pass('list'));
router.post('/', pass('create', 'Reminder set', 201));
router.put('/:id', pass('update', 'Reminder saved'));
router.delete('/:id', pass('remove', 'Reminder deleted'));

module.exports = router;
