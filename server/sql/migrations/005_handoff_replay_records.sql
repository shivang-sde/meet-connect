-- 005_handoff_replay_records.sql — single-use replay protection for HRMS handoff jtis
-- Atomic consumption enforced by PRIMARY KEY on jti.

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `handoff_replay_records` (
  `jti` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `sub` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `tenant` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `consumed_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `expires_at` datetime NOT NULL,
  PRIMARY KEY (`jti`),
  KEY `idx_handoff_replay_expires` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
