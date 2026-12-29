const express = require('express');
const rateLimit = require('express-rate-limit');
const c = require('../controllers/desktopAuthController');
const { requireService } = require('../middleware/serviceAuth');
const credentials = require('../services/integrationCredentialService');

const router = express.Router();

const ipLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Too many requests' } });
const strictLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Too many requests' } });

router.post('/start', ipLimit, c.start);
router.post('/verify-attempt', ipLimit, requireService({ scope: credentials.SCOPES.DESKTOP_AUTH }), c.verifyAttempt);
router.post('/complete', ipLimit, requireService({ scope: credentials.SCOPES.DESKTOP_AUTH }), c.complete);
router.post('/exchange', strictLimit, c.exchange);
router.post('/recover', strictLimit, c.recover);
router.post('/cancel', ipLimit, c.cancel);
router.post('/status', ipLimit, c.status);

module.exports = router;