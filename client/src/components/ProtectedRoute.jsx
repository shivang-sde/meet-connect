// ─────────────────────────────────────────────────────────────
// src/components/ProtectedRoute.jsx
// ─────────────────────────────────────────────────────────────
// Wraps routes that require authentication.
//
// USAGE:
//   <Route element={<ProtectedRoute />}>
//     <Route path="/dashboard" element={<Dashboard />} />
//   </Route>
//
//   <Route element={<ProtectedRoute allowedRoles={['super_admin', 'hr_manager']} />}>
//     <Route path="/users" element={<Users />} />
//   </Route>
// ─────────────────────────────────────────────────────────────

import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { canAny } from '../utils/permissions';

// permission: a key or a list of keys (any one is enough)
export default function ProtectedRoute({ allowedRoles = null, permission = null }) {
  const { user, loading } = useAuth();
  const location = useLocation();

  // ── Still checking auth status — show a spinner ──────────
  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="h-10 w-10 animate-spin rounded-full border-4 border-brand-600 border-t-transparent" />
      </div>
    );
  }

  // ── Not logged in — redirect to /login ───────────────────
  if (!user) {
    // `state` remembers where the user wanted to go,
    // so we can send them back after login.
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  // ── Logged in but wrong role — to this role's home ──────
  // ("/" picks it: staff → /dashboard, clients → /portal, interns → /intern;
  //  sending everyone to /dashboard looped forever for client logins)
  if (allowedRoles && !allowedRoles.includes(user.role)) {
    return <Navigate to="/" replace />;
  }

  // ── Logged in but the role lacks the permission ─────────
  if (permission && !canAny(user, Array.isArray(permission) ? permission : [permission])) {
    return <Navigate to="/" replace />;
  }

  // ── All good — render the child route ───────────────────
  return <Outlet />;
}
