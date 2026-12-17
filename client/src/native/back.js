// ─────────────────────────────────────────────────────────────
// src/native/back.js  —  the phone's Back button in Sellspark for Android
// ─────────────────────────────────────────────────────────────
// The app's MainActivity asks window.allatoneBack() first; true = the page
// handled it, false = leave the app (it goes to the background). In order:
//   0. a call / meeting is on full screen     → minimise it (it keeps going)
//   1. a dialog / pop-up / menu is open      → close it (Escape)
//   2. a chat is open in Connect (?c=…)      → back to the chat list
//   3. there is an earlier page in this app  → go back to it
//   4. any page other than Home              → Home
//   5. on Home                               → leave the app
// ─────────────────────────────────────────────────────────────

const HOMES = ['/home', '/portal', '/intern'];
const homeOf = (path) => (path.startsWith('/portal') ? '/portal' : path.startsWith('/intern') ? '/intern' : '/home');
const visible = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';

export function installNativeBack(navigate) {
  window.allatoneBack = () => {
    try {
      // 0. a call or a meeting on full screen → the small window (never hang up)
      const mini = document.querySelector('[role="dialog"][aria-label^="Call with"] button[aria-label="Minimise"], [role="region"][aria-label="Meeting"] button[aria-label="Minimise the meeting"]');
      if (mini && visible(mini) && !document.querySelector('[role="dialog"][aria-label="People"], [role="alertdialog"]:not([aria-label*=" is calling"])')) { mini.click(); return true; }
      // 1. something on top
      const top = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"], [aria-modal="true"]')].filter(visible).pop();
      if (top) {
        const close = top.querySelector('button[aria-label="Close"], button[aria-label^="Close "], button[aria-label="Cancel"]');
        if (close) close.click();
        else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return true;
      }
      const { pathname, search } = window.location;
      const params = new URLSearchParams(search);
      // 2. an open chat → the list
      if (/^\/(chat|chatapp|portal\/chat|intern\/chat)(\/|$)/.test(pathname) && params.get('c')) {
        params.delete('c'); params.delete('answer');
        navigate(`${pathname}${params.toString() ? `?${params}` : ''}`, { replace: true });
        return true;
      }
      // 3. an earlier page (React Router keeps its position in history.state.idx)
      if ((window.history.state?.idx ?? 0) > 0) { window.history.back(); return true; }
      // 4. → Home
      if (!HOMES.includes(pathname.replace(/\/$/, '') || '/')) { navigate(homeOf(pathname), { replace: true }); return true; }
    } catch { /* fall through */ }
    return false;   // 5. leave the app
  };
  return () => { delete window.allatoneBack; };
}
