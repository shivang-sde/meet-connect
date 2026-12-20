# Sellspark Connect — Phase 2D.1 Targeted Remediation Report

Date: 2026-12-20
Scope: Sellspark-connect only. No production operations, commits, pushes, deployments or migrations. Existing uncommitted changes and `.verify/phase2d/` evidence preserved. New evidence under `.verify/phase2d1/`.

## 1. Fixes applied

### Fix 1 — CRM export concurrency
File: `server/src/services/crmDirectoryExport.js`
- Added module-level `inFlightExport` promise. Concurrent `syncCrmExport` calls share one run instead of fetching overlapping snapshots.
- `syncCrmExport(reason, options)` accepts `force` (options.force). It returns `null` when the job is disabled unless `force` is true.
- `runCrmExport(reason, options)` now calls `syncCrmExport(reason, { ...options, force: true })`. It no longer mutates the global `exportJobEnabled` flag.
- Cleanup on success/failure via `run.finally(() => { if (inFlightExport === run) inFlightExport = null; })`.
- Tenants are not serialized by a global lock; only one CRM export run per Connect instance is in flight at a time.

### Fix 2 — Prevent new unverified cross-source links
Files: `server/src/services/companyMappingService.js`, `server/src/services/workspaceService.js`
- Added `companyMappingService.hasVerifiedCrossSource(workspaceId, hrmsSourceTenantId, crmSourceTenantId)` returning true only when an active, verified mapping exists for that workspace and both tenants.
- `workspaceService.linkSource` now checks, before linking a source of a different system than one already linked to the workspace, that a verified active company mapping covers both tenants. If not, it throws `AppError` 409 `company_mapping_not_verified`.
- `workspaceService.linkCrmSourceTenant` applies the same guard when the workspace already has an HRMS source.
- Single-source links, same-system links, and existing legacy links are preserved. Pending, suspended and revoked mappings block new links because `hasVerifiedCrossSource` requires `verification_status = 'verified'` and `status = 'active'`.
- No auto-link or silent verified mapping is created. Audit records are unchanged.

### Fix 3 — Workspace-scoped unread counts
File: `server/src/controllers/chatController.js`
- `unread` performs a server-side `activeMemberOf(me, workspaceId)` check and throws `WORKSPACE_ACCESS_DENIED` (403) on failure.
- Unread message count query filters `cc.workspace_id = ?`.
- Live meeting count query filters `m.workspace_id = ?`.
- Notification count query already filtered by `workspace_id = ?`; retained.
- Response shape is unchanged.

## 2. Syntax checks
Command: `node --check` on modified files
- `server/src/services/crmDirectoryExport.js` — OK
- `server/src/services/workspaceService.js` — OK
- `server/src/services/companyMappingService.js` — OK
- `server/src/controllers/chatController.js` — OK

## 3. Concurrency probe
Command: `node .verify/phase2d1/probe-crm-export-concurrency.js`
Result: exit code 0
- `overlap_export_fetches=1`
- `first_result=completed second_result=completed same_run=true`
- `post_race_syncCrmExport=null`
- `delivered_batches=1`
- `NO_LEAK: exportJobEnabled returned to false`
- `force_run_status=completed`

## 4. Focused tests
Environment: TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=3310 TEST_DB_USER=root TEST_DB_PASSWORD=root

- `test/workspaces.test.js` + `test/service-credentials.test.js`: 41 pass, 0 fail.
- `test/shared-workspace-integration.test.js` + `test/provisioning.test.js`: 16 pass, 0 fail.
- `test/phase2c-mapping-sync.test.js` + `test/phase2c-isolation.test.js` + `test/crm-directory-export.test.js`: 14 pass, 0 fail.
- `test/permissions.test.js` + `test/remote-desk.test.js` + `test/sessions.test.js` + `test/socket-isolation.test.js`: 62 pass, 0 fail.
- `test/migration.test.js` + `test/migration-populated.test.js`: 23 pass, 0 fail (MIG_DB_NAME=allatone_connect_mig_test).

Total focused: 156 pass, 0 fail.

## 5. Test updates to new contract
- `test/workspaces.test.js`: cross-source workspace now requires a verified mapping before the second source is linked; updated "both" and "second source linked later" cases.
- `test/service-credentials.test.js`: HRMS and CRM tenants are now linked in separate workspaces to avoid an unverified cross-source link.
- `test/shared-workspace-integration.test.js`: CRM tenant is registered and linked through the verified mapping flow.
- `test/provisioning.test.js`: later cross-source link now establishes a verified mapping first.

## 6. Limits
- The full all-files suite was not run as one pass in this session.
- No browser or end-to-end media validation was performed for this remediation.
- No production operation, deployment, migration or commit was performed.