// ─────────────────────────────────────────────────────────────
// test/externalFixtures.js  —  shared setup for the Phase 5.2/5.3 API tests
// ─────────────────────────────────────────────────────────────
// LiveKit must be "configured" before src/app loads. A test file sets the three
// variables, then requires this module.
// ─────────────────────────────────────────────────────────────

const { v4: uuidv4 } = require('uuid');
const h = require('./helpers');
const credentials = require('../src/services/integrationCredentialService');

let seq = 0;
const uniq = (p = 'ref') => `${p}-${Date.now()}-${++seq}`;

const BASE = '/api/service/v1/meetings';

const meetingBody = (over = {}) => ({
  externalMeetingRef: uniq('ext'),
  title: 'Integration meeting',
  startsAt: new Date(Date.now() + 3600 * 1000).toISOString(),
  durationMin: 30,
  timezone: 'Asia/Kolkata',
  ...over,
});

/**
 * A workspace linked to one source tenant, one member with a verified identity,
 * and a credential with every scope.
 */
async function setupSource({ system = 'HRMS', tenant = uniq('tenant'), workspaceName = 'External meet workspace', scopes, principal = true } = {}) {
  const w = await h.makeWorkspace(workspaceName);
  await h.workspaces.linkSource({ workspaceId: w.id, sourceSystem: system, sourceTenantId: tenant });
  const [[t]] = await h.pool.query('SELECT id FROM source_tenants WHERE source_system = ? AND source_tenant_id = ?', [system, tenant]);

  let p = null;
  let sourceUserId = null;
  if (principal) {
    p = await h.makePrincipal();
    await h.addMember(w.id, p.id);
    sourceUserId = uniq('src-user');
    await h.pool.execute(
      "INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status) VALUES (?, ?, ?, ?, 'verified')",
      [uuidv4(), t.id, sourceUserId, p.id],
    );
  }

  const cred = await credentials.issue({ sourceSystem: system, sourceTenantId: tenant, scopes, label: `${system} test` });
  return { w, p, tenant, tenantRowId: t.id, sourceUserId, cred };
}

/** A second mapped user in the same workspace (co-host, other tester…). */
async function addMappedUser(src, { verify = 'verified' } = {}) {
  const p = await h.makePrincipal();
  await h.addMember(src.w.id, p.id);
  const sourceUserId = uniq('src-user');
  await h.pool.execute(
    'INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status) VALUES (?, ?, ?, ?, ?)',
    [uuidv4(), src.tenantRowId, sourceUserId, p.id, verify],
  );
  return { p, sourceUserId };
}

const auth = (req, cred) => (cred ? req.set('X-Connect-Service-Credential', cred) : req);

const create = (cred, body) => auth(h.request(h.app).post(BASE), cred).send(body);
const read = (cred, ref) => auth(h.request(h.app).get(`${BASE}/${encodeURIComponent(ref)}`), cred);
const patch = (cred, ref, body) => auth(h.request(h.app).patch(`${BASE}/${encodeURIComponent(ref)}`), cred).send(body);
const cancel = (cred, ref, body = {}) => auth(h.request(h.app).post(`${BASE}/${encodeURIComponent(ref)}/cancel`), cred).send(body);
const invite = (cred, ref, body) => auth(h.request(h.app).post(`${BASE}/${encodeURIComponent(ref)}/invitations`), cred).send(body);
const revokeInvite = (cred, ref, invRef, body = {}) => auth(h.request(h.app).delete(`${BASE}/${encodeURIComponent(ref)}/invitations/${encodeURIComponent(invRef)}`), cred).send(body);
const events = (cred, query = '') => auth(h.request(h.app).get(`${BASE}/events${query}`), cred);
const ack = (cred, eventId) => auth(h.request(h.app).post(`${BASE}/events/${encodeURIComponent(eventId)}/ack`), cred).send({});

/** Create one meeting through the API; returns { meeting, ref, src, body }. */
async function createMeeting(src, over = {}, extra = {}) {
  const body = { ...meetingBody(over), sourceUserId: src.sourceUserId };
  const res = await create(src.cred.credential, body);
  if (res.status !== 201) throw new Error(`setup create failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { meeting: res.body.data, ref: body.externalMeetingRef, src, body, ...extra };
}

module.exports = {
  h, credentials, uniq, meetingBody, setupSource, addMappedUser, createMeeting, auth,
  create, read, patch, cancel, invite, revokeInvite, events, ack, BASE,
};
