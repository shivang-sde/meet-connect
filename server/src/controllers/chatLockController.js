// ─────────────────────────────────────────────────────────────
// src/controllers/chatLockController.js  —  locked chats (my chat PIN)
// ─────────────────────────────────────────────────────────────
// A locked chat leaves my main list for "Locked", shows no preview, and its
// messages need my chat PIN. Entering the PIN gives a short-lived unlock token
// (15 min, this person only) that the page sends as the X-Chat-Unlock header.
//   GET  /chat/lock            { hasPin, lockedCount, lockedIds }  (pop-ups hide locked chats' text)
//   PUT  /chat/lock/pin        { pin, currentPin? }   set / change (4–8 digits)
//   POST /chat/lock/unlock     { pin }  → { token, expiresAt }   5 wrong → wait 5 min
//   POST /chat/lock/reset      { password }   forgot the PIN: account password →
//                              PIN removed, every chat unlocked
// ─────────────────────────────────────────────────────────────

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');

const TTL_MS = 15 * 60 * 1000;
const PIN = /^\d{4,8}$/;
const secret = () => `${process.env.JWT_ACCESS_SECRET || 'allatone'}:chat-lock`;
const sign = (userId, exp) => crypto.createHmac('sha256', secret()).update(`${userId}.${exp}`).digest('base64url');

// is this request carrying a valid unlock token for this person?
function unlocked(req) {
  const t = String(req.get?.('x-chat-unlock') || '');
  const [exp, sig] = t.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const want = sign(req.user.userId, exp);
  return want.length === sig.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig));
}

const fails = new Map();   // userId → { n, until }
async function pinOf(userId) {
  const [[r]] = await pool.query('SELECT pin_hash FROM chat_lock WHERE user_id = ?', [userId]);
  return r?.pin_hash || null;
}

async function status(req, res, next) {
  try {
    const [ids] = await pool.query('SELECT conversation_id FROM chat_members WHERE user_id = ? AND locked = 1 AND left_at IS NULL', [req.user.userId]);
    res.json({ success: true, data: { hasPin: !!(await pinOf(req.user.userId)), lockedCount: ids.length, lockedIds: ids.map((r) => r.conversation_id) } });
  } catch (err) { next(err); }
}

async function setPin(req, res, next) {
  try {
    const pin = String(req.body?.pin || '');
    if (!PIN.test(pin)) throw new AppError('The PIN must be 4 to 8 digits', 400);
    const old = await pinOf(req.user.userId);
    if (old && !(await bcrypt.compare(String(req.body?.currentPin || ''), old))) throw new AppError('Your current chat PIN is not correct', 400);
    await pool.query('INSERT INTO chat_lock (user_id, pin_hash) VALUES (?, ?) ON DUPLICATE KEY UPDATE pin_hash = VALUES(pin_hash)', [req.user.userId, await bcrypt.hash(pin, 10)]);
    res.json({ success: true, message: old ? 'Chat PIN changed' : 'Chat PIN set' });
  } catch (err) { next(err); }
}

async function unlock(req, res, next) {
  try {
    const me = req.user.userId;
    const f = fails.get(me);
    if (f?.until && f.until > Date.now()) throw new AppError(`Too many wrong PINs — try again in ${Math.ceil((f.until - Date.now()) / 60000)} min`, 429);
    const hash = await pinOf(me);
    if (!hash) throw new AppError('Set a chat PIN first', 400);
    if (!(await bcrypt.compare(String(req.body?.pin || ''), hash))) {
      const n = (f?.n || 0) + 1;
      fails.set(me, n >= 5 ? { n: 0, until: Date.now() + 5 * 60000 } : { n });
      throw new AppError(n >= 5 ? 'Too many wrong PINs — try again in 5 min' : 'Wrong PIN', 400);
    }
    fails.delete(me);
    const exp = Date.now() + TTL_MS;
    res.json({ success: true, data: { token: `${exp}.${sign(me, exp)}`, expiresAt: exp } });
  } catch (err) { next(err); }
}

async function reset(req, res, next) {
  try {
    // the account password lives in HRMS — it checks it (wrong tries count towards its lock)
    try { await require('../services/hrms').checkPassword(req.user.userId, String(req.body?.password || '')); } catch (e) { throw new AppError(e.status >= 500 ? 'Can’t check your password right now — try again in a minute' : 'Your account password is not correct', e.status >= 500 ? 503 : 400); }
    await pool.query('DELETE FROM chat_lock WHERE user_id = ?', [req.user.userId]);
    const [r] = await pool.query('UPDATE chat_members SET locked = 0 WHERE user_id = ? AND locked = 1', [req.user.userId]);
    fails.delete(req.user.userId);
    res.json({ success: true, message: `Chat PIN removed${r.affectedRows ? ` — ${r.affectedRows} chat${r.affectedRows === 1 ? '' : 's'} unlocked` : ''}` });
  } catch (err) { next(err); }
}

module.exports = { status, setPin, unlock, reset, unlocked, pinOf };
