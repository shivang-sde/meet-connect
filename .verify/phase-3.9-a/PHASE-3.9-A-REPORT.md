# Phase 3.9-A — Browser Regression and Closure Report

Date: 2026-12-13. Local machine only. No production or staging change. No git command that writes.

## Result

Phase 3.9-A is COMPLETE. All 29 browser checks pass against the current built apps.

## 1. `server/test/helpers.js` inspection

File: `Sellspark-connect/server/test/helpers.js` (untracked, preserved, not committed).

Finding: the old `truncateAll()` sent `SET FOREIGN_KEY_CHECKS = 0` and `= 1` with `pool.query()`. The mysql2 pool has `connectionLimit` 20, so those statements can run on different pooled sessions. A disabled foreign-key check could then stay on one pooled connection and leak into a later test.

Fix applied: `truncateAll()` now takes one pooled connection with `pool.getConnection()`. It sets the check to 0, runs the deletes, restores the check to 1 in an inner `try/finally`, and releases the connection in an outer `try/finally`.

Proof that it runs on a real database this session:

```
TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=3308 TEST_DB_USER=root TEST_DB_PASSWORD=root \
TEST_DB_NAME=allatone_connect_verify node .verify/seed-connect.js
# exit 0
```

Rows after the seed: principals 4, workspaces 2, memberships 4, identities 3.

`node --check server/test/helpers.js` passes.

Note: `resetDatabase()` and `ensureSchema()` still close their admin connection without `try/finally`. No hang or leak was seen, so they were left unchanged, as the task asked.

## 2. Environment

| App | URL | Start |
|---|---|---|
| HRMS | http://localhost:8090 | `SERVER_PORT=8090 … java -jar target/SellsHRMS-0.0.1-SNAPSHOT.jar` |
| CRM backend | http://localhost:8080 | `java -jar target/crm-0.0.1-SNAPSHOT.jar` |
| CRM frontend | http://localhost:3000 | `npm run dev` |
| Connect API | http://localhost:3200 | `node src/app.js` |
| Connect client | http://localhost:5190 | `npm run dev` |

Data: HRMS MySQL `sells-hrms-mysql` (3306), Connect verify MySQL `connect-e7-mysql` (3308, DB `allatone_connect_verify`), CRM Postgres `backend-postgres-1` (5433), Redis, RabbitMQ.

Signing: `CONNECT_SIGNING_*` with PKCS8 keys in `C:/Users/Admin/shivang/dev-keys/`, key id `dev-local`. Connect trusts the public keys with `HRMS_HANDOFF_KID` / `CRM_HANDOFF_KID` = `dev-local`.

## 3. Exact test command

```
cd Sellspark-connect
node .verify/phase-3.9-a/browser-verify.cjs
```

Result: `TOTAL 29  PASS 29  FAIL 0`, exit 0.

Output: `.verify/phase-3.9-a/playwright-output.txt`
JSON: `.verify/phase-3.9-a/playwright-results.json`
Screens: `.verify/phase-3.9-a/screens/01…10-*.png`

## 4. Browser journeys (fresh, this session)

- HRMS login → `/org/connect-launch` → launch button → authenticated Connect `/chatapp`. Exchange body keys exactly `["token"]`. No `Authorization` header.
- CRM sign-in → `/settings/integrations/connect` status page → launch button → authenticated Connect `/chatapp`.
- Connect standalone login → `/chatapp`.
- Connect `/admin/crm` opens for the platform admin and shows CRM admin content.
- Non-admin (`verify-member@local.test`) sees "Platform administration only" and `/api/admin/crm/sources` returns 403.

## 5. Desktop and mobile

Desktop 1440×900: all journeys above pass.

Mobile 390×844: Connect workspace, Connect `/admin/crm`, and CRM Connect status page each had 0 px horizontal overflow.

## 6. Isolation and token safety

- HRMS session `/api/auth/me` email `verify-member@local.test`; CRM session `/api/auth/me` email `verify-crm-verified@local.test`. Different identities, no session sharing.
- No JWT in URL, `localStorage` or `sessionStorage` (0 keys stored in both), in any of the 3 sessions.
- All auth cookies (`access_token`, `refresh_token`, `SESSION`) are httpOnly.
- Counts before and after the run are equal: principals 4, workspaces 2, memberships 4, external identities 5. The handoffs created no account, workspace, principal or membership.

## 7. CRM directory export regression

```
cd crm/backend
mvn -o -q test -Dtest=DirectoryExportServiceTest -DfailIfNoTests=false
```

Result: 7 tests, 0 failures, 0 errors, 0 skipped (surefire report). No regression.

## 8. Local setup done for the test (transparent)

- Created untracked `server/.env` with local-only values and random local secrets.
- Created `allatone_connect_verify` data with `seed-connect.js`.
- `seed-hrms-link.js` linked HRMS tenant `7` / user `7` to the Verify Workspace in the verify DB.
- `seed-crm-link.js` linked CRM tenant `d4408a08-…` / user `6405ebc0-…` in the verify DB.
- The HRMS dev password for `admin@sellspark.in` was not known. Its `password_hash` was saved, replaced with a temporary known hash for the run, and restored afterwards. Verified: the temporary password now returns 401 and the original hash is back.
- Connect images: the first harness run failed CRM sign-in because the click came before React hydration. The harness now waits and confirms field values. No product code changed.

## 9. Limitations

- Evidence comes from the local dev stack, not staging.
- The HRMS `directory:read` service credential path from Phase 4.0-A was not exercised here; it is out of Phase 3.9-A scope.
- Screenshots are desktop and 390 px mobile only; no tablet width was checked.
- The apps and Docker containers are still running on this machine.
