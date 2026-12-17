# Sellspark Meet Integration Contract — v1

Status: **revision 1.3 (Phase 5.4-A)**. Revision 1.2 was Phase 5.3, revision
1.1 was Phase 5.2, revision 1.0 was Phase 5.1. The change is additive: update,
cancel, lifecycle events and participant invitations, plus CRM delegation
(section 21). Existing 5.1 and 5.2 requests and responses do not change,
except that a meeting response now also carries `version`. Every point
marked "later phase" is a decision, not current code.

Revision history:

| Revision | Phase | Change |
| --- | --- | --- |
| 1.0 | 5.1 | Service credential, `whoami`, tenant and user resolution |
| 1.1 | 5.2 | Meeting creation and retrieval (`/api/service/v1/meetings`), scopes `meet.create` and `meet.read`, mandatory expiry, registered-tenant rule |
| 1.2 | 5.3 | Meeting update and cancel, lifecycle events (pull + ack), participant invitations, scopes `meet.update`, `meet.cancel`, `meet.invite`, `meet.events.read`, `meet.events.ack` |
| 1.3 | 5.4-A | CRM delegation (`onBehalfOfSourceUserId`) for update, cancel, invitation create and revoke on CRM-originated meetings only |

Scope: how Sellspark HRMS and Sellspark CRM will use the existing Sellspark
Connect Meet service. Connect owns the meeting infrastructure. HRMS and CRM own
their own screens, users, roles and databases.

---

## 1. Parties and identities

| Term | Meaning |
| --- | --- |
| Source system | `HRMS` or `CRM`. Fixed when a credential is issued. Never taken from a request body. |
| Source tenant | The tenant id inside that source system (for example an HRMS organisation id or a CRM company id). |
| Source user | The user id inside that source system. |
| Connect principal | A row in `connect_principals`. Created only by an approved Connect process. |
| Connect workspace | A row in `connect_workspaces`. A workspace may be linked to one HRMS tenant, one CRM tenant, or both. |
| Meeting | A Connect meeting row plus its LiveKit room. Connect is the only owner of meetings. |

Rules:

1. A source system identity and a source user identity stay separate. HRMS ids
   are never used as CRM ids, or the reverse.
2. An email address is never an identity. No lookup, match or link uses email
   alone.
3. A credential proves the calling service only. It never proves a user and it
   never grants a workspace, a principal, a membership or a meeting seat.
4. Connect does not create workspaces, principals, external identities,
   memberships or participants because a service asked it to.

## 2. Connect workspace mapping

- A source tenant reaches a workspace only through an existing
  `source_tenants` row and its `workspace_source_links` row.
- Mapping is a Connect-side administrative action. It is not part of this
  contract and it is not automatic.
- If a tenant has no mapping, service calls that need a workspace fail with
  `409 TENANT_NOT_MAPPED`. Nothing is provisioned.
- One source tenant belongs to at most one workspace (existing constraint).

## 3. Authentication of a service call

Every HRMS or CRM backend call uses its own credential:

```
X-Connect-Service-Credential: <key id>.<secret>
X-Connect-Source-Tenant: <tenant id>        (only when the credential is not tenant-bound)
```

- Key id form: `sck_hrms_<12 hex>` or `sck_crm_<12 hex>`. The key id is public.
- Secret: 32 random bytes, base64url encoded. It is shown once, at issue time.
- Connect stores a SHA-256 hash of `<row id>:<secret>`. It never stores or logs
  the secret. It compares hashes in constant time.
- A credential has: one source system, one **required** tenant binding, an
  explicit scope list, a **mandatory** expiry date, and a status (`active`,
  `disabled`, `revoked`).
- The tenant must already be registered for that source system before the
  credential exists. Registration is the existing admin action that writes a
  `source_tenants` row. No tool or API registers a tenant automatically.
- Expiry policy: 90 days by default, never more than 365 days ahead. A stored
  row with no expiry is refused at verification, so a hand-made row cannot
  become a permanent key.
- Every failure is closed. There is no fallback authentication.

Rejection table (implemented in Phase 5.1):

| Condition | Status | Code |
| --- | --- | --- |
| Header missing | 401 | `SERVICE_AUTH_REQUIRED` |
| Malformed key id or secret | 401 | `SERVICE_AUTH_FAILED` |
| Unknown key id | 401 | `SERVICE_AUTH_FAILED` |
| Wrong secret | 401 | `SERVICE_AUTH_FAILED` |
| Status `disabled` or `revoked` | 401 | `SERVICE_AUTH_FAILED` |
| Expired | 401 | `SERVICE_AUTH_FAILED` |
| Credential of the other source system | 403 | `SERVICE_SOURCE_MISMATCH` |
| Required scope missing | 403 | `SERVICE_SCOPE_REQUIRED` |
| Tenant-bound credential used for another tenant | 403 | `SERVICE_TENANT_MISMATCH` |

The 401 responses share one message on purpose: a caller cannot learn from the
response whether a key id exists.

## 4. Scopes

| Scope | Allows | Phase |
| --- | --- | --- |
| `meet.integration` | `GET /api/service/whoami` — read the credential's own identity and tenant mapping. | 5.1 |
| `meet.create` | `POST /api/service/v1/meetings` — create a meeting for a verified source user. | 5.2 |
| `meet.read` | `GET /api/service/v1/meetings/:externalMeetingRef` — read a meeting this integration created. | 5.2 |
| `meet.update` | `PATCH /api/service/v1/meetings/:externalMeetingRef` — change a meeting's safe fields. | 5.3 |
| `meet.cancel` | `POST /api/service/v1/meetings/:externalMeetingRef/cancel` — cancel it. | 5.3 |
| `meet.invite` | `POST` and `DELETE /api/service/v1/meetings/:externalMeetingRef/invitations…` — invite and revoke. | 5.3 |
| `meet.events.read` | `GET /api/service/v1/meetings/events` — read lifecycle events. | 5.3 |
| `meet.events.ack` | `POST /api/service/v1/meetings/events/:eventId/ack` — acknowledge an event. | 5.3 |

A new credential gets every scope in this table unless the operator names
fewer. Narrow a credential at issue time when a source needs less.

No general-purpose or super scope exists. A new scope is a new column value and
a new review, not a reuse of an existing one.

## 5. Service call versus participant call

| Operation | Service authentication | Participant authentication |
| --- | --- | --- |
| Resolve a tenant to a workspace | Yes | No |
| Verify a source user | Yes | No |
| Create, change or end a meeting on behalf of a source user | Yes, plus a source user check and a meeting permission check (later phase) | No |
| Join a meeting | No | Yes: a participant pass (LiveKit token) or a guest link |
| Read meeting notes, chat, recordings | No | Yes: existing meeting-level rules |
| Remote control | No | Yes: participant pass, consent, and an authorized support role (later phase) |

A valid service credential never returns a LiveKit token. A LiveKit token is
issued only to a person, through the existing join or guest flow.

## 6. Authorization checks for later meeting operations

A service call that acts for a user must pass all of these, in this order:

1. Credential valid, active, unexpired, with `meet.integration`.
2. Source system matches the route.
3. Tenant claim matches the credential binding, if it has one.
4. Tenant is registered and linked to a workspace. Not mapped: `409`.
5. Source user maps to a Connect principal through a `verified`
   `external_identities` row. Not mapped: `403 SOURCE_USER_UNMAPPED`.
6. The principal is active and has an active membership in that workspace.
7. Meeting-level permission (host, co-host, invitee, or the source role the
   contract names for that operation).

Every step is independent. Passing one never implies the next.

Source-side roles (for example a CRM tenant role or an HRMS role) are decided in
the source application. Connect accepts only the result of that decision, sent
as a named permission the contract defines, and it still applies steps 5–7.

## 7. Meeting ownership and external references

- Connect owns the meeting row, its code, its LiveKit room name and its status.
- `meetings.host_id` is always a Connect principal id.
- A meeting created for HRMS or CRM carries the source reference: source system,
  source tenant, source object type and source object id (for example a CRM
  meeting id or an HRMS interview id). These columns do not exist yet; they are a
  later-phase migration.
- A source record keeps the Connect meeting id. Connect keeps the source
  reference. Neither side reaches into the other's database.

## 8. Lifecycle and status mapping

Connect status is the only truth. Source systems map it; they do not invent it.

| Connect status | Meaning | HRMS view | CRM view |
| --- | --- | --- | --- |
| `scheduled` | Created, future start | Scheduled interview | Scheduled meeting |
| `live` | At least one participant joined | In progress | In progress |
| `ended` | Host ended or room closed | Completed | Completed |
| `cancelled` | Cancelled before start | Cancelled | Cancelled |

Changes flow Connect → source. A later phase adds an outbound notice (webhook or
poll) so the source can update its row. A source status change never changes a
Connect meeting.

## 9. Idempotency

- Future create calls carry `Idempotency-Key` (a value chosen by the source) and
  the source reference.
- The same key with the same body returns the first result with `200` instead of
  creating a second meeting.
- The same key with a different body returns `409 IDEMPOTENCY_KEY_REUSED`.
- Connect stores the key with the created meeting id. This table is a later
  phase.
- Phase 5.1 implements none of this. The interview endpoint that exists today is
  not idempotent, and it stays as it is.

## 10. Guest participation

- A guest is not a workspace member, a Connect principal or a source user.
- Guests enter one meeting only, through that meeting's guest link, guest email
  code or waiting-room approval. Existing rules stay in force.
- A service call may later ask Connect to create a guest link for a meeting it
  owns. The link is returned to the source, and the source sends it. Connect does
  not email guests on behalf of CRM or HRMS without an explicit instruction and a
  template both sides agree on.
- Service credentials never appear in a guest link, a URL or frontend code.

## 11. Error conventions

Every error is JSON:

```json
{ "success": false, "message": "Service authentication failed.", "code": "SERVICE_AUTH_FAILED" }
```

- `message` is safe to show to an operator. It never contains a credential, a
  key hash or a stack trace.
- `code` is stable and machine-readable.
- Codes used in Phase 5.1: `SERVICE_AUTH_REQUIRED`, `SERVICE_AUTH_FAILED`,
  `SERVICE_SOURCE_MISMATCH`, `SERVICE_SCOPE_REQUIRED`, `SERVICE_TENANT_MISMATCH`,
  `SERVICE_SCOPE_UNDECLARED`.
- Codes reserved for later phases: `TENANT_NOT_MAPPED`, `SOURCE_USER_UNMAPPED`,
  `MEETING_NOT_OWNED`, `IDEMPOTENCY_KEY_REUSED`.
- Connect answers `409` rather than creating a missing mapping or user.

## 12. What Phase 5.1 implements

| Item | State |
| --- | --- |
| Credential table, scopes table, hashing, status, expiry, rotation, revocation | Implemented |
| `requireService` middleware and `X-Connect-Service-Credential` | Implemented |
| Tenant binding and tenant isolation | Implemented |
| Read-only tenant and source user resolution | Implemented |
| Offline provisioning script | Implemented |
| `GET /api/service/whoami` | Implemented |
| Meeting creation API for HRMS or CRM | Implemented (Phase 5.2) |
| External meeting mapping and idempotency | Implemented (Phase 5.2) |
| Participant pass issuance or exchange | Not implemented |
| Outbound lifecycle notice | Not implemented |
| Guest invitation by the source system | Not implemented |
| HRMS or CRM screens | Not implemented |

## 13. Versioning

- This document is v1. A breaking change to a header, a scope, a code or an
  identity rule needs v2, and both source systems must be told before release.
- Additive changes (a new scope, a new endpoint) stay in v1.

---

## 14. v1 meeting API (Phase 5.2)

### 14.1 Create a meeting

```
POST /api/service/v1/meetings
X-Connect-Service-Credential: sck_hrms_ab12cd34ef56.<secret>
Content-Type: application/json
```

```json
{
  "externalMeetingRef": "CRM-MEET-1042",
  "sourceUserId": "crm-user-88",
  "title": "Quarterly review",
  "description": "Optional text, up to 2000 characters",
  "startsAt": "2027-03-04T10:30:00.000Z",
  "durationMin": 45,
  "timezone": "Asia/Kolkata",
  "allowGuests": true,
  "waitingRoom": true
}
```

- `externalMeetingRef` — required. The source system's own meeting id. Unique
  within (source system, source tenant). Letters, digits, `.`, `:`, `_`, `-`;
  1–191 characters.
- `sourceUserId` — required. The source user id. The Connect principal is found
  through the existing verified identity mapping; it is never created here.
- `title` — required, 2–200 characters.
- `startsAt` — optional ISO 8601. Missing means an immediate meeting. A past
  time is refused.
- `durationMin` — optional, 1–1440 minutes. Default 30.
- `timezone` — optional IANA zone. Default `Asia/Kolkata`.
- `allowGuests`, `waitingRoom` — optional booleans. Default `true`.
- The source system and tenant are **not** fields. They come from the
  credential only.

`201 Created` on a new meeting, `200 OK` on an exact retry:

```json
{
  "success": true,
  "data": {
    "externalMeetingRef": "CRM-MEET-1042",
    "sourceSystem": "CRM",
    "sourceTenantId": "crm-tenant-1",
    "connectMeetingId": "1b0f…-…",
    "meetingCode": "abc-defg-hij",
    "workspaceId": "9f2c…-…",
    "title": "Quarterly review",
    "description": null,
    "status": "scheduled",
    "kind": "scheduled",
    "startsAt": "2027-03-04T10:30:00.000Z",
    "durationMin": 45,
    "timezone": "Asia/Kolkata",
    "allowGuests": true,
    "waitingRoom": true,
    "joinUrl": "https://connect.sellspark.in/meet/abc-defg-hij",
    "createdBySourceUserId": "crm-user-88",
    "createdAt": "2026-12-14T…",
    "updatedAt": "2026-12-14T…"
  }
}
```

`connectMeetingId` is the stable reference. `meetingCode` is the short code the
Connect join page uses; it is not secret and it is not a participant token.
`joinUrl` opens the meeting page; the person still signs in or uses the existing
guest flow. No LiveKit token is ever returned.

### 14.2 Read a meeting

```
GET /api/service/v1/meetings/CRM-MEET-1042
X-Connect-Service-Credential: sck_crm_ab12cd34ef56.<secret>
```

Returns the same object. The query is restricted to the credential's source
system and tenant, so another source or another tenant gets `404`, not a hint
that the meeting exists. An unknown or malformed reference also gets `404`
(`EXTERNAL_MEETING_NOT_FOUND`).

### 14.3 Authorization sequence for creation

Every step is separate. Passing one never implies the next.

1. Credential active, unexpired, with `meet.create`.
2. Tenant claim matches the credential binding.
3. Source tenant is registered **and** linked to an active workspace.
4. Source user maps to a principal through a `verified` `external_identities` row.
5. The principal status is `active`.
6. The membership in that workspace is `active`.
7. The existing Connect permission `meetings.create` allows the principal.
8. The principal is a staff-side account for meetings (`chat.who` kind `staff`).

A failure changes nothing and returns:

| Failure | Status | Code |
| --- | --- | --- |
| Tenant registered but not linked, or no workspace | 409 | `TENANT_NOT_MAPPED` |
| Workspace not active | 409 | `WORKSPACE_NOT_ACTIVE` |
| Source user has no mapping | 403 | `SOURCE_USER_UNMAPPED` |
| Mapping is `pending` or `revoked` | 403 | `SOURCE_USER_UNVERIFIED` |
| Principal is not active | 403 | `PRINCIPAL_INACTIVE` |
| No active membership | 403 | `MEMBERSHIP_REQUIRED` |
| No `meetings.create` permission, or not a staff account | 403 | `MEETING_CREATION_NOT_ALLOWED` |
| Missing `sourceUserId` | 400 | `SOURCE_USER_REQUIRED` |
| Bad field | 400 | `INVALID_MEETING_INPUT` (or a more precise code) |
| LiveKit is not configured | 503 | `MEETINGS_NOT_CONFIGURED` |

### 14.4 Idempotency, duplicates and concurrency

- The key is `(source system, source tenant, externalMeetingRef)`, enforced by a
  UNIQUE key in `external_meeting_links`.
- The link row is inserted as a claim **before** the meeting is made. Two
  simultaneous requests therefore cannot both create a meeting.
- Same reference + same body → `200` with the existing meeting, no change.
- Same reference + different body (title, time, duration, zone, flags or source
  user) → `409 EXTERNAL_REFERENCE_CONFLICT`. Nothing is overwritten.
- Same reference while the first request is still creating → `409
  MEETING_CREATION_IN_PROGRESS`. Retry after a moment.
- A failed creation deletes its claim, so the reference can be used again.
- No `Idempotency-Key` header is needed. The external reference is the key.

### 14.5 Retry behavior

A source backend can retry a create call safely:

- Network timeout, unknown result: repeat the same request. It returns `200` and
  the same meeting, or `409 MEETING_CREATION_IN_PROGRESS` if the first call is
  still running.
- `409 EXTERNAL_REFERENCE_CONFLICT` is **not** retryable. It means the reference
  is already used for different data. Use a new reference or read the existing
  meeting.
- `5xx` is retryable with the same body.
- Reads are safe to retry at any time.

### 14.6 Status mapping

Connect status is the only truth. It is returned unchanged:

| Connect status | Meaning |
| --- | --- |
| `scheduled` | Created, not started |
| `live` | Someone joined |
| `ended` | Finished |
| `cancelled` | Cancelled before it started |

A source system maps these to its own labels. A source system cannot set a
Connect status through this API.

### 14.7 Guest and participant boundaries

- Creating a meeting does not join anyone to a room and issues no LiveKit token.
- Creating a meeting does not create a workspace membership, an external guest
  identity or an invitation for a CRM contact.
- The host is recorded as the meeting host (the normal Connect rule for any
  meeting) and is invited as host. No other participant is added.
- Existing Connect guest links, waiting room and join flows keep working on
  their own. Participant-pass issuance is a later phase.
- A service credential is never a participant credential.

### 14.8 Credential expiry and rotation (Phase 5.2 policy)

- Every credential expires. Default 90 days. An explicit date is allowed up to
  365 days ahead; later dates are refused (`EXPIRY_TOO_LONG`).
- The tenant must be registered before a credential is issued
  (`TENANT_NOT_REGISTERED`, `TENANT_REQUIRED`, `TENANT_NOT_ACTIVE`).
- Issue with `node scripts/integration-credential.js issue --source HRMS
  --tenant <registered id>` on the Connect host. The plaintext is shown once.
- Rotate with `rotate --key-id …`. The old credential is revoked in the same
  transaction. Use `--keep-old` only for a planned overlap, then revoke it.
- Revocation is immediate: the next request fails with `401`.
- An expired credential is not renewable. Issue a new one.
- How HRMS and CRM administrators receive the secret: out of band, from the
  Connect operator, into a backend-only environment file or secret manager. It
  is never emailed, never returned by an API, and never put in frontend code.

---

## 15. v1 meeting update and cancel (Phase 5.3)

### 15.1 Update — `PATCH /api/service/v1/meetings/:externalMeetingRef`

Request body (all fields optional except `sourceUserId`; at least one change is
required):

| Field | Type | Rule |
| --- | --- | --- |
| `sourceUserId` | string | Required. The source user that created the meeting. Acts as the host. |
| `title` | string | 2–200 characters. |
| `description` | string | Up to 2000 characters. `null` or `""` clears it. |
| `startsAt` | ISO 8601 string | Not in the past. Refused while the meeting is `live`. |
| `durationMin` | integer | 5–600. The Connect UI rule; a larger value is refused, never clamped. |
| `timezone` | string | Known IANA zone. |
| `allowGuests` | boolean | Existing Meet option. |
| `waitingRoom` | boolean | Existing Meet option. |
| `expectedVersion` | integer | Optional. The `version` the caller last read. |

Not accepted: `sourceSystem`, `sourceTenantId`, `externalMeetingRef`, `status`,
`workspaceId`, `hostId`, `reschedule`, `expectedUpdatedAt`, or any other field.
Each is a `400 UNSUPPORTED_FIELD`.

Response `200`:

```json
{ "success": true, "data": {
  "meeting": { "externalMeetingRef": "crm-42", "status": "scheduled", "version": 2, "...": "the usual meeting fields" },
  "changed": ["title", "startsAt"] } }
```

Rules:

- The update goes through the existing `meetController.update`. Host check,
  reschedule handling, notifications and guest-link behaviour stay as they are.
- The invitation emails of that route are not sent by this API
  (`sendInvites` is off).
- An empty patch is `400 EMPTY_UPDATE`. An unknown field is `400`.
- Status is never changed by PATCH.
- `ended` and `cancelled` meetings are `409 MEETING_NOT_UPDATABLE`. Bring one
  back with a new meeting; rescheduling from a service is a later decision.
- A `live` meeting cannot change `startsAt` (`409 MEETING_LIVE_TIME_LOCKED`).
  Its title, description, duration, timezone and guest options can change.
- Two updates that read the same `version`: one gets `200`, the other gets
  `409 MEETING_VERSION_CONFLICT`. Nothing is overwritten silently.

### 15.2 Cancel — `POST /api/service/v1/meetings/:externalMeetingRef/cancel`

Request body: `{ "sourceUserId": "…" }`. Nothing else is read.

Response `200`:

```json
{ "success": true, "alreadyCancelled": false,
  "data": { "externalMeetingRef": "crm-42", "status": "cancelled", "version": 3, "...": "…" } }
```

Rules:

- Uses the existing `meetController.cancel`: the same host check, the same
  invitee notifications, and `lk.endRoom` for the LiveKit room.
- Nothing is deleted. The meeting row, invitations and attendance stay.
- Repeated cancel returns `200` with `alreadyCancelled: true`. Only one
  `meeting.cancelled` event is recorded.
- An `ended` meeting is `409 MEETING_NOT_CANCELLABLE`; it is history, not a
  cancellation.
- A `live` meeting can be cancelled. Its room is ended, so people in it are
  disconnected. This is existing Connect behaviour.
- A `scheduled` meeting can be cancelled.

## 16. Lifecycle events (outbox)

Lifecycle rows live in `external_meeting_events`. Only externally linked
meetings write there. A meeting made in the Connect UI writes nothing, so its
behaviour is unchanged.

| Event type | Recorded when |
| --- | --- |
| `meeting.created` | The external link is activated after creation. |
| `meeting.updated` | A successful PATCH. |
| `meeting.cancelled` | A successful cancel, once per meeting. |
| `meeting.started` | The LiveKit room starts (`room_started` webhook). |
| `meeting.ended` | `finishMeeting` ends a live or scheduled meeting. |

`meeting.recording.available` is **not** emitted in this phase. The recording
pipeline exists, but its completion is tied to the egress webhook and has no
tested transition here. It stays a later-phase item.

Guarantees:

- `UNIQUE (meeting_id, event_type, dedupe_key)` — a retried webhook or a second
  cancel cannot add a second row for the same transition.
- `seq` is an `AUTO_INCREMENT` primary key. Order per meeting follows `seq`.
- An event is written only after the meeting change itself succeeds. A rolled
  back transaction writes no event. Event failure is logged and never fails the
  meeting operation.
- Event fields: `eventId`, `seq`, `type`, `schemaVersion` (currently `1`),
  `externalMeetingRef`, `connectMeetingId`, `sourceSystem`, `sourceTenantId`,
  `meetingStatus`, `occurredAt`, `createdAt`, `acknowledgedAt`, `payload`.

## 17. Event retrieval and acknowledgement

### 17.1 `GET /api/service/v1/meetings/events?cursor=<seq>&limit=<1-100>`

- Scope `meet.events.read`. Only the caller's source system and tenant.
- `cursor` defaults to `0`; `limit` defaults to `50`, maximum `100`.
- Order is ascending `seq`. `nextCursor` is the last `seq` in the page.
- Delivery is pull with a cursor: `seq > cursor` cannot skip an event. Events
  are therefore never lost, and a retrieval does not mark anything delivered.
- Invalid cursor or limit: `400 CURSOR_INVALID` / `400 LIMIT_INVALID`.

Response:

```json
{ "success": true, "data": {
  "events": [ { "eventId": "…", "seq": 41, "type": "meeting.cancelled", "schemaVersion": 1,
                "externalMeetingRef": "crm-42", "meetingStatus": "cancelled",
                "occurredAt": "2026-12-14T07:50:00.000Z", "acknowledgedAt": null } ],
  "nextCursor": 41, "hasMore": false, "delivery": "cursor" } }
```

Retry and retention:

- A source retries by calling again with its stored cursor. There is no
  time-based redelivery and no attempt counter.
- Rows are kept for the life of the link. No automatic purge runs in this
  phase; retention policy is a later operator decision.
- Acknowledgement is bookkeeping (who has seen the event). It does not change
  what the cursor returns, so an unacknowledged event stays available.

### 17.2 `POST /api/service/v1/meetings/events/:eventId/ack`

- Scope `meet.events.ack`.
- Only an event of the caller's source and tenant can be acknowledged. Another
  tenant's event id is `404 EVENT_NOT_FOUND`.
- Idempotent: a second call returns `200` with the same `acknowledgedAt`.
- No other event field changes.

## 18. Participant invitations (Phase 5.3)

### 18.1 `POST /api/service/v1/meetings/:externalMeetingRef/invitations`

| Field | Rule |
| --- | --- |
| `sourceUserId` | Required. The inviter. Must be host or co-host of the meeting. |
| `participantType` | `internal` or `guest`. |
| `participantSourceUserId` | Required for `internal`: a mapped, verified, active source user who is an active member of the mapped workspace. |
| `email` | Required for `guest`. Never treated as an identity. |
| `name` | Optional for `guest`. |
| `externalInvitationRef` | Required. Unique per meeting within the source and tenant. |

Response `201` (or `200` for an exact retry):

```json
{ "success": true, "data": {
  "externalInvitationRef": "inv-1", "participantKind": "guest", "status": "active",
  "connectInvitationId": "…", "externalMeetingRef": "crm-42", "connectMeetingId": "…",
  "joinUrl": "https://connect.example/meet/abc-def-ghi?t=<43 chars>", "createdAt": "…" } }
```

- `internal`: a row is added to `meeting_invites` for that principal, role
  `attendee`, response `none`. No principal, identity, membership or workspace
  access is created. `joinUrl` is `null`.
- `guest`: the existing personal guest link is created (one `meeting_invites`
  row per email with a 43-character `guest_token`). `joinUrl` carries that
  token. No Connect account and no membership are created.
- No email is sent and no notification is pushed by this API. The source sends
  its own message and the link.
- No LiveKit token is issued, and no participant is joined.
- Same `externalInvitationRef` and same body → the same invitation (`200`). A
  different body for the same reference → `409 INVITATION_REFERENCE_CONFLICT`.
  A revoked reference cannot be reused (`409 INVITATION_REVOKED`).
- An `ended` or `cancelled` meeting is `409 MEETING_NOT_INVITABLE`.

Body: `{ "sourceUserId": "…" }`.

- `internal`: the `meeting_invites` row is deleted.
- `guest`: `guest_token` is cleared and `response` is set to `no`. The old link
  and any email code stop working. The row stays for history.
- The mapping row becomes `revoked`. Repeating the call returns `200` with
  `alreadyRevoked: true`. An unknown reference is `404 INVITATION_NOT_FOUND`.
- Knock and waiting-room rules are untouched. Guests still knock or wait as
  they do today.

### 18.3 Scope of guest access

A guest pass is meeting-scoped: the identity is `guest:<invite id>` and it opens
one room. It never becomes a workspace account, a chat account or a member.
Admission rules (`allow_guests`, waiting room, knock) are the existing ones and
are not bypassed.

## 19. Source authorization boundaries

Every operation above repeats these checks, in this order:

1. Credential valid, unexpired, active, with the route's scope.
2. Source system and tenant from the credential only.
3. Meeting resolves inside that exact source and tenant; otherwise `404`.
4. Source user maps through a verified `external_identities` row.
5. Principal is active; membership in the mapped workspace is active.
6. For update and cancel: the source user created the meeting, is still its
   host, and holds the Connect permission `meetings.edit`.
7. For invitations: the source user is host or co-host of the meeting and holds
   `meetings.notify`.

HRMS: only registered HRMS tenants, mapped workspaces, verified active mapped
principals. This matches today's Meet scope of employees and authorized HRMS
users.

CRM: the same Connect checks apply, but Connect does **not** map CRM roles to
Connect permissions. A valid CRM credential does not by itself allow a CRM user
to manage a meeting. The CRM role that may create or manage meetings is an open
decision. Until an authoritative authorization assertion exists in the
contract, CRM meeting management stays limited to what the connected Connect
permissions already allow. Connect does not read a role from a request body.

## 20. Failure codes added in this revision

| Situation | Status | Code |
| --- | --- | --- |
| No change in PATCH, or unknown field | 400 | `EMPTY_UPDATE`, `UNSUPPORTED_FIELD` |
| Bad field value | 400 | `TITLE_REQUIRED`, `DURATION_INVALID`, `STARTS_AT_IN_PAST`, `TIMEZONE_INVALID`, `INVALID_MEETING_INPUT`, `EXPECTED_VERSION_INVALID` |
| Not the creating source user / not the host | 403 | `MEETING_NOT_OWNED` |
| Connect permission missing | 403 | `MEETING_ACTION_NOT_ALLOWED` |
| Version mismatch | 409 | `MEETING_VERSION_CONFLICT` |
| Meeting is over | 409 | `MEETING_NOT_UPDATABLE`, `MEETING_NOT_CANCELLABLE`, `MEETING_NOT_INVITABLE` |
| Start time change while live | 409 | `MEETING_LIVE_TIME_LOCKED` |
| Invitation reference reused differently | 409 | `INVITATION_REFERENCE_CONFLICT` |
| Invitation already revoked | 409 | `INVITATION_REVOKED` |
| Bad invitation request | 400 | `PARTICIPANT_TYPE_INVALID`, `PARTICIPANT_USER_REQUIRED`, `GUEST_EMAIL_INVALID`, `INVITATION_REFERENCE_REQUIRED`, `INVITATION_REFERENCE_INVALID` |
| Event or invitation not in this source and tenant | 404 | `EVENT_NOT_FOUND`, `INVITATION_NOT_FOUND`, `EXTERNAL_MEETING_NOT_FOUND` |

---

## 21. CRM delegation (revision 1.3, Phase 5.4-A)

CRM users other than the meeting creator may act when CRM has already
 authorized them. Connect validates the acting identity itself; it never
trusts a browser-supplied actor id.

- Field: `onBehalfOfSourceUserId` (optional) on PATCH update, POST cancel,
  POST invitations and DELETE invitations. `sourceUserId` keeps its meaning:
  the meeting creator / host.
- Allowlist: update, cancel, invitation create, invitation revoke. Every
  other operation keeps the creator-only rule. Delegation grants no
  workspace administration, no meeting join and no LiveKit token.
- CRM-originated meetings only. HRMS meetings, and meetings in another CRM
  tenant, get `403 DELEGATION_NOT_ALLOWED` (or `404` when the credential's
  tenant does not own the meeting at all).
- The actor must map through a verified `external_identities` row to an
  active principal with an active workspace membership, and must hold the
  Connect permission for the operation (`meetings.edit` for update/cancel,
  `meetings.notify` for invitations). The creator must still be the meeting
  host. The meeting controller still runs as the creator, so
  `meetings.host_id` and `created_by_source_user_id` never change.
- Audit: each delegated success writes the actor and creator source user
  ids and principal ids (`delegated: true`) alongside source system, source
  tenant, external reference, credential id, operation and outcome in
  `audit_log`. Credentials, guest secrets and LiveKit tokens are never
  logged.
- Errors: `DELEGATION_NOT_ALLOWED` (403) when delegation is used outside
  CRM or outside the credential's tenant; the existing mapping codes
  (`SOURCE_USER_UNMAPPED`, `SOURCE_USER_UNVERIFIED`, `PRINCIPAL_INACTIVE`,
  `MEMBERSHIP_REQUIRED`, `MEETING_ACTION_NOT_ALLOWED`, `MEETING_NOT_OWNED`)
  and scope codes apply unchanged. Local persistence is usually not what fails a request in this flow; the risk is that Connect succeeds and the CRM commit after the HTTP call fails. That is handled on the CRM side with the durable operation row and GET-before-retry reconciliation (see the Phase 5.4-A report).
