'use strict';

process.env.NODE_ENV = 'test';
process.env.CRM_BASE_URL = 'http://crm.test';
process.env.CRM_DIRECTORY_EXPORT_KEY = 'phase2d-key';
process.env.CONNECT_BASE_URL = 'http://connect.test';
process.env.CONNECT_SHARED_SECRET = 'phase2d-secret';
process.env.JOBS = 'off';
process.env.JOBS_CRM_EXPORT = 'off';

const syncStatePath = require.resolve('../../server/src/services/directorySyncState');
require.cache[syncStatePath] = {
  id: syncStatePath,
  filename: syncStatePath,
  loaded: true,
  exports: {
    tenantRowId: async () => null,
    markFailed: async () => {},
    markSucceeded: async () => {},
    notePageProgress: async () => {},
    markRunning: async () => {},
  },
};

const exportSvc = require('../../server/src/services/crmDirectoryExport');

const exportGates = [];
let exportSeq = 0;
const deliveries = [];
let fetchCalls = 0;

global.fetch = async (url, init) => {
  fetchCalls += 1;
  const u = new URL(String(url));
  if (u.pathname.includes('/directory/export')) {
    await new Promise((resolve) => exportGates.push(resolve));
    exportSeq += 1;
    const snapshotId = `snap-${exportSeq}`;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          snapshotId,
          tenantId: 'tenant-a',
          records: [{ userId: 'u1', isActive: true }],
          hasMore: false,
          snapshotComplete: true,
        },
      }),
      text: async () => '',
    };
  }
  if (u.pathname.includes('/directory/snapshot')) {
    deliveries.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ success: true }), text: async () => '' };
  }
  throw new Error(`unexpected URL: ${url}`);
};

(async () => {
  const first = exportSvc.runCrmExport('first');
  const second = exportSvc.runCrmExport('second');

  console.log(`overlap_export_fetches=${exportGates.length}`);

  if (exportGates.length !== 1) {
    console.log('UNEXPECTED: expected a single in-flight export fetch');
    process.exitCode = 1;
    return;
  }

  exportGates.shift()();
  const r1 = await first;
  const r2 = await second;
  console.log(`first_result=${r1.status} second_result=${r2.status} same_run=${r1 === r2}`);

  const after = await exportSvc.syncCrmExport('after');
  console.log(`post_race_syncCrmExport=${after ? after.status : 'null'}`);
  console.log(`delivered_batches=${deliveries.length}`);
  console.log(`fetch_calls=${fetchCalls}`);

  if (after !== null) {
    console.log('LEAKED_STATE: exportJobEnabled remained true after the race');
    process.exitCode = 2;
  } else {
    console.log('NO_LEAK: exportJobEnabled returned to false');
  }

  // force option sanity check
  const forcedGate = [];
  const origFetch = global.fetch;
  global.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname.includes('/directory/export')) {
      await new Promise((resolve) => forcedGate.push(resolve));
      return {
        ok: true, status: 200,
        json: async () => ({ success: true, data: { snapshotId: 'snap-forced', tenantId: 'tenant-a', records: [], hasMore: false, snapshotComplete: true } }),
        text: async () => '',
      };
    }
    if (u.pathname.includes('/directory/snapshot')) return { ok: true, status: 200, json: async () => ({ success: true }), text: async () => '' };
    return origFetch(url, init);
  };
  const forced = exportSvc.syncCrmExport('forced', { force: true });
  forcedGate.shift()();
  const fr = await forced;
  console.log(`force_run_status=${fr ? fr.status : 'null'}`);
  if (!fr || fr.status !== 'completed') {
    console.log('FORCE_FAILED');
    process.exitCode = 1;
  }
})().catch((e) => {
  console.error('probe failed:', e);
  process.exitCode = 1;
});