const test = require('node:test');
const assert = require('node:assert/strict');

const h = require('./helpers');
const reconcile = require('../src/services/hrmsDirectoryReconcile');

test.before(async () => { await h.ensureSchema(); });
test.beforeEach(async () => { await h.truncateAll(); });
test.after(async () => { await h.close(); });

async function setupTenant() {
  const admin = await h.makePrincipal({ platformAdmin: true });
  const ws = await h.makeWorkspace('ws', [{ system: 'HRMS', tenantId: 'org-1' }]);
  // find source tenant id
  const [[st]] = await h.pool.query("SELECT id FROM source_tenants WHERE source_system='HRMS' AND source_tenant_id='org-1'");
  return { admin, ws, sourceTenantId: 'org-1' };
}

test('provisions a verified principal and membership from a snapshot', async () => {
  const { ws } = await setupTenant();
  const res = await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha Verma', status: 'ACTIVE' }],
  });
  assert.equal(res.created, 1);
  assert.equal(res.processed, 1);

  const [[id]] = await h.pool.query("SELECT principal_id, verification_status FROM external_identities WHERE source_user_id='42'");
  assert.ok(id);
  assert.equal(id.verification_status, 'verified');

  const principal = await h.identity.get(id.principal_id);
  assert.equal(principal.status, 'active');
  assert.equal(principal.is_independent, 0);

  const mem = await h.workspaces.membership(id.principal_id, ws.id, { fresh: true });
  assert.ok(mem);
  assert.equal(mem.status, 'active');
});

test('repeated sync is idempotent', async () => {
  await setupTenant();
  const rec = [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha Verma', status: 'ACTIVE' }];
  await reconcile.reconcileSnapshot({ sourceTenantId: 'org-1', records: rec });
  const res2 = await reconcile.reconcileSnapshot({ sourceTenantId: 'org-1', records: rec });
  assert.equal(res2.created, 0);
  const [[c]] = await h.pool.query("SELECT COUNT(*) AS n FROM external_identities WHERE source_user_id='42'");
  assert.equal(c.n, 1);
});

test('deactivation suspends principal and revokes membership', async () => {
  const { ws } = await setupTenant();
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
  });
  const [[id]] = await h.pool.query("SELECT principal_id FROM external_identities WHERE source_user_id='42'");
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'INACTIVE' }],
  });
  const p = await h.identity.get(id.principal_id);
  assert.equal(p.status, 'suspended');
  const mem = await h.workspaces.membership(id.principal_id, ws.id, { fresh: true });
  assert.equal(mem.status, 'revoked');
});

test('termination revokes membership but preserves history', async () => {
  const { ws } = await setupTenant();
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
  });
  const [[id]] = await h.pool.query("SELECT principal_id FROM external_identities WHERE source_user_id='42'");
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'TERMINATED' }],
  });
  const mem = await h.workspaces.membership(id.principal_id, ws.id, { fresh: true });
  assert.equal(mem.status, 'revoked');
  // identity preserved
  const [[row]] = await h.pool.query("SELECT COUNT(*) AS n FROM external_identities WHERE source_user_id='42'");
  assert.equal(row.n, 1);
});

test('organisation suspension suspends all and suspends workspace', async () => {
  const { ws } = await setupTenant();
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
  });
  const r = await reconcile.suspendOrganisation('org-1');
  assert.equal(r.affectedPrincipals, 1);
  const [[id]] = await h.pool.query("SELECT principal_id FROM external_identities WHERE source_user_id='42'");
  const p = await h.identity.get(id.principal_id);
  assert.equal(p.status, 'suspended');
  const w = await h.workspaces.get(ws.id);
  assert.equal(w.status, 'suspended');
});

test('missing records suspend access', async () => {
  await setupTenant();
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
  });
  const res = await reconcile.reconcileSnapshot({ sourceTenantId: 'org-1', records: [], complete: true, hasMore: false });
  assert.equal(res.missing, 1);
  const [[id]] = await h.pool.query("SELECT principal_id FROM external_identities WHERE source_user_id='42'");
  const p = await h.identity.get(id.principal_id);
  assert.equal(p.status, 'suspended');
});

test('does not match by email: duplicate email is rejected, no silent merge', async () => {
  await setupTenant();
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
  });
  await assert.rejects(
    reconcile.reconcileSnapshot({
      sourceTenantId: 'org-1',
      records: [{ sourceUserId: '43', workEmail: 'asha@example.com', displayName: 'Asha2', status: 'ACTIVE' }],
    }),
    /already used/
  );
  const [rows] = await h.pool.query("SELECT COUNT(*) AS n FROM external_identities WHERE source_user_id='43'");
  assert.equal(rows[0].n, 0);
});

test('partial page (hasMore) does not trigger missing-record suspension', async () => {
  await setupTenant();
  // seed a principal that will be absent from the incoming partial page
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '99', workEmail: 'zed@example.com', displayName: 'Zed', status: 'ACTIVE' }],
    complete: true,
  });
  // partial page omits 99, but hasMore=true → must NOT suspend 99
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
    hasMore: true,
  });
  const [[id99]] = await h.pool.query("SELECT principal_id FROM external_identities WHERE source_user_id='99'");
  const p99 = await h.identity.get(id99.principal_id);
  assert.equal(p99.status, 'active');
});

test('organisation suspension precedence: snapshot cannot reactivate suspended principal', async () => {
  await setupTenant();
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
  });
  await reconcile.suspendOrganisation('org-1');
  // subsequent snapshot says ACTIVE, but org is suspended → must stay suspended
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
    complete: false,
  });
  const [[id]] = await h.pool.query("SELECT principal_id FROM external_identities WHERE source_user_id='42'");
  const p = await h.identity.get(id.principal_id);
  assert.equal(p.status, 'suspended');
});

test('complete=true, hasMore=false allows missing-record detection', async () => {
  await setupTenant();
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
    complete: true,
    hasMore: false,
  });
  const res = await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [],
    complete: true,
    hasMore: false,
  });
  assert.equal(res.missing, 1);
  assert.equal(res.complete, true);
});

test('complete=true, hasMore=true suppresses missing-record detection', async () => {
  await setupTenant();
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
    complete: true,
    hasMore: false,
  });
  const res = await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [],
    complete: true,
    hasMore: true,
  });
  assert.equal(res.missing, 0);
  assert.equal(res.complete, false);
});

test('complete=false, hasMore=false suppresses missing-record detection', async () => {
  await setupTenant();
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
    complete: true,
    hasMore: false,
  });
  const res = await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [],
    complete: false,
    hasMore: false,
  });
  assert.equal(res.missing, 0);
  assert.equal(res.complete, false);
});

test('missing complete is safely treated as incomplete', async () => {
  await setupTenant();
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
    complete: true,
    hasMore: false,
  });
  const res = await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [],
    hasMore: false,
  });
  assert.equal(res.missing, 0);
  assert.equal(res.complete, false);
});

test('missing hasMore is safely treated as incomplete', async () => {
  await setupTenant();
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
    complete: true,
    hasMore: false,
  });
  const res = await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [],
    complete: true,
  });
  assert.equal(res.missing, 0);
  assert.equal(res.complete, false);
});

test('invalid flag types are rejected', async () => {
  await setupTenant();
  await assert.rejects(
    reconcile.reconcileSnapshot({ sourceTenantId: 'org-1', records: [], complete: 'true', hasMore: false }),
    (e) => e && e.statusCode === 400
  );
  await assert.rejects(
    reconcile.reconcileSnapshot({ sourceTenantId: 'org-1', records: [], complete: true, hasMore: 0 }),
    (e) => e && e.statusCode === 400
  );
  await assert.rejects(
    reconcile.reconcileSnapshot({ sourceTenantId: 'org-1', records: [], complete: null, hasMore: false }),
    (e) => e && e.statusCode === 400
  );
});

test('partial page followed by complete final page triggers detection only on final', async () => {
  await setupTenant();
  // seed two principals
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [
      { sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' },
      { sourceUserId: '99', workEmail: 'zed@example.com', displayName: 'Zed', status: 'ACTIVE' },
    ],
    complete: true,
    hasMore: false,
  });
  // partial page omits 99 but hasMore=true -> no suspension
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
    complete: false,
    hasMore: true,
  });
  const [[id99a]] = await h.pool.query("SELECT principal_id FROM external_identities WHERE source_user_id='99'");
  const p99a = await h.identity.get(id99a.principal_id);
  assert.equal(p99a.status, 'active');
  // final complete page still omits 99 -> suspends 99 only
  const res = await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
    complete: true,
    hasMore: false,
  });
  assert.equal(res.missing, 1);
  const [[id99b]] = await h.pool.query("SELECT principal_id FROM external_identities WHERE source_user_id='99'");
  const p99b = await h.identity.get(id99b.principal_id);
  assert.equal(p99b.status, 'suspended');
  const [[id42]] = await h.pool.query("SELECT principal_id FROM external_identities WHERE source_user_id='42'");
  const p42 = await h.identity.get(id42.principal_id);
  assert.equal(p42.status, 'active');
});

test('organisation-suspension precedence remains intact', async () => {
  await setupTenant();
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
    complete: true,
    hasMore: false,
  });
  await reconcile.suspendOrganisation('org-1');
  await reconcile.reconcileSnapshot({
    sourceTenantId: 'org-1',
    records: [{ sourceUserId: '42', workEmail: 'asha@example.com', displayName: 'Asha', status: 'ACTIVE' }],
    complete: true,
    hasMore: false,
  });
  const [[id]] = await h.pool.query("SELECT principal_id FROM external_identities WHERE source_user_id='42'");
  const p = await h.identity.get(id.principal_id);
  assert.equal(p.status, 'suspended');
});

test('cleanupExpiredReplayRecords deletes only expired rows', async () => {
  // insert an expired row and a fresh row
  await h.pool.execute("INSERT INTO handoff_replay_records (jti, sub, tenant, expires_at) VALUES ('j1','1','1', UTC_TIMESTAMP() - INTERVAL 300 SECOND)");
  await h.pool.execute("INSERT INTO handoff_replay_records (jti, sub, tenant, expires_at) VALUES ('j2','1','1', UTC_TIMESTAMP() + INTERVAL 300 SECOND)");
  const n = await reconcile.cleanupExpiredReplayRecords();
  assert.equal(n, 1);
  const [rows] = await h.pool.query("SELECT jti FROM handoff_replay_records");
  assert.deepEqual(rows.map(r => r.jti), ['j2']);
});
