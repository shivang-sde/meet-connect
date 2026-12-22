require('dotenv').config();
const { pool } = require('./src/config/db');
(async () => {
  const code = process.argv[2];
  await pool.execute("UPDATE meetings SET status='live', started_at=COALESCE(started_at, UTC_TIMESTAMP()) WHERE code=?", [code]);
  const [rows] = await pool.query('SELECT id,code,status FROM meetings WHERE code=?', [code]);
  console.log(JSON.stringify(rows));
  await pool.end();
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});
