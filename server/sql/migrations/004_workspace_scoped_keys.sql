-- ─────────────────────────────────────────────────────────────
-- 004_workspace_scoped_keys.sql  —  keys and FKs that depend on the backfill
-- ─────────────────────────────────────────────────────────────
-- Split out of 003 on purpose: these are the only statements that cannot be
-- repeated verbatim (DROP INDEX / ADD CONSTRAINT). Each one is guarded against
-- information_schema, so a run that fails halfway can simply be run again —
-- this repo's migrate.js has no transaction around a migration file.
--
-- What changes:
--   • chat_conversations.project_id: one project chat per project → per workspace
--     (chat_conversations.uq_chat_direct stays global: direct_key is built from
--      two principal UUIDs, which cannot collide across workspaces)
--   • meetings.code STAYS globally unique on purpose. A guest's join link is the
--     short code and nothing else (the tokenised guest link is Phase 5 work), and
--     a guest has no workspace context — if two workspaces could both hold
--     `abc-defg-hij`, an invitation would be ambiguous. The workspace index is
--     still added so scoped lookups stay cheap.
--   • every workspace-owned root gets a foreign key back to connect_workspaces
--
-- user_presence keeps its (user_id) primary key: presence is one state per
-- person, and it is kept from crossing workspaces when it is published.
--
-- Run with: node scripts/migrate.js --run

SET NAMES utf8mb4;

-- ── meetings.code stays unique across the whole deployment (see the note above) ──
SET @sql := (SELECT IF(EXISTS(SELECT 1 FROM information_schema.statistics
                WHERE table_schema = DATABASE() AND table_name = 'meetings' AND index_name = 'uq_meeting_code_ws'),
             'ALTER TABLE `meetings` DROP INDEX `uq_meeting_code_ws`', 'DO 0'));
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

SET @sql := (SELECT IF(NOT EXISTS(SELECT 1 FROM information_schema.statistics
                WHERE table_schema = DATABASE() AND table_name = 'meetings' AND index_name = 'uq_meeting_code'),
             'ALTER TABLE `meetings` ADD UNIQUE KEY `uq_meeting_code` (`code`)', 'DO 0'));
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

SET @sql := (SELECT IF(NOT EXISTS(SELECT 1 FROM information_schema.statistics
                WHERE table_schema = DATABASE() AND table_name = 'meetings' AND index_name = 'idx_meeting_code_ws'),
             'ALTER TABLE `meetings` ADD KEY `idx_meeting_code_ws` (`workspace_id`,`code`)', 'DO 0'));
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- ── chat_conversations: one project conversation per workspace ──
SET @sql := (SELECT IF(EXISTS(SELECT 1 FROM information_schema.statistics
                WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND index_name = 'uq_chat_project'),
             'ALTER TABLE `chat_conversations` DROP INDEX `uq_chat_project`', 'DO 0'));
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

SET @sql := (SELECT IF(NOT EXISTS(SELECT 1 FROM information_schema.statistics
                WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND index_name = 'uq_chat_project_ws'),
             'ALTER TABLE `chat_conversations` ADD UNIQUE KEY `uq_chat_project_ws` (`workspace_id`,`project_id`)', 'DO 0'));
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- ── Foreign keys back to the workspace ──
SET @sql := (SELECT IF(NOT EXISTS(SELECT 1 FROM information_schema.table_constraints
                WHERE table_schema = DATABASE() AND table_name = 'meetings' AND constraint_name = 'fk_meeting_workspace'),
             'ALTER TABLE `meetings` ADD CONSTRAINT `fk_meeting_workspace` FOREIGN KEY (`workspace_id`) REFERENCES `connect_workspaces` (`id`) ON DELETE RESTRICT', 'DO 0'));
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

SET @sql := (SELECT IF(NOT EXISTS(SELECT 1 FROM information_schema.table_constraints
                WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND constraint_name = 'fk_chat_conv_workspace'),
             'ALTER TABLE `chat_conversations` ADD CONSTRAINT `fk_chat_conv_workspace` FOREIGN KEY (`workspace_id`) REFERENCES `connect_workspaces` (`id`) ON DELETE RESTRICT', 'DO 0'));
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

SET @sql := (SELECT IF(NOT EXISTS(SELECT 1 FROM information_schema.table_constraints
                WHERE table_schema = DATABASE() AND table_name = 'chat_folders' AND constraint_name = 'fk_chat_folders_workspace'),
             'ALTER TABLE `chat_folders` ADD CONSTRAINT `fk_chat_folders_workspace` FOREIGN KEY (`workspace_id`) REFERENCES `connect_workspaces` (`id`) ON DELETE RESTRICT', 'DO 0'));
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

SET @sql := (SELECT IF(NOT EXISTS(SELECT 1 FROM information_schema.table_constraints
                WHERE table_schema = DATABASE() AND table_name = 'notifications' AND constraint_name = 'fk_notif_workspace'),
             'ALTER TABLE `notifications` ADD CONSTRAINT `fk_notif_workspace` FOREIGN KEY (`workspace_id`) REFERENCES `connect_workspaces` (`id`) ON DELETE RESTRICT', 'DO 0'));
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

SET @sql := (SELECT IF(NOT EXISTS(SELECT 1 FROM information_schema.table_constraints
                WHERE table_schema = DATABASE() AND table_name = 'alert_calls' AND constraint_name = 'fk_alert_calls_workspace'),
             'ALTER TABLE `alert_calls` ADD CONSTRAINT `fk_alert_calls_workspace` FOREIGN KEY (`workspace_id`) REFERENCES `connect_workspaces` (`id`) ON DELETE RESTRICT', 'DO 0'));
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

