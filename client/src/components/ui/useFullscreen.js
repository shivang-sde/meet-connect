// ─────────────────────────────────────────────────────────────
// src/components/ui/useFullscreen.js  —  real full screen for one element
// ─────────────────────────────────────────────────────────────
// Calls and meetings: "Full screen" fills the whole monitor (no browser
// tabs / address bar / taskbar), "Exit full screen" or Esc goes back.
//   const fs = useFullscreen(ref)  →  { supported, active, toggle, exit }
// `supported` is false where the browser can't (e.g. iPhone Safari).
// ─────────────────────────────────────────────────────────────

import { useCallback, useEffect, useState } from 'react';

const current = () => document.fullscreenElement || document.webkitFullscreenElement || null;

export default function useFullscreen(ref) {
  const [active, setActive] = useState(false);
  const supported = typeof document !== 'undefined' && !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);

  useEffect(() => {
    const on = () => setActive(!!ref.current && current() === ref.current);
    document.addEventListener('fullscreenchange', on);
    document.addEventListener('webkitfullscreenchange', on);
    return () => { document.removeEventListener('fullscreenchange', on); document.removeEventListener('webkitfullscreenchange', on); };
  }, [ref]);

  const exit = useCallback(() => {
    if (!current()) return Promise.resolve();
    return (document.exitFullscreen || document.webkitExitFullscreen).call(document).catch(() => {});
  }, []);

  const toggle = useCallback(() => {
    const el = ref.current;
    if (!el) return Promise.resolve();
    if (current() === el) return exit();
    const go = el.requestFullscreen || el.webkitRequestFullscreen;
    return go ? Promise.resolve(go.call(el)).catch(() => {}) : Promise.resolve();
  }, [ref, exit]);

  return { supported, active, toggle, exit };
}
