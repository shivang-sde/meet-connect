// ─────────────────────────────────────────────────────────────
// src/admin/crmApi.js  —  the CRM integration administration calls
// ─────────────────────────────────────────────────────────────
// Only the existing Connect administration APIs (Phase 3.3 provisioning and
// the Phase 3.5 read-only views). No signing key, shared secret or handoff
// token is ever requested or held here.
// ─────────────────────────────────────────────────────────────

import api from '../api/axios';

const data = (res) => (res.data && res.data.data) || {};

export const crmAdminApi = {
  sourceTenants: () => api.get('/admin/crm/source-tenants').then(data),
  identities: () => api.get('/admin/crm/identities').then(data),
  syncBatches: () => api.get('/admin/crm/sync-batches').then(data),
  discrepancies: () => api.get('/admin/crm/discrepancies').then(data),
  workspaces: () => api.get('/admin/workspaces').then(data),
  searchPrincipals: (q) => api.get('/admin/principals', { params: { q } }).then(data),
  registerSourceTenant: (sourceTenantId) =>
    api.post('/admin/source-tenants/crm', { sourceTenantId }).then(data),
  linkSourceTenant: (workspaceId, sourceTenantId) =>
    api.post(`/admin/workspaces/${workspaceId}/source-tenants/crm`, { sourceTenantId }).then(data),
  unlinkSourceTenant: (linkId) =>
    api.delete(`/admin/crm/source-tenants/${linkId}`).then(data),
  registerIdentity: (principalId, body) =>
    api.post(`/admin/principals/${principalId}/identities/crm`, body).then(data),
  setIdentityVerification: (identityId, { verified }) =>
    api.patch(`/admin/identities/${identityId}`, { verified }).then(data),
};

/** The backend's own message when it sent one; never a stack trace. */
export function errorMessage(err, fallback = 'Something went wrong') {
  return err?.response?.data?.message || err?.message || fallback;
}

/** Machine-readable reason from a Connect error body, when there is one. */
export function errorCode(err) {
  return err?.response?.data?.code || null;
}

export const formatWhen = (value) => {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('en-IN', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
};
