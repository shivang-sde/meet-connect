-- ── Desktop SSO (Phase 4) ──────────────────────────────────────
-- Opaque authorization-code flow between Connect Electron and the
-- HRMS/CRM source applications. Additive only; no existing table changes.

CREATE TABLE IF NOT EXISTS `desktop_auth_attempts` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_system` enum('HRMS','CRM') NOT NULL,
  `state_hash` char(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `user_code_hash` char(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `code_challenge` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `code_challenge_method` varchar(10) COLLATE utf8mb4_unicode_ci NOT NULL,
  `redirect_uri` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` enum('pending','code_issued','completed','cancelled','expired','failed') NOT NULL,
  `user_code_failure_count` int NOT NULL DEFAULT 0,
  `pkce_failure_count` int NOT NULL DEFAULT 0,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `expires_at` timestamp NOT NULL,
  `bound_at` timestamp NULL DEFAULT NULL,
  `approved_at` timestamp NULL DEFAULT NULL,
  `code_issued_at` timestamp NULL DEFAULT NULL,
  `completed_at` timestamp NULL DEFAULT NULL,
  `recovery_used_at` timestamp NULL DEFAULT NULL,
  `session_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `principal_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `workspace_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_desktop_auth_attempts_status_expires` (`status`,`expires_at`),
  KEY `idx_desktop_auth_attempts_session` (`session_id`),
  CONSTRAINT `fk_desktop_auth_attempts_session`
    FOREIGN KEY (`session_id`) REFERENCES `auth_sessions` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `desktop_auth_codes` (
  `code_hash` char(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `attempt_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_system` enum('HRMS','CRM') NOT NULL,
  `expires_at` timestamp NOT NULL,
  `used_at` timestamp NULL DEFAULT NULL,
  `used_ip` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `status` enum('issued','used','expired','revoked') NOT NULL,
  PRIMARY KEY (`code_hash`),
  UNIQUE KEY `uq_desktop_auth_codes_attempt` (`attempt_id`),
  KEY `idx_desktop_auth_codes_status_expires` (`status`,`expires_at`),
  CONSTRAINT `fk_desktop_auth_codes_attempt`
    FOREIGN KEY (`attempt_id`) REFERENCES `desktop_auth_attempts` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO schema_migrations (name) VALUES ('017_desktop_auth.sql');