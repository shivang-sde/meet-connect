// ─────────────────────────────────────────────────────────────
// src/components/DesktopUpdate.jsx  —  updates of the Sellspark desktop app
// ─────────────────────────────────────────────────────────────
// Only inside the Windows app — Sellspark Connect or Sellspark (window.allatoneDesktop.update):
//   useDesktopUpdate()     the app's update state (checking · downloading % ·
//                          ready · latest · error), live
//   <DesktopUpdateBanner/> "Sellspark 1.3.1 is ready — Restart & update" at
//                          the bottom of every page; one click installs
//                          silently and the app opens again on this page.
//                          Later: hidden until the next version (it also
//                          installs by itself when Sellspark closes).
// ─────────────────────────────────────────────────────────────

import { useEffect, useState } from 'react';
import { CONNECT_DESKTOP } from '../utils/connectMode';
import { Download, Loader2, RefreshCw, X } from 'lucide-react';

const api = () => (typeof window !== 'undefined' ? window.allatoneDesktop?.update : null);
const LATER = 'allatone.updateLater';
const APP = CONNECT_DESKTOP ? 'Sellspark Connect' : 'Sellspark';   // the desktop app this page runs in

export function useDesktopUpdate() {
  const [u, setU] = useState(null);
  useEffect(() => {
    const a = api();
    if (!a) return undefined;
    let live = true;
    a.state().then((s) => { if (live) setU(s); }).catch(() => {});
    const off = a.onChange((s) => setU((x) => ({ ...x, ...s })));
    return () => { live = false; off(); };
  }, []);
  return {
    u,
    available: !!api(),
    check: () => api()?.check().then((s) => setU((x) => ({ ...x, ...s }))),
    install: async () => {
      const res = await api()?.install();
      if (res?.ok) setU((x) => ({ ...x, status: 'installing' }));
      return res;
    },
  };
}

export function DesktopUpdateBanner() {
  const { u, install } = useDesktopUpdate();
  const [later, setLater] = useState(() => { try { return sessionStorage.getItem(LATER) || ''; } catch { return ''; } });
  if (!u || !['downloading', 'ready', 'installing'].includes(u.status) || (u.version && later === u.version && u.status !== 'installing')) return null;
  const hide = () => { setLater(u.version || ''); try { sessionStorage.setItem(LATER, u.version || ''); } catch { /* */ } };
  const percent = Math.max(0, Math.min(100, Math.round(Number(u.percent) || 0)));
  return (
    <div role="status" className="fixed bottom-4 left-1/2 z-[95] flex w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 items-center gap-3 rounded-2xl border border-blue-200 bg-white px-4 py-3 text-[0.875rem] text-slate-800 shadow-xl">
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-600">{u.status === 'installing' || u.status === 'downloading' ? <Loader2 className="h-5 w-5 animate-spin" /> : <Download className="h-5 w-5" />}</span>
      <span className="min-w-0 flex-1">
        <b className="block text-slate-900">
          {u.status === 'installing' ? `Updating ${APP}…`
            : u.status === 'downloading' ? `Downloading ${APP} ${u.version || ''}… ${percent}%`
              : `${APP} ${u.version || ''} is ready`}
        </b>
        <span className={`block text-[0.8125rem] ${u.status === 'ready' && u.blocked ? 'text-amber-600' : 'text-slate-500'}`}>
          {u.status === 'installing' ? 'It opens again here in a few seconds.'
            : u.status === 'downloading' ? 'The update downloads in the background — you can keep working.'
              : (u.blocked && u.message) || 'Restart to update — takes a few seconds, you come back to this page.'}
        </span>
      </span>
      {u.status === 'ready' && (
        <>
          <button type="button" onClick={install} className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-blue-600 px-3.5 text-[0.8125rem] font-semibold text-white hover:bg-blue-700"><RefreshCw className="h-4 w-4" />Restart &amp; update</button>
          <button type="button" onClick={hide} aria-label="Later" title={`Later — it installs by itself when ${APP} closes`} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"><X className="h-4 w-4" /></button>
        </>
      )}
    </div>
  );
}
