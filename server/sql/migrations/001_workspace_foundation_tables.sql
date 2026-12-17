-- ─────────────────────────────────────────────────────────────
-- 001_workspace_foundation_tables.sql  —  Allatone Connect workspaces (Phase 1)
-- ─────────────────────────────────────────────────────────────
-- Adds the workspace foundation. Purely additive: no existing table, column,
-- index or row is touched by this file.
--
--   connect_workspaces        a Connect workspace (independent of HRMS org / CRM tenant ids)
--   source_tenants            an explicitly registered HRMS or CRM tenant
--   workspace_source_links    which source tenants a workspace is linked to
--   connect_principals        Connect-owned people/accounts
--   external_identities       verified mapping of a source account to a principal
--   workspace_memberships     the right to enter a workspace, with a per-workspace role
--   auth_sessions             Connect-owned sessions (hashed refresh tokens)
--   audit_log                 administrative and security actions
--   workspace_meeting_settings reminder defaults per workspace
--
-- Run with: node scripts/migrate.js --run   (once; recorded in schema_migrations)
-- Rollback: application-level only — keep these tables and their data.

SET NAMES utf8mb4;

-- ── Workspaces ──
CREATE TABLE IF NOT EXISTS `connect_workspaces` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `name` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` enum('active','suspended','archived') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'active',
  `is_legacy` tinyint(1) NOT NULL DEFAULT '0',
  `created_by` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_ws_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── Source tenants (HRMS organisation / CRM tenant) ──
-- The external id is kept as text: HRMS organisations and CRM tenants do not
-- share a type or a namespace, and Connect must not assume one.
CREATE TABLE IF NOT EXISTS `source_tenants` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_system` enum('HRMS','CRM') COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_tenant_id` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` enum('active','inactive') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'active',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_source_tenant` (`source_system`,`source_tenant_id`),
  KEY `idx_source_tenant_status` (`source_system`,`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── Workspace ↔ source tenant ──
-- uq_source_owner: one source tenant belongs to at most one workspace, so a
-- second source can be linked to an existing workspace but can never silently
-- create a second workspace for the same tenant.
CREATE TABLE IF NOT EXISTS `workspace_source_links` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `workspace_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_tenant_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `linked_by` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `linked_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_ws_source` (`workspace_id`,`source_tenant_id`),
  UNIQUE KEY `uq_source_owner` (`source_tenant_id`),
  CONSTRAINT `fk_wsl_workspace` FOREIGN KEY (`workspace_id`) REFERENCES `connect_workspaces` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_wsl_tenant` FOREIGN KEY (`source_tenant_id`) REFERENCES `source_tenants` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── Principals (Connect-owned accounts) ──
-- A principal is not an HRMS user and not a CRM user. For accounts carried over
-- from before workspaces, `id` is kept equal to the old Connect `users.id`
-- (see 003) so existing content and sessions keep resolving. That preservation
-- is a compatibility choice only — it is not an identity verification and it
-- grants no membership.
CREATE TABLE IF NOT EXISTS `connect_principals` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `email` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `display_name` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT '',
  `status` enum('active','suspended','disabled') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'active',
  `is_independent` tinyint(1) NOT NULL DEFAULT '0',   -- own password, no HRMS/CRM account behind it
  `is_platform_admin` tinyint(1) NOT NULL DEFAULT '0',-- platform operator; NOT a workspace role
  `password_hash` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `password_set_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_cp_email` (`email`),
  KEY `idx_cp_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── External identities ──
-- Unverified by default. Nothing except verification_status='verified' may be
-- treated as an authenticated source identity, and no mapping grants membership.
-- uq_ext_principal_tenant: one principal can hold at most one mapping per source
-- tenant, so two source accounts are never silently merged into one principal.
CREATE TABLE IF NOT EXISTS `external_identities` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_tenant_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_user_id` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  `principal_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `verification_status` enum('pending','verified','revoked') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
  `verification_method` varchar(60) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `verified_at` datetime DEFAULT NULL,
  `verified_by` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_ext_identity` (`source_tenant_id`,`source_user_id`),
  UNIQUE KEY `uq_ext_principal_tenant` (`source_tenant_id`,`principal_id`),
  KEY `idx_ext_principal` (`principal_id`),
  CONSTRAINT `fk_ext_tenant` FOREIGN KEY (`source_tenant_id`) REFERENCES `source_tenants` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_ext_principal` FOREIGN KEY (`principal_id`) REFERENCES `connect_principals` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── Memberships ──
-- One row per (workspace, principal): the role belongs to this row, so the same
-- principal can be WORKSPACE_ADMIN in one workspace and MEMBER in another.
-- Only two workspace roles exist. Meeting host/cohost stay meeting-level.
CREATE TABLE IF NOT EXISTS `workspace_memberships` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `workspace_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `principal_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `role` enum('WORKSPACE_ADMIN','MEMBER') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'MEMBER',
  `status` enum('invited','active','suspended','revoked') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'invited',
  `invited_by` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `activated_at` datetime DEFAULT NULL,
  `revoked_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_membership` (`workspace_id`,`principal_id`),
  KEY `idx_membership_principal` (`principal_id`,`status`),
  KEY `idx_membership_workspace` (`workspace_id`,`status`),
  CONSTRAINT `fk_member_workspace` FOREIGN KEY (`workspace_id`) REFERENCES `connect_workspaces` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_member_principal` FOREIGN KEY (`principal_id`) REFERENCES `connect_principals` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── Connect-owned sessions ──
-- Refresh tokens are stored only as SHA-256 hashes. Rotation moves the current
-- hash to previous_token_hash; presenting that previous token again is reuse
-- and revokes the whole session.
CREATE TABLE IF NOT EXISTS `auth_sessions` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `principal_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `refresh_token_hash` char(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `previous_token_hash` char(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `workspace_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `ip_address` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `user_agent` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `expires_at` datetime NOT NULL,
  `rotated_at` datetime DEFAULT NULL,
  `revoked_at` datetime DEFAULT NULL,
  `revoked_reason` varchar(60) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_auth_session_hash` (`refresh_token_hash`),
  KEY `idx_auth_session_principal` (`principal_id`,`revoked_at`),
  KEY `idx_auth_session_previous` (`previous_token_hash`),
  CONSTRAINT `fk_auth_session_principal` FOREIGN KEY (`principal_id`) REFERENCES `connect_principals` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── Audit log ──
-- Deliberately has no foreign keys: an audit row must survive whatever it records.
CREATE TABLE IF NOT EXISTS `audit_log` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `workspace_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `actor_principal_id` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `action` varchar(80) COLLATE utf8mb4_unicode_ci NOT NULL,
  `target_type` varchar(40) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `target_id` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `outcome` enum('success','denied','failure') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'success',
  `detail` json DEFAULT NULL,
  `ip_address` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_audit_workspace` (`workspace_id`,`created_at`),
  KEY `idx_audit_action` (`action`,`created_at`),
  KEY `idx_audit_actor` (`actor_principal_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── Meeting reminder settings, per workspace ──
-- Wraps the old global meeting_settings row (id = 1) which stays in place
-- untouched; 003 copies those values into the legacy workspace.
CREATE TABLE IF NOT EXISTS `workspace_meeting_settings` (
  `workspace_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `remind_min` smallint NOT NULL DEFAULT '5',
  `remind_email` tinyint(1) NOT NULL DEFAULT '1',
  `remind_notify` tinyint(1) NOT NULL DEFAULT '1',
  `remind_host` tinyint(1) NOT NULL DEFAULT '1',
  `updated_by` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`workspace_id`),
  CONSTRAINT `fk_wms_workspace` FOREIGN KEY (`workspace_id`) REFERENCES `connect_workspaces` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
