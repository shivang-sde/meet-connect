require('dotenv').config({ path: 'C:/Users/Admin/shivang/Sellspark-connect/server/.env' });
process.chdir('C:/Users/Admin/shivang/Sellspark-connect/server');
const identity = require('./src/services/identityService');
const sessions = require('./src/services/sessionService');
const { generateAccessToken } = require('./src/utils/token');
const workspaces = require('./src/services/workspaceService');
const { addMember } = { addMember: (w, p, r) => workspaces.addMember({ workspaceId: w.id, principalId: p.id, role: r }) };

(async () => {
  const p = await identity.create({ email: `stagehost-${Date.now()}@example.test`, displayName: 'Stage Host', password: 'CorrectHorse123', independent: true, isPlatformAdmin: true });
  console.log('principal', p.id, p.email);
  const w = await workspaces.create({ name: 'Stage Workspace', actorPrincipalId: p.id });
  await workspaces.addMember({ workspaceId: w.id, principalId: p.id, role: 'WORKSPACE_ADMIN' });
  console.log('workspace', w.id);
  const s = await sessions.issue({ principalId: p.id, workspaceId: w.id, req: null });
  const token = generateAccessToken({ id: p.id, email: p.email, role: 'member', first_name: 'Stage', last_name: 'Host' }, w.id, s.sessionId);
  console.log('TOKEN=' + token);
  const fs = require('fs');
  fs.writeFileSync('/tmp/stage-token.txt', token);
  fs.writeFileSync('/tmp/stage-principal.txt', p.id);
  fs.writeFileSync('/tmp/stage-workspace.txt', w.id);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
