const { chromium } = require('C:/Users/Admin/shivang/crm/frontend/node_modules/playwright');
(async () => {
  const browser = await chromium.launch({ headless: true });
  // Company A
  const ctxA = await browser.newContext();
  const pageA = await ctxA.newPage();
  await pageA.goto('http://localhost:8080/login', { waitUntil: 'domcontentloaded' });
  await pageA.fill('#email', 'superadmin@sellspark.in');
  await pageA.fill('#password', 'admin@123');
  await Promise.all([pageA.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }), pageA.click('#loginBtn')]);
  const eligA = await pageA.evaluate(async () => {
    const r = await fetch('/api/hrms/remote/eligible?query=acme');
    return { status: r.status, body: await r.text() };
  });
  console.log('A_ELIGIBLE_ACME', eligA.status, eligA.body.slice(0,300));
  const createA = await pageA.evaluate(async () => {
    const r = await fetch('/api/hrms/remote/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ externalRemoteRef: 'HRMS-REMOTE-CROSS-A', requesterSourceUserId: '1', employeeSourceUserId: '101', deviceId: 'deviceA', requestedAccess: 'view' })
    });
    return { status: r.status, body: await r.text() };
  });
  console.log('A_CREATE_REMOTE_FOR_101', createA.status, createA.body.slice(0,200));

  // Company B
  const ctxB = await browser.newContext();
  const pageB = await ctxB.newPage();
  await pageB.goto('http://localhost:8081/login', { waitUntil: 'domcontentloaded' });
  await pageB.fill('#email', 'admin@acme.com');
  await pageB.fill('#password', 'admin@123');
  await Promise.all([pageB.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }), pageB.click('#loginBtn')]);
  const eligB = await pageB.evaluate(async () => {
    const r = await fetch('/api/hrms/remote/eligible?query=shiv');
    return { status: r.status, body: await r.text() };
  });
  console.log('B_ELIGIBLE_SHIV', eligB.status, eligB.body.slice(0,300));
  const createB = await pageB.evaluate(async () => {
    const r = await fetch('/api/hrms/remote/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ externalRemoteRef: 'HRMS-REMOTE-CROSS-B', requesterSourceUserId: '35', employeeSourceUserId: '8', deviceId: 'deviceB', requestedAccess: 'view' })
    });
    return { status: r.status, body: await r.text() };
  });
  console.log('B_CREATE_REMOTE_FOR_8', createB.status, createB.body.slice(0,200));

  await browser.close();
})();
