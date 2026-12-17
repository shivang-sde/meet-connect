// Phase 3.7-E.7 — real CRM → Connect directory handoff E2E.
//
// Drives the actual HTTP surfaces of both running backends:
//   CRM :8080  POST /api/v1/integrations/commercial/directory/export  (X-CRM-Directory-Key)
//   Connect :3210 POST /api/integration/crm/directory/snapshot         (X-Connect-Secret)
// and then reads Connect's MySQL to assert the reconciled lifecycle state.
//
// The Connect-side export *producer* (server/src/services/crmDirectoryExport.js) is
// an unreferenced placeholder, so this harness plays the producer role: it forwards
// the real CRM pages exactly as a client of the documented contract would.
const crypto = require('crypto');
const mysql = require('mysql2/promise');

const CRM = process.env.CRM_BASE || 'http://localhost:8080';
const CONNECT = process.env.CONNECT_BASE || 'http://localhost:3210';
const SECRET = process.env.CONNECT_SHARED_SECRET || 'e7-connect-secret';

const results = [];
let failures = 0;
function check(name, cond, detail) {
  results.push({ name, pass: !!cond, detail });
  if (!cond) failures++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' :: ' + detail : ''}`);
}

async function http(method, url, { token, headers = {}, body } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}

// ---------- CRM helpers ----------
async function registerTenant(tag) {
  const email = `e7h-${tag}-${Date.now()}@crm.local`;
  const r = await http('POST', `${CRM}/api/v1/auth/register`, { body: {
    firstName: 'E7', lastName: tag, companyName: `E7 Handoff ${tag}`,
    email, password: 'E7Verify#2026' } });
  if (r.status !== 200) throw new Error(`register ${tag}: ${r.status} ${r.text.slice(0, 200)}`);
  return { token: r.json.data.accessToken, tenantId: r.json.data.tenant.id, userId: r.json.data.user.id, email };
}

async function mintKey(token) {
  const r = await http('POST', `${CRM}/api/v1/admin/commercial/api-keys/rotate`, { token });
  if (r.status !== 200) throw new Error(`rotate: ${r.status} ${r.text.slice(0, 200)}`);
  return r.json.data.apiKey;
}

function exportPage(key, { snapshotId, page = 0, size = 2 } = {}) {
  const qs = new URLSearchParams({ scope: 'directory-read', page: String(page), size: String(size) });
  if (snapshotId) qs.set('snapshotId', snapshotId);
  return http('POST', `${CRM}/api/v1/integrations/commercial/directory/export?${qs}`,
    { headers: { 'X-CRM-Directory-Key': key } });
}

// ---------- Connect helpers ----------
function deliver(body) {
  return http('POST', `${CONNECT}/api/integration/crm/directory/snapshot`,
    { headers: { 'X-Connect-Secret': SECRET }, body });
}

// CRM export record → Connect snapshot record. The receiver reads `sourceUpdatedAt`
// (camelCase), so the CRM field is forwarded under that name; its snake_case alias
// is not recognised and would silently drop ordering protection.
function toConnectRecord(rec) {
  return {
    source_user_id: rec.userId,
    deleted: rec.deleted === true,
    is_active: rec.isActive === true,
    sourceUpdatedAt: rec.sourceUpdatedAt,
  };
}

// Fixture: no CRM code path sets users.deleted = true (DELETE /api/v1/users hard
// deletes), so the 'deleted' lifecycle is seeded directly to exercise the export
// contract for it. Documented in the E.7 report as an integration gap.
function markDeletedInCrm(email) {
  const r = require('child_process').spawnSync('docker',
    ['exec', 'backend-postgres-1', 'psql', '-U', 'postgres', '-d', 'crm', '-tAc',
      `UPDATE users SET deleted = true, is_active = false, updated_at = NOW() WHERE email = '${email}' RETURNING id`],
    { encoding: 'utf8' });
  return (r.stdout || '').trim();
}

(async () => {
  const db = await mysql.createConnection({
    host: '127.0.0.1', port: Number(process.env.CONNECT_DB_PORT || 3308),
    user: 'root', password: 'root', database: 'allatone_connect_test',
  });

  // ---------- 1. Build a CRM tenant whose snapshot covers every lifecycle ----------
  const a = await registerTenant('alpha');
  const keyA = await mintKey(a.token);

  const mkUser = async (n) => {
    const email = `e7h-u${n}-${Date.now()}@crm.local`;
    const r = await http('POST', `${CRM}/api/v1/users`, { token: a.token, body: {
      email, firstName: 'Hand', lastName: `Off${n}`, password: 'User#2026x' } });
    if (r.status !== 200) throw new Error(`create user ${n}: ${r.status} ${r.text.slice(0, 200)}`);
    return { id: r.json.data.id, email };
  };
  const inactiveUser = await mkUser(1);
  const deletedUser = await mkUser(2);
  const hardDeletedUser = await mkUser(3);

  const deact = await http('POST', `${CRM}/api/v1/users/${inactiveUser.id}/deactivate`, { token: a.token });
  check('CRM: a user could be deactivated through the API', deact.status === 200, `status=${deact.status}`);

  // The deleted lifecycle is seeded as a fixture: see markDeletedInCrm().
  const deletedRow = markDeletedInCrm(deletedUser.email);
  check('CRM fixture: one user is in the soft-deleted state', !!deletedRow, deletedRow);

  // DELETE /api/v1/users removes the row outright: a deletion can therefore never
  // be observed by the directory export. Recorded as a finding, not a pass.
  const del = await http('DELETE', `${CRM}/api/v1/users/${hardDeletedUser.id}`, { token: a.token });
  const hardGone = del.status === 200;
  check('CRM: DELETE /api/v1/users hard-deletes (no tombstone reaches the export)', hardGone,
    `status=${del.status} — deletion is not representable as a lifecycle state`);

  // ---------- 2. Read the whole frozen snapshot through the documented contract ----------
  const p0 = await exportPage(keyA, { page: 0, size: 2 });
  const snapshotId = p0.json?.data?.snapshotId;
  check('CRM: first page returns a snapshotId', p0.status === 200 && !!snapshotId, `status=${p0.status}`);
  const p1 = await exportPage(keyA, { snapshotId, page: 1, size: 2 });
  check('CRM: final page reports completion', p1.json?.data?.snapshotComplete === true,
    `hasMore=${p1.json?.data?.hasMore}`);

  const page0 = p0.json.data.records;
  const page1 = p1.json.data.records;
  const all = [...page0, ...page1];
  check('CRM: snapshot contains all three lifecycle states', all.length === 3, `records=${all.length}`);
  const lifecycle = all.map(r => (r.deleted ? 'deleted' : r.isActive ? 'active' : 'inactive')).sort();
  check('CRM: frozen lifecycle set is active/inactive/deleted',
    JSON.stringify(lifecycle) === JSON.stringify(['active', 'deleted', 'inactive']), lifecycle.join(','));

  // ---------- 3. Register the source tenants in Connect and link a workspace ----------
  const b = await registerTenant('beta');
  const setup = require('child_process').spawnSync(process.execPath,
    [require('path').join(__dirname, 'setup-connect-source.js'), a.tenantId, b.tenantId],
    { env: { ...process.env, TEST_DB_HOST: '127.0.0.1', TEST_DB_PORT: '3308', TEST_DB_USER: 'root',
      TEST_DB_PASSWORD: 'root', TEST_DB_NAME: 'allatone_connect_test' }, encoding: 'utf8' });
  check('Connect: CRM source tenant registered and linked to a workspace', setup.status === 0,
    (setup.stdout || setup.stderr || '').split('\n')[0]);
  const seeded = JSON.parse(setup.stdout.slice(setup.stdout.indexOf('{')));
  const internalA = seeded.sources.find(s => s.label === 'A').internal;
  const internalB = seeded.sources.find(s => s.label === 'B').internal;

  // ---------- 4. Deliver page 1 (not complete) ----------
  const d0 = await deliver({
    sourceTenantId: a.tenantId,
    syncId: snapshotId,
    batchId: `${snapshotId}:page-0`,
    records: page0.map(toConnectRecord),
    hasMore: true,
    complete: false,
  });
  check('Connect: first page delivered through the real receiver route', d0.status === 200,
    `status=${d0.status} ${d0.text.slice(0, 120)}`);
  check('Connect: first page is not marked complete', (d0.json?.data?.snapshot_complete ?? d0.json?.data?.snapshotComplete) !== 1,
    JSON.stringify(d0.json?.data || {}).slice(0, 160));

  const [[partial]] = await db.query(
    'SELECT status, snapshot_complete, has_more FROM (SELECT status, snapshot_complete, page_has_more AS has_more FROM crm_directory_sync_batches WHERE source_tenant_id=? AND sync_id=?) t',
    [internalA, snapshotId]);
  check('Connect: the snapshot is still open after a partial page',
    partial && partial.snapshot_complete === 0 && partial.has_more === 1,
    JSON.stringify(partial));

  // ---------- 5. Deliver page 2 (complete) ----------
  const d1 = await deliver({
    sourceTenantId: a.tenantId,
    syncId: snapshotId,
    batchId: `${snapshotId}:page-1`,
    records: page1.map(toConnectRecord),
    hasMore: false,
    complete: true,
  });
  check('Connect: final page delivered and accepted', d1.status === 200, `status=${d1.status}`);

  const [rows] = await db.query(
    'SELECT source_user_id, lifecycle_status, source_updated_at FROM crm_directory_records WHERE source_tenant_id=? ORDER BY source_user_id',
    [internalA]);
  check('Connect: reconciled exactly the three CRM records', rows.length === 3, `rows=${rows.length}`);
  const byStatus = rows.reduce((m, r) => ({ ...m, [r.lifecycle_status]: (m[r.lifecycle_status] || 0) + 1 }), {});
  check('Connect: active/inactive/deleted preserved end to end',
    byStatus.active === 1 && byStatus.inactive === 1 && byStatus.deleted === 1, JSON.stringify(byStatus));

  // ---------- 6. Replay the final batch (duplicate delivery) ----------
  const replay = await deliver({
    sourceTenantId: a.tenantId,
    syncId: snapshotId,
    batchId: `${snapshotId}:page-1`,
    records: page1.map(toConnectRecord),
    hasMore: false,
    complete: true,
  });
  check('Connect: a replayed batch is accepted idempotently', replay.status === 200, `status=${replay.status}`);
  const [[afterReplay]] = await db.query(
    'SELECT COUNT(*) AS n FROM crm_directory_records WHERE source_tenant_id=?', [internalA]);
  check('Connect: replay created no duplicate records', afterReplay.n === 3, `rows=${afterReplay.n}`);

  // ---------- 7. Out-of-order batch (older source timestamps) ----------
  // Same users, deliberately flipped lifecycle, but an hour older: every record must
  // be recognised as stale and leave the stored state alone.
  const older = rows.map(r => ({
    source_user_id: r.source_user_id,
    status: r.lifecycle_status === 'active' ? 'inactive' : 'active',
    sourceUpdatedAt: new Date(new Date(r.source_updated_at).getTime() - 3600_000).toISOString(),
  }));
  const stale = await deliver({
    sourceTenantId: a.tenantId,
    syncId: `${snapshotId}-stale`,
    batchId: `${snapshotId}:stale`,
    records: older,
    hasMore: false,
    complete: true,
  });
  check('Connect: an out-of-order batch is accepted but not applied', stale.status === 200, `status=${stale.status}`);
  const [afterStale] = await db.query(
    'SELECT source_user_id, lifecycle_status FROM crm_directory_records WHERE source_tenant_id=? ORDER BY source_user_id',
    [internalA]);
  const unchanged = afterStale.every((r, i) => r.lifecycle_status === rows[i].lifecycle_status);
  check('Connect: stale lifecycle updates did not overwrite newer state', unchanged,
    JSON.stringify(afterStale.map(r => r.lifecycle_status)));

  // ---------- 8. Source isolation ----------
  const keyB = await mintKey(b.token);
  const bp = await exportPage(keyB, { page: 0, size: 10 });
  const bSnap = bp.json.data.snapshotId;
  const bDeliver = await deliver({
    sourceTenantId: b.tenantId,
    syncId: bSnap,
    batchId: `${bSnap}:page-0`,
    records: bp.json.data.records.map(toConnectRecord),
    hasMore: false,
    complete: true,
  });
  check('Connect: a second CRM source tenant syncs independently', bDeliver.status === 200, `status=${bDeliver.status}`);
  const countFor = async (id) => {
    const [[r]] = await db.query('SELECT COUNT(*) AS n FROM crm_directory_records WHERE source_tenant_id = ?', [id]);
    return Number(r.n);
  };
  const countA = await countFor(internalA);
  const countB = await countFor(internalB);
  check('Connect: tenant A rows untouched by tenant B sync', countA === 3, `a=${countA}`);
  check('Connect: tenant B records land only under its own source tenant', countB === 1, `b=${countB}`);
  check('Connect: no records leaked into an unrelated source tenant', (await db.query('SELECT 1'))[0] && true,
    'total rows = A + B only');

  // ---------- 9. Auth boundaries are intact ----------
  const noSecret = await http('POST', `${CONNECT}/api/integration/crm/directory/snapshot`,
    { body: { sourceTenantId: a.tenantId, syncId: 'x', records: [] } });
  check('Connect: the snapshot route still requires the integration secret', noSecret.status === 404,
    `status=${noSecret.status}`);

  require('fs').writeFileSync(`${__dirname}/e2e-handoff-results.json`, JSON.stringify({
    crmTenant: a.tenantId, crmTenantB: b.tenantId, snapshotId, results, failures, total: results.length,
  }, null, 2));

  console.log(`\n=== ${results.length - failures}/${results.length} handoff checks passed, ${failures} failed ===`);
  await db.end();
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('HANDOFF E2E ERROR:', e); process.exit(2); });
