// ─────────────────────────────────────────────────────────────
// src/meet/MeetPopout.jsx  —  meetings in their own window (Sellspark for Windows)
// ─────────────────────────────────────────────────────────────
// The desktop app (1.4+) runs a meeting in a separate window, so HRMS stays
// usable in the main window — maximise, full screen or minimise the meeting
// without touching the app.
//   deskMeetings()          the app can do it (window.allatoneDesktop.meeting)
//   <MeetPopoutPill/>       main window: hands the room over once, then shows
//                           "In a meeting · Show · Leave" on every page
//   <MeetWindowPage/>       /meet-window: takes the room and runs it
//                           (MeetingLayer, as everywhere); leaving closes it
// In a browser, or an older app, the meeting stays in the page as before.
// ─────────────────────────────────────────────────────────────

import { useEffect, useState } from 'react';
import { Loader2, PhoneOff, Video } from 'lucide-react';
import { meetingEnded, openMeeting, useMeetSession } from './meetSession';
import useDraggable from '../components/ui/useDraggable';
import { connectChat } from '../chat/chatSocket';
import { useAuth } from '../context/AuthContext';

const desk = () => (typeof window !== 'undefined' ? window.allatoneDesktop : null);
export const isMeetWindow = () => typeof window !== 'undefined' && window.location.pathname === '/meet-window';
export const deskMeetings = () => !!desk()?.meeting?.open && !isMeetWindow();

const handed = new Set();   // rooms already sent to a meeting window

// main window reloaded while a meeting window is open → show the pill again (don't reopen it)
export function restoreMeetWindow() {
  if (!deskMeetings() || !desk().meeting.current) return;
  desk().meeting.current().then((p) => { if (p?.id && !handed.has(p.id)) { handed.add(p.id); openMeeting(p); } }).catch(() => {});
}

export function MeetPopoutPill() {
  const { active } = useMeetSession();
  const drag = useDraggable('meet-pill', !!active);   // move it anywhere; it stays where it's dropped
  useEffect(() => {
    if (!active || handed.has(active.id)) return;
    handed.add(active.id);
    const { id, code, info, conn, choices } = active;
    desk().meeting.open(JSON.parse(JSON.stringify({ id, code, info, conn, choices })));
  }, [active]);
  useEffect(() => desk()?.meeting?.onClosed((id) => meetingEnded(id)), []);
  if (!active) return null;
  return (
    <div ref={drag.ref} {...drag.handlers} style={drag.style} role="status" aria-label="Meeting in its own window" title="Drag to move"
      className={`fixed right-4 top-4 z-[110] flex items-center gap-2 rounded-2xl bg-[#111] py-1.5 pl-3 pr-1.5 text-[0.8125rem] text-white shadow-2xl ring-1 ring-white/15 ${drag.cls}`}>
      <span className="relative flex h-2.5 w-2.5"><span className="absolute inset-0 animate-ping rounded-full bg-emerald-400/60" /><span className="relative h-2.5 w-2.5 rounded-full bg-emerald-400" /></span>
      <span className="max-w-[14rem] truncate font-semibold">{active.info?.title || 'Meeting'}</span>
      <button type="button" onClick={() => desk().meeting.focus()} className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 px-2.5 py-1 font-semibold hover:bg-emerald-700"><Video className="h-3.5 w-3.5" />Show</button>
      <button type="button" onClick={() => desk().meeting.leave()} aria-label="Leave the meeting" title="Leave the meeting" className="rounded-xl p-1.5 text-rose-300 hover:bg-white/10"><PhoneOff className="h-4 w-4" /></button>
    </div>
  );
}

export function MeetWindowPage() {
  const { active, ended } = useMeetSession();
  const { user } = useAuth() || {};
  // the live connection: waiting-room knocks, co-host changes, room chat
  useEffect(() => { if (user?.id) connectChat(user.id); }, [user?.id]);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    document.title = 'Sellspark Connect meeting';
    if (!desk()?.meeting?.payload) { setMissing(true); return; }
    desk().meeting.payload().then((p) => { if (p?.conn?.token) { openMeeting(p); document.title = `${p.info?.title || 'Meeting'} · Sellspark Connect`; } else setMissing(true); }).catch(() => setMissing(true));
  }, []);
  // left the room → the app closes this window
  useEffect(() => { if (ended) desk()?.meeting?.ended(); }, [ended]);
  if (missing) return <div className="flex h-[100dvh] items-center justify-center bg-[#111] p-6 text-center text-white/80">This window shows a meeting opened from Sellspark. Join meetings from Sellspark Connect.</div>;
  return <div className="flex h-[100dvh] items-center justify-center bg-[#111]">{!active && <Loader2 className="h-8 w-8 animate-spin text-emerald-400" />}</div>;
}
