// ─────────────────────────────────────────────────────────────
// src/chat/ChatLock.jsx  —  locked chats: PIN gate, set-a-PIN dialog
// ─────────────────────────────────────────────────────────────
//   <LockGate onUnlocked />     "Locked chats" — enter the chat PIN (Forgot PIN →
//                               account password: the PIN is removed, chats unlocked)
//   <PinDialog onClose(ok) />   first lock: choose a 4–8 digit PIN (twice);
//                               with hasPin → change it (current PIN asked)
//   refreshLockInfo()           which chats are locked / is there a PIN (api/chatUnlock)
// ─────────────────────────────────────────────────────────────

import { useState } from 'react';
import toast from 'react-hot-toast';
import { Loader2, Lock, X } from 'lucide-react';
import { chatApi } from '../api/endpoints';
import { setLockInfo, setUnlocked } from '../api/chatUnlock';
import { err } from './chatShared';

export const refreshLockInfo = () => chatApi.lockStatus().then((r) => setLockInfo(r.data.data)).catch(() => {});

const pinField = 'h-11 w-full rounded-xl border border-slate-200 px-3 text-center text-[1.125rem] tracking-[0.4em] focus:border-blue-500 focus:outline-none focus:ring-4 focus:ring-blue-500/10';
const digits = (v) => v.replace(/\D/g, '').slice(0, 8);

export function LockGate({ hasPin, onSetPin, onUnlocked, compact = false }) {
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [forgot, setForgot] = useState(false);
  const [pw, setPw] = useState('');
  async function unlock(e) {
    e.preventDefault();
    if (pin.length < 4) return;
    setBusy(true);
    try { const r = await chatApi.unlock(pin); setUnlocked(r.data.data.token, r.data.data.expiresAt); setPin(''); onUnlocked?.(); } catch (e2) { toast.error(err(e2, 'Could not unlock')); setPin(''); } finally { setBusy(false); }
  }
  async function reset(e) {
    e.preventDefault();
    setBusy(true);
    try { const r = await chatApi.resetLock(pw); toast.success(r.data.message || 'Chat PIN removed'); setPw(''); setForgot(false); await refreshLockInfo(); onUnlocked?.(true); } catch (e2) { toast.error(err(e2, 'Could not reset')); } finally { setBusy(false); }
  }
  return (
    <div className={`flex flex-col items-center gap-3 text-center ${compact ? 'px-4 py-8' : 'flex-1 justify-center p-8'}`} aria-label="Locked chats">
      <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-900 text-white shadow-lg"><Lock className="h-7 w-7" /></span>
      <p className="text-[1.0625rem] font-bold text-slate-900">Locked chats</p>
      {!hasPin ? (
        <>
          <p className="max-w-xs text-[0.875rem] text-slate-500">Lock a chat from its ⋯ menu — it moves here, behind a PIN only you know.</p>
          {onSetPin && <button type="button" onClick={onSetPin} className="rounded-xl bg-blue-600 px-4 py-2 text-[0.875rem] font-semibold text-white hover:bg-blue-700">Set a chat PIN</button>}
        </>
      ) : !forgot ? (
        <form onSubmit={unlock} className="flex w-full max-w-[16rem] flex-col gap-2">
          <p className="text-[0.875rem] text-slate-500">Enter your chat PIN</p>
          <input type="password" inputMode="numeric" autoComplete="off" autoFocus value={pin} onChange={(e) => setPin(digits(e.target.value))} aria-label="Chat PIN" className={pinField} />
          <button type="submit" disabled={busy || pin.length < 4} className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-blue-600 text-[0.875rem] font-semibold text-white hover:bg-blue-700 disabled:opacity-50">{busy && <Loader2 className="h-4 w-4 animate-spin" />}Unlock</button>
          <button type="button" onClick={() => setForgot(true)} className="text-[0.8125rem] font-semibold text-blue-700 hover:underline">Forgot PIN?</button>
        </form>
      ) : (
        <form onSubmit={reset} className="flex w-full max-w-[18rem] flex-col gap-2">
          <p className="text-[0.8125rem] text-slate-600">Enter your Sellspark account password. Your chat PIN is removed and every locked chat goes back to your list.</p>
          <input type="password" autoComplete="current-password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} aria-label="Account password" placeholder="Account password" className="h-10 w-full rounded-xl border border-slate-200 px-3 text-[0.9375rem] focus:border-blue-500 focus:outline-none" />
          <button type="submit" disabled={busy || !pw} className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-rose-600 text-[0.875rem] font-semibold text-white hover:bg-rose-700 disabled:opacity-50">{busy && <Loader2 className="h-4 w-4 animate-spin" />}Remove PIN and unlock all</button>
          <button type="button" onClick={() => setForgot(false)} className="text-[0.8125rem] font-semibold text-slate-600 hover:underline">Back</button>
        </form>
      )}
    </div>
  );
}

export function PinDialog({ hasPin, onClose }) {
  const [cur, setCur] = useState('');
  const [pin, setPin] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  async function save(e) {
    e.preventDefault();
    if (pin.length < 4) { toast.error('The PIN must be 4 to 8 digits'); return; }
    if (pin !== again) { toast.error('The two PINs don’t match'); return; }
    setBusy(true);
    try { const r = await chatApi.setLockPin(pin, hasPin ? cur : undefined); toast.success(r.data.message || 'Chat PIN set'); await refreshLockInfo(); onClose(true); } catch (e2) { toast.error(err(e2, 'Could not save the PIN')); } finally { setBusy(false); }
  }
  return (
    <div className="fixed inset-0 z-[95] flex items-center justify-center bg-slate-900/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(false); }}>
      <form onSubmit={save} role="dialog" aria-modal="true" aria-label={hasPin ? 'Change chat PIN' : 'Set a chat PIN'} className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-2xl">
        <div className="mb-3 flex items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-900 text-white"><Lock className="h-4 w-4" /></span>
          <h2 className="flex-1 font-bold text-slate-900">{hasPin ? 'Change chat PIN' : 'Set a chat PIN'}</h2>
          <button type="button" onClick={() => onClose(false)} aria-label="Close" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </div>
        <p className="mb-3 text-[0.8125rem] text-slate-600">Locked chats stay off your chat list and need this PIN to open. 4 to 8 digits.</p>
        <div className="space-y-2">
          {hasPin && <input type="password" inputMode="numeric" value={cur} onChange={(e) => setCur(digits(e.target.value))} aria-label="Current PIN" placeholder="Current PIN" className={pinField} />}
          <input type="password" inputMode="numeric" autoFocus value={pin} onChange={(e) => setPin(digits(e.target.value))} aria-label="New PIN" placeholder="New PIN" className={pinField} />
          <input type="password" inputMode="numeric" value={again} onChange={(e) => setAgain(digits(e.target.value))} aria-label="Repeat the PIN" placeholder="Repeat the PIN" className={pinField} />
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={() => onClose(false)} className="h-10 rounded-xl border border-slate-200 px-4 text-[0.875rem] font-semibold text-slate-700 hover:bg-slate-50">Cancel</button>
          <button type="submit" disabled={busy} className="inline-flex h-10 items-center gap-2 rounded-xl bg-blue-600 px-4 text-[0.875rem] font-semibold text-white hover:bg-blue-700 disabled:opacity-50">{busy && <Loader2 className="h-4 w-4 animate-spin" />}Save PIN</button>
        </div>
      </form>
    </div>
  );
}
