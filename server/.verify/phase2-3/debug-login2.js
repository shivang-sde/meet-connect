const { chromium } = require('C:/Users/Admin/shivang/crm/frontend/node_modules/playwright');
(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto('http://localhost:8081/login', { waitUntil: 'domcontentloaded' });
  await page.fill('#email', 'admin@acme.com');
  await page.fill('#password', 'admin@123');
  await page.click('#loginBtn');
  await page.waitForTimeout(5000);
  console.log('URL', page.url());
  console.log('MSG', await page.textContent('#loginMessage').catch(()=>null));
  await browser.close();
})();
