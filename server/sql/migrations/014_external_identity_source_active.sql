-- Phase 2D.2: track whether each source still reports an identity as active.
-- A shared principal is preserved while at least one verified source identity
-- is still active, and suspended only when every source reports inactive.
ALTER TABLE `external_identities`
  ADD COLUMN `source_active` tinyint(1) NOT NULL DEFAULT 1
  AFTER `verification_status`;

CREATE INDEX `idx_ext_principal_active` ON `external_identities` (`principal_id`, `source_active`);