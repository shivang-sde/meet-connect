// ─────────────────────────────────────────────────────────────
// sw.js  —  service worker for the installable Sellspark Connect app
// ─────────────────────────────────────────────────────────────
//   /assets/*   built files (hashed names, never change) — from the cache
//               first, so the app opens fast
//   icons, manifests — cache, refreshed in the background
//   pages       always from the network; when there is no connection,
//               a small "You're offline" page
//   /api/*, uploads, attachments — NEVER cached (personal data stays on
//               the server, not on the device)
// Change VERSION to drop everything cached by an older worker.
// ─────────────────────────────────────────────────────────────

const VERSION = 'allatone-connect-v1';
const STATIC = `${VERSION}-static`;
const ASSETS = `${VERSION}-assets`;
const MAX_ASSETS = 300;
const PRECACHE = [
  '/offline.html',
  '/icons/chat-192.png',
  '/manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(STATIC).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (!key.startsWith(VERSION)) await caches.delete(key);
    await self.clients.claim();
  })());
});

async function trim(cache) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - MAX_ASSETS; i += 1) await cache.delete(keys[i]);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;                       // fonts, other hosts: browser as usual
  if (/^\/(api|uploads|downloads)\//.test(url.pathname)) return;         // never cache data / downloads

  // Pages: network; offline → the offline page
  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).catch(async () => (await caches.match('/offline.html')) || Response.error()));
    return;
  }

  // Built files: cache first (their names change when they change)
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith((async () => {
      const cache = await caches.open(ASSETS);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok && res.type === 'basic') { cache.put(req, res.clone()); trim(cache); }
      return res;
    })());
    return;
  }

  // Icons + manifests: cached copy now, fresh copy for next time
  if (url.pathname.startsWith('/icons/') || url.pathname.endsWith('.webmanifest')) {
    event.respondWith((async () => {
      const cache = await caches.open(STATIC);
      const hit = await cache.match(req);
      const fresh = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => hit);
      return hit || fresh;
    })());
  }
});
