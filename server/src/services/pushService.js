// ─────────────────────────────────────────────────────────────
// src/services/pushService.js  —  phone pushes, sent by HRMS (it has the phones)
// ─────────────────────────────────────────────────────────────
// The Allatone Android app registers its phone with HRMS (push_devices + the Firebase
// key live there), so Connect asks HRMS to send. Same calls as HRMS's pushService:
//   notify(userId, { title, body, link, type })   a tray notification
//   ring(userIds, { kind, id, title, body, link, video, declineToken })   the ringing screen
//   stopRing(userIds, id)
// Links are full Connect addresses. Answers always resolve (pushes never fail a request).
// ─────────────────────────────────────────────────────────────

const hrms = require('./hrms');
const { connectLink } = require('./notificationService');

const enabled = () => !!process.env.CONNECT_SHARED_SECRET;

function notify(userId, { title, body, link, type }) {
  if (!userId) return Promise.resolve(0);
  return hrms.push({ kind: 'notify', userId, title, body, link: connectLink(link), type }).then(() => 1, () => 0);
}
function ring(userIds, { kind, id, title, body, link, video, declineToken }) {
  const ids = [...new Set((userIds || []).filter(Boolean))];
  if (!ids.length) return Promise.resolve(0);
  return hrms.push({ kind: 'ring', userIds: ids, ring: { kind, id, title, body, link: connectLink(link), video: !!video, declineToken } }).then(() => ids.length, () => 0);
}
function stopRing(userIds, id) {
  const ids = [...new Set((userIds || []).filter(Boolean))];
  if (!ids.length) return Promise.resolve(0);
  return hrms.push({ kind: 'stop', userIds: ids, id }).then(() => ids.length, () => 0);
}

// has this person a phone with the app (so a call can ring them while they're offline)?
// asked when a call starts — cached a minute, "no" when HRMS can't answer in 3 s
const phones = new Map();
async function hasDevices(userId) {
  if (!userId || !enabled()) return false;
  const hit = phones.get(userId);
  if (hit && Date.now() - hit.at < 60000) return hit.yes;
  let yes = false;
  try { yes = !!(await hrms.call(`/push/has-devices/${encodeURIComponent(userId)}`, { method: 'GET', timeout: 3000 }))?.yes; } catch { yes = hit?.yes || false; }
  phones.set(userId, { at: Date.now(), yes });
  if (phones.size > 2000) phones.delete(phones.keys().next().value);
  return yes;
}

module.exports = { enabled, notify, ring, stopRing, hasDevices };
