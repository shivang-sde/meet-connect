const { chromium } = require('C:/Users/Admin/shivang/crm/frontend/node_modules/playwright');
const fs = require('fs');
(async () => {
  const browser = await chromium.launch({ headless: true });
  // Company A
  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const pageA = await ctxA.newPage();
  await pageA.goto('http://localhost:8080/login', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await pageA.fill('#email', 'superadmin@sellspark.in');
  await pageA.fill('#password', 'admin@123');
  await pageA.click('#loginBtn');
  await pageA.waitForTimeout(4000);

  const created = await pageA.evaluate(async () => {
    const r = await fetch('/api/hrms/meet', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Company A Secret Meeting', durationMin: 30, timezone: 'Asia/Kolkata', waitingRoom: true })
    });
    return { status: r.status, body: await r.json() };
  });
  console.log('A_CREATE', created.status, created.body.externalMeetingRef);
  const refA = created.body.externalMeetingRef;

  const searchA = await pageA.evaluate(async () => {
    const r = await fetch('/api/hrms/meet/employees?query=acme');
    return { status: r.status, body: await r.json() };
  });
  console.log('A_SEARCH_ACME', searchA.status, JSON.stringify(searchA.body).slice(0,300));

  // Company B
  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const pageB = await ctxB.newPage();
  await pageB.goto('http://localhost:8081/login', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await pageB.fill('#email', 'admin@acme.com');
  await pageB.fill('#password', 'admin@123');
  await pageB.click('#loginBtn');
  await pageB.waitForTimeout(4000);

  const searchB = await pageB.evaluate(async () => {
    const r = await fetch('/api/hrms/meet/employees?query=shiv');
    return { status: r.status, body: await r.json() };
  });
  console.log('B_SEARCH_SHIV', searchB.status, JSON.stringify(searchB.body).slice(0,300));

  const retrieveB = await pageB.evaluate(async (ref) => {
    const r = await fetch('/api/hrms/meet/' + encodeURIComponent(ref));
    return { status: r.status, body: await r.text() };
  }, refA);
  console.log('B_RETRIEVE_A', retrieveB.status, retrieveB.body.slice(0,200));

  const joinB = await pageB.evaluate(async (ref) => {
    const r = await fetch('/api/hrms/meet/' + encodeURIComponent(ref) + '/join-token', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device: 'b' })
    });
    return { status: r.status, body: await r.text() };
  }, refA);
  console.log('B_JOIN_TOKEN_A', joinB.status, joinB.body.slice(0,200));

  await browser.close();
})();