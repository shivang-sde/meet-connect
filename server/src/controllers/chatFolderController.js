// ─────────────────────────────────────────────────────────────
// src/controllers/chatFolderController.js  —  Allatone Connect: my chat folders
// ─────────────────────────────────────────────────────────────
// Private to each person: a folder (name + colour) holds some of my chats; a chat is
// in at most one of my folders (moving it puts it in the new one).
//   GET    /api/chat/folders                       [{ id, name, color, conversationIds }]
//   POST   /api/chat/folders { name, color, conversationIds? }
//   PATCH  /api/chat/folders/:id { name?, color? }
//   DELETE /api/chat/folders/:id                   its chats go back to the list
//   PUT    /api/chat/folders/:id/chats { add?: [], remove?: [] }
//   DELETE /api/chat/folders/chats/:conversationId  take a chat out of whichever folder
// ─────────────────────────────────────────────────────────────

const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');

const COLORS = ['amber', 'blue', 'emerald', 'rose', 'violet', 'slate', 'orange', 'cyan'];
const MAX_FOLDERS = 50;
const wrap = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (e) { next(e); } };
const nameOk = (v) => { const n = String(v || '').trim().slice(0, 60); if (!n) throw new AppError('Give the folder a name', 400); return n; };
const colorOk = (v, dflt = 'amber') => (COLORS.includes(String(v)) ? String(v) : dflt);

async function list(userId, workspaceId) {
  const [folders] = await pool.query('SELECT id, name, color, sort FROM chat_folders WHERE user_id = ? AND workspace_id = ? ORDER BY sort, created_at, name', [userId, workspaceId]);
  const [items] = folders.length ? await pool.query('SELECT folder_id, conversation_id FROM chat_folder_items WHERE user_id = ?', [userId]) : [[]];
  return folders.map((f) => ({ id: f.id, name: f.name, color: f.color, conversationIds: items.filter((i) => i.folder_id === f.id).map((i) => i.conversation_id) }));
}
async function own(userId, id, workspaceId) {
  const [[f]] = await pool.query('SELECT * FROM chat_folders WHERE id = ? AND user_id = ? AND workspace_id = ?', [String(id), userId, workspaceId]);
  if (!f) throw new AppError('Folder not found', 404);
  return f;
}
// only chats I'm in
async function mineOnly(userId, ids) {
  const want = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))].slice(0, 500);
  if (!want.length) return [];
  const [rows] = await pool.query('SELECT conversation_id FROM chat_members WHERE user_id = ? AND left_at IS NULL AND conversation_id IN (?)', [userId, want]);
  return rows.map((r) => r.conversation_id);
}
async function add(userId, folderId, ids) {
  const ok = await mineOnly(userId, ids);
  if (ok.length) {
    await pool.query(`INSERT INTO chat_folder_items (user_id, conversation_id, folder_id) VALUES ?
      ON DUPLICATE KEY UPDATE folder_id = VALUES(folder_id), added_at = CURRENT_TIMESTAMP`, [ok.map((c) => [userId, c, folderId])]);
  }
  return ok.length;
}

const getFolders = wrap(async (req, res) => res.json({ success: true, data: await list(req.user.userId, req.user.workspaceId) }));

const createFolder = wrap(async (req, res) => {
  const me = req.user.userId;
  const ws = req.user.workspaceId;
  const [[n]] = await pool.query('SELECT COUNT(*) AS n, COALESCE(MAX(sort), 0) AS top FROM chat_folders WHERE user_id = ? AND workspace_id = ?', [me, ws]);
  if (Number(n.n) >= MAX_FOLDERS) throw new AppError(`You can have ${MAX_FOLDERS} folders at most`, 400);
  const name = nameOk(req.body?.name);
  const [[dup]] = await pool.query('SELECT id FROM chat_folders WHERE user_id = ? AND workspace_id = ? AND name = ?', [me, ws, name]);
  if (dup) throw new AppError(`You already have a folder called “${name}”`, 400);
  const id = uuidv4();
  await pool.query('INSERT INTO chat_folders (id, workspace_id, user_id, name, color, sort) VALUES (?, ?, ?, ?, ?, ?)', [id, ws, me, name, colorOk(req.body?.color), Number(n.top) + 1]);
  const moved = await add(me, id, req.body?.conversationIds);
  res.status(201).json({ success: true, message: `Folder “${name}” made${moved ? ` with ${moved} chat${moved === 1 ? '' : 's'}` : ''}`, data: { id, folders: await list(me, ws) } });
});

const updateFolder = wrap(async (req, res) => {
  const me = req.user.userId;
  const f = await own(me, req.params.id, req.user.workspaceId);
  const name = req.body?.name !== undefined ? nameOk(req.body.name) : f.name;
  if (name !== f.name) {
    const [[dup]] = await pool.query('SELECT id FROM chat_folders WHERE user_id = ? AND workspace_id = ? AND name = ? AND id <> ?', [me, req.user.workspaceId, name, f.id]);
    if (dup) throw new AppError(`You already have a folder called “${name}”`, 400);
  }
  await pool.query('UPDATE chat_folders SET name = ?, color = ? WHERE id = ?', [name, colorOk(req.body?.color, f.color), f.id]);
  res.json({ success: true, message: 'Folder saved', data: { folders: await list(me, req.user.workspaceId) } });
});

const deleteFolder = wrap(async (req, res) => {
  const me = req.user.userId;
  const f = await own(me, req.params.id, req.user.workspaceId);
  await pool.query('DELETE FROM chat_folder_items WHERE folder_id = ? AND user_id = ?', [f.id, me]);
  await pool.query('DELETE FROM chat_folders WHERE id = ?', [f.id]);
  res.json({ success: true, message: `Folder “${f.name}” deleted — its chats are back in your list`, data: { folders: await list(me, req.user.workspaceId) } });
});

const setChats = wrap(async (req, res) => {
  const me = req.user.userId;
  const f = await own(me, req.params.id, req.user.workspaceId);
  const moved = await add(me, f.id, req.body?.add);
  const out = [...new Set((Array.isArray(req.body?.remove) ? req.body.remove : []).map(String))];
  if (out.length) await pool.query('DELETE FROM chat_folder_items WHERE user_id = ? AND folder_id = ? AND conversation_id IN (?)', [me, f.id, out]);
  res.json({ success: true, message: moved ? `Moved ${moved} chat${moved === 1 ? '' : 's'} to “${f.name}”` : out.length ? `Taken out of “${f.name}”` : 'No change', data: { folders: await list(me, req.user.workspaceId) } });
});

const takeOut = wrap(async (req, res) => {
  const me = req.user.userId;
  await pool.query('DELETE FROM chat_folder_items WHERE user_id = ? AND conversation_id = ?', [me, String(req.params.conversationId)]);
  res.json({ success: true, message: 'Taken out of the folder', data: { folders: await list(me, req.user.workspaceId) } });
});

module.exports = { getFolders, createFolder, updateFolder, deleteFolder, setChats, takeOut, COLORS };
