// /api/auth — signing in to Allatone Connect (controllers/authController.js)
const express = require('express');
const rateLimit = require('express-rate-limit');
const c = require('../controllers/authController');
const { authenticate } = require('../middleware/auth');

const router = express.Router();
// HRMS locks the account after 5 wrong passwords; this only slows down floods from one address
const tries = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Too many sign-in attempts — wait a few minutes' } });

router.post('/login', tries, c.login);
router.post('/refresh', c.refresh);
router.post('/logout', c.logout);
router.get('/me', authenticate, c.me);
// Which workspaces this principal may enter, and the one it is working in
router.get('/workspaces', authenticate, c.listWorkspaces);
router.post('/workspace', authenticate, c.selectWorkspace);

// Forgot password: the password lives in HRMS — its own reset steps (email code → new password),
// passed straight through (the person's address goes along for HRMS's limits)
router.post('/forgot-password/:step(request-otp|verify-otp|reset-password)', tries, async (req, res, next) => {
  try {
    const base = String(process.env.HRMS_API_URL || 'http://hrms_service:3000').replace(/\/$/, '');
    const r = await fetch(`${base}/api/auth/forgot-password/${req.params.step}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': req.ip || '' }, body: JSON.stringify(req.body || {}),
    });
    res.status(r.status).json(await r.json().catch(() => ({ success: false, message: 'Couldn’t reach Sellspark HRMS — try again in a minute' })));
  } catch (e) { res.status(503).json({ success: false, message: 'Couldn’t reach Sellspark HRMS — try again in a minute' }); }
});

module.exports = router;
