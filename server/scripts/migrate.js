// ─────────────────────────────────────────────────────────────
// scripts/migrate.js  —  create / update Allatone Connect's database
// ─────────────────────────────────────────────────────────────
//   node scripts/migrate.js            show what would run
//   node scripts/migrate.js --run      create the tables (sql/schema.sql, safe to repeat)
//                                      and run new files in sql/migrations/ (once each, by name)
// Uses DB_HOST / DB_PORT / DB_USER / DB_PASSWORD / DB_NAME from .env (or the environment).
// The database itself must exist (CREATE DATABASE allatone_connect … — see README).
// ─────────────────────────────────────────────────────────────

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const RUN = process.argv.includes('--run');
const DIR = path.join(__dirname, '..', 'sql');

(async () => {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'allatone_connect', multipleStatements: true, charset: 'utf8mb4',
  });
  const [[{ name }]] = await db.query('SELECT DATABASE() AS name');
  console.log(`Database: ${name}${RUN ? '' : '   (dry run — add --run to apply)'}`);
  if (RUN) { await db.query(fs.readFileSync(path.join(DIR, 'schema.sql'), 'utf8')); console.log('✔ schema.sql'); }
  else console.log('• schema.sql (CREATE TABLE IF NOT EXISTS …)');
  let done = new Set();
  try { const [rows] = await db.query('SELECT name FROM schema_migrations'); done = new Set(rows.map((r) => r.name)); } catch { /* first run */ }
  const files = fs.existsSync(path.join(DIR, 'migrations')) ? fs.readdirSync(path.join(DIR, 'migrations')).filter((f) => f.endsWith('.sql')).sort() : [];
  for (const f of files) {
    if (done.has(f)) continue;
    if (!RUN) { console.log(`• ${f}`); continue; }
    await db.query(fs.readFileSync(path.join(DIR, 'migrations', f), 'utf8'));
    await db.query('INSERT INTO schema_migrations (name) VALUES (?)', [f]);
    console.log(`✔ ${f}`);
  }
  await db.end();
})().catch((e) => { console.error('✖', e.message); process.exit(1); });
