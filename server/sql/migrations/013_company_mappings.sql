-- ─────────────────────────────────────────────────────────────
-- 013_company_mappings.sql  —  explicit, auditable company ↔ tenant mapping
-- ─────────────────────────────────────────────────────────────
-- A verified company resolves to exactly one Connect workspace. The HRMS
-- tenant and CRM tenant are linked to that company through an explicit,
-- administrator-approved mapping — never by name, domain or email matching.
--
--   company_mappings          one row per company/workspace; optional HRMS and
--                            CRM source tenants; verification + lifecycle state
--
-- Run with: node scripts/migrate.js --run
-- ─────────────────────────────────────────────────────────────

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `company_mappings` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `workspace_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `hrms_source_tenant_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `crm_source_tenant_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `verification_status` enum('pending','verified','revoked') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
  `verification_method` varchar(60) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `verified_at` datetime DEFAULT NULL,
  `verified_by` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `status` enum('active','suspended','revoked') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'active',
  `created_by` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_cm_workspace` (`workspace_id`),
  UNIQUE KEY `uq_cm_hrms` (`hrms_source_tenant_id`),
  UNIQUE KEY `uq_cm_crm` (`crm_source_tenant_id`),
  KEY `idx_cm_status` (`status`, `verification_status`),
  CONSTRAINT `fk_cm_workspace` FOREIGN KEY (`workspace_id`) REFERENCES `connect_workspaces` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_cm_hrms` FOREIGN KEY (`hrms_source_tenant_id`) REFERENCES `source_tenants` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_cm_crm` FOREIGN KEY (`crm_source_tenant_id`) REFERENCES `source_tenants` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── Per-source-tenant directory synchronization state ──
-- One row per source tenant, independent for HRMS and CRM. A verified mapping
-- writes a pending request in the same transaction before any network call, so
-- a crash or failed request cannot lose the synchronization request. The
-- schedulers and the administrator retry endpoint clear pending requests, and
-- last success / last error / retry count stay observable per tenant.
CREATE TABLE IF NOT EXISTS `directory_sync_state` (
  `source_tenant_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_system` enum('HRMS','CRM') COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` enum('pending','running','succeeded','failed','blocked') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
  `requested_at` datetime DEFAULT NULL,
  `requested_by` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `last_attempt_at` datetime DEFAULT NULL,
  `last_attempt_outcome` varchar(20) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `last_success_at` datetime DEFAULT NULL,
  `last_error` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `last_sync_id` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `retry_count` int unsigned NOT NULL DEFAULT 0,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`source_tenant_id`),
  KEY `idx_dss_status` (`status`),
  CONSTRAINT `fk_dss_tenant` FOREIGN KEY (`source_tenant_id`) REFERENCES `source_tenants` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
