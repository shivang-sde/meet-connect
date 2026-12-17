// Phase 3.9-A harness setup: register the local HRMS tenant/user in the verify
// database and verify the identity, so the real HRMS handoff can complete.
// Local verify database only. Usage: node seed-hrms-link.js <HRMS_TENANT_ID> <HRMS_USER_ID>
process.env.TEST_DB_NAME = process.env.TEST_DB_NAME || 'allatone_connect_verify';
const h = require('../../server/test/helpers');
const crypto = require('crypto');

const TENANT = String(process.argv[2] || '').trim();
const USER = String(process.argv[3] || '').trim();

(async () => {
  if (!TENANT || !USER) throw new Error('usage: seed-hrms-link.js <tenantId> <userId>');

  const [[ws]] = await h.pool.query("SELECT id FROM connect_workspaces WHERE name = 'Verify Workspace'");
  if (!ws) throw new Error('Verify Workspace missing; run seed-connect.js first');
  const [[member]] = await h.pool.query("SELECT id FROM connect_principals WHERE email = 'verify-member@local.test'");
  if (!member) throw new Error('verify-member@local.test missing');

  let [[tenantRow]] = await h.pool.query(
    "SELECT id FROM source_tenants WHERE source_system = 'HRMS' AND source_tenant_id = ?", [TENANT]);
  if (!tenantRow) {
    const id = crypto.randomUUID();
    await h.pool.query(
      'INSERT INTO source_tenants (id, source_system, source_tenant_id, status) VALUES (?, ?, ?, ?)',
      [id, 'HRMS', TENANT, 'active']);
    tenantRow = { id };
  }

  const [[link]] = await h.pool.query(
    'SELECT id FROM workspace_source_links WHERE source_tenant_id = ?', [tenantRow.id]);
  if (!link) {
    await h.pool.query(
      'INSERT INTO workspace_source_links (id, workspace_id, source_tenant_id, linked_by) VALUES (?, ?, ?, ?)',
      [crypto.randomUUID(), ws.id, tenantRow.id, member.id]);
  }

  const [[identity]] = await h.pool.query(
    'SELECT id FROM external_identities WHERE source_tenant_id = ? AND source_user_id = ?',
    [tenantRow.id, USER]);
  if (!identity) {
    await h.pool.query(
      'INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status, verification_method) VALUES (?, ?, ?, ?, ?, ?)',
      [crypto.randomUUID(), tenantRow.id, USER, member.id, 'verified', 'harness_setup']);
  } else {
    await h.pool.query(
      "UPDATE external_identities SET principal_id = ?, verification_status = 'verified' WHERE id = ?",
      [member.id, identity.id]);
  }

  console.log(JSON.stringify({ workspace: ws.id, sourceTenantRow: tenantRow.id, tenant: TENANT, user: USER, principal: member.id }, null, 2));
  await h.close();
})().catch((err) => { console.error(err); process.exit(1); });
