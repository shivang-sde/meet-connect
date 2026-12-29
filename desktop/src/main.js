// ─────────────────────────────────────────────────────────────
// Sellspark Connect for Windows — the desktop app (Electron)
// ─────────────────────────────────────────────────────────────
// Sellspark Connect (chat, calls, meetings) on its own: https://meet.sellspark.in
// plus what a browser can't do:
//   • tray icon with the unread count; closing the window keeps it running there
//   • Windows notifications · taskbar badge · starts with Windows (tray menu switch)
//   • one copy only; allatone-connect://meet/<code> and allatone-connect://open/<path> links
//   • screen sharing with its own picker; take control built in (control.js)
//   • calls like Teams (calls.js): incoming-call card on top, mini meeting window,
//     Ctrl+Shift+M mute from any app
//   • updates itself from https://meet.sellspark.in/downloads/ (every hour; one click
//     installs and reopens on the same page, or at the next quit)
// Sellspark HRMS pages (hrms.sellspark.in) open in their own app when installed,
// otherwise in the normal browser. Other websites → the normal browser.
//   --url=<site>       another Connect site (testing: --url=http://localhost:5190)
//   --hrms-url=<site>  where HRMS is (default https://hrms.sellspark.in)
//   --hidden           start in the tray (used when Windows starts)
//   --update-url=<folder>  check another update folder (testing)
//   --control-dry-run · --test-hooks   (testing)
// ─────────────────────────────────────────────────────────────

const { app, BrowserWindow, Tray, Menu, Notification, nativeImage, shell, session, ipcMain, desktopCapturer, dialog, screen, globalShortcut, safeStorage } = require('electron');
const { Control } = require('./control');
const { Calls } = require('./calls');
const { startBridge } = require('./bridge');
const { createDesktopAuth } = require('./desktopAuth');
const { isMeetingActive } = require('./updateGuard');
// light / dark, as chosen in HRMS (the page tells us) — for the app's own small windows
let theme = 'light';
const getTheme = () => theme;
const path = require('path');
const fs = require('fs');

const PKG = (() => { try { return require('../package.json'); } catch { return {}; } })();
const CONNECT = true;   // this codebase is Sellspark Connect only
const NAME = CONNECT ? 'Sellspark Connect' : 'Sellpark';
const APP_ID = CONNECT ? 'in.allatone.connect' : 'in.allatone.desktop';
const SCHEME = CONNECT ? 'allatone-connect' : 'allatone';
const HOME = CONNECT ? '/chatapp' : '/home';
// the pages Allatone Connect shows itself; anything else in HRMS opens in Allatone / the browser
const CONNECT_PAGE = /^\/($|home\/?$|(portal\/|intern\/)?chat\/?$|chatapp|login|forgot-password|reset-password|meet\/|meet-window|meeting-response\/|s\/|alert-call\/|downloads\/|api\/)/;
const arg = (k) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').split('=').slice(1).join('=');
const APP_URL = (arg('url') || process.env.SELLPARK_CONNECT_URL || process.env.ALLATONE_CONNECT_URL || 'https://meet.sellspark.in').replace(/\/$/, '');
const HRMS_ORIGIN = new URL(arg('hrms-url') || process.env.SELLPARK_HRMS_URL || process.env.ALLATONE_URL || 'https://hrms.sellspark.in').origin;
const CRM_URL = (arg('crm-url') || process.env.SELLPARK_CRM_URL || process.env.ALLATONE_CRM_URL || 'https://sparkcrm.sellspark.in').replace(/\/$/, '');
const ORIGIN = new URL(APP_URL).origin;
// every window identifies as plain Chrome (no "Electron" / "Allatone" product tokens) — Google refuses
// sign-in in "embedded" browsers (Gmail window); HRMS pages still add AllatoneDesktop/<version> below
app.userAgentFallback = app.userAgentFallback.replace(/ (Allatone|Electron)\/\S+/g, '');
// the Allatone logo — next to the app when installed (outside app.asar, so Windows can always read it)
const ICON = app.isPackaged ? path.join(process.resourcesPath, 'icon.ico') : path.join(__dirname, 'connect.ico');
const LOGIN = { args: ['--hidden'], name: NAME };   // start with Windows (the uninstaller removes it)
const STATE = () => path.join(app.getPath('userData'), 'window-state.json');
const log = (...a) => { try { fs.appendFileSync(path.join(app.getPath('userData'), 'allatone.log'), `${new Date().toISOString()} ${a.join(' ')}\n`); } catch { /* */ } };

app.setName(NAME);
if (CONNECT) app.setPath('userData', path.join(app.getPath('appData'), 'Allatone Connect'));   // its own sign-in, settings and lock
// The installed app has its own taskbar identity (same as its Start-menu shortcut → the Allatone logo).
// A development / test run doesn't take it, so it can't leave Electron's icon cached for the real app.
if (app.isPackaged) app.setAppUserModelId(APP_ID);
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
require('./editMenu').install(app);   // right-click: spelling suggestions, cut / copy / paste
if (process.defaultApp) app.setAsDefaultProtocolClient(SCHEME, process.execPath, [path.resolve(process.argv[1]), ...(CONNECT ? ['--connect'] : [])]);
else app.setAsDefaultProtocolClient(SCHEME);

let win = null;
let tray = null;
let quitting = false;
let unread = { total: 0, chat: 0, bell: 0 };
let updateReady = false;
// what the page shows: idle · checking · downloading (percent) · ready (version, blocked/message) · latest · error
let update = { status: 'idle', version: null, percent: 0, current: null, error: null, blocked: false, message: null };
function setUpdate(patch) {
  update = { ...update, ...patch, current: app.getVersion() };
  if (patch.status && patch.status !== 'ready') { update.blocked = false; update.message = null; }
  if (win && !win.isDestroyed()) win.webContents.send('desktop:update', update);
  bridge?.broadcast?.({ t: 'update', ...update });   // HRMS in a browser on this PC (My settings)
  if (tray) trayMenu();
}
let bridge = null;
let control = null;   // take control (created when ready)
let calls = null;     // incoming calls, mini meeting window, global mute
// Allatone Connect: an HRMS page (not Connect) → the Allatone app if installed, else the browser
const hrmsPage = (url) => { try { const u = new URL(url); return u.origin === HRMS_ORIGIN || (u.origin === ORIGIN && !CONNECT_PAGE.test(u.pathname)); } catch { return false; } };
function openHrms(url) {
  const u = new URL(url);
  let viaApp = false;
  try { viaApp = !!app.getApplicationNameForProtocol('allatone://') && HRMS_ORIGIN === 'https://hrms.sellspark.in'; } catch { /* */ }
  log('hrms page', u.pathname, viaApp ? 'app' : 'browser');
  const target = u.origin === HRMS_ORIGIN ? url : `${HRMS_ORIGIN}${u.pathname}${u.search}`;
  shell.openExternal(viaApp ? `allatone://open/${u.pathname.replace(/^\/+/, '')}${u.search}` : target);
}
const fromUs = (e) => { try { return new URL(e.senderFrame?.url || e.sender.getURL()).origin === ORIGIN; } catch { return false; } };

// ── allatone:// links → a page in the app ──
function linkToUrl(link) {
  try {
    const u = new URL(link);
    if (u.protocol !== `${SCHEME}:`) return null;
    const rest = `${u.host}${u.pathname}`.replace(/^\/+/, '');
    if (rest.startsWith('meet/')) return `${APP_URL}/meet/${encodeURIComponent(rest.slice(5).split('/')[0])}`;
    if (rest.startsWith('open/')) return `${APP_URL}/${rest.slice(5)}${u.search}`;
    return `${APP_URL}/${rest}${u.search}`;
  } catch { return null; }
}
const linkFrom = (argv) => argv.find((a) => a.startsWith(`${SCHEME}://`));

function show(url) {
  if (!win) return;
  if (url && hrmsPage(url)) { openHrms(url); return; }
  if (url) win.loadURL(url);
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// ── the window ──
function savedState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE(), 'utf8'));
    const area = screen.getDisplayMatching(s).workArea;   // still on a connected screen?
    if (s.x >= area.x - 50 && s.y >= area.y - 50) return s;
  } catch { /* first start */ }
  return { width: 1360, height: 860 };
}
function createWindow(startUrl, hidden) {
  const st = savedState();
  win = new BrowserWindow({
    ...st, minWidth: 900, minHeight: 600, show: false, title: NAME, icon: ICON, backgroundColor: '#f6f8fc', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), partition: 'persist:allatone', contextIsolation: true, sandbox: true, spellcheck: true, backgroundThrottling: false },
  });
  win.setMenuBarVisibility(false);
  // tell the taskbar our name and logo for this window (beats any icon Windows cached earlier)
  if (app.isPackaged && process.platform === 'win32') win.setAppDetails({ appId: APP_ID, appIconPath: process.execPath, appIconIndex: 0, relaunchCommand: `"${process.execPath}"`, relaunchDisplayName: NAME });
  if (st.maximized) win.maximize();
  win.once('ready-to-show', () => { if (!hidden) win.show(); });
  win.loadURL(startUrl && !hrmsPage(startUrl) ? startUrl : `${APP_URL}${HOME}`);
  // a reload / another site in the main window: embedded Outlook / Gmail views off (the page puts them back)
  win.webContents.on('did-start-navigation', (_e, _url, inPage, isMain) => { if (isMain && !inPage) require('./webapps').hideAll(win); });

  const keep = () => { if (calls?.isMini) return; try { const b = win.getNormalBounds(); fs.writeFileSync(STATE(), JSON.stringify({ ...b, maximized: win.isMaximized() })); } catch { /* */ } };
  win.on('resize', keep); win.on('move', keep);
  // closing = to the tray (the app keeps notifying); Quit from the tray menu
  // minimising during a meeting → the small floating window instead
  win.on('minimize', () => { if (calls?.inSession && !calls.isMini && !meetOpen()) setImmediate(() => calls.enterMini()); });
  miniOnLeave(win, () => !meetOpen());
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    if (calls?.inSession && !calls.isMini && !meetOpen()) { calls.enterMini(); return; }   // in a meeting / call: keep it on screen, small
    win.hide();
    if (!fs.existsSync(path.join(app.getPath('userData'), '.tray-told'))) {
      try { fs.writeFileSync(path.join(app.getPath('userData'), '.tray-told'), '1'); } catch { /* */ }
      tray?.displayBalloon?.({ title: `${NAME} is still running`, content: 'It keeps your notifications coming. Open it from the icon next to the clock; Quit is in its menu.', iconType: 'info' });
    }
  });

  const wc = win.webContents;
  wc.setUserAgent(`${wc.getUserAgent()} AllatoneDesktop/${app.getVersion()}${CONNECT ? ` AllatoneConnect/${app.getVersion()}` : ''}`);
  // other websites → the normal browser; HRMS pop-ups (Office, meeting pop-out) → app windows
  wc.setWindowOpenHandler(({ url }) => {
    if (hrmsPage(url)) { openHrms(url); return { action: 'deny' }; }
    if (url.startsWith(ORIGIN)) return { action: 'allow', overrideBrowserWindowOptions: { icon: ICON, autoHideMenuBar: true, width: 1280, height: 820, webPreferences: { preload: path.join(__dirname, 'preload.js'), partition: 'persist:allatone', contextIsolation: true, sandbox: true } } };
    if (/^https?:|^mailto:|^tel:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (hrmsPage(url)) { e.preventDefault(); openHrms(url); return; }
    if (!url.startsWith(ORIGIN) && /^https?:/.test(url)) { e.preventDefault(); shell.openExternal(url); }
  });
  // HRMS pop-up windows too: leaving HRMS (e.g. Google sign-in) → the normal browser
  wc.on('did-create-window', (child) => {
    child.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(ORIGIN) && /^https?:/.test(url)) { e.preventDefault(); shell.openExternal(url); } });
    child.webContents.on('will-redirect', (e, url) => { if (!url.startsWith(ORIGIN) && /^https?:/.test(url)) { e.preventDefault(); shell.openExternal(url); if (child.webContents.getURL() === '' || child.webContents.getURL() === 'about:blank') child.close(); } });
  });
  // can't reach HRMS → a friendly offline page with Retry
  wc.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (!isMain || code === -3) return;   // -3: navigation replaced
    log('load failed', code, desc, url);
    win.loadFile(path.join(__dirname, 'offline.html'), { query: { url: url || `${APP_URL}${HOME}`, why: desc } });
  });
  // shortcuts: reload, zoom, developer tools (support)
  wc.on('before-input-event', (e, i) => {
    if (i.type !== 'keyDown') return;
    const c = i.control || i.meta;
    if ((c && i.key.toLowerCase() === 'r') || i.key === 'F5') { wc.reload(); e.preventDefault(); }
    else if (c && i.shift && i.key.toLowerCase() === 'i') { wc.toggleDevTools(); e.preventDefault(); }
    else if (c && (i.key === '=' || i.key === '+')) { wc.setZoomLevel(wc.getZoomLevel() + 0.5); e.preventDefault(); }
    else if (c && i.key === '-') { wc.setZoomLevel(wc.getZoomLevel() - 0.5); e.preventDefault(); }
    else if (c && i.key === '0') { wc.setZoomLevel(0); e.preventDefault(); }
  });
}

// ── permissions: camera, microphone, notifications … only for HRMS ──
function setupSession() {
  const ses = session.fromPartition('persist:allatone');
  const ours = (u) => { try { return new URL(u).origin === ORIGIN; } catch { return false; } };
  const ALLOW = ['media', 'notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'display-capture', 'pointerLock', 'speaker-selection', 'local-network-access', 'loopback-network'];
  ses.setPermissionRequestHandler((wc, perm, cb, details) => cb(ours(details.requestingUrl || wc.getURL()) && ALLOW.includes(perm)));
  ses.setPermissionCheckHandler((_wc, perm, origin) => ours(origin) && ALLOW.includes(perm));
  // screen sharing: our picker (Electron has no built-in one)
  ses.setDisplayMediaRequestHandler(async (request, cb) => {
    try {
      const pick = await pickSource();
      if (!pick) return cb({});
      const src = (await desktopCapturer.getSources({ types: ['screen', 'window'] })).find((s) => s.id === pick.id);
      if (!src) return cb({});
      control?.noteSharedScreen(src.id.startsWith('screen:') ? src.display_id : null);   // take control lands on this monitor
      cb({ video: src, ...(pick.audio && src.id.startsWith('screen:') ? { audio: 'loopback' } : {}) });
    } catch (e) { log('share failed', e.message); cb({}); }
  }, { useSystemPicker: false });
  // downloads: a notification when done (click → show in folder);
  // "Open on this PC" (files.open): saved in Downloads\Allatone and opened with its Windows program
  ses.on('will-download', (_e, item) => {
    const chain = item.getURLChain ? item.getURLChain() : [item.getURL()];
    const want = chain.map((u) => toOpen.get(u)).find(Boolean);
    if (want) {
      chain.forEach((u) => toOpen.delete(u));
      item.setSavePath(freePath(openDir(), want.name || item.getFilename()));
      item.once('done', (_ev, state) => {
        if (state !== 'completed') { want.done({ ok: false, error: state === 'cancelled' ? 'cancelled' : 'download failed' }); return; }
        const file = item.getSavePath();
        if (RISKY.test(file)) { showFile(file); want.done({ ok: true, shown: true, path: file }); return; }   // programs / scripts never run by themselves
        startFile(file).then((err) => { if (err) showFile(file); want.done({ ok: !err, path: file, ...(err ? { shown: true, error: err } : {}) }); });
      });
      return;
    }
    item.once('done', (_ev, state) => {
      if (state !== 'completed') return;
      const n = new Notification({ title: 'Download finished', body: path.basename(item.getSavePath()), icon: ICON });
      n.on('click', () => shell.showItemInFolder(item.getSavePath()));
      n.show();
    });
  });
}

// ── Open on this PC: an HRMS file (chat attachment, Drive) → Downloads\Allatone → its Windows program ──
const toOpen = new Map();   // url → { name, done }
// tests (--test-hooks): saved under the test profile and nothing is started / shown on the PC
const FILE_TEST = process.argv.includes('--test-hooks');
const openDir = () => (FILE_TEST ? path.join(app.getPath('userData'), 'test-downloads', 'Allatone') : path.join(app.getPath('downloads'), 'Allatone'));
const startFile = (file) => (FILE_TEST ? Promise.resolve('') : shell.openPath(file));
const showFile = (file) => { if (!FILE_TEST) shell.showItemInFolder(file); };
// programs and scripts are only shown in their folder, never started from a chat or Drive
const RISKY = /\.(exe|msi|msix|appx|bat|cmd|com|scr|pif|cpl|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|jar|lnk|reg|inf|dll|sys|url|application|gadget|msc|chm|iso|img|vhd|vhdx)$/i;
function freePath(dir, name) {
  const fs = require('fs');
  fs.mkdirSync(dir, { recursive: true });
  const clean = String(name || 'file').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').slice(0, 180).replace(/[. ]+$/, '') || 'file';   // Windows drops trailing dots / spaces ("x.exe." is an .exe)
  const ext = path.extname(clean); const base = clean.slice(0, clean.length - ext.length);
  let p = path.join(dir, clean); let i = 1;
  while (fs.existsSync(p)) { p = path.join(dir, `${base} (${i})${ext}`); i += 1; }
  return p;
}
ipcMain.handle('files:open', (e, p) => {
  if (!fromMain(e)) return { ok: false, error: 'not allowed' };
  let url;
  try { url = new URL(String(p?.url || ''), ORIGIN).href; } catch { return { ok: false, error: 'bad link' }; }
  if (new URL(url).origin !== ORIGIN) return { ok: false, error: 'only HRMS files' };
  return new Promise((resolve) => {
    const t = setTimeout(() => { toOpen.delete(url); resolve({ ok: false, error: 'timed out' }); }, 10 * 60000);
    toOpen.set(url, { name: String(p?.name || ''), done: (r) => { clearTimeout(t); log('open on PC', r.ok ? (r.shown ? 'shown' : 'opened') : r.error); resolve(r); } });
    e.sender.downloadURL(url);
  });
});
ipcMain.handle('files:show', (e) => (fromMain(e) ? (FILE_TEST || shell.openPath(openDir()), true) : false));

// the screen / window picker (its own small window)
let picking = null;
function pickSource() {
  if (picking) return picking;
  picking = new Promise((resolve) => {
    const p = new BrowserWindow({
      width: 820, height: 600, parent: win || undefined, modal: !!win, title: 'Share your screen', icon: ICON, autoHideMenuBar: true, resizable: true, minimizable: false, show: false, backgroundColor: '#ffffff',
      webPreferences: { preload: path.join(__dirname, 'picker-preload.js'), contextIsolation: true, sandbox: true },
    });
    p.setMenuBarVisibility(false);
    let done = false;
    const finish = (v) => { if (done) return; done = true; picking = null; resolve(v); if (!p.isDestroyed()) p.close(); };
    ipcMain.handleOnce('picker:sources', async () => (await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 200 }, fetchWindowIcons: true }))
      .filter((s) => !/^(Allatone|Share your screen)$/.test(s.name) || s.id.startsWith('screen:'))
      .map((s) => ({ id: s.id, name: s.name, screen: s.id.startsWith('screen:'), thumb: s.thumbnail.toDataURL(), icon: s.appIcon?.toDataURL() || null })));
    const onPick = (_e, v) => finish(v);
    ipcMain.once('picker:done', onPick);
    p.on('closed', () => { ipcMain.removeHandler('picker:sources'); ipcMain.removeListener('picker:done', onPick); finish(null); });
    p.once('ready-to-show', () => p.show());
    p.loadFile(path.join(__dirname, 'picker.html'), { query: { theme } });
  });
  return picking;
}

// ── tray, badge, notifications ──
function trayMenu() {
  const open = (p) => () => show(`${APP_URL}${p}`);
  const login = app.getLoginItemSettings({ args: LOGIN.args });
  const pages = CONNECT ? [
    { label: `Open Allatone Connect${unread.chat ? `  (${unread.chat})` : ''}`, click: () => show() },
    { type: 'separator' },
    { label: 'Chat', click: open('/chatapp') },
    { label: 'Meetings', click: open('/chatapp?tab=meetings') },
    { label: 'Calls', click: open('/chatapp?tab=calls') },
    { label: 'Open Allatone HRMS', click: () => openHrms(`${HRMS_ORIGIN}/home`) },
  ] : [
    { label: 'Open Allatone', click: () => show() },
    { type: 'separator' },
    { label: `Allatone Connect${unread.chat ? `  (${unread.chat})` : ''}`, click: open('/chat') },
    { label: 'Meetings', click: open('/chat?tab=meetings') },
    { label: `Notifications${unread.bell ? `  (${unread.bell})` : ''}`, click: open('/notifications') },
    { label: 'My settings', click: open('/my-settings') },
  ];
  tray.setContextMenu(Menu.buildFromTemplate([
    ...(control?.active ? [{ label: `Stop control — ${control.by} (Ctrl+Alt+Q)`, click: () => control.stopByUser() }, { type: 'separator' }] : []),
    ...(calls?.inSession ? [
      { label: `${calls.state.mic ? 'Mute' : 'Unmute'}  (Ctrl+Shift+M)`, click: () => calls.toggleMic() },
      ...(calls.state.meeting ? [calls.isMini ? { label: 'Back to the meeting', click: () => calls.exitMini() } : { label: 'Mini meeting window', click: () => calls.enterMini() }] : []),
      { type: 'separator' },
    ] : []),
    ...pages,
    { type: 'separator' },
    { label: 'Start with Windows', type: 'checkbox', checked: !!login.openAtLogin, click: (i) => { app.setLoginItemSettings({ ...LOGIN, openAtLogin: i.checked }); } },
    updateReady ? { label: `Restart to update${update.version ? ` (${update.version})` : ''}`, click: () => installUpdate('tray') } : { label: 'Check for updates', click: () => checkUpdates('tray') },
    { label: `Version ${app.getVersion()}`, enabled: false },
    { type: 'separator' },
    { label: `Quit ${NAME}`, click: () => { quitting = true; app.quit(); } },
  ]));
  tray.setToolTip(CONNECT ? (unread.chat ? `${NAME} — ${unread.chat} unread message${unread.chat === 1 ? '' : 's'}` : NAME) : unread.total ? `Allatone — ${unread.chat ? `${unread.chat} unread message${unread.chat === 1 ? '' : 's'}` : ''}${unread.chat && unread.bell ? ', ' : ''}${unread.bell ? `${unread.bell} notification${unread.bell === 1 ? '' : 's'}` : ''}` : 'Allatone');
}

// counts + the taskbar badge (drawn by the page: it has a canvas)
ipcMain.on('desktop:unread', (e, c) => {
  if (!win || e.sender !== win.webContents) return;
  unread = { total: Math.max(0, Number(c.total) || 0), chat: Math.max(0, Number(c.chat) || 0), bell: Math.max(0, Number(c.bell) || 0) };
  log('unread', unread.total, `chat ${unread.chat}`, `bell ${unread.bell}`);
  try { win.setOverlayIcon(c.badge && unread.total ? nativeImage.createFromDataURL(c.badge) : null, unread.total ? `${unread.total} unread` : ''); } catch { /* */ }
  if (tray) trayMenu();
});
// a new HRMS notification → a Windows notification (click → open it)
ipcMain.on('desktop:notify', (e, n) => {
  if (!win || e.sender !== win.webContents || !Notification.isSupported()) return;
  log('notify', String(n.title || '').slice(0, 80));
  const note = new Notification({ title: String(n.title || NAME).slice(0, 120), body: String(n.body || '').slice(0, 300), icon: ICON, silent: false });
  note.on('click', () => show(n.link && String(n.link).startsWith('/') ? `${APP_URL}${n.link}` : undefined));
  note.show();
});
ipcMain.on('desktop:focus', (e) => { if (win && e.sender === win.webContents) show(); });

// ── take control (the meeting page, presenter side) ──
ipcMain.handle('control:arm', (e, a) => {
  if (!control || !fromUs(e)) return { t: 'error', message: 'not allowed' };
  const r = control.arm(a?.by, a?.w, a?.h, e.sender);
  if (r.t === 'armed') {
    // a reload / another page / a closed window ends the session
    const wc = e.sender;
    const nav = (_ev, _url, inPage, isMain) => { if (isMain && !inPage) { control.disarm('page changed'); off(); } };
    const gone = () => { control.disarm('window closed'); off(); };
    const off = () => { if (!wc.isDestroyed()) wc.removeListener('did-start-navigation', nav); wc.removeListener('destroyed', gone); };
    wc.on('did-start-navigation', nav);
    wc.once('destroyed', gone);
  }
  return r;
});
ipcMain.handle('control:disarm', (e) => { if (control?.armed?.wc === e.sender) control.disarm('ended in the meeting'); return { t: 'disarmed' }; });
ipcMain.on('control:input', (e, m) => control?.input(m, e.sender));
ipcMain.on('control:stop', () => control?.stopByUser());
ipcMain.on('control:bar-mode', (e, mode) => { if (control?.bar && e.sender === control.bar.webContents) control.barMode(mode); });
ipcMain.on('desktop:theme', (e, t) => { if (win && e.sender === win.webContents) { const n = t === 'dark' ? 'dark' : 'light'; if (n !== theme) log('theme', n); theme = n; } });

// ── calls & meetings (Phase 2) — from the app's main window only ──
const fromMain = (e) => !!win && e.sender === win.webContents && fromUs(e);
// the meeting's own window (or the main window when the meeting runs there)
const fromSession = (e) => fromUs(e) && ((!!win && e.sender === win.webContents) || (meetOpen() && e.sender === meetWin.webContents));

// ── a meeting in its own window ──
// The main window joins (waiting room, name, devices), then hands the room here:
// meeting:open { id, code, info, conn, choices } → a window on /meet-window that asks for it
// (meeting:payload) and runs the room. HRMS stays free in the main window. Minimising the
// meeting window → the small floating window; closing it = leaving the meeting.
let meetWin = null; let meetPayload = null;
function meetOpen() { return !!meetWin && !meetWin.isDestroyed(); }
function openMeetWindow(p) {
  if (meetOpen()) { const old = meetWin; const oldId = meetPayload?.id; meetWin = null; old.destroy(); win?.webContents.send('meeting:closed', oldId); }
  meetPayload = p;
  const w = new BrowserWindow({
    width: 1280, height: 800, minWidth: 640, minHeight: 420, show: false, icon: ICON, backgroundColor: '#111111', autoHideMenuBar: true,
    title: `${String(p?.info?.title || 'Meeting').slice(0, 80)} · Allatone Connect`,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), partition: 'persist:allatone', contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  meetWin = w;
  w.setMenuBarVisibility(false);
  if (app.isPackaged && process.platform === 'win32') w.setAppDetails({ appId: APP_ID, appIconPath: process.execPath, appIconIndex: 0 });
  const wc = w.webContents;
  wc.setUserAgent(`${wc.getUserAgent()} AllatoneDesktop/${app.getVersion()}${CONNECT ? ` AllatoneConnect/${app.getVersion()}` : ''}`);
  wc.setWindowOpenHandler(({ url }) => { if (/^https?:|^mailto:|^tel:/.test(url) && !url.startsWith(ORIGIN)) shell.openExternal(url); else if (url.startsWith(ORIGIN)) show(url); return { action: 'deny' }; });
  wc.on('will-navigate', (e, url) => { if (!url.startsWith(`${ORIGIN}/meet-window`)) { e.preventDefault(); if (url.startsWith(ORIGIN)) show(url); else if (/^https?:/.test(url)) shell.openExternal(url); } });
  w.on('page-title-updated', (e) => e.preventDefault());
  w.on('minimize', () => { if (calls?.inSession && !calls.isMini) setImmediate(() => calls.enterMini()); });
  miniOnLeave(w, () => meetWin === w);
  w.once('ready-to-show', () => { w.show(); w.focus(); });
  w.on('closed', () => {
    if (meetWin !== w) return;
    meetWin = null;
    if (calls?.isMini) calls.dropMini();
    win?.webContents.send('meeting:closed', meetPayload?.id);
    calls?.setState({ meeting: false, call: false, mic: false });
    clearUpdateBlockIfFree();
    log('meeting window closed');
  });
  w.loadURL(`${APP_URL}/meet-window`);
  log('meeting window', p?.code);
}
ipcMain.on('meeting:open', (e, p) => { if (fromMain(e) && p?.conn?.token) openMeetWindow(p); });
// Outlook / WhatsApp in their own Allatone windows (webapps.js) — from any HRMS page of the main window
ipcMain.handle('webapp:open', (e, key) => (fromMain(e) ? require('./webapps').open(String(key || ''), { icon: ICON, log }) : false));
// ...or inside the Allatone page (1.8): the page sends where its area is (CSS px) and whether it shows
// a download in an embedded site: the page's progress line + this window's taskbar button
require('./webapps').hooks.onDownload = (p) => {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('webapp:download', p);
  if (p.state === 'progressing') win.setProgressBar(p.total > 0 ? p.received / p.total : 2); else win.setProgressBar(-1);
};
// print preview: the page (or a ready-made one) as a PDF in its own window
ipcMain.handle('print:html', async (e, p) => {
  if (!fromMain(e) || !p) return false;
  const pp = require('./printPdf');
  const pdf = await pp.pdfFromHtml(String(p.html || ''), ORIGIN);
  pp.showPdf(pdf, p.title || NAME, { icon: ICON });
  log('print preview', `${Math.round(pdf.length / 1024)} KB`);
  return true;
});
ipcMain.handle('print:page', async (e, p) => {
  if (!fromMain(e)) return false;
  const pp = require('./printPdf');
  const pdf = await pp.pdfFromContents(e.sender);
  pp.showPdf(pdf, p?.title || NAME, { icon: ICON });
  return true;
});
ipcMain.on('webapp:download-cancel', (e, id) => { if (fromMain(e)) require('./webapps').cancelDownload(id); });
ipcMain.on('webapp:embed', (e, p) => {
  if (!fromMain(e) || !p) return;
  const r = p.rect && ['x', 'y', 'w', 'h'].every((k) => Number.isFinite(Number(p.rect[k]))) ? { x: +p.rect.x, y: +p.rect.y, w: +p.rect.w, h: +p.rect.h } : null;
  require('./webapps').embed(win, String(p.key || ''), r, !!p.on, { icon: ICON, log });
});
ipcMain.on('webapp:command', (e, p) => { if (fromMain(e) && p) require('./webapps').command(String(p.key || ''), String(p.what || '')); });
ipcMain.handle('meeting:payload', (e) => (meetOpen() && e.sender === meetWin.webContents ? meetPayload : null));
// the main window reloaded: is a meeting window open? (it shows the pill again)
ipcMain.handle('meeting:current', (e) => (fromMain(e) && meetOpen() ? meetPayload : null));
ipcMain.on('meeting:ended', (e) => { if (meetOpen() && e.sender === meetWin.webContents) meetWin.close(); });
ipcMain.on('meeting:focus', (e) => {
  if (!fromMain(e) || !meetOpen()) return;
  if (calls?.isMini) calls.exitMini();
  if (meetWin.isMinimized()) meetWin.restore();
  meetWin.show(); meetWin.focus();
});
ipcMain.on('meeting:leave', (e) => { if (fromMain(e) && meetOpen()) meetWin.close(); });
ipcMain.on('call:incoming', (e, info) => { if (fromMain(e)) calls?.incoming(info); });
ipcMain.on('call:clear', (e, id) => { if (fromMain(e)) calls?.clear(id); });
ipcMain.on('call:choose', (e, a) => { if (calls?.ownsCard(e.sender)) calls.choose(a?.id, ['decline', 'voice', 'video', 'join', 'allow'].includes(a?.action) ? a.action : 'decline'); });
ipcMain.handle('session:ask', (e, info) => (fromSession(e) && calls ? calls.ask({ id: info?.id, kind: 'control', name: info?.name }) : null));
ipcMain.on('session:ask-clear', (e, id) => { if (fromSession(e) && id) calls?.clear(String(id)); });
// in a meeting / call and I switch to another program → the small window on top (like Teams)
function miniOnLeave(w, isSessionWin) {
  w.on('blur', () => setTimeout(() => {
    if (!calls?.inSession || calls.isMini || w.isDestroyed() || !w.isVisible() || w.isMinimized() || !isSessionWin()) return;
    if (BrowserWindow.getFocusedWindow()) return;   // another Allatone window (picker, meeting window) — still in the app
    calls.enterMini();
  }, 350));
}
ipcMain.on('session:state', (e, s) => { if (!fromSession(e)) return; if (meetOpen() && e.sender === win?.webContents && !s?.meeting && !s?.call) return; calls?.setState(s); });   // the main window's "nothing" doesn't end the meeting window's session
ipcMain.on('session:mic', (e, on) => { if (fromSession(e)) calls?.micChanged(on); });
ipcMain.on('session:mini', (e, v) => { if (!fromSession(e) || !calls) return; if (v) calls.enterMini(); else calls.exitMini(); });
// tests only (--test-hooks): what a person does with the window / the mute key
if (process.argv.includes('--test-hooks')) {
  ipcMain.on('test:minimize', (e) => { if (fromMain(e)) win.minimize(); });
  ipcMain.on('test:hide', (e) => { if (fromMain(e)) win.hide(); });
  ipcMain.on('test:mute-key', (e) => { if (fromMain(e)) calls?.toggleMic(); });
}

// ── updates (from meet.sellspark.in/downloads/) ──
const UPDATE_MEETING_MESSAGE = 'Finish your meeting or call first, then choose Restart & update.';
let checking = false;
// source: 'auto' (timer) · 'tray' (menu: answers in a box) · 'page' (the page shows the state)
let wired = false;
function meetingActive() { return isMeetingActive(calls, meetOpen); }
function clearUpdateBlockIfFree() {
  if (!meetingActive() && (update.blocked || update.message)) setUpdate({ blocked: false, message: null });
}
function showUpdateMeetingNotice() {
  const options = {
    type: 'info', title: NAME, message: 'Finish your meeting or call first',
    detail: 'Sellspark Connect will stay open and will not restart during an active call or meeting. Choose Restart & update after it ends.',
    buttons: ['OK'], defaultId: 0, noLink: true,
  };
  const parent = win && !win.isDestroyed() && win.isVisible() ? win : null;
  const shown = parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
  shown.catch(() => {});
}
function checkUpdates(source = 'auto') {
  if (!app.isPackaged) { if (source === 'tray') dialog.showMessageBox({ message: 'Updates work in the installed app.', icon: ICON }); setUpdate({ status: 'latest' }); return; }
  if (checking || updateReady) { if (updateReady) setUpdate({}); return; }
  const { autoUpdater } = require('electron-updater');
  checking = true;
  if (!wired) {
    wired = true;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;   // ignored banner → installs quietly when Allatone closes
    if (arg('update-url')) autoUpdater.setFeedURL({ provider: 'generic', url: arg('update-url') });
    autoUpdater.on('checking-for-update', () => setUpdate({ status: 'checking', error: null }));
    autoUpdater.on('update-available', (i) => { log('update available', i.version); setUpdate({ status: 'downloading', version: i.version, percent: 0 }); });
    autoUpdater.on('download-progress', (p) => setUpdate({ status: 'downloading', percent: Math.round(p.percent || 0) }));
    autoUpdater.on('update-downloaded', (info) => {
      log('update downloaded', info.version);
      updateReady = true;
      setUpdate({ status: 'ready', version: info.version, percent: 100 });
      // only when the window isn't open (the page shows its own banner)
      if (!win || !win.isVisible()) {
        const n = new Notification({ title: `${NAME} update ready`, body: `Version ${info.version} — click to restart now (or it installs when ${NAME} closes).`, icon: ICON });
        n.on('click', () => installUpdate());
        n.show();
      }
    });
    autoUpdater.on('update-not-available', () => { log('up to date'); setUpdate({ status: 'latest' }); if (lastSource === 'tray') dialog.showMessageBox({ message: `${NAME} ${app.getVersion()} is the latest version.`, icon: ICON }); });
    autoUpdater.on('error', (e) => { log('update error', e?.message); setUpdate({ status: 'error', error: 'Couldn’t check for updates right now' }); if (lastSource === 'tray') dialog.showMessageBox({ type: 'warning', message: 'Couldn’t check for updates right now.', detail: String(e?.message || ''), icon: ICON }); });
  }
  lastSource = source;
  autoUpdater.checkForUpdates().catch((e) => { log('update check', e?.message); setUpdate({ status: 'error', error: 'Couldn’t check for updates right now' }); }).finally(() => { checking = false; });
}
let lastSource = 'auto';
// one click: install silently, then Allatone opens again on the same page
function installUpdate(source = 'page') {
  if (!updateReady) return false;
  if (meetingActive()) {
    setUpdate({ status: 'ready', blocked: true, message: UPDATE_MEETING_MESSAGE });
    log('update blocked: meeting in progress');
    if (source === 'tray' || !win || win.isDestroyed() || !win.isVisible()) showUpdateMeetingNotice();
    return false;
  }
  setUpdate({ blocked: false, message: null });
  try { if (win && !win.isDestroyed()) fs.writeFileSync(path.join(app.getPath('userData'), 'resume.json'), JSON.stringify({ url: win.webContents.getURL(), at: Date.now() })); } catch { /* */ }
  log('installing update', update.version || '');
  quitting = true;
  control?.disarm('update');
  setImmediate(() => require('electron-updater').autoUpdater.quitAndInstall(true, true));   // silent, then run
  return true;
}
ipcMain.handle('update:state', () => ({ ...update, current: app.getVersion(), packaged: app.isPackaged }));
ipcMain.handle('update:check', () => { checkUpdates('page'); return { ...update, current: app.getVersion() }; });
ipcMain.handle('update:install', (e) => (fromUs(e) ? { ok: installUpdate('page') } : { ok: false, error: 'not allowed' }));

// ── start ──
app.on('second-instance', (_e, argv) => { const l = linkFrom(argv); if (l && l.startsWith(`${SCHEME}://auth/callback`)) { desktopAuth.handleCallback(l); return; } show(l ? linkToUrl(l) : undefined); });
app.on('open-url', (e, l) => { e.preventDefault(); if (l && l.startsWith(`${SCHEME}://auth/callback`)) { desktopAuth.handleCallback(l); return; } show(linkToUrl(l)); });
app.on('before-quit', () => { quitting = true; control?.disarm('quit'); });
app.on('will-quit', () => { try { globalShortcut.unregisterAll(); } catch { /* */ } });
app.on('window-all-closed', () => { /* stays in the tray */ });

app.whenReady().then(() => {
  log('start', NAME, app.getVersion(), APP_URL);
  control = new Control({ icon: ICON, log, dataDir: app.getPath('userData'), dryRun: process.argv.includes('--control-dry-run') || process.env.ALLATONE_CONTROL_DRYRUN === '1', onChange: () => { if (tray) trayMenu(); }, theme: getTheme });
  calls = new Calls({ icon: ICON, log, getWin: () => win, getSessionWin: () => (meetOpen() ? meetWin : win), show: () => show(), onChange: () => { clearUpdateBlockIfFree(); if (tray) trayMenu(); }, theme: getTheme });
  // HRMS in a browser on this PC can use the app for take control too (one install, no separate helper)
  // (Allatone Connect leaves the browser bridge to the Allatone app: one owner of the port)
  if (!CONNECT) bridge = startBridge({ control, origins: [ORIGIN, 'https://hrms.allatone.in', 'https://office.allatone.in'], version: app.getVersion(), log,
    updates: { state: () => ({ ...update, current: app.getVersion(), packaged: app.isPackaged }), check: () => checkUpdates('page'), install: () => installUpdate() } });
  setupSession();
  const desktopAuth = createDesktopAuth({ app, safeStorage, session, shell, log, APP_URL, HRMS_URL: HRMS_ORIGIN, CRM_URL, getUserWindow: () => win, notifyRenderer: (m) => { if (win && !win.isDestroyed()) win.webContents.send('desktop:auth', m); } });
  desktopAuth.init();
  ipcMain.handle('desktop-auth:start', (e, source) => (fromUs(e) ? desktopAuth.start(String(source || '')) : { ok: false, error: 'not allowed' }));
  ipcMain.handle('desktop-auth:cancel', (e) => (fromUs(e) ? desktopAuth.cancelCurrent() : { ok: false, error: 'not allowed' }));
  // first run: start with Windows (switch off in the tray menu)
  const first = path.join(app.getPath('userData'), '.first-run');
  if (app.isPackaged && !fs.existsSync(first)) { app.setLoginItemSettings({ ...LOGIN, openAtLogin: true }); try { fs.writeFileSync(first, '1'); } catch { /* */ } }
  const startupLink = linkFrom(process.argv);
  const startupCallback = !!startupLink && startupLink.startsWith(`${SCHEME}://auth/callback`);
  // just updated → back on the page you were on
  let resume = null;
  try { const r = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'resume.json'), 'utf8')); fs.unlinkSync(path.join(app.getPath('userData'), 'resume.json')); if (Date.now() - r.at < 10 * 60000 && String(r.url).startsWith(ORIGIN)) resume = r.url; } catch { /* none */ }
  createWindow(startupCallback ? null : (startupLink ? linkToUrl(startupLink) : resume), process.argv.includes('--hidden') && !resume && !startupCallback);
  if (startupCallback) setTimeout(() => { try { desktopAuth.handleCallback(startupLink); } catch (e) { log('startup callback failed', e.message); } }, 1500);
  tray = new Tray(ICON);
  tray.on('click', () => show());
  trayMenu();
  setTimeout(() => checkUpdates('auto'), 15000);
  setInterval(() => checkUpdates('auto'), 3600 * 1000);   // every hour
});
