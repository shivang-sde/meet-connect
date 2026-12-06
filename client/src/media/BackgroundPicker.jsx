// ─────────────────────────────────────────────────────────────
// src/media/BackgroundPicker.jsx  —  "Background effects" for the camera (calls + meetings)
// ─────────────────────────────────────────────────────────────
// None · Blur · a colour (ready-made or any colour) · your own picture.
// Everything happens on this device; a change shows at once (backgroundBlur.js).
//   <BackgroundPicker onClose />
// ─────────────────────────────────────────────────────────────

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import toast from 'react-hot-toast';
import { Ban, Check, ImagePlus, Sparkles, X } from 'lucide-react';
import { bgPref, blurSupported, onBlurPref, pictureToBackground, setBgPref } from './backgroundBlur';

const COLORS = ['#1e3a5f', '#0f766e', '#4338ca', '#7c3aed', '#be123c', '#c2410c', '#334155', '#f1f5f9'];

export default function BackgroundPicker({ onClose }) {
  const [cur, setCur] = useState(bgPref);
  useEffect(() => onBlurPref(() => setCur({ ...bgPref() })), []);
  const file = useRef(null);
  useEffect(() => {
    const esc = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  if (!blurSupported()) {
    toast.error('Background effects aren’t available on this device');
    onClose(); return null;
  }
  const pick = (next) => setBgPref(next);
  async function upload(f) {
    if (!f) return;
    try { pick({ mode: 'image', image: await pictureToBackground(f) }); toast.success('Your picture is your background'); } catch (e) { toast.error(e.message); }
  }
  const tile = (on) => `relative flex h-16 items-center justify-center overflow-hidden rounded-xl text-[0.8125rem] font-semibold ring-2 transition ${on ? 'ring-emerald-400' : 'ring-white/10 hover:ring-white/40'}`;
  const tick = <span className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-emerald-500 text-white shadow"><Check className="h-3.5 w-3.5" strokeWidth={3} /></span>;
  return createPortal(
    <div className="fixed inset-0 z-[160] flex items-end justify-center bg-black/50 p-3 sm:items-center" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label="Background effects" className="w-full max-w-md rounded-2xl bg-slate-900 p-4 text-white shadow-2xl ring-1 ring-white/10">
        <div className="mb-3 flex items-center gap-2">
          <Sparkles className="h-5 w-5 text-emerald-400" /><h2 className="flex-1 font-bold">Background effects</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-white/70 hover:bg-white/10"><X className="h-5 w-5" /></button>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <button type="button" onClick={() => pick({ mode: 'none' })} aria-pressed={cur.mode === 'none'} className={`${tile(cur.mode === 'none')} flex-col gap-1 bg-white/5`}><Ban className="h-5 w-5" />None{cur.mode === 'none' && tick}</button>
          <button type="button" onClick={() => pick({ mode: 'blur' })} aria-pressed={cur.mode === 'blur'} className={`${tile(cur.mode === 'blur')} flex-col gap-1 bg-gradient-to-br from-slate-500 to-slate-700`}><Sparkles className="h-5 w-5" />Blur{cur.mode === 'blur' && tick}</button>
          <button type="button" onClick={() => file.current?.click()} aria-pressed={cur.mode === 'image'} className={`${tile(cur.mode === 'image')} flex-col gap-1 bg-white/5`}
            style={cur.image ? { backgroundImage: `url(${cur.image})`, backgroundSize: 'cover', backgroundPosition: 'center' } : undefined}>
            <span className="flex flex-col items-center gap-1 rounded-lg bg-black/45 px-2 py-1"><ImagePlus className="h-5 w-5" />{cur.image ? 'Change picture' : 'Upload picture'}</span>{cur.mode === 'image' && tick}
          </button>
        </div>
        {cur.image && cur.mode !== 'image' && (
          <button type="button" onClick={() => pick({ mode: 'image' })} className="mt-2 text-[0.8125rem] font-semibold text-emerald-300 hover:underline">Use my picture again</button>
        )}
        <p className="mb-2 mt-4 text-[0.75rem] font-semibold uppercase tracking-wide text-white/50">Colour</p>
        <div className="flex flex-wrap items-center gap-2">
          {COLORS.map((c) => {
            const on = cur.mode === 'color' && cur.color?.toLowerCase() === c;
            return <button key={c} type="button" onClick={() => pick({ mode: 'color', color: c })} aria-label={`Colour ${c}`} aria-pressed={on} title={c}
              className={`relative h-9 w-9 rounded-full ring-2 ${on ? 'ring-emerald-400' : 'ring-white/15 hover:ring-white/50'}`} style={{ background: c }}>{on && <Check className={`mx-auto h-4 w-4 ${c === '#f1f5f9' ? 'text-slate-900' : 'text-white'}`} strokeWidth={3} />}</button>;
          })}
          <label className="relative flex h-9 cursor-pointer items-center gap-1.5 rounded-full bg-white/10 pl-1 pr-3 text-[0.8125rem] font-semibold hover:bg-white/20" title="Any colour">
            <input type="color" value={cur.color || '#1e3a5f'} onChange={(e) => pick({ mode: 'color', color: e.target.value })} aria-label="Pick any colour" className="h-7 w-7 cursor-pointer rounded-full border-0 bg-transparent p-0" />
            Any colour
          </label>
        </div>
        <input ref={file} type="file" accept="image/*" className="hidden" onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ''; }} aria-label="Background picture" />
        <p className="mt-4 text-[0.75rem] text-white/50">Works on this device only — your picture isn’t uploaded anywhere. Others see the change straight away.</p>
      </div>
    </div>,
    document.body,
  );
}
