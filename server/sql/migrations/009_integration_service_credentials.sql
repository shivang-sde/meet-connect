-- ─────────────────────────────────────────────────────────────
-- 009_integration_service_credentials.sql — service-to-service credentials (Phase 5.1)
-- ─────────────────────────────────────────────────────────────
-- Purely additive. No existing table, row, index or behaviour is touched.
--
-- A credential belongs to ONE source system (HRMS or CRM) and may be bound to
-- ONE source tenant. It carries explicit scopes. It grants service identity
-- only: a valid credential never creates or grants a workspace, a principal,
-- an external identity, a membership or a meeting participant.
--
-- Stored: a public key id (not secret) and a one-way hash of the secret. The
-- plaintext secret is never stored, logged or returned by any API.
--
--   source_tenant_id  NULL → the credential may act for any tenant of its
--                     source system; the tenant is then taken from the
--                     X-Connect-Source-Tenant header and must resolve to a
--                     registered source tenant at use time.
--                     Set  → the credential is bound to that tenant and a
--                     request for another tenant is refused.
--   status            active | revoked | disabled. All non-active states fail
--                     closed.
--   rotated_from      the credential this one replaced (audit trail only).
-- ─────────────────────────────────────────────────────────────

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `integration_service_credentials` (
  `id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `key_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_system` enum('HRMS','CRM') COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_tenant_id` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `label` varchar(120) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `secret_hash` char(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` enum('active','revoked','disabled') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'active',
  `expires_at` datetime DEFAULT NULL,
  `rotated_from` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `last_used_at` datetime DEFAULT NULL,
  `revoked_at` datetime DEFAULT NULL,
  `created_by` char(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_integration_key_id` (`key_id`),
  KEY `idx_integration_source` (`source_system`,`status`),
  KEY `idx_integration_tenant` (`source_system`,`source_tenant_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `integration_service_credential_scopes` (
  `credential_id` char(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `scope` varchar(80) COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`credential_id`,`scope`),
  CONSTRAINT `fk_integration_scope_credential` FOREIGN KEY (`credential_id`)
    REFERENCES `integration_service_credentials` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
