// ─────────────────────────────────────────────────────────────
// src/pages/MeetingResponse.jsx  —  /meeting-response/:token  (no sign-in)
// ─────────────────────────────────────────────────────────────
// The Accept / Maybe / Decline buttons of an invitation email land here. Nothing
// is saved until a button on this page is pressed: mail scanners open every link
// in an email, and that must never answer an invitation for someone.
// ─────────────────────────────────────────────────────────────

import { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { CalendarClock, Check, CircleHelp, Link2Off, Loader2, UserRound, X } from 'lucide-react';
import { meetApi } from '../api/endpoints';
import { BrandMark, BrandWordmark } from '../components/brand/Brand';

const OPTIONS = [
  ['yes', 'Accept', Check, 'bg-emerald-600 hover:bg-emerald-700 text-white', 'You accepted'],
  ['maybe', 'Maybe', CircleHelp, 'bg-amber-500 hover:bg-amber-600 text-white', 'You answered maybe'],
  ['no', 'Decline', X, 'bg-rose-600 hover:bg-rose-700 text-white', 'You declined'],
];

export default function MeetingResponse() {
  const { token } = useParams();
  const [params] = useSearchParams();
  const asked = params.get('r');
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  useEffect(() => {
    document.title = 'Meeting invitation · Sellspark';
    meetApi.rsvpInfo(token).then((r) => setInfo(r.data.data)).catch((e) => setError(e.response?.data?.message || 'This link doesn’t work'));
  }, [token]);
  async function answer(response) {
    setBusy(response);
    try { const r = await meetApi.rsvpSet(token, response); setInfo((x) => ({ ...x, response: r.data.data.response })); } catch (e) { setError(e.response?.data?.message || 'Could not save your answer'); } finally { setBusy(''); }
  }
  const done = OPTIONS.find(([k]) => k === info?.response);
  return (
    <div className="flex min-h-screen flex-col items-center bg-gradient-to-br from-slate-50 via-indigo-50 to-sky-100 px-4 py-10">
      <div className="mb-8 flex items-center gap-2"><BrandMark size={34} /><BrandWordmark size={22} /></div>
      <main className="w-full max-w-lg rounded-3xl border border-white/80 bg-white/90 p-6 shadow-xl backdrop-blur sm:p-8">
        {error ? (
          <div className="flex flex-col items-center gap-3 py-6 text-center">
            <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-rose-50 text-rose-600"><Link2Off className="h-7 w-7" /></span>
            <h1 className="text-[1.25rem] font-bold text-slate-900">Can’t answer this invitation</h1>
            <p className="text-[0.9375rem] text-slate-600">{error}</p>
          </div>
        ) : !info ? (
          <div className="flex h-40 items-center justify-center"><Loader2 className="h-7 w-7 animate-spin text-blue-600" /></div>
        ) : (
          <>
            <p className="text-[0.875rem] font-semibold text-slate-500">Hi {info.name}, you’re invited to</p>
            <h1 className="mt-1 break-words text-[1.5rem] font-bold text-slate-900">{info.title}</h1>
            <ul className="mt-3 space-y-1.5 text-[0.9375rem] text-slate-600">
              <li className="flex items-center gap-2"><UserRound className="h-4 w-4 text-slate-400" />Organised by {info.hostName}</li>
              {info.when && <li className="flex items-center gap-2"><CalendarClock className="h-4 w-4 text-slate-400" />{info.when}</li>}
            </ul>
            {done && <p role="status" className="mt-5 rounded-xl bg-slate-50 px-4 py-3 text-center text-[0.9375rem] font-semibold text-slate-800">{done[4]}. {info.hostName} can see this. You can still change it.</p>}
            <div className="mt-5 grid grid-cols-3 gap-2">
              {OPTIONS.map(([k, label, Icon, tone]) => (
                <button key={k} type="button" onClick={() => answer(k)} disabled={!!busy} aria-pressed={info.response === k}
                  className={`inline-flex h-12 items-center justify-center gap-1.5 rounded-xl text-[0.9375rem] font-semibold disabled:opacity-60 ${tone} ${!done && asked === k ? 'ring-4 ring-blue-200' : ''} ${info.response === k ? 'ring-4 ring-slate-300' : ''}`}>
                  {busy === k ? <Loader2 className="h-5 w-5 animate-spin" /> : <Icon className="h-5 w-5" />}{label}
                </button>
              ))}
            </div>
            {info.joinLink && <a href={info.joinLink} className="mt-4 block text-center text-[0.875rem] font-semibold text-blue-700 hover:underline">Open the meeting</a>}
          </>
        )}
      </main>
    </div>
  );
}
