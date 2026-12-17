-- ─────────────────────────────────────────────────────────────
-- 011_external_lifecycle_and_invitations.sql — Phase 5.3
-- ─────────────────────────────────────────────────────────────
-- Purely additive. No existing table, column, index or row is touched.
--
--   external_meeting_events        durable outbox for lifecycle changes of
--                                  externally linked meetings only. A meeting
--                                  made in the Connect UI never writes here.
--   external_meeting_invitations   maps one source-system invitation reference
--                                  to the existing meeting_invites row. No
--                                  second invitation system: the row it points
--                                  at is the one Connect already uses.
--
-- Delivery model: pull with a cursor. `seq` is monotonic, so "seq > last seen"
-- never skips an event. Acknowledgement is bookkeeping only (who has seen it);
-- it is not needed to receive the next event.
-- ─────────────────────────────────────────────────────────────

SET NAMES utf8mb4;

-- Optimistic concurrency for PATCH. `meetings.updated_at` has whole-second
-- precision, so two updates in the same second look identical. A per-link
-- counter is bumped on every successful external update or cancel.
ALTER TABLE `external_meeting_links`
  ADD COLUMN `version` int NOT NULL DEFAULT '1';

CREATE TABLE IF NOT EXISTS `external_meeting_events` (
  `seq` bigint NOT NULL AUTO_INCREMENT,
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `link_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `meeting_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_system` enum('HRMS','CRM') COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_tenant_id` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `event_type` varchar(60) COLLATE utf8mb4_unicode_ci NOT NULL,
  `schema_version` smallint NOT NULL DEFAULT '1',
  `meeting_status` varchar(20) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `dedupe_key` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `payload` json DEFAULT NULL,
  `occurred_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `acknowledged_at` datetime DEFAULT NULL,
  `acknowledged_by` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  PRIMARY KEY (`seq`),
  UNIQUE KEY `uq_event_id` (`id`),
  UNIQUE KEY `uq_event_transition` (`meeting_id`,`event_type`,`dedupe_key`),
  KEY `idx_event_delivery` (`source_system`,`source_tenant_id`,`seq`),
  KEY `idx_event_link` (`link_id`),
  CONSTRAINT `fk_event_link` FOREIGN KEY (`link_id`)
    REFERENCES `external_meeting_links` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `external_meeting_invitations` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `link_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `external_invitation_ref` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `participant_kind` enum('internal','guest') COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_user_id` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `email` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `invite_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `request_fingerprint` char(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` enum('active','revoked') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'active',
  `created_by_source_user_id` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `revoked_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_external_invitation` (`link_id`,`external_invitation_ref`),
  KEY `idx_invitation_invite` (`invite_id`),
  KEY `idx_invitation_status` (`link_id`,`status`),
  CONSTRAINT `fk_invitation_link` FOREIGN KEY (`link_id`)
    REFERENCES `external_meeting_links` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
