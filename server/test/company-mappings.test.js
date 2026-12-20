const test = require('node:test');
const assert = require('node:assert/strict');
const { v4: uuidv4 } = require('uuid');
const h = require('./helpers');
const cm = require('../src/services/companyMappingService');

test.before(async () => {
  await h.ensureSchema();
  await h.truncateAll();
});

test.after(async () => { await h.close(); });

test('create a pending mapping for an HRMS source tenant', async () => {
  const ws = await h.makeWorkspace('CM ws');
  const tenantId = uuidv4();
  await h.pool.query('INSERT INTO source_tenants (id, source_system, source_tenant_id, status) VALUES (?,?,?,?)', [tenantId, 'HRMS', 'hrms-t-1', 'active']);
  const m = await cm.create({ workspaceId: ws.id, hrmsSourceTenantId: tenantId, actorPrincipalId: null });
  assert.equal(m.verification_status, 'pending');
  assert.equal(m.status, 'active');
  assert.equal(m.hrms_source_tenant_id, tenantId);
});

test('verify a mapping', async () => {
  const [rows] = await h.pool.query('SELECT id FROM company_mappings');
  const id = rows[0].id;
  const m = await cm.verify({ mappingId: id, actorPrincipalId: null, method: 'test' });
  assert.equal(m.verification_status, 'verified');
  assert.ok(m.verified_at);
});

test('verifiedWorkspaceForSourceTenant resolves after verification', async () => {
  const [rows] = await h.pool.query("SELECT hrms_source_tenant_id, workspace_id FROM company_mappings WHERE verification_status='verified' AND status='active' AND hrms_source_tenant_id IS NOT NULL");
  const r = rows[0];
  const ws = await cm.verifiedWorkspaceForSourceTenant(r.hrms_source_tenant_id);
  assert.equal(ws, r.workspace_id);
});

test('duplicate mapping for same source tenant is rejected', async () => {
  const [trows] = await h.pool.query('SELECT id FROM source_tenants WHERE source_tenant_id=?', ['hrms-t-1']);
  const tenantId = trows[0].id;
  const ws2 = await h.makeWorkspace('CM ws2');
  await assert.rejects(() => cm.create({ workspaceId: ws2.id, hrmsSourceTenantId: tenantId }), /already mapped/);
});

test('revoke a mapping', async () => {
  const [rows] = await h.pool.query("SELECT id FROM company_mappings WHERE status='active' LIMIT 1");
  const id = rows[0].id;
  const m = await cm.revoke({ mappingId: id });
  assert.equal(m.status, 'revoked');
  assert.equal(m.verification_status, 'revoked');
});

test('verifiedWorkspaceForSourceTenant returns null after revoke', async () => {
  const [rows] = await h.pool.query("SELECT hrms_source_tenant_id FROM company_mappings WHERE status='revoked' AND hrms_source_tenant_id IS NOT NULL LIMIT 1");
  const tid = rows[0].hrms_source_tenant_id;
  const ws = await cm.verifiedWorkspaceForSourceTenant(tid);
  assert.equal(ws, null);
});

test('a mapping requires at least one source tenant', async () => {
  const ws = await h.makeWorkspace('CM ws3');
  await assert.rejects(() => cm.create({ workspaceId: ws.id }), /at least one source tenant/);
});

test('source tenant system mismatch is rejected', async () => {
  const ws = await h.makeWorkspace('CM ws4');
  const crmTenant = uuidv4();
  await h.pool.query('INSERT INTO source_tenants (id, source_system, source_tenant_id, status) VALUES (?,?,?,?)', [crmTenant, 'CRM', 'crm-t-x', 'active']);
  await assert.rejects(() => cm.create({ workspaceId: ws.id, hrmsSourceTenantId: crmTenant }), /must be HRMS/);
});
