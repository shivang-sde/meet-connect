// ─────────────────────────────────────────────────────────────
// src/media/zoomPan.js  —  zoom in / out of a shared screen (phone + laptop)
// ─────────────────────────────────────────────────────────────
// attachZoom(area, target, onChange) → { set(scale), reset(), detach() }
//   area    the element that takes the gestures (the screen's tile / box)
//   target  what gets scaled / moved (the <video>)
//   Phone / tablet: pinch to zoom, one finger drags when zoomed, double-tap 1× ↔ 2.5×
//   Laptop: Ctrl + scroll (and a trackpad pinch) zooms where the pointer is;
//           scroll / drag moves around when zoomed; double-click 1× ↔ 2.5×
//   onChange(scale) — for the − / % / + buttons
// The picture never leaves its box (it can't be dragged off screen).
// ─────────────────────────────────────────────────────────────

const MIN = 1; const MAX = 5;

export function attachZoom(area, target, onChange = () => {}) {
  let s = 1; let x = 0; let y = 0;   // scale, then move (px, in the area)
  const ptrs = new Map();
  let pinch = null; let pan = null; let lastTap = 0;
  const box = () => area.getBoundingClientRect();
  const clamp = () => {
    const r = box();
    const maxX = (r.width * (s - 1)) / 2; const maxY = (r.height * (s - 1)) / 2;
    x = Math.min(maxX, Math.max(-maxX, x)); y = Math.min(maxY, Math.max(-maxY, y));
  };
  const apply = () => {
    clamp();
    target.style.transformOrigin = 'center center';
    target.style.transform = s === 1 ? '' : `translate(${x}px, ${y}px) scale(${s})`;
    target.style.transition = pinch || pan ? 'none' : 'transform 120ms ease-out';
    area.style.cursor = s > 1 ? (pan ? 'grabbing' : 'grab') : '';
    onChange(s);
  };
  // zoom to `next`, keeping the point (cx, cy) (screen px) where it is
  const zoomAt = (next, cx, cy) => {
    const r = box();
    next = Math.min(MAX, Math.max(MIN, next));
    const ox = cx - (r.left + r.width / 2); const oy = cy - (r.top + r.height / 2);
    x = ox - ((ox - x) * next) / s; y = oy - ((oy - y) * next) / s;
    s = next; if (s === 1) { x = 0; y = 0; }
    apply();
  };
  const center = () => { const r = box(); return [r.left + r.width / 2, r.top + r.height / 2]; };

  const onWheel = (e) => {
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoomAt(s * Math.exp(-e.deltaY * 0.002), e.clientX, e.clientY); return; }
    if (s > 1) { e.preventDefault(); x -= e.deltaX; y -= e.deltaY; apply(); }
  };
  const onDown = (e) => {
    if (e.target.closest?.('button, a, input, [data-no-zoom]')) return;
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 2) {
      const [a, b] = [...ptrs.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, s, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
      pan = null;
    } else if (ptrs.size === 1 && s > 1) {
      pan = { px: e.clientX, py: e.clientY, x, y };
      try { area.setPointerCapture(e.pointerId); } catch { /* */ }
    }
    // double tap / double click: 1× ↔ 2.5×
    if (ptrs.size === 1) {
      const now = Date.now();
      if (now - lastTap < 300) { zoomAt(s > 1 ? 1 : 2.5, e.clientX, e.clientY); lastTap = 0; pan = null; } else lastTap = now;
    }
  };
  const onMove = (e) => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && ptrs.size >= 2) {
      e.preventDefault();
      const [a, b] = [...ptrs.values()];
      zoomAt(pinch.s * ((Math.hypot(a.x - b.x, a.y - b.y) || 1) / pinch.d), pinch.cx, pinch.cy);
    } else if (pan) {
      e.preventDefault();
      x = pan.x + (e.clientX - pan.px); y = pan.y + (e.clientY - pan.py);
      apply();
    }
  };
  const onUp = (e) => {
    ptrs.delete(e.pointerId);
    if (ptrs.size < 2) pinch = null;
    if (!ptrs.size) { pan = null; apply(); }
  };
  const noScroll = (e) => { if (e.touches?.length > 1 || s > 1) e.preventDefault(); };   // the page mustn't scroll / zoom instead

  area.style.touchAction = 'none';
  area.addEventListener('wheel', onWheel, { passive: false });
  area.addEventListener('pointerdown', onDown);
  area.addEventListener('pointermove', onMove, { passive: false });
  area.addEventListener('pointerup', onUp);
  area.addEventListener('pointercancel', onUp);
  area.addEventListener('touchmove', noScroll, { passive: false });
  return {
    set: (next) => { const [cx, cy] = center(); zoomAt(next, cx, cy); },
    get: () => s,
    reset: () => { s = 1; x = 0; y = 0; apply(); },
    detach: () => {
      area.removeEventListener('wheel', onWheel); area.removeEventListener('pointerdown', onDown); area.removeEventListener('pointermove', onMove);
      area.removeEventListener('pointerup', onUp); area.removeEventListener('pointercancel', onUp); area.removeEventListener('touchmove', noScroll);
      area.style.touchAction = ''; area.style.cursor = ''; target.style.transform = ''; target.style.transition = '';
    },
  };
}
