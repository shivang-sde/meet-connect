-- ─────────────────────────────────────────────────────────────
-- 008_crm_export_snapshot_records.sql — Materialized export snapshot records (Phase 3.7-C)
-- Purely additive. No HRMS table, row, index or behaviour is touched.
-- Records one row per export record per snapshot, associating the user's
-- lifecycle state as it existed at snapshot creation time.
-- Used by the CRM directory export endpoint to paginate over frozen records
-- rather than live users, guaranteeing point-in-time consistency across all pages.
-- ─────────────────────────────────────────────────────────────

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `crm_export_snapshot_records` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `snapshot_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `tenant_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_user_id` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `lifecycle_status` enum('active','inactive','deleted') COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_updated_at` datetime NOT NULL,
  `export_order` int NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_snapshot_user` (`snapshot_id`,`tenant_id`,`source_user_id`),
  KEY `idx_snapshot_tenant` (`tenant_id`),
  KEY `idx_snapshot_export_order` (`snapshot_id`,`export_order`),
  CONSTRAINT `fk_snapshot_tenant` FOREIGN KEY (`tenant_id`) REFERENCES `source_tenants` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_snapshot_export` FOREIGN KEY (`snapshot_id`) REFERENCES `crm_export_job_state` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Idempotent: if this migration runs again, the table already exists and is left unchanged.
--
-- Usage notes:
--   - Populated when an export snapshot starts (page 0 of the export).
--   - One row per user in the tenant at snapshot time, preserving their
--     lifecycle_status and source_updated_at as of that moment.
--   - Paginated over with deterministic ordering (export_order ASC) to
--     guarantee the same logical dataset on every page of the same export.
--   - Expired/completed snapshots retain their records for safe retry;
--     new snapshots start fresh with new materialized records.