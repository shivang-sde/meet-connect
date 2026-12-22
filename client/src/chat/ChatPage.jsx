// ─────────────────────────────────────────────────────────────
// src/chat/ChatPage.jsx  —  Sellspark Connect
// ─────────────────────────────────────────────────────────────
// Used in HRMS (/chat, /intern/chat), the client / vendor portal
// (/portal/chat) and the standalone app (/chatapp, which adds its own
// left rail and top bar — see ChatApp.jsx).
// Sections (?tab=): chats (default) · meetings · calls · contacts · files.
// Inside HRMS a row of section tabs sits on top.
//   chats   your chats: search, All / Unread / Groups / Channels, new chat ·
//           group · channel; the open chat has tabs Chat · Files ·
//           Meetings · Links; messages Teams-style (picture, name, time),
//           file cards (view / download), meeting cards with Join, voice
//           notes, reactions, read ticks, typing, online
//   right   start a meeting, quick actions, upcoming meetings (wide screens)
// ?c=<id> opens a chat (notifications link here). Live updates come
// through chat/chatSocket.js.
// ─────────────────────────────────────────────────────────────

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import {
  Archive, ArchiveRestore, ArrowDown, ArrowLeft, AtSign, Lock, LockOpen, Camera, Forward, Bell, BellOff, BellRing, CalendarDays, Check, CheckCheck, Copy, Eye, FileText, FolderOpen, Hash, Loader2, LogOut,
  MessageSquare, MessageSquarePlus, Mic, MoreHorizontal, Paperclip, Pencil, Phone, PhoneIncoming, PhoneMissed, PhoneOutgoing, Pin, PinOff, Plus,
  Reply, Search, Send, Shield, Smile, Trash2, UserPlus, Users, Video, X, Download, MessageSquareReply, AlarmClock, FolderInput, FolderMinus, FolderPlus, ListChecks, Star, StarOff } from 'lucide-react';
import { chatApi, meetApi } from '../api/endpoints';
import { MeetingDetail, MeetingsList, AllRecordings } from '../meet/MeetingsPanel';
import { chatEmit, onChat, useConnectCounts } from './chatSocket';
import { CallDetails } from './CallPeople';
import { FolderDialog, FolderRow, MoveMenu, toneOf } from './ChatFolders';
import RemindersView from './RemindersView';
import { startCall } from './calls';
import { statusText } from './presence';
import { Avatar, EMOJI, KindTag, PICKER, RichText, clock, dayLabel, err, fullStamp, istDay, seen, size, timeShort } from './chatShared';
import { ForwardDialog, Modal, PeoplePicker } from './pickers';
import CameraCapture from './CameraCapture';
import { LockGate, PinDialog, refreshLockInfo } from './ChatLock';
import { lockAgain, useChatLock } from '../api/chatUnlock';
import { ActivityView, CallsView, ContactsView, ConvFiles, ConvLinks, ConvMeetings, FeatureCards, FileCard, FilesView, RightPanel, StorageMeter, isImage, meetingWhen, useActivityUnread } from './ChatViews';

const CARD = 'rounded-2xl border border-slate-200/80 bg-white shadow-card';
export const SECTIONS = [['chats', 'Chats', MessageSquare], ['meetings', 'Meetings', CalendarDays], ['recordings', 'Recordings', Video], ['calls', 'Calls', Phone], ['activity', 'Activity', Bell], ['contacts', 'Contacts', Users], ['files', 'Files', FolderOpen], ['reminders', 'Reminders', AlarmClock]];
// Calendar (hour by hour: meetings, planned tasks, shifts) — staff only
const STAFF_ONLY = new Set(['reminders']);   // (the Calendar section is in Sellspark HRMS)
const FILTERS = [['all', 'All'], ['online', 'Online'], ['unread', 'Unread'], ['starred', 'Starred'], ['group', 'Groups'], ['channel', 'Channels'], ['archived', 'Archived'], ['locked', 'Locked']];

// A pop-up (emoji grid, reactions) closes on a click outside it or Esc
function useDismiss(open, close) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const down = (e) => { if (!ref.current?.contains(e.target)) close(); };
    const key = (e) => { if (e.key === 'Escape') close(); };
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key);
    return () => { window.removeEventListener('pointerdown', down, true); window.removeEventListener('keydown', key); };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  return ref;
}

// a starred message clicked: its chat opens and scrolls to it (when it's in the loaded page)
const jumpTo = { id: null };

function useFillHeight(ref, standalone) {
  const [h, setH] = useState(null);
  useLayoutEffect(() => {
    const fit = () => { if (!ref.current) return; setH(Math.max(460, window.innerHeight - ref.current.getBoundingClientRect().top - (standalone ? 0 : 16))); };
    fit(); window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [ref, standalone]);
  return h;
}

export default function ChatPage({ standalone = false, search, onSearch }) {
  const [params, setParams] = useSearchParams();
  const tab = SECTIONS.some(([k]) => k === params.get('tab')) ? params.get('tab') : 'chats';
  const activeId = tab === 'chats' ? params.get('c') : null;
  const meetCode = tab === 'meetings' ? params.get('meet') : null;
  // the list filter lives in the address (?filter=) so the app's rail can set it; opening a chat keeps it
  const open = useCallback((id) => setParams((p) => { const n = new URLSearchParams(); if (id) n.set('c', id); if (p.get('filter')) n.set('filter', p.get('filter')); return n; }), [setParams]);
  const openMeet = useCallback((code) => setParams(code ? { tab: 'meetings', meet: code } : { tab: 'meetings' }), [setParams]);
  const section = useCallback((k) => setParams(k === 'chats' ? {} : { tab: k }), [setParams]);
  const [meetTick, setMeetTick] = useState(0);
  const [me, setMe] = useState(null);
  const [convs, setConvs] = useState(null);
  const [rowMenu, setRowMenu] = useState(null);   // { c, x, y } — the chat list's ⋯ / right-click / long-press menu
  // my chat folders (private): folders at the top of the list, chats inside; select chats → Move to folder
  const [folders, setFolders] = useState([]);
  const [openFolders, setOpenFolders] = useState(() => { try { return new Set(JSON.parse(localStorage.getItem('connect.openFolders') || '[]')); } catch { return new Set(); } });
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState(() => new Set());
  const [moveFor, setMoveFor] = useState(null);       // [conversationIds] → MoveMenu
  const [folderDialog, setFolderDialog] = useState(null);   // { folder? , ids? }
  const loadFolders = useCallback(() => chatApi.folders().then((r) => setFolders(r.data.data)).catch(() => setFolders([])), []);
  useEffect(() => { loadFolders(); }, [loadFolders]);
  const toggleFolder = (id) => setOpenFolders((o) => { const n = new Set(o); if (n.has(id)) n.delete(id); else n.add(id); try { localStorage.setItem('connect.openFolders', JSON.stringify([...n])); } catch { /* private window */ } return n; });
  const pick = (id) => setPicked((x) => { const n = new Set(x); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const endSelect = () => { setSelecting(false); setPicked(new Set()); };
  const foldersSaved = (list) => { setFolders(list); setMoveFor(null); setFolderDialog(null); endSelect(); };
  async function takeOut(ids) {
    try { let last; for (const id of ids) last = await chatApi.takeOutOfFolder(id); toast.success(ids.length > 1 ? `${ids.length} chats taken out of their folders` : last.data.message); setFolders(last.data.data.folders); endSelect(); }
    catch (x) { toast.error(err(x, 'Could not take it out')); }
  }
  async function deleteFolder(f) {
    if (!window.confirm(`Delete the folder “${f.name}”? Its chats go back to your list.`)) return;
    try { const r = await chatApi.deleteFolder(f.id); toast.success(r.data.message); setFolders(r.data.data.folders); } catch (x) { toast.error(err(x, 'Could not delete the folder')); }
  }
  const filter = ['online', 'unread', 'starred', 'group', 'channel', 'archived', 'locked'].includes(params.get('filter')) ? params.get('filter') : 'all';
  const setFilter = (f) => setParams((p) => { const n = new URLSearchParams(p); if (f === 'all') n.delete('filter'); else n.set('filter', f); return n; });
  const [qOwn, setQOwn] = useState('');
  const q = search ?? qOwn;
  const setQ = onSearch ?? setQOwn;
  const [found, setFound] = useState(null);   // message search results
  const [starredMsgs, setStarredMsgs] = useState(null);   // my starred messages (the Starred filter)
  const [people, setPeople] = useState(null); // people found by the search (to start a chat)
  const [presence, setPresence] = useState({});
  const [typing, setTyping] = useState({});   // convId → { userId: until }
  const [dialog, setDialog] = useState(null);
  const rootRef = useRef(null);
  const height = useFillHeight(rootRef, standalone);
  const activeRef = useRef(activeId);
  activeRef.current = activeId;
  // typing in the standalone app's top search → the chat list
  useEffect(() => { if (search && tab !== 'chats') section('chats'); }, [search]); // eslint-disable-line react-hooks/exhaustive-deps

  const lock = useChatLock();
  const [pinFor, setPinFor] = useState(null);   // { c } — set a chat PIN first, then lock c (or { change: true })
  useEffect(() => { refreshLockInfo(); }, []);
  const load = useCallback(() => chatApi.conversations().then((r) => { setMe(r.data.data.me); setConvs(r.data.data.conversations); }).catch((e) => { toast.error(err(e, 'Could not load chats')); setConvs([]); }), []);
  useEffect(() => { load(); }, [load]);
  const gone = useRef(new Set());   // ids that couldn't be fetched (not a member / no such chat)
  // a group member → their 1:1 chat; a message → "Reply privately" (the quote waits in that chat's message box)
  const [pendingReply, setPendingReply] = useState(null);   // { convId, msg }
  const refreshOne = useCallback((id) => chatApi.conversation(id).then((r) => setConvs((cs) => {
    const c = r.data.data; if (!c) { gone.current.add(id); return cs; }
    gone.current.delete(id);
    const rest = (cs || []).filter((x) => x.id !== id);
    return sortConvs([c, ...rest]);
  })).catch(() => { gone.current.add(id); setConvs((cs) => (cs && cs.some((x) => x.id === id) ? cs.filter((x) => x.id !== id) : cs)); }), []);
  const askPresence = useCallback((ids) => { if (ids.length) chatEmit('presence:ask', ids, (map) => setPresence((p) => ({ ...p, ...map }))); }, []);

  // who's online (direct chats)
  useEffect(() => {
    if (!convs) return;
    askPresence(convs.filter((c) => c.other).map((c) => c.other.id));
  }, [convs?.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // "Online": everyone I can chat with (not only people I already have a chat with), live
  const [everyone, setEveryone] = useState(null);
  useEffect(() => {
    let live = true;
    const load = () => chatApi.people('', 500).then((r) => {
      if (!live) return;
      const list = r.data.data || [];
      setEveryone(list);
      setPresence((p) => ({ ...Object.fromEntries(list.map((x) => [x.id, { online: !!x.online, seenAt: null }])), ...p }));
      askPresence(list.map((x) => x.id));
    }).catch(() => live && setEveryone([]));
    load();
    const t = setInterval(load, 120000);
    return () => { live = false; clearInterval(t); };
  }, [askPresence]);
  // while "Online" is open: ask for everyone's status every 15 s (live updates only come for people I share a chat with)
  useEffect(() => {
    if (filter !== 'online' || !everyone?.length) return undefined;
    const ids = everyone.map((x) => x.id);
    askPresence(ids);
    const t = setInterval(() => askPresence(ids), 15000);
    return () => clearInterval(t);
  }, [filter, everyone, askPresence]);

  // live updates for the list
  useEffect(() => {
    const offs = [
      onChat('message:new', (m) => setConvs((cs) => {
        if (!cs) return cs;
        const c = cs.find((x) => x.id === m.conversationId);
        if (!c) { refreshOne(m.conversationId); return cs; }
        const mine = m.senderId === me?.id;
        const upd = { ...c, last: { id: m.id, text: m.deleted ? 'This message was deleted' : m.kind === 'voice' ? '🎤 Voice message' : m.kind === 'call' ? `📞 ${m.body}` : m.kind === 'meeting' ? `📹 ${m.body}` : m.body || '📎 File', senderId: m.senderId, senderName: m.sender?.name?.split(' ')[0], at: m.createdAt, kind: m.kind },
          lastAt: m.createdAt, unread: mine || activeRef.current === c.id || m.kind === 'system' ? c.unread : c.unread + 1, mentioned: c.mentioned || (!mine && (m.mentions || []).includes(me?.id)) };
        return sortConvs([upd, ...cs.filter((x) => x.id !== c.id)]);
      })),
      onChat('conversation:update', (x) => refreshOne(x.id)),
      onChat('conversation:removed', (x) => { setConvs((cs) => (cs || []).filter((c) => c.id !== x.id)); if (activeRef.current === x.id) { toast('You were removed from that chat'); open(null); } }),
      onChat('read', (r) => { if (r.userId === me?.id) setConvs((cs) => (cs || []).map((c) => (c.id === r.conversationId ? { ...c, unread: 0, mentioned: false } : c))); }),
      onChat('presence', (p) => setPresence((x) => ({ ...x, [p.userId]: { online: p.online, seenAt: p.seenAt || null, status: p.status, until: p.until } }))),
      onChat('typing', (t) => setTyping((x) => ({ ...x, [t.conversationId]: { ...(x[t.conversationId] || {}), [t.userId]: t.stop ? 0 : Date.now() + 4000 } }))),
      onChat('connected', (ok) => { if (ok) load(); }),
    ];
    const tick = setInterval(() => setTyping((x) => { const now = Date.now(); let changed = false; const n = {}; for (const [c, us] of Object.entries(x)) { const keep = Object.fromEntries(Object.entries(us).filter(([, t]) => t > now)); if (Object.keys(keep).length !== Object.keys(us).length) changed = true; if (Object.keys(keep).length) n[c] = keep; } return changed ? n : x; }), 1000);
    return () => { offs.forEach((o) => o()); clearInterval(tick); };
  }, [me?.id, refreshOne, open, load]);

  // message + people search (debounced)
  useEffect(() => {
    if (q.trim().length < 2) { setFound(null); setPeople(null); return undefined; }
    let on = true;
    const t = setTimeout(() => {
      chatApi.search(q.trim()).then((r) => on && setFound(r.data.data)).catch(() => on && setFound([]));
      chatApi.people(q.trim(), 12).then((r) => on && setPeople(r.data.data)).catch(() => on && setPeople([]));
    }, 350);
    return () => { on = false; clearTimeout(t); };
  }, [q]);
  // open (or start) the 1:1 with someone — from search, a group member, or "Reply privately" (msg: the quote waits there)
  async function chatWith(p, msg = null) {
    if (!p?.id) return;
    try { const r = await chatApi.direct(p.id); if (msg) setPendingReply({ convId: r.data.data.id, msg }); await refreshOne(r.data.data.id); open(r.data.data.id); setQ(''); }
    catch (e) { toast.error(err(e, `Could not start a chat with ${p.name || 'them'}`)); }
  }

  const active = convs?.find((c) => c.id === activeId) || null;
  useEffect(() => { if (convs && activeId && !active && !gone.current.has(activeId)) refreshOne(activeId); }, [convs, activeId, active, refreshOne]);
  useEffect(() => { if (convs && activeId && !active && gone.current.has(activeId)) { toast('That chat isn’t available to you'); open(null); } }, [convs, activeId, active]);   // eslint-disable-line react-hooks/exhaustive-deps

  const isOn = (id) => !!presence[id]?.online;
  const onlinePeople = (everyone || []).filter((p) => isOn(p.id));
  const onlineShown = onlinePeople.filter((p) => !q.trim() || `${p.name} ${p.designation || ''} ${p.company || ''}`.toLowerCase().includes(q.trim().toLowerCase()));
  // archived / locked chats only under their own chip (locked ones after the PIN)
  const shown = useMemo(() => (convs || []).filter((c) => filter !== 'online'
    && (filter === 'locked' ? c.locked && lock.unlocked : filter === 'archived' ? c.archived && !c.locked : !c.archived && !c.locked && (filter === 'all' || (filter === 'unread' ? c.unread > 0 : filter === 'starred' ? c.starred : c.kind === filter)))
    && (!q.trim() || c.name?.toLowerCase().includes(q.trim().toLowerCase()) || c.other?.company?.toLowerCase().includes(q.trim().toLowerCase()))), [convs, filter, q, lock.unlocked]);
  const folderOf = useMemo(() => Object.fromEntries(folders.flatMap((f) => f.conversationIds.map((id) => [id, f]))), [folders]);
  const useFolders = filter === 'all' && folders.length > 0;
  const folderView = useMemo(() => {
    if (!useFolders) return [];
    const qn = q.trim().toLowerCase();
    const live = (convs || []).filter((c) => !c.archived && !c.locked);
    return folders.map((f) => {
      const inside = live.filter((c) => folderOf[c.id]?.id === f.id);
      const nameHit = !!qn && f.name.toLowerCase().includes(qn);
      const chats = !qn || nameHit ? inside : inside.filter((c) => shown.some((x) => x.id === c.id));
      return { f, chats, all: inside, nameHit, open: !!qn || openFolders.has(f.id) };
    }).filter((v) => !qn || v.nameHit || v.chats.length)
      .sort((a, b) => (qn ? Number(b.nameHit) - Number(a.nameHit) : 0));
  }, [useFolders, folders, convs, q, shown, folderOf, openFolders]);
  const loose = useFolders ? shown.filter((c) => !folderOf[c.id]) : shown;
  useEffect(() => { if (filter === 'starred') chatApi.starred().then((r) => setStarredMsgs(r.data.data)).catch(() => setStarredMsgs([])); }, [filter, lock.unlocked]);
  const starredShown = (starredMsgs || []).filter((m) => !q.trim() || `${m.body || ''} ${m.sender?.name || ''}`.toLowerCase().includes(q.trim().toLowerCase()));
  const convName = (id) => { const c = (convs || []).find((x) => x.id === id); return c ? `${c.kind === 'channel' ? '#' : ''}${c.name}` : 'A chat'; };
  async function unstarMsg(m) { try { await chatApi.starMessage(m.id, false); setStarredMsgs((l) => l.filter((x) => x.id !== m.id)); } catch (x) { toast.error(err(x, 'Could not unstar')); } }
  const archivedCount = (convs || []).filter((c) => c.archived && !c.locked).length;
  const lockedCount = (convs || []).filter((c) => c.locked).length;
  // people you have no chat with yet (anyone already in the list shows there)
  const newPeople = (people || []).filter((p) => !(convs || []).some((c) => c.kind === 'direct' && c.other?.id === p.id)).slice(0, 8);
  const unreadChats = (convs || []).filter((c) => c.unread > 0 && !c.muted && !c.locked && !c.archived).length;
  const activityUnread = useActivityUnread();
  const counts = useConnectCounts();
  const badge = { chats: unreadChats, meetings: counts.meetings, calls: counts.calls, activity: activityUnread };
  const staff = me?.kind === 'staff';
  const withPresence = (c) => (c?.other ? { ...c, online: presence[c.other.id]?.online ?? c.online, seenAt: presence[c.other.id]?.seenAt, status: presence[c.other.id]?.status, until: presence[c.other.id]?.until } : c);
  const typingNames = (c) => {
    const us = Object.keys(typing[c.id] || {}).filter((u) => u !== me?.id);
    if (!us.length) return '';
    if (c.kind === 'direct') return 'typing…';
    const names = us.map((u) => c.members?.find((m) => m.id === u)?.name?.split(' ')[0]).filter(Boolean);
    return names.length ? `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} typing…` : 'typing…';
  };
  const askNotify = 'Notification' in window && Notification.permission === 'default';
  const listed = tab === 'chats' || tab === 'meetings';

  // one chat in the list (main list and inside folders)
  const renderRow = (c0) => {
                        const c = withPresence(c0);
                        const on = c.id === activeId;
                        const t = typingNames(c);
                        return (
                          <li key={c.id} className="group/row relative">
                            <button type="button" onClick={() => (selecting ? pick(c.id) : open(c.id))} onContextMenu={(e) => { e.preventDefault(); setRowMenu({ c, x: e.clientX, y: e.clientY }); }} aria-current={on ? 'true' : undefined} aria-pressed={selecting ? picked.has(c.id) : undefined} className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition ${selecting && picked.has(c.id) ? 'bg-blue-50/70' : on ? 'bg-blue-50 ring-1 ring-blue-100' : 'hover:bg-slate-50'}`}>
                              {selecting && <span aria-hidden="true" className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border-2 ${picked.has(c.id) ? 'border-blue-600 bg-blue-600 text-white' : 'border-slate-300 bg-white'}`}>{picked.has(c.id) && <Check className="h-3.5 w-3.5" />}</span>}
                              <Avatar conv={c} status={c.kind === 'direct' ? c.status : undefined} online={c.kind === 'direct' ? !!c.online : undefined} />
                              <span className="min-w-0 flex-1">
                                <span className="flex items-center gap-1.5">
                                  <span className={`min-w-0 flex-1 truncate text-[0.9375rem] ${c.unread ? 'font-bold text-slate-900' : 'font-semibold text-slate-800'}`}>{c.kind === 'channel' ? `# ${c.name}` : c.name}</span>
                                  <span title={fullStamp(c.lastAt)} className={`shrink-0 text-[0.6875rem] sm:group-hover/row:invisible ${c.unread ? 'font-semibold text-blue-700' : 'text-slate-400'}`}>{timeShort(c.lastAt)}</span>
                                </span>
                                <span className="mt-0.5 flex items-center gap-1.5">
                                  <span className={`min-w-0 flex-1 truncate text-[0.8125rem] ${t ? 'font-semibold text-blue-600' : c.unread ? 'text-slate-700' : 'text-slate-500'}`}>
                                    {t || (c.last ? `${c.kind !== 'direct' && c.last.senderName && c.last.kind !== 'system' ? `${c.last.senderId === me?.id ? 'You' : c.last.senderName}: ` : c.last.senderId === me?.id && c.last.kind !== 'system' ? 'You: ' : ''}${c.last.text}` : c.other?.company || c.description || 'No messages yet')}
                                  </span>
                                  {c.muted && <BellOff className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-label="Muted" />}
                                  {c.starred && <Star className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-500" aria-label="Starred" />}
                                  {c.pinned && <Pin className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-label="Pinned" />}
                                  {c.mentioned && <span className="shrink-0 rounded-full bg-blue-600 px-1.5 text-[0.6875rem] font-bold text-white">@</span>}
                                  {c.unread > 0 && <span className={`flex h-5 min-w-[1.25rem] shrink-0 items-center justify-center rounded-full px-1.5 text-[0.6875rem] font-bold text-white ${c.muted ? 'bg-slate-400' : 'bg-blue-600'}`}>{c.unread}</span>}
                                </span>
                              </span>
                            </button>
                            <button type="button" aria-label={`More options for ${c.name}`} title="More options"
                              onClick={(e) => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); setRowMenu({ c, x: r.right - 200, y: r.bottom + 4 }); }}
                              className={`absolute right-2 top-1.5 hidden rounded-lg p-1 text-slate-500 hover:bg-white hover:text-slate-800 focus:opacity-100 sm:block sm:opacity-0 sm:group-hover/row:opacity-100 ${selecting ? '!hidden' : ''}`}><MoreHorizontal className="h-4 w-4" /></button>
                          </li>
                        );
  };

  return (
    <div ref={rootRef} className={`flex flex-col gap-3 ${standalone ? 'h-full' : 'mx-auto max-w-[120rem]'}`} style={height && !standalone ? { height } : undefined}>
      {!standalone && (
        <nav aria-label="Sellspark Connect" className="flex shrink-0 items-center gap-1 overflow-x-auto rounded-2xl border border-slate-200/80 bg-white p-1.5 shadow-card">
          {SECTIONS.filter(([k]) => staff || !STAFF_ONLY.has(k)).map(([k, l, Icon]) => (
            <button key={k} type="button" onClick={() => section(k)} aria-current={tab === k ? 'page' : undefined}
              className={`relative inline-flex shrink-0 items-center gap-2 rounded-xl px-4 py-2 text-[0.875rem] font-semibold ${tab === k ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100'}`}>
              <Icon className="h-4 w-4" />{l}{badge[k] > 0 && <span className={`rounded-full px-1.5 text-[0.6875rem] font-bold ${tab === k ? 'bg-white text-blue-700' : k === 'meetings' ? 'bg-emerald-500 text-white' : 'bg-rose-500 text-white'}`} title={k === 'meetings' ? 'Live now' : k === 'calls' ? 'Missed' : undefined}>{badge[k] > 99 ? '99+' : badge[k]}</span>}
            </button>
          ))}
        </nav>
      )}
      <div className="flex min-h-0 flex-1 gap-3">
        {/* ── Chats / Meetings list ── */}
        {listed && (
          <aside className={`${CARD} flex min-h-0 w-full flex-col overflow-hidden md:w-[21rem] md:shrink-0 xl:w-[22rem] ${active || meetCode || tab === 'recordings' ? 'hidden md:flex' : 'flex'}`} aria-label={tab === 'meetings' ? 'Meetings' : 'Chats'}>
            <div className="flex items-center gap-2 px-4 pb-2 pt-4">
              <h2 className="flex-1 text-[1.375rem] font-bold text-slate-900">{tab === 'meetings' ? 'Meetings' : 'Chats'}</h2>
              {askNotify && <button type="button" onClick={() => Notification.requestPermission().then((p) => p === 'granted' && toast.success('You’ll get desktop notifications for new messages'))} title="Turn on desktop notifications" aria-label="Turn on desktop notifications" className="rounded-xl p-2 text-slate-500 hover:bg-slate-100"><BellRing className="h-5 w-5" /></button>}
              {tab === 'chats' && <button type="button" onClick={() => (selecting ? endSelect() : setSelecting(true))} title={selecting ? 'Stop selecting' : 'Select chats (move them to a folder)'} aria-label={selecting ? 'Stop selecting' : 'Select chats'} aria-pressed={selecting} className={`rounded-xl p-2 ${selecting ? 'bg-blue-600 text-white' : 'text-slate-500 hover:bg-slate-100'}`}><ListChecks className="h-5 w-5" /></button>}
              {tab === 'chats' && <button type="button" onClick={() => setFolderDialog({})} title="New folder" aria-label="New folder" className="rounded-xl p-2 text-slate-500 hover:bg-slate-100"><FolderPlus className="h-5 w-5" /></button>}
              {tab === 'chats' && <NewMenu staff={staff} intern={me?.role === 'intern'} onPick={(k) => setDialog({ kind: k })} />}
            </div>
            {tab === 'meetings' ? <MeetingsList staff={staff} activeCode={meetCode} onOpen={openMeet} tick={meetTick} /> : (<>
              <div className="px-4 pb-2">
                <div className="mb-2.5 flex flex-wrap gap-1.5" role="tablist" aria-label="Show">
                  {FILTERS.filter(([k]) => (staff || k !== 'channel') && (k !== 'archived' || archivedCount || filter === k) && (k !== 'locked' || lockedCount || filter === k)).map(([k, l]) => (
                    <button key={k} type="button" role="tab" aria-selected={filter === k} onClick={() => setFilter(k)} className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[0.75rem] font-semibold ${filter === k ? 'bg-blue-600 text-white shadow-sm' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
                      {k === 'online' && <span className={`h-2 w-2 rounded-full ${filter === k ? 'bg-white' : 'bg-emerald-500'}`} aria-hidden="true" />}
                      {k === 'starred' && <Star className={`h-3 w-3 ${filter === k ? 'fill-white' : 'fill-amber-400 text-amber-500'}`} aria-hidden="true" />}{k === 'archived' && <Archive className="h-3 w-3" aria-hidden="true" />}{k === 'locked' && <Lock className="h-3 w-3" aria-hidden="true" />}
                      {l}{k === 'unread' && unreadChats > 0 && <span className="rounded-full bg-rose-500 px-1.5 text-[0.625rem] font-bold text-white">{unreadChats}</span>}
                      {k === 'online' && onlinePeople.length > 0 && <span className={`rounded-full px-1.5 text-[0.625rem] font-bold ${filter === k ? 'bg-white/25 text-white' : 'bg-emerald-100 text-emerald-700'}`}>{onlinePeople.length}</span>}
                    </button>
                  ))}
                </div>
                {search === undefined && (
                  <label className="relative block">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                    <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search chats and messages" aria-label="Search chats and messages" className="h-10 w-full rounded-xl border border-slate-200 bg-slate-50 pl-9 pr-3 text-[0.875rem] focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-4 focus:ring-blue-500/10" />
                  </label>
                )}
              </div>
              {selecting && (
                <div className="mx-3 mb-2 flex flex-wrap items-center gap-2 rounded-xl bg-blue-600 px-3 py-2 text-[0.8125rem] text-white">
                  <span className="flex-1 font-semibold">{picked.size ? `${picked.size} selected` : 'Tick the chats to group'}</span>
                  <button type="button" disabled={!picked.size} onClick={() => setMoveFor([...picked])} className="inline-flex items-center gap-1 rounded-lg bg-white/15 px-2 py-1 font-semibold hover:bg-white/25 disabled:opacity-50"><FolderInput className="h-4 w-4" />Move to folder</button>
                  {[...picked].some((id) => folderOf[id]) && <button type="button" onClick={() => takeOut([...picked].filter((id) => folderOf[id]))} className="inline-flex items-center gap-1 rounded-lg bg-white/15 px-2 py-1 font-semibold hover:bg-white/25"><FolderMinus className="h-4 w-4" />Take out</button>}
                  <button type="button" onClick={endSelect} aria-label="Cancel selecting" className="rounded-lg p-1 hover:bg-white/15"><X className="h-4 w-4" /></button>
                </div>
              )}
              {moveFor && <MoveMenu folders={folders} ids={moveFor} current={moveFor.length === 1 ? folderOf[moveFor[0]]?.id : null} onClose={() => setMoveFor(null)} onMoved={foldersSaved} onNew={() => { setFolderDialog({ ids: moveFor }); setMoveFor(null); }} />}
              {folderDialog && <FolderDialog folder={folderDialog.folder} conversationIds={folderDialog.ids || []} onClose={() => setFolderDialog(null)} onSaved={foldersSaved} />}
              <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
                {!convs ? [0, 1, 2, 3, 4].map((i) => <div key={i} className="mx-1 my-1 h-16 animate-pulse rounded-xl bg-slate-50" />) : (
                  <>
                    {filter === 'online' && (
                      <section aria-label="Online now">
                        <h3 className="flex items-center gap-2 px-3 pb-1 pt-2 text-[0.6875rem] font-bold uppercase tracking-wider text-slate-400"><span className="h-2 w-2 rounded-full bg-emerald-500" />Online now · {onlineShown.length}</h3>
                        {everyone === null ? [0, 1, 2].map((i) => <div key={i} className="mx-1 my-1 h-14 animate-pulse rounded-xl bg-slate-50" />)
                          : !onlineShown.length ? <p className="px-6 py-12 text-center text-[0.875rem] text-slate-500">{onlinePeople.length ? 'Nobody online matches.' : 'Nobody else is online right now.'}</p> : (
                            <ul className="space-y-0.5">
                              {onlineShown.map((p) => {
                                const dc = (convs || []).find((c) => c.kind === 'direct' && c.other?.id === p.id);
                                return (
                                  <li key={p.id}>
                                    <button type="button" onClick={() => (dc ? open(dc.id) : chatWith(p))} className={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition ${dc && dc.id === activeId ? 'bg-blue-50 ring-1 ring-blue-100' : 'hover:bg-slate-50'}`}>
                                      <Avatar person={p} size="h-10 w-10" status={presence[p.id]?.status} online />
                                      <span className="min-w-0 flex-1">
                                        <span className="block truncate text-[0.9375rem] font-semibold text-slate-800">{p.name}</span>
                                        <span className="block truncate text-[0.75rem] text-emerald-600">{statusText(presence[p.id]?.status, presence[p.id]?.until) || 'Online'}{p.designation || p.company ? <span className="text-slate-500"> · {p.designation || p.company}</span> : null}</span>
                                      </span>
                                      {dc?.unread > 0 && <span className="flex h-5 min-w-[1.25rem] shrink-0 items-center justify-center rounded-full bg-blue-600 px-1.5 text-[0.6875rem] font-bold text-white">{dc.unread}</span>}
                                      <span className="shrink-0 rounded-lg bg-blue-50 px-2 py-1 text-[0.75rem] font-semibold text-blue-700">{dc ? 'Open' : 'Message'}</span>
                                    </button>
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                      </section>
                    )}
                    {filter === 'locked' && !lock.unlocked && <LockGate compact hasPin={lock.hasPin} onSetPin={() => setPinFor({ change: false })} />}
                    {filter === 'locked' && lock.unlocked && (
                      <div className="mx-1 mb-1 flex items-center gap-2 rounded-xl bg-slate-900 px-3 py-2 text-[0.8125rem] text-white">
                        <LockOpen className="h-4 w-4 text-emerald-300" /><span className="flex-1">Locked chats are open</span>
                        <button type="button" onClick={() => setPinFor({ change: true })} className="rounded-lg px-2 py-1 font-semibold text-white/80 hover:bg-white/10">Change PIN</button>
                        <button type="button" onClick={() => { lockAgain(); if (active?.locked) open(null); }} className="rounded-lg bg-white/15 px-2 py-1 font-semibold hover:bg-white/25">Lock</button>
                      </div>
                    )}
                    {filter === 'archived' && shown.length > 0 && <p className="px-3 pb-1 text-[0.75rem] text-slate-500">Archived chats stay here when new messages come. Unarchive from ⋯.</p>}
                    {folderView.length > 0 && (
                      <ul className="space-y-0.5" aria-label="Folders">
                        {folderView.map(({ f, chats, all, open: isOpen }) => (
                          <li key={f.id}>
                            <FolderRow folder={f} count={all.length} unread={all.reduce((n, c) => n + (c.muted ? 0 : c.unread || 0), 0)} open={isOpen}
                              onToggle={() => toggleFolder(f.id)} onEdit={() => setFolderDialog({ folder: f })} onDelete={() => deleteFolder(f)} />
                            {isOpen && (
                              <ul className={`mb-1 ml-5 space-y-0.5 border-l-2 pl-2 ${toneOf(f.color)[2]}`} aria-label={`Chats in ${f.name}`}>
                                {chats.length ? chats.map((c0) => renderRow(c0)) : <li className="px-3 py-2 text-[0.8125rem] text-slate-500">Empty — select chats and Move to folder.</li>}
                              </ul>
                            )}
                          </li>
                        ))}
                        {loose.length > 0 && <li aria-hidden="true" className="mx-3 my-1 border-t border-slate-100" />}
                      </ul>
                    )}
                    {filter !== 'online' && !(filter === 'locked' && !lock.unlocked) && !shown.length && !folderView.length && !found?.length && !newPeople.length && !(filter === 'starred' && starredShown.length) && (
                      <div className="flex flex-col items-center gap-2 px-6 py-14 text-center text-[0.875rem] text-slate-500">
                        <MessageSquarePlus className="h-9 w-9 text-slate-300" />
                        {filter === 'starred' ? 'Nothing starred yet — star a chat from its ⋯ menu, or a message from its ⋯ / ⭐.' : convs.length ? 'No chats match.' : 'No chats yet — start one.'}
                        <button type="button" onClick={() => setDialog({ kind: 'direct' })} className="mt-1 rounded-lg bg-blue-600 px-3 py-1.5 font-semibold text-white hover:bg-blue-700">New chat</button>
                      </div>
                    )}
                    <ul className="space-y-0.5">
                      {loose.map((c0) => renderRow(c0))}
                    </ul>
                    {rowMenu && <RowMenu menu={rowMenu} hasPin={lock.hasPin} unlocked={lock.unlocked} onNeedPin={(c) => { setRowMenu(null); setPinFor({ c }); }}
                      folder={folderOf[rowMenu.c.id]} onMove={(c) => { setRowMenu(null); setMoveFor([c.id]); }} onTakeOut={(c) => { setRowMenu(null); takeOut([c.id]); }}
                      onClose={() => setRowMenu(null)} onDone={(id, what) => { setRowMenu(null); refreshOne(id); if (what === 'lock') { refreshLockInfo(); if (id === activeId && !lock.unlocked) open(null); } }} />}
                    {pinFor && <PinDialog hasPin={pinFor.change ? lock.hasPin : false} onClose={async (ok) => {
                      const c = pinFor.c; setPinFor(null);
                      if (ok && c) { try { await chatApi.prefs(c.id, { locked: true }); toast.success(`“${c.name}” is locked — find it under Locked`); refreshOne(c.id); refreshLockInfo(); if (c.id === activeId) open(null); } catch (e) { toast.error(err(e, 'Could not lock the chat')); } }
                    }} />}
                    {newPeople.length > 0 && (
                      <section aria-label="People" className={shown.length ? 'mt-1 border-t border-slate-100' : ''}>
                        <h3 className="px-3 pb-1 pt-3 text-[0.6875rem] font-bold uppercase tracking-wider text-slate-400">People</h3>
                        <ul className="space-y-0.5">
                          {newPeople.map((p) => (
                            <li key={p.id}>
                              <button type="button" onClick={() => chatWith(p)} className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left hover:bg-slate-50">
                                <Avatar person={p} size="h-10 w-10" status={presence[p.id]?.status} online={p.online} />
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate text-[0.9375rem] font-semibold text-slate-800">{p.name}</span>
                                  <span className="block truncate text-[0.75rem] text-slate-500">{p.designation || p.company || p.email}</span>
                                </span>
                                <span className="shrink-0 rounded-lg bg-blue-50 px-2 py-1 text-[0.75rem] font-semibold text-blue-700">Message</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </section>
                    )}
                    {filter === 'starred' && starredShown.length > 0 && (
                      <section aria-label="Starred messages" className={`pb-2 ${shown.length ? 'mt-1 border-t border-slate-100' : ''}`}>
                        <h3 className="flex items-center gap-1.5 px-3 pb-1 pt-3 text-[0.6875rem] font-bold uppercase tracking-wider text-slate-400"><Star className="h-3 w-3 fill-amber-400 text-amber-500" />Starred messages · {starredShown.length}</h3>
                        <ul className="space-y-0.5">
                          {starredShown.map((m) => (
                            <li key={m.id} className="group/star relative">
                              <button type="button" onClick={() => { jumpTo.id = m.id; open(m.conversationId); }} className="block w-full rounded-xl px-3 py-2 pr-9 text-left hover:bg-slate-50">
                                <span className="flex justify-between gap-2 text-[0.75rem]"><b className="truncate text-slate-700">{convName(m.conversationId)}</b><span className="shrink-0 text-slate-400">{timeShort(m.createdAt)}</span></span>
                                <span className="block truncate text-[0.8125rem] text-slate-600"><span className="font-semibold">{m.senderId === me?.id ? 'You' : m.sender?.name?.split(' ')[0]}:</span> {m.kind === 'voice' ? '🎤 Voice message' : m.body || (m.attachments?.length ? `📎 ${m.attachments[0].name}` : '')}</span>
                              </button>
                              <button type="button" onClick={() => unstarMsg(m)} aria-label="Unstar message" title="Unstar" className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg p-1 text-amber-500 hover:bg-amber-50"><Star className="h-4 w-4 fill-amber-400" /></button>
                            </li>
                          ))}
                        </ul>
                      </section>
                    )}
                    {found && found.length > 0 && (
                      <section aria-label="Messages found" className="mt-1 border-t border-slate-100 pb-2">
                        <h3 className="px-3 pb-1 pt-3 text-[0.6875rem] font-bold uppercase tracking-wider text-slate-400">Messages</h3>
                        {found.map((m) => (
                          <button key={m.id} type="button" onClick={() => { open(m.conversationId); setQ(''); }} className="block w-full rounded-xl px-3 py-2 text-left hover:bg-slate-50">
                            <span className="flex justify-between gap-2 text-[0.75rem]"><b className="truncate text-slate-700">{m.conversation?.kind === 'channel' ? '#' : ''}{m.conversation?.name}</b><span className="text-slate-400">{timeShort(m.createdAt)}</span></span>
                            <span className="block truncate text-[0.8125rem] text-slate-600">{m.sender?.name?.split(' ')[0]}: {m.body}</span>
                          </button>
                        ))}
                      </section>
                    )}
                  </>
                )}
              </div>
              {!standalone && <div className="border-t border-slate-100 p-3"><StorageMeter /></div>}
            </>)}
          </aside>
        )}

        {/* ── Conversation / meeting / section ── */}
        {tab === 'reminders' && staff ? <RemindersView />
          : tab === 'activity' ? <ActivityView onOpenChat={open} />
          : tab === 'calls' ? <CallsView onOpenChat={open} meId={me?.id} />
          : tab === 'contacts' ? <ContactsView staff={staff} presence={presence} onOpenChat={open} />
            : tab === 'files' ? <FilesView onOpenChat={open} />
              : (
                <section className={`${CARD} min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${active || meetCode ? 'flex' : 'hidden md:flex'}`} aria-label={tab === 'meetings' ? 'Meeting' : 'Conversation'}>
                  {tab === 'recordings' ? <AllRecordings /> : tab === 'meetings' ? (meetCode ? <MeetingDetail key={meetCode} code={meetCode} onClose={() => openMeet(null)} onChanged={() => setMeetTick((n) => n + 1)} /> : (
                    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
                      <span className="flex h-20 w-20 items-center justify-center rounded-3xl bg-gradient-to-br from-blue-500 to-indigo-600 text-white shadow-lg"><CalendarDays className="h-10 w-10" /></span>
                      <p className="text-[1.25rem] font-bold text-slate-900">Sellspark Connect meetings</p>
                      <p className="max-w-sm text-[0.9375rem] text-slate-500">Video meetings with your team, clients and outside guests — screen sharing, recording, chat and a waiting room. Pick a meeting or start one.</p>
                    </div>
                  )) : active && me && active.locked && !lock.unlocked ? (
                    <LockGate hasPin={lock.hasPin} />
                  ) : active && me ? (
                    <Conversation key={active.id} conv={withPresence(active)} me={me} presence={presence} askPresence={askPresence} typingText={typingNames(active)} onBack={() => open(null)}
                      onChatWith={chatWith} startReply={pendingReply?.convId === active.id ? pendingReply.msg : null} onStartedReply={() => setPendingReply(null)}
                      onChanged={() => refreshOne(active.id)} onLeft={() => { setConvs((cs) => cs.filter((c) => c.id !== active.id)); open(null); }} onOpenMeeting={openMeet}
                      onRead={() => setConvs((cs) => cs.map((c) => (c.id === active.id ? { ...c, unread: 0, mentioned: false } : c)))} staff={staff} />
                  ) : (
                    <div className="flex flex-1 flex-col items-center justify-center gap-4 overflow-y-auto p-6 text-center">
                      <span className="flex h-20 w-20 items-center justify-center rounded-3xl bg-gradient-to-br from-blue-500 to-indigo-600 text-white shadow-lg"><MessageSquarePlus className="h-10 w-10" /></span>
                      <p className="text-[1.375rem] font-bold text-slate-900">Welcome to Sellspark Connect</p>
                      <p className="max-w-md text-[0.9375rem] text-slate-500">Message colleagues{staff ? ', clients and vendors' : ' at Sellspark'} — one-to-one, in groups{staff ? ' and team channels' : ''}. Call, meet and share files, all in one place.</p>
                      <FeatureCards staff={staff} onNew={(k) => setDialog({ kind: k })} onSection={section} />
                    </div>
                  )}
                </section>
              )}

        {tab !== 'meetings' && me && (
          <RightPanel className={`hidden w-[20rem] shrink-0 min-[1800px]:w-[26rem] ${standalone ? 'xl:flex' : '2xl:flex'}`} staff={staff} active={tab === 'chats' && active ? active : null}
            onNew={(k) => setDialog({ kind: k })} onOpenMeeting={openMeet} />
        )}
      </div>

      {dialog?.kind === 'direct' && <PeoplePicker title="New chat" onClose={() => setDialog(null)} onPick={async ([p]) => { try { const r = await chatApi.direct(p.id); setDialog(null); await refreshOne(r.data.data.id); open(r.data.data.id); } catch (e) { toast.error(err(e, 'Could not start the chat')); } }} />}
      {dialog?.kind === 'group' && <GroupDialog onClose={() => setDialog(null)} onDone={async (c) => { setDialog(null); await refreshOne(c.id); open(c.id); }} />}
      {dialog?.kind === 'channel' && <ChannelDialog onClose={() => setDialog(null)} onDone={async (c) => { setDialog(null); await refreshOne(c.id); open(c.id); }} />}
      {dialog?.kind === 'browse' && <BrowseChannels onClose={() => setDialog(null)} onOpen={async (id) => { setDialog(null); await refreshOne(id); open(id); }} />}
    </div>
  );
}

function sortConvs(cs) {
  return [...cs].sort((a, b) => (b.pinned - a.pinned) || (new Date(b.lastAt) - new Date(a.lastAt)));
}

function NewMenu({ staff, intern, onPick }) {
  const [openM, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!openM) return undefined;
    const down = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    window.addEventListener('pointerdown', down, true);
    return () => window.removeEventListener('pointerdown', down, true);
  }, [openM]);
  const items = [['direct', 'New chat', MessageSquarePlus], ...(staff ? [['group', 'New group', Users]] : []), ...(staff && !intern ? [['channel', 'New channel', Hash]] : []), ...(staff ? [['browse', 'Browse channels', Search]] : [])];
  if (items.length === 1) return <button type="button" onClick={() => onPick('direct')} aria-label="New chat" title="New chat" className="rounded-xl border border-slate-200 p-2 text-slate-700 hover:bg-slate-50"><MessageSquarePlus className="h-5 w-5" /></button>;
  return (
    <div ref={ref} className="relative">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-label="New" title="New chat, group or channel" className="rounded-xl border border-slate-200 p-2 text-slate-700 hover:bg-slate-50"><Plus className="h-5 w-5" /></button>
      {openM && (
        <div role="menu" className="absolute right-0 z-40 mt-1 w-52 rounded-xl border border-slate-200 bg-white p-1 shadow-xl">
          {items.map(([k, l, Icon]) => <button key={k} type="button" role="menuitem" onClick={() => { setOpen(false); onPick(k); }} className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[0.875rem] text-slate-700 hover:bg-slate-50"><Icon className="h-4 w-4 text-slate-500" />{l}</button>)}
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════
// CONVERSATION
// ═══════════════════════════════════════════════════════════
const CONV_TABS = [['chat', 'Chat'], ['files', 'Files'], ['meetings', 'Meetings'], ['links', 'Links']];
function Conversation({ conv, me, presence, askPresence, typingText, onBack, onChanged, onLeft, onRead, onOpenMeeting, staff, onChatWith, startReply, onStartedReply }) {
  const [view, setView] = useState('chat');
  const [addKey, setAddKey] = useState(0);
  const [msgs, setMsgs] = useState(null);
  const [more, setMore] = useState(false);
  const [loadingOld, setLoadingOld] = useState(false);
  const [reads, setReads] = useState(() => Object.fromEntries((conv.members || []).map((m) => [m.id, m.lastReadId || 0])));
  const [replyTo, setReplyTo] = useState(() => startReply || null);   // startReply: a private reply from a group
  useEffect(() => { if (startReply) { setReplyTo(startReply); onStartedReply?.(); } }, [startReply]); // eslint-disable-line react-hooks/exhaustive-deps
  const [editing, setEditing] = useState(null);
  const [forwarding, setForwarding] = useState(null);   // the message being forwarded
  const [dragging, setDragging] = useState(false);       // files from Windows over the conversation
  const dropTo = useRef(null);                            // the message box takes dropped files
  const [info, setInfo] = useState(false);
  const [newCount, setNewCount] = useState(0);
  const [lightbox, setLightbox] = useState(null);
  const [firstUnread] = useState(conv.unread ? conv.lastReadId : null);
  const listRef = useRef(null);
  const atBottom = useRef(true);
  const [searching, setSearching] = useState(false);
  const memberNames = useMemo(() => (conv.members || []).filter((m) => m.id !== me.id).map((m) => m.name.split(' ')[0]), [conv.members, me.id]);
  useEffect(() => {
    if (!msgs || !jumpTo.id) return;
    const id = jumpTo.id; jumpTo.id = null;
    setTimeout(() => {
      const el = document.querySelector(`[data-msg-id="${id}"]`);
      if (!el) { if (more) goToMessage(id); else toast('That message isn’t here any more'); return; }
      el.scrollIntoView({ block: 'center' }); el.classList.add('ring-2', 'ring-amber-300', 'bg-amber-50/60');
      setTimeout(() => el.classList.remove('ring-2', 'ring-amber-300', 'bg-amber-50/60'), 2500);
    }, 150);
  }, [msgs]);
  // a message further up: load older pages until it's there; the effect above then scrolls to it
  async function goToMessage(id) {
    let list = msgs || []; let hasMore = more; let pages = 0;
    try {
      while (list.length && !list.some((x) => String(x.id) === String(id)) && hasMore && pages < 60) {
        const r = await chatApi.messages(conv.id, { before: list[0].id });
        list = [...r.data.data.messages, ...list]; hasMore = r.data.data.more; pages += 1;
      }
    } catch (e) { toast.error(err(e, 'Could not load older messages')); return; }
    if (!list.some((x) => String(x.id) === String(id))) { toast('That message is too far back to open from here'); return; }
    atBottom.current = false;
    jumpTo.id = id;
    setMore(hasMore);
    setMsgs([...list]);
  }
  useEffect(() => { if (conv.kind !== 'direct') askPresence((conv.members || []).map((m) => m.id).filter((id) => id !== me.id)); }, [conv.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const add = () => { setInfo(true); setAddKey((n) => n + 1); };
    window.addEventListener('baatcheet:add-people', add);
    return () => window.removeEventListener('baatcheet:add-people', add);
  }, []);
  const onlineCount = (conv.members || []).filter((m) => m.id === me.id || presence[m.id]?.online).length;

  const scrollDown = (smooth) => { const el = listRef.current; if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' }); setNewCount(0); };
  const markRead = useCallback((list) => {
    const last = (list || []).filter((m) => m.kind !== 'system').at(-1);
    if (last && !document.hidden) { chatApi.read(conv.id, last.id).catch(() => {}); onRead(); }
  }, [conv.id, onRead]);

  useEffect(() => {
    let on = true;
    chatApi.messages(conv.id).then((r) => { if (!on) return; setMsgs(r.data.data.messages); setMore(r.data.data.more); markRead(r.data.data.messages); })
      .catch((e) => { if (!on) return; toast.error(err(e, 'Could not open the chat')); onBack(); });
    return () => { on = false; };
  }, [conv.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => { if (msgs && atBottom.current) scrollDown(false); }, [msgs]);
  useEffect(() => {
    const vis = () => { if (!document.hidden && msgs && atBottom.current) markRead(msgs); };
    document.addEventListener('visibilitychange', vis);
    return () => document.removeEventListener('visibilitychange', vis);
  }, [msgs, markRead]);

  // live
  useEffect(() => {
    const offs = [
      onChat('message:new', (m) => {
        if (m.conversationId !== conv.id) return;
        setMsgs((list) => (list && !list.some((x) => x.id === m.id) ? [...list, m] : list));
        if (m.senderId) setReads((x) => ({ ...x, [m.senderId]: Math.max(x[m.senderId] || 0, m.id) }));   // writing = has read up to here
        if (m.senderId !== me.id) { if (atBottom.current) markRead([m]); else setNewCount((n) => n + 1); }
      }),
      onChat('message:update', (m) => { if (m.conversationId === conv.id) setMsgs((list) => list && list.map((x) => (x.id === m.id ? m : x))); }),
      onChat('read', (r) => { if (r.conversationId === conv.id) setReads((x) => ({ ...x, [r.userId]: Math.max(x[r.userId] || 0, r.lastId) })); }),
    ];
    return () => offs.forEach((o) => o());
  }, [conv.id, me.id, markRead]);

  async function older() {
    if (!more || loadingOld || !msgs?.length) return;
    setLoadingOld(true);
    const el = listRef.current; const before = el.scrollHeight;
    try {
      const r = await chatApi.messages(conv.id, { before: msgs[0].id });
      atBottom.current = false;
      setMsgs((list) => [...r.data.data.messages, ...list]);
      setMore(r.data.data.more);
      requestAnimationFrame(() => { el.scrollTop = el.scrollHeight - before; });
    } catch (e) { toast.error(err(e, 'Could not load older messages')); } finally { setLoadingOld(false); }
  }
  function onScroll() {
    const el = listRef.current;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (atBottom.current && newCount) { setNewCount(0); markRead(msgs); }
    if (el.scrollTop < 80) older();
  }

  const others = (conv.members || []).filter((m) => m.id !== me.id);
  const readByAll = (id) => others.length > 0 && others.every((o) => (reads[o.id] || 0) >= id);
  // a group: how many of those in the chat when it was sent have seen it
  const seenCount = (m) => {
    const could = others.filter((o) => o.id !== m.senderId && (!o.joinedAt || new Date(o.joinedAt) <= new Date(m.createdAt)));
    return { n: could.filter((o) => (reads[o.id] || 0) >= m.id).length, of: could.length };
  };
  const [seenOf, setSeenOf] = useState(null);
  const subtitle = typingText || (conv.kind === 'direct' ? [seen(conv), conv.other?.designation, conv.other?.company].filter(Boolean).join(' · ') : null);

  async function act(kind, m, extra) {
    try {
      if (kind === 'react') { const r = await chatApi.react(m.id, extra); setMsgs((l) => l.map((x) => (x.id === m.id ? r.data.data : x))); }
      if (kind === 'delete') { if (!window.confirm('Delete this message for everyone?')) return; const r = await chatApi.remove(m.id); setMsgs((l) => l.map((x) => (x.id === m.id ? r.data.data : x))); }
      if (kind === 'copy') { await navigator.clipboard.writeText(m.body || ''); toast.success('Copied'); }
      if (kind === 'forward') setForwarding(m);
      if (kind === 'star') { const r = await chatApi.starMessage(m.id, !m.starred); setMsgs((l) => l.map((x) => (x.id === m.id ? { ...x, starred: r.data.data.starred } : x))); toast.success(r.data.data.starred ? 'Starred — find it under Starred' : 'Unstarred', { icon: '⭐' }); }
    } catch (e) { toast.error(err(e, 'That didn’t work')); }
  }

  const admin = ['owner', 'admin'].includes(conv.myRole);
  // files dragged in from Windows → the message box (Composer registers dropTo)
  const isFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  const dragIn = (e) => { if (!isFiles(e) || !dropTo.current) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; if (!dragging) setDragging(true); };
  return (
    <div className="relative flex min-h-0 flex-1" onDragEnter={dragIn} onDragOver={dragIn}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDragging(false); }}
      onDrop={(e) => { if (!isFiles(e)) return; e.preventDefault(); setDragging(false); if (dropTo.current && e.dataTransfer.files?.length) dropTo.current(e.dataTransfer.files); }}>
      {dragging && (
        <div className="pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-blue-400 bg-blue-50/85" aria-hidden="true">
          <p className="flex items-center gap-2 text-[1rem] font-semibold text-blue-700"><Paperclip className="h-5 w-5" />Drop to attach to {conv.kind === 'channel' ? `#${conv.name}` : conv.name}</p>
        </div>
      )}
      {forwarding && <ForwardDialog message={forwarding} onClose={() => setForwarding(null)} />}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* header */}
        <div className="border-b border-slate-100 px-3 pt-3 sm:px-5">
          <div className="flex items-center gap-3">
            <button type="button" onClick={onBack} aria-label="Back to chats" className="rounded-lg p-1.5 text-slate-600 hover:bg-slate-100 md:hidden"><ArrowLeft className="h-5 w-5" /></button>
            <button type="button" onClick={() => { setAddKey(0); setInfo((v) => !v); }} className="flex min-w-0 flex-1 items-center gap-3 text-left">
              <Avatar conv={conv} size="h-12 w-12" status={conv.kind === 'direct' ? conv.status : undefined} online={conv.kind === 'direct' ? !!conv.online : undefined} />
              <span className="min-w-0">
                <span className="flex items-center gap-1.5"><span className="truncate text-[1.125rem] font-bold text-slate-900">{conv.kind === 'channel' ? `# ${conv.name}` : conv.name}</span><KindTag person={conv.other} /></span>
                {subtitle !== null ? <span className={`block truncate text-[0.8125rem] ${typingText ? 'font-semibold text-blue-600' : 'text-slate-500'}`}>{subtitle}</span> : (
                  <span className="flex items-center gap-1.5 text-[0.8125rem] text-slate-500">
                    <span className="h-2 w-2 rounded-full bg-emerald-500" />{conv.memberCount} member{conv.memberCount === 1 ? '' : 's'}
                    {conv.members && <><span aria-hidden="true">•</span><span className="text-emerald-600">{onlineCount} online</span></>}
                    {conv.description && <span className="hidden truncate lg:inline">· {conv.description}</span>}
                  </span>
                )}
              </span>
            </button>
            <button type="button" onClick={() => setSearching((v) => !v)} title="Search in this chat" aria-label="Search in this chat" aria-pressed={searching}
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border ${searching ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}`}><Search className="h-5 w-5" /></button>
            {conv.kind === 'direct' ? (<>
              <button type="button" onClick={() => startCall(conv, true)} title="Video call" aria-label="Video call" className="flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-500 text-white shadow-sm hover:bg-emerald-600"><Video className="h-5 w-5" /></button>
              <button type="button" onClick={() => startCall(conv, false)} title="Voice call" aria-label="Voice call" className="flex h-11 w-11 items-center justify-center rounded-xl bg-blue-600 text-white shadow-sm hover:bg-blue-700"><Phone className="h-5 w-5" /></button>
            </>) : <MeetNowButton conv={conv} />}
            {conv.kind !== 'direct' && admin && <button type="button" onClick={() => { setInfo(true); setAddKey((n) => n + 1); }} title="Add people" aria-label="Add people" className="hidden h-11 w-11 items-center justify-center rounded-xl border border-slate-200 text-blue-600 hover:bg-blue-50 sm:flex"><UserPlus className="h-5 w-5" /></button>}
          </div>
          {searching && <ConvSearch conv={conv} me={me} onClose={() => setSearching(false)} onPick={(m) => goToMessage(m.id)} />}
          <div className="mt-2 flex items-center gap-1" role="tablist" aria-label="Chat sections">
            {CONV_TABS.map(([k, l]) => (
              <button key={k} type="button" role="tab" aria-selected={view === k} onClick={() => setView(k)}
                className={`relative px-3.5 py-2.5 text-[0.875rem] font-semibold ${view === k ? 'text-blue-700' : 'text-slate-500 hover:text-slate-800'}`}>
                {l}{view === k && <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-blue-600" />}
              </button>
            ))}
            <span className="flex-1" />
            <button type="button" onClick={() => { setAddKey(0); setInfo((v) => !v); }} aria-label="Chat details" aria-pressed={info} title="Details" className={`rounded-lg p-2 ${info ? 'bg-blue-50 text-blue-700' : 'text-slate-500 hover:bg-slate-100'}`}><MoreHorizontal className="h-5 w-5" /></button>
          </div>
        </div>

        {view === 'files' ? <ConvFiles conv={conv} onImage={setLightbox} />
          : view === 'meetings' ? <ConvMeetings conv={conv} staff={staff} onOpenMeeting={onOpenMeeting} />
            : view === 'links' ? <ConvLinks conv={conv} />
              : (<>
                {/* messages */}
                <div className="relative min-h-0 flex-1">
                  <div ref={listRef} onScroll={onScroll} className="h-full overflow-y-auto bg-[#f8fafd] bg-[radial-gradient(#e2e8f0_1px,transparent_1px)] px-3 py-3 [background-size:22px_22px] sm:px-6" role="log" aria-label="Messages" aria-live="polite">
                    {!msgs ? <div className="flex h-full items-center justify-center"><Loader2 className="h-7 w-7 animate-spin text-blue-600" /></div> : (
                      <>
                        {loadingOld && <div className="flex justify-center py-2"><Loader2 className="h-5 w-5 animate-spin text-slate-400" /></div>}
                        {!more && <p className="mx-auto mb-3 w-fit rounded-full border border-slate-200 bg-white px-3 py-1 text-center text-[0.75rem] text-slate-500">{conv.kind === 'direct' ? `This is the start of your chat with ${conv.name}` : `This is the start of ${conv.kind === 'channel' ? '#' : ''}${conv.name}`}</p>}
                        {msgs.map((m, i) => {
                          const prev = msgs[i - 1];
                          const newDay = !prev || istDay(prev.createdAt) !== istDay(m.createdAt);
                          const grouped = !newDay && prev && prev.senderId === m.senderId && !['system', 'meeting', 'call'].includes(prev.kind) && !['system', 'meeting', 'call'].includes(m.kind) && new Date(m.createdAt) - new Date(prev.createdAt) < 5 * 60000;
                          const unreadLine = firstUnread !== null && m.id > firstUnread && (!prev || prev.id <= firstUnread) && m.senderId !== me.id;
                          return (
                            <div key={m.id}>
                              {newDay && <div className="my-4 flex justify-center"><span className="rounded-full border border-slate-200 bg-white px-3.5 py-1 text-[0.75rem] font-semibold text-slate-600 shadow-sm">{dayLabel(m.createdAt)}</span></div>}
                              {unreadLine && <div className="my-3 flex items-center gap-3 text-[0.75rem] font-semibold text-blue-700"><span className="h-px flex-1 bg-blue-300" />New messages<span className="h-px flex-1 bg-blue-300" /></div>}
                              {m.kind === 'system' ? (
                                <p className="my-2 text-center text-[0.75rem] text-slate-500">{m.body}</p>
                              ) : m.kind === 'meeting' ? (
                                <MeetingLine m={m} me={me} onOpen={onOpenMeeting} />
                              ) : m.kind === 'call' ? (
                                <CallLine m={m} mine={m.senderId === me.id} meId={me.id} onCallBack={() => conv.kind === 'direct' && startCall(conv, !!m.call?.video)} />
                              ) : (
                                <Bubble m={m} me={me} mine={m.senderId === me.id} grouped={grouped} names={memberNames}
                                  read={readByAll(m.id)} onReply={() => setReplyTo(m)}
                                  seen={conv.kind !== 'direct' && m.senderId === me.id && conv.members ? seenCount(m) : null}
                                  onSeen={conv.kind !== 'direct' && (m.senderId === me.id || admin) ? () => setSeenOf(m) : null}
                                  onPrivate={conv.kind !== 'direct' && m.senderId && m.senderId !== me.id && m.sender ? () => onChatWith?.(m.sender, { ...m, fromChat: { id: conv.id, name: `${conv.kind === 'channel' ? '#' : ''}${conv.name}` } }) : null}
                                  onSender={conv.kind !== 'direct' && m.senderId && m.senderId !== me.id && m.sender ? () => onChatWith?.(m.sender) : null} onEdit={() => setEditing(m)} onAct={(k, x) => act(k, m, x)} onImage={(f) => setLightbox({ ...f, msg: m })} />
                              )}
                            </div>
                          );
                        })}
                      </>
                    )}
                  </div>
                  {newCount > 0 && <button type="button" onClick={() => { scrollDown(true); markRead(msgs); }} className="absolute bottom-3 right-5 inline-flex items-center gap-1.5 rounded-full bg-blue-600 px-3 py-1.5 text-[0.8125rem] font-semibold text-white shadow-lg"><ArrowDown className="h-4 w-4" />{newCount} new</button>}
                </div>

                <Composer conv={conv} me={me} replyTo={replyTo} editing={editing} dropTo={dropTo} onCancel={() => { setReplyTo(null); setEditing(null); }}
                  onSent={(m) => { atBottom.current = true; setReplyTo(null); setEditing(null); setMsgs((l) => (l.some((x) => x.id === m.id) ? l.map((x) => (x.id === m.id ? m : x)) : [...l, m])); }} />
              </>)}
      </div>
      {seenOf && <SeenBy message={seenOf} reads={reads} onClose={() => setSeenOf(null)} />}
      {info && <Details key={addKey} startAdding={addKey > 0} conv={conv} me={me} staff={staff} onClose={() => { setInfo(false); setAddKey(0); }} onChanged={onChanged} onLeft={onLeft} onChatWith={onChatWith} />}
      {lightbox && (
        <div className="fixed inset-0 z-[95] flex items-center justify-center bg-black/80 p-6" role="dialog" aria-modal="true" aria-label="Picture" onClick={() => setLightbox(null)}>
          <img src={chatApi.fileUrl(lightbox.id)} alt={lightbox.name} className="max-h-full max-w-full rounded-lg shadow-2xl" />
          <span className="absolute right-6 top-6 flex gap-2">
            {lightbox.msg && !lightbox.msg.deleted && <button type="button" onClick={(e) => { e.stopPropagation(); setReplyTo(lightbox.msg); setEditing(null); setLightbox(null); }} className="inline-flex items-center gap-2 rounded-lg bg-white/90 px-3 py-2 text-[0.875rem] font-semibold text-slate-800 hover:bg-white"><Reply className="h-4 w-4" />Reply</button>}
            <a href={chatApi.fileUrl(lightbox.id, true)} onClick={(e) => e.stopPropagation()} className="inline-flex items-center gap-2 rounded-lg bg-white/90 px-3 py-2 text-[0.875rem] font-semibold text-slate-800"><Download className="h-4 w-4" />Download</a>
          </span>
        </div>
      )}
    </div>
  );
}

// "Meet now" in a group / channel → everyone in it can join
// Search inside one chat: newest first; a tap goes to the message (loading older ones if needed)
function ConvSearch({ conv, me, onClose, onPick }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState(null);
  useEffect(() => {
    const text = q.trim();
    if (text.length < 2) { setFound(null); return undefined; }
    let on = true;
    const t = setTimeout(() => { chatApi.search(text, conv.id).then((r) => on && setFound(r.data.data)).catch(() => on && setFound([])); }, 300);
    return () => { on = false; clearTimeout(t); };
  }, [q, conv.id]);
  return (
    <div className="mt-2 rounded-xl border border-slate-200 bg-white p-2 shadow-sm">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
        <input type="search" autoFocus value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }} placeholder={`Search in ${conv.kind === 'channel' ? `# ${conv.name}` : conv.name}…`} aria-label="Search in this chat"
          className="h-10 w-full rounded-lg bg-slate-50 pl-9 pr-9 text-[0.9375rem] focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-200" />
        <button type="button" onClick={onClose} aria-label="Close search" className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-lg p-1 text-slate-500 hover:bg-slate-200"><X className="h-4 w-4" /></button>
      </div>
      {found && (
        <div className="mt-1 max-h-60 overflow-y-auto">
          <p className="px-2 py-1 text-[0.75rem] font-semibold text-slate-500">{found.length ? `${found.length}${found.length === 50 ? '+' : ''} result${found.length === 1 ? '' : 's'}` : 'Nothing found in this chat'}</p>
          <ul>{found.map((m) => (
            <li key={m.id}><button type="button" onClick={() => onPick(m)} className="block w-full rounded-lg px-2 py-1.5 text-left hover:bg-slate-50">
              <span className="flex justify-between gap-2 text-[0.75rem]"><b className="truncate text-slate-700">{m.senderId === me?.id ? 'You' : m.sender?.name}</b><span className="shrink-0 text-slate-400">{new Date(m.createdAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</span></span>
              <span className="block truncate text-[0.875rem] text-slate-700">{m.body || (m.attachments?.length ? `📎 ${m.attachments[0].name}` : '')}</span>
            </button></li>
          ))}</ul>
        </div>
      )}
    </div>
  );
}

function MeetNowButton({ conv }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  async function go() {
    setBusy(true);
    try { const r = await meetApi.now(conv.id); navigate(`/meet/${r.data.data.code}`); } catch (e) { toast.error(err(e, 'Could not start the meeting')); setBusy(false); }
  }
  return <button type="button" onClick={go} disabled={busy} title="Meet now — everyone here can join" aria-label="Meet now" className="inline-flex h-11 items-center gap-2 rounded-xl bg-emerald-500 px-3.5 text-[0.875rem] font-semibold text-white shadow-sm hover:bg-emerald-600 disabled:opacity-60">{busy ? <Loader2 className="h-5 w-5 animate-spin" /> : <Video className="h-5 w-5" />}<span className="hidden sm:inline">Meet now</span></button>;
}

// A meeting in the chat: started / scheduled — a card with Join
function MeetingLine({ m, me, onOpen }) {
  const navigate = useNavigate();
  const mt = m.meeting || {};
  const liveNow = mt.status === 'live';
  const sched = mt.status === 'scheduled';
  const mins = mt.startedAt && mt.endedAt ? Math.max(1, Math.round((new Date(mt.endedAt) - new Date(mt.startedAt)) / 60000)) : null;
  const when = liveNow ? 'In progress' : sched ? meetingWhen(mt.startsAt, mt.durationMin) : mt.status === 'cancelled' ? 'Cancelled' : `Ended${mins ? ` · ${mins} min` : ''}`;
  const mine = m.senderId === me.id;
  return (
    <div className={`mt-4 flex gap-3 ${mine ? 'justify-end' : ''}`}>
      {!mine && <Avatar person={m.sender} size="h-10 w-10" text="text-[0.75rem]" />}
      <div className={`flex min-w-0 flex-col ${mine ? 'items-end' : 'flex-1 items-start'}`}>
        <p className="mb-1 flex items-baseline gap-2 text-[0.8125rem]">{!mine && <b className="text-slate-900">{m.sender?.name}</b>}<span className="text-[0.75rem] text-slate-400">{clock(m.createdAt)}</span></p>
        <div role={mt.code ? 'button' : undefined} tabIndex={mt.code ? 0 : undefined} aria-label={mt.code ? `Meeting details: ${mt.title || 'Meeting'}` : undefined}
          onClick={mt.code ? () => onOpen?.(mt.code) : undefined} onKeyDown={mt.code ? (e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen?.(mt.code); } } : undefined}
          className={`flex w-[32rem] max-w-full flex-wrap items-center gap-4 rounded-2xl p-4 shadow-sm ring-1 ${mt.code ? 'cursor-pointer transition hover:shadow-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500' : ''} ${liveNow ? 'bg-gradient-to-r from-blue-50 to-indigo-100 ring-blue-200' : 'bg-gradient-to-r from-indigo-50 to-violet-100 ring-violet-100'}`}>
          <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500 to-indigo-600 text-white shadow"><CalendarDays className="h-6 w-6" /></span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[1rem] font-bold text-slate-900">{mt.title || 'Meeting'}</span>
            <span className={`flex items-center gap-1.5 text-[0.875rem] ${liveNow ? 'font-semibold text-blue-700' : 'text-slate-600'}`}>{liveNow && <span className="h-2 w-2 animate-pulse rounded-full bg-blue-600" />}{when}</span>
            <span className="block truncate text-[0.75rem] text-slate-500">{m.body}</span>
          </span>
          {(liveNow || sched) && mt.code && <button type="button" onClick={(e) => { e.stopPropagation(); navigate(`/meet/${mt.code}`); }} className="inline-flex items-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-[0.875rem] font-semibold text-white shadow hover:bg-blue-700"><Video className="h-4 w-4" />Join meeting</button>}
        </div>
      </div>
    </div>
  );
}

// A call in the chat: "Voice call · 4:12", "Missed video call" … + Call back
function CallLine({ m, mine, onCallBack, meId }) {
  const [details, setDetails] = useState(false);
  const missed = ['missed', 'offline', 'busy', 'declined', 'failed', 'cancelled'].includes(m.call?.status) && m.call?.status !== 'answered';
  const Icon = missed && !mine ? PhoneMissed : mine ? PhoneOutgoing : PhoneIncoming;
  const KindIcon = m.call?.video ? Video : Phone;
  return (
    <div className="my-3 flex justify-center">
      <div className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white px-3.5 py-2 shadow-sm">
        <span className={`flex h-9 w-9 items-center justify-center rounded-full ${missed && !mine ? 'bg-rose-100 text-rose-600' : 'bg-blue-50 text-blue-600'}`}><Icon className="h-4 w-4" /></span>
        <span className="min-w-0">
          <span className={`flex items-center gap-1.5 text-[0.875rem] font-semibold ${missed && !mine ? 'text-rose-700' : 'text-slate-800'}`}><KindIcon className="h-3.5 w-3.5 opacity-60" />{m.body}</span>
          <span className="block text-[0.6875rem] text-slate-500">{clock(m.createdAt)}</span>
        </span>
        {m.call?.id && <button type="button" onClick={() => setDetails(true)} aria-label="Call details" className="rounded-lg px-2 py-1 text-[0.75rem] font-semibold text-slate-600 hover:bg-slate-100">Details</button>}
        <button type="button" onClick={onCallBack} className="rounded-lg px-2 py-1 text-[0.75rem] font-semibold text-blue-700 hover:bg-blue-50">Call back</button>
      </div>
      {details && <CallDetails callId={m.call.id} meId={meId} onClose={() => setDetails(false)} />}
    </div>
  );
}

// A message — yours on the right (time only), others on the left with
// picture and name; then the text, files as cards (view / download),
// voice notes, reactions
// a chat in the list: Pin to the top · Mute · Mark as read (same settings as the chat's info panel)
function RowMenu({ menu, hasPin, unlocked, onNeedPin, onClose, onDone, folder, onMove, onTakeOut }) {
  const { c } = menu;
  useEffect(() => {
    const away = (e) => { if (!e.target.closest?.('[data-row-menu]')) onClose(); };
    const esc = (e) => { if (e.key === 'Escape') onClose(); };
    const t = setTimeout(() => { window.addEventListener('mousedown', away); window.addEventListener('touchstart', away); }, 0);
    window.addEventListener('keydown', esc);
    return () => { clearTimeout(t); window.removeEventListener('mousedown', away); window.removeEventListener('touchstart', away); window.removeEventListener('keydown', esc); };
  }, [onClose]);
  async function run(fn, ok, what) { try { await fn(); toast.success(ok); onDone(c.id, what); } catch (e) { toast.error(err(e, 'Could not save')); onClose(); } }
  const x = Math.max(8, Math.min(menu.x, window.innerWidth - 216)); const y = Math.min(menu.y, window.innerHeight - 260);
  const item = 'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[0.875rem] text-slate-700 hover:bg-slate-50';
  return (
    <div data-row-menu role="menu" aria-label={`${c.name} options`} style={{ left: x, top: y }} className="fixed z-[80] w-52 rounded-xl border border-slate-200 bg-white p-1 text-slate-900 shadow-xl">
      <button type="button" role="menuitem" className={item} onClick={() => run(() => chatApi.prefs(c.id, { pinned: !c.pinned }), c.pinned ? 'Unpinned' : 'Pinned to the top')}>{c.pinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}{c.pinned ? 'Unpin' : 'Pin to top'}</button>
      <button type="button" role="menuitem" className={item} onClick={() => run(() => chatApi.prefs(c.id, { starred: !c.starred }), c.starred ? 'Unstarred' : 'Starred — find it under Starred')}>{c.starred ? <StarOff className="h-4 w-4" /> : <Star className="h-4 w-4" />}{c.starred ? 'Unstar chat' : 'Star chat'}</button>
      <button type="button" role="menuitem" className={item} onClick={() => run(() => chatApi.prefs(c.id, { muted: !c.muted }), c.muted ? 'Notifications on' : 'Muted')}>{c.muted ? <BellRing className="h-4 w-4" /> : <BellOff className="h-4 w-4" />}{c.muted ? 'Unmute' : 'Mute'}</button>
      {c.unread > 0 && c.last?.id && <button type="button" role="menuitem" className={item} onClick={() => run(() => chatApi.read(c.id, c.last.id), 'Marked as read')}><Check className="h-4 w-4" />Mark as read</button>}
      {!c.locked && <button type="button" role="menuitem" className={`${item} border-t border-slate-100`} onClick={() => run(() => chatApi.prefs(c.id, { archived: !c.archived }), c.archived ? 'Back in your chats' : 'Archived — find it under Archived')}>{c.archived ? <ArchiveRestore className="h-4 w-4" /> : <Archive className="h-4 w-4" />}{c.archived ? 'Unarchive' : 'Archive chat'}</button>}
      {!c.locked ? <button type="button" role="menuitem" className={item} onClick={() => (hasPin ? run(() => chatApi.prefs(c.id, { locked: true }), 'Locked — find it under Locked', 'lock') : onNeedPin(c))}><Lock className="h-4 w-4" />Lock chat</button>
        : unlocked && <button type="button" role="menuitem" className={item} onClick={() => run(() => chatApi.prefs(c.id, { locked: false }), 'Unlocked — back in your chats', 'lock')}><LockOpen className="h-4 w-4" />Unlock chat</button>}
      {!c.locked && !c.archived && <button type="button" role="menuitem" className={`${item} border-t border-slate-100`} onClick={() => onMove(c)}><FolderInput className="h-4 w-4" />{folder ? 'Move to another folder' : 'Move to folder…'}</button>}
      {folder && <button type="button" role="menuitem" className={item} onClick={() => onTakeOut(c)}><FolderMinus className="h-4 w-4" /><span className="truncate">Take out of “{folder.name}”</span></button>}
    </div>
  );
}

// Who in the group has seen a message, and when. `reads` changes as people read: the list follows.
function SeenBy({ message, reads, onClose }) {
  const [d, setD] = useState(null);
  const readsKey = JSON.stringify(reads);
  useEffect(() => { chatApi.seenBy(message.id).then((r) => setD(r.data.data)).catch((e) => { toast.error(err(e, 'Could not load who has seen it')); onClose(); }); }, [message.id, readsKey]);   // eslint-disable-line react-hooks/exhaustive-deps
  const Row = ({ p }) => <li className="flex items-center gap-3 py-2"><Avatar person={p} size="h-9 w-9" /><span className="min-w-0 flex-1 truncate text-[0.875rem] font-semibold text-slate-800">{p.name}</span>{p.at && <span className="shrink-0 text-[0.75rem] text-slate-500">{fullStamp(p.at)}</span>}</li>;
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-label="Seen by" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="flex max-h-[80dvh] w-full max-w-md flex-col rounded-2xl bg-white shadow-2xl">
        <header className="flex items-start gap-3 border-b border-slate-200 px-5 py-3.5"><div className="min-w-0 flex-1"><h3 className="font-bold text-slate-900">Seen by</h3><p className="truncate text-[0.8125rem] text-slate-500">{message.body || 'This message'}</p></div><button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"><X className="h-5 w-5" /></button></header>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
          {!d ? <Loader2 className="mx-auto my-6 h-6 w-6 animate-spin text-slate-400" /> : (
            <>
              <h4 className="flex items-center gap-1.5 text-[0.8125rem] font-bold text-blue-700"><CheckCheck className="h-4 w-4" />Seen ({d.seen.length})</h4>
              {d.seen.length ? <ul className="mb-3 divide-y divide-slate-100">{d.seen.map((p) => <Row key={p.id} p={p} />)}</ul> : <p className="mb-3 py-2 text-[0.8125rem] text-slate-500">Nobody yet.</p>}
              <h4 className="flex items-center gap-1.5 text-[0.8125rem] font-bold text-slate-600"><Check className="h-4 w-4" />Not seen yet ({d.waiting.length})</h4>
              {d.waiting.length ? <ul className="divide-y divide-slate-100">{d.waiting.map((p) => <Row key={p.id} p={p} />)}</ul> : <p className="py-2 text-[0.8125rem] text-slate-500">Everyone has seen it.</p>}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Bubble({ m, me, mine, grouped, names, read, seen, onSeen, onReply, onEdit, onAct, onImage, onPrivate, onSender }) {
  const [tools, setTools] = useState(false);
  const toolsRef = useDismiss(tools, () => setTools(false));
  // the toolbar (Reply, Star, Edit, Delete…): hover with a mouse; touch screens have no hover, so
  // a tap opens it; a right-click or long-press too
  const [acts, setActs] = useState(false);
  const actsRef = useDismiss(acts, () => setActs(false));
  const audio = m.attachments.filter((a) => /^audio\//.test(a.type));
  const files = m.attachments.filter((a) => !audio.includes(a));
  const ticks = mine && !m.deleted && (read ? <CheckCheck className="h-3.5 w-3.5 text-blue-500" aria-label="Read" /> : <Check className="h-3.5 w-3.5 text-slate-400" aria-label="Sent" />);
  return (
    <div ref={actsRef} data-msg-id={m.id}
      onClick={(e) => { if (window.matchMedia?.('(hover: none)').matches && !e.target.closest('button, a, audio, input, textarea, img, video')) setActs((v) => !v); }}
      onContextMenu={(e) => { if (m.deleted || e.target.closest('a, img, video, audio') || String(window.getSelection?.() || '')) return; e.preventDefault(); setActs(true); }}
      onDoubleClick={(e) => { if (!m.deleted && !e.target.closest('button, a, audio, input, textarea')) { window.getSelection?.()?.removeAllRanges(); onReply(); } }}
      className={`group relative flex gap-3 rounded-xl px-1 ${mine ? 'justify-end' : ''} ${grouped ? 'mt-1' : 'mt-4'}`}>
      {!mine && (grouped ? <span className="w-10 shrink-0" /> : onSender
        ? <button type="button" onClick={onSender} title={`Message ${m.sender?.name}`} aria-label={`Message ${m.sender?.name}`} className="h-10 shrink-0 rounded-full"><Avatar person={m.sender} size="h-10 w-10" text="text-[0.75rem]" /></button>
        : <Avatar person={m.sender} size="h-10 w-10" text="text-[0.75rem]" />)}
      <div className={`relative flex min-w-0 max-w-[min(40rem,85%)] flex-col ${mine ? 'items-end' : 'items-start'}`}>
        {!grouped && (
          <p className="mb-1 flex flex-wrap items-baseline gap-x-2 text-[0.8125rem]">
            {!mine && (onSender ? <button type="button" onClick={onSender} title={`Message ${m.sender?.name}`} className="font-bold text-slate-900 hover:text-blue-700 hover:underline">{m.sender?.name}</button> : <b className="text-slate-900">{m.sender?.name}</b>)}
            {!mine && m.sender?.kind && m.sender.kind !== 'staff' && <span className="text-[0.75rem] text-amber-700">{m.sender.company || m.sender.kind}</span>}
            <span className="text-[0.75rem] text-slate-400">{clock(m.createdAt)}</span>
            {m.starred && <Star className="h-3 w-3 self-center fill-amber-400 text-amber-500" aria-label="Starred" />}
          </p>
        )}
        {grouped && m.starred && <Star className="mb-0.5 h-3 w-3 fill-amber-400 text-amber-500" aria-label="Starred" />}
        {m.forwarded && !m.deleted && <span className="mb-0.5 inline-flex items-center gap-1 text-[0.75rem] italic text-slate-500"><Forward className="h-3.5 w-3.5" />Forwarded</span>}
        {m.replyTo && !m.deleted && (
          <div className="mb-1 rounded-lg border-l-4 border-blue-400 bg-white/80 px-2.5 py-1 text-[0.75rem] text-slate-600">
            <ReplyQuote q={m.replyTo} />
          </div>
        )}
        {m.deleted ? (
          <p className={`rounded-2xl ${mine ? 'rounded-tr-md' : 'rounded-tl-md'} border border-dashed border-slate-300 bg-white/70 px-3.5 py-2 text-[0.875rem] italic text-slate-500`}>This message was deleted</p>
        ) : (
          <>
            {(m.body || audio.length > 0) && (
              <div className={`rounded-2xl px-3.5 py-2 text-slate-800 shadow-sm ${mine ? 'rounded-tr-md border border-blue-200 bg-blue-100' : 'rounded-tl-md border border-slate-200/70 bg-white'}`}>
                {audio.map((a) => <audio key={a.id} controls preload="metadata" src={chatApi.fileUrl(a.id)} className="my-1 h-10 w-64 max-w-full" aria-label="Voice message" />)}
                {m.body && <p className="whitespace-pre-wrap break-words text-[0.9375rem] leading-relaxed"><RichText text={m.body} names={names} /></p>}
              </div>
            )}
            {files.map((a) => <FileCard key={a.id} f={a} onImage={onImage} className="mt-1.5 w-[24rem] max-w-full shadow-sm" />)}
          </>
        )}
        {(m.edited || ticks || grouped) && !m.deleted && (
          <span className="mt-0.5 flex items-center gap-1 text-[0.6875rem] text-slate-400">{m.edited && 'edited'}{grouped && <span className="opacity-0 group-hover:opacity-100">{clock(m.createdAt)}</span>}{ticks}{seen && seen.of > 0 && !m.deleted && <button type="button" onClick={onSeen} aria-label={`Seen by ${seen.n} of ${seen.of}. See who`} className="rounded px-1 font-medium text-slate-500 hover:bg-slate-100 hover:text-blue-700">Seen by {seen.n} of {seen.of}</button>}</span>
        )}
        {m.reactions.length > 0 && (
          <div className={`mt-1 flex flex-wrap gap-1.5 ${mine ? 'justify-end' : ''}`}>
            {m.reactions.map((r) => {
              const minee = r.users.includes(me.id);
              return <button key={r.emoji} type="button" onClick={() => onAct('react', r.emoji)} aria-pressed={minee} className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[0.8125rem] shadow-sm ${minee ? 'border-blue-200 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}`}>{r.emoji}<span className="font-semibold">{r.users.length}</span></button>;
            })}
          </div>
        )}
      {!m.deleted && (
        <div data-msg-tools className={`absolute -top-3 ${mine ? 'right-0' : 'left-0'} z-10 flex items-center gap-0.5 rounded-xl border border-slate-200 bg-white p-0.5 opacity-0 shadow-md transition group-hover:opacity-100 focus-within:opacity-100 ${tools || acts ? 'opacity-100' : ''}`}>
          <button type="button" onClick={onReply} aria-label="Reply" title="Reply" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"><Reply className="h-4 w-4" /></button>
          {onPrivate && <button type="button" onClick={onPrivate} aria-label={`Reply privately to ${m.sender?.name}`} title={`Reply privately to ${m.sender?.name}`} className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"><MessageSquareReply className="h-4 w-4" /></button>}
          <span ref={toolsRef} className="relative">
            <button type="button" onClick={() => setTools((v) => !v)} aria-label="React" title="React" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"><Smile className="h-4 w-4" /></button>
            {tools && (
              <span className={`absolute bottom-full ${mine ? 'right-0' : 'left-0'} z-30 mb-1 flex gap-0.5 rounded-full border border-slate-200 bg-white px-1.5 py-1 shadow-xl`} role="menu">
                {EMOJI.map((e) => <button key={e} type="button" onClick={() => { setTools(false); onAct('react', e); }} className="rounded-full px-1 text-[1.125rem] hover:scale-125">{e}</button>)}
              </span>
            )}
          </span>
          {onSeen && !m.deleted && <button type="button" onClick={onSeen} aria-label="Seen by" title="Seen by" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"><Eye className="h-4 w-4" /></button>}
          {['text', 'file', 'voice'].includes(m.kind) && <button type="button" onClick={() => onAct('forward')} aria-label="Forward" title="Forward" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"><Forward className="h-4 w-4" /></button>}
          {['text', 'file', 'voice'].includes(m.kind) && <button type="button" onClick={() => onAct('star')} aria-label={m.starred ? 'Unstar message' : 'Star message'} title={m.starred ? 'Unstar' : 'Star'} className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-amber-600"><Star className={`h-4 w-4 ${m.starred ? 'fill-amber-400 text-amber-500' : ''}`} /></button>}
          {m.body && <button type="button" onClick={() => onAct('copy')} aria-label="Copy" title="Copy" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"><Copy className="h-4 w-4" /></button>}
          {mine && m.kind !== 'voice' && <button type="button" onClick={onEdit} aria-label="Edit" title="Edit" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"><Pencil className="h-4 w-4" /></button>}
          {mine && <button type="button" onClick={() => onAct('delete')} aria-label="Delete" title="Delete for everyone" className="rounded-lg p-1.5 text-slate-500 hover:bg-rose-50 hover:text-rose-600"><Trash2 className="h-4 w-4" /></button>}
        </div>
      )}
      </div>
    </div>
  );
}

// The quoted message above a reply (and in the composer while replying): a
// picture shows as a thumbnail + "Photo", other files by name
const quoteOf = (m) => ({ kind: m.kind, body: m.body, deleted: m.deleted, fromChat: m.fromChat || null, file: m.attachments?.[0] ? { id: m.attachments[0].id, name: m.attachments[0].name, type: m.attachments[0].type } : null });
function ReplyQuote({ q, sender }) {
  const pic = q.file && !q.deleted && isImage(q.file.type);
  const text = q.deleted ? 'This message was deleted' : q.kind === 'voice' ? '🎤 Voice message' : q.body || (pic ? '📷 Photo' : q.file ? `📎 ${q.file.name}` : '📎 File');
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="min-w-0 flex-1">{(sender ?? q.sender) && <b className="block">{sender ?? q.sender}{q.fromChat && <span className="font-normal text-slate-500"> · in {q.fromChat.name}</span>}</b>}{!(sender ?? q.sender) && q.fromChat && <span className="block text-[0.6875rem] text-slate-500">from {q.fromChat.name}</span>}<span className="line-clamp-2">{pic && q.body ? `📷 ${q.body}` : text}</span></span>
      {pic && <img src={chatApi.fileUrl(q.file.id)} alt="" className="h-10 w-10 shrink-0 rounded-md object-cover" />}
    </span>
  );
}

// ═══════════════════════════════════════════════════════════
// COMPOSER — text, files, emoji, @mentions, voice notes
// ═══════════════════════════════════════════════════════════
function Composer({ conv, me, replyTo, editing, dropTo, onCancel, onSent }) {
  const [text, setText] = useState('');
  const [files, setFiles] = useState([]);
  const [camera, setCamera] = useState(false);   // take a photo / record a video into this message
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const [emoji, setEmoji] = useState(false);
  const emojiRef = useDismiss(emoji, () => setEmoji(false));
  const [mention, setMention] = useState(null);   // { q, start }
  const [mentions, setMentions] = useState([]);
  const [rec, setRec] = useState(null);           // { recorder, chunks, started, stream }
  const [recTime, setRecTime] = useState(0);
  const taRef = useRef(null);
  const fileRef = useRef(null);
  const draftKey = `chat.draft.${conv.id}`;
  const lastTyping = useRef(0);

  useEffect(() => { try { setText(localStorage.getItem(draftKey) || ''); } catch { /* no storage */ } }, [draftKey]);
  useEffect(() => { try { if (!editing) localStorage.setItem(draftKey, text); } catch { /* no storage */ } }, [text, draftKey, editing]);
  const stash = useRef(null);   // the draft set aside while editing a message
  useEffect(() => {
    if (editing) { stash.current = text; setText(editing.body || ''); taRef.current?.focus(); }
    else if (stash.current !== null) { setText(stash.current); stash.current = null; }
  }, [editing]);   // eslint-disable-line react-hooks/exhaustive-deps
  // leaving the chat mid-recording: stop the recorder and the microphone
  useEffect(() => () => { if (rec) { try { if (rec.recorder.state !== 'inactive') { rec.recorder.onstop = null; rec.recorder.stop(); } } catch { /* already stopped */ } rec.stream.getTracks().forEach((t) => t.stop()); } }, [rec]);
  const filesRef = useRef(files); filesRef.current = files;
  useEffect(() => () => { filesRef.current.forEach((f) => f.url && URL.revokeObjectURL(f.url)); }, []);   // previews still held when the composer goes
  useEffect(() => { if (replyTo) taRef.current?.focus(); }, [replyTo]);
  useLayoutEffect(() => { const t = taRef.current; if (t) { t.style.height = 'auto'; t.style.height = `${Math.min(160, t.scrollHeight)}px`; } }, [text]);
  useEffect(() => { if (!rec) return undefined; const t = setInterval(() => setRecTime(Math.round((Date.now() - rec.started) / 1000)), 500); return () => clearInterval(t); }, [rec]);
  // "Upload file" in the right panel
  useEffect(() => { const up = () => fileRef.current?.click(); window.addEventListener('baatcheet:upload', up); return () => window.removeEventListener('baatcheet:upload', up); }, []);

  const people = (conv.members || []).filter((m) => m.id !== me.id);
  const mentionList = mention ? people.filter((p) => p.name.toLowerCase().includes(mention.q.toLowerCase())).slice(0, 6) : [];

  function change(v) {
    setText(v);
    if (Date.now() - lastTyping.current > 2500 && v) { lastTyping.current = Date.now(); chatEmit('typing', { conversationId: conv.id }); }
    if (conv.kind === 'direct') return;
    const pos = taRef.current?.selectionStart ?? v.length;
    const m = /(^|\s)@([\p{L}\p{N}._-]{0,30})$/u.exec(v.slice(0, pos));
    setMention(m ? { q: m[2], start: pos - m[2].length - 1 } : null);
  }
  function pickMention(p) {
    const first = p.name.split(' ')[0];
    const pos = taRef.current?.selectionStart ?? text.length;
    setText(`${text.slice(0, mention.start)}@${first} ${text.slice(pos)}`);
    setMentions((x) => [...new Set([...x, p.id])]);
    setMention(null);
    taRef.current?.focus();
  }
  // files dropped on the conversation (ChatPage) come here — not while editing a message
  useEffect(() => { if (!dropTo) return undefined; dropTo.current = editing ? null : (list) => { addFiles(list); taRef.current?.focus(); }; return () => { dropTo.current = null; }; });
  function addFiles(list) {
    const arr = [...list].slice(0, 10 - files.length);
    const big = arr.find((f) => f.size > 25 * 1024 * 1024);
    if (big) { toast.error(`“${big.name}” is over 25 MB`); return; }
    setFiles((x) => [...x, ...arr.map((f) => ({ file: f, url: /^image\//.test(f.type) ? URL.createObjectURL(f) : null }))]);
  }

  async function send() {
    const body = text.trim();
    if (busy || (!body && !files.length)) return;
    setBusy(true);
    try {
      if (editing) {
        const r = await chatApi.edit(editing.id, body);
        onSent(r.data.data);
      } else {
        const used = mentions.filter((id) => { const p = people.find((x) => x.id === id); return p && body.includes(`@${p.name.split(' ')[0]}`); });
        const r = await chatApi.send(conv.id, { text: body, replyToId: replyTo ? String(replyTo.id) : '', mentions: used.length ? used : '' }, files, files.length ? (e) => setProgress(e.total ? Math.round((e.loaded / e.total) * 100) : null) : undefined);
        files.forEach((f) => f.url && URL.revokeObjectURL(f.url));
        if (files.length) window.dispatchEvent(new CustomEvent('baatcheet:storage'));
        setFiles([]); setMentions([]);
        onSent(r.data.data);
      }
      if (editing) { setText(stash.current || ''); stash.current = null; } else { setText(''); try { localStorage.removeItem(draftKey); } catch { /* no storage */ } }
      chatEmit('typing', { conversationId: conv.id, stop: true });
    } catch (e) { toast.error(err(e, 'Could not send')); } finally { setBusy(false); setProgress(null); }
  }

  async function startRec() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') { toast.error('Voice notes need a microphone and a newer browser'); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const type = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
      const recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
      const chunks = [];
      recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      recorder.start(250);
      setRecTime(0);
      setRec({ recorder, chunks, started: Date.now(), stream });
    } catch { toast.error('Allow the microphone to record a voice note'); }
  }
  function stopRec(sendIt) {
    if (!rec) return;
    const { recorder, chunks, started, stream } = rec;
    recorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      setRec(null);
      if (!sendIt) return;
      const seconds = Math.round((Date.now() - started) / 1000);
      if (seconds < 1) { toast('Hold on a little longer to record'); return; }
      const mime = (recorder.mimeType || 'audio/webm').split(';')[0];
      const file = new File([new Blob(chunks, { type: mime })], `voice-${Date.now()}.${mime.includes('mp4') ? 'm4a' : 'webm'}`, { type: mime });
      setBusy(true);
      try { const r = await chatApi.send(conv.id, { kind: 'voice', duration: String(seconds), replyToId: replyTo ? String(replyTo.id) : '' }, [file]); onSent(r.data.data); window.dispatchEvent(new CustomEvent('baatcheet:storage')); } catch (e) { toast.error(err(e, 'Could not send the voice note')); } finally { setBusy(false); }
    };
    recorder.stop();
  }

  function at() {
    const t = taRef.current; const pos = t?.selectionStart ?? text.length;
    const pre = text.slice(0, pos); const add = pre && !/\s$/.test(pre) ? ' @' : '@';
    change(pre + add + text.slice(pos));
    requestAnimationFrame(() => { t?.focus(); const p = pos + add.length; t?.setSelectionRange(p, p); setMention({ q: '', start: p - 1 }); });
  }
  const canSend = !!(text.trim() || files.length || editing);
  const iconBtn = 'rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-800';
  return (
    <div className="border-t border-slate-100 bg-white px-3 py-3 sm:px-5">
      {(replyTo || editing) && (
        <div className="mb-2 flex items-start gap-2 rounded-xl border-l-4 border-blue-500 bg-blue-50 px-3 py-2 text-[0.8125rem]">
          {editing ? <Pencil className="mt-0.5 h-4 w-4 text-blue-700" /> : <Reply className="mt-0.5 h-4 w-4 text-blue-700" />}
          <span className="min-w-0 flex-1"><b className="block text-blue-800">{editing ? 'Edit message' : replyTo.fromChat ? `Reply privately to ${replyTo.sender?.name}` : `Reply to ${replyTo.senderId === me.id ? 'yourself' : replyTo.sender?.name}`}</b><span className="text-slate-600">{editing ? <span className="line-clamp-1">{editing.body}</span> : <ReplyQuote q={quoteOf(replyTo)} sender="" />}</span></span>
          <button type="button" onClick={onCancel} aria-label="Cancel" className="rounded p-0.5 text-slate-500 hover:bg-white"><X className="h-4 w-4" /></button>
        </div>
      )}
      {files.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2">
          {files.map((f, i) => (
            <span key={i} className="relative flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 p-1.5 pr-7 text-[0.75rem]">
              {f.url ? <img src={f.url} alt="" className="h-10 w-10 rounded-lg object-cover" /> : <FileText className="h-6 w-6 text-slate-500" />}
              <span className="max-w-[10rem]"><span className="block truncate font-semibold text-slate-800">{f.file.name}</span><span className="text-slate-500">{size(f.file.size)}</span></span>
              <button type="button" onClick={() => setFiles((x) => { if (f.url) URL.revokeObjectURL(f.url); return x.filter((_, j) => j !== i); })} aria-label={`Remove ${f.file.name}`} className="absolute right-1 top-1 rounded-full p-0.5 text-slate-500 hover:bg-slate-200"><X className="h-3.5 w-3.5" /></button>
            </span>
          ))}
          {progress !== null && <span className="self-center text-[0.75rem] font-semibold text-blue-700">Uploading {progress}%</span>}
        </div>
      )}
      <input ref={fileRef} type="file" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
      {rec ? (
        <div className="flex items-center gap-3 rounded-2xl bg-rose-50 px-4 py-2.5">
          <span className="h-3 w-3 animate-pulse rounded-full bg-rose-600" /><span className="flex-1 text-[0.9375rem] font-semibold text-rose-700">Recording {Math.floor(recTime / 60)}:{String(recTime % 60).padStart(2, '0')}</span>
          <button type="button" onClick={() => stopRec(false)} aria-label="Cancel recording" className="rounded-lg p-2 text-slate-600 hover:bg-white"><Trash2 className="h-5 w-5" /></button>
          <button type="button" onClick={() => stopRec(true)} aria-label="Send voice note" className="flex h-11 w-11 items-center justify-center rounded-xl bg-blue-600 text-white shadow hover:bg-blue-700"><Send className="h-5 w-5" /></button>
        </div>
      ) : (
        <div className="relative flex items-end gap-2">
          {mention && mentionList.length > 0 && (
            <ul className="absolute bottom-full left-0 z-30 mb-2 w-64 rounded-xl border border-slate-200 bg-white p-1 shadow-xl" role="listbox" aria-label="Mention someone">
              {mentionList.map((p) => <li key={p.id}><button type="button" onMouseDown={(e) => { e.preventDefault(); pickMention(p); }} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[0.875rem] hover:bg-slate-50"><Avatar person={p} size="h-7 w-7" text="text-[0.625rem]" />{p.name}</button></li>)}
            </ul>
          )}
          <div className="flex h-11 shrink-0 items-center gap-0.5 rounded-xl border border-slate-200 px-1">
            {!editing && <button type="button" onClick={() => fileRef.current?.click()} aria-label="Attach files" title="Attach files (up to 25 MB each)" className={iconBtn}><Paperclip className="h-5 w-5" /></button>}
            {!editing && <button type="button" onClick={() => setCamera(true)} aria-label="Camera — take a photo or record a video" title="Take a photo or record a video" className={iconBtn}><Camera className="h-5 w-5" /></button>}
            {camera && <CameraCapture onClose={() => setCamera(false)} onDone={(f) => { addFiles([f]); setCamera(false); }} />}
            <span ref={emojiRef} className="relative">
              <button type="button" onClick={() => setEmoji((v) => !v)} aria-label="Emoji" title="Emoji" className={iconBtn}><Smile className="h-5 w-5" /></button>
              {emoji && (
                <div className="absolute bottom-full left-0 z-30 mb-2 grid w-72 grid-cols-8 gap-0.5 rounded-xl border border-slate-200 bg-white p-2 shadow-xl" role="menu">
                  {PICKER.map((e) => <button key={e} type="button" onClick={() => { setText((t) => t + e); setEmoji(false); taRef.current?.focus(); }} className="rounded p-1 text-[1.25rem] hover:bg-slate-100">{e}</button>)}
                </div>
              )}
            </span>
            {conv.kind !== 'direct' && <button type="button" onClick={at} aria-label="Mention someone" title="Mention someone" className={`hidden sm:block ${iconBtn}`}><AtSign className="h-5 w-5" /></button>}
          </div>
          <textarea ref={taRef} value={text} rows={1} onChange={(e) => change(e.target.value)} placeholder={editing ? 'Edit your message' : 'Type a message…'} aria-label="Message" spellCheck autoCorrect="on" autoCapitalize="sentences"
            onKeyDown={(e) => {
              if (mention && mentionList.length && (e.key === 'Enter' || e.key === 'Tab')) { e.preventDefault(); pickMention(mentionList[0]); return; }
              if (e.key === 'Escape') { setMention(null); if (replyTo || editing) onCancel(); }
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
            }}
            onPaste={(e) => { const f = [...(e.clipboardData?.files || [])]; if (f.length && !editing) { e.preventDefault(); addFiles(f); } }}
            className="max-h-40 min-h-[2.75rem] flex-1 resize-none rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-[0.9375rem] leading-snug focus:border-blue-500 focus:outline-none focus:ring-4 focus:ring-blue-500/10" />
          {!editing && <button type="button" onClick={startRec} aria-label="Record a voice note" title="Record a voice note" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50"><Mic className="h-5 w-5" /></button>}
          <button type="button" onClick={send} disabled={busy || !canSend} aria-label={editing ? 'Save' : 'Send'} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-blue-600 text-white shadow hover:bg-blue-700 disabled:opacity-50">{busy ? <Loader2 className="h-5 w-5 animate-spin" /> : editing ? <Check className="h-5 w-5" /> : <Send className="h-5 w-5" />}</button>
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════
// DETAILS PANEL
// ═══════════════════════════════════════════════════════════
function Details({ conv, me, staff, startAdding = false, onClose, onChanged, onLeft, onChatWith }) {
  const [adding, setAdding] = useState(startAdding);
  const admin = ['owner', 'admin'].includes(conv.myRole);
  async function pref(change) { try { await chatApi.prefs(conv.id, change); onChanged(); } catch (e) { toast.error(err(e, 'Could not save')); } }
  async function remove(p) {
    if (!window.confirm(`Remove ${p.name}?`)) return;
    try { await chatApi.removePerson(conv.id, p.id); onChanged(); } catch (e) { toast.error(err(e, 'Could not remove')); }
  }
  async function leave() {
    if (!window.confirm(conv.kind === 'direct' ? 'Hide this chat? It comes back when there is a new message.' : `Leave ${conv.name}?`)) return;
    try { if (conv.kind === 'direct') await chatApi.prefs(conv.id, { hidden: true }); else await chatApi.removePerson(conv.id, me.id); onLeft(); } catch (e) { toast.error(err(e, 'Could not leave')); }
  }
  async function renameIt() {
    const name = window.prompt('New name', conv.name);
    if (!name || name === conv.name) return;
    try { await chatApi.rename(conv.id, { name }); onChanged(); } catch (e) { toast.error(err(e, 'Could not rename')); }
  }
  async function role(p, r) { try { await chatApi.setRole(conv.id, p.id, r); onChanged(); } catch (e) { toast.error(err(e, 'Could not change')); } }

  return (
    <aside className="absolute inset-0 z-20 flex w-full flex-col border-l border-slate-100 bg-white md:static md:w-80 md:shrink-0" aria-label="Chat details">
      <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3"><h3 className="font-bold text-slate-900">Details</h3><button type="button" onClick={onClose} aria-label="Close details" className="rounded-lg p-1 hover:bg-slate-100"><X className="h-5 w-5" /></button></div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col items-center gap-2 px-4 py-5 text-center">
          <Avatar conv={conv} size="h-20 w-20" text="text-[1.5rem]" />
          <p className="text-[1.125rem] font-bold text-slate-900">{conv.kind === 'channel' ? `# ${conv.name}` : conv.name}</p>
          {conv.kind === 'direct' ? <p className="text-[0.8125rem] text-slate-500">{[conv.other?.designation, conv.other?.company, conv.other?.email].filter(Boolean).join(' · ')}</p> : conv.description && <p className="text-[0.8125rem] text-slate-500">{conv.description}</p>}
          {conv.kind !== 'direct' && admin && <button type="button" onClick={renameIt} className="text-[0.8125rem] font-semibold text-blue-700 hover:underline">Rename</button>}
        </div>
        <div className="space-y-1 border-y border-slate-100 px-2 py-2">
          <button type="button" onClick={() => pref({ muted: !conv.muted })} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[0.875rem] text-slate-700 hover:bg-slate-50">{conv.muted ? <BellRing className="h-4 w-4" /> : <BellOff className="h-4 w-4" />}{conv.muted ? 'Unmute' : 'Mute notifications'}</button>
          <button type="button" onClick={() => pref({ pinned: !conv.pinned })} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[0.875rem] text-slate-700 hover:bg-slate-50">{conv.pinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}{conv.pinned ? 'Unpin' : 'Pin to top'}</button>
        </div>
        {conv.kind !== 'direct' && (
          <div className="px-2 py-2">
            <div className="flex items-center justify-between px-3 pb-1"><h4 className="text-[0.75rem] font-bold uppercase tracking-wider text-slate-400">{conv.memberCount} members</h4>
              {staff && (conv.kind === 'channel' || admin) && <button type="button" onClick={() => setAdding(true)} className="inline-flex items-center gap-1 text-[0.8125rem] font-semibold text-blue-700 hover:underline"><UserPlus className="h-4 w-4" />Add</button>}
            </div>
            <ul>
              {(conv.members || []).map((p) => (
                <li key={p.id} className="group relative flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-1.5 hover:bg-slate-50">
                  {p.id !== me.id && onChatWith && <button type="button" onClick={() => onChatWith(p)} aria-label={`Message ${p.name}`} title={`Message ${p.name}`} className="absolute inset-0 z-0 rounded-lg" />}
                  <Avatar person={p} size="h-8 w-8" text="text-[0.6875rem]" />
                  <span className="min-w-0 flex-1"><span className="flex items-center gap-1.5 text-[0.875rem] font-semibold text-slate-800"><span className="truncate">{p.id === me.id ? 'You' : p.name}</span><KindTag person={p} /></span><span className="block truncate text-[0.6875rem] text-slate-500">{p.company || p.designation || ''}</span></span>
                  {p.role !== 'member' && <span className="inline-flex items-center gap-0.5 rounded-full bg-slate-100 px-1.5 text-[0.625rem] font-bold uppercase text-slate-600"><Shield className="h-3 w-3" />{p.role}</span>}
                  {p.id !== me.id && (admin || conv.myRole === 'owner') && p.role !== 'owner' && (
                    <span className="relative z-10 flex opacity-0 group-hover:opacity-100">
                      {conv.myRole === 'owner' && <button type="button" onClick={() => role(p, p.role === 'admin' ? 'member' : 'admin')} title={p.role === 'admin' ? 'Make member' : 'Make admin'} aria-label={p.role === 'admin' ? `Make ${p.name} a member` : `Make ${p.name} an admin`} className="rounded p-1 text-slate-500 hover:bg-white"><Shield className="h-3.5 w-3.5" /></button>}
                      <button type="button" onClick={() => remove(p)} aria-label={`Remove ${p.name}`} title="Remove" className="rounded p-1 text-slate-500 hover:bg-white hover:text-rose-600"><X className="h-3.5 w-3.5" /></button>
                    </span>
                  )}
                </li>
              ))}
              {!conv.members && <li className="px-3 py-2 text-[0.8125rem] text-slate-500">Large channel — {conv.memberCount} members</li>}
            </ul>
          </div>
        )}
        <div className="px-2 pb-4"><button type="button" onClick={leave} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[0.875rem] font-semibold text-rose-600 hover:bg-rose-50"><LogOut className="h-4 w-4" />{conv.kind === 'direct' ? 'Hide chat' : conv.kind === 'channel' ? 'Leave channel' : 'Leave group'}</button></div>
      </div>
      {adding && <PeoplePicker title="Add people" multi exclude={(conv.members || []).map((m) => m.id)} staffOnly={conv.kind === 'channel'} onClose={() => setAdding(false)}
        onPick={async (list) => { try { await chatApi.addPeople(conv.id, list.map((p) => p.id)); setAdding(false); onChanged(); } catch (e) { toast.error(err(e, 'Could not add')); } }} />}
    </aside>
  );
}

// ═══════════════════════════════════════════════════════════
// DIALOGS
// ═══════════════════════════════════════════════════════════
function GroupDialog({ onClose, onDone }) {
  const [name, setName] = useState('');
  const [people, setPeople] = useState([]);
  const [busy, setBusy] = useState(false);
  async function create() {
    setBusy(true);
    try { const r = await chatApi.createGroup({ name: name.trim(), memberIds: people.map((p) => p.id) }); toast.success('Group created'); onDone(r.data.data); } catch (e) { toast.error(err(e, 'Could not create the group')); setBusy(false); }
  }
  return (
    <Modal title="New group" onClose={onClose} footer={<><button type="button" onClick={onClose} className="h-10 rounded-xl border border-slate-200 px-4 text-[0.875rem] font-semibold text-slate-700 hover:bg-slate-50">Cancel</button><button type="button" onClick={create} disabled={busy || name.trim().length < 2 || !people.length} className="h-10 rounded-xl bg-blue-600 px-4 text-[0.875rem] font-semibold text-white hover:bg-blue-700 disabled:opacity-50">{busy ? 'Creating…' : `Create${people.length ? ` with ${people.length}` : ''}`}</button></>}>
      <div className="px-4 pt-4"><label className="block text-[0.8125rem] font-medium text-slate-700">Group name<input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={100} placeholder="e.g. Acme rollout" className="mt-1 h-11 w-full rounded-xl border border-slate-300 px-3 text-[0.9375rem] focus:border-blue-500 focus:outline-none focus:ring-4 focus:ring-blue-500/10" /></label></div>
      <PeoplePicker embedded multi onChange={setPeople} />
    </Modal>
  );
}

function ChannelDialog({ onClose, onDone }) {
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [busy, setBusy] = useState(false);
  async function create() {
    setBusy(true);
    try { const r = await chatApi.createChannel({ name, description: desc }); toast.success('Channel created'); onDone(r.data.data); } catch (e) { toast.error(err(e, 'Could not create the channel')); setBusy(false); }
  }
  return (
    <Modal title="New channel" onClose={onClose} footer={<><button type="button" onClick={onClose} className="h-10 rounded-xl border border-slate-200 px-4 text-[0.875rem] font-semibold text-slate-700 hover:bg-slate-50">Cancel</button><button type="button" onClick={create} disabled={busy || name.trim().length < 2} className="h-10 rounded-xl bg-blue-600 px-4 text-[0.875rem] font-semibold text-white hover:bg-blue-700 disabled:opacity-50">Create</button></>}>
      <div className="space-y-3 p-4">
        <p className="text-[0.8125rem] text-slate-500">Channels are open team rooms — anyone on staff can find and join them.</p>
        <label className="block text-[0.8125rem] font-medium text-slate-700">Name<span className="relative mt-1 block"><Hash className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" /><input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="e.g. announcements" className="h-11 w-full rounded-xl border border-slate-300 pl-9 pr-3 text-[0.9375rem] focus:border-blue-500 focus:outline-none focus:ring-4 focus:ring-blue-500/10" /></span></label>
        <label className="block text-[0.8125rem] font-medium text-slate-700">What it’s for <span className="font-normal text-slate-400">(optional)</span><input value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={500} className="mt-1 h-11 w-full rounded-xl border border-slate-300 px-3 text-[0.9375rem] focus:border-blue-500 focus:outline-none focus:ring-4 focus:ring-blue-500/10" /></label>
      </div>
    </Modal>
  );
}

function BrowseChannels({ onClose, onOpen }) {
  const [list, setList] = useState(null);
  useEffect(() => { chatApi.channels().then((r) => setList(r.data.data)).catch((e) => { toast.error(err(e, 'Could not load channels')); setList([]); }); }, []);
  async function join(c) {
    try { if (!c.joined) await chatApi.joinChannel(c.id); onOpen(c.id); } catch (e) { toast.error(err(e, 'Could not join')); }
  }
  return (
    <Modal title="Channels" onClose={onClose}>
      <ul className="p-2">
        {!list ? <li className="py-6 text-center"><Loader2 className="mx-auto h-5 w-5 animate-spin text-slate-400" /></li> : !list.length ? <li className="px-3 py-8 text-center text-[0.875rem] text-slate-500">No channels yet.</li> : list.map((c) => (
          <li key={c.id} className="flex items-center gap-3 rounded-xl px-3 py-2.5 hover:bg-slate-50">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-800 text-white"><Hash className="h-4 w-4" /></span>
            <span className="min-w-0 flex-1"><span className="block truncate font-semibold text-slate-800">{c.name}</span><span className="block truncate text-[0.75rem] text-slate-500">{c.members} member{c.members === 1 ? '' : 's'}{c.description ? ` · ${c.description}` : ''}</span></span>
            <button type="button" onClick={() => join(c)} className={`h-8 rounded-lg px-3 text-[0.8125rem] font-semibold ${c.joined ? 'border border-slate-200 text-slate-700 hover:bg-white' : 'bg-blue-600 text-white hover:bg-blue-700'}`}>{c.joined ? 'Open' : 'Join'}</button>
          </li>
        ))}
      </ul>
    </Modal>
  );
}


