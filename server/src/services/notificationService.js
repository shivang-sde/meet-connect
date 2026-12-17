// ─────────────────────────────────────────────────────────────
// src/services/notificationService.js  —  Connect's notifications (+ the HRMS bell)
// ─────────────────────────────────────────────────────────────
// Same call as in HRMS: createNotification({ userId, type, title, message, link, entityType, entityId, push })
//   • always kept in Connect's own notifications table (Activity, unread counts) and
//     the person's open Connect tabs hear 'notify:changed'
//   • type 'chat' (messages, lobby knocks, meeting ring-ins, missed calls): Connect only —
//     plus the phone push through HRMS when push is on
//   • anything else (meeting invites, reminders, alerts): also the HRMS bell, which sends
//     the phone push / rings like a call by the person's own settings, as before
// Links are made full Connect addresses (CONNECT_PUBLIC_URL) when they leave Connect.
// ─────────────────────────────────────────────────────────────

const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const hrms = require('./hrms');
const { LEGACY_WORKSPACE_ID } = require('../config/workspace');

const PUBLIC = () => String(process.env.CONNECT_PUBLIC_URL || 'https://connect.allatone.in').replace(/\/$/, '');
// HRMS's chat links (/chat?…) are /chatapp here
function connectLink(link) {
  if (!link || !String(link).startsWith('/')) return link || null;
  const l = String(link).replace(/^\/(portal\/|intern\/)?chat(?=\/?(\?|#|$))/, '/chatapp');
  return `${PUBLIC()}${l}`;
}

function changed(userIds) {
  try { require('./chatRealtime').emitToUsers([...new Set(userIds.filter(Boolean))], 'notify:changed', {}); } catch { /* realtime not up (scripts, tests) */ }
}

// `workspaceId` decides which workspace's Activity the notification belongs to.
// Callers that know the meeting / chat pass its workspace; integration paths
// that have no workspace yet fall back to the legacy workspace.
async function createNotification({ userId, workspaceId = null, type, title, message, link, entityType, entityId, push = true }) {
  try {
    if (!userId) return;
    await pool.execute(
      'INSERT INTO notifications (id, workspace_id, user_id, type, title, message, link, entity_type, entity_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [uuidv4(), workspaceId || LEGACY_WORKSPACE_ID, userId, type, String(title || '').slice(0, 300), message || null, link || null, entityType || null, entityId || null]);
    changed([userId]);
    const out = { userId, type, title, message: message || null, link: connectLink(link), entityType: entityType || null, entityId: entityId || null };
    if (type === 'chat') { if (push) hrms.push({ kind: 'notify', userId, title, body: message, link: out.link, type }); return; }
    hrms.notify({ ...out, push });
  } catch (err) {
    console.error('Failed to create notification:', err.message);
  }
}

module.exports = { createNotification, connectLink, changed };
