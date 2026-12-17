// Phase 2.16 — Legacy password-forwarding authentication is retired.
//
// Connect standalone accounts authenticate against Connect's own password hash.
// HRMS-linked accounts authenticate only via the approved JWT handoff from HRMS;
// Connect's /api/auth/login no longer forwards passwords to HRMS and never
// creates a session for an HRMS-linked identity from a password.
process.env.HRMS_API_URL = 'http://127.0.0.1:9'; // any directory sync fails fast

const test = require('node:test');
const assert = require('node:assert/strict');
const { v4: uuidv4 } = require('uuid');
const h = require('./helpers');

const login = (email, password) => h.request(h.app).post('/api/auth/login').send({ email, password });
const cookieOf = (res, name) => {
  const line = (res.headers['set-cookie'] || []).find((c) => c.startsWith(`${name}=`));
  return line ? line.split(';')[0] : null;
};

test.before(async () => {
  await h.ensureSchema();
  await h.truncateAll();
});

test.after(async () => {
  await h.close();
});

test('a correct Connect password signs in and creates a Connect-owned hashed session', async () => {
  const p = await h.makePrincipal({ email: h.unique('connect-login') });
  const res = await login(p.email, p.plainPassword);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(cookieOf(res, 'access_token'));
  const refresh = cookieOf(res, 'refresh_token');
  assert.ok(refresh);

  const raw = decodeURIComponent(refresh.split('=')[1]);
  const [rows] = await h.pool.query('SELECT refresh_token_hash, principal_id FROM auth_sessions WHERE principal_id = ?', [p.id]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].refresh_token_hash.length, 64);
  assert.notEqual(rows[0].refresh_token_hash, raw, 'the raw refresh token is never stored');
});

test('a wrong Connect password fails as 401 and never authenticates', async () => {
  const p = await h.makePrincipal({ email: h.unique('wrong-pass') });
  const res = await login(p.email, 'DefinitelyWrong123');
  assert.equal(res.status, 401, JSON.stringify(res.body));
  assert.equal(res.body.code, 'BAD_CREDENTIALS');
  const [rows] = await h.pool.query('SELECT COUNT(*) n FROM auth_sessions WHERE principal_id = ?', [p.id]);
  assert.equal(Number(rows[0].n), 0, 'no session is issued');
});

test('a suspended Connect account cannot sign in even with the right password', async () => {
  const p = await h.makePrincipal({ email: h.unique('suspended') });
  await h.identity.setStatus(p.id, 'suspended');
  const res = await login(p.email, p.plainPassword);
  assert.equal(res.status, 403, JSON.stringify(res.body));
  assert.equal(res.body.code, 'ACCOUNT_INACTIVE');
});

test('signing in with no active membership grants no workspace and no workspace data', async () => {
  const p = await h.makePrincipal({ email: h.unique('no-membership') });
  const res = await login(p.email, p.plainPassword);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.user.workspace, null);
  assert.deepEqual(res.body.data.user.workspaces, []);
  assert.equal(res.body.data.user.needsWorkspaceSelection, false);

  const access = cookieOf(res, 'access_token');
  const meet = await h.request(h.app).get('/api/meet').set('Cookie', access);
  assert.equal(meet.status, 403, JSON.stringify(meet.body));
  assert.equal(meet.body.code, 'WORKSPACE_REQUIRED');
});

test('an HRMS-linked identity cannot be authenticated by password', async () => {
  const id = uuidv4();
  const email = h.unique('hrms-linked');
  await h.pool.query(
    `INSERT INTO connect_principals (id, email, display_name, status, is_independent, password_hash) VALUES (?, ?, 'HRMS', 'active', 0, NULL)`,
    [id, email]);
  const res = await login(email, 'AnyPassword123');
  assert.equal(res.status, 401, JSON.stringify(res.body));
  assert.equal(res.body.code, 'USE_HRMS_HANDOFF');
  assert.equal(cookieOf(res, 'access_token'), null, 'no session cookie is issued');

  const [rows] = await h.pool.query('SELECT COUNT(*) n FROM auth_sessions WHERE principal_id = ?', [id]);
  assert.equal(Number(rows[0].n), 0, 'no session is created');
});

test('a matching email never merges two accounts or borrows another one', async () => {
  const independent = await h.makePrincipal({ email: h.unique('same-mail') });
  const res = await login(independent.email, 'WrongPassword123');
  assert.equal(res.status, 401, JSON.stringify(res.body));
  assert.equal(res.body.data, undefined);
});
