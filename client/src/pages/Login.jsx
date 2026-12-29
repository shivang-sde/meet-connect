// ─────────────────────────────────────────────────────────────
// src/pages/Login.jsx  —  Sign in to Sellspark Connect (every role: staff, interns, clients)
// ─────────────────────────────────────────────────────────────
// The shared Sellspark sign-in screen (components/login/LoginShell) with
// the form: email, password (show / hide), Remember me, Forgot
// password and the two-step code. Everyone gets the same screen — it
// does not take the last user's theme, 3D look or dark mode.
// ─────────────────────────────────────────────────────────────

import { useState, useEffect } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { ArrowRight, Eye, EyeOff, Loader2, Lock, Mail, ShieldCheck } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import ForgotPasswordModal from '../components/ForgotPasswordModal';
import LoginShell, { BUTTON, BUTTON_BG } from '../components/login/LoginShell';

const EMAIL_KEY = 'login.email';
const read = (k) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
const write = (k, v) => { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch { /* storage blocked */ } };

// back to the page they asked for, with its details (a meeting link, /chatapp?c=…)
const afterLogin = (location) => { const f = location.state?.from; return f?.pathname ? `${f.pathname}${f.search || ''}${f.hash || ''}` : '/chatapp'; };

export default function Login() {
  const { login, verifyMfa, selectWorkspace, logout, isAuthenticated, loading, user, exchangeHandoff } = useAuth();
  const [handoffBusy, setHandoffBusy] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();
  const saved = read(EMAIL_KEY);
  const [email, setEmail] = useState(saved);
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(!!saved);
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [forgot, setForgot] = useState(false);
  const [mfa, setMfa] = useState(null);          // challenge token after the password
  const [code, setCode] = useState('');
  const [backup, setBackup] = useState(false);
  // Several workspaces and no chosen one yet (D-9): the person must pick.
  const mine = user?.workspaces || [];
  const picking = isAuthenticated && user?.needsWorkspaceSelection && mine.length > 1 ? mine : null;
  const isPlatformAdmin = !!user?.isPlatformAdmin;

  // Signed in with no workspace at all (D-9: zero active memberships → deny):
  // say so instead of bouncing to an app that will refuse every request.
  // A platform administrator may legitimately have no customer workspace.
  const noWorkspace = isAuthenticated && !picking && !user?.workspace && !isPlatformAdmin;

  // Complete a source (HRMS or CRM) handoff when the URL carries a token.
  useEffect(() => {
    if (loading || isAuthenticated) return;
    const params = new URLSearchParams(window.location.search);
    const token = params.get('handoffToken') || params.get('token');
    const source = params.get('source') === 'crm' ? 'crm' : 'hrms';
    if (!token) return;
    setHandoffBusy(true);
    exchangeHandoff(token, source)
      .then(() => { setHandoffBusy(false); navigate(afterLogin(location), { replace: true }); })
      .catch((err) => { setHandoffBusy(false); toast.error(err?.response?.data?.message || 'Source sign-in failed'); });
  }, [loading, isAuthenticated]);

  if (!loading && isAuthenticated && !picking && !noWorkspace) {
    return <Navigate to={isPlatformAdmin ? '/admin/crm' : afterLogin(location)} replace />;
  }

  async function submit(e) {
    e.preventDefault();
    if (!email.trim() || !password) { toast.error('Enter your email and password'); return; }
    setBusy(true);
    try {
      const r = await login(email.trim(), password);
      write(EMAIL_KEY, remember ? email.trim() : '');
      if (r?.mfaRequired) { setMfa(r.mfaToken); setCode(''); setBackup(false); return; }
      toast.success('Welcome back!');
      // Several workspaces and none chosen yet: the picker below must stay on
      // screen. Navigating here would enter the app without a workspace.
      if (r?.needsWorkspaceSelection || !r?.workspace) return;
      navigate(afterLogin(location), { replace: true });
    } catch (err) {
      toast.error(err.response?.data?.message || 'Invalid email or password');
    } finally { setBusy(false); }
  }

  async function submitCode(e) {
    e.preventDefault();
    const c2 = code.trim();
    if (backup ? !/^[a-z0-9]{4}-?[a-z0-9]{4}$/i.test(c2) : !/^\d{6}$/.test(c2)) { toast.error(backup ? 'Enter a backup code like ab12-cd34' : 'Enter the 6-digit code'); return; }
    setBusy(true);
    try {
      await verifyMfa(mfa, c2);
      toast.success('Welcome back!');
      navigate(afterLogin(location), { replace: true });
    } catch (err) {
      const msg = err.response?.data?.message || 'That code is not right';
      toast.error(msg);
      // Expired / used-up challenge or a lock → start again from the password
      if (/password again|locked/i.test(msg)) { setMfa(null); setPassword(''); }
      setCode('');
    } finally { setBusy(false); }
  }

  async function choose(id) {
    setBusy(true);
    try {
      // A full reload, exactly like the header switcher: the new workspace cookie
      // is what every later request and the live socket must use, and nothing
      // cached from the previous context may survive the switch.
      await selectWorkspace(id, { reload: true });
      toast.success('Welcome back!');
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not open that workspace');
    } finally { setBusy(false); }
  }

  if (noWorkspace) {
    return (
      <LoginShell product="Sellspark Connect" title="No workspace yet" subtitle="Your account is not a member of any workspace">
        {({ c }) => (
          <div className="mt-7 space-y-4">
            <p className={`text-[0.9375rem] ${c.sub}`}>
              You are signed in as <b>{user?.email}</b>, but no workspace has added you.
              Ask an administrator to add you to a workspace, then sign in again.
            </p>
            <button type="button" onClick={logout} className={BUTTON} style={BUTTON_BG}>Sign out</button>
          </div>
        )}
      </LoginShell>
    );
  }

  if (picking) {
    return (
      <LoginShell product="Sellspark Connect" title="Choose a workspace" subtitle="Your account belongs to more than one">
        {({ c }) => (
          <div className="mt-7 space-y-3">
            {picking.map((w) => (
              <button key={w.id} type="button" disabled={busy} onClick={() => choose(w.id)}
                className="flex w-full items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white/80 px-4 py-3.5 text-left transition hover:border-blue-500 hover:bg-blue-50/60">
                <span className="min-w-0">
                  <span className={`block truncate text-[0.9375rem] font-semibold ${c.label}`}>{w.name}</span>
                  <span className={`block text-[0.75rem] ${c.sub}`}>{w.role === 'WORKSPACE_ADMIN' ? 'Workspace admin' : 'Member'}</span>
                </span>
                {busy ? <Loader2 className="h-5 w-5 animate-spin text-slate-400" /> : <ArrowRight className="h-5 w-5 shrink-0 text-slate-400" />}
              </button>
            ))}
            <p className={`pt-1 text-[0.8125rem] ${c.sub}`}>You can switch again later from the chat header.</p>
          </div>
        )}
      </LoginShell>
    );
  }

  return (
    <>
      <LoginShell product="Sellspark Connect" title={mfa ? 'Two-step verification' : 'Welcome back'}
        subtitle={mfa ? (backup ? 'Enter one of your backup codes' : 'Enter the 6-digit code from your authenticator app') : 'Sign in to Sellspark Connect'}>
        {({ c, input }) => (mfa ? (
          <form onSubmit={submitCode} noValidate className="mt-7 space-y-5">
            <div>
              <label htmlFor="login-code" className={`mb-2 block text-[0.9375rem] font-semibold ${c.label}`}>{backup ? 'Backup code' : 'Authentication code'}</label>
              <div className="relative">
                <ShieldCheck className={`pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 ${c.icon}`} />
                <input id="login-code" key={backup ? 'b' : 'a'} autoFocus autoComplete="one-time-code" inputMode={backup ? 'text' : 'numeric'} maxLength={backup ? 9 : 6} value={code}
                  onChange={(e) => setCode(backup ? e.target.value : e.target.value.replace(/\D/g, ''))} placeholder={backup ? 'ab12-cd34' : '123456'}
                  className={`${input} text-[1.25rem] font-semibold tracking-[0.35em]`} />
              </div>
              <p className={`mt-2 text-[0.875rem] ${c.sub}`}>Signing in as <b>{email.trim()}</b></p>
            </div>
            <button type="submit" disabled={busy} className={BUTTON} style={BUTTON_BG}>
              {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : null}{busy ? 'Checking…' : 'Verify and sign in'}{!busy && <ArrowRight className="h-5 w-5" />}
            </button>
            <div className="flex items-center justify-between gap-3 text-[0.9375rem]">
              <button type="button" onClick={() => { setMfa(null); setPassword(''); }} className={`font-semibold hover:underline ${c.label}`}>← Back</button>
              <button type="button" onClick={() => { setBackup((b) => !b); setCode(''); }} className="font-semibold text-blue-600 hover:underline">{backup ? 'Use the app code' : 'Lost your phone? Use a backup code'}</button>
            </div>
          </form>
        ) : (
          <form onSubmit={submit} noValidate className="mt-7 space-y-5">
            <div>
              <label htmlFor="login-email" className={`mb-2 block text-[0.9375rem] font-semibold ${c.label}`}>Email address</label>
              <div className="relative">
                <Mail className={`pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 ${c.icon}`} />
                <input id="login-email" type="email" autoComplete="username" autoFocus={!saved} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" className={input} />
              </div>
            </div>
            <div>
              <label htmlFor="login-password" className={`mb-2 block text-[0.9375rem] font-semibold ${c.label}`}>Password</label>
              <div className="relative">
                <Lock className={`pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 ${c.icon}`} />
                <input id="login-password" type={show ? 'text' : 'password'} autoComplete="current-password" autoFocus={!!saved} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Enter your password" className={`${input} pr-12`} />
                <button type="button" onClick={() => setShow((s) => !s)} aria-label={show ? 'Hide password' : 'Show password'} className={`absolute right-3 top-1/2 -translate-y-1/2 rounded-lg p-1.5 hover:bg-slate-500/10 ${c.icon}`}>{show ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}</button>
              </div>
            </div>
            <div className="flex items-center justify-between gap-3">
              <label className={`flex cursor-pointer items-center gap-2.5 text-[0.9375rem] ${c.label}`}>
                <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="h-5 w-5 rounded border-slate-300 text-blue-600 focus:ring-blue-500" />Remember me
              </label>
              <button type="button" onClick={() => setForgot(true)} className="text-[0.9375rem] font-semibold text-blue-600 hover:underline">Forgot password?</button>
            </div>
            <button type="submit" disabled={busy} className={BUTTON} style={BUTTON_BG}>
              {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : null}{busy ? 'Signing in…' : 'Sign in'}{!busy && <ArrowRight className="h-5 w-5" />}
            </button>
            <div className="relative my-2 text-center text-[0.8125rem] text-slate-400">
              <span className="bg-white/0 px-2">or sign in with your source account</span>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <button type="button" disabled={handoffBusy} onClick={async () => {
                const ad = window.allatoneDesktop?.auth;
                if (ad) {
                  const r = await ad.start('HRMS');
                  if (!r?.ok) toast.error(r?.error || 'Desktop sign-in failed');
                  else window.alert(`Enter this code in your browser to approve: ${r.userCode}`);
                } else {
                  window.location.href = `${import.meta.env.VITE_HRMS_URL || 'https://hrms.sellspark.in'}/login?returnTo=${encodeURIComponent(window.location.origin + '/login?source=hrms')}`;
                }
              }} className="rounded-xl border border-slate-200 bg-white/80 px-3 py-2.5 text-[0.875rem] font-semibold text-slate-700 hover:bg-slate-50">HRMS</button>
              <button type="button" disabled={handoffBusy} onClick={async () => {
                const ad = window.allatoneDesktop?.auth;
                if (ad) {
                  const r = await ad.start('CRM');
                  if (!r?.ok) toast.error(r?.error || 'Desktop sign-in failed');
                  else window.alert(`Enter this code in your browser to approve: ${r.userCode}`);
                } else {
                  window.location.href = `${import.meta.env.VITE_CRM_URL || 'https://sparkcrm.sellspark.in'}/login?returnTo=${encodeURIComponent(window.location.origin + '/login?source=crm')}`;
                }
              }} className="rounded-xl border border-slate-200 bg-white/80 px-3 py-2.5 text-[0.875rem] font-semibold text-slate-700 hover:bg-slate-50">CRM</button>
            </div>
          </form>
        ))}
      </LoginShell>
      {forgot && <ForgotPasswordModal onClose={() => setForgot(false)} />}
    </>
  );
}
