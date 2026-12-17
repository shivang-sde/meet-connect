// ─────────────────────────────────────────────────────────────
// src/meet/frameSession.js  —  a meeting / call inside an app window (taskbar layout)
// ─────────────────────────────────────────────────────────────
// In the taskbar layout every app runs in its own frame (WindowManager). A
// meeting or call started in Sellspark Connect lives in that frame, so when its
// window is minimised or another app covers it, the window manager keeps the
// frame on screen as a small floating box instead of hiding it — and tells the
// page to fill that box with the small meeting / call (like the desktop app's
// mini window). "Back" in the small box brings the window back.
//   reportSession(kind, live)   the frame → the window manager: a meeting / call is on
//   useFrameFill()              the window manager → the frame: you're the small box now
//   expandFrame()               the small box's "Back" → bring my window back
// ─────────────────────────────────────────────────────────────

import { useSyncExternalStore } from 'react';

export const IN_FRAME = typeof window !== 'undefined' && window.self !== window.top;
const ORIGIN = typeof window !== 'undefined' ? window.location.origin : '*';

let fill = false;
const subs = new Set();
if (IN_FRAME) {
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || e.origin !== ORIGIN || e.data?.type !== 'allatone:frame-fill') return;
    if (fill !== !!e.data.on) { fill = !!e.data.on; subs.forEach((f) => f()); }
  });
}
export const useFrameFill = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => fill);
export const frameFill = () => fill;

const live = { meet: false, call: false };
export function reportSession(kind, on) {
  if (!IN_FRAME) return;
  live[kind] = !!on;
  try { window.parent.postMessage({ type: 'allatone:session', live: live.meet || live.call }, ORIGIN); } catch { /* */ }
}
export function expandFrame() {
  if (!IN_FRAME) return;
  try { window.parent.postMessage({ type: 'allatone:session-expand' }, ORIGIN); } catch { /* */ }
}

// Sellspark for Windows, taskbar layout: a page in an app window reaches the app's
// mini window + mute key (window.top.allatoneDesktop.session) — only that: incoming-call
// cards and meeting windows stay with the main page (it has its own call layer)
export function frameDesk() {
  if (!IN_FRAME) return null;
  try { const d = window.top.allatoneDesktop; return d?.session ? { session: d.session, version: d.version } : null; } catch { return null; }
}
