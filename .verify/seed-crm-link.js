// Registers the freshly created CRM tenant/user in Connect so the real handoff
// succeeds, and keeps the pending/unlinked examples from seed-connect.js.
const h = require('../server/test/helpers');

const CRM_TENANT_ID = process.argv[2];
const CRM_USER_ID = process.argv[3];

(async () => {
  const [[ws]] = await h.pool.query("SELECT id FROM connect_workspaces WHERE name = 'Verify Workspace'");
  const [[admin]] = await h.pool.query("SELECT id FROM connect_principals WHERE email = 'verify-admin@local.test'");
  const [[crmVerified]] = await h.pool.query("SELECT id FROM connect_principals WHERE email = 'verify-crm-verified@local.test'");

  const ignore409 = async (fn) => { try { await fn(); } catch (err) { if (err.statusCode !== 409) throw err; } };
  await ignore409(() => h.workspaces.registerCrmSourceTenant({ sourceTenantId: CRM_TENANT_ID }));
  await ignore409(() => h.workspaces.linkCrmSourceTenant({ workspaceId: ws.id, sourceTenantId: CRM_TENANT_ID }));

  let identity = null;
  await ignore409(async () => {
    identity = await h.identity.registerCrmIdentity({
      principalId: crmVerified.id,
      sourceTenantId: CRM_TENANT_ID,
      sourceUserId: CRM_USER_ID,
    });
  });
  if (identity) {
    await h.identity.setIdentityVerification(identity.id, { verified: true, actorPrincipalId: admin.id, method: 'admin_link' });
  }

  console.log(JSON.stringify({ workspace: ws.id, sourceTenant: CRM_TENANT_ID, identity: identity.id }, null, 2));
  await h.close();
})().catch((err) => { console.error(err); process.exit(1); });
