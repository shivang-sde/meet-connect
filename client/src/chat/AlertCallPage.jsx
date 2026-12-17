// ─────────────────────────────────────────────────────────────
// src/chat/AlertCallPage.jsx  —  /alert-call/:id
// ─────────────────────────────────────────────────────────────
// One alert call (URL down / urgent broadcast): what happened, who was rung and
// what they did, and Acknowledge · Join incident room. The phone's ringing
// screen, the desktop card and the bell open this page.
// ─────────────────────────────────────────────────────────────

import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { BellRing, CheckCircle2, Loader2, Video } from 'lucide-react';
import { alertCallsApi } from '../api/endpoints';
import { onChat } from './chatSocket';

const STATE = { acknowledged: ['On it', 'bg-emerald-100 text-emerald-800'], declined: ['Dismissed', 'bg-slate-100 text-slate-600'], ringing: ['Ringing', 'bg-amber-100 text-amber-800'] };
const when = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true }) : '');

export default function AlertCallPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [a, setA] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const load = () => alertCallsApi.get(id).then((r) => setA(r.data.data)).catch((e) => setErr(e.response?.data?.message || 'Could not load this alert'));
  useEffect(() => {
    load();
    const offs = ['alert:stop', 'alert:room'].map((e) => onChat(e, (x) => { if (x.id === id) load(); }));
    return () => offs.forEach((o) => o());
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function ack() {
    setBusy('ack');
    try { const r = await alertCallsApi.ack(id); setA(r.data.data); toast.success('Acknowledged — the team can see you’re on it'); } catch (e) { toast.error(e.response?.data?.message || 'Could not acknowledge'); } finally { setBusy(''); }
  }
  async function snooze(min) {
    setBusy('snooze');
    try { const r = await alertCallsApi.snooze(id, min); toast.success(r.data.message, { icon: '⏰' }); await load(); } catch (e) { toast.error(e.response?.data?.message || 'Could not snooze'); } finally { setBusy(''); }
  }
  async function join() {
    setBusy('join');
    try { const r = await alertCallsApi.join(id); navigate(`/meet/${r.data.data.meetingCode}`); } catch (e) { toast.error(e.response?.data?.message || 'Could not open the incident room'); setBusy(''); }
  }

  if (err) return <div className="flex min-h-screen items-center justify-center bg-slate-50 p-6 text-center"><div><p className="text-[1rem] font-semibold text-slate-800">{err}</p><Link to="/" className="mt-3 inline-block text-[0.875rem] font-semibold text-blue-700 hover:underline">Go home</Link></div></div>;
  if (!a) return <div className="flex min-h-screen items-center justify-center bg-slate-50"><Loader2 className="h-7 w-7 animate-spin text-blue-600" /></div>;
  const monitor = a.kind === 'monitor';
  const reminder = a.kind === 'reminder';
  const notice = a.kind === 'notify';
  const done = a.mode === 'first' ? a.status !== 'ringing' : a.myState === 'acknowledged';
  return (
    <div className="min-h-screen bg-slate-50 px-4 py-8">
      <div className="mx-auto max-w-lg space-y-4">
        <section className={`rounded-2xl p-5 text-white shadow-lg ${monitor ? 'bg-gradient-to-br from-rose-600 to-red-700' : 'bg-gradient-to-br from-amber-500 to-orange-600'}`}>
          <p className="flex items-center gap-2 text-[0.75rem] font-bold uppercase tracking-wide opacity-90"><BellRing className="h-4 w-4" />{monitor ? 'Alert call · site down' : a.kind === 'test' ? 'Test alert call' : reminder ? '⏰ Reminder' : notice ? '🔔 Alert' : 'Urgent announcement'}</p>
          <h1 className="mt-2 text-[1.375rem] font-bold leading-tight">{a.title}</h1>
          {a.body && <p className="mt-1 whitespace-pre-wrap break-words text-[0.9375rem] opacity-95">{a.body}</p>}
          <p className="mt-3 text-[0.8125rem] opacity-80">{when(a.createdAt)}</p>
        </section>

        {a.acknowledgedBy && <p className="flex items-center gap-2 rounded-xl bg-emerald-50 px-4 py-3 text-[0.9375rem] text-emerald-900"><CheckCircle2 className="h-5 w-5" /><b>{a.acknowledgedBy}</b>&nbsp;is on it · {when(a.acknowledgedAt)}</p>}
        {a.status === 'ended' && !a.acknowledgedBy && <p className="rounded-xl bg-slate-100 px-4 py-3 text-[0.875rem] text-slate-700">This alert call has ended.</p>}

        {notice ? (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={async () => { if (a.myState !== 'acknowledged') await alertCallsApi.ack(id).catch(() => {}); navigate(a.link || '/notifications'); }} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-blue-600 px-5 text-[1rem] font-semibold text-white hover:bg-blue-700">Open</button>
          {a.myState !== 'acknowledged' && <button type="button" onClick={ack} disabled={!!busy} className="inline-flex h-12 items-center justify-center rounded-xl border border-slate-300 bg-white px-5 text-[0.9375rem] font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60">Done</button>}
        </div>
        ) : reminder ? (
        <div className="flex flex-wrap gap-2">
          {!done && a.status !== 'ended' ? (<>
            <button type="button" onClick={ack} disabled={!!busy} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 text-[1rem] font-semibold text-white hover:bg-emerald-700 disabled:opacity-60">{busy === 'ack' ? <Loader2 className="h-5 w-5 animate-spin" /> : <CheckCircle2 className="h-5 w-5" />} Done</button>
            {[5, 10, 30].map((m) => <button key={m} type="button" onClick={() => snooze(m)} disabled={!!busy} className="inline-flex h-12 items-center justify-center rounded-xl border border-slate-300 bg-white px-4 text-[0.9375rem] font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60">Snooze {m} min</button>)}
          </>) : <p className="flex items-center gap-2 rounded-xl bg-emerald-50 px-4 py-3 text-[0.9375rem] text-emerald-900"><CheckCircle2 className="h-5 w-5" />Done</p>}
        </div>
        ) : (
        <div className="flex flex-wrap gap-2">
          {!done && a.status !== 'ended' && (
            <button type="button" onClick={ack} disabled={!!busy} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 text-[1rem] font-semibold text-white hover:bg-emerald-700 disabled:opacity-60">
              {busy === 'ack' ? <Loader2 className="h-5 w-5 animate-spin" /> : <CheckCircle2 className="h-5 w-5" />} Acknowledge — I’m on it
            </button>
          )}
          <button type="button" onClick={join} disabled={!!busy} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-5 text-[1rem] font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60">
            {busy === 'join' ? <Loader2 className="h-5 w-5 animate-spin" /> : <Video className="h-5 w-5" />} {a.meetingCode ? 'Join incident room' : 'Open incident room'}
          </button>
        </div>
        )}

        <section className="rounded-2xl border border-slate-200 bg-white p-4">
          <h2 className="text-[0.9375rem] font-bold text-slate-900">Rung ({a.people.length})</h2>
          <ul className="mt-2 divide-y divide-slate-100">
            {a.people.map((p) => (
              <li key={p.id} className="flex items-center gap-2 py-2 text-[0.875rem]">
                <span className="min-w-0 flex-1 truncate font-medium text-slate-800">{p.name}</span>
                {p.joined && <span className="rounded-md bg-blue-100 px-2 py-0.5 text-[0.75rem] font-semibold text-blue-800">In the room</span>}
                <span className={`rounded-md px-2 py-0.5 text-[0.75rem] font-semibold ${STATE[p.state]?.[1] || ''}`}>{STATE[p.state]?.[0] || p.state}</span>
              </li>
            ))}
          </ul>
        </section>
        <Link to="/chatapp" className="block text-center text-[0.875rem] font-semibold text-blue-700 hover:underline">Back to Sellspark Connect</Link>
      </div>
    </div>
  );
}
