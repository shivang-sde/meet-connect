// ─────────────────────────────────────────────────────────────
// src/pwa.js  —  installable app (PWA): Sellspark Connect
// ─────────────────────────────────────────────────────────────
// setupPwa()        sets the manifest / title / icons for the page,
//                   and registers /sw.js (production builds only)
// useInstallPrompt  { canInstall, install } for an "Install app" button
//                   (Chrome / Edge / Android; on iPhone: Share → Add to Home Screen)
// ─────────────────────────────────────────────────────────────

import { useEffect, useState } from 'react';

function setLink(rel, href) {
  let el = document.querySelector(`link[rel="${rel}"]`);
  if (!el) { el = document.createElement('link'); el.rel = rel; document.head.appendChild(el); }
  if (el.getAttribute('href') !== href) el.setAttribute('href', href);
}
function setMeta(name, content) {
  let el = document.querySelector(`meta[name="${name}"]`);
  if (!el) { el = document.createElement('meta'); el.name = name; document.head.appendChild(el); }
  el.content = content;
}

// The page's app identity: always Sellspark Connect
const APP = { manifest: '/manifest.webmanifest', icon: 'chat', theme: '#059669', title: 'Sellspark Connect' };
export function applyAppIdentity() {
  setLink('manifest', APP.manifest);
  setLink('apple-touch-icon', `/icons/${APP.icon}-apple-180.png`);
  setLink('icon', `/icons/${APP.icon}-32.png`);
  setMeta('theme-color', APP.theme);
  setMeta('apple-mobile-web-app-title', APP.title);
}

// "Install app" — the browser's offer, kept until used
let deferred = null;
const listeners = new Set();
const notify = () => listeners.forEach((fn) => fn());

export function setupPwa() {
  applyAppIdentity();
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; notify(); });
  window.addEventListener('appinstalled', () => { deferred = null; notify(); });
  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {}); });
  }
}

export const isInstalledApp = () => window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;

export function useInstallPrompt() {
  const [, tick] = useState(0);
  useEffect(() => {
    const fn = () => tick((n) => n + 1);
    listeners.add(fn);
    return () => listeners.delete(fn);
  }, []);
  return {
    canInstall: !!deferred && !isInstalledApp(),
    install: async () => {
      if (!deferred) return false;
      const e = deferred;
      deferred = null; notify();
      e.prompt();
      const { outcome } = await e.userChoice;
      return outcome === 'accepted';
    },
  };
}
