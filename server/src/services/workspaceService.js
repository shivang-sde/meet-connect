// ─────────────────────────────────────────────────────────────
// src/services/workspaceService.js  —  workspaces, sources and memberships
// ─────────────────────────────────────────────────────────────
// Everything that decides "may this principal enter this workspace, as what".
// A membership is the ONLY thing that grants workspace access: an identity
// mapping, a matching email, an HRMS role or a legacy users.id grants nothing.
//
// Approved decisions implemented here:
//   D-8   exactly two roles — WORKSPACE_ADMIN and MEMBER
//   D-9   one principal, many memberships; role belongs to the membership
//   D-11  a workspace may have no source, one source, or both
// ─────────────────────────────────────────────────────────────

const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const audit = require('./auditService');
const identity = require('./identityService');
const companyMappings = require('./companyMappingService');
const {
  WORKSPACE_ROLES, isWorkspaceRole, MEMBERSHIP_STATUS, SOURCE_SYSTEMS, LEGACY_WORKSPACE_ID,
} = require('../config/workspace');

// Memberships change rarely and are read on every request; cache briefly and
// drop the entry on every write, so a revoked membership is enforced at once.
const TTL_MS = 15 * 1000;
const cache = new Map();
const key = (principalId, workspaceId) => `${principalId}:${workspaceId}`;

function forget(principalId = null, workspaceId = null) {
  if (!principalId && !workspaceId) return cache.clear();
  for (const k of cache.keys()) {
    const [p, w] = k.split(':');
    if ((!principalId || p === principalId) && (!workspaceId || w === workspaceId)) cache.delete(k);
  }
}

// ── workspaces ──

async function get(workspaceId) {
  const [[w]] = await pool.query('SELECT * FROM connect_workspaces WHERE id = ?', [workspaceId]);
  return w || null;
}

async function requireWorkspace(workspaceId) {
  const w = await get(workspaceId);
  if (!w) throw new AppError('Workspace not found', 404);
  return w;
}

async function create({ name, actorPrincipalId = null, ip = null, legacy = false }) {
  const clean = String(name || '').trim();
  if (clean.length < 2 || clean.length > 200) throw new AppError('Give the workspace a name (2–200 characters)', 400);
  const id = legacy ? LEGACY_WORKSPACE_ID : uuidv4();
  await pool.execute(
    'INSERT INTO connect_workspaces (id, name, status, is_legacy, created_by) VALUES (?, ?, ?, ?, ?)',
    [id, clean, 'active', legacy ? 1 : 0, actorPrincipalId]);
  await audit.record({ workspaceId: id, actorPrincipalId, action: 'workspace.created', targetType: 'workspace', targetId: id, detail: { name: clean }, ip });
  return get(id);
}

async function update(workspaceId, { name, status }, { actorPrincipalId, ip } = {}) {
  const w = await requireWorkspace(workspaceId);
  const sets = [];
  const vals = [];
  if (name !== undefined) {
    const clean = String(name).trim();
    if (clean.length < 2 || clean.length > 200) throw new AppError('Give the workspace a name (2–200 characters)', 400);
    sets.push('name = ?'); vals.push(clean);
  }
  if (status !== undefined) {
    if (!['active', 'suspended', 'archived'].includes(status)) throw new AppError('Unknown workspace status', 400);
    sets.push('status = ?'); vals.push(status);
  }
  if (!sets.length) return w;
  vals.push(workspaceId);
  await pool.execute(`UPDATE connect_workspaces SET ${sets.join(', ')} WHERE id = ?`, vals);
  forget(null, workspaceId);
  await audit.record({
    workspaceId, actorPrincipalId, action: 'workspace.updated', targetType: 'workspace', targetId: workspaceId,
    detail: { name: name ?? undefined, status: status ?? undefined, previousStatus: w.status }, ip,
  });
  return get(workspaceId);
}

async function listAll() {
  const [rows] = await pool.query(
    `SELECT w.*, (SELECT COUNT(*) FROM workspace_memberships m WHERE m.workspace_id = w.id AND m.status = 'active') AS member_count,
            (SELECT COUNT(*) FROM workspace_source_links l WHERE l.workspace_id = w.id) AS source_count
       FROM connect_workspaces w ORDER BY w.created_at`);
  return rows;
}

// ── memberships ──

async function membership(principalId, workspaceId, { fresh = false } = {}) {
  if (!principalId || !workspaceId) return null;
  const k = key(principalId, workspaceId);
  if (!fresh) {
    const hit = cache.get(k);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.m;
  }
  const [[m]] = await pool.query(
    `SELECT m.id, m.workspace_id, m.principal_id, m.role, m.status, m.revoked_at,
            w.name AS workspace_name, w.status AS workspace_status
       FROM workspace_memberships m JOIN connect_workspaces w ON w.id = m.workspace_id
      WHERE m.principal_id = ? AND m.workspace_id = ?`, [principalId, workspaceId]);
  cache.set(k, { at: Date.now(), m: m || null });
  return m || null;
}

// Active memberships with an active workspace — the only ones that can be entered.
async function listForPrincipal(principalId) {
  const [rows] = await pool.query(
    `SELECT m.workspace_id AS id, w.name, m.role, m.status, w.status AS workspace_status
       FROM workspace_memberships m JOIN connect_workspaces w ON w.id = m.workspace_id
      WHERE m.principal_id = ? AND m.status = 'active' AND w.status = 'active'
      ORDER BY w.name`, [principalId]);
  return rows;
}

async function addMember({ workspaceId, principalId, role = WORKSPACE_ROLES.MEMBER, actorPrincipalId = null, ip = null, status = MEMBERSHIP_STATUS.ACTIVE }) {
  if (!isWorkspaceRole(role)) throw new AppError('Only WORKSPACE_ADMIN and MEMBER exist as workspace roles', 400);
  if (!Object.values(MEMBERSHIP_STATUS).includes(status)) throw new AppError('Unknown membership status', 400);
  await requireWorkspace(workspaceId);
  const [[exists]] = await pool.query('SELECT id, status FROM workspace_memberships WHERE workspace_id = ? AND principal_id = ?', [workspaceId, principalId]);
  let alreadyExisted = !!exists;
  const updateExisting = () => pool.execute(
    `UPDATE workspace_memberships
        SET role = ?, status = ?, invited_by = ?, activated_at = IF(? = 'active', COALESCE(activated_at, NOW()), activated_at),
            revoked_at = IF(? = 'revoked', NOW(), NULL)
      WHERE workspace_id = ? AND principal_id = ?`,
    [role, status, actorPrincipalId, status, status, workspaceId, principalId]);
  if (exists) {
    // One effective membership row per workspace: re-adding updates that row
    // instead of creating a second one.
    await updateExisting();
  } else {
    try {
      await pool.execute(
        `INSERT INTO workspace_memberships (id, workspace_id, principal_id, role, status, invited_by, activated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [uuidv4(), workspaceId, principalId, role, status, actorPrincipalId, status === 'active' ? new Date() : null]);
    } catch (e) {
      // Concurrent add: the other writer won the unique key. Apply the same
      // update path instead of failing provisioning.
      if (e && e.code === 'ER_DUP_ENTRY') {
        alreadyExisted = true;
        await updateExisting();
      } else {
        throw e;
      }
    }
  }
  forget(principalId, workspaceId);
  await audit.record({
    workspaceId, actorPrincipalId, action: 'membership.added', targetType: 'principal', targetId: principalId,
    detail: { role, status, alreadyExisted }, ip,
  });
  if (status !== 'active') require('./chatRealtime').kickWorkspace(principalId, workspaceId);
  return membership(principalId, workspaceId, { fresh: true });
}

async function updateMember({ workspaceId, principalId, role, status, actorPrincipalId = null, ip = null }) {
  if (role !== undefined && !isWorkspaceRole(role)) throw new AppError('Only WORKSPACE_ADMIN and MEMBER exist as workspace roles', 400);
  if (status !== undefined && !Object.values(MEMBERSHIP_STATUS).includes(status)) throw new AppError('Unknown membership status', 400);
  const before = await membership(principalId, workspaceId, { fresh: true });
  if (!before) throw new AppError('That person is not a member of this workspace', 404);
  const sets = [];
  const vals = [];
  if (role !== undefined) { sets.push('role = ?'); vals.push(role); }
  if (status !== undefined) {
    sets.push('status = ?'); vals.push(status);
    if (status === 'active') sets.push('activated_at = COALESCE(activated_at, NOW())', 'revoked_at = NULL');
    if (status === 'revoked') sets.push('revoked_at = NOW()');
  }
  if (!sets.length) return before;
  vals.push(before.id);
  await pool.execute(`UPDATE workspace_memberships SET ${sets.join(', ')} WHERE id = ?`, vals);
  forget(principalId, workspaceId);
  await audit.record({
    workspaceId, actorPrincipalId, action: role !== undefined && role !== before.role ? 'membership.role_changed' : 'membership.updated',
    targetType: 'principal', targetId: principalId,
    detail: { from: { role: before.role, status: before.status }, to: { role: role ?? before.role, status: status ?? before.status } }, ip,
  });
  if (status !== undefined && status !== 'active') require('./chatRealtime').kickWorkspace(principalId, workspaceId);
  return membership(principalId, workspaceId, { fresh: true });
}

async function revokeMember({ workspaceId, principalId, actorPrincipalId = null, ip = null }) {
  return updateMember({ workspaceId, principalId, status: MEMBERSHIP_STATUS.REVOKED, actorPrincipalId, ip });
}

async function listMembers(workspaceId) {
  const [rows] = await pool.query(
    `SELECT p.id AS principal_id, p.email, p.display_name, p.status AS principal_status, p.is_independent,
            m.role, m.status, m.created_at, m.activated_at, m.revoked_at
       FROM workspace_memberships m JOIN connect_principals p ON p.id = m.principal_id
      WHERE m.workspace_id = ? ORDER BY p.display_name, p.email`, [workspaceId]);
  return rows;
}

// ── sources ──
async function listSources(workspaceId) {
  const [rows] = await pool.query(
    `SELECT l.id AS link_id, t.id AS source_tenant_id, t.source_system, t.source_tenant_id AS external_tenant_id,
            t.status, l.linked_at, l.linked_by
       FROM workspace_source_links l JOIN source_tenants t ON t.id = l.source_tenant_id
      WHERE l.workspace_id = ? ORDER BY t.source_system`, [workspaceId]);
  return rows;
}

// Register a CRM source tenant without linking to a workspace yet.
async function registerCrmSourceTenant({ sourceTenantId, status = 'active', actorPrincipalId = null, ip = null }) {
  const ext = String(sourceTenantId || '').trim();
  if (!ext || ext.length > 191) throw new AppError('A source tenant id is needed (1-191 chars)', 400);
  if (!Object.values(SOURCE_SYSTEMS).includes('CRM')) throw new AppError('Source system must be CRM', 400); // Will be validated by caller for CRM
  const [[existing]] = await pool.query(
    'SELECT id, source_system FROM source_tenants WHERE source_tenant_id = ? AND source_system = ?',
    [ext, 'CRM']
  );
  if (existing) throw new AppError('A CRM source tenant with that source_tenant_id already exists', 409);
  const id = uuidv4();
  try {
    await pool.execute(
      'INSERT INTO source_tenants (id, source_system, source_tenant_id, status) VALUES (?, ?, ?, ?)',
      [id, 'CRM', ext, status]
    );
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') throw new AppError('A CRM source tenant with that source_tenant_id already exists', 409);
    throw e;
  }
  await audit.record({ workspaceId: null, actorPrincipalId, action: 'source_tenant.registered', targetType: 'source_tenant', targetId: id,
    detail: { source_system: 'CRM', source_tenant_id: ext, status } });
  return { id, source_system: 'CRM', source_tenant_id: ext, status };
}

// Link a registered CRM source tenant to an existing workspace.
async function linkCrmSourceTenant({ workspaceId, sourceTenantId, actorPrincipalId = null, ip = null }) {
  const ext = String(sourceTenantId || '').trim();
  if (!ext || ext.length > 191) throw new AppError('A source tenant id is needed (1-191 chars)', 400);
  await requireWorkspace(workspaceId);

  // Cross-source guard: linking a CRM source into a workspace that already has
  // an HRMS source requires a verified, active company mapping.
  const existingSources = await listSources(workspaceId);
  const hrmsSource = existingSources.find((s) => s.source_system === 'HRMS');
  if (hrmsSource) {
    const [[crmTenant]] = await pool.query('SELECT id FROM source_tenants WHERE source_tenant_id = ? AND source_system = ?', [ext, 'CRM']);
    const ok = await companyMappings.hasVerifiedCrossSource(workspaceId, hrmsSource.source_tenant_id, crmTenant?.id);
    if (!ok) {
      throw new AppError('A verified company mapping is required before linking sources across HRMS and CRM.', 409, 'company_mapping_not_verified');
    }
  }

  const [[tenant]] = await pool.query('SELECT id, source_system FROM source_tenants WHERE source_tenant_id = ? AND source_system = ?',
    [ext, 'CRM']);
  if (!tenant) throw new AppError('That CRM source tenant is not registered', 404);

  const [[existingLink]] = await pool.query(
    'SELECT id, workspace_id FROM workspace_source_links WHERE source_tenant_id = ?', [tenant.id]);
  if (existingLink) {
    if (existingLink.workspace_id === workspaceId) {
      return listSources(workspaceId);          // already linked: idempotent
    }
    throw new AppError('That CRM source tenant is already linked to a different workspace', 409);
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    try {
      await conn.execute(
        'INSERT INTO workspace_source_links (id, workspace_id, source_tenant_id, linked_by) VALUES (?, ?, ?, ?)',
        [uuidv4(), workspaceId, tenant.id, actorPrincipalId]);
      await conn.commit();
      await audit.record({ workspaceId, actorPrincipalId, action: 'source.linked', targetType: 'source_tenant', targetId: tenant.id,
        detail: { system: 'CRM', externalTenantId: ext }, ip });
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    }
  } finally { conn.release(); }
  return listSources(workspaceId);
}

// Unlink a CRM source tenant from a workspace.
async function unlinkCrmSourceTenant({ workspaceId, linkId, actorPrincipalId = null, ip = null }) {
  // CRM-only: the link's source tenant must be a CRM source (the row id is a
  // UUID, so the source system has to be read from source_tenants, not guessed
  // from the id).
  const [[link]] = await pool.query(
    `SELECT l.id, l.source_tenant_id
       FROM workspace_source_links l JOIN source_tenants t ON t.id = l.source_tenant_id
      WHERE l.id = ? AND l.workspace_id = ? AND t.source_system = 'CRM'`,
    [linkId, workspaceId]);
  if (!link) throw new AppError('That CRM source link was not found in this workspace', 404);
  await pool.execute('DELETE FROM workspace_source_links WHERE id = ?', [linkId]);
  await audit.record({ workspaceId, actorPrincipalId, action: 'source.unlinked', targetType: 'source_tenant', targetId: link.source_tenant_id, ip });
  return listSources(workspaceId);
}

async function linkSource({ workspaceId, sourceSystem, sourceTenantId, actorPrincipalId = null, ip = null }) {
  const system = String(sourceSystem || '').toUpperCase();
  if (!Object.values(SOURCE_SYSTEMS).includes(system)) throw new AppError('A source must be HRMS or CRM', 400);
  const ext = String(sourceTenantId || '').trim();
  if (!ext || ext.length > 191) throw new AppError('A source tenant id is needed', 400);
  await requireWorkspace(workspaceId);

  // Cross-source guard: adding a source of a different system than the ones
  // already linked to this workspace requires a verified, active company
  // mapping covering both tenants. Single-source and same-system links keep
  // the legacy behaviour.
  const existingSources = await listSources(workspaceId);
  const otherSystem = system === 'HRMS' ? 'CRM' : 'HRMS';
  const otherSource = existingSources.find((s) => s.source_system === otherSystem);
  if (otherSource) {
    const [[newTenant]] = await pool.query(
      'SELECT id FROM source_tenants WHERE source_system = ? AND source_tenant_id = ?', [system, ext]);
    const ok = await companyMappings.hasVerifiedCrossSource(
      workspaceId, system === 'HRMS' ? newTenant?.id : otherSource.source_tenant_id,
      system === 'CRM' ? newTenant?.id : otherSource.source_tenant_id);
    if (!ok) {
      throw new AppError('A verified company mapping is required before linking sources across HRMS and CRM.', 409, 'company_mapping_not_verified');
    }
  }

  const [[existing]] = await pool.query(
    `SELECT t.id, l.workspace_id
       FROM source_tenants t LEFT JOIN workspace_source_links l ON l.source_tenant_id = t.id
      WHERE t.source_system = ? AND t.source_tenant_id = ?`, [system, ext]);

  if (existing) {
    if (existing.workspace_id === workspaceId) {
      return listSources(workspaceId);          // already linked: idempotent, no duplicate workspace
    }
    if (existing.workspace_id) {
      throw new AppError('That source tenant is already linked to a different workspace', 409);
    }
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    let tenantId = existing?.id;
    if (!tenantId) {
      tenantId = uuidv4();
      await conn.execute('INSERT INTO source_tenants (id, source_system, source_tenant_id) VALUES (?, ?, ?)', [tenantId, system, ext]);
    }
    await conn.execute(
      'INSERT INTO workspace_source_links (id, workspace_id, source_tenant_id, linked_by) VALUES (?, ?, ?, ?)',
      [uuidv4(), workspaceId, tenantId, actorPrincipalId]);
    await conn.commit();
    await audit.record({ workspaceId, actorPrincipalId, action: 'source.linked', targetType: 'source_tenant', targetId: tenantId, detail: { system, externalTenantId: ext } });
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally { conn.release(); }
  return listSources(workspaceId);
}

async function unlinkSource({ workspaceId, linkId, actorPrincipalId = null, ip = null }) {
  const [[link]] = await pool.query('SELECT id, source_tenant_id FROM workspace_source_links WHERE id = ? AND workspace_id = ?', [linkId, workspaceId]);
  if (!link) throw new AppError('That source link was not found in this workspace', 404);
  await pool.execute('DELETE FROM workspace_source_links WHERE id = ?', [linkId]);
  await audit.record({ workspaceId, actorPrincipalId, action: 'source.unlinked', targetType: 'source_tenant', targetId: link.source_tenant_id, ip });
  return listSources(workspaceId);
}

// ── provisioning (one transaction) ──
// Creating a workspace with its sources and first members is ONE logical
// operation: a workspace that exists but silently lost its source link or its
// first admin is worse than no workspace. Every write below — the workspace,
// each source tenant and link, each principal, each membership, and every
// success audit row — runs on one connection inside one transaction.
//
// The only non-transactional part is the FAILURE audit: after a rollback it is
// written on a fresh connection, so a failed attempt is still recorded, while
// no success row can survive a rollback. Retrying is therefore safe: the failed
// attempt left nothing behind, and the tenant/link/principal/membership writes
// are all keyed or looked up first, so a retry cannot duplicate them.
async function provision({ name, sources = [], members = [], actorPrincipalId = null, ip = null }) {
  const clean = String(name || '').trim();
  if (clean.length < 2 || clean.length > 200) throw new AppError('Give the workspace a name (2–200 characters)', 400);

  // Validate the whole request before opening a transaction, so an obvious
  // mistake (bad role, missing tenant id) changes nothing at all.
  const src = sources.map((s) => {
    const system = String(s?.sourceSystem || '').toUpperCase();
    const ext = String(s?.sourceTenantId ?? s?.sourceTenant ?? '').trim();
    if (!Object.values(SOURCE_SYSTEMS).includes(system)) throw new AppError('A source must be HRMS or CRM', 400);
    if (!ext || ext.length > 191) throw new AppError('A source tenant id is needed', 400);
    return { system, ext };
  });
  const mem = members.map((m) => {
    const role = m?.role ?? WORKSPACE_ROLES.MEMBER;
    if (!isWorkspaceRole(role)) throw new AppError('Only WORKSPACE_ADMIN and MEMBER exist as workspace roles', 400);
    const email = String(m?.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) throw new AppError('Each member needs a valid email address', 400);
    return { email, role, displayName: m?.displayName || m?.name || '', password: m?.password };
  });

  const workspaceId = uuidv4();
  const conn = await pool.getConnection();
  const createdMembers = [];
  try {
    await conn.beginTransaction();

    await conn.execute(
      'INSERT INTO connect_workspaces (id, name, status, is_legacy, created_by) VALUES (?, ?, ?, 0, ?)',
      [workspaceId, clean, 'active', actorPrincipalId]);
    await audit.record({
      workspaceId, actorPrincipalId, action: 'workspace.created', targetType: 'workspace',
      targetId: workspaceId, detail: { name: clean }, ip, conn,
    });

    for (const s of src) {
      const [[existing]] = await conn.query(
        `SELECT t.id, l.workspace_id
           FROM source_tenants t LEFT JOIN workspace_source_links l ON l.source_tenant_id = t.id
          WHERE t.source_system = ? AND t.source_tenant_id = ?`, [s.system, s.ext]);
      if (existing?.workspace_id && existing.workspace_id !== workspaceId) {
        throw new AppError('That source tenant is already linked to a different workspace', 409);
      }
      let tenantId = existing?.id;
      if (!tenantId) {
        tenantId = uuidv4();
        await conn.execute('INSERT INTO source_tenants (id, source_system, source_tenant_id) VALUES (?, ?, ?)',
          [tenantId, s.system, s.ext]);
      }
      const [[link]] = await conn.query(
        'SELECT id FROM workspace_source_links WHERE workspace_id = ? AND source_tenant_id = ?', [workspaceId, tenantId]);
      if (!link) {
        await conn.execute('INSERT INTO workspace_source_links (id, workspace_id, source_tenant_id, linked_by) VALUES (?, ?, ?, ?)',
          [uuidv4(), workspaceId, tenantId, actorPrincipalId]);
      }
      await audit.record({
        workspaceId, actorPrincipalId, action: 'source.linked', targetType: 'source_tenant', targetId: tenantId,
        detail: { system: s.system, externalTenantId: s.ext }, ip, conn,
      });
    }

    for (const m of mem) {
      const [[existing]] = await conn.query('SELECT id FROM connect_principals WHERE email = ? LIMIT 1', [m.email]);
      let principalId = existing?.id;
      if (!principalId) {
        const p = await identity.create({
          email: m.email, displayName: m.displayName, password: m.password, independent: true,
        }, conn);
        principalId = p.id;
        await audit.record({
          workspaceId, actorPrincipalId, action: 'principal.created', targetType: 'principal',
          targetId: principalId, detail: { email: m.email, independent: true, viaProvisioning: true }, ip, conn,
        });
      }
      const [[alreadyMember]] = await conn.query(
        'SELECT id FROM workspace_memberships WHERE workspace_id = ? AND principal_id = ?', [workspaceId, principalId]);
      if (alreadyMember) {
        await conn.execute(
          `UPDATE workspace_memberships SET role = ?, status = 'active', activated_at = COALESCE(activated_at, NOW()), revoked_at = NULL
            WHERE id = ?`, [m.role, alreadyMember.id]);
      } else {
        await conn.execute(
          `INSERT INTO workspace_memberships (id, workspace_id, principal_id, role, status, invited_by, activated_at)
           VALUES (?, ?, ?, ?, 'active', ?, NOW())`, [uuidv4(), workspaceId, principalId, m.role, actorPrincipalId]);
      }
      await audit.record({
        workspaceId, actorPrincipalId, action: 'membership.added', targetType: 'principal', targetId: principalId,
        detail: { role: m.role, status: 'active' }, ip, conn,
      });
      createdMembers.push({ principalId, email: m.email, role: m.role });
    }

    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    // Deliberate failure record, written outside the rolled-back transaction and
    // best-effort: it must never claim anything was created.
    await audit.record({
      workspaceId: null, actorPrincipalId, action: 'workspace.provision_failed', targetType: 'workspace',
      targetId: workspaceId, outcome: 'failure',
      detail: { name: clean, reason: String(e.message || e).slice(0, 200) }, ip,
    });
    throw e;
  } finally {
    conn.release();
  }

  return { workspace: await get(workspaceId), sources: await listSources(workspaceId), members: createdMembers };
}

// ── automatic handoff workspace provisioning ──
// Ensures a Connect workspace exists for a source tenant the first time an
// eligible organisation administrator completes a valid handoff. All writes
// are keyed on the immutable (source_system, source_tenant_id) identity and
// rely on database-level uniqueness; concurrent first launches resolve to a
// single workspace.
async function getSourceTenant(system, ext) {
  const [[row]] = await pool.query(
    'SELECT id, source_system, source_tenant_id, status FROM source_tenants WHERE source_system = ? AND source_tenant_id = ?',
    [system, ext]);
  return row || null;
}

async function getSourceLink(sourceTenantId) {
  const [[row]] = await pool.query(
    'SELECT workspace_id FROM workspace_source_links WHERE source_tenant_id = ?', [sourceTenantId]);
  return row || null;
}

async function createWorkspaceAndLink(system, ext, sourceTenantId) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await getSourceLink(sourceTenantId);
    if (existing) return existing.workspace_id;
    const workspaceId = uuidv4();
    const name = String(`${system} ${ext}`).trim().slice(0, 200) || 'Workspace';
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.execute(
        'INSERT INTO connect_workspaces (id, name, status, is_legacy, created_by) VALUES (?, ?, ?, 0, ?)',
        [workspaceId, name, 'active', null]);
      await conn.execute(
        'INSERT INTO workspace_source_links (id, workspace_id, source_tenant_id, linked_by) VALUES (?, ?, ?, ?)',
        [uuidv4(), workspaceId, sourceTenantId, null]);
      await conn.commit();
      return workspaceId;
    } catch (e) {
      await conn.rollback().catch(() => {});
      if (e && e.code === 'ER_DUP_ENTRY') {
        const l = await getSourceLink(sourceTenantId);
        if (l) return l.workspace_id;
        continue;
      }
      throw e;
    } finally {
      conn.release();
    }
  }
  throw new AppError('Could not provision a workspace for this organisation.', 500, 'provisioning_failed');
}

async function ensurePrincipalForSource(sourceTenantId, system, ext, sourceUserId, email, displayName) {
  const [[idRow]] = await pool.query(
    'SELECT id, principal_id, verification_status FROM external_identities WHERE source_tenant_id = ? AND source_user_id = ?',
    [sourceTenantId, sourceUserId]);
  if (idRow) {
    if (idRow.verification_status !== 'verified') {
      throw new AppError('Your account is not verified for Connect. An administrator must complete the identity mapping.', 403, 'unverified_identity');
    }
    const p = await identity.get(idRow.principal_id);
    if (p) return p;
  }

  let addr = (email && String(email).includes('@'))
    ? String(email).trim().toLowerCase()
    : `${String(system).toLowerCase()}-${ext}-${sourceUserId}@connect.local`.toLowerCase();
  addr = addr.replace(/[^a-z0-9@._-]/g, '-').slice(0, 255);
  if (!addr.includes('@')) addr = `${addr}@connect.local`;

  let principal = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      principal = await identity.create({ email: addr, displayName: displayName || (email && String(email).includes('@') ? email : 'Unnamed member'), password: null, independent: false, isPlatformAdmin: false });
      break;
    } catch (e) {
      if (e && e.statusCode === 409) {
        addr = `${addr.split('@')[0]}-${uuidv4().slice(0, 8)}@${addr.split('@')[1] || 'connect.local'}`;
        continue;
      }
      throw e;
    }
  }
  if (!principal) throw new AppError('Could not create a Connect account for this user.', 500, 'provisioning_failed');
  try { await identity.setStatus(principal.id, 'active'); } catch (e) { /* ignore */ }

  try {
    await pool.execute(
      `INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status, verification_method, verified_at, verified_by)
       VALUES (?, ?, ?, ?, 'verified', 'handoff', NOW(), NULL)`,
      [uuidv4(), sourceTenantId, String(sourceUserId).slice(0, 191), principal.id]);
  } catch (e) {
    if (e && e.code === 'ER_DUP_ENTRY') {
      const [[again]] = await pool.query(
        'SELECT principal_id FROM external_identities WHERE source_tenant_id = ? AND source_user_id = ?',
        [sourceTenantId, sourceUserId]);
      if (again) {
        // Lost a concurrent identity race: remove the unused principal we made.
        if (principal && principal.id !== again.principal_id) {
          await pool.execute('DELETE FROM connect_principals WHERE id = ?', [principal.id]).catch(() => {});
        }
        return identity.get(again.principal_id);
      }
    }
    throw e;
  }
  return identity.get(principal.id);
}

async function ensureHandoffWorkspace({ sourceSystem, sourceTenantExternalId, sub, isAdmin, email, displayName, ip }) {
  const system = String(sourceSystem || '').toUpperCase();
  if (!Object.values(SOURCE_SYSTEMS).includes(system)) {
    throw new AppError('A source must be HRMS or CRM', 400);
  }
  const ext = String(sourceTenantExternalId || '').trim();
  if (!ext) throw new AppError('Your organisation is not linked to any Connect workspace.', 403, 'tenant_not_linked');
  const sourceUserId = String(sub || '').trim();
  if (!sourceUserId) throw new AppError('Invalid subject claim.', 401, 'invalid_claims');

  // 1. register or look up the immutable source tenant
  let sourceTenant = await getSourceTenant(system, ext);
  if (!sourceTenant) {
    const id = uuidv4();
    try {
      await pool.execute(
        'INSERT INTO source_tenants (id, source_system, source_tenant_id, status) VALUES (?, ?, ?, ?)',
        [id, system, ext, 'active']);
      sourceTenant = { id, source_system: system, source_tenant_id: ext, status: 'active' };
    } catch (e) {
      if (e && e.code === 'ER_DUP_ENTRY') {
        sourceTenant = await getSourceTenant(system, ext);
      } else {
        throw e;
      }
    }
  }
  if (!sourceTenant) throw new AppError('Could not register your organisation.', 500, 'provisioning_failed');
  if (sourceTenant.status !== 'active') {
    throw new AppError('Your organisation is not active.', 403, 'tenant_not_linked');
  }

  // 2. Resolve the shared workspace.
  //    a) A company mapping for this source tenant takes precedence. Verified+active
  //       uses its workspace. Any other mapping status fails safely (no fall-through).
  //    b) Otherwise a genuinely legacy source tenant with a workspace link reuses it.
  //    c) Otherwise only an eligible admin may bootstrap (and only if no mapping exists).
  let workspaceId = null;
  const existingMapping = await companyMappings.getForSourceTenant(sourceTenant.id);
  if (existingMapping) {
    if (existingMapping.verification_status === 'verified' && existingMapping.status === 'active' && existingMapping.workspace_id) {
      workspaceId = existingMapping.workspace_id;
      try { await companyMappings.ensureLinksForMapping(existingMapping); } catch (e) { /* non-fatal */ }
    } else {
      throw new AppError('Your company mapping is not verified. An administrator must complete company linking before Connect can be used.', 403, 'company_mapping_not_verified');
    }
  } else {
    const link = await getSourceLink(sourceTenant.id);
    if (link) workspaceId = link.workspace_id;
    if (!workspaceId) {
      if (!isAdmin) {
        throw new AppError('Your organisation is not linked to any Connect workspace.', 403, 'tenant_not_linked');
      }
      workspaceId = await createWorkspaceAndLink(system, ext, sourceTenant.id);
      let mappingOk = false;
      try {
        const m = await companyMappings.create({
          workspaceId,
          hrmsSourceTenantId: system === 'HRMS' ? sourceTenant.id : null,
          crmSourceTenantId: system === 'CRM' ? sourceTenant.id : null,
          actorPrincipalId: null,
        });
        await companyMappings.verify({ mappingId: m.id, actorPrincipalId: null, method: 'bootstrap_handoff', ip });
        mappingOk = true;
      } catch (e) {
        // A concurrent bootstrap may have won the unique key. Re-read the
        // mapping and continue only when it is verified and active; never
        // continue into an unverified workspace.
        let existing = await companyMappings.getForSourceTenant(sourceTenant.id);
        if (existing?.status === 'active' && existing.verification_status === 'verified' && existing.workspace_id) {
          workspaceId = existing.workspace_id;
          mappingOk = true;
        } else if (existing?.status === 'active' && existing.verification_status === 'pending' && existing.workspace_id === workspaceId) {
          // The concurrent bootstrap created the same single-source mapping for
          // this same workspace. Verifying it is the same bootstrap step, not a
          // cross-source approval; never touch a mapping with another source.
          const singleSource = system === 'HRMS'
            ? existing.hrms_source_tenant_id === sourceTenant.id && !existing.crm_source_tenant_id
            : existing.crm_source_tenant_id === sourceTenant.id && !existing.hrms_source_tenant_id;
          if (singleSource) {
            try {
              const verified = await companyMappings.verify({ mappingId: existing.id, actorPrincipalId: null, method: 'bootstrap_handoff', ip });
              if (verified?.status === 'active' && verified.verification_status === 'verified') {
                workspaceId = verified.workspace_id;
                mappingOk = true;
              }
            } catch (verifyErr) {
              existing = await companyMappings.getForSourceTenant(sourceTenant.id);
              if (existing?.status === 'active' && existing.verification_status === 'verified' && existing.workspace_id) {
                workspaceId = existing.workspace_id;
                mappingOk = true;
              }
            }
          }
        }
      }
      if (!mappingOk) {
        throw new AppError('Your company mapping could not be verified. An administrator must complete company linking before Connect can be used.', 403, 'company_mapping_not_verified');
      }
    }
  }

  // 3. create or reuse the source identity and principal
  const principal = await ensurePrincipalForSource(sourceTenant.id, system, ext, sourceUserId, email, displayName);

  // 4. create or activate the membership (never platform admin)
  const existingMembership = await membership(principal.id, workspaceId, { fresh: true });
  const role = isAdmin ? WORKSPACE_ROLES.WORKSPACE_ADMIN : WORKSPACE_ROLES.MEMBER;
  if (!existingMembership) {
    await addMember({ workspaceId, principalId: principal.id, role, status: MEMBERSHIP_STATUS.ACTIVE, actorPrincipalId: null, ip });
  } else if (existingMembership.status !== 'active') {
    await updateMember({ workspaceId, principalId: principal.id, status: MEMBERSHIP_STATUS.ACTIVE, actorPrincipalId: null, ip });
  }

  return { workspaceId, principalId: principal.id };
}

// ── per-workspace meeting settings ──

async function meetingSettings(workspaceId) {
  const [[row]] = await pool.query('SELECT * FROM workspace_meeting_settings WHERE workspace_id = ?', [workspaceId]);
  return row || null;
}

async function saveMeetingSettings(workspaceId, { remindMin, remindEmail, remindNotify, remindHost, updatedBy }) {
  await pool.execute(
    `INSERT INTO workspace_meeting_settings (workspace_id, remind_min, remind_email, remind_notify, remind_host, updated_by)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE remind_min = VALUES(remind_min), remind_email = VALUES(remind_email),
       remind_notify = VALUES(remind_notify), remind_host = VALUES(remind_host), updated_by = VALUES(updated_by)`,
    [workspaceId, remindMin, remindEmail ? 1 : 0, remindNotify ? 1 : 0, remindHost ? 1 : 0, updatedBy || null]);
  return meetingSettings(workspaceId);
}

module.exports = {
  get, requireWorkspace, create, update, listAll, provision,
  membership, listForPrincipal, addMember, updateMember, revokeMember, listMembers, forget,
  listSources, linkSource, unlinkSource,
  registerCrmSourceTenant, linkCrmSourceTenant, unlinkCrmSourceTenant,
  ensureHandoffWorkspace,
  meetingSettings, saveMeetingSettings,
};
