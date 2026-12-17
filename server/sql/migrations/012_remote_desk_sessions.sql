-- ─────────────────────────────────────────────────────────────
-- 012_remote_desk_sessions.sql — Phase 5.6 (HRMS Remote Desk)
-- ─────────────────────────────────────────────────────────────
-- Purely additive. No existing table, column, index or row is touched.
--
--   remote_sessions        one row per HRMS-requested remote-support
--                          session. The LiveKit room is the existing
--                          meeting room for `meeting_id`
--                          (roomFor(workspace_id, meeting_id)); no media
--                          or room tables are duplicated here.
--   remote_session_events  append-only history HRMS can read with the
--                          remote.audit.read scope. audit_log keeps the
--                          same events for Connect administration.
--   remote_consent_replays one-time jti consumption for signed employee
--                          consent assertions (same idea as
--                          handoff_replay_records).
--
-- Consent is server-side state, not a client flag:
--   view_status    PENDING -> ACTIVE | REJECTED
--   control_status NONE -> PENDING -> ACTIVE | REJECTED | WITHDRAWN
-- Session status moves REQUESTED -> PENDING_EMPLOYEE_CONSENT ->
-- VIEW_ACTIVE <-> CONTROL_PENDING / CONTROL_ACTIVE, and terminally to
-- REJECTED, CONSENT_WITHDRAWN, ENDED, EXPIRED, TERMINATED or FAILED.
-- ─────────────────────────────────────────────────────────────

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `remote_sessions` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_system` enum('HRMS','CRM') COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_tenant_id` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_tenant_row_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `external_remote_ref` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `workspace_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `meeting_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `requester_source_user_id` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `requester_principal_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `employee_source_user_id` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `employee_principal_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `device_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` enum('REQUESTED','PENDING_EMPLOYEE_CONSENT','REJECTED','VIEW_ACTIVE','CONTROL_PENDING','CONTROL_ACTIVE','CONSENT_WITHDRAWN','ENDED','EXPIRED','TERMINATED','FAILED') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'REQUESTED',
  `view_status` enum('PENDING','ACTIVE','REJECTED','ENDED') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'PENDING',
  `control_status` enum('NONE','PENDING','ACTIVE','REJECTED','WITHDRAWN','ENDED') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'NONE',
  `requested_access` enum('view','control') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'view',
  `consent_expires_at` datetime DEFAULT NULL,
  `control_consent_expires_at` datetime DEFAULT NULL,
  `session_expires_at` datetime DEFAULT NULL,
  `view_granted_at` datetime DEFAULT NULL,
  `control_granted_at` datetime DEFAULT NULL,
  `control_grant_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `ended_at` datetime DEFAULT NULL,
  `end_reason` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_remote_session_ref` (`source_system`,`source_tenant_id`,`external_remote_ref`),
  KEY `idx_remote_session_workspace` (`workspace_id`,`status`),
  KEY `idx_remote_session_employee` (`employee_principal_id`,`status`),
  KEY `idx_remote_session_requester` (`requester_principal_id`,`status`),
  KEY `idx_remote_session_tenant_status` (`source_tenant_row_id`,`status`),
  KEY `idx_remote_session_meeting` (`meeting_id`),
  CONSTRAINT `fk_remote_session_tenant` FOREIGN KEY (`source_tenant_row_id`)
    REFERENCES `source_tenants` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `remote_session_events` (
  `seq` bigint NOT NULL AUTO_INCREMENT,
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `session_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `workspace_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_system` enum('HRMS','CRM') COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_tenant_id` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `actor_principal_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `actor_kind` varchar(30) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'service',
  `event_type` varchar(60) COLLATE utf8mb4_unicode_ci NOT NULL,
  `outcome` varchar(30) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'success',
  `detail` json DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`seq`),
  UNIQUE KEY `uq_remote_event_id` (`id`),
  KEY `idx_remote_event_session` (`session_id`,`seq`),
  KEY `idx_remote_event_tenant` (`source_system`,`source_tenant_id`,`seq`),
  CONSTRAINT `fk_remote_event_session` FOREIGN KEY (`session_id`)
    REFERENCES `remote_sessions` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `remote_consent_replays` (
  `jti` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `session_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `sub` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `tenant` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `expires_at` datetime NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`jti`),
  KEY `idx_remote_consent_replay_expires` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
