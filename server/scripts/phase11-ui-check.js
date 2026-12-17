// Phase 1.1 — Workstream C: real-browser verification of workspace UX.
//
//   node scripts/phase11-ui-check.js
//
// Seeds a throwaway database, starts the real API (port 3200) and the real Vite
// dev server (port 5190), launches headless Chrome through the DevTools protocol
// (no browser framework is installed and none is added), and drives the actual
// sign-in → workspace picker → chat header switcher → reload → revocation flows.
// Screenshots are written to %TEMP%/phase11-ui.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');

const ROOT = path.join(__dirname, '..');
const CLIENT = path.join(ROOT, '..', 'client');
const DB = { host: '127.0.0.1', port: Number(process.env.TEST_DB_PORT || 3307), user: 'root', password: process.env.TEST_DB_PASSWORD || 'phase1', database: 'allatone_connect_ui' };
const API_PORT = 3200;
const UI_PORT = 5190;
const CDP_PORT = 9333;
const OUT = path.join(os.tmpdir(), 'phase11-ui');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const SECRETS = {
  JWT_ACCESS_SECRET: 'ui-access-secret-0123456789',
  JWT_REFRESH_SECRET: 'ui-refresh-secret-0123456789',
  CONNECT_SHARED_SECRET: 'ui-connect-secret',
};
const PASSWORD = 'CorrectHorse123';
const IDS = {
  single: 'a1000000-0000-4000-8000-000000000001',
  multi: 'a1000000-0000-4000-8000-000000000002',
  multi2: 'a1000000-0000-4000-8000-000000000003',
  wsAcme: 'b1000000-0000-4000-8000-000000000001',
  wsAlpha: 'b1000000-0000-4000-8000-000000000002',
  wsBeta: 'b1000000-0000-4000-8000-000000000003',
};

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── database ──
async function seed() {
  const admin = await mysql.createConnection({ host: DB.host, port: DB.port, user: DB.user, password: DB.password, multipleStatements: true, charset: 'utf8mb4' });
  await admin.query(`DROP DATABASE IF EXISTS \`${DB.database}\``);
  await admin.query(`CREATE DATABASE \`${DB.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await admin.end();

  const db = await mysql.createConnection({ ...DB, multipleStatements: true, charset: 'utf8mb4' });
  await db.query(fs.readFileSync(path.join(ROOT, 'sql', 'schema.sql'), 'utf8'));
  const dir = path.join(ROOT, 'sql', 'migrations');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    await db.query(fs.readFileSync(path.join(dir, f), 'utf8'));
    await db.query('INSERT INTO schema_migrations (name) VALUES (?)', [f]);
  }

  const hash = await bcrypt.hash(PASSWORD, 10);
  await db.query(`INSERT INTO connect_workspaces (id, name, status) VALUES (?, 'Acme (single)', 'active')`, [IDS.wsAcme]);
  await db.query(`INSERT INTO connect_workspaces (id, name, status) VALUES (?, 'Alpha Workspace', 'active')`, [IDS.wsAlpha]);
  await db.query(`INSERT INTO connect_workspaces (id, name, status) VALUES (?, 'Beta Workspace', 'active')`, [IDS.wsBeta]);
  for (const [id, email, name] of [[IDS.single, 'single@ui.test', 'Single User'], [IDS.multi, 'multi@ui.test', 'Multi User'], [IDS.multi2, 'multi2@ui.test', 'Second Multi User']]) {
    await db.query(`INSERT INTO connect_principals (id, email, display_name, status, is_independent, password_hash, password_set_at)
                    VALUES (?, ?, ?, 'active', 1, ?, NOW())`, [id, email, name, hash]);
  }
  await db.query(`INSERT INTO workspace_memberships (id, workspace_id, principal_id, role, status, activated_at) VALUES (?, ?, ?, 'MEMBER', 'active', NOW())`,
    [uuidv4(), IDS.wsAcme, IDS.single]);
  await db.query(`INSERT INTO workspace_memberships (id, workspace_id, principal_id, role, status, activated_at) VALUES (?, ?, ?, 'WORKSPACE_ADMIN', 'active', NOW())`,
    [uuidv4(), IDS.wsAlpha, IDS.multi]);
  await db.query(`INSERT INTO workspace_memberships (id, workspace_id, principal_id, role, status, activated_at) VALUES (?, ?, ?, 'MEMBER', 'active', NOW())`,
    [uuidv4(), IDS.wsBeta, IDS.multi]);
  for (const ws of [IDS.wsAlpha, IDS.wsBeta]) {
    await db.query(`INSERT INTO workspace_memberships (id, workspace_id, principal_id, role, status, activated_at) VALUES (?, ?, ?, 'MEMBER', 'active', NOW())`,
      [uuidv4(), ws, IDS.multi2]);
  }

  const chats = [
    ['c1000000-0000-4000-8000-000000000001', IDS.wsAcme, 'Acme General', 'acme-general', IDS.single],
    ['c1000000-0000-4000-8000-000000000002', IDS.wsAlpha, 'Alpha Announcements', 'alpha-announcements', IDS.multi],
    ['c1000000-0000-4000-8000-000000000003', IDS.wsBeta, 'Beta Announcements', 'beta-announcements', IDS.multi],
  ];
  for (const [id, ws, name, key, principal] of chats) {
    await db.query(`INSERT INTO chat_conversations (id, workspace_id, kind, name, direct_key, created_by) VALUES (?, ?, 'group', ?, ?, ?)`,
      [id, ws, name, null, principal]);
    await db.query(`INSERT INTO chat_members (conversation_id, user_id, role) VALUES (?, ?, 'owner')`, [id, principal]);
  }
  await db.end();
}

// ── child processes ──
const children = [];
function start(cmd, args, cwd, env) {
  const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => { if (process.env.UI_DEBUG) process.stdout.write(d); });
  p.stderr.on('data', (d) => { if (process.env.UI_DEBUG) process.stderr.write(d); });
  children.push(p);
  return p;
}
const stopAll = () => { for (const c of children) { try { c.kill(); } catch { /* gone */ } } };

function get(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve(0));
    req.setTimeout(2000, () => { req.destroy(); resolve(0); });
  });
}
async function waitHttp(url, ms = 45000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if ((await get(url)) === 200) return true; await sleep(400); }
  return false;
}

// ── CDP ──
class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.session = null; this.listeners = new Set(); }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const c = new Cdp(ws);
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && c.pending.has(msg.id)) {
        const { res, rej } = c.pending.get(msg.id);
        c.pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      } else if (msg.method) for (const l of c.listeners) l(msg);
    };
    return c;
  }
  send(method, params = {}, sessionId = this.session) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  waitEvent(method, sessionId, ms = 15000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { off(); reject(new Error(`timeout ${method}`)); }, ms);
      const off = this.on((msg) => {
        if (msg.method === method && (!sessionId || msg.sessionId === sessionId)) {
          clearTimeout(t); off(); resolve(msg.params);
        }
      });
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, this.session);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'evaluate failed');
    return r.result.value;
  }
  async goto(url) {
    const loaded = this.waitEvent('Page.loadEventFired', this.session);
    await this.send('Page.navigate', { url }, this.session);
    await loaded.catch(() => {});
    await sleep(600);
  }
  async waitFor(expression, ms = 15000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await this.eval(expression).catch(() => false)) return true;
      await sleep(250);
    }
    return false;
  }
  async shot(name) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' }, this.session);
    fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(data, 'base64'));
  }
}

const fill = (id, value) => `(() => {
  const el = document.getElementById(${JSON.stringify(id)});
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`;
const clickText = (text) => `(() => {
  const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').trim().includes(${JSON.stringify(text)}));
  if (!b) return false; b.click(); return true;
})()`;
const changeSelect = (value) => `(() => {
  const s = document.querySelector('select[aria-label="Workspace"]');
  if (!s) return false;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
  setter.call(s, ${JSON.stringify(value)});
  s.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`;

async function login(cdp, email) {
  await cdp.goto(`http://localhost:${UI_PORT}/login`);
  await cdp.waitFor(`!!document.getElementById('login-email')`);
  await cdp.eval(fill('login-email', email));
  await cdp.eval(fill('login-password', PASSWORD));
  await sleep(100);
  await cdp.eval(`document.querySelector('form button[type="submit"]').click()`);
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  console.log('Seeding', DB.database, '…');
  await seed();

  if (await get(`http://127.0.0.1:${API_PORT}/api/health`)) throw new Error(`port ${API_PORT} is already in use — stop the other API first`);
  if (await get(`http://localhost:${UI_PORT}/login`)) throw new Error(`port ${UI_PORT} is already in use — stop the other Vite first`);

  start(process.execPath, ['src/app.js'], ROOT, {
    ...SECRETS, DB_HOST: DB.host, DB_PORT: String(DB.port), DB_USER: DB.user, DB_PASSWORD: DB.password, DB_NAME: DB.database,
    PORT: String(API_PORT), NODE_ENV: 'development', CLIENT_URL: `http://localhost:${UI_PORT}`,
    JOBS: 'off', HRMS_API_URL: 'http://127.0.0.1:9',
    LIVEKIT_URL: 'wss://livekit.invalid', LIVEKIT_API_KEY: 'ui-key', LIVEKIT_API_SECRET: 'ui-secret-012345678901234567890123',
  });
  if (!(await waitHttp(`http://127.0.0.1:${API_PORT}/api/health`))) throw new Error('API did not start');

  const vite = spawn(process.execPath, [path.join(CLIENT, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(UI_PORT), '--strictPort'], {
    cwd: CLIENT, stdio: ['ignore', 'pipe', 'pipe'], env: process.env,
  });
  children.push(vite);
  vite.stderr.on('data', (d) => { if (process.env.UI_DEBUG) process.stderr.write(d); });
  if (!(await waitHttp(`http://localhost:${UI_PORT}/login`))) throw new Error('Vite did not start');

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'phase11-chrome-'));
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1440,900', 'about:blank'], { stdio: 'ignore' });
  children.push(chrome);

  let version = null;
  for (let i = 0; i < 60 && !version; i += 1) {
    version = await new Promise((resolve) => {
      http.get(`http://127.0.0.1:${CDP_PORT}/json/version`, (res) => {
        let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
      }).on('error', () => resolve(null));
    });
    if (!version) await sleep(300);
  }
  if (!version) throw new Error('Chrome DevTools did not come up');

  const cdp = await Cdp.connect(version.webSocketDebuggerUrl);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  cdp.session = sessionId;
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Network.enable', {}, sessionId);
  const netLog = path.join(os.tmpdir(), 'phase11-ui-net.log');
  fs.writeFileSync(netLog, '');
  cdp.on((msg) => {
    if (msg.method === 'Network.requestWillBeSent' && /\/api\/auth/.test(msg.params.request.url)) {
      fs.appendFileSync(netLog, `>> ${msg.params.request.method} ${msg.params.request.url}\n`);
    }
    if (msg.method === 'Network.responseReceived' && /\/api\/auth/.test(msg.params.response.url)) {
      const line = `<< ${msg.params.response.status} ${msg.params.response.url} set-cookie=${JSON.stringify(msg.params.response.headers['set-cookie'] || null)}`;
      fs.appendFileSync(netLog, `${line}\n`);
      if (/\/auth\/me/.test(msg.params.response.url) && msg.params.response.status === 200) {
        cdp.send('Network.getResponseBody', { requestId: msg.params.requestId }, msg.sessionId).then(({ body }) => {
          try {
            const u = JSON.parse(body).data.user;
            fs.appendFileSync(netLog, `   body: id=${u.id.slice(0, 8)} ws=${u.workspace && u.workspace.name} needs=${u.needsWorkspaceSelection} n=${u.workspaces.length}\n`);
          } catch { /* not json */ }
        }).catch(() => {});
      }
    }
  });

  try {
    // ── C1: one workspace ──
    await login(cdp, 'single@ui.test');
    const singleOk = await cdp.waitFor(`location.pathname === '/chatapp'`, 20000);
    check('C1 single workspace: sign-in lands in the app without a picker', singleOk, await cdp.eval('location.pathname'));
    await cdp.waitFor(`document.body.innerText.includes('Acme General')`, 10000);
    const singleBody = await cdp.eval('document.body.innerText');
    check('C1 single workspace: its chat data is shown', singleBody.includes('Acme General'));
    check('C1 single workspace: no switcher for a single membership', await cdp.eval(`!document.querySelector('select[aria-label="Workspace"]')`));
    const meSingle = await cdp.eval(`fetch('/api/auth/me').then(r=>r.json()).then(j=>j.data.user.workspace&&j.data.user.workspace.name)`);
    check('C1 single workspace: the API context is that workspace', meSingle === 'Acme (single)', String(meSingle));
    await cdp.shot('01-single-workspace');

    await cdp.goto(`http://localhost:${UI_PORT}/chatapp`);
    await cdp.waitFor(`document.body.innerText.includes('Acme General')`, 10000);
    const meReload = await cdp.eval(`fetch('/api/auth/me').then(r=>r.json()).then(j=>j.data.user.workspace&&j.data.user.workspace.name)`);
    check('C1 single workspace: a refresh keeps the workspace', meReload === 'Acme (single)', String(meReload));

    // ── C2: several workspaces ──
    await cdp.eval(`fetch('/api/auth/logout', { method: 'POST' }).then(() => true)`);
    await login(cdp, 'multi@ui.test');
    const pickerOk = await cdp.waitFor(`document.body.innerText.includes('Choose a workspace')`, 20000);
    check('C2 multiple workspaces: the picker is required', pickerOk);
    const auto = await cdp.eval(`fetch('/api/auth/me').then(r=>r.json()).then(j=>j.data.user.workspace)`);
    check('C2 multiple workspaces: nothing is auto-selected', auto === null, JSON.stringify(auto));
    await cdp.shot('02-workspace-picker');


    check('C2 multiple workspaces: both are offered', await cdp.eval(`document.body.innerText.includes('Alpha Workspace') && document.body.innerText.includes('Beta Workspace')`));
    check('C2 multiple workspaces: the picker is still on screen (not bypassed)', await cdp.eval(`location.pathname === '/login' && document.body.innerText.includes('Choose a workspace')`));
    check('C2 multiple workspaces: the workspace button is clickable', await cdp.eval(clickText('Alpha Workspace')));
    const alphaOk = await cdp.waitFor(`location.pathname === '/chatapp' && document.body.innerText.includes('Alpha Announcements')`, 20000);
    check('C2 choose A: A’s data is displayed', alphaOk,
      alphaOk ? '' : `${await cdp.eval('location.pathname')} :: ${String(await cdp.eval(`(async () => {
        const me = await fetch('/api/auth/me').then(r => r.json().then(j => ({ status: r.status, ws: j.data && j.data.user && j.data.user.workspace })));
        const cs = await fetch('/api/chat/conversations').then(r => r.json().then(j => ({ status: r.status, code: j.code, message: j.message })));
        return JSON.stringify({ me, cs });
      })()`))}`);
    
    const alphaSwitcher = await cdp.eval(`(() => { const s = document.querySelector('select[aria-label="Workspace"]'); return s && s.value; })()`);
    check('C2 choose A: the switcher reflects A', alphaSwitcher === IDS.wsAlpha, String(alphaSwitcher));
    await cdp.shot('03-alpha');

    // switch to B (the header select does a full reload)
    await cdp.eval(changeSelect(IDS.wsBeta));
    const betaOk = await cdp.waitFor(`document.body.innerText.includes('Beta Announcements') && location.pathname === '/chatapp'`, 20000);
    const betaBody = await cdp.eval('document.body.innerText');
    check('C2 switch to B: B’s data is displayed', betaOk);
    check('C2 switch to B: A’s data is gone', !betaBody.includes('Alpha Announcements'));
    const betaSwitcher = await cdp.eval(`(() => { const s = document.querySelector('select[aria-label="Workspace"]'); return s && s.value; })()`);
    check('C2 switch to B: the switcher reflects B', betaSwitcher === IDS.wsBeta, String(betaSwitcher));
    await cdp.shot('04-beta');

    await cdp.send('Page.reload', {}, sessionId);
    await sleep(800);
    await cdp.waitFor(`document.body.innerText.includes('Beta Announcements')`, 15000);
    const meBeta = await cdp.eval(`fetch('/api/auth/me').then(r=>r.json()).then(j=>j.data.user.workspace&&j.data.user.workspace.id)`);
    check('C2 refresh keeps B selected', meBeta === IDS.wsBeta, String(meBeta));

    await cdp.eval(clickText('Meetings'));
    await sleep(1200);
    const meetingsBody = await cdp.eval('document.body.innerText');
    check('C2 navigating to Meetings does not leak A', !meetingsBody.includes('Alpha Announcements'));
    await cdp.eval(clickText('Chats'));
    await sleep(600);

    // ── C3: revoked membership ──
    const db = await mysql.createConnection(DB);
    await db.query(`UPDATE workspace_memberships SET status = 'revoked', revoked_at = NOW() WHERE workspace_id = ? AND principal_id = ?`, [IDS.wsBeta, IDS.multi]);
    await db.end();
    // this script revoked through SQL, bypassing the service that clears the 15 s
    // membership cache; wait it out so we test enforcement, not the cache
    await sleep(16000);
    const denied = await cdp.eval(`fetch('/api/chat/conversations').then(r => r.status)`);
    check('C3 revoked membership: the next protected request is denied at once', denied === 403, String(denied));
    await cdp.send('Page.reload', {}, sessionId);
    await sleep(1200);
    const afterRevoke = await cdp.eval('location.pathname');
    const afterText = await cdp.eval('document.body.innerText');
    check('C3 revoked membership: the client drops the stale workspace', afterRevoke === '/login' && !afterText.includes('Beta Announcements'), afterRevoke);
    await cdp.shot('05-after-revoke');

    // ── C4: responsive ──
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, sessionId);
    await cdp.goto(`http://localhost:${UI_PORT}/login`);
    await login(cdp, 'multi2@ui.test');
    await cdp.waitFor(`document.body.innerText.includes('Choose a workspace')`, 15000);
    await cdp.shot('06-mobile-picker');
    await cdp.eval(clickText('Alpha Workspace'));
    const mobileData = await cdp.waitFor(`location.pathname === '/chatapp'`, 20000);
    await sleep(500);
    const mobileMe = await cdp.eval(`fetch('/api/auth/me').then(r => r.json()).then(j => j.data.user.workspace && j.data.user.workspace.id)`);
    check('C4 mobile: the chosen workspace is the API context', mobileData && mobileMe === IDS.wsAlpha, String(mobileMe));
    const overflow = await cdp.eval(`document.documentElement.scrollWidth - window.innerWidth`);
    check('C4 mobile: no horizontal overflow', overflow <= 1, `overflow=${overflow}px`);
    const mobileSwitcher = await cdp.eval(`(() => { const s = document.querySelector('select[aria-label="Workspace"]'); return !!(s && s.offsetParent); })()`);
    check('C4 mobile: the workspace switcher is reachable', mobileSwitcher);
    await cdp.shot('07-mobile-alpha');
  } finally {
    stopAll();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} browser checks passed. Screenshots: ${OUT}`);
  if (failed.length) process.exitCode = 1;
})().catch((e) => { console.error('✖', e.stack || e.message || String(e)); stopAll(); process.exit(1); });
