// Phase 1 — Checkpoint 2/3: workspaces, memberships, roles, workspace selection.
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const cm = require('../src/services/companyMappingService');

test.before(async () => { await h.ensureSchema(); });
test.after(async () => { await h.close(); });

test('a workspace can be provisioned with HRMS only, CRM only, or both', async () => {
  const hrmsOnly = await h.makeWorkspace('HRMS only', [{ system: 'HRMS', tenantId: `hrms-${Date.now()}-a` }]);
  const crmOnly = await h.makeWorkspace('CRM only', [{ system: 'CRM', tenantId: `crm-${Date.now()}-a` }]);
  // A cross-source workspace requires a verified company mapping before the
  // second source can be linked (new contract).
  const hrmsExtB = `hrms-${Date.now()}-b`;
  const crmExtB = `crm-${Date.now()}-b`;
  const both = await h.makeWorkspace('Both', [{ system: 'HRMS', tenantId: hrmsExtB }]);
  const crmReg = await h.workspaces.registerCrmSourceTenant({ sourceTenantId: crmExtB });
  const [hrmsB] = await h.workspaces.listSources(both.id);
  const mappingB = await cm.create({ workspaceId: both.id, hrmsSourceTenantId: hrmsB.source_tenant_id, crmSourceTenantId: crmReg.id });
  await cm.verify({ mappingId: mappingB.id, method: 'admin_verified' });

  const h1 = await h.workspaces.listSources(hrmsOnly.id);
  const c1 = await h.workspaces.listSources(crmOnly.id);
  const b1 = await h.workspaces.listSources(both.id);

  assert.deepEqual(h1.map((s) => s.source_system), ['HRMS']);
  assert.deepEqual(c1.map((s) => s.source_system), ['CRM']);
  assert.deepEqual(b1.map((s) => s.source_system).sort(), ['CRM', 'HRMS']);
  // A workspace with one source is a normal workspace, not a pending one.
  assert.equal((await h.workspaces.listForPrincipal((await h.makePrincipal()).id)).length, 0);
});

test('a second source can be linked later without duplicating the workspace or the identities', async () => {
  const hrmsExt = `hrms-${Date.now()}-c`;
  const crmExt = `crm-${Date.now()}-c`;
  const ws = await h.makeWorkspace('Grows later', [{ system: 'HRMS', tenantId: hrmsExt }]);
  const p = await h.makePrincipal();
  await h.addMember(ws.id, p.id, 'MEMBER');

  // an identity linked while the workspace had one source
  const [hrms] = await h.workspaces.listSources(ws.id);
  const idn = await h.identity.linkExternal({
    principalId: p.id, sourceTenantId: hrms.source_tenant_id, sourceUserId: 'hrms-42', verified: true, verifiedBy: p.id,
  });

  // Establish a verified company mapping before the cross-source link (new contract).
  const crmReg = await h.workspaces.registerCrmSourceTenant({ sourceTenantId: crmExt });
  const mapping = await cm.create({ workspaceId: ws.id, hrmsSourceTenantId: hrms.source_tenant_id, crmSourceTenantId: crmReg.id });
  await cm.verify({ mappingId: mapping.id, method: 'admin_verified' });

  const before = (await h.workspaces.listAll()).length;
  await h.workspaces.linkSource({ workspaceId: ws.id, sourceSystem: 'CRM', sourceTenantId: crmExt });
  const after = (await h.workspaces.listAll()).length;

  assert.equal(after, before, 'linking a source must not create a workspace');
  const sources = await h.workspaces.listSources(ws.id);
  assert.equal(sources.length, 2);
  // the mapping survives, still verified, still on the same principal
  const identities = await h.identity.listExternal(p.id);
  assert.equal(identities.length, 1);
  assert.equal(identities[0].id, idn.id);
  assert.equal(identities[0].verification_status, 'verified');
  // and only one membership exists
  assert.equal((await h.workspaces.listMembers(ws.id)).length, 1);
});

test('the same source tenant cannot be linked to two workspaces', async () => {
  const tenant = `shared-${Date.now()}`;
  const a = await h.makeWorkspace('Workspace A', [{ system: 'HRMS', tenantId: tenant }]);
  const b = await h.makeWorkspace('Workspace B');
  await assert.rejects(
    () => h.workspaces.linkSource({ workspaceId: b.id, sourceSystem: 'HRMS', sourceTenantId: tenant }),
    /already linked to a different workspace/,
  );
  // linking it to A again is idempotent, not an error and not a duplicate
  const sources = await h.workspaces.linkSource({ workspaceId: a.id, sourceSystem: 'HRMS', sourceTenantId: tenant });
  assert.equal(sources.length, 1);
});

test('one principal can be admin in one workspace and member in another', async () => {
  const [wa, wb] = [await h.makeWorkspace('Admin here'), await h.makeWorkspace('Member there')];
  const p = await h.makePrincipal();
  await h.addMember(wa.id, p.id, 'WORKSPACE_ADMIN');
  await h.addMember(wb.id, p.id, 'MEMBER');

  const list = await h.workspaces.listForPrincipal(p.id);
  assert.equal(list.length, 2);
  assert.equal(list.find((w) => w.id === wa.id).role, 'WORKSPACE_ADMIN');
  assert.equal(list.find((w) => w.id === wb.id).role, 'MEMBER');

  // the role check is per membership, not global
  const asA = await h.cookiesFor(p, wa.id);
  const asB = await h.cookiesFor(p, wb.id);
  const renameA = await h.request(h.app).patch(`/api/workspaces/${wa.id}`).set('Cookie', asA.header).send({ name: 'Renamed by admin' });
  const renameB = await h.request(h.app).patch(`/api/workspaces/${wb.id}`).set('Cookie', asB.header).send({ name: 'Nope' });
  assert.equal(renameA.status, 200);
  assert.equal(renameB.status, 403);
  assert.equal(renameB.body.code, 'WORKSPACE_ADMIN_REQUIRED');
});

test('only WORKSPACE_ADMIN and MEMBER exist as workspace roles', async () => {
  const ws = await h.makeWorkspace();
  const p = await h.makePrincipal();
  await assert.rejects(() => h.addMember(ws.id, p.id, 'HOST'), /Only WORKSPACE_ADMIN and MEMBER/);
  await assert.rejects(() => h.addMember(ws.id, p.id, 'SUPER_ADMIN'), /Only WORKSPACE_ADMIN and MEMBER/);
});

test('an identity mapping never creates membership or access', async () => {
  const ws = await h.makeWorkspace('Mapped', [{ system: 'HRMS', tenantId: `hrms-map-${Date.now()}` }]);
  const p = await h.makePrincipal();
  const [t] = await h.workspaces.listSources(ws.id);

  // unverified by default, and still nothing to authenticate with
  const row = await h.identity.linkExternal({ principalId: p.id, sourceTenantId: t.source_tenant_id, sourceUserId: 'hrms-99' });
  assert.equal(row.verification_status, 'pending');
  assert.equal(await h.identity.verifiedPrincipalFor(t.source_tenant_id, 'hrms-99'), null);

  assert.equal((await h.workspaces.listForPrincipal(p.id)).length, 0);
  const cookies = await h.cookiesFor(p, ws.id);
  const res = await h.request(h.app).get('/api/chat/conversations').set('Cookie', cookies.header);
  assert.equal(res.status, 403);

  // admin verification changes the mapping, still not the membership
  await h.identity.setIdentityVerification(row.id, { verified: true, actorPrincipalId: p.id });
  assert.equal(await h.identity.verifiedPrincipalFor(t.source_tenant_id, 'hrms-99'), p.id);
  assert.equal((await h.workspaces.listForPrincipal(p.id)).length, 0);
});

test('workspace selection: one membership is automatic, several must be chosen, none denies access', async () => {
  // one membership → auto-selected on login
  const ws1 = await h.makeWorkspace('Solo');
  const solo = await h.makePrincipal();
  await h.addMember(ws1.id, solo.id);

  const login = await h.request(h.app).post('/api/auth/login').send({ email: solo.email, password: solo.plainPassword });
  assert.equal(login.status, 200);
  assert.equal(login.body.data.user.workspace.id, ws1.id);
  assert.equal(login.body.data.user.needsWorkspaceSelection, false);

  // two memberships → no workspace is chosen for the person
  const ws2 = await h.makeWorkspace('Second');
  await h.addMember(ws2.id, solo.id);
  const many = await h.makePrincipal();
  await h.addMember(ws1.id, many.id);
  await h.addMember(ws2.id, many.id);

  const agent = h.request.agent(h.app);
  const res = await agent.post('/api/auth/login').send({ email: many.email, password: many.plainPassword });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.user.workspace, null);
  assert.equal(res.body.data.user.needsWorkspaceSelection, true);

  // a scoped route refuses until a workspace is chosen
  const blocked = await agent.get('/api/chat/conversations');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, 'WORKSPACE_REQUIRED');

  // choose one, and it works
  const chosen = await agent.post('/api/auth/workspace').send({ workspaceId: ws2.id });
  assert.equal(chosen.status, 200);
  assert.equal(chosen.body.data.user.workspace.id, ws2.id);
  assert.equal((await agent.get('/api/chat/conversations')).status, 200);

  // choosing a workspace the person is not in is refused
  const foreign = await h.makeWorkspace('Foreign');
  const denied = await agent.post('/api/auth/workspace').send({ workspaceId: foreign.id });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'WORKSPACE_ACCESS_DENIED');

  // zero memberships → signed in but no workspace access
  const nobody = await h.makePrincipal();
  const n = await h.request(h.app).post('/api/auth/login').send({ email: nobody.email, password: nobody.plainPassword });
  assert.equal(n.status, 200);
  assert.equal(n.body.data.user.workspace, null);
});

test('a client cannot switch workspace with a header it is not a member of', async () => {
  const mine = await h.makeWorkspace('Mine');
  const other = await h.makeWorkspace('Not mine');
  const p = await h.makePrincipal();
  await h.addMember(mine.id, p.id);
  const cookies = await h.cookiesFor(p, mine.id);

  const ok = await h.request(h.app).get('/api/chat/conversations').set('Cookie', cookies.header);
  assert.equal(ok.status, 200);

  const spoofed = await h.request(h.app).get('/api/chat/unread')
    .set('Cookie', cookies.header).set('X-Workspace-Id', other.id);
  assert.equal(spoofed.status, 403);
  assert.equal(spoofed.body.code, 'WORKSPACE_ACCESS_DENIED');
});

test('a suspended or revoked membership loses workspace access at once', async () => {
  const ws = await h.makeWorkspace('Membership lifecycle');
  const p = await h.makePrincipal();
  await h.addMember(ws.id, p.id, 'MEMBER');
  const cookies = await h.cookiesFor(p, ws.id);

  assert.equal((await h.request(h.app).get('/api/chat/conversations').set('Cookie', cookies.header)).status, 200);

  await h.workspaces.updateMember({ workspaceId: ws.id, principalId: p.id, status: 'suspended', actorPrincipalId: null });
  const suspended = await h.request(h.app).get('/api/chat/conversations').set('Cookie', cookies.header);
  assert.equal(suspended.status, 403);

  await h.workspaces.updateMember({ workspaceId: ws.id, principalId: p.id, status: 'active', actorPrincipalId: null });
  assert.equal((await h.request(h.app).get('/api/chat/conversations').set('Cookie', cookies.header)).status, 200);

  await h.workspaces.revokeMember({ workspaceId: ws.id, principalId: p.id, actorPrincipalId: null });
  const revoked = await h.request(h.app).get('/api/chat/conversations').set('Cookie', cookies.header);
  assert.equal(revoked.status, 403);
  assert.equal((await h.workspaces.listForPrincipal(p.id)).length, 0);
});

test('provisioning is admin-only and platform provisioning is not a workspace role', async () => {
  const ws = await h.makeWorkspace('Admin API');
  const admin = await h.makePrincipal({ platformAdmin: true });
  const member = await h.makePrincipal();
  await h.addMember(ws.id, admin.id, 'MEMBER');   // platform admin, but only a MEMBER here
  await h.addMember(ws.id, member.id, 'MEMBER');

  const adminCookie = await h.cookiesFor(admin, ws.id);
  const memberCookie = await h.cookiesFor(member, ws.id);

  // a plain member cannot add people
  const denied = await h.request(h.app).post(`/api/workspaces/${ws.id}/members`)
    .set('Cookie', memberCookie.header).send({ email: h.unique('new'), password: 'CorrectHorse123' });
  assert.equal(denied.status, 403);

  // an ordinary workspace admin can
  await h.workspaces.updateMember({ workspaceId: ws.id, principalId: member.id, role: 'WORKSPACE_ADMIN', actorPrincipalId: null });
  const allowed = await h.request(h.app).post(`/api/workspaces/${ws.id}/members`)
    .set('Cookie', memberCookie.header).send({ email: h.unique('invited'), displayName: 'Invited Person', password: 'CorrectHorse123' });
  assert.equal(allowed.status, 201);
  assert.equal((await h.workspaces.listMembers(ws.id)).length, 3);

  // platform provisioning needs the flag, not a workspace role
  const notPlatform = await h.request(h.app).post('/api/admin/workspaces')
    .set('Cookie', memberCookie.header).send({ name: 'Sneaky' });
  assert.equal(notPlatform.status, 403);
  assert.equal(notPlatform.body.code, 'PLATFORM_ADMIN_REQUIRED');

  const platform = await h.request(h.app).post('/api/admin/workspaces')
    .set('Cookie', adminCookie.header).send({
      name: 'Provisioned',
      sources: [{ sourceSystem: 'CRM', sourceTenantId: `crm-admin-${Date.now()}` }],
      members: [{ email: h.unique('first-admin'), displayName: 'First Admin', password: 'CorrectHorse123', role: 'WORKSPACE_ADMIN' }],
    });
  assert.equal(platform.status, 201);
  assert.equal(platform.body.data.sources.length, 1);
  assert.equal(platform.body.data.members.length, 1);
});

test('the last workspace admin cannot be demoted or removed', async () => {
  const ws = await h.makeWorkspace('Last admin');
  const admin = await h.makePrincipal();
  await h.addMember(ws.id, admin.id, 'WORKSPACE_ADMIN');
  const cookies = await h.cookiesFor(admin, ws.id);

  const demote = await h.request(h.app).patch(`/api/workspaces/${ws.id}/members/${admin.id}`)
    .set('Cookie', cookies.header).send({ role: 'MEMBER' });
  assert.equal(demote.status, 409);
  assert.equal(demote.body.code, 'LAST_WORKSPACE_ADMIN');

  const remove = await h.request(h.app).delete(`/api/workspaces/${ws.id}/members/${admin.id}`)
    .set('Cookie', cookies.header);
  assert.equal(remove.status, 409);
});

test('a Connect-owned account can use chat and meetings in its own workspace', async () => {
  const ws = await h.makeWorkspace('Independent account');
  const p = await h.makePrincipal({ displayName: 'Solo Person' });
  await h.addMember(ws.id, p.id);
  const cookies = await h.cookiesFor(p, ws.id);

  const me = await h.request(h.app).get('/api/auth/me').set('Cookie', cookies.header);
  assert.equal(me.status, 200);
  assert.equal(me.body.data.user.independent, true);
  assert.equal(me.body.data.user.workspace.id, ws.id);
  // no HRMS role to inherit, so it gets the everyday set — not the admin ones
  assert.ok(me.body.data.user.permissions.includes('meetings.create'));
  assert.ok(!me.body.data.user.permissions.includes('settings.edit'));

  // meetings need LiveKit, so the meeting is written directly — the point here is
  // that a host with no HRMS person row still resolves everywhere
  const letters = (n) => Array.from({ length: n }, () => { const a = 'abcdefghijkmnpqrstuvwxyz'; return a[Math.floor(Math.random() * a.length)]; }).join('');
  const code = `${letters(3)}-${letters(4)}-${letters(3)}`;
  const id = require('uuid').v4();
  await h.pool.query(
    "INSERT INTO meetings (id, workspace_id, code, title, host_id, kind, status) VALUES (?, ?, ?, 'Solo meeting', ?, 'scheduled', 'scheduled')",
    [id, ws.id, code, p.id]);

  const list = await h.request(h.app).get('/api/meet').set('Cookie', cookies.header);
  assert.equal(list.status, 200);
  assert.ok(JSON.stringify(list.body.data).includes(code));

  const read = await h.request(h.app).get(`/api/meet/${code}`).set('Cookie', cookies.header);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.data.code, code);
  assert.equal(read.body.data.title, 'Solo meeting');
});
