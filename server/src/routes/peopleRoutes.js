// ─────────────────────────────────────────────────────────────
// src/routes/peopleRoutes.js  —  /api/people/:id/photo
// ─────────────────────────────────────────────────────────────
// Profile photos live in HRMS. Connect fetches one the first time it's shown and keeps
// it in memory for 30 minutes (a new photo in HRMS changes photo_rev → fetched again).
// No photo → 404 (the page shows initials).
// ─────────────────────────────────────────────────────────────

const express = require('express');
const { authenticate } = require('../middleware/auth');
const { requireWorkspace } = require('../middleware/workspace');
const { pool } = require('../config/db');
const hrms = require('../services/hrms');

const router = express.Router();
const TTL = 30 * 60 * 1000;
const MAX_ITEMS = 600;
const cache = new Map();   // id → { at, rev, type, body | null }

router.get('/:id/photo', authenticate, requireWorkspace, async (req, res, next) => {
  try {
    const id = String(req.params.id || '');
    const [[u]] = await pool.query('SELECT id, photo_rev FROM users WHERE id = ?', [id]);
    if (!u || !u.photo_rev) return res.status(404).end();
    let hit = cache.get(id);
    if (!hit || hit.rev !== u.photo_rev || Date.now() - hit.at > TTL) {
      const r = await hrms.photo(id).catch(() => null);
      hit = { at: Date.now(), rev: u.photo_rev, type: r?.ok ? (r.headers.get('content-type') || 'image/jpeg') : null, body: r?.ok ? Buffer.from(await r.arrayBuffer()) : null };
      cache.set(id, hit);
      if (cache.size > MAX_ITEMS) cache.delete(cache.keys().next().value);
    }
    if (!hit.body) return res.status(404).end();
    res.set({ 'Content-Type': hit.type, 'Cache-Control': 'private, max-age=600', ETag: `"${u.photo_rev}"` });
    if (req.headers['if-none-match'] === `"${u.photo_rev}"`) return res.status(304).end();
    res.end(hit.body);
  } catch (err) { next(err); }
});

module.exports = router;
