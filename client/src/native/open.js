// ─────────────────────────────────────────────────────────────
// src/native/open.js  —  open a link from Sellspark for Android without reloading
// ─────────────────────────────────────────────────────────────
// A tapped notification / Answer on the ringing screen gives the app a link
// (…/chat?c=…&answer=<call id>). While the page is already running, the app
// calls window.allatoneOpen(link) instead of reloading everything: we go there
// in the page and pick the call up at once (it's already ringing here).
// If the call hasn't reached this page yet, ?answer= stays in the address and
// calls.js picks it up the moment it rings.
// Returns true when handled (false → the app loads the link itself).
// ─────────────────────────────────────────────────────────────

import { accept, callState } from '../chat/calls';

export function installNativeOpen(navigate) {
  window.allatoneOpen = (link) => {
    try {
      const u = new URL(String(link || ''), window.location.origin);
      if (u.origin !== window.location.origin) return false;
      const ans = u.searchParams.get('answer');
      const s = callState();
      if (ans && s.phase === 'incoming' && s.callId === ans) {
        u.searchParams.delete('answer');
        navigate(u.pathname + u.search + u.hash);
        accept(!!s.video);
        return true;
      }
      navigate(u.pathname + u.search + u.hash);
      return true;
    } catch { return false; }
  };
  return () => { delete window.allatoneOpen; };
}
