// ─────────────────────────────────────────────────────────────
// src/components/login/LoginShell.jsx  —  The Sellspark sign-in screen
// ─────────────────────────────────────────────────────────────
// The Sellspark sign-in look (shared with HRMS, Files, Careers): dark
// showcase on the left (logo, headline, feature tiles, badges, note), a
// 3D glass dashboard on a glowing pedestal with floating cubes in the
// middle (wide screens), a frosted sign-in card on the right, and
// "Best viewed in Google Chrome" + full screen at the bottom.
// The app passes its own form as children({ c, input, dark }).
// Everyone sees the same screen: it starts light (the light / dark switch
// is not remembered) and ignores the last user's theme and 3D look.
// This file is copied as-is into allatone-files-frontend and
// allatone-hrms-career-portal — keep the copies in step.
// ─────────────────────────────────────────────────────────────

import { useEffect, useRef, useState } from 'react';
import {
  BarChart3, CalendarClock, CalendarDays, FileText, Fingerprint, GraduationCap, IndianRupee, KeyRound, LayoutDashboard,
  Maximize, Minimize, Moon, ShieldCheck, Sparkles, Sun, Ticket, Users, MessageSquare, Phone, Video, FolderOpen, Bell,
} from 'lucide-react';
import { BrandMark, BrandWordmark } from '../brand/Brand';

const GRADIENT_TEXT = { background: 'linear-gradient(90deg,#38bdf8 0%,#3b82f6 45%,#a855f7 100%)', WebkitBackgroundClip: 'text', backgroundClip: 'text', color: 'transparent' };
export const BUTTON_BG = { background: 'linear-gradient(90deg,#2563eb 0%,#4f46e5 55%,#a855f7 100%)' };
export const BUTTON = 'flex h-[3.5rem] w-full items-center justify-center gap-2 rounded-xl text-[1.0625rem] font-semibold text-white shadow-[0_14px_30px_-10px_rgba(99,102,241,0.8)] transition hover:brightness-110 disabled:opacity-70';

// Laurel badges under the feature tiles
const BADGES = [['50+', 'Happy Clients'], ['CMMI', 'Level 3 Certified']];
function Laurel({ flip = false }) {
  return (
    <svg viewBox="0 0 24 56" className={`h-12 w-5 text-slate-400 ${flip ? '-scale-x-100' : ''}`} fill="currentColor" aria-hidden="true">
      <path d="M18 54 C 8 46, 4 32, 8 6" fill="none" stroke="currentColor" strokeWidth="1.6" />
      {[[9, 10, -40], [7, 18, -30], [6, 26, -20], [6, 34, -10], [8, 42, 0], [12, 49, 15]].map(([x, y, r], i) => (
        <ellipse key={i} cx={x} cy={y} rx="4.2" ry="2" transform={`rotate(${r} ${x} ${y})`} opacity={0.85 - i * 0.06} />
      ))}
    </svg>
  );
}

const FEATURES = [
  { Icon: MessageSquare, title: 'Chats & Channels', sub: 'One-to-one, groups and channels', tone: 'from-violet-500 to-indigo-600' },
  { Icon: Phone, title: 'Voice & Video Calls', sub: 'Ring anyone, grow into a group call', tone: 'from-emerald-500 to-teal-600' },
  { Icon: Video, title: 'Meetings', sub: 'Schedule, record, share your screen', tone: 'from-sky-500 to-blue-600' },
  { Icon: FolderOpen, title: 'Files & Voice Notes', sub: 'Everything shared, easy to find', tone: 'from-amber-500 to-orange-600' },
  { Icon: Bell, title: 'Alerts & Reminders', sub: 'Rings like a call when it matters', tone: 'from-orange-500 to-rose-600' },
  { Icon: Users, title: 'Clients & Vendors', sub: 'Talk to everyone you work with', tone: 'from-pink-500 to-fuchsia-600' },
];

// Float animation for the cubes (off when the person prefers less motion)
const SCENE_CSS = `
@keyframes lg-float { 0%,100% { transform: translateY(0) rotate(var(--r,0deg)); } 50% { transform: translateY(-12px) rotate(var(--r,0deg)); } }
@keyframes lg-glow { 0%,100% { opacity: .75; } 50% { opacity: 1; } }
.lg-float { animation: lg-float 6s ease-in-out infinite; }
.lg-glow { animation: lg-glow 4s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) { .lg-float, .lg-glow { animation: none; } }
`;

// A glossy 3D app cube (decoration) — floats in front of the screen, click-through
function Cube({ Icon, tone, size = 'h-24 w-24', icon = 'h-11 w-11', className = '', delay = '0s', tilt = '0deg' }) {
  return (
    <span className={`lg-float pointer-events-none absolute z-20 flex items-center justify-center rounded-[1.75rem] bg-gradient-to-br text-white ${tone} ${size} ${className}`}
      style={{ animationDelay: delay, '--r': tilt, boxShadow: 'inset 0 2px 0 rgba(255,255,255,.55), inset 0 -10px 18px rgba(0,0,0,.25), 0 24px 40px -12px rgba(0,0,0,.55), 0 0 40px rgba(139,92,246,.35)' }}>
      <span className="absolute inset-x-2 top-1.5 h-1/2 rounded-[1.4rem] bg-gradient-to-b from-white/45 to-white/0" />
      <Icon className={`relative drop-shadow-[0_3px_3px_rgba(0,0,0,0.35)] ${icon}`} strokeWidth={2.2} />
    </span>
  );
}

// The tilted glass screen with a picture of the app (decoration)
function GlassScreen() {
  const side = [['Dashboard', LayoutDashboard], ['Employees', Users], ['Attendance', CalendarClock], ['Leave', CalendarDays], ['Tickets', Ticket], ['Payroll', IndianRupee], ['Documents', FileText], ['Reports', BarChart3]];
  const spark = (c) => (
    <svg viewBox="0 0 100 30" className="h-7 w-full"><path d="M0 24 L12 20 L24 22 L36 14 L48 17 L60 10 L72 13 L84 6 L100 4" fill="none" stroke={c} strokeWidth="2" /><path d="M0 24 L12 20 L24 22 L36 14 L48 17 L60 10 L72 13 L84 6 L100 4 L100 30 L0 30Z" fill={c} opacity=".12" /></svg>
  );
  return (
    <div className="rounded-[1.6rem] border border-white/40 bg-white/15 p-2.5 shadow-[0_50px_120px_-20px_rgba(59,130,246,0.7)] backdrop-blur-md">
      <div className="flex w-[33rem] overflow-hidden rounded-2xl bg-white">
        <div className="w-32 shrink-0 bg-slate-50 px-2.5 py-4">
          <div className="mb-4 flex items-center gap-1.5"><BrandMark size={18} /><BrandWordmark size={12} /></div>
          {side.map(([l, I], i) => (
            <div key={l} className={`mb-1 flex items-center gap-2 rounded-lg px-2 py-1.5 text-[0.5625rem] font-medium ${i === 0 ? 'bg-blue-600 text-white shadow' : 'text-slate-500'}`}><I className="h-3 w-3" />{l}</div>
          ))}
        </div>
        <div className="flex-1 p-3.5">
          <p className="text-[0.75rem] font-bold text-slate-900">Good morning, Alex! 👋</p>
          <p className="mb-2.5 text-[0.5rem] text-slate-500">Here’s what’s happening today.</p>
          <div className="mb-2.5 grid grid-cols-3 gap-2">
            {[['Employees', '125', '↑ 12% from last month', '#10b981'], ['Open Tickets', '19', '↑ 8% from last week', '#f43f5e'], ['Pending Leaves', '8', '', '#f59e0b']].map(([l, v, d, col]) => (
              <div key={l} className="rounded-lg border border-slate-100 bg-white p-2 shadow-sm">
                <p className="text-[0.5rem] text-slate-500">{l}</p><p className="text-[0.875rem] font-bold text-slate-900">{v}</p>
                {d && <p className="text-[0.4375rem]" style={{ color: col }}>{d}</p>}{spark(col)}
              </div>
            ))}
          </div>
          <div className="grid grid-cols-[1fr_1fr] gap-2">
            <div className="rounded-lg border border-slate-100 bg-white p-2 shadow-sm">
              <p className="text-[0.5rem] text-slate-500">Total Payroll</p><p className="text-[0.875rem] font-bold text-slate-900">₹12.4L</p>
              <p className="text-[0.4375rem] text-emerald-600">↑ 5% from last month</p>{spark('#8b5cf6')}
            </div>
            <div className="rounded-lg border border-slate-100 bg-white p-2 shadow-sm">
              <p className="mb-1 text-[0.5rem] font-semibold text-slate-800">Recent Activity</p>
              {[['Leave applied', 'bg-rose-400'], ['New ticket assigned', 'bg-blue-400'], ['Payroll processed', 'bg-amber-400']].map(([t, c]) => (
                <p key={t} className="mb-1 flex items-center gap-1.5 text-[0.4375rem] text-slate-600"><span className={`h-3 w-3 rounded-full ${c}`} />{t}</p>
              ))}
            </div>
            <div className="col-span-2 rounded-lg border border-slate-100 bg-white p-2 shadow-sm">
              <p className="text-[0.5rem] font-semibold text-slate-800">Revenue Overview</p>
              <svg viewBox="0 0 200 40" className="h-10 w-full"><path d="M0 34 L25 30 L50 32 L75 22 L100 25 L125 16 L150 19 L175 9 L200 4" fill="none" stroke="#6366f1" strokeWidth="1.8" /><path d="M0 34 L25 30 L50 32 L75 22 L100 25 L125 16 L150 19 L175 9 L200 4 L200 40 L0 40Z" fill="#6366f1" opacity=".12" /></svg>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// The screen tilts towards the pointer (with a moving shine) and settles back when it
// leaves; drag to turn it further (it stays there); double-click to straighten
const REST = { x: 6, y: -18 };
function TiltScreen() {
  const [base, setBase] = useState(REST);
  const [lean, setLean] = useState({ x: 0, y: 0, gx: 50, gy: 30, on: false });
  const [dragging, setDragging] = useState(false);
  const start = useRef(null);
  const down = (e) => { e.currentTarget.setPointerCapture?.(e.pointerId); start.current = { x: e.clientX, y: e.clientY, base }; setDragging(true); };
  const move = (e) => {
    const s0 = start.current;
    if (s0) { setBase({ x: Math.max(-35, Math.min(35, s0.base.x - (e.clientY - s0.y) * 0.3)), y: s0.base.y + (e.clientX - s0.x) * 0.4 }); return; }
    const r = e.currentTarget.getBoundingClientRect();
    const px = (e.clientX - r.left) / r.width - 0.5;
    const py = (e.clientY - r.top) / r.height - 0.5;
    setLean({ x: -py * 16, y: px * 22, gx: (px + 0.5) * 100, gy: (py + 0.5) * 100, on: true });
  };
  const up = () => { start.current = null; setDragging(false); };
  return (
    <div className="pointer-events-auto cursor-grab touch-none active:cursor-grabbing" style={{ perspective: '1600px' }}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
      onPointerLeave={() => setLean((l) => ({ ...l, x: 0, y: 0, on: false }))} onDoubleClick={() => setBase(REST)}
      title="Move over it to tilt · drag to turn · double-click to straighten">
      <div className="relative" style={{
        transformStyle: 'preserve-3d',
        transform: `rotateX(${base.x + lean.x}deg) rotateY(${base.y + lean.y}deg) ${lean.on ? 'translateZ(24px)' : ''}`,
        transition: dragging ? 'none' : lean.on ? 'transform .15s ease-out' : 'transform .7s cubic-bezier(.2,.8,.2,1)',
      }}>
        <GlassScreen />
        <span className="pointer-events-none absolute inset-0 rounded-[1.6rem] transition-opacity duration-300" aria-hidden="true"
          style={{ opacity: lean.on ? 1 : 0, background: `radial-gradient(28rem 18rem at ${lean.gx}% ${lean.gy}%, rgba(255,255,255,.35), transparent 60%)` }} />
      </div>
    </div>
  );
}

// Middle of the page: screen on a glowing pedestal, floating cubes, module chips, note
function Scene() {
  const chips = [['Employees', Users, 'from-violet-500 to-indigo-600'], ['Leave', CalendarDays, 'from-emerald-500 to-teal-600'], ['Payroll', IndianRupee, 'from-amber-400 to-orange-500'], ['Tickets', Ticket, 'from-pink-500 to-rose-600'], ['Reports', BarChart3, 'from-blue-500 to-indigo-600']];
  return (
    <div aria-hidden="true" className="pointer-events-none relative h-[44rem] w-[40rem] select-none">
      <p className="absolute right-6 top-2 -rotate-[10deg] text-[1.5rem] leading-tight text-slate-100" style={{ fontFamily: '"Segoe Print","Bradley Hand","Comic Sans MS",cursive' }}>
        Everything<br />your team needs<br />in one place.
      </p>
      <svg className="absolute right-40 top-[7.5rem] h-14 w-14 text-slate-200" viewBox="0 0 60 60" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M50 5 C 45 30, 30 40, 12 48" /><path d="M12 48 L22 47 M12 48 L16 39" /></svg>

      {/* pedestal */}
      <div className="absolute bottom-10 left-1/2 h-24 w-[34rem] -translate-x-1/2 rounded-[50%] bg-gradient-to-b from-slate-700 to-slate-900 shadow-[0_30px_60px_-10px_rgba(0,0,0,.8)]" />
      <div className="lg-glow absolute bottom-[4.25rem] left-1/2 h-20 w-[34rem] -translate-x-1/2 rounded-[50%] border-2 border-fuchsia-400/80 shadow-[0_0_30px_rgba(217,70,239,.8),inset_0_0_30px_rgba(59,130,246,.7)]" />
      <div className="absolute bottom-[5.25rem] left-1/2 h-16 w-[30rem] -translate-x-1/2 rounded-[50%] bg-gradient-to-b from-slate-500/70 to-slate-800 ring-1 ring-sky-300/50" />
      <div className="absolute bottom-[1.5rem] left-1/2 h-10 w-[38rem] -translate-x-1/2 rounded-[50%] bg-blue-500/30 blur-2xl" />

      {/* screen */}
      <div className="absolute left-1/2 top-[9rem] z-10 -translate-x-1/2"><TiltScreen /></div>
      <p className="absolute bottom-0 left-1/2 -translate-x-1/2 whitespace-nowrap text-[0.75rem] text-slate-400">Move over it to tilt · Drag to turn</p>

      {/* module chips on the pedestal */}
      <div className="pointer-events-none absolute bottom-[6.5rem] left-1/2 z-20 flex -translate-x-1/2 gap-2.5">
        {chips.map(([l, I, tone], i) => (
          <span key={l} className={`lg-float flex h-14 w-[5.5rem] flex-col items-center justify-center gap-0.5 rounded-xl bg-gradient-to-br text-[0.6875rem] font-semibold text-white ${tone}`}
            style={{ animationDelay: `${i * 0.4}s`, boxShadow: 'inset 0 1px 0 rgba(255,255,255,.5), 0 12px 20px -8px rgba(0,0,0,.6)' }}>
            <I className="h-4 w-4" />{l}
          </span>
        ))}
      </div>

      {/* floating cubes */}
      <Cube Icon={Users} tone="from-violet-400 to-indigo-600" className="left-2 top-16" tilt="-8deg" />
      <Cube Icon={CalendarDays} tone="from-emerald-400 to-teal-600" size="h-20 w-20" icon="h-9 w-9" className="right-4 top-[11rem]" delay="1.2s" tilt="6deg" />
      <Cube Icon={BarChart3} tone="from-sky-400 to-blue-700" size="h-20 w-20" icon="h-9 w-9" className="left-0 top-[24rem]" delay="0.6s" tilt="-4deg" />
      <Cube Icon={GraduationCap} tone="from-pink-400 to-fuchsia-600" size="h-20 w-20" icon="h-9 w-9" className="-left-10 top-[30rem]" delay="2s" tilt="-10deg" />
      <Cube Icon={IndianRupee} tone="from-teal-400 to-emerald-600" size="h-[4.5rem] w-[4.5rem]" icon="h-8 w-8" className="right-12 top-[28rem]" delay="1.6s" tilt="8deg" />
    </div>
  );
}

// Bottom line: "Best viewed in Google Chrome" + browser full screen (like F11)
function ViewHint() {
  const [full, setFull] = useState(() => !!document.fullscreenElement);
  useEffect(() => {
    const sync = () => setFull(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);
  const toggle = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});
  return (
    <div className="absolute inset-x-0 bottom-3 z-20 flex justify-center px-4">
      <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 rounded-full border border-white/20 bg-slate-900/50 px-4 py-1.5 text-[0.8125rem] text-slate-200 backdrop-blur">
        <span>Best viewed in <b className="font-semibold text-white">Google Chrome</b></span>
        {document.fullscreenEnabled && (
          <>
            <span className="h-3.5 w-px bg-white/30" aria-hidden="true" />
            <button type="button" onClick={toggle} aria-pressed={full} className="inline-flex items-center gap-1.5 font-semibold text-white hover:underline">
              {full ? <Minimize className="h-3.5 w-3.5" /> : <Maximize className="h-3.5 w-3.5" />}{full ? 'Exit full screen' : 'Full screen'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

// The sign-in page ignores the 3D look the last person switched on in this
// browser, and puts it back when the page closes. (In the HRMS the theme
// itself is set to the default by ThemeContext while nobody is signed in.)
function useNeutralPage() {
  useEffect(() => {
    const h = document.documentElement;
    const d3 = h.dataset.d3;
    delete h.dataset.d3;
    return () => { if (d3 !== undefined) h.dataset.d3 = d3; };
  }, []);
}

/**
 * product   line under the logo ("HRMS Platform", "Files", "Careers Portal")
 * title     card heading · subtitle line under it
 * children  ({ c, input, dark }) => the form (c = card colours, input = input classes)
 * below     optional node under the trust badges (e.g. a link)
 */
export default function LoginShell({ product, title, subtitle, children, below = null }) {
  const [dark, setDark] = useState(false);   // same for everyone — not remembered
  useNeutralPage();

  const c = dark
    ? { card: 'border-white/10 bg-[#0f172a]/80', h: 'text-white', sub: 'text-slate-400', label: 'text-slate-200', input: 'bg-[#0b1020]/80 border-slate-700 text-white placeholder:text-slate-500', foot: 'text-slate-500', icon: 'text-slate-500', badge: 'bg-white/5 border-white/10 text-slate-300', line: 'border-white/10' }
    : { card: 'border-white/70 bg-white/70', h: 'text-slate-900', sub: 'text-slate-500', label: 'text-slate-800', input: 'bg-white/80 border-slate-200 text-slate-900 placeholder:text-slate-400', foot: 'text-slate-500', icon: 'text-slate-400', badge: 'bg-white/80 border-slate-200 text-slate-600', line: 'border-slate-200/70' };
  const input = `h-[3.25rem] w-full rounded-xl border pl-12 pr-4 text-[0.9375rem] outline-none transition focus:border-blue-500 focus:ring-4 focus:ring-blue-500/15 ${c.input}`;

  return (
    <div className="relative min-h-screen overflow-hidden font-sans">
      <style>{SCENE_CSS}</style>
      {/* full-bleed backdrop: night on the left → soft daylight on the right */}
      <div className="pointer-events-none absolute inset-0" aria-hidden="true"
        style={{ background: dark
          ? 'radial-gradient(50rem 30rem at 50% 105%, rgba(59,130,246,.45), transparent 60%), radial-gradient(40rem 30rem at 30% 70%, rgba(139,92,246,.3), transparent 60%), linear-gradient(100deg, #050a1a 0%, #070d22 45%, #0b1430 70%, #101b3a 100%)'
          : 'radial-gradient(50rem 30rem at 48% 105%, rgba(59,130,246,.55), transparent 60%), radial-gradient(40rem 30rem at 32% 70%, rgba(139,92,246,.35), transparent 60%), radial-gradient(30rem 40rem at 92% 30%, rgba(255,255,255,.95), transparent 60%), radial-gradient(22rem 30rem at 100% 85%, rgba(34,197,94,.35), transparent 60%), linear-gradient(100deg, #050a1a 0%, #070d22 38%, #1e2b52 56%, #9fb4d8 74%, #dbe6f4 88%, #eef3fa 100%)' }} />
      <div className="pointer-events-none absolute inset-0 opacity-[0.05]" aria-hidden="true"
        style={{ backgroundImage: 'linear-gradient(#fff 1px, transparent 1px), linear-gradient(90deg, #fff 1px, transparent 1px)', backgroundSize: '48px 48px', maskImage: 'linear-gradient(90deg, #000 0%, #000 40%, transparent 60%)', WebkitMaskImage: 'linear-gradient(90deg, #000 0%, #000 40%, transparent 60%)' }} />

      {/* light / dark for this page */}
      <div className="absolute right-6 top-6 z-20 flex rounded-full border border-white/50 bg-white/60 p-1 shadow-sm backdrop-blur" role="radiogroup" aria-label="Page colour">
        <button type="button" role="radio" aria-checked={!dark} aria-label="Light" onClick={() => setDark(false)} className={`flex h-9 w-9 items-center justify-center rounded-full ${!dark ? 'bg-white text-slate-900 shadow' : 'text-slate-500'}`}><Sun className="h-4 w-4" /></button>
        <button type="button" role="radio" aria-checked={dark} aria-label="Dark" onClick={() => setDark(true)} className={`flex h-9 w-9 items-center justify-center rounded-full ${dark ? 'bg-slate-700 text-white shadow' : 'text-slate-500'}`}><Moon className="h-4 w-4" /></button>
      </div>

      <div className="relative z-10 mx-auto flex min-h-screen max-w-[110rem] items-center gap-6 px-5 py-10 sm:px-10 lg:gap-8 lg:px-12">
        {/* ── Showcase ── */}
        <section className="hidden w-[30rem] shrink-0 flex-col self-stretch text-white lg:flex xl:w-[32rem]">
          <div className="flex items-center gap-3">
            <BrandMark size={52} />
            <div><BrandWordmark size={30} /><p className="mt-1 text-[0.9375rem] text-slate-300">{product}</p></div>
          </div>
          <span className="mt-10 inline-flex w-fit items-center gap-2 rounded-full border border-fuchsia-400/40 bg-fuchsia-500/10 px-4 py-1.5 text-[0.75rem] font-semibold tracking-wide text-fuchsia-200">
            <span className="h-1.5 w-1.5 rounded-full bg-orange-400" />CHAT · CALLS · MEETINGS
          </span>
          <h1 className="mt-5 text-[3rem] font-extrabold leading-[1.06] tracking-tight xl:text-[3.375rem]">
            Your team,<br />always <span style={GRADIENT_TEXT}>connected.</span>
          </h1>
          <p className="mt-4 text-[1.0625rem] leading-relaxed text-slate-300">Chat, calls and meetings with your team, clients and vendors — on the web, on Windows and on your phone.</p>

          <ul className="mt-7 grid grid-cols-2 gap-3">
            {FEATURES.map(({ Icon, title: t, sub, tone }) => (
              <li key={t} className="flex items-center gap-3 rounded-2xl border border-white/10 bg-white/[0.05] px-3.5 py-3 backdrop-blur-sm">
                <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br text-white ${tone}`} style={{ boxShadow: 'inset 0 1px 0 rgba(255,255,255,.4), 0 8px 14px -6px rgba(0,0,0,.6)' }}><Icon className="h-5 w-5" /></span>
                <span className="min-w-0"><span className="block truncate text-[0.875rem] font-semibold">{t}</span><span className="block truncate text-[0.75rem] text-slate-400">{sub}</span></span>
              </li>
            ))}
          </ul>

          <div className="mt-7 grid grid-cols-2 gap-3">
            {BADGES.map(([big, small]) => (
              <div key={small} className="flex items-center justify-center gap-2">
                <Laurel />
                <span className="text-center"><span className="block text-[1.25rem] font-extrabold leading-tight text-white">{big}</span><span className="block text-[0.75rem] text-slate-300">{small}</span></span>
                <Laurel flip />
              </div>
            ))}
          </div>

          <div className="relative mt-auto rounded-2xl border border-violet-400/30 bg-white/[0.05] p-5 pt-7 backdrop-blur-sm">
            <span className="absolute left-5 top-0 -translate-y-1/2 rounded-lg bg-blue-600 p-1.5 shadow-lg shadow-blue-600/40"><Sparkles className="h-4 w-4" /></span>
            <p className="text-[0.9375rem] leading-relaxed text-slate-200">One login with Sellspark HRMS: message a colleague, jump on a call or start a meeting — at home, on client sites or in the office.</p>
          </div>
        </section>

        {/* ── 3D scene (wide screens) ── */}
        <div className="hidden flex-1 justify-center 2xl:flex"><Scene /></div>

        {/* ── Sign in ── */}
        <section className="ml-auto w-full max-w-[30rem] lg:shrink-0">
          <div className={`rounded-[2rem] border p-7 shadow-[0_40px_100px_-30px_rgba(15,23,42,0.5)] backdrop-blur-2xl sm:p-10 ${c.card}`}>
            <div className="flex items-center gap-3">
              <BrandMark size={48} />
              <div><BrandWordmark size={28} /><p className={`mt-1 text-[0.9375rem] ${c.sub}`}>{product}</p></div>
            </div>
            <h2 className={`mt-8 text-[1.875rem] font-extrabold tracking-tight ${c.h}`}>{title}</h2>
            <p className={`mt-1 text-[1rem] ${c.sub}`}>{subtitle}</p>

            {children({ c, input, dark })}

            <div className={`mt-8 grid grid-cols-3 gap-2 border-t pt-6 ${c.line}`}>
              {[[ShieldCheck, 'Secure login'], [KeyRound, 'JWT protected'], [Fingerprint, 'Role-based access']].map(([I, l]) => (
                <div key={l} className="flex flex-col items-center gap-2 text-center">
                  <span className={`flex h-11 w-11 items-center justify-center rounded-full border shadow-sm ${c.badge}`}><I className="h-5 w-5" /></span>
                  <span className={`text-[0.8125rem] ${c.sub}`}>{l}</span>
                </div>
              ))}
            </div>
            {below}
            <p className={`mt-5 text-center text-[0.8125rem] ${c.foot}`}>© {new Date().getFullYear()} Sellspark. All rights reserved.</p>
          </div>
        </section>
      </div>

      <ViewHint />
    </div>
  );
}
