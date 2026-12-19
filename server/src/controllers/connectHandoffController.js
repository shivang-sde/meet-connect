const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const identity = require('../services/identityService');
const workspaces = require('../services/workspaceService');
const sessions = require('../services/sessionService');
const { generateAccessToken, setTokenCookies } = require('../utils/token');
const accessService = require('../services/accessService');
const authController = require('./authController');
const handoffKeys = require('../services/handoffKeys');
const crmHandoffKeys = require('../services/crmHandoffKeys');

const MAX_LIFETIME_SECONDS = 300;
const CLOCK_SKEW_SECONDS = 60;
const SESSION_EXPIRES_IN = 1800;

function normaliseCorrelationId(raw) {
  const v = String(raw || '').trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v)) return v.toLowerCase();
  return uuidv4();
}

function makeVerifyHandoffToken(opts) {
  const { issuer, audience, keysModule } = opts;
  return function verifyHandoffToken(token) {
    if (!token || typeof token !== 'string' || !token.trim()) {
      throw new AppError('Handoff token is required.', 400, 'missing_token');
    }
    const t = token.trim();
    let header;
    try {
      const decoded = jwt.decode(t, { complete: true });
      header = decoded && decoded.header;
    } catch {
      throw new AppError('Malformed handoff token.', 400, 'malformed_token');
    }
    if (!header) throw new AppError('Malformed handoff token.', 400, 'malformed_token');

    const alg = header.alg;
    if (alg !== 'RS256') {
      throw new AppError('Invalid handoff token signature.', 401, 'invalid_service_authentication');
    }
    const kid = header.kid;
    const keys = keysModule.getKeys();
    const publicKey = kid ? keys.get(String(kid)) : null;
    if (!publicKey) {
      throw new AppError('Unknown signing key.', 401, 'invalid_service_authentication');
    }

    let payload;
    try {
      payload = jwt.verify(t, publicKey, {
        algorithms: ['RS256'],
        issuer: issuer,
        audience: audience,
        clockTolerance: CLOCK_SKEW_SECONDS,
      });
    } catch (err) {
      if (err && err.name === 'TokenExpiredError') {
        throw new AppError('Handoff token has expired.', 401, 'expired_handoff');
      }
      if (err && err.name === 'NotBeforeError') {
        throw new AppError('Handoff token is not yet valid.', 401, 'invalid_service_authentication');
      }
      if (err && /issuer|audience/i.test(String(err.message || ''))) {
        if (/issuer/i.test(String(err.message || ''))) {
          throw new AppError('Untrusted handoff issuer.', 401, 'invalid_service_authentication');
        }
        throw new AppError('Invalid handoff audience.', 401, 'invalid_signature');
      }
      throw new AppError('Invalid handoff token signature.', 401, 'invalid_signature');
    }

    if (typeof payload.sub !== 'string' || !payload.sub.trim()) throw new AppError('Invalid subject claim.', 401, 'invalid_claims');
    if (typeof payload.tenant !== 'string' || !payload.tenant.trim()) throw new AppError('Invalid tenant claim.', 401, 'invalid_claims');
    if (typeof payload.jti !== 'string' || !payload.jti.trim()) throw new AppError('Invalid jti claim.', 401, 'invalid_claims');
    if (typeof payload.iat !== 'number' || !Number.isInteger(payload.iat)) throw new AppError('Invalid iat claim.', 401, 'invalid_claims');
    if (typeof payload.exp !== 'number' || !Number.isInteger(payload.exp)) throw new AppError('Invalid exp claim.', 401, 'invalid_claims');

    const now = Math.floor(Date.now() / 1000);
    if (payload.iat > now + CLOCK_SKEW_SECONDS) throw new AppError('Token issued in the future.', 401, 'invalid_claims');
    if (payload.exp - payload.iat > MAX_LIFETIME_SECONDS) throw new AppError('Token lifetime exceeds maximum.', 401, 'invalid_claims');

    return payload;
  };
}

function isAdminHandoff(payload, sourceSystem) {
  // Bootstrap permission must come only from the trusted source application's
  // signed role claim. Boolean convenience flags and missing claims never grant it.
  const role = payload.role || payload.systemRole || payload.orgRole || payload.crmRole || payload.tenantRole || payload.roleName;
  const roles = payload.roles || payload.authorities || payload.roleNames || payload.scopes;
  const list = Array.isArray(roles) ? roles : (typeof roles === 'string' ? roles.split(/[\s,]+/) : []);
  const candidates = [role, ...list].filter((v) => v !== null && v !== undefined).map((v) => String(v).toUpperCase());
  if (candidates.length === 0) return false;
  if (sourceSystem === 'HRMS') {
    return candidates.some((r) => r === 'ORG_ADMIN' || r === 'SUPER_ADMIN' || r === 'ROLE_ORG_ADMIN' || r === 'ROLE_SUPER_ADMIN');
  }
  // CRM tenant administrator role, verified by the CRM backend before signing.
  return candidates.some((r) => r === 'ADMIN' || r === 'TENANT_ADMIN' || r === 'ROLE_ADMIN');
}

function createExchangeHandler(opts) {
  const { issuer, audience, sourceSystem, keysModule } = opts;
  const verifyHandoffToken = makeVerifyHandoffToken({ issuer, audience, keysModule });

  async function exchangeHandoff(req, res, next) {
    const correlationId = normaliseCorrelationId(req.get('x-correlation-id'));
    res.set('X-Correlation-Id', correlationId);

    try {
      const body = req.body || {};
      const token = body.token || body.handoffToken || body.handoff_token;
      const payload = verifyHandoffToken(token);

      const sub = String(payload.sub).trim();
      const tenant = String(payload.tenant).trim();
      const jti = String(payload.jti).trim();

      // A replayed handoff must not provision or create a session.
      const [[replay]] = await pool.query('SELECT 1 AS ok FROM handoff_replay_records WHERE jti = ? LIMIT 1', [jti]);
      if (replay) {
        throw new AppError('This handoff token has already been used. Please log in again.', 401, 'replayed_handoff');
      }

      const isAdmin = isAdminHandoff(payload, sourceSystem);
      const emailClaim = payload.email || payload.workEmail || payload.work_email || payload.upn || null;
      const nameClaim = payload.name || payload.displayName || payload.display_name || payload.fullName || null;

      let workspaceId;
      let principalId;
      try {
        const result = await workspaces.ensureHandoffWorkspace({
          sourceSystem,
          sourceTenantExternalId: tenant,
          sub,
          isAdmin,
          email: emailClaim,
          displayName: nameClaim,
          ip: req.ip,
        });
        workspaceId = result.workspaceId;
        principalId = result.principalId;
      } catch (e) {
        if (e instanceof AppError) throw e;
        throw new AppError('Could not provision your Connect workspace.', 500, 'provisioning_failed');
      }

      const principal = await identity.get(principalId);
      if (!principal || principal.status !== 'active') {
        throw new AppError('Your Connect account is currently suspended. Contact support.', 403, 'inactive_principal');
      }

      const membership = await workspaces.membership(principalId, workspaceId, { fresh: true });
      if (!membership || membership.status !== 'active' || membership.workspace_status !== 'active') {
        throw new AppError('Your Connect workspace membership is inactive. Please select a workspace or contact your administrator.', 403, 'missing_membership');
      }

      const conn = await pool.getConnection();
      let sessionId;
      let refreshToken;
      try {
        await conn.beginTransaction();
        try {
          await conn.execute(
            'INSERT INTO handoff_replay_records (jti, sub, tenant, expires_at) VALUES (?, ?, ?, ?)',
            [jti, sub, tenant, new Date(payload.exp * 1000)]
          );
        } catch (e) {
          if (e && (e.code === 'ER_DUP_ENTRY' || /duplicate/i.test(String(e.message || '')))) {
            throw new AppError('This handoff token has already been used. Please log in again.', 401, 'replayed_handoff');
          }
          throw e;
        }
        sessionId = uuidv4();
        refreshToken = require('../utils/token').generateRefreshToken({ id: principalId }, sessionId);
        const expiresAt = new Date(Date.now() + (Number(process.env.JWT_REFRESH_TTL_DAYS || 30) * 24 * 60 * 60 * 1000));
        await conn.execute(
          `INSERT INTO auth_sessions (id, principal_id, refresh_token_hash, workspace_id, ip_address, user_agent, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [sessionId, principalId, require('crypto').createHash('sha256').update(String(refreshToken)).digest('hex'),
            workspaceId, String(req.ip || '').slice(0, 64) || null, String(req.headers['user-agent'] || '').slice(0, 500), expiresAt]
        );
        await conn.commit();
      } catch (e) {
        await conn.rollback().catch(() => {});
        conn.release();
        throw e;
      }
      conn.release();

      const accessToken = generateAccessToken(
        { id: principalId, email: principal.email, role: await (async () => { const a = await accessService.getAccess(principalId); return a?.role || 'member'; })(), first_name: '', last_name: '' },
        workspaceId, sessionId
      );
      setTokenCookies(res, accessToken, refreshToken);

      const profile = await authController.profileOf(principal, workspaceId);

      // First admin launch created/reused the shared workspace. Pull the HRMS
      // directory in the background so the other employees join the same
      // workspace without an administrator action. Tests drive the sync directly.
      if (process.env.NODE_ENV !== 'test' && sourceSystem === 'HRMS') {
        require('../services/hrmsDirectorySync').triggerForTenant(tenant).catch(() => {});
      }
      if (process.env.NODE_ENV !== 'test' && sourceSystem === 'CRM') {
        require('../services/crmDirectoryExport').runCrmExport('handoff').catch(() => {});
      }

      console.log(`handoff exchange outcome=SUCCESS principal=${principalId} tenant=${tenant} correlation=${correlationId}`);

      res.status(200).json({
        success: true,
        data: {
          principalId,
          workspaceId,
          role: membership.role,
          sessionToken: refreshToken,
          expiresInSeconds: SESSION_EXPIRES_IN,
          user: profile,
        },
      });
    } catch (err) {
      if (err instanceof AppError) {
        const status = err.statusCode || 500;
        console.log(`handoff exchange outcome=FAILURE code=${err.code || 'internal_error'} correlation=${correlationId}`);
        return res.status(status).json({ success: false, error: err.code || 'internal_error', message: err.message });
      }
      console.error('handoff exchange internal error', err && err.message);
      res.status(500).json({ success: false, error: 'internal_error', message: 'Internal server error.' });
    }
  }

  return exchangeHandoff;
}

const exchangeHandoff = createExchangeHandler({
  issuer: 'sellspark-hrms-integration',
  audience: 'connect',
  sourceSystem: 'HRMS',
  keysModule: handoffKeys,
});

const exchangeCrmHandoff = createExchangeHandler({
  issuer: 'sellspark-crm-integration',
  audience: 'connect',
  sourceSystem: 'CRM',
  keysModule: crmHandoffKeys,
});

const hrmsVerifyHandoffToken = makeVerifyHandoffToken({ issuer: 'sellspark-hrms-integration', audience: 'connect', keysModule: handoffKeys });

module.exports = { exchangeHandoff, exchangeCrmHandoff, verifyHandoffToken: hrmsVerifyHandoffToken, normaliseCorrelationId };
