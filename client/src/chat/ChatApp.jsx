// ─────────────────────────────────────────────────────────────
// src/chat/ChatApp.jsx  —  Sellspark Connect on its own (/chatapp)
// ─────────────────────────────────────────────────────────────
// The chat without the HRMS menus — for the installed "Sellspark Connect"
// app (its own icon, chat.webmanifest). Signed in with your normal
// Sellspark account (staff, clients and vendors alike).
//   left rail   Chat · Meetings · Calls · Contacts · Files · Channels,
//               Open HRMS, Install app, storage used
//   top bar     search chats and messages, notifications, you
// On a phone the rail becomes a tab bar at the bottom.
// ─────────────────────────────────────────────────────────────

import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import { Bell, BellRing, CalendarDays, Download, FolderOpen, Hash, LayoutGrid, LogOut, MessageSquare, Phone, Search, ShieldCheck, Users } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { BrandMark, BrandWordmark } from '../components/brand/Brand';
import { applyAppIdentity, useInstallPrompt } from '../pwa';
import ChatPage from './ChatPage';
import { StorageMeter, useActivityUnread } from './ChatViews';
import { Avatar } from './chatShared';
import { onChat, useConnectCounts } from './chatSocket';
import { HRMS_URL } from '../utils/connectMode';

// Sellspark Connect for Windows — offered in a browser on Windows. The installer and its
// update feed (latest.yml) are published on this site (/downloads/); VITE_CONNECT_SETUP_URL overrides.
const CONNECT_SETUP = import.meta.env.VITE_CONNECT_SETUP_URL || '/downloads/Sellpark-Connect-Setup.exe';
const onWindows = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);

const NAV = [
  ['chats', 'Chat', MessageSquare],
  ['meetings', 'Meetings', CalendarDays],
  ['calls', 'Calls', Phone],
  ['activity', 'Activity', Bell],
  ['contacts', 'Contacts', Users],
  ['files', 'Files', FolderOpen],
];

export default function ChatApp() {
  const { user, logout, selectWorkspace } = useAuth();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { canInstall, install } = useInstallPrompt();
  const counts = useConnectCounts();     // unread · meetings live now · missed calls
  const unread = counts.unread;
  const activity = useActivityUnread();   // join requests, meeting calls, missed calls
  const badge = { chats: unread, meetings: counts.meetings, calls: counts.calls, activity };
  const [q, setQ] = useState('');
  const [online, setOnline] = useState(true);
  const [askNotify, setAskNotify] = useState('Notification' in window && Notification.permission === 'default');
  const [setupAvailable, setSetupAvailable] = useState(false);
  const [setupChecked, setSetupChecked] = useState(false);
  useEffect(() => {
    document.title = unread ? `(${unread}) Sellspark Connect` : 'Sellspark Connect';
  }, [unread]);
  useEffect(() => {
    if (!onWindows || (typeof window !== 'undefined' && window.allatoneDesktop)) return undefined;
    let alive = true;
    fetch(CONNECT_SETUP, { method: 'HEAD' })
      .then((res) => {
        const type = String(res.headers.get('content-type') || '').toLowerCase();
        if (alive) setSetupAvailable(res.ok && !type.includes('text/html'));
      })
      .catch(() => { if (alive) setSetupAvailable(false); })
      .finally(() => { if (alive) setSetupChecked(true); });
    return () => { alive = false; };
  }, []);
  useEffect(() => { applyAppIdentity(); }, []);
  useEffect(() => onChat('connected', (ok) => setOnline(!!ok)), []);

  const name = `${user?.firstName || ''} ${user?.lastName || ''}`.trim();
  const home = ['client_admin', 'client_user'].includes(user?.role) ? '/portal' : user?.role === 'intern' ? '/intern' : '/';
  const staff = !['client_admin', 'client_user', 'vendor'].includes(user?.role);
  const tab = params.get('tab') || 'chats';
  const channels = tab === 'chats' && params.get('filter') === 'channel';
  const go = (k) => { setQ(''); setParams(k === 'chats' ? {} : { tab: k }); };
  const items = [...NAV.map(([k, l, I]) => [k, l, I, () => go(k), k === tab && !channels]), ...(staff ? [['channels', 'Channels', Hash, () => setParams({ filter: 'channel' }), channels]] : [])];
  const notify = () => Notification.requestPermission().then((p) => { setAskNotify(false); if (p === 'granted') toast.success('You’ll get desktop notifications for new messages'); });

  return (
    <div className="flex h-[100dvh] flex-col bg-gradient-to-br from-slate-100 via-blue-50/60 to-indigo-100/60 md:flex-row md:gap-3 md:p-3">
      {/* ── left rail ── */}
      <nav aria-label="Sellspark Connect" className="hidden w-56 shrink-0 flex-col rounded-2xl bg-gradient-to-b from-[#1e40af] via-[#1e3a8a] to-[#172554] p-3 text-white shadow-xl md:flex">
        <div className="mb-5 flex items-center gap-2.5 px-2 pt-2">
          <span className="rounded-xl bg-white p-1"><BrandMark size={30} /></span>
          <span className="leading-tight"><BrandWordmark size={19} /><span className="mt-0.5 block text-[0.8125rem] font-bold tracking-wide text-white">Connect</span></span>
        </div>
        <ul className="space-y-1">
          {items.map(([k, l, Icon, fn, on]) => (
            <li key={k}>
              <button type="button" onClick={fn} aria-current={on ? 'page' : undefined}
                className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-[0.9375rem] font-semibold transition ${on ? 'bg-white text-blue-800 shadow-lg' : 'text-white/85 hover:bg-white/10 hover:text-white'}`}>
                <span className={`flex h-8 w-8 items-center justify-center rounded-lg ${on ? 'bg-blue-600 text-white' : 'bg-white/10'}`}><Icon className="h-[1.125rem] w-[1.125rem]" /></span>
                <span className="flex-1">{l}</span>
                {badge[k] > 0 && <span className={`rounded-full px-1.5 text-[0.6875rem] font-bold text-white ${k === 'meetings' ? 'bg-emerald-500' : 'bg-rose-500'}`} title={k === 'meetings' ? 'Live now' : k === 'calls' ? 'Missed' : undefined}>{badge[k] > 99 ? '99+' : badge[k]}</span>}
              </button>
            </li>
          ))}
        </ul>
        <div className="mt-4 space-y-1 border-t border-white/10 pt-4">
          <a href={`${HRMS_URL}${home === '/' ? '/home' : home}`} target="_blank" rel="noopener" className="flex items-center gap-3 rounded-xl px-3 py-2 text-[0.875rem] font-semibold text-white/80 hover:bg-white/10 hover:text-white"><span className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/10"><LayoutGrid className="h-[1.125rem] w-[1.125rem]" /></span>Open HRMS</a>
          {onWindows && !window.allatoneDesktop && setupAvailable && <a href={CONNECT_SETUP} download title="Sellspark Connect for Windows: its own app with tray, notifications and call pop-ups" className="flex items-center gap-3 rounded-xl px-3 py-2 text-[0.875rem] font-semibold text-white/80 hover:bg-white/10 hover:text-white"><span className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/10"><Download className="h-[1.125rem] w-[1.125rem]" /></span>Windows app</a>}
          {onWindows && !window.allatoneDesktop && setupChecked && !setupAvailable && <span title="The Sellspark Connect Windows installer has not been published yet" className="flex items-center gap-3 rounded-xl px-3 py-2 text-[0.875rem] font-semibold text-white/45"><span className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/10"><Download className="h-[1.125rem] w-[1.125rem]" /></span>Windows app (not available yet)</span>}
          {canInstall && <button type="button" onClick={install} className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-[0.875rem] font-semibold text-white/80 hover:bg-white/10 hover:text-white"><span className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/10"><Download className="h-[1.125rem] w-[1.125rem]" /></span>Install app</button>}
        </div>
        <span className="flex-1" />
        <StorageMeter dark />
      </nav>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col md:gap-3">
        {/* ── top bar ── */}
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-3 md:h-16 md:rounded-2xl md:border md:border-slate-200/80 md:px-4 md:shadow-card">
          <span className="md:hidden"><BrandMark size={30} /></span>
          <label className="relative min-w-0 max-w-xl flex-1">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search chats and messages…" aria-label="Search chats and messages"
              className="h-10 w-full rounded-xl border border-slate-200 bg-slate-50 pl-10 pr-3 text-[0.875rem] focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-4 focus:ring-blue-500/10" />
          </label>
          <span className="hidden flex-1 md:block" />
          {askNotify && <button type="button" onClick={notify} aria-label="Turn on desktop notifications" title="Turn on desktop notifications" className="relative rounded-xl p-2 text-slate-600 hover:bg-slate-100"><BellRing className="h-5 w-5" /><span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-rose-500" /></button>}
          {(user?.workspaces?.length || 0) > 1 && (
            <select value={user?.workspace?.id || ''} onChange={(e) => selectWorkspace(e.target.value, { reload: true })}
              aria-label="Workspace" title="Switch workspace"
              className="h-10 w-[7.5rem] shrink-0 rounded-xl border border-slate-200 bg-slate-50 px-2 text-[0.8125rem] font-semibold text-slate-700 focus:border-blue-500 focus:bg-white focus:outline-none sm:w-auto sm:max-w-[11rem] sm:px-2.5">
              {user.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
          )}
          <span className="flex items-center gap-2.5">
            <Avatar person={{ id: user?.id, name }} size="h-10 w-10" text="text-[0.8125rem]" online={online} />
            <span className="hidden leading-tight sm:block">
              <span className="block text-[0.875rem] font-semibold text-slate-900">{name}</span>
              <span className={`flex items-center gap-1 text-[0.75rem] ${online ? 'text-emerald-600' : 'text-slate-400'}`}><span className={`h-1.5 w-1.5 rounded-full ${online ? 'bg-emerald-500' : 'bg-slate-300'}`} />{online ? 'Online' : 'Connecting…'}</span>
            </span>
          </span>
          {user?.isPlatformAdmin && (
            <Link to="/admin/crm" aria-label="CRM integration administration" title="CRM integration administration" className="rounded-xl p-2 text-slate-500 hover:bg-blue-50 hover:text-blue-700"><ShieldCheck className="h-5 w-5" /></Link>
          )}
          <button type="button" onClick={async () => { await logout(); navigate('/login', { replace: true, state: { from: { pathname: '/chatapp' } } }); }} aria-label="Sign out" title="Sign out" className="rounded-xl p-2 text-slate-500 hover:bg-rose-50 hover:text-rose-600"><LogOut className="h-5 w-5" /></button>
        </header>

        <main className="min-h-0 flex-1 p-2 md:p-0"><ChatPage standalone search={q} onSearch={setQ} /></main>

        {/* ── phone: tabs at the bottom ── */}
        <nav aria-label="Sellspark Connect" className="flex shrink-0 border-t border-slate-200 bg-white pb-[env(safe-area-inset-bottom)] md:hidden">
          {NAV.map(([k, l, Icon]) => (
            <button key={k} type="button" onClick={() => go(k)} aria-current={k === tab ? 'page' : undefined} className={`relative flex flex-1 flex-col items-center gap-0.5 py-2 text-[0.6875rem] font-semibold ${k === tab ? 'text-blue-700' : 'text-slate-500'}`}>
              <Icon className="h-5 w-5" />{l}
              {badge[k] > 0 && <span className={`absolute right-[calc(50%-1.25rem)] top-1 rounded-full px-1 text-[0.625rem] font-bold text-white ${k === 'meetings' ? 'bg-emerald-500' : 'bg-rose-500'}`}>{badge[k] > 99 ? '99+' : badge[k]}</span>}
            </button>
          ))}
        </nav>
      </div>
    </div>
  );
}
