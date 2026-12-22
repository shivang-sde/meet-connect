-- Phase 2K: meeting recording retention, expiry and audit support.
-- Additive only. Does not drop existing data.

-- 1. Move through VARCHAR so old/new case-insensitive ENUM values do not collide.
ALTER TABLE `meeting_recordings`
  MODIFY `status` VARCHAR(32) NOT NULL DEFAULT 'REQUESTED';

-- 2. Move old status values to the new vocabulary.
UPDATE `meeting_recordings` SET `status` = 'REQUESTED' WHERE `status` IN ('starting', 'REQUESTED');
UPDATE `meeting_recordings` SET `status` = 'RECORDING' WHERE `status` IN ('recording', 'RECORDING');
UPDATE `meeting_recordings` SET `status` = 'PROCESSING' WHERE `status` IN ('processing', 'PROCESSING');
UPDATE `meeting_recordings` SET `status` = 'AVAILABLE' WHERE `status` IN ('ready', 'AVAILABLE');
UPDATE `meeting_recordings` SET `status` = 'FAILED' WHERE `status` IN ('failed', 'FAILED');
UPDATE `meeting_recordings` SET `status` = 'DELETED' WHERE `status` IN ('deleted', 'DELETED');

-- 3. Restrict the column to the Phase 2K vocabulary.
ALTER TABLE `meeting_recordings`
  MODIFY `status` ENUM('REQUESTED','RECORDING','PROCESSING','AVAILABLE','FAILED','EXPIRED','DELETED')
  NOT NULL DEFAULT 'REQUESTED';

-- 4. Retention / storage / deletion tracking columns.
ALTER TABLE `meeting_recordings`
  ADD COLUMN `workspace_id` char(36) NULL AFTER `meeting_id`,
  ADD COLUMN `available_at` datetime NULL,
  ADD COLUMN `expires_at` datetime NULL,
  ADD COLUMN `expired_at` datetime NULL,
  ADD COLUMN `retention_hours` int unsigned NOT NULL DEFAULT 72,
  ADD COLUMN `storage_provider` varchar(16) NOT NULL DEFAULT 'local',
  ADD COLUMN `storage_key` varchar(500) NULL,
  ADD COLUMN `delete_attempts` int unsigned NOT NULL DEFAULT 0,
  ADD COLUMN `last_delete_error` varchar(500) NULL,
  ADD COLUMN `reminder_sent_at` datetime NULL,
  ADD COLUMN `download_revoked_at` datetime NULL;

-- 5. Backfill workspace ownership from the meeting.
UPDATE `meeting_recordings` r
  INNER JOIN `meetings` m ON m.id = r.meeting_id
  SET r.workspace_id = m.workspace_id
  WHERE r.workspace_id IS NULL;

-- 6. Helpful indexes for expiry and workspace isolation.
ALTER TABLE `meeting_recordings`
  ADD KEY `idx_workspace_status` (`workspace_id`, `status`),
  ADD KEY `idx_expires_at` (`expires_at`),
  ADD KEY `idx_meeting_status` (`meeting_id`, `status`);

-- 7. Timestamped audit trail for recording actions.
CREATE TABLE IF NOT EXISTS `meeting_recording_events` (
  `id` char(36) NOT NULL,
  `recording_id` char(36) DEFAULT NULL,
  `meeting_id` char(36) NOT NULL,
  `workspace_id` char(36) DEFAULT NULL,
  `actor_user_id` char(36) DEFAULT NULL,
  `event_type` varchar(64) NOT NULL,
  `details_json` text DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_recording` (`recording_id`),
  KEY `idx_meeting` (`meeting_id`),
  KEY `idx_workspace` (`workspace_id`),
  KEY `idx_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
