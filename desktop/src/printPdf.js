// ───────────────────────────────────────────────────────────
// Print preview for Allatone for Windows
// ───────────────────────────────────────────────────────────
// The Windows 11 print dialog says "This app doesn't support print preview" for
// desktop apps. So a page to print becomes a PDF here and opens in a preview window
// (the PDF viewer: its own Print and Download / Save buttons).
//   pdfFromHtml(html, baseUrl)  → Buffer  (a ready-made page: profile, payslip, letter …)
//   pdfFromContents(wc)         → Buffer  (the page itself: window.print() on a page)
//   showPdf(buffer, title, opts) → the preview window
// The HTML is loaded with scripts off, from a temporary file, and the files are removed
// when the preview closes.
// ───────────────────────────────────────────────────────────

const { BrowserWindow, app } = require('electron');
const fs = require('fs');
const path = require('path');

const dir = () => { const d = path.join(app.getPath('temp'), 'allatone-print'); fs.mkdirSync(d, { recursive: true }); return d; };
const PDF_OPTS = { printBackground: true, preferCSSPageSize: true, pageSize: 'A4' };

async function pdfFromHtml(html, baseUrl) {
  // relative links (pictures, fonts) keep working: they point at Allatone
  let page = String(html || '').replace(/<script[\s\S]*?<\/script>/gi, '');
  if (baseUrl && !/<base\s/i.test(page)) page = /<head[^>]*>/i.test(page) ? page.replace(/<head[^>]*>/i, (m) => `${m}<base href="${baseUrl}/">`) : `<base href="${baseUrl}/">${page}`;
  const file = path.join(dir(), `page-${Date.now()}-${Math.random().toString(36).slice(2)}.html`);
  fs.writeFileSync(file, page, 'utf8');
  const w = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true, contextIsolation: true } });
  try {
    await w.loadFile(file);
    return await w.webContents.printToPDF(PDF_OPTS);
  } finally {
    w.destroy();
    fs.unlink(file, () => {});
  }
}

function pdfFromContents(wc) { return wc.printToPDF(PDF_OPTS); }

function showPdf(buffer, title = 'Print preview', { icon, parent } = {}) {
  const safe = String(title || 'Print preview').replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 80) || 'Print preview';
  const file = path.join(dir(), `${safe} ${Date.now()}.pdf`);
  fs.writeFileSync(file, buffer);
  const w = new BrowserWindow({
    width: 1000, height: 1100, title: `${safe} — Print preview`, icon, parent: parent || undefined, autoHideMenuBar: true,
    webPreferences: { plugins: true, javascript: true, sandbox: true, contextIsolation: true },
  });
  w.loadFile(file);
  w.on('page-title-updated', (e) => e.preventDefault());
  w.on('closed', () => fs.unlink(file, () => {}));
  return w;
}

module.exports = { pdfFromHtml, pdfFromContents, showPdf };
