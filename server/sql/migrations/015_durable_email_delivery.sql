-- Phase 2I: Durable meeting email delivery.
-- Additive migration: creates a notification delivery tracking table.
-- Does not modify existing tables or data.

CREATE TABLE IF NOT EXISTS `email_delivery_records` (
  `id` varchar(36) NOT NULL,
  `meeting_id` varchar(36) DEFAULT NULL,
  `notification_type` varchar(64) NOT NULL,
  `recipient_ref` varchar(255) NOT NULL COMMENT 'Masked recipient reference (never full email in logs)',
  `payload_json` text DEFAULT NULL COMMENT 'JSON-encoded email parameters for worker delivery',
  `idempotency_key` varchar(128) NOT NULL,
  `status` enum('PENDING','PROCESSING','SENT','RETRY_PENDING','FAILED') NOT NULL DEFAULT 'PENDING',
  `attempt_count` int unsigned NOT NULL DEFAULT 0,
  `max_attempts` int unsigned NOT NULL DEFAULT 5,
  `next_retry_at` datetime DEFAULT NULL,
  `last_failure_category` varchar(64) DEFAULT NULL,
  `last_error_message` varchar(500) DEFAULT NULL,
  `smtp_accepted_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_idempotency_key` (`idempotency_key`),
  KEY `idx_status_next_retry` (`status`, `next_retry_at`),
  KEY `idx_meeting_id` (`meeting_id`),
  KEY `idx_created_at` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `email_delivery_workers` (
  `worker_id` varchar(64) NOT NULL,
  `started_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `last_heartbeat` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `status` enum('active','stopped') NOT NULL DEFAULT 'active',
  PRIMARY KEY (`worker_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;