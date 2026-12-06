// ─────────────────────────────────────────────────────────────
// src/components/ui/useDraggable.js  —  move a small floating window anywhere
// ─────────────────────────────────────────────────────────────
//   const drag = useDraggable('call-mini', enabled);
//   <div ref={drag.ref} {...drag.handlers} style={drag.style} className={`… ${drag.cls}`}>
// Drag with the mouse or a finger from anywhere on it — buttons too (a whole
// video can be a button): a press that moves more than a few pixels is a drag
// and the click after it is swallowed; a tap stays a normal click. Text
// boxes and sliders are left alone. It stays inside the screen, remembers where it was put
// (localStorage, per key) and moves back inside when the window gets smaller.
// Until it's moved it sits where its own classes put it (e.g. bottom-right).
// ─────────────────────────────────────────────────────────────

import { useCallback, useEffect, useRef, useState } from 'react';

const SKIP = 'input, textarea, select, [role="slider"], [contenteditable="true"], [data-no-drag]';
const MARGIN = 8;
const read = (key) => { try { const v = JSON.parse(localStorage.getItem(`allatone.drag.${key}`) || 'null'); return v && Number.isFinite(v.x) && Number.isFinite(v.y) ? v : null; } catch { return null; } };
const save = (key, v) => { try { localStorage.setItem(`allatone.drag.${key}`, JSON.stringify(v)); } catch { /* private window */ } };

// externalRef: the element already has a ref (e.g. for full screen) — use that one
export default function useDraggable(key, enabled = true, externalRef = null) {
  const own = useRef(null);
  const ref = externalRef || own;
  const [pos, setPos] = useState(() => (enabled ? read(key) : null));
  const start = useRef(null);
  const [dragging, setDragging] = useState(false);

  const clamp = useCallback((x, y) => {
    const el = ref.current; const w = el?.offsetWidth || 0; const h = el?.offsetHeight || 0;
    return {
      x: Math.min(Math.max(MARGIN, x), Math.max(MARGIN, window.innerWidth - w - MARGIN)),
      y: Math.min(Math.max(MARGIN, y), Math.max(MARGIN, window.innerHeight - h - MARGIN)),
    };
  }, []);

  // keep it on screen when the window / phone rotates, and after its size changes
  useEffect(() => {
    if (!enabled || !pos) return undefined;
    const fit = () => setPos((p) => (p ? clamp(p.x, p.y) : p));
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [enabled, !!pos, clamp]);   // eslint-disable-line react-hooks/exhaustive-deps

  // the press starts on the window; moving / letting go are followed on the whole page
  // (a quick drag leaves the window before it has moved)
  const onPointerDown = useCallback((e) => {
    if (!enabled || (e.pointerType === 'mouse' && e.button !== 0) || e.target.closest?.(SKIP)) return;
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const s = { px: e.clientX, py: e.clientY, x: r.left, y: r.top, id: e.pointerId, moved: false };
    start.current = s;
    const move = (ev) => {
      if (ev.pointerId !== s.id) return;
      const dx = ev.clientX - s.px; const dy = ev.clientY - s.py;
      if (!s.moved) {
        if (Math.abs(dx) + Math.abs(dy) < 5) return;   // a tap, not a drag
        s.moved = true; setDragging(true);
      }
      ev.preventDefault();
      setPos(clamp(s.x + dx, s.y + dy));
    };
    const up = (ev) => {
      if (ev.pointerId !== s.id) return;
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
      start.current = null;
      if (s.moved) {
        setDragging(false); setPos((p) => { if (p) save(key, p); return p; });
        // it was a drag, not a click: swallow the click the browser sends next
        const block = (c) => { c.stopPropagation(); c.preventDefault(); };
        window.addEventListener('click', block, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', block, { capture: true }), 400);
      }
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }, [enabled, clamp, key]);

  const active = enabled && pos;
  return {
    ref,
    handlers: enabled ? { onPointerDown } : {},
    // once moved: placed by left / top (its own right / bottom classes are overridden)
    style: active ? { left: pos.x, top: pos.y, right: 'auto', bottom: 'auto' } : undefined,
    cls: enabled ? `touch-none select-none ${dragging ? 'cursor-grabbing' : 'cursor-grab'}` : '',
    reset: () => { setPos(null); try { localStorage.removeItem(`allatone.drag.${key}`); } catch { /* */ } },
  };
}
