const { chromium } = require('C:/Users/Admin/shivang/crm/frontend/node_modules/playwright');

(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  page.on('console', (m) => console.log('CONSOLE', m.type(), m.text().slice(0, 200)));
  page.on('pageerror', (e) => console.log('PAGEERROR', e.message.slice(0, 200)));
  page.on('response', async (r) => {
    if (r.url().includes('/api/')) console.log('RESP', r.status(), r.url(), (await r.text().catch(() => '')).slice(0, 160));
  });
  await page.goto('http://localhost:3000/sign-in', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#email');
  console.log('email count', await page.locator('#email').count(), 'password count', await page.locator('#password').count());
  await page.fill('#email', 'verify-admin@crm.local');
  await page.fill('#password', 'VerifyPass123!');
  console.log('values', await page.inputValue('#email'), await page.inputValue('#password'));
  await page.click('form button[type="submit"]');
  await page.waitForTimeout(6000);
  console.log('url', page.url());
  console.log('email after', await page.inputValue('#email').catch(() => 'gone'));
  const body = await page.locator('body').innerText();
  console.log('BODY', body.slice(0, 400).replace(/\n/g, ' | '));
  await page.screenshot({ path: 'C:/Users/Admin/shivang/Sellspark-connect/.verify/phase-3.9-a/screens/debug-crm-signin.png' });
  await browser.close();
})();
