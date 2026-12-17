-- ─────────────────────────────────────────────────────────────
-- 002_workspace_columns.sql  —  workspace scope on the root tables (Phase 1)
-- ─────────────────────────────────────────────────────────────
-- Only tables that OWN workspace data get a workspace_id:
--
--   meetings              (meeting root; invites, attendance, messages, notes,
--                          recordings, knocks are reached through meeting_id)
--   chat_conversations    (conversation root; members, messages, attachments,
--                          reactions, read marks, calls, folders items through it)
--   chat_folders          (a person's folders are per workspace)
--   notifications         (Connect activity)
--   alert_calls           (alert-call root; targets through alert_call_id)
--
-- user_presence is deliberately NOT given a workspace column: a person has one
-- availability (in a call, in a meeting, away), not one per workspace. Presence
-- isolation is enforced where it is delivered — only people who share a
-- workspace receive it (services/chatRealtime.js emitPresence).
--
-- The HRMS mirror tables (users, employee_profiles, client_companies,
-- client_users, projects, project_members, tickets, leave_requests) are left
-- exactly as they are: they are refreshed wholesale by services/directory.js
-- and becoming workspace-owned is Phase 2 work (directory sync / lifecycle).
--
-- Columns are added NULL on purpose. 003 backfills them and only then applies
-- NOT NULL, so this migration can never fail on a populated table.
--
-- Run with: node scripts/migrate.js --run

SET NAMES utf8mb4;

ALTER TABLE `meetings`
  ADD COLUMN `workspace_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `id`,
  ADD KEY `idx_meeting_workspace` (`workspace_id`,`starts_at`);

ALTER TABLE `chat_conversations`
  ADD COLUMN `workspace_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `id`,
  ADD KEY `idx_chat_conv_workspace` (`workspace_id`,`last_message_at`);

ALTER TABLE `chat_folders`
  ADD COLUMN `workspace_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `id`,
  ADD KEY `idx_chat_folders_workspace` (`workspace_id`,`user_id`);

ALTER TABLE `notifications`
  ADD COLUMN `workspace_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `id`,
  ADD KEY `idx_notif_workspace` (`workspace_id`,`created_at`);

ALTER TABLE `alert_calls`
  ADD COLUMN `workspace_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `id`,
  ADD KEY `idx_alert_calls_workspace` (`workspace_id`,`status`);
