// ─────────────────────────────────────────────────────────────
// src/services/integrationCredentialService.js  —  service credentials (Phase 5.1)
// ─────────────────────────────────────────────────────────────
// A trusted HRMS or CRM backend talks to Connect with a credential of its own.
// Nothing here is a user session: a credential proves WHICH service is calling
// and nothing more.
//
//   source_system    HRMS or CRM — bound at issue time, never from the request
//   source_tenant_id the tenant it may act for (NULL = shared HRMS credential)
//   scopes           what it may attempt; meeting access is still checked later
//
// Storage: a public key id (`sck_hrms_<12 hex>`) and a SHA-256 hash of
// `id:secret`. The secret is 32 random bytes, so a plain digest is enough — an
// offline guessing attack on 256 bits of randomness is not practical, and a
// slow password hash would add latency to every service request. The hash is
// compared with a constant-time compare.
//
// Fail closed: missing, malformed, unknown, revoked, disabled, expired, wrong
// source or unscoped credentials are all refused. No route may fall back to a
// weaker check.
// ─────────────────────────────────────────────────────────────

const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const audit = require('./auditService');
const serviceIdentity = require('./serviceIdentity');
const { SOURCE_SYSTEMS } = require('../config/workspace');

// ── the request contract ──
const CREDENTIAL_HEADER = 'x-connect-service-credential';   // "<key_id>.<secret>"
const TENANT_HEADER = 'x-connect-source-tenant';            // source tenant id (only read when the credential is not bound)

const SCOPES = Object.freeze({
  MEET_INTEGRATION: 'meet.integration',   // v1: identity and tenant mapping (whoami)
  MEET_CREATE: 'meet.create',             // v1.1: create a meeting for a source user
  MEET_READ: 'meet.read',                 // v1.1: read a meeting this integration created
  MEET_UPDATE: 'meet.update',             // v1.2: change a meeting this integration created
  MEET_CANCEL: 'meet.cancel',             // v1.2: cancel a meeting this integration created
  MEET_INVITE: 'meet.invite',             // v1.2: invite an internal person or a guest
  MEET_EVENTS_READ: 'meet.events.read',   // v1.2: read lifecycle events
  MEET_EVENTS_ACK: 'meet.events.ack',     // v1.2: acknowledge lifecycle events
  MEET_JOIN: 'meet.join',                 // v1.3 (Phase 5.5): issue a scoped LiveKit join token
  MEET_END: 'meet.end',                   // v1.3 (Phase 5.5): end a live meeting for everyone (host)
  REMOTE_ELIGIBLE: 'remote.eligible',     // v1.4 (Phase 5.6): list mapped employees for Remote Desk
  REMOTE_VIEW: 'remote.view',             // v1.4 (Phase 5.6): create/read/view a remote session
  REMOTE_CONTROL_REQUEST: 'remote.control.request', // v1.4 (Phase 5.6): request control (consent still required)
  REMOTE_CONTROL_ACTIVATE: 'remote.control.activate', // v1.4 (Phase 5.6): issue control-grade join pass after consent
  REMOTE_SESSION_END: 'remote.session.end', // v1.4 (Phase 5.6): end a remote session normally
  REMOTE_SESSION_TERMINATE: 'remote.session.terminate', // v1.4 (Phase 5.6): emergency-terminate a remote session
  REMOTE_AUDIT_READ: 'remote.audit.read', // v1.4 (Phase 5.6): read remote session state/audit history
  DESKTOP_AUTH: 'desktop.auth',           // Phase 4: desktop SSO source backend authentication
});
const SCOPE_LIST = Object.values(SCOPES);

const SOURCE_CODE = Object.freeze({ HRMS: 'hrms', CRM: 'crm' });
const SOURCES = Object.values(SOURCE_SYSTEMS);

const KEY_ID_RE = /^sck_(hrms|crm)_[a-f0-9]{12}$/;
const SECRET_MIN = 32;
const SECRET_MAX = 128;

const STATUS = Object.freeze({ ACTIVE: 'active', REVOKED: 'revoked', DISABLED: 'disabled' });

// Policy (Phase 5.2): a credential always expires. 90 days unless an explicit
// date is given, and never more than 365 days ahead. A credential with no
// expiry row value is refused at verification, so a row added by hand cannot
// become a permanent key.
const DEFAULT_TTL_DAYS = 90;
const MAX_TTL_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;
const defaultExpiry = () => new Date(Date.now() + DEFAULT_TTL_DAYS * DAY_MS);

const hashSecret = (id, secret) => crypto.createHash('sha256').update(`${id}:${secret}`).digest('hex');

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// A fixed value compared against when no row matched, so an unknown key id and
// a wrong secret cost about the same time.
const DUMMY_HASH = hashSecret('00000000-0000-4000-8000-000000000000', 'no-such-credential');

const refuse = (code = 'SERVICE_AUTH_FAILED') => new AppError('Service authentication failed.', 401, code);

// ── issue / rotate / revoke ──

async function issue({
  sourceSystem, sourceTenantId, shared = false, label = null, scopes = SCOPE_LIST,
  expiresAt = null, rotatedFrom = null, actorPrincipalId = null, ip = null, conn = null,
}) {
  const system = String(sourceSystem || '').toUpperCase();
  if (!SOURCES.includes(system)) throw new AppError('Source system must be HRMS or CRM', 400);

  // Policy (Phase 5.2): a credential is bound to ONE registered source tenant.
  // Registration is the existing admin action that writes a source_tenants row;
  // this check never creates one.
  // Shared mode (explicit, HRMS only): source_tenant_id is NULL and every
  // request must name its tenant in X-Connect-Source-Tenant. The claim is
  // validated for registration, active status and active workspace mapping
  // when the credential is verified.
  const isShared = shared === true;
  if (isShared && system !== 'HRMS') {
    throw new AppError('Shared credentials are only supported for HRMS', 400, 'SHARED_NOT_SUPPORTED');
  }
  let tenant = null;
  if (isShared) {
    if (sourceTenantId !== null && sourceTenantId !== undefined && String(sourceTenantId).trim() !== '') {
      throw new AppError('A shared credential must not be bound to a source tenant', 400, 'TENANT_NOT_ALLOWED');
    }
  } else {
    tenant = sourceTenantId === null || sourceTenantId === undefined ? '' : String(sourceTenantId).trim();
    if (!tenant) throw new AppError('A source tenant id is required', 400, 'TENANT_REQUIRED');
    if (tenant.length > 191) throw new AppError('Source tenant id must be 1-191 characters', 400);

    const run = conn || pool;
    const [[registered]] = await run.query(
      "SELECT id, status FROM source_tenants WHERE source_system = ? AND source_tenant_id = ?",
      [system, tenant],
    );
    if (!registered) throw new AppError('That source tenant is not registered for this source system', 400, 'TENANT_NOT_REGISTERED');
    if (registered.status !== 'active') throw new AppError('That source tenant is not active', 400, 'TENANT_NOT_ACTIVE');
  }
  const run = conn || pool;

  const list = [...new Set((Array.isArray(scopes) ? scopes : [scopes]).map((s) => String(s || '').trim()).filter(Boolean))];
  if (!list.length) throw new AppError('At least one scope is needed', 400);
  for (const s of list) if (!SCOPE_LIST.includes(s)) throw new AppError(`Unknown scope: ${s}`, 400);

  // Policy (Phase 5.2): the expiry is mandatory. Default 90 days; an explicit
  // date is allowed, but never more than 365 days ahead.
  const max = Date.now() + MAX_TTL_DAYS * DAY_MS;
  let expires = defaultExpiry();
  if (expiresAt !== null && expiresAt !== undefined && expiresAt !== '') {
    const d = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
    if (Number.isNaN(d.getTime())) throw new AppError('expiresAt is not a date', 400);
    if (d.getTime() <= Date.now()) throw new AppError('expiresAt must be in the future', 400);
    if (d.getTime() > max) throw new AppError(`expiresAt must be within ${MAX_TTL_DAYS} days`, 400, 'EXPIRY_TOO_LONG');
    expires = d;
  }

  const id = uuidv4().replace(/-/g, '');
  const keyId = `sck_${SOURCE_CODE[system]}_${id.slice(0, 12)}`;
  const secret = crypto.randomBytes(32).toString('base64url');
  const secretHash = hashSecret(id, secret);

  await run.execute(
    `INSERT INTO integration_service_credentials
       (id, key_id, source_system, source_tenant_id, label, secret_hash, status, expires_at, rotated_from, created_by)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    [id, keyId, system, tenant, label ? String(label).slice(0, 120) : null, secretHash, expires, rotatedFrom, actorPrincipalId],
  );
  for (const scope of list) {
    await run.execute(
      'INSERT INTO integration_service_credential_scopes (credential_id, scope) VALUES (?, ?)',
      [id, scope],
    );
  }

  await audit.record({
    workspaceId: null, actorPrincipalId, action: rotatedFrom ? 'service_credential.rotated' : 'service_credential.issued',
    targetType: 'integration_credential', targetId: id, ip,
    detail: { keyId, sourceSystem: system, sourceTenantId: tenant, shared: isShared, scopes: list, expiresAt: expires ? expires.toISOString() : null, rotatedFrom },
    conn,
  });

  // The plaintext exists only in this return value. Callers hand it straight to
  // the operator and must never store it in a log, a row or an API response.
  return {
    id, keyId, sourceSystem: system, sourceTenantId: tenant, shared: isShared, label, scopes: list,
    expiresAt: expires, status: STATUS.ACTIVE, credential: `${keyId}.${secret}`,
  };
}

async function getById(id) {
  const [[row]] = await pool.query('SELECT * FROM integration_service_credentials WHERE id = ?', [id]);
  if (!row) return null;
  const [scopes] = await pool.query('SELECT scope FROM integration_service_credential_scopes WHERE credential_id = ?', [id]);
  return { ...row, scopes: scopes.map((s) => s.scope) };
}

async function getByKeyId(keyId) {
  if (!KEY_ID_RE.test(String(keyId || ''))) return null;
  const [[row]] = await pool.query('SELECT * FROM integration_service_credentials WHERE key_id = ?', [keyId]);
  if (!row) return null;
  const [scopes] = await pool.query('SELECT scope FROM integration_service_credential_scopes WHERE credential_id = ?', [row.id]);
  return { ...row, scopes: scopes.map((s) => s.scope) };
}

async function list({ sourceSystem = null } = {}) {
  const system = sourceSystem ? String(sourceSystem).toUpperCase() : null;
  const [rows] = await pool.query(
    `SELECT c.id, c.key_id, c.source_system, c.source_tenant_id, c.label, c.status, c.expires_at,
            c.rotated_from, c.last_used_at, c.revoked_at, c.created_at,
            (SELECT GROUP_CONCAT(s.scope ORDER BY s.scope) FROM integration_service_credential_scopes s
              WHERE s.credential_id = c.id) AS scopes
       FROM integration_service_credentials c
      ${system ? 'WHERE c.source_system = ?' : ''}
      ORDER BY c.created_at DESC`,
    system ? [system] : [],
  );
  return rows.map((r) => ({ ...r, scopes: r.scopes ? String(r.scopes).split(',') : [] }));
}

/**
 * Rotation: one new credential for the same source, tenant and scopes, and the
 * old one is revoked unless keepOld is true. Both writes share one transaction,
 * so an interrupted rotation cannot leave the caller with no working credential.
 */
async function rotate({ keyId, keepOld = false, expiresAt = null, label = null, actorPrincipalId = null, ip = null }) {
  const current = await getByKeyId(keyId);
  if (!current) throw new AppError('That credential was not found', 404);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const created = await issue({
      sourceSystem: current.source_system, sourceTenantId: current.source_tenant_id,
      shared: current.source_tenant_id === null || current.source_tenant_id === undefined,
      label: label || current.label,
      scopes: current.scopes, expiresAt, rotatedFrom: current.id, actorPrincipalId, ip, conn,
    });
    if (!keepOld) {
      await conn.execute(
        "UPDATE integration_service_credentials SET status = 'revoked', revoked_at = NOW() WHERE id = ? AND status <> 'revoked'",
        [current.id],
      );
      await audit.record({
        workspaceId: null, actorPrincipalId, action: 'service_credential.revoked', targetType: 'integration_credential',
        targetId: current.id, detail: { keyId: current.key_id, reason: 'rotated' }, ip, conn,
      });
    }
    await conn.commit();
    return { ...created, replaced: keepOld ? null : current.key_id };
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

async function revoke({ keyId, actorPrincipalId = null, ip = null, reason = 'revoked' }) {
  const current = await getByKeyId(keyId);
  if (!current) throw new AppError('That credential was not found', 404);
  await pool.execute(
    "UPDATE integration_service_credentials SET status = 'revoked', revoked_at = NOW() WHERE id = ?",
    [current.id],
  );
  await audit.record({
    workspaceId: null, actorPrincipalId, action: 'service_credential.revoked', targetType: 'integration_credential',
    targetId: current.id, detail: { keyId: current.key_id, reason: String(reason).slice(0, 60) }, ip,
  });
  return getById(current.id);
}

async function setStatus({ keyId, status, actorPrincipalId = null, ip = null }) {
  if (![STATUS.ACTIVE, STATUS.DISABLED, STATUS.REVOKED].includes(status)) throw new AppError('Unknown credential status', 400);
  const current = await getByKeyId(keyId);
  if (!current) throw new AppError('That credential was not found', 404);
  if (status === STATUS.REVOKED) return revoke({ keyId, actorPrincipalId, ip, reason: 'revoked' });
  // Re-enabling a revoked credential is not allowed: revoke is final, so issue a new one.
  if (current.status === STATUS.REVOKED) throw new AppError('A revoked credential cannot be re-enabled — issue a new one', 409);
  await pool.execute(
    'UPDATE integration_service_credentials SET status = ?, revoked_at = NULL WHERE id = ?',
    [status, current.id],
  );
  await audit.record({
    workspaceId: null, actorPrincipalId, action: status === STATUS.ACTIVE ? 'service_credential.enabled' : 'service_credential.disabled',
    targetType: 'integration_credential', targetId: current.id, detail: { keyId: current.key_id }, ip,
  });
  return getById(current.id);
}

// ── verify ──

/**
 * Verifies the request credential and applies source and scope rules.
 *
 * Options:
 *   header         the raw header value (never logged)
 *   requiredScope  a scope the credential must hold (403 when missing)
 *   requiredSource HRMS / CRM — a credential of the other source is refused
 *   tenantClaim    the tenant the request asks to act for; when the credential
 *                  is tenant-bound it must match; when it is shared it is
 *                  required and must resolve to an active mapped tenant
 *
 * Returns { credentialId, keyId, sourceSystem, sourceTenantId, scopes, expiresAt }.
 * Everything in the result comes from the stored row, never from the request.
 */
async function authenticate({ header, requiredScope = null, requiredSource = null, tenantClaim = null, ip = null }) {
  const raw = String(header || '').trim();
  if (!raw) throw refuse('SERVICE_AUTH_REQUIRED');

  const dot = raw.indexOf('.');
  if (dot < 1) throw refuse();
  const keyId = raw.slice(0, dot);
  const secret = raw.slice(dot + 1);
  if (!KEY_ID_RE.test(keyId) || secret.length < SECRET_MIN || secret.length > SECRET_MAX) throw refuse();

  const row = await getByKeyId(keyId);
  if (!row) {
    safeEqual(DUMMY_HASH, DUMMY_HASH);
    await audit.record({
      workspaceId: null, action: 'service_auth.denied', targetType: 'integration_credential', targetId: null,
      outcome: 'denied', detail: { reason: 'unknown_key_id', keyId }, ip,
    });
    throw refuse();
  }

  const derived = hashSecret(row.id, secret);
  if (!safeEqual(derived, row.secret_hash)) {
    await audit.record({
      workspaceId: null, action: 'service_auth.denied', targetType: 'integration_credential', targetId: row.id,
      outcome: 'denied', detail: { reason: 'secret_mismatch', keyId }, ip,
    });
    throw refuse();
  }

  if (row.status !== STATUS.ACTIVE) {
    await audit.record({
      workspaceId: null, action: 'service_auth.denied', targetType: 'integration_credential', targetId: row.id,
      outcome: 'denied', detail: { reason: `status_${row.status}`, keyId }, ip,
    });
    throw refuse();
  }

  if (!row.expires_at) {
    await audit.record({
      workspaceId: null, action: 'service_auth.denied', targetType: 'integration_credential', targetId: row.id,
      outcome: 'denied', detail: { reason: 'no_expiry', keyId }, ip,
    });
    throw refuse();
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    await audit.record({
      workspaceId: null, action: 'service_auth.denied', targetType: 'integration_credential', targetId: row.id,
      outcome: 'denied', detail: { reason: 'expired', keyId }, ip,
    });
    throw refuse();
  }

  if (requiredSource && String(requiredSource).toUpperCase() !== row.source_system) {
    await audit.record({
      workspaceId: null, action: 'service_auth.denied', targetType: 'integration_credential', targetId: row.id,
      outcome: 'denied', detail: { reason: 'wrong_source', keyId, requiredSource }, ip,
    });
    throw new AppError('That credential belongs to another source system.', 403, 'SERVICE_SOURCE_MISMATCH');
  }

  if (requiredScope && !row.scopes.includes(requiredScope)) {
    await audit.record({
      workspaceId: null, action: 'service_auth.denied', targetType: 'integration_credential', targetId: row.id,
      outcome: 'denied', detail: { reason: 'missing_scope', keyId, requiredScope }, ip,
    });
    throw new AppError('That credential does not allow this operation.', 403, 'SERVICE_SCOPE_REQUIRED');
  }

  const claimed = tenantClaim === null || tenantClaim === undefined || tenantClaim === ''
    ? null : String(tenantClaim).trim().slice(0, 191);

  if (row.source_tenant_id && claimed && row.source_tenant_id !== claimed) {
    await audit.record({
      workspaceId: null, action: 'service_auth.denied', targetType: 'integration_credential', targetId: row.id,
      outcome: 'denied', detail: { reason: 'tenant_mismatch', keyId }, ip,
    });
    throw new AppError('That credential is bound to another tenant.', 403, 'SERVICE_TENANT_MISMATCH');
  }

  // A shared credential (source_tenant_id NULL) acts only for the tenant named
  // in X-Connect-Source-Tenant, and that tenant must be registered, active,
  // mapped to an active Connect workspace. Fail closed on every gap.
  if (!row.source_tenant_id) {
    const denyTenant = async (reason, message, code) => {
      await audit.record({
        workspaceId: null, action: 'service_auth.denied', targetType: 'integration_credential', targetId: row.id,
        outcome: 'denied', detail: { reason, keyId }, ip,
      });
      throw new AppError(message, 403, code);
    };
    if (!claimed) {
      await denyTenant('tenant_required', 'A source tenant header is required for this credential.', 'SERVICE_TENANT_REQUIRED');
    }
    const tenant = await serviceIdentity.tenantContext({ sourceSystem: row.source_system, sourceTenantId: claimed });
    if (!tenant) {
      await denyTenant('tenant_not_registered', 'That source tenant is not registered in Connect.', 'SERVICE_TENANT_NOT_REGISTERED');
    }
    if (tenant.tenantStatus !== 'active') {
      await denyTenant('tenant_inactive', 'That source tenant is not active.', 'SERVICE_TENANT_INACTIVE');
    }
    if (!tenant.workspace) {
      await denyTenant('tenant_not_mapped', 'That source tenant is not mapped to a Connect workspace.', 'SERVICE_TENANT_NOT_MAPPED');
    }
    if (tenant.workspace.status !== 'active') {
      await denyTenant('workspace_inactive', 'That Connect workspace is not active.', 'SERVICE_WORKSPACE_INACTIVE');
    }
  }

  // Best effort, throttled in SQL: one write per minute per credential at most.
  pool.execute(
    'UPDATE integration_service_credentials SET last_used_at = NOW() WHERE id = ? AND (last_used_at IS NULL OR last_used_at < NOW() - INTERVAL 60 SECOND)',
    [row.id],
  ).catch(() => {});

  return {
    credentialId: row.id,
    keyId: row.key_id,
    sourceSystem: row.source_system,
    sourceTenantId: row.source_tenant_id || claimed,
    tenantBinding: row.source_tenant_id ? 'bound' : (claimed ? 'claimed' : 'none'),
    scopes: row.scopes,
    expiresAt: row.expires_at,
  };
}

module.exports = {
  CREDENTIAL_HEADER, TENANT_HEADER, SCOPES, SCOPE_LIST, STATUS, SOURCES,
  DEFAULT_TTL_DAYS, MAX_TTL_DAYS,
  issue, getById, getByKeyId, list, rotate, revoke, setStatus, authenticate,
  hashSecret, safeEqual, KEY_ID_RE,
};
