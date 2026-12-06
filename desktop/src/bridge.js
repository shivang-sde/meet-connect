// ─────────────────────────────────────────────────────────────
// The app is also the "Allatone Helper" for HRMS in a browser on this PC:
// ws://127.0.0.1:47310 — the same messages as the separate helper, so a
// meeting in Chrome / Edge can be controlled while the app runs (one install:
// no separate helper, no RustDesk).
//   • this PC only (loopback); Host must be 127.0.0.1 / localhost
//   • only the HRMS site (Origin) may connect
// page → app   arm {by, w, h} · disarm · m / d / u / w / k / rel · ping
//              update-state · update-check · update-install  (My settings in a browser: update the app)
// app → page   hello {v, monitors, builtIn, app} · armed · busy · disarmed · stopped · blocked · pong
//              update {status, version, percent, current} (also whenever it changes)
// If the separate helper already uses the port, it keeps working on its own.
// ─────────────────────────────────────────────────────────────

const { WebSocketServer } = require('ws');
const { screen } = require('electron');

const PORT = 47310;

function startBridge({ control, origins, version, log, updates }) {
  const clients = new Set();
  const allowed = new Set(origins.map((o) => o.replace(/\/$/, '')));
  let wss;
  try {
    wss = new WebSocketServer({
      host: '127.0.0.1', port: PORT, maxPayload: 8192,
      verifyClient: ({ origin, req }, done) => {
        const host = String(req.headers.host || '');
        const ok = (host === `127.0.0.1:${PORT}` || host === `localhost:${PORT}`) && allowed.has(String(origin || '').replace(/\/$/, ''));
        if (!ok) log('bridge refused', origin || '-', host);
        done(ok, 403, 'Allatone: not allowed');
      },
    });
  } catch (e) { log('bridge not started', e.message); return null; }
  wss.on('error', (e) => log('bridge off', e.code === 'EADDRINUSE' ? 'port 47310 is used by the separate Allatone Helper' : e.message));
  wss.on('listening', () => log('bridge on', `127.0.0.1:${PORT}`));

  wss.on('connection', (ws) => {
    clients.add(ws);
    // this browser page, as an "owner" of a control session
    const owner = { send: (_channel, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }, isDestroyed: () => ws.readyState !== 1 };
    const reply = (m) => owner.send('', m);
    const monitors = screen.getAllDisplays().map((d) => { const r = screen.dipToScreenRect(null, d.bounds); return { x: r.x, y: r.y, w: r.width, h: r.height, primary: d.id === screen.getPrimaryDisplay().id }; });
    reply({ t: 'hello', v: version, monitors, builtIn: true, app: true });
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(String(raw)); } catch { return; }
      if (!m || typeof m.t !== 'string') return;
      if (m.t === 'ping') return reply({ t: 'pong' });
      if (m.t === 'arm') return reply(control.arm(m.by, m.w, m.h, owner));
      if (m.t === 'disarm') { if (control.armed?.wc === owner) control.disarm('ended in the meeting (browser)'); return reply({ t: 'disarmed' }); }
      if (updates && m.t === 'update-state') return reply({ t: 'update', ...updates.state() });
      if (updates && m.t === 'update-check') { updates.check(); return reply({ t: 'update', ...updates.state() }); }
      if (updates && m.t === 'update-install') { updates.install(); return undefined; }
      control.input(m, owner);   // ignored unless this page is in control
    });
    ws.on('close', () => { clients.delete(ws); if (control.armed?.wc === owner) control.disarm('browser page closed'); });
  });
  // update progress → every browser page that is listening
  wss.broadcast = (msg) => { const s = JSON.stringify(msg); for (const c of clients) if (c.readyState === 1) c.send(s); };
  return wss;
}

module.exports = { startBridge, BRIDGE_PORT: PORT };
