-- ─────────────────────────────────────────────────────────────
-- 010_external_meeting_links.sql — external meeting mapping (Phase 5.2)
-- ─────────────────────────────────────────────────────────────
-- Purely additive. No existing table, column, index or row is touched.
--
-- One row per meeting that a trusted HRMS or CRM backend created through
-- /api/service/v1. It maps a source reference to an existing Connect meeting;
-- it is not a second meeting system. The meeting itself still lives in
-- `meetings`, and its lifecycle, room name, code, invites and guest links are
-- exactly the ones the Connect UI already uses.
--
--   (source_system, source_tenant_id, external_meeting_ref) is UNIQUE.
--   It is the idempotency key: a retry returns the same meeting, and a second
--   meeting for the same reference can never be created, even when two requests
--   arrive at the same moment.
--
--   status 'claiming'  the row is reserved while the meeting is being created.
--                      meeting_id is still NULL. A second request for the same
--                      reference gets 409 MEETING_CREATION_IN_PROGRESS and can
--                      retry. A failed creation deletes the claim.
--   status 'active'    the meeting exists and meeting_id points at it.
--
--   request_fingerprint  SHA-256 of the normalised request. A retry with the
--                      same reference and a different body is refused
--                      (409 EXTERNAL_REFERENCE_CONFLICT); nothing is
--                      overwritten.
-- ─────────────────────────────────────────────────────────────

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `external_meeting_links` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_system` enum('HRMS','CRM') COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_tenant_id` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_tenant_row_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `external_meeting_ref` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `workspace_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `meeting_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_by_source_user_id` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` enum('claiming','active') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'claiming',
  `request_fingerprint` char(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `last_synced_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_external_meeting` (`source_system`,`source_tenant_id`,`external_meeting_ref`),
  KEY `idx_external_meeting_meeting` (`meeting_id`),
  KEY `idx_external_meeting_workspace` (`workspace_id`),
  KEY `idx_external_meeting_tenant` (`source_tenant_row_id`),
  CONSTRAINT `fk_external_meeting_tenant` FOREIGN KEY (`source_tenant_row_id`)
    REFERENCES `source_tenants` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_external_meeting_meeting` FOREIGN KEY (`meeting_id`)
    REFERENCES `meetings` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
