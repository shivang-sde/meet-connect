// ─────────────────────────────────────────────────────────────
// src/utils/token.js  —  JWT Helpers
// ─────────────────────────────────────────────────────────────
// We use TWO tokens:
//   1. Access Token  (short-lived, 15 min)  → sent in httpOnly cookie
//   2. Refresh Token (long-lived, 30 days)  → sent in httpOnly cookie
//
// WHY cookies instead of localStorage?
//   Cookies with httpOnly + Secure + SameSite=Strict cannot be
//   read by JavaScript, so XSS attacks can't steal your tokens.
// ─────────────────────────────────────────────────────────────

const jwt = require('jsonwebtoken');

const ACCESS_SECRET = process.env.JWT_ACCESS_SECRET;
const REFRESH_SECRET = process.env.JWT_REFRESH_SECRET;
const ACCESS_EXPIRES = process.env.JWT_ACCESS_EXPIRES_IN || '3d';
const REFRESH_EXPIRES = process.env.JWT_REFRESH_EXPIRES_IN || '30d';

// ── Generate Tokens ──────────────────────────────────────────

/**
 * Creates a short-lived access token.
 * Payload contains only what middleware needs to authorize requests.
 * `ws` is the SELECTED workspace (context, not permission): middleware still
 * checks an active membership on every request, so a forged or stale value
 * cannot grant anything.
 */
function generateAccessToken(user, workspaceId = null, sessionId = null) {
  return jwt.sign(
    {
      userId: user.id,
      email: user.email,
      role: user.role,
      first_name: user.first_name,
      last_name: user.last_name,
      ws: workspaceId || null,
      sid: sessionId || null,
    },
    ACCESS_SECRET,
    { expiresIn: ACCESS_EXPIRES }
  );
}

/**
 * Creates a long-lived refresh token.
 * Contains minimal info — just enough to look up the session.
 */
// `jti` makes every refresh token distinct even when two are minted inside the
// same second — without it a rotation could re-issue the exact token it just
// replaced, and replayed-token detection would see no difference.
function generateRefreshToken(user, sessionId) {
  return jwt.sign(
    {
      userId: user.id,
      sessionId: sessionId,
      jti: require('crypto').randomUUID(),
    },
    REFRESH_SECRET,
    { expiresIn: REFRESH_EXPIRES }
  );
}

// ── Verify Tokens ────────────────────────────────────────────

function verifyAccessToken(token) {
  return jwt.verify(token, ACCESS_SECRET);
}

function verifyRefreshToken(token) {
  return jwt.verify(token, REFRESH_SECRET);
}

// ── Set Cookies on Response ──────────────────────────────────

/**
 * Attaches both tokens as httpOnly cookies.
 * In production, Secure flag ensures cookies only travel over HTTPS.
 */
function setTokenCookies(res, accessToken, refreshToken) {
  const isProduction = process.env.NODE_ENV === 'production';

  // Access token cookie — expires in 15 minutes
  // Access token cookie — 3 days
  res.cookie('access_token', accessToken, {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'strict',
    maxAge: 3 * 24 * 60 * 60 * 1000, // 3 days in ms
    path: '/',
  });

  // Refresh token cookie — 30 days (keep same)
  res.cookie('refresh_token', refreshToken, {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'strict',
    maxAge: 30 * 24 * 60 * 60 * 1000,
    path: '/',
  });
}

/**
 * Clears both token cookies (used on logout).
 */
function clearTokenCookies(res) {
  res.clearCookie('access_token', { path: '/' });
  res.clearCookie('refresh_token', { path: '/' });
}

module.exports = {
  generateAccessToken,
  generateRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
  setTokenCookies,
  clearTokenCookies,
};
