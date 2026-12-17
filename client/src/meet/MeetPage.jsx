// ─────────────────────────────────────────────────────────────
// src/meet/MeetPage.jsx  —  Sellspark Connect meeting room (/meet/<code>)
// ─────────────────────────────────────────────────────────────
// Open to everyone with the link:
//   invited / host / chat members (signed in)   → straight in
//   outside guests with a personal link (?t=…)  → straight in
//   anyone else with the link                   → "Ask to join", waits
//                                                 until a host lets them in
// Before joining: camera / mic preview, devices, name. In the room:
// LiveKit's conference view (grid, speaker, screen share, chat) with a
// Sellspark Connect bar on top — meeting name, timer, copy link, and for hosts:
// waiting room (let in / turn away), people (mute / remove), record, end
// for all. While a recording runs everyone sees a red "Recording" badge.
// Notes: the Sellspark team writes shared meeting notes in a side panel
// (guests, clients and candidates don't get the button or the notes).
// Raise hand (everyone; hosts can lower others' hands) and a strip under
// the bar saying who is presenting and whose hands are up; your own shared
// screen gets a green frame and says what you're sharing.
// The room runs in MeetingLayer (mounted once in App, see meetSession.js):
// signed-in people can Minimise it to a small window and keep using the
// app — chat, schedule a meeting — then bring it back full screen.
// Sound and video go through the LiveKit server, not HRMS.
// ─────────────────────────────────────────────────────────────

import BackgroundPicker from '../media/BackgroundPicker';
import { ScreenShareZoom } from '../media/ZoomControls';
import { expandFrame, frameDesk, frameFill, reportSession, useFrameFill } from './frameSession';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { LiveKitRoom, PreJoin, RoomAudioRenderer, TrackToggle, VideoConference, VideoTrack, useIsRecording, useParticipants, useRoomContext, useSpeakingParticipants, useTracks } from '@livekit/components-react';
import { ConnectionState, DefaultReconnectPolicy, DisconnectReason, RoomEvent, Track } from 'livekit-client';
import { blurPref, blurProcessor, onBlurPref, setBlurPref } from '../media/backgroundBlur';
import '@livekit/components-styles';
import './meet.css';
import { PanelLeftClose, PanelLeftOpen, ArrowLeft, Check, Circle, Clock, Sparkles, Copy, Crown, Link2, Mic, MousePointerClick, DoorOpen, Expand, Hand, Loader2, Mail, Maximize2, MessageSquare, MicOff, Minimize2, MonitorUp, NotebookPen, PhoneOff, PictureInPicture2, ShieldCheck, Shrink, Square, UserMinus, UserPlus, Users, X } from 'lucide-react';
import { authApi, meetApi } from '../api/endpoints';
import { onChat } from '../chat/chatSocket';
import { BrandMark, BrandWordmark } from '../components/brand/Brand';
import MeetingNotes from './MeetingNotes';
import { meetSession, meetingEnded, openMeeting, rejoinMeeting, setMeetMinimized, updateMeeting, useMeetSession } from './meetSession';
import { useAuth } from '../context/AuthContext';
import useFullscreen from '../components/ui/useFullscreen';
import { uidOf } from './identity';
import { onNativeHangUp, setOngoing } from '../native/ongoing';
import useDraggable from '../components/ui/useDraggable';
import { Modal, PeoplePicker } from '../chat/pickers';
import MeetingChat from './MeetingChat';
import { presenter, sendCtrl, stopControl, useRoomControl } from './roomControl';
import ControlView from './ControlView';
import { useControlSession } from './helper';
import { FloatPortal, backToPage, canFloat, openFloat, useAutoFloat, useFloat } from './floatWindow';

const err = (e, f) => e?.response?.data?.message || f;
const when = (d) => (d ? new Date(d).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '');

export default function MeetPage() {
  const navigate = useNavigate();
  const { code } = useParams();
  const [params] = useSearchParams();
  const guestToken = params.get('t');
  const guestLink = params.get('g');   // the host's guest link: just a name, no waiting
  const [info, setInfo] = useState(null);
  const [problem, setProblem] = useState('');
  const [phase, setPhase] = useState('prejoin');   // prejoin · code · knocking · room · left · denied
  const [email, setEmail] = useState('');
  const [codeReq, setCodeReq] = useState(null);     // { requestId, email } — invited email, code sent
  const [choices, setChoices] = useState(null);
  const [conn, setConn] = useState(null);           // { token, url, role }
  const [busy, setBusy] = useState(false);
  const knock = useRef(null);
  const session = useMeetSession();
  const here = session.active?.code === code;

  // in → hand the room to MeetingLayer; it tells us when it ends
  useEffect(() => {
    if (phase === 'room' && conn && info && !here) openMeeting({ id: Date.now(), code, info, conn, choices });
  }, [phase, conn]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (session.ended?.code === code && phase === 'room') setPhase('left'); }, [session.ended]);   // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    document.title = 'Sellspark Connect meeting';
    meetApi.info(code, guestToken).then((r) => { setInfo(r.data.data); document.title = `${r.data.data.title} · Sellspark Connect`; }).catch((e) => setProblem(err(e, 'Meeting not found — check the link')));
  }, [code, guestToken]);

  // waiting room: ask every 2 s
  useEffect(() => {
    if (phase !== 'knocking') return undefined;
    const t = setInterval(async () => {
      try {
        const r = await meetApi.knockStatus(code, knock.current.id, knock.current.secret);
        const d = r.data.data;
        if (d.status === 'admitted') { setConn(d); setPhase('room'); }
        if (d.status === 'denied') setPhase('denied');
        if (d.status === 'closed') { setProblem('This meeting has ended'); setPhase('prejoin'); }
      } catch { /* try again */ }
    }, 2000);
    return () => clearInterval(t);
  }, [phase, code]);

  async function go(values) {
    setChoices(values);
    setBusy(true);
    try {
      if (info.me?.invited || guestToken) {
        const r = await meetApi.join(code, guestToken ? { t: guestToken, name: values.username } : {});
        if (r.data.data.token) { setConn(r.data.data); setPhase('room'); return; }
      }
      // name (+ email): an invited email gets a code by email; the guest link lets
      // you straight in; anyone else waits for the host
      const r = await meetApi.guest(code, values.username, email.trim(), guestLink || undefined);
      const d = r.data.data;
      if (d.needCode) { setCodeReq(d); setPhase('code'); return; }
      if (d.token) { setConn(d); setPhase('room'); return; }
      knock.current = { id: d.knockId, secret: d.secret };
      setPhase('knocking');
    } catch (e) { toast.error(err(e, 'Could not join')); } finally { setBusy(false); }
  }

  if (problem && phase !== 'room') return <Center><p className="text-[1.25rem] font-bold">{problem}</p><a href="/chatapp" className="text-emerald-300 hover:underline">Go to Sellspark Connect</a></Center>;
  if (!info) return <Center><Loader2 className="h-8 w-8 animate-spin text-emerald-400" /></Center>;
  if (!info.configured) return <Center><p className="text-[1.25rem] font-bold">Meetings aren’t set up yet</p><p className="text-white/70">Ask your administrator to connect the meeting server.</p></Center>;

  // the meeting runs in a small / own window — this page has no app menu, so offer the way back (the meeting carries on)
  const backToApp = <button type="button" onClick={() => navigate('/chatapp')} className="mt-1 inline-flex items-center gap-2 rounded-xl px-4 py-2 text-[0.9375rem] font-semibold text-emerald-300 hover:bg-white/10"><ArrowLeft className="h-4 w-4" />Back to Sellspark Connect</button>;
  if (here && session.minimized) return <Center><Minimize2 className="h-12 w-12 text-emerald-400" /><p className="text-[1.5rem] font-bold">{info.title} is running in a small window</p><button type="button" onClick={() => setMeetMinimized(false)} className="rounded-xl bg-emerald-600 px-5 py-2.5 font-semibold hover:bg-emerald-700">Back to the meeting</button>{backToApp}</Center>;
  if (here && desk()?.meeting?.open) return <Center><Maximize2 className="h-12 w-12 text-emerald-400" /><p className="text-[1.5rem] font-bold">{info.title} is open in its own window</p><p className="text-white/70">Keep using Sellspark Connect here — the meeting carries on.</p><div className="flex gap-3"><button type="button" onClick={() => desk().meeting.focus()} className="rounded-xl bg-emerald-600 px-5 py-2.5 font-semibold hover:bg-emerald-700">Show the meeting</button><button type="button" onClick={() => desk().meeting.leave()} className="rounded-xl border border-white/20 px-5 py-2.5 font-semibold hover:bg-white/10">Leave</button></div>{backToApp}</Center>;
  if ((phase === 'room' && conn) || here) return <div className="h-[100dvh] bg-[#111]" />;   // MeetingLayer shows the room on top
  if (phase === 'left') return <Center><DoorOpen className="h-12 w-12 text-emerald-400" /><p className="text-[1.5rem] font-bold">You left the meeting</p><div className="flex gap-3"><button type="button" onClick={() => setPhase('prejoin')} className="rounded-xl bg-emerald-600 px-5 py-2.5 font-semibold hover:bg-emerald-700">Rejoin</button>{info.me && <a href="/chatapp?tab=meetings" className="rounded-xl border border-white/20 px-5 py-2.5 font-semibold hover:bg-white/10">Back to Sellspark Connect</a>}</div></Center>;
  if (phase === 'code') return <CodeStep code={code} req={codeReq} name={choices?.username} email={email} onIn={(d) => { setConn(d); setPhase('room'); }} onBack={() => setPhase('prejoin')} onResent={setCodeReq} />;
  if (phase === 'denied') return <Center><X className="h-12 w-12 text-rose-400" /><p className="text-[1.5rem] font-bold">The host didn’t let you in</p><p className="text-white/70">If you think this is a mistake, contact the person who invited you.</p></Center>;
  if (phase === 'knocking') return <Center><span className="relative flex h-20 w-20 items-center justify-center"><span className="absolute inset-0 animate-ping rounded-full bg-emerald-400/30" /><Clock className="h-10 w-10 text-emerald-300" /></span><p className="text-[1.5rem] font-bold">Waiting for the host to let you in…</p><p className="text-white/70">{info.title} · hosted by {info.hostName}</p><button type="button" onClick={() => setPhase('prejoin')} className="rounded-xl border border-white/20 px-5 py-2 text-[0.875rem] font-semibold hover:bg-white/10">Cancel</button></Center>;

  // ── before joining ──
  return (
    <div className="min-h-[100dvh] bg-gradient-to-br from-slate-950 via-slate-900 to-emerald-950 text-white">
      <header className="flex items-center gap-3 px-6 py-4"><BrandMark size={32} /><p className="flex items-baseline gap-2"><BrandWordmark size={18} /><span className="text-[1.0625rem] font-bold">Connect</span></p></header>
      <div className="mx-auto grid max-w-6xl items-center gap-10 px-6 pb-12 pt-4 lg:grid-cols-[1fr_24rem]">
        <div data-lk-theme="default" className="[&_.lk-prejoin]:w-full [&_.lk-prejoin]:max-w-none">
          {!info.me?.invited && !guestToken && (
            <label className="mb-3 block text-[0.875rem] text-white/80">Your email <span className="text-white/50">(optional — use the one your invitation was sent to)</span>
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" autoComplete="email" aria-label="Your email"
                className="mt-1.5 h-11 w-full rounded-lg border border-white/15 bg-white/5 px-3 text-[0.9375rem] text-white placeholder:text-white/30 focus:border-emerald-400 focus:outline-none" />
            </label>
          )}
          <PreJoin onSubmit={go} joinLabel={busy ? 'Joining…' : info.me?.invited || guestToken ? 'Join now' : 'Ask to join'} userLabel="Your name"
            defaults={{ username: info.me?.name || info.guest?.name || '', videoEnabled: !info.audioOnly, audioEnabled: true }} persistUserChoices={false}
            onValidate={(v) => (v.username || '').trim().length >= 2 && (info.me?.invited || guestToken || !email.trim() || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))} onError={(e) => toast.error(e.message)} />
        </div>
        <aside className="space-y-4">
          <p className="text-[0.8125rem] font-semibold uppercase tracking-wider text-emerald-300">{info.kind === 'interview' ? 'Interview' : info.audioOnly ? 'Audio call' : 'Meeting'}</p>
          <h1 className="text-[2rem] font-bold leading-tight">{info.title}</h1>
          <p className="text-white/70">Hosted by {info.hostName}{info.startsAt ? ` · ${when(info.startsAt)}` : ''}{info.durationMin ? ` · ${info.durationMin} min` : ''}</p>
          {info.repeats && <p className="text-[0.875rem] text-white/60">{info.repeats}</p>}
          {info.status === 'live' && <p className="inline-flex items-center gap-2 rounded-full bg-emerald-500/15 px-3 py-1 text-[0.8125rem] font-semibold text-emerald-300"><span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />In progress</p>}
          {info.canRecord && <p className="flex items-start gap-2 text-[0.8125rem] text-white/50"><Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 fill-rose-500 text-rose-500" />The host may record this meeting. You’ll see a red “Recording” sign while it is recorded.</p>}
          <p className="flex items-start gap-2 text-[0.875rem] text-white/60"><ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />{info.me?.invited ? 'You’re invited — you’ll join straight away.' : guestToken ? 'Your personal link — you’ll join straight away.' : info.waitingRoom ? 'The host will let you in.' : 'You’ll join straight away.'}</p>
        </aside>
      </div>
    </div>
  );
}

// Invited email → "we sent a code to …" → type it → in
function CodeStep({ code, req, name, email, onIn, onBack, onResent }) {
  const [otp, setOtp] = useState('');
  const [busy, setBusy] = useState(false);
  async function verify(e) {
    e?.preventDefault();
    setBusy(true);
    try { const r = await meetApi.guestVerify(code, req.requestId, otp); onIn(r.data.data); } catch (er) { toast.error(err(er, 'That code isn’t right')); setBusy(false); }
  }
  async function resend() {
    try { const r = await meetApi.guest(code, name, email); if (r.data.data.needCode) { onResent(r.data.data); toast.success('New code sent'); } } catch (er) { toast.error(err(er, 'Could not send')); }
  }
  return (
    <Center>
      <form onSubmit={verify} className="w-full max-w-sm space-y-4">
        <p className="text-[1.5rem] font-bold">Check your email</p>
        <p className="text-white/70">We sent a 6-digit code to <b className="text-white">{req?.email}</b>. Enter it to join.</p>
        <input autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))} aria-label="Code"
          className="h-14 w-full rounded-xl border border-white/20 bg-white/5 text-center text-[1.75rem] font-bold tracking-[0.5em] text-white focus:border-emerald-400 focus:outline-none" />
        <button type="submit" disabled={busy || otp.length !== 6} className="h-12 w-full rounded-xl bg-emerald-600 font-semibold hover:bg-emerald-700 disabled:opacity-50">{busy ? 'Checking…' : 'Join the meeting'}</button>
        <div className="flex justify-between text-[0.875rem]"><button type="button" onClick={onBack} className="text-white/60 hover:text-white">Back</button><button type="button" onClick={resend} className="font-semibold text-emerald-300 hover:underline">Send a new code</button></div>
      </form>
    </Center>
  );
}

function Center({ children }) {
  return <div className="flex min-h-[100dvh] flex-col items-center justify-center gap-4 bg-gradient-to-br from-slate-950 via-slate-900 to-emerald-950 p-6 text-center text-white">{children}</div>;
}

// ═══════════════════════════════════════════════════════════
// The room — mounted once in App (lazy), above every page
// ═══════════════════════════════════════════════════════════
const desk = () => (typeof window !== 'undefined' ? window.allatoneDesktop || frameDesk() : null);   // in an app window: the app's mini window + mute key

// Desktop app, inside the room: mic state for the tray / Ctrl+Shift+M
function DesktopRoom() {
  const room = useRoomContext();
  useEffect(() => {
    const d = desk()?.session;
    if (!d || !room) return undefined;
    const sharing = () => { const t = room.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track?.mediaStreamTrack; return t ? (t.getSettings?.().displaySurface || 'screen') : false; };
    const report = () => d.state({ meeting: true, call: false, mic: !!room.localParticipant.isMicrophoneEnabled, sharing: sharing() });
    report();
    const evs = [RoomEvent.LocalTrackPublished, RoomEvent.LocalTrackUnpublished, RoomEvent.TrackMuted, RoomEvent.TrackUnmuted, RoomEvent.Connected];
    evs.forEach((e) => room.on(e, report));
    const off = d.onToggleMic(async () => {
      const on = !room.localParticipant.isMicrophoneEnabled;
      await room.localParticipant.setMicrophoneEnabled(on).catch(() => {});
      d.mic(!!room.localParticipant.isMicrophoneEnabled);
      report();
    });
    return () => { evs.forEach((e) => room.off(e, report)); off(); d.state({ meeting: false, call: false, mic: false }); };
  }, [room]);
  return null;
}

export function MeetingLayer() {
  const { active, minimized } = useMeetSession();
  // desktop app: minimising the app → a small floating window (the room fills it)
  const [deskMini, setDeskMini] = useState(false);
  useEffect(() => desk()?.session?.onMini((v) => { setDeskMini(!!v); setMeetMinimized(!!v); }), []);
  useEffect(() => { if (deskMini && !minimized) { setDeskMini(false); desk()?.session?.mini(false); if (frameFill()) expandFrame(); } }, [minimized, deskMini]);
  useEffect(() => { if (!active && deskMini) setDeskMini(false); }, [active, deskMini]);
  // taskbar layout: in an app window that's minimised / covered → the room fills that small floating box
  const fill = useFrameFill();
  const wasMin = useRef(null);
  useEffect(() => { reportSession('meet', !!active); }, [!!active]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!meetSession().active) return;
    if (fill) { wasMin.current = meetSession().minimized; setDeskMini(true); setMeetMinimized(true); }
    else if (wasMin.current !== null) { setDeskMini(false); setMeetMinimized(wasMin.current); wasMin.current = null; }
  }, [fill]);
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuth() || {};
  const [panel, setPanel] = useState(null);   // 'notes' · 'chat'
  const [hidePeople, setHidePeople] = useState(false);   // someone presents: the screen takes the whole stage
  const [unread, setUnread] = useState(0);
  const box = useRef(null);
  const stage = useRef(null);   // the room's stage — its screen-share tiles get zoom (ScreenShareZoom)
  const fs = useFullscreen(box);
  const drag = useDraggable('meet-mini', !!minimized && !deskMini, box);   // the small meeting window: move it anywhere
  // browsers: the meeting floats over other apps (Pop out, or by itself when the tab is left)
  const float = useFloat();
  useAutoFloat('meet', !!active && !active.waiting, { width: 420, height: 300 });
  // keep the sign-in fresh during long meetings nobody touches (the room's own calls work for guests too, so they never trigger a refresh)
  useEffect(() => {
    if (!active || !user) return undefined;
    const t = setInterval(() => { authApi.getMe().catch(() => {}); }, 10 * 60000);
    return () => clearInterval(t);
  }, [active, user]);
  useEffect(() => onChat('meet:role', (d) => {
    if (d.code === active?.code) toast(d.role === 'cohost' ? 'You’re now a co-host — you have the host’s controls' : 'You’re no longer a co-host', { icon: d.role === 'cohost' ? '👑' : 'ℹ️' });
  }), [active?.code]);
  const media = useRef({});
  // Sellspark for Android: "call in progress" notification while in a meeting; its Hang up leaves
  useEffect(() => {
    setOngoing('meet', active ? { title: active.info?.title || 'Sellspark meeting', video: true, since: Date.now() } : null);   // the timer from joining
    onNativeHangUp('meet', () => meetingEnded());   // whichever connection is current
  }, [active?.code]);   // eslint-disable-line react-hooks/exhaustive-deps
  // waiting for the network to rejoin: back online → join again
  useEffect(() => {
    if (!active?.waiting) return undefined;
    const go = () => { if (navigator.onLine !== false) rejoinMeeting(active.id, { waiting: false }); };
    window.addEventListener('online', go);
    const t = setInterval(go, 3000);
    return () => { window.removeEventListener('online', go); clearInterval(t); };
  }, [active?.id, active?.waiting]);   // eslint-disable-line react-hooks/exhaustive-deps
  if (!active) return null;
  const { id, code, info, conn, choices } = active;
  const chatPath = !user ? null : '/chatapp';   // Connect is the whole app
  async function minimize() {
    await fs.exit();
    if (desk()?.session) {   // desktop app: float outside Sellspark, and the main window goes back to the app
      desk().session.mini(true);
      if (location.pathname.startsWith('/meet/')) navigate(chatPath);
      return;
    }
    if (canFloat()) openFloat('meet', { width: 420, height: 300 });   // browser: float outside the app (the page card waits hidden)
    setMeetMinimized(true);
    if (location.pathname.startsWith('/meet/')) navigate(chatPath);
  }
  function left(reason) {
    // the connection was lost, not left: the same meeting again (a few tries, then give up)
    if (REJOIN.has(reason) && (active.rejoins || 0) < 6) {
      const m = media.current;
      const patch = { waiting: navigator.onLine === false, choices: { ...choices, audioEnabled: m.mic ?? choices?.audioEnabled, videoEnabled: m.cam ?? choices?.videoEnabled } };
      setTimeout(() => rejoinMeeting(id, patch), Math.min((active.rejoins || 0) * 1500, 5000));
      return;
    }
    if (minimized || !location.pathname.startsWith(`/meet/${code}`)) toast('You left the meeting', { icon: '👋' });
    meetingEnded(id);
  }
  return (
    // LiveKit's theme (data-lk-theme) only wraps LiveKit's own controls: it sets
    // `font: inherit` on every button / input, which would override our sizes
    <div ref={box} role="region" aria-label={minimized ? 'Meeting (small window)' : 'Meeting'} {...drag.handlers} style={drag.style}
      className={minimized && float?.kind === 'meet' ? 'hidden'   // floating outside the app — the room keeps running here
        : minimized && deskMini ? 'fixed inset-0 z-[110] flex flex-col overflow-hidden bg-[#111] text-white'
        : minimized
          ? `fixed bottom-5 right-5 z-[110] w-80 max-w-[calc(100vw-2.5rem)] overflow-hidden rounded-2xl bg-[#111] text-white shadow-2xl ring-1 ring-white/15 ${drag.cls}`
          : 'fixed inset-0 z-[110] h-[100dvh] bg-[#111] text-white'}>
      <LiveKitRoom key={id} serverUrl={conn.url} token={conn.token} connect={!active.waiting} video={choices?.videoEnabled ?? true} audio={choices?.audioEnabled ?? true}
        options={{ videoCaptureDefaults: choices?.videoDeviceId ? { deviceId: choices.videoDeviceId } : undefined, audioCaptureDefaults: choices?.audioDeviceId ? { deviceId: choices.audioDeviceId } : undefined, reconnectPolicy: RECONNECT, adaptiveStream: true, dynacast: true }}
        connectOptions={CONNECT_OPTS} onDisconnected={left} onError={(e) => { if (!active.rejoins) toast.error(e.message); }} className={minimized && !deskMini ? 'flex flex-col' : 'flex h-full flex-col'}>
        {active.waiting && (
          <div role="status" className="absolute inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-[#111] p-6 text-center">
            <Loader2 className="h-7 w-7 animate-spin text-amber-400" />
            <p className="text-[0.9375rem] font-semibold">You’re offline</p>
            <p className="max-w-xs text-[0.8125rem] text-white/70">You’ll be back in the meeting as soon as the network is.</p>
            <button type="button" onClick={() => meetingEnded(id)} className="mt-1 rounded-lg bg-white/10 px-4 py-2 text-[0.875rem] font-semibold hover:bg-white/20">Leave meeting</button>
          </div>
        )}
        {desk()?.session && <DesktopRoom />}
        <MeetBlur />
        <ConnWatch media={media} onUp={() => { if (active.rejoins) updateMeeting(id, { rejoins: 0 }); }} />
        <OtherDevice />
        <SharpScreenShare />
        {float?.kind === 'meet' && <FloatPortal win={float.win}><MiniRoom info={info} fill floating /></FloatPortal>}
        {minimized ? <MiniRoom info={info} fill={deskMini} /> : (
          <>
            <TopBar info={info} code={code} role={conn.role} notesOpen={panel === 'notes'} onNotes={() => setPanel((v) => (v === 'notes' ? null : 'notes'))}
              chatOpen={panel === 'chat'} unread={unread} onToggleChat={() => { setPanel((v) => (v === 'chat' ? null : 'chat')); setUnread(0); }}
              onMinimize={info.me && chatPath ? minimize : null} fs={fs} />
            <RoomControl info={info} />
            <StageStrip info={info} hidePeople={hidePeople} onHidePeople={setHidePeople} fs={fs} />
            <div className="relative flex min-h-0 flex-1">
              <div ref={stage} data-lk-theme="default" data-hide-people={hidePeople ? '' : undefined} className="allatone-meet relative min-w-0 flex-1"><VideoConference /><ScreenShareZoom root={stage} /></div>
              {panel === 'notes' && info.canNotes && (
                <div className="absolute inset-0 z-30 flex md:static md:w-[24rem] md:shrink-0 md:border-l md:border-white/10">
                  <MeetingNotes code={code} title={info.title} dark autoFocus onClose={() => setPanel(null)} className="h-full w-full" />
                </div>
              )}
              <RoomChat code={code} pass={conn.token} open={panel === 'chat'} onClose={() => setPanel(null)} onUnread={() => setUnread((n) => n + 1)} />
            </div>
          </>
        )}
      </LiveKitRoom>
    </div>
  );
}

// Screen sharing stays sharp: every way of starting it (the control bar, "present now",
// take control) goes through localParticipant.setScreenShareEnabled, which gets
//   capture   up to 1440p at 15 fps, marked as detail (text) so the browser keeps pixels
//   publish   one full-quality stream (no simulcast — a viewer never gets a
//             small layer because their tile is small), up to 4 Mbps,
//             resolution kept when the network is tight (frames drop instead)
const SHARE_CAPTURE = { resolution: { width: 2560, height: 1440, frameRate: 15 }, contentHint: 'detail' };
const SHARE_PUBLISH = { simulcast: false, screenShareEncoding: { maxBitrate: 4_000_000, maxFramerate: 15, priority: 'high' }, degradationPreference: 'maintain-resolution' };
function SharpScreenShare() {
  const room = useRoomContext();
  useEffect(() => {
    const lp = room.localParticipant;
    if (lp.allatoneSharp) return;
    const original = lp.setScreenShareEnabled.bind(lp);
    lp.setScreenShareEnabled = (on, capture, publish) => original(on, on ? { ...SHARE_CAPTURE, ...(capture || {}) } : capture, on ? { ...SHARE_PUBLISH, ...(publish || {}) } : publish);
    lp.allatoneSharp = true;
  }, [room]);
  return null;
}

// Background blur (⋯ More → Blur my background; the same switch as in calls): a processor on
// my camera track — everyone sees the blurred picture, and so do I
function MeetBlur() {
  const room = useRoomContext();
  useEffect(() => {
    let alive = true;
    const apply = async () => {
      const track = room.localParticipant.getTrackPublication(Track.Source.Camera)?.videoTrack;
      if (!track || !alive) return;
      const has = track.getProcessor?.()?.name === 'allatone-blur';
      try {
        if (blurPref() && !has) await track.setProcessor(blurProcessor());
        else if (!blurPref() && has) await track.stopProcessor();
      } catch {
        setBlurPref(false);
        toast.error('Background blur isn’t available on this device');
      }
    };
    apply();
    const off = onBlurPref(apply);
    room.localParticipant.on('localTrackPublished', apply);
    return () => { alive = false; off(); room.localParticipant.off('localTrackPublished', apply); };
  }, [room]);
  return null;
}

// ⋯ More: full screen, meeting link, guest link (keeps the top bar short)
function MoreMenu({ items }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  return (
    <span ref={ref} className="relative">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-label="More" aria-expanded={open} title="More"
        className={`inline-flex items-center rounded-lg px-2.5 py-1.5 text-[1.125rem] font-bold leading-none ${open ? 'bg-white/15 text-white' : 'text-white/80 hover:bg-white/10'}`}>⋯</button>
      {open && (
        <span className="absolute right-0 top-full z-50 mt-2 flex w-64 flex-col rounded-xl bg-white p-1 text-slate-800 shadow-2xl" role="menu">
          {items.map(({ key, Icon, label, onClick }) => (
            <button key={key} type="button" role="menuitem" onClick={() => { setOpen(false); onClick(); }} className="flex items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[0.875rem] font-medium hover:bg-slate-100">
              <Icon className="h-4 w-4 text-slate-500" />{label}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}

// requests between people (present / unmute / control), join pop-ups, timer
function RoomControl({ info }) { useRoomControl(useRoomContext(), info); return <ControlView />; }   // + the controller's view (take control)

// ── Staying connected ───────────────────────────────────────
// LiveKit's own waits are 15 s per try; a meeting should come back in a
// second or two when the network does: short tries, retried quickly
const CONNECT_OPTS = { peerConnectionTimeout: 6000, websocketTimeout: 6000, maxRetries: 2 };
const RECONNECT = new DefaultReconnectPolicy([0, 300, 600, 1000, 1500, 2000, 2000, 2500, 2500, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000]);
// the connection was lost (not left / removed / ended / replaced by this device again): join again by itself
const REJOIN = new Set([DisconnectReason.UNKNOWN_REASON, DisconnectReason.SERVER_SHUTDOWN, DisconnectReason.STATE_MISMATCH, DisconnectReason.JOIN_FAILURE,
  DisconnectReason.MIGRATION, DisconnectReason.SIGNAL_CLOSE, DisconnectReason.CONNECTION_TIMEOUT, DisconnectReason.MEDIA_FAILURE].filter((r) => r !== undefined));

// In the room: a "Reconnecting…" strip while the connection is down; the
// network back or switched (Wi-Fi ↔ mobile data) → reconnect at once instead of
// waiting for LiveKit to notice; remembers mic / camera for a rejoin
function ConnWatch({ media, onUp }) {
  const room = useRoomContext();
  const [down, setDown] = useState(null);   // null | 'reconnecting' | 'offline'
  useEffect(() => {
    const lp = room.localParticipant;
    const keep = () => { media.current = { mic: lp.isMicrophoneEnabled, cam: lp.isCameraEnabled }; };
    const lost = () => setDown(navigator.onLine === false ? 'offline' : 'reconnecting');
    const back = () => { setDown(null); keep(); onUp(); };
    const kick = () => { if (room.state === ConnectionState.Connected) room.simulateScenario('signal-reconnect').catch(() => {}); };
    let wasOff = false;
    const offline = () => { wasOff = true; setDown('offline'); };
    const online = () => { setDown((d) => (d ? 'reconnecting' : d)); if (wasOff) kick(); wasOff = false; };   // LiveKit itself retries at once if it was already reconnecting
    const net = navigator.connection;
    let type = net?.type;
    const change = () => { if (net.type && type && net.type !== type && navigator.onLine !== false) kick(); type = net.type; };   // Wi-Fi ↔ mobile data (phones report the type; rtt changes are ignored)
    room.on(RoomEvent.Reconnecting, lost).on(RoomEvent.SignalReconnecting, lost).on(RoomEvent.Reconnected, back).on(RoomEvent.Connected, back)
      .on(RoomEvent.LocalTrackPublished, keep).on(RoomEvent.LocalTrackUnpublished, keep).on(RoomEvent.TrackMuted, keep).on(RoomEvent.TrackUnmuted, keep);
    window.addEventListener('offline', offline); window.addEventListener('online', online);
    net?.addEventListener?.('change', change);
    return () => {
      room.off(RoomEvent.Reconnecting, lost).off(RoomEvent.SignalReconnecting, lost).off(RoomEvent.Reconnected, back).off(RoomEvent.Connected, back)
        .off(RoomEvent.LocalTrackPublished, keep).off(RoomEvent.LocalTrackUnpublished, keep).off(RoomEvent.TrackMuted, keep).off(RoomEvent.TrackUnmuted, keep);
      window.removeEventListener('offline', offline); window.removeEventListener('online', online);
      net?.removeEventListener?.('change', change);
    };
  }, [room]);   // eslint-disable-line react-hooks/exhaustive-deps
  if (!down) return null;
  return (
    <div role="status" className="pointer-events-none absolute inset-x-0 top-14 z-40 flex justify-center px-3">
      <span className="flex items-center gap-2 rounded-full bg-amber-500 px-4 py-1.5 text-[0.8125rem] font-semibold text-black shadow-lg">
        <Loader2 className="h-4 w-4 animate-spin" />{down === 'offline' ? 'You’re offline — waiting for the network…' : 'Reconnecting…'}
      </span>
    </div>
  );
}

// Already in this meeting on another device (laptop + phone)? Join here with the
// mic off, so the two don't echo — they can turn it on if they want
function OtherDevice() {
  const room = useRoomContext();
  useEffect(() => {
    let t = null;
    const check = () => {
      clearTimeout(t);
      t = setTimeout(() => {   // after LiveKitRoom has switched the mic on
        const me = uidOf(room.localParticipant.identity);
        if (!me || me.startsWith('guest:')) return;
        if (![...room.remoteParticipants.values()].some((p) => uidOf(p.identity) === me)) return;
        room.localParticipant.setMicrophoneEnabled(false).catch(() => {});
        toast('You’re also in this meeting on another device — your mic is off here', { icon: '📱', duration: 6000 });
      }, 1200);
    };
    room.once(RoomEvent.Connected, check);
    return () => { clearTimeout(t); room.off(RoomEvent.Connected, check); };
  }, [room]);
  return null;
}

// The meeting chat panel — mounted the whole time (hidden when closed) so
// new messages are counted on the Chat button
function RoomChat({ code, pass, open, onClose, onUnread }) {
  const room = useRoomContext();
  const openRef = useRef(open);
  openRef.current = open;
  const count = (m) => { if (!openRef.current && m.identity !== uidOf(room.localParticipant.identity)) onUnread(); };
  return (
    <div className={open ? 'absolute inset-0 z-30 flex md:static md:w-[24rem] md:shrink-0 md:border-l md:border-white/10' : 'hidden'}>
      <MeetingChat code={code} pass={pass} room={room} open={open} onNew={count} dark onClose={onClose} className="h-full w-full" />
    </div>
  );
}

// Small window: whoever is presenting (else the person speaking), mic,
// camera, back to full screen, leave. Sound keeps playing.
// floating: in the browser's floating window (no second sound; "back" returns to the page)
function MiniRoom({ info, fill = false, floating = false }) {
  const room = useRoomContext();
  const tracks = useTracks([{ source: Track.Source.Camera, withPlaceholder: true }, { source: Track.Source.ScreenShare, withPlaceholder: false }], { onlySubscribed: false });
  const speaking = useSpeakingParticipants();
  const pick = tracks.find((t) => t.source === Track.Source.ScreenShare && !t.participant.isLocal)
    || tracks.find((t) => t.source === Track.Source.Camera && !t.participant.isLocal && speaking.some((p) => p.identity === t.participant.identity))
    || tracks.find((t) => t.source === Track.Source.Camera && !t.participant.isLocal)
    || tracks[0];
  const video = !!pick?.publication?.track && !pick.publication.isMuted;
  const who = pick?.participant?.name || pick?.participant?.identity || '';
  return (
    <>
      {!floating && <RoomAudioRenderer />}
      <button type="button" onClick={() => { if (floating) backToPage('meet'); setMeetMinimized(false); }} aria-label="Back to the meeting (full screen)" className={`relative block w-full bg-black ${fill ? 'min-h-0 flex-1' : 'h-44'}`}>
        {video ? <VideoTrack trackRef={pick} className="h-full w-full object-contain" /> : <span className="flex h-full items-center justify-center px-4 text-center text-[1.25rem] font-bold text-white/80">{who || info.title}</span>}
        {who && <span className="absolute left-2 top-2 rounded-md bg-black/60 px-2 py-0.5 text-[0.75rem] font-semibold">{who}{pick?.source === Track.Source.ScreenShare ? ' · presenting' : ''}</span>}
      </button>
      <div data-lk-theme="default" className="flex items-center gap-1.5 px-3 py-2">
        <p className="min-w-0 flex-1 truncate text-[0.8125rem] font-semibold">{info.title}</p>
        <TrackToggle source={Track.Source.Microphone} showIcon className="!px-2 !py-1.5" />
        <TrackToggle source={Track.Source.Camera} showIcon className="!px-2 !py-1.5" />
        <button type="button" onClick={() => { if (floating) backToPage('meet'); setMeetMinimized(false); }} aria-label={floating ? 'Back to the meeting' : 'Full screen'} title={floating ? 'Back to the meeting' : 'Full screen'} className="rounded-lg p-2 hover:bg-white/10"><Maximize2 className="h-4 w-4" /></button>
        <button type="button" onClick={() => room.disconnect()} aria-label="Leave the meeting" title="Leave" className="rounded-lg bg-rose-600 p-2 hover:bg-rose-700"><PhoneOff className="h-4 w-4" /></button>
      </div>
    </>
  );
}

// ═══════════════════════════════════════════════════════════
// The bar above the room (hosts: waiting room, people, end)
// ═══════════════════════════════════════════════════════════
function TopBar({ info, code, role: joinedAs, notesOpen, onNotes, chatOpen, unread = 0, onToggleChat, onMinimize, fs }) {
  // the role follows co-host changes (LiveKit metadata; the bar re-renders every second)
  const room = useRoomContext();
  let role = joinedAs;
  try { role = JSON.parse(room.localParticipant.metadata || '{}').role || joinedAs; } catch { /* keep */ }
  const host = role === 'host' || role === 'cohost';
  const [blurOn, setBlurOn] = useState(blurPref);
  const [bgOpen, setBgOpen] = useState(false);   // Background effects: blur · colour · picture
  useEffect(() => onBlurPref(() => setBlurOn(blurPref())), []);
  // LiveKit clears its "recording" flag only once Egress has finished writing the
  // file (~15 s) — after Stop we show "Saving…" straight away instead
  const live = useIsRecording();
  const [stopped, setStopped] = useState(false);
  useEffect(() => { if (!live) setStopped(false); }, [live]);
  const recording = live && !stopped;
  const saving = live && stopped;
  const [recBusy, setRecBusy] = useState(false);
  const [knocks, setKnocks] = useState([]);
  const [panel, setPanel] = useState(false);
  const [adding, setAdding] = useState(false);   // Add people: ring colleagues into the meeting
  const [started] = useState(Date.now());
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []);

  const loadKnocks = useCallback(() => { if (host) meetApi.knocks(code).then((r) => setKnocks(r.data.data)).catch(() => {}); }, [host, code]);
  useEffect(() => {
    if (!host) return undefined;
    loadKnocks();
    const t = setInterval(loadKnocks, 4000);
    const offs = [onChat('meet:knock', (k) => { if (k.code === code) { loadKnocks(); toast(`${k.name} wants to join`, { icon: '🚪' }); } }), onChat('meet:knock:done', (k) => { if (k.code === code) loadKnocks(); })];
    return () => { clearInterval(t); offs.forEach((o) => o()); };
  }, [host, code, loadKnocks]);

  const secs = Math.round((Date.now() - started) / 1000);
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  async function decide(k, admit) { try { await meetApi.decide(code, k.id, admit); setKnocks((x) => x.filter((y) => y.id !== k.id)); } catch (e) { toast.error(err(e, 'Could not')); } }
  async function guestLinkCopy() {
    try { const r = await meetApi.guestLink(code); await navigator.clipboard.writeText(r.data.data.link); toast.success('Guest link copied — anyone with it joins with just their name, no waiting room'); }
    catch (e) { toast.error(err(e, 'Could not make the guest link')); }
  }
  async function copy() { try { await navigator.clipboard.writeText(`${window.location.origin}/meet/${code}`); toast.success('Link copied'); } catch { toast.error('Copy the address bar link'); } }
  async function record() {
    if (!recording && !window.confirm('Start recording? Everyone in the meeting will see that it is being recorded.')) return;
    setRecBusy(true);
    if (recording) {
      try { const r = await meetApi.stopRecording(code); setStopped(true); toast.success(r.data.message); } catch (e) { toast.error(err(e, 'Could not')); }
      setRecBusy(false);
      return;
    }
    try { const r = await meetApi.startRecording(code); toast.success(r.data.message); } catch (e) { toast.error(err(e, 'Could not')); }
    // the badge follows LiveKit (a second or two); keep the button busy until then
    setTimeout(() => setRecBusy(false), 2500);
  }
  async function endAll() {
    if (!window.confirm('End the meeting for everyone?')) return;
    try { await meetApi.end(code); } catch (e) { toast.error(err(e, 'Could not end')); }
  }

  return (
    <div className="relative flex shrink-0 items-center gap-3 border-b border-white/10 bg-[#1a1a1a] px-4 py-2 text-white">
      <BrandMark size={26} />
      <div className="min-w-0 flex-1"><p className="truncate text-[0.9375rem] font-semibold">{info.title}</p><p className="text-[0.75rem] text-white/60">{clock} · {code}</p></div>
      {recording && <span role="status" className="inline-flex items-center gap-1.5 rounded-full bg-rose-600/20 px-2.5 py-1 text-[0.75rem] font-bold text-rose-300"><span className="h-2 w-2 animate-pulse rounded-full bg-rose-500" />Recording</span>}
      {saving && <span role="status" className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-[0.75rem] font-bold text-white/70"><Loader2 className="h-3 w-3 animate-spin" />Saving recording…</span>}
      {info.canNotes && (
        <button type="button" onClick={onNotes} aria-pressed={!!notesOpen} aria-label="Meeting notes" title="Shared notes (your team only)"
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[0.8125rem] font-semibold ${notesOpen ? 'bg-emerald-600 text-white' : 'text-white/80 hover:bg-white/10'}`}>
          <NotebookPen className="h-4 w-4" /><span className="hidden sm:inline">Notes</span>
        </button>
      )}
      {host && info.canRecord && (
        <button type="button" onClick={record} disabled={recBusy || saving} aria-label={recording ? 'Stop recording' : 'Start recording'} title={saving ? 'The last recording is being saved — you can record again in a few seconds' : undefined}
          className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[0.8125rem] font-semibold text-white/80 hover:bg-white/10 disabled:opacity-50">
          {recBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : recording ? <Square className="h-4 w-4 fill-current" /> : <Circle className="h-4 w-4 fill-rose-500 text-rose-500" />}
          <span className="hidden sm:inline">{recording ? 'Stop recording' : 'Record'}</span>
        </button>
      )}
      {info.canNotes && (
        <button type="button" onClick={() => setAdding(true)} aria-label="Add people" title="Ring colleagues into this meeting"
          className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[0.8125rem] font-semibold text-white/80 hover:bg-white/10">
          <UserPlus className="h-4 w-4" /><span className="hidden sm:inline">Add people</span>
        </button>
      )}
      {adding && <AddPeopleDialog code={code} canInvite={!!info.canInvite} onClose={() => setAdding(false)} />}
      <button type="button" onClick={onToggleChat} aria-pressed={!!chatOpen} aria-label="Meeting chat" title="Chat — saved with the meeting, files too"
        className={`relative inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[0.8125rem] font-semibold ${chatOpen ? 'bg-emerald-600 text-white' : 'text-white/80 hover:bg-white/10'}`}>
        <MessageSquare className="h-4 w-4" /><span className="hidden sm:inline">Chat</span>
        {unread > 0 && !chatOpen && <span className="absolute -right-1 -top-1 rounded-full bg-rose-500 px-1.5 text-[0.6875rem] font-bold text-white">{unread > 99 ? '99+' : unread}</span>}
      </button>
      <HandButton />
      {canFloat() && (
        <button type="button" onClick={() => openFloat('meet', { width: 420, height: 300 })} title="Pop out — a small window that stays on top of other apps, also when the browser is minimised"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[0.8125rem] font-semibold text-white/85 hover:bg-white/10"><PictureInPicture2 className="h-4 w-4" /><span className="hidden lg:inline">Pop out</span></button>
      )}
      {desk()?.session && (
        <button type="button" onClick={() => desk().session.mini(true)} title="A small window that stays on top of other apps (also when you minimise)"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[0.8125rem] font-semibold text-white/85 hover:bg-white/10"><PictureInPicture2 className="h-4 w-4" /><span className="hidden lg:inline">Mini window</span></button>
      )}
      {onMinimize && (
        <button type="button" onClick={onMinimize} aria-label="Minimise the meeting" title="Keep the meeting in a small window and use the app"
          className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[0.8125rem] font-semibold text-white/80 hover:bg-white/10">
          <Minimize2 className="h-4 w-4" /><span className="hidden sm:inline">Minimise</span>
        </button>
      )}
      <MoreMenu items={[
        fs?.supported && { key: 'fs', Icon: fs.active ? Shrink : Expand, label: fs.active ? 'Exit full screen' : 'Full screen', onClick: fs.toggle },
        { key: 'blur', Icon: Sparkles, label: `Background effects${blurOn ? ' (on)' : ''}`, onClick: () => setBgOpen(true) },
        { key: 'copy', Icon: Copy, label: 'Copy meeting link', onClick: copy },
        host && info.canInvite && { key: 'guest', Icon: Link2, label: 'Copy guest link (no waiting room)', onClick: guestLinkCopy },
      ].filter(Boolean)} />
      <button type="button" onClick={() => setPanel((v) => !v)} aria-label={host ? 'People and waiting room' : 'People in the meeting'} className="relative inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[0.8125rem] font-semibold text-white/80 hover:bg-white/10">
        <Users className="h-4 w-4" /><span className="hidden sm:inline">People</span>
        {host && knocks.length > 0 && <span className="absolute -right-1 -top-1 rounded-full bg-amber-500 px-1.5 text-[0.6875rem] font-bold text-black">{knocks.length}</span>}
      </button>
      {host && info.canEnd && <button type="button" onClick={endAll} className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-[0.8125rem] font-semibold hover:bg-rose-700"><PhoneOff className="h-4 w-4" /><span className="hidden sm:inline">End for all</span></button>}
      {knocks.length > 0 && !panel && (
        <div className="absolute right-4 top-full z-50 mt-2 w-80 rounded-xl bg-white p-3 text-slate-900 shadow-2xl" role="alert">
          <p className="text-[0.875rem] font-semibold">{knocks[0].name} wants to join</p>{knocks[0].email && <p className="truncate text-[0.75rem] text-slate-500">{knocks[0].email}</p>}
          <div className="mt-2 flex justify-end gap-2"><button type="button" onClick={() => decide(knocks[0], false)} className="rounded-lg px-3 py-1.5 text-[0.8125rem] font-semibold text-slate-600 hover:bg-slate-100">Turn away</button><button type="button" onClick={() => decide(knocks[0], true)} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-[0.8125rem] font-semibold text-white hover:bg-emerald-700">Let in</button></div>
        </div>
      )}
      {bgOpen && <BackgroundPicker onClose={() => setBgOpen(false)} />}
      {panel && <HostPanel code={code} knocks={host ? knocks : []} onDecide={decide} onClose={() => setPanel(false)} isOwner={role === 'host'} canAct={host} />}
    </div>
  );
}

// ── raised hands + who is presenting ──
// Hands live in each person's LiveKit attribute `hand` (time raised). The
// change event doesn't always arrive for other people, so the list is also
// re-read every second; `announce` pops up "<name> raised their hand" for
// hands that are new since the last look (only one caller announces).
function useHands({ announce = false } = {}) {
  const room = useRoomContext();
  const [, bump] = useState(0);
  useEffect(() => {
    const any = () => bump((n) => n + 1);
    const t = setInterval(any, 1000);
    room.on(RoomEvent.ParticipantAttributesChanged, any).on(RoomEvent.ParticipantConnected, any).on(RoomEvent.ParticipantDisconnected, any);
    return () => { clearInterval(t); room.off(RoomEvent.ParticipantAttributesChanged, any).off(RoomEvent.ParticipantConnected, any).off(RoomEvent.ParticipantDisconnected, any); };
  }, [room]);
  const hands = [room.localParticipant, ...room.remoteParticipants.values()]
    .filter((p) => p.attributes?.hand)
    .sort((a, b) => Number(a.attributes.hand) - Number(b.attributes.hand));
  const seen = useRef(null);
  const key = hands.map((p) => `${p.identity}:${p.attributes.hand}`).join('|');
  useEffect(() => {
    const now = new Set(key ? key.split('|') : []);
    if (announce && seen.current) {
      hands.filter((p) => !p.isLocal && !seen.current.has(`${p.identity}:${p.attributes.hand}`))
        .forEach((p) => toast(`${p.name || 'Someone'} raised their hand`, { icon: '✋', duration: 5000 }));
    }
    seen.current = now;
  }, [key, announce]);   // eslint-disable-line react-hooks/exhaustive-deps
  return hands;
}

function HandButton() {
  const room = useRoomContext();
  const hands = useHands();
  const up = hands.some((p) => p.isLocal);
  async function toggle() {
    try { await room.localParticipant.setAttributes({ hand: up ? '' : String(Date.now()) }); } catch { toast.error('Couldn’t raise your hand — try again'); }
  }
  return (
    <button type="button" onClick={toggle} aria-pressed={up} aria-label={up ? 'Lower your hand' : 'Raise your hand'} title={up ? 'Lower your hand' : 'Raise your hand'}
      className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[0.8125rem] font-semibold ${up ? 'bg-amber-500 text-black' : 'text-white/80 hover:bg-white/10'}`}>
      <Hand className="h-4 w-4" /><span className="hidden sm:inline">{up ? 'Lower hand' : 'Raise hand'}</span>
    </button>
  );
}

const SURFACE = { monitor: 'your entire screen', window: 'a window', browser: 'a browser tab' };
// screen shares already announced — kept for the whole meeting, so minimising / restoring
// (which rebuilds the strip) doesn't say "started presenting" again
const announced = new Set();
function StageStrip({ info, hidePeople, onHidePeople, fs }) {
  const room = useRoomContext();
  // over the scheduled time? (re-checked every 20 s; the meeting carries on)
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 20000); return () => clearInterval(t); }, []);
  const endsAt = info?.startsAt && info?.durationMin && info.kind !== 'instant' ? new Date(info.startsAt).getTime() + info.durationMin * 60000 : null;
  const over = endsAt && Date.now() >= endsAt ? Math.round((Date.now() - endsAt) / 60000) : null;
  const hands = useHands({ announce: true });
  const shares = useTracks([Track.Source.ScreenShare], { onlySubscribed: false });
  useEffect(() => {
    shares.forEach((t) => {
      if (t.participant.isLocal) return;
      const key = `${room.name}|${t.publication?.trackSid || t.participant.identity}`;   // one screen share = one track
      if (announced.has(key)) return;
      announced.add(key);
      toast(`${t.participant.name || 'Someone'} started presenting`, { icon: '🖥️', duration: 5000, id: key });
    });
  }, [shares, room]);
  useEffect(() => { if (!shares.length) onHidePeople(false); }, [shares.length, onHidePeople]);   // sharing ended: people are back
  const mine = shares.find((t) => t.participant.isLocal);
  const ctl = useControlSession();
  const others = shares.filter((t) => !t.participant.isLocal).map((t) => t.participant.name || 'Someone');
  if (!shares.length && !hands.length && over === null) return null;
  const surface = SURFACE[mine?.publication?.track?.mediaStreamTrack?.getSettings?.().displaySurface] || 'your screen';
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-white/10 bg-[#141416] px-4 py-1.5 text-[0.8125rem] text-white" role="status">
      {over !== null && <span className="inline-flex items-center gap-1.5 font-semibold text-amber-300">⏰ Over the scheduled {info.durationMin} min{over > 0 ? ` by ${over} min` : ''} — the meeting continues</span>}
      {mine && (
        <span className="inline-flex items-center gap-2 font-semibold text-emerald-300">
          <MonitorUp className="h-4 w-4" />You’re presenting {surface} — everyone in the meeting sees it
          <button type="button" onClick={() => room.localParticipant.setScreenShareEnabled(false)} className="rounded-md bg-rose-600 px-2 py-0.5 text-[0.75rem] font-bold text-white hover:bg-rose-700">Stop presenting</button>
        </span>
      )}
      {ctl?.role === 'presenter' && (
        <span className="inline-flex items-center gap-2 font-semibold text-rose-300">
          <MousePointerClick className="h-4 w-4" />{ctl.peer.name} is controlling your screen
          <button type="button" onClick={() => stopControl(room)} className="rounded-md bg-white px-2 py-0.5 text-[0.75rem] font-bold text-rose-700 hover:bg-rose-50">Stop control</button>
        </span>
      )}
      {others.length > 0 && (
        <span className="inline-flex items-center gap-2 font-semibold text-sky-300"><MonitorUp className="h-4 w-4" />{others.join(', ')} {others.length > 1 ? 'are' : 'is'} presenting
          {!mine && presenter(room) && (
            <button type="button" onClick={() => { const p = presenter(room); sendCtrl(room, p.identity, { t: 'control-ask' }); toast(`Asked ${p.name || 'the presenter'} for control`, { icon: '🖱️' }); }}
              className="inline-flex items-center gap-1 rounded-md bg-sky-600 px-2 py-0.5 text-[0.75rem] font-bold text-white hover:bg-sky-700"><MousePointerClick className="h-3.5 w-3.5" />Request control</button>
          )}
        </span>
      )}
      {hands.length > 0 && (
        <span className="inline-flex items-center gap-2 text-amber-300">
          <Hand className="h-4 w-4" /><span className="font-semibold">{hands.length} hand{hands.length > 1 ? 's' : ''} up:</span>
          {hands.map((p) => (p.isLocal ? 'You' : p.name || 'Someone')).join(', ')}
        </span>
      )}
      {shares.length > 0 && (
        <span className="ml-auto inline-flex items-center gap-1.5">
          <button type="button" onClick={() => onHidePeople(!hidePeople)} aria-pressed={!!hidePeople} title={hidePeople ? 'Show the people next to the screen' : 'Hide the people so the screen fills the space'}
            className="inline-flex items-center gap-1.5 rounded-md bg-white/10 px-2.5 py-1 text-[0.75rem] font-bold text-white hover:bg-white/20">{hidePeople ? <PanelLeftOpen className="h-3.5 w-3.5" /> : <PanelLeftClose className="h-3.5 w-3.5" />}{hidePeople ? 'Show people' : 'Hide people'}</button>
          {fs?.supported && (
            <button type="button" onClick={fs.toggle} className="inline-flex items-center gap-1.5 rounded-md bg-white/10 px-2.5 py-1 text-[0.75rem] font-bold text-white hover:bg-white/20">{fs.active ? <Shrink className="h-3.5 w-3.5" /> : <Expand className="h-3.5 w-3.5" />}{fs.active ? 'Exit full screen' : 'Full screen'}</button>
          )}
        </span>
      )}
    </div>
  );
}

// Add people: ring colleagues in, or invite anyone by email
function AddPeopleDialog({ code, canInvite, onClose }) {
  const [picked, setPicked] = useState([]);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState('');
  async function ring() {
    setBusy('ring');
    try { const r = await meetApi.pull(code, picked.map((p) => p.id)); toast.success(r.data.message); onClose(); } catch (e) { toast.error(err(e, 'Could not add them')); } finally { setBusy(''); }
  }
  async function mail(e) {
    e.preventDefault();
    setBusy('mail');
    try { const r = await meetApi.inviteEmail(code, email.trim(), name.trim()); toast.success(r.data.message); setEmail(''); setName(''); } catch (er) { toast.error(err(er, 'Could not send the invitation')); } finally { setBusy(''); }
  }
  return (
    <Modal title="Add people to the meeting" onClose={onClose} z="z-[130]"
      footer={<><button type="button" onClick={onClose} className="h-10 rounded-xl border border-slate-200 px-4 text-[0.875rem] font-semibold text-slate-700 hover:bg-slate-50">Close</button>
        <button type="button" disabled={!picked.length || !!busy} onClick={ring} className="h-10 rounded-xl bg-emerald-600 px-4 text-[0.875rem] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">{busy === 'ring' ? 'Calling…' : `Call ${picked.length || ''} in`}</button></>}>
      <p className="mb-1 px-4 pt-3 text-[0.8125rem] font-semibold text-slate-700">Colleagues — they’re rung straight away</p>
      <PeoplePicker embedded multi staffOnly onChange={setPicked} />
      {canInvite && <form onSubmit={mail} className="mx-4 mb-3 mt-2 border-t border-slate-100 pt-3" aria-label="Invite by email">
        <p className="mb-2 flex items-center gap-1.5 text-[0.8125rem] font-semibold text-slate-700"><Mail className="h-4 w-4" />Or invite anyone by email — they get a link that lets them straight in</p>
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
          <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@company.com" aria-label="Email to invite" className="col-span-2 h-10 min-w-0 rounded-xl border border-slate-200 bg-slate-50 px-3 text-[0.875rem] text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:bg-white focus:outline-none" />
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name (optional)" aria-label="Their name" className="h-10 min-w-0 rounded-xl border border-slate-200 bg-slate-50 px-3 text-[0.875rem] text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:bg-white focus:outline-none" />
          <button type="submit" disabled={!!busy} className="h-10 whitespace-nowrap rounded-xl bg-emerald-600 px-4 text-[0.875rem] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">{busy === 'mail' ? 'Sending…' : 'Send invite'}</button>
        </div>
      </form>}
    </Modal>
  );
}

function HostPanel({ code, knocks, onDecide, onClose, isOwner, canAct = true }) {
  const people = useParticipants();
  useHands();   // re-render when hands change
  const [cos, setCos] = useState([]);   // co-host user ids
  const loadCos = useCallback(() => { meetApi.cohosts(code).then((r) => setCos(r.data.data)).catch(() => {}); }, [code]);
  useEffect(() => { loadCos(); }, [loadCos]);
  const room = useRoomContext();
  async function setCo(p, on) { try { const r = await meetApi.cohost(code, uidOf(p.identity), on); toast.success(r.data.message); loadCos(); } catch (e) { toast.error(err(e, 'Could not')); } }
  async function act(fn, ok) { try { const r = await fn(); toast.success(r.data.message || ok); } catch (e) { toast.error(err(e, 'Could not')); } }
  return (
    <div className="absolute right-4 top-full z-50 mt-2 max-h-[70vh] w-80 overflow-y-auto rounded-xl bg-white text-slate-900 shadow-2xl" role="dialog" aria-label="People">
      <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2.5"><p className="font-bold">People</p><button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 hover:bg-slate-100"><X className="h-4 w-4" /></button></div>
      {knocks.length > 0 && (
        <div className="border-b border-slate-100 px-4 py-2">
          <p className="mb-1 text-[0.6875rem] font-bold uppercase tracking-wider text-amber-600">Waiting to join</p>
          {knocks.map((k) => (
            <div key={k.id} className="flex items-center gap-2 py-1.5">
              <span className="min-w-0 flex-1"><span className="block truncate text-[0.875rem] font-semibold">{k.name}</span>{k.email && <span className="block truncate text-[0.75rem] text-slate-500">{k.email}</span>}</span>
              <button type="button" onClick={() => onDecide(k, false)} aria-label={`Turn away ${k.name}`} className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"><X className="h-4 w-4" /></button>
              <button type="button" onClick={() => onDecide(k, true)} aria-label={`Let in ${k.name}`} className="rounded-lg bg-emerald-600 p-1.5 text-white hover:bg-emerald-700"><Check className="h-4 w-4" /></button>
            </div>
          ))}
        </div>
      )}
      <div className="px-4 py-2">
        <p className="mb-1 text-[0.6875rem] font-bold uppercase tracking-wider text-slate-400">In the meeting ({people.length})</p>
        {people.map((p) => {
          let meta = {}; try { meta = JSON.parse(p.metadata || '{}'); } catch { /* none */ }
          return (
            <div key={p.identity} className="group flex items-center gap-2 py-1.5">
              <span className="min-w-0 flex-1 truncate text-[0.875rem]">{p.name || p.identity}{p.isLocal ? ' (you)' : uidOf(p.identity) === uidOf(room.localParticipant.identity) ? ' (you, other device)' : ''}{meta.role === 'host' ? ' · host' : meta.role === 'cohost' || cos.includes(uidOf(p.identity)) ? ' · co-host' : meta.guest ? ' · guest' : ''}</span>
              {p.attributes?.hand && <Hand className="h-4 w-4 text-amber-500" aria-label="Hand raised" />}
              {!p.isMicrophoneEnabled && <MicOff className="h-3.5 w-3.5 text-slate-400" aria-label="Muted" />}
              {!p.isLocal && canAct && (
                <span className="flex opacity-0 group-hover:opacity-100">
                  {!p.isMicrophoneEnabled && <button type="button" onClick={() => { sendCtrl(room, p.identity, { t: 'unmute-ask' }); toast.success(`Asked ${p.name || 'them'} to unmute`); }} aria-label={`Ask ${p.name} to unmute`} title="Ask to unmute" className="rounded p-1 text-slate-500 hover:bg-emerald-50 hover:text-emerald-700"><Mic className="h-4 w-4" /></button>}
                  {p.attributes?.hand && <button type="button" onClick={() => act(() => meetApi.lowerHand(code, p.identity), 'Hand lowered')} aria-label={`Lower ${p.name}'s hand`} title="Lower hand" className="rounded p-1 text-amber-600 hover:bg-amber-50"><Hand className="h-4 w-4" /></button>}
                  {p.isMicrophoneEnabled && <button type="button" onClick={() => act(() => meetApi.mute(code, p.identity), 'Muted')} aria-label={`Mute ${p.name}`} title="Mute" className="rounded p-1 text-slate-500 hover:bg-slate-100"><MicOff className="h-4 w-4" /></button>}
                  {isOwner && !meta.guest && meta.role !== 'host' && !String(p.identity).startsWith('guest:') && (cos.includes(uidOf(p.identity))
                    ? <button type="button" onClick={() => setCo(p, false)} aria-label={`Remove ${p.name} as co-host`} title="Remove co-host" className="rounded p-1 text-amber-600 hover:bg-amber-50"><Crown className="h-4 w-4 fill-current" /></button>
                    : <button type="button" onClick={() => setCo(p, true)} aria-label={`Make ${p.name} co-host`} title="Make co-host (all host controls)" className="rounded p-1 text-slate-500 hover:bg-amber-50 hover:text-amber-600"><Crown className="h-4 w-4" /></button>)}
                  {meta.role !== 'host' && <button type="button" onClick={() => window.confirm(`Remove ${p.name || 'them'} from the meeting?`) && act(() => meetApi.remove(code, p.identity), 'Removed')} aria-label={`Remove ${p.name}`} title="Remove" className="rounded p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-600"><UserMinus className="h-4 w-4" /></button>}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

