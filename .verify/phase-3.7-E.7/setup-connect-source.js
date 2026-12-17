// Phase 3.7-E.7 — seed one CRM source tenant + workspace link in the isolated
// Connect MySQL so the real snapshot receiver route can be exercised.
// Uses the same harness the Connect tests use (ensureSchema runs the migrations).
const h = require('../../server/test/helpers');

const CRM_TENANT_ID = process.argv[2];
const CRM_TENANT_B_ID = process.argv[3];
const LEGACY_WORKSPACE = '00000000-0000-4000-8000-000000000001';

(async () => {
  await h.ensureSchema();
  const { pool } = require('../../server/src/config/db');

  // The legacy workspace is created by migration 003; make it explicit.
  const [[ws]] = await pool.query('SELECT id FROM connect_workspaces ORDER BY created_at LIMIT 1');
  const workspaceId = ws ? ws.id : LEGACY_WORKSPACE;

  const out = { workspaceId, sources: [] };
  for (const [label, ext] of [['A', CRM_TENANT_ID], ['B', CRM_TENANT_B_ID]]) {
    if (!ext) continue;
    const [[existing]] = await pool.query(
      "SELECT id FROM source_tenants WHERE source_system='CRM' AND source_tenant_id=?", [ext]);
    let id = existing?.id;
    if (!id) {
      id = require('crypto').randomUUID();
      await pool.execute(
        "INSERT INTO source_tenants (id, source_system, source_tenant_id, status) VALUES (?, 'CRM', ?, 'active')",
        [id, ext]);
    }
    // A source tenant can only be linked to one workspace.
    const [[link]] = await pool.query('SELECT id FROM workspace_source_links WHERE source_tenant_id = ?', [id]);
    if (!link) {
      await pool.execute(
        'INSERT INTO workspace_source_links (id, workspace_id, source_tenant_id) VALUES (?, ?, ?)',
        [require('crypto').randomUUID(), workspaceId, id]);
    }
    out.sources.push({ label, external: ext, internal: id });
  }

  console.log(JSON.stringify(out, null, 2));
  await h.close();
})().catch((e) => { console.error(e); process.exit(1); });
