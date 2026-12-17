// ─────────────────────────────────────────────────────────────
// src/services/auditService.js  —  who did what (Phase 1)
// ─────────────────────────────────────────────────────────────
// Administrative and security actions are written to audit_log. Recording must
// never break the operation it describes, so failures here are logged and
// swallowed. Nothing secret (password, token, hash) is ever put in `detail`.
// ─────────────────────────────────────────────────────────────

const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');

const SECRET_KEYS = /^(password|current_password|new_password|password_hash|token|refresh_token|access_token|secret|pin|hash)$/i;

function scrub(detail) {
  if (!detail || typeof detail !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(detail)) {
    if (SECRET_KEYS.test(k)) continue;
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? scrub(v) : v;
  }
  return out;
}

// `conn` runs the insert on an open transaction. That is how a multi-step
// operation keeps its audit rows honest: an audit record written on the same
// connection disappears if the transaction rolls back, and a failure to write
// it fails the operation instead of leaving an unrecorded success.
async function record({
  workspaceId = null, actorPrincipalId = null, action, targetType = null,
  targetId = null, outcome = 'success', detail = null, ip = null, conn = null,
}) {
  try {
    await (conn || pool).execute(
      `INSERT INTO audit_log (id, workspace_id, actor_principal_id, action, target_type, target_id, outcome, detail, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [uuidv4(), workspaceId, actorPrincipalId, String(action).slice(0, 80), targetType,
        targetId === null || targetId === undefined ? null : String(targetId).slice(0, 191),
        outcome, detail ? JSON.stringify(scrub(detail)) : null, ip ? String(ip).slice(0, 64) : null],
    );
  } catch (err) {
    if (conn) throw err;
    console.warn('audit_log:', err.message);
  }
}

// convenience for the middleware: req → actor
const fromReq = (req) => ({
  actorPrincipalId: req.user?.principalId || null,
  workspaceId: req.workspace?.id || req.user?.workspaceId || null,
  ip: req.ip || null,
});

module.exports = { record, fromReq, scrub };
