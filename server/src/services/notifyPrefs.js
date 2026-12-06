// ─────────────────────────────────────────────────────────────
// src/services/notifyPrefs.js  —  a person's own notification choices (My notifications, in HRMS)
// ─────────────────────────────────────────────────────────────
//   get(userId) → { [topicKey]: { inapp, email, push, ring } }   (cached 60 s; {} if HRMS can't answer)
// ─────────────────────────────────────────────────────────────

const hrms = require('./hrms');

const TTL = 60 * 1000;
const cache = new Map();

async function get(userId) {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL) return hit.prefs;
  let prefs = {};
  try { prefs = (await hrms.prefs(userId)) || {}; } catch (e) { console.warn('notify prefs:', e.message); if (hit) return hit.prefs; }
  cache.set(userId, { at: Date.now(), prefs });
  return prefs;
}

module.exports = { get };
