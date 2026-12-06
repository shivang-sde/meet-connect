// ─────────────────────────────────────────────────────────────
// src/config/notificationPrefs.js  —  Settings → My notifications
// ─────────────────────────────────────────────────────────────
// What a person can switch off for themselves, per topic:
//   email   event keys (config/emailEvents.js) — the email isn't sent to them
//   types   in-app notification types (notifications.type; "x%" = starts with)
//           — hidden from their bell, list and counts
// Security codes (password reset, meeting joining code) are not here: they
// always go out. The company-wide switches stay in Settings → Email notifications.
// ─────────────────────────────────────────────────────────────

const GROUPS = [
  { key: 'tickets', label: 'Tickets & support', items: [
    { key: 'ticket_new', label: 'New ticket', describe: 'A ticket is opened for your team', email: ['ticket.created.staff'], types: ['ticket_created'] },
    { key: 'ticket_assigned', label: 'Ticket assigned to me', email: ['ticket.assigned'], types: ['ticket_assigned'] },
    { key: 'ticket_tagged', label: 'Tagged on a ticket', email: ['ticket.tagged'], types: ['ticket_tagged'] },
    { key: 'ticket_reply', label: 'Reply on a ticket', email: ['ticket.replied'], types: ['ticket_reply'] },
    { key: 'ticket_status', label: 'Status changed, resolved or closed', email: ['ticket.status_changed', 'ticket.resolved', 'ticket.reopen_request'], types: ['ticket_resolved', 'ticket_closed', 'ticket_status%', 'ticket_reopen%'] },
    { key: 'ticket_escalated', label: 'SLA escalation', email: ['ticket.escalated'], types: ['ticket_escalated', 'ticket_sla%'] },
    { key: 'ticket_approval', label: 'Change / approval needed', email: ['ticket.action_required', 'ticket.approval'], types: ['ticket_approval%', 'ticket_action%'] },
    { key: 'ticket_reminder', label: '“Is it fixed?” reminders', email: [], types: ['ticket_reminder'] },
    { key: 'ticket_agent', label: 'Agent stopped taking tickets', email: ['ticket.agent_paused'], types: ['ticket_agent%', 'ticket_availability%'] },
  ] },
  { key: 'monitor', label: 'URL Monitor', items: [
    { key: 'monitor_down', label: 'URL down', describe: 'A watched website stops answering', email: ['monitor.alert'], types: ['monitor_down'] },
    { key: 'monitor_up', label: 'URL back up', email: [], types: ['monitor_up'] },
  ] },
  { key: 'people', label: 'Leave, documents & daily logs', items: [
    { key: 'leave_applied', label: 'Leave request to approve', email: ['leave.applied'], types: ['leave_applied'] },
    { key: 'leave_decision', label: 'My leave approved / rejected', email: ['leave.decision'], types: ['leave_approved', 'leave_rejected', 'leave_cancel%'] },
    { key: 'document_uploaded', label: 'Document to review', email: ['document.uploaded'], types: ['document_uploaded'] },
    { key: 'document_decision', label: 'My document approved / rejected', email: ['document.decision'], types: ['document_approved', 'document_rejected'] },
    { key: 'letter', label: 'Letters from HR', describe: 'Offer, appointment, relieving, experience…', email: ['letter.issued'], types: ['letter'] },
    { key: 'survey', label: 'Surveys', describe: 'A survey to answer, last-day reminders', email: ['survey.invite'], types: ['survey%'] },
    { key: 'separation', label: 'Resignation, exit & probation', describe: 'Decisions, exit interview, probation reviews', email: ['resignation.decision', 'exit.interview', 'probation.review', 'probation.decision'], types: ['resignation%', 'probation%'] },
    { key: 'movement', label: 'Promotions & transfers', describe: 'Changes to your job, or your team’s', email: ['employee.movement'], types: ['movement%'] },
    { key: 'training', label: 'Training', describe: 'Courses assigned, due, overdue; certificates expiring', email: ['training.assigned', 'training.reminder', 'training.cert_expiry'], types: ['training%'] },
    { key: 'hr_report', label: 'Scheduled HR reports', describe: 'Reports you were added to', email: ['report.scheduled'], types: [] },
    { key: 'daily_log', label: 'Daily activity logs', describe: 'Reminders, approvals, auto-submitted', email: ['daily.decision', 'daily.reminder'], types: ['daily_log%'] },
    { key: 'complaint', label: 'Complaints', email: ['complaint.update'], types: ['complaint%'] },
    { key: 'roster', label: 'Roster published', email: ['roster.published'], types: ['roster%'] },
  ] },
  { key: 'money', label: 'Money', items: [
    { key: 'reimbursement', label: 'Reimbursement claims', email: ['reimbursement.update', 'reimbursement.paid', 'reimbursement.finance'], types: ['reimbursement%'] },
    { key: 'payslip', label: 'Payslips & stipends', email: ['payroll.payslip', 'intern.stipend'], types: ['payslip%', 'stipend%', 'payroll%'] },
    { key: 'invoice', label: 'Invoices & payments', email: [], types: ['invoice%', 'payment%'] },
  ] },
  { key: 'work', label: 'Meetings, projects & tools', items: [
    { key: 'meeting', label: 'Meeting invitations & reminders', email: ['meeting.invite', 'meeting.reminder'], types: ['meeting%'] },
    { key: 'project', label: 'Added to a project', email: ['project.team_added'], types: ['project%'] },
    { key: 'credential', label: 'Credentials shared or expiring', email: ['credential.shared', 'credential.expiry'], types: ['credential%'] },
    { key: 'files', label: 'Allatone Cloud activity', email: ['files.shared'], types: ['files%', 'drive%'] },
    { key: 'learning', label: 'Intern tasks', email: ['intern.task_assigned', 'intern.task_submitted', 'intern.task_reviewed'], types: ['task_%'] },
    { key: 'performance', label: 'Performance & feedback', email: ['performance.feedback', 'performance.rating_request', 'performance.monthly_report', 'performance.work_report'], types: ['performance%', 'feedback%'] },
    { key: 'recruitment', label: 'Job applications', email: ['recruit.application_received'], types: ['recruit%', 'application%'] },
    { key: 'enquiry', label: 'Website enquiries', email: ['website.enquiry'], types: ['enquiry%'] },
  ] },
  { key: 'company', label: 'Company', items: [
    { key: 'broadcast', label: 'Announcements', describe: 'Urgent ones always show in the bell', email: ['broadcast.email'], types: ['broadcast_info', 'broadcast_normal', 'broadcast_important'] },
    { key: 'security', label: 'Account security', describe: 'e.g. an account locked after wrong passwords', email: ['account.locked'], types: ['security%', 'account_locked'] },
  ] },
];

const ITEMS = GROUPS.flatMap((g) => g.items);
const BY_KEY = Object.fromEntries(ITEMS.map((i) => [i.key, i]));
// "Ring as a call" (alert calls): any topic with in-app notifications, except URL Monitor —
// a project URL going down already rings its team (and urgent broadcasts ring anyway)
const NO_RING = new Set(['monitor_down', 'monitor_up']);
const canRing = (i) => i.types.length > 0 && !NO_RING.has(i.key);
// the topic a notification type belongs to ("x%" = starts with)
const topicOf = (type) => ITEMS.find((i) => i.types.some((t) => (t.endsWith('%') ? String(type).startsWith(t.slice(0, -1)) : t === type))) || null;
module.exports = { GROUPS, ITEMS, BY_KEY, canRing, topicOf };
