// ─────────────────────────────────────────────────────────────
// test/helpers.js  —  shared setup for the Phase 1 tests
// ─────────────────────────────────────────────────────────────
// Runs against a throwaway MySQL database (TEST_DB_NAME, default
// allatone_connect_test) using the same schema.sql + sql/migrations as the real
// service. The app is exercised through supertest, with real cookies and real
// sessions — nothing is mocked except LiveKit (tests/livekit.test.js).
//
//   TEST_DB_HOST / TEST_DB_PORT / TEST_DB_USER / TEST_DB_PASSWORD / TEST_DB_NAME
// ─────────────────────────────────────────────────────────────

process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-access-secret-0123456789';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-0123456789';
process.env.CONNECT_SHARED_SECRET = process.env.CONNECT_SHARED_SECRET || 'test-connect-secret';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const DB = {
  host: process.env.TEST_DB_HOST || process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.TEST_DB_PORT || process.env.DB_PORT || 3306),
  user: process.env.TEST_DB_USER || process.env.DB_USER || 'root',
  password: process.env.TEST_DB_PASSWORD ?? process.env.DB_PASSWORD ?? '',
  database: process.env.TEST_DB_NAME || 'allatone_connect_test',
};

// The app's pool must point at the test database before src/config/db loads.
process.env.DB_HOST = DB.host;
process.env.DB_PORT = String(DB.port);
process.env.DB_USER = DB.user;
process.env.DB_PASSWORD = DB.password;
process.env.DB_NAME = DB.database;

const SQL_DIR = path.join(__dirname, '..', 'sql');

async function adminConnection(withDb = true) {
  return mysql.createConnection({
    host: DB.host, port: DB.port, user: DB.user, password: DB.password,
    ...(withDb ? { database: DB.database } : {}),
    multipleStatements: true, charset: 'utf8mb4',
  });
}

/** Drop the test database and create it empty. */
async function resetDatabase() {
  const conn = await adminConnection(false);
  await conn.query(`DROP DATABASE IF EXISTS \`${DB.database}\``);
  await conn.query(`CREATE DATABASE \`${DB.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await conn.end();
}

/** Apply schema.sql and every migration that has not run yet (ledger, like scripts/migrate.js). */
async function migrate() {
  const conn = await adminConnection();
  try {
    await conn.query(fs.readFileSync(path.join(SQL_DIR, 'schema.sql'), 'utf8'));
    let done = new Set();
    try {
      const [rows] = await conn.query('SELECT name FROM schema_migrations');
      done = new Set(rows.map((r) => r.name));
    } catch { /* first run */ }
    const dir = path.join(SQL_DIR, 'migrations');
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort() : [];
    for (const f of files) {
      if (done.has(f)) continue;
      await conn.query(fs.readFileSync(path.join(dir, f), 'utf8'));
      await conn.query('INSERT IGNORE INTO schema_migrations (name) VALUES (?)', [f]);
    }
  } finally {
    await conn.end();
  }
}

/** Create the database if needed and bring the schema up to date. */
async function ensureSchema() {
  const conn = await adminConnection(false);
  await conn.query(`CREATE DATABASE IF NOT EXISTS \`${DB.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await conn.end();
  await migrate();
  // 003 creates the legacy workspace; a database migrated in an earlier run may
  // have had its rows truncated since, so make the migration state explicit.
  const { pool: p } = require('../src/config/db');
  await p.execute(
    "INSERT IGNORE INTO connect_workspaces (id, name, status, is_legacy) VALUES (?, 'Allatone (legacy)', 'active', 1)",
    [LEGACY_WORKSPACE_ID]);
}

const { pool } = require('../src/config/db');
const app = require('../src/app');
const identity = require('../src/services/identityService');
const workspaces = require('../src/services/workspaceService');
const sessions = require('../src/services/sessionService');
const { generateAccessToken } = require('../src/utils/token');
const { LEGACY_WORKSPACE_ID } = require('../src/config/workspace');

let seq = 0;
const unique = (p = 'user') => `${p}-${Date.now()}-${++seq}@example.test`;

async function makePrincipal({ email = unique(), password = 'CorrectHorse123', displayName = 'Test Person', platformAdmin = false } = {}) {
  const p = await identity.create({ email, displayName, password, independent: true, isPlatformAdmin: platformAdmin });
  if (platformAdmin) await identity.setPlatformAdmin(p.id, true);
  return { ...p, plainPassword: password };
}

async function makeWorkspace(name = `Workspace ${++seq}`, sources = []) {
  const w = await workspaces.create({ name, actorPrincipalId: null });
  for (const s of sources) {
    await workspaces.linkSource({
      workspaceId: w.id, sourceSystem: s.system, sourceTenantId: s.tenantId ?? `tenant-${Date.now()}-${++seq}`,
    });
  }
  return w;
}

const addMember = (workspaceId, principalId, role = 'MEMBER') => workspaces.addMember({ workspaceId, principalId, role });

/** Cookies for a principal in a workspace, without going through the login route. */
async function cookiesFor(principal, workspaceId = null) {
  const s = await sessions.issue({ principalId: principal.id, workspaceId, req: null });
  const token = generateAccessToken(
    { id: principal.id, email: principal.email, role: 'member', first_name: '', last_name: '' },
    workspaceId, s.sessionId);
  return { access: token, refresh: s.refreshToken, sessionId: s.sessionId, header: `access_token=${token}; refresh_token=${s.refreshToken}` };
}

const withCookies = (req, cookies) => req.set('Cookie', cookies.header || cookies);

async function truncateAll() {
  const tables = ['chat_folder_items', 'chat_folders', 'chat_read_marks', 'chat_starred', 'chat_reactions', 'chat_attachments',
    'chat_messages', 'chat_call_people', 'chat_calls', 'chat_members', 'chat_conversations',
    'meeting_attendance', 'meeting_email_codes', 'meeting_invites', 'meeting_knocks', 'meeting_messages',
    'meeting_notes', 'meeting_recordings', 'meetings', 'notifications', 'alert_call_targets', 'alert_calls',
    'workspace_meeting_settings', 'workspace_source_links', 'external_identities', 'workspace_memberships',
    'crm_directory_sync_batches', 'crm_directory_records',
    'integration_service_credential_scopes', 'integration_service_credentials',
    'external_meeting_links', 'external_meeting_events', 'external_meeting_invitations',
    'remote_session_events', 'remote_sessions', 'remote_consent_replays',
    'audit_log', 'directory_sync_state', 'company_mappings',
    'desktop_auth_codes', 'desktop_auth_attempts',
    'auth_sessions', 'connect_principals', 'connect_workspaces', 'source_tenants', 'user_presence', 'handoff_replay_records'];
  // FOREIGN_KEY_CHECKS is session state: pin disable, deletes and restore to
  // one pooled connection, otherwise the restore can run on a different
  // connection and leave a pooled session with checks disabled.
  const conn = await pool.getConnection();
  try {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    try {
      for (const t of tables) await conn.query(`DELETE FROM \`${t}\``);
    } finally {
      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    }
  } finally {
    conn.release();
  }
  // 003 creates this row; keep the migration's state so tests are not order-dependent
  await pool.execute(
    "INSERT IGNORE INTO connect_workspaces (id, name, status, is_legacy) VALUES (?, 'Allatone (legacy)', 'active', 1)",
    [LEGACY_WORKSPACE_ID]);
}

module.exports = {
  DB, pool, app, ensureSchema, resetDatabase, migrate, truncateAll,
  makePrincipal, makeWorkspace, addMember, cookiesFor, withCookies, unique,
  identity, workspaces, sessions, request: require('supertest'),
  close: async () => { await pool.end(); },
};
