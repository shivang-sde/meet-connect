// ─────────────────────────────────────────────────────────────
// src/services/crmDirectoryExport.js — CRM directory export retrieval for Connect.
//
// Producer side: pulls pages from the CRM directory export endpoint and
// forwards them to Connect's own CRM directory snapshot receiver
// (POST /api/integration/crm/directory/snapshot) carrying X-Connect-Secret.
//
// Contract enforced here:
//   - snapshotId comes from the CRM response and is echoed on every page.
//   - Connect never generates a replacement snapshotId.
//   - The CRM tenant is bound to the dedicated X-CRM-Directory-Key.
//   - sourceTenantId is taken from the CRM response and must be stable.
//   - complete is true ONLY when the CRM marks the final page.
//   - A failed page aborts the run; no silent skips, no false completion.
//   - Duplicate delivery is safe via the receiver's batch idempotency.
// ─────────────────────────────────────────────────────────────

const syncState = require('./directorySyncState');

let exportJobEnabled = false;
let timer = null;

// One in-flight export operation at a time. CRM export is a single-tenant
// operation per Connect instance, so concurrent callers share the same run
// instead of fetching and reconciling overlapping snapshots.
let inFlightExport = null;

function env(name, fallback) {
  const v = process.env[name];
  return v === undefined || v === null || v === '' ? fallback : v;
}

function isExportJobEnabled() {
  return process.env.JOBS === 'on' && process.env.JOBS_CRM_EXPORT === 'on';
}

function initCrmExportJob() {
  exportJobEnabled = isExportJobEnabled();
  if (!exportJobEnabled) {
    console.log('CRM directory export job: disabled (JOBS config)');
    return;
  }
  syncCrmExport('start').catch(() => {});
  timer = setInterval(() => syncCrmExport('timer').catch(() => {}), 60 * 60 * 1000);
  timer.unref?.();
  console.log('CRM directory export job: enabled, running hourly');
}

function config() {
  return {
    crmBaseUrl: env('CRM_BASE_URL', 'http://localhost:8080').replace(/\/$/, ''),
    apiKey: env('CRM_DIRECTORY_EXPORT_KEY', ''),
    pageSize: Math.min(Math.max(Number(env('CRM_DIRECTORY_PAGE_SIZE', '100')) || 100, 1), 500),
    connectBaseUrl: env('CONNECT_BASE_URL', `http://127.0.0.1:${process.env.PORT || 3200}`).replace(/\/$/, ''),
    connectSecret: env('CONNECT_SHARED_SECRET', ''),
  };
}

function mapRecord(r) {
  const deleted = r.deleted === true || r.deleted === 'true';
  const active = r.isActive === true || r.isActive === 'true';
  const status = deleted ? 'deleted' : active ? 'active' : 'inactive';
  const sourceUserId = String(r.userId !== undefined ? r.userId : r.sourceUserId !== undefined ? r.sourceUserId : r.source_user_id);
  const sourceUpdatedAt = r.sourceUpdatedAt !== undefined ? r.sourceUpdatedAt
    : r.source_updated_at !== undefined ? r.source_updated_at : r.snapshotSnapshotAt;
  const email = r.email !== undefined ? r.email : null;
  const displayName = r.displayName !== undefined ? r.displayName
    : r.display_name !== undefined ? r.display_name : null;
  const roleName = r.roleName !== undefined ? r.roleName
    : r.role !== undefined ? r.role : (r.systemRole !== undefined ? r.systemRole : null);
  return { sourceUserId, status, sourceUpdatedAt, email, displayName, roleName };
}

async function fetchPage(cfg, snapshotId, page) {
  const url = new URL(`${cfg.crmBaseUrl}/api/v1/integrations/commercial/directory/export`);
  url.searchParams.set('scope', 'directory-read');
  url.searchParams.set('page', String(page));
  url.searchParams.set('size', String(cfg.pageSize));
  if (snapshotId) url.searchParams.set('snapshotId', snapshotId);

  const res = await fetch(url.toString(), {
    method: 'POST',
    headers: {
      'X-CRM-Directory-Key': cfg.apiKey,
      'Content-Type': 'application/json',
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`CRM export page ${page} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  const body = await res.json();
  if (!body || body.success !== true || !body.data) {
    throw new Error(`CRM export page ${page} returned an invalid envelope`);
  }
  return body.data;
}

async function deliverBatch(cfg, payload) {
  const res = await fetch(`${cfg.connectBaseUrl}/api/integration/crm/directory/snapshot`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Connect-Secret': cfg.connectSecret,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Connect receiver rejected batch: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function syncCrmExport(reason, options = {}) {
  const force = !!(options && options.force);
  if (!exportJobEnabled && !force) {
    return null;
  }

  // Share one in-flight operation among concurrent callers.
  if (inFlightExport) {
    return inFlightExport;
  }

  const run = (async () => {
  const cfg = config();

  const result = { reason, status: 'failed', snapshotId: null, records: 0, pages: 0, tenantId: null, error: null };

  if (!cfg.apiKey) {
    result.error = 'CRM_DIRECTORY_EXPORT_KEY not set';
    console.warn('CRM export job: CRM_DIRECTORY_EXPORT_KEY not set — skipping');
    return result;
  }
  if (!cfg.connectSecret) {
    result.error = 'CONNECT_SHARED_SECRET not set';
    console.warn('CRM export job: CONNECT_SHARED_SECRET not set — skipping');
    return result;
  }

  let snapshotId = null;
  let tenantId = null;
  let page = 0;
  let totalRecords = 0;

  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const data = await fetchPage(cfg, snapshotId, page);

      if (page === 0) {
        snapshotId = data.snapshotId;
        tenantId = data.tenantId;
        if (!snapshotId) throw new Error('CRM did not return a snapshotId');
        if (!tenantId) throw new Error('CRM did not return a tenantId');
      } else {
        if (data.snapshotId !== snapshotId) {
          throw new Error(`snapshotId changed between pages: ${data.snapshotId} !== ${snapshotId}`);
        }
        if (data.tenantId !== tenantId) {
          throw new Error(`tenantId changed between pages: ${data.tenantId} !== ${tenantId}`);
        }
      }

      const records = (Array.isArray(data.records) ? data.records : []).map(mapRecord);
      const hasMore = data.hasMore === true;
      const snapshotComplete = data.snapshotComplete === true && !hasMore;

      // Always deliver a batch (including empty final page) so the receiver
      // can run its complete-snapshot reconciliation exactly once.
      const batchId = `${snapshotId}:p${page}`;
      const syncId = snapshotId;
      const payload = {
        sourceTenantId: tenantId,
        syncId,
        batchId,
        records,
        complete: snapshotComplete,
        hasMore,
        tenantStatus: null,
        sourceSystem: 'CRM',
      };

      await deliverBatch(cfg, payload);

      totalRecords += records.length;
      page++;
      result.pages = page;

      if (!hasMore) {
        result.status = 'completed';
        break;
      }
      if (page > 10000) throw new Error('too many pages');
    }

    result.snapshotId = snapshotId;
    result.records = totalRecords;
    result.tenantId = tenantId;
    console.log(`CRM export job: completed snapshot=${snapshotId} pages=${page} records=${totalRecords}`);
    return result;
  } catch (e) {
    result.status = 'failed';
    result.error = e.message;
    result.snapshotId = snapshotId;
    result.records = totalRecords;
    result.tenantId = tenantId;
    console.error('CRM export job error:', e.message);
    if (tenantId) {
      try {
        const internalId = await syncState.tenantRowId('CRM', tenantId);
        if (internalId) await syncState.markFailed(internalId, result.error);
      } catch { /* status update is best effort; the pending request stays */ }
    }
    return result;
  }
  })();

  inFlightExport = run;
  run.finally(() => { if (inFlightExport === run) inFlightExport = null; });
  return run;
}

// Manual trigger that bypasses the enabled flag (still requires config).
async function runCrmExport(reason = 'manual', options = {}) {
  return syncCrmExport(reason, { ...options, force: true });
}

module.exports = { initCrmExportJob, syncCrmExport, runCrmExport, isExportJobEnabled };
