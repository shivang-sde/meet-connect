# Sellspark Connect — Phase 2D Production Readiness Report

Date: 2026-12-20
Scope: inspection, validation and deployment planning only. No production operation was performed. No application behavior was changed for this report.

## 1. Readiness verdict

**READY WITH CONDITIONS**

The shared-workspace, company-mapping and directory-sync code is present. The targeted automated and browser tests from Phase 2C pass. The remaining items below are conditions for a controlled production rollout.

Blockers that must be cleared before production traffic:

1. Correct or explicitly accept the CRM directory export concurrency defect in section 4.3.
2. Complete the exact migration 013 pre-deployment schema verification in section 2.3.
3. Complete the production connectivity checklist in section 6.
4. Keep `RECORDINGS_ENABLED=false`.
5. Confirm operator access to the API-only company-mapping administration routes in section 9.

## 2. Migration 013 compatibility findings

### 2.1 What was inspected

- `server/sql/migrations/013_company_mappings.sql`
- `server/scripts/migrate.js`
- `deploy/README.md` sections 6, 9, 10 and 11
- Existing migration files 001 through 012
- `server/test/migration.test.js` and `server/test/migration-populated.test.js`

### 2.2 Findings

- Migration 013 is additive. It creates `company_mappings` and `directory_sync_state` with `CREATE TABLE IF NOT EXISTS`.
- It depends on existing `connect_workspaces` and `source_tenants` tables from migration 001. Both must exist with the expected primary keys before 013 runs.
- Foreign keys are appropriate for the intended model:
  - `company_mappings.workspace_id -> connect_workspaces.id ON DELETE SET NULL`
  - `company_mappings.hrms_source_tenant_id -> source_tenants.id ON DELETE RESTRICT`
  - `company_mappings.crm_source_tenant_id -> source_tenants.id ON DELETE RESTRICT`
  - `directory_sync_state.source_tenant_id -> source_tenants.id ON DELETE CASCADE`
- Uniqueness is enforced for workspace, HRMS source tenant and CRM source tenant. All three allow `NULL`, so application code must continue to enforce "at least one source tenant" and "one mapping per workspace".
- `directory_sync_state` has one row per source tenant through its primary key.
- The migration runner is not transactional. If one statement in a file fails, earlier statements remain applied and the file name is not recorded. Migration 013 has two independent `CREATE TABLE` statements, so partial failure is possible but detectable.
- Re-running migration 013 after a partial failure is safe because both statements use `IF NOT EXISTS`. Re-running is not safe as a repair strategy if a table already exists with the wrong shape, because `CREATE TABLE IF NOT EXISTS` does not alter an existing table.
- `scripts/migrate.js --run` always runs `sql/schema.sql` first. That file is idempotent, but the runner then applies every pending migration in sorted order. If production is missing an earlier migration, `--run` will apply all of them, including migrations that are not idempotent.
- The production database engine is `mysql:8.0` per `docker-compose.yml` and `deploy/README.md`. The migration uses MySQL 8-compatible syntax, including `utf8mb4_unicode_ci`, `enum`, `ON UPDATE CURRENT_TIMESTAMP` and `int unsigned`.

### 2.3 Exact pre-deployment schema verification query set

Run these as read-only queries against the production database before any migration. They only read metadata.

```sql
SELECT DATABASE() AS database_name, VERSION() AS mysql_version;

SELECT name, applied_at
FROM schema_migrations
ORDER BY name;

SELECT COUNT(*) AS migration_013_recorded
FROM schema_migrations
WHERE name = '013_company_mappings.sql';

SELECT table_name, table_type, engine, table_collation
FROM information_schema.tables
WHERE table_schema = DATABASE()
  AND table_name IN (
    'connect_workspaces',
    'source_tenants',
    'workspace_source_links',
    'company_mappings',
    'directory_sync_state'
  )
ORDER BY table_name;

SELECT table_name, column_name, ordinal_position, data_type,
       character_maximum_length, numeric_precision, is_nullable,
       column_default, extra, collation_name
FROM information_schema.columns
WHERE table_schema = DATABASE()
  AND table_name IN (
    'connect_workspaces',
    'source_tenants',
    'workspace_source_links',
    'company_mappings',
    'directory_sync_state'
  )
ORDER BY table_name, ordinal_position;

SELECT table_name, constraint_name, constraint_type
FROM information_schema.table_constraints
WHERE table_schema = DATABASE()
  AND table_name IN (
    'connect_workspaces',
    'source_tenants',
    'workspace_source_links',
    'company_mappings',
    'directory_sync_state'
  )
ORDER BY table_name, constraint_type, constraint_name;

SELECT table_name, index_name, non_unique, index_type, seq_in_index, column_name
FROM information_schema.statistics
WHERE table_schema = DATABASE()
  AND table_name IN (
    'connect_workspaces',
    'source_tenants',
    'workspace_source_links',
    'company_mappings',
    'directory_sync_state'
  )
ORDER BY table_name, index_name, seq_in_index;

SELECT kcu.constraint_name,
       kcu.table_name,
       kcu.column_name,
       kcu.referenced_table_name,
       kcu.referenced_column_name,
       rc.delete_rule,
       rc.update_rule
FROM information_schema.key_column_usage kcu
LEFT JOIN information_schema.referential_constraints rc
  ON rc.constraint_schema = kcu.table_schema
 AND rc.constraint_name = kcu.constraint_name
WHERE kcu.table_schema = DATABASE()
  AND kcu.table_name IN ('company_mappings', 'directory_sync_state')
  AND kcu.referenced_table_name IS NOT NULL
ORDER BY kcu.table_name, kcu.constraint_name, kcu.ordinal_position;
```

Stop conditions:

- `connect_workspaces` or `source_tenants` is missing.
- `company_mappings` or `directory_sync_state` already exists with columns, keys or foreign keys that differ from `server/sql/migrations/013_company_mappings.sql`.
- Any earlier migration is missing from `schema_migrations`.
- MySQL version is not 8.0 or compatible with the existing stack.

Partial-failure detection after a failed migration:

```sql
SELECT name FROM schema_migrations WHERE name = '013_company_mappings.sql';
SHOW TABLES LIKE 'company_mappings';
SHOW TABLES LIKE 'directory_sync_state';
```

If the migration row is absent and both tables are absent, rerunning migration 013 is safe. If one or both tables exist but differ from the SQL file, do not rerun blindly; repair or restore from backup.

## 3. Existing tenant and workspace compatibility

### 3.1 Paths traced

- Initial workspace creation: `workspaceService.provision`
- Company mapping creation and verification: `companyMappingService.create`, `.verify`, `.revoke`, `.correct`
- Source tenant linking and unlinking: `workspaceService.linkSource`, `.unlinkSource`, `.linkCrmSourceTenant`, `.unlinkCrmSourceTenant`, `.registerCrmSourceTenant`
- HRMS handoff workspace resolution: `connectHandoffController.exchangeHandoff` -> `workspaceService.ensureHandoffWorkspace`
- CRM handoff workspace resolution: `connectHandoffController.exchangeCrmHandoff` -> `workspaceService.ensureHandoffWorkspace`
- Directory synchronization: `hrmsDirectorySync.syncTenant`, `hrmsDirectoryReconcile.reconcileSnapshot`, CRM snapshot receiver, `crmDirectoryExport.syncCrmExport`

### 3.2 Findings

- Initial HRMS bootstrap creates a mapping with only `hrms_source_tenant_id` set. It does not create or assume a CRM relationship.
- Initial CRM bootstrap creates a mapping with only `crm_source_tenant_id` set. It does not create or assume an HRMS relationship.
- No company merge uses email, name or domain. Workspace resolution is keyed on `(source_system, source_tenant_id, sub)`. Principal creation may use email as an address, but it does not merge companies or workspaces.
- A verified and active mapping is authoritative. A pending, suspended or revoked mapping blocks handoff with `company_mapping_not_verified`. It does not fall through to legacy workspace creation.
- A legacy source link without a mapping still works for existing tenants. This is the intended compatibility boundary for tenants created before explicit company mapping.
- Cross-source access requires a verified company mapping when the mapping exists. A source tenant with a non-verified mapping cannot reach another source tenant's workspace.
- Platform administrators can still create or link raw source tenants through legacy routes and can provision a workspace with both HRMS and CRM sources. Those paths do not create a `company_mappings` row. This is an operator-controlled compatibility path, not an email or name match, but it can create cross-source access without a verified company mapping. See section 5.3.

### 3.3 Read-only inventory procedure

Use these queries to inventory existing tenants and workspaces without exposing personal data. They return identifiers, statuses, counts and timestamps only.

```sql
SELECT t.id,
       t.source_system,
       t.source_tenant_id,
       t.status,
       t.created_at,
       t.updated_at,
       COUNT(DISTINCT l.workspace_id) AS linked_workspace_count,
       (SELECT l2.workspace_id
          FROM workspace_source_links l2
         WHERE l2.source_tenant_id = t.id
         LIMIT 1) AS workspace_id
FROM source_tenants t
LEFT JOIN workspace_source_links l ON l.source_tenant_id = t.id
GROUP BY t.id, t.source_system, t.source_tenant_id, t.status, t.created_at, t.updated_at
ORDER BY t.source_system, t.created_at;

SELECT w.id,
       w.status,
       w.is_legacy,
       w.created_at,
       w.updated_at,
       COUNT(DISTINCT l.source_tenant_id) AS source_link_count,
       COUNT(DISTINCT m.principal_id) AS active_member_count,
       COUNT(DISTINCT cm.id) AS mapping_count
FROM connect_workspaces w
LEFT JOIN workspace_source_links l ON l.workspace_id = w.id
LEFT JOIN workspace_memberships m ON m.workspace_id = w.id AND m.status = 'active'
LEFT JOIN company_mappings cm ON cm.workspace_id = w.id
GROUP BY w.id, w.status, w.is_legacy, w.created_at, w.updated_at
ORDER BY w.created_at;

SELECT id,
       workspace_id,
       hrms_source_tenant_id,
       crm_source_tenant_id,
       verification_status,
       verification_method,
       verified_at,
       verified_by,
       status,
       created_by,
       created_at,
       updated_at
FROM company_mappings
ORDER BY created_at;

SELECT workspace_id,
       source_tenant_id,
       linked_by,
       linked_at
FROM workspace_source_links
ORDER BY linked_at;
```

Do not include `connect_principals.email`, `display_name`, `users`, chat content, meeting content or notification content in the inventory.

## 4. Directory sync reliability

### 4.1 Findings

- Sync state is stored independently per source tenant in `directory_sync_state`. The primary key is `source_tenant_id`.
- Failed and interrupted syncs remain visible through `status`, `last_attempt_at`, `last_attempt_outcome`, `last_error`, `last_sync_id` and `retry_count`.
- Mapping verification writes pending sync requests for both HRMS and CRM source tenants in the same transaction.
- Retry through `POST /api/admin/company-mappings/:id/sync` is platform-admin only and only works for verified, active mappings.
- HRMS sync has an in-process `inFlight` promise per external tenant. Duplicate concurrent calls for the same tenant share one run.
- CRM and HRMS reconciliation only deactivates users or flags missing records from a complete snapshot. Partial snapshots do not deactivate users.
- Reconciliation is scoped by `source_tenant_id`. One source tenant cannot deactivate another source tenant's users.
- Mapping revocation or suspension calls `markBlocked` or `markBlockedForTenants`, which sets status to `blocked` and clears `requested_at`.
- Failed syncs can be retried through the API. No manual user-record edit is required.

### 4.2 Monitoring gaps

- There is no central dashboard in this repository for sync state. Operators must use `GET /api/admin/company-mappings/:id/sync-status` or query `directory_sync_state`.
- There is no alert when a tenant remains `failed` or `blocked`.
- There is no lock or overlap guard around CRM export runs. See 4.3.
- There is no automatic cleanup of old `crm_directory_sync_batches` rows.
- `markFailed` increments `retry_count`, but no maximum retry or backoff policy is defined in the reviewed code.

### 4.3 Genuine defect found: CRM directory export concurrency

Severity: High
Affected code path: `server/src/services/crmDirectoryExport.js`, functions `syncCrmExport` and `runCrmExport`; callers include `companyMappingService.verify`, `companyMappingService.retrySync` and `initCrmExportJob`.
Reproduction evidence: `.verify/phase2d/probe-crm-export-concurrency.js` produced `overlap_export_fetches=2`, `post_race_syncCrmExport=completed` and `LEAKED_STATE: exportJobEnabled remained true after the race`. Exit code 2.

Description:
- `syncCrmExport` has no in-flight lock. Two concurrent exports can run at the same time.
- `runCrmExport` toggles the module-level `exportJobEnabled` flag with `wasEnabled = exportJobEnabled`, sets it to `true`, and restores `wasEnabled` in `finally`. Concurrent calls can restore the flag to the wrong value.
- Concurrent exports can deliver two different CRM snapshots for the same source tenant. The receiver treats each snapshot as a separate batch, so both can run reconciliation and both can flag missing records.
- This can cause duplicate or conflicting directory updates and an incorrect enabled flag after the race.

Smallest safe correction, pending authorization:
- Add one shared in-flight promise for `syncCrmExport` so all callers share one run.
- Remove the global `exportJobEnabled` mutation from `runCrmExport`; pass a `force` option to `syncCrmExport` instead.
- Keep the existing batch idempotency and complete-snapshot guards.

## 5. Authorization and isolation

### 5.1 Findings

- All `/api/admin` routes use `authenticate`, `requirePlatformAdmin` and rate limiting.
- Company mapping routes are under `/api/admin/company-mappings` and use the same platform-admin gate.
- Workspace-scoped source view, link and unlink routes use `inWorkspace('id', WORKSPACE_ADMIN)`. The controller additionally requires `req.user.isPlatformAdmin` for link and unlink.
- Workspace membership changes use `inWorkspace('id', WORKSPACE_ADMIN)` and `guardLastAdmin`.
- Socket.IO authenticates with the same access token and checks active membership before joining rooms.
- Meeting by-code lookup is scoped to the selected workspace for signed-in users. Cross-workspace meeting tokens are rejected.
- LiveKit token issuance uses the server-resolved meeting and workspace. Client-supplied room names are ignored.
- Recording file lookup checks `m.workspace_id === req.user.workspaceId` unless the caller has `retention.view`.
- Chat unread count and meeting counts are not fully workspace scoped. `/api/chat/unread` counts chat messages and live meetings across all conversations and meetings where the principal is a member, even when another workspace is selected. Object access remains scoped, so this is a metadata-count leak rather than content access. Severity: Low.

### 5.2 Server-side enforcement

Authorization is enforced server-side by middleware and service checks, not only by the UI. The UI can hide controls, but the API and Socket.IO handlers independently reject unauthorized requests.

### 5.3 Genuine risk requiring a decision: legacy raw source links

Severity: Medium
Affected code paths:
- `POST /api/admin/workspaces` -> `workspaceService.provision`
- `POST /api/admin/workspaces/:workspaceId/source-tenants/crm` -> `workspaceService.linkCrmSourceTenant`
- `POST /api/workspaces/:id/sources` -> `workspaceService.linkSource`, with controller-level platform-admin check
- `POST /api/admin/workspaces/:workspaceId/source-tenants/crm` -> `workspaceService.linkCrmSourceTenant`

Description:
These paths can create or preserve cross-source workspace access without a `company_mappings` row. They are platform-admin only and audited, but they bypass the explicit company-mapping approval flow introduced in Phase 2C.

Smallest safe correction, pending authorization:
- Keep existing legacy links readable for compatibility.
- Prevent new raw links or multi-source provisioning unless an explicit verified company mapping exists, or make those routes create a pending mapping that requires verification.
- Do not remove the compatibility path for tenants already linked before Phase 2C.

## 6. Production connectivity checklist

Do not mark production media as validated from the local fake-device browser run.

- HTTPS and certificate validity:
  - `curl -fsS https://meet.sellspark.in/api/health`
  - Verify certificate chain, expiry, SAN and TLS 1.2/1.3 with `openssl s_client`
  - Confirm Nginx `server_name` and upstreams do not duplicate an existing host
- API health:
  - `/api/health` returns 200 with the expected timestamp
  - API logs show no startup or database errors
- Socket.IO:
  - WebSocket connects at `/api/socket`
  - Reconnection works after a short network interruption
  - A revoked session is rejected
- LiveKit signaling:
  - LiveKit health endpoint returns `OK`
  - Token issuance succeeds for host and attendee
  - Room name remains `w:<workspace>:m:<meeting>`
- WebRTC media connectivity:
  - Two real browsers on different networks complete two-way audio and video
  - Camera and microphone toggles work
  - Screen sharing is visible to the peer
  - Reconnection does not end the call
- TURN/NAT traversal:
  - Test from at least one network that requires relay
  - Confirm relay ICE candidates are used
  - Review coturn logs for authentication failures
- Meeting join and waiting room:
  - Guest link join works
  - Waiting room admission and denial work
  - Host can end the meeting for all
- Camera, microphone and screen sharing:
  - Browser permission prompts are handled
  - Device switching works
  - No console errors during media setup

Recording remains disabled until Egress, storage, permission, policy and consent checks are validated separately.

## 7. Backup and rollback plan

### 7.1 Backup before rollout

- MySQL dump from `meeting-db` with `--single-transaction --routines --triggers`
- Archive `meeting_uploads`
- Archive `meeting_recordings` if recordings are enabled
- Store `.env` securely outside Git
- Test the restore in a non-production database before relying on it

### 7.2 Image identification

- Tag the current images before update:
  - `docker image tag meeting-api:1.0.0 meeting-api:rollback-$(date +%F)`
  - `docker image tag meeting-web:1.0.0 meeting-web:rollback-$(date +%F)`
- The fixed `1.0.0` tag is the only previous build unless a rollback tag is created.

### 7.3 Rollback

1. Keep data volumes and `.env`.
2. Restore the previous code version and rebuild with `docker compose up -d --build`, or run the previous image.
3. Database migrations are forward-only. If the schema changed incompatibly, restore the database backup.
4. If the failure occurs before migration, code rollback alone is enough.

### 7.4 Why application rollback is safe

- Migration 013 is additive.
- The previous application version ignores `company_mappings` and `directory_sync_state`.
- New rows in those tables do not prevent the previous application version from running.
- Existing tables are not altered by migration 013.

### 7.5 Failed migration diagnosis

- Run the dry-run command first and inspect the pending list.
- If migration 013 fails, read the MySQL error and the runner output.
- Check `schema_migrations` for `013_company_mappings.sql`.
- Check whether `company_mappings` and `directory_sync_state` exist.
- Do not blindly rerun if a table exists with the wrong shape.
- Restore the pre-migration backup or repair the table manually, then rerun only after verification.

### 7.6 Recording

Recording stays disabled. `RECORDINGS_ENABLED` must remain false until Egress, storage, permission, policy and consent behavior are validated.

## 8. Exact deployment sequence

Authorized rollout only. No production operation is authorized by this report.

1. Confirm the working tree and preserve all uncommitted changes.
   - `git status --short`
2. Create and verify the database backup and volume archives.
3. Tag current images for rollback.
4. Run the migration dry run:
   - `docker compose run --rm meeting-api node scripts/migrate.js`
   - Expected pending entry: `013_company_mappings.sql` only, unless production is already current.
5. Run the section 2.3 pre-deployment schema verification queries.
6. If all stop conditions pass, run:
   - `docker compose run --rm meeting-api node scripts/migrate.js --run`
7. Verify:
   - `SELECT name, applied_at FROM schema_migrations ORDER BY name;`
   - `SHOW TABLES LIKE 'company_mappings';`
   - `SHOW TABLES LIKE 'directory_sync_state';`
8. Deploy the new application image:
   - `docker compose up -d --build` or the approved image replacement command.
9. Restart the API if required by the deployment process.
10. Run health checks from section 6.
11. Run a smoke test:
    - platform admin can list company mappings
    - a verified mapping resolves during handoff
    - pending, suspended and revoked mappings are rejected
    - sync status is visible for a verified mapping
12. Leave `RECORDINGS_ENABLED=false`.

## 9. Explicit blockers and required approvals

| Blocker | Severity | Required action |
|---|---|---|
| CRM export concurrency defect | High | Authorize and apply the correction in section 4.3, or formally accept the risk |
| Migration 013 schema pre-check not yet run on production | High | Run section 2.3 and confirm no stop condition |
| Production media, TLS and TURN not validated | High | Complete section 6 on real browsers and networks |
| Recording disabled | Medium | Keep disabled; validate separately before enabling |
| Company-mapping administration is API-only | Medium | Confirm operators can use `/api/admin/company-mappings` or approve a UI task |
| Legacy raw source links bypass mapping approval | Medium | Decide whether to restrict new raw links |
| Full all-files test suite not run as one pass | Low | Run the full suite in a staging environment if required |
| HRMS/CRM credentials and connectivity not exercised | Medium | Test with real integration credentials in staging |

## 10. Evidence and test commands

- Working tree preserved:
  - `git status --short`
- Node syntax checks:
  - `node --check server/src/services/crmDirectoryExport.js`
  - `node --check server/src/services/companyMappingService.js`
  - `node --check server/src/services/workspaceService.js`
  - `node --check server/src/services/directorySyncState.js`
  - `node --check server/scripts/migrate.js`
- Phase 2C mapping and sync tests:
  - `cd server && TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=3310 TEST_DB_USER=root TEST_DB_PASSWORD=root TEST_DB_NAME=allatone_connect_test node --test --test-concurrency=1 test/phase2c-mapping-sync.test.js`
  - Result: 8/8 passed
- Phase 2C isolation tests:
  - `cd server && TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=3310 TEST_DB_USER=root TEST_DB_PASSWORD=root TEST_DB_NAME=allatone_connect_test node --test --test-concurrency=1 test/phase2c-isolation.test.js`
  - Result: 2/2 passed
- Migration tests:
  - `cd server && TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=3310 TEST_DB_USER=root TEST_DB_PASSWORD=root MIG_DB_NAME=allatone_connect_mig_test node --test --test-concurrency=1 test/migration.test.js test/migration-populated.test.js`
  - Result: 23/23 passed
- Concurrency regression:
  - `cd server && TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=3310 TEST_DB_USER=root TEST_DB_PASSWORD=root TEST_DB_NAME=allatone_connect_test node --test --test-concurrency=1 test/crm-handoff-exchange.test.js`
  - Result: 20/20 passed after the bootstrap race fix
- Combined regression from Phase 2C:
  - permissions, crm-handoff-exchange, workspaces, crm-admin-ux, external-invitations, external-meeting-join, crm-directory-export, service-credentials, remote-desk
  - Result: 123/124 passed; the single failure was handoff concurrency and was fixed
- Browser and media validation:
  - `cd Sellspark-connect && node .verify/phase2c/seed-browser.js > .verify/phase2c/seed-browser.log && node .verify/phase2c/browser-check.js`
  - Result: 15/15 checkpoints passed in Chrome 159.0.8154.110 with fake camera and microphone
  - This validates local browser behavior only. It does not validate production TLS, TURN, NAT or real devices.
- CRM export concurrency probe:
  - `node .verify/phase2d/probe-crm-export-concurrency.js`
  - Result: overlap confirmed and global flag leak reproduced; exit code 2
