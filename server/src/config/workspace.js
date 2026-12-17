// ─────────────────────────────────────────────────────────────
// src/config/workspace.js  —  workspace constants (Phase 1)
// ─────────────────────────────────────────────────────────────
// Two workspace roles only. Meeting host / cohost are meeting-level
// capabilities (meetings.host_id, meeting_invites.role), never workspace roles.
//
// LEGACY_WORKSPACE_ID is the single pre-workspace tenant that carried every
// existing row (see sql/migrations/003_legacy_workspace_backfill.sql — the value
// is repeated there and must stay in step).
// ─────────────────────────────────────────────────────────────

const WORKSPACE_ROLES = Object.freeze({
  WORKSPACE_ADMIN: 'WORKSPACE_ADMIN',
  MEMBER: 'MEMBER',
});

const WORKSPACE_ROLE_LIST = Object.values(WORKSPACE_ROLES);

const MEMBERSHIP_STATUS = Object.freeze({
  INVITED: 'invited',
  ACTIVE: 'active',
  SUSPENDED: 'suspended',
  REVOKED: 'revoked',
});

const PRINCIPAL_STATUS = Object.freeze({
  ACTIVE: 'active',
  SUSPENDED: 'suspended',
  DISABLED: 'disabled',
});

const SOURCE_SYSTEMS = Object.freeze({ HRMS: 'HRMS', CRM: 'CRM' });

const LEGACY_WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
const LEGACY_WORKSPACE_NAME = 'Allatone (legacy)';

// A guest is not a workspace member and never becomes one by joining:
// guests reach one meeting through its own code/invite, as before.
const isWorkspaceRole = (role) => WORKSPACE_ROLE_LIST.includes(role);

// LiveKit room names are derived, not stored: every room belongs to exactly one
// workspace and one meeting, so two workspaces can never share a room even if a
// meeting id were repeated.
const roomFor = (workspaceId, meetingId) => `w:${workspaceId}:m:${meetingId}`;
const parseRoom = (room) => {
  const m = /^w:([^:]+):m:(.+)$/.exec(String(room || ''));
  return m ? { workspaceId: m[1], meetingId: m[2] } : null;
};

module.exports = {
  WORKSPACE_ROLES,
  WORKSPACE_ROLE_LIST,
  MEMBERSHIP_STATUS,
  PRINCIPAL_STATUS,
  SOURCE_SYSTEMS,
  LEGACY_WORKSPACE_ID,
  LEGACY_WORKSPACE_NAME,
  isWorkspaceRole,
  roomFor,
  parseRoom,
};
