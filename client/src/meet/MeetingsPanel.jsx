// ─────────────────────────────────────────────────────────────
// src/meet/MeetingsPanel.jsx  —  Sellspark Connect "Meetings" tab
// ─────────────────────────────────────────────────────────────
//   MeetingsList    left: New meeting · Schedule (staff), All / Upcoming /
//                   Past, search; date tiles with time and host
//   MeetingDetail   a meeting's page:
//     header        title + status, date · time · length, host, ⋮ menu,
//                   Copy meeting link, Join / Join again
//     tabs          Overview (details, agenda, notes, chat) · Chat ·
//                   Participants · Files · Meeting notes · Recordings ·
//                   Settings
//     right column  Participants (+ Invite) · Meeting actions (copy link,
//                   add to calendar, edit, duplicate, cancel) · Meeting
//                   information
//   ScheduleDialog  (ScheduleDialog.jsx — re-exported here)
// The room itself is /meet/<code> (MeetPage).
// ─────────────────────────────────────────────────────────────

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import toast from 'react-hot-toast';
import {
  CalendarDays, CalendarPlus, Check, Circle, Clock, Copy, Download, FileText, Files, FolderKanban, Info, LayoutGrid, Link2, ListChecks, Loader2, Mail,
  MessageSquare, MonitorUp, MoreVertical, NotebookPen, Pencil, Phone, Play, Plus, RefreshCw, Repeat, Search, Settings, ShieldCheck, Ticket, Timer, Trash2,
  UserPlus, Users, Video, X, CalendarClock } from 'lucide-react';
import { meetApi } from '../api/endpoints';
import { ScheduleDialog, canReschedule } from './ScheduleDialog';
import JoinLinkDialog from './JoinLinkDialog';
import MeetingNotes from './MeetingNotes';
import MeetingChat from './MeetingChat';
import { err } from '../chat/chatShared';

const day = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : '');
const hm = (d) => (d ? new Date(d).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '');
const range = (m) => (m.startsAt ? `${hm(m.startsAt)} – ${hm(new Date(new Date(m.startsAt).getTime() + (m.durationMin || 30) * 60000))}` : 'Any time');
const stamp = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const soon = (m) => m.status === 'live' || !m.startsAt || new Date(m.startsAt).getTime() - Date.now() < 15 * 60000;
const initials = (n) => String(n || '?').split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
async function copy(text, what = 'Link') { try { await navigator.clipboard.writeText(text); toast.success(`${what} copied`); } catch { toast.error('Could not copy'); } }
const CARD = 'rounded-2xl border border-slate-200/80 bg-white shadow-card';
const STATUS = {
  live: ['Live now', 'bg-rose-50 text-rose-700'], scheduled: ['Upcoming', 'bg-blue-50 text-blue-700'],
  ended: ['Completed', 'bg-emerald-50 text-emerald-700'], cancelled: ['Cancelled', 'bg-slate-100 text-slate-500'],
};
const statusOf = (m) => STATUS[m.status] || STATUS.scheduled;

// ═══════════════════════════════════════════════════════════
// LIST
// ═══════════════════════════════════════════════════════════
export function MeetingsList({ staff, activeCode, onOpen, tick }) {
  const navigate = useNavigate();
  const [joining, setJoining] = useState(false);
  const [data, setData] = useState(null);
  const [dialog, setDialog] = useState(false);
  const [busy, setBusy] = useState(false);
  const [show, setShow] = useState('all');
  const [q, setQ] = useState('');
  const load = useCallback(() => meetApi.list().then((r) => setData(r.data.data)).catch((e) => { toast.error(err(e, 'Could not load meetings')); setData({ upcoming: [], past: [], configured: true }); }), []);
  useEffect(() => { load(); }, [load, tick]);
  async function now() {
    setBusy(true);
    try { const r = await meetApi.now(null, 'Quick meeting'); navigate(`/meet/${r.data.data.code}`); } catch (e) { toast.error(err(e, 'Could not start')); setBusy(false); }
  }
  if (!data) return <div className="space-y-2 p-3">{[0, 1, 2].map((i) => <div key={i} className="h-16 animate-pulse rounded-xl bg-slate-50" />)}</div>;
  const match = (m) => !q.trim() || `${m.title} ${m.hostName}`.toLowerCase().includes(q.trim().toLowerCase());
  const liveNow = data.upcoming.filter((m) => m.status === 'live' && match(m));
  const up = data.upcoming.filter((m) => m.status !== 'live' && match(m));
  const liveCount = data.upcoming.filter((m) => m.status === 'live').length;
  if (show === 'live' && !liveCount) setTimeout(() => setShow('all'));   // the meeting ended
  const past = data.past.filter(match);
  const Row = ({ m }) => {
    const on = m.code === activeCode;
    return (
      <li>
        <button type="button" onClick={() => onOpen(m.code)} aria-current={on ? 'true' : undefined}
          className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition ${on ? 'bg-emerald-50 ring-1 ring-emerald-200' : 'hover:bg-slate-50'}`}>
          <span className={`flex h-12 w-12 shrink-0 flex-col items-center justify-center rounded-xl border ${m.status === 'live' ? 'border-emerald-600 bg-emerald-600 text-white' : m.status === 'cancelled' ? 'border-slate-200 bg-slate-50 text-slate-400' : 'border-slate-200 bg-white text-slate-800'}`}>
            {m.startsAt ? <><span className="text-[0.625rem] font-bold uppercase leading-none tracking-wide">{new Date(m.startsAt).toLocaleDateString('en-GB', { month: 'short' })}</span><span className="text-[1.125rem] font-bold leading-tight">{new Date(m.startsAt).getDate()}</span></> : <Video className="h-5 w-5" />}
          </span>
          <span className="min-w-0 flex-1">
            <span className={`block truncate text-[0.9375rem] font-semibold ${m.status === 'cancelled' ? 'text-slate-400 line-through' : 'text-slate-900'}`}>{m.title}</span>
            <span className="block truncate text-[0.75rem] text-slate-500">{m.status === 'live' ? 'In progress' : m.status === 'cancelled' ? 'Cancelled' : range(m)}</span>
            <span className="block truncate text-[0.75rem] text-slate-500">Host: {m.myRole === 'host' ? 'you' : m.hostName}</span>
          </span>
          {m.upcoming && soon(m) && m.status !== 'cancelled'
            ? <span onClick={(e) => { e.stopPropagation(); navigate(`/meet/${m.code}`); }} role="button" tabIndex={0} className="shrink-0 rounded-lg bg-emerald-600 px-2.5 py-1 text-[0.75rem] font-semibold text-white hover:bg-emerald-700">Join</span>
            : <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${on ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-500'}`}><Video className="h-4 w-4" /></span>}
        </button>
      </li>
    );
  };
  const Section = ({ title, list, empty }) => (
    <section className="pb-2">
      <h3 className="flex items-center justify-between px-4 pb-1 pt-3 text-[0.875rem] font-bold text-slate-800">{title}<span className="text-[0.75rem] font-semibold text-slate-400">{list.length}</span></h3>
      {!list.length ? <p className="px-4 pb-2 text-[0.8125rem] text-slate-500">{empty}</p> : <ul className="space-y-0.5 px-2">{list.map((m) => <Row key={m.id} m={m} />)}</ul>}
    </section>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {!data.configured && <p className="mx-3 mb-2 rounded-xl bg-amber-50 px-3 py-2 text-[0.8125rem] text-amber-800">Meetings need the meeting server — ask your administrator to connect it.</p>}
      <div className="px-4 pb-2"><button type="button" onClick={() => setJoining(true)} className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white py-2.5 text-[0.875rem] font-semibold text-slate-700 hover:bg-slate-50"><Link2 className="h-4 w-4" />Join with a link</button></div>
      {joining && <JoinLinkDialog onClose={() => setJoining(false)} />}
      {staff && data.canCreate !== false && (
        <div className="grid grid-cols-2 gap-2 px-4 pb-3">
          <button type="button" onClick={now} disabled={busy || !data.configured} className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 py-2.5 text-[0.875rem] font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}New meeting</button>
          <button type="button" onClick={() => setDialog(true)} disabled={!data.configured} className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-emerald-200 bg-white py-2.5 text-[0.875rem] font-semibold text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"><CalendarPlus className="h-4 w-4" />Schedule</button>
        </div>
      )}
      <div className="px-4 pb-2">
        <div className="mb-2 flex gap-1.5" role="tablist" aria-label="Show">
          {[['all', 'All'], ...(liveCount ? [['live', 'Live', liveCount]] : []), ['upcoming', 'Upcoming', data.upcoming.length - liveCount], ['past', 'Past']].map(([k, l, n]) => (
            <button key={k} type="button" role="tab" aria-selected={show === k} onClick={() => setShow(k)}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[0.8125rem] font-semibold ${show === k ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
              {l}{n > 0 && <span className={`rounded-full px-1.5 text-[0.6875rem] ${show === k ? 'bg-white/25' : 'bg-rose-500 text-white'}`}>{n}</span>}
            </button>
          ))}
        </div>
        <label className="relative block">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search meetings…" aria-label="Search meetings" className="h-10 w-full rounded-xl border border-slate-200 bg-slate-50 pl-9 pr-3 text-[0.875rem] focus:border-emerald-500 focus:bg-white focus:outline-none" />
        </label>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {(show === 'all' || show === 'live') && liveNow.length > 0 && <Section title={<span className="flex items-center gap-2"><span className="h-2 w-2 animate-pulse rounded-full bg-rose-500" />Live now</span>} list={liveNow} empty="" />}
        {(show === 'all' || show === 'upcoming') && <Section title="Upcoming" list={up} empty="Nothing scheduled." />}
        {(show === 'all' || show === 'past') && <Section title="Past meetings" list={past} empty="No past meetings yet." />}
      </div>
      {dialog && <ScheduleDialog onClose={() => setDialog(false)} onDone={(m) => { setDialog(false); load(); onOpen(m.code); }} />}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════
// RECORDINGS — watch here, download, delete (host)
// ═══════════════════════════════════════════════════════════
const length = (s) => (s == null ? '' : s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`);
const mb = (b) => (b == null ? '' : b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.max(0.1, b / 1048576).toFixed(1)} MB`);
function Recordings({ list, canDelete, onChanged }) {
  const [playing, setPlaying] = useState(null);
  useEffect(() => {
    if (!list.some((r) => ['REQUESTED', 'RECORDING', 'PROCESSING'].includes(r.status))) return undefined;
    const t = setTimeout(onChanged, 15000);
    return () => clearTimeout(t);
  }, [list, onChanged]);
  async function remove(r) {
    if (!window.confirm('Delete this recording for everyone? It can’t be brought back.')) return;
    try { const x = await meetApi.deleteRecording(r.id); toast.success(x.data.message); onChanged(); } catch (e) { toast.error(err(e, 'Could not delete')); }
  }
  if (!list.length) return <Empty Icon={Circle} text="No recordings. The host can press Record during the meeting — recordings appear here a few minutes after they stop." />;
  return (
    <ul className="space-y-2">
      {list.map((r) => (
        <li key={r.id} className="rounded-xl border border-slate-100 p-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-rose-50 text-rose-600"><Video className="h-5 w-5" /></span>
            <span className="min-w-0 flex-1">
              <span className="block text-[0.875rem] font-semibold text-slate-800">{stamp(r.startedAt)}{r.durationSec ? ` · ${length(r.durationSec)}` : ''}{r.size ? ` · ${mb(r.size)}` : ''}</span>
              <span className="block text-[0.75rem] text-slate-500">
                {r.status === 'AVAILABLE' ? `Recorded by ${r.startedBy || 'the host'}${r.expiresAt ? ` · expires ${new Date(r.expiresAt).toLocaleString()}` : ''}` : r.status === 'FAILED' ? `Failed${r.error ? ` — ${r.error}` : ''}` : r.status === 'PROCESSING' ? 'Being saved to storage — ready in a few minutes' : r.status === 'EXPIRED' ? 'Expired' : 'Recording now…'}
              </span>
            </span>
            {r.url && <button type="button" onClick={() => setPlaying(playing === r.id ? null : r.id)} className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[0.75rem] font-semibold text-white hover:bg-emerald-700"><Play className="h-3.5 w-3.5" />{playing === r.id ? 'Hide' : 'Watch'}</button>}
            {r.url && r.status === 'AVAILABLE' && <a href={meetApi.recordingUrl(r.id, true)} className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[0.75rem] font-semibold text-slate-600 hover:bg-slate-100"><Download className="h-3.5 w-3.5" />Download</a>}
            {canDelete && !['REQUESTED', 'RECORDING'].includes(r.status) && <button type="button" onClick={() => remove(r)} aria-label="Delete recording" className="rounded-lg p-1.5 text-rose-500 hover:bg-rose-50"><Trash2 className="h-4 w-4" /></button>}
          </div>
          {playing === r.id && <video src={meetApi.recordingUrl(r.id)} controls controlsList="nofullscreen" disablePictureInPicture autoPlay preload="metadata" className="mt-3 w-full rounded-lg bg-black" />}
        </li>
      ))}
    </ul>
  );
}

const Empty = ({ Icon, text }) => <div className="flex flex-col items-center gap-2 px-6 py-12 text-center text-[0.875rem] text-slate-500"><Icon className="h-9 w-9 text-slate-300" />{text}</div>;
const Box = ({ title, Icon, action, children, className = '' }) => (
  <section className={`${CARD} p-4 ${className}`}>
    <div className="mb-3 flex items-center gap-2">
      <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-50 text-emerald-600"><Icon className="h-4 w-4" /></span>
      <h4 className="flex-1 text-[0.9375rem] font-bold text-slate-900">{title}</h4>
      {action}
    </div>
    {children}
  </section>
);
const Field = ({ Icon, label, children }) => (
  <div className="flex gap-3"><Icon className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" /><div className="min-w-0"><p className="text-[0.75rem] text-slate-500">{label}</p><div className="text-[0.875rem] font-medium text-slate-800">{children}</div></div></div>
);

// .ics for "Add to calendar"
function calendarFile(m) {
  const z = (d) => new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const start = m.startsAt ? new Date(m.startsAt) : new Date();
  const end = new Date(start.getTime() + (m.durationMin || 30) * 60000);
  const esc = (t) => String(t || '').replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\n/g, '\\n');
  const text = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Sellspark//Sellspark Connect//EN', 'BEGIN:VEVENT', `UID:${m.code}@allatone`, `DTSTAMP:${z(new Date())}`,
    `DTSTART:${z(start)}`, `DTEND:${z(end)}`, `SUMMARY:${esc(m.title)}`, `DESCRIPTION:${esc(`${m.description || ''}\n\nJoin: ${m.link}`)}`, `URL:${m.link}`, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/calendar' }));
  a.download = `${String(m.title).replace(/[^\w .-]/g, '').slice(0, 60) || 'meeting'}.ics`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ═══════════════════════════════════════════════════════════
// A MEETING'S PAGE
// ═══════════════════════════════════════════════════════════
const TABS = [['overview', 'Overview', LayoutGrid], ['chat', 'Chat', MessageSquare], ['people', 'Participants', Users], ['files', 'Files', Files], ['notes', 'Meeting notes', NotebookPen], ['recordings', 'Recordings', Circle], ['settings', 'Settings', Settings]];

// ═══════════════════════════════════════════════════════════
// ALL RECORDINGS — central panel across meetings
// ═══════════════════════════════════════════════════════════
export function AllRecordings({ onChanged }) {
  const [data, setData] = useState(null);
  const [playing, setPlaying] = useState(null);
  const load = useCallback(() => meetApi.allRecordings().then((r) => setData(r.data.data)).catch((e) => { toast.error(err(e, 'Could not load recordings')); setData([]); }), []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!Array.isArray(data) || !data.some((r) => ['REQUESTED', 'RECORDING', 'PROCESSING'].includes(r.status))) return undefined;
    const t = setTimeout(load, 15000);
    return () => clearTimeout(t);
  }, [data, load]);
  async function remove(r) {
    if (!window.confirm('Delete this recording for everyone? It can’t be brought back.')) return;
    try { const x = await meetApi.deleteRecording(r.id); toast.success(x.data.message); load(); if (onChanged) onChanged(); } catch (e) { toast.error(err(e, 'Could not delete')); }
  }
  if (data === null) return <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <div key={i} className="h-16 animate-pulse rounded-xl bg-slate-50" />)}</div>;
  if (!Array.isArray(data) || !data.length) return <Empty Icon={Circle} text="No recordings yet. Hosts can record a meeting; recordings appear here and are kept for a short time." />;
  return (
    <ul className="space-y-2 p-4">
      {data.map((r) => (
        <li key={r.id} className="rounded-xl border border-slate-100 p-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-rose-50 text-rose-600"><Video className="h-5 w-5" /></span>
            <span className="min-w-0 flex-1">
              <span className="block text-[0.875rem] font-semibold text-slate-800">{r.meetingTitle || 'Meeting'} · {stamp(r.startedAt)}{r.durationSec ? ` · ${length(r.durationSec)}` : ''}{r.size ? ` · ${mb(r.size)}` : ''}</span>
              <span className="block text-[0.75rem] text-slate-500">
                {r.status === 'AVAILABLE' ? `Recorded by ${r.startedBy || 'the host'}${r.expiresAt ? ` · expires ${new Date(r.expiresAt).toLocaleString()}` : ''}` :
                  r.status === 'FAILED' ? `Failed${r.error ? ` — ${r.error}` : ''}` :
                  r.status === 'PROCESSING' ? 'Being saved to storage — ready in a few minutes' :
                  r.status === 'EXPIRED' ? 'Expired' :
                  r.status === 'DELETED' ? 'Deleted' : 'Recording now…'}
              </span>
            </span>
            {r.url && r.status === 'AVAILABLE' && <button type="button" onClick={() => setPlaying(playing === r.id ? null : r.id)} className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[0.75rem] font-semibold text-white hover:bg-emerald-700"><Play className="h-3.5 w-3.5" />{playing === r.id ? 'Hide' : 'Watch'}</button>}
            {r.url && r.status === 'AVAILABLE' && <a href={meetApi.recordingUrl(r.id, true)} className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[0.75rem] font-semibold text-slate-600 hover:bg-slate-100"><Download className="h-3.5 w-3.5" />Download</a>}
            <button type="button" onClick={() => remove(r)} aria-label="Delete recording" className="rounded-lg p-1.5 text-rose-500 hover:bg-rose-50"><Trash2 className="h-4 w-4" /></button>
          </div>
          {playing === r.id && <video src={meetApi.recordingUrl(r.id)} controls controlsList="nofullscreen" disablePictureInPicture autoPlay preload="metadata" className="mt-3 w-full rounded-lg bg-black" />}
        </li>
      ))}
    </ul>
  );
}

export function MeetingDetail({ code, onClose, onChanged }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [d, setD] = useState(null);
  const [tab, setTab] = useState('overview');
  const [dialog, setDialog] = useState(null);   // 'edit' · 'copy' · 'invite'
  const [menu, setMenu] = useState(false);
  const [files, setFiles] = useState(null);
  const load = useCallback(() => meetApi.details(code).then((r) => setD(r.data.data)).catch((e) => { toast.error(err(e, 'Could not open the meeting')); onClose(); }), [code, onClose]);
  useEffect(() => { load(); setTab('overview'); }, [load]);
  useEffect(() => { meetApi.chat(code).then((r) => setFiles(r.data.data.messages.filter((x) => x.file))).catch(() => setFiles([])); }, [code, tab]);
  if (!d) return <div className="flex flex-1 items-center justify-center"><Loader2 className="h-7 w-7 animate-spin text-emerald-600" /></div>;
  const m = d.meeting;
  const host = m.myRole === 'host' || m.myRole === 'cohost';
  const over = ['ended', 'cancelled'].includes(m.status);
  const may = d.can || {};   // what my role may do (Roles & Permissions)
  const invite = host && !over && may.invite;
  const scheduleAgain = !host && may.create && canReschedule(m);
  const [label, tone] = statusOf(m);
  async function cancel() {
    if (!window.confirm(`Cancel “${m.title}”? Everyone invited is told.`)) return;
    try { const r = await meetApi.cancel(code); toast.success(r.data.message); load(); onChanged(); } catch (e) { toast.error(err(e, 'Could not cancel')); }
  }
  const actions = [
    { key: 'copy', Icon: Copy, label: 'Copy meeting link', run: () => copy(m.link, 'Meeting link') },
    { key: 'cal', Icon: CalendarPlus, label: 'Add to calendar', run: () => calendarFile(m) },
    host && !over && m.kind !== 'instant' && { key: 'edit', Icon: Pencil, label: 'Edit meeting', run: () => setDialog('edit') },
    host && canReschedule(m) && { key: 'resched', Icon: CalendarClock, label: 'Reschedule meeting', run: () => setDialog('resched') },
    // an old meeting that's someone else's: it stays theirs to move, but I can set up my own
    scheduleAgain && { key: 'again', Icon: CalendarClock, label: 'Schedule again', run: () => setDialog('again') },
    may.create && !scheduleAgain && { key: 'dup', Icon: Files, label: 'Duplicate meeting', run: () => setDialog('copy') },
    host && !over && { key: 'cancel', Icon: Trash2, label: 'Cancel meeting', run: cancel, danger: true },
  ].filter(Boolean);
  const counts = { people: d.invitees.length, files: files?.length || 0, recordings: d.recordings?.length || 0 };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-slate-50/40">
      {/* header */}
      <div className="relative z-10 m-3 shrink-0 rounded-2xl border border-emerald-100 bg-gradient-to-r from-white via-white to-emerald-50 p-4 shadow-sm">
        <div className="flex flex-wrap items-start gap-4">
          <button type="button" onClick={onClose} aria-label="Back" className="rounded-lg p-1.5 text-slate-600 hover:bg-slate-100 md:hidden"><X className="h-5 w-5" /></button>
          <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-emerald-600 text-white shadow"><Video className="h-7 w-7" /></span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2"><h2 className="truncate text-[1.375rem] font-bold text-slate-900">{m.title}</h2><span className={`rounded-full px-2.5 py-0.5 text-[0.75rem] font-bold ${tone}`}>{label}</span></div>
            <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.8125rem] text-slate-600">
              <span className="inline-flex items-center gap-1.5"><CalendarDays className="h-4 w-4 text-slate-400" />{m.startsAt ? day(m.startsAt) : 'Any time'}</span>
              <span className="inline-flex items-center gap-1.5"><Clock className="h-4 w-4 text-slate-400" />{range(m)}</span>
              {m.durationMin && <span className="inline-flex items-center gap-1.5"><Timer className="h-4 w-4 text-slate-400" />{m.durationMin} minutes</span>}
            </p>
            <div className="mt-2 flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-full bg-violet-100 text-[0.75rem] font-bold text-violet-700">{initials(m.hostName)}</span>
              <span className="min-w-0 text-[0.8125rem] leading-tight"><b className="text-slate-800">Host: {m.hostName}</b>{m.hostEmail && <span className="block truncate text-slate-500">{m.hostEmail}</span>}</span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="relative">
              <button type="button" onClick={() => setMenu((v) => !v)} aria-label="More actions" aria-expanded={menu} className="flex h-10 w-10 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"><MoreVertical className="h-5 w-5" /></button>
              {menu && (
                <>
                  <span className="fixed inset-0 z-40" onClick={() => setMenu(false)} aria-hidden="true" />
                  <span className="absolute right-0 top-full z-50 mt-2 flex w-56 flex-col rounded-xl border border-slate-200 bg-white p-1 shadow-2xl" role="menu">
                    {actions.map((a) => <button key={a.key} type="button" role="menuitem" onClick={() => { setMenu(false); a.run(); }} className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[0.875rem] font-medium ${a.danger ? 'text-rose-600 hover:bg-rose-50' : 'text-slate-700 hover:bg-slate-100'}`}><a.Icon className="h-4 w-4" />{a.label}</button>)}
                  </span>
                </>
              )}
            </span>
            <button type="button" onClick={() => copy(m.link, 'Meeting link')} className="hidden h-10 items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 text-[0.875rem] font-semibold text-slate-700 hover:bg-slate-50 sm:inline-flex"><Copy className="h-4 w-4" />Copy meeting link</button>
            {host && canReschedule(m) && <button type="button" onClick={() => setDialog('resched')} className="inline-flex h-10 items-center gap-2 rounded-xl border border-blue-200 bg-blue-50 px-4 text-[0.875rem] font-semibold text-blue-700 hover:bg-blue-100"><CalendarClock className="h-4 w-4" />Reschedule</button>}
            {scheduleAgain && <button type="button" onClick={() => setDialog('again')} title="Only the host can move this meeting. This makes a new one with the same people." className="inline-flex h-10 items-center gap-2 rounded-xl border border-blue-200 bg-blue-50 px-4 text-[0.875rem] font-semibold text-blue-700 hover:bg-blue-100"><CalendarClock className="h-4 w-4" />Schedule again</button>}
            {(!over || host) && m.status !== 'cancelled' && (
              <button type="button" onClick={() => navigate(`/meet/${code}`)} className="inline-flex h-10 items-center gap-2 rounded-xl bg-emerald-600 px-4 text-[0.875rem] font-semibold text-white shadow-sm hover:bg-emerald-700"><Video className="h-4 w-4" />{over ? 'Join again' : m.status === 'live' ? 'Join now' : 'Join'}</button>
            )}
          </div>
        </div>
      </div>

      {/* tabs */}
      <nav aria-label="Meeting" className="mx-3 flex shrink-0 gap-1 overflow-x-auto border-b border-slate-200">
        {TABS.map(([k, l, Icon]) => (
          <button key={k} type="button" onClick={() => setTab(k)} aria-current={tab === k ? 'page' : undefined}
            className={`inline-flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2.5 text-[0.875rem] font-semibold ${tab === k ? 'border-emerald-600 text-emerald-700' : 'border-transparent text-slate-500 hover:text-slate-800'}`}>
            <Icon className="h-4 w-4" />{l}{counts[k] !== undefined && <span className="text-slate-400">({counts[k]})</span>}
          </button>
        ))}
      </nav>

      <div className="grid shrink-0 gap-3 p-3 2xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-3">
          {tab === 'overview' && (
            <>
              <div className="grid gap-3 xl:grid-cols-2">
                <Box title="Meeting details" Icon={Info} action={host && !over && m.kind !== 'instant' && <button type="button" onClick={() => setDialog('edit')} className="rounded-lg border border-slate-200 px-3 py-1 text-[0.8125rem] font-semibold text-slate-700 hover:bg-slate-50">Edit</button>}>
                  <div className="space-y-3">
                    <Field Icon={FileText} label="Title">{m.title}</Field>
                    {m.description && <Field Icon={FileText} label="Description"><span className="whitespace-pre-wrap font-normal text-slate-700">{m.description}</span></Field>}
                    <div className="grid grid-cols-3 gap-3">
                      <Field Icon={CalendarDays} label="Date">{m.startsAt ? new Date(m.startsAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'}</Field>
                      <Field Icon={Clock} label="Time">{range(m)}</Field>
                      <Field Icon={Timer} label="Duration">{m.durationMin ? `${m.durationMin} minutes` : '—'}</Field>
                    </div>
                    <Field Icon={Link2} label="Meeting link">
                      <span className="mt-1 flex items-center gap-2"><input readOnly value={m.link} aria-label="Meeting link" className="h-9 min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-[0.8125rem] text-slate-700" /><button type="button" onClick={() => copy(m.link, 'Meeting link')} aria-label="Copy meeting link" className="rounded-lg border border-slate-200 p-2 text-slate-600 hover:bg-slate-50"><Copy className="h-4 w-4" /></button></span>
                    </Field>
                    {(m.projectName || m.ticketNumber || m.repeats || m.audioOnly) && (
                      <div className="flex flex-wrap gap-2">
                        {m.projectName && <span className="inline-flex items-center gap-1.5 rounded-full bg-violet-50 px-3 py-1 text-[0.75rem] font-semibold text-violet-700"><FolderKanban className="h-3.5 w-3.5" />{m.projectName}</span>}
                        {m.ticketNumber && <span className="inline-flex items-center gap-1.5 rounded-full bg-sky-50 px-3 py-1 text-[0.75rem] font-semibold text-sky-700"><Ticket className="h-3.5 w-3.5" />{m.ticketNumber}</span>}
                        {m.repeats && <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-3 py-1 text-[0.75rem] font-semibold text-blue-700"><Repeat className="h-3.5 w-3.5" />{m.repeats}</span>}
                        {m.audioOnly && <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-[0.75rem] font-semibold text-emerald-700"><Phone className="h-3.5 w-3.5" />Audio call</span>}
                      </div>
                    )}
                  </div>
                </Box>
                <section className={`${CARD} grid content-center gap-3 bg-gradient-to-br from-violet-50 via-white to-emerald-50 p-4`} aria-label="What the meeting has">
                  {[[Video, 'HD video meeting', 'Clear video and audio', 'bg-blue-600'], [MonitorUp, 'Screen sharing', 'Present your screen, hand over to others', 'bg-fuchsia-600'], [Users, 'Team collaboration', 'Chat, files, agenda and notes', 'bg-amber-500'], [ShieldCheck, 'Secure & private', 'Waiting room, invited people, your own server', 'bg-emerald-600']].map(([I, t, s, c]) => (
                    <div key={t} className="flex items-center gap-3"><span className={`flex h-10 w-10 items-center justify-center rounded-xl text-white shadow ${c}`}><I className="h-5 w-5" /></span><span><b className="block text-[0.875rem] text-slate-800">{t}</b><span className="text-[0.75rem] text-slate-500">{s}</span></span></div>
                  ))}
                </section>
              </div>
              <div className="grid gap-3 xl:grid-cols-2">
                <Agenda code={code} items={m.agenda || []} canEdit={!!m.canTeam} onSaved={(agenda) => setD((x) => ({ ...x, meeting: { ...x.meeting, agenda } }))} />
                <MeetingNotes code={code} title={m.title} className={`${CARD} h-72 overflow-hidden`} />
              </div>
              <MeetingChat code={code} readOnly={over} className={`${CARD} max-h-[28rem] min-h-[14rem] overflow-hidden`} />
            </>
          )}
          {tab === 'chat' && <MeetingChat code={code} readOnly={over} className={`${CARD} h-[36rem] overflow-hidden`} />}
          {tab === 'people' && <People d={d} invite={invite} code={code} onChanged={load} />}
          {tab === 'files' && (
            <section className={`${CARD} p-4`}>
              {!files ? <Loader2 className="mx-auto h-6 w-6 animate-spin text-slate-400" /> : !files.length ? <Empty Icon={Files} text="No files yet — files shared in the meeting chat show up here." /> : (
                <ul className="divide-y divide-slate-100">
                  {files.map((f) => (
                    <li key={f.id} className="flex items-center gap-3 py-2.5">
                      <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-blue-50 text-blue-600"><FileText className="h-5 w-5" /></span>
                      <span className="min-w-0 flex-1"><span className="block truncate text-[0.875rem] font-semibold text-slate-800">{f.file.name}</span><span className="text-[0.75rem] text-slate-500">{f.name} · {stamp(f.at)}{f.file.size ? ` · ${mb(f.file.size)}` : ''}</span></span>
                      <a href={meetApi.chatFileUrl(code, f.id, null, true)} className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[0.8125rem] font-semibold text-emerald-700 hover:bg-emerald-50"><Download className="h-4 w-4" />Download</a>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {tab === 'notes' && <MeetingNotes code={code} title={m.title} className={`${CARD} h-[32rem] overflow-hidden`} />}
          {tab === 'recordings' && <section className={`${CARD} p-4`}>{may.watch === false ? <Empty Icon={Circle} text="Your role can’t watch recordings — ask your administrator." /> : <Recordings list={d.recordings || []} canDelete={!!may.deleteRecordings} onChanged={load} />}</section>}
          {tab === 'settings' && <MeetingSettings m={m} host={host} over={over} code={code} onSaved={() => { load(); onChanged(); }} />}
        </div>

        {/* right column */}
        <aside className="space-y-3">
          <RsvpBar d={d} me={user?.id} onDone={load} />
          <Box title={`Participants (${d.invitees.length})`} Icon={Users} action={invite && <button type="button" onClick={() => setDialog('invite')} className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 px-2.5 py-1 text-[0.8125rem] font-semibold text-emerald-700 hover:bg-emerald-50"><UserPlus className="h-4 w-4" />Invite</button>}>
            <ul className="space-y-2">
              {d.invitees.slice(0, 8).map((i) => (
                <li key={i.id} className="flex items-center gap-2.5">
                  <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[0.75rem] font-bold ${i.role === 'host' ? 'bg-violet-100 text-violet-700' : i.guest ? 'bg-amber-100 text-amber-700' : 'bg-emerald-100 text-emerald-700'}`}>{initials(i.name)}</span>
                  <span className="min-w-0 flex-1"><span className="block truncate text-[0.875rem] font-semibold text-slate-800">{i.name}</span><span className="block truncate text-[0.75rem] text-slate-500">{i.role === 'host' ? 'Host' : i.role === 'cohost' ? 'Co-host' : i.guest ? 'Guest' : i.email}</span></span>
                  {i.role !== 'host' && <ResponsePill r={i.response} />}
                  {d.attendance.some((a) => a.identity === i.userId) && <span className="h-2 w-2 rounded-full bg-emerald-500" title="Joined" />}
                </li>
              ))}
              {d.invitees.length > 8 && <li><button type="button" onClick={() => setTab('people')} className="text-[0.8125rem] font-semibold text-emerald-700 hover:underline">All {d.invitees.length} participants →</button></li>}
            </ul>
          </Box>
          <Box title="Meeting actions" Icon={ListChecks}>
            <div className="space-y-1.5">
              {actions.map((a) => <button key={a.key} type="button" onClick={a.run} className={`flex w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left text-[0.875rem] font-semibold ${a.danger ? 'border-rose-200 bg-rose-50 text-rose-600 hover:bg-rose-100' : 'border-slate-200 text-slate-700 hover:bg-slate-50'}`}><a.Icon className="h-4 w-4" />{a.label}</button>)}
            </div>
          </Box>
          <Box title="Meeting information" Icon={Info}>
            <dl className="space-y-2 text-[0.8125rem]">
              {[['Meeting ID', m.code], ['Created', stamp(m.createdAt)], ['Last updated', stamp(m.updatedAt)], ['Created by', m.hostName]].map(([k, v]) => <div key={k} className="flex justify-between gap-3"><dt className="text-slate-500">{k}</dt><dd className="truncate font-medium text-slate-800">{v}</dd></div>)}
              <div className="flex justify-between gap-3"><dt className="text-slate-500">Status</dt><dd><span className={`rounded-full px-2 py-0.5 text-[0.75rem] font-bold ${tone}`}>{label}</span></dd></div>
            </dl>
          </Box>
        </aside>
      </div>

      {dialog === 'edit' && <ScheduleDialog meeting={m} onClose={() => setDialog(null)} onDone={() => { setDialog(null); load(); onChanged(); }} />}
      {dialog === 'resched' && <ScheduleDialog meeting={m} reschedule onClose={() => setDialog(null)} onDone={() => { setDialog(null); load(); onChanged(); }} />}
      {dialog === 'again' && <ScheduleDialog copyOf={m} again meId={user?.id} onClose={() => setDialog(null)} onDone={(x) => { setDialog(null); onChanged(); if (x?.code) toast.success('New meeting scheduled'); }} />}
      {dialog === 'copy' && <ScheduleDialog copyOf={m} onClose={() => setDialog(null)} onDone={(x) => { setDialog(null); onChanged(); if (x?.code) toast.success('Meeting duplicated'); }} />}
      {dialog === 'invite' && <InviteDialog code={code} onClose={() => setDialog(null)} onDone={load} />}
    </div>
  );
}

// ── agenda: a checklist the team adds to and ticks off ──
function Agenda({ code, items, canEdit, onSaved }) {
  const [list, setList] = useState(items);
  const [text, setText] = useState('');
  const timer = useRef(null);
  useEffect(() => { setList(items); }, [items]);
  const save = (next) => {
    setList(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => meetApi.saveAgenda(code, next).then((r) => onSaved(r.data.data.agenda)).catch((e) => toast.error(err(e, 'Could not save the agenda'))), 400);
  };
  const add = (e) => { e.preventDefault(); if (!text.trim()) return; save([...list, { text: text.trim(), done: false }]); setText(''); };
  return (
    <Box title="Meeting agenda" Icon={ListChecks} className="flex flex-col">
      {!list.length && <p className="pb-2 text-[0.8125rem] text-slate-500">{canEdit ? 'Add what the meeting should cover.' : 'No agenda yet.'}</p>}
      <ul className="space-y-1">
        {list.map((it, i) => (
          <li key={i} className="group flex items-center gap-2.5 rounded-lg px-1 py-1 hover:bg-slate-50">
            <button type="button" disabled={!canEdit} onClick={() => save(list.map((x, j) => (j === i ? { ...x, done: !x.done } : x)))} aria-label={it.done ? `Mark “${it.text}” not done` : `Mark “${it.text}” done`}
              className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${it.done ? 'border-emerald-600 bg-emerald-600 text-white' : 'border-slate-300 text-transparent hover:border-emerald-500'}`}><Check className="h-3.5 w-3.5" /></button>
            <span className={`min-w-0 flex-1 text-[0.875rem] ${it.done ? 'text-slate-400 line-through' : 'text-slate-800'}`}>{it.text}</span>
            {canEdit && <button type="button" onClick={() => save(list.filter((_, j) => j !== i))} aria-label={`Remove “${it.text}”`} className="rounded p-1 text-slate-300 opacity-0 hover:text-rose-500 group-hover:opacity-100"><X className="h-4 w-4" /></button>}
          </li>
        ))}
      </ul>
      {canEdit && (
        <form onSubmit={add} className="mt-2 flex items-center gap-2">
          <Plus className="h-4 w-4 text-slate-400" />
          <input value={text} onChange={(e) => setText(e.target.value)} maxLength={300} placeholder="Add an agenda item…" aria-label="Add an agenda item" className="h-9 min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-[0.875rem] focus:border-emerald-500 focus:bg-white focus:outline-none" />
        </form>
      )}
    </Box>
  );
}

// ── participants tab: everyone invited (+ personal links for the host) and who joined ──
function People({ d, invite, code, onChanged }) {
  const [inviting, setInviting] = useState(false);
  return (
    <div className="space-y-3">
      <Box title={`Invited (${d.invitees.length})`} Icon={Users} action={invite && <button type="button" onClick={() => setInviting(true)} className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 px-2.5 py-1 text-[0.8125rem] font-semibold text-emerald-700 hover:bg-emerald-50"><UserPlus className="h-4 w-4" />Invite</button>}>
        <ul className="divide-y divide-slate-100">
          {d.invitees.map((i) => (
            <li key={i.id} className="flex flex-wrap items-center gap-3 py-2">
              <span className="flex h-9 w-9 items-center justify-center rounded-full bg-emerald-100 text-[0.75rem] font-bold text-emerald-700">{initials(i.name)}</span>
              <span className="min-w-0 flex-1"><span className="block truncate text-[0.875rem] font-semibold text-slate-800">{i.name}{i.role !== 'attendee' ? ` · ${i.role === 'cohost' ? 'co-host' : i.role}` : ''}{i.guest ? ' · guest' : ''}</span><span className="block truncate text-[0.75rem] text-slate-500">{i.email}</span></span>
              {i.role !== 'host' && <ResponsePill r={i.response} />}
              {i.link && <button type="button" onClick={() => copy(i.link, 'Their link')} className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[0.75rem] font-semibold text-emerald-700 hover:bg-emerald-50"><Copy className="h-3.5 w-3.5" />Their link</button>}
            </li>
          ))}
        </ul>
      </Box>
      <Box title={`Attended (${d.attendance.length})`} Icon={Check}>
        {!d.attendance.length ? <p className="text-[0.8125rem] text-slate-500">Nobody has joined yet.</p> : (
          <ul className="space-y-1.5 text-[0.875rem] text-slate-700">{d.attendance.map((a) => <li key={a.identity} className="flex justify-between gap-3"><span className="truncate font-medium">{a.name || a.identity}</span><span className="shrink-0 text-slate-500">{hm(a.joinedAt)}{a.leftAt ? ` – ${hm(a.leftAt)}` : ''}</span></li>)}</ul>
        )}
      </Box>
      {inviting && <InviteDialog code={code} onClose={() => setInviting(false)} onDone={onChanged} />}
    </div>
  );
}

// ── settings tab (host changes them; everyone sees them) ──
function MeetingSettings({ m, host, over, code, onSaved }) {
  const can = host && !over;
  const [busy, setBusy] = useState('');
  async function flip(k, v) {
    setBusy(k);
    try { await meetApi.update(code, { [k]: v }); toast.success('Saved'); onSaved(); } catch (e) { toast.error(err(e, 'Could not save')); } finally { setBusy(''); }
  }
  const rows = [
    ['allowGuests', 'Outside guests can use the link', 'People who aren’t invited can ask to join (or use the guest link).', m.allowGuests],
    ['waitingRoom', 'Waiting room', 'A host lets people in who aren’t invited.', m.waitingRoom],
    ['audioOnly', 'Audio call', 'Cameras start off — a voice-first meeting.', m.audioOnly],
  ];
  return (
    <Box title="Meeting settings" Icon={Settings}>
      <ul className="divide-y divide-slate-100">
        {rows.map(([k, t, s, v]) => (
          <li key={k} className="flex items-center gap-4 py-3">
            <span className="min-w-0 flex-1"><b className="block text-[0.875rem] text-slate-800">{t}</b><span className="text-[0.8125rem] text-slate-500">{s}</span></span>
            <button type="button" role="switch" aria-checked={!!v} aria-label={t} disabled={!can || !!busy} onClick={() => flip(k, !v)}
              className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition disabled:opacity-50 ${v ? 'bg-emerald-600' : 'bg-slate-300'}`}>
              {busy === k ? <Loader2 className="mx-auto h-4 w-4 animate-spin text-white" /> : <span className={`inline-block h-5 w-5 rounded-full bg-white shadow transition ${v ? 'translate-x-6' : 'translate-x-1'}`} />}
            </button>
          </li>
        ))}
        <li className="flex items-center gap-3 py-3 text-[0.8125rem] text-slate-600"><RefreshCw className="h-4 w-4 text-slate-400" />{m.repeats || 'Doesn’t repeat'} · reminder {m.remindMin ? `${m.remindMin} min before` : 'off'}</li>
      </ul>
      {!can && <p className="mt-2 text-[0.75rem] text-slate-500">{over ? 'This meeting is over.' : 'Only the host changes these.'}</p>}
    </Box>
  );
}

// ── invite by email: each gets a personal link ──
function InviteDialog({ code, onClose, onDone }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const list = useMemo(() => parseGuests(text), [text]);
  async function send() {
    setBusy(true);
    try { await meetApi.update(code, { guests: list }); toast.success(`Invitation sent to ${list.length} email${list.length === 1 ? '' : 's'}`); onDone(); onClose(); } catch (e) { toast.error(err(e, 'Could not send')); } finally { setBusy(false); }
  }
  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-label="Invite by email">
      <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl">
        <div className="mb-3 flex items-center gap-2"><Mail className="h-5 w-5 text-emerald-600" /><h3 className="flex-1 text-[1.0625rem] font-bold text-slate-900">Invite by email</h3><button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"><X className="h-4 w-4" /></button></div>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} autoFocus placeholder={'client@company.com\nPriya <priya@example.com>'} aria-label="Emails to invite" className="w-full rounded-xl border border-slate-300 p-3 text-[0.875rem] focus:border-emerald-500 focus:outline-none" />
        <p className="mt-1 text-[0.75rem] text-slate-500">One per line or separated by commas. Each person gets an email with a personal link.</p>
        <div className="mt-4 flex justify-end gap-2"><button type="button" onClick={onClose} className="h-10 rounded-xl border border-slate-200 px-4 text-[0.875rem] font-semibold text-slate-700 hover:bg-slate-50">Cancel</button><button type="button" onClick={send} disabled={busy || !list.length} className="h-10 rounded-xl bg-emerald-600 px-4 text-[0.875rem] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">{busy ? 'Sending…' : `Send ${list.length || ''}`}</button></div>
      </div>
    </div>
  );
}
function parseGuests(text) {
  return String(text || '').split(/[\n,;]+/).map((l) => l.trim()).filter(Boolean).map((l) => { const m = /^(.*?)\s*<([^>]+)>$/.exec(l); return m ? { name: m[1].trim(), email: m[2].trim() } : { name: '', email: l }; });
}

// Who is coming: everyone sees the counts; someone invited answers here too
const RESPONSES = {
  yes: ['Accepted', 'bg-emerald-50 text-emerald-700'], maybe: ['Maybe', 'bg-amber-50 text-amber-700'],
  no: ['Declined', 'bg-rose-50 text-rose-700'], none: ['No reply', 'bg-slate-100 text-slate-500'],
};
function ResponsePill({ r }) {
  const [label, tone] = RESPONSES[r] || RESPONSES.none;
  return <span className={`shrink-0 rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold ${tone}`}>{label}</span>;
}
function RsvpBar({ d, me, onDone }) {
  const [busy, setBusy] = useState('');
  const others = d.invitees.filter((i) => i.role !== 'host');
  if (!others.length) return null;
  const count = (k) => others.filter((i) => (i.response || 'none') === k).length;
  const mine = d.invitees.find((i) => i.userId && i.userId === me && i.role !== 'host');
  const over = ['ended', 'cancelled'].includes(d.meeting?.status);
  async function answer(r) {
    setBusy(r);
    try { const x = await meetApi.respond(d.meeting.code, r); toast.success(x.data.message); onDone?.(); } catch (e) { toast.error(err(e, 'Could not send your answer')); } finally { setBusy(''); }
  }
  return (
    <div className="mb-3 rounded-xl border border-slate-200 bg-white p-3">
      <p className="text-[0.8125rem] font-semibold text-slate-700" aria-label="Responses">{count('yes')} accepted · {count('maybe')} maybe · {count('no')} declined · {count('none')} no reply</p>
      {mine && !over && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[0.8125rem] text-slate-500">Will you attend?</span>
          {[['yes', 'Accept'], ['maybe', 'Maybe'], ['no', 'Decline']].map(([k, l]) => (
            <button key={k} type="button" onClick={() => answer(k)} disabled={!!busy} aria-pressed={mine.response === k}
              className={`inline-flex h-8 items-center gap-1 rounded-lg border px-3 text-[0.8125rem] font-semibold disabled:opacity-60 ${mine.response === k ? `border-transparent ${RESPONSES[k][1]}` : 'border-slate-200 text-slate-700 hover:bg-slate-50'}`}>{busy === k && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{l}</button>
          ))}
        </div>
      )}
    </div>
  );
}

export { ScheduleDialog };
