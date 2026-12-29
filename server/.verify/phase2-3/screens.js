const { chromium } = require('C:/Users/Admin/shivang/crm/frontend/node_modules/playwright');
const fs = require('fs');
const path = require('path');
const SHOTS = 'C:/Users/Admin/shivang/SellsHRMS/.verify/phase2-2/screens';
fs.mkdirSync(SHOTS, { recursive: true });
(async () => {
  const browser = await chromium.launch({ headless: true });
  // Company A
  const pageA = await browser.newPage();
  await pageA.goto('http://localhost:8080/login', { waitUntil: 'domcontentloaded' });
  await pageA.fill('#email', 'superadmin@sellspark.in');
  await pageA.fill('#password', 'admin@123');
  await Promise.all([pageA.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }), pageA.click('#loginBtn')]);
  await pageA.goto('http://localhost:8080/org/meet', { waitUntil: 'domcontentloaded' });
  await pageA.waitForTimeout(2000);
  await pageA.fill('#meetEmployeeSearch', 'acme');
  await pageA.waitForTimeout(700);
  await pageA.screenshot({ path: path.join(SHOTS, 'phase2-3-company-a-search-acme.png'), fullPage: true });

  // Company B
  const pageB = await browser.newPage();
  await pageB.goto('http://localhost:8081/login', { waitUntil: 'domcontentloaded' });
  await pageB.fill('#email', 'admin@acme.com');
  await pageB.fill('#password', 'admin@123');
  await Promise.all([pageB.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }), pageB.click('#loginBtn')]);
  await pageB.goto('http://localhost:8081/org/meet', { waitUntil: 'domcontentloaded' });
  await pageB.waitForTimeout(2000);
  await pageB.fill('#meetEmployeeSearch', 'shiv');
  await pageB.waitForTimeout(700);
  await pageB.screenshot({ path: path.join(SHOTS, 'phase2-3-company-b-search-shiv.png'), fullPage: true });
  await browser.close();
  console.log('DONE');
})();
