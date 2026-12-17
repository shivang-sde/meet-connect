// ─────────────────────────────────────────────────────────────
// src/meet/MeetingNotes.jsx  —  shared notes of a Sellspark Connect meeting
// ─────────────────────────────────────────────────────────────
// The Sellspark team in a meeting writes one set of notes together —
// during the meeting (side panel in the room) and after it (meeting
// details). Outside guests, clients and candidates never see them (the
// server refuses; this renders nothing then).
//   saving   ~1 s after typing stops, and when the panel closes
//   live     others' changes arrive over the socket and replace the text
//            when you have nothing unsaved
//   clashes  two people saving at once: your new text is added onto
//            theirs, never lost
// Copy and download (.txt).
// ─────────────────────────────────────────────────────────────

import { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Check, Copy, Download, Loader2, NotebookPen, X } from 'lucide-react';
import { meetApi } from '../api/endpoints';
import { onChat } from '../chat/chatSocket';

const when = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '');

export default function MeetingNotes({ code, title = 'Meeting', dark = false, onClose, autoFocus = false, className = '' }) {
  const [body, setBody] = useState('');
  const [state, setState] = useState('loading');   // loading · saved · unsaved · saving · error · forbidden
  const [meta, setMeta] = useState({ updatedBy: null, updatedAt: null });
  const base = useRef({ body: '', version: 0 });     // what the server has
  const textRef = useRef('');
  const timer = useRef(null);
  const saving = useRef(false);
  textRef.current = body;

  useEffect(() => {
    let live = true;
    meetApi.notes(code).then((r) => {
      if (!live) return;
      base.current = { body: r.data.data.body, version: r.data.data.version };
      setBody(r.data.data.body); setMeta(r.data.data); setState('saved');
    }).catch((e) => { if (live) setState(e?.response?.status === 403 ? 'forbidden' : 'error'); });
    return () => { live = false; };
  }, [code]);

  const save = useCallback(async () => {
    clearTimeout(timer.current);
    if (saving.current) { timer.current = setTimeout(() => save(), 600); return; }
    const mine = textRef.current;
    if (mine === base.current.body) { setState('saved'); return; }
    saving.current = true; setState('saving');
    try {
      const r = await meetApi.saveNotes(code, { body: mine, version: base.current.version });
      base.current = { body: r.data.data.body, version: r.data.data.version };
      setMeta(r.data.data);
      setState(textRef.current === r.data.data.body ? 'saved' : 'unsaved');
    } catch (e) {
      const latest = e?.response?.status === 409 ? e.response.data?.data : null;
      if (latest) {
        // someone saved first: put my new text on top of theirs
        const was = base.current.body;
        const added = mine.startsWith(was) ? mine.slice(was.length) : `\n\n${mine}`;
        const merged = latest.body + (added.trim() ? added : '');
        base.current = { body: latest.body, version: latest.version };
        setBody(merged); textRef.current = merged; setMeta(latest);
        saving.current = false;
        toast(`${latest.updatedBy || 'Someone'} changed the notes too — your text was added to theirs`, { icon: '📝' });
        return save();
      }
      setState('error');
    } finally { saving.current = false; }
  }, [code]);

  // others' changes
  useEffect(() => onChat('meet:notes', (d) => {
    if (d.code !== code) return;
    if (textRef.current === base.current.body) {   // nothing unsaved here → take theirs
      base.current = { body: d.body, version: d.version };
      setBody(d.body); setMeta(d); setState('saved');
    } else {
      base.current = { ...base.current };            // my next save will meet theirs and merge
      setMeta(d);
    }
  }), [code]);

  // save when leaving
  useEffect(() => () => { if (textRef.current !== base.current.body) { clearTimeout(timer.current); meetApi.saveNotes(code, { body: textRef.current, version: base.current.version }).catch(() => {}); } }, [code]);

  function change(v) {
    setBody(v); setState('unsaved');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => save(), 1000);
  }
  async function copy() { try { await navigator.clipboard.writeText(body); toast.success('Notes copied'); } catch { toast.error('Could not copy'); } }
  function download() {
    const blob = new Blob([`${title}\nNotes — ${new Date().toLocaleString('en-IN')}\n\n${body}\n`], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `${title.replace(/[^\w .-]/g, '').slice(0, 60) || 'meeting'} - notes.txt`;
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  if (state === 'forbidden') return null;
  const c = dark
    ? { box: 'bg-[#1d1d1f] text-white', line: 'border-white/10', sub: 'text-white/55', area: 'bg-[#141416] text-white placeholder:text-white/30 focus:ring-emerald-500/30', btn: 'text-white/70 hover:bg-white/10' }
    : { box: 'bg-white text-slate-900', line: 'border-slate-100', sub: 'text-slate-500', area: 'bg-slate-50 text-slate-800 placeholder:text-slate-400 focus:bg-white focus:ring-blue-500/15', btn: 'text-slate-500 hover:bg-slate-100' };
  const status = { loading: 'Loading…', saved: 'Saved', unsaved: 'Not saved yet', saving: 'Saving…', error: 'Couldn’t save — retrying when you type' }[state];
  return (
    <section className={`flex min-h-0 flex-col ${c.box} ${className}`} aria-label="Meeting notes">
      <div className={`flex items-center gap-2 border-b px-4 py-3 ${c.line}`}>
        <NotebookPen className="h-5 w-5 text-emerald-500" />
        <h3 className="flex-1 text-[0.9375rem] font-bold">Meeting notes</h3>
        <span className={`inline-flex items-center gap-1 text-[0.75rem] ${state === 'error' ? 'text-rose-500' : c.sub}`} role="status">
          {state === 'saving' || state === 'loading' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : state === 'saved' ? <Check className="h-3.5 w-3.5" /> : null}{status}
        </span>
        <button type="button" onClick={copy} disabled={!body} aria-label="Copy notes" title="Copy" className={`rounded-lg p-1.5 disabled:opacity-40 ${c.btn}`}><Copy className="h-4 w-4" /></button>
        <button type="button" onClick={download} disabled={!body} aria-label="Download notes" title="Download (.txt)" className={`rounded-lg p-1.5 disabled:opacity-40 ${c.btn}`}><Download className="h-4 w-4" /></button>
        {onClose && <button type="button" onClick={() => { save(); onClose(); }} aria-label="Close notes" className={`rounded-lg p-1.5 ${c.btn}`}><X className="h-4 w-4" /></button>}
      </div>
      <textarea value={body} onChange={(e) => change(e.target.value)} onBlur={() => save()} disabled={state === 'loading'} autoFocus={autoFocus} aria-label="Meeting notes"
        placeholder={'Agenda, decisions, action items…\n\n• Decision: …\n• Action: … (owner, date)'}
        className={`min-h-[12rem] flex-1 resize-none p-4 text-[0.9375rem] leading-relaxed focus:outline-none focus:ring-4 ${c.area}`} />
      <p className={`border-t px-4 py-2 text-[0.6875rem] ${c.line} ${c.sub}`}>
        Shared with the Sellspark team in this meeting — guests and clients can’t see it.{meta.updatedBy ? ` Last change: ${meta.updatedBy}, ${when(meta.updatedAt)}.` : ''}
      </p>
    </section>
  );
}
