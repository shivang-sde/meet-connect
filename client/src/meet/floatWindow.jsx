// ─────────────────────────────────────────────────────────────
// src/meet/floatWindow.jsx  —  a meeting / call floating outside the browser
// ─────────────────────────────────────────────────────────────
// Chrome / Edge (116+): Document Picture-in-Picture — a small always-on-top
// window that stays visible over other apps, also when the browser is
// minimised. Opened by
//   • the Pop out button (meeting top bar, call buttons), and
//   • on its own when you switch away from the tab during a meeting / call
//     (the browser's "automatic picture-in-picture": Chrome / Edge 134+ for
//     pages using the microphone or camera — the browser may ask once)
// React renders into it through a portal, so the room / call state is shared;
// the sound keeps playing in the main page (never twice).
// The Windows desktop app has its own floating window (session.mini) and
// Android its call notification, so this is for browsers only.
//   canFloat()                  this browser can do it
//   openFloat(kind, size)       open (needs a click, or the automatic trigger)
//   closeFloat(kind)            close it (back to the page)
//   useFloat()                  { kind, win } | null
//   useAutoFloat(kind, on, size) pop out by itself when the tab is left
//   <FloatPortal win>           render children into the floating window
// ─────────────────────────────────────────────────────────────

import { useEffect, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';

export const canFloat = () => typeof window !== 'undefined' && 'documentPictureInPicture' in window && !window.allatoneDesktop;

let current = null;   // { kind, win }
const subs = new Set();
const emit = () => subs.forEach((f) => f());
export const useFloat = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => current);

// the page's styles (Tailwind, LiveKit) into the floating window
function copyStyles(win) {
  document.querySelectorAll('link[rel="stylesheet"], style').forEach((n) => win.document.head.appendChild(n.cloneNode(true)));
  win.document.documentElement.className = document.documentElement.className;
  for (const a of document.documentElement.getAttributeNames()) if (a.startsWith('data-')) win.document.documentElement.setAttribute(a, document.documentElement.getAttribute(a));
  win.document.body.style.cssText = 'margin:0;height:100vh;overflow:hidden;background:#0f172a;color:#fff;';
}

export async function openFloat(kind, { width = 380, height = 300 } = {}) {
  if (!canFloat()) return null;
  if (current?.kind === kind) return current.win;
  if (current) current.win.close();
  try {
    const win = await window.documentPictureInPicture.requestWindow({ width, height });
    copyStyles(win);
    win.document.title = kind === 'meet' ? 'Sellspark meeting' : 'Sellspark call';
    current = { kind, win };
    win.addEventListener('pagehide', () => { if (current?.win === win) { current = null; emit(); } });
    emit();
    return win;
  } catch {
    return null;   // not allowed right now (no click) — the Pop out button still works
  }
}

export function closeFloat(kind) {
  if (current && (!kind || current.kind === kind)) { const { win } = current; current = null; emit(); win.close(); }
}

// back to the page: close the small window and bring the tab forward
export function backToPage(kind) {
  closeFloat(kind);
  try { window.focus(); } catch { /* the browser decides */ }
}

// pop out by itself when the person leaves the tab (browser's automatic picture-in-picture)
export function useAutoFloat(kind, on, size) {
  useEffect(() => {
    if (!on || !canFloat() || !navigator.mediaSession?.setActionHandler) return undefined;
    try { navigator.mediaSession.setActionHandler('enterpictureinpicture', () => { openFloat(kind, size); }); } catch { return undefined; }
    return () => { try { navigator.mediaSession.setActionHandler('enterpictureinpicture', null); } catch { /* older browser */ } };
  }, [kind, on]);   // eslint-disable-line react-hooks/exhaustive-deps
  // the meeting / call ended → close its window
  useEffect(() => { if (!on) closeFloat(kind); }, [kind, on]);
}

export function FloatPortal({ win, children }) {
  return createPortal(<div className="flex h-screen flex-col overflow-hidden bg-slate-900 text-white">{children}</div>, win.document.body);
}
