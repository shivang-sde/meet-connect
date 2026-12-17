// ─────────────────────────────────────────────────────────────
// src/meet/ControlView.jsx  —  controlling someone's screen (the controller)
// ─────────────────────────────────────────────────────────────
// Full-window view of the presenter's shared screen. Mouse moves, clicks,
// scrolling and keys over it go to the presenter's page ('allatone-input'),
// which hands them to the Sellspark Helper on their PC.
//   positions: 0…1 of the picture (letterboxing left out)
//   moves are sent "lossy" (~30 a second), clicks / keys reliably
// Stop: the button (or the presenter takes it back).
// ─────────────────────────────────────────────────────────────

import { useCallback, useEffect, useRef } from 'react';
import { VideoTrack, useRoomContext, useTracks } from '@livekit/components-react';
import { Track } from 'livekit-client';
import { MousePointerClick, X } from 'lucide-react';
import { useControlSession } from './helper';
import { INPUT_TOPIC, stopControl } from './roomControl';

const enc = new TextEncoder();

export default function ControlView() {
  const room = useRoomContext();
  const s = useControlSession();
  const shares = useTracks([Track.Source.ScreenShare], { onlySubscribed: true });
  const area = useRef(null);
  const lastMove = useRef(0);
  const wheel = useRef({ dx: 0, dy: 0, t: null });
  const active = s?.role === 'controller' && !s.call;   // a call's control has its own view (chat/callControl.jsx)
  const track = active ? shares.find((t) => t.participant.identity === s.peer.identity) : null;

  const send = useCallback((m, reliable = true) => {
    if (!room || !s) return;
    room.localParticipant.publishData(enc.encode(JSON.stringify(m)), { reliable, destinationIdentities: [s.peer.identity], topic: INPUT_TOPIC }).catch(() => {});
  }, [room, s]);

  // pointer → 0…1 of the shown picture (or null outside it)
  const pos = useCallback((e) => {
    const v = area.current?.querySelector('video');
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
    const release = () => send({ t: 'rel' });   // leaving the window: let go of any held key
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
    <div className="fixed inset-0 z-[90] flex flex-col bg-slate-100 text-slate-900" role="dialog" aria-label={`Controlling ${s.peer.name}’s screen`}>
      <div className="flex shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-4 py-2 text-[0.875rem] shadow-sm">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sky-50 text-sky-600"><MousePointerClick className="h-4 w-4" /></span>
        <span className="min-w-0 flex-1 truncate"><b className="font-semibold text-slate-900">Controlling {s.peer.name}’s screen</b><span className="hidden text-slate-500 sm:inline"> — your mouse and keyboard work on their computer</span></span>
        <button type="button" onClick={() => stopControl(room)} className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-[0.8125rem] font-bold text-white hover:bg-rose-700"><X className="h-4 w-4" />Stop control</button>
      </div>
      <div ref={area} tabIndex={0} className="relative min-h-0 flex-1 cursor-default outline-none"
        onPointerMove={(e) => { const now = performance.now(); if (now - lastMove.current < 33) return; const p = pos(e); if (!p) return; lastMove.current = now; send({ t: 'm', ...p }, false); }}
        onPointerDown={(e) => { area.current?.focus(); const p = pos(e); if (!p) return; e.currentTarget.setPointerCapture?.(e.pointerId); send({ t: 'd', b: e.button, ...p }); }}
        onPointerUp={(e) => { const p = pos(e) || { x: -1, y: -1 }; if (p.x < 0) { send({ t: 'u', b: e.button, x: 0.5, y: 0.5 }); return; } send({ t: 'u', b: e.button, ...p }); }}
        onContextMenu={(e) => e.preventDefault()}
        onKeyDown={key(true)} onKeyUp={key(false)}>
        {track ? <VideoTrack trackRef={track} className="pointer-events-none h-full w-full object-contain" />
          : <p className="flex h-full items-center justify-center text-slate-500">Waiting for {s.peer.name}’s screen…</p>}
      </div>
    </div>
  );
}
