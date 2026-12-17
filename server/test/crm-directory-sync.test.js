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

test('valid CRM directory batch is recorded and grants nothing', async () => {
  const { external, internal } = await registerCrmTenant();
  const before = await counts();

  const res = await post({
    sourceTenantId: external,
    syncId: uniq('sync'),
    batchId: uniq('batch'),
    records: [
      { sourceUserId: 'crm-user-1', status: 'active', sourceUpdatedAt: '2026-01-01T10:00:00Z' },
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

  // Directory discovery is not authorization.
  const after = await counts();
  assert.deepEqual(after, before, 'sync must not create principals, workspaces, identities, memberships, sessions or links');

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

test('existing CRM identity is reconciled without becoming verified', async () => {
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
  assert.equal(row.verification_status, 'pending');
  assert.equal(row.principal_id, principal.id);

  assert.equal(await h.workspaces.membership(principal.id, ws.id, { fresh: true }), null);
  assert.equal((await h.identity.get(principal.id)).status, 'active');

  const [[identities]] = await h.pool.query('SELECT COUNT(*) AS n FROM external_identities');
  assert.equal(Number(identities.n), 1, 'no second identity is created');
  assert.equal((await getRecord(internal, 'crm-known')).lifecycle_status, 'active');
});

test('unknown directory record does not become a verified identity', async () => {
  const { external, internal } = await registerCrmTenant();
  const res = await post({
    sourceTenantId: external,
    syncId: uniq('sync'),
    batchId: uniq('batch'),
    records: [{ sourceUserId: 'crm-new', status: 'active' }],
  });
  assert.equal(res.status, 200);

  const [[n]] = await h.pool.query(
    `SELECT COUNT(*) AS n FROM external_identities e JOIN source_tenants t ON t.id = e.source_tenant_id
      WHERE t.source_system = 'CRM'`);
  assert.equal(Number(n.n), 0);
  assert.equal(await h.identity.verifiedPrincipalFor(internal, 'crm-new'), null);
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
  assert.equal(after.external_identities, before.external_identities, 'email must never link an identity');
  assert.equal(await h.identity.listExternal(principal.id).then((r) => r.length), 0);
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
  assert.deepEqual(after, before, 'two tenants with the same source user id must not create identities');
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

test('explicit complete snapshot flags missing records without revoking access', async () => {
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

  // Non-destructive: access state is recorded, not revoked.
  assert.equal((await h.identity.get(principal.id)).status, 'active');
  const mem = await h.workspaces.membership(principal.id, ws.id, { fresh: true });
  assert.equal(mem.status, 'active');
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
