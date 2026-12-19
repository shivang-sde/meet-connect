// ─────────────────────────────────────────────────────────────
// src/utils/connectMode.js  —  Sellspark Connect is the whole app
// ─────────────────────────────────────────────────────────────
// This codebase is only Sellspark Connect: sign-in, /chatapp (chat, calls,
// meetings), meeting links and alert calls. Any other HRMS page opens in
// Sellspark HRMS (a new tab / the Sellspark app) instead — see ConnectElsewhere.
// Same exports as the HRMS app's module, so the shared Connect code works as is.
// ─────────────────────────────────────────────────────────────

export const CONNECT_HOST = true;
// the "Sellspark Connect" Windows app (its user agent says SellsparkConnect/<v>)
export const CONNECT_DESKTOP = typeof navigator !== 'undefined' && /AllatoneConnect\//.test(navigator.userAgent);
export const CONNECT_ONLY = true;

// where Sellspark HRMS lives (VITE_HRMS_URL to name another)
export const HRMS_URL = (import.meta.env.VITE_HRMS_URL || 'https://hrms.sellspark.in').replace(/\/$/, '');

// HRMS chat links (/chat?…, /portal/chat, /intern/chat) are the same chat here
export const CHAT_PATH = /^\/(portal\/|intern\/)?chat\/?$/;
// the start pages: Connect's own home
export const HOME_PATH = /^\/(home|dashboard|portal|intern|vendor)?\/?$/;

export function openInHrms(path) {
  const url = `${HRMS_URL}${path.startsWith('/') ? path : `/${path}`}`;
  window.open(url, '_blank', 'noopener');
}
