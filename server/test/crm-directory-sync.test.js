const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const h = require('./helpers');

// ── Phase 3.4 — CRM directory synchronization ───────────────────────────
// Every test is self-contained: unique CRM tenant + user ids, and a fresh
// database between tests. No test depends on another test's rows.

const SECRET = process.env.CONNECT_SHARED_SECRET || 'test-connect-secret';

test.before(async () => { await h.ensureSchema(); });
test.beforeEach(async () => { await h.truncateAll(); });
test.after(async () => { await h.close(); });

function post(body, secret = SECRET) {
  const req = h.request(h.app).post('/api/integration/crm/directory/snapshot');
  if (secret) req.set('X-Connect-Secret', secret);
  return req.send(body);
}

const uniq = (p) => `${p}-${crypto.randomUUID()}`;

async function registerCrmTenant({ linkWorkspace = true } = {}) {
  const external = uniq('crm-tenant');
  const ws = await h.makeWorkspace(`CRM sync WS ${crypto.randomUUID()}`);
  await h.workspaces.registerCrmSourceTenant({ sourceTenantId: external });
  if (linkWorkspace) {
    await h.workspaces.linkCrmSourceTenant({ workspaceId: ws.id, sourceTenantId: external });
  }
  const [[row]] = await h.pool.query(
    "SELECT id FROM source_tenants WHERE source_system = 'CRM' AND source_tenant_id = ?", [external]);
  return { external, internal: row.id, ws };
}

const counts = async () => {
  const tables = ['connect_principals', 'connect_workspaces', 'external_identities',
    'workspace_memberships', 'auth_sessions', 'workspace_source_links'];
  const out = {};
  for (const t of tables) {
    const [[r]] = await h.pool.query(`SELECT COUNT(*) AS n FROM \`${t}\``);
    out[t] = Number(r.n);
  }
  return out;
};

async function getRecord(internalTenantId, sourceUserId) {
  const [[row]] = await h.pool.query(
    'SELECT * FROM crm_directory_records WHERE source_tenant_id = ? AND source_user_id = ?',
    [internalTenantId, sourceUserId]);
  return row || null;
}

// ── contract and source isolation ───────────────────────────────────────

test('valid CRM directory batch records lifecycle and provisions active users into the linked workspace', async () => {
  const { external, internal, ws } = await registerCrmTenant();
  const before = await counts();

  const res = await post({
    sourceTenantId: external,
    syncId: uniq('sync'),
    batchId: uniq('batch'),
    records: [
      { sourceUserId: 'crm-user-1', email: 'crm1@example.test', displayName: 'CRM One', roleName: 'MEMBER', status: 'active', sourceUpdatedAt: '2026-01-01T10:00:00Z' },
      { sourceUserId: 'crm-user-2', status: 'inactive' },
    ],
  });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.equal(d.sourceSystem, 'CRM');
  assert.equal(d.received, 2);
  assert.equal(d.created, 2);
  assert.equal(d.duplicate, false);
  assert.equal(d.outcome, 'success');

  assert.equal((await getRecord(internal, 'crm-user-1')).lifecycle_status, 'active');
  assert.equal((await getRecord(internal, 'crm-user-2')).lifecycle_status, 'inactive');

  // Only the active user gets a principal, verified identity and membership.
  const after = await counts();
  assert.equal(after.connect_principals, before.connect_principals + 1);
  assert.equal(after.external_identities, before.external_identities + 1);
  assert.equal(after.workspace_memberships, before.workspace_memberships + 1);
  assert.equal(after.connect_workspaces, before.connect_workspaces, 'one shared workspace only');
  assert.equal(after.workspace_source_links, before.workspace_source_links, 'no duplicate source link');
  assert.equal(after.auth_sessions, before.auth_sessions, 'no session is created by sync');

  const principalId = await h.identity.verifiedPrincipalFor(internal, 'crm-user-1');
  assert.ok(principalId);
  const principal = await h.identity.get(principalId);
  assert.equal(principal.email, 'crm1@example.test');
  const mem = await h.workspaces.membership(principalId, ws.id, { fresh: true });
  assert.equal(mem.status, 'active');
  assert.equal(mem.role, 'MEMBER');
  assert.equal(await h.identity.verifiedPrincipalFor(internal, 'crm-user-2'), null);

  const [[batch]] = await h.pool.query("SELECT status, outcome FROM crm_directory_sync_batches WHERE source_tenant_id = ?", [internal]);
  assert.equal(batch.status, 'completed');
  assert.equal(batch.outcome, 'success');

  const [[auditRow]] = await h.pool.query(
    "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'crm.directory.sync' AND outcome = 'success' AND target_id = ?", [internal]);
  assert.equal(Number(auditRow.n), 1);
});

test('unknown CRM source tenant is rejected', async () => {
  const res = await post({
    sourceTenantId: uniq('crm-tenant-missing'),
    syncId: uniq('sync'),
    batchId: uniq('batch'),
    records: [{ sourceUserId: 'u1', status: 'active' }],
  });
  assert.equal(res.status, 404);
  assert.equal(res.body.code, 'unknown_source_tenant');
});

test('HRMS source tenant cannot be used by CRM synchronization', async () => {
  const hrmsExternal = uniq('hrms-org');
  await h.makeWorkspace('HRMS WS', [{ system: 'HRMS', tenantId: hrmsExternal }]);

  const res = await post({
    sourceTenantId: hrmsExternal,
    syncId: uniq('sync'),
    batchId: uniq('batch'),
    records: [{ sourceUserId: 'u1', status: 'active' }],
  });
  assert.equal(res.status, 404);
  assert.equal(res.body.code, 'unknown_source_tenant');

  const [[n]] = await h.pool.query('SELECT COUNT(*) AS n FROM crm_directory_records');
  assert.equal(Number(n.n), 0);
});

test('caller-supplied non-CRM source system is rejected', async () => {
  const { external } = await registerCrmTenant();
  for (const sourceSystem of ['HRMS', 'hrms', 'SALESFORCE']) {
    const res = await post({
      sourceTenantId: external,
      sourceSystem,
      syncId: uniq('sync'),
      batchId: uniq('batch'),
      records: [{ sourceUserId: 'u1', status: 'active' }],
    });
    assert.equal(res.status, 400, `sourceSystem=${sourceSystem} should be rejected`);
    assert.equal(res.body.code, 'invalid_source_system');
  }
});

test('CRM synchronization cannot modify HRMS identities or workspaces', async () => {
  const hrmsExternal = uniq('hrms-org');
  const hrmsWs = await h.makeWorkspace('HRMS WS', [{ system: 'HRMS', tenantId: hrmsExternal }]);
  const principal = await h.makePrincipal();
  const [[hrmsTenant]] = await h.pool.query(
    "SELECT id FROM source_tenants WHERE source_system = 'HRMS' AND source_tenant_id = ?", [hrmsExternal]);
  await h.pool.execute(
    `INSERT INTO external_identities
       (id, source_tenant_id, source_user_id, principal_id, verification_status, verification_method, verified_at, verified_by)
     VALUES (?, ?, 'shared-user', ?, 'verified', 'directory_sync', NOW(), NULL)`,
    [crypto.randomUUID(), hrmsTenant.id, principal.id]);

  const { external } = await registerCrmTenant();
  const res = await post({
    sourceTenantId: external,
    syncId: uniq('sync'),
    batchId: uniq('batch'),
    records: [{ sourceUserId: 'shared-user', status: 'inactive' }],
  });
  assert.equal(res.status, 200);

  const [[hrmsIdentity]] = await h.pool.query(
    "SELECT principal_id, verification_status FROM external_identities WHERE source_tenant_id = ?",
    [hrmsTenant.id]);
  assert.equal(hrmsIdentity.verification_status, 'verified');
  assert.equal(hrmsIdentity.principal_id, principal.id);

  const hrmsWorkspace = await h.workspaces.get(hrmsWs.id);
  assert.equal(hrmsWorkspace.status, 'active');

  const [[crmIdentity]] = await h.pool.query(
    `SELECT COUNT(*) AS n FROM external_identities e
       JOIN source_tenants t ON t.id = e.source_tenant_id
      WHERE t.source_system = 'CRM'`);
  assert.equal(Number(crmIdentity.n), 0);
});

// ── identity and authorization boundaries ───────────────────────────────

test('existing CRM identity is reused, verified and given an active membership', async () => {
  const { external, internal, ws } = await registerCrmTenant();
  const principal = await h.makePrincipal();
  const identity = await h.identity.registerCrmIdentity({
    principalId: principal.id, sourceTenantId: external, sourceUserId: 'crm-known',
  });
  assert.equal(identity.verification_status, 'pending');

  const res = await post({
    sourceTenantId: external,
    syncId: uniq('sync'),
    batchId: uniq('batch'),
    records: [{ sourceUserId: 'crm-known', status: 'active' }],
  });
  assert.equal(res.status, 200);

  const [[row]] = await h.pool.query('SELECT verification_status, principal_id FROM external_identities WHERE id = ?', [identity.id]);
  assert.equal(row.verification_status, 'verified');
  assert.equal(row.principal_id, principal.id);

  const mem = await h.workspaces.membership(principal.id, ws.id, { fresh: true });
  assert.equal(mem.status, 'active');
  assert.equal((await h.identity.get(principal.id)).status, 'active');

  const [[identities]] = await h.pool.query('SELECT COUNT(*) AS n FROM external_identities');
  assert.equal(Number(identities.n), 1, 'no second identity is created');
  assert.equal((await getRecord(internal, 'crm-known')).lifecycle_status, 'active');
});

test('unknown active directory record gets a verified identity and workspace membership', async () => {
  const { external, internal, ws } = await registerCrmTenant();
  const res = await post({
    sourceTenantId: external,
    syncId: uniq('sync'),
    batchId: uniq('batch'),
    records: [{ sourceUserId: 'crm-new', status: 'active', roleName: 'ADMIN' }],
  });
  assert.equal(res.status, 200);

  const principalId = await h.identity.verifiedPrincipalFor(internal, 'crm-new');
  assert.ok(principalId);
  const [[identityRow]] = await h.pool.query(
    `SELECT verification_status FROM external_identities e JOIN source_tenants t ON t.id = e.source_tenant_id
      WHERE t.source_system = 'CRM' AND e.source_user_id = 'crm-new'`);
  assert.equal(identityRow.verification_status, 'verified');

  const mem = await h.workspaces.membership(principalId, ws.id, { fresh: true });
  assert.equal(mem.status, 'active');
  assert.equal(mem.role, 'WORKSPACE_ADMIN');
  assert.equal((await h.identity.get(principalId)).is_platform_admin, 0, 'never a platform admin');
});

test('no email matching occurs during synchronization', async () => {
  const { external } = await registerCrmTenant();
  const principal = await h.makePrincipal({ email: 'same-person@example.test' });
  const before = await counts();

  const res = await post({
    sourceTenantId: external,
    syncId: uniq('sync'),
    batchId: uniq('batch'),
    records: [{
      sourceUserId: 'crm-other-person',
      email: 'same-person@example.test',
      status: 'active',
    }],
  });
  assert.equal(res.status, 200);

  const after = await counts();
  assert.equal(after.external_identities, before.external_identities + 1, 'a distinct identity is created');
  assert.equal(await h.identity.listExternal(principal.id).then((r) => r.length), 0, 'the existing email owner is never linked');
});

test('cross-tenant identity collisions are not merged', async () => {
  const a = await registerCrmTenant();
  const b = await registerCrmTenant();
  const before = await counts();

  for (const t of [a, b]) {
    const res = await post({
      sourceTenantId: t.external,
      syncId: uniq('sync'),
      batchId: uniq('batch'),
      records: [{ sourceUserId: 'same-source-user', status: 'active' }],
    });
    assert.equal(res.status, 200);
  }

  assert.ok(await getRecord(a.internal, 'same-source-user'));
  assert.ok(await getRecord(b.internal, 'same-source-user'));

  const after = await counts();
  assert.equal(after.external_identities, before.external_identities + 2);
  assert.equal(after.connect_principals, before.connect_principals + 2);
  assert.equal(after.workspace_memberships, before.workspace_memberships + 2);
  const pa = await h.identity.verifiedPrincipalFor(a.internal, 'same-source-user');
  const pb = await h.identity.verifiedPrincipalFor(b.internal, 'same-source-user');
  assert.ok(pa && pb && pa !== pb, 'each tenant owns a separate principal');
});

// ── snapshot and incremental safety ─────────────────────────────────────

test('partial batch does not trigger missing-record reconciliation', async () => {
  const { external, internal } = await registerCrmTenant();

  await post({
    sourceTenantId: external, syncId: 'sync-1', batchId: 'batch-1',
    records: [{ sourceUserId: 'crm-1', status: 'active' }],
    complete: true, hasMore: false,
  });

  const res = await post({
    sourceTenantId: external, syncId: 'sync-2', batchId: 'batch-2',
    records: [{ sourceUserId: 'crm-2', status: 'active' }],
    hasMore: true,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.missing, 0);
  assert.equal(res.body.data.complete, false);

  const rec = await getRecord(internal, 'crm-1');
  assert.equal(rec.pending_reconciliation, 0);
  assert.equal(rec.reconciliation_reason, null);
});

test('missing completeness metadata cannot trigger reconciliation', async () => {
  const { external, internal } = await registerCrmTenant();

  await post({
    sourceTenantId: external, syncId: 'sync-1', batchId: 'batch-1',
    records: [{ sourceUserId: 'crm-1', status: 'active' }],
    complete: true, hasMore: false,
  });

  const res = await post({
    sourceTenantId: external, syncId: 'sync-2', batchId: 'batch-2',
    records: [],
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.missing, 0);
  assert.equal(res.body.data.complete, false);

  const rec = await getRecord(internal, 'crm-1');
  assert.equal(rec.pending_reconciliation, 0);
});

test('invalid completeness types are rejected', async () => {
  const { external } = await registerCrmTenant();
  const cases = [
    { complete: 'true', hasMore: false },
    { complete: true, hasMore: 0 },
    { complete: null, hasMore: false },
    { complete: true, hasMore: null },
  ];
  for (const flags of cases) {
    const res = await post({
      sourceTenantId: external,
      syncId: uniq('sync'),
      batchId: uniq('batch'),
      records: [],
      ...flags,
    });
    assert.equal(res.status, 400, `flags ${JSON.stringify(flags)} should be rejected`);
  }
  const [[n]] = await h.pool.query('SELECT COUNT(*) AS n FROM crm_directory_sync_batches');
  assert.equal(Number(n.n), 0, 'rejected batches leave no progress behind');
});

test('explicit complete snapshot suspends missing users without deleting history', async () => {
  const { external, internal, ws } = await registerCrmTenant();
  const principal = await h.makePrincipal();
  const identity = await h.identity.registerCrmIdentity({
    principalId: principal.id, sourceTenantId: external, sourceUserId: 'crm-1',
  });
  await h.identity.setIdentityVerification(identity.id, { verified: true, actorPrincipalId: principal.id });
  await h.addMember(ws.id, principal.id);

  await post({
    sourceTenantId: external, syncId: 'sync-1', batchId: 'batch-1',
    records: [{ sourceUserId: 'crm-1', status: 'active' }],
    complete: true, hasMore: false,
  });

  const res = await post({
    sourceTenantId: external, syncId: 'sync-2', batchId: 'batch-2',
    records: [],
    complete: true, hasMore: false,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.missing, 1);
  assert.equal(res.body.data.complete, true);

  const rec = await getRecord(internal, 'crm-1');
  assert.equal(rec.pending_reconciliation, 1);
  assert.equal(rec.reconciliation_reason, 'source_missing');

  // Access is suspended and the membership revoked; identity and history stay.
  assert.equal((await h.identity.get(principal.id)).status, 'suspended');
  const mem = await h.workspaces.membership(principal.id, ws.id, { fresh: true });
  assert.equal(mem.status, 'revoked');
  const [[row]] = await h.pool.query('SELECT verification_status FROM external_identities WHERE id = ?', [identity.id]);
  assert.equal(row.verification_status, 'verified');

  const [[auditRow]] = await h.pool.query(
    "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'crm.directory.lifecycle_discrepancy' AND target_id = ?", [internal]);
  assert.equal(Number(auditRow.n), 1);
});

test('duplicate batches are idempotent', async () => {
  const { external, internal } = await registerCrmTenant();
  const body = {
    sourceTenantId: external,
    syncId: 'sync-1',
    batchId: 'batch-1',
    records: [{ sourceUserId: 'crm-1', status: 'active' }],
  };
  const first = await post(body);
  assert.equal(first.status, 200);
  assert.equal(first.body.data.duplicate, false);

  const second = await post(body);
  assert.equal(second.status, 200);
  assert.equal(second.body.data.duplicate, true);
  assert.equal(second.body.data.syncId, 'sync-1');

  const [[n]] = await h.pool.query(
    'SELECT COUNT(*) AS n FROM crm_directory_sync_batches WHERE source_tenant_id = ?', [internal]);
  assert.equal(Number(n.n), 1, 'one batch row for a replayed batch');
  const [[rec]] = await h.pool.query('SELECT COUNT(*) AS n FROM crm_directory_records');
  assert.equal(Number(rec.n), 1);
});

test('repeated records in one batch are handled deterministically', async () => {
  const { external, internal } = await registerCrmTenant();
  const res = await post({
    sourceTenantId: external,
    syncId: uniq('sync'),
    batchId: uniq('batch'),
    records: [
      { sourceUserId: 'crm-1', status: 'active' },
      { sourceUserId: 'crm-1', status: 'inactive' },
    ],
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.duplicateRecords, 1);
  assert.equal(res.body.data.uniqueRecords, 1);
  assert.equal(res.body.data.created, 1);
  assert.equal((await getRecord(internal, 'crm-1')).lifecycle_status, 'inactive');
});

test('failed batches do not advance synchronization progress', async () => {
  const { external } = await registerCrmTenant();

  const badStatus = await post({
    sourceTenantId: external, syncId: uniq('sync'), batchId: uniq('batch'),
    records: [{ sourceUserId: 'crm-1', status: 'ACTIVE' }, { sourceUserId: 'crm-2', status: 'SUSPENDED' }],
  });
  assert.equal(badStatus.status, 400);

  const badRecord = await post({
    sourceTenantId: external, syncId: uniq('sync'), batchId: uniq('batch'),
    records: [{ status: 'active' }],
  });
  assert.equal(badRecord.status, 400);

  const [[n]] = await h.pool.query('SELECT COUNT(*) AS n FROM crm_directory_sync_batches');
  assert.equal(Number(n.n), 0);
  const [[r]] = await h.pool.query('SELECT COUNT(*) AS n FROM crm_directory_records');
  assert.equal(Number(r.n), 0);
});

test('stale updates cannot overwrite newer source state', async () => {
  const { external, internal } = await registerCrmTenant();

  const newer = await post({
    sourceTenantId: external, syncId: 'sync-1', batchId: 'batch-1',
    records: [{ sourceUserId: 'crm-1', status: 'active', sourceUpdatedAt: '2026-01-01T10:00:00Z' }],
  });
  assert.equal(newer.status, 200);

  const older = await post({
    sourceTenantId: external, syncId: 'sync-2', batchId: 'batch-2',
    records: [{ sourceUserId: 'crm-1', status: 'inactive', sourceUpdatedAt: '2026-01-01T09:00:00Z' }],
  });
  assert.equal(older.status, 200);
  assert.equal(older.body.data.stale, 1);
  assert.equal(older.body.data.updated, 0);
  assert.equal((await getRecord(internal, 'crm-1')).lifecycle_status, 'active');
});

test('an older active update cannot overwrite a newer inactive state', async () => {
  const { external, internal } = await registerCrmTenant();

  await post({
    sourceTenantId: external, syncId: 'sync-1', batchId: 'batch-1',
    records: [{ sourceUserId: 'crm-1', status: 'inactive', sourceUpdatedAt: '2026-02-01T10:00:00Z' }],
  });
  const older = await post({
    sourceTenantId: external, syncId: 'sync-2', batchId: 'batch-2',
    records: [{ sourceUserId: 'crm-1', status: 'active', sourceUpdatedAt: '2026-02-01T09:00:00Z' }],
  });

  assert.equal(older.status, 200);
  assert.equal(older.body.data.stale, 1);
  assert.equal(older.body.data.updated, 0);
  assert.equal((await getRecord(internal, 'crm-1')).lifecycle_status, 'inactive');
});

test('an older inactive update cannot overwrite a newer deleted state', async () => {
  const { external, internal } = await registerCrmTenant();

  await post({
    sourceTenantId: external, syncId: 'sync-1', batchId: 'batch-1',
    records: [{ sourceUserId: 'crm-1', status: 'deleted', sourceUpdatedAt: '2026-02-03T10:00:00Z' }],
  });
  const older = await post({
    sourceTenantId: external, syncId: 'sync-2', batchId: 'batch-2',
    records: [{ sourceUserId: 'crm-1', status: 'inactive', sourceUpdatedAt: '2026-02-02T10:00:00Z' }],
  });

  assert.equal(older.status, 200);
  assert.equal(older.body.data.stale, 1);
  assert.equal((await getRecord(internal, 'crm-1')).lifecycle_status, 'deleted');
});

test('a newer lifecycle update is applied after an older one', async () => {
  const { external, internal } = await registerCrmTenant();

  await post({
    sourceTenantId: external, syncId: 'sync-1', batchId: 'batch-1',
    records: [{ sourceUserId: 'crm-1', status: 'active', sourceUpdatedAt: '2026-03-01T10:00:00Z' }],
  });
  const newer = await post({
    sourceTenantId: external, syncId: 'sync-2', batchId: 'batch-2',
    records: [{ sourceUserId: 'crm-1', status: 'deleted', sourceUpdatedAt: '2026-03-02T10:00:00Z' }],
  });

  assert.equal(newer.status, 200);
  assert.equal(newer.body.data.updated, 1);
  assert.equal(newer.body.data.stale, 0);
  assert.equal((await getRecord(internal, 'crm-1')).lifecycle_status, 'deleted');
});

test('an equal-timestamp duplicate is idempotent', async () => {
  const { external, internal } = await registerCrmTenant();

  await post({
    sourceTenantId: external, syncId: 'sync-1', batchId: 'batch-1',
    records: [{ sourceUserId: 'crm-1', status: 'inactive', sourceUpdatedAt: '2026-04-01T10:00:00Z' }],
  });
  const duplicate = await post({
    sourceTenantId: external, syncId: 'sync-2', batchId: 'batch-2',
    records: [{ sourceUserId: 'crm-1', status: 'inactive', sourceUpdatedAt: '2026-04-01T10:00:00Z' }],
  });

  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.data.updated, 0);
  assert.equal(duplicate.body.data.unchanged, 1);
  assert.equal((await getRecord(internal, 'crm-1')).lifecycle_status, 'inactive');
});

test('an equal-timestamp lifecycle conflict keeps the stored state', async () => {
  const { external, internal } = await registerCrmTenant();

  await post({
    sourceTenantId: external, syncId: 'sync-1', batchId: 'batch-1',
    records: [{ sourceUserId: 'crm-1', status: 'deleted', sourceUpdatedAt: '2026-05-01T10:00:00Z' }],
  });
  const conflict = await post({
    sourceTenantId: external, syncId: 'sync-2', batchId: 'batch-2',
    records: [{ sourceUserId: 'crm-1', status: 'active', sourceUpdatedAt: '2026-05-01T10:00:00Z' }],
  });

  assert.equal(conflict.status, 200);
  assert.equal(conflict.body.data.stale, 1);
  assert.equal((await getRecord(internal, 'crm-1')).lifecycle_status, 'deleted');
});

test('a missing source timestamp is applied without ordering protection', async () => {
  const { external, internal } = await registerCrmTenant();

  const first = await post({
    sourceTenantId: external, syncId: 'sync-1', batchId: 'batch-1',
    records: [{ sourceUserId: 'crm-1', status: 'active' }],
  });
  assert.equal(first.status, 200);
  assert.equal((await getRecord(internal, 'crm-1')).source_updated_at, null);

  const second = await post({
    sourceTenantId: external, syncId: 'sync-2', batchId: 'batch-2',
    records: [{ sourceUserId: 'crm-1', status: 'inactive' }],
  });
  assert.equal(second.status, 200);
  assert.equal((await getRecord(internal, 'crm-1')).lifecycle_status, 'inactive');
});

test('an invalid source timestamp is rejected and writes nothing', async () => {
  const { external, internal } = await registerCrmTenant();

  const res = await post({
    sourceTenantId: external, syncId: uniq('sync'), batchId: uniq('batch'),
    records: [{ sourceUserId: 'crm-1', status: 'active', sourceUpdatedAt: 'not-a-date' }],
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'invalid_source_metadata');
  assert.equal(await getRecord(internal, 'crm-1'), null);
});

// ── lifecycle ───────────────────────────────────────────────────────────

test('supported CRM lifecycle transitions are recorded', async () => {
  const { external, internal } = await registerCrmTenant();
  const sequence = ['active', 'inactive', 'active', 'deleted'];
  for (let i = 0; i < sequence.length; i++) {
    const res = await post({
      sourceTenantId: external,
      syncId: `sync-${i}`,
      batchId: `batch-${i}`,
      records: [{ sourceUserId: 'crm-1', status: sequence[i] }],
    });
    assert.equal(res.status, 200);
  }
  assert.equal((await getRecord(internal, 'crm-1')).lifecycle_status, 'deleted');
});

test('unsupported lifecycle values are rejected', async () => {
  const { external } = await registerCrmTenant();
  for (const status of ['TERMINATED', 'SUSPENDED', 'transferred', 'on_leave']) {
    const res = await post({
      sourceTenantId: external, syncId: uniq('sync'), batchId: uniq('batch'),
      records: [{ sourceUserId: 'crm-1', status }],
    });
    assert.equal(res.status, 400, `status ${status} should be rejected`);
    assert.equal(res.body.code, 'invalid_lifecycle');
  }
});

test('a record without any lifecycle field is rejected', async () => {
  const { external } = await registerCrmTenant();
  const res = await post({
    sourceTenantId: external, syncId: uniq('sync'), batchId: uniq('batch'),
    records: [{ sourceUserId: 'crm-1' }],
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'invalid_lifecycle');
});

test('tenant lifecycle is not confused with user lifecycle', async () => {
  const { external, internal, ws } = await registerCrmTenant();
  const res = await post({
    sourceTenantId: external,
    syncId: uniq('sync'),
    batchId: uniq('batch'),
    tenantStatus: 'inactive',
    records: [{ sourceUserId: 'crm-1', status: 'active' }],
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.tenantStatus, 'inactive');
  assert.equal((await getRecord(internal, 'crm-1')).lifecycle_status, 'active');

  // Tenant lifecycle must not suspend the workspace or the record.
  assert.equal((await h.workspaces.get(ws.id)).status, 'active');
  assert.equal((await getRecord(internal, 'crm-1')).pending_reconciliation, 0);
});

test('unsupported tenant lifecycle is rejected', async () => {
  const { external } = await registerCrmTenant();
  const res = await post({
    sourceTenantId: external, syncId: uniq('sync'), batchId: uniq('batch'),
    tenantStatus: 'terminated',
    records: [],
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'invalid_lifecycle');
});

test('tenant transfer is not implemented as an automatic identity transfer', async () => {
  const a = await registerCrmTenant();
  const b = await registerCrmTenant();
  const principal = await h.makePrincipal();
  const identity = await h.identity.registerCrmIdentity({
    principalId: principal.id, sourceTenantId: a.external, sourceUserId: 'crm-1',
  });
  await h.identity.setIdentityVerification(identity.id, { verified: true, actorPrincipalId: principal.id });

  // The same source user appears under a different CRM tenant: it is a distinct
  // directory record and the original identity mapping does not move.
  await post({
    sourceTenantId: b.external, syncId: uniq('sync'), batchId: uniq('batch'),
    records: [{ sourceUserId: 'crm-1', status: 'active' }],
  });

  const [[row]] = await h.pool.query(
    'SELECT source_tenant_id, principal_id FROM external_identities WHERE id = ?', [identity.id]);
  assert.equal(row.source_tenant_id, a.internal);
  assert.equal(row.principal_id, principal.id);
  assert.ok(await getRecord(b.internal, 'crm-1'));
});

// ── authentication ──────────────────────────────────────────────────────

test('directory synchronization requires the integration secret', async () => {
  const res = await post({ sourceTenantId: 'x', syncId: 's', batchId: 'b', records: [] }, null);
  assert.equal(res.status, 404);

  const wrong = await post({ sourceTenantId: 'x', syncId: 's', batchId: 'b', records: [] }, 'not-the-secret');
  assert.equal(wrong.status, 404);
});

test('active then inactive CRM user is suspended and can return safely', async () => {
  const { external, ws } = await registerCrmTenant();
  await post({
    sourceTenantId: external, syncId: 'sync-active', batchId: 'batch-active',
    records: [{ sourceUserId: 'crm-life', status: 'active', sourceUpdatedAt: '2026-06-01T10:00:00Z', roleName: 'MEMBER' }],
  });
  const [[tenant]] = await h.pool.query("SELECT id FROM source_tenants WHERE source_system='CRM' AND source_tenant_id = ?", [external]);
  const principalId = await h.identity.verifiedPrincipalFor(tenant.id, 'crm-life');
  assert.ok(principalId);
  assert.equal((await h.workspaces.membership(principalId, ws.id, { fresh: true })).status, 'active');

  await post({
    sourceTenantId: external, syncId: 'sync-inactive', batchId: 'batch-inactive',
    records: [{ sourceUserId: 'crm-life', status: 'inactive', sourceUpdatedAt: '2026-06-02T10:00:00Z' }],
  });
  assert.equal((await h.identity.get(principalId)).status, 'suspended');
  assert.equal((await h.workspaces.membership(principalId, ws.id, { fresh: true })).status, 'revoked');

  await post({
    sourceTenantId: external, syncId: 'sync-back', batchId: 'batch-back',
    records: [{ sourceUserId: 'crm-life', status: 'active', sourceUpdatedAt: '2026-06-03T10:00:00Z', roleName: 'MEMBER' }],
  });
  assert.equal((await h.identity.get(principalId)).status, 'active');
  assert.equal((await h.workspaces.membership(principalId, ws.id, { fresh: true })).status, 'active');
});

test('a stale record present in a complete snapshot stays active and keeps newer data', async () => {
  const { external, internal, ws } = await registerCrmTenant();
  await post({
    sourceTenantId: external, syncId: 'sync-new', batchId: 'batch-new',
    records: [{ sourceUserId: 'crm-stale', email: 'stale@example.test', displayName: 'Stale User', roleName: 'MEMBER', status: 'active', sourceUpdatedAt: '2026-06-01T10:00:00Z' }],
  });
  const [[st]] = await h.pool.query("SELECT id FROM source_tenants WHERE source_system='CRM' AND source_tenant_id = ?", [external]);
  const principalId = await h.identity.verifiedPrincipalFor(st.id, 'crm-stale');
  assert.ok(principalId);
  assert.equal((await h.workspaces.membership(principalId, ws.id, { fresh: true })).status, 'active');

  // A complete snapshot still contains the user, but with older data and an
  // inactive/wrong role claim. It must not suspend or overwrite newer state.
  const res = await post({
    sourceTenantId: external, syncId: 'sync-stale-complete', batchId: 'batch-stale-complete',
    complete: true, hasMore: false,
    records: [{ sourceUserId: 'crm-stale', email: 'stale@example.test', displayName: 'Old Name', roleName: 'ADMIN', status: 'inactive', sourceUpdatedAt: '2026-05-01T10:00:00Z' }],
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.stale, 1);
  assert.equal(res.body.data.missing, 0);

  assert.equal((await h.identity.get(principalId)).status, 'active');
  const mem = await h.workspaces.membership(principalId, ws.id, { fresh: true });
  assert.equal(mem.status, 'active');
  assert.equal(mem.role, 'MEMBER');
  const rec = await getRecord(internal, 'crm-stale');
  assert.equal(rec.lifecycle_status, 'active');
  assert.equal(rec.pending_reconciliation, 0);
});

test('a complete snapshot suspends a genuinely missing user but not a present stale user', async () => {
  const { external, ws } = await registerCrmTenant();
  await post({
    sourceTenantId: external, syncId: 'sync-seed', batchId: 'batch-seed',
    records: [
      { sourceUserId: 'present-stale', status: 'active', sourceUpdatedAt: '2026-06-01T10:00:00Z' },
      { sourceUserId: 'really-missing', status: 'active', sourceUpdatedAt: '2026-06-01T10:00:00Z' },
    ],
  });
  const [[st]] = await h.pool.query("SELECT id FROM source_tenants WHERE source_system='CRM' AND source_tenant_id = ?", [external]);
  const presentId = await h.identity.verifiedPrincipalFor(st.id, 'present-stale');
  const missingId = await h.identity.verifiedPrincipalFor(st.id, 'really-missing');
  assert.ok(presentId && missingId);

  const res = await post({
    sourceTenantId: external, syncId: 'sync-complete-mixed', batchId: 'batch-complete-mixed',
    complete: true, hasMore: false,
    records: [{ sourceUserId: 'present-stale', status: 'inactive', sourceUpdatedAt: '2026-05-01T10:00:00Z' }],
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.stale, 1);
  assert.equal(res.body.data.missing, 1);

  assert.equal((await h.identity.get(presentId)).status, 'active');
  assert.equal((await h.workspaces.membership(presentId, ws.id, { fresh: true })).status, 'active');
  assert.equal((await h.identity.get(missingId)).status, 'suspended');
  assert.equal((await h.workspaces.membership(missingId, ws.id, { fresh: true })).status, 'revoked');
});

test('repeated complete snapshots do not create duplicate principals or memberships', async () => {
  const { external, ws } = await registerCrmTenant();
  const before = await counts();
  const records = [{ sourceUserId: 'crm-repeat', email: 'repeat@example.test', displayName: 'Repeat', roleName: 'MEMBER', status: 'active', sourceUpdatedAt: '2026-06-01T10:00:00Z' }];
  for (const n of ['1', '2', '3']) {
    const res = await post({
      sourceTenantId: external, syncId: `sync-repeat-${n}`, batchId: `batch-repeat-${n}`,
      complete: true, hasMore: false, records,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  const after = await counts();
  assert.equal(after.connect_principals, before.connect_principals + 1);
  assert.equal(after.external_identities, before.external_identities + 1);
  assert.equal(after.workspace_memberships, before.workspace_memberships + 1);
  const [[st]] = await h.pool.query("SELECT id FROM source_tenants WHERE source_system='CRM' AND source_tenant_id = ?", [external]);
  const pid = await h.identity.verifiedPrincipalFor(st.id, 'crm-repeat');
  assert.equal((await h.workspaces.membership(pid, ws.id, { fresh: true })).status, 'active');
});

test('a complete snapshot for tenant A does not suspend tenant B users', async () => {
  const a = await registerCrmTenant();
  const b = await registerCrmTenant();
  await post({
    sourceTenantId: a.external, syncId: 'sync-a', batchId: 'batch-a',
    records: [{ sourceUserId: 'crm-a', status: 'active', sourceUpdatedAt: '2026-06-01T10:00:00Z' }],
  });
  await post({
    sourceTenantId: b.external, syncId: 'sync-b', batchId: 'batch-b',
    records: [{ sourceUserId: 'crm-b', status: 'active', sourceUpdatedAt: '2026-06-01T10:00:00Z' }],
  });
  const [[ta]] = await h.pool.query("SELECT id FROM source_tenants WHERE source_system='CRM' AND source_tenant_id = ?", [a.external]);
  const [[tb]] = await h.pool.query("SELECT id FROM source_tenants WHERE source_system='CRM' AND source_tenant_id = ?", [b.external]);
  const pa = await h.identity.verifiedPrincipalFor(ta.id, 'crm-a');
  const pb = await h.identity.verifiedPrincipalFor(tb.id, 'crm-b');

  const res = await post({
    sourceTenantId: a.external, syncId: 'sync-a-empty', batchId: 'batch-a-empty',
    complete: true, hasMore: false, records: [],
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.missing, 1);

  assert.equal((await h.identity.get(pa)).status, 'suspended');
  assert.equal((await h.workspaces.membership(pa, a.ws.id, { fresh: true })).status, 'revoked');
  assert.equal((await h.identity.get(pb)).status, 'active');
  assert.equal((await h.workspaces.membership(pb, b.ws.id, { fresh: true })).status, 'active');
});
