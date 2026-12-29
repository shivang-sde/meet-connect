const { chromium } = require('C:/Users/Admin/shivang/crm/frontend/node_modules/playwright');
(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto('http://localhost:8080/login', { waitUntil: 'domcontentloaded' });
  await page.fill('#email', 'shivang@sellspark.in');
  await page.fill('#password', 'admin@123');
  await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }), page.click('#loginBtn')]);
  const r = await page.evaluate(async () => {
    const res = await fetch('/api/hrms/remote/sessions/HRMS-REMOTE-4f0d12b1-ffc8-4e17-8e8d-e232c7411f67/consent', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ access: 'view', decision: 'accept' })
    });
    let data; try { data = await res.json(); } catch (e) { data = await res.text(); }
    return { status: res.status, body: data };
  });
  console.log('SAME_COMPANY_CONSENT', r.status, JSON.stringify(r.body).slice(0,300));
  await browser.close();
})();
