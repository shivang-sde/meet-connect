// ─────────────────────────────────────────────────────────────
// src/services/emailDelivery.js — durable meeting email delivery
// ─────────────────────────────────────────────────────────────
// Wraps the existing mailTemplate.send() with persistent delivery
// tracking, bounded retries, idempotency and restart recovery.
// ─────────────────────────────────────────────────────────────

const { pool } = require('../config/db');
const crypto = require('crypto');

const MAX_ATTEMPTS = 5;
const RETRY_DELAYS_MS = [1000, 5000, 15000, 60000, 300000]; // 1s, 5s, 15s, 1m, 5m
const MASK = (s) => String(s || '').replace(/(^.).*(@.*)$/, '$1***$2');

const STATUSES = {
  PENDING: 'PENDING',
  PROCESSING: 'PROCESSING',
  SENT: 'SENT',
  RETRY_PENDING: 'RETRY_PENDING',
  FAILED: 'FAILED',
};

// Enqueue a notification for durable delivery.
// Returns the delivery record id (new or existing if idempotent).
async function enqueue({ meetingId, notificationType, recipientEmail, idempotencyKey, payload }) {
  const id = crypto.randomUUID();
  const masked = MASK(recipientEmail);
  const key = idempotencyKey || crypto.randomUUID();
  const payloadJson = payload ? JSON.stringify(payload) : null;

  // Idempotency: if key exists, return existing record
  const [[existing]] = await pool.query(
    'SELECT id, status FROM email_delivery_records WHERE idempotency_key = ?',
    [key]
  );
  if (existing) {
    console.log('[email-delivery] duplicate enqueue, existing record:', existing.id, 'status:', existing.status);
    return existing.id;
  }

  await pool.query(
    `INSERT INTO email_delivery_records
     (id, meeting_id, notification_type, recipient_ref, payload_json, idempotency_key, status, attempt_count, max_attempts, next_retry_at)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, NOW())`,
    [id, meetingId || null, notificationType, masked, payloadJson, key, MAX_ATTEMPTS]
  );
  console.log('[email-delivery] enqueued:', id, 'type:', notificationType, 'recipient:', masked);
  return id;
}

// Process a single delivery record.
// Returns true if sent successfully, false otherwise.
async function processOne(recordId, sendFn) {
  // Claim the record (concurrent worker protection)
  const [claim] = await pool.query(
    `UPDATE email_delivery_records
     SET status = 'PROCESSING', attempt_count = attempt_count + 1, updated_at = NOW()
     WHERE id = ? AND status IN ('PENDING', 'RETRY_PENDING')`,
    [recordId]
  );
  if (claim.affectedRows === 0) {
    // Already claimed or not in eligible state
    return false;
  }

  const [[record]] = await pool.query(
    'SELECT * FROM email_delivery_records WHERE id = ?',
    [recordId]
  );
  if (!record) return false;

  // Parse payload
  let payload = null;
  try { payload = record.payload_json ? JSON.parse(record.payload_json) : null; } catch { payload = null; }

  try {
    // Call the actual send function with payload
    await sendFn(record, payload);
    // Mark as sent
    await pool.query(
      `UPDATE email_delivery_records
       SET status = 'SENT', smtp_accepted_at = NOW(), last_failure_category = NULL, last_error_message = NULL, updated_at = NOW()
       WHERE id = ?`,
      [recordId]
    );
    console.log('[email-delivery] sent:', recordId, 'recipient:', record.recipient_ref);
    return true;
  } catch (err) {
    const attemptCount = record.attempt_count + 1; // already incremented
    const category = categorizeError(err);
    const isLastAttempt = attemptCount >= record.max_attempts;

    if (isLastAttempt) {
      await pool.query(
        `UPDATE email_delivery_records
         SET status = 'FAILED', last_failure_category = ?, last_error_message = ?, updated_at = NOW()
         WHERE id = ?`,
        [category, String(err && err.message || 'unknown').slice(0, 500), recordId]
      );
      console.warn('[email-delivery] FAILED (exhausted):', recordId, 'recipient:', record.recipient_ref, 'category:', category);
    } else {
      const delay = RETRY_DELAYS_MS[Math.min(attemptCount - 1, RETRY_DELAYS_MS.length - 1)];
      await pool.query(
        `UPDATE email_delivery_records
         SET status = 'RETRY_PENDING', last_failure_category = ?, last_error_message = ?,
             next_retry_at = DATE_ADD(NOW(), INTERVAL ? SECOND), updated_at = NOW()
         WHERE id = ?`,
        [category, String(err && err.message || 'unknown').slice(0, 500), Math.ceil(delay / 1000), recordId]
      );
      console.warn('[email-delivery] retry pending:', recordId, 'recipient:', record.recipient_ref, 'category:', category, 'nextRetry:', delay + 'ms');
    }
    return false;
  }
}

function categorizeError(err) {
  const msg = String(err && err.message || '').toLowerCase();
  if (msg.includes('timeout') || msg.includes('timed out')) return 'SMTP_TIMEOUT';
  if (msg.includes('econnrefused') || msg.includes('connection refused')) return 'SMTP_UNAVAILABLE';
  if (msg.includes('auth') || msg.includes('authentication')) return 'SMTP_AUTH';
  if (msg.includes('recipient') || msg.includes('mailbox')) return 'RECIPIENT_ERROR';
  return 'SMTP_ERROR';
}

// Worker loop: process pending/retry-pending records.
let workerRunning = false;
let workerTimer = null;

async function runWorker(sendFn, intervalMs = 5000) {
  if (workerRunning) return;
  workerRunning = true;

  const tick = async () => {
    try {
      // Find eligible records
      const [rows] = await pool.query(
        `SELECT id FROM email_delivery_records
         WHERE status IN ('PENDING', 'RETRY_PENDING')
           AND (next_retry_at IS NULL OR next_retry_at <= NOW())
         ORDER BY created_at ASC
         LIMIT 10`
      );
      for (const row of rows) {
        await processOne(row.id, sendFn);
      }
    } catch (err) {
      console.error('[email-delivery] worker tick error:', err && err.message);
    }
  };

  // Run immediately on start (restart recovery)
  await tick();

  workerTimer = setInterval(tick, intervalMs);
  console.log('[email-delivery] worker started, interval:', intervalMs + 'ms');
}

function stopWorker() {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
  workerRunning = false;
  console.log('[email-delivery] worker stopped');
}

// Get delivery status for a record
async function getStatus(recordId) {
  const [[record]] = await pool.query(
    'SELECT id, status, attempt_count, max_attempts, next_retry_at, last_failure_category, smtp_accepted_at, created_at, updated_at FROM email_delivery_records WHERE id = ?',
    [recordId]
  );
  return record || null;
}

// Get delivery stats
async function getStats() {
  const [rows] = await pool.query(
    `SELECT status, COUNT(*) as count FROM email_delivery_records GROUP BY status`
  );
  return rows;
}

// Cancel a pending delivery (for meeting cancellation)
async function cancelPending(meetingId) {
  const [result] = await pool.query(
    `UPDATE email_delivery_records
     SET status = 'FAILED', last_failure_category = 'CANCELLED', last_error_message = 'Meeting cancelled', updated_at = NOW()
     WHERE meeting_id = ? AND status IN ('PENDING', 'RETRY_PENDING')`,
    [meetingId]
  );
  console.log('[email-delivery] cancelled pending for meeting:', meetingId, 'affected:', result.affectedRows);
  return result.affectedRows;
}

module.exports = {
  enqueue,
  processOne,
  runWorker,
  stopWorker,
  getStatus,
  getStats,
  cancelPending,
  STATUSES,
  MASK,
};