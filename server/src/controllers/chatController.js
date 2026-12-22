// ─────────────────────────────────────────────────────────────
// src/controllers/chatController.js  —  /api/chat  (Allatone Connect)
// ─────────────────────────────────────────────────────────────
// Conversations:
//   direct   1-to-1 (one per pair of people)
//   group    a named group — staff create it and add people
//   channel  a staff-only team channel anyone on staff can join
// Who can talk to whom:
//   staff     anyone active (interns: staff only)
//   clients   staff who handled their company's tickets (180 days) or are
//             on its projects, and anyone already in a chat with them
//   vendors   staff already in a chat with them (staff start the chat)
//   Clients / vendors never see other clients / vendors, can't create
//   groups or add people.
// Messages: text (≤ 8000), files (≤ 25 MB each, 10 a message, stored in
// the Oracle bucket under chat/), voice notes, replies, @mentions, edit,
// delete (shows "This message was deleted"), emoji reactions, read
// receipts. Live updates go out through services/chatRealtime.js.
// Someone not online gets one bell notification per chat per 10 minutes
// (always for an @mention), unless they muted it.
// Storage: each person may keep CHAT_QUOTA_MB (default 5120 = 5 GB) of
// files they sent; a send over it is refused. Files / links / calls lists
// feed the Files, Links and Calls views.
// ─────────────────────────────────────────────────────────────

const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const { STAFF_ROLES } = require('../config/roles');
const store = require('../services/attachmentStore');
const live = require('../services/chatRealtime');
const notify = require('../services/notificationService');
const push = require('../services/pushService');
const { fromDb } = require('../services/fsTime');
const chatLock = require('./chatLockController');   // the database clock is IST; the pool reads times as UTC
const { LEGACY_WORKSPACE_ID } = require('../config/workspace');

const MAX_TEXT = 8000;
const MAX_FILE = 25 * 1024 * 1024;
const QUOTA = () => Math.max(1, Number(process.env.CHAT_QUOTA_MB) || 5120) * 1024 * 1024;
const PAGE = 50;
const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const nameOf = (u) => `${u.first_name || ''} ${u.last_name || ''}`.trim() || u.email || 'Unnamed member';
// shown in the browser (everything else downloads — e.g. HTML / SVG could run scripts)
const INLINE = /^(image\/(png|jpe?g|gif|webp)|application\/pdf|audio\/(webm|ogg|mpeg|mp4|wav|x-m4a)|video\/(mp4|webm)|text\/plain)$/i;

// ── who is asking ──
const whoCache = new Map();
async function who(userId) {
  const hit = whoCache.get(userId);
  if (hit && Date.now() - hit.at < 30000) return hit.u;
  const [[u]] = await pool.query(
    `SELECT u.id, u.first_name, u.last_name, u.email, u.role, u.is_active, cu.company_id, cc.company_name, cc.entity_type
       FROM users u LEFT JOIN client_users cu ON cu.user_id = u.id LEFT JOIN client_companies cc ON cc.id = cu.company_id WHERE u.id = ?`, [userId]);
  if (!u) {
    // An independent Connect account has no HRMS person behind it: it takes part
    // as an ordinary member of its own workspace (the workspace boundary, not the
    // HRMS role, is what decides who it can see).
    const [[p]] = await pool.query('SELECT id, email, display_name, status FROM connect_principals WHERE id = ?', [userId]);
    if (!p) return null;
    const [first, ...rest] = String(p.display_name || '').trim().split(/\s+/);
    const member = {
      id: p.id, first_name: first || String(p.email || '').split('@')[0] || '', last_name: rest.join(' '),
      email: p.email, role: 'member', is_active: p.status === 'active', company_id: null, company_name: null,
      entity_type: null, kind: 'staff', name: p.display_name || p.email,
    };
    whoCache.set(userId, { at: Date.now(), u: member });
    return member;
  }
  u.kind = STAFF_ROLES.includes(u.role) ? 'staff' : u.entity_type === 'vendor' ? 'vendor' : 'client';
  u.name = nameOf(u);
  whoCache.set(userId, { at: Date.now(), u });
  return u;
}
const meOf = (req) => who(req.user.userId);

// Staff a client may start a chat with
async function clientContacts(u) {
  if (!u.company_id) return [];
  const [rows] = await pool.query(
    `SELECT DISTINCT x.uid FROM (
        SELECT assigned_to AS uid FROM tickets WHERE company_id = ? AND assigned_to IS NOT NULL AND created_at >= NOW() - INTERVAL 180 DAY
        UNION SELECT resolved_by FROM tickets WHERE company_id = ? AND resolved_by IS NOT NULL AND created_at >= NOW() - INTERVAL 180 DAY
        UNION SELECT pm.user_id FROM project_members pm INNER JOIN projects p ON p.id = pm.project_id WHERE p.company_id = ?) x`,
    [u.company_id, u.company_id, u.company_id]).catch(() => [[]]);
  return rows.map((r) => r.uid).filter(Boolean);
}
// Anyone already in a chat with this person
async function chatPartners(userId) {
  const [rows] = await pool.query(
    `SELECT DISTINCT b.user_id FROM chat_members a INNER JOIN chat_members b ON b.conversation_id = a.conversation_id AND b.user_id <> a.user_id AND b.left_at IS NULL
      WHERE a.user_id = ? AND a.left_at IS NULL`, [userId]);
  return rows.map((r) => r.user_id);
}

async function activeMemberOf(userId, workspaceId) {
  const [[r]] = await pool.query(
    "SELECT 1 AS ok FROM workspace_memberships WHERE workspace_id = ? AND principal_id = ? AND status = 'active'",
    [workspaceId, userId]);
  return !!r;
}

// May `me` start a chat with / add `them`? When a workspace id is given, both
// people must be active members of that workspace (cross-company isolation).
async function canReach(me, them, workspaceId = null) {
  if (!them || !them.is_active || them.id === me.id) return false;
  if (workspaceId) {
    if (!(await activeMemberOf(me.id, workspaceId))) return false;
    if (!(await activeMemberOf(them.id, workspaceId))) return false;
  }
  if (me.kind === 'staff') {
    if (me.role === 'intern') return them.kind === 'staff';
    return true;
  }
  if (them.kind !== 'staff') return false;   // clients / vendors only talk to staff
  if ((await chatPartners(me.id)).includes(them.id)) return true;
  if (me.kind === 'client') return (await clientContacts(me)).includes(them.id);
  return false;
}

// (an archived chat — its project was deleted — is closed: it isn't listed and takes nothing more)
// Every HTTP path passes the caller's workspace, so a conversation id from
// another workspace is simply "not found" — it never confirms the chat exists.
async function membership(conversationId, userId, workspaceId = null) {
  const vals = [userId, conversationId];
  if (workspaceId) vals.push(workspaceId);
  const [[m]] = await pool.query(
    `SELECT c.*, m.role AS my_role, m.last_read_id, m.muted, m.pinned, m.hidden, m.archived, m.locked, m.starred FROM chat_conversations c
       INNER JOIN chat_members m ON m.conversation_id = c.id AND m.user_id = ? AND m.left_at IS NULL
      WHERE c.id = ? AND c.archived_at IS NULL${workspaceId ? ' AND c.workspace_id = ?' : ''}`, vals);
  if (!m) throw new AppError('Chat not found', 404);
  return m;
}

// ── shapes ──
async function peopleById(ids) {
  if (!ids.length) return {};
  const [rows] = await pool.query(
    `SELECT u.id, u.first_name, u.last_name, u.email, u.role, ep.designation, cc.company_name, cc.entity_type
       FROM users u LEFT JOIN employee_profiles ep ON ep.user_id = u.id LEFT JOIN client_users cu ON cu.user_id = u.id LEFT JOIN client_companies cc ON cc.id = cu.company_id
      WHERE u.id IN (?)`, [[...new Set(ids)]]);
  const out = Object.fromEntries(rows.map((u) => [u.id, {
    id: u.id, name: nameOf(u), email: u.email, designation: u.designation || null,
    kind: STAFF_ROLES.includes(u.role) ? 'staff' : u.entity_type === 'vendor' ? 'vendor' : 'client', company: u.company_name || null,
  }]));
  // principals with no HRMS person (independent Connect accounts) still appear by name
  const missing = [...new Set(ids)].filter((id) => !out[id] && id);
  if (missing.length) {
    const [ps] = await pool.query('SELECT id, email, display_name FROM connect_principals WHERE id IN (?)', [missing]);
    for (const p of ps) {
      out[p.id] = { id: p.id, name: p.display_name || p.email || 'Unnamed member', email: p.email, designation: null, kind: 'member', company: null };
    }
  }
  return out;
}

async function shapeMessages(rows) {
  if (!rows.length) return [];
  const ids = rows.map((m) => m.id);
  const [atts] = await pool.query('SELECT id, message_id, file_name, content_type, size, duration_sec, width, height FROM chat_attachments WHERE message_id IN (?)', [ids]);
  const [reacts] = await pool.query('SELECT message_id, emoji, user_id FROM chat_reactions WHERE message_id IN (?) ORDER BY created_at', [ids]);
  const callIds = rows.filter((m) => m.kind === 'call').map((m) => m.id);
  const [callRows] = callIds.length ? await pool.query('SELECT id, message_id, video, status, duration_sec, caller_id FROM chat_calls WHERE message_id IN (?)', [callIds]) : [[]];
  const callBy = Object.fromEntries(callRows.map((c) => [String(c.message_id), { id: c.id, video: !!c.video, status: c.status, duration: c.duration_sec, callerId: c.caller_id }]));
  const meetIds = [...new Set(rows.filter((m) => m.kind === 'meeting' && m.meeting_id).map((m) => m.meeting_id))];
  const [meetRows] = meetIds.length ? await pool.query('SELECT id, code, title, kind, status, starts_at, duration_min, started_at, ended_at FROM meetings WHERE id IN (?)', [meetIds]) : [[]];
  const meetBy = Object.fromEntries(meetRows.map((x) => [x.id, { code: x.code, title: x.title, kind: x.kind, status: x.status, startsAt: fromDb(x.starts_at), durationMin: x.duration_min, startedAt: fromDb(x.started_at), endedAt: fromDb(x.ended_at) }]));
  const replyIds = rows.map((m) => m.reply_to_id).filter(Boolean);
  const [replies] = replyIds.length ? await pool.query(`SELECT r.id, r.sender_id, r.bot_name, r.kind, r.body, r.deleted_at, r.conversation_id, g.kind AS conv_kind, g.name AS conv_name
      FROM chat_messages r LEFT JOIN chat_conversations g ON g.id = r.conversation_id WHERE r.id IN (?)`, [replyIds]) : [[]];
  const people = await peopleById([...rows.map((m) => m.sender_id), ...replies.map((r) => r.sender_id)].filter(Boolean));
  const replyBy = Object.fromEntries(replies.map((r) => [r.id, r]));
  // the first file of a replied-to message: the quote shows the picture / file name
  const [replyAtts] = replyIds.length ? await pool.query('SELECT id, message_id, file_name, content_type FROM chat_attachments WHERE message_id IN (?) ORDER BY id', [replyIds]) : [[]];
  const replyFile = {};
  for (const a of replyAtts) if (!replyFile[String(a.message_id)]) replyFile[String(a.message_id)] = { id: a.id, name: a.file_name, type: a.content_type };
  return rows.map((m) => {
    const rp = m.reply_to_id ? replyBy[m.reply_to_id] : null;
    const reactions = {};
    for (const r of reacts.filter((x) => String(x.message_id) === String(m.id))) (reactions[r.emoji] = reactions[r.emoji] || []).push(r.user_id);
    return {
      id: Number(m.id), conversationId: m.conversation_id, senderId: m.sender_id, sender: m.sender_id ? people[m.sender_id] || null : m.bot_name ? { id: null, name: m.bot_name, kind: 'bot', company: 'Automated' } : null,
      kind: m.kind, body: m.deleted_at ? null : m.body, deleted: !!m.deleted_at, edited: !!m.edited_at, forwarded: !!m.forwarded,
      mentions: typeof m.mentions === 'string' ? JSON.parse(m.mentions || '[]') : (m.mentions || []),
      createdAt: fromDb(m.created_at),
      replyTo: rp ? { id: Number(rp.id), sender: people[rp.sender_id]?.name || rp.bot_name || '', kind: rp.kind, body: rp.deleted_at ? null : String(rp.body || '').slice(0, 200), deleted: !!rp.deleted_at, file: rp.deleted_at ? null : replyFile[String(rp.id)] || null,
        // a private reply quotes a message from a group: where it was
        ...(rp.conversation_id !== m.conversation_id ? { fromChat: { id: rp.conversation_id, name: `${rp.conv_kind === 'channel' ? '#' : ''}${rp.conv_name || 'a group'}` } } : {}) } : null,
      attachments: m.deleted_at ? [] : atts.filter((a) => String(a.message_id) === String(m.id)).map((a) => ({ id: a.id, name: a.file_name, type: a.content_type, size: Number(a.size), duration: a.duration_sec, width: a.width, height: a.height })),
      reactions: Object.entries(reactions).map(([emoji, users]) => ({ emoji, users })),
      call: callBy[String(m.id)] || undefined,
      meeting: m.meeting_id ? meetBy[m.meeting_id] || undefined : undefined,
    };
  });
}

// my ⭐ on messages (chat_starred — only mine)
async function withStars(list, userId) {
  if (!list.length) return list;
  const [rows] = await pool.query('SELECT message_id FROM chat_starred WHERE user_id = ? AND message_id IN (?)', [userId, list.map((m) => m.id)]).catch(() => [[]]);
  const set = new Set(rows.map((r) => Number(r.message_id)));
  return list.map((m) => ({ ...m, starred: set.has(m.id) }));
}
// POST /chat/messages/:id/star { starred }  — star / unstar a message for me
async function starMessage(req, res, next) {
  try {
    const [[m]] = await pool.query('SELECT id, conversation_id, deleted_at FROM chat_messages WHERE id = ?', [Number(req.params.id) || 0]);
    if (!m) throw new AppError('Message not found', 404);
    const mine = await membership(m.conversation_id, req.user.userId, req.user.workspaceId);
    if (mine.locked && !chatLock.unlocked(req)) throw new AppError('This chat is locked — enter your chat PIN', 423);
    if (req.body?.starred === false) await pool.query('DELETE FROM chat_starred WHERE user_id = ? AND message_id = ?', [req.user.userId, m.id]);
    else {
      if (m.deleted_at) throw new AppError('A deleted message can’t be starred', 400);
      await pool.query('INSERT IGNORE INTO chat_starred (user_id, message_id) VALUES (?, ?)', [req.user.userId, m.id]);
    }
    res.json({ success: true, message: req.body?.starred === false ? 'Unstarred' : 'Starred', data: { id: Number(m.id), starred: req.body?.starred !== false } });
  } catch (err) { next(err); }
}
// GET /chat/starred — my starred messages, newest star first (chats I'm still in; locked ones only when unlocked)
async function starredList(req, res, next) {
  try {
    const me = req.user.userId;
    const [rows] = await pool.query(
      `SELECT m.*, s.created_at AS starred_at FROM chat_starred s
         JOIN chat_messages m ON m.id = s.message_id AND m.deleted_at IS NULL
         JOIN chat_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = s.user_id AND cm.left_at IS NULL
         JOIN chat_conversations cv ON cv.id = m.conversation_id AND cv.workspace_id = ?
        WHERE s.user_id = ? ${chatLock.unlocked(req) ? '' : 'AND cm.locked = 0'}
        ORDER BY s.created_at DESC, m.id DESC LIMIT 300`, [req.user.workspaceId, me]);
    const shaped = await shapeMessages(rows);
    res.json({ success: true, data: shaped.map((m) => ({ ...m, starred: true })) });
  } catch (err) { next(err); }
}

function preview(m, sender) {
  if (!m) return null;
  const text = m.deleted_at ? 'This message was deleted' : m.kind === 'voice' ? '🎤 Voice message' : m.kind === 'call' ? `📞 ${m.body}` : m.kind === 'meeting' ? `📹 ${m.body}` : m.kind === 'file' && !m.body ? '📎 File' : m.kind === 'system' ? m.body : String(m.body || '').slice(0, 120);
  return { id: Number(m.id), text, senderId: m.sender_id, senderName: sender?.name?.split(' ')[0] || m.bot_name || null, at: fromDb(m.created_at), kind: m.kind };
}

// One conversation, as the list shows it, for this person
async function conversationFor(conversationId, userId, workspaceId = null) {
  const list = await listFor(userId, [conversationId], workspaceId);
  return list[0] || null;
}

async function listFor(userId, onlyIds = null, workspaceId = null) {
  const params = [userId];
  if (onlyIds) params.push(onlyIds);
  if (workspaceId) params.push(workspaceId);
  const [convs] = await pool.query(
    `SELECT c.id, c.kind, c.name, c.description, c.created_by, c.last_message_id, c.last_message_at, c.created_at,
            m.role AS my_role, m.last_read_id, m.muted, m.pinned, m.hidden, m.archived, m.locked, m.starred
       FROM chat_conversations c INNER JOIN chat_members m ON m.conversation_id = c.id AND m.user_id = ? AND m.left_at IS NULL
      WHERE c.archived_at IS NULL ${onlyIds ? 'AND c.id IN (?)' : ''} ${workspaceId ? 'AND c.workspace_id = ?' : ''}
      ORDER BY m.pinned DESC, COALESCE(c.last_message_at, c.created_at) DESC LIMIT 500`, params);
  if (!convs.length) return [];
  const ids = convs.map((c) => c.id);
  const [mem] = await pool.query('SELECT conversation_id, user_id, role, last_read_id, joined_at FROM chat_members WHERE conversation_id IN (?) AND left_at IS NULL', [ids]);
  const [unread] = await pool.query(
    `SELECT msg.conversation_id, COUNT(*) AS n, SUM(JSON_CONTAINS(COALESCE(msg.mentions, JSON_ARRAY()), JSON_QUOTE(?))) AS mentioned
       FROM chat_messages msg INNER JOIN chat_members cm ON cm.conversation_id = msg.conversation_id AND cm.user_id = ?
      WHERE msg.conversation_id IN (?) AND msg.id > cm.last_read_id AND (msg.sender_id IS NULL OR msg.sender_id <> ?) AND msg.deleted_at IS NULL AND msg.kind <> 'system'
      GROUP BY msg.conversation_id`, [userId, userId, ids, userId]);
  const lastIds = convs.map((c) => c.last_message_id).filter(Boolean);
  const [lasts] = lastIds.length ? await pool.query('SELECT id, conversation_id, sender_id, kind, body, deleted_at, created_at FROM chat_messages WHERE id IN (?)', [lastIds]) : [[]];
  const people = await peopleById([...mem.map((m) => m.user_id), ...lasts.map((l) => l.sender_id).filter(Boolean)]);
  const un = Object.fromEntries(unread.map((u) => [u.conversation_id, u]));
  const lastBy = Object.fromEntries(lasts.map((l) => [l.conversation_id, l]));
  const out = [];
  for (const c of convs) {
    const members = mem.filter((m) => m.conversation_id === c.id);
    const n = Number(un[c.id]?.n || 0);
    if (c.hidden && !n) continue;   // removed from my list until a new message
    const other = c.kind === 'direct' ? people[members.find((m) => m.user_id !== userId)?.user_id] : null;
    const last = lastBy[c.id];
    out.push({
      id: c.id, kind: c.kind,
      name: c.kind === 'direct' ? (other?.name || 'Former member') : c.name, description: c.description,
      other: other || null, memberCount: members.length,
      members: c.kind === 'channel' && members.length > 50 ? undefined : members.map((m) => ({ ...people[m.user_id], role: m.role, lastReadId: Number(m.last_read_id), joinedAt: fromDb(m.joined_at) })),
      myRole: c.my_role, muted: !!c.muted, pinned: !!c.pinned, archived: !!c.archived, locked: !!c.locked, starred: !!c.starred,
      unread: n, mentioned: Number(un[c.id]?.mentioned || 0) > 0, lastReadId: Number(c.last_read_id),
      last: c.locked && last ? { id: Number(last.id), text: '🔒 Locked chat', senderId: null, senderName: null, at: fromDb(last.created_at), kind: 'locked' } : preview(last, last ? people[last.sender_id] : null), lastAt: fromDb(c.last_message_at || c.created_at),
      online: other ? live.showsOnline(other.id) : undefined,
    });
  }
  return out;
}

// ═══════════════════════════════════════════════════════════
// LIST, PEOPLE, UNREAD
// ═══════════════════════════════════════════════════════════
async function conversations(req, res, next) {
  try {
    const me = await meOf(req);
    res.json({ success: true, data: { me: { id: me.id, name: me.name, kind: me.kind, role: me.role }, conversations: await listFor(me.id, null, req.user.workspaceId) } });
  } catch (err) { next(err); }
}

async function one(req, res, next) {
  try {
    await membership(req.params.id, req.user.userId, req.user.workspaceId);
    res.json({ success: true, data: await conversationFor(req.params.id, req.user.userId, req.user.workspaceId) });
  } catch (err) { next(err); }
}

async function unread(req, res, next) {
  try {
    const me = req.user.userId;
    const workspaceId = req.user.workspaceId;
    // Server-side membership check: never trust a client-supplied workspace id.
    if (!(await activeMemberOf(me, workspaceId))) {
      throw new AppError('You do not have access to that workspace.', 403, 'WORKSPACE_ACCESS_DENIED');
    }
    const [[x]] = await pool.query(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT msg.conversation_id) AS chats FROM chat_messages msg
         INNER JOIN chat_members cm ON cm.conversation_id = msg.conversation_id AND cm.user_id = ? AND cm.left_at IS NULL AND cm.muted = 0
         INNER JOIN chat_conversations cc ON cc.id = msg.conversation_id AND cc.archived_at IS NULL AND cc.workspace_id = ?
        WHERE msg.id > cm.last_read_id AND (msg.sender_id IS NULL OR msg.sender_id <> ?) AND msg.deleted_at IS NULL AND msg.kind <> 'system'`, [me, workspaceId, me]);
    // tab counts: meetings live now that I'm in on · missed calls not yet seen · Activity
    const [[mt]] = await pool.query(
      `SELECT COUNT(DISTINCT m.id) AS n FROM meetings m
         LEFT JOIN meeting_invites i ON i.meeting_id = m.id AND i.user_id = ?
         LEFT JOIN chat_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ? AND cm.left_at IS NULL
        WHERE m.status = 'live' AND m.started_at IS NOT NULL AND m.workspace_id = ? AND (m.host_id = ? OR i.id IS NOT NULL OR cm.user_id IS NOT NULL)`, [me, me, workspaceId, me]);
    const [[nt]] = await pool.query(
      `SELECT COUNT(*) AS n, SUM(title LIKE 'Missed %') AS calls FROM notifications
        WHERE user_id = ? AND workspace_id = ? AND type = 'chat' AND is_read = 0 AND created_at > NOW() - INTERVAL 14 DAY`, [me, req.user.workspaceId]);
    const meetings = Number(mt.n); const calls = Number(nt.calls || 0); const activity = Number(nt.n);
    res.json({ success: true, data: { unread: Number(x.n), chats: Number(x.chats), meetings, calls, activity, total: Number(x.n) + meetings + activity } });
  } catch (err) { next(err); }
}

// GET /chat/people?q=  — who I can start a chat with
async function people(req, res, next) {
  try {
    const me = await meOf(req);
    const q = clean(req.query.q, 60);
    const like = `%${q}%`;
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 40));
    let ids = null;   // null = no restriction (staff)
    if (me.kind !== 'staff') ids = [...new Set([...(await chatPartners(me.id)), ...(me.kind === 'client' ? await clientContacts(me) : [])])];
    if (ids && !ids.length) return res.json({ success: true, data: [] });
    const roleFilter = me.kind !== 'staff' || me.role === 'intern' ? 'AND u.role IN (?)' : '';
    const params = [me.id, like, like, like];
    // Only people who are members of the caller's workspace are reachable at all.
    let sql = `SELECT u.id FROM users u LEFT JOIN client_users cu ON cu.user_id = u.id LEFT JOIN client_companies cc ON cc.id = cu.company_id
                WHERE u.is_active = 1 AND u.id <> ? AND (CONCAT(u.first_name, ' ', u.last_name) LIKE ? OR u.email LIKE ? OR cc.company_name LIKE ?)
                  AND u.id IN (SELECT principal_id FROM workspace_memberships WHERE workspace_id = ? AND status = 'active')`;
    params.push(req.user.workspaceId);
    if (roleFilter) { sql += ` ${roleFilter}`; params.push(STAFF_ROLES); }
    if (ids) { sql += ' AND u.id IN (?)'; params.push(ids); }
    sql += ` ORDER BY (u.role IN (?)) DESC, u.first_name LIMIT ${limit}`;
    params.push(STAFF_ROLES);
    const [rows] = await pool.query(sql, params);
    // Synced CRM members have a connect_principals row but no HRMS users row.
    // Include every active principal in the caller's workspace so people from
    // linked HRMS and CRM tenants can find one another.
    let principalRows = [];
    if (me.kind === 'staff') {
      [principalRows] = await pool.query(
        `SELECT p.id FROM connect_principals p
          WHERE p.status = 'active' AND p.id <> ?
            AND p.id IN (SELECT principal_id FROM workspace_memberships WHERE workspace_id = ? AND status = 'active')
            AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p.id)
            AND (p.display_name LIKE ? OR p.email LIKE ?)
          ORDER BY p.display_name LIMIT ${limit}`,
        [me.id, req.user.workspaceId, like, like]);
    }
    const idsOut = [...rows.map((r) => r.id), ...principalRows.map((r) => r.id)].slice(0, limit);
    const p = await peopleById(idsOut);
    res.json({ success: true, data: idsOut.map((id) => ({ ...p[id], online: live.showsOnline(id) })) });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════
// START: direct, group, channel
// ═══════════════════════════════════════════════════════════
async function addMembers(conversationId, userIds, role = 'member') {
  for (const u of userIds) {
    await pool.query(
      `INSERT INTO chat_members (joined_at, conversation_id, user_id, role, last_read_id)
       SELECT (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, ?, COALESCE(last_message_id, 0) FROM chat_conversations WHERE id = ?
       ON DUPLICATE KEY UPDATE joined_at = IF(left_at IS NULL, joined_at, (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE)), left_at = NULL, hidden = 0`, [conversationId, u, role, conversationId]);
  }
  live.forget(conversationId);
}

async function systemLine(conversationId, text) {
  const [r] = await pool.query("INSERT INTO chat_messages (created_at, conversation_id, kind, body) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, 'system', ?)", [conversationId, text]);
  await pool.query('UPDATE chat_conversations SET last_message_id = GREATEST(COALESCE(last_message_id, 0), ?), last_message_at = (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE) WHERE id = ?', [r.insertId, conversationId]);
  const [[m]] = await pool.query('SELECT * FROM chat_messages WHERE id = ?', [r.insertId]);
  const [msg] = await shapeMessages([m]);
  await live.emitToConversation(conversationId, 'message:new', msg);
  return msg;
}

// POST /chat/direct { userId }
// The 1:1 chat between two people — created if it doesn't exist yet.
// `showBoth`: un-hide it for the other person too (something new is in it).
// A direct chat belongs to one workspace. Callers that come from a workspace
// request pass its id; integration paths (HRMS) stay in the legacy workspace.
async function directWith(meId, themId, { showBoth = false, workspaceId = LEGACY_WORKSPACE_ID } = {}) {
  const key = [meId, themId].sort().join('|');
  const [[found]] = await pool.query('SELECT id FROM chat_conversations WHERE direct_key = ? AND workspace_id = ?', [key, workspaceId]);
  let id = found?.id;
  if (!id) {
    id = uuidv4();
    await pool.query("INSERT INTO chat_conversations (created_at, id, workspace_id, kind, direct_key, created_by) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, 'direct', ?, ?) ON DUPLICATE KEY UPDATE id = id", [id, workspaceId, key, meId]);
    const [[again]] = await pool.query('SELECT id FROM chat_conversations WHERE direct_key = ? AND workspace_id = ?', [key, workspaceId]);
    id = again.id;
    await addMembers(id, [meId, themId]);
  } else {
    await pool.query('UPDATE chat_members SET hidden = 0, left_at = NULL WHERE conversation_id = ? AND user_id IN (?)', [id, showBoth ? [meId, themId] : [meId]]);
  }
  return { id, created: !found };
}

async function startDirect(req, res, next) {
  try {
    const me = await meOf(req);
    const them = await who(String(req.body?.userId || ''));
    if (!(await canReach(me, them, req.user.workspaceId))) throw new AppError('You can’t start a chat with this person', 403);
    const { id, created } = await directWith(me.id, them.id, { workspaceId: req.user.workspaceId });
    res.status(created ? 201 : 200).json({ success: true, data: await conversationFor(id, me.id, req.user.workspaceId) });
  } catch (err) { next(err); }
}

// POST /chat/groups { name, description, memberIds }  — staff
async function createGroup(req, res, next) {
  try {
    const me = await meOf(req);
    if (me.kind !== 'staff') throw new AppError('Only staff can create groups', 403);
    const name = clean(req.body?.name, 100);
    if (name.length < 2) throw new AppError('Give the group a name', 400);
    const wanted = [...new Set((Array.isArray(req.body?.memberIds) ? req.body.memberIds : []).map(String))].filter((x) => x !== me.id).slice(0, 255);
    if (!wanted.length) throw new AppError('Add at least one person', 400);
    for (const u of wanted) if (!(await canReach(me, await who(u), req.user.workspaceId))) throw new AppError('You can’t add one of these people', 403);
    const id = uuidv4();
    await pool.query("INSERT INTO chat_conversations (created_at, id, workspace_id, kind, name, description, created_by) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, 'group', ?, ?, ?)", [id, req.user.workspaceId, name, clean(req.body?.description, 500) || null, me.id]);
    await addMembers(id, [me.id], 'owner');
    await addMembers(id, wanted);
    await systemLine(id, `${me.name} created the group “${name}”`);
    res.status(201).json({ success: true, data: await conversationFor(id, me.id, req.user.workspaceId) });
  } catch (err) { next(err); }
}

// POST /chat/channels { name, description }  — staff (not interns); GET /chat/channels — browse; POST /chat/channels/:id/join
async function createChannel(req, res, next) {
  try {
    const me = await meOf(req);
    if (me.kind !== 'staff' || me.role === 'intern') throw new AppError('Only staff can create channels', 403);
    const name = clean(req.body?.name, 60).replace(/^#/, '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (name.length < 2) throw new AppError('Channel names are 2–60 letters, numbers or dashes', 400);
    const [[dup]] = await pool.query("SELECT id FROM chat_conversations WHERE workspace_id = ? AND kind = 'channel' AND name = ? AND archived_at IS NULL", [req.user.workspaceId, name]);
    if (dup) throw new AppError('A channel with that name already exists — join it instead', 409);
    const id = uuidv4();
    await pool.query("INSERT INTO chat_conversations (created_at, id, workspace_id, kind, name, description, created_by) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, 'channel', ?, ?, ?)", [id, req.user.workspaceId, name, clean(req.body?.description, 500) || null, me.id]);
    await addMembers(id, [me.id], 'owner');
    await systemLine(id, `${me.name} created #${name}`);
    res.status(201).json({ success: true, data: await conversationFor(id, me.id, req.user.workspaceId) });
  } catch (err) { next(err); }
}
async function browseChannels(req, res, next) {
  try {
    const me = await meOf(req);
    if (me.kind !== 'staff') throw new AppError('Channels are for staff', 403);
    const [rows] = await pool.query(
      `SELECT c.id, c.name, c.description, c.last_message_at,
              (SELECT COUNT(*) FROM chat_members m WHERE m.conversation_id = c.id AND m.left_at IS NULL) AS members,
              EXISTS(SELECT 1 FROM chat_members m WHERE m.conversation_id = c.id AND m.user_id = ? AND m.left_at IS NULL) AS joined
         FROM chat_conversations c WHERE c.kind = 'channel' AND c.archived_at IS NULL AND c.workspace_id = ? ORDER BY c.name`, [me.id, req.user.workspaceId]);
    res.json({ success: true, data: rows.map((r) => ({ ...r, members: Number(r.members), joined: !!r.joined })) });
  } catch (err) { next(err); }
}
async function joinChannel(req, res, next) {
  try {
    const me = await meOf(req);
    if (me.kind !== 'staff') throw new AppError('Channels are for staff', 403);
    const [[c]] = await pool.query("SELECT id, name FROM chat_conversations WHERE id = ? AND kind = 'channel' AND archived_at IS NULL AND workspace_id = ?", [req.params.id, req.user.workspaceId]);
    if (!c) throw new AppError('Channel not found', 404);
    await addMembers(c.id, [me.id]);
    await systemLine(c.id, `${me.name} joined #${c.name}`);
    res.json({ success: true, data: await conversationFor(c.id, me.id, req.user.workspaceId) });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════
// MEMBERS / SETTINGS
// ═══════════════════════════════════════════════════════════
// POST /chat/conversations/:id/members { userIds }
async function addPeople(req, res, next) {
  try {
    const me = await meOf(req);
    const c = await membership(req.params.id, me.id, req.user.workspaceId);
    if (c.kind === 'direct') throw new AppError('Start a group to add more people', 400);
    if (me.kind !== 'staff') throw new AppError('Only staff can add people', 403);
    if (c.kind === 'group' && !['owner', 'admin'].includes(c.my_role)) throw new AppError('Only group admins can add people', 403);
    const ids = [...new Set((Array.isArray(req.body?.userIds) ? req.body.userIds : []).map(String))].slice(0, 100);
    const names = [];
    for (const u of ids) {
      const them = await who(u);
      if (!(await canReach(me, them, req.user.workspaceId))) throw new AppError('You can’t add one of these people', 403);
      if (c.kind === 'channel' && them.kind !== 'staff') throw new AppError('Channels are for staff only', 400);
      names.push(them.name);
    }
    if (!ids.length) throw new AppError('Choose people to add', 400);
    await addMembers(c.id, ids);
    await systemLine(c.id, `${me.name} added ${names.join(', ')}`);
    live.emitToUsers(ids, 'conversation:update', { id: c.id });
    res.json({ success: true, data: await conversationFor(c.id, me.id, req.user.workspaceId) });
  } catch (err) { next(err); }
}

// DELETE /chat/conversations/:id/members/:userId  — remove (admin) or leave (yourself)
async function removePerson(req, res, next) {
  try {
    const me = await meOf(req);
    const c = await membership(req.params.id, me.id, req.user.workspaceId);
    if (c.kind === 'direct') throw new AppError('You can hide a 1-to-1 chat instead', 400);
    const target = String(req.params.userId);
    const self = target === me.id;
    if (!self && !['owner', 'admin'].includes(c.my_role)) throw new AppError('Only admins can remove people', 403);
    const them = await who(target);
    if (!self) {
      const [[t]] = await pool.query('SELECT role FROM chat_members WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL', [c.id, target]);
      if (!t) throw new AppError('They aren’t in this chat', 404);
      if (t.role === 'owner') throw new AppError('The owner can’t be removed — they can leave, or make someone else owner first', 403);
    }
    await live.emitToConversation(c.id, 'conversation:update', { id: c.id });
    await pool.query('UPDATE chat_members SET left_at = (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE) WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL', [c.id, target]);
    live.forget(c.id);
    // the last owner leaving → the longest member becomes owner
    if (self && c.my_role === 'owner') {
      const [[nextOwner]] = await pool.query("SELECT user_id FROM chat_members WHERE conversation_id = ? AND left_at IS NULL ORDER BY role = 'admin' DESC, joined_at LIMIT 1", [c.id]);
      if (nextOwner) await pool.query("UPDATE chat_members SET role = 'owner' WHERE conversation_id = ? AND user_id = ?", [c.id, nextOwner.user_id]);
    }
    await systemLine(c.id, self ? `${me.name} left` : `${me.name} removed ${them?.name || 'someone'}`);
    live.emitToUsers([target], 'conversation:removed', { id: c.id });
    res.json({ success: true, message: self ? 'You left' : 'Removed' });
  } catch (err) { next(err); }
}

// PATCH /chat/conversations/:id { name, description }  — group / channel admins
async function rename(req, res, next) {
  try {
    const me = await meOf(req);
    const c = await membership(req.params.id, me.id, req.user.workspaceId);
    if (c.kind === 'direct') throw new AppError('1-to-1 chats have no name', 400);
    if (!['owner', 'admin'].includes(c.my_role)) throw new AppError('Only admins can change this', 403);
    let name = req.body?.name !== undefined ? clean(req.body.name, c.kind === 'channel' ? 60 : 100) : c.name;
    if (c.kind === 'channel' && req.body?.name !== undefined) {
      name = name.replace(/^#/, '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
      const [[dup]] = await pool.query("SELECT id FROM chat_conversations WHERE kind = 'channel' AND name = ? AND archived_at IS NULL AND id <> ?", [name, c.id]);
      if (dup) throw new AppError('A channel with that name already exists', 409);
    }
    if (name.length < 2) throw new AppError('Give it a name', 400);
    await pool.query('UPDATE chat_conversations SET name = ?, description = ? WHERE id = ?', [name, req.body?.description !== undefined ? clean(req.body.description, 500) || null : c.description, c.id]);
    if (name !== c.name) await systemLine(c.id, `${me.name} renamed it to “${name}”`);
    await live.emitToConversation(c.id, 'conversation:update', { id: c.id });
    res.json({ success: true });
  } catch (err) { next(err); }
}

// PATCH /chat/conversations/:id/me { muted, pinned, hidden, archived, locked, starred } ; PATCH …/members/:userId/role { role }
async function myPrefs(req, res, next) {
  try {
    const c = await membership(req.params.id, req.user.userId, req.user.workspaceId);
    const sets = []; const vals = [];
    for (const k of ['muted', 'pinned', 'hidden', 'archived', 'starred']) if (typeof req.body?.[k] === 'boolean') { sets.push(`${k} = ?`); vals.push(req.body[k] ? 1 : 0); }
    // lock: needs my chat PIN set; unlock: needs the PIN entered (the unlock token)
    if (typeof req.body?.locked === 'boolean') {
      if (req.body.locked && !(await chatLock.pinOf(req.user.userId))) throw new AppError('Set a chat PIN first', 400);
      if (!req.body.locked && c.locked && !chatLock.unlocked(req)) throw new AppError('Enter your chat PIN to unlock this chat', 423);
      sets.push('locked = ?'); vals.push(req.body.locked ? 1 : 0);
    }
    if (!sets.length) throw new AppError('Nothing to change', 400);
    await pool.query(`UPDATE chat_members SET ${sets.join(', ')} WHERE conversation_id = ? AND user_id = ?`, [...vals, c.id, req.user.userId]);
    res.json({ success: true });
  } catch (err) { next(err); }
}
async function setRole(req, res, next) {
  try {
    const me = await meOf(req);
    const c = await membership(req.params.id, me.id, req.user.workspaceId);
    if (c.my_role !== 'owner') throw new AppError('Only the owner can make admins', 403);
    const role = req.body?.role === 'admin' ? 'admin' : 'member';
    await pool.query("UPDATE chat_members SET role = ? WHERE conversation_id = ? AND user_id = ? AND role <> 'owner'", [role, c.id, String(req.params.userId)]);
    await live.emitToConversation(c.id, 'conversation:update', { id: c.id });
    res.json({ success: true });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════
// MESSAGES
// ═══════════════════════════════════════════════════════════
// GET /chat/conversations/:id/messages?before=&after=
async function messages(req, res, next) {
  try {
    const mine = await membership(req.params.id, req.user.userId, req.user.workspaceId);
    if (mine.locked && !chatLock.unlocked(req)) throw new AppError('This chat is locked — enter your chat PIN', 423);
    const before = Number(req.query.before) || null;
    const after = Number(req.query.after) || null;
    let rows;
    if (after) {
      [rows] = await pool.query('SELECT * FROM chat_messages WHERE conversation_id = ? AND id > ? ORDER BY id LIMIT 200', [req.params.id, after]);
    } else {
      [rows] = await pool.query(`SELECT * FROM chat_messages WHERE conversation_id = ? ${before ? 'AND id < ?' : ''} ORDER BY id DESC LIMIT ?`,
        before ? [req.params.id, before, PAGE] : [req.params.id, PAGE]);
      rows.reverse();
    }
    res.json({ success: true, data: { messages: await withStars(await shapeMessages(rows), req.user.userId), more: !after && rows.length === PAGE } });
  } catch (err) { next(err); }
}

// Throttle: 60 messages a minute per person
const rate = new Map();
function slowDown(userId) {
  const now = Date.now();
  const r = rate.get(userId) || { n: 0, at: now };
  if (now - r.at > 60000) { r.n = 0; r.at = now; }
  r.n += 1; rate.set(userId, r);
  if (r.n > 60) throw new AppError('You are sending messages too fast — wait a moment', 429);
}

// POST /chat/conversations/:id/messages  (multipart: text, replyToId, mentions[], kind=voice, duration; files[])
async function send(req, res, next) {
  try {
    const me = await meOf(req);
    const c = await membership(req.params.id, me.id, req.user.workspaceId);
    slowDown(me.id);
    const text = String(req.body?.text ?? '').replace(/\r\n/g, '\n').trim().slice(0, MAX_TEXT);
    const files = req.files || [];
    if (!text && !files.length) throw new AppError('Write a message or attach a file', 400);
    if (files.length) {
      const used = await usedBy(me.id);
      const adding = files.reduce((n, f) => n + f.size, 0);
      if (used + adding > QUOTA()) throw new AppError(`Your Sellspark Connect storage is full (${gb(used)} of ${gb(QUOTA())}) — delete old files you sent, or ask your administrator for more space`, 413);
    }
    const voice = req.body?.kind === 'voice' && files.length === 1 && /^audio\//.test(files[0].mimetype);
    const kind = voice ? 'voice' : files.length ? 'file' : 'text';
    let replyTo = Number(req.body?.replyToId) || null;
    if (replyTo) {
      const [[rp]] = await pool.query('SELECT id, conversation_id, sender_id FROM chat_messages WHERE id = ?', [replyTo]);
      // the same chat — or a PRIVATE reply: a 1:1 with the person who wrote it in a group / channel I'm in
      let ok = rp && rp.conversation_id === c.id;
      if (rp && !ok && c.kind === 'direct') {
        const [[other]] = await pool.query('SELECT user_id FROM chat_members WHERE conversation_id = ? AND user_id <> ? LIMIT 1', [c.id, me.id]);
        const [[inIt]] = await pool.query("SELECT 1 AS ok FROM chat_members m JOIN chat_conversations g ON g.id = m.conversation_id AND g.kind IN ('group', 'channel') WHERE m.conversation_id = ? AND m.user_id = ? AND m.left_at IS NULL", [rp.conversation_id, me.id]);
        ok = !!(other && other.user_id === rp.sender_id && inIt);
      }
      if (!ok) replyTo = null;
    }
    let mentions = [];
    try { mentions = Array.isArray(req.body?.mentions) ? req.body.mentions.map(String) : JSON.parse(req.body?.mentions || '[]'); } catch { mentions = []; }
    const memberIds = await live.members(c.id);
    mentions = [...new Set((Array.isArray(mentions) ? mentions : []).map(String))].filter((u) => memberIds.includes(u) && u !== me.id).slice(0, 50);

    const [r] = await pool.query('INSERT INTO chat_messages (created_at, conversation_id, sender_id, kind, body, reply_to_id, mentions) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, ?, ?, ?, ?)',
      [c.id, me.id, kind, text || null, replyTo, mentions.length ? JSON.stringify(mentions) : null]);
    const msgId = r.insertId;
    const written = [];   // removed again if a later file fails
    try {
      for (const f of files) {
        const attId = uuidv4();
        const original = Buffer.from(f.originalname, 'latin1').toString('utf8');
        const ext = path.extname(original).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 10) || (voice ? '.webm' : '');
        const stored = path.join(store.UPLOADS, 'chat', c.id, `${attId}${ext}`);
        written.push(stored);
        await store.writeFile(stored, f.buffer, f.mimetype);
        await pool.query(
          'INSERT INTO chat_attachments (created_at, id, message_id, conversation_id, file_name, content_type, size, stored_path, duration_sec, width, height) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [attId, msgId, c.id, original.slice(0, 255) || 'file', String(f.mimetype || 'application/octet-stream').slice(0, 120), f.size,
            path.relative(store.UPLOADS, stored).split(path.sep).join('/'), voice ? Math.min(3600, Math.max(0, Math.round(Number(req.body?.duration) || 0))) : null,
            Number(req.body?.width) || null, Number(req.body?.height) || null]);
      }
    } catch (e) {
      await pool.query('DELETE FROM chat_messages WHERE id = ?', [msgId]);
      for (const p of written) await store.remove(p).catch(() => {});
      throw new AppError('The file couldn’t be saved — try again', 502);
    }
    const msg = await deliver(c, me, msgId, { kind, text, fileCount: files.length, mentions, memberIds });
    res.status(201).json({ success: true, data: msg });
  } catch (err) { next(err); }
}

// After a message is saved: the chat's last message, my read mark, everyone
// sees it live, a bell for people who aren't online (not muted; @mentions always)
async function deliver(c, me, msgId, { kind, text, fileCount = 0, mentions = [], memberIds = null, forwarded = false, quiet = false }) {
  memberIds = memberIds || await live.members(c.id);
  await pool.query('UPDATE chat_conversations SET last_message_id = GREATEST(COALESCE(last_message_id, 0), ?), last_message_at = (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE) WHERE id = ?', [msgId, c.id]);
  await pool.query('UPDATE chat_members SET last_read_id = GREATEST(last_read_id, ?) WHERE conversation_id = ? AND user_id = ?', [msgId, c.id, me.id]);
  await pool.query('UPDATE chat_members SET hidden = 0 WHERE conversation_id = ? AND hidden = 1', [c.id]);

  const [[row]] = await pool.query('SELECT * FROM chat_messages WHERE id = ?', [msgId]);
  const [msg] = await shapeMessages([row]);
  live.emitToUsers(memberIds, 'message:new', msg);
  if (quiet) return;   // the caller tells people itself (e.g. a broadcast's own notification)

  // bell for people who aren't online (not muted; @mentions always)
  const title = c.kind === 'direct' ? `${me.name}` : `${me.name} in ${c.kind === 'channel' ? '#' : ''}${c.name}`;
  const body = `${forwarded ? '↪ ' : ''}${kind === 'voice' ? '🎤 Voice message' : text ? text.slice(0, 140) : `📎 ${fileCount} file${fileCount === 1 ? '' : 's'}`}`;
  const [targets] = await pool.query(
    `SELECT user_id, muted, locked, notified_at > (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE) - INTERVAL 10 MINUTE AS recent FROM chat_members WHERE conversation_id = ? AND user_id <> ? AND left_at IS NULL`, [c.id, me.id]);
  for (const t of targets) {
    const mentioned = mentions.includes(t.user_id);
    if (t.muted && !mentioned) continue;
    const u = await who(t.user_id);
    const base = u?.kind === 'staff' ? (u.role === 'intern' ? '/intern/chat' : '/chat') : '/portal/chat';
    const note = { title: mentioned ? `${me.name} mentioned you` : title, link: `${base}?c=${c.id}` };
    // the phone (Allatone for Android): every message, like other chat apps — the app
    // being open in the background (or the website on a laptop) doesn't stop it;
    // one notification a chat, replaced by the newest message
    const shown = t.locked ? '🔒 New message in a locked chat' : body;   // a locked chat never shows its text
    push.notify(t.user_id, { ...note, body: shown, type: 'chat' }).catch(() => {});
    // the bell: only when not online, at most every 10 minutes a chat
    if (live.isOnline(t.user_id) && !mentioned) continue;
    if (Number(t.recent) && !mentioned) continue;
    notify.createNotification({ workspaceId: c.workspace_id, userId: t.user_id, type: 'chat', title: note.title, message: shown, link: note.link, entityType: 'chat', entityId: null, push: false });
    await pool.query('UPDATE chat_members SET notified_at = (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE) WHERE conversation_id = ? AND user_id = ?', [c.id, t.user_id]);
  }
  return msg;
}

// POST /chat/messages/:id/forward { conversationIds: [], userIds: [] }
// A copy (text, voice note, files — files are copied, so deleting one
// never breaks the other) lands in each chat, marked "Forwarded".
// userIds: a 1:1 chat with each (started if needed, if I may reach them).
async function forward(req, res, next) {
  try {
    const me = await meOf(req);
    const src = await ownMessage(req);
    if (src.deleted_at) throw new AppError('This message was deleted', 410);
    if (!['text', 'file', 'voice'].includes(src.kind)) throw new AppError('Only messages, voice notes and files can be forwarded', 400);
    const list = (v) => [...new Set((Array.isArray(v) ? v : []).map(String).filter(Boolean))];
    const convIds = list(req.body?.conversationIds);
    for (const uid of list(req.body?.userIds)) {
      const them = await who(uid);
      if (!them || them.id === me.id || !(await canReach(me, them, req.user.workspaceId))) throw new AppError('You can’t message one of the people you picked', 403);
      convIds.push((await directWith(me.id, them.id, { workspaceId: req.user.workspaceId })).id);
    }
    const targets = [...new Set(convIds)];
    if (!targets.length) throw new AppError('Pick at least one chat or person', 400);
    if (targets.length > 20) throw new AppError('Forward to 20 chats at most at a time', 400);
    const chats = [];
    for (const id of targets) chats.push(await membership(id, me.id, req.user.workspaceId));   // I must be in each
    const [atts] = await pool.query('SELECT * FROM chat_attachments WHERE message_id = ?', [src.id]);
    if (atts.length) {
      const adding = atts.reduce((n, a) => n + Number(a.size), 0) * chats.length;
      const used = await usedBy(me.id);
      if (used + adding > QUOTA()) throw new AppError(`Your Sellspark Connect storage is full (${gb(used)} of ${gb(QUOTA())}) — delete old files you sent, or ask your administrator for more space`, 413);
    }
    const files = [];
    for (const a of atts) files.push({ a, buffer: await store.readFile(path.join(store.UPLOADS, a.stored_path)) });
    slowDown(me.id);
    const sent = [];
    for (const c of chats) {
      const [r] = await pool.query('INSERT INTO chat_messages (created_at, conversation_id, sender_id, kind, body, forwarded) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, ?, ?, 1)', [c.id, me.id, src.kind, src.body || null]);
      const written = [];
      try {
        for (const { a, buffer } of files) {
          const attId = uuidv4();
          const stored = path.join(store.UPLOADS, 'chat', c.id, `${attId}${path.extname(a.stored_path)}`);
          written.push(stored);
          await store.writeFile(stored, buffer, a.content_type);
          await pool.query(
            'INSERT INTO chat_attachments (created_at, id, message_id, conversation_id, file_name, content_type, size, stored_path, duration_sec, width, height) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [attId, r.insertId, c.id, a.file_name, a.content_type, a.size, path.relative(store.UPLOADS, stored).split(path.sep).join('/'), a.duration_sec, a.width, a.height]);
        }
      } catch (e) {
        await pool.query('DELETE FROM chat_messages WHERE id = ?', [r.insertId]);
        for (const p of written) await store.remove(p).catch(() => {});
        throw new AppError('The file couldn’t be copied — try again', 502);
      }
      await deliver(c, me, r.insertId, { kind: src.kind, text: src.body || '', fileCount: files.length, forwarded: true });
      sent.push(c.id);
    }
    res.status(201).json({ success: true, message: `Forwarded to ${sent.length} chat${sent.length === 1 ? '' : 's'}`, data: { conversationIds: sent } });
  } catch (err) { next(err); }
}

// POST /chat/drive-share { bucket, object, conversationIds, userIds, text }
// A file from Allatone Drive → into chats / to people, as an attachment (a copy:
// everyone in the chat can open it, whatever their Drive access). Needs view +
// download on the file; up to MAX_FILE; counts toward my Connect storage.
// POST /chat/share-text { conversationIds, userIds, text } — a message into several chats / to
// people at once (e.g. To-dos → Send in chat: the to-do as a message)
async function shareText(req, res, next) {
  try {
    const me = await meOf(req);
    const chats = await postText(me, req.body?.conversationIds, req.body?.userIds, req.body?.text, req.user.workspaceId);
    res.status(201).json({ success: true, message: `Sent to ${chats.length} chat${chats.length === 1 ? '' : 's'}`, data: { conversationIds: chats.map((c) => c.id) } });
  } catch (err) { next(err); }
}
// a text message from me into chats I'm in / 1:1s with people I can reach (shareText, ticket Share)
async function postText(me, conversationIds, userIds, rawText, workspaceId = null) {
  {
    const text = String(rawText || '').trim().slice(0, 4000);
    if (!text) throw new AppError('Nothing to send', 400);
    const list = (v) => [...new Set((Array.isArray(v) ? v : []).map(String).filter(Boolean))];
    const convIds = list(conversationIds);
    for (const uid of list(userIds)) {
      const them = await who(uid);
      if (!them || them.id === me.id || !(await canReach(me, them, workspaceId))) throw new AppError('You can’t message one of the people you picked', 403);
      convIds.push((await directWith(me.id, them.id, { workspaceId: workspaceId || LEGACY_WORKSPACE_ID })).id);
    }
    const targets = [...new Set(convIds)];
    if (!targets.length) throw new AppError('Pick at least one chat or person', 400);
    if (targets.length > 20) throw new AppError('Send to 20 chats at most at a time', 400);
    const chats = [];
    for (const id of targets) chats.push(await membership(id, me.id, workspaceId));
    slowDown(me.id);
    for (const c of chats) {
      const [r] = await pool.query('INSERT INTO chat_messages (created_at, conversation_id, sender_id, kind, body) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, ?, ?)', [c.id, me.id, 'text', text]);
      await deliver(c, me, r.insertId, { kind: 'text', text });
    }
    return chats;
  }
}

// A broadcast (Notifications → Broadcast → Send to: groups) as a message in a group's chat.
// The sender needn't be a member; members get it live — their bell / phone come from the broadcast.
async function postBroadcast(conversationId, senderId, text) {
  const [[c]] = await pool.query("SELECT id, kind, name FROM chat_conversations WHERE id = ? AND kind IN ('group', 'channel') AND archived_at IS NULL", [conversationId]);
  if (!c) return false;
  const me = await who(senderId);
  if (!me) return false;
  const [r] = await pool.query("INSERT INTO chat_messages (created_at, conversation_id, sender_id, kind, body) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, 'text', ?)", [c.id, senderId, String(text).slice(0, 4000)]);
  await deliver(c, me, r.insertId, { kind: 'text', text, quiet: true });
  return true;
}

// An automatic post with a system name instead of a person (URL Monitor: MONITOR_ALERT_SENDER)
async function postSystem(conversationId, text, botName = process.env.MONITOR_ALERT_SENDER || 'Allatone Monitor') {
  const [[c]] = await pool.query("SELECT id, kind, name FROM chat_conversations WHERE id = ? AND kind IN ('group', 'channel') AND archived_at IS NULL", [conversationId]);
  if (!c) return false;
  const [r] = await pool.query("INSERT INTO chat_messages (created_at, conversation_id, sender_id, bot_name, kind, body) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, NULL, ?, 'text', ?)", [c.id, String(botName).slice(0, 60), String(text).slice(0, 4000)]);
  await deliver(c, { id: null, name: botName }, r.insertId, { kind: 'text', text, quiet: true });
  return true;
}

// URL Monitor → the #allatone-alert channel (MONITOR_ALERT_CHANNEL): found by name, made when
// missing; the staff given (the URL's alert people) are added so they see what is posted there
async function alertChannel(ownerId, memberIds = []) {
  const name = String(process.env.MONITOR_ALERT_CHANNEL || 'allatone-alert').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'allatone-alert';
  // Monitor alerts come from HRMS, which is the legacy workspace in Phase 1.
  let [[c]] = await pool.query("SELECT id FROM chat_conversations WHERE kind = 'channel' AND name = ? AND archived_at IS NULL AND workspace_id = ?", [name, LEGACY_WORKSPACE_ID]);
  if (!c) {
    const id = uuidv4();
    await pool.query("INSERT INTO chat_conversations (created_at, id, workspace_id, kind, name, description, created_by) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, 'channel', ?, ?, ?)",
      [id, LEGACY_WORKSPACE_ID, name, 'URL Monitor alerts — a site going down or coming back up is posted here', ownerId || null]);
    if (ownerId) await addMembers(id, [ownerId], 'owner');
    await systemLine(id, `#${name} was made for URL Monitor alerts`);
    c = { id };
  }
  const want = [...new Set(memberIds.filter(Boolean))];
  if (want.length) {
    const [staff] = await pool.query("SELECT u.id FROM users u LEFT JOIN chat_members m ON m.conversation_id = ? AND m.user_id = u.id AND m.left_at IS NULL WHERE u.id IN (?) AND u.is_active = 1 AND u.role IN ('super_admin','hr_manager','finance','employee','intern') AND m.user_id IS NULL", [c.id, want]);
    if (staff.length) await addMembers(c.id, staff.map((s) => s.id));
  }
  return c.id;
}

// A Drive file sent into chats. Drive lives in HRMS: HRMS checks that the person may
// download (and, for a big file, share) it, then sends it here —
// POST /api/integration/share-file (routes/integrationRoutes.js), multipart:
//   req.user.userId   the sender (set by the integration route)
//   file              the file (up to 25 MB), or
//   link              JSON { url, expiresAt, size, name } — too big for chat: HRMS made a 7-day share link
//   conversationIds / userIds (JSON arrays) · text · name · contentType
async function shareFromDrive(req, res, next) {
  try {
    const me = await meOf(req);
    const arr = (v) => { if (Array.isArray(v)) return v; try { const j = JSON.parse(v || '[]'); return Array.isArray(j) ? j : []; } catch { return []; } };
    const list = (v) => [...new Set(arr(v).map(String).filter(Boolean))];
    const convIds = list(req.body?.conversationIds);
    for (const uid of list(req.body?.userIds)) {
      const them = await who(uid);
      if (!them || them.id === me.id || !(await canReach(me, them, req.user.workspaceId))) throw new AppError('You can’t message one of the people you picked', 403);
      convIds.push((await directWith(me.id, them.id, { workspaceId: req.user.workspaceId })).id);
    }
    const targets = [...new Set(convIds)];
    if (!targets.length) throw new AppError('Pick at least one chat or person', 400);
    if (targets.length > 20) throw new AppError('Send to 20 chats at most at a time', 400);
    const chats = [];
    for (const id of targets) chats.push(await membership(id, me.id, req.user.workspaceId));
    let link = null;
    try { link = req.body?.link ? JSON.parse(req.body.link) : null; } catch { link = null; }
    if (link?.url) {
      const name0 = String(link.name || 'file').slice(0, 255);
      const size = Number(link.size) || 0;
      const mb = `${(size / 1048576).toFixed(size >= 1073741824 ? 0 : 1)} MB`;
      const until = new Date(link.expiresAt || Date.now() + 7 * 86400000).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
      const extra = String(req.body?.text || '').trim().slice(0, 3000);
      const body = `${extra ? `${extra}\n` : ''}📎 ${name0} · ${mb}\nDownload: ${link.url}\n(The file is too big for chat — this link works until ${until})`;
      slowDown(me.id);
      const sentLinks = [];
      for (const c of chats) {
        const [r] = await pool.query('INSERT INTO chat_messages (created_at, conversation_id, sender_id, kind, body) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, ?, ?)', [c.id, me.id, 'text', body]);
        await deliver(c, me, r.insertId, { kind: 'text', text: body });
        sentLinks.push(c.id);
      }
      return res.status(201).json({ success: true, message: `Too big for chat (${mb}) — a download link was sent to ${sentLinks.length} chat${sentLinks.length === 1 ? '' : 's'}`, data: { conversationIds: sentLinks, link: link.url } });
    }
    if (!req.file?.buffer) throw new AppError('No file was sent', 400);
    if (req.file.size > MAX_FILE) throw new AppError('This file is over 25 MB — too big for chat', 413);
    const used = await usedBy(me.id);
    if (used + req.file.size * chats.length > QUOTA()) throw new AppError(`Your Sellspark Connect storage is full (${gb(used)} of ${gb(QUOTA())}) — delete old files you sent, or ask your administrator for more space`, 413);
    const buffer = req.file.buffer;
    const name = String(req.body?.name || req.file.originalname || 'file').split('/').pop().slice(0, 255) || 'file';
    const type = String(req.body?.contentType || req.file.mimetype || 'application/octet-stream').slice(0, 120);
    const text = String(req.body?.text || '').trim().slice(0, 4000);
    slowDown(me.id);
    const sent = [];
    for (const c of chats) {
      const [r] = await pool.query('INSERT INTO chat_messages (created_at, conversation_id, sender_id, kind, body) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, ?, ?)', [c.id, me.id, 'file', text || null]);
      const attId = uuidv4();
      const stored = path.join(store.UPLOADS, 'chat', c.id, `${attId}${path.extname(name).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 10)}`);
      try {
        await store.writeFile(stored, buffer, type);
        await pool.query('INSERT INTO chat_attachments (created_at, id, message_id, conversation_id, file_name, content_type, size, stored_path) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, ?, ?, ?, ?, ?)',
          [attId, r.insertId, c.id, name, type, buffer.length, path.relative(store.UPLOADS, stored).split(path.sep).join('/')]);
      } catch (e) {
        await pool.query('DELETE FROM chat_messages WHERE id = ?', [r.insertId]);
        await store.remove(stored).catch(() => {});
        throw new AppError('The file couldn’t be sent — try again', 502);
      }
      await deliver(c, me, r.insertId, { kind: 'file', text, fileCount: 1 });
      sent.push(c.id);
    }
    res.status(201).json({ success: true, message: `Sent to ${sent.length} chat${sent.length === 1 ? '' : 's'}`, data: { conversationIds: sent } });
  } catch (err) { next(err); }
}

async function ownMessage(req) {
  const [[m]] = await pool.query('SELECT * FROM chat_messages WHERE id = ?', [Number(req.params.id) || 0]);
  if (!m) throw new AppError('Message not found', 404);
  await membership(m.conversation_id, req.user.userId, req.user.workspaceId);
  return m;
}
async function emitUpdate(m) {
  const [[row]] = await pool.query('SELECT * FROM chat_messages WHERE id = ?', [m.id]);
  const [msg] = await shapeMessages([row]);
  await live.emitToConversation(m.conversation_id, 'message:update', msg);
  return msg;
}

// PATCH /chat/messages/:id { text }
async function edit(req, res, next) {
  try {
    const m = await ownMessage(req);
    if (m.sender_id !== req.user.userId) throw new AppError('You can edit only your own messages', 403);
    if (m.deleted_at || ['system', 'voice', 'call', 'meeting'].includes(m.kind)) throw new AppError('This message can’t be edited', 400);
    const text = String(req.body?.text ?? '').trim().slice(0, MAX_TEXT);
    if (!text && m.kind === 'text') throw new AppError('Write something — or delete the message', 400);
    await pool.query('UPDATE chat_messages SET body = ?, edited_at = (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE) WHERE id = ?', [text || null, m.id]);
    res.json({ success: true, data: await emitUpdate(m) });
  } catch (err) { next(err); }
}

// DELETE /chat/messages/:id  — for everyone (files removed too)
async function remove(req, res, next) {
  try {
    const m = await ownMessage(req);
    if (m.sender_id !== req.user.userId) throw new AppError('You can delete only your own messages', 403);
    if (m.deleted_at) return res.json({ success: true });
    const [atts] = await pool.query('SELECT stored_path FROM chat_attachments WHERE message_id = ?', [m.id]);
    for (const a of atts) await store.remove(path.join(store.UPLOADS, a.stored_path)).catch(() => {});
    await pool.query('DELETE FROM chat_attachments WHERE message_id = ?', [m.id]);
    await pool.query('UPDATE chat_messages SET deleted_at = (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), body = NULL WHERE id = ?', [m.id]);
    res.json({ success: true, data: await emitUpdate(m) });
  } catch (err) { next(err); }
}

// POST /chat/messages/:id/reactions { emoji }  — toggle
const EMOJI = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🎉', '✅', '👀', '🔥'];
async function react(req, res, next) {
  try {
    const m = await ownMessage(req);
    if (m.deleted_at || m.kind === 'system') throw new AppError('Can’t react to this', 400);
    const emoji = String(req.body?.emoji || '');
    if (!EMOJI.includes(emoji)) throw new AppError('Choose one of the reactions', 400);
    const [del] = await pool.query('DELETE FROM chat_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', [m.id, req.user.userId, emoji]);
    if (!del.affectedRows) await pool.query('INSERT INTO chat_reactions (created_at, message_id, user_id, emoji) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, ?)', [m.id, req.user.userId, emoji]);
    const msg = await emitUpdate(m);
    res.json({ success: true, data: msg });
  } catch (err) { next(err); }
}

// POST /chat/conversations/:id/read { lastId }
async function markRead(req, res, next) {
  try {
    const c = await membership(req.params.id, req.user.userId, req.user.workspaceId);
    const lastId = Number(req.body?.lastId) || Number(c.last_message_id) || 0;
    const [r] = await pool.query('UPDATE chat_members SET last_read_id = ? WHERE conversation_id = ? AND user_id = ? AND last_read_id < ?', [Math.min(lastId, Number(c.last_message_id) || lastId), c.id, req.user.userId, lastId]);
    if (r.affectedRows) {
      await pool.query('INSERT IGNORE INTO chat_read_marks (conversation_id, user_id, last_id) VALUES (?, ?, ?)', [c.id, req.user.userId, Math.min(lastId, Number(c.last_message_id) || lastId)]).catch(() => {});   // when, for "Seen by"
      await live.emitToConversation(c.id, 'read', { conversationId: c.id, userId: req.user.userId, lastId });
    }
    // the bell entries for this chat (offline messages, missed calls) are read too
    await pool.query("UPDATE notifications SET is_read = 1 WHERE user_id = ? AND type = 'chat' AND is_read = 0 AND link LIKE ?", [req.user.userId, `%?c=${c.id}`]).catch(() => {});
    res.json({ success: true });
  } catch (err) { next(err); }
}

// GET /chat/messages/:id/seen — who in the group has seen it, and when: for its sender and the group's admins.
// People who joined after it was sent, or have left, aren't counted.
async function seenBy(req, res, next) {
  try {
    const [[m]] = await pool.query('SELECT id, conversation_id, sender_id, created_at FROM chat_messages WHERE id = ? AND deleted_at IS NULL', [Number(req.params.id) || 0]);
    if (!m) throw new AppError('Message not found', 404);
    const c = await membership(m.conversation_id, req.user.userId, req.user.workspaceId);
    if (m.sender_id !== req.user.userId && !['owner', 'admin'].includes(c.my_role)) throw new AppError('Only its sender or a group admin can see this', 403);
    const [rows] = await pool.query(
      `SELECT user_id, last_read_id FROM chat_members WHERE conversation_id = ? AND left_at IS NULL AND joined_at <= ? AND (user_id <> ? OR ? IS NULL)`,
      [m.conversation_id, m.created_at, m.sender_id, m.sender_id]);
    const people = await peopleById(rows.map((r) => r.user_id));
    const [marks] = await pool.query('SELECT user_id, MIN(read_at) AS at FROM chat_read_marks WHERE conversation_id = ? AND last_id >= ? GROUP BY user_id', [m.conversation_id, m.id]).catch(() => [[]]);
    const when = Object.fromEntries(marks.map((x) => [x.user_id, fromDb(x.at)]));
    const person = (r) => ({ ...(people[r.user_id] || { id: r.user_id, name: 'Former member' }), at: when[r.user_id] || null });
    const byName = (a, b) => String(a.name).localeCompare(String(b.name));
    res.json({ success: true, data: {
      seen: rows.filter((r) => Number(r.last_read_id) >= Number(m.id)).map(person).sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')) || byName(a, b)),
      waiting: rows.filter((r) => Number(r.last_read_id) < Number(m.id)).map((r) => ({ ...person(r), at: null })).sort(byName),
    } });
  } catch (err) { next(err); }
}

// GET /chat/files/:id?download=1
async function file(req, res, next) {
  try {
    const [[a]] = await pool.query('SELECT * FROM chat_attachments WHERE id = ?', [req.params.id]);
    if (!a) throw new AppError('File not found', 404);
    await membership(a.conversation_id, req.user.userId, req.user.workspaceId);
    const inline = req.query.download !== '1' && INLINE.test(a.content_type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'");
    res.setHeader('Cache-Control', 'private, max-age=86400');
    const ok = await store.send(req, res, path.join(store.UPLOADS, a.stored_path), { fileName: a.file_name, download: !inline, type: inline ? a.content_type : 'application/octet-stream' });
    if (!ok) throw new AppError('File not found', 404);
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════
// FILES, LINKS, CALLS, STORAGE
// ═══════════════════════════════════════════════════════════
const gb = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.max(0.1, b / 1048576).toFixed(1)} MB`);
async function usedBy(userId) {
  const [[r]] = await pool.query(
    'SELECT COALESCE(SUM(a.size), 0) AS n FROM chat_attachments a INNER JOIN chat_messages m ON m.id = a.message_id WHERE m.sender_id = ?', [userId]);
  return Number(r.n);
}
const FILE_TYPES = {
  images: "a.content_type LIKE 'image/%'",
  video: "a.content_type LIKE 'video/%'",
  voice: "msg.kind = 'voice'",
  docs: "a.content_type NOT LIKE 'image/%' AND a.content_type NOT LIKE 'video/%' AND a.content_type NOT LIKE 'audio/%'",
};
// files in my chats (or one chat): newest first
async function fileList(userId, { conversationId = null, q = '', type = '', mine = false, limit = 60, offset = 0, workspaceId = null }) {
  const where = ['msg.deleted_at IS NULL'];
  const params = [userId];
  if (workspaceId) params.push(workspaceId);
  if (conversationId) { where.push('a.conversation_id = ?'); params.push(conversationId); }
  if (q) { where.push('a.file_name LIKE ?'); params.push(`%${q.replace(/[%_]/g, '\\$&')}%`); }
  if (FILE_TYPES[type]) where.push(FILE_TYPES[type]);
  if (mine) { where.push('msg.sender_id = ?'); params.push(userId); }
  const [rows] = await pool.query(
          `SELECT a.id, a.conversation_id, a.file_name, a.content_type, a.size, a.duration_sec, a.created_at, msg.id AS message_id, msg.sender_id, msg.kind AS msg_kind
       FROM chat_attachments a INNER JOIN chat_messages msg ON msg.id = a.message_id
       INNER JOIN chat_members cm ON cm.conversation_id = a.conversation_id AND cm.user_id = ? AND cm.left_at IS NULL
       ${workspaceId ? 'INNER JOIN chat_conversations cv ON cv.id = a.conversation_id AND cv.workspace_id = ?' : ''}
      WHERE ${where.join(' AND ')} ORDER BY a.created_at DESC, a.id LIMIT ${Math.min(200, limit) + 1} OFFSET ${Math.max(0, offset)}`, params);
  const more = rows.length > Math.min(200, limit);
  const list = rows.slice(0, Math.min(200, limit));
  const people = await peopleById(list.map((r) => r.sender_id).filter(Boolean));
  const convIds = [...new Set(list.map((r) => r.conversation_id))];
  const convs = convIds.length ? Object.fromEntries((await listFor(userId, convIds, workspaceId)).map((c) => [c.id, c])) : {};
  return {
    more,
    files: list.map((r) => ({
      id: r.id, name: r.file_name, type: r.content_type, size: Number(r.size), duration: r.duration_sec, voice: r.msg_kind === 'voice',
      at: fromDb(r.created_at), messageId: Number(r.message_id), sender: people[r.sender_id] || null, mine: r.sender_id === userId,
      conversation: convs[r.conversation_id] ? { id: r.conversation_id, name: convs[r.conversation_id].name, kind: convs[r.conversation_id].kind } : { id: r.conversation_id },
    })),
  };
}
const opts = (req) => ({ q: clean(req.query.q, 100), type: String(req.query.type || ''), mine: req.query.mine === '1', limit: Number(req.query.limit) || 60, offset: Number(req.query.offset) || 0 });

// GET /chat/files?q=&type=&mine=1&offset=  — every file in my chats
async function myFiles(req, res, next) {
  try { res.json({ success: true, data: await fileList(req.user.userId, { ...opts(req), workspaceId: req.user.workspaceId }) }); } catch (err) { next(err); }
}
// GET /chat/conversations/:id/files
async function chatFiles(req, res, next) {
  try {
    await membership(req.params.id, req.user.userId, req.user.workspaceId);
    res.json({ success: true, data: await fileList(req.user.userId, { ...opts(req), conversationId: req.params.id, workspaceId: req.user.workspaceId }) });
  } catch (err) { next(err); }
}

// GET /chat/conversations/:id/links  — links shared in the chat, newest first
const LINK_RE = /https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g;
async function chatLinks(req, res, next) {
  try {
    await membership(req.params.id, req.user.userId, req.user.workspaceId);
    const [rows] = await pool.query(
      "SELECT id, sender_id, body, created_at FROM chat_messages WHERE conversation_id = ? AND deleted_at IS NULL AND body REGEXP 'https?://' ORDER BY id DESC LIMIT 300", [req.params.id]);
    const people = await peopleById(rows.map((r) => r.sender_id).filter(Boolean));
    const out = [];
    for (const r of rows) {
      for (const url of new Set(String(r.body).match(LINK_RE) || [])) {
        let host = '';
        try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { continue; }
        out.push({ url, host, messageId: Number(r.id), text: String(r.body).slice(0, 200), sender: people[r.sender_id] || null, at: fromDb(r.created_at) });
      }
    }
    res.json({ success: true, data: out.slice(0, 300) });
  } catch (err) { next(err); }
}

// GET /chat/calls  — my 1:1 call history
// ═══════════════════════════════════════════════════════════
// ACTIVITY  GET /chat/activity · POST /chat/activity/read
// Allatone Connect's own notifications: meeting ring-ins ("X is calling you into
// a meeting"), people asking to join my meetings, missed calls — last 14
// days — plus who is waiting in the lobby of a meeting I host right now.
// ═══════════════════════════════════════════════════════════
const KIND_OF = (n) => (n.entity_type === 'meeting_knock' ? 'knock' : n.entity_type === 'meeting' ? 'meeting' : /missed/i.test(n.title) ? 'call' : 'chat');
async function activity(req, res, next) {
  try {
    const me = req.user.userId;
    const [rows] = await pool.query(
      `SELECT id, title, message, link, is_read, created_at, entity_type FROM notifications
        WHERE user_id = ? AND workspace_id = ? AND type = 'chat' AND created_at > NOW() - INTERVAL 14 DAY ORDER BY created_at DESC LIMIT 60`, [me, req.user.workspaceId]);
    const codes = [...new Set(rows.map((n) => (n.link || '').match(/^\/meet\/([a-z0-9-]+)/)?.[1]).filter(Boolean))];
    const [meets] = codes.length ? await pool.query('SELECT code, title, status FROM meetings WHERE code IN (?)', [codes]) : [[]];
    const meetBy = Object.fromEntries(meets.map((m) => [m.code, m]));
    const items = rows.map((n) => {
      const code = (n.link || '').match(/^\/meet\/([a-z0-9-]+)/)?.[1] || null;
      const conversationId = (n.link || '').match(/[?&]c=([0-9a-f-]{36})/)?.[1] || null;
      return { id: n.id, kind: KIND_OF(n), title: n.title, message: n.message, read: !!n.is_read, at: fromDb(n.created_at), code, conversationId, meetingStatus: code ? meetBy[code]?.status || null : null };
    });
    // lobby: people waiting now for meetings I host / co-host
    const [knocks] = await pool.query(
      `SELECT k.id, k.name, k.email, k.created_at, m.code, m.title FROM meeting_knocks k INNER JOIN meetings m ON m.id = k.meeting_id
        WHERE k.status = 'waiting' AND k.last_seen > NOW() - INTERVAL 30 SECOND AND m.status IN ('live', 'scheduled')
          AND m.workspace_id = ?
          AND (m.host_id = ? OR EXISTS (SELECT 1 FROM meeting_invites i WHERE i.meeting_id = m.id AND i.user_id = ? AND i.role IN ('host', 'cohost')))
        ORDER BY k.created_at`, [req.user.workspaceId, me, me]);
    res.json({ success: true, data: {
      items, waiting: knocks.map((k) => ({ id: k.id, name: k.name, email: k.email, at: fromDb(k.created_at), code: k.code, title: k.title })),
      unread: items.filter((i) => !i.read).length + knocks.length,
    } });
  } catch (err) { next(err); }
}
async function activityRead(req, res, next) {
  try {
    await pool.query("UPDATE notifications SET is_read = 1 WHERE user_id = ? AND workspace_id = ? AND type = 'chat' AND is_read = 0", [req.user.userId, req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) { next(err); }
}

// POST /chat/calls/seen  — opened the Calls tab: missed calls are seen
async function callsSeen(req, res, next) {
  try {
    await pool.query("UPDATE notifications SET is_read = 1 WHERE user_id = ? AND workspace_id = ? AND type = 'chat' AND is_read = 0 AND title LIKE 'Missed %'", [req.user.userId, req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) { next(err); }
}

async function calls(req, res, next) {
  try {
    const me = req.user.userId;
    // my 1-to-1 calls (and the ones that grew into group calls) + group calls I was added to
    const [rows] = await pool.query(
      `SELECT k.*, mine.status AS my_status, mine.seconds AS my_seconds,
              (SELECT COUNT(*) FROM chat_call_people p WHERE p.call_id = k.id AND p.seconds > 0) AS people
         FROM chat_calls k
         INNER JOIN chat_conversations cv ON cv.id = k.conversation_id AND cv.workspace_id = ?
         LEFT JOIN chat_call_people mine ON mine.call_id = k.id AND mine.user_id = ?
        WHERE k.status <> 'ringing' AND (
              ((k.caller_id = ? OR k.callee_id = ?) AND EXISTS (SELECT 1 FROM chat_members cm WHERE cm.conversation_id = k.conversation_id AND cm.user_id = ?))
              OR mine.user_id IS NOT NULL)
        ORDER BY k.started_at DESC LIMIT 150`, [req.user.workspaceId, me, me, me, me]);
    const people = await peopleById(rows.map((r) => (r.caller_id === me ? r.callee_id : r.caller_id)));
    res.json({ success: true, data: rows.map((r) => {
      const otherId = r.caller_id === me ? r.callee_id : r.caller_id;
      const direct = r.caller_id === me || r.callee_id === me;
      const missed = direct ? r.status !== 'answered' : !['joined', 'left', 'host'].includes(r.my_status);
      return {
        id: r.id, conversationId: direct ? r.conversation_id : null, video: !!r.video, status: r.status, outgoing: r.caller_id === me,
        missed, durationSec: direct ? r.duration_sec : (r.my_seconds || 0), at: fromDb(r.started_at), group: Number(r.people) > 2, people: Number(r.people),
        other: people[otherId] ? { ...people[otherId], online: live.showsOnline(otherId) } : { id: otherId, name: 'Former member' },
      };
    }) });
  } catch (err) { next(err); }
}

// GET /chat/calls/:id — who was in the call, and when (anyone who was rung into it, or in the chat it started in)
async function callDetail(req, res, next) {
  try {
    const me = req.user.userId;
    const [[k]] = await pool.query(
      'SELECT k.* FROM chat_calls k INNER JOIN chat_conversations cv ON cv.id = k.conversation_id WHERE k.id = ? AND cv.workspace_id = ?',
      [req.params.id, req.user.workspaceId]);
    if (!k) throw new AppError('Call not found', 404);
    const [rows] = await pool.query('SELECT * FROM chat_call_people WHERE call_id = ? ORDER BY invited_at, user_id', [k.id]);
    const [[member]] = await pool.query('SELECT 1 AS ok FROM chat_members WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL', [k.conversation_id, me]);
    if (!member && !rows.some((r) => r.user_id === me)) throw new AppError('Call not found', 404);
    let list = rows.map((r) => ({
      id: r.user_id, status: r.status, invitedBy: r.invited_by, invitedAt: fromDb(r.invited_at), seconds: r.seconds,
      invites: (typeof r.invites === 'string' ? JSON.parse(r.invites || '[]') : r.invites || []).map((i) => ({ by: i.by, at: new Date(i.at).toISOString() })),
      segments: (typeof r.segments === 'string' ? JSON.parse(r.segments || '[]') : r.segments || []).map((s) => ({ join: s.join ? new Date(s.join).toISOString() : null, leave: s.leave ? new Date(s.leave).toISOString() : null })),
    }));
    if (!list.length) {   // calls from before the timeline was kept: the two people and the call's times
      const ans = k.answered_at ? fromDb(k.answered_at) : null; const endAt = fromDb(k.ended_at);
      list = [
        { id: k.caller_id, status: 'host', invitedBy: null, invitedAt: fromDb(k.started_at), seconds: k.duration_sec || 0, segments: ans ? [{ join: ans, leave: endAt }] : [] },
        { id: k.callee_id, status: k.status === 'answered' ? 'joined' : k.status, invitedBy: k.caller_id, invitedAt: fromDb(k.started_at), seconds: k.duration_sec || 0, segments: ans ? [{ join: ans, leave: endAt }] : [] },
      ];
    }
    const people = await peopleById([...new Set([...list.map((p) => p.id), ...list.map((p) => p.invitedBy).filter(Boolean), ...list.flatMap((p) => (p.invites || []).map((i) => i.by))])]);
    const name = (id) => people[id]?.name || 'Former member';
    res.json({ success: true, data: {
      id: k.id, video: !!k.video, status: k.status, startedAt: fromDb(k.started_at), answeredAt: k.answered_at ? fromDb(k.answered_at) : null, endedAt: fromDb(k.ended_at),
      durationSec: k.duration_sec, hostId: k.caller_id, conversationId: member ? k.conversation_id : null,
      people: list.map((p) => ({ ...p, name: name(p.id), avatar: people[p.id] || null, invitedByName: p.invitedBy ? name(p.invitedBy) : null, invites: (p.invites || []).map((i) => ({ ...i, byName: name(i.by) })) })),
    } });
  } catch (err) { next(err); }
}

// GET /chat/storage  — how much of my space my files use
async function storage(req, res, next) {
  try {
    const used = await usedBy(req.user.userId);
    const [[n]] = await pool.query('SELECT COUNT(*) AS n FROM chat_attachments a INNER JOIN chat_messages m ON m.id = a.message_id WHERE m.sender_id = ?', [req.user.userId]);
    res.json({ success: true, data: { used, quota: QUOTA(), files: Number(n.n) } });
  } catch (err) { next(err); }
}

// GET /chat/search?q=  — in my chats
async function search(req, res, next) {
  try {
    const q = clean(req.query.q, 100);
    if (q.length < 2) return res.json({ success: true, data: [] });
    const inChat = req.query.conversationId ? String(req.query.conversationId) : null;   // ?conversationId= : only this chat (membership is checked by the join)
    const [rows] = await pool.query(
      `SELECT msg.* FROM chat_messages msg INNER JOIN chat_members cm ON cm.conversation_id = msg.conversation_id AND cm.user_id = ? AND cm.left_at IS NULL
         INNER JOIN chat_conversations cv ON cv.id = msg.conversation_id AND cv.workspace_id = ?
        WHERE msg.deleted_at IS NULL AND msg.kind IN ('text', 'file') AND msg.body LIKE ? ${inChat ? 'AND msg.conversation_id = ?' : ''} ${chatLock.unlocked(req) ? '' : 'AND cm.locked = 0'} ORDER BY msg.id DESC LIMIT 50`, [req.user.userId, req.user.workspaceId, `%${q.replace(/[%_]/g, '\\$&')}%`, ...(inChat ? [inChat] : [])]);
    const msgs = await shapeMessages(rows);
    const convs = Object.fromEntries((await listFor(req.user.userId, [...new Set(rows.map((r) => r.conversation_id))].length ? [...new Set(rows.map((r) => r.conversation_id))] : ['-'], req.user.workspaceId)).map((c) => [c.id, c]));
    res.json({ success: true, data: msgs.map((m) => ({ ...m, conversation: convs[m.conversationId] ? { id: m.conversationId, name: convs[m.conversationId].name, kind: convs[m.conversationId].kind } : null })) });
  } catch (err) { next(err); }
}

module.exports = {
  addMembers, seenBy, conversations, one, unread, people, startDirect, createGroup, createChannel, browseChannels, joinChannel,
  addPeople, removePerson, rename, myPrefs, setRole, messages, send, edit, remove, react, markRead, file, search, EMOJI, MAX_FILE, shapeMessages, who, canReach, shareFromDrive, shareText, postText, postBroadcast, postSystem, starMessage, starredList, alertChannel,
  myFiles, chatFiles, chatLinks, calls, callDetail, callsSeen, storage, systemLine, activity, activityRead, directWith, forward,
};
