/* Phase 3.5-A browser verification (throwaway harness). */
const { chromium } = require('C:/Users/Admin/shivang/crm/frontend/node_modules/playwright');
const fs = require('fs');
const path = require('path');

const CRM = 'http://localhost:3000';
const CONNECT = 'http://localhost:5190';
const SHOTS = path.join(__dirname, 'screens');
fs.mkdirSync(SHOTS, { recursive: true });

const results = [];
const record = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' :: ' + detail : ''}`); };
const shot = async (page, name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });

async function signInCrm(page, email = 'verify-admin@crm.local', password = 'VerifyPass123!') {
  const entry = page.locator('header button[title="Open Allatone Connect"]');
  await page.goto(`${CRM}/sign-in`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForLoadState('networkidle').catch(() => {});
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.getByLabel('Email Address').fill(email);
    await page.getByLabel('Password').fill(password);
    await page.getByRole('button', { name: 'Sign In' }).click();
    try {
      await page.waitForURL((url) => !url.pathname.startsWith('/sign-in'), { timeout: 30000, waitUntil: 'commit' });
      break;
    } catch { await page.waitForTimeout(1500); }
  }
  await page.waitForTimeout(2500);
  if (await entry.count() === 0) {
    await page.goto(`${CRM}/dashboard`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  }
  await entry.waitFor({ timeout: 60000 });
}

async function signInConnect(page, email, password = 'VerifyPass123!') {
  await page.goto(`${CONNECT}/login`, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 30000 });
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const consoleErrors = [];

  // ---------- 1. CRM: sign in, header entry point, real handoff ----------
  const crmCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const crmPage = await crmCtx.newPage();
  crmPage.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`[crm] ${m.text()}`); });
  crmPage.on('pageerror', (e) => consoleErrors.push(`[crm pageerror] ${e.message}`));

  await signInCrm(crmPage);
  record('CRM shell renders with an authenticated session', /dashboard/i.test(crmPage.url()), crmPage.url());

  const launchBtn = crmPage.locator('header button[title="Open Allatone Connect"]');
  await crmPage.waitForFunction(() => {
    const b = document.querySelector('header button[title="Open Allatone Connect"]');
    return !!b && !b.disabled;
  }, { timeout: 30000 }).catch(() => {});
  record('CRM header shows the Connect entry point', await launchBtn.count() === 1 && await launchBtn.isEnabled());

  await crmPage.goto(`${CRM}/settings/integrations/connect`, { waitUntil: 'commit', timeout: 90000 });
  await crmPage.getByRole('heading', { name: 'Allatone Connect' }).waitFor({ timeout: 60000 });
  await crmPage.getByText('Integration capabilities', { exact: true }).waitFor({ timeout: 30000 });
  await crmPage.getByText('Not implemented', { exact: true }).first().waitFor({ timeout: 30000 });
  await crmPage.getByText('Pending decision', { exact: true }).first().waitFor({ timeout: 20000 });
  const capRows = await crmPage.getByText('Integration capabilities', { exact: true }).count();
  const pendingBadges = await crmPage.getByText('Pending decision', { exact: true }).count();
  const bodyText = await crmPage.locator('body').innerText();
  record('CRM integration status page renders', capRows === 1, `pending-decision badges=${pendingBadges}`);
  record('CRM page shows unbuilt items as not implemented', /Not implemented/i.test(bodyText));
  record('CRM page shows pending policy decisions', pendingBadges >= 3, `count=${pendingBadges}`);
  await shot(crmPage, 'crm-connect-settings-desktop');

  // mobile viewport on the CRM page
  await crmPage.setViewportSize({ width: 390, height: 844 });
  await crmPage.waitForTimeout(500);
  const crmOverflow = await crmPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const mobileBtnVisible = await launchBtn.isVisible();
  record('CRM status page has no horizontal overflow at 390px', crmOverflow <= 1, `overflow=${crmOverflow}px`);
  record('CRM header Connect button visible on mobile viewport', mobileBtnVisible);
  await shot(crmPage, 'crm-connect-settings-mobile');
  await crmPage.setViewportSize({ width: 1440, height: 900 });

  // handoff: navigate through the header button
  const exchangeRequests = [];
  const authHeaders = [];
  const exchangeStatuses = [];
  crmPage.on('request', (req) => {
    if (req.url().includes('exchange-crm-handoff')) {
      exchangeRequests.push({ url: req.url(), body: req.postData(), method: req.method() });
      authHeaders.push(req.headers()['authorization'] || null);
    }
  });
  crmPage.on('response', (res) => {
    if (res.url().includes('exchange-crm-handoff')) exchangeStatuses.push(res.status());
  });
  await crmPage.goto(`${CRM}/dashboard`, { waitUntil: 'domcontentloaded' });
  await launchBtn.waitFor({ timeout: 30000 });
  await launchBtn.click();
  let handoffOk = false;
  let failureText = null;
  for (let attempt = 0; attempt < 2 && !handoffOk; attempt += 1) {
    try {
      await crmPage.waitForURL((url) => url.origin === CONNECT, { timeout: 45000 });
      handoffOk = true;
    } catch {
      failureText = await crmPage.locator('#connect-launch-failure').innerText().catch(() => null);
      if (failureText && attempt === 0) {
        await crmPage.getByRole('button', { name: 'Try again' }).click().catch(() => {});
      }
    }
  }
  record('CRM Connect button performs the cross-origin handoff', handoffOk,
    `${crmPage.url()} exchange=${JSON.stringify(exchangeStatuses)}${failureText ? ' panel=' + failureText.replace(/\n/g, ' ') : ''}`);
  record('Browser posted exactly one exchange request', exchangeRequests.length === 1, `${exchangeRequests.length} request(s) to ${exchangeRequests[0]?.url || 'n/a'}`);
  const sentKeys = exchangeRequests[0]?.body ? Object.keys(JSON.parse(exchangeRequests[0].body)) : [];
  record('Exchange body carries only the handoff token', JSON.stringify(sentKeys) === '["token"]', `keys=${sentKeys.join(',')}`);
  record('CRM bearer token is not forwarded to Connect', !authHeaders.some(Boolean), `authorization headers=${JSON.stringify(authHeaders)}`);
  record('Handoff token never appears in the CRM URL', !/handoff|token|jwt/i.test(new URL(crmPage.url()).search), crmPage.url());

  if (handoffOk) {
    await crmPage.waitForLoadState('domcontentloaded').catch(() => {});
    await crmPage.waitForTimeout(2000);
    const connectStorage = await crmPage.evaluate(() => ({
      local: Object.keys(localStorage),
      session: Object.keys(sessionStorage),
      url: location.href,
    }));
    record('Handoff token absent from Connect local/session storage',
      !connectStorage.local.concat(connectStorage.session).some((k) => /handoff|token/i.test(k)),
      `local=${connectStorage.local.join(',')} session=${connectStorage.session.join(',')}`);
    record('Handoff token absent from Connect URL', !/handoff|token|jwt/i.test(new URL(connectStorage.url).search || ''), connectStorage.url);
    const cookies = await crmCtx.cookies(CONNECT);
    const cookieNames = cookies.map((c) => c.name);
    record('Connect issued its own httpOnly session cookies', cookies.some((c) => c.httpOnly), `cookies=${cookieNames.join(',')}`);
    const meRes = await crmPage.request.get(`${CONNECT}/api/auth/me`);
    const meBody = await meRes.text();
    record('Connect session belongs to the CRM-linked account', meRes.status() === 200 && meBody.includes('verify-crm-verified@local.test'), `status=${meRes.status()}`);
    await shot(crmPage, 'connect-after-handoff');
  }

  // CRM auth storage stays CRM-owned (only the CRM session key, no handoff material)
  const crmStorage = await crmPage.evaluate(() => Object.keys(localStorage));
  record('No handoff artefact persisted in browser storage', !crmStorage.some((k) => /handoff/i.test(k)), `keys=${crmStorage.join(',')}`);
  await crmCtx.close();

  // ---------- 2. CRM route without an authenticated session ----------
  const anonCrm = await browser.newContext();
  const anonPage = await anonCrm.newPage();
  await anonPage.goto(`${CRM}/settings/integrations/connect`, { waitUntil: 'domcontentloaded' });
  await anonPage.waitForTimeout(2500);
  const anonUrl = anonPage.url();
  record('Unauthenticated CRM status page requires sign-in', /sign-in|login/.test(anonUrl), anonUrl);
  await anonCrm.close();

  // ---------- 3. Connect admin: platform admin ----------
  const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const adminPage = await adminCtx.newPage();
  adminPage.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`[connect] ${m.text()}`); });
  adminPage.on('pageerror', (e) => consoleErrors.push(`[connect pageerror] ${e.message}`));

  await signInConnect(adminPage, 'verify-admin@local.test');
  await adminPage.goto(`${CONNECT}/admin/crm`, { waitUntil: 'domcontentloaded' });
  await adminPage.getByRole('heading', { name: 'CRM integration' }).waitFor({ timeout: 30000 });
  await adminPage.getByText('Integration capabilities').waitFor({ timeout: 20000 });
  const overviewText = await adminPage.locator('body').innerText();
  record('Connect /admin/crm overview renders for a platform admin', overviewText.includes('CRM integration'));
  record('Overview lists the seven capabilities', (await adminPage.locator('section ul li').count()) >= 7, `items=${await adminPage.locator('section ul li').count()}`);
  record('Overview shows pending-decision capabilities', /Pending decision/.test(overviewText));
  record('Overview shows the unimplemented exporter', /Not implemented/.test(overviewText) && /CRM directory exporter/.test(overviewText));
  const countsRes = await adminPage.request.get(`${CONNECT}/api/admin/crm/source-tenants`);
  const apiCounts = (await countsRes.json()).data.sourceTenants.length;
  let shownCount = 0;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    shownCount = Number(await adminPage.locator('section').filter({ hasText: 'CRM tenants' }).first().locator('p').nth(1).innerText().catch(() => '0'));
    if (shownCount === apiCounts) break;
    await adminPage.waitForTimeout(500);
  }
  record('Overview tenant count matches the API', shownCount === apiCounts, `shown=${shownCount} api=${apiCounts}`);
  await shot(adminPage, 'connect-admin-overview-desktop');

  // sources tab
  await adminPage.getByRole('button', { name: 'CRM tenants' }).click();
  await adminPage.getByText('Registered CRM tenants').waitFor();
  await adminPage.getByText('crm-verify-tenant-a').first().waitFor({ timeout: 20000 });
  const sourcesText = await adminPage.locator('body').innerText();
  record('Sources tab lists registered CRM tenants', sourcesText.includes('crm-verify-tenant-a') && sourcesText.includes('crm-verify-tenant-b'));
  record('Sources tab excludes the HRMS tenant', !sourcesText.includes('hrms-verify-tenant'));
  record('Sources tab marks one tenant as linked', /Verify Workspace/.test(sourcesText) && /Not linked/.test(sourcesText));
  record('Sources tab offers no sync trigger', !/sync now/i.test(sourcesText));
  await shot(adminPage, 'connect-admin-sources-desktop');

  // register duplicate -> error toast
  await adminPage.locator('#crm-source-tenant').fill('crm-verify-tenant-a');
  await adminPage.getByRole('button', { name: 'Register tenant' }).click();
  await adminPage.waitForTimeout(1500);
  const dupText = await adminPage.locator('body').innerText();
  record('Duplicate tenant registration surfaces a refusal', /already|exists|registered|Could not/i.test(dupText), (dupText.match(/.*(already|exists|Could not).*/i) || [''])[0].slice(0, 90));

  // register new tenant + link + unlink (unique per run so the check is repeatable)
  const newTenant = `crm-verify-tenant-${Date.now()}`;
  await adminPage.locator('#crm-source-tenant').fill(newTenant);
  await adminPage.getByRole('button', { name: 'Register tenant' }).click();
  await adminPage.getByText(newTenant).first().waitFor({ timeout: 15000 });
  record('Registering a new CRM tenant updates the table', true);

  await adminPage.locator('#crm-link-tenant').selectOption(newTenant);
  await adminPage.locator('#crm-link-workspace').selectOption({ label: 'Verify Workspace' });
  await adminPage.getByRole('button', { name: 'Link tenant' }).click();
  await adminPage.getByRole('button', { name: 'Confirm link' }).click();
  await adminPage.waitForTimeout(2000);
  const linkedText = await adminPage.locator('body').innerText();
  record('Linking a CRM tenant to a workspace completes', !new RegExp(`${newTenant}[\\s\\S]{0,160}Not linked`).test(linkedText), 'link applied');

  const newRow = adminPage.locator('tr').filter({ hasText: newTenant }).first();
  await newRow.getByRole('button', { name: 'Unlink' }).click();
  await adminPage.getByRole('button', { name: 'Confirm unlink' }).click();
  await adminPage.waitForTimeout(2000);
  const unlinkedText = await adminPage.locator('body').innerText();
  record('Unlinking removes the workspace association only', /Not linked/.test(unlinkedText) && /identity\(ies\)/.test(unlinkedText));

  // identities tab
  await adminPage.getByRole('button', { name: 'Identities' }).click();
  await adminPage.getByRole('heading', { name: 'CRM-linked identities' }).waitFor();
  await adminPage.getByText('crm-user-pending').first().waitFor({ timeout: 20000 });
  const idText = await adminPage.locator('body').innerText();
  record('Identities tab shows pending and verified states', /pending/.test(idText) && /verified/.test(idText));
  record('Identities tab excludes HRMS directory users', !idText.includes('hrms-user-1'));
  record('Identities tab exposes no verification control', !/verify now|verify identity|approve/i.test(idText));
  record('Pending identity cannot complete a handoff', /Cannot complete/.test(idText));
  record('No revoke/suspend/reactivate/transfer controls exist',
    !/revoke|suspend|reactivate|transfer/i.test(idText.replace(/revoke.*?unless.*?\./gi, '')));
  await shot(adminPage, 'connect-admin-identities-desktop');

  // register an identity (stays pending)
  const newSourceUser = `crm-user-ui-${Date.now()}`;
  await adminPage.locator('#identity-tenant').selectOption('crm-verify-tenant-b');
  await adminPage.locator('#identity-source-user').fill(newSourceUser);
  await adminPage.locator('#principal-search').fill('verify-member');
  await adminPage.getByRole('button', { name: 'Search' }).click();
  const match = adminPage.locator('ul li button').filter({ hasText: 'verify-member@local.test' }).first();
  await match.waitFor({ timeout: 15000 });
  await match.click();
  await adminPage.getByRole('button', { name: 'Register identity (pending)' }).click();
  await adminPage.getByText(newSourceUser).first().waitFor({ timeout: 15000 });
  const afterReg = await adminPage.locator('body').innerText();
  record('Identity registered from the UI appears as pending', new RegExp(`${newSourceUser}[\\s\\S]{0,400}pending|pending[\\s\\S]{0,400}${newSourceUser}`, 'i').test(afterReg));
  const pendingRes = await adminPage.request.get(`${CONNECT}/api/admin/crm/identities`);
  const pendingApi = { status: pendingRes.status(), body: await pendingRes.text() };
  const pendingJson = JSON.parse(pendingApi.body);
  const newIdentity = pendingJson.data.identities.find((i) => i.sourceUserId === newSourceUser);
  record('Server keeps the new identity pending', newIdentity?.verification?.status === 'pending', JSON.stringify(newIdentity?.verification || {}));
  record('Admin payload exposes no secrets or tokens', !/password|secret|private_key|accessToken|jwt/i.test(pendingApi.body));

  // sync tab
  await adminPage.getByRole('button', { name: 'Synchronization' }).click();
  await adminPage.getByRole('heading', { name: 'Synchronization batches' }).waitFor();
  await adminPage.getByText('verify-sync-1').first().waitFor({ timeout: 20000 });
  const syncText = await adminPage.locator('body').innerText();
  record('Sync tab lists received snapshot batches', syncText.includes('verify-sync-1') && syncText.includes('verify-sync-2'));
  record('Sync tab lists the pending lifecycle discrepancy', syncText.includes('crm-user-pending') && /Policy pending/.test(syncText));
  record('Discrepancies offer no lifecycle action', /decided outside this screen/.test(syncText));
  record('Sync tab offers no sync trigger', !/sync now|run sync/i.test(syncText));
  await shot(adminPage, 'connect-admin-sync-desktop');

  // responsive
  await adminPage.getByRole('button', { name: 'Overview' }).click();
  await adminPage.setViewportSize({ width: 390, height: 844 });
  await adminPage.waitForTimeout(600);
  const mobileOverflow = await adminPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const tabsVisible = await adminPage.getByRole('button', { name: 'Synchronization' }).isVisible();
  record('Connect admin has no horizontal overflow at 390px', mobileOverflow <= 1, `overflow=${mobileOverflow}px`);
  record('Connect admin tabs remain reachable on mobile', tabsVisible);
  await shot(adminPage, 'connect-admin-overview-mobile');
  await adminPage.setViewportSize({ width: 1440, height: 900 });

  // loading state
  await adminPage.route('**/api/admin/crm/source-tenants', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue().catch(() => {});
  });
  await adminPage.getByRole('button', { name: 'Refresh CRM integration data' }).click();
  await adminPage.waitForTimeout(400);
  const loadingSeen = await adminPage.getByRole('status').filter({ hasText: 'Loading' }).count().catch(() => 0);
  await adminPage.waitForTimeout(2000);
  await adminPage.unroute('**/api/admin/crm/source-tenants');
  record('Loading state is rendered while requests are in flight', loadingSeen > 0, `status nodes=${loadingSeen}`);

  // error state
  await adminPage.route('**/api/admin/crm/source-tenants', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ success: false, error: 'server_error', message: 'Verification simulated failure' }) }));
  await adminPage.getByRole('button', { name: 'Refresh CRM integration data' }).click();
  await adminPage.waitForTimeout(1200);
  const errorVisible = await adminPage.locator('[role="alert"]').count();
  record('Error state is rendered when the API fails', errorVisible > 0, `alerts=${errorVisible}`);
  await shot(adminPage, 'connect-admin-error-state');
  await adminPage.unroute('**/api/admin/crm/source-tenants');

  // empty state: all admin reads empty
  const empties = [
    ['source-tenants', '{"sourceTenants":[]}'],
    ['workspaces', '{"workspaces":[]}'],
    ['identities', '{"identities":[]}'],
    ['sync-batches', '{"batches":[]}'],
    ['discrepancies', '{"discrepancies":[]}'],
  ];
  for (const [endpoint, body] of empties) {
    await adminPage.route(`**/api/admin/crm/${endpoint}`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body }));
  }
  await adminPage.route('**/api/admin/workspaces', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"workspaces":[]}' }));
  await adminPage.getByRole('button', { name: 'Refresh CRM integration data' }).click();
  await adminPage.waitForTimeout(1500);
  const emptyOverview = await adminPage.locator('body').innerText();
  record('Empty overview renders zero counts without error', /CRM tenants\s*0/i.test(emptyOverview.replace(/\n+/g, ' ')) && (await adminPage.locator('[role="alert"]').count()) === 0);
  await adminPage.getByRole('button', { name: 'CRM tenants' }).click();
  await adminPage.getByText('No CRM tenant is registered yet').waitFor({ timeout: 8000 });
  record('Empty tenant state renders its explanation', true);
  await adminPage.getByRole('button', { name: 'Identities' }).click();
  await adminPage.getByText('No CRM identity is linked yet').waitFor({ timeout: 8000 });
  record('Empty identity state renders its explanation', true);
  await adminPage.getByRole('button', { name: 'Synchronization' }).click();
  await adminPage.getByText('No snapshot has been received').waitFor({ timeout: 8000 });
  record('Empty sync state explains the missing exporter', true);
  await shot(adminPage, 'connect-admin-empty-state');
  for (const [endpoint] of empties) await adminPage.unroute(`**/api/admin/crm/${endpoint}`);
  await adminPage.unroute('**/api/admin/workspaces');
  await adminCtx.close();

  // ---------- 4. Connect admin: authenticated non-admin ----------
  const memberCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const memberPage = await memberCtx.newPage();
  await signInConnect(memberPage, 'verify-member@local.test');
  await memberPage.goto(`${CONNECT}/admin/crm`, { waitUntil: 'domcontentloaded' });
  await memberPage.waitForTimeout(2000);
  const memberText = await memberPage.locator('body').innerText();
  record('Non-platform-admin sees the refusal state', /Platform administration only/.test(memberText));
  record('Non-platform-admin is not shown CRM records', !memberText.includes('crm-verify-tenant-a'));
  const memberApi = {};
  for (const p of ['source-tenants', 'identities', 'sync-batches', 'discrepancies']) {
    memberApi[p] = (await memberPage.request.get(`${CONNECT}/api/admin/crm/${p}`)).status();
  }
  memberApi.principals = (await memberPage.request.get(`${CONNECT}/api/admin/principals?q=verify`)).status();
  memberApi.unlink = (await memberPage.request.delete(`${CONNECT}/api/admin/crm/source-tenants/00000000-0000-0000-0000-000000000000`)).status();
  record('Admin CRM endpoints reject a non-platform-admin', Object.values(memberApi).every((s) => s === 403), JSON.stringify(memberApi));
  await shot(memberPage, 'connect-admin-permission-denied');
  await memberCtx.close();

  // ---------- 5. Connect admin without a session ----------
  const anonCtx = await browser.newContext();
  const anonConnect = await anonCtx.newPage();
  await anonConnect.goto(`${CONNECT}/admin/crm`, { waitUntil: 'domcontentloaded' });
  await anonConnect.waitForTimeout(2500);
  record('Unauthenticated /admin/crm redirects to sign-in', anonConnect.url().includes('/login'), anonConnect.url());
  await anonCtx.close();

  await browser.close();

  console.log('\n=== RESULTS ===');
  const failed = results.filter((r) => !r.ok);
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) console.log('FAILED:\n' + failed.map((f) => ` - ${f.name} :: ${f.detail || ''}`).join('\n'));
  console.log('CONSOLE ERRORS:', consoleErrors.length ? JSON.stringify(consoleErrors.slice(0, 12), null, 1) : 'none');
  process.exit(failed.length ? 1 : 0);
})().catch((err) => { console.error('HARNESS_FAIL', err); process.exit(2); });
