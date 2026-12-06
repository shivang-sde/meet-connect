// ─────────────────────────────────────────────────────────────
// src/services/reminders.js  —  "Snooze" on a ringing reminder
// ─────────────────────────────────────────────────────────────
// Reminders live in HRMS (Calendar → Reminders); when one is due HRMS asks Connect to
// ring it (POST /api/integration/alert-calls, kind 'reminder'). Snooze answers the
// ring here and asks HRMS to ring again in N minutes.
// ─────────────────────────────────────────────────────────────

const { AppError } = require('../middleware/errorHandler');
const hrms = require('./hrms');

async function snooze(callId, userId, minutes) {
  const min = Math.max(1, Math.min(120, Math.round(Number(minutes) || 10)));
  const ac = require('./alertCalls');
  const { c } = await ac.mine(callId, userId);
  if (c.kind !== 'reminder') throw new AppError('Only a reminder can be snoozed', 400);
  await ac.acknowledge(callId, userId);
  try { await hrms.reminderSnooze({ userId, title: c.title, note: c.body || null, minutes: min }); } catch (e) { throw new AppError(`Couldn’t snooze: ${e.message}`, 503); }
  return { minutes: min };
}

module.exports = { snooze };
