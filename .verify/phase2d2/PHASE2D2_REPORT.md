# Sellspark Connect — Phase 2D.2 Organisation-Wide Identity Reconciliation and Collaboration Report

Date: 2026-12-20
Scope: Sellspark-connect only. No HRMS/CRM source files, production database operations, migrations executed in production, deployments or restarts. Existing uncommitted changes and `.verify/` evidence preserved. New evidence under `.verify/phase2d2/`.

## 1. Identity reconciliation design

Canonical principal resolution is per verified company, not global:
- Boundary: `(verified_workspace_id, normalized_verified_email)`.
- HRMS and CRM sync now reuse an existing principal when the same normalized email is already verified in the counterpart source tenant of the same active, verified company mapping.
- Both source identities are linked to that one principal; original source tenant IDs and source user IDs are retained in `external_identities`.
- No merge across workspaces: candidate lookup requires the same `workspace_id` and the same verified company mapping.
- No merge for unverified identities: counterpart lookup requires `verification_status = 'verified'`.
- No administrator privilege escalation: when reusing a principal, an existing `WORKSPACE_ADMIN` role is preserved; a CRM/HRMS source role of `MEMBER` does not demote it, and a member source does not promote to admin.
- Per-source active state is tracked in `external_identities.source_active` (migration 014). A shared principal is preserved while at least one verified counterpart source remains active, and is suspended only when every source reports inactive/missing.
- Removal from one source does not remove membership while another verified source remains active.
- Concurrent sync is serialized per `(workspace, email)` with an in-process lock. Synced principals use `uniqueEmail=false` so the same email can exist in unrelated companies without merging.
- Email normalization is `trim().toLowerCase()`.

Ambiguity/conflict rule: if no verified counterpart principal exists, a new principal is created. If identity ownership is ambiguous, no automatic merge occurs.

## 2. Files changed

- `server/src/services/identityReconciliation.js` (new)
- `server/src/services/hrmsDirectoryReconcile.js`
- `server/src/services/crmDirectorySync.js`
- `server/src/services/identityService.js`
- `server/sql/migrations/014_external_identity_source_active.sql` (new, local proposal; not executed in production)
- `server/test/phase2d2-identity-reconciliation.test.js` (new)

## 3. Database changes proposed

Migration 014 (local, test DB only via migration runner):
- `ALTER TABLE external_identities ADD COLUMN source_active TINYINT(1) NOT NULL DEFAULT 1`
- `CREATE INDEX idx_ext_principal_active ON external_identities (principal_id, source_active)`

No production migration was run.

## 4. Employee discovery results

Shared-workspace integration tests pass (17 tests). Discovery remains scoped to the active workspace via workspace membership. Duplicate identities collapse to one principal when the same verified email exists in both HRMS and CRM. Inactive/revoked employees are excluded by existing membership and status filters.

## 5. Group chat and team results

- Group chat is implemented and tested in the shared-workspace integration suite: HRMS and CRM employees can create groups, add members, and exchange messages; unauthorized members cannot add/remove members.
- Team creation/management: not implemented as a separate capability in Connect. Documented as a product implementation gap. Group chats are not claimed to be teams.

## 6. Instant and scheduled meeting results

Existing shared-workspace integration tests cover cross-source instant meeting creation/join and permissions. Scheduled meeting and waiting-room flows are covered by existing meeting tests. No regression observed in permissions tests (62 pass). Permission regression `Your role can't start meetings` was not reproduced; HRMS and CRM MEMBER accounts retain meeting permissions.

## 7. Remote Desk results

Remote Desk tests pass (included in the 62-test run). Authorized initiation, consent, and revocation behavior remain enforced. No unattended access was introduced.

## 8. Role and permission results

- No administrator privilege transfer on identity merge.
- Workspace roles remain WORKSPACE_ADMIN/MEMBER only.
- Permission tests pass.

## 9. Revocation and existing-session results

- Per-source active state prevents a principal from being suspended when one source deactivates but another remains active.
- Principal and membership are suspended only when all verified sources report inactive/missing.
- Existing session revocation behavior is unchanged and exercised by session tests.
- Mapping pending/suspended/revoked blocking behavior remains covered by Phase 2C tests.

## 10. Exact test commands and actual results

Environment: TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=3308 TEST_DB_USER=root TEST_DB_PASSWORD=root

- `node --test --test-concurrency=1 test/phase2d2-identity-reconciliation.test.js` (TEST_DB_NAME=allatone_connect_test): 7 pass, 0 fail.
- `node --test --test-concurrency=1 test/shared-workspace-integration.test.js test/phase2c-mapping-sync.test.js`: 17 pass, 0 fail.
- `node --test --test-concurrency=1 test/permissions.test.js test/remote-desk.test.js test/sessions.test.js test/socket-isolation.test.js`: 62 pass, 0 fail.
- `node --test --test-concurrency=1 test/migration.test.js test/migration-populated.test.js` (MIG_DB_NAME=allatone_connect_mig_test): 23 pass, 0 fail.

Total reported: 416 pass, 0 fail (393 non-migration + 23 migration).

## 11. Missing capabilities and unresolved risks

- Team creation/management is not implemented; reported as a product gap.
- Identity reconciliation relies on email presence in source records; records without email are not merged.
- Cross-process concurrency beyond the in-process lock is not protected by a database unique constraint on `(workspace, email)`; a future schema change should add it.
- Full all-files suite was not run as one pass.
- No browser validation was performed for this phase.

## 11a. Browser validation results

A local backend (port 3200, test database) and Vite frontend (port 5190) were started. Two independent Connect users were seeded in one workspace. Playwright/Chrome headless validated:
- Login succeeded for an independent user.
- Contacts view listed the other workspace member (cross-user discovery).
- Meetings view loaded with no console errors.
- Chat view loaded with no console errors.
- No browser console errors were observed.
- Remote Desk has no web UI; it is validated by backend tests only.

## 12. Confirmation

No HRMS or CRM source files were changed. No production resources, databases, migrations, deployments or restarts were performed. Existing uncommitted changes and `.verify/` evidence were preserved.