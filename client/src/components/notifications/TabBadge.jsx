// ─────────────────────────────────────────────────────────────
// src/components/notifications/TabBadge.jsx  —  unread on the browser tab
// ─────────────────────────────────────────────────────────────
// Unread Sellspark Connect messages, live:
//   the tab title "(5) …" and a red dot with the number on the tab icon.
// Both go away as soon as everything is read. Pages still set their own title —
// the count is put in front of whatever the title is.
// ─────────────────────────────────────────────────────────────

import { useEffect, useRef } from 'react';
import { useAuth } from '../../context/AuthContext';
import { useConnectCounts } from '../../chat/chatSocket';

const PREFIX = /^\(\d+\+?\) /;

export default function TabBadge() {
  const { user } = useAuth() || {};
  if (!user) return null;
  return <Badge />;
}

function Badge() {
  const n = useConnectCounts().unread || 0;   // (HRMS bell notifications stay in Sellspark HRMS)
  const icon = useRef({ link: null, href: null, img: null });

  // the title: "(n) …" in front of whatever the page set
  useEffect(() => {
    const label = n > 99 ? '99+' : String(n);
    const apply = () => {
      const raw = document.title.replace(PREFIX, '');
      const want = n ? `(${label}) ${raw}` : raw;
      if (document.title !== want) document.title = want;
    };
    apply();
    const el = document.querySelector('title');
    if (!el) return undefined;
    const mo = new MutationObserver(apply);
    mo.observe(el, { childList: true, characterData: true, subtree: true });
    return () => { mo.disconnect(); document.title = document.title.replace(PREFIX, ''); };
  }, [n]);

  // the tab icon: the app icon with a red dot and the number
  useEffect(() => {
    const st = icon.current;
    if (!st.link) {
      st.link = document.querySelector('link[rel~="icon"]');
      st.href = st.link?.getAttribute('href') || null;
    }
    const link = st.link;
    if (!link || !st.href) return;
    if (!n) { link.setAttribute('href', st.href); return; }
    const draw = () => {
      try {
        const c = document.createElement('canvas'); c.width = 64; c.height = 64;
        const x = c.getContext('2d');
        if (st.img?.complete && st.img.naturalWidth) x.drawImage(st.img, 0, 0, 64, 64);
        x.fillStyle = '#e11d48'; x.beginPath(); x.arc(44, 20, 20, 0, Math.PI * 2); x.fill();
        x.lineWidth = 3; x.strokeStyle = '#fff'; x.stroke();
        x.fillStyle = '#fff'; x.font = `bold ${n > 9 ? 22 : 28}px sans-serif`; x.textAlign = 'center'; x.textBaseline = 'middle';
        x.fillText(n > 9 ? '9+' : String(n), 44, 21);
        link.setAttribute('href', c.toDataURL('image/png'));
      } catch { /* a tainted image — leave the icon */ }
    };
    if (!st.img) { st.img = new Image(); st.img.onload = draw; st.img.src = st.href; }
    draw();
  }, [n]);
  useEffect(() => () => { const st = icon.current; if (st.link && st.href) st.link.setAttribute('href', st.href); }, []);
  return null;
}
