// ─────────────────────────────────────────────────────────────
// src/services/directory.js  —  Connect's copy of the people (and what it needs) from HRMS
// ─────────────────────────────────────────────────────────────
// HRMS owns people, companies, projects, tickets and leave. Connect keeps a
// read-only copy in tables with the same names (sql/schema.sql, part 1), so the
// chat and meeting code reads them as it always did.
//   every 2 minutes, at start, and when HRMS says "changed" (POST /api/integration/directory/changed):
//     users (+ role, Full access, permission keys), employee_profiles, client_companies,
//     client_users, projects, project_members, approved leave around today — all of it
//     (small), anything gone in HRMS removed here (people are only switched off, never
//     deleted: their messages stay readable);
//     tickets — only those changed since the last run (all of them once a night).
//   A person switched off in HRMS → signed out of Connect and off the live socket.
// ─────────────────────────────────────────────────────────────

const { pool } = require('../config/db');
const hrms = require('./hrms');
const { invalidateUser } = require('./accessService');

const EVERY_MS = 2 * 60 * 1000;
let running = null;
let again = false;
let timer = null;
let last = { at: null, ok: null, error: null, counts: null };

async function state(k) { const [[r]] = await pool.query('SELECT v FROM directory_state WHERE k = ?', [k]); return r?.v ?? null; }
async function setState(k, v) { await pool.query('INSERT INTO directory_state (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [k, v == null ? null : String(v)]); }

// replace a table's rows with HRMS's (insert / update / delete), in one transaction
async function mirror(conn, table, cols, rows, { keep = false } = {}) {
  if (rows.length) {
    const list = cols.map((c) => `\`${c}\``).join(', ');
    const upd = cols.filter((c) => c !== 'id').map((c) => `\`${c}\` = VALUES(\`${c}\`)`).join(', ');
    for (let i = 0; i < rows.length; i += 500) {
      const part = rows.slice(i, i + 500);
      await conn.query(`INSERT INTO \`${table}\` (${list}) VALUES ? ON DUPLICATE KEY UPDATE ${upd}`, [part.map((r) => cols.map((c) => (r[c] === undefined ? null : r[c])))]);
    }
  }
  if (keep) return;
  const ids = rows.map((r) => r.id);
  if (ids.length) await conn.query(`DELETE FROM \`${table}\` WHERE id NOT IN (?)`, [ids]);
  else await conn.query(`DELETE FROM \`${table}\``);
}

const USER_COLS = ['id', 'email', 'first_name', 'middle_name', 'last_name', 'role', 'role_id', 'role_name', 'full_access', 'permissions', 'is_active', 'photo_rev', 'created_at', 'updated_at'];
const TABLES = {
  employee_profiles: ['id', 'user_id', 'employee_code', 'department', 'designation', 'manager_id', 'phone', 'work_city', 'org_hidden', 'photo_stored_name', 'last_working_day', 'exit_suspended_at'],
  client_companies: ['id', 'entity_type', 'company_name', 'is_active'],
  client_users: ['id', 'user_id', 'company_id', 'is_company_admin', 'designation', 'phone'],
  projects: ['id', 'code', 'name', 'company_id', 'status', 'created_by', 'created_at'],
  project_members: ['id', 'project_id', 'user_id', 'role'],
  leave_requests: ['id', 'user_id', 'status', 'start_date', 'end_date', 'session'],
};
const TICKET_COLS = ['id', 'ticket_number', 'title', 'status', 'project_id', 'company_id', 'created_by', 'assigned_to', 'resolved_by', 'created_at', 'updated_at'];
const dt = (v) => (v ? new Date(v) : null);

async function run(reason) {
  const nightly = (await state('tickets_full_day')) !== new Date().toISOString().slice(0, 10);
  const since = nightly ? null : await state('tickets_since');
  const d = await hrms.directory(since);
  const [before] = await pool.query('SELECT id, is_active FROM users');
  const wasActive = new Map(before.map((u) => [u.id, !!u.is_active]));
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const users = (d.users || []).map((u) => ({ ...u, permissions: JSON.stringify(u.permissions || []), full_access: u.full_access ? 1 : 0, is_active: u.is_active ? 1 : 0, created_at: dt(u.created_at), updated_at: dt(u.updated_at) }));
    await mirror(conn, 'users', USER_COLS, users, { keep: true });
    // gone from HRMS → switched off here (their messages and meetings stay)
    const ids = users.map((u) => u.id);
    if (ids.length) await conn.query('UPDATE users SET is_active = 0 WHERE id NOT IN (?) AND is_active = 1', [ids]);
    await conn.query('UPDATE users SET synced_at = NOW()');
    for (const [t, cols] of Object.entries(TABLES)) {
      const rows = (d[t] || []).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, /_(at|date|day)$/.test(k) && v ? dt(v) : v])));
      await mirror(conn, t, cols, rows);
    }
    const tickets = (d.tickets || []).map((r) => ({ ...r, created_at: dt(r.created_at), updated_at: dt(r.updated_at) }));
    await mirror(conn, 'tickets', TICKET_COLS, tickets, { keep: !nightly });
    // Keep Connect's principals in step with the people copy: a new HRMS account
    // gets a principal (and can sign in) but NOT a workspace membership — access
    // is granted explicitly by a workspace admin. An independent Connect account
    // (own password, not an HRMS person) is never touched here.
    await conn.query(
      `INSERT INTO connect_principals (id, email, display_name, status, is_independent)
       SELECT u.id, u.email, COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email),
              IF(u.is_active = 1, 'active', 'suspended'), 0
         FROM users u WHERE u.id IS NOT NULL AND u.id <> ''
       ON DUPLICATE KEY UPDATE
         connect_principals.email = IF(connect_principals.is_independent = 1, connect_principals.email, VALUES(email)),
         connect_principals.display_name = IF(connect_principals.is_independent = 1, connect_principals.display_name, VALUES(display_name)),
         connect_principals.status = IF(connect_principals.is_independent = 1, connect_principals.status, VALUES(status)`);
    await conn.commit();
  } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
  if (d.now) await setState('tickets_since', d.now);
  if (nightly) await setState('tickets_full_day', new Date().toISOString().slice(0, 10));
  // switched off in HRMS → out of Connect now
  const [after] = await pool.query('SELECT id, is_active FROM users');
  const off = after.filter((u) => !u.is_active && wasActive.get(u.id)).map((u) => u.id);
  invalidateUser();   // roles / permissions may have changed
  for (const id of off) {
    await require('../controllers/authController').revokeAll(id).catch(() => {});
    require('./chatRealtime').kick(id);
  }
  last = { at: new Date().toISOString(), ok: true, error: null, reason, counts: { users: (d.users || []).length, tickets: (d.tickets || []).length, nightly, switchedOff: off.length } };
  return last;
}

// one run at a time; a request during a run → one more run right after it
function syncNow(reason = 'manual') {
  if (running) { again = true; return running; }
  running = run(reason)
    .catch((e) => { last = { at: new Date().toISOString(), ok: false, error: e.message, reason }; console.warn('directory sync:', e.message); throw e; })
    .finally(() => { running = null; if (again) { again = false; syncNow('queued').catch(() => {}); } });
  return running;
}

function initDirectory() {
  if (timer) return;
  syncNow('start').catch(() => {});
  timer = setInterval(() => syncNow('timer').catch(() => {}), EVERY_MS);
  timer.unref?.();
}

module.exports = { syncNow, initDirectory, status: () => last };
