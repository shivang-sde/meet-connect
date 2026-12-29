const { chromium } = require('C:/Users/Admin/shivang/crm/frontend/node_modules/playwright');
const refA = 'HRMS-MEET-001492ec-d707-44e7-bad2-8aa1f9509aa8';
(async () => {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto('http://localhost:8081/login', { waitUntil: 'domcontentloaded' });
  await page.fill('#email', 'admin@acme.com');
  await page.fill('#password', 'admin@123');
  await page.click('#loginBtn');
  await page.waitForTimeout(5000);
  console.log('B_URL', page.url());

  const searchB = await page.evaluate(async () => {
    const r = await fetch('/api/hrms/meet/employees?query=shiv');
    return { status: r.status, body: await r.text() };
  });
  console.log('B_SEARCH_SHIV', searchB.status, searchB.body.slice(0,200));

  const retrieveB = await page.evaluate(async (ref) => {
    const r = await fetch('/api/hrms/meet/' + encodeURIComponent(ref));
    return { status: r.status, body: await r.text() };
  }, refA);
  console.log('B_RETRIEVE_A', retrieveB.status, retrieveB.body.slice(0,200));

  const joinB = await page.evaluate(async (ref) => {
    const r = await fetch('/api/hrms/meet/' + encodeURIComponent(ref) + '/join-token', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device: 'b' })
    });
    return { status: r.status, body: await r.text() };
  }, refA);
  console.log('B_JOIN_TOKEN_A', joinB.status, joinB.body.slice(0,200));

  await browser.close();
})();
