// ─────────────────────────────────────────────────────────────
// src/chat/ChatViews.jsx  —  Sellspark Connect: the views beside the chats
// ─────────────────────────────────────────────────────────────
//   CallsView      my 1:1 call history — call back (voice / video)
//   ContactsView   everyone I can message — chat, call, video
//   FilesView      every file in my chats — search, type, sent by me
//   ConvFiles / ConvLinks / ConvMeetings   the tabs of one chat
//   RightPanel     start a meeting, quick actions, upcoming meetings
//   FeatureCards   the four cards shown when no chat is open
//   StorageMeter   my files' space against the quota
// ─────────────────────────────────────────────────────────────

import { openViewer } from '../components/files/FloatingViewer';
import { canOpenOnPc, openOnPc } from '../utils/openOnPc';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import {
  ArrowRight, Bell, CalendarDays, CalendarPlus, Cloud, DoorOpen, Download, Eye, File, FileArchive, FileAudio, FileImage, FileSpreadsheet, FileText, FileVideo,
  FolderOpen, Hash, Link2, Loader2, MessageSquare, MessageSquarePlus, MonitorUp, Phone, PhoneIncoming, PhoneMissed, PhoneOutgoing, Search,
  Info, Upload, UserPlus, Users, Video, X, Zap, Laptop } from 'lucide-react';
import { chatApi, meetApi } from '../api/endpoints';
import { ScheduleDialog } from '../meet/MeetingsPanel';
import JoinLinkDialog from '../meet/JoinLinkDialog';
import { CallDetails } from './CallPeople';
import { startCall } from './calls';
import { statusText } from './presence';
import { Avatar, IST, KindTag, err, istDay, size, timeShort } from './chatShared';
import { PeoplePicker } from './pickers';
import { onChat } from './chatSocket';

export const CARD = 'rounded-2xl border border-slate-200/80 bg-white shadow-card';

// ═══════════════════════════════════════════════════════════
// ACTIVITY — Sellspark Connect's notifications: who is waiting to join my
// meetings (let in / turn away), meeting ring-ins (Join while it's on),
// missed calls (open the chat). Unread count for the tab badge.
// ═══════════════════════════════════════════════════════════
const ACTIVITY_EVENTS = ['meet:ring', 'meet:knock', 'meet:knock:done'];
export function useActivityUnread() {
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    const load = () => chatApi.activity().then((r) => live && setN(r.data.data.unread)).catch(() => {});
    load();
    const t = setInterval(load, 30000);
    const offs = [...ACTIVITY_EVENTS.map((e) => onChat(e, () => setTimeout(load, 800))), onChat('message:new', (m) => { if (m.kind === 'call') setTimeout(load, 800); })];
    window.addEventListener('chat-activity-read', load);
    return () => { live = false; clearInterval(t); offs.forEach((o) => o()); window.removeEventListener('chat-activity-read', load); };
  }, []);
  return n;
}

const ACT = {
  meeting: [Video, 'bg-emerald-50 text-emerald-600'],
  knock: [DoorOpen, 'bg-amber-50 text-amber-600'],
  call: [PhoneMissed, 'bg-rose-50 text-rose-600'],
  chat: [Bell, 'bg-blue-50 text-blue-600'],
};
export function ActivityView({ onOpenChat }) {
  const navigate = useNavigate();
  const [d, setD] = useState(null);
  const load = useCallback(() => chatApi.activity().then((r) => setD(r.data.data)).catch(() => setD({ items: [], waiting: [], unread: 0 })), []);
  useEffect(() => {
    load();
    const t = setInterval(load, 10000);
    const offs = [...ACTIVITY_EVENTS.map((e) => onChat(e, () => setTimeout(load, 800))), onChat('message:new', (m) => { if (m.kind === 'call') setTimeout(load, 800); })];
    return () => { clearInterval(t); offs.forEach((o) => o()); };
  }, [load]);
  // seen → read (the tab badge drops)
  useEffect(() => {
    if (!d?.items?.some((i) => !i.read)) return undefined;
    const t = setTimeout(() => chatApi.activityRead().then(() => { window.dispatchEvent(new Event('chat-activity-read')); setTimeout(() => setD((x) => (x ? { ...x, items: x.items.map((i) => ({ ...i, read: true })) } : x)), 4000); }).catch(() => {}), 1500);
    return () => clearTimeout(t);
  }, [d]);
  async function decide(k, admit) {
    try { await meetApi.decide(k.code, k.id, admit); toast.success(admit ? `${k.name} can come in` : `${k.name} was turned away`); load(); window.dispatchEvent(new Event('chat-activity-read')); }
    catch (e) { toast.error(err(e, 'Could not')); load(); }
  }
  const on = (i) => ['live', 'scheduled'].includes(i.meetingStatus);
  return (
    <section className={`${CARD} flex min-h-0 flex-1 flex-col overflow-hidden`} aria-label="Activity">
      <div className="flex items-center gap-3 border-b border-slate-100 px-5 py-4">
        <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-blue-50 text-blue-600"><Bell className="h-5 w-5" /></span>
        <div className="min-w-0 flex-1"><h2 className="text-[1.25rem] font-bold text-slate-900">Activity</h2><p className="text-[0.8125rem] text-slate-500">Requests to join, meeting calls and missed calls — last 14 days</p></div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {!d ? [0, 1, 2].map((i) => <div key={i} className="mb-2 h-16 animate-pulse rounded-xl bg-slate-50" />) : (
          <>
            {d.waiting.length > 0 && (
              <div className="mb-4 rounded-2xl border border-amber-200 bg-amber-50/60 p-3" role="region" aria-label="Waiting to join">
                <p className="mb-2 px-1 text-[0.75rem] font-bold uppercase tracking-wider text-amber-700">Waiting to join your meetings</p>
                {d.waiting.map((k) => (
                  <div key={k.id} className="flex flex-wrap items-center gap-3 rounded-xl bg-white px-3 py-2.5 shadow-sm">
                    <span className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-700"><span className="absolute inset-0 animate-ping rounded-full bg-amber-300/40" /><DoorOpen className="h-5 w-5" /></span>
                    <span className="min-w-0 flex-1"><span className="block truncate text-[0.9375rem] font-semibold text-slate-900">{k.name} wants to join</span><span className="block truncate text-[0.8125rem] text-slate-500">{k.title}{k.email ? ` · ${k.email}` : ''} · {timeShort(k.at)}</span></span>
                    <button type="button" onClick={() => decide(k, false)} className="rounded-lg border border-slate-200 px-3 py-1.5 text-[0.8125rem] font-semibold text-slate-700 hover:bg-slate-50">Turn away</button>
                    <button type="button" onClick={() => decide(k, true)} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-[0.8125rem] font-semibold text-white hover:bg-emerald-700">Let in</button>
                  </div>
                ))}
              </div>
            )}
            {!d.items.length && !d.waiting.length && (
              <div className="flex flex-col items-center gap-2 px-6 py-16 text-center text-[0.9375rem] text-slate-500"><Bell className="h-10 w-10 text-slate-300" />Nothing here yet — requests to join, meeting calls and missed calls show up here.</div>
            )}
            <ul className="space-y-1">
              {d.items.map((i) => {
                const [Icon, tone] = ACT[i.kind] || ACT.chat;
                return (
                  <li key={i.id} className={`flex flex-wrap items-center gap-3 rounded-xl px-3 py-2.5 ${i.read ? 'hover:bg-slate-50' : 'bg-blue-50/60'}`}>
                    <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${tone}`}><Icon className="h-5 w-5" /></span>
                    <span className="min-w-0 flex-1">
                      <span className={`block truncate text-[0.9375rem] ${i.read ? 'font-medium text-slate-800' : 'font-bold text-slate-900'}`}>{i.title}</span>
                      <span className="block truncate text-[0.8125rem] text-slate-500">{[i.message, timeShort(i.at)].filter(Boolean).join(' · ')}</span>
                    </span>
                    {!i.read && <span className="h-2.5 w-2.5 rounded-full bg-blue-600" aria-label="New" />}
                    {i.code && on(i) && <button type="button" onClick={() => navigate(`/meet/${i.code}`)} className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-[0.8125rem] font-semibold text-white hover:bg-emerald-700"><Video className="h-4 w-4" />{i.kind === 'knock' ? 'Open meeting' : 'Join'}</button>}
                    {i.code && !on(i) && i.meetingStatus && <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[0.75rem] font-semibold text-slate-500">{i.meetingStatus === 'cancelled' ? 'Cancelled' : 'Ended'}</span>}
                    {i.conversationId && <button type="button" onClick={() => onOpenChat(i.conversationId)} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-[0.8125rem] font-semibold text-slate-700 hover:bg-slate-50"><MessageSquare className="h-4 w-4" />Open chat</button>}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </section>
  );
}
// India time (IST), like the rest of chat
const day = (d) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: istDay(d).slice(0, 4) === istDay(Date.now()).slice(0, 4) ? undefined : 'numeric', timeZone: IST });
const hm = (d) => new Date(d).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: IST });
const isToday = (d) => istDay(d) === istDay(Date.now());
const isTomorrow = (d) => istDay(d) === istDay(Date.now() + 86400000);
export function meetingWhen(startsAt, durationMin) {
  if (!startsAt) return 'Now';
  const end = new Date(new Date(startsAt).getTime() + (durationMin || 30) * 60000);
  const d = isToday(startsAt) ? 'Today' : isTomorrow(startsAt) ? 'Tomorrow' : new Date(startsAt).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: IST });
  return `${d}, ${hm(startsAt)} – ${hm(end)}`;
}
export const joinable = (m) => m.status === 'live' || (m.status === 'scheduled' && (!m.startsAt || new Date(m.startsAt).getTime() - Date.now() < 15 * 60000));
const mins = (s) => (s == null ? '' : s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
export const isImage = (t) => /^image\/(png|jpe?g|gif|webp)$/i.test(t || '');
const INLINE = /^(image\/(png|jpe?g|gif|webp)|application\/pdf|audio\/|video\/(mp4|webm)|text\/plain)/i;

// ── a call from anywhere: open (or start) the 1:1 chat, then ring ──
export async function callPerson(person, video) {
  try {
    const r = await chatApi.direct(person.id);
    const c = (await chatApi.conversation(r.data.data.id)).data.data;
    startCall(c, video);
  } catch (e) { toast.error(err(e, 'Could not call')); }
}

// ── file type → icon + colour ──
export function fileLook(name, type) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  if (/pdf/.test(type) || ext === 'pdf') return { Icon: FileText, cls: 'bg-rose-50 text-rose-600', label: 'PDF' };
  if (/^image\//.test(type)) return { Icon: FileImage, cls: 'bg-sky-50 text-sky-600', label: 'Image' };
  if (/^video\//.test(type)) return { Icon: FileVideo, cls: 'bg-violet-50 text-violet-600', label: 'Video' };
  if (/^audio\//.test(type)) return { Icon: FileAudio, cls: 'bg-orange-50 text-orange-600', label: 'Audio' };
  if (/sheet|excel|csv/.test(type) || ['xls', 'xlsx', 'csv'].includes(ext)) return { Icon: FileSpreadsheet, cls: 'bg-emerald-50 text-emerald-600', label: 'Sheet' };
  if (/zip|rar|7z|tar|gzip/.test(type) || ['zip', 'rar', '7z', 'gz', 'tar'].includes(ext)) return { Icon: FileArchive, cls: 'bg-amber-50 text-amber-600', label: 'Archive' };
  if (/word|document|text/.test(type) || ['doc', 'docx', 'txt', 'rtf', 'odt'].includes(ext)) return { Icon: FileText, cls: 'bg-blue-50 text-blue-600', label: 'Document' };
  return { Icon: File, cls: 'bg-slate-100 text-slate-500', label: ext ? ext.toUpperCase() : 'File' };
}

// One file: icon or thumbnail, name, size, open (eye) and download
export function FileCard({ f, onImage, sub, className = '' }) {
  const look = fileLook(f.name, f.type);
  const img = isImage(f.type);
  // pictures: the viewer here · PDF, video, text: in a floating window over the page ·
  // anything else (Word / Excel / PowerPoint too — the Office viewer is in Sellspark HRMS): download
  const [big, setBig] = useState(false);   // its own picture viewer when the page has none (Files across chats)
  const view = () => (img ? (onImage ? onImage(f) : setBig(true))
    : INLINE.test(f.type) ? openViewer({ title: f.name, src: chatApi.fileUrl(f.id) })
        : window.open(chatApi.fileUrl(f.id, true), '_blank', 'noopener'));
  return (
    <div className={`flex items-center gap-3 rounded-xl border border-slate-200 bg-white p-2.5 ${className}`}>
      {img ? (
        <button type="button" onClick={view} className="h-12 w-16 shrink-0 overflow-hidden rounded-lg bg-slate-100" aria-label={`Open ${f.name}`}><img src={chatApi.fileUrl(f.id)} alt="" loading="lazy" className="h-full w-full object-cover" /></button>
      ) : <span className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-xl ${look.cls}`}><look.Icon className="h-6 w-6" /></span>}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[0.875rem] font-semibold text-slate-800" title={f.name}>{f.name}</span>
        <span className="block truncate text-[0.75rem] text-slate-500">{sub || size(f.size)}</span>
      </span>
      <button type="button" onClick={view} aria-label={`View ${f.name}`} title="View" className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-800"><Eye className="h-4 w-4" /></button>
      {canOpenOnPc() && <button type="button" onClick={() => openOnPc(chatApi.fileUrl(f.id, true), f.name)} aria-label={`Open ${f.name} on this PC`} title="Open on this PC" className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-800"><Laptop className="h-4 w-4" /></button>}
      <a href={chatApi.fileUrl(f.id, true)} aria-label={`Download ${f.name}`} title="Download" className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-800"><Download className="h-4 w-4" /></a>
      {big && (
        <div className="fixed inset-0 z-[95] flex items-center justify-center bg-black/80 p-6" role="dialog" aria-modal="true" aria-label="Picture" onClick={() => setBig(false)}>
          <img src={chatApi.fileUrl(f.id)} alt={f.name} className="max-h-full max-w-full rounded-lg shadow-2xl" />
          <a href={chatApi.fileUrl(f.id, true)} onClick={(e) => e.stopPropagation()} className="absolute right-6 top-6 inline-flex items-center gap-2 rounded-lg bg-white/90 px-3 py-2 text-[0.875rem] font-semibold text-slate-800"><Download className="h-4 w-4" />Download</a>
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════
// STORAGE
// ═══════════════════════════════════════════════════════════
const gb = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${(b / 1048576).toFixed(b < 10485760 ? 1 : 0)} MB`);
export function useStorage(tick) {
  const [s, setS] = useState(null);
  const [own, setOwn] = useState(0);
  // refreshed after you send files (the composer fires "baatcheet:storage")
  useEffect(() => { const up = () => setOwn((n) => n + 1); window.addEventListener('baatcheet:storage', up); return () => window.removeEventListener('baatcheet:storage', up); }, []);
  useEffect(() => { chatApi.storage().then((r) => setS(r.data.data)).catch(() => setS(null)); }, [tick, own]);
  return s;
}
export function StorageMeter({ dark = false, tick = 0, className = '' }) {
  const s = useStorage(tick);
  if (!s) return null;
  const pct = Math.min(100, (s.used / s.quota) * 100);
  const bar = pct > 90 ? 'bg-rose-500' : pct > 75 ? 'bg-amber-400' : dark ? 'bg-sky-400' : 'bg-blue-600';
  return (
    <div className={`rounded-xl p-3 ${dark ? 'bg-white/10 text-white' : 'bg-slate-50 text-slate-700'} ${className}`} title={`${s.files} file${s.files === 1 ? '' : 's'} you sent`}>
      <p className="flex items-center gap-2 text-[0.8125rem] font-semibold"><Cloud className={`h-4 w-4 ${dark ? 'text-sky-300' : 'text-blue-600'}`} />Storage</p>
      <div className={`mt-2 h-1.5 overflow-hidden rounded-full ${dark ? 'bg-white/20' : 'bg-slate-200'}`} role="progressbar" aria-label="Storage used" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}><div className={`h-full rounded-full ${bar}`} style={{ width: `${Math.max(2, pct)}%` }} /></div>
      <p className={`mt-1.5 text-[0.75rem] ${dark ? 'text-white/70' : 'text-slate-500'}`}>{gb(s.used)} / {gb(s.quota)}</p>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════
// TABS OF ONE CHAT: Files · Meetings · Links
// ═══════════════════════════════════════════════════════════
const TYPES = [['', 'All'], ['docs', 'Documents'], ['images', 'Images'], ['video', 'Videos'], ['voice', 'Voice notes']];

function useFiles(load, deps) {
  const [list, setList] = useState(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let on = true;
    setList(null);
    load(0).then((r) => { if (on) { setList(r.data.data.files); setMore(r.data.data.more); } }).catch(() => on && setList([]));
    return () => { on = false; };
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  const next = async () => {
    setBusy(true);
    try { const r = await load(list.length); setList((l) => [...l, ...r.data.data.files]); setMore(r.data.data.more); } catch { /* keep */ } finally { setBusy(false); }
  };
  return { list, more, busy, next };
}

export function ConvFiles({ conv, onImage }) {
  const [type, setType] = useState('');
  const { list, more, busy, next } = useFiles((offset) => chatApi.chatFiles(conv.id, { type, offset }), [conv.id, type]);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50/60 p-4 sm:p-6">
      <Chips value={type} onChange={setType} options={TYPES} />
      {!list ? <Spinner /> : !list.length ? <Empty Icon={FolderOpen} text="No files shared here yet." /> : (
        <div className="mt-4 grid gap-2 lg:grid-cols-2">
          {list.map((f) => <FileCard key={f.id} f={f} onImage={onImage} sub={`${size(f.size)} · ${f.mine ? 'You' : f.sender?.name || ''} · ${day(f.at)}`} />)}
        </div>
      )}
      {more && <MoreButton busy={busy} onClick={next} />}
    </div>
  );
}

export function ConvLinks({ conv }) {
  const [list, setList] = useState(null);
  useEffect(() => { chatApi.chatLinks(conv.id).then((r) => setList(r.data.data)).catch(() => setList([])); }, [conv.id]);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50/60 p-4 sm:p-6">
      {!list ? <Spinner /> : !list.length ? <Empty Icon={Link2} text="No links shared here yet." /> : (
        <ul className="space-y-2">
          {list.map((l, i) => (
            <li key={`${l.messageId}-${i}`}>
              <a href={l.url} target="_blank" rel="noopener noreferrer" className="flex items-start gap-3 rounded-xl border border-slate-200 bg-white p-3 hover:border-blue-300 hover:bg-blue-50/40">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-600"><Link2 className="h-5 w-5" /></span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[0.875rem] font-semibold text-slate-800">{l.host}</span>
                  <span className="block truncate text-[0.8125rem] text-blue-700">{l.url}</span>
                  <span className="block truncate text-[0.75rem] text-slate-500">{l.sender?.name || ''} · {day(l.at)}</span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ConvMeetings({ conv, staff, onOpenMeeting }) {
  const navigate = useNavigate();
  const [list, setList] = useState(null);
  const [scheduling, setScheduling] = useState(false);
  const load = useCallback(() => meetApi.forItem({ conversationId: conv.id }).then((r) => setList(r.data.data)).catch(() => setList([])), [conv.id]);
  useEffect(() => { load(); }, [load]);
  const upcoming = (list || []).filter((m) => ['scheduled', 'live'].includes(m.status) && (!m.startsAt || new Date(m.startsAt).getTime() + m.durationMin * 60000 > Date.now()));
  const past = (list || []).filter((m) => !upcoming.includes(m));
  const Row = ({ m }) => (
    <li className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white p-3">
      <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${m.status === 'live' ? 'bg-blue-600 text-white' : 'bg-violet-50 text-violet-600'}`}><CalendarDays className="h-5 w-5" /></span>
      <button type="button" onClick={() => onOpenMeeting(m.code)} className="min-w-0 flex-1 text-left">
        <span className="block truncate text-[0.9375rem] font-semibold text-slate-800">{m.title}</span>
        <span className="block text-[0.8125rem] text-slate-500">{m.status === 'live' ? 'In progress' : m.status === 'ended' ? `Ended · ${day(m.startedAt || m.startsAt || Date.now())}` : meetingWhen(m.startsAt, m.durationMin)} · {m.hostName}</span>
      </button>
      {joinable(m) && <button type="button" onClick={() => navigate(`/meet/${m.code}`)} className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-[0.8125rem] font-semibold text-white hover:bg-blue-700"><Video className="h-4 w-4" />Join</button>}
    </li>
  );
  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50/60 p-4 sm:p-6">
      {staff && <button type="button" onClick={() => setScheduling(true)} className="mb-4 inline-flex items-center gap-2 rounded-xl border border-blue-200 bg-white px-3.5 py-2 text-[0.875rem] font-semibold text-blue-700 hover:bg-blue-50"><CalendarPlus className="h-4 w-4" />Schedule a meeting with this {conv.kind === 'direct' ? 'person' : conv.kind}</button>}
      {!list ? <Spinner /> : !list.length ? <Empty Icon={CalendarDays} text="No meetings in this chat yet." /> : (
        <>
          {upcoming.length > 0 && <><h4 className="mb-2 text-[0.75rem] font-bold uppercase tracking-wider text-slate-400">Upcoming</h4><ul className="mb-5 space-y-2">{upcoming.map((m) => <Row key={m.id} m={m} />)}</ul></>}
          {past.length > 0 && <><h4 className="mb-2 text-[0.75rem] font-bold uppercase tracking-wider text-slate-400">Earlier</h4><ul className="space-y-2">{past.map((m) => <Row key={m.id} m={m} />)}</ul></>}
        </>
      )}
      {scheduling && <ScheduleDialog conversationId={conv.id} directWith={conv.kind === 'direct' ? conv.other : null} defaultTitle={conv.kind === 'direct' ? `Meeting with ${conv.name}` : conv.name}
        onClose={() => setScheduling(false)} onDone={() => { setScheduling(false); load(); }} />}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════
// CALLS
// ═══════════════════════════════════════════════════════════
export function CallsView({ onOpenChat, meId }) {
  const [list, setList] = useState(null);
  const [details, setDetails] = useState(null);
  const [only, setOnly] = useState('');
  useEffect(() => {
    chatApi.calls().then((r) => setList(r.data.data)).catch(() => setList([]));
    const t = setTimeout(() => chatApi.callsSeen().then(() => window.dispatchEvent(new Event('chat-calls-seen'))).catch(() => {}), 1500);
    return () => clearTimeout(t);
  }, []);
  const shown = (list || []).filter((c) => !only || (only === 'missed' ? c.missed && !c.outgoing : only === 'video' ? c.video : !c.video));
  return (
    <ViewCard title="Calls" sub="Your voice and video calls">
      <div className="px-5"><Chips value={only} onChange={setOnly} options={[['', 'All'], ['missed', 'Missed'], ['video', 'Video'], ['voice', 'Voice']]} /></div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 pt-2">
        {!list ? <Spinner /> : !shown.length ? <Empty Icon={Phone} text={list.length ? 'No calls match.' : 'No calls yet — call someone from Contacts or a chat.'} /> : (
          <ul className="divide-y divide-slate-100">
            {shown.map((c) => {
              const missedIn = c.missed && !c.outgoing;
              const Dir = missedIn ? PhoneMissed : c.outgoing ? PhoneOutgoing : PhoneIncoming;
              const what = `${c.outgoing ? 'Outgoing' : missedIn ? 'Missed' : 'Incoming'} ${c.group ? 'group ' : ''}${c.video ? 'video' : 'voice'} call${c.group ? ` · ${c.people} people` : ''}`;
              return (
                <li key={c.id} className="flex items-center gap-3 px-2 py-2.5">
                  <button type="button" onClick={() => (c.conversationId ? onOpenChat(c.conversationId) : setDetails(c.id))} className="flex min-w-0 flex-1 items-center gap-3 text-left">
                    <Avatar person={c.other} online={c.other.online} />
                    <span className="min-w-0">
                      <span className={`block truncate text-[0.9375rem] font-semibold ${missedIn ? 'text-rose-600' : 'text-slate-800'}`}>{c.other.name}</span>
                      <span className="flex items-center gap-1.5 text-[0.8125rem] text-slate-500"><Dir className={`h-3.5 w-3.5 ${missedIn ? 'text-rose-500' : 'text-slate-400'}`} />{what}{c.status === 'answered' && c.durationSec ? ` · ${mins(c.durationSec)}` : c.outgoing && c.status !== 'answered' ? ` · ${c.status === 'declined' ? 'declined' : c.status === 'busy' ? 'busy' : 'no answer'}` : ''}</span>
                    </span>
                  </button>
                  <span className="hidden text-right text-[0.75rem] text-slate-400 sm:block">{isToday(c.at) ? hm(c.at) : <>{timeShort(c.at)}<br />{hm(c.at)}</>}</span>
                  <button type="button" onClick={() => setDetails(c.id)} aria-label="Call details" title="Who was in the call, and when" className="rounded-xl bg-slate-50 p-2.5 text-slate-600 hover:bg-slate-100"><Info className="h-4 w-4" /></button>
                  <button type="button" onClick={() => callPerson(c.other, false)} aria-label={`Voice call ${c.other.name}`} title="Voice call" className="rounded-xl bg-blue-50 p-2.5 text-blue-600 hover:bg-blue-100"><Phone className="h-4 w-4" /></button>
                  <button type="button" onClick={() => callPerson(c.other, true)} aria-label={`Video call ${c.other.name}`} title="Video call" className="rounded-xl bg-emerald-50 p-2.5 text-emerald-600 hover:bg-emerald-100"><Video className="h-4 w-4" /></button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {details && <CallDetails callId={details} meId={meId} onClose={() => setDetails(null)} />}
    </ViewCard>
  );
}

// ═══════════════════════════════════════════════════════════
// CONTACTS
// ═══════════════════════════════════════════════════════════
export function ContactsView({ staff, presence = {}, onOpenChat }) {
  const [q, setQ] = useState('');
  const [list, setList] = useState(null);
  const [only, setOnly] = useState('');
  useEffect(() => {
    const t = setTimeout(() => chatApi.people(q.trim(), 500).then((r) => setList(r.data.data)).catch(() => setList([])), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [q]);
  const online = (p) => presence[p.id]?.online ?? p.online;
  const shown = (list || []).filter((p) => !only || (only === 'online' ? online(p) : only === 'staff' ? p.kind === 'staff' : p.kind !== 'staff'));
  async function message(p) {
    try { const r = await chatApi.direct(p.id); onOpenChat(r.data.data.id); } catch (e) { toast.error(err(e, 'Could not open the chat')); }
  }
  return (
    <ViewCard title="Contacts" sub={staff ? 'Colleagues, clients and vendors you can reach' : 'People you can message at Sellspark'}>
      <div className="flex flex-wrap items-center gap-3 px-5">
        <label className="relative min-w-[14rem] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name, email or company" aria-label="Search contacts" className="h-10 w-full rounded-xl border border-slate-200 bg-slate-50 pl-9 pr-3 text-[0.875rem] focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-4 focus:ring-blue-500/10" />
        </label>
        <Chips value={only} onChange={setOnly} options={[['', 'All'], ['online', 'Online'], ...(staff ? [['staff', 'Team'], ['outside', 'Clients & vendors']] : [])]} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {!list ? <Spinner /> : !shown.length ? <Empty Icon={Users} text="No one found." /> : (
          <ul className="grid gap-3 sm:grid-cols-2 2xl:grid-cols-3">
            {shown.map((p) => (
              <li key={p.id} className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white p-3 hover:border-blue-200 hover:shadow-sm">
                <Avatar person={p} size="h-12 w-12" status={presence[p.id]?.status} online={!!online(p)} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5"><span className="truncate text-[0.9375rem] font-semibold text-slate-800">{p.name}</span><KindTag person={p} /></span>
                  <span className="block truncate text-[0.8125rem] text-slate-500">{[statusText(presence[p.id]?.status, presence[p.id]?.until), p.company || p.designation || p.email].filter(Boolean).join(' · ')}</span>
                </span>
                <button type="button" onClick={() => message(p)} aria-label={`Message ${p.name}`} title="Message" className="rounded-xl bg-slate-100 p-2 text-slate-600 hover:bg-slate-200"><MessageSquare className="h-4 w-4" /></button>
                <button type="button" onClick={() => callPerson(p, false)} aria-label={`Voice call ${p.name}`} title="Voice call" className="rounded-xl bg-blue-50 p-2 text-blue-600 hover:bg-blue-100"><Phone className="h-4 w-4" /></button>
                <button type="button" onClick={() => callPerson(p, true)} aria-label={`Video call ${p.name}`} title="Video call" className="rounded-xl bg-emerald-50 p-2 text-emerald-600 hover:bg-emerald-100"><Video className="h-4 w-4" /></button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </ViewCard>
  );
}

// ═══════════════════════════════════════════════════════════
// FILES (all my chats)
// ═══════════════════════════════════════════════════════════
export function FilesView({ onOpenChat, tick }) {
  const [q, setQ] = useState('');
  const [qq, setQq] = useState('');
  const [type, setType] = useState('');
  const [mine, setMine] = useState(false);
  useEffect(() => { const t = setTimeout(() => setQq(q.trim()), 300); return () => clearTimeout(t); }, [q]);
  const { list, more, busy, next } = useFiles((offset) => chatApi.files({ q: qq, type, mine: mine ? '1' : undefined, offset }), [qq, type, mine, tick]);
  return (
    <ViewCard title="Files" sub="Everything shared in your chats" right={<StorageMeter tick={tick} className="w-52" />}>
      <div className="flex flex-wrap items-center gap-3 px-5">
        <label className="relative min-w-[14rem] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search file names" aria-label="Search files" className="h-10 w-full rounded-xl border border-slate-200 bg-slate-50 pl-9 pr-3 text-[0.875rem] focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-4 focus:ring-blue-500/10" />
        </label>
        <Chips value={type} onChange={setType} options={TYPES} />
        <label className="flex items-center gap-2 text-[0.8125rem] font-medium text-slate-600"><input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} className="h-4 w-4 rounded accent-blue-600" />Sent by me</label>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {!list ? <Spinner /> : !list.length ? <Empty Icon={FolderOpen} text={qq || type || mine ? 'No files match.' : 'No files shared yet.'} /> : (
          <div className="grid gap-2 xl:grid-cols-2">
            {list.map((f) => (
              <div key={f.id} className="flex items-center gap-1">
                <FileCard f={f} className="min-w-0 flex-1" sub={`${size(f.size)} · ${f.mine ? 'You' : f.sender?.name || ''} · ${f.conversation?.kind === 'channel' ? '#' : ''}${f.conversation?.name || 'chat'} · ${day(f.at)}`} />
                <button type="button" onClick={() => onOpenChat(f.conversation.id)} aria-label="Open the chat" title="Open the chat" className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-blue-600"><ArrowRight className="h-4 w-4" /></button>
              </div>
            ))}
          </div>
        )}
        {more && <MoreButton busy={busy} onClick={next} />}
      </div>
    </ViewCard>
  );
}

// ═══════════════════════════════════════════════════════════
// RIGHT PANEL — start a meeting, quick actions, upcoming
// ═══════════════════════════════════════════════════════════
export function RightPanel({ staff, active, onNew, onOpenMeeting, className = '' }) {
  const navigate = useNavigate();
  const [hero, setHero] = useState(() => { try { return localStorage.getItem('baatcheet.hero') !== 'off'; } catch { return true; } });
  const [joining, setJoining] = useState(false);
  const [pick, setPick] = useState(null);   // 'audio' | 'instant'
  const [scheduling, setScheduling] = useState(false);
  const [busy, setBusy] = useState('');
  const [upcoming, setUpcoming] = useState(null);
  useEffect(() => {
    const d = (x) => istDay(x);
    meetApi.calendar(d(new Date()), d(new Date(Date.now() + 30 * 86400000)))
      .then((r) => setUpcoming(r.data.data.filter((m) => new Date(m.startsAt).getTime() + m.durationMin * 60000 > Date.now()).slice(0, 4)))
      .catch(() => setUpcoming([]));
  }, []);
  const group = active && active.kind !== 'direct' ? active : null;
  async function meetNow() {
    setBusy('meet');
    try { const r = await meetApi.now(group ? group.id : null); navigate(`/meet/${r.data.data.code}`); } catch (e) { toast.error(err(e, 'Could not start the meeting')); setBusy(''); }
  }
  async function instant(people) {
    try {
      const r = await meetApi.create({ title: 'Instant meeting', invitees: people.map((p) => p.id), allowGuests: true, waitingRoom: true });
      setPick(null); navigate(`/meet/${r.data.data.meeting.code}`);
    } catch (e) { toast.error(err(e, 'Could not start the meeting')); }
  }
  const tiles = [
    ...(staff || group ? [['Video meeting', Video, 'from-blue-500 to-blue-600', meetNow, group ? `Meet now with ${group.name}` : 'Start a meeting and share the link']] : []),
    ['Audio call', Phone, 'from-emerald-500 to-green-600', () => (active?.kind === 'direct' ? startCall(active, false) : setPick('audio')), 'Voice call someone'],
    ...(staff ? [['Instant meet', Zap, 'from-violet-500 to-purple-600', () => setPick('instant'), 'Pick people — they get an invite to join now']] : []),
    ...(staff ? [['Schedule', CalendarPlus, 'from-orange-400 to-orange-500', () => setScheduling(true), 'Schedule a meeting with invitations']] : []),
    ['Join with a link', Link2, 'from-teal-500 to-emerald-600', () => setJoining(true), 'Paste a link from an email or chat'],
  ];
  const actions = [
    ['New chat', MessageSquarePlus, () => onNew('direct')],
    ...(staff || group ? [['Share screen', MonitorUp, meetNow]] : []),
    ...(active ? [['Upload file', Upload, () => window.dispatchEvent(new CustomEvent('baatcheet:upload'))]] : []),
    ...(staff ? [['Create team', Users, () => onNew('group')]] : []),
    ...(group && ['owner', 'admin'].includes(group.myRole) ? [['Invite people', UserPlus, () => window.dispatchEvent(new CustomEvent('baatcheet:add-people'))]] : staff ? [['Browse channels', Hash, () => onNew('browse')]] : []),
  ];
  return (
    <aside className={`min-h-0 flex-col gap-3 overflow-y-auto ${className}`} aria-label="Start and upcoming">
      {hero && (
        <div className="relative shrink-0 overflow-hidden rounded-2xl bg-gradient-to-br from-blue-600 via-blue-600 to-indigo-700 p-5 text-white shadow-card">
          <button type="button" onClick={() => { setHero(false); try { localStorage.setItem('baatcheet.hero', 'off'); } catch { /* none */ } }} aria-label="Hide" className="absolute right-2 top-2 rounded-lg p-1 text-white/70 hover:bg-white/10 hover:text-white"><X className="h-4 w-4" /></button>
          <p className="text-[1.375rem] font-extrabold leading-tight">Meet<br />Collaborate<br />Communicate</p>
          <p className="mt-1 text-[1rem] font-bold text-white/90">All in one place</p>
          <p className="mt-2 text-[0.75rem] text-white/75">Secure · Private · Built for your team</p>
          <div className="pointer-events-none absolute bottom-4 right-4 grid grid-cols-2 gap-1.5 opacity-50" aria-hidden="true">
            {[Video, MessageSquare, Phone, FolderOpen].map((I, i) => <span key={i} className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/15 ring-1 ring-white/20"><I className="h-4 w-4" /></span>)}
          </div>
        </div>
      )}
      <div className="grid shrink-0 grid-cols-1 gap-3 min-[1800px]:grid-cols-2">
        <section className={`${CARD} p-4`}>
          <h3 className="mb-3 text-[0.9375rem] font-bold text-slate-900">Start a meeting</h3>
          <div className="grid grid-cols-2 gap-2">
            {tiles.map(([label, Icon, grad, fn, hint]) => (
              <button key={label} type="button" onClick={fn} disabled={busy === 'meet' && label === 'Video meeting'} title={hint} className="flex flex-col items-center gap-2 rounded-xl border border-slate-100 bg-slate-50/70 px-2 py-3 text-[0.75rem] font-semibold text-slate-700 hover:border-blue-200 hover:bg-blue-50/60 disabled:opacity-60">
                <span className={`flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br ${grad} text-white shadow-sm`}>{busy === 'meet' && label === 'Video meeting' ? <Loader2 className="h-5 w-5 animate-spin" /> : <Icon className="h-5 w-5" />}</span>{label}
              </button>
            ))}
          </div>
        </section>
        <section className={`${CARD} p-4`}>
          <h3 className="mb-3 text-[0.9375rem] font-bold text-slate-900">Quick actions</h3>
          <ul className="space-y-1.5">
            {actions.map(([label, Icon, fn]) => (
              <li key={label}><button type="button" onClick={fn} className="flex w-full items-center gap-2.5 rounded-xl bg-slate-50/80 px-3 py-2 text-left text-[0.8125rem] font-semibold text-slate-700 hover:bg-blue-50 hover:text-blue-700"><Icon className="h-4 w-4 text-blue-600" />{label}</button></li>
            ))}
          </ul>
        </section>
      </div>
      <section className={`${CARD} shrink-0 p-4`}>
        <div className="mb-2 flex items-center justify-between"><h3 className="text-[0.9375rem] font-bold text-slate-900">Upcoming meetings</h3><button type="button" onClick={() => onOpenMeeting(null)} className="inline-flex items-center gap-1 text-[0.8125rem] font-semibold text-blue-600 hover:underline">View all<ArrowRight className="h-3.5 w-3.5" /></button></div>
        {!upcoming ? <div className="h-16 animate-pulse rounded-xl bg-slate-50" /> : !upcoming.length ? <p className="py-3 text-[0.8125rem] text-slate-500">Nothing scheduled.</p> : (
          <ul className="divide-y divide-slate-100">
            {upcoming.map((m) => (
              <li key={m.id} className="flex items-center gap-3 py-2.5">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-indigo-100 to-violet-100 text-violet-600"><Users className="h-5 w-5" /></span>
                <button type="button" onClick={() => onOpenMeeting(m.code)} className="min-w-0 flex-1 text-left"><span className="block truncate text-[0.875rem] font-semibold text-slate-800">{m.title}</span><span className="block truncate text-[0.75rem] text-slate-500">{meetingWhen(m.startsAt, m.durationMin)}</span></button>
                <button type="button" onClick={() => (joinable(m) ? navigate(`/meet/${m.code}`) : onOpenMeeting(m.code))} className={`rounded-lg border px-3 py-1 text-[0.8125rem] font-semibold ${joinable(m) ? 'border-blue-600 bg-blue-600 text-white hover:bg-blue-700' : 'border-blue-200 text-blue-700 hover:bg-blue-50'}`}>{joinable(m) ? 'Join' : 'View'}</button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {pick && <PeoplePicker title={pick === 'audio' ? 'Who do you want to call?' : 'Instant meeting — invite'} multi={pick === 'instant'} onClose={() => setPick(null)}
        onPick={async (people) => { if (pick === 'audio') { setPick(null); await callPerson(people[0], false); } else await instant(people); }} />}
      {joining && <JoinLinkDialog onClose={() => setJoining(false)} />}
      {scheduling && <ScheduleDialog conversationId={active?.id || null} directWith={active?.kind === 'direct' ? active.other : null} defaultTitle={group ? group.name : active?.kind === 'direct' ? `Meeting with ${active.name}` : ''} onClose={() => setScheduling(false)} onDone={() => setScheduling(false)} />}
    </aside>
  );
}

// ── shown when no chat is open ──
export function FeatureCards({ staff, onNew, onSection }) {
  const navigate = useNavigate();
  async function meet() { try { const r = await meetApi.now(null); navigate(`/meet/${r.data.data.code}`); } catch (e) { toast.error(err(e, 'Could not start the meeting')); } }
  const cards = [
    ...(staff ? [['Video meeting', 'HD video meetings with screen sharing and recording.', Video, 'from-blue-500 to-blue-600', 'bg-blue-600 hover:bg-blue-700', 'Start meeting', meet]] : []),
    ['Team chat', 'Real-time messaging, file sharing and collaboration.', MessageSquare, 'from-emerald-500 to-green-600', 'bg-emerald-600 hover:bg-emerald-700', 'Open chat', () => onNew('direct')],
    ['Voice & video calls', 'Make secure audio and video calls to anyone.', Phone, 'from-violet-500 to-purple-600', 'bg-violet-600 hover:bg-violet-700', 'Make a call', () => onSection('contacts')],
    ['File sharing', 'Share documents, images and files securely.', FolderOpen, 'from-orange-400 to-orange-500', 'bg-orange-500 hover:bg-orange-600', 'See files', () => onSection('files')],
  ];
  return (
    <div className="grid w-full max-w-3xl gap-3 sm:grid-cols-2">
      {cards.map(([title, text, Icon, grad, btn, cta, fn]) => (
        <div key={title} className="flex gap-3 rounded-2xl border border-slate-200 bg-white p-4 text-left shadow-sm">
          <span className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br ${grad} text-white shadow`}><Icon className="h-6 w-6" /></span>
          <span className="min-w-0 flex-1">
            <span className="block text-[0.9375rem] font-bold text-slate-900">{title}</span>
            <span className="mt-0.5 block text-[0.8125rem] text-slate-500">{text}</span>
            <button type="button" onClick={fn} className={`mt-3 inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[0.8125rem] font-semibold text-white ${btn}`}>{cta}<ArrowRight className="h-3.5 w-3.5" /></button>
          </span>
        </div>
      ))}
    </div>
  );
}

// ── small parts ──
function ViewCard({ title, sub, right, children }) {
  return (
    <section className={`${CARD} flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden`} aria-label={title}>
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-3 pt-5">
        <div><h2 className="text-[1.375rem] font-bold text-slate-900">{title}</h2><p className="text-[0.875rem] text-slate-500">{sub}</p></div>
        {right}
      </div>
      {children}
    </section>
  );
}
function Chips({ value, onChange, options }) {
  return (
    <div className="flex flex-wrap gap-1.5" role="tablist">
      {options.map(([k, l]) => <button key={k || 'all'} type="button" role="tab" aria-selected={value === k} onClick={() => onChange(k)} className={`rounded-full px-3 py-1 text-[0.75rem] font-semibold ${value === k ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{l}</button>)}
    </div>
  );
}
const Spinner = () => <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-blue-600" /></div>;
function Empty({ Icon, text }) { return <div className="flex flex-col items-center gap-2 py-14 text-center text-[0.875rem] text-slate-500"><Icon className="h-10 w-10 text-slate-300" />{text}</div>; }
function MoreButton({ busy, onClick }) { return <div className="mt-4 flex justify-center"><button type="button" onClick={onClick} disabled={busy} className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-[0.8125rem] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">{busy ? 'Loading…' : 'Show more'}</button></div>; }

export const useOnlineCount = (members, presence) => useMemo(() => (members || []).filter((m) => presence[m.id]?.online).length, [members, presence]);
