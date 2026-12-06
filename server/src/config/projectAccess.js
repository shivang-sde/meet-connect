// ─────────────────────────────────────────────────────────────
// src/config/projectAccess.js  —  who can do what in Projects
// ─────────────────────────────────────────────────────────────
// Access is decided by Roles & Permissions (permissionCatalog.js):
//   • Projects: View    → see every project (others: only their own)
//   • Projects: Create  → create projects
//   • Projects: Edit    → change projects they can see (details, team,
//                         contacts, topics) and account owners
//   • Projects: Delete  → delete, and edit any project
// Being a project's creator or Project Manager does not by itself
// allow changes. PROJECT_ACCESS below is no longer used for checks.
// Client users and interns have no access to this module.
// ─────────────────────────────────────────────────────────────

const STAFF = ['super_admin', 'hr_manager', 'finance', 'employee'];

const PROJECT_ACCESS = {
  view: STAFF,                 // see projects, contacts, account owners
  createProject: STAFF,        // create a project
  manageContacts: STAFF,       // add / edit client contacts
  manageAccountOwners: STAFF,  // add / remove company account owners
  admin: ['super_admin', 'hr_manager'], // edit or delete any project
};

// Team role shown first in lists (no extra rights by itself)
const MANAGER_ROLE = 'Project Manager';

const PROJECT_ROLES = [
  'Project Manager', 'Developer', 'Frontend Developer', 'Backend Developer', 'Designer',
  'QA', 'DevOps', 'DBA', 'Business Analyst', 'Support', 'Other',
];

const can = (action, role) => (PROJECT_ACCESS[action] || []).includes(role);

module.exports = { PROJECT_ACCESS, MANAGER_ROLE, PROJECT_ROLES, can };
