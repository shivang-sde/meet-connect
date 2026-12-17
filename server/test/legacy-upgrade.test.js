// Phase 1.1 — Workstream B5: the APPLICATION on an upgraded legacy database.
//
// migration-populated.test.js proves the data survives. This file proves the
// running Connect server still works on that upgraded database: an old session
// rolls over into a Connect-owned hashed session, the person lands in the legacy
// workspace automatically, and their meetings, chats and reminder settings are
// still there. It also proves a legacy account cannot sign in through the
// (unavailable) HRMS contract instead of failing closed.
//
// Uses its own database: UPGRADE_DB_NAME.
process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'upgrade-access-secret-0123456789';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'upgrade-refresh-secret-0123456789';
process.env.CONNECT_SHARED_SECRET = process.env.CONNECT_SHARED_SECRET || 'upgrade-connect-secret';
// fail fast, and loudly, if anything tries to reach HRMS
process.env.HRMS_API_URL = 'http://127.0.0.1:9';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { v4: uuidv4 } = require('uuid');

const SQL = path.join(__dirname, '..', 'sql');
const NAME = process.env.UPGRADE_DB_NAME || 'allatone_connect_upgrade_test';
const ADMIN = {
  host: process.env.TEST_DB_HOST || '127.0.0.1',
  port: Number(process.env.TEST_DB_PORT || 3306),
  user: process.env.TEST_DB_USER || 'root',
  password: process.env.TEST_DB_PASSWORD ?? '',
  multipleStatements: true, charset: 'utf8mb4',
};

// the app's pool must point here before src/config/db is loaded
process.env.DB_HOST = ADMIN.host;
process.env.DB_PORT = String(ADMIN.port);
process.env.DB_USER = ADMIN.user;
process.env.DB_PASSWORD = ADMIN.password;
process.env.DB_NAME = NAME;

const OWNER = 'a0000000-0000-4000-8000-000000000001';
const MEMBER = 'a0000000-0000-4000-8000-000000000002';
const MEETING = 'b0000000-0000-4000-8000-000000000001';
const MEETING_CODE = 'old-meet-cod';
const CONVERSATION = 'c0000000-0000-4000-8000-000000000001';
const LEGACY_SESSION = 'd0000000-0000-4000-8000-000000000001';

let db;
const q = async (sql, params = []) => (await db.query(sql, params))[0];

async function seed() {
  for (const [id, email, role] of [[OWNER, 'owner@legacy.test', 'super_admin'], [MEMBER, 'member@legacy.test', 'employee']]) {
    await q(`INSERT INTO users (id, email, first_name, last_name, role, full_access, is_active, created_at)
             VALUES (?, ?, 'Old', 'Timer', ?, 0, 1, NOW())`, [id, email, role]);
  }
  await q(`INSERT INTO meetings (id, code, title, host_id, kind, status, starts_at, created_at)
           VALUES (?, ?, 'Legacy standup', ?, 'scheduled', 'scheduled', NOW(), NOW())`, [MEETING, MEETING_CODE, OWNER]);
  await q(`INSERT INTO chat_conversations (id, kind, name, created_by, created_at)
           VALUES (?, 'group', 'Legacy group', ?, NOW())`, [CONVERSATION, OWNER]);
  await q(`INSERT INTO chat_members (conversation_id, user_id, role) VALUES (?, ?, 'owner')`, [CONVERSATION, OWNER]);
  await q(`INSERT INTO chat_members (conversation_id, user_id, role) VALUES (?, ?, 'member')`, [CONVERSATION, MEMBER]);
  await q(`INSERT INTO chat_messages (conversation_id, sender_id, kind, body) VALUES (?, ?, 'text', 'message from before workspaces')`,
    [CONVERSATION, OWNER]);
  await q(`INSERT INTO meeting_settings (id, remind_min, remind_email, remind_notify, remind_host) VALUES (1, 9, 1, 0, 1)`);
  await q(`INSERT INTO notifications (id, user_id, type, title, message) VALUES (?, ?, 'chat', 'Old notice', 'hello')`, [uuidv4(), OWNER]);
  await q(`INSERT INTO sessions (id, user_id, refresh_token, expires_at, created_at)
           VALUES (?, ?, ?, NOW() + INTERVAL 1 DAY, NOW())`, [LEGACY_SESSION, OWNER, 'placeholder-replaced-below']);
}

const migrationFiles = fs.readdirSync(path.join(SQL, 'migrations')).filter((f) => f.endsWith('.sql')).sort();

test.before(async () => {
  const conn = await mysql.createConnection(ADMIN);
  await conn.query(`DROP DATABASE IF EXISTS \`${NAME}\``);
  await conn.query(`CREATE DATABASE \`${NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await conn.end();

  db = await mysql.createConnection({ ...ADMIN, database: NAME });
  await db.query(fs.readFileSync(path.join(SQL, 'schema.sql'), 'utf8'));
  await seed();
  // the real runner: apply each file once, recording it
  for (const f of migrationFiles) {
    await db.query(fs.readFileSync(path.join(SQL, 'migrations', f), 'utf8'));
    await db.query('INSERT INTO schema_migrations (name) VALUES (?)', [f]);
  }
});

test.after(async () => {
  const { pool } = require('../src/config/db');
  await pool.end().catch(() => {});
  if (db) await db.end();
});

let cookies = null;
let profile = null;

test('an old pre-workspace session rolls over into a Connect-owned hashed session', async () => {
  const { generateRefreshToken } = require('../src/utils/token');
  const raw = generateRefreshToken({ id: OWNER }, LEGACY_SESSION);
  await q('UPDATE sessions SET refresh_token = ? WHERE id = ?', [raw, LEGACY_SESSION]);

  const request = require('supertest');
  const app = require('../src/app');
  const res = await request(app).post('/api/auth/refresh').set('Cookie', `refresh_token=${raw}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  profile = res.body.data.user;

  const setCookie = res.headers['set-cookie'].join(';');
  const access = /access_token=([^;]+)/.exec(setCookie)?.[1];
  assert.ok(access, 'an access token cookie is issued');
  cookies = `access_token=${access}`;

  // the old raw-token row is revoked; the new session stores only a hash
  const [old] = await q('SELECT revoked_at FROM sessions WHERE id = ?', [LEGACY_SESSION]);
  assert.ok(old.revoked_at, 'the legacy session row is revoked');
  const [next] = await q('SELECT refresh_token_hash FROM auth_sessions WHERE id = ?', [LEGACY_SESSION]);
  assert.ok(next, 'the session moved into auth_sessions');
  assert.notEqual(next.refresh_token_hash, raw);
  assert.match(next.refresh_token_hash, /^[a-f0-9]{64}$/, 'only a SHA-256 hash is stored');
});

test('the person lands in the single legacy workspace automatically', () => {
  assert.ok(profile, 'refresh returned a profile');
  assert.equal(profile.workspace?.id, '00000000-0000-4000-8000-000000000001');
  assert.equal(profile.workspace?.role, 'MEMBER');
  assert.equal(profile.needsWorkspaceSelection, false);
  assert.equal(profile.workspaces.length, 1);
});

test('existing meetings, chats, settings and notifications still load', async () => {
  const request = require('supertest');
  const app = require('../src/app');

  const me = await request(app).get('/api/auth/me').set('Cookie', cookies);
  assert.equal(me.status, 200);
  assert.equal(me.body.data.user.id, OWNER);

  const meet = await request(app).get('/api/meet').set('Cookie', cookies);
  assert.equal(meet.status, 200, JSON.stringify(meet.body));
  assert.ok(JSON.stringify(meet.body).includes('Legacy standup'), 'the old meeting is listed');

  const chats = await request(app).get('/api/chat/conversations').set('Cookie', cookies);
  assert.equal(chats.status, 200, JSON.stringify(chats.body));
  assert.ok(JSON.stringify(chats.body).includes(CONVERSATION), 'the old conversation is listed');

  const settings = await request(app).get('/api/meet/settings').set('Cookie', cookies);
  assert.equal(settings.status, 200, JSON.stringify(settings.body));
  assert.equal(settings.body.data.remindMin, 9, 'the carried-over reminder default is the workspace default');

  const ws = await request(app).get('/api/workspaces').set('Cookie', cookies);
  assert.equal(ws.status, 200);
  assert.equal(ws.body.data.workspaces.length, 1);
});

test('legacy guest meeting info still resolves by short code', async () => {
  const request = require('supertest');
  const app = require('../src/app');
  const res = await request(app).get(`/api/meet/${MEETING_CODE}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(JSON.stringify(res.body).includes('Legacy standup'));
});

test('a legacy account cannot be signed in through the unavailable HRMS contract', async () => {
  const request = require('supertest');
  const app = require('../src/app');
  // no Connect password_hash exists on this account (the fixture never set one),
  // so the login path falls through to HRMS — which is not running here.
  const res = await request(app).post('/api/auth/login')
    .send({ email: 'owner@legacy.test', password: 'whatever123' });
  assert.equal(res.status, 401, JSON.stringify(res.body));
  assert.equal(res.body.code, 'USE_HRMS_HANDOFF');
});

test('no legacy password is copied into Connect and no identity is invented', async () => {
  const [u] = await q('SELECT password_hash FROM users WHERE id = ?', [OWNER]);
  assert.equal(u.password_hash, null);
  const [p] = await q('SELECT password_hash, is_independent FROM connect_principals WHERE id = ?', [OWNER]);
  assert.equal(p.password_hash, null);
  assert.equal(Number(p.is_independent), 0);
  assert.equal(Number((await q('SELECT COUNT(*) n FROM external_identities'))[0].n), 0);
});
