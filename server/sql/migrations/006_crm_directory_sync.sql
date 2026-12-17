-- ─────────────────────────────────────────────────────────────
-- 006_crm_directory_sync.sql — CRM directory snapshot ingestion (Phase 3.4)
-- ─────────────────────────────────────────────────────────────
-- Purely additive. No HRMS table, row, index or behaviour is touched.
--
-- Directory discovery is NOT authorization: these tables hold only source
-- lifecycle bookkeeping. They grant no principal, identity, membership,
-- workspace or session, and nothing here can verify an identity.
--
--   crm_directory_sync_batches  one row per posted CRM batch (idempotency key)
--   crm_directory_records       last known lifecycle per CRM source user
--
-- CRM lifecycle is exactly what the CRM entity exposes:
--   users.is_active  → active / inactive
--   deleted = true   → deleted (soft delete)
-- There is no suspended/terminated/transferred state in the CRM model, so none
-- is invented here.
-- ─────────────────────────────────────────────────────────────

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `crm_directory_sync_batches` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_tenant_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `batch_key` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `sync_id` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` enum('processing','completed','partial','failed') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'processing',
  `snapshot_complete` tinyint(1) NOT NULL DEFAULT '0',
  `page_has_more` tinyint(1) NOT NULL DEFAULT '0',
  `tenant_status` varchar(20) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `received_count` int NOT NULL DEFAULT '0',
  `created_count` int NOT NULL DEFAULT '0',
  `updated_count` int NOT NULL DEFAULT '0',
  `unchanged_count` int NOT NULL DEFAULT '0',
  `rejected_count` int NOT NULL DEFAULT '0',
  `lifecycle_count` int NOT NULL DEFAULT '0',
  `missing_count` int NOT NULL DEFAULT '0',
  `pending_reconciliation` int NOT NULL DEFAULT '0',
  `outcome` enum('success','partial','failure') COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `failure_reason` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `started_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `completed_at` datetime DEFAULT NULL,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_crm_sync_batch` (`source_tenant_id`,`batch_key`),
  KEY `idx_crm_sync_id` (`source_tenant_id`,`sync_id`),
  CONSTRAINT `fk_crm_sync_tenant` FOREIGN KEY (`source_tenant_id`) REFERENCES `source_tenants` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `crm_directory_records` (
  `source_tenant_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_user_id` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `lifecycle_status` enum('active','inactive','deleted') COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_updated_at` datetime DEFAULT NULL,
  `first_seen_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `last_seen_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `last_sync_id` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `pending_reconciliation` tinyint(1) NOT NULL DEFAULT '0',
  `reconciliation_reason` varchar(60) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`source_tenant_id`,`source_user_id`),
  KEY `idx_crm_dir_lifecycle` (`source_tenant_id`,`lifecycle_status`),
  CONSTRAINT `fk_crm_dir_tenant` FOREIGN KEY (`source_tenant_id`) REFERENCES `source_tenants` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
