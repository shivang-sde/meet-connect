-- ─────────────────────────────────────────────────────────────
-- Phase 3.7-E.6 — isolated Connect test schema (MySQL 8.4)
--
-- Run as a MySQL administrator on a DEDICATED test instance only.
-- Do not run against a shared/production server. Do not modify root
-- authentication. Replace the passwords before use.
--
-- Ownership established from code, not names:
--   * CRM schema (PostgreSQL, Flyway V73): crm_export_job_state,
--     crm_export_snapshot_records. These are CRM-owned. Connect does not
--     read or write them at runtime.
--   * Connect schema (MySQL): source_tenants, workspace_source_links,
--     external_identities, crm_directory_records, crm_directory_sync_batches,
--     audit_log, plus the auth/workspace tables in schema.sql.
--     The Connect files sql/migrations/007_*.sql and 008_*.sql create
--     MySQL copies of the two CRM export tables; no Connect code or test
--     uses them, so they are NOT part of the Connect runtime surface.
-- ─────────────────────────────────────────────────────────────

CREATE DATABASE IF NOT EXISTS `connect_e6_test`
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- ── Runtime identity: application queries only ─────────────────
CREATE USER IF NOT EXISTS 'connect_rt'@'127.0.0.1' IDENTIFIED BY 'REPLACE_RUNTIME_PASSWORD';

-- ── Migration identity: schema creation/migrations only ────────
CREATE USER IF NOT EXISTS 'connect_migrate'@'127.0.0.1' IDENTIFIED BY 'REPLACE_MIGRATION_PASSWORD';

-- Migration-time privileges, scoped to the isolated schema. CREATE/ALTER/
-- DROP/INDEX/REFERENCES are needed to apply schema.sql and migrations.
GRANT CREATE, ALTER, DROP, INDEX, REFERENCES, CREATE TEMPORARY TABLES,
      SELECT, INSERT, UPDATE, DELETE
  ON `connect_e6_test`.* TO 'connect_migrate'@'127.0.0.1';

-- Runtime privileges: data access only. No DDL, no mysql.* access.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON `connect_e6_test`.* TO 'connect_rt'@'127.0.0.1';

-- Explicit grants for the directory-sync tables the service writes.
GRANT SELECT, INSERT, DELETE
  ON `connect_e6_test`.`crm_directory_records` TO 'connect_rt'@'127.0.0.1';
GRANT SELECT, INSERT, UPDATE
  ON `connect_e6_test`.`crm_directory_sync_batches` TO 'connect_rt'@'127.0.0.1';

FLUSH PRIVILEGES;

-- ── Notes ──────────────────────────────────────────────────────
-- 1. The test harness (test/helpers.js) drops and recreates the database
--    between tests. That needs a privileged harness identity (global
--    CREATE/DROP); it is deliberately NOT granted to connect_rt above.
--    If you want the harness itself to run unprivileged, pre-create the
--    database and change the harness to truncate rather than recreate.
-- 2. The test suite also needs a session time zone consistent with Node's
--    date handling; on the isolated instance used here, setting
--    `SET GLOBAL time_zone = '+00:00'` is required for the expiry tests.
-- 3. No grant on `mysql.*` is made. No CRM PostgreSQL table is granted here.
