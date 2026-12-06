// ─────────────────────────────────────────────────────────────
// src/middleware/auth.js  —  signed in to Allatone Connect?
// ─────────────────────────────────────────────────────────────
// Reads Connect's own access_token cookie (utils/token.js, CONNECT secrets),
// then the account's current role and permissions (services/accessService.js)
// so a role change or a deactivation in HRMS reaches Connect without signing in again.
// req.user = { userId, email, role, ownRole, roleId, roleName, permissions:Set, firstName, lastName }
// ─────────────────────────────────────────────────────────────

const { verifyAccessToken } = require('../utils/token');
const { getAccess } = require('../services/accessService');

function authenticate(req, res, next) {
  const token = req.cookies?.access_token;
  if (!token) return res.status(401).json({ success: false, message: 'Not authenticated. Please log in.' });
  let decoded;
  try { decoded = verifyAccessToken(token); } catch (err) {
    if (err.name === 'TokenExpiredError') return res.status(401).json({ success: false, message: 'Token expired. Please refresh.', code: 'TOKEN_EXPIRED' });
    return res.status(401).json({ success: false, message: 'Invalid token.' });
  }
  req.user = { userId: decoded.userId, email: decoded.email, role: decoded.role, firstName: decoded.first_name, lastName: decoded.last_name };
  getAccess(req.user.userId)
    .then((access) => {
      if (!access || !access.isActive) return res.status(401).json({ success: false, message: 'Your account is not active. Please contact your administrator.', code: 'ACCOUNT_INACTIVE' });
      req.user.role = access.role;
      req.user.ownRole = access.ownRole;
      req.user.roleId = access.roleId;
      req.user.roleName = access.roleName;
      req.user.permissions = access.permissions;
      next();
    })
    .catch(next);
}

module.exports = { authenticate };
