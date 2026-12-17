// ─────────────────────────────────────────────────────────────
// src/services/externalMeetingEvents.js  —  lifecycle outbox (Phase 5.3)
// ─────────────────────────────────────────────────────────────
// A meeting that a source system created gets lifecycle rows in
// `external_meeting_events`. A meeting made in the Connect UI writes nothing
// here, so existing Meet behaviour is unchanged.
//
// Recording is best effort for the meeting itself: an event failure must never
// break the meeting operation that caused it. Deduplication is enforced by the
// database (`uq_event_transition`), so a retried webhook or a second call for
// the same transition cannot create a second event.
//
// Delivery is pull with a monotonic `seq` cursor:
//   GET  /api/service/v1/meetings/events?cursor=<seq>&limit=<1-100>
//   POST /api/service/v1/meetings/events/:eventId/ack
// `seq > cursor` cannot skip an event, so acknowledgement is bookkeeping only:
// it records that the source has seen the event and does not control delivery.
// ─────────────────────────────────────────────────────────────

const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const { fromDb } = require('./fsTime');

const SCHEMA_VERSION = 1;
const EVENT_TYPES = Object.freeze([
  'meeting.created',
  'meeting.updated',
  'meeting.cancelled',
  'meeting.started',
  'meeting.ended',
]);
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

/**
 * Record one transition for an externally linked meeting, if it is linked.
 * Safe to call from any path: it never throws and it never writes for a
 * meeting that has no external link.
 */
async function recordSafe({ meetingId, type, marker, status = null, payload = null, occurredAt = null }) {
  try {
    if (!meetingId || !EVENT_TYPES.includes(type)) return null;
    const [[link]] = await pool.query(
      "SELECT id, source_system, source_tenant_id FROM external_meeting_links WHERE meeting_id = ? AND status = 'active'",
      [meetingId],
    );
    if (!link) return null;

    const id = uuidv4();
    const dedupe = String(marker ?? 'default').slice(0, 191);
    try {
      await pool.execute(
        `INSERT INTO external_meeting_events
           (id, link_id, meeting_id, source_system, source_tenant_id, event_type, schema_version,
            meeting_status, dedupe_key, payload, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, link.id, meetingId, link.source_system, link.source_tenant_id, type, SCHEMA_VERSION,
          status, dedupe, payload ? JSON.stringify(payload) : null, occurredAt ? new Date(occurredAt) : new Date()],
      );
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') return null;   // the same transition, already recorded
      throw e;
    }
    return id;
  } catch (e) {
    console.warn('external meeting event:', e.message);
    return null;
  }
}

const shapeEvent = (row) => ({
  eventId: row.id,
  seq: Number(row.seq),
  type: row.event_type,
  schemaVersion: row.schema_version,
  externalMeetingRef: row.external_meeting_ref,
  connectMeetingId: row.meeting_id,
  sourceSystem: row.source_system,
  sourceTenantId: row.source_tenant_id,
  meetingStatus: row.meeting_status,
  occurredAt: fromDb(row.occurred_at),
  createdAt: fromDb(row.created_at),
  acknowledgedAt: fromDb(row.acknowledged_at),
  payload: row.payload ? (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) : null,
});

async function list(service, query = {}) {
  const cursor = query.cursor === undefined || query.cursor === '' ? 0 : Number(query.cursor);
  if (!Number.isInteger(cursor) || cursor < 0) throw new AppError('cursor must be a whole number 0 or more', 400, 'CURSOR_INVALID');

  let limit = query.limit === undefined || query.limit === '' ? DEFAULT_LIMIT : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new AppError(`limit must be a whole number 1-${MAX_LIMIT}`, 400, 'LIMIT_INVALID');
  }
  limit = Math.min(limit, MAX_LIMIT);

  const [rows] = await pool.query(
    `SELECT e.*, l.external_meeting_ref
       FROM external_meeting_events e
       JOIN external_meeting_links l ON l.id = e.link_id
      WHERE e.source_system = ? AND e.source_tenant_id = ? AND e.seq > ?
      ORDER BY e.seq ASC
      LIMIT ?`,
    [service.sourceSystem, service.sourceTenantId, cursor, limit + 1],
  );

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit).map(shapeEvent);
  return {
    events: page,
    nextCursor: page.length ? page[page.length - 1].seq : cursor,
    hasMore,
    // Stated explicitly: acknowledgement does not affect delivery.
    delivery: 'cursor',
  };
}

async function acknowledge(service, eventId, { actor = null } = {}) {
  const id = String(eventId || '').trim();
  if (!id || id.length > 36) throw new AppError('Event not found.', 404, 'EVENT_NOT_FOUND');

  const [[row]] = await pool.query(
    `SELECT e.*, l.external_meeting_ref
       FROM external_meeting_events e
       JOIN external_meeting_links l ON l.id = e.link_id
      WHERE e.id = ? AND e.source_system = ? AND e.source_tenant_id = ?`,
    [id, service.sourceSystem, service.sourceTenantId],
  );
  if (!row) throw new AppError('Event not found.', 404, 'EVENT_NOT_FOUND');

  if (!row.acknowledged_at) {
    await pool.execute(
      'UPDATE external_meeting_events SET acknowledged_at = NOW(), acknowledged_by = ? WHERE id = ? AND acknowledged_at IS NULL',
      [actor ? String(actor).slice(0, 191) : service.keyId ? String(service.keyId).slice(0, 191) : null, id],
    );
  }
  const [[fresh]] = await pool.query(
    `SELECT e.*, l.external_meeting_ref
       FROM external_meeting_events e
       JOIN external_meeting_links l ON l.id = e.link_id
      WHERE e.id = ?`,
    [id],
  );
  return shapeEvent(fresh);
}

module.exports = { recordSafe, list, acknowledge, EVENT_TYPES, SCHEMA_VERSION, MAX_LIMIT };
