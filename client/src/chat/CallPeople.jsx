// ─────────────────────────────────────────────────────────────
// src/chat/CallPeople.jsx  —  who was in a call, and when
// ─────────────────────────────────────────────────────────────
//   <CallTimeline people meId live />   one row per person: who started the call,
//        who added whom and when, every time they were in (joined → left; someone
//        can leave and be added again), declined / didn't answer, total time.
//        Used live during a call (People panel) and in the call's details.
//   <CallDetails callId onClose />      the details of a finished call (the call line
//        in a chat, the Calls tab) — GET /chat/calls/:id
// Times show in IST (the app-wide shim).
// ─────────────────────────────────────────────────────────────

import { useEffect, useState } from 'react';
import { Clock, Loader2, Phone, Video, X } from 'lucide-react';
import { chatApi } from '../api/endpoints';
import { Avatar } from './chatShared';

const ms = (v) => (v == null ? null : typeof v === 'number' ? v : Date.parse(v));
const hm = (v) => (v ? new Date(ms(v)).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
export function dur(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}
const STATUS = {
  host: ['Started the call', 'bg-blue-50 text-blue-700'], joined: ['In the call', 'bg-emerald-50 text-emerald-700'], left: ['Left', 'bg-slate-100 text-slate-600'],
  ringing: ['Ringing…', 'bg-amber-50 text-amber-700'], declined: ['Declined', 'bg-rose-50 text-rose-700'], missed: ['Didn’t answer', 'bg-rose-50 text-rose-700'],
  cancelled: ['Not answered (call ended)', 'bg-slate-100 text-slate-600'], busy: ['Was on another call', 'bg-slate-100 text-slate-600'], offline: ['Offline', 'bg-slate-100 text-slate-600'],
};

// person: { id, name, status, host, invitedByName, invitedAt, endedAt, segments: [{ join, leave }], seconds }
export function CallTimeline({ people, meId, live = false, dark = false }) {
  const [, tick] = useState(0);
  useEffect(() => { if (!live) return undefined; const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, [live]);
  const list = [...people].sort((a, b) => (b.host ? 1 : 0) - (a.host ? 1 : 0) || (ms(a.invitedAt) || 0) - (ms(b.invitedAt) || 0));
  const sub = dark ? 'text-white/60' : 'text-slate-500';
  return (
    <ul className={`divide-y ${dark ? 'divide-white/10' : 'divide-slate-100'}`} aria-label="People in the call">
      {list.map((p) => {
        const segs = (p.segments || []).filter((s) => s.join);
        const total = segs.reduce((t, s) => t + ((ms(s.leave) || (live ? Date.now() : ms(s.join))) - ms(s.join)) / 1000, 0) || p.seconds || 0;
        const key = p.host ? 'host' : p.status;
        // after the call, "joined" means they were there till the end; someone who was in and then
        // didn't take a second invite "left" (the second invite says what happened)
        const wasIn = segs.length > 0;
        const [label, cls] = !live && key === 'joined' ? ['Stayed till the end', 'bg-emerald-50 text-emerald-700']
          : wasIn && ['declined', 'missed', 'cancelled'].includes(key) ? STATUS.left : STATUS[key] || [p.status, 'bg-slate-100 text-slate-600'];
        const who = (id, nm) => (id && id === meId ? 'you' : nm || 'someone');
        // every invite (first "Added by", then "Added again by … — declined")
        const invites = (p.invites?.length ? p.invites : p.invitedByName ? [{ by: p.invitedById, byName: p.invitedByName, at: p.invitedAt }] : []).filter((i) => i.by !== p.id);
        const OUTCOME = { declined: ' — declined', missed: ' — didn’t answer', cancelled: ' — call ended first', ringing: ' — ringing…' };
        const inNow = live && segs.length && !segs[segs.length - 1].leave;
        return (
          <li key={p.id} className="flex items-start gap-3 py-2.5" aria-label={p.name}>
            <Avatar person={p.avatar || p} size="h-9 w-9" />
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-center gap-1.5">
                <span className="truncate font-semibold">{p.name}{p.id === meId && p.name !== 'You' ? ' (you)' : ''}</span>
                <span className={`rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold ${dark && !p.host && key !== 'joined' ? 'bg-white/10 text-white/80' : cls}`}>{p.host && inNow ? 'Started the call · in' : p.host && live && !inNow ? 'Started the call · left' : label}</span>
              </p>
              {p.host ? <p className={`text-[0.75rem] ${sub}`}>Called at {hm(p.invitedAt || segs[0]?.join)}</p>
                : invites.map((i, n) => (
                  <p key={`i${n}`} className={`text-[0.75rem] ${sub}`}>{n ? 'Added again' : 'Added'} by {who(i.by, i.byName)} at {hm(i.at)}{n === invites.length - 1 && n > 0 ? OUTCOME[key] || '' : ''}</p>
                ))}
              {segs.map((s, i) => (
                <p key={i} className={`text-[0.75rem] ${dark ? 'text-white/80' : 'text-slate-700'}`}>
                  <Clock className="mr-1 inline h-3 w-3 opacity-60" />{p.host && i === 0 ? 'In' : 'Joined'} {hm(s.join)} → {s.leave ? `left ${hm(s.leave)}` : live ? 'now' : 'end of call'}
                </p>
              ))}
              {['declined', 'missed'].includes(key) && !wasIn && p.endedAt && <p className={`text-[0.75rem] ${sub}`}>{label} at {hm(p.endedAt)}</p>}
            </div>
            {total > 0 && <span className={`shrink-0 text-[0.75rem] tabular-nums ${sub}`} title="Time in the call">{dur(total)}</span>}
          </li>
        );
      })}
    </ul>
  );
}

export function CallDetails({ callId, meId, onClose }) {
  const [d, setD] = useState(null);
  useEffect(() => { chatApi.callDetail(callId).then((r) => setD(r.data.data)).catch(() => setD({ error: true })); }, [callId]);
  const group = (d?.people || []).filter((p) => p.seconds > 0).length > 2;
  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-900/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label="Call details" className="flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <header className="flex items-center gap-3 border-b border-slate-200 px-5 py-3">
          {d?.video ? <Video className="h-5 w-5 text-blue-600" /> : <Phone className="h-5 w-5 text-blue-600" />}
          <div className="min-w-0 flex-1">
            <h3 className="font-bold text-slate-900">{group ? 'Group ' : ''}{d?.video ? 'video' : 'voice'} call</h3>
            {d && !d.error && <p className="text-[0.75rem] text-slate-500">{new Date(d.startedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })} · {hm(d.startedAt)} – {hm(d.endedAt)}{d.durationSec ? ` · ${dur(d.durationSec)}` : ''}</p>}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </header>
        <div className="min-h-0 overflow-y-auto px-5 py-2">
          {!d ? <Loader2 className="my-6 h-6 w-6 animate-spin text-slate-400" /> : d.error ? <p className="py-6 text-sm text-slate-500">Couldn’t load this call.</p>
            : <CallTimeline people={d.people.map((p) => ({ ...p, invitedById: p.invitedBy, host: p.status === 'host' || p.id === d.hostId }))} meId={meId} />}
        </div>
      </div>
    </div>
  );
}
