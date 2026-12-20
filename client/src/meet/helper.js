// ─────────────────────────────────────────────────────────────
// src/meet/helper.js  —  talks to the Sellspark Helper on this PC
// ─────────────────────────────────────────────────────────────
// The Windows helper (allatone-desktop-helper) listens on ws://127.0.0.1:47310
// and only accepts the HRMS site. The presenter's page:
//   connectHelper()        → its hello ({ v, monitors }) or null (not installed / not running)
//   helperRequest(m, [...]) → send and wait for one of the replies
//   helperSend(m)           → input from the controller (m, d, u, w, k, rel)
//   onHelper(fn)            → 'stopped' (Stop / Ctrl+Alt+Q on the PC), 'closed'
// In the Sellspark desktop app the same calls go to the app itself
// (window.allatoneDesktop.control) — no separate helper needed.
// Control session store (who controls whom) — useControlSession().
// ─────────────────────────────────────────────────────────────

import { useSyncExternalStore } from 'react';
import { HRMS_URL } from '../utils/connectMode';

// the installers are published with Sellspark HRMS
const MEET_URL = 'https://meet.sellspark.in';
export const HELPER_DOWNLOAD = `${MEET_URL}/downloads/SellsparkHelperSetup.exe`;
// Sellspark for Windows — one install: the app, and take control (also for HRMS in a browser while it runs)
export const DESKTOP_DOWNLOAD = import.meta.env.VITE_CONNECT_SETUP_URL || '/downloads/Sellspark-Connect-Setup.exe';

// Open an installer link only when the file really exists (not an HTML fallback).
export async function openInstallerDownload(url) {
  try {
    const res = await fetch(url, { method: 'HEAD' });
    const type = String(res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok || type.includes('text/html')) return false;
  } catch {
    return false;
  }
  window.open(url, '_blank', 'noopener');
  return true;
}
const URL = 'ws://127.0.0.1:47310/';
let ws = null;
let hello = null;
const listeners = new Set();
const app = () => (typeof window !== 'undefined' ? window.allatoneDesktop?.control : null);
let appBridged = false;

export function connectHelper(timeout = 2500) {
  if (app()) {
    if (!appBridged) { appBridged = true; app().onEvent((m) => listeners.forEach((f) => f(m))); }
    return Promise.resolve({ t: 'hello', v: window.allatoneDesktop.version || 'app', builtIn: true });
  }
  if (ws && ws.readyState === 1 && hello) return Promise.resolve(hello);
  return new Promise((resolve) => {
    let done = false;
    let s;
    try { s = new WebSocket(URL); } catch { resolve(null); return; }
    const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
    const t = setTimeout(() => { try { s.close(); } catch { /* */ } finish(null); }, timeout);
    s.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'hello' && !done) { ws = s; hello = m; finish(m); return; }
      listeners.forEach((f) => f(m));
    };
    s.onerror = () => finish(null);
    s.onclose = () => { if (ws === s) { ws = null; hello = null; listeners.forEach((f) => f({ t: 'closed' })); } finish(null); };
  });
}
export const helperSend = (m) => {
  if (app()) { if (m.t === 'disarm') app().disarm(); else app().input(m); return; }
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(m));
};
export const onHelper = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
export function helperRequest(m, replies, timeout = 3000) {
  if (app() && m.t === 'arm') return app().arm(m.by, m.w, m.h).catch(() => null);
  return new Promise((resolve) => {
    const off = onHelper((r) => { if (replies.includes(r.t)) { off(); clearTimeout(t); resolve(r); } });
    const t = setTimeout(() => { off(); resolve(null); }, timeout);
    helperSend(m);
  });
}

// ── control session: { role: 'controller' | 'presenter', peer: { identity, name } } | null ──
let session = null;
const subs = new Set();
export const controlSession = {
  get: () => session,
  set: (s) => { session = s; subs.forEach((f) => f()); },
  clear: () => { session = null; subs.forEach((f) => f()); },
};
export const useControlSession = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => session);
