// ─────────────────────────────────────────────────────────────
// src/services/mailTemplate.js  —  meeting emails
// ─────────────────────────────────────────────────────────────
// When SMTP_* is configured in Connect's .env, mail is sent directly via
// SMTP (smtpClient). Otherwise it is delegated to HRMS as before.

const hrms = require('./hrms');
const { connectLink } = require('./notificationService');
const smtpClient = require('./smtpClient');

const PUBLIC = () => String(process.env.CONNECT_PUBLIC_URL || 'https://connect.allatone.in').replace(/\/$/, '');
const appUrl = () => PUBLIC();
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function directSmtpConfigured() {
  return !!process.env.SMTP_HOST;
}

function templates(key, vars, opts) {
  const v = vars || {};
  const url = opts && opts.url ? connectLink(opts.url) : null;
  const first = v.first_name || 'there';
  const title = v.title || 'Meeting';
  const host = v.host_name || 'Host';
  const code = v.code || (opts && opts.code) || '';
  const hours = v.retention_hours || process.env.RECORDING_RETENTION_HOURS || 72;
  const subjectMap = {
    'meeting.invite': `Invitation: ${title}`,
    'meeting.invite:cancelled': `Cancelled: ${title}`,
    'meeting.response': `${v.person || 'Someone'} responded ${v.answer || ''}: ${title}`.trim(),
    'meeting.reminder': `Reminder: ${title}`,
    'meeting.code': `Your meeting code for ${title}`,
    'meeting.recording.started': `Recording started: ${title}`,
    'meeting.recording.available': `Recording available: ${title}`,
    'meeting.recording.expiring': `Recording expiring soon: ${title}`,
  };
  const subject = subjectMap[key] || title;

  const linkHtml = url ? `<p><a href="${esc(url)}">${esc(url)}</a></p>` : '';
  const codeHtml = code ? `<p>Code: <strong>${esc(code)}</strong></p>` : '';
  const bodyLines = [];
  bodyLines.push(`<p>Hi ${esc(first)},</p>`);
  if (key === 'meeting.invite') bodyLines.push(`<p>You are invited to <strong>${esc(title)}</strong> hosted by ${esc(host)}.</p>`);
  if (key === 'meeting.invite:cancelled') bodyLines.push(`<p>The meeting <strong>${esc(title)}</strong> has been cancelled.</p>`);
  if (key === 'meeting.response') bodyLines.push(`<p>${esc(v.person || '')} responded <strong>${esc(v.answer || '')}</strong> to <strong>${esc(title)}</strong>.</p>`);
  if (key === 'meeting.reminder') bodyLines.push(`<p>Reminder: <strong>${esc(title)}</strong> is coming up.</p>`);
  if (key === 'meeting.code') bodyLines.push(`<p>Use this code to join <strong>${esc(title)}</strong>.</p>${codeHtml}`);
  if (key === 'meeting.recording.started') bodyLines.push(`<p>Recording has started for <strong>${esc(title)}</strong>. It is temporary and will be deleted after ${esc(hours)} hours.</p>`);
  if (key === 'meeting.recording.available') bodyLines.push(`<p>A recording of <strong>${esc(title)}</strong> is now available for ${esc(hours)} hours.</p>`);
  if (key === 'meeting.recording.expiring') bodyLines.push(`<p>The recording of <strong>${esc(title)}</strong> expires soon. Download it before it is deleted.</p>`);
  if (v.when) bodyLines.push(`<p>When: ${esc(v.when)}</p>`);
  bodyLines.push(linkHtml);
  const html = `<div>${bodyLines.join('')}</div>`;
  const text = `Hi ${first},\n${title}\n${url || ''}\n`;
  return { subject, html, text };
}

async function send(key, to, vars = {}, opts = {}) {
  const attachments = (opts.attachments || []).map((a) => ({
    name: a.name || a.filename,
    filename: a.filename || a.name,
    contentType: a.contentType || null,
    contentBase64: a.contentBase64 || (a.content ? Buffer.from(String(a.content)).toString('base64') : null),
  }));

  if (directSmtpConfigured()) {
    const { subject, html, text } = templates(key, vars, opts);
    const fromEmail = process.env.SMTP_FROM_EMAIL || process.env.SMTP_USER;
    const fromName = process.env.SMTP_FROM_NAME || 'Sellpark Meet';
    const from = fromName ? `${fromName} <${fromEmail}>` : fromEmail;
    await smtpClient.sendMail({
      host: process.env.SMTP_HOST,
      port: process.env.SMTP_PORT || 587,
      secure: String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true',
      requireTLS: String(process.env.SMTP_REQUIRE_TLS || 'true').toLowerCase() === 'true',
      user: process.env.SMTP_USER || '',
      pass: process.env.SMTP_PASS || '',
      from,
      to: [to],
      subject,
      text,
      html,
      attachments: attachments.map((a) => ({
        name: a.name,
        filename: a.filename,
        contentType: a.contentType,
        contentBase64: a.contentBase64,
      })),
    });
    return { sent: true };
  }

  // Fallback: delegate to HRMS
  const attachmentsHrms = (opts.attachments || []).map((a) => ({
    name: a.name || a.filename, filename: a.filename || a.name, contentType: a.contentType || null,
    content: Buffer.isBuffer(a.content) ? a.content.toString('base64') : Buffer.from(String(a.content ?? ''), 'utf8').toString('base64'),
  }));
  const fix = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, typeof v === 'string' && /^\/(chat|chatapp|meet)\b/.test(v) ? connectLink(v) : v]));
  const { attachments: _a, ...rest } = opts;
  const r = await hrms.email({ key, to, vars: fix(vars), opts: { ...fix(rest), attachments: attachmentsHrms } });
  return r || { skipped: true };
}

module.exports = { send, appUrl, esc };
