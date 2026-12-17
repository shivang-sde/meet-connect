// ─────────────────────────────────────────────────────────────
// src/meet/ScheduleDialog.jsx  —  "Schedule a meeting" (Sellspark Connect)
// ─────────────────────────────────────────────────────────────
// Left, in four tabs:
//   Meeting details  title, agenda, client / project, post in group, date, time,
//                    length, time zone, type (video / audio · scheduled / start now), repeat
//                    Post in group: the meeting's card (time + Join link) goes into that
//                    Sellspark Connect group, whose members can join; groups that have
//                    everyone invited are suggested. Opened from a chat: that chat.
//   Participants     who is invited, co-hosts, outside guests
//   Advanced         link (guests may ask to join, waiting room), project
//   Settings         email invitations, reminder
// Right: add people — search (or type an email for a guest), add a whole
// project / chat group, people you talk to most, everyone added so far.
// Opened from Sellspark Connect, a chat, the right panel, a project or a ticket
// (those pre-fill the people); `meeting` = change an existing one.
// Times are entered in the chosen zone and stored as a moment.
// ─────────────────────────────────────────────────────────────

import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import {
  CalendarClock, CalendarDays, CalendarPlus, Check, ChevronDown, Clock, Globe, Loader2, Mail, Phone, Plus, Repeat, Search, Settings,
  SlidersHorizontal, Timer, UserPlus, Users, Video, X, Zap,
} from 'lucide-react';
import { chatApi, meetApi } from '../api/endpoints';
import { PeoplePicker } from '../chat/pickers';
import { Avatar, err } from '../chat/chatShared';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DURATIONS = [15, 30, 45, 60, 90, 120, 180, 240];
const REMIND = [[0, 'No reminder'], [5, '5 minutes before'], [10, '10 minutes before'], [15, '15 minutes before'], [30, '30 minutes before'], [60, '1 hour before']];
const remindLabel = (n) => (n % 60 === 0 && n >= 60 ? `${n / 60} hour${n > 60 ? 's' : ''} before` : `${n} minutes before`);
const TABS = [['details', 'Meeting details', CalendarDays], ['people', 'Participants', Users], ['advanced', 'Advanced', SlidersHorizontal], ['settings', 'Settings', Settings]];
// browsers still report some zones by their old names (Edge: Asia/Calcutta)
const ALIAS = { 'Asia/Calcutta': 'Asia/Kolkata', 'Asia/Katmandu': 'Asia/Kathmandu', 'Asia/Saigon': 'Asia/Ho_Chi_Minh', 'Asia/Rangoon': 'Asia/Yangon', 'Europe/Kiev': 'Europe/Kyiv', 'America/Buenos_Aires': 'America/Argentina/Buenos_Aires' };
const canon = (z) => ALIAS[z] || z;
const BROWSER_TZ = (() => { try { return canon(Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata'); } catch { return 'Asia/Kolkata'; } })();

// ── time zones ──
function offsetMin(tz, date) {
  let f;
  try { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); } catch { return 330; }   // unknown zone → IST
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(date.getTime() / 1000) * 1000) / 60000;
}
// "2026-10-22" + "15:00" on the clock in `tz` → the moment
export function zonedToUtc(tz, date, time) {
  const [y, m, d] = date.split('-').map(Number); const [h, mi] = time.split(':').map(Number);
  const want = Date.UTC(y, m - 1, d, h, mi);
  let t = want - offsetMin(tz, new Date(want)) * 60000;
  t = want - offsetMin(tz, new Date(t)) * 60000;
  return new Date(t);
}
function partsIn(tz, date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(date).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
const gmt = (min) => `GMT${min >= 0 ? '+' : '−'}${String(Math.floor(Math.abs(min) / 60)).padStart(2, '0')}:${String(Math.abs(min) % 60).padStart(2, '0')}`;
// "(GMT+05:30) India Standard Time – Kolkata"; `also` = zones that must be listed (the meeting's own)
function zoneList(also = []) {
  let zones = [];
  try { zones = Intl.supportedValuesOf('timeZone'); } catch { zones = ['Asia/Kolkata', 'UTC', 'Asia/Dubai', 'Asia/Singapore', 'Europe/London', 'America/New_York']; }
  zones = [...new Set([...zones.map(canon), BROWSER_TZ, ...also.filter(Boolean).map(canon)])];
  const now = new Date();
  const longName = (z) => { try { return new Intl.DateTimeFormat('en-US', { timeZone: z, timeZoneName: 'long' }).formatToParts(now).find((p) => p.type === 'timeZoneName')?.value || ''; } catch { return ''; } };
  return zones.map((z) => ({ z, off: offsetMin(z, now) })).sort((a, b) => a.off - b.off || a.z.localeCompare(b.z))
    .map(({ z, off }) => {
      const city = z.split('/').pop().replace(/_/g, ' ');
      const name = longName(z);
      return { value: z, label: `(${gmt(off)}) ${name && !/^GMT[+-]/.test(name) ? `${name} – ${city}` : z.replace(/_/g, ' ')}` };
    });
}
const timeSlots = () => Array.from({ length: 96 }, (_, i) => {
  const h = Math.floor(i / 4); const m = (i % 4) * 15;
  return { value: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`, label: `${String(h % 12 || 12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}` };
});
function nextSlot() {
  const d = new Date(Date.now() + 60 * 60000);
  d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0);
  return d;
}

const person = (p, extra = {}) => ({ id: p.id, name: p.name, sub: p.designation || p.company || p.email || '', kind: p.kind || 'staff', ...extra });

// defaultStart { date: 'YYYY-MM-DD', time: 'HH:mm', durationMin, companyId, projectId, repeat: { every, until } } — from a free slot / a task in Calendar
const AGENDA_MAX = 2000;   // what the server keeps
const BY_MONTH = ['monthly', 'quarterly', 'half_yearly', 'yearly'];

// a meeting that needs a new time: it's over, or its time passed and nobody joined (not a repeating one: that has a next date)
export const canReschedule = (m) => !!m && (['ended', 'cancelled'].includes(m.status) || (m.status === 'scheduled' && !!m.startsAt && !m.recurrence && new Date(m.startsAt).getTime() < Date.now()));

// reschedule: a meeting that is over gets a new time (same meeting and link; everyone is told)
// again (with copyOf): someone invited to an old meeting makes a new one, same title and people, organised by them
export function ScheduleDialog({ meeting, reschedule = false, copyOf = null, again = false, meId = null, projectId: fixedProject = null, linkProject = null, companyId: fixedCompany = null, ticketId = null, conversationId = null, directWith = null, defaultTitle = '', defaultDescription = '', defaultStart = null, onClose, onDone }) {
  const navigate = useNavigate();
  const editing = !!meeting;
  const base = meeting || copyOf;   // Duplicate: a new meeting filled in from another
  const tz0 = canon(base?.timezone || BROWSER_TZ);
  const start0 = meeting?.startsAt && !reschedule ? partsIn(tz0, new Date(meeting.startsAt)) : defaultStart?.date ? { date: defaultStart.date, time: defaultStart.time || '09:00' } : partsIn(tz0, nextSlot());   // a copy gets the next free slot
  const [tab, setTab] = useState('details');
  const [title, setTitle] = useState(copyOf && !again ? `${copyOf.title} (copy)` : base?.title || defaultTitle || '');
  // from a ticket or a task: its description / notes become the agenda
  const [desc, setDesc] = useState(base?.description || String(defaultDescription || '').trim().slice(0, AGENDA_MAX));
  const [date, setDate] = useState(start0.date);
  const [time, setTime] = useState(start0.time);
  const [duration, setDuration] = useState(base?.durationMin || defaultStart?.durationMin || 30);
  const [tz, setTz] = useState(tz0);
  const [media, setMedia] = useState(base?.audioOnly ? 'audio' : 'video');
  const [timing, setTiming] = useState('scheduled');
  const [recurring, setRecurring] = useState(!!base?.recurrence || !!defaultStart?.repeat);
  const [freq, setFreq] = useState(base?.recurrence?.freq || defaultStart?.repeat?.every || 'weekly');
  const [until, setUntil] = useState(base?.recurrence?.until || defaultStart?.repeat?.until || '');
  const [workdays, setWorkdays] = useState(base?.recurrence ? !!base.recurrence.shift : true);   // by month: a day off moves to the next working day
  const [people, setPeople] = useState(directWith ? [person(directWith)] : []);
  const [guests, setGuests] = useState([]);
  const [projectId, setProjectId] = useState(base?.projectId || fixedProject || linkProject || defaultStart?.projectId || null);
  const [companyId, setCompanyId] = useState(base?.companyId || fixedCompany || defaultStart?.companyId || null);   // the client company (a project fills it in)
  // (the client / project picker lives in Sellspark HRMS: a project or company passed in is kept as is)
  const [allowGuests, setAllowGuests] = useState(meeting ? meeting.allowGuests : true);
  const [waitingRoom, setWaitingRoom] = useState(meeting ? meeting.waitingRoom : true);
  const [sendInvites, setSendInvites] = useState(true);
  const [remindMin, setRemindMin] = useState(base?.remindMin ?? 5);
  const [remindDefault, setRemindDefault] = useState(null);   // Settings → Meetings
  const [customRemind, setCustomRemind] = useState(false);
  useEffect(() => {
    meetApi.settings().then((r) => { const d = r.data.data; setRemindDefault(d); if (base?.remindMin === undefined || base?.remindMin === null) setRemindMin(d.remindMin); }).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [groups, setGroups] = useState(null);
  // Post in group — a new meeting's card goes into this Connect group (opened from a group chat: that one)
  const [postGroup, setPostGroup] = useState('');
  const fromChat = !!(conversationId && !directWith);
  const [busy, setBusy] = useState(false);
  const zones = useMemo(() => zoneList([tz0]), []); // eslint-disable-line react-hooks/exhaustive-deps
  const slots = useMemo(timeSlots, []);
  const now = timing === 'now';

  // pre-fill: the chat group / project / ticket it is opened from; or who's already invited
  const addPeople = (list, extra) => setPeople((cur) => [...cur, ...list.filter((p) => !cur.some((c) => c.id === p.id)).map((p) => person(p, extra))]);
  useEffect(() => {
    meetApi.groups().then((r) => setGroups(r.data.data)).catch(() => setGroups({ projects: [], chats: [] }));
    if (editing) {
      meetApi.details(meeting.code).then((r) => {
        const inv = r.data.data.invitees.filter((i) => i.role !== 'host');
        setPeople(inv.filter((i) => i.userId).map((i) => ({ id: i.userId, name: i.name, sub: i.email, kind: 'staff', existing: true, cohost: i.role === 'cohost' })));
        setGuests(inv.filter((i) => !i.userId).map((i) => ({ email: i.email, name: i.name === i.email ? '' : i.name, existing: true })));
      }).catch(() => {});
      return;
    }
    if (again && copyOf) {
      meetApi.details(copyOf.code).then((r) => {
        const inv = r.data.data.invitees.filter((i) => i.userId !== meId);
        setPeople(inv.filter((i) => i.userId).map((i) => ({ id: i.userId, name: i.name, sub: i.email, kind: 'staff' })));
        setGuests(inv.filter((i) => !i.userId).map((i) => ({ email: i.email, name: i.name === i.email ? '' : i.name })));
      }).catch(() => {});
      return;
    }
    const src = conversationId && !directWith ? ['chat', conversationId] : fixedProject ? ['project', fixedProject] : ticketId ? ['ticket', ticketId] : null;
    if (src) meetApi.groupPeople(...src).then((r) => addPeople(r.data.data)).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function save() {
    if (title.trim().length < 2) { setTab('details'); toast.error('Give the meeting a title'); return; }
    let startsAt = null;
    if (!now) {
      startsAt = zonedToUtc(tz, date, time);
      if (Number.isNaN(startsAt.getTime())) { setTab('details'); toast.error('Choose the date and time'); return; }
      if ((!editing || reschedule) && startsAt.getTime() < Date.now() - 60000) { setTab('details'); toast.error('That time has already passed'); return; }
    }
    setBusy(true);
    try {
      const body = {
        title: title.trim(), description: desc, startsAt: startsAt ? startsAt.toISOString() : null, durationMin: Number(duration), timezone: tz,
        audioOnly: media === 'audio', recurrence: !now && recurring ? { freq, ...(until ? { until } : {}), ...(BY_MONTH.includes(freq) && workdays ? { workdays: true } : {}) } : null, remindMin: Number(remindMin), sendInvites,
        allowGuests, waitingRoom, invitees: people.filter((p) => !p.existing).map((p) => p.id), cohosts: people.filter((p) => p.cohost).map((p) => p.id),
        guests: guests.filter((g) => !g.existing).map(({ email, name }) => ({ email, name })),
        ...(projectId || ticketId || companyId || editing ? { projectId, ticketId, companyId } : {}), ...(reschedule ? { reschedule: true } : {}), ...(!editing && (conversationId || postGroup) ? { conversationId: conversationId || postGroup } : {}),
      };
      if (editing && !startsAt) delete body.startsAt;
      const r = editing ? await meetApi.update(meeting.code, body) : await meetApi.create(body);
      toast.success(r.data.message);
      const m = editing ? r.data.data : r.data.data.meeting;
      if (!editing && now) { onClose(); navigate(`/meet/${m.code}`); return; }
      onDone(m);
    } catch (e) { toast.error(err(e, 'Could not save')); setBusy(false); }
  }

  const weekday = new Date(`${date}T12:00:00Z`).toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'UTC' });
  const dayNo = Number(date.slice(8, 10));
  const FREQ = [['daily', 'Every day'], ['weekdays', 'Every weekday (Mon–Fri)'], ['weekly', `Every week on ${weekday}`], ['monthly', `Every month on day ${dayNo}`], ['quarterly', `Every 3 months on day ${dayNo}`], ['half_yearly', `Every 6 months on day ${dayNo}`], ['yearly', 'Every year']];
  const count = people.length + guests.length;
  const field = 'h-12 w-full rounded-xl border border-slate-200 bg-white px-3 text-[0.9375rem] text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-4 focus:ring-blue-500/10 disabled:bg-slate-50 disabled:text-slate-400';
  const label = 'mb-1.5 block text-[0.875rem] font-semibold text-slate-700';

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-900/50 p-2 backdrop-blur-[2px] sm:p-4" role="dialog" aria-modal="true" aria-label={reschedule ? 'Reschedule meeting' : again ? 'Schedule again' : editing ? 'Change meeting' : 'Schedule a meeting'}>
      <div className="flex max-h-[96vh] w-full max-w-6xl flex-col overflow-hidden rounded-3xl bg-white shadow-2xl">
        <div className="grid min-h-0 flex-1 lg:grid-cols-[minmax(0,1fr)_27rem]">
          {/* ── left: the form ── */}
          <div className="flex min-h-0 flex-col">
            <div className="flex items-start gap-4 px-5 pb-4 pt-5 sm:px-7 sm:pt-7">
              <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-blue-50 text-blue-600 ring-1 ring-blue-100 sm:h-16 sm:w-16"><CalendarPlus className="h-7 w-7 sm:h-8 sm:w-8" /></span>
              <div className="min-w-0 flex-1">
                <h2 className="text-[1.5rem] font-bold text-slate-900 sm:text-[1.75rem]">{reschedule ? 'Reschedule meeting' : again ? 'Schedule again' : editing ? 'Change meeting' : 'Schedule a meeting'}</h2>
                <p className="text-[0.9375rem] text-slate-500">{reschedule ? 'Pick a new date and time — the same meeting and link; everyone invited gets the new time.' : again ? 'A new meeting with the same title and people, organised by you. The old meeting stays as it was.' : editing ? 'Update the time, people or options — everyone is told.' : 'Create and schedule a meeting with your team, clients or anyone.'}</p>
              </div>
              <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 lg:hidden"><X className="h-5 w-5" /></button>
            </div>
            <div className="grid grid-cols-2 gap-2 px-5 sm:grid-cols-4 sm:px-7" role="tablist" aria-label="Meeting form">
              {TABS.map(([k, l, Icon]) => (
                <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
                  className={`flex items-center justify-center gap-2 rounded-xl border px-2 py-2.5 text-[0.8125rem] font-semibold transition ${tab === k ? 'border-blue-500 bg-blue-50/60 text-blue-700 shadow-sm' : 'border-slate-200 text-slate-600 hover:bg-slate-50'}`}>
                  <Icon className="h-4 w-4" />{l}{k === 'people' && count > 0 && <span className="rounded-full bg-blue-600 px-1.5 text-[0.6875rem] text-white">{count}</span>}
                </button>
              ))}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5 pt-5 sm:px-7">
              {tab === 'details' && (
                <div className="space-y-4">
                  <div>
                    <label htmlFor="mt-title" className={label}>Title <span className="text-rose-500">*</span></label>
                    <input id="mt-title" autoFocus value={title} onChange={(e) => setTitle(e.target.value.slice(0, 100))} placeholder="e.g. Project review meeting" className={field} />
                    <p className="mt-1 text-right text-[0.75rem] text-slate-400">{title.length}/100</p>
                  </div>
                  <div className="-mt-2">
                    <label htmlFor="mt-desc" className={label}>Description / agenda</label>
                    <textarea id="mt-desc" value={desc} onChange={(e) => setDesc(e.target.value.slice(0, AGENDA_MAX))} rows={3} placeholder="Discuss progress, review deliverables and plan next steps." className="w-full rounded-xl border border-slate-200 px-3 py-2.5 text-[0.9375rem] focus:border-blue-500 focus:outline-none focus:ring-4 focus:ring-blue-500/10" />
                    <p className="text-right text-[0.75rem] text-slate-400">{desc.length}/{AGENDA_MAX}</p>
                  </div>
                  {!editing && !conversationId && (
                    <PostInGroup groups={groups} people={people} projectId={projectId} value={postGroup} onChange={setPostGroup} label={label} field={field} />
                  )}
                  {!editing && fromChat && <p className="-mt-1 rounded-xl bg-blue-50 px-3 py-2 text-[0.8125rem] text-blue-800">Posted in this chat — its members see the time and join from there.</p>}
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div>
                      <label htmlFor="mt-date" className={label}>Date {!now && <span className="text-rose-500">*</span>}</label>
                      <div className="relative"><CalendarDays className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-slate-400" /><input id="mt-date" type="date" value={date} disabled={now} min={editing && !reschedule ? undefined : partsIn(tz, new Date()).date} onChange={(e) => setDate(e.target.value)} className={`${field} pl-10`} /></div>
                    </div>
                    <div>
                      <label htmlFor="mt-time" className={label}>Time {!now && <span className="text-rose-500">*</span>}</label>
                      <div className="relative">
                        <Clock className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-slate-400" />
                        <select id="mt-time" value={time} disabled={now} onChange={(e) => setTime(e.target.value)} className={`${field} appearance-none pl-10 pr-9`}>
                          {!slots.some((s) => s.value === time) && <option value={time}>{time}</option>}
                          {slots.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                        </select>
                        <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                      </div>
                    </div>
                    <div>
                      <label htmlFor="mt-len" className={label}>Duration</label>
                      <div className="relative">
                        <Timer className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-slate-400" />
                        <select id="mt-len" value={duration} onChange={(e) => setDuration(Number(e.target.value))} className={`${field} appearance-none pl-10 pr-9`}>
                          {[...new Set([...DURATIONS, Number(duration)])].sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n < 60 ? `${n} minutes` : `${n / 60} hour${n === 60 ? '' : 's'}`}</option>)}
                        </select>
                        <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                      </div>
                    </div>
                  </div>
                  <div>
                    <label htmlFor="mt-tz" className={label}>Time zone</label>
                    <div className="relative">
                      <Globe className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-slate-400" />
                      <select id="mt-tz" value={tz} onChange={(e) => e.target.value && setTz(e.target.value)} className={`${field} appearance-none pl-10 pr-9`}>
                        {zones.map((z) => <option key={z.value} value={z.value}>{z.label}</option>)}
                      </select>
                      <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                    </div>
                    {!now && tz !== BROWSER_TZ && <p className="mt-1 text-[0.75rem] text-slate-500">Your time: {zonedToUtc(tz, date, time).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })}</p>}
                  </div>
                  <div>
                    <p className={label}>Meeting type</p>
                    <div className="grid grid-cols-2 gap-2.5 md:grid-cols-4">
                      <TypeCard on={media === 'video'} onClick={() => setMedia('video')} Icon={Video} tone="from-sky-400 to-blue-600" bg="bg-sky-50/70" title="Video meeting" text="HD video with screen sharing" />
                      <TypeCard on={media === 'audio'} onClick={() => setMedia('audio')} Icon={Phone} tone="from-emerald-400 to-green-600" bg="bg-emerald-50/70" title="Audio call" text="Voice only — cameras off" />
                      {!editing && <TypeCard on={now} onClick={() => setTiming('now')} Icon={Zap} tone="from-violet-500 to-purple-600" bg="bg-violet-50/70" title="Instant meeting" text="Start immediately" />}
                      <TypeCard on={!now} onClick={() => setTiming('scheduled')} Icon={CalendarClock} tone="from-rose-400 to-red-500" bg="bg-rose-50/70" title="Scheduled meeting" text="Plan for later" />
                    </div>
                  </div>
                  {!now && (
                    <div className="rounded-2xl bg-slate-50/80 p-3">
                      <label className="flex cursor-pointer items-center gap-3">
                        <Repeat className="h-5 w-5 text-blue-600" />
                        <span className="flex-1 text-[0.9375rem] font-semibold text-slate-800">Recurring meeting</span>
                        <Toggle on={recurring} onChange={setRecurring} label="Recurring meeting" />
                      </label>
                      {recurring && (
                        <div className="mt-3 grid gap-3 sm:grid-cols-2">
                          <label className="block text-[0.8125rem] font-semibold text-slate-600">Repeats
                            <select value={freq} onChange={(e) => setFreq(e.target.value)} className={`${field} mt-1 h-11`}>{FREQ.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
                          </label>
                          <label className="block text-[0.8125rem] font-semibold text-slate-600">Until <span className="font-normal text-slate-400">(optional)</span>
                            <input type="date" value={until} min={date} onChange={(e) => setUntil(e.target.value)} className={`${field} mt-1 h-11`} />
                          </label>
                          {BY_MONTH.includes(freq) && (
                            <label className="flex items-center gap-2 text-[0.8125rem] text-slate-700 sm:col-span-2"><input type="checkbox" checked={workdays} onChange={(e) => setWorkdays(e.target.checked)} className="h-4 w-4 rounded border-slate-300" />If it falls on a weekend or holiday, move it to the next working day</label>
                          )}
                          <p className="text-[0.75rem] text-slate-500 sm:col-span-2">One link for every meeting in the series; calendars show each date. {until ? '' : 'Without an end date it repeats until you cancel it.'}</p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {tab === 'people' && (
                <div className="space-y-4">
                  <div className="lg:hidden"><AddPeople people={people} guests={guests} groups={groups} onAdd={addPeople} onGuest={(g) => setGuests((x) => (x.some((y) => y.email === g.email) ? x : [...x, g]))} onProject={(id) => { setProjectId(id); setCompanyId(null); }} /></div>
                  {!count ? <p className="rounded-2xl border border-dashed border-slate-200 p-6 text-center text-[0.875rem] text-slate-500">No one added yet — search for people {''}<span className="hidden lg:inline">on the right</span>, add a project or chat group, or type an email to invite a guest.</p> : (
                    <>
                      {people.length > 0 && (
                        <section>
                          <h3 className="mb-2 text-[0.75rem] font-bold uppercase tracking-wider text-slate-400">People ({people.length})</h3>
                          <ul className="divide-y divide-slate-100 rounded-2xl border border-slate-200">
                            {people.map((p) => (
                              <li key={p.id} className="flex items-center gap-3 px-3 py-2.5">
                                <Avatar person={p} size="h-9 w-9" text="text-[0.75rem]" />
                                <span className="min-w-0 flex-1"><span className="block truncate text-[0.875rem] font-semibold text-slate-800">{p.name}{p.existing && <span className="ml-1.5 text-[0.75rem] font-normal text-slate-400">invited</span>}</span><span className="block truncate text-[0.75rem] text-slate-500">{p.sub}</span></span>
                                {p.kind === 'staff' && <label className="flex items-center gap-1.5 text-[0.75rem] font-semibold text-slate-600" title="Co-hosts can let people in, mute, remove and record"><input type="checkbox" checked={!!p.cohost} disabled={p.existing} onChange={(e) => setPeople((x) => x.map((y) => (y.id === p.id ? { ...y, cohost: e.target.checked } : y)))} className="h-4 w-4 rounded accent-blue-600" />Co-host</label>}
                                {!p.existing && <button type="button" onClick={() => setPeople((x) => x.filter((y) => y.id !== p.id))} aria-label={`Remove ${p.name}`} className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"><X className="h-4 w-4" /></button>}
                              </li>
                            ))}
                          </ul>
                        </section>
                      )}
                      {guests.length > 0 && (
                        <section>
                          <h3 className="mb-2 text-[0.75rem] font-bold uppercase tracking-wider text-slate-400">Outside guests ({guests.length})</h3>
                          <ul className="divide-y divide-slate-100 rounded-2xl border border-slate-200">
                            {guests.map((g) => (
                              <li key={g.email} className="flex items-center gap-3 px-3 py-2.5">
                                <span className="flex h-9 w-9 items-center justify-center rounded-full bg-amber-50 text-amber-600"><Mail className="h-4 w-4" /></span>
                                <span className="min-w-0 flex-1"><span className="block truncate text-[0.875rem] font-semibold text-slate-800">{g.name || g.email}{g.existing && <span className="ml-1.5 text-[0.75rem] font-normal text-slate-400">invited</span>}</span><span className="block truncate text-[0.75rem] text-slate-500">{g.name ? g.email : 'Gets a personal link by email'}</span></span>
                                {!g.existing && <button type="button" onClick={() => setGuests((x) => x.filter((y) => y.email !== g.email))} aria-label={`Remove ${g.email}`} className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"><X className="h-4 w-4" /></button>}
                              </li>
                            ))}
                          </ul>
                        </section>
                      )}
                    </>
                  )}
                </div>
              )}

              {tab === 'advanced' && (
                <div className="space-y-3">
                  <Option on={allowGuests} onChange={setAllowGuests} title="People with the link can ask to join" text="Share the meeting link with anyone — they enter their name and email. Invited emails get a code; others wait for a host." />
                  {allowGuests && <Option on={waitingRoom} onChange={setWaitingRoom} title="Waiting room" text="A host lets people in who weren’t invited. Turn off to let anyone with the link straight in." />}
                </div>
              )}

              {tab === 'settings' && (
                <div className="space-y-3">
                  <Option on={sendInvites} onChange={setSendInvites} title="Email invitations" text={editing ? 'Email the people you add now (with a calendar invite). A changed time is always emailed.' : 'Everyone gets an email with the link and a calendar invite (.ics). HRMS people also get a notification.'} />
                  <div className="rounded-2xl border border-slate-200 p-4">
                    <label htmlFor="mt-remind" className="text-[0.9375rem] font-semibold text-slate-800">Reminder</label>
                    <p className="mb-2 text-[0.8125rem] text-slate-500">
                      {remindDefault && !remindDefault.remindEmail && !remindDefault.remindNotify ? 'Reminders are switched off in Settings → Meetings.'
                        : `${[remindDefault?.remindEmail !== false && 'An email', remindDefault?.remindNotify !== false && 'a notification'].filter(Boolean).join(' and ').replace(/^a/, 'A')} to everyone invited${remindDefault?.remindHost !== false ? ' and you' : ''}.`}
                      {remindDefault ? ` Default: ${remindDefault.remindMin ? remindLabel(remindDefault.remindMin) : 'no reminder'}.` : ''}
                    </p>
                    <div className="flex gap-2">
                      <select id="mt-remind" value={customRemind ? 'custom' : remindMin} disabled={now} className={`${field} h-11`}
                        onChange={(e) => { if (e.target.value === 'custom') { setCustomRemind(true); return; } setCustomRemind(false); setRemindMin(Number(e.target.value)); }}>
                        {[...REMIND, ...(!REMIND.some(([v]) => v === remindMin) ? [[remindMin, remindLabel(remindMin)]] : [])].sort((a, b) => a[0] - b[0]).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                        <option value="custom">Other…</option>
                      </select>
                      {customRemind && (
                        <label className="flex shrink-0 items-center gap-2 text-[0.875rem] text-slate-600">
                          <input type="number" min={1} max={1440} value={remindMin} autoFocus aria-label="Minutes before" onChange={(e) => setRemindMin(Math.max(0, Math.min(1440, Math.round(Number(e.target.value) || 0))))} className={`${field} h-11 w-24`} />min
                        </label>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* ── right: add people ── */}
          <aside className="hidden min-h-0 flex-col overflow-y-auto bg-gradient-to-b from-slate-50 to-blue-50/40 p-5 lg:flex" aria-label="Add participants">
            <div className="mb-1 flex justify-end"><button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-slate-400 hover:bg-white hover:text-slate-700"><X className="h-5 w-5" /></button></div>
            <Hero />
            <div className="mt-4 rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm">
              <AddPeople people={people} guests={guests} groups={groups} onAdd={addPeople} onGuest={(g) => setGuests((x) => (x.some((y) => y.email === g.email) ? x : [...x, g]))} onProject={(id) => { setProjectId(id); setCompanyId(null); }}
                onRemove={(id) => setPeople((x) => x.filter((y) => y.id !== id))} onRemoveGuest={(e) => setGuests((x) => x.filter((y) => y.email !== e))} chips />
            </div>
          </aside>
        </div>

        {/* footer */}
        <div className="flex items-center gap-3 border-t border-slate-100 px-5 py-4 sm:px-7">
          <button type="button" onClick={() => setTab('advanced')} className="hidden items-center gap-2 rounded-lg px-2 py-1.5 text-[0.875rem] font-semibold text-slate-600 hover:bg-slate-50 sm:inline-flex"><SlidersHorizontal className="h-4 w-4" />More options<ChevronDown className="h-4 w-4" /></button>
          <span className="flex-1" />
          <button type="button" onClick={onClose} className="h-12 rounded-xl border border-slate-200 px-6 text-[0.9375rem] font-semibold text-slate-700 hover:bg-slate-50">Cancel</button>
          <button type="button" onClick={save} disabled={busy || title.trim().length < 2} className="inline-flex h-12 items-center gap-2 rounded-xl bg-blue-600 px-6 text-[0.9375rem] font-semibold text-white shadow-lg shadow-blue-600/20 hover:bg-blue-700 disabled:opacity-50">
            {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : now ? <Zap className="h-5 w-5" /> : <CalendarPlus className="h-5 w-5" />}
            {reschedule ? 'Reschedule' : editing ? 'Save changes' : now ? (count ? 'Start & invite' : 'Start meeting') : count && sendInvites ? 'Schedule & invite' : 'Schedule'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── the right side: search, groups, suggestions, chips ──
// "Post in group": the groups I'm in; those that have everyone invited come first (Suggested)
function PostInGroup({ groups, people, projectId, value, onChange, label, field }) {
  const chats = groups?.chats || [];
  const invited = people.map((p) => p.id);
  const hasAll = (c) => invited.length > 0 && invited.every((id) => c.memberIds?.includes(id));
  const suggested = chats.filter(hasAll).sort((x, y) => x.members - y.members);   // the smallest (most specific) first
  const others = chats.filter((c) => !hasAll(c));
  const chosen = chats.find((c) => c.id === value);
  const projectGroup = projectId && chats.find((c) => c.projectId === projectId);
  const tip = suggested.find((c) => c.id !== value);
  const name = (c) => `${c.name} · ${c.members} member${c.members === 1 ? '' : 's'}`;
  return (
    <div>
      <label htmlFor="mt-group" className={label}>Post in group <span className="font-normal text-slate-400">(optional)</span></label>
      <select id="mt-group" value={value} onChange={(e) => onChange(e.target.value)} className={field} disabled={!groups}>
        <option value="">{projectGroup ? `Don’t choose — the project group gets it (${projectGroup.name})` : 'Don’t post in a group'}</option>
        {suggested.length > 0 && <optgroup label="Suggested — everyone invited is in it">{suggested.map((c) => <option key={c.id} value={c.id}>{name(c)}</option>)}</optgroup>}
        {others.length > 0 && <optgroup label={suggested.length ? 'Other groups' : 'Your groups'}>{others.map((c) => <option key={c.id} value={c.id}>{name(c)}</option>)}</optgroup>}
      </select>
      {!value && tip && (
        <button type="button" onClick={() => onChange(tip.id)} className="mt-1.5 inline-flex items-center gap-1.5 rounded-lg bg-blue-50 px-2.5 py-1 text-[0.8125rem] font-semibold text-blue-700 hover:bg-blue-100">
          Everyone invited is in {tip.name} — post there
        </button>
      )}
      <p className="mt-1 text-[0.75rem] text-slate-500">
        {chosen
          ? `The meeting card (time + Join link) is posted in ${chosen.name}; its members can join, and a new time is posted there too.${hasAll(chosen) || !invited.length ? '' : ' Not everyone invited is in this group — they still get the invitation.'}`
          : 'The meeting card with the Join link goes into the group you pick.'}
      </p>
    </div>
  );
}

function AddPeople({ people, guests, groups, onAdd, onGuest, onProject, onRemove, onRemoveGuest, chips = false }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState(null);
  const [groupOpen, setGroupOpen] = useState(false);
  const [all, setAll] = useState(false);
  const [suggest, setSuggest] = useState(null);
  const [loadingGroup, setLoadingGroup] = useState('');
  const boxRef = useRef(null);
  const taken = (id) => people.some((p) => p.id === id);
  useEffect(() => {
    // people you talk to most (recent 1:1 chats), then anyone
    chatApi.conversations().then((r) => {
      const others = r.data.data.conversations.filter((c) => c.kind === 'direct' && c.other).map((c) => c.other);
      if (others.length >= 4) { setSuggest(others); return; }
      chatApi.people('').then((x) => setSuggest([...others, ...x.data.data.filter((p) => !others.some((o) => o.id === p.id))])).catch(() => setSuggest(others));
    }).catch(() => setSuggest([]));
  }, []);
  useEffect(() => {
    if (!q.trim()) { setFound(null); return undefined; }
    const t = setTimeout(() => chatApi.people(q.trim()).then((r) => setFound(r.data.data)).catch(() => setFound([])), 250);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => {
    if (!found && !groupOpen) return undefined;
    const down = (e) => { if (!boxRef.current?.contains(e.target)) { setFound(null); setGroupOpen(false); } };
    window.addEventListener('pointerdown', down, true);
    return () => window.removeEventListener('pointerdown', down, true);
  }, [found, groupOpen]);
  const email = q.trim().toLowerCase();
  const guestable = EMAIL.test(email) && !(found || []).some((p) => p.email?.toLowerCase() === email) && !guests.some((g) => g.email === email);
  function addGuest() { onGuest({ email, name: '' }); setQ(''); setFound(null); }
  async function addGroup(kind, id) {
    setLoadingGroup(`${kind}:${id}`);
    try {
      const r = await meetApi.groupPeople(kind, id);
      onAdd(r.data.data);
      if (kind === 'project') onProject(id);
      toast.success(`${r.data.data.length} added`);
      setGroupOpen(false);
    } catch (e) { toast.error(err(e, 'Could not add the group')); } finally { setLoadingGroup(''); }
  }
  const sugg = (suggest || []).filter((p) => !taken(p.id)).slice(0, 4);
  return (
    <div>
      <h3 className="mb-3 flex items-center gap-2 text-[1.0625rem] font-bold text-slate-900"><span className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-50 text-blue-600"><Users className="h-4 w-4" /></span>Add participants</h3>
      <div ref={boxRef} className="relative flex gap-2">
        <label className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && guestable) { e.preventDefault(); addGuest(); } }} placeholder="Search by name or email, or type a guest’s email" aria-label="Search people to invite"
            className="h-11 w-full rounded-xl border border-slate-200 bg-white pl-9 pr-3 text-[0.875rem] focus:border-blue-500 focus:outline-none focus:ring-4 focus:ring-blue-500/10" />
        </label>
        <button type="button" onClick={() => setGroupOpen((v) => !v)} aria-label="Add a project or chat group" title="Add a whole project or chat group" aria-expanded={groupOpen} className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border ${groupOpen ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-slate-200 text-blue-600 hover:bg-blue-50'}`}><UserPlus className="h-5 w-5" /></button>
        {(found || guestable) && q.trim() && (
          <ul className="absolute left-0 right-0 top-full z-20 mt-1 max-h-72 overflow-y-auto rounded-xl border border-slate-200 bg-white p-1 shadow-xl" role="listbox" aria-label="People found">
            {guestable && <li><button type="button" onClick={addGuest} className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-amber-50"><span className="flex h-8 w-8 items-center justify-center rounded-full bg-amber-50 text-amber-600"><Mail className="h-4 w-4" /></span><span className="text-[0.875rem]">Invite <b>{email}</b> as a guest</span></button></li>}
            {(found || []).map((p) => (
              <li key={p.id}>
                <button type="button" disabled={taken(p.id)} onClick={() => { onAdd([p]); setQ(''); setFound(null); }} className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-slate-50 disabled:opacity-50">
                  <Avatar person={p} size="h-8 w-8" text="text-[0.6875rem]" online={p.online} />
                  <span className="min-w-0 flex-1"><span className="block truncate text-[0.875rem] font-semibold text-slate-800">{p.name}</span><span className="block truncate text-[0.75rem] text-slate-500">{p.designation || p.company || p.email}</span></span>
                  {taken(p.id) ? <Check className="h-4 w-4 text-blue-600" /> : <Plus className="h-4 w-4 text-slate-400" />}
                </button>
              </li>
            ))}
            {found && !found.length && !guestable && <li className="px-3 py-3 text-[0.8125rem] text-slate-500">No one found — type a full email to invite a guest.</li>}
          </ul>
        )}
        {groupOpen && (
          <div className="absolute left-0 right-0 top-full z-20 mt-1 max-h-80 overflow-y-auto rounded-xl border border-slate-200 bg-white p-1 shadow-xl">
            <p className="px-2 pb-1 pt-2 text-[0.6875rem] font-bold uppercase tracking-wider text-slate-400">Projects (team + client)</p>
            {!groups ? <p className="px-2 py-2 text-[0.8125rem] text-slate-500">Loading…</p> : !groups.projects.length ? <p className="px-2 py-1 text-[0.8125rem] text-slate-500">None</p> : groups.projects.map((p) => (
              <button key={p.id} type="button" onClick={() => addGroup('project', p.id)} className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-[0.8125rem] hover:bg-slate-50"><span className="min-w-0 flex-1 truncate font-semibold text-slate-800">{p.name}<span className="font-normal text-slate-500">{p.company ? ` · ${p.company}` : ''}</span></span><span className="text-slate-400">{p.team + p.clients}</span>{loadingGroup === `project:${p.id}` && <Loader2 className="h-4 w-4 animate-spin" />}</button>
            ))}
            {groups?.chats?.length > 0 && <p className="px-2 pb-1 pt-3 text-[0.6875rem] font-bold uppercase tracking-wider text-slate-400">Chat groups & channels</p>}
            {(groups?.chats || []).map((c) => (
              <button key={c.id} type="button" onClick={() => addGroup('chat', c.id)} className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-[0.8125rem] hover:bg-slate-50"><span className="min-w-0 flex-1 truncate font-semibold text-slate-800">{c.name}</span><span className="text-slate-400">{c.members}</span>{loadingGroup === `chat:${c.id}` && <Loader2 className="h-4 w-4 animate-spin" />}</button>
            ))}
          </div>
        )}
      </div>

      {chips && (people.length > 0 || guests.length > 0) && (
        <ul className="mt-3 grid grid-cols-2 gap-2">
          {people.map((p) => (
            <li key={p.id} className="flex items-center gap-2 rounded-xl bg-slate-50 p-2">
              <Avatar person={p} size="h-9 w-9" text="text-[0.6875rem]" />
              <span className="min-w-0 flex-1"><span className="block truncate text-[0.8125rem] font-semibold text-slate-800">{p.name}</span><span className="block truncate text-[0.6875rem] text-slate-500">{p.cohost ? 'Co-host' : p.existing ? 'Invited' : p.sub || (p.kind !== 'staff' ? 'Client' : '')}</span></span>
              {!p.existing && <button type="button" onClick={() => onRemove(p.id)} aria-label={`Remove ${p.name}`} className="rounded p-0.5 text-slate-400 hover:text-slate-700"><X className="h-4 w-4" /></button>}
            </li>
          ))}
          {guests.map((g) => (
            <li key={g.email} className="flex items-center gap-2 rounded-xl bg-amber-50/70 p-2">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-700"><Mail className="h-4 w-4" /></span>
              <span className="min-w-0 flex-1"><span className="block truncate text-[0.8125rem] font-semibold text-slate-800">{g.name || g.email.split('@')[0]}</span><span className="block truncate text-[0.6875rem] text-slate-500">Guest · {g.email}</span></span>
              {!g.existing && <button type="button" onClick={() => onRemoveGuest(g.email)} aria-label={`Remove ${g.email}`} className="rounded p-0.5 text-slate-400 hover:text-slate-700"><X className="h-4 w-4" /></button>}
            </li>
          ))}
        </ul>
      )}

      <div className="mt-4 flex items-center justify-between"><h4 className="text-[0.9375rem] font-semibold text-slate-800">Suggestions</h4><button type="button" onClick={() => setAll(true)} className="text-[0.8125rem] font-semibold text-blue-600 hover:underline">See all</button></div>
      {!suggest ? <div className="mt-2 h-24 animate-pulse rounded-xl bg-slate-50" /> : !sugg.length ? <p className="mt-2 text-[0.8125rem] text-slate-500">Everyone suggested is added.</p> : (
        <ul className="mt-2 space-y-1.5">
          {sugg.map((p) => (
            <li key={p.id} className="flex items-center gap-3 rounded-xl px-1 py-1">
              <Avatar person={p} size="h-10 w-10" text="text-[0.75rem]" />
              <span className="min-w-0 flex-1"><span className="block truncate text-[0.875rem] font-semibold text-slate-800">{p.name}</span><span className="block truncate text-[0.75rem] text-slate-500">{p.designation || p.company || p.email}</span></span>
              <button type="button" onClick={() => onAdd([p])} aria-label={`Add ${p.name}`} className="flex h-9 w-9 items-center justify-center rounded-xl border border-slate-200 bg-white text-blue-600 hover:border-blue-300 hover:bg-blue-50"><Plus className="h-4 w-4" /></button>
            </li>
          ))}
        </ul>
      )}
      {all && <PeoplePicker title="Add people" multi exclude={people.map((p) => p.id)} onClose={() => setAll(false)} onPick={async (list) => { onAdd(list); setAll(false); }} />}
    </div>
  );
}

function Hero() {
  const [open, setOpen] = useState(() => { try { return localStorage.getItem('baatcheet.scheduleHero') !== 'off'; } catch { return true; } });
  if (!open) return null;
  return (
    <div className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-blue-100 via-indigo-50 to-violet-100 p-5 ring-1 ring-blue-100">
      <button type="button" onClick={() => { setOpen(false); try { localStorage.setItem('baatcheet.scheduleHero', 'off'); } catch { /* none */ } }} aria-label="Hide" className="absolute right-2 top-2 rounded-lg p-1 text-blue-700/60 hover:bg-white/60 hover:text-blue-800"><X className="h-4 w-4" /></button>
      <p className="max-w-[12rem] text-[1.5rem] font-extrabold leading-tight text-blue-900">Bring people together</p>
      <p className="mt-2 max-w-[13rem] text-[0.875rem] text-blue-900/70">Schedule, collaborate and get things done — seamlessly.</p>
      <div className="pointer-events-none absolute bottom-3 right-4" aria-hidden="true">
        <span className="relative flex h-24 w-24 items-center justify-center rounded-3xl bg-white/80 shadow-lg ring-1 ring-white">
          <CalendarDays className="h-12 w-12 text-blue-600" />
          <span className="absolute -bottom-2 -left-3 flex h-10 w-10 items-center justify-center rounded-full bg-gradient-to-br from-blue-500 to-indigo-600 text-white shadow"><Clock className="h-5 w-5" /></span>
          <span className="absolute -right-3 -top-3 flex h-9 w-9 items-center justify-center rounded-full bg-gradient-to-br from-violet-500 to-purple-600 text-white shadow"><Users className="h-4 w-4" /></span>
        </span>
      </div>
    </div>
  );
}

function TypeCard({ on, onClick, Icon, tone, bg, title, text }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={on} className={`relative flex flex-col items-center gap-1.5 rounded-2xl border-2 px-2 py-3.5 text-center transition ${on ? 'border-blue-500 bg-white shadow-md shadow-blue-500/10' : `border-transparent ${bg} hover:border-slate-200`}`}>
      {on && <span className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full bg-blue-600 text-white"><Check className="h-3.5 w-3.5" /></span>}
      <span className={`flex h-11 w-11 items-center justify-center rounded-xl bg-gradient-to-br ${tone} text-white shadow`}><Icon className="h-5 w-5" /></span>
      <span className="text-[0.875rem] font-bold text-slate-800">{title}</span>
      <span className="text-[0.75rem] leading-tight text-slate-500">{text}</span>
    </button>
  );
}

function Toggle({ on, onChange, label }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={(e) => { e.preventDefault(); onChange(!on); }} className={`relative h-6 w-11 shrink-0 rounded-full transition ${on ? 'bg-blue-600' : 'bg-slate-300'}`}>
      <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${on ? 'left-[1.375rem]' : 'left-0.5'}`} />
    </button>
  );
}

function Option({ on, onChange, title, text }) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-2xl border border-slate-200 p-4 hover:bg-slate-50/60">
      <span className="min-w-0 flex-1"><span className="block text-[0.9375rem] font-semibold text-slate-800">{title}</span><span className="block text-[0.8125rem] text-slate-500">{text}</span></span>
      <Toggle on={on} onChange={onChange} label={title} />
    </label>
  );
}

export default ScheduleDialog;
