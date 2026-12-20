// ─────────────────────────────────────────────────────────────
// src/routes/adminRoutes.js  —  /api/admin (platform provisioning)
// ─────────────────────────────────────────────────────────────
// Platform administration is not a workspace role: it is the
// connect_principals.is_platform_admin flag, set by scripts/bootstrap-admin.js
// or by another platform admin. There is deliberately no HTTP route that grants
// it to a brand-new self-registered account, because there is no public signup.
// ─────────────────────────────────────────────────────────────

const { Router } = require('express');
const rateLimit = require('express-rate-limit');
const { authenticate } = require('../middleware/auth');
const { requirePlatformAdmin } = require('../middleware/workspace');
const c = require('../controllers/workspaceController');
const crm = require('../controllers/crmAdminController');
const cmc = require('../controllers/companyMappingController');

const router = Router();

// Provisioning is rare and powerful — keep a small ceiling on it.
const limited = rateLimit({
  windowMs: 15 * 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many administration requests — wait a few minutes' },
});

router.use(authenticate, requirePlatformAdmin, limited);

router.get('/workspaces', c.adminListWorkspaces);
router.post('/workspaces', c.adminCreateWorkspace);
router.get('/workspaces/:id', c.adminOneWorkspace);

router.get('/source-tenants', c.adminListSources);

// CRM integration visibility (Phase 3.5) — read-only, and no access is granted
// by any of these views.
router.get('/crm/source-tenants', crm.listSourceTenants);
router.get('/crm/identities', crm.listIdentities);
router.get('/crm/sync-batches', crm.listSyncBatches);
router.get('/crm/discrepancies', crm.listDiscrepancies);
router.get('/principals', crm.searchPrincipals);
router.delete('/crm/source-tenants/:linkId', crm.unlinkSourceTenant);

// CRM source tenant registration
router.post('/source-tenants/crm', c.adminRegisterCrmSourceTenant);

// Link CRM source tenant to existing workspace
router.post('/workspaces/:workspaceId/source-tenants/crm', c.adminLinkCrmSourceTenant);

// Register a CRM identity against an existing principal
router.post('/principals/:principalId/identities/crm', c.adminRegisterCrmIdentity);

router.post('/principals', c.adminCreatePrincipal);
router.get('/principals/:id', c.adminGetPrincipal);
router.patch('/principals/:id', c.adminUpdatePrincipal);
router.post('/principals/:id/identities', c.adminLinkIdentity);
router.patch('/identities/:id', c.adminVerifyIdentity);
router.delete('/identities/:id', c.adminRemoveIdentity);

router.get('/audit', c.adminAudit);

// Company mapping (explicit, auditable HRMS+CRM → one workspace)
router.get('/company-mappings', cmc.list);
router.post('/company-mappings', cmc.create);
router.get('/company-mappings/:id', cmc.getOne);
router.post('/company-mappings/:id/verify', cmc.verify);
router.post('/company-mappings/:id/revoke', cmc.revoke);
router.post('/company-mappings/:id/workspace', cmc.linkWorkspace);
router.post('/company-mappings/:id/source', cmc.linkSource);
router.post('/company-mappings/:id/correct', cmc.correct);
router.get('/company-mappings/:id/sync-status', cmc.syncStatus);
router.post('/company-mappings/:id/sync', cmc.retrySync);

module.exports = router;
