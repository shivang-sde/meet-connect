// ─────────────────────────────────────────────────────────────
// src/config/roles.js  —  REPLACES existing roles.js
// ─────────────────────────────────────────────────────────────
// CHANGES:
//   • Split 'client' into 'client_admin' + 'client_user'
//   • Added document-related permissions
//   • client_admin can manage their company users + see all company tickets
//   • client_user only sees their own
// ─────────────────────────────────────────────────────────────

const ROLES = {
  SUPER_ADMIN: 'super_admin',
  HR_MANAGER: 'hr_manager',
  FINANCE: 'finance',
  EMPLOYEE: 'employee',
  INTERN: 'intern',
  CLIENT_ADMIN: 'client_admin',
  CLIENT_USER: 'client_user',
};

// Helper sets
const STAFF_ROLES = [
  ROLES.SUPER_ADMIN, ROLES.HR_MANAGER, ROLES.FINANCE,
  ROLES.EMPLOYEE, ROLES.INTERN,
];
const CLIENT_ROLES = [ROLES.CLIENT_ADMIN, ROLES.CLIENT_USER];

// Names kept for existing code; the values are the permission keys in
// src/config/permissionCatalog.js, granted per role in the database.
const PERMISSIONS = {
  // ── System ──
  MANAGE_ROLES: 'roles.edit',
  VIEW_AUDIT_LOGS: 'audit.view',
  MANAGE_SYSTEM_CONFIG: 'settings.edit',

  // ── Employees ──
  VIEW_ALL_EMPLOYEES: 'employees.view',
  MANAGE_EMPLOYEES: 'employees.edit',
  CREATE_EMPLOYEES: 'employees.create',
  MANAGE_INTERNS: 'manage_interns',

  // ── Leaves ──
  APPLY_LEAVE: 'leaves.create',
  APPROVE_LEAVE: 'leaves.approve',
  VIEW_ALL_LEAVES: 'leaves.view',

  // ── Tickets ──
  CREATE_TICKET: 'tickets.create',
  VIEW_OWN_TICKETS: 'view_own_tickets',
  VIEW_COMPANY_TICKETS: 'view_company_tickets',  // NEW: client_admin sees all company tix
  VIEW_ALL_TICKETS: 'tickets.view',
  MANAGE_TICKETS: 'tickets.edit',

  // ── Companies ──
  VIEW_ALL_COMPANIES: 'view_all_companies',
  MANAGE_COMPANIES: 'manage_companies',
  VIEW_OWN_COMPANY: 'view_own_company',       // NEW: client_admin sees their company
  MANAGE_OWN_COMPANY_USERS: 'manage_own_company_users',  // NEW

  // ── Finance ──
  VIEW_INVOICES: 'view_invoices',
  MANAGE_INVOICES: 'manage_invoices',
  PROCESS_PAYROLL: 'process_payroll',

  // ── Documents (NEW MODULE) ──
  UPLOAD_DOCUMENT: 'upload_document',
  VIEW_OWN_DOCUMENTS: 'view_own_documents',
  VIEW_COMPANY_DOCUMENTS: 'view_company_documents',
  VIEW_ALL_DOCUMENTS: 'view_all_documents',
  APPROVE_DOCUMENT: 'approve_document',

  // ── Performance ──
  VIEW_OWN_PERFORMANCE: 'view_own_performance',
  VIEW_ALL_PERFORMANCE: 'view_all_performance',

  // ── CMS (Website Management) ──
  MANAGE_CMS: 'cms.edit',
};

// ── Per-role permissions ─────────────────────────────────────
const ROLE_PERMISSIONS = {
  [ROLES.SUPER_ADMIN]: Object.values(PERMISSIONS),

  [ROLES.HR_MANAGER]: [
    PERMISSIONS.VIEW_ALL_EMPLOYEES, PERMISSIONS.MANAGE_EMPLOYEES,
    PERMISSIONS.MANAGE_INTERNS,
    PERMISSIONS.APPROVE_LEAVE, PERMISSIONS.VIEW_ALL_LEAVES, PERMISSIONS.APPLY_LEAVE,
    PERMISSIONS.VIEW_ALL_TICKETS, PERMISSIONS.MANAGE_TICKETS,
    PERMISSIONS.CREATE_TICKET, PERMISSIONS.VIEW_OWN_TICKETS,
    PERMISSIONS.VIEW_ALL_COMPANIES, PERMISSIONS.MANAGE_COMPANIES,
    PERMISSIONS.VIEW_ALL_DOCUMENTS, PERMISSIONS.APPROVE_DOCUMENT,
    PERMISSIONS.UPLOAD_DOCUMENT, PERMISSIONS.VIEW_OWN_DOCUMENTS,
    PERMISSIONS.VIEW_ALL_PERFORMANCE, PERMISSIONS.VIEW_OWN_PERFORMANCE,
    PERMISSIONS.MANAGE_CMS,
  ],

  [ROLES.FINANCE]: [
    PERMISSIONS.VIEW_ALL_EMPLOYEES, PERMISSIONS.MANAGE_EMPLOYEES,
    PERMISSIONS.VIEW_INVOICES, PERMISSIONS.MANAGE_INVOICES,
    PERMISSIONS.PROCESS_PAYROLL,
    PERMISSIONS.VIEW_ALL_COMPANIES, PERMISSIONS.MANAGE_COMPANIES,
    PERMISSIONS.VIEW_ALL_DOCUMENTS, PERMISSIONS.APPROVE_DOCUMENT,
    PERMISSIONS.APPLY_LEAVE, PERMISSIONS.CREATE_TICKET, PERMISSIONS.VIEW_OWN_TICKETS,
    PERMISSIONS.UPLOAD_DOCUMENT, PERMISSIONS.VIEW_OWN_DOCUMENTS,
  ],

  [ROLES.EMPLOYEE]: [
    PERMISSIONS.APPLY_LEAVE,
    PERMISSIONS.CREATE_TICKET, PERMISSIONS.VIEW_OWN_TICKETS,
    PERMISSIONS.UPLOAD_DOCUMENT, PERMISSIONS.VIEW_OWN_DOCUMENTS,
    PERMISSIONS.VIEW_OWN_PERFORMANCE,
  ],

  [ROLES.INTERN]: [
    PERMISSIONS.VIEW_OWN_TICKETS,
    PERMISSIONS.VIEW_OWN_PERFORMANCE,
    PERMISSIONS.UPLOAD_DOCUMENT, PERMISSIONS.VIEW_OWN_DOCUMENTS,
  ],

  // ── NEW: Client Admin ──
  // Sees their company info, all company users, all company tickets,
  // can manage their company users, can upload + view company docs
  [ROLES.CLIENT_ADMIN]: [
    PERMISSIONS.VIEW_OWN_COMPANY,
    PERMISSIONS.MANAGE_OWN_COMPANY_USERS,
    PERMISSIONS.CREATE_TICKET,
    PERMISSIONS.VIEW_OWN_TICKETS,
    PERMISSIONS.VIEW_COMPANY_TICKETS,
    PERMISSIONS.UPLOAD_DOCUMENT,
    PERMISSIONS.VIEW_OWN_DOCUMENTS,
    PERMISSIONS.VIEW_COMPANY_DOCUMENTS,
    PERMISSIONS.VIEW_INVOICES,
  ],

  // ── NEW: Client User ──
  // Only sees their own info + their own tickets
  [ROLES.CLIENT_USER]: [
    PERMISSIONS.CREATE_TICKET,
    PERMISSIONS.VIEW_OWN_TICKETS,
    PERMISSIONS.UPLOAD_DOCUMENT,
    PERMISSIONS.VIEW_OWN_DOCUMENTS,
  ],
};

module.exports = {
  ROLES, PERMISSIONS, ROLE_PERMISSIONS,
  STAFF_ROLES, CLIENT_ROLES,
};
