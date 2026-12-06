// ─────────────────────────────────────────────────────────────
// src/services/mailTemplate.js  —  emails are sent by HRMS
// ─────────────────────────────────────────────────────────────
// The mail templates (Settings → Email templates), the on/off switches (Settings →
// Email settings, My notifications) and the Microsoft 365 sender all live in HRMS.
// Connect sends the template key and its values; HRMS renders and sends:
//   send(key, to, vars, opts)   key e.g. 'meeting.invite', 'meeting.response', 'meeting.code'
//   opts.url / opts.code are passed on; opts.attachments ({ filename, content: Buffer|string, contentType })
//   are sent base64 (meeting invitations carry an .ics file).
// Links in vars / opts.url that start with '/' become full Connect addresses.
// ─────────────────────────────────────────────────────────────

const hrms = require('./hrms');
const { connectLink } = require('./notificationService');

const PUBLIC = () => String(process.env.CONNECT_PUBLIC_URL || 'https://connect.allatone.in').replace(/\/$/, '');
const appUrl = () => PUBLIC();
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function send(key, to, vars = {}, opts = {}) {
  const attachments = (opts.attachments || []).map((a) => ({
    name: a.name || a.filename, filename: a.filename || a.name, contentType: a.contentType || null,
    content: Buffer.isBuffer(a.content) ? a.content.toString('base64') : Buffer.from(String(a.content ?? ''), 'utf8').toString('base64'),
  }));
  const fix = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, typeof v === 'string' && /^\/(chat|chatapp|meet)\b/.test(v) ? connectLink(v) : v]));
  const { attachments: _a, ...rest } = opts;
  const r = await hrms.email({ key, to, vars: fix(vars), opts: { ...fix(rest), attachments } });
  return r || { skipped: true };
}

module.exports = { send, appUrl, esc };
