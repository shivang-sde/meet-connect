// ─────────────────────────────────────────────────────────────
// Phase 2 — calls & meetings like Teams:
//   incoming(info)  a 1:1 call or a meeting ring-in → a small always-on-top
//                   card at the bottom right (even with the app minimised or
//                   in the tray) + the taskbar flashes. Answer / Decline go
//                   back to the page that owns the call.
//   mini window     in a meeting or a call, minimising (or closing) the app — or
//                   the page's own Minimise — turns it into a small floating
//                   window on the desktop that stays on top; Back restores it
//   Ctrl+Shift+M    mute / unmute from any app while in a meeting or a call
//                   (a short "Muted" notice shows on screen)
//   ask(info)       "Rahul asks to control your screen" as a card on top of every
//                   program → 'allow' | 'decline' | null (timed out / answered in the page)
//   The mini window is left out of screen sharing (content protection), and comes up
//   by itself when I share my entire screen or leave Allatone for another program.
// ─────────────────────────────────────────────────────────────

const { BrowserWindow, globalShortcut, screen } = require('electron');
const path = require('path');

const MUTE_KEY = 'CommandOrControl+Shift+M';

class Calls {
  constructor({ icon, log, getWin, getSessionWin, show, onChange, theme }) {
    this.theme = theme || (() => 'light');
    this.icon = icon; this.log = log; this.getWin = getWin; this.getSessionWin = getSessionWin || getWin; this.show = show; this.onChange = onChange;
    this.cards = new Map();   // incoming call cards on screen: id → window (stacked; a second ring is "call waiting")
    this.state = { meeting: false, call: false, mic: false, sharing: false };
    this.asks = new Map();   // card id → resolve (a question for the page, e.g. take control)
    this.mini = null;   // saved bounds while the window is small
    this.osd = null;
  }
  get inSession() { return this.state.meeting || this.state.call; }
  get isMini() { return !!this.mini; }

  // ── incoming call cards (one per ring, stacked bottom-right) ──
  incoming(info) {
    const id = String(info?.id || '');
    if (!id) return;
    this.closeCard(id);   // the same ring again → fresh card
    const w = 380, h = 168;
    const card = new BrowserWindow({
      width: w, height: h, frame: false, transparent: true, resizable: false,
      alwaysOnTop: true, skipTaskbar: true, focusable: false, show: false, hasShadow: true, icon: this.icon,
      webPreferences: { preload: path.join(__dirname, 'card-preload.js'), contextIsolation: true, sandbox: true },
    });
    card.setAlwaysOnTop(true, 'screen-saver');
    card.loadFile(path.join(__dirname, 'call.html'), { query: {
      id, name: String(info.name || 'Someone').slice(0, 60), title: String(info.title || '').slice(0, 80), kind: ['meeting', 'control'].includes(info.kind) ? info.kind : 'call', video: info.video ? '1' : '', theme: this.theme(),
      waiting: info.waiting ? '1' : '', note: String(info.note || '').slice(0, 60), join: String(info.joinLabel || '').slice(0, 20),
    } });
    card.once('ready-to-show', () => { if (!card.isDestroyed()) card.showInactive(); });
    card.on('closed', () => { if (this.cards.get(id) === card) { this.cards.delete(id); this.layout(); } });
    this.cards.set(id, card);
    this.layout();
    try { this.getWin()?.flashFrame(true); } catch { /* */ }
    this.log('incoming', info.kind || 'call', info.waiting ? '(waiting)' : '', String(info.name || '').slice(0, 40));
  }
  // newest at the bottom, the others above it
  layout() {
    const wa = screen.getPrimaryDisplay().workArea;
    const w = 380, h = 168, gap = 10;
    [...this.cards.values()].reverse().forEach((c, i) => { if (!c.isDestroyed()) c.setBounds({ x: wa.x + wa.width - w - 16, y: Math.max(wa.y, wa.y + wa.height - (h + gap) * (i + 1) - 6), width: w, height: h }); });
  }
  // compatibility: the newest card
  get card() { return [...this.cards.values()].pop() || null; }
  get cardId() { return [...this.cards.keys()].pop() || null; }
  ownsCard(webContents) { return [...this.cards.values()].some((c) => !c.isDestroyed() && c.webContents === webContents); }
  clear(id) { if (!id) this.closeCard(); else this.closeCard(String(id)); }
  // a question on a card (take control): resolves with the button, or null after 45 s / when cleared
  ask(info) {
    const id = String(info?.id || `ask-${Date.now()}`);
    return new Promise((resolve) => {
      this.asks.set(id, resolve);
      this.incoming({ ...info, id });
      setTimeout(() => { if (this.asks.get(id) === resolve) { this.asks.delete(id); this.closeCard(id); resolve(null); } }, 45000);
    });
  }
  closeCard(id) {
    for (const [k, c] of [...this.cards]) {
      if (id && k !== id) continue;
      this.cards.delete(k);
      if (!c.isDestroyed()) c.close();
      const r = this.asks.get(k); if (r) { this.asks.delete(k); r(null); }
    }
    this.layout();
    if (!this.cards.size) { try { this.getWin()?.flashFrame(false); } catch { /* */ } }
  }
  // a card's button → the page
  choose(id, action) {
    if (!this.cards.has(String(id))) return;
    const ask = this.asks.get(String(id));
    if (ask) { this.asks.delete(String(id)); this.closeCard(String(id)); ask(action); this.log('ask answer', action); return; }
    this.closeCard(String(id));
    const win = this.getWin();
    if (!win || win.isDestroyed()) return;
    win.webContents.send('call:action', { id, action });
    if (action !== 'decline') { if (this.mini) this.exitMini(); this.show(); }
    this.log('call answer', action);
  }

  // ── what the page is in: meeting / call / mic ──
  setState(s) {
    const was = this.inSession;
    const wasSharing = this.state.sharing;
    this.state = { meeting: !!s?.meeting, call: !!s?.call, mic: !!s?.mic, sharing: s?.sharing || false };
    // started sharing the entire screen → small window, so the shared picture shows the screen, not the call
    if (this.inSession && this.state.sharing === 'monitor' && wasSharing !== 'monitor' && !this.mini) setImmediate(() => this.enterMini());
    if (this.inSession && !was) { try { globalShortcut.register(MUTE_KEY, () => this.toggleMic()); } catch { /* taken */ } this.log('mute key', globalShortcut.isRegistered(MUTE_KEY) ? 'on' : 'busy (another app has it)'); }
    if (!this.inSession && was) { try { globalShortcut.unregister(MUTE_KEY); } catch { /* */ } this.log('mute key off'); if (this.mini) this.exitMini(); }
    this.onChange?.();
  }
  toggleMic() {
    const win = this.getSessionWin();
    if (!win || !this.inSession) return;
    win.webContents.send('session:toggle-mic');
  }
  // the page tells the result → a short notice (it may be behind other apps)
  micChanged(on) {
    this.state.mic = !!on;
    this.log('mic', on ? 'on' : 'off');
    this.onChange?.();
    this.notice(on ? '🎙  Unmuted' : '🔇  Muted');
  }
  notice(text) {
    if (this.osd && !this.osd.isDestroyed()) this.osd.close();
    const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const w = 220, h = 56;
    this.osd = new BrowserWindow({ x: Math.round(wa.x + (wa.width - w) / 2), y: wa.y + wa.height - h - 80, width: w, height: h, frame: false, transparent: true, resizable: false, alwaysOnTop: true, skipTaskbar: true, focusable: false, show: false, hasShadow: false, webPreferences: { contextIsolation: true, sandbox: true } });
    this.osd.setAlwaysOnTop(true, 'screen-saver');
    this.osd.setIgnoreMouseEvents(true);
    this.osd.loadFile(path.join(__dirname, 'osd.html'), { query: { t: text, theme: this.theme() } });
    this.osd.once('ready-to-show', () => this.osd?.showInactive());
    const o = this.osd;
    setTimeout(() => { if (!o.isDestroyed()) o.close(); }, 1400);
  }

  // ── mini meeting window ──
  enterMini() {
    const win = this.getSessionWin();   // the meeting window, when the meeting has its own
    if (!win || this.mini || !this.inSession) return;
    this.mini = { win, bounds: win.getNormalBounds(), maximized: win.isMaximized(), min: win.getMinimumSize() };
    if (win.isMaximized()) win.unmaximize();
    if (win.isMinimized()) win.restore();
    const wa = screen.getDisplayMatching(this.mini.bounds).workArea;
    const w = 380, h = 286;
    win.setMinimumSize(300, 220);
    try { win.setContentProtection(true); } catch { /* */ }   // not in anyone's screen share
    win.setBounds({ x: wa.x + wa.width - w - 16, y: wa.y + wa.height - h - 16, width: w, height: h });
    // above every other program — Windows drops "on top" when another app takes focus or
    // goes full screen, so it's put back on blur and every few seconds while small
    const keep = () => { if (this.mini?.win === win && !win.isDestroyed()) { win.setAlwaysOnTop(true, 'screen-saver'); win.moveTop(); } };
    win.setVisibleOnAllWorkspaces?.(true);
    keep();
    win.on('blur', keep);
    this.mini.keep = keep;
    this.mini.timer = setInterval(keep, 3000);
    win.webContents.send('session:mini', true);
    win.showInactive();
    this.log('mini window on');
    this.onChange?.();
  }
  // the window went away while small (meeting window closed)
  dropMini() { if (this.mini) { clearInterval(this.mini.timer); try { if (!this.mini.win.isDestroyed()) this.mini.win.setContentProtection(false); } catch { /* */ } } this.mini = null; this.onChange?.(); }
  exitMini() {
    const win = this.mini?.win && !this.mini.win.isDestroyed() ? this.mini.win : null;
    if (!win || !this.mini) { this.mini = null; return; }
    const m = this.mini; this.mini = null;
    clearInterval(m.timer); win.removeListener('blur', m.keep);
    win.setAlwaysOnTop(false);
    try { win.setContentProtection(false); } catch { /* */ }
    win.setMinimumSize(...(m.min || [900, 600]));
    win.setBounds(m.bounds);
    if (m.maximized) win.maximize();
    win.webContents.send('session:mini', false);
    if (win === this.getWin()) this.show(); else { win.show(); win.focus(); }
    this.log('mini window off');
    this.onChange?.();
  }
}

module.exports = { Calls, MUTE_KEY };
