// ─────────────────────────────────────────────────────────────
// src/chat/callControl.jsx  —  take control in a call (like meetings, meet/roomControl.jsx)
// ─────────────────────────────────────────────────────────────
// The other person shares their ENTIRE screen → "Request control". They see the
// ask in the call and (Sellspark for Windows) as a card on top of every program.
// Allow → their call goes to the small window, my view becomes their screen:
// mouse / keys travel through the call (sendCallData) to their page, which hands
// them to Sellspark for Windows (meet/helper.js). Stop: either side, or Stop /
// Ctrl+Alt+Q on their PC; it also ends when their sharing or the call ends.
//   useCallControl(c)        mounted once by CallLayer (both roles)
//   requestControl(c)        the button
//   <CallControlView c />    the controller's full-window view
// Messages: control-ask · control-ok · control-no { why } · control-stop · control-blocked · in { m }
// ─────────────────────────────────────────────────────────────

import { useCallback, useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import { MousePointerClick, X } from 'lucide-react';
import { myScreen, onCallData, onCallEnd, sendCallData } from './calls';
import { DESKTOP_DOWNLOAD, connectHelper, controlSession, helperRequest, helperSend, onHelper, openInstallerDownload, useControlSession } from '../meet/helper';
import { askControl, choose, freeScreen } from '../meet/roomControl';

const peerOf = (c) => (c?.group ? null : (c?.members || [])[0] || (c?.peer ? { id: c.peer.id, name: c.peer.name } : null));
const first = (n) => String(n || 'They').split(' ')[0];

export function stopCallControl({ tell = true } = {}) {
  const s = controlSession.get();
  if (!s?.call) return;
  if (s.role === 'presenter') helperSend({ t: 'disarm' });
  if (tell) sendCallData(s.peer.identity, { t: 'control-stop' });
  controlSession.clear();
}

export function requestControl(c, myName) {
  const p = peerOf(c);
  if (!p) return;
  sendCallData(p.id, { t: 'control-ask', name: myName || 'Someone' });
  toast(`Asked ${first(p.name)} for control of their screen`, { id: 'call-ctrl-asked', icon: '🖱️' });
}

export function useCallControl(c, myName) {
  const meRef = useRef(myName); meRef.current = myName;
  const cRef = useRef(c); cRef.current = c;
  useEffect(() => {
    const reply = (to, m) => sendCallData(to, { ...m, name: meRef.current || 'Someone' });
    const off = onCallData(async (from, m) => {
      const s = controlSession.get();
      if (m.t === 'control-ask') {
        const st = myScreen();
        const helper = await connectHelper();
        if (!helper) {
          const pick = await choose(`${m.name} asks to control your screen`, [['get', 'Get Sellspark for Windows'], ['no', 'No']],
            'Take control needs Sellspark for Windows on this PC — one install; it then also works in the browser while the app runs.');
          if (pick === 'get') {
            const ok = await openInstallerDownload(DESKTOP_DOWNLOAD);
            toast(ok
              ? 'Install Sellspark-Connect-Setup.exe and open it — then they can ask again'
              : 'The Sellpark Connect Windows installer is not available yet.', { icon: '⬇️', duration: 10000 });
          }
          reply(from, { t: 'control-no', why: pick === 'get' ? 'helper' : undefined });
          return;
        }
        if (!st || (st.displaySurface && st.displaySurface !== 'monitor')) {
          toast(`${m.name} asks to control your screen — share your entire screen (not a window or a tab), then they can ask again`, { icon: '🖥️', duration: 10000 });
          reply(from, { t: 'control-no', why: 'screen' });
          return;
        }
        if (s) { reply(from, { t: 'control-no', why: 'busy', by: s.peer.name }); return; }
        const pick = await askControl(m.name);
        if (pick !== 'yes') { reply(from, { t: 'control-no' }); return; }
        const r = await helperRequest({ t: 'arm', by: m.name, w: st.width || 0, h: st.height || 0 }, ['armed', 'busy']);
        if (r?.t !== 'armed') {
          toast(r?.t === 'busy' ? `${r.by || 'Someone'} is already in control of this PC` : 'Sellspark for Windows didn’t answer — is it running?', { icon: '⚠️' });
          reply(from, { t: 'control-no' });
          return;
        }
        controlSession.set({ role: 'presenter', call: true, peer: { identity: from, name: m.name } });
        reply(from, { t: 'control-ok' });
        freeScreen();
        return;
      }
      if (m.t === 'control-ok') { controlSession.set({ role: 'controller', call: true, peer: { identity: from, name: m.name } }); toast.dismiss('call-ctrl-asked'); toast.success(`${m.name} gave you control`); return; }
      if (m.t === 'control-no') {
        toast.dismiss('call-ctrl-asked');
        toast(m.why === 'screen' ? `${m.name} needs to share their entire screen first — then ask again`
          : m.why === 'helper' ? `${m.name} is installing Sellspark for Windows — ask again in a minute`
            : m.why === 'busy' ? `${m.by || 'Someone else'} is already controlling ${m.name}’s screen`
              : `${m.name} didn’t allow control`, { icon: m.why ? 'ℹ️' : '🙅', duration: 7000 });
        return;
      }
      if (m.t === 'control-stop') { if (s?.call && s.peer.identity === from) { stopCallControl({ tell: false }); toast(`Control ended by ${m.name}`, { icon: '🖱️' }); } return; }
      if (m.t === 'control-blocked') { toast(`${m.name}’s PC blocked that click / key — the window there runs as administrator (or it’s a Windows security screen). Ask ${m.name} to do that step.`, { icon: '🛡️', duration: 9000 }); return; }
      // the controller's mouse / keys → this PC (only from the person allowed)
      if (m.t === 'in' && s?.call && s.role === 'presenter' && s.peer.identity === from && m.m) helperSend(m.m);
    });
    const offHelper = onHelper((h) => {
      const s = controlSession.get();
      if (!s?.call || s.role !== 'presenter') return;
      if (h.t === 'blocked') { sendCallData(s.peer.identity, { t: 'control-blocked', name: meRef.current }); toast(`Windows blocked ${s.peer.name}’s click on a window that runs as administrator — do that step yourself`, { icon: '🛡️', duration: 8000 }); return; }
      if (h.t === 'stopped' || h.t === 'closed') { const n = s.peer.name; stopCallControl(); toast(`You took back control from ${n}`, { icon: '🖱️' }); }
    });
    const offEnd = onCallEnd(() => stopCallControl({ tell: false }));
    return () => { off(); offHelper(); offEnd(); stopCallControl(); };
  }, []);
  // sharing stopped on either side → the session ends
  useEffect(() => {
    const s = controlSession.get();
    if (!s?.call) return;
    if (s.role === 'presenter' && !c.screen) stopCallControl();
    if (s.role === 'controller' && c.peerMedia && !c.peerMedia.screen) stopCallControl({ tell: false });
  }, [c.screen, c.peerMedia?.screen]); // eslint-disable-line react-hooks/exhaustive-deps
}

// the controller: their shared screen, full window; my mouse / keys go to their PC
export function CallControlView({ c }) {
  const s = useControlSession();
  const active = s?.call && s.role === 'controller';
  const area = useRef(null);
  const video = useRef(null);
  const lastMove = useRef(0);
  const wheel = useRef({ dx: 0, dy: 0, t: null });
  const send = useCallback((m) => { if (s) sendCallData(s.peer.identity, { t: 'in', m }); }, [s]);
  const stream = c.remoteStream || (c.members || []).find((m) => m.id === s?.peer.identity)?.stream || null;
  useEffect(() => { if (video.current && video.current.srcObject !== stream) video.current.srcObject = stream; }, [stream, active, c.tick]);

  const pos = useCallback((e) => {
    const v = video.current;
    if (!v || !v.videoWidth) return null;
    const r = v.getBoundingClientRect();
    const k = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
    const w = v.videoWidth * k, h = v.videoHeight * k;
    const x = (e.clientX - (r.left + (r.width - w) / 2)) / w, y = (e.clientY - (r.top + (r.height - h) / 2)) / h;
    if (x < 0 || y < 0 || x > 1 || y > 1) return null;
    return { x: Math.round(x * 10000) / 10000, y: Math.round(y * 10000) / 10000 };
  }, []);
  useEffect(() => {
    if (!active) return undefined;
    const el = area.current;
    el?.focus();
    const onWheel = (e) => {
      e.preventDefault();
      wheel.current.dx += e.deltaX; wheel.current.dy += e.deltaY * (e.deltaMode === 1 ? 33 : 1);
      if (!wheel.current.t) wheel.current.t = setTimeout(() => { send({ t: 'w', dx: wheel.current.dx, dy: wheel.current.dy }); wheel.current = { dx: 0, dy: 0, t: null }; }, 50);
    };
    const release = () => send({ t: 'rel' });
    el?.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('blur', release);
    return () => { el?.removeEventListener('wheel', onWheel); window.removeEventListener('blur', release); };
  }, [active, send]);

  if (!active) return null;
  const key = (d) => (e) => {
    if (e.target.closest?.('button')) return;
    e.preventDefault();
    send({ t: 'k', d, key: e.key, code: e.code, c: e.ctrlKey, a: e.altKey, s: e.shiftKey, mt: e.metaKey });
  };
  return (
    <div className="fixed inset-0 z-[130] flex flex-col bg-slate-100 text-slate-900" role="dialog" aria-label={`Controlling ${s.peer.name}’s screen`}>
      <div className="flex shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-4 py-2 text-[0.875rem] shadow-sm">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sky-50 text-sky-600"><MousePointerClick className="h-4 w-4" /></span>
        <span className="min-w-0 flex-1 truncate"><b className="font-semibold text-slate-900">Controlling {s.peer.name}’s screen</b><span className="hidden text-slate-500 sm:inline"> — your mouse and keyboard work on their computer</span></span>
        <button type="button" onClick={() => stopCallControl()} className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-[0.8125rem] font-bold text-white hover:bg-rose-700"><X className="h-4 w-4" />Stop control</button>
      </div>
      <div ref={area} tabIndex={0} className="relative min-h-0 flex-1 cursor-default bg-black outline-none"
        onPointerMove={(e) => { const now = performance.now(); if (now - lastMove.current < 33) return; const p = pos(e); if (!p) return; lastMove.current = now; send({ t: 'm', ...p }); }}
        onPointerDown={(e) => { area.current?.focus(); const p = pos(e); if (!p) return; e.currentTarget.setPointerCapture?.(e.pointerId); send({ t: 'd', b: e.button, ...p }); }}
        onPointerUp={(e) => { const p = pos(e); send(p ? { t: 'u', b: e.button, ...p } : { t: 'u', b: e.button, x: 0.5, y: 0.5 }); }}
        onContextMenu={(e) => e.preventDefault()}
        onKeyDown={key(true)} onKeyUp={key(false)}>
        <video ref={video} autoPlay playsInline muted className="pointer-events-none h-full w-full object-contain" />
      </div>
    </div>
  );
}
