// ─────────────────────────────────────────────────────────────
// src/services/emailDeliveryProcessor.js — sends queued emails
// ─────────────────────────────────────────────────────────────
// Called by the emailDelivery worker for each pending record.

const mailTemplate = require('./mailTemplate');

async function sendQueuedEmail(record, payload) {
  if (!payload) throw new Error('No payload for delivery record ' + record.id);

  const { key, to, vars, opts } = payload;

  // Reconstruct attachments from base64
  const attachments = (opts?.attachments || []).map((a) => ({
    name: a.name,
    filename: a.name,
    contentType: a.contentType,
    content: a.contentBase64 ? Buffer.from(a.contentBase64, 'base64') : null,
  })).filter((a) => a.content);

  // Convert rows back (they're already arrays)
  const sendOpts = {
    rows: opts?.rows,
    url: opts?.url,
    html: opts?.html,
    attachments: attachments.length > 0 ? attachments : undefined,
  };

  // Remove undefined values
  Object.keys(sendOpts).forEach((k) => {
    if (sendOpts[k] === undefined) delete sendOpts[k];
  });

  await mailTemplate.send(key, to, vars || {}, sendOpts);
}

module.exports = { sendQueuedEmail };