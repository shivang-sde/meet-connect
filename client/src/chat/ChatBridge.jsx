// ─────────────────────────────────────────────────────────────
// src/chat/ChatBridge.jsx  —  keeps Sellspark Connect connected everywhere
// ─────────────────────────────────────────────────────────────
// Mounted once (App). Signed in → open the live connection; signed out →
// close it. A new message while you're on another page → a small pop-up
// (click to open the chat); with the window in the background and
// desktop notifications allowed → a system notification instead.
// ─────────────────────────────────────────────────────────────

import { isLockedChat } from '../api/chatUnlock';
import { refreshLockInfo } from './ChatLock';
import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { useAuth } from '../context/AuthContext';
import { connectChat, disconnectChat, onChat } from './chatSocket';
import { watchIdle } from './presence';
import { callState, hangUp, ringtone } from './calls';
import { alertCallsApi, meetApi } from '../api/endpoints';
import { meetSession } from '../meet/meetSession';
import { installNativeBack } from '../native/back';
import { installNativeOpen } from '../native/open';

// meetings I was just rung into (code → time): one pop-up per meeting, not
// a ring + "started a meeting" + a chat pop-up for the same thing
const rang = new Map();
// meeting rings on screen now: code → answer(accepted, busy). Only the first rings out
// loud; one that comes while another rings, or while I'm in a meeting / call, is
// "call waiting" (no ringtone). Joining one declines the others as busy.
const ringing = new Map();
// alert calls ringing now (URL down / urgent broadcast): id → finish()
const alertRings = new Map();
const rangFor = (code) => !!code && Date.now() - (rang.get(code) || 0) < 20000;

// Connect is the whole app: every chat opens in /chatapp
export const chatHome = () => '/chatapp';
const onChatPage = (path) => /^\/(chat|chatapp|portal\/chat|intern\/chat)(\/|$)/.test(path);

export default function ChatBridge() {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  // Sellspark for Android: its Back button: close a pop-up / chat, go back, Home — leave the app only from Home
  useEffect(() => installNativeBack(navigate), [navigate]);
  // …and links from its notifications / ringing screen open in the page (no reload)
  useEffect(() => installNativeOpen(navigate), [navigate]);

  useEffect(() => {
    if (user?.id) { connectChat(user.id); refreshLockInfo(); } else disconnectChat();
  }, [user?.id]);
  useEffect(() => (user?.id ? watchIdle() : undefined), [user?.id]);

  useEffect(() => {
    if (!user?.id) return undefined;
    return onChat('message:new', (m) => {
      if (m.senderId === user.id || m.kind === 'system') return;
      if (m.kind === 'meeting' && rangFor(m.meeting?.code)) return;   // the ring pop-up says it already
      const path = window.location.pathname;
      if (onChatPage(path) && !document.hidden) return;   // the chat page shows it
      const text = isLockedChat(m.conversationId) ? '🔒 New message in a locked chat'
        : m.kind === 'voice' ? '🎤 Voice message' : m.body ? m.body.slice(0, 120) : `📎 ${m.attachments.length} file${m.attachments.length === 1 ? '' : 's'}`;
      const who = m.sender?.name || 'New message';
      const open = () => navigate(`${chatHome(user)}?c=${m.conversationId}`);
      if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
        try { const n = new Notification(who, { body: text, icon: '/icons/chat-192.png', tag: `chat-${m.conversationId}` }); n.onclick = () => { window.focus(); open(); n.close(); }; } catch { /* not allowed here */ }
        return;
      }
      if (onChatPage(path)) return;
      toast((t) => (
        <button type="button" onClick={() => { toast.dismiss(t.id); open(); }} className="flex max-w-xs items-start gap-3 text-left">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-emerald-500 to-teal-600 text-[0.8125rem] font-bold text-white">{who.split(' ').map((w) => w[0]).slice(0, 2).join('').toUpperCase()}</span>
          <span className="min-w-0"><span className="block text-[0.875rem] font-semibold text-slate-900">{who}</span><span className="block truncate text-[0.8125rem] text-slate-600">{text}</span></span>
        </button>
      ), { duration: 5000, id: `chat-${m.conversationId}` });
    });
  }, [user, location.pathname, navigate]);

  // a meeting started in one of my chats / a meeting starting soon → pop-up with Join
  useEffect(() => {
    if (!user?.id) return undefined;
    const pop = (title, sub, code) => toast((t) => (
      <span className="flex max-w-xs items-center gap-3">
        <span className="min-w-0 flex-1"><span className="block text-[0.875rem] font-semibold text-slate-900">{title}</span><span className="block truncate text-[0.8125rem] text-slate-600">{sub}</span></span>
        <button type="button" onClick={() => { toast.dismiss(t.id); navigate(`/meet/${code}`); }} className="shrink-0 rounded-lg bg-emerald-600 px-3 py-1.5 text-[0.8125rem] font-semibold text-white hover:bg-emerald-700">Join</button>
      </span>
    ), { duration: 15000, id: `meet-${code}`, icon: '📹' });
    const offs = [
      onChat('meet:started', (m) => { if (!window.location.pathname.startsWith('/meet/') && !rangFor(m.code)) pop(`${m.from.name} started a meeting`, m.title, m.code); }),
      onChat('meet:soon', (m) => { if (!window.location.pathname.startsWith('/meet/')) pop('Meeting starting soon', m.title, m.code); }),
      // someone pulls me into a meeting: ring until Join / Decline (40 s)
      onChat('meet:ring', (m) => {
        if (meetSession().active?.code === m.code) return;   // already in it
        if (rangFor(m.code)) return;                          // one ring per meeting
        rang.set(m.code, Date.now());
        toast.dismiss(`meet-${m.code}`);                      // replaces "started a meeting"…
        if (m.conversationId) toast.dismiss(`chat-${m.conversationId}`);   // …and the chat pop-up for it
        const id = `ring-${m.code}`;
        let answered = false;
        const other = meetSession().active;
        const inCall = callState().phase !== 'idle';
        const waiting = !!other || inCall || ringing.size > 0;
        const why = other ? 'You’re in another meeting' : inCall ? 'You’re on a call' : 'Another call is ringing';
        // desktop app: also its card on top of everything
        const d = window.allatoneDesktop?.call;
        let offDesk = null;
        if (d) { d.incoming({ id, kind: 'meeting', name: m.from.name, title: m.title, waiting, note: waiting ? why : '', joinLabel: other || inCall ? 'Leave & join' : 'Join' }); offDesk = d.onAction((a) => { if (a.id === id) answer(a.action !== 'decline', waiting && a.action === 'decline'); }); }
        const answer = (accepted, busy = false) => {
          if (answered) return;
          answered = true; ringing.delete(m.code); toast.dismiss(id);
          if (!waiting || accepted) ringtone.stop();
          if (d) { d.clear(id); offDesk?.(); }
          meetApi.ringAnswer(m.code, m.from.id, accepted, busy).catch(() => {});
          if (accepted) {
            for (const decline of [...ringing.values()]) decline(false, true);   // the others: "on another call"
            if (callState().phase !== 'idle') hangUp();                         // a 1:1 call ends when I join the meeting
            navigate(`/meet/${m.code}`);
          }
        };
        ringing.set(m.code, answer);
        if (!waiting) ringtone.start();
        setTimeout(() => { if (!answered) { answered = true; ringing.delete(m.code); if (!waiting) ringtone.stop(); toast.dismiss(id); if (d) { d.clear(id); offDesk?.(); } } }, 40000);
        if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
          try { const n = new Notification(`${m.from.name} is calling you into a meeting`, { body: m.title, icon: '/icons/chat-192.png', tag: id, requireInteraction: true }); n.onclick = () => { window.focus(); answer(true); n.close(); }; } catch { /* not allowed here */ }
        }
        toast((t) => (
          <span className="flex w-80 max-w-full flex-col gap-3" role="alertdialog" aria-label={`${m.from.name} is calling you into a meeting`}>
            <span className="flex items-center gap-3">
              <span className={`relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white ${waiting ? 'bg-amber-500' : 'bg-emerald-600'}`}>{!waiting && <span className="absolute inset-0 animate-ping rounded-full bg-emerald-400/40" />}📹</span>
              <span className="min-w-0">
                {waiting && <span className="block text-[0.6875rem] font-bold uppercase tracking-wide text-amber-700">Call waiting · {why}</span>}
                <span className="block text-[0.9375rem] font-bold text-slate-900">{m.from.name} is calling you{m.fromCall ? ' — the call is now a meeting' : ' into a meeting'}</span><span className="block truncate text-[0.8125rem] text-slate-600">{m.title}</span>
              </span>
            </span>
            <span className="flex justify-end gap-2">
              <button type="button" onClick={() => answer(false, waiting)} className="rounded-lg border border-slate-200 px-3 py-1.5 text-[0.8125rem] font-semibold text-slate-700 hover:bg-slate-50">{waiting ? 'Busy' : 'Decline'}</button>
              <button type="button" onClick={() => answer(true)} className="rounded-lg bg-emerald-600 px-4 py-1.5 text-[0.8125rem] font-semibold text-white hover:bg-emerald-700">{other || inCall ? 'Leave & join' : 'Join'}</button>
            </span>
          </span>
        ), { duration: 40000, id });
      }),
      onChat('meet:ring:answer', (a) => toast(a.accepted ? `${a.name} is joining` : a.busy ? `${a.name} is on another call` : `${a.name} can’t join right now`, { icon: a.accepted ? '✅' : a.busy ? '📵' : '🙅' })),
    ];
    return () => offs.forEach((o) => o());
  }, [user?.id, navigate]);

  // alert call (a project URL went down / an urgent broadcast): rings like a call —
  // Acknowledge (I'm on it) · Join incident room · Dismiss; someone else acknowledging stops it
  useEffect(() => {
    if (!user?.id) return undefined;
    const offs = [
      onChat('alert:ring', (a) => {
        if (alertRings.has(a.id)) return;
        const id = `alert-${a.id}`;
        const monitor = a.kind === 'monitor';
        const reminder = a.kind === 'reminder';
        const notice = a.kind === 'notify';   // any other alert set to ring (ticket, leave, …)
        const busy = !!meetSession().active || callState().phase !== 'idle';
        const d = window.allatoneDesktop?.call;
        let done = false; let offDesk = null;
        const finish = () => {
          if (done) return;
          done = true; alertRings.delete(a.id); toast.dismiss(id);
          if (!busy) ringtone.stop();
          if (d) { d.clear(id); offDesk?.(); }
        };
        const fail = (e, text) => toast.error(e?.response?.data?.message || text);
        const ack = () => { finish(); return alertCallsApi.ack(a.id).then(() => (notice ? null : toast.success(reminder ? 'Reminder done' : 'Acknowledged — the team can see you’re on it'))).catch((e) => fail(e, 'Could not acknowledge')); };
        const join = () => { finish(); alertCallsApi.join(a.id).then((r) => navigate(`/meet/${r.data.data.meetingCode}`)).catch((e) => fail(e, 'Could not open the incident room')); };
        const dismiss = () => { finish(); alertCallsApi.decline(a.id).catch(() => {}); };
        const openIt = () => { ack(); navigate(a.link || `/alert-call/${a.id}`); };
        const snooze = () => { finish(); alertCallsApi.snooze(a.id, 10).then((r) => toast.success(r.data.message, { icon: '⏰' })).catch((e) => fail(e, 'Could not snooze')); };
        alertRings.set(a.id, finish);
        if (d) {
          d.incoming({ id, kind: 'meeting', name: monitor ? '🔴 Alert — site down' : reminder ? '⏰ Reminder' : notice ? '🔔 Alert' : '🚨 Urgent', title: a.title, waiting: busy, note: busy ? 'You’re in a call' : '', joinLabel: reminder ? 'Done' : notice ? 'Open' : 'Acknowledge' });
          offDesk = d.onAction((x) => { if (x.id !== id) return; if (x.action === 'decline') (reminder ? snooze : dismiss)(); else if (reminder) ack(); else if (notice) openIt(); else { ack(); navigate(`/alert-call/${a.id}`); } });
        }
        if (!busy) ringtone.start();
        setTimeout(finish, 40000);   // no answer: it rings again later (server)
        if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
          try { const n = new Notification(monitor ? `🔴 ${a.title}` : `🚨 ${a.title}`, { body: a.body || 'Acknowledge if you’re on it', icon: '/icons/chat-192.png', tag: id, requireInteraction: true }); n.onclick = () => { window.focus(); finish(); navigate(`/alert-call/${a.id}`); n.close(); }; } catch { /* not allowed here */ }
        }
        toast(() => (
          <span className="flex w-80 max-w-full flex-col gap-3" role="alertdialog" aria-label={`Alert call: ${a.title}`}>
            <span className="flex items-center gap-3">
              <span className={`relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white ${monitor ? 'bg-rose-600' : 'bg-amber-500'}`}><span className="absolute inset-0 animate-ping rounded-full bg-rose-400/40" />{monitor ? '🔴' : reminder ? '⏰' : notice ? '🔔' : '🚨'}</span>
              <span className="min-w-0">
                <span className="block text-[0.6875rem] font-bold uppercase tracking-wide text-rose-700">{monitor ? 'Alert call · site down' : a.kind === 'test' ? 'Test alert call' : reminder ? 'Reminder' : notice ? 'Alert' : 'Urgent announcement'}</span>
                <span className="block text-[0.9375rem] font-bold text-slate-900">{a.title}</span>
                {a.body && <span className="block truncate text-[0.8125rem] text-slate-600">{a.body}</span>}
              </span>
            </span>
            {notice ? (
              <span className="flex justify-end gap-2">
                <button type="button" onClick={dismiss} className="rounded-lg border border-slate-200 px-3 py-1.5 text-[0.8125rem] font-semibold text-slate-700 hover:bg-slate-50">Dismiss</button>
                <button type="button" onClick={openIt} className="rounded-lg bg-blue-600 px-4 py-1.5 text-[0.8125rem] font-semibold text-white hover:bg-blue-700">Open</button>
              </span>
            ) : reminder ? (
              <span className="flex justify-end gap-2">
                <button type="button" onClick={snooze} className="rounded-lg border border-slate-200 px-3 py-1.5 text-[0.8125rem] font-semibold text-slate-700 hover:bg-slate-50">Snooze 10 min</button>
                <button type="button" onClick={ack} className="rounded-lg bg-emerald-600 px-4 py-1.5 text-[0.8125rem] font-semibold text-white hover:bg-emerald-700">Done</button>
              </span>
            ) : (
            <span className="flex justify-end gap-2">
              <button type="button" onClick={dismiss} className="rounded-lg border border-slate-200 px-3 py-1.5 text-[0.8125rem] font-semibold text-slate-700 hover:bg-slate-50">Dismiss</button>
              <button type="button" onClick={join} className="rounded-lg border border-blue-200 px-3 py-1.5 text-[0.8125rem] font-semibold text-blue-700 hover:bg-blue-50">Join room</button>
              <button type="button" onClick={ack} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-[0.8125rem] font-semibold text-white hover:bg-emerald-700">Acknowledge</button>
            </span>
            )}
          </span>
        ), { duration: 40000, id });
      }),
      onChat('alert:stop', (x) => {
        const finish = alertRings.get(x.id);
        if (!finish) return;
        finish();
        if (x.by) toast(`${x.by} is on it`, { icon: '✅' });
      }),
    ];
    return () => offs.forEach((o) => o());
  }, [user?.id, navigate]);

  return null;
}
