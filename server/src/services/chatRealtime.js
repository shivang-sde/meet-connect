// ─────────────────────────────────────────────────────────────
// src/services/chatRealtime.js  —  live updates for Allatone Connect
// ─────────────────────────────────────────────────────────────
// One socket.io server on the API (path /api/socket — it goes through
// the same /api proxy; nginx needs the WebSocket "Upgrade" headers there,
// otherwise socket.io falls back to long-polling and still works).
// Signed in with the normal HRMS access_token cookie (checked on connect).
// Each person joins their own room "u:<id>"; the chat API sends events to
// the members of a conversation:
//   message:new · message:update · message:reactions · read ·
//   conversation:update · conversation:removed · typing · presence
// and the call:* events of services/chatCalls.js (1-to-1 calls).
// Online = at least one open socket (this server keeps the count; one
// API instance — several instances would need the socket.io Redis adapter).
// ─────────────────────────────────────────────────────────────

const { Server } = require('socket.io');
const { pool } = require('../config/db');
const { verifyAccessToken } = require('../utils/token');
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

// Members of a conversation (cached a few seconds — typing events are frequent)
const memberCache = new Map();
async function members(conversationId) {
  const hit = memberCache.get(conversationId);
  if (hit && Date.now() - hit.at < 10000) return hit.ids;
  const [rows] = await pool.query('SELECT user_id FROM chat_members WHERE conversation_id = ? AND left_at IS NULL', [conversationId]);
  const ids = rows.map((r) => r.user_id);
  memberCache.set(conversationId, { at: Date.now(), ids });
  return ids;
}
const forget = (conversationId) => memberCache.delete(conversationId);

function emitToUsers(userIds, event, data) {
  if (!io) return;
  for (const u of new Set(userIds)) io.to(`u:${u}`).emit(event, data);
}
async function emitToConversation(conversationId, event, data, exceptUserId = null) {
  const ids = (await members(conversationId)).filter((u) => u !== exceptUserId);
  emitToUsers(ids, event, data);
}

const isOnline = (userId) => (sockets.get(userId) || 0) > 0;
const seenAt = (userId) => (isOnline(userId) ? null : lastSeen.get(userId) || null);
const showsOnline = (userId) => presence.showsOnline(userId);   // for showing people: "Appear offline" looks offline (calls and bells still use isOnline)

// People who chat with this person (to tell them about online / offline)
async function contactsOf(userId) {
  const [rows] = await pool.query(
    `SELECT DISTINCT b.user_id FROM chat_members a INNER JOIN chat_conversations c ON c.id = a.conversation_id AND c.kind = 'direct'
       INNER JOIN chat_members b ON b.conversation_id = a.conversation_id AND b.user_id <> a.user_id
      WHERE a.user_id = ?`, [userId]);
  return rows.map((r) => r.user_id);
}

// someone's status changed (services/presence.js): all staff, and the clients / vendors who chat with them
function emitPresence(userId, full, forOutside) {
  if (!io) return;
  io.to('staff').emit('presence', full);
  contactsOf(userId).then((ids) => { io.to([userId, ...ids].map((id) => `o:${id}`)).emit('presence', forOutside); }).catch(() => {});
}

function init(server) {
  if (io) return io;
  io = new Server(server, {
    path: '/api/socket',
    serveClient: false,
    cors: { origin: true, credentials: true },
    pingInterval: 25000,
    pingTimeout: 20000,
    maxHttpBufferSize: 64 * 1024,   // messages and files go through the REST API, not the socket
  });

  io.use(async (socket, next) => {
    try {
      const token = cookieOf(socket.handshake.headers.cookie, 'access_token');
      if (!token) return next(new Error('signed_out'));
      let decoded;
      try { decoded = verifyAccessToken(token); } catch (e) { return next(new Error(e.name === 'TokenExpiredError' ? 'expired' : 'signed_out')); }
      const access = await getAccess(decoded.userId);
      if (!access || !access.isActive) return next(new Error('signed_out'));
      socket.data.userId = decoded.userId;
      socket.data.staff = !['client_admin', 'client_user', 'vendor_admin', 'vendor_user'].includes(access.role);
      next();
    } catch (e) { next(new Error('error')); }
  });

  io.on('connection', async (socket) => {
    const me = socket.data.userId;
    socket.join(`u:${me}`);
    socket.join(socket.data.staff ? 'staff' : `o:${me}`);
    sockets.set(me, (sockets.get(me) || 0) + 1);
    presence.attach(socket);

    // typing in a conversation → the other members
    let lastTyping = 0;
    socket.on('typing', async (msg) => {
      try {
        const cid = String(msg?.conversationId || '');
        if (!cid || Date.now() - lastTyping < 1500) return;
        lastTyping = Date.now();
        const ids = await members(cid);
        if (!ids.includes(me)) return;
        emitToUsers(ids.filter((u) => u !== me), 'typing', { conversationId: cid, userId: me, stop: !!msg?.stop });
      } catch { /* ignore */ }
    });

    // who of these is online (the chat list asks on open)
    socket.on('presence:ask', async (ids, reply) => {
      if (typeof reply !== 'function' || !Array.isArray(ids)) return;
      let list = ids.slice(0, 500).map(String);
      if (!socket.data.staff) { const mine = new Set(await contactsOf(me).catch(() => [])); list = list.filter((id) => mine.has(id)); }
      reply(Object.fromEntries(list.map((id) => [id, presence.read(id, { outside: !socket.data.staff })])));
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
  if (userIds) emitToUsers(userIds, 'access:changed', {}); else io.emit('access:changed', {});
  // someone deactivated: their sockets go (no more messages, presence or calls for that tab)
  for (const id of userIds || []) getAccess(id).then((a) => { if (!a || !a.isActive) kick(id); }).catch(() => {});
}
function kick(userId) {
  if (!io) return;
  io.in(`u:${userId}`).disconnectSockets(true);
}

module.exports = { init, emitToUsers, emitToConversation, emitPresence, isOnline, showsOnline, seenAt, forget, members, accessChanged, kick };
