// ─────────────────────────────────────────────────────────────
// Outlook and WhatsApp Web as Allatone windows / inside the page (they can't be framed in a web page)
// ─────────────────────────────────────────────────────────────
//   open(key)  'outlook' | 'whatsapp' → its own window (one each; opening again brings it forward)
//   embed(win, key, rect, on)   inside the Allatone page (1.8): a live view placed over the page's
//              area (rect = CSS px of the main window's page); on=false hides it (it stays signed in
//              and where it was, so coming back is instant). A web page can't frame these sites,
//              the app can — the view sits on top of the page, so the page hides it while its own
//              menus / dialogs are open.
// Each has its own saved sign-in (partition persist:webapp-<key>) — separate from HRMS
// and from each other; signed in once, it stays signed in. The windows identify as plain
// Chrome (Google refuses sign-in in "embedded" browsers). Sign-in pop-ups, attachments
// and previews of the same service open inside; any other link opens in the normal browser.
// Camera / microphone / notifications for these sites are allowed only when asked
// (Outlook calls, WhatsApp / Outlook desktop alerts) — nothing for any other site.
// Downloads, however the site starts them (a link, window.open of a file, the browser's "save
// file" API), in the page, a frame or a pop-up (WhatsApp's PDF viewer), land in Downloads with a
// "Download finished" notice; a name in use gets " (1)". webapp-downloads.log (app data folder)
// says what happened — no file contents; Ctrl+Shift+I opens the site's console.
// ─────────────────────────────────────────────────────────────

const { BrowserWindow, WebContentsView, session, shell, Notification, app } = require('electron');
const path = require('path');

const APPS = {
  outlook: { title: 'Outlook', url: 'https://outlook.office.com/mail/', hosts: /(^|\.)(office\.com|office365\.com|outlook\.com|live\.com|microsoft\.com|microsoftonline\.com|msauth\.net|msftauth\.net|sharepoint\.com|onedrive\.com|live\.net|skype\.com)$/i },
  // WhatsApp Web: linked once with the phone (QR code); its notifications show as Windows notifications
  whatsapp: { title: 'WhatsApp', url: 'https://web.whatsapp.com/', hosts: /(^|\.)(whatsapp\.com|whatsapp\.net)$/i },
};
const wins = new Map();
const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
const fs = require('fs');
const diag = (...a) => { try { fs.appendFileSync(path.join(app.getPath('userData'), 'webapp-downloads.log'), `${new Date().toISOString()} ${a.join(' ')}\n`); } catch { /* */ } };
const where = (u) => { try { const x = new URL(String(u).replace(/^blob:/, '')); return `${String(u).startsWith('blob:') ? 'blob ' : ''}${x.hostname}${x.pathname.slice(0, 40)}`; } catch { return String(u).slice(0, 40); } };
function freeDownload(name) {
  const dir = app.getPath('downloads');
  const ext = path.extname(name); const base = name.slice(0, name.length - ext.length);
  let p = path.join(dir, name); let i = 1;
  while (fs.existsSync(p)) { p = path.join(dir, `${base} (${i})${ext}`); i += 1; }
  return p;
}
// sites save files with the browser's "save file" API, which needs a file-access permission and a
// Windows dialog: here it collects the file and hands it to the normal download instead
const SAVE_API = `(() => {
  if (window.__allatoneSave) return; window.__allatoneSave = true;
  window.showSaveFilePicker = async (o = {}) => {
    const name = o.suggestedName || 'download'; let parts = [];
    const handle = { kind: 'file', name,
      queryPermission: async () => 'granted', requestPermission: async () => 'granted', isSameEntry: async () => false,
      getFile: async () => new File(parts, name),
      createWritable: async () => {
        parts = [];
        const out = new WritableStream({
          write(d) { if (d && d.type === 'write') parts.push(d.data); else if (!(d && (d.type === 'seek' || d.type === 'truncate'))) parts.push(d); },
          close() {
            const u = URL.createObjectURL(new Blob(parts)); const a = document.createElement('a');
            a.href = u; a.download = name; document.documentElement.append(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(u), 60000);
          },
        });
        const put = (d) => { const w = out.getWriter(); return w.write(d).finally(() => w.releaseLock()); };
        out.write = put; out.seek = async () => {}; out.truncate = async () => {};
        return out;
      } };
    return handle;
  };
})()`;

// a normal Chrome on Windows (no "Electron" / app tokens) — Google blocks sign-in otherwise
const chromeUA = () => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`;

// A file coming down: the page shows a progress line (embedded), the taskbar button and the site's own
// window title show the percent. hooks.onDownload is set by main.js; the page gets { id, key, name, received, total, state }.
const hooks = { onDownload: null };
const downloading = new Map();
let nextDownload = 1;
function trackDownload(key, item) {
  const id = nextDownload++;
  const name = path.basename(item.getSavePath());
  const own = () => { const w = wins.get(key); return w && !w.isDestroyed() ? w : null; };
  const baseTitle = APPS[key]?.title || 'Allatone';
  downloading.set(id, item);
  let last = 0;
  const tell = (state) => {
    const total = item.getTotalBytes(); const received = item.getReceivedBytes();
    try { hooks.onDownload?.({ id, key, name, received, total, state }); } catch { /* the page may be gone */ }
    const w = own();
    if (!w) return;
    if (state === 'progressing') { w.setProgressBar(total > 0 ? received / total : 2); w.setTitle(`${total > 0 ? `${Math.round((received / total) * 100)}%` : 'Downloading'} · ${name}`); }
    else { w.setProgressBar(-1); w.setTitle(baseTitle); }
  };
  item.on('updated', (_ev, st) => {
    if (st !== 'progressing') return;
    if (Date.now() - last < 250) return;
    last = Date.now();
    tell('progressing');
  });
  item.once('done', (_ev, st) => { downloading.delete(id); tell(st); });
  tell('progressing');
}
function cancelDownload(id) { const it = downloading.get(Number(id)); if (it) it.cancel(); return !!it; }

function sessionFor(key, icon) {
  const ses = session.fromPartition(`persist:webapp-${key}`);
  if (ses.__allatone) return ses;
  ses.__allatone = true;
  ses.setUserAgent(chromeUA());
  const ok = (u) => APPS[key].hosts.test(hostOf(u));
  const ALLOW = ['media', 'notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'fileSystem'];
  ses.setPermissionRequestHandler((wc, perm, cb, d) => { const yes = ok(d.requestingUrl || wc.getURL()) && ALLOW.includes(perm); if (!yes || perm === 'fileSystem') diag(key, 'permission', perm, yes ? 'allowed' : 'refused'); cb(yes); });
  ses.setPermissionCheckHandler((_wc, perm, origin) => ok(origin) && ALLOW.includes(perm));
  ses.on('will-download', (_e, item) => {
    item.setSavePath(freeDownload(item.getFilename() || 'download'));
    trackDownload(key, item);
    diag(key, 'download start', where(item.getURL()), item.getMimeType(), `${item.getTotalBytes()} bytes`, '→', path.basename(item.getSavePath()));
    item.once('done', (_ev, state) => {
      diag(key, 'download', state, `${item.getReceivedBytes()} bytes`, path.basename(item.getSavePath()));
      if (state !== 'completed') return;
      const n = new Notification({ title: 'Download finished', body: path.basename(item.getSavePath()), icon });
      n.on('click', () => shell.showItemInFolder(item.getSavePath()));
      n.show();
    });
  });
  return ses;
}

// the same service (sign-in, attachments, previews) opens inside — anything else in the browser;
// Ctrl + / - / 0 zoom, F5 reload (like a browser)
function wire(wc, key, ses, icon) {
  const a = APPS[key];
  wc.setUserAgent(chromeUA());
  // the page and every frame in it (a PDF viewer page is its own frame)
  const inject = () => {
    let frames = []; try { frames = wc.mainFrame.framesInSubtree; } catch { return; }
    for (const f of frames) if (a.hosts.test(hostOf(f.url)) || /^(about:|blob:)/.test(f.url || '')) f.executeJavaScript(SAVE_API).catch(() => {});
  };
  wc.on('dom-ready', inject);
  wc.on('did-frame-finish-load', inject);
  wc.on('did-create-window', (child) => wire(child.webContents, key, ses, icon));   // a pop-up of the same service: the same rules
  wc.on('console-message', (d) => { if (/download|showSaveFilePicker|NotAllowedError|SecurityError|AbortError/i.test(d.message || '')) diag(key, 'console', String(d.message).slice(0, 200)); });
  wc.setWindowOpenHandler(({ url }) => {
    // a file the site made itself, opened in a new window: download it
    if (url.startsWith('blob:') && a.hosts.test(hostOf(url.slice(5)))) { diag(key, 'window.open file', where(url)); wc.downloadURL(url); return { action: 'deny' }; }
    if (!a.hosts.test(hostOf(url))) diag(key, 'window.open elsewhere', where(url));
    if (a.hosts.test(hostOf(url))) return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, icon, webPreferences: { session: ses, contextIsolation: true, sandbox: true } } };
    if (/^https?:|^mailto:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => { if (!a.hosts.test(hostOf(url)) && /^https?:/.test(url)) { e.preventDefault(); shell.openExternal(url); } });
  wc.on('before-input-event', (e, i) => {
    const c = i.control || i.meta;
    if (i.type !== 'keyDown') return;
    if (c && i.shift && i.key.toLowerCase() === 'i') { wc.toggleDevTools(); e.preventDefault(); return; }
    if (i.key === 'F5' || (c && i.key.toLowerCase() === 'r')) { wc.reload(); e.preventDefault(); }
    else if (c && (i.key === '=' || i.key === '+')) { wc.setZoomLevel(wc.getZoomLevel() + 0.5); e.preventDefault(); }
    else if (c && i.key === '-') { wc.setZoomLevel(wc.getZoomLevel() - 0.5); e.preventDefault(); }
    else if (c && i.key === '0') { wc.setZoomLevel(0); e.preventDefault(); }
  });
}

function open(key, { icon, log = () => {} } = {}) {
  const a = APPS[key];
  if (!a) return false;
  const have = wins.get(key);
  if (have && !have.isDestroyed()) { if (have.isMinimized()) have.restore(); have.show(); have.focus(); return true; }
  const ses = sessionFor(key, icon);
  const w = new BrowserWindow({
    width: 1280, height: 860, minWidth: 640, minHeight: 480, show: false, icon, autoHideMenuBar: true, backgroundColor: '#ffffff',
    title: `${a.title} · Allatone`,
    webPreferences: { session: ses, contextIsolation: true, sandbox: true, spellcheck: true },
  });
  w.setMenuBarVisibility(false);
  if (app.isPackaged && process.platform === 'win32') w.setAppDetails({ appId: 'in.allatone.desktop', appIconPath: process.execPath, appIconIndex: 0 });
  const wc = w.webContents;
  wire(wc, key, ses, icon);
  w.on('page-title-updated', (e, t) => { e.preventDefault(); w.setTitle(`${t ? `${t} · ` : ''}${a.title} · Allatone`.replace(`${a.title} · ${a.title}`, a.title)); });
  w.once('ready-to-show', () => { w.show(); w.focus(); });
  w.on('closed', () => { if (wins.get(key) === w) wins.delete(key); });
  wins.set(key, w);
  w.loadURL(a.url, { userAgent: chromeUA() });
  log('web app', key);
  return true;
}

// ── inside the Allatone page ──
const views = new Map();   // key -> { view, host, shown }
function embed(host, key, rect, on, { icon, log = () => {} } = {}) {
  const a = APPS[key];
  if (!a || !host || host.isDestroyed()) return false;
  let v = views.get(key);
  if (v && (v.host !== host || v.view.webContents.isDestroyed())) { try { v.host.contentView.removeChildView(v.view); } catch { /* */ } views.delete(key); v = null; }
  if (!v) {
    if (!on) return true;
    const ses = sessionFor(key, icon);
    const view = new WebContentsView({ webPreferences: { session: ses, contextIsolation: true, sandbox: true, spellcheck: true } });
    view.setBackgroundColor('#ffffff');
    wire(view.webContents, key, ses, icon);
    view.webContents.loadURL(a.url, { userAgent: chromeUA() });
    v = { view, host, shown: false };
    views.set(key, v);
    host.on('closed', () => { if (views.get(key) === v) views.delete(key); });
    log('web app embedded', key);
  }
  if (!on || !rect || rect.w < 20 || rect.h < 20) {
    if (v.shown) { try { host.contentView.removeChildView(v.view); } catch { /* */ } v.shown = false; }
    return true;
  }
  // the page's CSS pixels -> the window's (its zoom)
  const z = host.webContents.getZoomFactor() || 1;
  const [cw, ch] = host.getContentSize();
  const x = Math.max(0, Math.round(rect.x * z)); const y = Math.max(0, Math.round(rect.y * z));
  const bounds = { x, y, width: Math.max(1, Math.min(cw - x, Math.round(rect.w * z))), height: Math.max(1, Math.min(ch - y, Math.round(rect.h * z))) };
  if (!v.shown) { host.contentView.addChildView(v.view); v.shown = true; }
  v.view.setBounds(bounds);
  return true;
}
function command(key, what) {
  const v = views.get(key);
  if (!v || v.view.webContents.isDestroyed()) return false;
  if (what === 'reload') v.view.webContents.reload();
  if (what === 'back' && v.view.webContents.navigationHistory?.canGoBack()) v.view.webContents.navigationHistory.goBack();
  return true;
}
// the main page reloaded / went elsewhere: every embedded view off (the page puts them back)
function hideAll(host) { for (const v of views.values()) if (v.host === host && v.shown) { try { host.contentView.removeChildView(v.view); } catch { /* */ } v.shown = false; } }

module.exports = { open, embed, command, hideAll, APPS, hooks, cancelDownload, _sessionFor: sessionFor };
