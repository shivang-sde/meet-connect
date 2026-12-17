// ─────────────────────────────────────────────────────────────
// src/meet/meetSession.js  —  the meeting you're in, above every page
// ─────────────────────────────────────────────────────────────
// The /meet/<code> page does the "before joining" steps, then hands the
// room over here. The room itself (MeetingLayer in MeetPage.jsx) is
// mounted once in App, so it keeps running while you move around — chat,
// schedule a meeting, anything — like a Sellspark Connect call.
//   openMeeting({ code, info, conn, choices })   join (replaces any other)
//   setMeetMinimized(bool)                       full screen ↔ small window
//   meetingEnded(id)                             that room disconnected
//   rejoinMeeting(id, patch)                     the connection dropped: the same
//                                                room again on a new connection
//   updateMeeting(id, patch)                     change the session, same connection
//   useMeetSession()                             { active, minimized, ended }
// No LiveKit code here, so the app doesn't load video code until needed.
// ─────────────────────────────────────────────────────────────

import { useEffect, useState } from 'react';

let state = { active: null, minimized: false, ended: null };
const subs = new Set();
function set(patch) { state = { ...state, ...patch }; subs.forEach((fn) => fn(state)); }

export function useMeetSession() {
  const [s, setS] = useState(state);
  useEffect(() => { subs.add(setS); setS(state); return () => subs.delete(setS); }, []);
  return s;
}
export const meetSession = () => state;

export function openMeeting(session) { set({ active: session, minimized: false, ended: null }); }
export function setMeetMinimized(v) { if (state.active) set({ minimized: !!v }); }
export function rejoinMeeting(id, patch = {}) {
  if (!state.active || state.active.id !== id) return;
  set({ active: { ...state.active, ...patch, id: Date.now(), rejoins: (state.active.rejoins || 0) + 1 } });
}
export function updateMeeting(id, patch) {
  if (state.active && state.active.id === id) set({ active: { ...state.active, ...patch } });
}
export function meetingEnded(id) {
  if (!state.active || (id && state.active.id !== id)) return;   // an older room closing after a newer one opened
  const code = state.active.code;
  set({ active: null, minimized: false, ended: { code, at: Date.now() } });
}
