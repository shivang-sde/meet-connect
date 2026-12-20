// ─────────────────────────────────────────────────────────────
// src/services/accessService.js  —  who may do what (from HRMS Roles & Permissions)
// ─────────────────────────────────────────────────────────────
// The people copy (services/directory.js) brings each account's role, whether it
// has Full access, and its permission keys, as HRMS works them out. Here they are
// read back the way HRMS's own accessService does it, so every check in the chat
// and meeting code (can(req, 'meetings.create') …) means the same thing.
//   getAccess(userId) → { userId, role, ownRole, fullAccess, roleId, roleName, permissions:Set, isActive } | null
//   can(req, key)     → true / false
// Cached for 30 s, like HRMS (a deactivation reaches Connect at the next sync).
// ─────────────────────────────────────────────────────────────

const { pool } = require('../config/db');

const TTL_MS = 30 * 1000;
const cache = new Map();

// A Connect-owned account has no HRMS role to inherit, and Phase 1 has no screen
// that edits permissions per person. Rather than leave it unable to do anything,
// it gets the everyday set: chat, meetings it is part of, and their recordings.
// Anything administrative (retention, workspace settings, deleting recordings)
// stays off. A later phase replaces this with explicit per-principal permissions.
const CONNECT_MEMBER_PERMISSIONS = [
  'meetings.create', 'meetings.edit', 'meetings.notify',
  'meeting_recordings.view', 'meeting_recordings.create',
];

// Collaboration keys every active workspace member gets, including HRMS/CRM-
// provisioned members whose legacy HRMS `users` projection has no Connect
// permission keys. Recording permissions are deliberately NOT included: they
// stay with the role permission and company policy.
const MEMBER_COLLAB_PERMISSIONS = [
  'meetings.create', 'meetings.edit', 'meetings.notify',
];

async function getAccess(userId) {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.access;
  const [[u]] = await pool.query('SELECT id, role, role_id, role_name, full_access, permissions, is_active FROM users WHERE id = ?', [userId]);
  if (!u) {
    // Synced HRMS/CRM members have a Connect principal but no mirror row in the
    // legacy `users` table. They get the everyday member permissions (start and
    // join meetings, chat, calls). Workspace administration stays gated by the
    // membership role, never by these feature permissions.
    const [[p]] = await pool.query('SELECT id, status, is_independent FROM connect_principals WHERE id = ?', [userId]);
    if (!p) return null;
    const own = {
      userId: p.id, role: 'member', ownRole: 'member', fullAccess: false,
      roleId: null, roleName: 'Connect member',
      permissions: new Set(CONNECT_MEMBER_PERMISSIONS), isActive: p.status === 'active',
    };
    cache.set(userId, { at: Date.now(), access: own });
    return own;
  }
  let keys = u.permissions;
  if (typeof keys === 'string') { try { keys = JSON.parse(keys); } catch { keys = []; } }
  const full = u.role === 'super_admin' || !!u.full_access;
  const access = {
    userId: u.id,
    role: full ? 'super_admin' : u.role,
    ownRole: u.role,
    fullAccess: full,
    roleId: u.role_id || null,
    roleName: u.role_name || u.role,
    permissions: new Set(Array.isArray(keys) ? keys : []),
    isActive: !!u.is_active,
  };
  cache.set(userId, { at: Date.now(), access });
  return access;
}

function invalidateUser(userId) { if (userId) cache.delete(userId); else cache.clear(); }
const can = (req, key) => !!req.user?.permissions?.has(key);

module.exports = { getAccess, invalidateUser, can, CONNECT_MEMBER_PERMISSIONS, MEMBER_COLLAB_PERMISSIONS };
