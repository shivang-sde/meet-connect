// ─────────────────────────────────────────────────────────────
// src/meet/roomControl.jsx  —  person-to-person requests inside a meeting
// ─────────────────────────────────────────────────────────────
// Sent as LiveKit data to one person (topic 'allatone-ctrl'):
//   present-ask / present-ok / present-no   "Rahul wants to share screen"
//       → the presenter allows → their share stops → Rahul gets "Share now"
//       (browsers only start screen sharing from a click)
//   unmute-ask                              host: "please unmute" (nobody can
//       switch on someone else's microphone)
//   control-ask / control-ok / control-no / control-stop   "Request control":
//       with the Sellspark Helper on the presenter's PC (meet/helper.js) and
//       their ENTIRE screen shared → Allow → the requester gets a control view;
//       their mouse / keys travel as 'allatone-input' data to the presenter's
//       page, which hands them to the helper. Stop: either side, or Stop /
//       Ctrl+Alt+Q on the presenter's PC. Without the helper: get it, or
//       RustDesk (the presenter sends their RustDesk ID) as before.
// Also: the Share-screen button asks first when someone else is presenting,
// pop-ups when people join / leave, and the scheduled-time reminder.
// ─────────────────────────────────────────────────────────────

import { useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import { RoomEvent, Track } from 'livekit-client';
import { DESKTOP_DOWNLOAD, connectHelper, controlSession, helperRequest, helperSend, onHelper, openInstallerDownload } from './helper';

const TOPIC = 'allatone-ctrl';
export const INPUT_TOPIC = 'allatone-input';
const RD_KEY = 'allatone.rustdeskId';
export const rustdeskId = () => { try { return localStorage.getItem(RD_KEY) || ''; } catch { return ''; } };
const saveRustdeskId = (v) => { try { localStorage.setItem(RD_KEY, v); } catch { /* private window */ } };

export function sendCtrl(room, identity, msg) {
  return room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ ...msg, from: room.localParticipant.identity, name: room.localParticipant.name || 'Someone' })), { reliable: true, destinationIdentities: [identity], topic: TOPIC });
}
export const presenter = (room) => [...room.remoteParticipants.values()].find((p) => p.isScreenShareEnabled) || null;

export function ask(text, { yes = 'Allow', no = 'Not now', icon = '🙋', input } = {}) {
  return new Promise((resolve) => {
    let val = input?.value || '';
    const id = toast((t) => (
      <span className="flex w-80 max-w-full flex-col gap-2" role="alertdialog" aria-label={text}>
        <span className="text-[0.9375rem] font-semibold text-slate-900">{text}</span>
        {input && <input defaultValue={val} onChange={(e) => { val = e.target.value; }} placeholder={input.placeholder} aria-label={input.placeholder} className="h-9 rounded-lg border border-slate-300 px-2.5 text-[0.875rem] focus:border-emerald-500 focus:outline-none" />}
        <span className="flex justify-end gap-2">
          <button type="button" onClick={() => { toast.dismiss(t.id); resolve(null); }} className="rounded-lg border border-slate-200 px-3 py-1.5 text-[0.8125rem] font-semibold text-slate-700 hover:bg-slate-50">{no}</button>
          <button type="button" onClick={() => { toast.dismiss(t.id); resolve(input ? val.trim() : true); }} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-[0.8125rem] font-semibold text-white hover:bg-emerald-700">{yes}</button>
        </span>
      </span>
    ), { duration: 45000, icon });
    setTimeout(() => { toast.dismiss(id); resolve(null); }, 45500);
  });
}

// one of several choices → its key (or null)
export function choose(text, options, note, toastId) {
  return new Promise((resolve) => {
    const id = toast((t) => (
      <span className="flex w-80 max-w-full flex-col gap-2" role="alertdialog" aria-label={text}>
        <span className="text-[0.9375rem] font-semibold text-slate-900">{text}</span>
        {note && <span className="text-[0.8125rem] text-slate-600">{note}</span>}
        <span className="flex flex-wrap justify-end gap-2">
          {options.map(([k, l], i) => (
            <button key={k} type="button" onClick={() => { toast.dismiss(t.id); resolve(k); }}
              className={i === 0 ? 'rounded-lg bg-emerald-600 px-3 py-1.5 text-[0.8125rem] font-semibold text-white hover:bg-emerald-700' : 'rounded-lg border border-slate-200 px-3 py-1.5 text-[0.8125rem] font-semibold text-slate-700 hover:bg-slate-50'}>{l}</button>
          ))}
        </span>
      </span>
    ), { duration: 45000, icon: '🖱️', ...(toastId ? { id: toastId } : {}) });
    setTimeout(() => { toast.dismiss(id); resolve(null); }, 45500);
  });
}

// "<name> asks to control your screen": in the page AND — so it's seen while you work in
// another program — as the desktop app's card on top of everything (or a system
// notification in a browser tab in the background). The first answer wins; the other closes.
const desk = () => (typeof window !== 'undefined' ? window.allatoneDesktop : null);
export async function askControl(name) {
  const tid = `ctrl-ask-${Date.now()}`;
  const card = desk()?.session?.ask ? `ask-${Date.now()}` : null;
  const note = 'They can use your mouse and keyboard. Take it back any time: Stop on the red bar, or Ctrl+Alt+Q.';
  let n = null;
  if (!card && document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try { n = new Notification(`${name} asks to control your screen`, { body: 'Open Sellspark to allow or refuse', icon: '/icons/chat-192.png', tag: tid, requireInteraction: true }); n.onclick = () => { window.focus(); n.close(); }; } catch { n = null; }
  }
  const races = [choose(`${name} asks to control your screen`, [['yes', 'Allow'], ['no', 'No']], note, tid)];
  if (card) races.push(desk().session.ask({ id: card, kind: 'control', name }).then((a) => (a === 'allow' ? 'yes' : a === 'decline' ? 'no' : new Promise(() => {}))).catch(() => new Promise(() => {})));
  const pick = await Promise.race(races);
  toast.dismiss(tid);
  if (card) desk().session.askClear(card);
  n?.close();
  return pick;
}
// control allowed in the desktop app → the meeting / call goes to the small window (hidden from
// the shared picture), so the whole screen is free for the person in control
export const freeScreen = () => { try { desk()?.session?.mini(true); } catch { /* older app */ } };

// end a control session from this side (either role)
export function stopControl(room, { tell = true } = {}) {
  const s = controlSession.get();
  if (!s) return;
  if (s.role === 'presenter') helperSend({ t: 'disarm' });
  if (tell && room) sendCtrl(room, s.peer.identity, { t: 'control-stop' }).catch(() => {});
  controlSession.clear();
}

// share screen (from a click — the browser asks what to share)
export const shareNow = (room) => room.localParticipant.setScreenShareEnabled(true, { selfBrowserSurface: 'exclude', surfaceSwitching: 'include' }).catch(() => {});

export function useRoomControl(room, info) {
  const started = useRef(Date.now());
  // one "may I present?" at a time: asks I'm answering (by person) / the ask I sent (until answered)
  const answering = useRef(new Set());
  const asked = useRef(0);
  // incoming requests
  useEffect(() => {
    if (!room) return undefined;
    const on = async (payload, _p, _k, topic) => {
      if (topic !== TOPIC) return;
      let m; try { m = JSON.parse(new TextDecoder().decode(payload)); } catch { return; }
      if (m.t === 'present-ask') {
        if (answering.current.has(m.from)) return;   // already on screen — one question per person
        answering.current.add(m.from);
        try {
          const ok = await ask(`${m.name} wants to share their screen`, { yes: 'Let them present', no: 'Not now', icon: '🖥️' });
          if (ok) { await room.localParticipant.setScreenShareEnabled(false).catch(() => {}); sendCtrl(room, m.from, { t: 'present-ok' }); } else sendCtrl(room, m.from, { t: 'present-no' });
        } finally { answering.current.delete(m.from); }
      }
      if (m.t === 'present-ok' || m.t === 'present-no') asked.current = 0;
      if (m.t === 'present-ok') {
        // same id → a second "your turn" replaces the first instead of stacking
        toast.dismiss('present-asked');
        toast((t) => (
          <span className="flex items-center gap-3"><span className="text-[0.875rem] font-semibold text-slate-900">{m.name} stopped presenting — your turn</span>
            <button type="button" onClick={() => { toast.dismiss(t.id); shareNow(room); }} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-[0.8125rem] font-semibold text-white hover:bg-emerald-700">Share now</button></span>
        ), { id: 'present-ok', duration: 30000, icon: '🖥️' });
      }
      if (m.t === 'present-no') { toast.dismiss('present-asked'); toast(`${m.name} isn’t ready to hand over yet`, { id: 'present-no', icon: '⏳' }); }
      if (m.t === 'unmute-ask') {
        const ok = await ask(`${m.name} asks you to unmute`, { yes: 'Unmute', no: 'Stay muted', icon: '🎙️' });
        if (ok) room.localParticipant.setMicrophoneEnabled(true).catch(() => {});
      }
      if (m.t === 'control-ask') {
        const share = room.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track?.mediaStreamTrack;
        const st = share?.getSettings?.() || {};
        const helper = await connectHelper();
        if (helper) {
          if (!share || (st.displaySurface && st.displaySurface !== 'monitor')) {
            toast(`${m.name} asks to control your screen — share your entire screen (not a window or a tab), then they can ask again`, { icon: '🖥️', duration: 10000 });
            sendCtrl(room, m.from, { t: 'control-no', why: 'screen' });
            return;
          }
          const s0 = controlSession.get();
          if (s0) { sendCtrl(room, m.from, { t: 'control-no', why: 'busy', by: s0.peer.name }); return; }
          const pick = await askControl(m.name);
          if (pick !== 'yes') { sendCtrl(room, m.from, { t: 'control-no' }); return; }
          const r = await helperRequest({ t: 'arm', by: m.name, w: st.width || 0, h: st.height || 0 }, ['armed', 'busy']);
          if (r?.t !== 'armed') {
            toast(r?.t === 'busy' ? `${r.by || 'Someone'} is already in control of this PC` : 'The Sellspark Helper didn’t answer — is it running?', { icon: '⚠️' });
            sendCtrl(room, m.from, { t: 'control-no' });
            return;
          }
          controlSession.set({ role: 'presenter', peer: { identity: m.from, name: m.name } });
          sendCtrl(room, m.from, { t: 'control-ok', mode: 'helper' });
          freeScreen();
          return;
        }
        // nothing on this PC can move the mouse: get Sellspark for Windows (one install), or RustDesk
        const pick = await choose(`${m.name} asks to control your screen`, [['get', 'Get Sellspark for Windows'], ['rustdesk', 'Use RustDesk'], ['no', 'No']],
          'Take control needs Sellspark for Windows on this PC — one install; it then also works for meetings in the browser while the app runs.');
        if (pick === 'get') {
          const ok = await openInstallerDownload(DESKTOP_DOWNLOAD);
          toast(ok
            ? 'Install Sellspark-Connect-Setup.exe and open it — then they can ask again'
            : 'The Sellpark Connect Windows installer is not available yet.', { icon: '⬇️', duration: 10000 });
          sendCtrl(room, m.from, { t: 'control-no', why: 'helper' });
        } else if (pick === 'rustdesk') {
          const id = await ask('Your RustDesk ID', { yes: 'Send', no: 'Cancel', icon: '🖱️', input: { placeholder: 'Your RustDesk ID (from the RustDesk app)', value: rustdeskId() } });
          if (id) { saveRustdeskId(id); sendCtrl(room, m.from, { t: 'control-ok', rid: id }); toast('Accept the connection when RustDesk asks', { icon: '🖱️' }); } else sendCtrl(room, m.from, { t: 'control-no' });
        } else sendCtrl(room, m.from, { t: 'control-no' });
      }
      if (m.t === 'control-ok' && m.mode === 'helper') {
        controlSession.set({ role: 'controller', peer: { identity: m.from, name: m.name } });
        toast.success(`${m.name} gave you control`);
      }
      if (m.t === 'control-stop') {
        const s = controlSession.get();
        if (s && s.peer.identity === m.from) { stopControl(room, { tell: false }); toast(`Control ended by ${m.name}`, { icon: '🖱️' }); }
      }
      if (m.t === 'control-ok' && m.rid) {
        toast((t) => (
          <span className="flex flex-col gap-2"><span className="text-[0.875rem] font-semibold text-slate-900">{m.name} allowed control</span>
            <span className="flex gap-2">
              <a href={`rustdesk://${encodeURIComponent(m.rid)}`} onClick={() => toast.dismiss(t.id)} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-[0.8125rem] font-semibold text-white hover:bg-emerald-700">Open RustDesk</a>
              <a href="https://rustdesk.com/download" target="_blank" rel="noopener noreferrer" className="rounded-lg border border-slate-200 px-3 py-1.5 text-[0.8125rem] font-semibold text-slate-700 hover:bg-slate-50">Get RustDesk</a>
            </span><span className="text-[0.75rem] text-slate-500">ID {m.rid}</span></span>
        ), { duration: 60000, icon: '🖱️' });
      }
      if (m.t === 'control-blocked') toast(`${m.name}’s PC blocked that click / key — the window there runs as administrator (or it’s a Windows security screen). Ask ${m.name} to do that step.`, { icon: '🛡️', duration: 9000 });
      if (m.t === 'control-no') {
        toast(m.why === 'screen' ? `${m.name} needs to share their entire screen first — then ask again`
          : m.why === 'helper' ? `${m.name} is installing the Sellspark Helper — ask again in a minute`
            : m.why === 'busy' ? `${m.by || 'Someone else'} is already controlling ${m.name}’s screen`
              : `${m.name} didn’t allow control`, { icon: m.why ? 'ℹ️' : '🙅', duration: 7000 });
      }
    };
    room.on(RoomEvent.DataReceived, on);
    return () => { room.off(RoomEvent.DataReceived, on); };
  }, [room]);

  // presenter: the controller's mouse / keys → the helper (only from the person allowed)
  useEffect(() => {
    if (!room) return undefined;
    const on = (payload, participant, _k, topic) => {
      if (topic !== INPUT_TOPIC) return;
      const s = controlSession.get();
      if (s?.role !== 'presenter' || participant?.identity !== s.peer.identity) return;
      try { helperSend(JSON.parse(new TextDecoder().decode(payload))); } catch { /* bad data */ }
    };
    // Stop / Ctrl+Alt+Q on this PC, or the helper closed
    const offHelper = onHelper((m) => {
      // Windows refused the input (an administrator window / secure screen) → tell both people
      if (m.t === 'blocked' && controlSession.get()?.role === 'presenter') {
        const s = controlSession.get();
        sendCtrl(room, s.peer.identity, { t: 'control-blocked' }).catch(() => {});
        toast(`Windows blocked ${s.peer.name}’s click on a window that runs as administrator — do that step yourself`, { icon: '🛡️', duration: 8000 });
        return;
      }
      if ((m.t === 'stopped' || m.t === 'closed') && controlSession.get()?.role === 'presenter') {
        const name = controlSession.get().peer.name;
        stopControl(room);
        toast(`You took back control from ${name}`, { icon: '🖱️' });
      }
    });
    // presenting stopped / the other person left → the session ends
    const unpub = (pub) => { if (pub?.source === Track.Source.ScreenShare && controlSession.get()?.role === 'presenter') stopControl(room); };
    const unpubRemote = (pub, p) => { const s = controlSession.get(); if (pub?.source === Track.Source.ScreenShare && s?.role === 'controller' && p?.identity === s.peer.identity) stopControl(room, { tell: false }); };
    const left = (p) => { if (controlSession.get()?.peer.identity === p.identity) stopControl(room, { tell: false }); };
    room.on(RoomEvent.DataReceived, on).on(RoomEvent.LocalTrackUnpublished, unpub).on(RoomEvent.TrackUnpublished, unpubRemote).on(RoomEvent.ParticipantDisconnected, left);
    return () => {
      room.off(RoomEvent.DataReceived, on).off(RoomEvent.LocalTrackUnpublished, unpub).off(RoomEvent.TrackUnpublished, unpubRemote).off(RoomEvent.ParticipantDisconnected, left);
      offHelper();
      stopControl(room);
    };
  }, [room]);

  // Share screen while someone else presents → ask them first
  useEffect(() => {
    if (!room) return undefined;
    const click = (e) => {
      const b = e.target.closest?.('.lk-control-bar button[data-lk-source="screen_share"]');
      if (!b || room.localParticipant.isScreenShareEnabled) return;
      const p = presenter(room);
      if (!p) return;
      e.preventDefault(); e.stopImmediatePropagation();
      // already asked and no answer yet (they have 45 s) → don't ask again
      if (asked.current && Date.now() - asked.current < 46000) { toast(`Still waiting for ${p.name || 'the presenter'} to answer`, { id: 'present-asked', icon: '⏳' }); return; }
      asked.current = Date.now();
      sendCtrl(room, p.identity, { t: 'present-ask' });
      toast(`Asked ${p.name || 'the presenter'} to let you present`, { id: 'present-asked', icon: '🙋' });
    };
    document.addEventListener('click', click, true);
    return () => document.removeEventListener('click', click, true);
  }, [room]);

  // joined / left pop-ups (not the first seconds, not the recorder)
  useEffect(() => {
    if (!room) return undefined;
    const quiet = (p) => Date.now() - started.current < 4000 || /^EG_/.test(p.identity) || p.isAgent;
    const join = (p) => { if (!quiet(p)) toast(`${p.name || 'Someone'} joined`, { icon: '👋', duration: 3000 }); };
    const left = (p) => { if (!quiet(p)) toast(`${p.name || 'Someone'} left`, { icon: '🚪', duration: 3000 }); };
    room.on(RoomEvent.ParticipantConnected, join).on(RoomEvent.ParticipantDisconnected, left);
    return () => { room.off(RoomEvent.ParticipantConnected, join).off(RoomEvent.ParticipantDisconnected, left); };
  }, [room]);

  // everyone else left → "Continue" or "Leave meeting" (gone again when someone joins)
  useEffect(() => {
    if (!room) return undefined;
    const people = () => [...room.remoteParticipants.values()].filter((p) => !/^EG_/.test(p.identity) && !p.isAgent).length;
    const left = (p) => {
      if (/^EG_/.test(p.identity) || p.isAgent || people() > 0) return;
      toast.dismiss('meet-alone');
      toast((t) => (
        <span className="flex w-80 max-w-full flex-col gap-2" role="alertdialog" aria-label="You’re the only one left">
          <span className="text-[0.9375rem] font-semibold text-slate-900">{p.name || 'Everyone else'} left — you’re the only one here</span>
          <span className="text-[0.8125rem] text-slate-600">Leave the meeting, or continue and wait for others.</span>
          <span className="flex justify-end gap-2">
            <button type="button" onClick={() => toast.dismiss(t.id)} className="rounded-lg border border-slate-200 px-3 py-1.5 text-[0.8125rem] font-semibold text-slate-700 hover:bg-slate-50">Continue</button>
            <button type="button" onClick={() => { toast.dismiss(t.id); room.disconnect(); }} className="rounded-lg bg-rose-600 px-3 py-1.5 text-[0.8125rem] font-semibold text-white hover:bg-rose-700">Leave meeting</button>
          </span>
        </span>
      ), { id: 'meet-alone', duration: Infinity, icon: '👋' });
    };
    const joined = () => toast.dismiss('meet-alone');
    room.on(RoomEvent.ParticipantDisconnected, left).on(RoomEvent.ParticipantConnected, joined);
    return () => { room.off(RoomEvent.ParticipantDisconnected, left).off(RoomEvent.ParticipantConnected, joined); toast.dismiss('meet-alone'); };
  }, [room]);

  // scheduled time: 5 minutes left, then over (the meeting carries on)
  useEffect(() => {
    if (!info?.startsAt || !info?.durationMin || info.kind === 'instant') return undefined;
    const end = new Date(info.startsAt).getTime() + info.durationMin * 60000;
    const ts = [];
    const at = (when, fn) => { const d = when - Date.now(); if (d > 0) ts.push(setTimeout(fn, d)); };
    at(end - 5 * 60000, () => toast('5 minutes left of the scheduled time', { icon: '⏳', duration: 8000 }));
    at(end, () => toast(`⏰ The scheduled ${info.durationMin} min are over — the meeting continues`, { duration: 12000 }));
    return () => ts.forEach(clearTimeout);
  }, [info?.startsAt, info?.durationMin, info?.kind]);
}

export const TRACK_SCREEN = Track.Source.ScreenShare;
