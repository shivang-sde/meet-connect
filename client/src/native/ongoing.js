// ─────────────────────────────────────────────────────────────
// src/native/ongoing.js  —  "call in progress" for Sellspark for Android
// ─────────────────────────────────────────────────────────────
// While a 1:1 call or a meeting runs, the app keeps an "ongoing call"
// notification (an Android foreground service, like WhatsApp / Teams), so the
// phone doesn't freeze the app or cut the microphone when you go Home, open
// another app or lock the screen. Its "Hang up" button calls
// window.allatoneHangUp(). Native side: the AllatoneCall plugin (1.2.1+).
//   setOngoing(kind, info|null)   kind 'call' | 'meet'; info { title, video, since }
//                                 (since: when it was answered / joined, ms → the timer)
//   onNativeHangUp(kind, fn)      what "Hang up" does for that kind
// The website and older app versions (no plugin) do nothing.
// ─────────────────────────────────────────────────────────────

import { Capacitor, registerPlugin } from '@capacitor/core';

const AllatoneCall = registerPlugin('AllatoneCall');
const hasPlugin = () => { try { return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('AllatoneCall'); } catch { return false; } };
export const hasOngoing = () => !!window.AllatoneNative?.ongoing || hasPlugin();
const now = { call: null, meet: null };
const hangers = {};

function push() {
  const cur = now.call || now.meet;
  const on = !!cur; const title = cur?.title || 'Sellspark'; const video = !!cur?.video; const since = cur?.since || 0;
  if (window.AllatoneNative?.ongoing) { try { window.AllatoneNative.ongoing(on, title, video, since); } catch { /* */ } return; }   // tests
  if (hasPlugin()) AllatoneCall.ongoing({ on, title, video, since }).catch(() => {});
}

export function setOngoing(kind, info) {
  const was = now[kind];
  if ((!was && !info) || (was && info && was.title === info.title && !!was.video === !!info.video && (was.since || 0) === (info.since || 0))) return;
  now[kind] = info ? { title: String(info.title || ''), video: !!info.video, since: Number(info.since) || 0 } : null;
  push();
}

export function onNativeHangUp(kind, fn) { hangers[kind] = fn; }

window.allatoneHangUp = () => {
  const kind = now.call ? 'call' : now.meet ? 'meet' : null;
  if (kind && hangers[kind]) { try { hangers[kind](); } catch { /* */ } }
  return !!kind;
};
