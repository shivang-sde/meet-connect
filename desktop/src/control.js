// ─────────────────────────────────────────────────────────────
// Take control, built in: someone in a meeting uses this PC's mouse and
// keyboard after the presenter allowed it. (Same rules as the separate
// Allatone Helper, which is no longer needed in the app.)
//   arm(by, w, h)   the presenter allowed → a red bar shows who is in control
//   input(m)        mouse / keys from the controller (via the meeting page)
//   disarm()        the session ends — every held key is released
// Stop on this PC: the bar's Stop button, Ctrl+Alt+Q, or the tray menu.
// The bar shows in full for 3 s, then shrinks to a small "● Controlled" pill
// at the top (hover: full again). It follows the HRMS light / dark theme.
// Who may arm: the app's own HRMS window, or HRMS in a browser on this PC
// (bridge.js, ws://127.0.0.1:47310) — an "owner" with send() / isDestroyed().
// Only while armed, only from that owner. If Windows refuses the input (a
// window running as administrator), the owner gets { t: 'blocked' }.
// Positions arrive as 0…1 of the shared screen → real pixels (Windows SendInput).
// ALLATONE_CONTROL_DRYRUN=1 / --control-dry-run: logged, never sent (tests).
// ─────────────────────────────────────────────────────────────

const { BrowserWindow, globalShortcut, screen } = require('electron');
const path = require('path');
const fs = require('fs');

let k = null; let SendInput, GetSystemMetrics, MapVirtualKeyW, INPUT;
function win32() {
  if (k) return true;
  try {
    k = require('koffi');
    const MOUSEINPUT = k.struct('MOUSEINPUT', { dx: 'long', dy: 'long', mouseData: 'uint32', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t' });
    const KEYBDINPUT = k.struct('KEYBDINPUT', { wVk: 'uint16', wScan: 'uint16', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t' });
    const HARDWAREINPUT = k.struct('HARDWAREINPUT', { uMsg: 'uint32', wParamL: 'uint16', wParamH: 'uint16' });
    INPUT = k.struct('INPUT', { type: 'uint32', u: k.union({ mi: MOUSEINPUT, ki: KEYBDINPUT, hi: HARDWAREINPUT }) });
    const u32 = k.load('user32.dll');
    SendInput = u32.func('uint32 __stdcall SendInput(uint32 cInputs, INPUT *pInputs, int cbSize)');
    GetSystemMetrics = u32.func('int __stdcall GetSystemMetrics(int nIndex)');
    MapVirtualKeyW = u32.func('uint32 __stdcall MapVirtualKeyW(uint32 uCode, uint32 uMapType)');
    return true;
  } catch (e) { k = null; return false; }
}

const MOVE = 0x0001, ABSOLUTE = 0x8000, VIRTUALDESK = 0x4000, KEYUP = 0x0002, UNICODE = 0x0004, EXTENDED = 0x0001;
const VK = {
  Enter: 0x0D, NumpadEnter: 0x0D, Backspace: 0x08, Tab: 0x09, Escape: 0x1B, Space: 0x20,
  ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28, Insert: 0x2D, Delete: 0x2E, Home: 0x24, End: 0x23, PageUp: 0x21, PageDown: 0x22,
  ShiftLeft: 0xA0, ShiftRight: 0xA1, ControlLeft: 0xA2, ControlRight: 0xA3, AltLeft: 0xA4, AltRight: 0xA5, MetaLeft: 0x5B, MetaRight: 0x5C,
  ContextMenu: 0x5D, CapsLock: 0x14, NumLock: 0x90, ScrollLock: 0x91, PrintScreen: 0x2C, Pause: 0x13,
  Minus: 0xBD, Equal: 0xBB, BracketLeft: 0xDB, BracketRight: 0xDD, Backslash: 0xDC, Semicolon: 0xBA, Quote: 0xDE, Comma: 0xBC, Period: 0xBE, Slash: 0xBF, Backquote: 0xC0, IntlBackslash: 0xE2,
  NumpadAdd: 0x6B, NumpadSubtract: 0x6D, NumpadMultiply: 0x6A, NumpadDivide: 0x6F, NumpadDecimal: 0x6E,
};
const EXT = new Set([0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0xA3, 0xA5, 0x5B, 0x5C, 0x5D, 0x6F, 0x90, 0x2C]);
function vkOf(code = '', key = '') {
  if (VK[code]) return VK[code];
  if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3);
  if (/^Digit\d$/.test(code)) return code.charCodeAt(5);
  if (/^Numpad\d$/.test(code)) return 0x60 + Number(code[6]);
  const f = /^F(\d{1,2})$/.exec(code); if (f && +f[1] >= 1 && +f[1] <= 24) return 0x70 + +f[1] - 1;
  if (key.length === 1 && /[a-z0-9]/i.test(key)) return key.toUpperCase().charCodeAt(0);
  return 0;
}

class Control {
  constructor({ icon, log, dataDir, dryRun, onChange, theme }) {
    this.icon = icon; this.log = log; this.onChange = onChange; this.theme = theme || (() => 'light');
    this.blockedAt = 0;
    this.dry = dryRun;
    this.dryLog = path.join(dataDir, 'control-dryrun.log');
    if (this.dry) try { fs.writeFileSync(this.dryLog, ''); } catch { /* */ }
    this.armed = null;        // { by, wc, rect }
    this.held = new Set();
    this.bar = null;
    this.sharedDisplayId = null;   // the screen picked in our picker (exact monitor)
  }
  get active() { return !!this.armed; }
  get by() { return this.armed?.by || null; }
  available() { return this.dry || win32(); }
  noteSharedScreen(displayId) { this.sharedDisplayId = displayId ? String(displayId) : null; }

  // the shared monitor in real pixels
  pickRect(w, h) {
    const all = screen.getAllDisplays();
    const phys = (d) => screen.dipToScreenRect(null, d.bounds);
    let d = this.sharedDisplayId && all.find((x) => String(x.id) === this.sharedDisplayId);
    if (!d && w > 0 && h > 0) {
      d = all.find((x) => { const r = phys(x); return r.width === Math.round(w) && r.height === Math.round(h); })
        || all.slice().sort((a, b) => Math.abs(phys(a).width / phys(a).height - w / h) - Math.abs(phys(b).width / phys(b).height - w / h))[0];
    }
    d = d || screen.getPrimaryDisplay();
    return { rect: phys(d), display: d };
  }

  arm(by, w, h, wc) {
    if (this.armed && this.armed.wc !== wc) return { t: 'busy', by: this.armed.by };
    if (!this.available()) return { t: 'error', message: 'Input isn’t available on this PC' };
    this.releaseAll();
    const { rect, display } = this.pickRect(Number(w) || 0, Number(h) || 0);
    this.armed = { by: String(by || 'Someone').slice(0, 60), wc, rect };
    this.showBar(display);
    try { globalShortcut.register('Control+Alt+Q', () => this.stopByUser()); } catch { /* taken */ }
    this.log('control on', this.armed.by, `${rect.width}x${rect.height}@${rect.x},${rect.y}`);
    this.onChange?.();
    return { t: 'armed', monitor: { x: rect.x, y: rect.y, w: rect.width, h: rect.height } };
  }
  disarm(reason) {
    if (!this.armed) return;
    this.releaseAll();
    this.log('control off', reason || '');
    this.armed = null;
    try { globalShortcut.unregister('Control+Alt+Q'); } catch { /* */ }
    if (this.bar && !this.bar.isDestroyed()) this.bar.close();
    this.bar = null;
    this.onChange?.();
  }
  // Stop pressed on this PC → tell the meeting page
  stopByUser() {
    const wc = this.armed?.wc;
    if (!wc) return;
    this.disarm('stopped on this PC');
    if (!wc.isDestroyed()) wc.send('control:event', { t: 'stopped' });
  }

  input(m, wc) {
    if (!this.armed || this.armed.wc !== wc || !m) return;
    const x = Number(m.x) || 0, y = Number(m.y) || 0;
    switch (m.t) {
      case 'm': this.move(x, y); break;
      case 'd': this.button(Number(m.b) || 0, true, x, y); break;
      case 'u': this.button(Number(m.b) || 0, false, x, y); break;
      case 'w': this.wheel(Number(m.dx) || 0, Number(m.dy) || 0); break;
      case 'k': this.key(!!m.d, String(m.key || ''), String(m.code || ''), !!m.c, !!m.a, !!m.mt); break;
      case 'rel': this.releaseAll(); break;
      default: break;
    }
  }

  // ── mouse ──
  px(x, y) {
    const r = this.armed.rect; x = Math.min(1, Math.max(0, x)); y = Math.min(1, Math.max(0, y));
    return [Math.round(r.x + x * (r.width - 1)), Math.round(r.y + y * (r.height - 1))];
  }
  move(x, y) {
    const [px, py] = this.px(x, y);
    if (this.dry) return this.d(`move ${px},${py}`);
    const vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    this.send([{ type: 0, u: { mi: { dx: Math.round((px - vx) * 65535 / Math.max(1, vw - 1)), dy: Math.round((py - vy) * 65535 / Math.max(1, vh - 1)), mouseData: 0, dwFlags: MOVE | ABSOLUTE | VIRTUALDESK, time: 0, dwExtraInfo: 0 } } }]);
  }
  button(b, down, x, y) {
    this.move(x, y);
    const f = b === 2 ? (down ? 0x0008 : 0x0010) : b === 1 ? (down ? 0x0020 : 0x0040) : (down ? 0x0002 : 0x0004);
    if (this.dry) return this.d(`${down ? 'down' : 'up'} ${b === 2 ? 'right' : b === 1 ? 'middle' : 'left'}`);
    this.send([{ type: 0, u: { mi: { dx: 0, dy: 0, mouseData: 0, dwFlags: f, time: 0, dwExtraInfo: 0 } } }]);
  }
  wheel(dx, dy) {
    const v = Math.max(-1200, Math.min(1200, Math.round(-dy * 1.2))), h = Math.max(-1200, Math.min(1200, Math.round(dx * 1.2)));
    if (this.dry) return this.d(`wheel ${h},${v}`);
    const ev = [];
    if (v) ev.push({ type: 0, u: { mi: { dx: 0, dy: 0, mouseData: v >>> 0, dwFlags: 0x0800, time: 0, dwExtraInfo: 0 } } });
    if (h) ev.push({ type: 0, u: { mi: { dx: 0, dy: 0, mouseData: h >>> 0, dwFlags: 0x1000, time: 0, dwExtraInfo: 0 } } });
    if (ev.length) this.send(ev);
  }

  // ── keyboard: plain characters typed as text (any layout), shortcuts as keys ──
  key(down, key, code, ctrl, alt, meta) {
    const printable = key && [...key].length === 1 && key.charCodeAt(0) >= 0x20 && key !== '\u007f';
    if (printable && !meta && ctrl === alt) {   // ctrl+alt with a character = AltGr (e.g. @)
      if (!down) return;
      if (this.dry) return this.d(`type ${key}`);
      const ev = [];
      for (let i = 0; i < key.length; i++) {
        const c = key.charCodeAt(i);
        ev.push({ type: 1, u: { ki: { wVk: 0, wScan: c, dwFlags: UNICODE, time: 0, dwExtraInfo: 0 } } }, { type: 1, u: { ki: { wVk: 0, wScan: c, dwFlags: UNICODE | KEYUP, time: 0, dwExtraInfo: 0 } } });
      }
      return this.send(ev);
    }
    const vk = vkOf(code, key);
    if (!vk) return;
    if (down) this.held.add(vk); else this.held.delete(vk);
    if (this.dry) return this.d(`key ${down ? 'down' : 'up'} 0x${vk.toString(16).toUpperCase().padStart(2, '0')}`);
    this.send([{ type: 1, u: { ki: { wVk: vk, wScan: MapVirtualKeyW(vk, 0), dwFlags: (down ? 0 : KEYUP) | (EXT.has(vk) ? EXTENDED : 0), time: 0, dwExtraInfo: 0 } } }]);
  }
  releaseAll() {
    for (const vk of this.held) {
      if (this.dry) this.d(`key up 0x${vk.toString(16).toUpperCase().padStart(2, '0')} (release)`);
      else this.send([{ type: 1, u: { ki: { wVk: vk, wScan: 0, dwFlags: KEYUP | (EXT.has(vk) ? EXTENDED : 0), time: 0, dwExtraInfo: 0 } } }]);
    }
    this.held.clear();
  }

  send(list) {
    let n = list.length;
    try { n = SendInput(list.length, list, k.sizeof(INPUT)); } catch (e) { this.log('input failed', e.message); n = 0; }
    // 0 = Windows refused it: the window under the pointer runs as administrator (or a secure screen like UAC)
    if (n === 0 && Date.now() - this.blockedAt > 5000) {
      this.blockedAt = Date.now();
      this.log('input blocked by Windows (an administrator window or a secure screen?)');
      const o = this.armed?.wc;
      if (o && !o.isDestroyed()) o.send('control:event', { t: 'blocked' });
    }
  }
  d(s) { try { fs.appendFileSync(this.dryLog, `${s}\n`); } catch { /* */ } }

  // ── the red bar (never takes the focus) ──
  showBar(display) {
    if (this.bar && !this.bar.isDestroyed()) this.bar.close();
    const wa = display.workArea; const w = 520, h = 46;
    this.barGeom = { full: { x: Math.round(wa.x + (wa.width - w) / 2), y: wa.y + 6, width: w, height: h }, pill: { x: Math.round(wa.x + (wa.width - 168) / 2), y: wa.y + 2, width: 168, height: 30 } };
    this.bar = new BrowserWindow({
      ...this.barGeom.full, frame: false, transparent: true, resizable: false, movable: true,
      alwaysOnTop: true, skipTaskbar: true, focusable: false, show: false, hasShadow: false, icon: this.icon,
      webPreferences: { preload: path.join(__dirname, 'bar-preload.js'), contextIsolation: true, sandbox: true },
    });
    this.bar.setAlwaysOnTop(true, 'screen-saver');
    this.bar.setVisibleOnAllWorkspaces(true);
    this.bar.loadFile(path.join(__dirname, 'bar.html'), { query: { by: this.armed.by, theme: this.theme() } });
    this.bar.once('ready-to-show', () => this.bar?.showInactive());
  }
}

// the bar asks to be the small pill / full again
Control.prototype.barMode = function barMode(mode) {
  if (!this.bar || this.bar.isDestroyed() || !this.barGeom) return;
  if (this.barModeNow !== mode) this.log('control bar', mode);
  this.barModeNow = mode;
  this.bar.setBounds(mode === 'pill' ? this.barGeom.pill : this.barGeom.full);
};

module.exports = { Control };
