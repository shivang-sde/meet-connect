// ─────────────────────────────────────────────────────────────
// src/services/projectChat.js  —  the Allatone Connect group of a project
// ─────────────────────────────────────────────────────────────
// Every NEW project gets a group named after it (projects that existed
// before 2026-12-13 don't), with the project team (staff only — client
// contacts are never added) and whoever created the project as its owner.
// Project Managers are group admins. It then follows the project:
//   team member added / removed  →  added to / removed from the group
//   project renamed              →  group renamed
//   project deleted              →  group archived (history kept)
// Nothing here may break the project action itself: every call is
// best-effort and only logged on failure.
// ─────────────────────────────────────────────────────────────

const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { MANAGER_ROLE } = require('../config/projectAccess');
const live = require('./chatRealtime');

const chat = () => require('../controllers/chatController');   // lazy: avoids a require loop
const nameOf = (u) => `${u.first_name || ''} ${u.last_name || ''}`.trim() || u.email;
const safe = (what, fn) => fn().catch((e) => { console.warn(`[project chat] ${what}:`, e.message); return null; });

async function groupOf(projectId) {
  const [[c]] = await pool.query('SELECT id, name FROM chat_conversations WHERE project_id = ? AND archived_at IS NULL', [projectId]);
  return c || null;
}

// tell the people concerned so the chat list updates without a refresh
function ping(userIds, conversationId) { live.emitToUsers(userIds, 'conversation:update', { id: conversationId }); }

async function addPerson(conversationId, userId, role) {
  await pool.query(
    `INSERT INTO chat_members (joined_at, conversation_id, user_id, role, last_read_id)
     SELECT (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, ?, ?, COALESCE(last_message_id, 0) FROM chat_conversations WHERE id = ?
     ON DUPLICATE KEY UPDATE joined_at = IF(left_at IS NULL, joined_at, (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE)), left_at = NULL, hidden = 0, role = IF(role = 'owner', role, ?)`,
    [conversationId, userId, role, conversationId, role]);
}

// New project → its group (once)
function created(projectId, actorId) {
  return safe('create', async () => {
    if (await groupOf(projectId)) return null;
    const [[p]] = await pool.query(
      'SELECT p.id, p.code, p.name, p.created_by, c.company_name FROM projects p LEFT JOIN client_companies c ON c.id = p.company_id WHERE p.id = ?', [projectId]);
    if (!p) return null;
    const [team] = await pool.query(
      `SELECT pm.user_id, pm.role FROM project_members pm INNER JOIN users u ON u.id = pm.user_id AND u.is_active = 1 WHERE pm.project_id = ?`, [projectId]);
    const owner = actorId || p.created_by;
    const id = uuidv4();
    await pool.query(
      "INSERT INTO chat_conversations (created_at, id, kind, project_id, name, description, created_by) VALUES ((UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), ?, 'group', ?, ?, ?, ?)",
      [id, projectId, String(p.name).slice(0, 100), `Project ${p.code}${p.company_name ? ` · ${p.company_name}` : ''} — team chat`.slice(0, 500), owner]);
    if (owner) await addPerson(id, owner, 'owner');
    for (const m of team) if (m.user_id !== owner) await addPerson(id, m.user_id, m.role === MANAGER_ROLE ? 'admin' : 'member');
    live.forget(id);
    const [[who]] = owner ? await pool.query('SELECT first_name, last_name, email FROM users WHERE id = ?', [owner]) : [[null]];
    await chat().systemLine(id, `Team chat for project ${p.code} “${p.name}”${who ? ` — created with the project by ${nameOf(who)}` : ''}. Project team members join and leave automatically.`);
    ping([owner, ...team.map((m) => m.user_id)].filter(Boolean), id);
    return id;
  });
}

// Team member added (or role changed) → in the group
function memberAdded(projectId, userId, role) {
  return safe('add member', async () => {
    const g = await groupOf(projectId);
    if (!g) return;
    const [[was]] = await pool.query('SELECT left_at IS NULL AS active FROM chat_members WHERE conversation_id = ? AND user_id = ?', [g.id, userId]);
    await addPerson(g.id, userId, role === MANAGER_ROLE ? 'admin' : 'member');
    live.forget(g.id);
    if (!was || !Number(was.active)) {
      const [[u]] = await pool.query('SELECT first_name, last_name, email FROM users WHERE id = ?', [userId]);
      await chat().systemLine(g.id, `${nameOf(u)} joined the project team`);
    }
    ping([userId, ...(await live.members(g.id))], g.id);
  });
}

// Team member removed → out of the group (the project's owner stays)
function memberRemoved(projectId, userId) {
  return safe('remove member', async () => {
    const g = await groupOf(projectId);
    if (!g) return;
    const [[m]] = await pool.query('SELECT role FROM chat_members WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL', [g.id, userId]);
    if (!m || m.role === 'owner') return;
    await pool.query('UPDATE chat_members SET left_at = (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE) WHERE conversation_id = ? AND user_id = ?', [g.id, userId]);
    live.forget(g.id);
    const [[u]] = await pool.query('SELECT first_name, last_name, email FROM users WHERE id = ?', [userId]);
    await chat().systemLine(g.id, `${nameOf(u)} left the project team`);
    live.emitToUsers([userId], 'conversation:removed', { id: g.id });
    ping(await live.members(g.id), g.id);
  });
}

// Project renamed → group renamed
function renamed(projectId, name) {
  return safe('rename', async () => {
    const g = await groupOf(projectId);
    if (!g || g.name === name) return;
    await pool.query('UPDATE chat_conversations SET name = ? WHERE id = ?', [String(name).slice(0, 100), g.id]);
    await chat().systemLine(g.id, `The project was renamed to “${name}”`);
    ping(await live.members(g.id), g.id);
  });
}

// Project deleted → group archived (kept, read-only history)
function deleted(projectId, projectName) {
  return safe('archive', async () => {
    const g = await groupOf(projectId);
    if (!g) return;
    const people = await live.members(g.id);
    await chat().systemLine(g.id, `The project “${projectName}” was deleted — this chat is archived`);
    await pool.query('UPDATE chat_conversations SET archived_at = (UTC_TIMESTAMP(3) + INTERVAL 330 MINUTE), project_id = NULL WHERE id = ?', [g.id]);
    live.emitToUsers(people, 'conversation:removed', { id: g.id });
  });
}

// For the project page: the group's id if this person is in it
async function forViewer(projectId, userId) {
  const [[c]] = await pool.query(
    `SELECT c.id FROM chat_conversations c INNER JOIN chat_members m ON m.conversation_id = c.id AND m.user_id = ? AND m.left_at IS NULL
      WHERE c.project_id = ? AND c.archived_at IS NULL`, [userId, projectId]).catch(() => [[null]]);
  return c?.id || null;
}

module.exports = { created, memberAdded, memberRemoved, renamed, deleted, forViewer, groupOf };
