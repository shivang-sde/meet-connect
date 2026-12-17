# Phase 3.7-E.7 — Connect evidence

Environment: isolated MySQL 8.0.44 container `connect-e7-mysql` (host port 3308,
`--default-time-zone=+00:00`), database `allatone_connect_test`.
Connect server started on :3210 against that database.

## Results

| Kind | Where | Result |
|---|---|---|
| Unit/integration tests | `connect-full-suite.log` | 214/214 pass (`node --test --test-concurrency=1`) |
| Directory sync suite | `connect-directory-suite.log` | 31/31 pass |
| Application startup | `connect-server.log` | `MySQL connected`, `Allatone Connect API on :3210`, `/api/health` 200 |
| HTTP integration (CRM→Connect handoff) | `e2e-handoff.js` → `e2e-handoff-results.json` | 23/23 checks passed |

## Handoff coverage (real HTTP, both backends running)

- CRM snapshot pages fetched with `X-CRM-Directory-Key` only.
- Pages delivered to `POST /api/integration/crm/directory/snapshot` with `X-Connect-Secret`.
- active / inactive / deleted lifecycle preserved end to end.
- Partial page leaves the snapshot open (`snapshot_complete = 0`); final page completes it.
- Replayed batch is idempotent (no duplicate records).
- Out-of-order batch is accepted but does not overwrite newer lifecycle state.
- Two CRM source tenants stay isolated.
- Route still returns 404 without the integration secret.

## Notes

- `server/src/services/crmDirectoryExport.js` is **not** used by this harness and is not
  referenced by the server. It is a single-line placeholder whose cursor is client-generated
  (it never uses the CRM's `snapshotId`), so it is not a functional producer. The harness
  plays the producer role instead.
- The `deleted` lifecycle was seeded directly in CRM PostgreSQL: `DELETE /api/v1/users`
  hard-deletes the row, so no CRM API path produces `deleted = true`.
- Correct runner is `npm test` (`node --test`); these are `node:test` suites, not Jest.
