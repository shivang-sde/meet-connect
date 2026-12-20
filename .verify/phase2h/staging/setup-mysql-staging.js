const mysql = require('mysql2/promise');
(async () => {
  const c = await mysql.createConnection({ host:'127.0.0.1', port:3306, user:'root', password:'', timezone:'+00:00' });
  for (const db of ['sells_hrms_staging','connect_staging']) {
    await c.query(`CREATE DATABASE IF NOT EXISTS \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    console.log('created', db);
  }
  // separate staging users
  try { await c.query("CREATE USER IF NOT EXISTS 'hrms_staging'@'%' IDENTIFIED BY 'hrms_staging_pw'"); } catch(e){ console.log('user hrms', e.message); }
  try { await c.query("CREATE USER IF NOT EXISTS 'connect_staging'@'%' IDENTIFIED BY 'connect_staging_pw'"); } catch(e){ console.log('user connect', e.message); }
  await c.query('GRANT ALL PRIVILEGES ON sells_hrms_staging.* TO \'hrms_staging\'@\'%\'');
  await c.query('GRANT ALL PRIVILEGES ON connect_staging.* TO \'connect_staging\'@\'%\'');
  await c.query('FLUSH PRIVILEGES');
  console.log('grants done');
  await c.end();
})().catch(e=>{ console.error(e); process.exit(1); });
