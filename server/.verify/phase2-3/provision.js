process.env.NODE_ENV = 'test';
process.env.DB_HOST = '127.0.0.1';
process.env.DB_PORT = '3307';
process.env.DB_USER = 'root';
process.env.DB_PASSWORD = 'phase1';
process.env.DB_NAME = 'connect_staging';
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-access-secret-0123456789';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-0123456789';
process.env.CONNECT_SHARED_SECRET = process.env.CONNECT_SHARED_SECRET || 'test-connect-secret';

const m = require('mysql2/promise');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const path = require('path');
const ic = require('../../src/services/integrationCredentialService');

const HRMS = { host:'127.0.0.1', port:3306, user:'hrmsuser', password:'hrmspassword', database:'SellsHRMS' };
const CONNECT = { host:'127.0.0.1', port:3307, user:'root', password:'phase1', database:'connect_staging' };

(async () => {
  const hc = await m.createConnection(HRMS);
  const cc = await m.createConnection(CONNECT);

  // 1. HRMS Company B employee user (admin user 35 already exists)
  const [existingUser] = await hc.query('SELECT id FROM tbl_user WHERE id=101');
  if (!existingUser.length) {
    const [[admin]] = await hc.query('SELECT password_hash FROM tbl_user WHERE id=35');
    await hc.execute(
      `INSERT INTO tbl_employee (id, organisation_id, first_name, last_name, email, employee_code, status, deleted)
       VALUES (101, 26, 'Acme', 'Employee', 'employee@acme.com', 'ACME101', 'ACTIVE', 0)`);
    await hc.execute(
      `INSERT INTO tbl_user (id, organisation_id, email, password_hash, employee_id, org_role_id, system_role, is_active)
       VALUES (101, 26, 'employee@acme.com', ?, 101, 6, 'EMPLOYEE', 1)`,
      [admin.password_hash]);
  }

  // 2. Connect source tenant
  const sourceTenantId = 'org-2';
  await cc.execute(
    `INSERT IGNORE INTO source_tenants (id, source_system, source_tenant_id, status, created_at, updated_at)
     VALUES (?, 'HRMS', ?, 'active', NOW(), NOW())`,
    [uuidv4(), sourceTenantId]);

  // Need source tenant row id
  const [[st]] = await cc.query('SELECT id FROM source_tenants WHERE source_system=? AND source_tenant_id=?', ['HRMS', sourceTenantId]);

  // 3. Workspace
  const workspaceId = uuidv4();
  await cc.execute(
    `INSERT INTO connect_workspaces (id, name, status, is_legacy, created_at, updated_at)
     VALUES (?, 'Acme Cross-Tenant', 'active', 0, NOW(), NOW())`,
    [workspaceId]);
  const linkId = uuidv4();
  await cc.execute(
    `INSERT INTO workspace_source_links (id, workspace_id, source_tenant_id, linked_by, linked_at)
     VALUES (?, ?, ?, NULL, NOW())`,
    [linkId, workspaceId, st.id]);

  // 4. Principals
  const adminPrincipalId = uuidv4();
  const employeePrincipalId = uuidv4();
  await cc.execute(
    `INSERT INTO connect_principals (id, email, display_name, status, is_independent, created_at, updated_at)
     VALUES (?, 'admin@acme.com', 'Acme Admin', 'active', 0, NOW(), NOW())`,
    [adminPrincipalId]);
  await cc.execute(
    `INSERT INTO connect_principals (id, email, display_name, status, is_independent, created_at, updated_at)
     VALUES (?, 'employee@acme.com', 'Acme Employee', 'active', 0, NOW(), NOW())`,
    [employeePrincipalId]);

  // 5. External identities (verified)
  await cc.execute(
    `INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status, source_active, verification_method, verified_at, verified_by, created_at, updated_at)
     VALUES (?, ?, '35', ?, 'verified', 1, 'manual_staging', NOW(), NULL, NOW(), NOW())`,
    [uuidv4(), st.id, adminPrincipalId]);
  await cc.execute(
    `INSERT INTO external_identities (id, source_tenant_id, source_user_id, principal_id, verification_status, source_active, verification_method, verified_at, verified_by, created_at, updated_at)
     VALUES (?, ?, '101', ?, 'verified', 1, 'manual_staging', NOW(), NULL, NOW(), NOW())`,
    [uuidv4(), st.id, employeePrincipalId]);

  // 6. Memberships
  await cc.execute(
    `INSERT INTO workspace_memberships (id, workspace_id, principal_id, role, status, activated_at, created_at, updated_at)
     VALUES (?, ?, ?, 'MEMBER', 'active', NOW(), NOW(), NOW())`,
    [uuidv4(), workspaceId, adminPrincipalId]);
  await cc.execute(
    `INSERT INTO workspace_memberships (id, workspace_id, principal_id, role, status, activated_at, created_at, updated_at)
     VALUES (?, ?, ?, 'MEMBER', 'active', NOW(), NOW(), NOW())`,
    [uuidv4(), workspaceId, employeePrincipalId]);

  // 7. Issue service credential
  const issued = await ic.issue({
    sourceSystem: 'HRMS',
    sourceTenantId: sourceTenantId,
    label: 'hrms-company-b-staging',
    scopes: ic.SCOPE_LIST,
  });
  fs.writeFileSync(path.join(__dirname, 'company-b-credential.txt'), issued.credential, 'utf8');

  const fixture = {
    sourceTenantId,
    sourceTenantRowId: st.id,
    workspaceId,
    adminHrmsUserId: 35,
    employeeHrmsUserId: 101,
    adminPrincipalId,
    employeePrincipalId,
    credentialKeyId: issued.keyId,
  };
  fs.writeFileSync(path.join(__dirname, 'company-b-fixture.json'), JSON.stringify(fixture, null, 2), 'utf8');

  await hc.end();
  await cc.end();
  console.log(JSON.stringify(fixture, null, 2));
  console.log('CREDENTIAL_KEY_ID=' + issued.keyId);
})().catch(e => { console.error(e); process.exit(1); });