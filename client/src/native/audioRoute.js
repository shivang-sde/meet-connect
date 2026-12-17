// ─────────────────────────────────────────────────────────────
// src/native/audioRoute.js  —  where a call's sound goes (Sellspark for Android)
// ─────────────────────────────────────────────────────────────
// Phone (earpiece) · Speaker · Bluetooth headset · headphones — like the
// phone's own call screen. Android decides this, not the page, so it needs
// the app's SellsparkCall plugin (1.2.3+); the website returns nothing and the
// call screen shows no button.
//   useAudioRoute(active)   → null | { devices, current, pick(device), speakerOn }
//                             (re-read when a headset comes / goes)
// ─────────────────────────────────────────────────────────────

import { useEffect, useState } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';

const SellsparkCall = registerPlugin('SellsparkCall');
const ok = () => { try { return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('SellsparkCall'); } catch { return false; } };
export const hasAudioRoute = ok;

export function useAudioRoute(active) {
  const [st, setSt] = useState(null);   // { devices, current }
  useEffect(() => {
    if (!active || !ok()) { setSt(null); return undefined; }
    let live = true;
    const read = () => SellsparkCall.audioDevices().then((r) => { if (live) setSt(r); }).catch(() => {});
    read();
    const again = setTimeout(read, 1500);   // after the app switched to call mode
    let off = null;
    SellsparkCall.addListener('audioDevices', (r) => { if (live) setSt(r); }).then((h) => { off = h; if (!live) h.remove(); }).catch(() => {});
    return () => { live = false; clearTimeout(again); off?.remove?.(); };
  }, [active]);
  if (!st) return null;
  const devices = st.devices || [];
  const isCurrent = (d) => String(d.id) === String(st.current) || d.type === st.current;
  const current = devices.find(isCurrent) || null;
  return {
    devices,
    current,
    isCurrent,
    speakerOn: current?.type === 'speaker',
    pick: (d) => SellsparkCall.setAudioDevice({ id: d.id }).then(setSt).catch(() => {}),
  };
}
