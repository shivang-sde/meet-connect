// ─────────────────────────────────────────────────────────────
// scripts/bootstrap-admin.js  —  the first platform administrator
// ─────────────────────────────────────────────────────────────
// Workspace provisioning needs a platform admin, and there is no public signup
// (there must not be one). This script is the one explicit, operator-run way to
// create the first one, or to promote an existing Connect account.
//
//   node scripts/bootstrap-admin.js --email you@example.com --name "Your Name"
//       → creates an independent Connect account with a generated password,
//         printed once, and the platform-admin flag
//
//   node scripts/bootstrap-admin.js --email you@example.com --password '…'
//       → same, with a password you choose (10+ characters)
//
//   node scripts/bootstrap-admin.js --principal <id> --promote
//       → makes an existing principal a platform admin (no password change)
//
// Platform admin is NOT a workspace role: it only unlocks /api/admin
// (creating workspaces, registering principals and source tenants). It grants no
// access to any workspace's data.
// ─────────────────────────────────────────────────────────────

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const crypto = require('crypto');
const { pool } = require('../src/config/db');
const identity = require('../src/services/identityService');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
}
const has = (name) => process.argv.includes(`--${name}`);

(async () => {
  const email = arg('email');
  const principalId = arg('principal');
  const promote = has('promote');
  const name = arg('name', '');
  let password = arg('password');
  let generated = false;

  if (!email && !principalId) {
    console.error('Give --email you@example.com (or --principal <id> --promote).');
    process.exit(1);
  }

  const [[count]] = await pool.query('SELECT COUNT(*) AS n FROM connect_principals WHERE is_platform_admin = 1');
  if (Number(count.n) > 0 && !has('force')) {
    console.error(`A platform admin already exists (${count.n}). Use --force if you really mean to add another.`);
    process.exit(1);
  }

  let principal;
  if (principalId) {
    principal = await identity.get(principalId);
    if (!principal) { console.error('No principal with that id.'); process.exit(1); }
    if (!promote) { console.error('Add --promote to confirm.'); process.exit(1); }
    principal = await identity.setPlatformAdmin(principal.id, true);
    console.log(`✔ ${principal.email || principal.id} is now a platform admin.`);
  } else {
    if (!password) { password = crypto.randomBytes(18).toString('base64url'); generated = true; }
    const existing = await pool.query('SELECT id FROM connect_principals WHERE email = ? LIMIT 1', [String(email).trim().toLowerCase()]);
    if (existing[0].length) {
      console.error('That email already has a Connect account. Promote it with --principal <id> --promote.');
      process.exit(1);
    }
    principal = await identity.create({ email, displayName: name, password, independent: true, isPlatformAdmin: true });
    console.log(`✔ Platform admin created: ${principal.email} (${principal.id})`);
    if (generated) {
      console.log('');
      console.log('  One-time password (it is not stored anywhere in readable form):');
      console.log(`  ${password}`);
      console.log('');
      console.log('  Change it after signing in.');
    }
  }

  await pool.end();
})().catch(async (e) => {
  console.error('✖', e.message);
  await pool.end().catch(() => {});
  process.exit(1);
});
