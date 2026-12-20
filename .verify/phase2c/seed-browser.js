// Isolated Phase 2C browser-validation seed. Uses only the test MySQL instance.
process.env.TEST_DB_HOST = process.env.TEST_DB_HOST || '127.0.0.1';
process.env.TEST_DB_PORT = process.env.TEST_DB_PORT || '3310';
process.env.TEST_DB_USER = process.env.TEST_DB_USER || 'root';
process.env.TEST_DB_PASSWORD = process.env.TEST_DB_PASSWORD || 'root';
process.env.TEST_DB_NAME = process.env.TEST_DB_NAME || 'allatone_connect_phase2c_browser';

const fs = require('fs');
const path = require('path');
const { randomUUID: uuidv4 } = require('crypto');
const h = require('../../server/test/helpers');

(async () => {
  await h.ensureSchema();
  await h.truncateAll();
  const password = 'Phase2CBrowser!123';
  const caller = await h.makePrincipal({ email: 'phase2c.caller@example.test', password, displayName: 'Phase2C Caller' });
  const callee = await h.makePrincipal({ email: 'phase2c.callee@example.test', password, displayName: 'Phase2C Callee' });
  const ws = await h.makeWorkspace('Phase2C Browser Workspace');
  await h.addMember(ws.id, caller.id, 'WORKSPACE_ADMIN');
  await h.addMember(ws.id, callee.id, 'MEMBER');

  const conv = uuidv4();
  const directKey = [caller.id, callee.id].sort().join('|');
  await h.pool.query(
    `INSERT INTO chat_conversations (id, workspace_id, kind, direct_key, created_by) VALUES (?, ?, 'direct', ?, ?)`,
    [conv, ws.id, directKey, caller.id],
  );
  await h.pool.query(
    "INSERT INTO chat_members (conversation_id, user_id, role) VALUES (?, ?, 'owner'), (?, ?, 'member')",
    [conv, caller.id, conv, callee.id],
  );
  const [m] = await h.pool.query(
    "INSERT INTO chat_messages (conversation_id, sender_id, kind, body) VALUES (?, ?, 'text', ?)",
    [conv, caller.id, 'Phase 2C browser validation chat'],
  );
  await h.pool.query('UPDATE chat_conversations SET last_message_id = ?, last_message_at = NOW() WHERE id = ?', [m.insertId, conv]);
  await h.pool.query('UPDATE chat_members SET last_read_id = ? WHERE conversation_id = ?', [m.insertId, conv]);

  const out = {
    database: process.env.TEST_DB_NAME,
    workspaceId: ws.id,
    workspaceName: ws.name,
    conversationId: conv,
    caller: { id: caller.id, email: caller.email, password, name: 'Phase2C Caller' },
    callee: { id: callee.id, email: callee.email, password, name: 'Phase2C Callee' },
  };
  const file = path.join(__dirname, 'browser-seed.json');
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  await h.close();
})().catch((e) => { console.error(e); process.exit(1); });
