const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');

const h = require('./helpers');

process.env.CRM_BASE_URL = process.env.CRM_BASE_URL || 'http://127.0.0.1:18999';
process.env.CRM_DIRECTORY_EXPORT_KEY = process.env.CRM_DIRECTORY_EXPORT_KEY || 'test-crm-dir-key';
process.env.CRM_DIRECTORY_PAGE_SIZE = '2';
process.env.CONNECT_BASE_URL = process.env.CONNECT_BASE_URL || 'http://127.0.0.1:0';

const SECRET = process.env.CONNECT_SHARED_SECRET || 'test-connect-secret';

let fakeCrm;
let fakePort = 18999;
let appServer;
let appPort;
let snapshotId;
let pageState = { tenantId: null, records: [] };

function makeRecords() {
  return [
    { userId: '11111111-1111-1111-1111-111111111111', isActive: true, deleted: false, sourceUpdatedAt: '2026-01-01T10:00:00Z' },
    { userId: '22222222-2222-2222-2222-222222222222', isActive: false, deleted: false, sourceUpdatedAt: '2026-01-02T10:00:00Z' },
    { userId: '33333333-3333-3333-3333-333333333333', isActive: false, deleted: true, sourceUpdatedAt: '2026-01-03T10:00:00Z' },
  ];
}

function startFakeCrm(handler) {
  return new Promise((resolve) => {
    fakeCrm = http.createServer(handler);
    fakeCrm.listen(fakePort, '127.0.0.1', () => resolve());
  });
}

test.before(async () => {
  await h.ensureSchema();
  // start fake CRM
  snapshotId = crypto.randomUUID();
  const records = makeRecords();
  pageState.tenantId = null;
  await startFakeCrm((req, res) => {
    if (req.method !== 'POST') { res.statusCode = 405; res.end(); return; }
    const url = new URL(req.url, 'http://127.0.0.1');
    const page = Number(url.searchParams.get('page') || '0');
    const size = Number(url.searchParams.get('size') || '2');
    const incomingSnapshot = url.searchParams.get('snapshotId');
    if (incomingSnapshot && incomingSnapshot !== snapshotId) {
      res.statusCode = 400;
      res.end(JSON.stringify({ success: false, message: 'bad snapshot' }));
      return;
    }
    // page 0 -> records 0..size-1, page 1 -> rest
    const start = page * size;
    const pageRecords = records.slice(start, start + size);
    const hasMore = start + size < records.length;
    const body = {
      success: true,
      data: {
        records: pageRecords,
        snapshotId,
        snapshotComplete: !hasMore,
        hasMore,
        tenantId: pageState.tenantId,
        totalReceived: records.length,
      },
    };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
  });

  // start express app to receive batches
  appServer = h.app.listen(0);
  await new Promise((r) => appServer.on('listening', r));
  appPort = appServer.address().port;
  process.env.CONNECT_BASE_URL = `http://127.0.0.1:${appPort}`;
});

test.beforeEach(async () => {
  await h.truncateAll();
  // register CRM source tenant whose external id == the fake CRM tenantId
  pageState.tenantId = crypto.randomUUID();
  const ws = await h.makeWorkspace(`CRM export WS ${crypto.randomUUID()}`);
  await h.workspaces.registerCrmSourceTenant({ sourceTenantId: pageState.tenantId });
  await h.workspaces.linkCrmSourceTenant({ workspaceId: ws.id, sourceTenantId: pageState.tenantId });
});

test.after(async () => {
  if (appServer) appServer.close();
  if (fakeCrm) fakeCrm.close();
  await h.close();
});

function countsTables() {
  return Promise.all(['connect_principals','external_identities','workspace_memberships','auth_sessions'].map(async (t) => {
    const [[r]] = await h.pool.query(`SELECT COUNT(*) AS n FROM \`${t}\``);
    return [t, Number(r.n)];
  })).then(Object.fromEntries);
}

async function getRecords() {
  const [rows] = await h.pool.query('SELECT * FROM crm_directory_records ORDER BY source_user_id');
  return rows;
}

test('multi-page export uses one snapshot id and preserves lifecycle', async () => {
  const before = await countsTables();
  const exporter = require('../src/services/crmDirectoryExport');
  const res = await exporter.runCrmExport('test');
  assert.equal(res.status, 'completed', JSON.stringify(res));
  assert.equal(res.pages, 2);
  assert.equal(res.records, 3);
  assert.equal(res.snapshotId, snapshotId);

  const rows = await getRecords();
  assert.equal(rows.length, 3);
  const byId = Object.fromEntries(rows.map((r) => [r.source_user_id, r]));
  assert.equal(byId['11111111-1111-1111-1111-111111111111'].lifecycle_status, 'active');
  assert.equal(byId['22222222-2222-2222-2222-222222222222'].lifecycle_status, 'inactive');
  assert.equal(byId['33333333-3333-3333-3333-333333333333'].lifecycle_status, 'deleted');

  // active export record is provisioned; inactive/deleted are not; no sessions created
  const after = await countsTables();
  assert.equal(after.connect_principals, before.connect_principals + 1);
  assert.equal(after.external_identities, before.external_identities + 1);
  assert.equal(after.workspace_memberships, before.workspace_memberships + 1);
  assert.equal(after.auth_sessions, before.auth_sessions);
});

test('duplicate export is idempotent', async () => {
  const exporter = require('../src/services/crmDirectoryExport');
  await exporter.runCrmExport('first');
  const rows1 = await getRecords();
  await exporter.runCrmExport('second');
  const rows2 = await getRecords();
  assert.equal(rows2.length, rows1.length);
  // unchanged count grows, no new rows
  const [[r]] = await h.pool.query('SELECT COUNT(*) AS n FROM crm_directory_records');
  assert.equal(Number(r.n), 3);
});

test('failed page aborts export and does not mark complete', async () => {
  // make fake CRM fail on page index 1
  const origHandler = fakeCrm.listeners('request')[0];
  // replace server handler by closing and reopening with failing handler
  fakeCrm.close();
  await new Promise((r) => setTimeout(r, 50));
  snapshotId = crypto.randomUUID();
  const records = makeRecords();
  await startFakeCrm((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const page = Number(url.searchParams.get('page') || '0');
    const size = Number(url.searchParams.get('size') || '2');
    if (page === 1) {
      res.statusCode = 500;
      res.end('boom');
      return;
    }
    const start = page * size;
    const pageRecords = records.slice(start, start + size);
    const hasMore = start + size < records.length;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      success: true,
      data: { records: pageRecords, snapshotId, snapshotComplete: !hasMore, hasMore, tenantId: pageState.tenantId },
    }));
  });

  await h.truncateAll();
  const ws = await h.makeWorkspace(`CRM export WS ${crypto.randomUUID()}`);
  await h.workspaces.registerCrmSourceTenant({ sourceTenantId: pageState.tenantId });
  await h.workspaces.linkCrmSourceTenant({ workspaceId: ws.id, sourceTenantId: pageState.tenantId });

  const exporter = require('../src/services/crmDirectoryExport');
  const res = await exporter.runCrmExport('fail');
  assert.equal(res.status, 'failed');
  // only first page's 2 records landed
  const rows = await getRecords();
  assert.equal(rows.length, 2);
});

test('cross-tenant snapshot change aborts export', async () => {
  fakeCrm.close();
  await new Promise((r) => setTimeout(r, 50));
  snapshotId = crypto.randomUUID();
  const records = makeRecords();
  const otherTenant = crypto.randomUUID();
  await startFakeCrm((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const page = Number(url.searchParams.get('page') || '0');
    const size = Number(url.searchParams.get('size') || '2');
    const start = page * size;
    const pageRecords = records.slice(start, start + size);
    const hasMore = start + size < records.length;
    // page 1 reports a different tenantId
    const tenantForPage = page === 1 ? otherTenant : pageState.tenantId;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      success: true,
      data: { records: pageRecords, snapshotId, snapshotComplete: !hasMore, hasMore, tenantId: tenantForPage },
    }));
  });

  await h.truncateAll();
  const ws = await h.makeWorkspace(`CRM export WS ${crypto.randomUUID()}`);
  await h.workspaces.registerCrmSourceTenant({ sourceTenantId: pageState.tenantId });
  await h.workspaces.linkCrmSourceTenant({ workspaceId: ws.id, sourceTenantId: pageState.tenantId });

  const exporter = require('../src/services/crmDirectoryExport');
  const res = await exporter.runCrmExport('cross');
  assert.equal(res.status, 'failed');
});
