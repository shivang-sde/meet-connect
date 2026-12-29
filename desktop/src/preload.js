// ─────────────────────────────────────────────────────────────
// Runs inside the HRMS page (the app's window), isolated from it.
//   window.allatoneDesktop   { isDesktop, version, focus() } — the web app can
//                            tell it runs in the desktop app
//   every 30 s (and when the window comes back): unread messages + bell →
//   the tray and the taskbar badge; new bell notifications → Windows notifications
// Uses the page's own sign-in (same site, its cookies).
// ─────────────────────────────────────────────────────────────

const { contextBridge, ipcRenderer } = require('electron');

const version = (navigator.userAgent.match(/AllatoneDesktop\/([\d.]+)/) || [])[1] || '';
contextBridge.exposeInMainWorld('allatoneDesktop', {
  isDesktop: true,
  version,
  app: /AllatoneConnect\//.test(navigator.userAgent) ? 'connect' : 'allatone',   // which Windows app this is
  focus: () => ipcRenderer.send('desktop:focus'),
  // HRMS light / dark (ThemeContext tells us) → the app's own small windows
  setTheme: (t) => ipcRenderer.send('desktop:theme', t === 'dark' ? 'dark' : 'light'),
  // take control, built in (the meeting page uses this instead of the separate helper)
  control: {
    available: true,
    arm: (by, w, h) => ipcRenderer.invoke('control:arm', { by, w, h }),
    disarm: () => ipcRenderer.invoke('control:disarm'),
    input: (m) => ipcRenderer.send('control:input', m),
    onEvent: (fn) => { const h = (_e, m) => fn(m); ipcRenderer.on('control:event', h); return () => ipcRenderer.removeListener('control:event', h); },
  },
  // incoming calls / meeting ring-ins → the app's card on top (answers come back via onAction)
  call: {
    incoming: (info) => ipcRenderer.send('call:incoming', info),
    clear: (id) => ipcRenderer.send('call:clear', id),
    onAction: (fn) => { const h = (_e, a) => fn(a); ipcRenderer.on('call:action', h); return () => ipcRenderer.removeListener('call:action', h); },
  },
  // in a meeting / call: mini window, Ctrl+Shift+M
  session: {
    state: (s) => ipcRenderer.send('session:state', s),
    mic: (on) => ipcRenderer.send('session:mic', on),
    mini: (v) => ipcRenderer.send('session:mini', v),
    ask: (info) => ipcRenderer.invoke('session:ask', info),      // a card on top of every program → 'allow' | 'decline' | null
    askClear: (id) => ipcRenderer.send('session:ask-clear', id),  // answered in the page → the card goes
    onMini: (fn) => { const h = (_e, v) => fn(v); ipcRenderer.on('session:mini', h); return () => ipcRenderer.removeListener('session:mini', h); },
    onToggleMic: (fn) => { const h = () => fn(); ipcRenderer.on('session:toggle-mic', h); return () => ipcRenderer.removeListener('session:toggle-mic', h); },
  },
  // Outlook / Gmail as Allatone windows: webapps.open('outlook' | 'gmail') → true when opened
  // 1.9: Open on this PC — an HRMS file is saved in Downloads\Allatone and opened with its Windows
  // program (programs / scripts are only shown in their folder) → { ok, path, shown, error }
  files: {
    open: (url, name) => ipcRenderer.invoke('files:open', { url, name }),
    showFolder: () => ipcRenderer.invoke('files:show'),
  },
  // 1.9.5: print preview as a PDF window (Windows 11's dialog can't preview for apps)
  print: {
    html: (html, title) => ipcRenderer.invoke('print:html', { html: String(html || ''), title: String(title || '') }),
    page: (title) => ipcRenderer.invoke('print:page', { title: String(title || '') }),
  },
  webapps: {
    open: (key) => ipcRenderer.invoke('webapp:open', key),
    // 1.8: inside the page - rect in CSS px of the main window; on=false hides it (kept signed in)
    embed: (key, rect, on) => ipcRenderer.send('webapp:embed', { key, rect, on }),
    command: (key, what) => ipcRenderer.send('webapp:command', { key, what }),   // 'reload' / 'back'
    // 1.9.4: a file coming down inside the site → { id, key, name, received, total, state }; returns "stop listening"
    onDownload: (fn) => { const h = (_e, p) => fn(p); ipcRenderer.on('webapp:download', h); return () => ipcRenderer.removeListener('webapp:download', h); },
    cancelDownload: (id) => ipcRenderer.send('webapp:download-cancel', id),
  },
  // a meeting in its own window (the main window stays free for HRMS)
  meeting: {
    open: (p) => ipcRenderer.send('meeting:open', p),          // main window → open the meeting window with this room
    payload: () => ipcRenderer.invoke('meeting:payload'),       // the meeting window asks for its room
    ended: () => ipcRenderer.send('meeting:ended'),             // the meeting window: left → close it
    focus: () => ipcRenderer.send('meeting:focus'),
    current: () => ipcRenderer.invoke('meeting:current'),         // main window after a reload: the meeting still open in its window             // main window: bring the meeting forward
    leave: () => ipcRenderer.send('meeting:leave'),             // main window: leave (closes the meeting window)
    onClosed: (fn) => { const h = (_e, id) => fn(id); ipcRenderer.on('meeting:closed', h); return () => ipcRenderer.removeListener('meeting:closed', h); },
  },
  // app updates: state · check · install (one click: silent, reopens here) · onChange
  update: {
    state: () => ipcRenderer.invoke('update:state'),
    check: () => ipcRenderer.invoke('update:check'),
    install: () => ipcRenderer.invoke('update:install'),
    onChange: (fn) => { const h = (_e, u) => fn(u); ipcRenderer.on('desktop:update', h); return () => ipcRenderer.removeListener('desktop:update', h); },
  },
  // tests only — the app ignores these unless started with --test-hooks
  test: { minimize: () => ipcRenderer.send('test:minimize'), hide: () => ipcRenderer.send('test:hide'), muteKey: () => ipcRenderer.send('test:mute-key') },
  // desktop source sign-in (HRMS / CRM) via system browser + deep link
  auth: {
    start: (source) => ipcRenderer.invoke('desktop-auth:start', String(source || '')),
    cancel: () => ipcRenderer.invoke('desktop-auth:cancel'),
    onEvent: (fn) => { const h = (_e, m) => fn(m); ipcRenderer.on('desktop:auth', h); return () => ipcRenderer.removeListener('desktop:auth', h); },
  },
});

if (/^https?:$/.test(location.protocol) && window === window.top) {
  const seen = new Set();
  let primed = false;
  let lastTotal = -1;

  const get = async (p) => {
    const r = await fetch(p, { credentials: 'include', headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error(String(r.status));
    return (await r.json()).data;
  };

  // red circle with the number, for the taskbar icon
  function badge(n) {
    try {
      const c = document.createElement('canvas'); c.width = 32; c.height = 32;
      const g = c.getContext('2d');
      g.fillStyle = '#e11d48'; g.beginPath(); g.arc(16, 16, 15, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#fff'; g.font = `bold ${n > 99 ? 12 : n > 9 ? 16 : 19}px Segoe UI, Arial`; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(n > 99 ? '99+' : String(n), 16, 17);
      return c.toDataURL('image/png');
    } catch { return null; }
  }

  async function poll() {
    if (/^\/(login|forgot|reset|careers|meet\/[^/]+\/guest)/.test(location.pathname)) return;
    let chat = 0, bell = 0;
    try { const c = await get('/api/chat/unread'); chat = Number(c.total ?? c.unread ?? 0); } catch (e) { if (e.message === '401') return; }
    try { const b = await get('/api/notifications/unread-count'); bell = Number(b.count ?? 0); } catch (e) { if (e.message === '401') return; }
    const total = chat + bell;
    if (total !== lastTotal) { lastTotal = total; ipcRenderer.send('desktop:unread', { total, chat, bell, badge: total ? badge(total) : null }); }
    // new bell notifications → Windows notifications (not the ones already there at start)
    try {
      const list = (await get('/api/notifications?limit=10&status=unread')).notifications || [];
      for (const n of list.slice().reverse()) {
        if (seen.has(n.id)) continue;
        seen.add(n.id);
        if (primed) ipcRenderer.send('desktop:notify', { title: n.title, body: n.message || '', link: n.link || '/notifications' });
      }
      primed = true;
    } catch { /* not signed in yet */ }
  }

  // HRMS light / dark → the app's own small windows (control bar, call card, picker)
  const sendTheme = () => ipcRenderer.send('desktop:theme', document.documentElement.dataset.theme === 'dark' || document.documentElement.style.colorScheme === 'dark' ? 'dark' : 'light');
  window.addEventListener('DOMContentLoaded', () => {
    sendTheme();
    new MutationObserver(sendTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style', 'class'] });
    setTimeout(poll, 4000);
    setInterval(poll, 30000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') poll(); });
  });
}
