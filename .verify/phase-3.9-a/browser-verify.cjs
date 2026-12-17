// Phase 3.9-A browser regression (fresh, this session).
// Runs real Playwright journeys against the locally running apps.
// Writes screenshots to .verify/phase-3.9-a/screens and a JSON result line per check.
const path = require('path');
const fs = require('fs');
const { chromium } = require('C:/Users/Admin/shivang/crm/frontend/node_modules/playwright');

const OUT = __dirname;
const SHOTS = path.join(OUT, 'screens');
fs.mkdirSync(SHOTS, { recursive: true });

const HRMS = 'http://localhost:8090';
const CRM = 'http://localhost:3000';
const CONNECT = 'http://localhost:5190';
const CONNECT_API = 'http://localhost:3200';

const HRMS_EMAIL = 'admin@sellspark.in';
const HRMS_PASS = 'VerifyPass123!';
const CRM_EMAIL = 'verify-admin@crm.local';
const CRM_PASS = 'VerifyPass123!';
const CONNECT_ADMIN = 'verify-admin@local.test';
const CONNECT_MEMBER = 'verify-member@local.test';
const CONNECT_PASS = 'VerifyPass123!';

const results = [];
const identityEmails = { hrms: null, crm: null };
let shot = 0;
function record(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
async function screenshot(page, label) {
  shot += 1;
  const file = path.join(SHOTS, `${String(shot).padStart(2, '0')}-${label}.png`);
  await page.screenshot({ path: file, fullPage: false }).catch(() => {});
  return file;
}

const TOKEN_PATTERNS = /eyJ[A-Za-z0-9_-]{10,}|\btoken\b|access[_-]?token|refresh[_-]?token/i;

// Next.js/dev pages hydrate after the inputs exist, so fill, confirm, and retry.
async function fillStable(page, selector, value) {
  for (let i = 0; i < 6; i += 1) {
    await page.fill(selector, value);
    await page.waitForTimeout(400);
    if ((await page.inputValue(selector)) === value) return true;
  }
  return false;
}
async function signIn(page, emailSel, passSel, buttonSel, email, password) {
  await page.waitForSelector(emailSel, { timeout: 30000 });
  await page.waitForTimeout(1200);
  await fillStable(page, emailSel, email);
  await fillStable(page, passSel, password);
}

async function tokenSafety(page, label) {
  const url = page.url();
  record(`${label}: token not in URL`, !TOKEN_PATTERNS.test(url), url.replace(/\/\/[^/]+/, '//host'));
  const storage = await page.evaluate(() => {
    const dump = (s) => { const o = {}; for (let i = 0; i < s.length; i += 1) { const k = s.key(i); o[k] = s.getItem(k); } return o; };
    return { local: dump(window.localStorage), session: dump(window.sessionStorage) };
  });
  const flat = JSON.stringify(storage);
  record(`${label}: no auth token in localStorage/sessionStorage`, !TOKEN_PATTERNS.test(flat), `${Object.keys(storage.local).length} local / ${Object.keys(storage.session).length} session keys`);
  const cookies = await page.context().cookies();
  const suspicious = cookies.filter((c) => /token|jwt|auth|session/i.test(c.name));
  record(`${label}: auth cookies are httpOnly`, suspicious.every((c) => c.httpOnly) || suspicious.length === 0,
    suspicious.map((c) => `${c.name}:httpOnly=${c.httpOnly}`).join(',') || 'no auth-like cookies');
  return cookies;
}

async function meEmail(page) {
  const res = await page.request.get(`${CONNECT_API}/api/auth/me`);
  if (!res.ok()) return { ok: false, status: res.status(), email: null };
  const body = await res.json();
  const user = body.data || body.user || body;
  return { ok: true, status: res.status(), email: user.email || user.user?.email || null };
}

(async () => {
  const browser = await chromium.launch();

  // ---------- A. HRMS login -> Connect launch -> Connect workspace (desktop) ----------
  const hrmsCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const hrms = await hrmsCtx.newPage();
  try {
    await hrms.goto(`${HRMS}/new-login`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await signIn(hrms, '#email', '#password', '#loginBtn', HRMS_EMAIL, HRMS_PASS);
    await hrms.click('#loginBtn');
    await hrms.waitForURL((u) => !/new-login/.test(u.pathname), { timeout: 60000 });
    record('HRMS: login accepted', true, new URL(hrms.url()).pathname);
    await hrms.goto(`${HRMS}/org/connect-launch`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await hrms.waitForSelector('#launchConnectBtn', { timeout: 30000 });
    record('HRMS: Connect launch page shows launch button', true, '/org/connect-launch');
    await screenshot(hrms, 'hrms-connect-launch-desktop');
    const exchangeReq = hrms.waitForRequest((r) => r.url().includes('/api/connect/exchange-handoff'), { timeout: 60000 });
    await hrms.click('#launchConnectBtn');
    const exReq = await exchangeReq;
    const exBody = exReq.postDataJSON();
    record('HRMS: exchange body has only {token}', JSON.stringify(Object.keys(exBody || {})) === '["token"]', Object.keys(exBody || {}).join(','));
    record('HRMS: no Authorization header on exchange', !exReq.headers().authorization, 'authorization header absent');
    await hrms.waitForURL(/chatapp/, { timeout: 90000 });
    record('HRMS: reached authenticated Connect workspace', /chatapp/.test(hrms.url()), hrms.url().replace(/\/\/[^/]+/, '//host'));
    await hrms.waitForTimeout(2500);
    await screenshot(hrms, 'hrms-connect-workspace-desktop');
    await tokenSafety(hrms, 'HRMS->Connect');
    const hrmsMe = await meEmail(hrms);
    record('HRMS->Connect: /api/auth/me returns 200', hrmsMe.ok, `status=${hrmsMe.status} email=${hrmsMe.email}`);
    identityEmails.hrms = hrmsMe.email;
  } catch (err) {
    record('HRMS: journey completed', false, err.message.split('\n')[0]);
    await screenshot(hrms, 'hrms-journey-failure');
  }

  // ---------- B. CRM login -> status page -> Connect launch ----------
  const crmCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const crm = await crmCtx.newPage();
  try {
    await crm.goto(`${CRM}/sign-in`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await signIn(crm, '#email', '#password', 'form button[type="submit"]', CRM_EMAIL, CRM_PASS);
    await crm.click('form button[type="submit"]');
    await crm.waitForURL((u) => !/sign-in/.test(u.pathname), { timeout: 60000 });
    record('CRM: login accepted', true, new URL(crm.url()).pathname);

    await crm.goto(`${CRM}/settings/integrations/connect`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await crm.waitForTimeout(3500);
    const statusText = await crm.locator('body').innerText();
    record('CRM: Connect status page renders', /Connect/i.test(statusText), `${statusText.length} chars`);
    record('CRM: status page lists integration checks', /handoff|directory|identity/i.test(statusText), 'handoff/directory/identity text present');
    await screenshot(crm, 'crm-connect-status-desktop');

    const launch = crm.locator('button[title="Open Allatone Connect"]').first();
    record('CRM: launch button present', await launch.count() > 0, 'button[title="Open Allatone Connect"]');
    await launch.click();
    await crm.waitForURL(/chatapp/, { timeout: 90000 });
    record('CRM: reached authenticated Connect workspace', /chatapp/.test(crm.url()), crm.url().replace(/\/\/[^/]+/, '//host'));
    await crm.waitForTimeout(2500);
    await screenshot(crm, 'crm-connect-workspace-desktop');
    await tokenSafety(crm, 'CRM->Connect');
    const crmMe = await meEmail(crm);
    record('CRM->Connect: /api/auth/me returns 200', crmMe.ok, `status=${crmMe.status} email=${crmMe.email}`);
    identityEmails.crm = crmMe.email;

    // ---------- C. identity isolation ----------
    const a = identityEmails.hrms;
    const b = identityEmails.crm;
    record('Isolation: HRMS and CRM Connect identities differ', !!a && !!b && a !== b, `hrms=${a} crm=${b}`);
  } catch (err) {
    record('CRM: journey completed', false, err.message.split('\n')[0]);
    await screenshot(crm, 'crm-journey-failure');
  }

  // ---------- D. Connect standalone login ----------
  const soloCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const solo = await soloCtx.newPage();
  try {
    await solo.goto(`${CONNECT}/login`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await signIn(solo, '#login-email', '#login-password', 'form button[type="submit"]', CONNECT_ADMIN, CONNECT_PASS);
    await solo.click('form button[type="submit"]');
    await solo.waitForURL(/chatapp/, { timeout: 90000 });
    record('Connect: standalone login reaches workspace', /chatapp/.test(solo.url()), solo.url().replace(/\/\/[^/]+/, '//host'));
    await solo.waitForTimeout(2500);
    await screenshot(solo, 'connect-standalone-desktop');
    await tokenSafety(solo, 'Connect standalone');

    // ---------- E. Connect CRM admin page (platform admin) ----------
    await solo.goto(`${CONNECT}/admin/crm`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await solo.waitForTimeout(4000);
    const adminText = await solo.locator('body').innerText();
    record('Connect admin: /admin/crm opens for platform admin', !/not authorized|403|forbidden|access denied/i.test(adminText), `${adminText.length} chars`);
    record('Connect admin: shows CRM admin content', /CRM|tenant|source|sync|identit/i.test(adminText), 'CRM admin labels present');
    await screenshot(solo, 'connect-admin-crm-desktop');
  } catch (err) {
    record('Connect: standalone/admin journey completed', false, err.message.split('\n')[0]);
    await screenshot(solo, 'connect-solo-failure');
  }

  // ---------- F. denial for non-admin user ----------
  const denyCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const deny = await denyCtx.newPage();
  try {
    await deny.goto(`${CONNECT}/login`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await signIn(deny, '#login-email', '#login-password', 'form button[type="submit"]', CONNECT_MEMBER, CONNECT_PASS);
    await deny.click('form button[type="submit"]');
    await deny.waitForURL(/chatapp/, { timeout: 90000 });
    await deny.goto(`${CONNECT}/admin/crm`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await deny.waitForTimeout(4000);
    const denyText = await deny.locator('body').innerText();
    const apiRes = await deny.request.get(`${CONNECT_API}/api/admin/crm/sources`);
    const denied = apiRes.status() === 401 || apiRes.status() === 403 || /not authorized|forbidden|access denied|no access/i.test(denyText);
    record('Denial: non-admin cannot use Connect CRM admin', denied, `page="${denyText.slice(0, 60).replace(/\n/g, ' ')}" api=${apiRes.status()}`);
    await screenshot(deny, 'connect-admin-denied-desktop');
  } catch (err) {
    record('Denial: check completed', false, err.message.split('\n')[0]);
    await screenshot(deny, 'deny-failure');
  }

  // ---------- G. mobile layouts ----------
  const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mob = await mobileCtx.newPage();
  try {
    await mob.goto(`${CONNECT}/login`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await signIn(mob, '#login-email', '#login-password', 'form button[type="submit"]', CONNECT_ADMIN, CONNECT_PASS);
    await mob.click('form button[type="submit"]');
    await mob.waitForURL(/chatapp/, { timeout: 90000 });
    await mob.waitForTimeout(3000);
    const overflow = await mob.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    record('Mobile: Connect workspace fits 390px', overflow <= 8, `horizontal overflow=${overflow}px`);
    await screenshot(mob, 'connect-workspace-mobile');

    await mob.goto(`${CONNECT}/admin/crm`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await mob.waitForTimeout(3500);
    const adminOverflow = await mob.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    record('Mobile: Connect CRM admin fits 390px', adminOverflow <= 8, `horizontal overflow=${adminOverflow}px`);
    await screenshot(mob, 'connect-admin-crm-mobile');
  } catch (err) {
    record('Mobile: Connect journey completed', false, err.message.split('\n')[0]);
    await screenshot(mob, 'mobile-failure');
  }

  const mobileCrmCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mobCrm = await mobileCrmCtx.newPage();
  try {
    await mobCrm.goto(`${CRM}/sign-in`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await signIn(mobCrm, '#email', '#password', 'form button[type="submit"]', CRM_EMAIL, CRM_PASS);
    await mobCrm.click('form button[type="submit"]');
    await mobCrm.waitForURL((u) => !/sign-in/.test(u.pathname), { timeout: 60000 });
    await mobCrm.goto(`${CRM}/settings/integrations/connect`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await mobCrm.waitForTimeout(3500);
    const crmOverflow = await mobCrm.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    record('Mobile: CRM Connect status page fits 390px', crmOverflow <= 8, `horizontal overflow=${crmOverflow}px`);
    await screenshot(mobCrm, 'crm-connect-status-mobile');
  } catch (err) {
    record('Mobile: CRM status page check completed', false, err.message.split('\n')[0]);
    await screenshot(mobCrm, 'mobile-crm-failure');
  }

  await browser.close();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  fs.writeFileSync(path.join(OUT, 'playwright-results.json'), JSON.stringify({ results, passed, failed }, null, 2));
  console.log(`\nTOTAL ${results.length}  PASS ${passed}  FAIL ${failed}`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => { console.error('HARNESS ERROR', err); process.exit(2); });
