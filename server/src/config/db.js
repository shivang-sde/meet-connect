// ─────────────────────────────────────────────────────────────
// src/config/db.js  —  Allatone Connect's own MySQL database (allatone_connect)
// ─────────────────────────────────────────────────────────────
//   DB_HOST · DB_PORT · DB_USER · DB_PASSWORD · DB_NAME (default allatone_connect)
//   Times are kept as before in HRMS: chat times are IST wall clock (see fsTime.js).
// ─────────────────────────────────────────────────────────────

const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'allatone_connect',
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_POOL_SIZE) || 20,
  maxIdle: 10,
  idleTimeout: 60000,
  enableKeepAlive: true,
  queueLimit: 0,
  charset: 'utf8mb4',
  timezone: '+00:00',
});

async function testConnection() {
  try {
    const conn = await pool.getConnection();
    console.log('✅  MySQL connected  →  %s', process.env.DB_NAME || 'allatone_connect');
    conn.release();
  } catch (err) {
    console.error('❌  MySQL connection failed:', err.message);
    process.exit(1);
  }
}

module.exports = { pool, testConnection };
