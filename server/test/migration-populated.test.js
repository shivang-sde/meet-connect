// Phase 1.1 — Workstream B: upgrading a POPULATED pre-workspace database.
//
// migration.test.js proves the backfill works on a handful of rows. This file is
// deliberately heavier: it builds a realistic single-tenant Connect deployment
// (many users, meetings with invites/attendance/messages/notes/recordings/knocks,
// chats with members/messages/files/reactions/folders/calls, notifications,
// alert calls, legacy sessions, presence and settings), records every row and
// relationship, then runs the real migrations in order and proves nothing was
// lost, duplicated, orphaned or mis-assigned.
//
// It uses its own throwaway database: MIG_POP_DB_NAME.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { v4: uuidv4 } = require('uuid');
const { LEGACY_WORKSPACE_ID } = require('../src/config/workspace');

const SQL = path.join(__dirname, '..', 'sql');
const NAME = process.env.MIG_POP_DB_NAME || 'allatone_connect_pop_test';
const ADMIN = {
  host: process.env.TEST_DB_HOST || '127.0.0.1',
  port: Number(process.env.TEST_DB_PORT || 3306),
  user: process.env.TEST_DB_USER || 'root',
  password: process.env.TEST_DB_PASSWORD ?? '',
  multipleStatements: true, charset: 'utf8mb4',
};

let db;
const q = async (sql, params = []) => (await db.query(sql, params))[0];

const USER_IDS = Array.from({ length: 8 }, (_, i) => `10000000-0000-4000-8000-00000000000${i + 1}`);
const USERS = USER_IDS.map((id, i) => ({
  id,
  email: `person${i + 1}@legacy.test`,
  first: `Person${i + 1}`,
  last: 'Legacy',
  role: i === 0 ? 'super_admin' : i === 1 ? 'hr' : i === 2 ? 'client_admin' : 'employee',
  full_access: i === 0 ? 1 : 0,
  active: i === 7 ? 0 : 1,
}));

const MEETING_IDS = ['20000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002',
  '20000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000004'];
const MEETING_CODES = ['aaa-bbbb-cc1', 'aaa-bbbb-cc2', 'aaa-bbbb-cc3', 'aaa-bbbb-cc4'];
const CONV_IDS = ['30000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000002',
  '30000000-0000-4000-8000-000000000003'];
const FOLDER_IDS = ['40000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000002'];
const CALL_IDS = ['50000000-0000-4000-8000-000000000001'];
const ALERT_IDS = ['60000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000002'];
const SESSION_IDS = ['70000000-0000-4000-8000-000000000001', '70000000-0000-4000-8000-000000000002'];

async function seedLegacy() {
  for (const u of USERS) {
    await q(`INSERT INTO users (id, email, first_name, last_name, role, role_name, full_access, is_active, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
    [u.id, u.email, u.first, u.last, u.role, u.role, u.full_access, u.active]);
  }
  // an HRMS-derived profile, client company/user, project, ticket and leave request
  await q(`INSERT INTO employee_profiles (id, user_id, employee_code, department, designation) VALUES (?, ?, 'EMP-1', 'Eng', 'Dev')`, [uuidv4(), USERS[3].id]);
  const company = uuidv4();
  await q(`INSERT INTO client_companies (id, company_name) VALUES (?, 'Legacy Client Ltd')`, [company]);
  await q(`INSERT INTO client_users (id, user_id, company_id, is_company_admin) VALUES (?, ?, ?, 1)`, [uuidv4(), USERS[2].id, company]);
  const project = uuidv4();
  await q(`INSERT INTO projects (id, code, name, company_id, status, created_by, created_at) VALUES (?, 'PRJ1', 'Legacy Project', ?, 'active', ?, NOW())`,
    [project, company, USERS[0].id]);
  await q(`INSERT INTO project_members (id, project_id, user_id, role) VALUES (?, ?, ?, 'member')`, [uuidv4(), project, USERS[3].id]);
  await q(`INSERT INTO tickets (id, ticket_number, title, status, project_id, company_id, created_by, created_at) VALUES (?, 'T-1', 'Old ticket', 'open', ?, ?, ?, NOW())`,
    [uuidv4(), project, company, USERS[0].id]);
  await q(`INSERT INTO leave_requests (id, user_id, status, start_date, end_date) VALUES (?, ?, 'approved', '2025-01-01', '2025-01-02')`, [uuidv4(), USERS[3].id]);

  // meetings: scheduled, live, ended, instant — with their full graph
  const kinds = [['scheduled', 'scheduled'], ['scheduled', 'live'], ['scheduled', 'ended'], ['instant', 'ended']];
  for (let i = 0; i < MEETING_IDS.length; i += 1) {
    const id = MEETING_IDS[i];
    await q(`INSERT INTO meetings (id, code, title, description, host_id, kind, project_id, starts_at, duration_min, status,
                                   remind_min, allow_guests, created_at)
             VALUES (?, ?, ?, 'legacy meeting', ?, ?, ?, NOW(), 45, ?, 12, 1, NOW())`,
    [id, MEETING_CODES[i], `Legacy meeting ${i + 1}`, USER_IDS[i % USER_IDS.length], kinds[i][0],
      i === 0 ? project : null, kinds[i][1]]);

    // invites: one host, one cohost, attendees, one guest with a code-only link
    await q(`INSERT INTO meeting_invites (id, meeting_id, user_id, role, response, guest_token)
             VALUES (?, ?, ?, 'host', 'yes', NULL)`, [uuidv4(), id, USER_IDS[i % USER_IDS.length]]);
    await q(`INSERT INTO meeting_invites (id, meeting_id, user_id, role) VALUES (?, ?, ?, 'cohost')`,
      [uuidv4(), id, USER_IDS[(i + 1) % USER_IDS.length]]);
    for (let j = 0; j < 3; j += 1) {
      await q(`INSERT INTO meeting_invites (id, meeting_id, email, name, role, guest_token) VALUES (?, ?, ?, ?, 'attendee', ?)`,
        [uuidv4(), id, `guest${j}@outside.test`, `Guest ${j}`, `gtok-${i}-${j}-${uuidv4().slice(0, 12)}`]);
    }
    await q(`INSERT INTO meeting_attendance (meeting_id, identity, name, joined_at, left_at) VALUES (?, ?, ?, NOW(), NOW())`,
      [id, `u:${USER_IDS[i % USER_IDS.length]}`, 'Legacy Person']);
    await q(`INSERT INTO meeting_messages (meeting_id, sender_identity, sender_name, body) VALUES (?, ?, 'Legacy Person', 'hello from before')`,
      [id, `u:${USER_IDS[i % USER_IDS.length]}`]);
    await q(`INSERT INTO meeting_notes (meeting_id, body, version, updated_by) VALUES (?, 'legacy notes', 2, ?)`,
      [id, USER_IDS[0]]);
    await q(`INSERT INTO meeting_recordings (id, meeting_id, egress_id, started_by, status, duration_sec, object_name)
             VALUES (?, ?, ?, ?, 'ready', 60, 'recordings/legacy.mp4')`, [uuidv4(), id, `egress-${i}`, USER_IDS[0]]);
    await q(`INSERT INTO meeting_knocks (id, meeting_id, name, email, secret, status) VALUES (?, ?, 'Knocker', 'knock@x.test', ?, 'denied')`,
      [uuidv4(), id, `secret-${i}-${uuidv4().slice(0, 20)}`]);
    await q(`INSERT INTO meeting_email_codes (id, meeting_id, invite_id, email, name, code_hash, expires_at)
             VALUES (?, ?, ?, 'guest0@outside.test', 'Guest 0', ?, NOW())`,
    [uuidv4(), id, (await q(`SELECT id FROM meeting_invites WHERE meeting_id = ? LIMIT 1`, [id]))[0].id,
      'a'.repeat(64)]);
  }
  // the old global reminder defaults, which must be carried into the legacy workspace
  await q(`INSERT INTO meeting_settings (id, remind_min, remind_email, remind_notify, remind_host, updated_by)
           VALUES (1, 9, 1, 0, 1, ?)`, [USER_IDS[0]]);

  // chats: direct, group, and a project channel
  const convs = [
    { id: CONV_IDS[0], kind: 'direct', project: null, name: null, direct: [USER_IDS[0], USER_IDS[1]].sort().join('|') },
    { id: CONV_IDS[1], kind: 'group', project: null, name: 'Legacy group', direct: null },
    { id: CONV_IDS[2], kind: 'channel', project, name: 'Legacy channel', direct: null },
  ];
  for (const c of convs) {
    await q(`INSERT INTO chat_conversations (id, kind, project_id, name, direct_key, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, NOW())`, [c.id, c.kind, c.project, c.name, c.direct, USER_IDS[0]]);
    for (const uid of USER_IDS.slice(0, 4)) {
      await q(`INSERT INTO chat_members (conversation_id, user_id, role, last_read_id) VALUES (?, ?, 'member', 0)`, [c.id, uid]);
    }
    for (let m = 0; m < 4; m += 1) {
      const [ins] = await db.query(
        `INSERT INTO chat_messages (conversation_id, sender_id, kind, body, created_at) VALUES (?, ?, 'text', ?, NOW(3))`,
        [c.id, USER_IDS[m % 4], `legacy message ${m}`]);
      const mid = ins.insertId;
      await q(`INSERT INTO chat_reactions (message_id, user_id, emoji) VALUES (?, ?, 'thumbsup')`, [mid, USER_IDS[1]]);
      await q(`INSERT INTO chat_read_marks (conversation_id, user_id, last_id) VALUES (?, ?, ?)`, [c.id, USER_IDS[m % 4], mid]);
      if (m === 0) {
        await q(`INSERT INTO chat_starred (user_id, message_id) VALUES (?, ?)`, [USER_IDS[2], mid]);
        await q(`INSERT INTO chat_attachments (id, message_id, conversation_id, file_name, content_type, size, stored_path)
                 VALUES (?, ?, ?, 'legacy.pdf', 'application/pdf', 1024, 'chat/legacy.pdf')`, [uuidv4(), mid, c.id]);
      }
    }
    await q(`UPDATE chat_conversations SET last_message_id = (SELECT MAX(id) FROM chat_messages WHERE conversation_id = ?),
             last_message_at = NOW() WHERE id = ?`, [c.id, c.id]);
  }
  // folders belong to one person and are per workspace after the migration
  for (let i = 0; i < FOLDER_IDS.length; i += 1) {
    await q(`INSERT INTO chat_folders (id, user_id, name, color, sort) VALUES (?, ?, ?, 'amber', ?)`,
      [FOLDER_IDS[i], USER_IDS[0], `Folder ${i + 1}`, i]);
    await q(`INSERT INTO chat_folder_items (user_id, conversation_id, folder_id) VALUES (?, ?, ?)`,
      [USER_IDS[0], CONV_IDS[i], FOLDER_IDS[i]]);
  }
  // a direct call and its participant rows
  await q(`INSERT INTO chat_calls (id, conversation_id, caller_id, callee_id, video, status, duration_sec)
           VALUES (?, ?, ?, ?, 1, 'answered', 30)`, [CALL_IDS[0], CONV_IDS[0], USER_IDS[0], USER_IDS[1]]);
  await q(`INSERT INTO chat_call_people (call_id, user_id, status, seconds) VALUES (?, ?, 'joined', 30)`, [CALL_IDS[0], USER_IDS[0]]);
  await q(`INSERT INTO chat_lock (user_id, pin_hash) VALUES (?, ?)`, [USER_IDS[0], 'x'.repeat(60)]);

  // notifications for several people, some read
  for (let i = 0; i < 6; i += 1) {
    await q(`INSERT INTO notifications (id, user_id, type, title, message, is_read, created_at)
             VALUES (?, ?, 'chat', ?, 'legacy notice', ?, NOW())`, [uuidv4(), USER_IDS[i % 4], `Notice ${i}`, i % 2]);
  }
  // alert calls with targets
  for (let i = 0; i < ALERT_IDS.length; i += 1) {
    await q(`INSERT INTO alert_calls (id, kind, ref_id, title, status, owner_id, sender_id, meeting_code)
             VALUES (?, 'meeting', ?, ?, 'acknowledged', ?, ?, ?)`,
    [ALERT_IDS[i], MEETING_IDS[i], `Alert ${i}`, USER_IDS[0], USER_IDS[0], MEETING_CODES[i]]);
    await q(`INSERT INTO alert_call_targets (alert_call_id, user_id, state) VALUES (?, ?, 'acknowledged')`,
      [ALERT_IDS[i], USER_IDS[1]]);
  }
  // sessions from before workspaces (raw refresh token), one already revoked
  for (let i = 0; i < SESSION_IDS.length; i += 1) {
    await q(`INSERT INTO sessions (id, user_id, refresh_token, expires_at, revoked_at) VALUES (?, ?, ?, NOW() + INTERVAL 1 DAY, ?)`,
      [SESSION_IDS[i], USER_IDS[i], `legacy-refresh-${i}-${uuidv4()}`, i === 1 ? new Date() : null]);
  }
  // one availability state per person
  for (const uid of USER_IDS.slice(0, 3)) {
    await q(`INSERT INTO user_presence (user_id, status) VALUES (?, 'available')`, [uid]);
  }
  await q(`INSERT INTO directory_state (k, v) VALUES ('cursor', 'legacy')`);
}

// Tables whose row count must be identical before and after the upgrade.
const PRESERVED = [
  'users', 'employee_profiles', 'client_companies', 'client_users', 'projects', 'project_members', 'tickets', 'leave_requests',
  'meetings', 'meeting_invites', 'meeting_attendance', 'meeting_messages', 'meeting_notes', 'meeting_recordings',
  'meeting_knocks', 'meeting_email_codes', 'meeting_settings', 'sessions', 'user_presence', 'directory_state',
  'chat_conversations', 'chat_members', 'chat_messages', 'chat_attachments', 'chat_reactions', 'chat_read_marks',
  'chat_starred', 'chat_folders', 'chat_folder_items', 'chat_calls', 'chat_call_people', 'chat_lock',
  'notifications', 'alert_calls', 'alert_call_targets',
];
// Tables the migration deliberately ADDS rows to.
const NEW_TABLES = ['connect_workspaces', 'connect_principals', 'workspace_memberships', 'workspace_meeting_settings', 'audit_log'];

const counts = async () => {
  const out = {};
  for (const t of PRESERVED) out[t] = Number((await q(`SELECT COUNT(*) n FROM \`${t}\``))[0].n);
  return out;
};
const ids = async (table, col = 'id') => (await q(`SELECT \`${col}\` AS id FROM \`${table}\``)).map((r) => r.id).sort();
const dangling = async (child, childCol, parent, parentCol = 'id') =>
  Number((await q(`SELECT COUNT(*) n FROM \`${child}\` c LEFT JOIN \`${parent}\` p ON p.\`${parentCol}\` = c.\`${childCol}\`
                    WHERE p.\`${parentCol}\` IS NULL`))[0].n);

let before = {};

test.before(async () => {
  const conn = await mysql.createConnection(ADMIN);
  await conn.query(`DROP DATABASE IF EXISTS \`${NAME}\``);
  await conn.query(`CREATE DATABASE \`${NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await conn.end();

  db = await mysql.createConnection({ ...ADMIN, database: NAME });
  // a pre-workspace deployment: schema.sql only, no migrations yet
  await db.query(fs.readFileSync(path.join(SQL, 'schema.sql'), 'utf8'));
  await seedLegacy();
  before = await counts();
});

test.after(async () => {
  if (db) await db.end();
});

const migrationFiles = fs.readdirSync(path.join(SQL, 'migrations')).filter((f) => f.endsWith('.sql')).sort();

// Applies migrations exactly like scripts/migrate.js: one file at a time, then
// record its name. Nothing is hand-inserted into schema_migrations.
async function migrateAll() {
  let done = new Set();
  try { done = new Set((await q('SELECT name FROM schema_migrations')).map((r) => r.name)); } catch { /* first run */ }
  for (const f of migrationFiles) {
    if (done.has(f)) continue;
    await db.query(fs.readFileSync(path.join(SQL, 'migrations', f), 'utf8'));
    await db.query('INSERT INTO schema_migrations (name) VALUES (?)', [f]);
  }
}

test('the populated fixture is realistic before migrating', () => {
  assert.equal(before.users, 8);
  assert.equal(before.meetings, 4);
  assert.equal(before.chat_conversations, 3);
  assert.ok(before.chat_messages >= 12);
  assert.ok(before.notifications >= 6);
  assert.ok(before.alert_calls >= 2);
  assert.ok(before.meeting_invites >= 20, 'host/cohost/guest invites exist');
  assert.ok(before.sessions >= 2);
});

test('the four migrations apply in order and are recorded once', async () => {
  await migrateAll();
  const files = (await q('SELECT name FROM schema_migrations ORDER BY name')).map((r) => r.name);
  assert.deepEqual(files, migrationFiles);
});

test('no pre-existing row is lost, duplicated or added', async () => {
  assert.deepEqual(await counts(), before, 'every pre-workspace table keeps its exact row count');
});

test('every pre-existing primary key is unchanged', async () => {
  assert.deepEqual(await ids('meetings'), [...MEETING_IDS].sort());
  assert.deepEqual(await ids('chat_conversations'), [...CONV_IDS].sort());
  assert.deepEqual(await ids('chat_folders'), [...FOLDER_IDS].sort());
  assert.deepEqual(await ids('alert_calls'), [...ALERT_IDS].sort());
  assert.deepEqual(await ids('connect_principals'), [...USER_IDS].sort(), 'principals reuse the legacy user ids');
  assert.deepEqual(await ids('users'), [...USER_IDS].sort());
});

test('every workspace-owned row is filed under the legacy workspace and nothing else', async () => {
  for (const t of ['meetings', 'chat_conversations', 'chat_folders', 'notifications', 'alert_calls']) {
    const rows = await q(`SELECT DISTINCT workspace_id AS ws FROM \`${t}\``);
    assert.deepEqual(rows.map((r) => r.ws), [LEGACY_WORKSPACE_ID], `${t} must be exactly the legacy workspace`);
    const [c] = await q(`SELECT COUNT(*) n FROM \`${t}\` WHERE workspace_id IS NULL`);
    assert.equal(Number(c.n), 0, `${t} has no unfiled rows`);
  }
  // one workspace exists, and it is the documented legacy one
  const ws = await q('SELECT id, name, is_legacy, status FROM connect_workspaces');
  assert.equal(ws.length, 1);
  assert.equal(ws[0].id, LEGACY_WORKSPACE_ID);
  assert.equal(ws[0].name, 'Allatone (legacy)');
  assert.equal(Number(ws[0].is_legacy), 1);
  assert.equal(ws[0].status, 'active');
});

test('relationships between migrated rows are intact', async () => {
  const checks = [
    ['chat_messages', 'conversation_id', 'chat_conversations'],
    ['chat_members', 'conversation_id', 'chat_conversations'],
    ['chat_attachments', 'conversation_id', 'chat_conversations'],
    ['chat_attachments', 'message_id', 'chat_messages'],
    ['chat_reactions', 'message_id', 'chat_messages'],
    ['chat_starred', 'message_id', 'chat_messages'],
    ['chat_folder_items', 'conversation_id', 'chat_conversations'],
    ['chat_folder_items', 'folder_id', 'chat_folders'],
    ['chat_calls', 'conversation_id', 'chat_conversations'],
    ['chat_call_people', 'call_id', 'chat_calls'],
    ['meeting_invites', 'meeting_id', 'meetings'],
    ['meeting_attendance', 'meeting_id', 'meetings'],
    ['meeting_messages', 'meeting_id', 'meetings'],
    ['meeting_notes', 'meeting_id', 'meetings'],
    ['meeting_recordings', 'meeting_id', 'meetings'],
    ['meeting_knocks', 'meeting_id', 'meetings'],
    ['meeting_email_codes', 'meeting_id', 'meetings'],
    ['alert_call_targets', 'alert_call_id', 'alert_calls'],
    ['workspace_memberships', 'workspace_id', 'connect_workspaces'],
    ['workspace_memberships', 'principal_id', 'connect_principals'],
  ];
  for (const [child, col, parent] of checks) {
    assert.equal(await dangling(child, col, parent), 0, `${child}.${col} has no orphan`);
  }
  // every message still points at the conversation it was written in
  const perConv = await q(`SELECT conversation_id, COUNT(*) n FROM chat_messages GROUP BY conversation_id`);
  assert.equal(perConv.length, CONV_IDS.length);
});

test('every carried-over person becomes exactly one active MEMBER, never an admin', async () => {
  const members = await q(
    `SELECT m.principal_id, m.role, m.status, p.is_independent, p.is_platform_admin, p.status AS pstatus
       FROM workspace_memberships m JOIN connect_principals p ON p.id = m.principal_id
      WHERE m.workspace_id = ? ORDER BY m.principal_id`, [LEGACY_WORKSPACE_ID]);
  assert.equal(members.length, USERS.length);
  const admins = members.filter((m) => m.role === 'WORKSPACE_ADMIN');
  assert.equal(admins.length, 0, 'admins are assigned explicitly after the backfill');
  for (const m of members) {
    assert.equal(m.role, 'MEMBER');
    assert.equal(m.status, 'active');
    assert.equal(Number(m.is_independent), 0, 'carried-over people are not Connect-owned accounts');
    assert.equal(Number(m.is_platform_admin), 0, 'an HRMS super_admin is not a platform admin');
  }
  // the deactivated legacy user is carried over as suspended, not active
  const inactive = members.find((m) => m.principal_id === USER_IDS[7]);
  assert.equal(inactive.pstatus, 'suspended');
});

test('no identity, source tenant or source link is invented', async () => {
  assert.equal(Number((await q('SELECT COUNT(*) n FROM external_identities'))[0].n), 0);
  assert.equal(Number((await q('SELECT COUNT(*) n FROM source_tenants'))[0].n), 0);
  assert.equal(Number((await q('SELECT COUNT(*) n FROM workspace_source_links'))[0].n), 0);
});

test('the old global reminder defaults are carried into the legacy workspace, and preserved', async () => {
  const [s] = await q('SELECT remind_min, remind_email, remind_notify, remind_host FROM workspace_meeting_settings WHERE workspace_id = ?', [LEGACY_WORKSPACE_ID]);
  assert.equal(Number(s.remind_min), 9);
  assert.equal(Number(s.remind_email), 1);
  assert.equal(Number(s.remind_notify), 0);
  assert.equal(Number(s.remind_host), 1);
  const [old] = await q('SELECT remind_min FROM meeting_settings WHERE id = 1');
  assert.equal(Number(old.remind_min), 9, 'the old settings row is kept, not moved');
});

test('the intended constraints, keys and NOT NULL columns are in place', async () => {
  const cols = await q(
    `SELECT table_name AS t, is_nullable AS n FROM information_schema.columns
      WHERE table_schema = DATABASE() AND column_name = 'workspace_id'
        AND table_name IN ('meetings','chat_conversations','chat_folders','notifications','alert_calls')`);
  assert.equal(cols.length, 5);
  for (const c of cols) assert.equal(c.n, 'NO', `${c.t}.workspace_id must be NOT NULL`);

  const idx = async (table, name) => Number((await q(
    `SELECT COUNT(*) n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?`,
    [table, name]))[0].n);
  assert.ok(await idx('meetings', 'uq_meeting_code'), 'short meeting codes stay globally unique');
  assert.ok(await idx('meetings', 'idx_meeting_code_ws'), 'workspace-scoped code lookup index exists');
  assert.equal(await idx('chat_conversations', 'uq_chat_project'), 0, 'the global project-chat unique key is gone');
  assert.ok(await idx('chat_conversations', 'uq_chat_project_ws'), 'project chats are unique per workspace');

  const fks = await q(
    `SELECT table_name AS t, constraint_name AS c FROM information_schema.table_constraints
      WHERE table_schema = DATABASE() AND constraint_type = 'FOREIGN KEY'
        AND constraint_name IN ('fk_meeting_workspace','fk_chat_conv_workspace','fk_chat_folders_workspace','fk_notif_workspace','fk_alert_calls_workspace')`);
  assert.equal(fks.length, 5, 'each workspace-owned root has its workspace foreign key');

  // the keys are actually enforced
  const other = uuidv4();
  await q(`INSERT INTO connect_workspaces (id, name, status) VALUES (?, 'Other', 'active')`, [other]);
  // the same project may now own a chat in a different workspace …
  await q(`INSERT INTO chat_conversations (id, workspace_id, kind, project_id, name) VALUES (?, ?, 'channel', 'PRJ1', 'elsewhere')`,
    [uuidv4(), other]);
  // … but only one per workspace
  await assert.rejects(
    () => q(`INSERT INTO chat_conversations (id, workspace_id, kind, project_id, name) VALUES (?, ?, 'channel', 'PRJ1', 'dup')`,
      [uuidv4(), other]),
    (err) => err.code === 'ER_DUP_ENTRY');
  await assert.rejects(
    () => q(`INSERT INTO meetings (id, workspace_id, code, title, host_id, kind) VALUES (?, ?, ?, 'dup code', ?, 'scheduled')`,
      [uuidv4(), other, MEETING_CODES[0], USER_IDS[0]]),
    (err) => err.code === 'ER_DUP_ENTRY', 'a short code cannot be reused by another workspace');
  await q('DELETE FROM chat_conversations WHERE workspace_id = ?', [other]);
  await q('DELETE FROM connect_workspaces WHERE id = ?', [other]);
});

test('the backfill writes exactly one audit row', async () => {
  const rows = await q("SELECT action, outcome, target_id, detail FROM audit_log");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'workspace.legacy_backfill');
  assert.equal(rows[0].outcome, 'success');
  assert.equal(rows[0].target_id, LEGACY_WORKSPACE_ID);
});

test('re-running 003 and 004 is a no-op (data, keys, audit)', async () => {
  const beforeCounts = await counts();
  const beforeAudit = Number((await q('SELECT COUNT(*) n FROM audit_log'))[0].n);
  const beforePrin = Number((await q('SELECT COUNT(*) n FROM connect_principals'))[0].n);
  const beforeMembers = Number((await q('SELECT COUNT(*) n FROM workspace_memberships'))[0].n);
  const beforeWs = Number((await q('SELECT COUNT(*) n FROM connect_workspaces'))[0].n);

  await db.query(fs.readFileSync(path.join(SQL, 'migrations', '003_legacy_workspace_backfill.sql'), 'utf8'));
  await db.query(fs.readFileSync(path.join(SQL, 'migrations', '004_workspace_scoped_keys.sql'), 'utf8'));

  assert.deepEqual(await counts(), beforeCounts);
  assert.equal(Number((await q('SELECT COUNT(*) n FROM audit_log'))[0].n), beforeAudit, 'no duplicate audit row');
  assert.equal(Number((await q('SELECT COUNT(*) n FROM connect_principals'))[0].n), beforePrin);
  assert.equal(Number((await q('SELECT COUNT(*) n FROM workspace_memberships'))[0].n), beforeMembers);
  assert.equal(Number((await q('SELECT COUNT(*) n FROM connect_workspaces'))[0].n), beforeWs);
});

test('rollback is application-level: the migrated schema and data stay intact', async () => {
  // This phase deliberately has no destructive down-migration. The rollback
  // strategy is to run the previous application version, which ignores the new
  // tables and columns; nothing here may drop them or lose the backfill.
  for (const t of NEW_TABLES) {
    assert.ok(Number((await q(`SELECT COUNT(*) n FROM information_schema.tables
      WHERE table_schema = DATABASE() AND table_name = ?`, [t]))[0].n) === 1, `${t} must still exist`);
  }
  assert.equal(Number((await q('SELECT COUNT(*) n FROM workspace_memberships'))[0].n), USERS.length);
  assert.deepEqual(await ids('meetings'), [...MEETING_IDS].sort());
});
