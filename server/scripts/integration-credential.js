// ─────────────────────────────────────────────────────────────
// scripts/integration-credential.js  —  offline credential provisioning (Phase 5.1)
// ─────────────────────────────────────────────────────────────
// Run on the Connect host, with database access. It is not an API: there is no
// HTTP endpoint that issues or reads credentials.
//
//   node scripts/integration-credential.js list [--source HRMS|CRM]
//   node scripts/integration-credential.js issue --source HRMS --tenant <id> [--label "HRMS Meet"] [--expires 2027-01-31] [--scopes meet.integration,meet.create,meet.read]
//   node scripts/integration-credential.js issue --source HRMS --shared [--label "HRMS backend"] [--expires …] [--scopes …]
//     --shared issues an HRMS credential bound to no tenant (source_tenant_id NULL).
//     Every request must then send X-Connect-Source-Tenant with its tenant id.
//   node scripts/integration-credential.js rotate --key-id sck_hrms_xxxxxxxxxxxx [--keep-old] [--expires …]
//     Rotation preserves the existing mode: a shared credential stays shared.
//
// Policy (Phase 5.2): the source tenant must already be registered for that
// source system (an admin action; this tool never registers one), and every
// credential expires — 90 days by default, never more than 365 days ahead.
//   node scripts/integration-credential.js revoke --key-id sck_hrms_xxxxxxxxxxxx
//   node scripts/integration-credential.js disable --key-id …
//   node scripts/integration-credential.js enable  --key-id …
//
// `issue` and `rotate` print the plaintext credential ONCE, on stderr's
// companion line to stdout. Copy it straight into the other service's secret
// store (.env / vault). It is never written to a file, a log or a database.
// Do not paste it into a ticket, a chat message or a report.
// ─────────────────────────────────────────────────────────────

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const service = require('../src/services/integrationCredentialService');

const args = process.argv.slice(2);
const cmd = String(args[0] || '').toLowerCase();
const flag = (name, fallback = undefined) => {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = args[i + 1];
  return v && !v.startsWith('--') ? v : true;
};

const table = (rows) => rows.map((r) => ({
  key_id: r.key_id,
  source: r.source_system,
  tenant: r.source_tenant_id || '(any)',
  label: r.label || '',
  status: r.status,
  scopes: r.scopes.join(','),
  expires: r.expires_at ? new Date(r.expires_at).toISOString().slice(0, 10) : '-',
  last_used: r.last_used_at ? new Date(r.last_used_at).toISOString() : 'never',
}));

const showSecret = (r, heading) => {
  console.log(`\n${heading}`);
  console.log(`  key id   : ${r.keyId}`);
  console.log(`  source   : ${r.sourceSystem}${r.sourceTenantId ? ` (tenant ${r.sourceTenantId})` : ' (any tenant)'}`);
  console.log(`  scopes   : ${r.scopes.join(', ')}`);
  console.log(`  expires  : ${r.expiresAt ? new Date(r.expiresAt).toISOString() : 'never'}`);
  if (r.replaced) console.log(`  replaced : ${r.replaced} (now revoked)`);
  console.log('\n  credential (shown once — store it in the calling service now):');
  console.log(`  ${r.credential}\n`);
};

(async () => {
  switch (cmd) {
    case 'list': {
      const rows = table(await service.list({ sourceSystem: flag('source', null) }));
      if (!rows.length) return console.log('No integration credentials.');
      console.table(rows);
      return;
    }
    case 'issue': {
      const source = flag('source');
      if (!source) throw new Error('--source HRMS|CRM is required');
      const shared = args.includes('--shared');
      const tenant = flag('tenant', null);
      if (shared && tenant) throw new Error('--shared cannot be used with --tenant');
      if (!shared && !tenant) throw new Error('--tenant <registered source tenant id> or --shared is required');
      const r = await service.issue({
        sourceSystem: source,
        sourceTenantId: shared ? null : tenant,
        shared,
        label: flag('label', null),
        scopes: String(flag('scopes', service.SCOPE_LIST.join(','))).split(',').map((s) => s.trim()).filter(Boolean),
        expiresAt: flag('expires', null),
      });
      showSecret(r, 'Credential issued.');
      return;
    }
    case 'rotate': {
      const r = await service.rotate({
        keyId: flag('key-id'),
        keepOld: args.includes('--keep-old'),
        expiresAt: flag('expires', null),
      });
      showSecret(r, 'Credential rotated.');
      return;
    }
    case 'revoke': {
      const r = await service.revoke({ keyId: flag('key-id'), reason: 'operator' });
      console.log(`Revoked ${r.key_id}.`);
      return;
    }
    case 'disable':
    case 'enable': {
      const r = await service.setStatus({ keyId: flag('key-id'), status: cmd === 'disable' ? 'disabled' : 'active' });
      console.log(`${cmd === 'disable' ? 'Disabled' : 'Enabled'} ${r.key_id}.`);
      return;
    }
    default:
      console.log('Usage: node scripts/integration-credential.js <list|issue|rotate|revoke|disable|enable> [options]');
      console.log('  --source HRMS|CRM   --tenant <registered id>   --shared (HRMS only)');
      console.log('  --label <text>   --expires YYYY-MM-DD');
      console.log('  --key-id <key id>   --keep-old   --scopes meet.integration,meet.create,meet.read');
      console.log('  expiry: 90 days by default, maximum 365 days');
      process.exitCode = cmd ? 1 : 0;
  }
})().then(() => process.exit(process.exitCode || 0)).catch((e) => {
  console.error('✖', e.message);
  process.exit(1);
});
