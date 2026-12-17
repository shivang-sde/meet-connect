// ─────────────────────────────────────────────────────────────
// src/components/AppUpdate.jsx  —  pick up a new version after a deploy
// ─────────────────────────────────────────────────────────────
// A tab (or the phone / desktop app, which show this same site) can stay open for
// days and keep running the code it loaded — so after a deploy it would miss fixes
// and new features (e.g. group calls). This compares the script the page runs with
// the one index.html points to now:
//   checked   when the app comes back to the front, when the live connection
//             reconnects, and every 10 minutes
//   updated   coming back to the front and not on a call / in a meeting → reload
//             at once (the user doesn't notice); otherwise a small "Reload" bar
//             (reloads by itself once the call / meeting ends and the app is
//             next brought to the front)
// Development (Vite) has no built script → never reloads.
// ─────────────────────────────────────────────────────────────

import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { callState } from '../chat/calls';
import { onChat } from '../chat/chatSocket';
import { meetSession } from '../meet/meetSession';

const running = () => document.querySelector('script[type="module"][src*="/assets/"]')?.getAttribute('src') || null;
async function latest() {
  try {
    const r = await fetch(`/index.html?v=${Date.now()}`, { cache: 'no-store', credentials: 'same-origin' });
    if (!r.ok) return null;
    return (await r.text()).match(/<script[^>]+type="module"[^>]+src="([^"]*\/assets\/[^"]+)"/)?.[1] || null;
  } catch { return null; }
}
const busy = () => callState().phase !== 'idle' || !!meetSession()?.active;
// reload at most once for a given new version (never a reload loop if the page
// somehow still differs afterwards)
const KEY = 'allatone.reloadedFor';
const alreadyTried = (v) => { try { return sessionStorage.getItem(KEY) === v; } catch { return false; } };
function reloadFor(v) { try { sessionStorage.setItem(KEY, v); } catch { /* private mode */ } window.location.reload(); }

export default function AppUpdate() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const mine = running();
    if (!mine) return undefined;   // development
    let newer = null;
    const check = async () => {
      if (newer) return newer;
      const now = await latest();
      if (now && now !== mine && !alreadyTried(now)) { newer = now; setReady(now); }
      return newer;
    };
    const onVisible = async () => {
      if (document.visibilityState !== 'visible') return;
      const v = await check();
      if (v && !busy()) reloadFor(v);
    };
    document.addEventListener('visibilitychange', onVisible);
    const offConn = onChat('connected', (ok) => { if (ok) check(); });
    const t = setInterval(check, 10 * 60 * 1000);
    check();
    return () => { document.removeEventListener('visibilitychange', onVisible); offConn?.(); clearInterval(t); };
  }, []);
  if (!ready) return null;
  return (
    <div role="status" className="fixed bottom-4 left-1/2 z-[140] flex -translate-x-1/2 items-center gap-3 rounded-2xl bg-slate-900 px-4 py-2.5 text-[0.875rem] text-white shadow-2xl ring-1 ring-white/10">
      <RefreshCw className="h-4 w-4 text-emerald-400" />
      <span>Sellspark has been updated</span>
      <button type="button" disabled={busy()} onClick={() => reloadFor(ready)} title={busy() ? 'After your call / meeting' : undefined}
        className="rounded-lg bg-emerald-600 px-3 py-1 font-semibold hover:bg-emerald-700 disabled:opacity-50">{busy() ? 'Reload after the call' : 'Reload'}</button>
    </div>
  );
}
