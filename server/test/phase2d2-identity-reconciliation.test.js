const test = require('node:test');
const assert = require('node:assert/strict');
const { v4: uuidv4 } = require('uuid');
const h = require('./helpers');
const cm = require('../src/services/companyMappingService');
const recon = require('../src/services/hrmsDirectoryReconcile');
const crmSync = require('../src/services/crmDirectorySync');
const identity = require('../src/services/identityService');

async function tenant(system, ext) {
  const id = uuidv4();
  await h.pool.query('INSERT INTO source_tenants (id, source_system, source_tenant_id, status) VALUES (?,?,?,?)', [id, system, ext, 'active']);
  return { id, ext };
}

test.before(async () => { await h.ensureSchema(); });
test.after(async () => { await h.close(); });

test('same verified email in HRMS and CRM resolves to one principal', async () => {
  await h.truncateAll();
  const ws = await h.makeWorkspace('Identity Co');
  const hrms = await tenant('HRMS', `hrms-${uuidv4()}`);
  const crm = await tenant('CRM', `crm-${uuidv4()}`);
  const mapping = await cm.create({ workspaceId: ws.id, hrmsSourceTenantId: hrms.id, crmSourceTenantId: crm.id });
  await cm.verify({ mappingId: mapping.id, method: 'admin_verified' });

  const email = 'shared@example.test';
  await recon.reconcileSnapshot({
    sourceTenantId: hrms.ext,
    complete: true,
    hasMore: false,
    records: [
      { sourceUserId: 'h1', workEmail: email, displayName: 'Shared Person', status: 'ACTIVE', systemRole: 'EMPLOYEE' },
    ],
  });
  const hrmsPid = await identity.verifiedPrincipalFor(hrms.id, 'h1');
  assert.ok(hrmsPid);

  await crmSync.syncSnapshot({
    sourceTenantId: crm.ext,
    syncId: `sync-${uuidv4()}`,
    batchId: `batch-${uuidv4()}`,
    complete: true,
    hasMore: false,
    records: [
      { sourceUserId: 'c1', email, displayName: 'Shared Person', roleName: 'SALES', status: 'active' },
    ],
  });
  const crmPid = await identity.verifiedPrincipalFor(crm.id, 'c1');
  assert.equal(crmPid, hrmsPid, 'same principal');

  const ext = await identity.listExternal(hrmsPid);
  assert.equal(ext.length, 2, 'both source identities linked');
  const systems = ext.map((e) => e.source_system).sort();
  assert.deepEqual(systems, ['CRM', 'HRMS']);
});

test('different emails stay separate principals', async () => {
  await h.truncateAll();
  const ws = await h.makeWorkspace('Sep Co');
  const hrms = await tenant('HRMS', `hrms-${uuidv4()}`);
  const crm = await tenant('CRM', `crm-${uuidv4()}`);
  const mapping = await cm.create({ workspaceId: ws.id, hrmsSourceTenantId: hrms.id, crmSourceTenantId: crm.id });
  await cm.verify({ mappingId: mapping.id, method: 'admin_verified' });

  await recon.reconcileSnapshot({
    sourceTenantId: hrms.ext,
    complete: true, hasMore: false,
    records: [{ sourceUserId: 'h2', workEmail: 'h2@example.test', displayName: 'H2', status: 'ACTIVE', systemRole: 'EMPLOYEE' }],
  });
  await crmSync.syncSnapshot({
    sourceTenantId: crm.ext,
    syncId: `sync-${uuidv4()}`, batchId: `batch-${uuidv4()}`,
    complete: true, hasMore: false,
    records: [{ sourceUserId: 'c2', email: 'c2@example.test', displayName: 'C2', roleName: 'SALES', status: 'active' }],
  });
  const hp = await identity.verifiedPrincipalFor(hrms.id, 'h2');
  const cp = await identity.verifiedPrincipalFor(crm.id, 'c2');
  assert.notEqual(hp, cp);
});

test('case and whitespace normalization gives consistent result', async () => {
  await h.truncateAll();
  const ws = await h.makeWorkspace('Norm Co');
  const hrms = await tenant('HRMS', `hrms-${uuidv4()}`);
  const crm = await tenant('CRM', `crm-${uuidv4()}`);
  const mapping = await cm.create({ workspaceId: ws.id, hrmsSourceTenantId: hrms.id, crmSourceTenantId: crm.id });
  await cm.verify({ mappingId: mapping.id, method: 'admin_verified' });

  await recon.reconcileSnapshot({
    sourceTenantId: hrms.ext,
    complete: true, hasMore: false,
    records: [{ sourceUserId: 'h3', workEmail: '  Mixed.Case@Example.Test ', displayName: 'M', status: 'ACTIVE', systemRole: 'EMPLOYEE' }],
  });
  await crmSync.syncSnapshot({
    sourceTenantId: crm.ext,
    syncId: `sync-${uuidv4()}`, batchId: `batch-${uuidv4()}`,
    complete: true, hasMore: false,
    records: [{ sourceUserId: 'c3', email: 'mixed.case@example.test', displayName: 'M', roleName: 'SALES', status: 'active' }],
  });
  const hp = await identity.verifiedPrincipalFor(hrms.id, 'h3');
  const cp = await identity.verifiedPrincipalFor(crm.id, 'c3');
  assert.equal(hp, cp);
});

test('unverified email (no counterpart) does not merge', async () => {
  await h.truncateAll();
  const ws = await h.makeWorkspace('Unver Co');
  const hrms = await tenant('HRMS', `hrms-${uuidv4()}`);
  const crm = await tenant('CRM', `crm-${uuidv4()}`);
  const mapping = await cm.create({ workspaceId: ws.id, hrmsSourceTenantId: hrms.id, crmSourceTenantId: crm.id });
  await cm.verify({ mappingId: mapping.id, method: 'admin_verified' });

  // HRMS only, no CRM record with same email
  await recon.reconcileSnapshot({
    sourceTenantId: hrms.ext,
    complete: true, hasMore: false,
    records: [{ sourceUserId: 'h4', workEmail: 'solo@example.test', displayName: 'Solo', status: 'ACTIVE', systemRole: 'EMPLOYEE' }],
  });
  const hp = await identity.verifiedPrincipalFor(hrms.id, 'h4');
  assert.ok(hp);
  // CRM record different email
  await crmSync.syncSnapshot({
    sourceTenantId: crm.ext,
    syncId: `sync-${uuidv4()}`, batchId: `batch-${uuidv4()}`,
    complete: true, hasMore: false,
    records: [{ sourceUserId: 'c4', email: 'other@example.test', displayName: 'Other', roleName: 'SALES', status: 'active' }],
  });
  const cp = await identity.verifiedPrincipalFor(crm.id, 'c4');
  assert.notEqual(hp, cp);
});

test('one source deactivates, other remains active: principal stays active', async () => {
  await h.truncateAll();
  const ws = await h.makeWorkspace('Deact Co');
  const hrms = await tenant('HRMS', `hrms-${uuidv4()}`);
  const crm = await tenant('CRM', `crm-${uuidv4()}`);
  const mapping = await cm.create({ workspaceId: ws.id, hrmsSourceTenantId: hrms.id, crmSourceTenantId: crm.id });
  await cm.verify({ mappingId: mapping.id, method: 'admin_verified' });

  const email = 'both@example.test';
  await recon.reconcileSnapshot({
    sourceTenantId: hrms.ext, complete: true, hasMore: false,
    records: [{ sourceUserId: 'h5', workEmail: email, displayName: 'Both', status: 'ACTIVE', systemRole: 'EMPLOYEE' }],
  });
  await crmSync.syncSnapshot({
    sourceTenantId: crm.ext, syncId: `s-${uuidv4()}`, batchId: `b-${uuidv4()}`,
    complete: true, hasMore: false,
    records: [{ sourceUserId: 'c5', email, displayName: 'Both', roleName: 'SALES', status: 'active' }],
  });
  const pid = await identity.verifiedPrincipalFor(hrms.id, 'h5');

  // HRMS deactivates
  await recon.reconcileSnapshot({
    sourceTenantId: hrms.ext, complete: true, hasMore: false,
    records: [{ sourceUserId: 'h5', workEmail: email, displayName: 'Both', status: 'INACTIVE', systemRole: 'EMPLOYEE' }],
  });
  const p = await identity.get(pid);
  assert.equal(p.status, 'active', 'principal stays active due to CRM');
  const m = await h.workspaces.membership(pid, ws.id, { fresh: true });
  assert.equal(m.status, 'active', 'membership stays active');
});

test('both sources deactivate: principal suspended', async () => {
  await h.truncateAll();
  const ws = await h.makeWorkspace('BothDeact Co');
  const hrms = await tenant('HRMS', `hrms-${uuidv4()}`);
  const crm = await tenant('CRM', `crm-${uuidv4()}`);
  const mapping = await cm.create({ workspaceId: ws.id, hrmsSourceTenantId: hrms.id, crmSourceTenantId: crm.id });
  await cm.verify({ mappingId: mapping.id, method: 'admin_verified' });

  const email = 'both2@example.test';
  await recon.reconcileSnapshot({
    sourceTenantId: hrms.ext, complete: true, hasMore: false,
    records: [{ sourceUserId: 'h6', workEmail: email, displayName: 'Both2', status: 'ACTIVE', systemRole: 'EMPLOYEE' }],
  });
  await crmSync.syncSnapshot({
    sourceTenantId: crm.ext, syncId: `s-${uuidv4()}`, batchId: `b-${uuidv4()}`,
    complete: true, hasMore: false,
    records: [{ sourceUserId: 'c6', email, displayName: 'Both2', roleName: 'SALES', status: 'active' }],
  });
  const pid = await identity.verifiedPrincipalFor(hrms.id, 'h6');

  await recon.reconcileSnapshot({
    sourceTenantId: hrms.ext, complete: true, hasMore: false,
    records: [{ sourceUserId: 'h6', workEmail: email, displayName: 'Both2', status: 'INACTIVE', systemRole: 'EMPLOYEE' }],
  });
  await crmSync.syncSnapshot({
    sourceTenantId: crm.ext, syncId: `s-${uuidv4()}`, batchId: `b-${uuidv4()}`,
    complete: true, hasMore: false,
    records: [{ sourceUserId: 'c6', email, displayName: 'Both2', roleName: 'SALES', status: 'inactive' }],
  });
  const p = await identity.get(pid);
  assert.equal(p.status, 'suspended', 'principal suspended after both deactivate');
});

test('same email different company stays separate', async () => {
  await h.truncateAll();
  const email = 'dup@example.test';
  // Company 1
  const ws1 = await h.makeWorkspace('Co1');
  const h1 = await tenant('HRMS', `hrms1-${uuidv4()}`);
  const c1 = await tenant('CRM', `crm1-${uuidv4()}`);
  const m1 = await cm.create({ workspaceId: ws1.id, hrmsSourceTenantId: h1.id, crmSourceTenantId: c1.id });
  await cm.verify({ mappingId: m1.id, method: 'admin_verified' });
  await recon.reconcileSnapshot({
    sourceTenantId: h1.ext, complete: true, hasMore: false,
    records: [{ sourceUserId: 'ha', workEmail: email, displayName: 'A', status: 'ACTIVE', systemRole: 'EMPLOYEE' }],
  });
  // Company 2
  const ws2 = await h.makeWorkspace('Co2');
  const h2 = await tenant('HRMS', `hrms2-${uuidv4()}`);
  const c2 = await tenant('CRM', `crm2-${uuidv4()}`);
  const m2 = await cm.create({ workspaceId: ws2.id, hrmsSourceTenantId: h2.id, crmSourceTenantId: c2.id });
  await cm.verify({ mappingId: m2.id, method: 'admin_verified' });
  await recon.reconcileSnapshot({
    sourceTenantId: h2.ext, complete: true, hasMore: false,
    records: [{ sourceUserId: 'hb', workEmail: email, displayName: 'B', status: 'ACTIVE', systemRole: 'EMPLOYEE' }],
  });
  const p1 = await identity.verifiedPrincipalFor(h1.id, 'ha');
  const p2 = await identity.verifiedPrincipalFor(h2.id, 'hb');
  assert.notEqual(p1, p2, 'separate principals across companies');
});