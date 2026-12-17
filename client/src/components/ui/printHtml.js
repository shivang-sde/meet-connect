// ─────────────────────────────────────────────────────────────
// src/components/ui/printHtml.js  —  print a ready-made page without a pop-up
// ─────────────────────────────────────────────────────────────
//   printHtml(html, { prepare, title })  → the print dialog (paper or "Save as PDF")
// Browsers: the page goes into a hidden frame here, so nothing has to open a new tab.
// Sellspark for Windows (1.9.5+): Windows 11's print dialog can't preview for desktop
// apps ("This app doesn't support print preview"), so the app makes a PDF and opens
// it in a preview window with Print and Save. prepare(doc) runs on the page first
// (e.g. fitting a payslip on one sheet). Scripts in the page are dropped.
// ─────────────────────────────────────────────────────────────

const desk = () => { try { return window.allatoneDesktop?.print || window.top?.allatoneDesktop?.print || null; } catch { return null; } };
const titleOf = (html) => (/<title>([\s\S]*?)<\/title>/i.exec(String(html)) || [])[1]?.replace(/&amp;/g, '&').trim() || 'Sellspark';

// the page in a hidden frame, ready (pictures loaded, prepare() done)
function frameFor(html, prepare) {
  return new Promise((resolve) => {
    document.getElementById('allatone-print')?.remove();
    const f = document.createElement('iframe');
    f.id = 'allatone-print';
    f.title = 'Print';
    f.setAttribute('aria-hidden', 'true');
    f.style.cssText = 'position:fixed;right:0;bottom:0;width:1200px;height:900px;border:0;visibility:hidden;pointer-events:none;left:-10000px';
    f.srcdoc = String(html).replace(/<script[\s\S]*?<\/script>/gi, '');
    f.onload = () => setTimeout(() => { try { prepare?.(f.contentDocument); } catch { /* print it as it is */ } resolve(f); }, 300);
    document.body.appendChild(f);
  });
}

export async function printHtml(html, { prepare, title } = {}) {
  const d = desk();
  if (d?.html) {
    try {
      let page = String(html);
      if (prepare) {
        const f = await frameFor(html, prepare);
        page = `<!doctype html>${f.contentDocument.documentElement.outerHTML}`;
        f.remove();
      }
      await d.html(page, title || titleOf(html));
      return true;
    } catch { /* fall back to the system dialog */ }
  }
  const f = await frameFor(html, prepare);
  try {
    const w = f.contentWindow;
    w.addEventListener('afterprint', () => setTimeout(() => f.remove(), 500));
    w.focus();
    w.print();
    setTimeout(() => f.remove(), 10 * 60000);   // in case "afterprint" never comes
    return true;
  } catch { f.remove(); return false; }
}

// Sellspark for Windows: window.print() on a page (invoices …) shows the preview too
export function installDesktopPrint() {
  const d = desk();
  if (!d?.page || window.__allatonePrint) return;
  window.__allatonePrint = true;
  const original = window.print.bind(window);
  window.print = () => { d.page(document.title).catch(() => original()); };
}
