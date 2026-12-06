// ─────────────────────────────────────────────────────────────
// src/media/ZoomControls.jsx  —  the − / % / + / Fit buttons over a shared screen
// ─────────────────────────────────────────────────────────────
//   <ZoomBox>{video}</ZoomBox>          a box whose (only) video can be zoomed (calls)
//   useScreenZoom(rootRef, enabled)      meetings: finds LiveKit's screen-share tiles in
//                                        the room and gives each zoom + its buttons
// ─────────────────────────────────────────────────────────────

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Maximize, ZoomIn, ZoomOut } from 'lucide-react';
import { attachZoom } from './zoomPan';

export function ZoomBar({ scale, z, className = '' }) {
  const btn = 'flex h-8 w-8 items-center justify-center rounded-lg text-white hover:bg-white/15 disabled:opacity-40';
  return (
    <div data-no-zoom className={`pointer-events-auto flex items-center gap-0.5 rounded-xl bg-black/60 p-1 text-white shadow-lg backdrop-blur ${className}`} role="group" aria-label="Zoom the shared screen">
      <button type="button" onClick={() => z.set(z.get() / 1.4)} disabled={scale <= 1.001} aria-label="Zoom out" title="Zoom out (Ctrl + scroll)" className={btn}><ZoomOut className="h-4 w-4" /></button>
      <span className="w-12 text-center text-[0.75rem] font-semibold tabular-nums" aria-live="polite">{Math.round(scale * 100)}%</span>
      <button type="button" onClick={() => z.set(z.get() * 1.4)} disabled={scale >= 4.99} aria-label="Zoom in" title="Zoom in (Ctrl + scroll, or pinch)" className={btn}><ZoomIn className="h-4 w-4" /></button>
      {scale > 1.001 && <button type="button" onClick={() => z.reset()} aria-label="Fit to screen" title="Fit to screen" className={btn}><Maximize className="h-4 w-4" /></button>}
    </div>
  );
}

// a box with one video (calls: the other person's screen)
export function ZoomBox({ children, className = '' }) {
  const area = useRef(null);
  const [z, setZ] = useState(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const v = area.current?.querySelector('video');
    if (!v) return undefined;
    const zz = attachZoom(area.current, v, setScale);
    setZ(zz);
    return () => { zz.detach(); setZ(null); setScale(1); };
  }, []);
  return (
    <div ref={area} className={`relative overflow-hidden ${className}`} data-zoom-box>
      {children}
      {z && <ZoomBar scale={scale} z={z} className="absolute bottom-24 left-1/2 z-20 -translate-x-1/2 sm:bottom-28" />}
    </div>
  );
}

// meetings: every screen-share tile LiveKit draws gets zoom + buttons (tiles come and go)
export function ScreenShareZoom({ root, enabled = true }) {
  const [tiles, setTiles] = useState([]);
  useEffect(() => {
    const el = root?.current;
    if (!el || !enabled) { setTiles([]); return undefined; }
    const scan = () => {
      const found = [...el.querySelectorAll('.lk-participant-tile[data-lk-source="screen_share"]')].filter((t) => t.querySelector('video'));
      setTiles((cur) => (cur.length === found.length && cur.every((t, i) => t === found[i]) ? cur : found));
    };
    scan();
    const mo = new MutationObserver(scan);
    mo.observe(el, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [root, enabled]);
  return tiles.map((t) => <TileZoom key={t.dataset.zoomId || (t.dataset.zoomId = Math.random().toString(36).slice(2))} tile={t} />);
}
function TileZoom({ tile }) {
  const [z, setZ] = useState(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const v = tile.querySelector('video');
    if (!v) return undefined;
    tile.style.overflow = 'hidden';
    const zz = attachZoom(tile, v, setScale);
    setZ(zz);
    return () => zz.detach();
  }, [tile]);
  if (!z) return null;
  return createPortal(<ZoomBar scale={scale} z={z} className="absolute bottom-3 left-1/2 z-20 -translate-x-1/2" />, tile);
}
