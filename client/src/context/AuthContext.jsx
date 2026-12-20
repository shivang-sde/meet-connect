// ─────────────────────────────────────────────────────────────
// src/context/AuthContext.jsx  —  Global Auth State
// ─────────────────────────────────────────────────────────────
// WHAT IS CONTEXT?
//   A way to share data between components without passing
//   props through every level. Think of it as a global store
//   for things like "who is the current user?".
//
// HOW TO USE IT:
//   1. Wrap <App /> with <AuthProvider> (done in main.jsx)
//   2. Inside any component, call:   const { user, login } = useAuth();
// ─────────────────────────────────────────────────────────────

import { createContext, useContext, useState, useEffect } from 'react';
import { authApi, connectApi } from '../api/endpoints';
import { onChat } from '../chat/chatSocket';

// 1. Create the context (empty placeholder)
const AuthContext = createContext(null);

// 2. Custom hook — so components write useAuth() instead of useContext(AuthContext)
export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside <AuthProvider>');
  }
  return ctx;
}

// 3. The Provider — wraps the app and holds the state
export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);  // true while we check cookie

  // ── On app load, check if the user has a valid session ───
  useEffect(() => {
    checkAuth();
  }, []);

  // ── Permissions changed by an admin: re-read them without a refresh ──
  // (the server says "access:changed"; also when the window comes back after a while)
  useEffect(() => {
    if (!user?.id) return undefined;
    let last = Date.now();
    const reread = () => {
      last = Date.now();
      authApi.getMe().then((r) => setUser((u) => (u ? { ...u, ...r.data.data.user } : u))).catch(() => {});
    };
    const off = onChat('access:changed', reread);
    const back = () => { if (document.visibilityState === 'visible' && Date.now() - last > 60000) reread(); };
    document.addEventListener('visibilitychange', back);
    window.addEventListener('focus', back);
    return () => { off(); document.removeEventListener('visibilitychange', back); window.removeEventListener('focus', back); };
  }, [user?.id]);

  async function checkAuth() {
    try {
      // If cookie is valid, /auth/me returns user info
      const res = await authApi.getMe();
      setUser(res.data.data.user);
    } catch (err) {
      // No valid session — user is not logged in, that's fine
      setUser(null);
    } finally {
      setLoading(false);
    }
  }

  // ── LOGIN ────────────────────────────────────────────────
  // Returns the user, or { mfaRequired, mfaToken } when two-factor is on
  async function login(email, password) {
    const res = await authApi.login(email, password);
    if (res.data.data.mfaRequired) return res.data.data;
    setUser(res.data.data.user);
    return res.data.data.user;
  }

  // Sign in through a verified HRMS or CRM handoff token.
  async function exchangeHandoff(token, source = 'hrms') {
    const res = source === 'crm' ? await connectApi.exchangeCrmHandoff(token) : await connectApi.exchangeHandoff(token);
    setUser(res.data.data.user);
    return res.data.data;
  }

  // Sign-in step 2: authenticator code (or backup code)
  async function verifyMfa(mfaToken, code) {
    const res = await authApi.mfaVerify(mfaToken, code);
    setUser(res.data.data.user);
    return res.data.data.user;
  }

  // ── WORKSPACE ──────────────────────────────────────────────
  // Several workspaces → the person picks one; the server re-issues the session
  // cookies for it. A full reload keeps every cached screen and the live socket
  // from drifting into the previous workspace.
  async function selectWorkspace(workspaceId, { reload = false } = {}) {
    const res = await authApi.selectWorkspace(workspaceId);
    setUser(res.data.data.user);
    if (reload) window.location.assign(window.location.pathname + window.location.search);
    return res.data.data.user;
  }

  // ── LOGOUT ───────────────────────────────────────────────
  async function logout() {
    try {
      await authApi.logout();
    } catch (err) {
      // even if the server call fails, we clear local state
      console.error('Logout error:', err);
    } finally {
      setUser(null);
    }
  }

  // ── Helper: does the current user have this role? ───────
  function hasRole(...allowedRoles) {
    return user && allowedRoles.includes(user.role);
  }

  // The "value" is what components get when they call useAuth()
  // after you change your own name etc.: read yourself again
  const refreshUser = () => authApi.getMe().then((r) => setUser((u) => (u ? { ...u, ...r.data.data.user } : u))).catch(() => {});

  const value = {
    user,
    loading,
    refreshUser,
    login,
    exchangeHandoff,
    verifyMfa,
    selectWorkspace,
    logout,
    hasRole,
    isAuthenticated: !!user,
  };

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
}
