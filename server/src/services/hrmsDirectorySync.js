// ─────────────────────────────────────────────────────────────
// src/services/hrmsDirectorySync.js  —  HRMS directory → shared workspace
// ─────────────────────────────────────────────────────────────
// Pulls the authoritative HRMS directory snapshot with the dedicated
// X-HRMS-Directory-Key credential (never exposed to the browser) and feeds it
// to hrmsDirectoryReconcile. Pages are collected first; reconciliation with
// complete=true,hasMore=false runs only after the whole snapshot was read.
// An incomplete or failed read never triggers bulk deactivation.
// ─────────────────────────────────────────────────────────────

const { pool } = require('../config/db');
const hrms = require('./hrms');
const reconcile = require('./hrmsDirectoryReconcile');
const companyMappings = require('./companyMappingService');
const syncState = require('./directorySyncState');

const EVERY_MS = 5 * 60 * 1000;
const MAX_PAGES = 1000;
const inFlight = new Map();
let timer = null;

function mapRecord(record) {
  return {
    sourceUserId: record.sourceUserId ?? record.source_user_id,
    workEmail: record.workEmail ?? record.work_email,
    displayName: record.displayName ?? record.display_name,
    status: record.status,
    systemRole: record.systemRole ?? record.system_role ?? record.role,
  };
}

async function syncTenant(externalTenantId) {
  const tenant = String(externalTenantId || '').trim();
  if (!tenant) return { skipped: 'missing_tenant' };

  const [[tenantRow]] = await pool.query(
    "SELECT id FROM source_tenants WHERE source_system = 'HRMS' AND source_tenant_id = ?", [tenant]);
  if (!tenantRow) return { skipped: 'unknown_tenant' };
  // A verified active mapping is authoritative. A pending/revoked mapping
  // throws here and is recorded as a failed attempt; it never falls back to an
  // old link or creates another workspace.
  const workspaceId = await companyMappings.resolveSyncWorkspace(tenantRow.id);
  if (!workspaceId) return { skipped: 'no_workspace' };

  const all = [];
  let cursor = null;
  let pages = 0;
  let finalHasMore = null;

  while (pages < MAX_PAGES) {
    const page = await hrms.fetchDirectorySnapshot({ cursor, batchSize: 100 });
    const sourceTenantId = page?.sourceTenantId ?? page?.source_tenant_id;
    if (sourceTenantId !== undefined && String(sourceTenantId) !== tenant) {
      throw new Error('HRMS snapshot returned a different source tenant');
    }
    const records = Array.isArray(page?.records) ? page.records : [];
    all.push(...records.map(mapRecord));
    pages += 1;
    finalHasMore = page?.hasMore === true;
    if (!finalHasMore) break;
    const next = page?.cursor ?? page?.nextCursor ?? null;
    if (!next && next !== 0 && next !== '') {
      // hasMore=true without a continuation cursor means the snapshot is incomplete.
      throw new Error('HRMS snapshot page has more records but no cursor');
    }
    if (next === cursor) throw new Error('HRMS snapshot cursor did not advance');
    cursor = next;
  }

  if (finalHasMore !== false) {
    throw new Error('HRMS snapshot did not reach its final page');
  }

  const result = await reconcile.reconcileSnapshot({
    sourceTenantId: tenant,
    records: all,
    complete: true,
    hasMore: false,
  });
  return { ...result, pages };
}

// One run per tenant at a time; callers share the running promise. Status is
// stored durably per source tenant so an admin can see a failure and retry it.
function triggerForTenant(externalTenantId) {
  const tenant = String(externalTenantId || '').trim();
  if (!tenant) return Promise.resolve({ skipped: 'missing_tenant' });
  if (inFlight.has(tenant)) return inFlight.get(tenant);
  const run = (async () => {
    const tenantId = await syncState.tenantRowId('HRMS', tenant);
    if (!tenantId) return { skipped: 'unknown_tenant' };
    await syncState.markRunning(tenantId).catch(() => {});
    try {
      const result = await syncTenant(tenant);
      if (result?.skipped) {
        await syncState.markFailed(tenantId, `Synchronization skipped: ${result.skipped}`).catch(() => {});
        return result;
      }
      await syncState.markSucceeded(tenantId).catch(() => {});
      return result;
    } catch (e) {
      await syncState.markFailed(tenantId, e).catch(() => {});
      console.warn(`hrms directory sync (${tenant}):`, e.message);
      return { error: e.message };
    }
  })().finally(() => { inFlight.delete(tenant); });
  inFlight.set(tenant, run);
  return run;
}

async function syncAll() {
  const [rows] = await pool.query(
    `SELECT t.source_tenant_id AS external_tenant_id
       FROM source_tenants t JOIN workspace_source_links l ON l.source_tenant_id = t.id
      WHERE t.source_system = 'HRMS' AND t.status = 'active'`);
  let processed = 0;
  for (const row of rows) {
    const result = await triggerForTenant(row.external_tenant_id);
    if (!result?.error && !result?.skipped) processed += 1;
  }
  return { tenants: rows.length, processed };
}

function initHrmsDirectorySync() {
  if (timer) return;
  if (!process.env.HRMS_DIRECTORY_KEY && !process.env.HRMS_DIRECTORY_SERVICE_KEY
      && !process.env.HRMS_DIRECTORY_READ_KEY) {
    console.log('HRMS directory provisioning job: HRMS_DIRECTORY_KEY not set — disabled');
    return;
  }
  // Pick up any pending/failed request from before a restart now, then keep
  // the existing five-minute reconciliation schedule.
  syncAll().catch((e) => console.warn('hrms directory sync:', e.message));
  timer = setInterval(() => syncAll().catch((e) => console.warn('hrms directory sync:', e.message)), EVERY_MS);
  timer.unref?.();
  console.log('HRMS directory provisioning job: enabled, running every 5 minutes');
}

module.exports = { syncTenant, triggerForTenant, syncAll, initHrmsDirectorySync, mapRecord };
