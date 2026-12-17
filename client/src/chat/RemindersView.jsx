// ─────────────────────────────────────────────────────────────
// src/chat/RemindersView.jsx  —  Reminders (sidebar → Reminders, Sellspark Connect → Reminders)
// ─────────────────────────────────────────────────────────────
// Alarms that ring like a call at their time (phone, desktop app, web) with the
// message: Done · Snooze — and / or an email. Once / daily / weekdays / weekly /
// monthly; can ring colleagues or a project team too. Upcoming list + Completed
// (folded). Server: services/reminders.js (rings through alert calls).
// ─────────────────────────────────────────────────────────────

import { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import {
  AlarmClock, Bell, BellPlus, BellRing, CalendarDays, CalendarCheck2, CheckCircle2, ChevronDown, Clock, FileText,
  Hourglass, Loader2, Pencil, Play, Plus, Repeat, Search, Sparkles, Timer, Trash2, Type, Users, X,
} from 'lucide-react';
import { remindersApi } from '../api/endpoints';
import { PeoplePicker } from './pickers';

const REPEATS = [['none', 'Once'], ['daily', 'Every day'], ['weekdays', 'Weekdays (Mon–Fri)'], ['weekly', 'Every week'], ['monthly', 'Every month']];
const repeatLabel = (r) => REPEATS.find(([k]) => k === r)?.[1] || r;
const pad = (n) => String(n).padStart(2, '0');
// India time (IST) parts, whatever the PC's zone — the server reads what's typed as IST
const ymd = (d) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const hm = (d) => d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
const TONES = [['bg-violet-100', 'text-violet-600'], ['bg-amber-100', 'text-amber-600'], ['bg-emerald-100', 'text-emerald-600'], ['bg-sky-100', 'text-sky-600'], ['bg-rose-100', 'text-rose-600']];
const toneOf = (id) => TONES[[...String(id)].reduce((a, c) => a + c.charCodeAt(0), 0) % TONES.length];
const ICON_BY_REPEAT = { none: Bell, daily: Repeat, weekdays: CalendarDays, weekly: CalendarCheck2, monthly: CalendarCheck2 };

function when(d) {
  const x = new Date(d); const today = new Date(); const tmr = new Date(Date.now() + 86400000);
  const time = x.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
  if (ymd(x) === ymd(today)) return `Today, ${time}`;
  if (ymd(x) === ymd(tmr)) return `Tomorrow, ${time}`;
  return `${x.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' })}, ${time}`;
}
function quick(kind) {
  if (typeof kind === 'number') return new Date(Math.floor(Date.now() / 60000) * 60000 + kind * 60000);
  return new Date(`${ymd(new Date(Date.now() + 86400000))}T09:00:00+05:30`);   // tomorrow 9 AM IST
}

export default function RemindersView() {
  const [list, setList] = useState(null);
  const [editing, setEditing] = useState(null);   // {} new · reminder
  const [q, setQ] = useState('');
  const [showDone, setShowDone] = useState(false);
  const load = () => remindersApi.list().then((r) => setList(r.data.data)).catch(() => setList([]));
  useEffect(() => { load(); const t = setInterval(load, 30000); return () => clearInterval(t); }, []);
  async function setActive(r, active) {
    try { await remindersApi.update(r.id, { active }); toast.success(active ? 'Reminder is on again' : 'Marked done'); load(); }
    catch (e) { toast.error(e.response?.data?.message || 'Could not change it'); if (active) setEditing(r); }
  }
  async function remove(r) {
    if (!window.confirm(`Delete the reminder “${r.title}”?`)) return;
    try { await remindersApi.remove(r.id); toast.success('Reminder deleted'); load(); } catch (e) { toast.error(e.response?.data?.message || 'Could not delete'); }
  }
  const shown = useMemo(() => (list || []).filter((r) => !q.trim() || `${r.title} ${r.note}`.toLowerCase().includes(q.trim().toLowerCase())), [list, q]);
  const upcoming = shown.filter((r) => r.active);
  const done = shown.filter((r) => !r.active);
  const row = (r) => <Row key={r.id} r={r} onEdit={() => setEditing(r)} onActive={(v) => setActive(r, v)} onDelete={() => remove(r)} />;

  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-auto">
      <div className="mx-auto max-w-5xl space-y-4 p-1">
        <header className="flex flex-wrap items-center gap-4">
          <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-blue-100 text-blue-600 shadow-sm"><Bell className="h-7 w-7" /></span>
          <div className="min-w-0 flex-1">
            <h1 className="text-[1.625rem] font-bold leading-tight text-slate-900">Reminders</h1>
            <p className="text-[0.9375rem] text-slate-600">Set timely reminders so you never miss an important task or follow-up.</p>
          </div>
          <button type="button" onClick={() => setEditing({})} className="inline-flex h-12 items-center gap-2 rounded-xl bg-blue-600 px-5 text-[1rem] font-semibold text-white shadow-md shadow-blue-600/20 hover:bg-blue-700"><Plus className="h-5 w-5" />New Reminder</button>
        </header>

        <label className="relative block">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search reminders…" aria-label="Search reminders" className="h-11 w-full rounded-xl border border-slate-200 bg-white pl-10 pr-3 text-[0.9375rem] shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/15 sm:max-w-md" />
        </label>

        {list === null ? <div className="h-40 animate-pulse rounded-2xl bg-slate-100" /> : (
          <>
            <section className="rounded-2xl border border-slate-200/80 bg-white shadow-card">
              <h2 className="px-5 py-4 text-[1.125rem] font-bold text-slate-900">Upcoming ({upcoming.length})</h2>
              {upcoming.length ? <ul className="space-y-2 px-3 pb-3">{upcoming.map(row)}</ul>
                : <p className="px-5 pb-8 pt-2 text-center text-[0.9375rem] text-slate-500">{q ? 'No reminder matches your search.' : 'No reminders yet — press New Reminder and it rings at that time.'}</p>}
            </section>
            <section className="rounded-2xl border border-slate-200/80 bg-white shadow-card">
              <button type="button" onClick={() => setShowDone((s) => !s)} aria-expanded={showDone} className="flex w-full items-center gap-2 px-5 py-4 text-left">
                <CheckCircle2 className="h-5 w-5 text-slate-500" />
                <span className="flex-1 text-[1.0625rem] font-bold text-slate-900">Completed ({done.length})</span>
                <ChevronDown className={`h-5 w-5 text-slate-400 transition ${showDone ? 'rotate-180' : ''}`} />
              </button>
              {showDone && (done.length ? <ul className="space-y-2 px-3 pb-3">{done.map(row)}</ul> : <p className="px-5 pb-6 text-[0.875rem] text-slate-500">Nothing completed yet.</p>)}
            </section>
          </>
        )}
      </div>
      {editing && <ReminderForm r={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
    </div>
  );
}

function Row({ r, onEdit, onActive, onDelete }) {
  const [bg, fg] = r.active ? toneOf(r.id) : ['bg-slate-100', 'text-slate-400'];
  const Icon = ICON_BY_REPEAT[r.repeat] || Bell;
  const btn = 'flex h-10 w-10 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 shadow-sm hover:bg-slate-50';
  return (
    <li className="flex items-center gap-3 rounded-xl border border-slate-100 bg-white px-3 py-3 hover:bg-slate-50/60">
      <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${bg} ${fg}`}><Icon className="h-5 w-5" /></span>
      <div className="min-w-0 flex-1">
        <p className={`truncate text-[0.9375rem] font-semibold ${r.active ? 'text-slate-900' : 'text-slate-500 line-through decoration-slate-300'}`}>{r.title}</p>
        <p className="truncate text-[0.8125rem] text-slate-500">
          {r.active ? when(r.remindAt) : r.lastRangAt ? `Rang ${when(r.lastRangAt)}` : 'Done'}
          {r.repeat !== 'none' && <> · {repeatLabel(r.repeat)}</>}
          {r.via && !r.via.inapp && <> · email only</>}{r.via?.inapp && r.via.email && <> · + email</>}
          {r.ring.length > 0 && <> · also {r.ring.map((p) => p.name.split(' ')[0]).join(', ')}</>}
        </p>
      </div>
      {r.active
        ? <button type="button" onClick={() => onActive(false)} title="Mark done" aria-label={`Mark done ${r.title}`} className={btn}><CheckCircle2 className="h-[1.125rem] w-[1.125rem]" /></button>
        : <button type="button" onClick={() => onActive(true)} title="Turn back on" aria-label={`Turn on ${r.title}`} className={btn}><Play className="h-[1.125rem] w-[1.125rem]" /></button>}
      <button type="button" onClick={onEdit} title="Edit" aria-label={`Edit ${r.title}`} className={`${btn} text-blue-600`}><Pencil className="h-[1.125rem] w-[1.125rem]" /></button>
      <button type="button" onClick={onDelete} title="Delete" aria-label={`Delete ${r.title}`} className={`${btn} text-red-600 hover:bg-red-50`}><Trash2 className="h-[1.125rem] w-[1.125rem]" /></button>
    </li>
  );
}

const FIELD = 'flex items-stretch overflow-hidden rounded-xl border border-slate-300 bg-white focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-500/15';
const ADDON = 'flex w-11 shrink-0 items-center justify-center border-r border-slate-200 text-slate-500';
const LABEL = 'mb-1.5 block text-[0.9375rem] font-semibold text-slate-900';
const Req = () => <span className="text-red-500"> *</span>;

function ReminderForm({ r, onClose, onSaved }) {
  const isEdit = !!r.id;
  const start = r.remindAt ? new Date(r.remindAt) : quick(10);
  const [title, setTitle] = useState(r.title || '');
  const [note, setNote] = useState(r.note || '');
  const [date, setDate] = useState(ymd(start));
  const [time, setTime] = useState(hm(start));
  const [repeat, setRepeat] = useState(r.repeat || 'none');
  const [via, setVia] = useState(r.via || { inapp: true, email: false });
  const [ring, setRing] = useState(r.ring || []);
  const [pick, setPick] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const fn = (e) => { if (e.key === 'Escape' && !pick) onClose(); };
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [pick, onClose]);
  const setFrom = (d) => { setDate(ymd(d)); setTime(hm(d)); };

  async function save(e) {
    e?.preventDefault();
    if (!via.inapp && !via.email) { toast.error('Pick how to remind you — in-app, email or both'); return; }
    setBusy(true);
    const body = { title, note, at: `${date}T${time}`, repeat, via, ringIds: ring.map((p) => p.id), ...(isEdit ? { active: true } : {}) };
    try {
      const res = isEdit ? await remindersApi.update(r.id, body) : await remindersApi.create(body);
      toast.success(`${res.data.message} — ${when(res.data.data.remindAt)}`);
      onSaved();
    } catch (err) { toast.error(err.response?.data?.message || 'Could not save'); } finally { setBusy(false); }
  }
  const QUICK = [[10, 'In 10 min', Timer], [30, 'In 30 min', Hourglass], [60, 'In 1 hour', AlarmClock], ['tomorrow', 'Tomorrow 9 AM', CalendarDays]];
  const box = (on) => `flex h-5 w-5 items-center justify-center rounded-md border-2 ${on ? 'border-blue-600 bg-blue-600 text-white' : 'border-slate-300 bg-white'}`;

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-900/40 p-3 backdrop-blur-[2px]" role="dialog" aria-modal="true" aria-label={isEdit ? 'Edit Reminder' : 'Create Reminder'} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <form onSubmit={save} className="flex max-h-[94vh] w-full max-w-[44rem] flex-col overflow-hidden rounded-3xl bg-white shadow-2xl">
        {/* header with the calendar + clock picture */}
        <div className="relative overflow-hidden bg-gradient-to-r from-white via-blue-50/60 to-indigo-100/80 px-6 py-7">
          <div className="relative z-10 flex items-center gap-4 pr-40">
            <span className="flex h-16 w-16 shrink-0 items-center justify-center rounded-2xl bg-blue-100 text-blue-600"><BellPlus className="h-8 w-8" /></span>
            <div>
              <h2 className="text-[1.5rem] font-bold leading-tight text-slate-900">{isEdit ? 'Edit Reminder' : 'Create Reminder'}</h2>
              <p className="text-[0.9375rem] text-slate-600">Get a timely alert so you never miss it.</p>
            </div>
          </div>
          <div aria-hidden="true" className="pointer-events-none absolute right-14 top-3 hidden h-24 w-36 sm:block">
            <Sparkles className="absolute left-0 top-6 h-4 w-4 text-indigo-300" /><Sparkles className="absolute right-0 top-2 h-3.5 w-3.5 text-indigo-300" /><Sparkles className="absolute bottom-2 left-3 h-3 w-3 text-indigo-300" />
            <span className="absolute left-5 top-3 flex h-[4.5rem] w-20 flex-col overflow-hidden rounded-xl bg-white shadow-lg ring-1 ring-slate-200">
              <span className="h-4 bg-blue-600" />
              <span className="grid flex-1 grid-cols-3 gap-1 p-1.5">{Array.from({ length: 6 }).map((_, i) => <span key={i} className={`rounded-sm ${i === 2 ? 'bg-blue-500' : 'bg-slate-200'}`} />)}</span>
            </span>
            <span className="absolute bottom-0 right-6 flex h-14 w-14 items-center justify-center rounded-full bg-white text-blue-600 shadow-lg ring-4 ring-blue-500"><Clock className="h-8 w-8" /></span>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="absolute right-4 top-4 z-10 rounded-lg p-1.5 text-slate-600 hover:bg-white/70"><X className="h-6 w-6" /></button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 pb-2 pt-4">
          <div>
            <label htmlFor="rm-title" className={LABEL}>Reminder Message<Req /></label>
            <div className={FIELD}><span className={ADDON}><Type className="h-[1.125rem] w-[1.125rem]" /></span>
              <input id="rm-title" autoFocus value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Call the client about the invoice" className="h-11 min-w-0 flex-1 bg-transparent px-3 text-[0.9375rem] focus:outline-none" /></div>
          </div>
          <div>
            <label htmlFor="rm-note" className={LABEL}>Note <span className="font-normal text-blue-500">(Optional)</span></label>
            <div className={FIELD}><span className={`${ADDON} items-start pt-3`}><FileText className="h-[1.125rem] w-[1.125rem]" /></span>
              <textarea id="rm-note" value={note} maxLength={1000} rows={2} onChange={(e) => setNote(e.target.value)} placeholder="Add more details, link or context…" className="min-w-0 flex-1 resize-y bg-transparent px-3 py-2.5 text-[0.9375rem] focus:outline-none" /></div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="rm-date" className={LABEL}>Date<Req /></label>
              <div className={FIELD}><span className={ADDON}><CalendarDays className="h-[1.125rem] w-[1.125rem]" /></span>
                <input id="rm-date" type="date" value={date} min={ymd(new Date())} onChange={(e) => setDate(e.target.value)} className="h-11 min-w-0 flex-1 bg-transparent px-3 text-[0.9375rem] focus:outline-none" /></div>
            </div>
            <div>
              <label htmlFor="rm-time" className={LABEL}>Time<Req /></label>
              <div className={FIELD}><span className={ADDON}><Clock className="h-[1.125rem] w-[1.125rem]" /></span>
                <input id="rm-time" type="time" value={time} onChange={(e) => setTime(e.target.value)} className="h-11 min-w-0 flex-1 bg-transparent px-3 text-[0.9375rem] focus:outline-none" /></div>
            </div>
          </div>
          <div>
            <span className={LABEL}>Quick Picks</span>
            <div className="flex flex-wrap gap-2">
              {QUICK.map(([k, l, I]) => (
                <button key={k} type="button" onClick={() => setFrom(quick(k))} className="inline-flex h-10 items-center gap-2 rounded-xl bg-blue-50 px-4 text-[0.875rem] font-semibold text-slate-800 hover:bg-blue-100"><I className="h-4 w-4 text-blue-600" />{l}</button>
              ))}
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="rm-repeat" className={LABEL}>Repeat</label>
              <div className={FIELD}><span className={ADDON}><Repeat className="h-[1.125rem] w-[1.125rem]" /></span>
                <select id="rm-repeat" value={repeat} onChange={(e) => setRepeat(e.target.value)} className="h-11 min-w-0 flex-1 bg-transparent px-3 text-[0.9375rem] focus:outline-none">{REPEATS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
            </div>
            <div>
              <span className={LABEL}>Remind Me Via</span>
              <div className="flex h-11 flex-wrap items-center gap-x-5 gap-y-1">
                {[['inapp', 'In-app', 'Rings like a call on your phone and computer, plus the bell'], ['email', 'Email', 'An email at that time']].map(([k, l, tip]) => (
                  <label key={k} title={tip} className="inline-flex cursor-pointer items-center gap-2 text-[0.9375rem] text-slate-800">
                    <input type="checkbox" checked={!!via[k]} onChange={(e) => setVia((v) => ({ ...v, [k]: e.target.checked }))} className="sr-only" />
                    <span className={box(via[k])}>{via[k] && <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M3 8.5l3 3 7-7" /></svg>}</span>{l}
                  </label>
                ))}
                <label title="SMS isn’t set up for Sellspark yet" className="inline-flex cursor-not-allowed items-center gap-2 text-[0.9375rem] text-slate-400">
                  <input type="checkbox" disabled className="sr-only" /><span className={box(false)} />SMS
                </label>
              </div>
            </div>
          </div>
          <div>
            <span className={LABEL}>Also Ring / Notify <span className="font-normal text-blue-500">(Optional)</span></span>
            <div className={FIELD}>
              <span className={ADDON}><Users className="h-[1.125rem] w-[1.125rem]" /></span>
              <div className="flex min-h-[2.75rem] min-w-0 flex-1 flex-wrap items-center gap-1.5 px-2 py-1.5">
                {ring.map((p) => <span key={p.id} className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2.5 py-0.5 text-[0.8125rem] font-semibold text-blue-800">{p.name}<button type="button" onClick={() => setRing((x) => x.filter((y) => y.id !== p.id))} aria-label={`Remove ${p.name}`}><X className="h-3 w-3" /></button></span>)}
                <button type="button" onClick={() => setPick(true)} className="min-w-[10rem] flex-1 px-1 text-left text-[0.9375rem] text-slate-400">{ring.length ? 'Add more…' : 'Add people or a project team…'}</button>
              </div>
              <button type="button" onClick={() => setPick(true)} aria-label="Add people" className="flex w-11 items-center justify-center text-slate-600"><ChevronDown className="h-5 w-5" /></button>
            </div>
          </div>
        </div>

        <div className="flex justify-end gap-3 px-6 pb-6 pt-3">
          <button type="button" onClick={onClose} className="h-12 rounded-xl border border-slate-300 px-6 text-[1rem] font-semibold text-slate-800 hover:bg-slate-50">Cancel</button>
          <button type="submit" disabled={busy || !title.trim() || !date || !time} className="inline-flex h-12 items-center gap-2 rounded-xl bg-blue-600 px-6 text-[1rem] font-semibold text-white shadow-md shadow-blue-600/20 hover:bg-blue-700 disabled:opacity-50">
            {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : <BellRing className="h-5 w-5" />}{isEdit ? 'Save Reminder' : 'Set Reminder'}
          </button>
        </div>
      </form>
      {pick && <PeoplePicker title="Also ring / notify" multi staffOnly z="z-[100]" exclude={ring.map((p) => p.id)} onClose={() => setPick(false)} onPick={(ps) => { setRing((x) => [...x, ...ps.map((p) => ({ id: p.id, name: p.name }))]); setPick(false); }} />}
    </div>
  );
}
