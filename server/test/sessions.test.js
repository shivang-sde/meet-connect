// Phase 1 — Checkpoint 3: Connect-owned sessions.
// Refresh tokens are stored hashed, every refresh rotates, a replayed token ends
// the session, and the selected workspace is re-checked on every refresh.
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const { generateRefreshToken, verifyRefreshToken } = require('../src/utils/token');

let principal, ws, cookies;

const refreshWith = (token) => h.request(h.app).post('/api/auth/refresh').set('Cookie', `refresh_token=${token}`);

test.before(async () => {
  await h.ensureSchema();
  ws = await h.makeWorkspace('Session workspace');
  principal = await h.makePrincipal({ email: h.unique('sess'), displayName: 'Session Person' });
  await h.addMember(ws.id, principal.id);
  cookies = await h.cookiesFor(principal, ws.id);
});

test.after(async () => { await h.close(); });

test('a refresh token is never stored in the clear', async () => {
  const [[row]] = await h.pool.query('SELECT refresh_token_hash FROM auth_sessions WHERE id = ?', [cookies.sessionId]);
  assert.equal(row.refresh_token_hash.length, 64);
  assert.match(row.refresh_token_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(row.refresh_token_hash, cookies.refresh);
  // and the pre-workspace table no longer holds it either
  const [[legacy]] = await h.pool.query('SELECT COUNT(*) AS n FROM sessions WHERE id = ?', [cookies.sessionId]);
  assert.equal(Number(legacy.n), 0);
});

test('refreshing rotates the token and keeps the selected workspace', async () => {
  const res = await refreshWith(cookies.refresh);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const setCookie = String(res.headers['set-cookie']);
  const next = /refresh_token=([^;]+)/.exec(setCookie)[1];
  assert.notEqual(next, cookies.refresh);
  assert.equal(verifyRefreshToken(next).sessionId, cookies.sessionId);
  assert.equal(res.body.data.user.workspace.id, ws.id);
  cookies = { ...cookies, refresh: next, header: `access_token=${cookies.access}; refresh_token=${next}` };
});

test('replaying the previous refresh token ends the session', async () => {
  const used = cookies.refresh;
  const first = await refreshWith(used);
  assert.equal(first.status, 200);
  const next = /refresh_token=([^;]+)/.exec(String(first.headers['set-cookie']))[1];

  // an attacker replays the token that was already exchanged
  const replay = await refreshWith(used);
  assert.equal(replay.status, 401);
  assert.equal(replay.body.code, 'SESSION_REUSE');

  // and the real holder's fresh token is dead too — the session is gone
  const after = await refreshWith(next);
  assert.equal(after.status, 401);
  assert.equal(after.body.code, 'SESSION_REVOKED');

  const [[row]] = await h.pool.query('SELECT revoked_reason FROM auth_sessions WHERE id = ?', [cookies.sessionId]);
  assert.equal(row.revoked_reason, 'reuse_detected');
});

test('an unknown session, a revoked one and an expired one are all refused', async () => {
  const ghost = await h.makePrincipal({ email: h.unique('ghost') });
  const unknown = generateRefreshToken({ id: ghost.id }, '00000000-0000-4000-8000-00000000dead');
  const r1 = await refreshWith(unknown);
  assert.equal(r1.status, 401);
  assert.equal(r1.body.code, 'SESSION_INVALID');

  const p2 = await h.makePrincipal({ email: h.unique('rev') });
  const s2 = await h.sessions.issue({ principalId: p2.id });
  await h.sessions.revoke(s2.sessionId, 'logout');
  const r2 = await refreshWith(s2.refreshToken);
  assert.equal(r2.status, 401);
  assert.equal(r2.body.code, 'SESSION_REVOKED');

  const p3 = await h.makePrincipal({ email: h.unique('exp') });
  const s3 = await h.sessions.issue({ principalId: p3.id });
  await h.pool.query('UPDATE auth_sessions SET expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE id = ?', [s3.sessionId]);
  const r3 = await refreshWith(s3.refreshToken);
  assert.equal(r3.status, 401);
  assert.equal(r3.body.code, 'SESSION_EXPIRED');
});

test('a token signed for one principal cannot be used on another\'s session', async () => {
  const a = await h.makePrincipal({ email: h.unique('mis-a') });
  const b = await h.makePrincipal({ email: h.unique('mis-b') });
  const s = await h.sessions.issue({ principalId: a.id });

  const forged = generateRefreshToken({ id: b.id }, s.sessionId);
  const res = await refreshWith(forged);
  assert.equal(res.status, 401);
  assert.equal(res.body.code, 'SESSION_INVALID');
  const [[row]] = await h.pool.query('SELECT revoked_reason FROM auth_sessions WHERE id = ?', [s.sessionId]);
  assert.equal(row.revoked_reason, 'principal_mismatch');
});

test('a membership revoked since the last refresh does not survive it', async () => {
  const p = await h.makePrincipal({ email: h.unique('revoked') });
  await h.addMember(ws.id, p.id);
  const c = await h.cookiesFor(p, ws.id);

  // the access token works while the membership is there
  const before = await h.request(h.app).get('/api/chat/conversations').set('Cookie', c.header);
  assert.equal(before.status, 200);

  await h.pool.query('DELETE FROM workspace_memberships WHERE workspace_id = ? AND principal_id = ?', [ws.id, p.id]);
  const refreshed = await refreshWith(c.refresh);
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body.data.user.workspace, null);
});

test('logging out revokes the session and clears both cookies', async () => {
  const p = await h.makePrincipal({ email: h.unique('bye') });
  const c = await h.cookiesFor(p, null);
  const out = await h.request(h.app).post('/api/auth/logout').set('Cookie', c.header);
  assert.equal(out.status, 200);
  const jar = [].concat(out.headers['set-cookie']).join('; ');
  assert.match(jar, /access_token=;/);
  assert.match(jar, /refresh_token=;/);

  const [[row]] = await h.pool.query('SELECT revoked_reason FROM auth_sessions WHERE id = ?', [c.sessionId]);
  assert.equal(row.revoked_reason, 'logout');

  const after = await refreshWith(c.refresh);
  assert.equal(after.status, 401);
});

test('a session opened before this phase is moved over on its first refresh', async () => {
  const p = await h.makePrincipal({ email: h.unique('legacy') });
  const sessionId = require('uuid').v4();
  const raw = generateRefreshToken({ id: p.id }, sessionId);
  await h.pool.query(
    `INSERT INTO sessions (id, user_id, refresh_token, expires_at) VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL 7 DAY))`,
    [sessionId, p.id, raw]);

  const res = await refreshWith(raw);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const [[moved]] = await h.pool.query('SELECT refresh_token_hash FROM auth_sessions WHERE id = ?', [sessionId]);
  assert.ok(moved, 'the session now lives in auth_sessions');
  assert.equal(moved.refresh_token_hash.length, 64);
  const [[old]] = await h.pool.query('SELECT revoked_at FROM sessions WHERE id = ?', [sessionId]);
  assert.ok(old.revoked_at, 'the old row is revoked');
});

test('the access token cookie is httpOnly and not readable by scripts', async () => {
  const res = await h.request(h.app).post('/api/auth/refresh').set('Cookie', `refresh_token=${cookies.refresh}`);
  // cookies were already rotated/revoked above; a fresh login proves the flags
  const p = await h.makePrincipal({ email: h.unique('cookie') });
  const login = await h.request(h.app).post('/api/auth/login')
    .send({ email: p.email, password: p.plainPassword });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const jar = [].concat(login.headers['set-cookie']).join('; ');
  assert.match(jar, /HttpOnly/i);
  assert.match(jar, /SameSite=Strict/i);
  assert.ok(res.status === 200 || res.status === 401);
});
