// ─────────────────────────────────────────────────────────────
// src/chat/CallLayer.jsx  —  Sellspark Connect call screens
// ─────────────────────────────────────────────────────────────
// Mounted once (App), above every page, so a call keeps going while you
// move around:
//   incoming   card: "<name> is calling" · Decline · Answer (voice / video)
//   outgoing   "Calling… / Ringing…" · Cancel
//   in call    full screen: their video (or picture), yours in the corner;
//              mute · camera · share screen · notes · full screen ·
//              add people (they're rung into this same call — it becomes a
//              group call, nothing drops; up to 6 people, like WhatsApp) ·
//              minimise · hang up (double-click the video: full screen)
//              watching their shared screen: the buttons float over it and
//              hide after 3 s without the mouse moving (move / tap: back)
//              while you share, the corner shows what you share (green frame)
//   notes      typed during the call (kept in this browser), posted into
//              the chat when the call ends — both people keep them
//   group      3+ people: a tile each (video or picture, muted, ringing /
//              connecting); someone sharing their screen is shown large;
//              the header names everyone in the call
//   people     who started the call, who added whom and when, everyone's
//              join / leave times and time in the call (live)
//   minimised  small card at the bottom right (sound keeps playing)
// The logic is in chat/calls.js.
// In the Sellspark desktop app: an incoming call also rings as the app's own
// card on top of everything (even minimised); Ctrl+Shift+M mutes from any app.
// ─────────────────────────────────────────────────────────────

import BackgroundPicker from '../media/BackgroundPicker';
import { bgPref, onBlurPref } from '../media/backgroundBlur';
import { expandFrame, frameDesk, frameFill, reportSession, useFrameFill } from '../meet/frameSession';
import { useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { MessageSquare, Bluetooth, Check, ChevronRight, ChevronUp, Headphones, Sparkles, Expand, Maximize2, Mic, MicOff, MonitorUp, MonitorX, NotebookPen, PictureInPicture2, Phone, PhoneOff, Send, Shrink, Smartphone, UserPlus, Users, Video, VideoOff, Volume2, X, MousePointerClick } from 'lucide-react';
import { CallTimeline } from './CallPeople';
import { ZoomBox } from '../media/ZoomControls';
import { CallControlView, requestControl, stopCallControl, useCallControl } from './callControl';
import { useControlSession } from '../meet/helper';
import { useAudioRoute } from '../native/audioRoute';
import { chatApi } from '../api/endpoints';
import { useAuth } from '../context/AuthContext';
import { PeoplePicker } from './pickers';
import { useNavigate } from 'react-router-dom';
import { chatHome } from './ChatBridge';
import { accept, addPeople, callChat, callState, currentCamera, currentMic, listMics, switchMic, decline, duration, hangUp, listCameras, onCallEnd, setCallMe, setMinimized, switchCamera, toggleBlur, toggleCamera, toggleMic, toggleScreen, useCall, wireCalls } from './calls';
import { meetSession } from '../meet/meetSession';
import { Avatar } from './chatShared';
import useFullscreen from '../components/ui/useFullscreen';
import useDraggable from '../components/ui/useDraggable';
import { FloatPortal, backToPage, canFloat, openFloat, useAutoFloat, useFloat } from '../meet/floatWindow';

const SURFACE = { monitor: 'your entire screen', window: 'a window', browser: 'a browser tab' };

// ── call notes: one draft at a time, kept in this browser until posted ──
const NOTE_KEY = 'baatcheet-call-notes';
const readDraft = () => { try { return JSON.parse(localStorage.getItem(NOTE_KEY) || 'null'); } catch { return null; } };
const saveDraft = (d) => { try { if (d) localStorage.setItem(NOTE_KEY, JSON.stringify(d)); else localStorage.removeItem(NOTE_KEY); } catch { /* private window */ } };
async function postNotes(d, peerName) {
  const text = (d?.text || '').trim();
  if (!text || !d.conversationId) return false;
  await chatApi.send(d.conversationId, { text: `📝 Call notes${peerName ? ` — call with ${peerName}` : ''}\n\n${text}`.slice(0, 8000) });
  saveDraft(null);
  return true;
}
async function postOrKeep(d, peerName) {
  try { if (await postNotes(d, peerName)) toast.success('Call notes posted in the chat'); }
  catch {
    try { await navigator.clipboard.writeText(d.text); } catch { /* no clipboard */ }
    toast.error('Couldn’t post your call notes — they’re copied, paste them in the chat');
  }
}

function Media({ stream, muted, mirror, className, tick }) {
  const ref = useRef(null);
  useEffect(() => { if (ref.current && ref.current.srcObject !== stream) ref.current.srcObject = stream || null; }, [stream, tick]);
  return <video ref={ref} autoPlay playsInline muted={muted} className={`${className} ${mirror ? '-scale-x-100' : ''}`} />;
}
function Sound({ stream, tick }) {
  const ref = useRef(null);
  useEffect(() => { if (ref.current && ref.current.srcObject !== stream) { ref.current.srcObject = stream || null; ref.current.play?.().catch(() => {}); } }, [stream, tick]);
  return <audio ref={ref} autoPlay className="hidden" />;
}
function useClock(active) {
  const [, setN] = useState(0);
  useEffect(() => { if (!active) return undefined; const t = setInterval(() => setN((n) => n + 1), 1000); return () => clearInterval(t); }, [active]);
}

const Btn = ({ on = true, danger, label, onClick, children, big }) => (
  <button type="button" onClick={onClick} aria-label={label} title={label} aria-pressed={!on}
    className={`flex ${big ? 'h-14 w-14' : 'h-12 w-12'} items-center justify-center rounded-full shadow-lg transition ${danger ? 'bg-rose-600 text-white hover:bg-rose-700' : on ? 'bg-white/15 text-white hover:bg-white/25' : 'bg-white text-slate-900 hover:bg-slate-100'}`}>{children}</button>
);

const desk = () => (typeof window !== 'undefined' ? window.allatoneDesktop || frameDesk() : null);   // in an app window: the app's mini window + mute key

// The mute button with a ▴ menu to pick which microphone (laptop, headset, USB…)
function MicButton({ on }) {
  const [open, setOpen] = useState(false);
  const [mics, setMics] = useState([]);
  const [cur, setCur] = useState('');
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const load = () => { listMics().then(setMics); setCur(currentMic()); };
    load();
    const out = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    navigator.mediaDevices?.addEventListener?.('devicechange', load);
    document.addEventListener('pointerdown', out, true); document.addEventListener('keydown', esc);
    return () => { navigator.mediaDevices?.removeEventListener?.('devicechange', load); document.removeEventListener('pointerdown', out, true); document.removeEventListener('keydown', esc); };
  }, [open]);
  const pick = async (id) => { setOpen(false); setCur(id); await switchMic(id); };
  return (
    <div ref={ref} className="relative flex items-center">
      <Btn on={on} label={on ? 'Mute' : 'Unmute'} onClick={toggleMic}>{on ? <Mic className="h-5 w-5" /> : <MicOff className="h-5 w-5" />}</Btn>
      <button type="button" onClick={() => setOpen((o) => !o)} aria-label="Choose microphone" title="Choose microphone" aria-haspopup="menu" aria-expanded={open}
        className="absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full bg-slate-700 text-white shadow ring-2 ring-slate-900 hover:bg-slate-600"><ChevronUp className="h-3.5 w-3.5" /></button>
      {open && (
        <div role="menu" aria-label="Microphones" className="fixed inset-x-3 bottom-28 z-30 rounded-2xl bg-slate-800/95 p-1.5 text-white shadow-2xl ring-1 ring-white/10 backdrop-blur sm:absolute sm:inset-x-auto sm:bottom-full sm:left-1/2 sm:mb-3 sm:w-72 sm:-translate-x-1/2">
          <p className="px-3 pb-1 pt-1.5 text-[0.6875rem] font-semibold uppercase tracking-wide text-white/50">Microphone</p>
          {!mics.length && <p className="px-3 py-2 text-[0.8125rem] text-white/60">No microphone found</p>}
          {mics.map((d) => (
            <button key={d.id} type="button" role="menuitemradio" aria-checked={cur === d.id} onClick={() => pick(d.id)} className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left text-[0.9375rem] hover:bg-white/10">
              <Mic className="h-4 w-4 shrink-0 text-white/70" /><span className="min-w-0 flex-1 truncate">{d.label}</span>
              {cur === d.id && <Check className="h-4 w-4 shrink-0 text-emerald-400" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// The camera button with a ▴ menu to pick which camera (laptop, USB, phone camera…)
// phones name cameras "camera2 1, facing front" — say Front / Back camera
const camName = (l) => (/facing front/i.test(l || '') ? 'Front camera' : /facing back/i.test(l || '') ? 'Back camera' : l || 'Camera');
const BG_LABEL = { none: 'Off', blur: 'Blur', color: 'Colour', image: 'Picture' };
function CameraButton({ on }) {
  const [bgOpen, setBgOpen] = useState(false);
  const [bgLabel, setBgLabel] = useState(() => BG_LABEL[bgPref().mode] || 'Off');
  useEffect(() => onBlurPref(() => setBgLabel(BG_LABEL[bgPref().mode] || 'Off')), []);
  const [open, setOpen] = useState(false);
  const [cams, setCams] = useState([]);
  const [cur, setCur] = useState('');
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const load = () => listCameras().then((l) => { setCams(l); setCur(currentCamera()); });
    load();
    const out = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    navigator.mediaDevices?.addEventListener?.('devicechange', load);
    document.addEventListener('pointerdown', out, true); document.addEventListener('keydown', esc);
    return () => { navigator.mediaDevices?.removeEventListener?.('devicechange', load); document.removeEventListener('pointerdown', out, true); document.removeEventListener('keydown', esc); };
  }, [open]);
  const pick = async (id) => { setOpen(false); setCur(id); await switchCamera(id); };
  return (
    <div ref={ref} className="relative flex items-center">
      <Btn on={on} label={on ? 'Turn camera off' : 'Turn camera on'} onClick={toggleCamera}>{on ? <Video className="h-5 w-5" /> : <VideoOff className="h-5 w-5" />}</Btn>
      <button type="button" onClick={() => setOpen((o) => !o)} aria-label="Choose camera" title="Choose camera" aria-haspopup="menu" aria-expanded={open}
        className="absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full bg-slate-700 text-white shadow ring-2 ring-slate-900 hover:bg-slate-600"><ChevronUp className="h-3.5 w-3.5" /></button>
      {open && (
        // phones: a full-width panel above the call buttons (a narrow screen would cut a centred menu off); wider: above the button
        <div role="menu" aria-label="Cameras" className="fixed inset-x-3 bottom-28 z-30 rounded-2xl bg-slate-800/95 p-1.5 text-white shadow-2xl ring-1 ring-white/10 backdrop-blur sm:absolute sm:inset-x-auto sm:bottom-full sm:left-1/2 sm:mb-3 sm:w-72 sm:-translate-x-1/2">
          <p className="px-3 pb-1 pt-1.5 text-[0.6875rem] font-semibold uppercase tracking-wide text-white/50">Camera</p>
          {!cams.length && <p className="px-3 py-2 text-[0.8125rem] text-white/60">No camera found</p>}
          <div className="my-1 border-t border-white/10" />
          <button type="button" role="menuitem" onClick={() => { setOpen(false); setBgOpen(true); }}
            className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[0.875rem] hover:bg-white/10">
            <Sparkles className="h-4 w-4 shrink-0 text-white/70" />
            <span className="min-w-0 flex-1"><span className="block">Background effects</span><span className="block text-[0.75rem] text-white/50">Blur, a colour or your picture</span></span>
            <span className={`shrink-0 rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold ${bgLabel !== 'Off' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-white/10 text-white/60'}`}>{bgLabel}</span>
            <ChevronRight className="h-4 w-4 shrink-0 text-white/40" />
          </button>
          {cams.map((d) => (
            <button key={d.id} type="button" role="menuitemradio" aria-checked={cur === d.id} onClick={() => pick(d.id)}
              className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[0.875rem] hover:bg-white/10">
              <span className="min-w-0 flex-1 truncate">{camName(d.label)}</span>{cur === d.id && <Check className="h-4 w-4 shrink-0 text-emerald-400" />}
            </button>
          ))}
        </div>
      )}
      {bgOpen && <BackgroundPicker onClose={() => setBgOpen(false)} />}
    </div>
  );
}

// Sellspark for Android: where the sound goes — Phone / Speaker / Bluetooth / headphones.
// Only phone + speaker → one tap switches the speaker on / off; with a headset → a list.
const AUDIO_ICON = { earpiece: Smartphone, speaker: Volume2, bluetooth: Bluetooth, wired: Headphones, usb: Headphones };
function AudioButton({ active, small = false }) {
  const route = useAudioRoute(active);
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const out = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('pointerdown', out, true);
    return () => document.removeEventListener('pointerdown', out, true);
  }, [open]);
  if (!route || route.devices.length < 2) return null;   // nowhere else to send the sound
  const { devices, current, isCurrent, pick, speakerOn } = route;
  const simple = devices.every((d) => d.type === 'earpiece' || d.type === 'speaker');
  const Icon = AUDIO_ICON[current?.type] || Volume2;
  const label = simple ? (speakerOn ? 'Speaker off' : 'Speaker on') : `Sound: ${current?.name || 'choose'}`;
  const tap = () => {
    if (simple) { const next = devices.find((d) => d.type === (speakerOn ? 'earpiece' : 'speaker')); if (next) pick(next); return; }
    setOpen((o) => !o);
  };
  return (
    <div ref={ref} className="relative flex items-center">
      {small
        ? <button type="button" onClick={tap} aria-label={label} title={label} aria-pressed={speakerOn} className={`rounded-full p-2 ${speakerOn || !simple ? 'bg-white text-slate-900' : 'hover:bg-white/15'}`}><Icon className="h-4 w-4" /></button>
        : <Btn on={!speakerOn && simple} label={label} onClick={tap}><Icon className="h-5 w-5" /></Btn>}
      {open && (
        <div role="menu" aria-label="Sound" className={`absolute bottom-full z-30 mb-3 w-64 rounded-2xl bg-slate-800/95 p-1.5 text-white shadow-2xl ring-1 ring-white/10 backdrop-blur ${small ? 'right-0' : 'left-1/2 -translate-x-1/2'}`}>
          <p className="px-3 pb-1 pt-1.5 text-[0.6875rem] font-semibold uppercase tracking-wide text-white/50">Sound</p>
          {devices.map((d) => {
            const I = AUDIO_ICON[d.type] || Volume2;
            return (
              <button key={`${d.type}-${d.id}`} type="button" role="menuitemradio" aria-checked={isCurrent(d)} onClick={() => { setOpen(false); pick(d); }}
                className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left text-[0.9375rem] hover:bg-white/10">
                <I className="h-4 w-4 shrink-0 text-white/70" /><span className="min-w-0 flex-1 truncate">{d.name}</span>
                {isCurrent(d) && <Check className="h-4 w-4 shrink-0 text-emerald-400" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ── a group call: one tile per person ──
function Tile({ m, big = false }) {
  const video = m.state === 'joined' && m.stream && (m.media?.camera || m.media?.screen);
  return (
    <div className={`relative flex min-h-0 items-center justify-center overflow-hidden rounded-2xl bg-slate-800 ${big ? 'h-full' : ''}`} aria-label={m.name}>
      {video ? <Media stream={m.stream} muted tick={m.stream?.getTracks().length} className={`h-full w-full bg-black ${m.media?.screen ? 'object-contain' : 'object-cover'}`} />
        : (
          <div className="flex flex-col items-center gap-2 py-4">
            <span className="relative">{m.state === 'ringing' && <span className="absolute -inset-2 animate-ping rounded-full bg-emerald-400/20" />}<Avatar person={m} size={big ? 'h-24 w-24' : 'h-16 w-16'} text={big ? 'text-[2rem]' : 'text-[1.25rem]'} /></span>
          </div>
        )}
      <div className="absolute inset-x-2 bottom-2 flex items-center gap-1.5 rounded-lg bg-black/45 px-2 py-1 text-[0.8125rem] backdrop-blur">
        <span className="min-w-0 flex-1 truncate font-semibold">{m.name}{m.media?.screen ? ' · sharing' : ''}</span>
        {m.state === 'ringing' ? <span className="text-amber-300">Ringing…</span> : m.failed ? <span className="text-rose-300">Couldn’t connect</span> : !m.connected ? <span className="text-white/70">Connecting…</span> : !m.media?.mic ? <MicOff className="h-3.5 w-3.5 text-rose-300" aria-label="muted" /> : null}
      </div>
    </div>
  );
}
function GroupStage({ c }) {
  const people = c.members || [];
  const sharer = people.find((m) => m.state === 'joined' && m.media?.screen);
  const me = { id: 'me', name: 'You', state: 'joined', connected: true, media: { mic: c.mic, camera: c.camera, screen: false } };
  const meTile = c.camera && c.localStream ? (
    <div className="relative overflow-hidden rounded-2xl bg-slate-800" aria-label="You"><Media stream={c.localStream} muted mirror tick={c.tick} className="h-full w-full bg-black object-cover" /><span className="absolute bottom-2 left-2 rounded-lg bg-black/45 px-2 py-1 text-[0.8125rem] font-semibold">You</span></div>
  ) : <Tile m={me} />;
  if (sharer) {
    return (
      <div className="flex h-full flex-col gap-2 p-2 sm:flex-row">
        <div className="min-h-0 flex-1"><Tile m={sharer} big /></div>
        <div className="grid shrink-0 auto-rows-[7rem] grid-cols-3 gap-2 sm:w-56 sm:grid-cols-1 sm:overflow-y-auto">
          {people.filter((m) => m !== sharer).map((m) => <Tile key={m.id} m={m} />)}{meTile}
        </div>
      </div>
    );
  }
  const n = people.length + 1;
  const cols = n <= 2 ? 'grid-cols-1 sm:grid-cols-2' : n <= 4 ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-3';
  return <div className={`grid h-full gap-2 p-2 ${cols} auto-rows-fr`}>{people.map((m) => <Tile key={m.id} m={m} />)}{meTile}</div>;
}

export default function CallLayer() {
  useEffect(() => { wireCalls(); }, []);
  const c = useCall();
  const { user } = useAuth();
  useEffect(() => { setCallMe(user?.id); }, [user?.id]);
  // take control (the other person shares their entire screen → Request control)
  const myName = [user?.firstName || user?.first_name, user?.lastName || user?.last_name].filter(Boolean).join(' ') || user?.name || user?.email || 'Someone';
  useCallControl(c, myName);
  const ctrl = useControlSession();
  // desktop app: ring as its card on top; answers come back here
  useEffect(() => {
    const d = desk();
    if (!d?.call || c.phase !== 'incoming' || !c.callId) return undefined;
    const id = `call-${c.callId}`;
    d.call.incoming({ id, kind: 'call', name: c.peer?.name || 'Someone', video: !!c.video });
    const off = d.call.onAction((a) => { if (a.id !== id) return; if (a.action === 'decline') decline(); else accept(a.action === 'video'); });
    return () => { off(); d.call.clear(id); };
  }, [c.phase, c.callId]); // eslint-disable-line react-hooks/exhaustive-deps
  // desktop app: Minimise floats the call outside Sellspark (the small card fills that window)
  const [deskMini, setDeskMini] = useState(false);
  useEffect(() => {
    const d = desk();
    if (!d?.session) return undefined;
    return d.session.onMini((v) => {
      if (meetSession().active || callState().phase === 'idle') return;   // a meeting handles its own
      setDeskMini(!!v); setMinimized(!!v);
    });
  }, []);
  useEffect(() => { if (deskMini && (!c.minimized || c.phase === 'idle')) { setDeskMini(false); desk()?.session?.mini(false); if (frameFill() && c.phase !== 'idle') expandFrame(); } }, [c.minimized, c.phase, deskMini]);
  // taskbar layout: in an app window that's minimised / covered → the call fills that small floating box
  const fill = useFrameFill();
  const wasMin = useRef(null);
  const callLive = ['outgoing', 'connecting', 'active'].includes(c.phase);
  useEffect(() => { reportSession('call', callLive); }, [callLive]);
  useEffect(() => {
    if (!['outgoing', 'connecting', 'active'].includes(callState().phase)) return;
    if (fill) { wasMin.current = !!callState().minimized; setDeskMini(true); setMinimized(true); }
    else if (wasMin.current !== null) { setDeskMini(false); setMinimized(wasMin.current); wasMin.current = null; }
  }, [fill]);
  // Chat from the call: the call shrinks to its card and the chat with everyone in it opens
  const navigate = useNavigate();
  const openChat = async () => {
    try {
      const id = await callChat();
      await fs.exit();
      setMinimized(true);
      navigate(`${chatHome(user)}?c=${id}`);
    } catch (e) { toast.error(e.message); }
  };
  // browsers: Minimise floats the call outside the app (the page card waits hidden until that window closes)
  const minimise = () => {
    if (desk()?.session && !meetSession().active) { desk().session.mini(true); return; }
    if (canFloat() && !meetSession().active) openFloat('call', { width: 340, height: 260 });
    setMinimized(true);
  };
  // desktop app: on a call (and not in a meeting) → Ctrl+Shift+M works from any app
  useEffect(() => {
    const d = desk();
    if (!d?.session || meetSession().active) return;
    d.session.state({ meeting: false, call: ['outgoing', 'connecting', 'active'].includes(c.phase), mic: !!c.mic, sharing: c.screen ? (c.surface || 'screen') : false });
  }, [c.phase, c.mic, c.screen, c.surface]);
  useEffect(() => {
    const d = desk();
    if (!d?.session) return undefined;
    return d.session.onToggleMic(() => {
      if (meetSession().active || !['connecting', 'active'].includes(callState().phase)) return;
      toggleMic();
      setTimeout(() => d.session.mic(!!callState().mic), 50);
    });
  }, []);
  useClock(c.phase === 'active');
  // browsers: the call floats over other apps (Pop out, or by itself when the tab is left; not during a meeting)
  const float = useFloat();
  const live = ['outgoing', 'connecting', 'active'].includes(c.phase);
  useAutoFloat('call', live && !meetSession().active, { width: 340, height: 260 });
  const [notesOpen, setNotesOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [peopleOpen, setPeopleOpen] = useState(false);
  const stage = useRef(null);
  const fs = useFullscreen(stage);
  const drag = useDraggable('call-mini', !!c.minimized && !deskMini);   // the small call window: move it anywhere
  // watching their shared screen → buttons float over it and hide when idle
  const autoHide = c.phase === 'active' && !c.minimized && !!c.peerMedia?.screen && !notesOpen;
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    setIdle(false);
    const el = stage.current;
    if (!autoHide || !el) return undefined;
    let t;
    const wake = () => { setIdle(false); clearTimeout(t); t = setTimeout(() => setIdle(true), 3000); };
    wake();
    ['mousemove', 'pointerdown', 'keydown', 'focusin'].forEach((e) => el.addEventListener(e, wake));
    return () => { clearTimeout(t); ['mousemove', 'pointerdown', 'keydown', 'focusin'].forEach((e) => el.removeEventListener(e, wake)); };
  }, [autoHide]);
  const hide = autoHide && idle;
  const [notes, setNotes] = useState('');
  // a new call: start with its saved draft (if the page was reloaded) or nothing
  useEffect(() => {
    if (!c.callId) return;
    const d = readDraft();
    setNotes(d?.callId === c.callId ? d.text : '');
  }, [c.callId]);
  useEffect(() => onCallEnd((was) => {
    setNotesOpen(false);
    const d = readDraft();
    if (d && d.callId === was.callId) postOrKeep(d, was.peer?.name);
  }), []);
  function writeNotes(text) {
    setNotes(text);
    saveDraft(text.trim() ? { callId: c.callId, conversationId: c.conversationId, text } : null);
  }
  // Add people: they're rung into this same call (it becomes a group call — nothing drops)
  async function addToCall(people) {
    if (await addPeople(people.map((p) => p.id))) setAdding(false);
  }
  async function postNow() {
    await postOrKeep(readDraft(), c.peer?.name);
    if (!readDraft()) setNotes('');
  }
  if (c.phase === 'idle') return null;
  const inCall = (c.members || []).filter((m) => m.state === 'joined');
  const name = c.group ? `Group call · ${inCall.length + 1} people` : (c.peer?.name || 'Someone');
  // everyone in the call by name: "You, Aakarsh, Abhinav"
  const names = ['You', ...inCall.map((m) => m.name.split(' ')[0])].join(', ');
  const peerVideo = c.peerMedia?.camera || c.peerMedia?.screen;
  const status = c.phase === 'outgoing' ? (c.callId ? 'Ringing…' : 'Calling…') : c.phase === 'connecting' ? 'Connecting…' : c.reconnecting ? 'Reconnecting…' : duration(c.startedAt);

  // the floating window (the sound stays in this page)
  const floating = float?.kind === 'call' && live && (
    <FloatPortal win={float.win}>
      {peerVideo && c.remoteStream ? <Media stream={c.remoteStream} muted tick={c.tick} className="min-h-0 w-full flex-1 bg-black object-cover" />
        : <div className="flex min-h-0 flex-1 items-center justify-center"><Avatar person={c.peer} size="h-16 w-16" /></div>}
      <div className="flex items-center gap-2 p-3">
        <div className="min-w-0 flex-1"><p className="truncate font-semibold">{c.group ? names : name}</p><p className="text-[0.75rem] text-emerald-300">{c.group ? `${inCall.length + 1} people · ` : ''}{status}</p></div>
        <button type="button" onClick={toggleMic} aria-label={c.mic ? 'Mute' : 'Unmute'} className={`rounded-full p-2 ${c.mic ? 'hover:bg-white/15' : 'bg-white text-slate-900'}`}>{c.mic ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}</button>
        <button type="button" onClick={() => { backToPage('call'); setMinimized(false); }} aria-label="Back to the call" title="Back to the call" className="rounded-full p-2 hover:bg-white/15"><Maximize2 className="h-4 w-4" /></button>
        <button type="button" onClick={hangUp} aria-label="Hang up" className="rounded-full bg-rose-600 p-2 hover:bg-rose-700"><PhoneOff className="h-4 w-4" /></button>
      </div>
    </FloatPortal>
  );

  // ── incoming ──
  if (c.phase === 'incoming') {
    return (
      <div className="fixed bottom-5 right-5 z-[120] w-[22rem] max-w-[calc(100vw-2.5rem)] overflow-hidden rounded-3xl bg-slate-900 text-white shadow-2xl ring-1 ring-white/10" role="alertdialog" aria-label={c.invite ? `${c.peer?.name || 'Someone'} is adding you to a call` : `${name} is calling`}>
        <div className="flex items-center gap-4 p-5">
          <span className="relative"><span className="absolute inset-0 animate-ping rounded-full bg-emerald-400/40" /><Avatar person={c.peer} size="h-14 w-14" text="text-[1.125rem]" /></span>
          {c.invite
            ? <div className="min-w-0"><p className="truncate text-[1.125rem] font-bold">{c.peer?.name || 'Someone'}</p><p className="text-[0.875rem] text-white/70">is adding you to a {c.video ? 'video' : 'voice'} call</p><p className="truncate text-[0.8125rem] text-emerald-300">With {c.invite.with.map((w) => w.name).join(', ')}</p></div>
            : <div className="min-w-0"><p className="truncate text-[1.125rem] font-bold">{name}</p><p className="text-[0.875rem] text-white/70">{c.video ? 'Video call' : 'Voice call'} · Sellspark Connect</p></div>}
        </div>
        <div className="flex items-center justify-around border-t border-white/10 px-5 py-4">
          <div className="flex flex-col items-center gap-1"><Btn danger label="Decline" onClick={decline}><PhoneOff className="h-6 w-6" /></Btn><span className="text-[0.75rem] text-white/70">Decline</span></div>
          <div className="flex flex-col items-center gap-1"><button type="button" onClick={() => accept(false)} aria-label="Answer with sound only" className="flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500 text-white shadow-lg hover:bg-emerald-600"><Phone className="h-6 w-6" /></button><span className="text-[0.75rem] text-white/70">{c.video ? 'Voice' : 'Answer'}</span></div>
          {c.video && <div className="flex flex-col items-center gap-1"><button type="button" onClick={() => accept(true)} aria-label="Answer with video" className="flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500 text-white shadow-lg hover:bg-emerald-600"><Video className="h-6 w-6" /></button><span className="text-[0.75rem] text-white/70">Video</span></div>}
        </div>
      </div>
    );
  }

  // ── minimised ──
  if (c.minimized) {
    return (
      <div ref={drag.ref} {...drag.handlers} style={drag.style} className={float?.kind === 'call' ? 'hidden' : deskMini ? 'fixed inset-0 z-[120] flex flex-col overflow-hidden bg-slate-900 text-white' : `fixed bottom-5 right-5 z-[120] w-72 overflow-hidden rounded-2xl bg-slate-900 text-white shadow-2xl ring-1 ring-white/10 ${drag.cls}`} role="region" aria-label="Call">
        {c.group ? inCall.map((m) => <Sound key={m.id} stream={m.stream} tick={c.tick} />) : <Sound stream={c.remoteStream} tick={c.tick} />}
        {floating}
        {peerVideo && c.remoteStream ? <Media stream={c.remoteStream} muted tick={c.tick} className={deskMini ? 'min-h-0 w-full flex-1 bg-black object-cover' : 'h-40 w-full bg-black object-cover'} /> : deskMini ? <div className="flex min-h-0 flex-1 items-center justify-center"><Avatar person={c.peer} size="h-16 w-16" /></div> : null}
        <div className="flex items-center gap-3 p-3">
          {!peerVideo && !deskMini && <Avatar person={c.peer} size="h-10 w-10" />}
          <div className="min-w-0 flex-1"><p className="truncate font-semibold">{c.group ? names : name}</p><p className="text-[0.75rem] text-emerald-300">{c.group ? `${inCall.length + 1} people · ` : ''}{status}</p></div>
          <button type="button" onClick={toggleMic} aria-label={c.mic ? 'Mute' : 'Unmute'} className={`rounded-full p-2 ${c.mic ? 'hover:bg-white/15' : 'bg-white text-slate-900'}`}>{c.mic ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}</button>
          <AudioButton small active={c.phase === 'active' || c.phase === 'connecting' || c.phase === 'outgoing'} />
          <button type="button" onClick={() => setMinimized(false)} aria-label="Back to the call" className="rounded-full p-2 hover:bg-white/15"><Maximize2 className="h-4 w-4" /></button>
          <button type="button" onClick={hangUp} aria-label="Hang up" className="rounded-full bg-rose-600 p-2 hover:bg-rose-700"><PhoneOff className="h-4 w-4" /></button>
        </div>
      </div>
    );
  }

  // ── outgoing / in call ──
  return (
    <div ref={stage} className={`fixed inset-0 z-[120] flex flex-col bg-slate-950 text-white ${hide ? 'cursor-none' : ''}`} role="dialog" aria-modal="true" aria-label={`Call with ${name}`}>
      {c.group ? inCall.map((m) => <Sound key={m.id} stream={m.stream} tick={c.tick} />) : <Sound stream={c.remoteStream} tick={c.tick} />}
      {floating}
      <CallControlView c={c} />
      {adding && <PeoplePicker title={`Add people to this call (up to ${c.max || 6} in a call)`} multi staffOnly exclude={[user?.id, c.peer?.id, ...(c.members || []).map((m) => m.id)].filter(Boolean)} z="z-[130]" onClose={() => setAdding(false)} onPick={addToCall} />}
      <div className="relative min-h-0 flex-1">
        {c.group && c.phase === 'active' ? (
          <>
            <GroupStage c={c} />
            <button type="button" onClick={() => setPeopleOpen(true)} title="Who is in the call" className="absolute left-4 top-4 max-w-[calc(100%-2rem)] rounded-xl bg-black/40 px-3 py-1.5 text-left text-[0.875rem] backdrop-blur hover:bg-black/55">
              <span className="block font-semibold">{name} · <span className="text-emerald-300">{status}</span></span>
              <span className="block truncate text-[0.8125rem] text-white/80">{names}{(c.members || []).some((m) => m.state === 'ringing') ? ` · ringing ${(c.members || []).filter((m) => m.state === 'ringing').map((m) => m.name.split(' ')[0]).join(', ')}` : ''}</span>
            </button>
          </>
        ) : peerVideo && c.remoteStream && c.phase === 'active' ? (
          c.peerMedia?.screen ? (
            // their shared screen: pinch / Ctrl + scroll / double-click to zoom, drag to move around
            <ZoomBox key="screen" className="h-full w-full bg-black">
              <Media stream={c.remoteStream} muted tick={c.tick} className="h-full w-full bg-black object-contain" />
            </ZoomBox>
          ) : (
            <div className="h-full w-full" onDoubleClick={fs.supported ? fs.toggle : undefined} title={fs.supported ? 'Double-click: full screen' : undefined}>
              <Media stream={c.remoteStream} muted tick={c.tick} className="h-full w-full bg-black object-cover" />
            </div>
          )
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-4 bg-gradient-to-b from-slate-900 to-slate-950">
            <span className="relative">{c.phase !== 'active' && <span className="absolute -inset-3 animate-ping rounded-full bg-emerald-400/20" />}<Avatar person={c.peer} size="h-32 w-32" text="text-[2.5rem]" /></span>
            <p className="text-[1.75rem] font-bold">{name}</p>
            <p className="text-[1rem] text-white/70">{status}{c.phase === 'active' && c.peerMedia && !c.peerMedia.mic ? ' · muted' : ''}</p>
          </div>
        )}
        {!c.group && peerVideo && c.phase === 'active' && (
          <div className={`absolute left-4 top-4 rounded-xl bg-black/40 px-3 py-2 backdrop-blur transition-opacity duration-300 ${hide ? 'pointer-events-none opacity-0' : ''}`}>
            <p className="font-semibold">{name}{c.peerMedia?.screen ? ' · sharing screen' : ''}</p><p className="text-[0.8125rem] text-emerald-300">{status}{!c.peerMedia.mic ? ' · muted' : ''}</p>
          </div>
        )}
        {c.screen ? (
          <div className="absolute bottom-4 right-4 flex w-56 flex-col items-center gap-1 rounded-xl bg-emerald-950/90 px-3 py-3 text-center shadow-2xl ring-2 ring-emerald-500 sm:w-72">
            <MonitorUp className="h-6 w-6 text-emerald-300" />
            <p className="text-[0.8125rem] font-semibold">{name.split(' ')[0]} sees {SURFACE[c.surface] || 'your screen'}</p>
            <button type="button" onClick={toggleScreen} className="mt-1 rounded-lg bg-rose-600 px-3 py-1 text-[0.75rem] font-bold hover:bg-rose-700">Stop sharing</button>
          </div>
        ) : !c.group && c.camera && c.localStream && (
          <Media stream={c.localStream} muted mirror tick={c.tick} className="absolute bottom-4 right-4 h-32 w-48 rounded-xl bg-black object-cover shadow-2xl ring-2 ring-white/20 sm:h-40 sm:w-60" />
        )}
        {c.screen && <p className="absolute right-4 top-4 rounded-full bg-emerald-600 px-3 py-1 text-[0.8125rem] font-semibold">You’re sharing {SURFACE[c.surface] || 'your screen'}</p>}
        {peopleOpen && c.phase === 'active' && (
          <section className="absolute inset-x-3 top-14 z-10 flex max-h-[75%] flex-col rounded-2xl bg-slate-900/95 shadow-2xl ring-1 ring-white/10 backdrop-blur sm:inset-x-auto sm:right-4 sm:w-[24rem]" aria-label="People">
            <div className="flex items-center gap-2 border-b border-white/10 px-4 py-2.5">
              <Users className="h-4 w-4 text-emerald-400" /><p className="flex-1 font-bold">People · {inCall.length + 1} in the call</p>
              <button type="button" onClick={() => setPeopleOpen(false)} aria-label="Close people" className="rounded-lg p-1.5 text-white/70 hover:bg-white/10"><X className="h-4 w-4" /></button>
            </div>
            <div className="min-h-0 overflow-y-auto px-4">
              <CallTimeline people={(c.history || []).map((p) => (p.id === user?.id ? { ...p, name: 'You' } : p))} meId={user?.id} live dark />
            </div>
          </section>
        )}
        {notesOpen && c.phase === 'active' && (
          <section className="absolute inset-x-3 top-14 z-10 flex max-h-[70%] flex-col rounded-2xl bg-slate-900/95 shadow-2xl ring-1 ring-white/10 backdrop-blur sm:inset-x-auto sm:left-4 sm:w-96" aria-label="Call notes">
            <div className="flex items-center gap-2 border-b border-white/10 px-4 py-2.5">
              <NotebookPen className="h-4 w-4 text-emerald-400" /><p className="flex-1 font-bold">Call notes</p>
              <button type="button" onClick={postNow} disabled={!notes.trim()} className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[0.75rem] font-semibold hover:bg-emerald-700 disabled:opacity-40"><Send className="h-3.5 w-3.5" />Post now</button>
              <button type="button" onClick={() => setNotesOpen(false)} aria-label="Close notes" className="rounded-lg p-1.5 text-white/70 hover:bg-white/10"><X className="h-4 w-4" /></button>
            </div>
            <textarea value={notes} onChange={(e) => writeNotes(e.target.value)} autoFocus aria-label="Call notes" placeholder={'Decisions, action items…\n\n• Action: … (owner, date)'}
              className="min-h-[10rem] flex-1 resize-none bg-transparent p-4 text-[0.9375rem] leading-relaxed text-white placeholder:text-white/30 focus:outline-none" />
            <p className="border-t border-white/10 px-4 py-2 text-[0.6875rem] text-white/50">Posted into your chat with {name} when the call ends, so you both keep them.</p>
          </section>
        )}
      </div>
      <div className={autoHide
        ? `absolute inset-x-0 bottom-0 z-20 flex items-center justify-center gap-3 bg-gradient-to-t from-black/70 to-transparent px-4 pb-6 pt-12 transition-opacity duration-300 sm:gap-4 ${hide ? 'pointer-events-none opacity-0' : ''}`
        : 'flex items-center justify-center gap-3 px-4 pb-8 pt-4 sm:gap-4'}>
        <MicButton on={c.mic} />
        {c.phase === 'active' && <Btn label="Chat" onClick={openChat}><MessageSquare className="h-5 w-5" /></Btn>}
        <CameraButton on={c.camera} blur={c.blur} />
        <AudioButton active={c.phase === 'active' || c.phase === 'connecting' || c.phase === 'outgoing'} />
        {c.phase === 'active' && typeof navigator.mediaDevices?.getDisplayMedia === 'function' && (
          <Btn on={!c.screen} label={c.screen ? 'Stop sharing' : 'Share screen'} onClick={toggleScreen}>{c.screen ? <MonitorX className="h-5 w-5" /> : <MonitorUp className="h-5 w-5" />}</Btn>
        )}
        {c.phase === 'active' && !c.group && c.peerMedia?.screen && !ctrl?.call && <Btn label="Request control" onClick={() => requestControl(c, myName)}><MousePointerClick className="h-5 w-5" /></Btn>}
        {ctrl?.call && ctrl.role === 'presenter' && <Btn danger label={`Stop ${ctrl.peer.name.split(' ')[0]}’s control`} onClick={() => stopCallControl()}><MousePointerClick className="h-5 w-5" /></Btn>}
        {c.phase === 'active' && c.conversationId && <Btn on={!notesOpen} label={notesOpen ? 'Hide notes' : 'Call notes'} onClick={() => setNotesOpen((v) => !v)}><NotebookPen className="h-5 w-5" /></Btn>}
        {c.phase === 'active' && <Btn on={!peopleOpen} label={peopleOpen ? 'Hide people' : 'People'} onClick={() => setPeopleOpen((v) => !v)}><Users className="h-5 w-5" /></Btn>}
        {c.phase === 'active' && (c.members || []).length + 1 < (c.max || 6) && <Btn label="Add people" onClick={() => setAdding(true)}><UserPlus className="h-5 w-5" /></Btn>}
        {c.phase === 'active' && fs.supported && <Btn label={fs.active ? 'Exit full screen' : 'Full screen'} onClick={fs.toggle}>{fs.active ? <Shrink className="h-5 w-5" /> : <Expand className="h-5 w-5" />}</Btn>}
        {c.phase !== 'incoming' && <Btn label="Minimise" onClick={async () => { await fs.exit(); minimise(); }}><PictureInPicture2 className="h-5 w-5" /></Btn>}
        <Btn danger big label={c.phase === 'outgoing' ? 'Cancel' : 'Hang up'} onClick={hangUp}><PhoneOff className="h-6 w-6" /></Btn>
      </div>
    </div>
  );
}
