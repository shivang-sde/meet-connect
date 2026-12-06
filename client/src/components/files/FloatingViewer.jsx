// ─────────────────────────────────────────────────────────────
// src/components/files/FloatingViewer.jsx  —  look at a file in a floating window
// ─────────────────────────────────────────────────────────────
// PDF, pictures and text
// open over the page you're on — move it by its title bar, make it bigger,
// shrink it to a bar, close it; the page underneath keeps working. Nothing
// opens a new tab (pop-up blockers and the desktop app never get in the way).
//   openViewer({ title, src })        a page / file URL shown in a frame (e.g. a chat file)
//   openViewer({ title, image })      a picture
//   openViewer({ title, load })       load() → Promise<{ url, type }> (a blob, e.g. a to-do's file)
//   <ViewerHost />                    once, in App
// ─────────────────────────────────────────────────────────────

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, Loader2, Maximize2, Minimize2, Minus, X } from 'lucide-react';

let cur = null;
const subs = new Set();
const emit = () => subs.forEach((f) => f());
export function openViewer(v) { cur = { ...v, id: Date.now() }; emit(); }
export function closeViewer() { cur = null; emit(); }
const useViewer = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => cur);

export const OFFICE_FILE = /\.(docx?|xlsx?|pptx?|odt|ods|odp|rtf|csv)$/i;
const IMAGE = /^image\/|\.(png|jpe?g|gif|webp)$/i;

export function ViewerHost() {
  const v = useViewer();
  const [big, setBig] = useState(false);
  const [min, setMin] = useState(false);
  const [pos, setPos] = useState(null);   // { x, y } after a drag
  const [loaded, setLoaded] = useState(null);   // { url, type } | { error }
  const drag = useRef(null);
  useEffect(() => {
    setBig(false); setMin(false); setPos(null); setLoaded(null);
    if (!v?.load) return undefined;
    let gone = false; let made = null;
    v.load().then((r) => { made = r.url; if (gone) URL.revokeObjectURL(r.url); else setLoaded(r); }).catch((e) => !gone && setLoaded({ error: e?.message || 'Could not open the file' }));
    return () => { gone = true; if (made) setTimeout(() => URL.revokeObjectURL(made), 1000); };
  }, [v?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!v) return undefined;
    const esc = (e) => { if (e.key === 'Escape' && !e.defaultPrevented) closeViewer(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [v]);
  if (!v) return null;

  const down = (e) => {
    if (big || e.button !== 0 || e.target.closest('button, a')) return;
    const box = e.currentTarget.parentElement.getBoundingClientRect();
    drag.current = { dx: e.clientX - box.left, dy: e.clientY - box.top };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const move = (e) => {
    if (!drag.current) return;
    setPos({ x: Math.max(0, Math.min(window.innerWidth - 160, e.clientX - drag.current.dx)), y: Math.max(0, Math.min(window.innerHeight - 48, e.clientY - drag.current.dy)) });
  };
  const up = () => { drag.current = null; };

  const src = v.src || (loaded && !loaded.error && !IMAGE.test(loaded.type || '') ? loaded.url : null);
  const img = v.image || (loaded && !loaded.error && IMAGE.test(loaded.type || '') ? loaded.url : null);
  const style = big ? { inset: 0 } : pos ? { left: pos.x, top: pos.y } : { right: 20, bottom: 20 };
  return createPortal(
    <div role="dialog" aria-label={`View ${v.title}`} style={style}
      className={`fixed z-[110] flex flex-col overflow-hidden border border-slate-300 bg-white shadow-2xl ${big ? '' : 'rounded-2xl'} ${min ? 'h-12 w-[22rem]' : big ? '' : 'h-[min(80vh,46rem)] w-[min(92vw,62rem)] resize'}`}>
      <div onPointerDown={down} onPointerMove={move} onPointerUp={up} onDoubleClick={() => setBig((b) => !b)}
        className={`flex h-12 shrink-0 select-none items-center gap-2 border-b border-slate-200 bg-slate-50 px-3 ${big ? '' : 'cursor-move'}`}>
        <span className="min-w-0 flex-1 truncate text-[0.875rem] font-semibold text-slate-800" title={v.title}>{v.title}</span>
        {v.src && <a href={v.src} target="_blank" rel="noopener noreferrer" aria-label="Open in a new tab" title="Open in a new tab" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200"><ExternalLink className="h-4 w-4" /></a>}
        <button type="button" onClick={() => setMin((m) => !m)} aria-label={min ? 'Show' : 'Shrink'} title={min ? 'Show' : 'Shrink'} className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200"><Minus className="h-4 w-4" /></button>
        {!min && <button type="button" onClick={() => setBig((b) => !b)} aria-label={big ? 'Smaller' : 'Full window'} title={big ? 'Smaller' : 'Full window'} className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200">{big ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}</button>}
        <button type="button" onClick={closeViewer} aria-label="Close viewer" title="Close" className="rounded-lg p-1.5 text-slate-500 hover:bg-rose-50 hover:text-rose-600"><X className="h-4 w-4" /></button>
      </div>
      <div className={`relative min-h-0 flex-1 bg-slate-100 ${min ? 'hidden' : ''}`}>
        {loaded?.error ? <p className="flex h-full items-center justify-center p-6 text-center text-[0.9375rem] text-slate-600">{loaded.error}</p>
          : src ? <iframe src={src} title={v.title} className="h-full w-full border-0 bg-white" />
            : img ? <div className="flex h-full items-center justify-center p-3"><img src={img} alt={v.title} className="max-h-full max-w-full rounded-lg object-contain shadow" /></div>
              : <div className="flex h-full items-center justify-center"><Loader2 className="h-7 w-7 animate-spin text-slate-400" /></div>}
      </div>
    </div>,
    document.body,
  );
}
