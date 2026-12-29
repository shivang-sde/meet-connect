const { chromium } = require('C:/Users/Admin/shivang/crm/frontend/node_modules/playwright');
const fs = require('fs');
const path = require('path');
const SHOTS = 'C:/Users/Admin/shivang/SellsHRMS/.verify/hrms-connect-meet-remote/phase2-4';
(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto('http://localhost:8081/login', { waitUntil: 'domcontentloaded' });
  await page.fill('#email', 'admin@acme.com');
  await page.fill('#password', 'admin@123');
  await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }), page.click('#loginBtn')]);
  await page.goto('http://localhost:8081/org/remote', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);
  const r = await page.evaluate(async () => {
    const res = await fetch('/api/hrms/remote/eligible?query=acme', { credentials: 'same-origin' });
    let data; try { data = await res.json(); } catch (e) { data = await res.text(); }
    return { status: res.status, body: data };
  });
  console.log('SUSPENDED_ELIGIBLE', r.status, JSON.stringify(r.body).slice(0,200));
  await page.screenshot({ path: path.join(SHOTS, 'remote-suspended-b.png'), fullPage: true });
  await browser.close();
})();
