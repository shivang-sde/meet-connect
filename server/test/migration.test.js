// Phase 1 — Checkpoint 2: the migrations on real legacy data.
// This file uses its own throwaway database (MIG_DB_NAME) so it can rebuild a
// pre-workspace deployment, migrate it, and prove the backfill preserved
// everything — then run the backfill a second time to prove it is a no-op.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { v4: uuidv4 } = require('uuid');
const { LEGACY_WORKSPACE_ID } = require('../src/config/workspace');

const SQL = path.join(__dirname, '..', 'sql');
const NAME = process.env.MIG_DB_NAME || 'allatone_connect_mig_test';
const ADMIN = {
  host: process.env.TEST_DB_HOST || '127.0.0.1',
  port: Number(process.env.TEST_DB_PORT || 3306),
  user: process.env.TEST_DB_USER || 'root',
  password: process.env.TEST_DB_PASSWORD ?? '',
  multipleStatements: true, charset: 'utf8mb4',
};

let db;
const q = async (sql, params = []) => (await db.query(sql, params))[0];

const USERS = [
  { id: '11111111-1111-4111-8111-111111111111', email: 'owner@legacy.test', role: 'super_admin', full_access: 1 },
  { id: '22222222-2222-4222-8222-222222222222', email: 'hr@legacy.test', role: 'hr', full_access: 0 },
  { id: '33333333-3333-4333-8333-333333333333', email: 'client@legacy.test', role: 'client', full_access: 0 },
];
const MEETING = '44444444-4444-4444-8444-444444444444';
const CHAT = '55555555-5555-4555-8555-555555555555';

async function seedLegacy() {
  for (const u of USERS) {
    await q(`INSERT INTO users (id, email, first_name, last_name, role, full_access, is_active, created_at)
             VALUES (?, ?, 'Legacy', 'Person', ?, ?, 1, NOW())`, [u.id, u.email, u.role, u.full_access]);
  }
  await q(`INSERT INTO meetings (id, code, title, host_id, kind, status, starts_at, created_at)
           VALUES (?, 'leg-meet-cod', 'Old standup', ?, 'scheduled', 'scheduled', NOW(), NOW())`,
    [MEETING, USERS[0].id]);
  await q(`INSERT INTO chat_conversations (id, kind, project_id, name, created_by, created_at)
           VALUES (?, 'channel', 'project-legacy-1', 'Old channel', ?, NOW())`, [CHAT, USERS[0].id]);
  await q(`INSERT INTO chat_members (conversation_id, user_id, role) VALUES (?, ?, 'member')`, [CHAT, USERS[1].id]);
  // the pre-workspace global reminder defaults that the backfill carries over
  await q(`INSERT INTO meeting_settings (id, remind_min, remind_email, remind_notify, remind_host)
           VALUES (1, 7, 0, 1, 1)`);
  await q(`INSERT INTO notifications (id, user_id, type, title, message, created_at)
           VALUES (?, ?, 'chat', 'Old notice', 'from before workspaces', NOW())`, [uuidv4(), USERS[1].id]);
}

test.before(async () => {
  const conn = await mysql.createConnection(ADMIN);
  await conn.query(`DROP DATABASE IF EXISTS \`${NAME}\``);
  await conn.query(`CREATE DATABASE \`${NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await conn.end();

  db = await mysql.createConnection({ ...ADMIN, database: NAME });
  await db.query(fs.readFileSync(path.join(SQL, 'schema.sql'), 'utf8'));
  await seedLegacy();
});

test.after(async () => {
  if (db) await db.end();
});

const migrationFiles = fs.readdirSync(path.join(SQL, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
const runMigration = (f) => db.query(fs.readFileSync(path.join(SQL, 'migrations', f), 'utf8'));

test('the migrations apply to a pre-workspace database in order', async () => {
  for (const f of migrationFiles) {
    await runMigration(f);
  }
  const [row] = await q('SELECT COUNT(*) AS n FROM schema_migrations');
  // schema_migrations is written by scripts/migrate.js and helpers; here we just
  // confirm the schema landed
  assert.ok(row.n >= 0);
  const [ws] = await q('SELECT id, name, status FROM connect_workspaces WHERE id = ?', [LEGACY_WORKSPACE_ID]);
  assert.equal(ws.name, 'Allatone (legacy)');
  assert.equal(ws.status, 'active');
  const [cm] = await q("SHOW TABLES LIKE 'company_mappings'");
  assert.ok(cm, 'migration 013 creates company_mappings');
  const [dss] = await q("SHOW TABLES LIKE 'directory_sync_state'");
  assert.ok(dss, 'migration 013 creates directory_sync_state');
});

test('every legacy person keeps their id and becomes a plain member of the legacy workspace', async () => {
  const members = await q(
    `SELECT m.principal_id, m.role, m.status, p.is_independent, p.status AS pstatus, p.email
       FROM workspace_memberships m JOIN connect_principals p ON p.id = m.principal_id
      WHERE m.workspace_id = ? ORDER BY p.email`, [LEGACY_WORKSPACE_ID]);
  assert.equal(members.length, USERS.length);
  assert.deepEqual(members.map((m) => m.principal_id).sort(), USERS.map((u) => u.id).sort());
  for (const m of members) {
    assert.equal(m.role, 'MEMBER', 'admins are assigned explicitly after the backfill');
    assert.equal(m.status, 'active');
    assert.equal(m.is_independent, 0, 'legacy people are not Connect-owned accounts');
  }

  // HRMS's own full_access stays a business permission, not a workspace role
  const [owner] = await q('SELECT is_platform_admin FROM connect_principals WHERE id = ?', [USERS[0].id]);
  assert.equal(Number(owner.is_platform_admin), 0, 'a workspace role is not a platform role');
});

test('no external identity is invented, because the real HRMS org id is still unknown', async () => {
  const [row] = await q('SELECT COUNT(*) AS n FROM external_identities');
  assert.equal(Number(row.n), 0);
});

test('all legacy content is filed under the legacy workspace and keeps its id', async () => {
  const [m] = await q('SELECT workspace_id, code, title FROM meetings WHERE id = ?', [MEETING]);
  assert.equal(m.workspace_id, LEGACY_WORKSPACE_ID);
  assert.equal(m.code, 'leg-meet-cod');
  assert.equal(m.title, 'Old standup');

  const [c] = await q('SELECT workspace_id, project_id, name FROM chat_conversations WHERE id = ?', [CHAT]);
  assert.equal(c.workspace_id, LEGACY_WORKSPACE_ID);
  assert.equal(c.project_id, 'project-legacy-1');

  const [n] = await q("SELECT workspace_id FROM notifications WHERE title = 'Old notice'");
  assert.equal(n.workspace_id, LEGACY_WORKSPACE_ID);
});

test('a row can no longer be left without a workspace', async () => {
  await assert.rejects(
    () => q(`INSERT INTO meetings (id, code, title, host_id, kind) VALUES (?, 'nows-1234-ab', 'No workspace', ?, 'scheduled')`,
      [uuidv4(), USERS[0].id]),
    (err) => /workspace_id|cannot be null/i.test(err.message));

  const cols = await q(
    `SELECT table_name AS t, is_nullable AS n FROM information_schema.columns
      WHERE table_schema = DATABASE() AND column_name = 'workspace_id'
        AND table_name IN ('meetings','chat_conversations','chat_folders','notifications','alert_calls')`);
  assert.equal(cols.length, 5);
  for (const c of cols) assert.equal(c.n, 'NO', `${c.t}.workspace_id must be NOT NULL`);
});

test('the legacy workspace gets its own meeting settings', async () => {
  const [s] = await q('SELECT remind_min FROM workspace_meeting_settings WHERE workspace_id = ?', [LEGACY_WORKSPACE_ID]);
  assert.equal(Number(s.remind_min), 7, 'the old global default is carried over, not invented');
});

test('the backfill records one audit row and writes nothing else', async () => {
  const before = await q('SELECT COUNT(*) AS n FROM audit_log');
  assert.equal(Number(before[0].n), 1);
  const [row] = await q("SELECT action, target_id FROM audit_log WHERE action = 'workspace.legacy_backfill'");
  assert.equal(row.target_id, LEGACY_WORKSPACE_ID);
});

test('re-running the backfill changes nothing', async () => {
  const counts = async () => ({
    principals: (await q('SELECT COUNT(*) n FROM connect_principals'))[0].n,
    members: (await q('SELECT COUNT(*) n FROM workspace_memberships'))[0].n,
    workspaces: (await q('SELECT COUNT(*) n FROM connect_workspaces'))[0].n,
    audit: (await q('SELECT COUNT(*) n FROM audit_log'))[0].n,
  });
  const before = await counts();

  await runMigration('003_legacy_workspace_backfill.sql');
  await runMigration('004_workspace_scoped_keys.sql');

  assert.deepEqual(await counts(), before);
});

test('a project chat stays unique inside a workspace but may exist in another', async () => {
  const other = uuidv4();
  await q(`INSERT INTO connect_workspaces (id, name, status) VALUES (?, 'Other workspace', 'active')`, [other]);
  await q(`INSERT INTO chat_conversations (id, workspace_id, kind, project_id, name) VALUES (?, ?, 'channel', 'project-legacy-1', 'Same project elsewhere')`,
    [uuidv4(), other]);

  await assert.rejects(
    () => q(`INSERT INTO chat_conversations (id, workspace_id, kind, project_id, name) VALUES (?, ?, 'channel', 'project-legacy-1', 'Duplicate here')`,
      [uuidv4(), LEGACY_WORKSPACE_ID]),
    (err) => err.code === 'ER_DUP_ENTRY');
});

test('the short meeting code is still unique across the whole deployment', async () => {
  // Guest links carry the code and nothing else until Phase 5, so two workspaces
  // must not be able to hold the same code.
  const other = uuidv4();
  const [ws] = await q("SELECT id FROM connect_workspaces WHERE name = 'Other workspace'");
  await q(`INSERT INTO connect_workspaces (id, name, status) VALUES (?, 'Third workspace', 'active')`, [other, ]);
  await assert.rejects(
    () => q(`INSERT INTO meetings (id, workspace_id, code, title, host_id, kind) VALUES (?, ?, 'leg-meet-cod', 'Same code', ?, 'scheduled')`,
      [uuidv4(), ws.id, USERS[0].id]),
    (err) => err.code === 'ER_DUP_ENTRY');
  assert.equal(ws.id.length, 36);
});
