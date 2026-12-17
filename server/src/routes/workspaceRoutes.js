// ─────────────────────────────────────────────────────────────
// src/routes/workspaceRoutes.js  —  /api/workspaces
// ─────────────────────────────────────────────────────────────
// Everything here is scoped to a workspace the caller actively belongs to.
// The :id in the path is verified by inWorkspace() — the workspace selected in
// the token is irrelevant to these routes, and a workspace the caller is not a
// member of answers 404.
// ─────────────────────────────────────────────────────────────

const { Router } = require('express');
const { authenticate } = require('../middleware/auth');
const { inWorkspace } = require('../middleware/workspace');
const { WORKSPACE_ROLES } = require('../config/workspace');
const c = require('../controllers/workspaceController');

const router = Router();
router.use(authenticate);

router.get('/', c.mine);

router.get('/:id', inWorkspace(), c.one);
router.get('/:id/members', inWorkspace(), c.members);
router.get('/:id/settings/meetings', inWorkspace(), c.getMeetingSettings);
router.put('/:id/settings/meetings', inWorkspace(), c.saveMeetingSettings);

// workspace administration
const admin = inWorkspace('id', WORKSPACE_ROLES.WORKSPACE_ADMIN);
router.patch('/:id', admin, c.rename);
router.get('/:id/sources', admin, c.sources);
router.post('/:id/sources', admin, c.linkSource);
router.delete('/:id/sources/:linkId', admin, c.unlinkSource);
router.post('/:id/members', admin, c.addMember);
router.patch('/:id/members/:principalId', admin, c.updateMember);
router.delete('/:id/members/:principalId', admin, c.removeMember);

module.exports = router;
