// ─────────────────────────────────────────────────────────────
// src/utils/openOnPc.js  —  "Open on this PC" (Sellspark for Windows 1.9+)
// ─────────────────────────────────────────────────────────────
// The app downloads an HRMS file (chat attachment, Drive) with the person's own
// sign-in into Downloads\Sellspark and opens it with its Windows program (Word,
// Excel, a PDF reader…). Programs / scripts are only shown in their folder.
// In a web browser (or an older app) canOpenOnPc() is false — the page keeps
// its normal View / Download.
// ─────────────────────────────────────────────────────────────

import toast from 'react-hot-toast';

function deskFiles() {
  try { return window.allatoneDesktop?.files || (window.top !== window ? window.top.allatoneDesktop?.files : null) || null; } catch { return null; }
}
export const canOpenOnPc = () => !!deskFiles()?.open;

export async function openOnPc(url, name) {
  const f = deskFiles();
  if (!f) return false;
  const id = toast.loading(`Opening ${name || 'the file'} on this PC…`);
  try {
    const r = await f.open(new URL(url, window.location.origin).href, name);
    if (r?.ok && !r.shown) toast.success(`${name || 'File'} opened`, { id });
    else if (r?.shown) toast(`${name || 'File'} is in Downloads\\Sellspark${r.error ? '' : ' — programs and scripts aren’t opened automatically'}`, { id, icon: '📁' });
    else toast.error(r?.error === 'cancelled' ? 'Cancelled' : `Could not open it${r?.error ? ` (${r.error})` : ''}`, { id });
    return !!r?.ok;
  } catch (e) {
    toast.error('Could not open it on this PC', { id });
    return false;
  }
}
