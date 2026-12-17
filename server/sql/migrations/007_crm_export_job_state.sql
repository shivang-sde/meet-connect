-- ─────────────────────────────────────────────────────────────
-- 007_crm_export_job_state.sql — CRM export job state (Phase 3.7-B)
-- Purely additive. No HRMS table, row, index or behaviour is touched.
-- Records one row per export invocation: snapshot boundary, cursor state,
-- and completion status. Used by the Connect export job and the CRM
-- directory export endpoint to validate continuation cursors.
-- ─────────────────────────────────────────────────────────────

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `crm_export_job_state` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `snapshot_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `tenant_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `last_seen_user_id` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `snapshot_boundary` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `page_size` int NOT NULL DEFAULT 500,
  `status` enum('active','completed','failed') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'active',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_export_snapshot_tenant` (`snapshot_id`,`tenant_id`),
  KEY `idx_export_tenant` (`tenant_id`),
  KEY `idx_export_status` (`status`),
  CONSTRAINT `fk_export_tenant` FOREIGN KEY (`tenant_id`) REFERENCES `source_tenants` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Idempotent: if this migration runs again, the table already exists and is left unchanged.
