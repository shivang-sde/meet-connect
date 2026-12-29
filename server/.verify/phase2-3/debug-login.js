const { chromium } = require('C:/Users/Admin/shivang/crm/frontend/node_modules/playwright');
(async () => {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto('http://localhost:8080/login', { waitUntil: 'domcontentloaded' });
  await page.fill('#email', 'superadmin@sellspark.in');
  await page.fill('#password', 'admin@123');
  await page.click('#loginBtn');
  await page.waitForTimeout(4000);
  console.log('A_URL', page.url());
  const create = await page.evaluate(async () => {
    const r = await fetch('/api/hrms/meet', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ title:'Debug', durationMin:30, timezone:'Asia/Kolkata', waitingRoom:true }) });
    return { status: r.status, body: await r.text() };
  });
  console.log('A_CREATE', create.status, create.body.slice(0,300));

  const ctxB = await browser.newContext();
  const pageB = await ctxB.newPage();
  await pageB.goto('http://localhost:8081/login', { waitUntil: 'domcontentloaded' });
  await pageB.fill('#email', 'admin@acme.com');
  await pageB.fill('#password', 'admin@123');
  await pageB.click('#loginBtn');
  await pageB.waitForTimeout(4000);
  console.log('B_URL', pageB.url());
  const meB = await pageB.evaluate(async () => {
    const r = await fetch('/api/hrms/meet/employees?query=acme');
    return { status: r.status, body: await r.text() };
  });
  console.log('B_EMP', meB.status, meB.body.slice(0,200));
  await browser.close();
})();
