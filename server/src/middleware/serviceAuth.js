// ─────────────────────────────────────────────────────────────
// src/middleware/serviceAuth.js  —  trusted HRMS / CRM backend requests (Phase 5.1)
// ─────────────────────────────────────────────────────────────
// Puts `req.service` on the request after verifying the integration credential:
//
//   req.service = { credentialId, keyId, sourceSystem, sourceTenantId,
//                   tenantBinding, scopes, expiresAt }
//
// Service authentication is NOT meeting access. Nothing here creates a
// workspace, a principal, an identity, a membership or a participant, and no
// route mounted behind this middleware may treat a valid credential as
// permission for a specific meeting. That check belongs to the route.
//
// The credential header is never logged. Failures go to audit_log with a
// reason and the (public) key id only.
// ─────────────────────────────────────────────────────────────

const credentials = require('../services/integrationCredentialService');
const { AppError } = require('./errorHandler');

/**
 * requireService({ scope, source, tenantFromHeader })
 *
 *   scope            a scope the credential must hold
 *   source           HRMS or CRM, when the route belongs to one source
 *   tenantFromHeader read X-Connect-Source-Tenant when the credential is not
 *                    bound to a tenant (the value is a claim, checked later)
 */
const requireService = ({ scope = credentials.SCOPES.MEET_INTEGRATION, source = null, tenantFromHeader = true } = {}) => async (req, res, next) => {
  try {
    if (!scope) throw new AppError('Service routes must declare a scope', 500, 'SERVICE_SCOPE_UNDECLARED');

    const tenantClaim = tenantFromHeader ? (req.get(credentials.TENANT_HEADER) || null) : null;

    req.service = await credentials.authenticate({
      header: req.get(credentials.CREDENTIAL_HEADER),
      requiredScope: scope,
      requiredSource: source,
      tenantClaim,
      ip: req.ip,
    });
    next();
  } catch (err) {
    next(err);
  }
};

module.exports = { requireService };
