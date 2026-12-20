# Sellspark Connect Phase 2C — Pre-production validation report

Date: 2026-12-20
Status: **Ready for review, not deployed**. No commits, pushes, resets, production migrations, production restarts, or production service changes were made.

## 1. Scope and preserved work

- Work was limited to `Sellspark-connect` server changes and isolated verification artifacts.
- No HRMS or CRM application source files were modified.
- Existing uncommitted work and generated files were preserved. New verification artifacts are under `Sellspark-connect/.verify/phase2c/`.
- All Phase 2C code remains uncommitted in the working tree.

## 2. Changes made

### Company mapping approval and safety

- Kept all mapping administration under `/api/admin/company-mappings` with `authenticate` and `requirePlatformAdmin`.
- Require platform admin for workspace-scoped source view/link/unlink routes as well as workspace-admin membership through the existing `inWorkspace` gate.
- Verified and revoked mappings cannot be changed through normal workspace/source link routes.
- Added audited `POST /api/admin/company-mappings/:id/correct` requiring a reason, uniqueness validation, stale-link removal, reset to pending, and re-verification.
- Mapping verification writes verified state, audit detail, workspace source links, and per-source pending sync requests atomically in one transaction.
- Pending, suspended, and revoked mappings block handoff and directory synchronization with `company_mapping_not_verified`; they do not create fallback workspaces or silently resolve through stale links.
- Initial admin handoff creates only its own single-source bootstrap mapping. Concurrent first-launch bootstrap is safe and never approves a mapping that already contains another source.
- Source identity matching remains based on `(source_system, source_tenant_id, source_user_id)`, never email matching.

### Directory sync reliability

- Added `directory_sync_state` in migration `013_company_mappings.sql`, one durable row per source tenant.
- Added `services/directorySyncState.js` for request, running, progress, success, failure, blocked state, retry count, last success, last error, and last sync id.
- HRMS and CRM sync resolve the workspace through the verified active mapping first.
- HRMS sync records running/progress/succeeded/failed state and retries per tenant. CRM export records per-tenant success/failure, including failure before tenant resolution when known.
- Added platform-admin endpoints:
  - `GET /api/admin/company-mappings/:id/sync-status`
  - `POST /api/admin/company-mappings/:id/sync` with optional source selection
- Failed HRMS sync is observable, retryable, idempotent, and does not deactivate CRM users.
- Incomplete snapshots and cross-source records never trigger bulk deactivation of another source's users.
- Startup catch-up processes pending work; schedulers and admin retry clear pending requests.
- Legacy no-mapping source links retain Phase 1 compatibility for existing tests. This is a deployment consideration: existing tenants should be given explicit verified mappings before relying on mapping status/administration.

### Security and workspace isolation fixes

- Scoped chat activity, notices/read state, call seen, call history, call detail, starred messages, and chat file listing by workspace.
- Scoped meeting item lookup, calendar, group lists, group people checks, and recording file lookup by workspace.
- Hardened chat calls:
  - Call realtime control `mine()` requires the call workspace to match the socket-selected workspace.
  - `call:start` requires active workspace membership for the callee.
- Added a catch for presence emission rejections and a clean `presence.stop()` test hook to avoid unhandled async failures during shutdown.
- Recording permissions remain excluded from `MEMBER_COLLAB_PERMISSIONS`; recording behavior was not enabled or validated.

## 3. Verification results

### Automated tests

| Test area | Result |
|---|---|
| `phase2c-mapping-sync.test.js` | 8/8 passed |
| `phase2c-isolation.test.js` | 2/2 passed |
| `migration.test.js` + `migration-populated.test.js` | 23/23 passed |
| Combined regression run (`permissions`, `crm-handoff-exchange`, `workspaces`, `crm-admin-ux`, `external-invitations`, `external-meeting-join`, `crm-directory-export`, `service-credentials`, `remote-desk`) | 123/124 passed initially |
| `crm-handoff-exchange.test.js` after concurrency fix | 20/20 passed |

The single failure in the combined run was `concurrent first launches create exactly one workspace`. Two simultaneous admin launches saw the same pending single-source bootstrap mapping before verification finished. The fix lets the losing launch verify only that same single-source pending mapping in the same workspace, never a cross-source mapping. The re-run of `crm-handoff-exchange.test.js` passed 20/20.

Earlier Phase 2C focused runs also passed for company mappings (8/8), HRMS directory reconcile, CRM directory sync, provisioning (73/73), shared workspace integration, socket isolation, isolation, LiveKit workspace, and CRM directory export (49/49).

### Browser/media validation actually run

Environment:

- Chrome 159.0.8154.110 via Playwright, two independent browser contexts.
- Fake camera and microphone devices; Chrome auto-selected whole-screen capture for screen sharing.
- Isolated local API on port 3200 against `allatone_connect_phase2c_browser` on test MySQL `127.0.0.1:3310`.
- Isolated Vite client on port 5190.
- Isolated local LiveKit v1.14.1 container with a test key/secret on loopback ports 17880/17881/17882.
- The local server, Vite client, and LiveKit container were stopped after the run.

All 15 browser checkpoints passed:

1. Two independent browser sessions signed in through the login form.
2. 1:1 chat call connected with fake camera/mic and two-way audio/video: each browser had 1 live audio track, 1 live video track, and a playing remote video.
3. Chat call microphone and camera toggles worked; video returned after toggling back.
4. Chat call screen sharing started and the peer showed the sharing state.
5. Browser offline/online during the active chat call: call dialog stayed up and the call remained active after reconnect. The UI did not show a “Reconnecting…” text during the short offline window.
6. Chat call ended and both call dialogs closed.
7. Meeting created from the UI; host joined the LiveKit room.
8. Second browser joined by meeting link and entered the waiting room.
9. Host admitted the waiting participant; both browsers had two-way meeting media (1 live audio track, 2 live video tracks, 2 playing videos each).
10. Meeting screen sharing started and the other browser showed the sharing/presenting state.
11. Browser offline/online during the active meeting: reconnecting indicator appeared and the meeting media resumed.
12. Callee left the meeting successfully.
13. Expired access token was transparently refreshed in the browser without sign-out (`POST /api/auth/refresh` returned 200; `/api/auth/me` settled 200 after retry).
14. Revoked session could not refresh (`POST /api/auth/refresh` returned 401) and the browser was redirected to `/login`.
15. User signed in again after revocation.

Limitations from the browser run:

- Fake media devices were used; no physical camera/microphone hardware was used.
- Chrome only; Firefox/Safari/mobile browsers were not tested.
- LiveKit was local loopback without production Nginx/TLS, TURN, firewall, or NAT traversal. Production WebRTC connectivity still needs staging/production verification.
- Chat screen-share and meeting screen-share success were confirmed by peer-side sharing state/UI, not by inspecting video frame quality or pixel content.
- The host “End for all” control was not found/triggered in this run; callee leave was verified. Do not treat “End for all” as browser-verified.
- Recording was not tested because `RECORDINGS_ENABLED=false` and no Egress/OCI recording stack is present.
- Browser sessions used independent Connect accounts, not real HRMS/CRM handoff identities. Handoff and identity behavior were covered by API tests.

## 4. Deployment plan for migration 013

Production was not touched. Use this as the approved deployment sequence:

### Pre-deployment

1. Confirm a current database backup exists and is restorable:
   - `mysqldump --single-transaction --routines --triggers` of `DB_NAME`.
   - Archive `meeting_uploads`; recordings are disabled.
   - Keep `.env` backed up securely.
2. Tag the current images:
   - `docker image tag meeting-api:1.0.0 meeting-api:rollback-<date>`
   - `docker image tag meeting-web:1.0.0 meeting-web:rollback-<date>`
3. Inspect production schema before migration:
   - Check `schema_migrations` for applied names.
   - Check whether `company_mappings` already exists and whether its columns match migration 013 (`verification_status`, `verification_method`, `verified_at`, `verified_by`, `status`, unique keys, foreign keys).
   - Check whether `directory_sync_state` already exists.
   - Because `CREATE TABLE IF NOT EXISTS` does not alter an existing table with a different shape, stop and reconcile any existing `company_mappings` schema before applying.
4. Run the migration dry run:
   - `docker compose run --rm meeting-api node scripts/migrate.js`
   - Confirm `013_company_mappings.sql` is the only new migration.
5. Coordinate a maintenance window or freeze API changes during schema verification. Migration 013 is additive (`company_mappings` and `directory_sync_state`), so the old API can keep serving while the DDL runs, but the new API must not start before the tables exist.

### Apply migration 013

1. Apply:
   - `docker compose run --rm meeting-api node scripts/migrate.js --run`
2. Verify:
   - `schema_migrations` includes `013_company_mappings.sql`.
   - `company_mappings` and `directory_sync_state` exist with InnoDB/utf8mb4 and expected foreign keys.
   - `SHOW CREATE TABLE company_mappings` and `SHOW CREATE TABLE directory_sync_state` match the expected schema.
3. Check API logs for migration or query errors.
4. Build/deploy the new API and client images, then restart `meeting-api`, `meeting-web`, and `livekit` as appropriate:
   - `docker compose up -d --build meeting-api meeting-web livekit`
5. Health checks:
   - `curl -fsS http://127.0.0.1:3200/api/health`
   - `curl -I http://127.0.0.1:8092/`
   - `curl -fsS http://127.0.0.1:7880/`
   - `docker compose ps`
   - Verify Socket.IO through Nginx and a signed-in session.
6. Post-deploy mapping checks:
   - Platform admin lists mappings; ordinary workspace admin gets 403.
   - Create/verify one existing company mapping in staging first, check audit row and per-source sync status.
   - Confirm pending/revoked mappings block sync/handoff and do not create workspaces.
   - Review existing source tenants without mappings; create explicit verified mappings for them before removing legacy compatibility assumptions.
7. Operational checks:
   - Backups remain scheduled.
   - Monitor `directory_sync_state` for `failed`/`blocked` statuses and review `last_error`.
   - Keep `RECORDINGS_ENABLED=false`.

## 5. Rollback plan

- Migration 013 is additive and forward-only. There is no automatic down-migration.
- If the new API has a problem but schema is intact:
  1. Rebuild/restart the previous tagged API/web images.
  2. Leave `company_mappings` and `directory_sync_state` in place; the previous code does not require them.
- If migration 013 fails partway:
  1. Check the partial tables and `schema_migrations`.
  2. Restore the pre-migration database backup or manually complete/repair the additive tables before retrying; because both statements use `CREATE TABLE IF NOT EXISTS`, rerunning is safe if the existing table shape is correct.
- If the schema or data is corrupted:
  1. Stop `meeting-api`.
  2. Restore the pre-deployment database dump.
  3. Restore the previous API/web images and start services.
- Do not drop tables, volumes, or containers belonging to HRMS, CRM, Invoice, PashuCare, or this stack without explicit approval.

## 6. Remaining blockers / items before production

1. **Recording is not verified operational.** Keep `RECORDINGS_ENABLED=false`; Egress, shared/Oci storage, recording permissions, consent, policy, and egress behavior still need a separate validation phase.
2. **Production WebRTC needs staging validation.** Local LiveKit over loopback passed, but production TLS WebSocket proxying, TURN/STUN, NAT, firewall, and media quality were not tested.
3. **Existing tenants without mappings retain legacy source-link behavior.** They should be mapped and verified before depending on mapping enforcement or sync-status UI; otherwise they continue compatibility behavior.
4. **Production schema pre-check is required.** Since migration 013 is untracked/uncommitted, confirm production does not already have a manually created `company_mappings` table with a different shape before applying.
5. **Real HRMS/CRM connectivity and credentials were not exercised in browser validation.** API tests used local fixtures/stubs; staging should verify real directory reads, exports, and failure/retry behavior.
6. **Browser matrix is incomplete.** Chrome desktop was tested; Firefox, Safari, mobile, real devices, and real screen-picker flows remain unverified.
7. **Full repository test suite was not run as one pass.** Focused Phase 2C and related regression suites passed as listed above; an all-files run should be part of staging/CI.
