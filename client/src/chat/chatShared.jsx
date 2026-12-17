// ─────────────────────────────────────────────────────────────
// src/chat/chatShared.jsx  —  small pieces for Sellspark Connect
// ─────────────────────────────────────────────────────────────

import { Hash, Users } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { StatusDot, statusText } from './presence';

export const err = (e, f) => e?.response?.data?.message || f;
export const EMOJI = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🎉', '✅', '👀', '🔥'];
export const PICKER = ['😀', '😁', '😂', '🤣', '😊', '😍', '😘', '😎', '🤔', '😅', '😇', '🙂', '😉', '😢', '😭', '😡', '😮', '😴', '🤝', '👍', '👎', '👏', '🙌', '🙏', '💪', '👌', '✌️', '🤞', '👋', '❤️', '💙', '💚', '🔥', '✨', '🎉', '🎂', '✅', '❌', '⚠️', '📌', '📎', '📅', '⏰', '☕', '🍕', '🚀', '💡', '👀', '💯'];
const TONES = ['from-blue-500 to-indigo-600', 'from-emerald-500 to-teal-600', 'from-amber-500 to-orange-600', 'from-rose-500 to-pink-600', 'from-violet-500 to-purple-600', 'from-cyan-500 to-sky-600', 'from-lime-500 to-green-600', 'from-fuchsia-500 to-pink-600'];

export function initials(name) {
  return String(name || '?').replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
}
export function tone(key) {
  let h = 0; for (const c of String(key || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return TONES[h % TONES.length];
}

export function Avatar({ conv, person, size = 'h-11 w-11', text = 'text-[0.875rem]', online, status }) {
  let inner;
  if (conv && conv.kind === 'channel') inner = <span className={`flex ${size} items-center justify-center rounded-2xl bg-gradient-to-br from-slate-600 to-slate-800 text-white`}><Hash className="h-1/2 w-1/2" /></span>;
  else if (conv && conv.kind === 'group') inner = <span className={`flex ${size} items-center justify-center rounded-full bg-gradient-to-br ${tone(conv.id)} text-white`}><Users className="h-1/2 w-1/2" /></span>;
  else {
    const p = person || conv?.other;
    inner = <span className={`flex ${size} items-center justify-center rounded-full bg-gradient-to-br ${tone(p?.id || p?.name)} ${text} font-bold text-white`}>{initials(p?.name)}</span>;
  }
  return (
    <span className="relative inline-flex shrink-0" aria-hidden="true">
      {inner}
      {status ? <span className="absolute bottom-0 right-0"><StatusDot status={status} /></span>
        : online !== undefined && <span className={`absolute bottom-0 right-0 h-3 w-3 rounded-full ring-2 ring-white ${online ? 'bg-emerald-500' : 'bg-slate-300'}`} />}
    </span>
  );
}

export const KIND_TAG = {
  client: 'bg-amber-50 text-amber-700 ring-amber-200',
  vendor: 'bg-violet-50 text-violet-700 ring-violet-200',
};
export function KindTag({ person }) {
  if (!person || person.kind === 'staff') return null;
  return <span className={`rounded-full px-1.5 py-px text-[0.625rem] font-bold uppercase tracking-wide ring-1 ring-inset ${KIND_TAG[person.kind]}`}>{person.kind}</span>;
}

// Chat times are always India time (IST, Asia/Kolkata), whatever time zone the
// viewer's computer is set to; "today" / "yesterday" are IST days too.
export const IST = 'Asia/Kolkata';
export const istDay = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: IST });   // YYYY-MM-DD in IST
const istYesterday = () => istDay(Date.now() - 86400000);
export function timeShort(d) {
  if (!d) return '';
  const x = new Date(d);
  if (istDay(x) === istDay(Date.now())) return clock(x);
  if (istDay(x) === istYesterday()) return 'Yesterday';
  if (Date.now() - x < 6 * 86400000) return x.toLocaleDateString('en-GB', { weekday: 'short', timeZone: IST });
  return x.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: IST });
}
// "Tue, 27 Oct 2026, 12:24 am IST" — hover text for the short times
export const fullStamp = (d) => (d ? `${new Date(d).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: IST })} IST` : '');
export const clock = (d) => new Date(d).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: IST });
export function dayLabel(d) {
  const x = new Date(d);
  if (istDay(x) === istDay(Date.now())) return 'Today';
  if (istDay(x) === istYesterday()) return 'Yesterday';
  const sameYear = istDay(x).slice(0, 4) === istDay(Date.now()).slice(0, 4);
  return x.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: sameYear ? undefined : 'numeric', timeZone: IST });
}
export function seen(p) {
  if (!p) return '';
  if (p.status && p.status !== 'offline') return statusText(p.status, p.until);
  if (p.online) return 'Online';
  if (!p.seenAt) return '';
  return `Last seen ${timeShort(p.seenAt) === clock(p.seenAt) ? `today at ${clock(p.seenAt)}` : `${timeShort(p.seenAt)} ${clock(p.seenAt)}`}`;
}
export const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

// Text with links and @mentions
const URL_RE = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g;
// our own link to a meeting ("Recordings, chat: …") → its code; it opens here, not in a new tab
function meetCodeOf(url) {
  try {
    const u = new URL(url);
    if (u.hostname !== window.location.hostname && !/(^|\.)allatone\.in$/.test(u.hostname)) return null;
    const code = u.searchParams.get('tab') === 'meetings' && /\/chat$/.test(u.pathname) ? u.searchParams.get('meet') : null;
    return code && /^[\w-]+$/.test(code) ? code : null;
  } catch { return null; }
}
function MeetLink({ href, code, mine }) {
  const [, setParams] = useSearchParams();
  return <a href={href} onClick={(e) => { if (e.ctrlKey || e.metaKey || e.shiftKey) return; e.preventDefault(); setParams({ tab: 'meetings', meet: code }); }} className={`break-all underline ${mine ? 'text-white' : 'text-blue-700'}`}>{href}</a>;
}
export function RichText({ text, names = [], mine }) {
  if (!text) return null;
  const parts = String(text).split(URL_RE);
  const mention = names.length ? new RegExp(`(@(?:${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}))`, 'g') : null;
  return parts.map((p, i) => {
    if (i % 2 === 1 && meetCodeOf(p)) return <MeetLink key={i} href={p} code={meetCodeOf(p)} mine={mine} />;
    if (i % 2 === 1) return <a key={i} href={p} target="_blank" rel="noopener noreferrer" className={`break-all underline ${mine ? 'text-white' : 'text-blue-700'}`}>{p}</a>;
    if (!mention) return <span key={i}>{p}</span>;
    return p.split(mention).map((q, j) => (j % 2 === 1 ? <b key={`${i}-${j}`} className={mine ? 'text-white' : 'text-blue-700'}>{q}</b> : <span key={`${i}-${j}`}>{q}</span>));
  });
}
