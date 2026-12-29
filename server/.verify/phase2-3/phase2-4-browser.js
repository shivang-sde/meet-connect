const { chromium } = require('C:/Users/Admin/shivang/crm/frontend/node_modules/playwright');
const fs = require('fs');
const path = require('path');
const SHOTS = 'C:/Users/Admin/shivang/SellsHRMS/.verify/hrms-connect-meet-remote/phase2-4';
const RESULTS = [];
function rec(name, status, details) { RESULTS.push({ name, status, details, at: new Date().toISOString() }); console.log('RESULT', name, status, JSON.stringify(details)); }
async function shot(page, name) { await page.screenshot({ path: path.join(SHOTS, name), fullPage: true }); }
async function login(page, url, email, password) {
  await page.goto(url + '/login', { waitUntil: 'domcontentloaded' });
  await page.fill('#email', email);
  await page.fill('#password', password);
  await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }), page.click('#loginBtn')]);
}
async function api(page, method, path, body) {
  return page.evaluate(async ({ method, path, body }) => {
    const opts = { method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const r = await fetch(path, opts);
    let data = null; try { data = await r.json(); } catch (e) { data = await r.text(); }
    return { status: r.status, body: data };
  }, { method, path, body });
}
function leaksForeign(employees, markers) {
  return (employees || []).some(e => markers.some(m => JSON.stringify(e).toLowerCase().includes(String(m).toLowerCase())));
}
(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const aAdmin = await browser.newPage();
  await login(aAdmin, 'http://localhost:8080', 'superadmin@sellspark.in', 'admin@123');
  const aEmp = await browser.newPage();
  await login(aEmp, 'http://localhost:8080', 'shivang@sellspark.in', 'admin@123');
  const bAdmin = await browser.newPage();
  await login(bAdmin, 'http://localhost:8081', 'admin@acme.com', 'admin@123');
  const bEmp = await browser.newPage();
  await login(bEmp, 'http://localhost:8081', 'employee@acme.com', 'admin@123');
  await shot(aAdmin, '01-a-admin-dashboard.png');
  await shot(bAdmin, '03-b-admin-dashboard.png');

  // Meet search browser/API discovery
  const meetCases = [
    { page: aAdmin, company: 'A', port: 8080, foreignMarkers: ['acme', 'employee@acme.com'], queries: ['Shivang', 'Acme'] },
    { page: aEmp, company: 'A', port: 8080, foreignMarkers: ['acme', 'employee@acme.com'], queries: ['Shivang', 'Acme'] },
    { page: bAdmin, company: 'B', port: 8081, foreignMarkers: ['shivang', 'sellspark'], queries: ['Acme', 'Shivang'] },
    { page: bEmp, company: 'B', port: 8081, foreignMarkers: ['shivang', 'sellspark'], queries: ['Acme', 'Shivang'] }
  ];
  for (const c of meetCases) {
    await c.page.goto('http://localhost:' + c.port + '/org/meet', { waitUntil: 'domcontentloaded' });
    await c.page.waitForTimeout(1500);
    const inputVisible = await c.page.locator('#meetEmployeeSearch').isVisible().catch(() => false);
    let foreignLeak = false;
    let ownCount = 0;
    let foreignCount = 0;
    let foreignText = '';
    if (inputVisible) {
      await c.page.fill('#meetEmployeeSearch', c.queries[0]);
      await c.page.waitForTimeout(700);
      ownCount = await c.page.locator('#meetEmployeeResults .list-group-item').count();
      await c.page.fill('#meetEmployeeSearch', c.queries[1]);
      await c.page.waitForTimeout(700);
      foreignCount = await c.page.locator('#meetEmployeeResults .list-group-item').count();
      foreignText = await c.page.locator('#meetEmployeeResults').innerText().catch(() => '');
      foreignLeak = c.foreignMarkers.some(m => foreignText.toLowerCase().includes(m.toLowerCase()));
    } else {
      const rOwn = await api(c.page, 'GET', '/api/hrms/meet/employees?query=' + encodeURIComponent(c.queries[0]));
      const rForeign = await api(c.page, 'GET', '/api/hrms/meet/employees?query=' + encodeURIComponent(c.queries[1]));
      ownCount = (rOwn.body.employees || []).length;
      foreignCount = (rForeign.body.employees || []).length;
      foreignLeak = leaksForeign(rForeign.body.employees, c.foreignMarkers);
      foreignText = JSON.stringify(rForeign.body).slice(0, 200);
    }
    await shot(c.page, 'meet-search-' + c.company + '-' + (c.page === aAdmin || c.page === bAdmin ? 'admin' : 'emp') + '.png');
    rec('Employee discovery Meet ' + c.company + ' ' + (c.page === aAdmin || c.page === bAdmin ? 'admin' : 'employee'), (!foreignLeak ? 'PASS' : 'FAIL'), { inputVisible, ownQuery: c.queries[0], ownCount, foreignQuery: c.queries[1], foreignCount, foreignLeak, foreignText: foreignText.slice(0, 200) });
  }

  // Remote Desk eligible
  for (const c of [
    { page: aAdmin, company: 'A', port: 8080, query: 'acme', markers: ['acme', 'employee@acme.com'] },
    { page: bAdmin, company: 'B', port: 8081, query: 'shiv', markers: ['shivang', 'sellspark'] }
  ]) {
    await c.page.goto('http://localhost:' + c.port + '/org/remote', { waitUntil: 'domcontentloaded' });
    await c.page.waitForTimeout(2000);
    const r = await api(c.page, 'GET', '/api/hrms/remote/eligible?query=' + encodeURIComponent(c.query));
    const leak = leaksForeign(r.body.employees, c.markers);
    await shot(c.page, 'remote-eligible-' + c.company + '.png');
    rec('Remote Desk eligible ' + c.company + ' foreign query', (!leak ? 'PASS' : 'FAIL'), { status: r.status, count: (r.body.employees || []).length, leak, names: (r.body.employees || []).map(e => e.displayName).join(', ') });
  }

  // Meeting isolation
  const beforeA = await api(aAdmin, 'GET', '/api/hrms/meet?status=all');
  const beforeARefs = new Set((beforeA.body.meetings || []).map(m => m.externalMeetingRef));
  await aAdmin.goto('http://localhost:8080/org/meet', { waitUntil: 'domcontentloaded' });
  await aAdmin.waitForTimeout(1000);
  await aAdmin.fill('#meetTitle', 'Phase2.4 Company A Meeting');
  await aAdmin.click('#meetCreateForm button[type="submit"]');
  await aAdmin.waitForTimeout(2500);
  await shot(aAdmin, '05-a-create-meeting.png');
  const listA = await api(aAdmin, 'GET', '/api/hrms/meet?status=all');
  const aRef = (listA.body.meetings || []).map(m => m.externalMeetingRef).find(r => !beforeARefs.has(r)) || null;
  rec('Company A meeting created', aRef ? 'PASS' : 'FAIL', { count: (listA.body.meetings || []).length, ref: aRef });

  await bAdmin.goto('http://localhost:8081/org/meet', { waitUntil: 'domcontentloaded' });
  await bAdmin.waitForTimeout(2000);
  await shot(bAdmin, '06-b-meet-list.png');
  const listB = await api(bAdmin, 'GET', '/api/hrms/meet?status=all');
  const bHasA = (listB.body.meetings || []).some(m => m.externalMeetingRef === aRef);
  rec('Company B meeting list excludes A meeting', (!bHasA ? 'PASS' : 'FAIL'), { bCount: (listB.body.meetings || []).length });

  if (aRef) {
    const retr = await api(bAdmin, 'GET', '/api/hrms/meet/' + encodeURIComponent(aRef));
    rec('B retrieve A meeting denied', (retr.status === 404 || retr.status === 403 ? 'PASS' : 'FAIL'), { status: retr.status, body: retr.body });
    const join = await api(bAdmin, 'POST', '/api/hrms/meet/' + encodeURIComponent(aRef) + '/join-token', { device: 'b' });
    rec('B join-token A meeting denied', (join.status === 404 || join.status === 403 ? 'PASS' : 'FAIL'), { status: join.status, body: join.body });
  }

  // Create B meeting
  const beforeB = await api(bAdmin, 'GET', '/api/hrms/meet?status=all');
  const beforeBRefs = new Set((beforeB.body.meetings || []).map(m => m.externalMeetingRef));
  await bAdmin.fill('#meetTitle', 'Phase2.4 Company B Meeting');
  await bAdmin.click('#meetCreateForm button[type="submit"]');
  await bAdmin.waitForTimeout(2500);
  await shot(bAdmin, '07-b-create-meeting.png');
  const listB2 = await api(bAdmin, 'GET', '/api/hrms/meet?status=all');
  const bRef = (listB2.body.meetings || []).map(m => m.externalMeetingRef).find(r => !beforeBRefs.has(r)) || null;
  rec('Company B meeting created', bRef ? 'PASS' : 'FAIL', { ref: bRef });

  if (bRef) {
    const retrA = await api(aAdmin, 'GET', '/api/hrms/meet/' + encodeURIComponent(bRef));
    rec('A retrieve B meeting denied', (retrA.status === 404 || retrA.status === 403 ? 'PASS' : 'FAIL'), { status: retrA.status, body: retrA.body });
    const joinA = await api(aAdmin, 'POST', '/api/hrms/meet/' + encodeURIComponent(bRef) + '/join-token', { device: 'a' });
    rec('A join-token B meeting denied', (joinA.status === 404 || joinA.status === 403 ? 'PASS' : 'FAIL'), { status: joinA.status, body: joinA.body });
  }

  const invalid = await api(aAdmin, 'GET', '/api/hrms/meet/HRMS-MEET-invalid-ref');
  rec('Invalid meeting ref denied', (invalid.status === 404 || invalid.status === 403 ? 'PASS' : 'FAIL'), { status: invalid.status });

  if (aRef) {
    const cancelA = await api(aAdmin, 'POST', '/api/hrms/meet/' + encodeURIComponent(aRef) + '/cancel', {});
    rec('A cancel own meeting', (cancelA.status >= 200 && cancelA.status < 300 ? 'PASS' : 'FAIL'), { status: cancelA.status, body: cancelA.body });
    const cancelB = await api(bAdmin, 'POST', '/api/hrms/meet/' + encodeURIComponent(aRef) + '/cancel', {});
    rec('B cancel A meeting denied', (cancelB.status === 404 || cancelB.status === 403 ? 'PASS' : 'FAIL'), { status: cancelB.status, body: cancelB.body });
  }

  // Remote Desk cross-company
  const remoteA = await api(aAdmin, 'POST', '/api/hrms/remote/sessions', { externalRemoteRef: 'HRMS-REMOTE-P24-A', requesterSourceUserId: '1', employeeSourceUserId: '101', deviceId: 'deviceA', requestedAccess: 'view' });
  rec('A remote session for B employee denied', (remoteA.status === 403 ? 'PASS' : 'FAIL'), { status: remoteA.status, body: remoteA.body });

  const remoteB = await api(bAdmin, 'POST', '/api/hrms/remote/sessions', { externalRemoteRef: 'HRMS-REMOTE-P24-B', requesterSourceUserId: '35', employeeSourceUserId: '8', deviceId: 'deviceB', requestedAccess: 'view' });
  rec('B remote session for A employee denied', (remoteB.status === 403 ? 'PASS' : 'FAIL'), { status: remoteB.status, body: remoteB.body });

  const forged = await api(aAdmin, 'GET', '/api/hrms/remote/sessions/HRMS-REMOTE-FORGED');
  rec('Forged remote session ref denied', (forged.status === 404 || forged.status === 403 ? 'PASS' : 'FAIL'), { status: forged.status, body: forged.body });

  const remoteSame = await api(aAdmin, 'POST', '/api/hrms/remote/sessions', { externalRemoteRef: 'HRMS-REMOTE-P24-SAME', requesterSourceUserId: '1', employeeSourceUserId: '8', deviceId: 'deviceA', requestedAccess: 'view' });
  rec('A same-company remote session created', (remoteSame.status >= 200 && remoteSame.status < 300 ? 'PASS' : 'FAIL'), { status: remoteSame.status, body: remoteSame.body });
  const sameRef = 'HRMS-REMOTE-P24-SAME';
  const bRead = await api(bAdmin, 'GET', '/api/hrms/remote/sessions/' + encodeURIComponent(sameRef));
  rec('B read A remote session denied', (bRead.status === 404 || bRead.status === 403 ? 'PASS' : 'FAIL'), { status: bRead.status, body: bRead.body });
  const bConsent = await api(bAdmin, 'POST', '/api/hrms/remote/sessions/' + encodeURIComponent(sameRef) + '/consent', { assertion: 'invalid' });
  rec('B consent on A remote session denied', (bConsent.status === 404 || bConsent.status === 403 || bConsent.status === 401 || bConsent.status === 400 ? 'PASS' : 'FAIL'), { status: bConsent.status, body: bConsent.body });

  // Identity same email in UI search
  await aAdmin.goto('http://localhost:8080/org/meet', { waitUntil: 'domcontentloaded' });
  await aAdmin.waitForTimeout(1000);
  const aInputVisible = await aAdmin.locator('#meetEmployeeSearch').isVisible().catch(() => false);
  if (aInputVisible) {
    await aAdmin.fill('#meetEmployeeSearch', 'shivang@sellspark.in');
    await aAdmin.waitForTimeout(700);
  }
  const aEmailSearch = await aAdmin.locator('#meetEmployeeResults').innerText().catch(() => '');
  await shot(aAdmin, '08-a-search-same-email.png');
  await bAdmin.goto('http://localhost:8081/org/meet', { waitUntil: 'domcontentloaded' });
  await bAdmin.waitForTimeout(1000);
  const bInputVisible = await bAdmin.locator('#meetEmployeeSearch').isVisible().catch(() => false);
  if (bInputVisible) {
    await bAdmin.fill('#meetEmployeeSearch', 'shivang@sellspark.in');
    await bAdmin.waitForTimeout(700);
  }
  const bEmailSearch = await bAdmin.locator('#meetEmployeeResults').innerText().catch(() => '');
  await shot(bAdmin, '09-b-search-same-email.png');
  const sameEmailOk = (!aEmailSearch || !aEmailSearch.includes('Same Email Acme')) && (!bEmailSearch || !bEmailSearch.includes('Shivang'));
  rec('Same email stays separate in UI search', (sameEmailOk ? 'PASS' : 'REVIEW'), { aEmailSearch: aEmailSearch.slice(0, 200), bEmailSearch: bEmailSearch.slice(0, 200) });

  const searchResp = await api(aAdmin, 'GET', '/api/hrms/meet/employees?query=shiv');
  const hasPrincipalId = JSON.stringify(searchResp.body).includes('principalId');
  rec('Meet search response has no principalId', (!hasPrincipalId ? 'PASS' : 'FAIL'), { keys: Object.keys((searchResp.body.employees || [])[0] || {}) });

  fs.writeFileSync(path.join(SHOTS, 'phase2-4-results.json'), JSON.stringify(RESULTS, null, 2));
  await browser.close();
  console.log('DONE');
})();
