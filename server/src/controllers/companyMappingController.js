const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const cm = require('../services/companyMappingService');

const str = (v) => (v === null || v === undefined ? null : String(v));

async function list(req, res, next) {
  try {
    const rows = await cm.listAll();
    res.json({ success: true, data: { mappings: rows } });
  } catch (e) { next(e); }
}

async function getOne(req, res, next) {
  try {
    const m = await cm.get(req.params.id);
    if (!m) throw new AppError('Company mapping not found.', 404);
    res.json({ success: true, data: { mapping: m } });
  } catch (e) { next(e); }
}

async function create(req, res, next) {
  try {
    const b = req.body || {};
    const m = await cm.create({
      workspaceId: b.workspaceId || b.workspace_id || null,
      hrmsSourceTenantId: b.hrmsSourceTenantId || b.hrms_source_tenant_id || null,
      crmSourceTenantId: b.crmSourceTenantId || b.crm_source_tenant_id || null,
      actorPrincipalId: req.user?.principalId || null,
      ip: req.ip,
    });
    res.status(201).json({ success: true, data: { mapping: m } });
  } catch (e) { next(e); }
}

async function verify(req, res, next) {
  try {
    const m = await cm.verify({
      mappingId: req.params.id,
      actorPrincipalId: req.user?.principalId || null,
      method: (req.body && (req.body.method || req.body.verificationMethod)) || 'admin_verified',
      ip: req.ip,
    });
    res.json({ success: true, data: { mapping: m } });
  } catch (e) { next(e); }
}

async function revoke(req, res, next) {
  try {
    const m = await cm.revoke({
      mappingId: req.params.id,
      actorPrincipalId: req.user?.principalId || null,
      ip: req.ip,
    });
    res.json({ success: true, data: { mapping: m } });
  } catch (e) { next(e); }
}

async function linkWorkspace(req, res, next) {
  try {
    const b = req.body || {};
    const m = await cm.linkWorkspace({
      mappingId: req.params.id,
      workspaceId: b.workspaceId || b.workspace_id,
      actorPrincipalId: req.user?.principalId || null,
      ip: req.ip,
    });
    res.json({ success: true, data: { mapping: m } });
  } catch (e) { next(e); }
}

async function linkSource(req, res, next) {
  try {
    const b = req.body || {};
    const m = await cm.linkSourceTenant({
      mappingId: req.params.id,
      system: b.system || b.sourceSystem,
      sourceTenantId: b.sourceTenantId || b.source_tenant_id,
      actorPrincipalId: req.user?.principalId || null,
      ip: req.ip,
    });
    res.json({ success: true, data: { mapping: m } });
  } catch (e) { next(e); }
}

async function correct(req, res, next) {
  try {
    const b = req.body || {};
    const pick = (camel, snake) => (Object.prototype.hasOwnProperty.call(b, camel)
      ? b[camel]
      : (Object.prototype.hasOwnProperty.call(b, snake) ? b[snake] : undefined));
    const m = await cm.correct({
      mappingId: req.params.id,
      reason: b.reason,
      workspaceId: pick('workspaceId', 'workspace_id'),
      hrmsSourceTenantId: pick('hrmsSourceTenantId', 'hrms_source_tenant_id'),
      crmSourceTenantId: pick('crmSourceTenantId', 'crm_source_tenant_id'),
      actorPrincipalId: req.user?.principalId || null,
      ip: req.ip,
    });
    res.json({ success: true, message: 'Mapping corrected and reset to pending verification', data: { mapping: m } });
  } catch (e) { next(e); }
}

async function syncStatus(req, res, next) {
  try {
    const data = await cm.syncStatusForMapping(req.params.id);
    if (!data) throw new AppError('Company mapping not found.', 404);
    res.json({ success: true, data });
  } catch (e) { next(e); }
}

async function retrySync(req, res, next) {
  try {
    const b = req.body || {};
    const data = await cm.retrySync({
      mappingId: req.params.id,
      sourceSystem: b.sourceSystem || b.system || null,
      actorPrincipalId: req.user?.principalId || null,
      ip: req.ip,
    });
    res.status(202).json({ success: true, message: 'Synchronization requested', data });
  } catch (e) { next(e); }
}

module.exports = { list, getOne, create, verify, revoke, linkWorkspace, linkSource, correct, syncStatus, retrySync };
