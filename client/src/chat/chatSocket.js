// ─────────────────────────────────────────────────────────────
// src/chat/chatSocket.js  —  the one live connection for Sellspark Connect
// ─────────────────────────────────────────────────────────────
// Opened once you're signed in (any page — so the unread badge and
// "new message" pop-ups work everywhere), closed on sign-out.
// It signs in with the same HRMS cookie; when the login has expired it
// refreshes it (like every API call) and reconnects.
//   onChat(event, fn)  listen (message:new, message:update, read, typing,
//                      presence, conversation:update, conversation:removed,
//                      connected) — returns an "unsubscribe"
//   chatEmit(event, data, ack)
//   useChatUnread()    total unread messages (badge)
// ─────────────────────────────────────────────────────────────

import { useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import api from '../api/axios';

let socket = null;
let userId = null;
const handlers = new Map();   // event → Set(fn)

function fire(event, data) {
  for (const fn of handlers.get(event) || []) { try { fn(data); } catch { /* a listener failed — ignore */ } }
}

export function connectChat(uid) {
  if (socket && userId === uid) return socket;
  disconnectChat();
  userId = uid;
  const base = import.meta.env.VITE_API_URL ? new URL(import.meta.env.VITE_API_URL, window.location.href).origin : undefined;
  socket = io(base, { path: '/api/socket', withCredentials: true, transports: ['websocket', 'polling'], reconnectionDelay: 1000, reconnectionDelayMax: 5000 });   // back quickly (a running call waits 30 s for it)
  socket.onAny((event, data) => fire(event, data));
  socket.on('connect', () => { socket.emit('call:caps', { group: 2 }); fire('connected', true); });   // this app can take part in group calls
  socket.on('disconnect', () => fire('connected', false));
  let refreshing = false;
  socket.on('connect_error', async (err) => {
    if (err?.message === 'expired' && !refreshing) {
      refreshing = true;
      try { await api.post('/auth/refresh'); socket.connect(); } catch { /* signed out */ } finally { refreshing = false; }
    }
  });
  return socket;
}

export function disconnectChat() {
  if (socket) { fire('connected', false); fire('chat:closed', true); socket.removeAllListeners(); socket.disconnect(); }   // listeners (a running call) hear it end
  socket = null; userId = null;
}

export const chatConnected = () => !!socket?.connected;
export const chatUserId = () => userId;

export function onChat(event, fn) {
  if (!handlers.has(event)) handlers.set(event, new Set());
  handlers.get(event).add(fn);
  return () => handlers.get(event)?.delete(fn);
}

export function chatEmit(event, data, ack) {
  if (!socket) return;
  if (ack) socket.emit(event, data, ack); else socket.emit(event, data);
}

// Total unread (not muted) — refreshed on new messages and reads
// Sellspark Connect counts: unread messages · meetings live now · missed calls
// not yet seen · Activity. Every 30 s and whenever something happens.
const NO_COUNTS = { unread: 0, chats: 0, meetings: 0, calls: 0, activity: 0, total: 0 };
export function useConnectCounts() {
  const [c, setC] = useState(NO_COUNTS);
  useEffect(() => {
    let live = true;
    const load = () => api.get('/chat/unread').then((r) => { if (live) setC({ ...NO_COUNTS, ...r.data.data }); }).catch(() => {});
    load();
    let t = null;
    const soon = (ms = 400) => { clearTimeout(t); t = setTimeout(load, ms); };
    const offs = [onChat('message:new', (m) => { if (m.senderId !== userId || m.kind === 'call') soon(m.kind === 'call' ? 1200 : 400); }), onChat('read', (r) => { if (r.userId === userId) soon(); }),
      onChat('chat:refresh-unread', soon), onChat('connected', soon), ...['meet:ring', 'meet:soon', 'meet:knock', 'meet:started'].map((e) => onChat(e, () => soon(1200)))];
    const ev = () => soon(200);
    window.addEventListener('chat-activity-read', ev); window.addEventListener('chat-calls-seen', ev);
    const iv = setInterval(load, 30000);
    return () => { live = false; clearTimeout(t); clearInterval(iv); offs.forEach((off) => off()); window.removeEventListener('chat-activity-read', ev); window.removeEventListener('chat-calls-seen', ev); };
  }, []);
  return c;
}
export function useChatUnread() { return useConnectCounts().unread; }
