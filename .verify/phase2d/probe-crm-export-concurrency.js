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

  exportGates.shift()();
  await first;

  exportGates.shift()();
  await second;

  const after = exportSvc.syncCrmExport('after');
  if (exportGates.length) exportGates.shift()();
  const result = await after;

  console.log(`post_race_syncCrmExport=${result ? result.status : 'null'}`);
  console.log(`delivered_batches=${deliveries.length}`);
  console.log(`fetch_calls=${fetchCalls}`);
  if (result) {
    console.log('LEAKED_STATE: exportJobEnabled remained true after the race');
    process.exitCode = 2;
  } else {
    console.log('NO_LEAK: exportJobEnabled returned to false');
  }
})().catch((e) => {
  console.error('probe failed:', e);
  process.exitCode = 1;
});
