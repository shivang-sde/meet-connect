const { chromium } = require('C:/Users/Admin/shivang/crm/frontend/node_modules/playwright');
(async () => {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto('http://localhost:8080/login', { waitUntil: 'domcontentloaded' });
  await page.fill('#email', 'superadmin@sellspark.in');
  await page.fill('#password', 'admin@123');
  await page.click('#loginBtn');
  await page.waitForTimeout(5000);
  console.log('URL', page.url());
  const create = await page.evaluate(async () => {
    const r = await fetch('/api/hrms/meet', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Company A Secret Meeting', durationMin: 30, timezone: 'Asia/Kolkata', waitingRoom: true })
    });
    return { status: r.status, body: await r.text() };
  });
  console.log('CREATE', create.status, create.body.slice(0,300));
  await browser.close();
})();
