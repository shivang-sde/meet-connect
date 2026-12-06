// ─────────────────────────────────────────────────────────────
// src/services/hrms.js  —  talking to Allatone HRMS (server to server)
// ─────────────────────────────────────────────────────────────
// Connect has its own database, but people, passwords, the bell, phone pushes,
// emails and day logs stay in HRMS. Every call goes to
//   HRMS_API_URL/api/integrations/connect/<path>   (default http://hrms_service:3000)
// with the shared secret in the X-Connect-Secret header (CONNECT_SHARED_SECRET,
// the same value in both servers' .env). HRMS calls Connect back the same way
// (routes/integrationRoutes.js).
//
// Calls that only tell HRMS something (notify, push, email, day log) never fail
// the request that made them: a short outage just loses that side effect, logged.
// ─────────────────────────────────────────────────────────────

const BASE = () => `${String(process.env.HRMS_API_URL || 'http://hrms_service:3000').replace(/\/$/, '')}/api/integrations/connect`;
const SECRET = () => process.env.CONNECT_SHARED_SECRET || '';

class HrmsError extends Error {
  constructor(message, status, data) { super(message); this.status = status; this.data = data; }
}

async function call(path, { method = 'POST', body, timeout = 10000, raw = false } = {}) {
  if (!SECRET()) throw new HrmsError('CONNECT_SHARED_SECRET is not set', 500);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(`${BASE()}${path}`, {
      method,
      headers: { 'X-Connect-Secret': SECRET(), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    if (raw) return r;
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.success === false) throw new HrmsError(j.message || `HRMS answered ${r.status}`, r.status, j.data);
    return j.data;
  } catch (e) {
    if (e instanceof HrmsError) throw e;
    throw new HrmsError(e.name === 'AbortError' ? 'HRMS did not answer in time' : `Can’t reach HRMS (${e.message})`, 503);
  } finally { clearTimeout(t); }
}
// fire and forget (logged)
const tell = (path, body) => call(path, { body }).catch((e) => { console.warn(`hrms ${path}:`, e.message); return null; });

module.exports = {
  HrmsError,
  call,
  // sign-in (HRMS checks password, lockout, deactivation, two-factor — and logs it)
  login: (email, password, meta) => call('/login', { body: { email, password, ...meta } }),
  mfa: (mfaToken, code, meta) => call('/mfa', { body: { mfaToken, code, ...meta } }),
  checkPassword: (userId, password) => call('/password', { body: { userId, password } }),
  // people, companies, projects, tickets, leave (services/directory.js)
  directory: (since) => call('/directory', { body: { since: since || null }, timeout: 60000 }),
  photo: (userId) => call(`/photo/${encodeURIComponent(userId)}`, { method: 'GET', raw: true, timeout: 15000 }),
  // side effects in HRMS
  notify: (n) => tell('/notify', n),                     // the HRMS bell (+ phone, + ring if the topic rings)
  push: (p) => tell('/push', p),                         // the phone only: { kind: 'notify' | 'ring' | 'stop', ... }
  email: (m) => tell('/email', m),                       // a mail template (Settings → Email settings switches apply)
  workLog: (entry) => tell('/work-log', entry),          // a line in today's day log
  reminderSnooze: (r) => call('/reminder-snooze', { body: r }),
  // settings HRMS owns (cached by the callers)
  calendar: () => call('/calendar', { method: 'GET' }),  // working days + holidays
  prefs: (userId) => call(`/prefs/${encodeURIComponent(userId)}`, { method: 'GET' }),
};
