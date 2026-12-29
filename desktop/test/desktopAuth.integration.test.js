const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDesktopAuth } = require('../src/desktopAuth');

function makeServer(state) {
  const server = http.createServer(async (req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      const json = body ? JSON.parse(body) : {};
      const url = req.url;
      res.setHeader('Content-Type', 'application/json');
      const send = (status, obj, extraHeaders = {}) => {
        res.statusCode = status;
        Object.entries(extraHeaders).forEach(([k, v]) => res.setHeader(k, v));
        res.end(JSON.stringify(obj));
      };
      try {
        if (url === '/api/connect/desktop/start' && req.method === 'POST') {
          const attemptId = 'att-' + Math.random().toString(36).slice(2);
          state.attempts.set(attemptId, {
            source: json.source,
            state: json.state,
            codeChallenge: json.codeChallenge,
            redirectUri: json.redirectUri,
            status: 'pending',
            userCode: 'CODE-1234',
            expiresAt: Date.now() + 600000,
            pkceFailures: 0,
            userCodeFailures: 0,
            recoveryUsedAt: null,
            sessionId: null,
            completedAt: null,
          });
          state.exchangeCount = 0;
          return send(200, { success: true, data: { attemptId, userCode: 'CODE-1234', expiresInSeconds: 600 } });
        }
        if (url === '/api/connect/desktop/verify-attempt' && req.method === 'POST') {
          const a = state.attempts.get(json.attemptId);
          if (!a || a.status !== 'pending' || a.source !== json.source || a.state !== json.state || Date.now() > a.expiresAt) {
            return send(400, { success: false, error: 'invalid_attempt' });
          }
          a.boundAt = Date.now();
          return send(200, { success: true, data: { valid: true, expiresInSeconds: 600 } });
        }
        if (url === '/api/connect/desktop/complete' && req.method === 'POST') {
          const a = state.attempts.get(json.attemptId);
          if (!a || a.status !== 'pending' || a.state !== json.state || json.userCode !== 'CODE-1234') {
            if (a) a.userCodeFailures++;
            if (a && a.userCodeFailures >= 5) a.status = 'failed';
            return send(400, { success: false, error: 'bad_complete' });
          }
          if (json.handoffToken !== 'handoff-ok') return send(401, { success: false, error: 'bad_handoff' });
          const code = 'code-' + Math.random().toString(36).slice(2);
          a.status = 'code_issued';
          a.approvedAt = Date.now();
          a.codeIssuedAt = Date.now();
          state.codes.set(code, { attemptId: json.attemptId, status: 'issued', hash: code });
          return send(200, { success: true, data: { code, expiresInSeconds: 90 } });
        }
        if (url === '/api/connect/desktop/exchange' && req.method === 'POST') {
          state.exchangeCount++;
          if (state.failExchangeOnce) { state.failExchangeOnce = false; return send(503, { success: false, error: 'unavailable' }); }
          const a = state.attempts.get(json.attemptId);
          const codeEntry = [...state.codes.entries()].find(([c, v]) => v.attemptId === json.attemptId)?.[1];
          const codeKey = [...state.codes.keys()].find((k) => state.codes.get(k).attemptId === json.attemptId);
          const crypto = require('crypto');
          const b64 = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
          const challenge = b64(crypto.createHash('sha256').update(String(json.codeVerifier || '')).digest());
          if (!a || a.status !== 'code_issued' || !codeKey || state.codes.get(codeKey).status !== 'issued' || json.code !== codeKey || json.state !== a.state || json.redirectUri !== a.redirectUri) {
            return send(400, { success: false, error: 'bad_exchange' });
          }
          if (challenge !== a.codeChallenge) {
            a.pkceFailures++;
            if (a.pkceFailures >= 5) { a.status = 'failed'; state.codes.get(codeKey).status = 'revoked'; }
            return send(400, { success: false, error: 'pkce_failed' });
          }
          state.codes.get(codeKey).status = 'used';
          a.status = 'completed';
          a.completedAt = Date.now();
          a.sessionId = 'sess-1';
          // set cookie
          return send(200, { success: true, data: { user: { id: 'user-1' }, workspaceId: 'ws-1', redirect: '/chatapp' } }, { 'Set-Cookie': 'connect_session=abc123; Path=/; HttpOnly' });
        }
        if (url === '/api/connect/desktop/status' && req.method === 'POST') {
          const a = state.attempts.get(json.attemptId);
          if (!a || a.state !== json.state) return send(400, { success: false, error: 'bad_status' });
          return send(200, { success: true, data: { status: a.status, expiresInSeconds: 600 } });
        }
        if (url === '/api/connect/desktop/recover' && req.method === 'POST') {
          const a = state.attempts.get(json.attemptId);
          const codeKey = [...state.codes.keys()].find((k) => state.codes.get(k).attemptId === json.attemptId);
          if (!a || a.status !== 'completed' || a.state !== json.state || json.code !== codeKey || a.recoveryUsedAt) {
            return send(400, { success: false, error: a && a.recoveryUsedAt ? 'recovery_already_used' : 'bad_recover' });
          }
          if (Date.now() - a.completedAt > 300000) return send(400, { success: false, error: 'recovery_expired' });
          a.recoveryUsedAt = Date.now();
          return send(200, { success: true, data: { user: { id: 'user-1' }, workspaceId: 'ws-1', redirect: '/chatapp' } }, { 'Set-Cookie': 'connect_session=abc123; Path=/; HttpOnly' });
        }
        if (url === '/api/connect/desktop/cancel' && req.method === 'POST') {
          const a = state.attempts.get(json.attemptId);
          if (!a || a.state !== json.state) return send(400, { success: false, error: 'bad_cancel' });
          if (a.status === 'pending' || a.status === 'code_issued') a.status = 'cancelled';
          return send(200, { success: true });
        }
        if (url === '/api/auth/me' && req.method === 'GET') {
          return send(200, { success: true, data: { id: 'user-1', workspaceId: 'ws-1' } });
        }
        return send(404, { success: false, error: 'not_found' });
      } catch (e) {
        return send(500, { success: false, error: e.message });
      }
    });
  });
  return server;
}

function makeCtx(serverUrl, tmpDir) {
  const cookieJar = [];
  const ses = {
    fetch: async (url, init = {}) => {
      const headers = new Headers(init.headers || {});
      if (cookieJar.length) headers.set('cookie', cookieJar.map((c) => `${c.name}=${c.value}`).join('; '));
      const res = await fetch(url, { ...init, headers });
      const setCookies = (typeof res.headers.getSetCookie === 'function') ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
      for (const sc of setCookies) {
        const m = sc.match(/^([^=]+)=([^;]*)/);
        if (m) {
          const existing = cookieJar.find((c) => c.name === m[1]);
          if (existing) existing.value = m[2];
          else cookieJar.push({ name: m[1], value: m[2] });
        }
      }
      return res;
    },
    cookies: {
      get: async () => cookieJar.slice(),
    },
  };
  const windows = [];
  const win = {
    isDestroyed: () => false,
    webContents: { send: () => {} },
    loadURL: (u) => { windows.push(u); },
    show: () => {},
    focus: () => {},
  };
  const ctx = {
    app: { getPath: () => tmpDir },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from('enc:' + s, 'utf8'),
      decryptString: (b) => Buffer.from(b).toString('utf8').replace(/^enc:/, ''),
    },
    session: { fromPartition: () => ses },
    shell: { openExternal: (u) => { ctx.opened = u; } },
    log: () => {},
    APP_URL: serverUrl,
    HRMS_URL: serverUrl,
    CRM_URL: serverUrl,
    getUserWindow: () => win,
    notifyRenderer: (m) => { ctx.notified = m; },
    opened: null,
    notified: null,
    windows,
  };
  return ctx;
}

(async () => {
  const state = { attempts: new Map(), codes: new Map(), exchangeCount: 0, failExchangeOnce: false };
  const server = makeServer(state);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const serverUrl = `http://127.0.0.1:${port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-auth-'));
  const ctx = makeCtx(serverUrl, tmpDir);
  const da = createDesktopAuth(ctx);
  da.init();

  // 1. start
  const startRes = await da.start('HRMS');
  assert.ok(startRes.ok, 'start failed');
  assert.ok(ctx.opened && ctx.opened.includes('#desktop_auth='), 'browser not opened');
  const pending = da.getPending();
  assert.ok(pending && pending.state, 'no pending');

  // simulate source completing approval
  const completeRes = await fetch(serverUrl + '/api/connect/desktop/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attemptId: pending.attemptId, state: pending.state, userCode: 'CODE-1234', handoffToken: 'handoff-ok' }),
  }).then((r) => r.json());
  assert.ok(completeRes.success, 'complete failed');
  const code = completeRes.data.code;

  // 2. success callback
  const cbUrl = `allatone-connect://auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(pending.state)}`;
  const cbRes = await da.handleCallback(cbUrl);
  assert.ok(cbRes.ok, 'callback failed: ' + cbRes.error);
  assert.strictEqual(da.getPending(), null, 'pending not cleared');
  assert.ok(ctx.windows.includes(serverUrl + '/chatapp'), 'not navigated');

  // 3. duplicate callback
  const dupRes = await da.handleCallback(cbUrl);
  assert.ok(!dupRes.ok, 'duplicate callback should fail');

  // 4. restart pending recovery
  const start2 = await da.start('CRM');
  assert.ok(start2.ok);
  const pending2 = da.getPending();
  // simulate another instance loading pending
  const ctx2 = makeCtx(serverUrl, tmpDir);
  const da2 = createDesktopAuth(ctx2);
  da2.init();
  assert.ok(da2.getPending() && da2.getPending().attemptId === pending2.attemptId, 'restart did not load pending');

  // cancel
  await da2.cancelCurrent();
  assert.strictEqual(da2.getPending(), null, 'cancel did not clear');

  // 5. expired pending
  const start3 = await da.start('HRMS');
  assert.ok(start3.ok);
  const p3 = da.getPending();
  p3.expiresAt = new Date(Date.now() - 1000).toISOString();
  const expCb = `allatone-connect://auth/callback?code=whatever&state=${encodeURIComponent(p3.state)}`;
  const expRes = await da.handleCallback(expCb);
  assert.ok(!expRes.ok, 'expired pending should fail');

  // 6. network interruption recovery
  state.failExchangeOnce = true;
  const start4 = await da.start('HRMS');
  assert.ok(start4.ok);
  const p4 = da.getPending();
  // complete
  const c4 = await fetch(serverUrl + '/api/connect/desktop/complete', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attemptId: p4.attemptId, state: p4.state, userCode: 'CODE-1234', handoffToken: 'handoff-ok' }),
  }).then((r) => r.json());
  assert.ok(c4.success);
  const cb4 = `allatone-connect://auth/callback?code=${encodeURIComponent(c4.data.code)}&state=${encodeURIComponent(p4.state)}`;
  const r4 = await da.handleCallback(cb4);
  assert.ok(r4.ok, 'recovery failed: ' + r4.error);

  // 7. wrong state
  const start5 = await da.start('HRMS');
  assert.ok(start5.ok);
  const p5 = da.getPending();
  const wrongStateCb = `allatone-connect://auth/callback?code=abc&state=wrong`;
  const wsRes = await da.handleCallback(wrongStateCb);
  assert.ok(!wsRes.ok, 'wrong state should fail');

  // 8. cancelled attempt callback
  const start6 = await da.start('HRMS');
  assert.ok(start6.ok);
  const p6 = da.getPending();
  const cancelCb = `allatone-connect://auth/callback?error=access_denied&error_description=Cancelled&state=${encodeURIComponent(p6.state)}`;
  const cancelRes = await da.handleCallback(cancelCb);
  assert.ok(!cancelRes.ok, 'cancelled callback should fail');
  assert.strictEqual(da.getPending(), null, 'pending should clear on cancel');

  await new Promise((resolve) => server.close(resolve));
  console.log('desktopAuth integration tests: PASS');
})().catch((e) => {
  console.error('FAIL:', e);
  process.exit(1);
});
