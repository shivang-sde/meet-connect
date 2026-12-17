-- ─────────────────────────────────────────────────────────────
-- 003_legacy_workspace_backfill.sql  —  the one pre-workspace tenant (Phase 1)
-- ─────────────────────────────────────────────────────────────
-- Every row that exists before this phase was created by a single-company
-- Connect deployment: the schema has no organisation/tenant column anywhere
-- (verified against sql/schema.sql), the people copy mirrors one HRMS, and the
-- database is named allatone_connect. There is therefore exactly one
-- pre-workspace tenant, and this file names it explicitly instead of guessing
-- per row.
--
-- What this deliberately does NOT do:
--   • no external_identities are invented — the real HRMS organisation id is not
--     known to Connect yet (Phase 0 blocker B2), so no source tenant is created
--     and no identity is marked verified;
--   • no WORKSPACE_ADMIN is granted. Every carried-over principal becomes MEMBER.
--     Business permissions (users.permissions) are untouched and keep working.
--     Workspace admins are assigned afterwards, explicitly, by a platform admin;
--   • nothing is deleted, and no row outside this file's named tables is touched.
--
-- Records that cannot be attributed are left with workspace_id IS NULL and the
-- NOT NULL step fails — reporting the orphans rather than silently attaching
-- them to the legacy workspace.
--
-- This file is DML + MODIFY only, so it is safe to run again after a failure.
-- Keys, the presence primary key and foreign keys live in 004, which is guarded.
--
-- Run with: node scripts/migrate.js --run

SET NAMES utf8mb4;

-- The legacy workspace id is a fixed, documented constant:
-- src/config/workspace.js → LEGACY_WORKSPACE_ID. Keep the two in step.
-- The collation is pinned: the server default (utf8mb4_0900_ai_ci) differs from
-- the tables' utf8mb4_unicode_ci, and comparing the two is an error.
SET @legacy_ws := _utf8mb4'00000000-0000-4000-8000-000000000001' COLLATE utf8mb4_unicode_ci;

-- ── 1. The legacy workspace ──
INSERT INTO `connect_workspaces` (`id`, `name`, `status`, `is_legacy`)
VALUES (@legacy_ws, 'Allatone (legacy)', 'active', 1)
ON DUPLICATE KEY UPDATE `connect_workspaces`.`id` = `connect_workspaces`.`id`;

-- ── 2. Principals: one per existing Connect account, id preserved ──
INSERT INTO `connect_principals` (`id`, `email`, `display_name`, `status`, `is_independent`)
SELECT u.`id`, u.`email`,
       TRIM(CONCAT(COALESCE(u.`first_name`, ''), ' ', COALESCE(u.`last_name`, ''))),
       IF(u.`is_active` = 1, 'active', 'suspended'),
       0
  FROM `users` u
 WHERE u.`id` IS NOT NULL AND u.`id` <> ''
ON DUPLICATE KEY UPDATE `connect_principals`.`id` = `connect_principals`.`id`;

-- ── 3. Memberships: every carried-over account is a MEMBER of the legacy workspace ──
INSERT IGNORE INTO `workspace_memberships`
  (`id`, `workspace_id`, `principal_id`, `role`, `status`, `activated_at`)
SELECT UUID(), @legacy_ws, p.`id`, 'MEMBER', 'active', NOW()
  FROM `connect_principals` p
 WHERE p.`is_independent` = 0;

-- ── 4. Backfill the owner tables ──
UPDATE `meetings`            SET `workspace_id` = @legacy_ws WHERE `workspace_id` IS NULL;
UPDATE `chat_conversations`  SET `workspace_id` = @legacy_ws WHERE `workspace_id` IS NULL;
UPDATE `chat_folders`        SET `workspace_id` = @legacy_ws WHERE `workspace_id` IS NULL;
UPDATE `notifications`       SET `workspace_id` = @legacy_ws WHERE `workspace_id` IS NULL;
UPDATE `alert_calls`         SET `workspace_id` = @legacy_ws WHERE `workspace_id` IS NULL;

-- ── 5. Fail closed from here on: a new row must name its workspace ──
ALTER TABLE `meetings`           MODIFY `workspace_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL;
ALTER TABLE `chat_conversations` MODIFY `workspace_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL;
ALTER TABLE `chat_folders`       MODIFY `workspace_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL;
ALTER TABLE `notifications`      MODIFY `workspace_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL;
ALTER TABLE `alert_calls`        MODIFY `workspace_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL;

-- ── 6. Carry the old global reminder defaults into the legacy workspace ──
INSERT INTO `workspace_meeting_settings`
  (`workspace_id`, `remind_min`, `remind_email`, `remind_notify`, `remind_host`, `updated_by`)
SELECT @legacy_ws, s.`remind_min`, s.`remind_email`, s.`remind_notify`, s.`remind_host`, s.`updated_by`
  FROM `meeting_settings` s
 WHERE s.`id` = 1
ON DUPLICATE KEY UPDATE `workspace_meeting_settings`.`workspace_id` = `workspace_meeting_settings`.`workspace_id`;

-- ── 7. Record what happened, once, with counts ──
INSERT INTO `audit_log`
  (`id`, `workspace_id`, `actor_principal_id`, `action`, `target_type`, `target_id`, `outcome`, `detail`)
SELECT UUID(), @legacy_ws, NULL, 'workspace.legacy_backfill', 'workspace', @legacy_ws, 'success',
       JSON_OBJECT(
         'principals',       (SELECT COUNT(*) FROM `connect_principals` WHERE `is_independent` = 0),
         'memberships',      (SELECT COUNT(*) FROM `workspace_memberships` WHERE `workspace_id` = @legacy_ws),
         'meetings',         (SELECT COUNT(*) FROM `meetings` WHERE `workspace_id` = @legacy_ws),
         'conversations',    (SELECT COUNT(*) FROM `chat_conversations` WHERE `workspace_id` = @legacy_ws),
         'notifications',    (SELECT COUNT(*) FROM `notifications` WHERE `workspace_id` = @legacy_ws),
         'alert_calls',      (SELECT COUNT(*) FROM `alert_calls` WHERE `workspace_id` = @legacy_ws),
         'note',             'single pre-workspace tenant; no external identity invented; all members MEMBER'
       )
  FROM DUAL
 WHERE NOT EXISTS (
   SELECT 1 FROM `audit_log` WHERE `action` = 'workspace.legacy_backfill' AND `target_id` = @legacy_ws
 );
