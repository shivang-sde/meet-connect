// ─────────────────────────────────────────────────────────────
// scripts/import-from-hrms.js  —  copy the existing chats, calls and meetings out of HRMS (once)
// ─────────────────────────────────────────────────────────────
// Run it at the switch-over, with HRMS's Connect switched to "remote" (or HRMS stopped
// for a minute) so nobody writes chat into the HRMS tables meanwhile.
//   node scripts/import-from-hrms.js            counts only (what would be copied)
//   node scripts/import-from-hrms.js --run      copy (rows already here are kept: safe to run again)
// Reads HRMS_DB_HOST / HRMS_DB_PORT / HRMS_DB_USER / HRMS_DB_PASSWORD / HRMS_DB_NAME (read access is
// enough) and writes to Connect's DB_*. HRMS's tables are left as they are (delete them later,
// when you're happy). Files and recordings stay in the bucket — the copied rows point at them.
// People come from the directory sync, not from here (start the Connect server once first).
// ─────────────────────────────────────────────────────────────

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const mysql = require('mysql2/promise');

const RUN = process.argv.includes('--run');
const TABLES = [
  'chat_conversations', 'chat_members', 'chat_messages', 'chat_attachments', 'chat_reactions', 'chat_read_marks', 'chat_starred',
  'chat_folders', 'chat_folder_items', 'chat_lock', 'chat_calls', 'chat_call_people',
  'meetings', 'meeting_invites', 'meeting_attendance', 'meeting_knocks', 'meeting_messages', 'meeting_notes', 'meeting_recordings',
  'meeting_email_codes', 'meeting_settings',
  'alert_call_settings', 'alert_calls', 'alert_call_targets',
  'user_presence',
];
const BATCH = 1000;

const conn = (p, name) => mysql.createConnection({ host: p.host, port: Number(p.port) || 3306, user: p.user, password: p.password, database: name, charset: 'utf8mb4', timezone: '+00:00', dateStrings: true, supportBigNumbers: true, bigNumberStrings: true });

(async () => {
  if (!process.env.HRMS_DB_NAME) throw new Error('Set HRMS_DB_HOST / HRMS_DB_USER / HRMS_DB_PASSWORD / HRMS_DB_NAME (the HRMS database to copy from)');
  const src = await conn({ host: process.env.HRMS_DB_HOST, port: process.env.HRMS_DB_PORT, user: process.env.HRMS_DB_USER, password: process.env.HRMS_DB_PASSWORD }, process.env.HRMS_DB_NAME);
  const dst = await conn({ host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER, password: process.env.DB_PASSWORD }, process.env.DB_NAME || 'allatone_connect');
  const [[{ s }]] = await src.query('SELECT DATABASE() AS s'); const [[{ d }]] = await dst.query('SELECT DATABASE() AS d');
  if (s === d) throw new Error('HRMS and Connect point at the same database');
  console.log(`From ${s}  →  to ${d}${RUN ? '' : '   (counts only — add --run to copy)'}`);
  const [[{ people }]] = await dst.query('SELECT COUNT(*) AS people FROM users');
  if (!people) throw new Error('Connect has no people yet — start the Connect server once (it copies them from HRMS), then run this');
  await dst.query('SET FOREIGN_KEY_CHECKS = 0');
  let total = 0;
  for (const t of TABLES) {
    const [[{ n }]] = await src.query(`SELECT COUNT(*) AS n FROM \`${t}\``).catch(() => [[{ n: null }]]);
    if (n === null) { console.log(`  ${t.padEnd(22)} not in HRMS — skipped`); continue; }
    const [[{ have }]] = await dst.query(`SELECT COUNT(*) AS have FROM \`${t}\``);
    if (!RUN) { console.log(`  ${t.padEnd(22)} ${String(n).padStart(8)} rows   (${have} already in Connect)`); continue; }
    // the columns both sides have (a column added later on one side doesn't stop the copy)
    const cols = async (db, name) => (await db.query(`SHOW COLUMNS FROM \`${t}\``))[0].map((c) => c.Field);
    const dCols = new Set(await cols(dst, d));
    const use = (await cols(src, s)).filter((c) => dCols.has(c));
    const list = use.map((c) => `\`${c}\``).join(', ');
    let copied = 0;
    for (let off = 0; off < n; off += BATCH) {
      const [rows] = await src.query(`SELECT ${list} FROM \`${t}\` ORDER BY 1 LIMIT ? OFFSET ?`, [BATCH, off]);
      if (!rows.length) break;
      // JSON columns come back as objects — written back as JSON text (Buffers stay binary)
      const val = (v) => (v !== null && typeof v === 'object' && !Buffer.isBuffer(v) ? JSON.stringify(v) : v);
      const [r] = await dst.query(`INSERT IGNORE INTO \`${t}\` (${list}) VALUES ?`, [rows.map((x) => use.map((c) => val(x[c])))]);
      copied += r.affectedRows;
    }
    total += copied;
    console.log(`  ✔ ${t.padEnd(22)} ${String(copied).padStart(8)} new of ${n}`);
  }
  await dst.query('SET FOREIGN_KEY_CHECKS = 1');
  console.log(RUN ? `Done — ${total} rows copied.` : 'Nothing copied (dry run).');
  await src.end(); await dst.end();
})().catch((e) => { console.error('✖', e.message); process.exit(1); });
