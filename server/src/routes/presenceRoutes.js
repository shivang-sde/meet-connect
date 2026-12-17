// src/routes/presenceRoutes.js  —  /api/presence: my own status (others' come over the live connection)
const express = require('express');
const { authenticate } = require('../middleware/auth');
const { requireWorkspace } = require('../middleware/workspace');
const presence = require('../services/presence');

const router = express.Router();
router.use(authenticate);
router.use(requireWorkspace);

router.get('/me', (req, res) => res.json({ success: true, data: presence.mine(req.user.userId) }));

router.put('/me', async (req, res, next) => {
  try {
    const r = await presence.setMine(req.user.userId, req.body?.status || null, req.body?.until || null);
    if (r.error) return res.status(400).json({ success: false, message: r.error });
    res.json({ success: true, data: r.data });
  } catch (err) { next(err); }
});

module.exports = router;
