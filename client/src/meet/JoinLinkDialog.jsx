// ─────────────────────────────────────────────────────────────
// src/meet/JoinLinkDialog.jsx  —  join a meeting by pasting its link
// ─────────────────────────────────────────────────────────────
// A link in an email opens in the default browser. Pasting it here joins inside
// Sellspark instead. Takes a whole link (a personal ?t= one too) or just the code.
// ─────────────────────────────────────────────────────────────

import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ClipboardPaste, Link2, Video, X } from 'lucide-react';

const CODE = /^[a-z0-9]+(?:-[a-z0-9]+)+$/i;

// → '/meet/abc-defg-hij?t=…', or null when it isn't a meeting link
export function meetingPath(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (CODE.test(raw)) return `/meet/${raw.toLowerCase()}`;
  let u;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const m = /\/meet\/([^/?#]+)\/?$/i.exec(u.pathname);
  if (!m || !CODE.test(m[1])) return null;
  const t = u.searchParams.get('t');   // only the personal token goes along
  return `/meet/${m[1].toLowerCase()}${t ? `?t=${encodeURIComponent(t)}` : ''}`;
}

export default function JoinLinkDialog({ onClose }) {
  const navigate = useNavigate();
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  function join(e) {
    e?.preventDefault();
    const to = meetingPath(text);
    if (!to) { setError('That doesn’t look like a meeting link. It looks like …/meet/abc-defg-hij'); return; }
    onClose();
    navigate(to);
  }
  async function paste() {
    try { setText((await navigator.clipboard.readText()).trim()); setError(''); } catch { setError('Paste it into the box with Ctrl+V (or press and hold on a phone).'); }
  }
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/50 p-4" onClick={onClose}>
      <form onSubmit={join} onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Join with a link" className="w-full max-w-md rounded-2xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
          <h2 className="flex items-center gap-2 text-[1.0625rem] font-bold text-slate-900"><Link2 className="h-5 w-5 text-emerald-600" />Join with a link</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </div>
        <div className="space-y-2 px-5 py-4">
          <label htmlFor="join-link" className="block text-[0.875rem] font-medium text-slate-700">Paste the link from your email or chat</label>
          <div className="flex gap-2">
            <input id="join-link" autoFocus value={text} onChange={(e) => { setText(e.target.value); setError(''); }} placeholder="https://…/meet/abc-defg-hij" autoComplete="off"
              className="h-11 min-w-0 flex-1 rounded-xl border border-slate-300 px-3 text-[0.9375rem] focus:border-emerald-500 focus:outline-none focus:ring-4 focus:ring-emerald-100" />
            <button type="button" onClick={paste} title="Paste" aria-label="Paste from clipboard" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-slate-300 text-slate-600 hover:bg-slate-50"><ClipboardPaste className="h-5 w-5" /></button>
          </div>
          {error && <p role="alert" className="text-[0.8125rem] text-rose-600">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">
          <button type="button" onClick={onClose} className="h-10 rounded-xl border border-slate-300 px-4 text-[0.875rem] font-semibold text-slate-700 hover:bg-slate-50">Cancel</button>
          <button type="submit" disabled={!text.trim()} className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-emerald-600 px-4 text-[0.875rem] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"><Video className="h-4 w-4" />Join</button>
        </div>
      </form>
    </div>
  );
}
