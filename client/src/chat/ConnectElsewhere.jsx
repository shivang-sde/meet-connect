// ─────────────────────────────────────────────────────────────
// src/chat/ConnectElsewhere.jsx  —  Sellspark Connect on its own: a page that isn't Connect
// ─────────────────────────────────────────────────────────────
//   /, /home …          → Connect (/chatapp)
//   /chat?… (HRMS link) → the same chat in Connect, keeping the link's details
//   anything else       → opens in Sellspark HRMS (new tab / the Sellspark app),
//                         Connect stays where it was
// ─────────────────────────────────────────────────────────────

import { useEffect, useRef } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { CHAT_PATH, HOME_PATH, openInHrms } from '../utils/connectMode';

export default function ConnectElsewhere() {
  const loc = useLocation();
  const navigate = useNavigate();
  const done = useRef(false);
  const chat = CHAT_PATH.test(loc.pathname);
  const home = HOME_PATH.test(loc.pathname);
  useEffect(() => {
    if (chat || home || done.current) return;
    done.current = true;
    openInHrms(`${loc.pathname}${loc.search}${loc.hash}`);
    // back to where Connect was (or its start when this was the first page)
    if (loc.key !== 'default' && window.history.length > 1) navigate(-1); else navigate('/chatapp', { replace: true });
  }, [chat, home, loc, navigate]);
  if (chat) return <Navigate to={`/chatapp${loc.search}${loc.hash}`} replace />;
  if (home) return <Navigate to="/chatapp" replace />;
  return <div className="min-h-screen bg-slate-50" />;
}
