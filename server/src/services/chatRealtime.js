// ─────────────────────────────────────────────────────────────
// src/services/chatRealtime.js  —  live updates for Allatone Connect
// ─────────────────────────────────────────────────────────────
// One socket.io server on the API (path /api/socket — it goes through the same
// /api proxy; nginx needs the WebSocket "Upgrade" headers there).
//
// Every room is workspace-scoped:
//   w:<workspace>                everyone in one workspace
//   w:<workspace>:u:<principal>  one person, in one workspace
//   w:<workspace>:c:<chat>       one conversation (used by the meeting page)
// There is no global "staff" room any more: it delivered one workspace's events
// to everyone signed in, whatever workspace they were in.
//
// Authorisation, not just authentication:
//   • the socket is authenticated with the same access_token cookie as REST, and
//     the principal's active membership is checked before any room is joined;
//   • a connection with no workspace context (several memberships, none chosen)
//     is refused with 'workspace_required' so the app shows the picker;
//   • a client can never ask to join an arbitrary room — it only ever gets the
//     rooms the server decides on;
//   • revoked memberships and deactivated accounts are disconnected
//     (kickWorkspace / kick), and typing is checked against the conversation.
//
// Online = at least one open socket (this server keeps the count; one API
// instance — several instances would need the socket.io Redis adapter).
// ─────────────────────────────────────────────────────────────

const { Server } = require('socket.io');
const { pool } = require('../config/db');
const { getAccess } = require('./accessService');
const presence = require('./presence');

let io = null;
const sockets = new Map();   // userId → open socket count
const lastSeen = new Map();  // userId → Date (when the last socket closed)

function cookieOf(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

// ── workspace resolution (cached briefly) ──
const wsCache = new Map();   // userId → { at, ids }
const WS_TTL = 30 * 1000;

async function workspaceIdsOf(userId) {
  const hit = wsCache.get(userId);
  if (hit && Date.now() - hit.at < WS_TTL) return hit.ids;
  const [rows] = await pool.query(
    `SELECT m.workspace_id FROM workspace_memberships m JOIN connect_workspaces w ON w.id = m.workspace_id
      WHERE m.principal_id = ? AND m.status = 'active' AND w.status = 'active'`, [userId]);
  const ids = rows.map((r) => r.workspace_id);
  wsCache.set(userId, { at: Date.now(), ids });
  return ids;
}
const forgetWorkspaces = (userId = null) => (userId ? wsCache.delete(userId) : wsCache.clear());

// conversation → workspace (a conversation never moves between workspaces)
const convCache = new Map();
async function workspaceOfConversation(conversationId) {
  const hit = convCache.get(conversationId);
  if (hit && Date.now() - hit.at < 60000) return hit.id;
  const [[c]] = await pool.query('SELECT workspace_id FROM chat_conversations WHERE id = ?', [conversationId]);
  const id = c?.workspace_id || null;
  convCache.set(conversationId, { at: Date.now(), id });
  return id;
}
const forgetConversation = (id) => { convCache.delete(id); if (id) memberCache.delete(id); };

// ── conversation members (cached a few seconds — typing events are frequent) ──
const memberCache = new Map();
async function members(conversationId) {
  const hit = memberCache.get(conversationId);
  if (hit && Date.now() - hit.at < 10000) return hit.ids;
  const [rows] = await pool.query('SELECT user_id FROM chat_members WHERE conversation_id = ? AND left_at IS NULL', [conversationId]);
  const ids = rows.map((r) => r.user_id);
  memberCache.set(conversationId, { at: Date.now(), ids });
  return ids;
}
const forget = (conversationId) => { memberCache.delete(conversationId); convCache.delete(conversationId); };

const personalRoom = (ws, userId) => `w:${ws}:u:${userId}`;
const workspaceRoom = (ws) => `w:${ws}`;

/**
 * Send one event to these people. Every room the person can be reached in is
 * resolved server-side, so a caller can never address another workspace.
 * `workspaceId` narrows delivery to one workspace when the caller knows it.
 */
async function emitToUsers(userIds, event, data, workspaceId = null) {
  if (!io) return;
  for (const u of new Set((userIds || []).filter(Boolean))) {
    const ids = workspaceId ? [workspaceId] : await workspaceIdsOf(u).catch(() => []);
    for (const ws of ids) io.to(personalRoom(ws, u)).emit(event, data);
  }
}

async function emitToConversation(conversationId, event, data, exceptUserId = null) {
  if (!io) return;
  const ws = await workspaceOfConversation(conversationId).catch(() => null);
  if (!ws) return;
  const ids = (await members(conversationId)).filter((u) => u !== exceptUserId);
  for (const u of ids) io.to(personalRoom(ws, u)).emit(event, data);
}

async function emitToWorkspace(workspaceId, event, data) {
  if (io && workspaceId) io.to(workspaceRoom(workspaceId)).emit(event, data);
}

const isOnline = (userId) => (sockets.get(userId) || 0) > 0;
const seenAt = (userId) => (isOnline(userId) ? null : lastSeen.get(userId) || null);
const showsOnline = (userId) => presence.showsOnline(userId);

// People who chat with this person (to tell them about online / offline)
async function contactsOf(userId) {
  const [rows] = await pool.query(
    `SELECT DISTINCT b.user_id FROM chat_members a INNER JOIN chat_conversations c ON c.id = a.conversation_id AND c.kind = 'direct'
       INNER JOIN chat_members b ON b.conversation_id = a.conversation_id AND b.user_id <> a.user_id
      WHERE a.user_id = ?`, [userId]);
  return rows.map((r) => r.user_id);
}

// A person's status changed: tell them and the people they chat with, inside
// each workspace those people actually share.
async function emitPresence(userId, full, forOutside) {
  if (!io) return;
  const [mine, contacts] = await Promise.all([
    workspaceIdsOf(userId).catch(() => []),
    contactsOf(userId).catch(() => []),
  ]);
  for (const ws of mine) io.to(personalRoom(ws, userId)).emit('presence', full);
  if (!contacts.length) return;
  const [contactRows] = await pool.query('SELECT id, role FROM users WHERE id IN (?)', [contacts]);
  for (const c of contactRows) {
    const staff = !['client_admin', 'client_user', 'vendor_admin', 'vendor_user'].includes(c.role);
    const payload = staff ? full : forOutside;
    const ids = await workspaceIdsOf(c.id).catch(() => []);
    for (const ws of ids) if (mine.includes(ws)) io.to(personalRoom(ws, c.id)).emit('presence', payload);
  }
}

// staff = the people who used to receive the workspace-wide broadcasts
function isStaffRole(role) {
  return !['client_admin', 'client_user', 'vendor_admin', 'vendor_user'].includes(role);
}

function init(server) {
  if (io) return io;

  const allowed = [process.env.CLIENT_URL, ...String(process.env.EXTRA_ORIGINS || '').split(',')]
    .map((s) => String(s || '').trim().replace(/\/$/, '')).filter(Boolean);

  io = new Server(server, {
    path: '/api/socket',
    serveClient: false,
    cors: {
      // was `origin: true` — any site could open a socket. Same rule as the API.
      origin: (origin, cb) => (!origin || allowed.includes(origin) ? cb(null, true) : cb(new Error('Not allowed by CORS'))),
      credentials: true,
    },
    pingInterval: 25000,
    pingTimeout: 20000,
    maxHttpBufferSize: 64 * 1024,   // messages and files go through the REST API, not the socket
  });

  io.use(async (socket, next) => {
    try {
      const token = cookieOf(socket.handshake.headers.cookie, 'access_token');
      if (!token) return next(new Error('signed_out'));
      // Same resolver as REST: principal + verified membership (or a refusal).
      const user = await require('../middleware/auth').resolve(token, null);
      if (!user.workspaceId) return next(new Error('workspace_required'));
      socket.data.user = user;
      socket.data.userId = user.principalId;   // existing handlers still read this
      next();
    } catch (e) {
      if (e?.code === 'WORKSPACE_ACCESS_DENIED') return next(new Error('workspace_denied'));
      if (e?.code === 'ACCOUNT_INACTIVE' || e?.code === 'ACCOUNT_REMOVED') return next(new Error('signed_out'));
      if (e?.statusCode === 401) return next(new Error('signed_out'));
      next(new Error('error'));
    }
  });

  io.on('connection', async (socket) => {
    const me = socket.data.user.principalId;
    const ws = socket.data.user.workspaceId;

    socket.join(personalRoom(ws, me));
    if (isStaffRole(socket.data.user.role)) socket.join(workspaceRoom(ws));
    sockets.set(me, (sockets.get(me) || 0) + 1);
    presence.attach(socket);

    // typing in a conversation → the other members of THAT conversation
    let lastTyping = 0;
    socket.on('typing', async (msg) => {
      try {
        const cid = String(msg?.conversationId || '');
        if (!cid || Date.now() - lastTyping < 1500) return;
        lastTyping = Date.now();
        if ((await workspaceOfConversation(cid)) !== ws) return;   // another workspace's chat
        const ids = await members(cid);
        if (!ids.includes(me)) return;                             // not a member
        emitToUsers(ids.filter((u) => u !== me), 'typing', { conversationId: cid, userId: me, stop: !!msg?.stop }, ws);
      } catch { /* ignore */ }
    });

    // who of these is online (the chat list asks on open)
    socket.on('presence:ask', async (ids, reply) => {
      if (typeof reply !== 'function' || !Array.isArray(ids)) return;
      try {
        let list = ids.slice(0, 500).map(String);
        if (list.length) {
          const [rows] = await pool.query(
            `SELECT p.id FROM connect_principals p
               JOIN workspace_memberships m ON m.principal_id = p.id AND m.workspace_id = ? AND m.status = 'active'
              WHERE p.id IN (?)`, [ws, list]);
          const inWorkspace = new Set(rows.map((r) => r.id));
          list = list.filter((id) => inWorkspace.has(id));
        }
        if (!isStaffRole(socket.data.user.role)) {
          const mine = new Set(await contactsOf(me).catch(() => []));
          list = list.filter((id) => mine.has(id));
        }
        reply(Object.fromEntries(list.map((id) => [id, presence.read(id, { outside: !isStaffRole(socket.data.user.role) })])));
      } catch { /* ignore */ }
    });

    // Phase 5.6 Remote Desk: input authorization over the socket. The
    // principal and workspace come from the authenticated socket only;
    // the answer is computed from server-side session state on every call,
    // so withdrawal/termination/disconnect takes effect immediately.
    socket.on('remote:authorize-input', async (payload, reply) => {
      if (typeof reply !== 'function') return;
      try {
        const ref = String(payload?.sessionRef || '');
        if (!ref) return reply({ allowed: false, code: 'REMOTE_SESSION_REQUIRED' });
        const remote = require('./remoteSessionService');
        const out = await remote.authorizeInputForPrincipal(me, ws, ref, { via: 'socket' });
        if (!out.session) return reply({ allowed: false, code: 'REMOTE_SESSION_NOT_FOUND' });
        return reply({
          allowed: out.allowed, grantId: out.allowed ? out.grantId : null,
          status: out.session.status, controlStatus: out.session.controlStatus,
        });
      } catch {
        return reply({ allowed: false, code: 'REMOTE_AUTHZ_ERROR' });
      }
    });

    require('./chatCalls').attach(io, socket);   // 1-to-1 voice / video calls

    socket.on('disconnect', () => {
      const n = (sockets.get(me) || 1) - 1;
      if (n > 0) { sockets.set(me, n); return; }
      sockets.delete(me);
      lastSeen.set(me, new Date());
    });
  });
  presence.start();
  return io;
}

// Roles & Permissions / Menus by role / a person's role changed: every open app re-reads
// its permissions and hidden menus at once (no refresh / sign-in needed)
function accessChanged(userIds = null) {
  if (!io) return;
  if (userIds) emitToUsers(userIds, 'access:changed', {}).catch(() => {});
  else io.emit('access:changed', {});   // empty payload: no tenant data
  // someone deactivated: their sockets go (no more messages, presence or calls for that tab)
  for (const id of userIds || []) getAccess(id).then((a) => { if (!a || !a.isActive) kick(id); }).catch(() => {});
}

function kick(userId) {
  if (!io || !userId) return;
  for (const s of io.sockets.sockets.values()) {
    if (s.data?.user?.principalId === userId) s.disconnect(true);
  }
}

// Membership revoked / suspended in ONE workspace: that socket goes, the other
// workspace's session stays open.
function kickWorkspace(userId, workspaceId) {
  if (!io || !userId || !workspaceId) return;
  forgetWorkspaces(userId);
  for (const s of io.sockets.sockets.values()) {
    const u = s.data?.user;
    if (u?.principalId === userId && u?.workspaceId === workspaceId) s.disconnect(true);
  }
}

module.exports = {
  init, getIO: () => io, emitToUsers, emitToConversation, emitToWorkspace, emitPresence,
  isOnline, showsOnline, seenAt, forget, forgetConversation, forgetWorkspaces,
  members, workspaceIdsOf, workspaceOfConversation, accessChanged, kick, kickWorkspace,
};
