// ─────────────────────────────────────────────────────────────
// src/chat/presence.jsx  —  everyone's status (In a meeting, In a call, On leave …)
// ─────────────────────────────────────────────────────────────
// The server works the status out (services/presence.js); this shows it:
//   StatusDot     the coloured dot on a photo
//   PersonDot     …for one person, kept live
//   StatusBadge   dot + words, for a profile
//   MyStatus      my own status: pick one, for how long, or Reset
//   watchIdle     tells the server when nobody has touched this app for 5 minutes
// ─────────────────────────────────────────────────────────────

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Loader2, RotateCcw } from 'lucide-react';
import toast from 'react-hot-toast';
import { presenceApi } from '../api/endpoints';
import { chatEmit, onChat } from './chatSocket';

export const STATUS = {
  available: { label: 'Available', dot: 'bg-emerald-500' },
  busy: { label: 'Busy', dot: 'bg-rose-500' },
  in_call: { label: 'In a call', dot: 'bg-rose-500' },
  in_meeting: { label: 'In a meeting', dot: 'bg-rose-500' },
  dnd: { label: 'Do not disturb', dot: 'bg-rose-600', bar: true },
  brb: { label: 'Be right back', dot: 'bg-amber-400' },
  away: { label: 'Away', dot: 'bg-amber-400' },
  on_leave: { label: 'On leave', dot: 'bg-violet-500' },
  offline: { label: 'Offline', dot: 'bg-slate-300' },
};
const PICK = [['available', 'Available'], ['busy', 'Busy'], ['dnd', 'Do not disturb'], ['brb', 'Be right back'], ['away', 'Away'], ['on_leave', 'On leave'], ['offline', 'Appear offline']];
const IST = 'Asia/Kolkata';
const istDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const endOfDay = (day) => new Date(`${day}T23:59:00+05:30`);

function untilText(until) {
  if (!until) return '';
  if (until.length === 10) return `until ${new Date(`${until}T12:00:00+05:30`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: IST })}`;
  const d = new Date(until);
  const today = istDay(d) === istDay();
  const time = d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: IST });
  const allDay = /^11:59/.test(time);
  if (today) return allDay ? 'today' : `until ${time}`;
  const date = d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: IST });
  return allDay ? `until ${date}` : `until ${date}, ${time}`;
}
export const statusText = (status, until) => {
  const s = STATUS[status];
  if (!s) return '';
  return !until || status === 'available' || status === 'offline' ? s.label : `${s.label} ${untilText(until)}`;
};

export function StatusDot({ status, className = 'h-3 w-3', ring = 'ring-2 ring-white' }) {
  const s = STATUS[status] || STATUS.offline;
  return <span title={s.label} className={`flex items-center justify-center rounded-full ${s.dot} ${ring} ${className}`}>{s.bar && <span className="h-[2px] w-[60%] rounded-full bg-white" />}</span>;
}

// ── other people, kept live: ask once, then the server tells us what changes ──
const known = new Map();
const wanted = new Map();
const listeners = new Set();
let wired = false;
function merge(map) {
  for (const [id, v] of Object.entries(map || {})) known.set(id, v);
  listeners.forEach((fn) => fn());
}
function wire() {
  if (wired) return;
  wired = true;
  onChat('presence', (p) => merge({ [p.userId]: p }));
  onChat('connected', (ok) => { if (ok && wanted.size) chatEmit('presence:ask', [...wanted.keys()], merge); });
}
export function usePresence(userId) {
  const value = useSyncExternalStore((fn) => { listeners.add(fn); return () => listeners.delete(fn); }, () => known.get(userId));
  useEffect(() => {
    if (!userId) return undefined;
    wire();
    wanted.set(userId, (wanted.get(userId) || 0) + 1);
    chatEmit('presence:ask', [userId], merge);
    return () => { const n = (wanted.get(userId) || 1) - 1; if (n) wanted.set(userId, n); else wanted.delete(userId); };
  }, [userId]);
  return value;
}

export function PersonDot({ userId, className = 'h-3 w-3', ring, wrapClass = 'absolute -bottom-0.5 -right-0.5' }) {
  const p = usePresence(userId);
  return <span className={wrapClass}><StatusDot status={p?.status} className={className} ring={ring} /></span>;
}

export function StatusBadge({ userId, className = '' }) {
  const p = usePresence(userId);
  if (!p) return null;
  return <span className={`inline-flex items-center gap-1.5 rounded-lg bg-slate-100 px-2.5 py-0.5 text-[0.8125rem] font-semibold text-slate-700 ${className}`}><StatusDot status={p.status} className="h-2.5 w-2.5" ring="" />{statusText(p.status, p.until)}</span>;
}

// ── how long a status I pick lasts ──
const LASTS = [
  ['', 'Until I change it'],
  ['30', '30 minutes'],
  ['60', '1 hour'],
  ['120', '2 hours'],
  ['today', 'Today'],
  ['week', 'This week'],
  ['date', 'Until a date…'],
];
function untilFrom(lasts, date) {
  if (!lasts) return null;
  if (lasts === 'today') return endOfDay(istDay()).toISOString();
  if (lasts === 'date') return date ? endOfDay(date).toISOString() : null;
  if (lasts === 'week') {
    const now = new Date(`${istDay()}T12:00:00+05:30`);
    const toSunday = (7 - now.getUTCDay()) % 7;
    return endOfDay(istDay(new Date(now.getTime() + toSunday * 86400000))).toISOString();
  }
  return new Date(Date.now() + Number(lasts) * 60000).toISOString();
}

// My own status. Inside a menu it opens in place (the menu closes on an outside click);
// floating = over the page, never cut off by a card around it.
export function MyStatus({ userId, onChanged, floating = false, dark = false, className = '' }) {
  const live = usePresence(userId);
  const [mine, setMine] = useState(null);
  const [open, setOpen] = useState(false);
  const [lasts, setLasts] = useState('');
  const [date, setDate] = useState('');
  const [busy, setBusy] = useState(null);
  const btn = useRef(null);
  const [pos, setPos] = useState(null);
  const toggle = (e) => {
    e.stopPropagation();
    if (floating && !open) {
      const r = btn.current.getBoundingClientRect();
      const h = 400;   // about its height with the date box
      const up = r.bottom + h > window.innerHeight - 8 && r.top > h;
      setPos({ left: Math.max(8, Math.min(r.left, window.innerWidth - 264)), ...(up ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 }) });
    }
    setOpen((v) => !v);
  };
  useEffect(() => {
    if (!open || !floating) return undefined;
    const close = () => setOpen(false);
    window.addEventListener('resize', close);
    return () => window.removeEventListener('resize', close);
  }, [open, floating]);
  useEffect(() => { if (open || !mine) presenceApi.me().then((r) => setMine(r.data.data)).catch(() => {}); }, [open, live?.status, live?.until]);
  const manual = mine?.manual;
  const status = manual?.status === 'offline' ? 'offline' : live?.status || mine?.status;
  const words = manual?.status === 'offline' ? `Appear offline${manual.until ? ` ${untilText(manual.until)}` : ''}` : statusText(status, live ? live.until : mine?.until);
  async function choose(next) {
    if (lasts === 'date' && next && !date) { toast.error('Choose the date first'); return; }
    setBusy(next || 'reset');
    try {
      const r = await presenceApi.set(next, next ? untilFrom(lasts, date) : null);
      setMine(r.data.data);
      merge({ [userId]: r.data.data });
      setOpen(false); onChanged?.();
    } catch (e) { toast.error(e?.response?.data?.message || 'Could not change your status'); } finally { setBusy(null); }
  }
  const list = (
    <>
          {manual && <p className="px-2.5 pb-1 pt-0.5 text-[0.75rem] text-slate-500">Calls and meetings still show automatically{manual.status === 'dnd' ? ', except with Do not disturb' : manual.status === 'offline' ? ', except with Appear offline' : ''}.</p>}
          {PICK.map(([k, l]) => (
            <button key={k} type="button" onClick={() => choose(k)} disabled={!!busy} aria-pressed={manual?.status === k}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[0.8125rem] hover:bg-slate-100 disabled:opacity-60">
              <StatusDot status={k} className="h-2.5 w-2.5 shrink-0" ring="" /><span className="flex-1">{l}</span>
              {busy === k ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : manual?.status === k && <Check className="h-3.5 w-3.5 text-blue-600" />}
            </button>
          ))}
          <label className="mt-1 flex items-center gap-2 border-t border-slate-100 px-2.5 pt-2 text-[0.75rem] text-slate-500">For
            <select value={lasts} onChange={(e) => setLasts(e.target.value)} aria-label="How long the status lasts" className="h-8 min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-1.5 text-[0.8125rem] text-slate-800">
              {LASTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          {lasts === 'date' && <input type="date" value={date} min={istDay()} onChange={(e) => setDate(e.target.value)} aria-label="Last day" className="ml-2.5 mt-1.5 h-8 w-[calc(100%-1.25rem)] rounded-lg border border-slate-200 px-1.5 text-[0.8125rem]" />}
          {manual && <button type="button" onClick={() => choose(null)} disabled={!!busy} className="mt-1 flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[0.8125rem] font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-60">{busy === 'reset' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}Reset to automatic</button>}
    </>
  );
  return (
    <div className={`${floating ? 'inline-block' : ''} ${className}`}>
      <button ref={btn} type="button" onClick={toggle} aria-expanded={open} aria-label={`Your status: ${words || 'loading'}. Change it`}
        className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[0.8125rem] font-semibold transition ${floating ? 'bg-slate-100 text-slate-800 hover:bg-slate-200' : dark ? 'w-full hover:bg-white/10' : 'w-full text-slate-800 hover:bg-slate-100'}`}>
        <StatusDot status={status} className="h-2.5 w-2.5 shrink-0" ring="" />
        <span className="min-w-0 flex-1 truncate">{words || 'Status'}</span>
        <ChevronDown className={`h-3.5 w-3.5 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (floating ? createPortal(
        <>
          <span className="fixed inset-0 z-[80]" onClick={() => setOpen(false)} aria-hidden="true" />
          <div style={pos} data-status-list className="fixed z-[81] max-h-[calc(100dvh-1rem)] w-64 overflow-y-auto rounded-xl border border-slate-200 bg-white p-1.5 text-slate-800 shadow-xl">{list}</div>
        </>, document.body,
      ) : <div onClick={(e) => e.stopPropagation()} data-status-list className="mt-1 rounded-xl border border-slate-200 bg-white p-1.5 text-slate-800">{list}</div>)}
    </div>
  );
}

// ── no mouse or keys in this app for 5 minutes → Away (each tab reports; all idle = Away) ──
const IDLE_MS = 5 * 60000;
export function watchIdle() {
  let lastActive = Date.now();
  let idle = false;
  const touch = () => { lastActive = Date.now(); if (idle) check(); };
  // typing in an embedded app (the document editor, Outlook) never reaches this page
  const inEmbedded = () => document.hasFocus() && ['IFRAME', 'WEBVIEW'].includes(document.activeElement?.tagName);
  function check() {
    if (inEmbedded()) lastActive = Date.now();
    const now = Date.now() - lastActive >= IDLE_MS;
    if (now !== idle) { idle = now; chatEmit('presence:idle', idle); }
  }
  const events = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'wheel'];
  events.forEach((e) => window.addEventListener(e, touch, { passive: true, capture: true }));
  const timer = setInterval(check, 15000);
  const off = onChat('connected', (ok) => { if (ok && idle) chatEmit('presence:idle', true); });
  return () => { events.forEach((e) => window.removeEventListener(e, touch, { capture: true })); clearInterval(timer); off(); };
}
