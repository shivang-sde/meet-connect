// ─────────────────────────────────────────────────────────────
// src/routes/serviceRoutes.js  —  /api/service: trusted HRMS / CRM backends
// ─────────────────────────────────────────────────────────────
// Every route needs an integration credential in
// X-Connect-Service-Credential (services/integrationCredentialService.js).
// A valid credential proves which service is calling. It grants no workspace,
// no principal and no meeting access; the checks in externalMeetingService,
// externalInvitationService and externalMeetingEvents do that, and they fail
// closed.
//
//   GET    /whoami                              meet.integration
//   POST   /v1/meetings                         meet.create
//   GET    /v1/meetings/events                  meet.events.read
//   POST   /v1/meetings/events/:eventId/ack     meet.events.ack
//   GET    /v1/meetings/:externalRef            meet.read
//   PATCH  /v1/meetings/:externalRef            meet.update
//   POST   /v1/meetings/:externalRef/cancel     meet.cancel
//   POST   /v1/meetings/:externalRef/invitations                        meet.invite
//   DELETE /v1/meetings/:externalRef/invitations/:invitationRef         meet.invite
//   GET    /v1/meetings?sourceUserId=&status=                           meet.read      (Phase 5.5)
//   POST   /v1/meetings/:externalRef/join-token                         meet.join      (Phase 5.5)
//   POST   /v1/meetings/:externalRef/end                                meet.end       (Phase 5.5)
//   GET    /v1/remote/eligible                                          remote.eligible (Phase 5.6)
//   POST   /v1/remote/sessions                                          remote.view    (Phase 5.6)
//   GET    /v1/remote/sessions?sourceUserId=                            remote.view    (Phase 5.6)
//   GET    /v1/remote/sessions/:ref                                     remote.view    (Phase 5.6)
//   POST   /v1/remote/sessions/:ref/view-token                          remote.view    (Phase 5.6)
//   POST   /v1/remote/sessions/:ref/presenter-token                     remote.view    (Phase 5.6)
//   POST   /v1/remote/sessions/:ref/consent/view                        remote.view    (Phase 5.6; signed employee assertion)
//   POST   /v1/remote/sessions/:ref/control-request                     remote.control.request (Phase 5.6)
//   POST   /v1/remote/sessions/:ref/consent/control                     remote.control.request (Phase 5.6; signed employee assertion)
//   POST   /v1/remote/sessions/:ref/control-token                       remote.control.activate (Phase 5.6)
//   POST   /v1/remote/sessions/:ref/authorize-input                     remote.control.activate (Phase 5.6)
//   POST   /v1/remote/sessions/:ref/withdraw-consent                    remote.view    (Phase 5.6; employee assertion or service)
//   POST   /v1/remote/sessions/:ref/device-disconnected                 remote.view    (Phase 5.6)
//   POST   /v1/remote/sessions/:ref/end                                 remote.session.end (Phase 5.6)
//   POST   /v1/remote/sessions/:ref/terminate                           remote.session.terminate (Phase 5.6)
//   GET    /v1/remote/sessions/:ref/audit                               remote.audit.read (Phase 5.6)
//
// Phase 5.6 adds the remote routes below. LiveKit passes for remote
// sessions are minted only from server-side consent state: view passes
// cannot publish data, control passes exist only in CONTROL_ACTIVE.
// ─────────────────────────────────────────────────────────────

const express = require('express');
const { requireService } = require('../middleware/serviceAuth');
const credentials = require('../services/integrationCredentialService');
const serviceIdentity = require('../services/serviceIdentity');
const externalMeetings = require('../services/externalMeetingService');
const externalInvitations = require('../services/externalInvitationService');
const externalEvents = require('../services/externalMeetingEvents');
const remoteSessions = require('../services/remoteSessionService');

const router = express.Router();
const wrap = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (e) { next(e); } };
const ok = (res, data) => res.json({ success: true, data });

// ── identity ──
router.get('/whoami',
  requireService({ scope: credentials.SCOPES.MEET_INTEGRATION }),
  wrap(async (req, res) => {
    const s = req.service;
    const tenant = s.sourceTenantId
      ? await serviceIdentity.tenantContext({ sourceSystem: s.sourceSystem, sourceTenantId: s.sourceTenantId })
      : null;

    const sourceUserId = String(req.query?.sourceUserId || '').trim();
    const sourceUser = sourceUserId && s.sourceTenantId
      ? await serviceIdentity.resolveSourceUser({ sourceSystem: s.sourceSystem, sourceTenantId: s.sourceTenantId, sourceUserId })
      : null;

    ok(res, {
      credential: {
        credentialId: s.credentialId,
        keyId: s.keyId,
        sourceSystem: s.sourceSystem,
        scopes: s.scopes,
        expiresAt: s.expiresAt,
        tenantBinding: s.tenantBinding,
      },
      tenant,
      sourceUser,
    });
  }));

// ── lifecycle events (declared before :externalRef) ──
router.get('/v1/meetings/events',
  requireService({ scope: credentials.SCOPES.MEET_EVENTS_READ }),
  wrap(async (req, res) => {
    ok(res, await externalEvents.list(req.service, req.query));
  }));

router.post('/v1/meetings/events/:eventId/ack',
  requireService({ scope: credentials.SCOPES.MEET_EVENTS_ACK }),
  wrap(async (req, res) => {
    ok(res, await externalEvents.acknowledge(req.service, req.params.eventId, { actor: req.service.keyId }));
  }));

// ── v1 meeting API ──
router.get('/v1/meetings',
  requireService({ scope: credentials.SCOPES.MEET_READ }),
  wrap(async (req, res) => {
    ok(res, await externalMeetings.list(req.service, {
      sourceUserId: req.query?.sourceUserId || '',
      status: req.query?.status || null,
    }));
  }));

router.post('/v1/meetings',
  requireService({ scope: credentials.SCOPES.MEET_CREATE }),
  wrap(async (req, res) => {
    const { meeting, replayed } = await externalMeetings.create(req.service, req.body, { ip: req.ip });
    res.status(replayed ? 200 : 201).json({ success: true, data: meeting });
  }));

router.get('/v1/meetings/:externalMeetingRef',
  requireService({ scope: credentials.SCOPES.MEET_READ }),
  wrap(async (req, res) => {
    ok(res, await externalMeetings.get(req.service, req.params.externalMeetingRef));
  }));

router.patch('/v1/meetings/:externalMeetingRef',
  requireService({ scope: credentials.SCOPES.MEET_UPDATE }),
  wrap(async (req, res) => {
    ok(res, await externalMeetings.update(req.service, req.params.externalMeetingRef, req.body, { ip: req.ip }));
  }));

router.post('/v1/meetings/:externalMeetingRef/cancel',
  requireService({ scope: credentials.SCOPES.MEET_CANCEL }),
  wrap(async (req, res) => {
    const { meeting, alreadyCancelled } = await externalMeetings.cancel(req.service, req.params.externalMeetingRef, req.body, { ip: req.ip });
    res.json({ success: true, data: meeting, alreadyCancelled });
  }));

router.post('/v1/meetings/:externalMeetingRef/end',
  requireService({ scope: credentials.SCOPES.MEET_END }),
  wrap(async (req, res) => {
    const { meeting, alreadyEnded } = await externalMeetings.endMeeting(req.service, req.params.externalMeetingRef, req.body, { ip: req.ip });
    res.json({ success: true, data: meeting, alreadyEnded });
  }));

router.post('/v1/meetings/:externalMeetingRef/join-token',
  requireService({ scope: credentials.SCOPES.MEET_JOIN }),
  wrap(async (req, res) => {
    ok(res, await externalMeetings.joinToken(req.service, req.params.externalMeetingRef, req.body, { ip: req.ip }));
  }));

router.post('/v1/meetings/:externalMeetingRef/invitations',
  requireService({ scope: credentials.SCOPES.MEET_INVITE }),
  wrap(async (req, res) => {
    const { invitation, replayed } = await externalInvitations.invite(req.service, req.params.externalMeetingRef, req.body, { ip: req.ip });
    res.status(replayed ? 200 : 201).json({ success: true, data: invitation });
  }));

router.delete('/v1/meetings/:externalMeetingRef/invitations/:invitationRef',
  requireService({ scope: credentials.SCOPES.MEET_INVITE }),
  wrap(async (req, res) => {
    ok(res, await externalInvitations.revoke(req.service, req.params.externalMeetingRef, req.params.invitationRef, req.body, { ip: req.ip }));
  }));

// ── Remote Desk API (Phase 5.6) ──
// Consent decision routes verify a signed employee assertion (aud
// connect-remote) in remoteSessionService; the scopes here gate WHICH
// service may call, the assertion + session binding gate the decision.
const R = '/v1/remote/sessions';

router.get('/v1/remote/eligible',
  requireService({ scope: credentials.SCOPES.REMOTE_ELIGIBLE }),
  wrap(async (req, res) => { ok(res, await remoteSessions.eligible(req.service, req.query?.query || req.query?.q || req.query?.search || '')); }));

router.post(R,
  requireService({ scope: credentials.SCOPES.REMOTE_VIEW }),
  wrap(async (req, res) => {
    const { session, replayed } = await remoteSessions.create(req.service, req.body, { ip: req.ip });
    res.status(replayed ? 200 : 201).json({ success: true, data: session });
  }));

router.get(R,
  requireService({ scope: credentials.SCOPES.REMOTE_VIEW }),
  wrap(async (req, res) => { ok(res, await remoteSessions.listMine(req.service, req.query?.sourceUserId || '')); }));

router.get(`${R}/:ref`,
  requireService({ scope: credentials.SCOPES.REMOTE_VIEW }),
  wrap(async (req, res) => { ok(res, await remoteSessions.get(req.service, req.params.ref)); }));

router.post(`${R}/:ref/view-token`,
  requireService({ scope: credentials.SCOPES.REMOTE_VIEW }),
  wrap(async (req, res) => {
    ok(res, await remoteSessions.viewerToken(req.service, req.params.ref, req.body, { ip: req.ip, mode: 'view' }));
  }));

router.post(`${R}/:ref/presenter-token`,
  requireService({ scope: credentials.SCOPES.REMOTE_VIEW }),
  wrap(async (req, res) => {
    ok(res, await remoteSessions.presenterToken(req.service, req.params.ref, req.body, { ip: req.ip }));
  }));

router.post(`${R}/:ref/consent/view`,
  requireService({ scope: credentials.SCOPES.REMOTE_VIEW }),
  wrap(async (req, res) => {
    ok(res, await remoteSessions.consentDecision(req.service, req.params.ref, req.body, 'view', { ip: req.ip }));
  }));

router.post(`${R}/:ref/control-request`,
  requireService({ scope: credentials.SCOPES.REMOTE_CONTROL_REQUEST }),
  wrap(async (req, res) => {
    ok(res, await remoteSessions.requestControl(req.service, req.params.ref, req.body, { ip: req.ip }));
  }));

router.post(`${R}/:ref/consent/control`,
  requireService({ scope: credentials.SCOPES.REMOTE_CONTROL_REQUEST }),
  wrap(async (req, res) => {
    ok(res, await remoteSessions.consentDecision(req.service, req.params.ref, req.body, 'control', { ip: req.ip }));
  }));

router.post(`${R}/:ref/control-token`,
  requireService({ scope: credentials.SCOPES.REMOTE_CONTROL_ACTIVATE }),
  wrap(async (req, res) => {
    ok(res, await remoteSessions.viewerToken(req.service, req.params.ref, req.body, { ip: req.ip, mode: 'control' }));
  }));

router.post(`${R}/:ref/authorize-input`,
  requireService({ scope: credentials.SCOPES.REMOTE_CONTROL_ACTIVATE }),
  wrap(async (req, res) => {
    ok(res, await remoteSessions.authorizeInput(req.service, req.params.ref, req.body, { ip: req.ip }));
  }));

router.post(`${R}/:ref/withdraw-consent`,
  requireService({ scope: credentials.SCOPES.REMOTE_VIEW }),
  wrap(async (req, res) => {
    if (req.body?.assertion) {
      const out = await remoteSessions.consentDecision(req.service, req.params.ref, req.body, 'control', { ip: req.ip });
      return ok(res, out);
    }
    ok(res, await remoteSessions.withdrawConsent(req.service, req.params.ref, req.body, { ip: req.ip }));
  }));

router.post(`${R}/:ref/device-disconnected`,
  requireService({ scope: credentials.SCOPES.REMOTE_VIEW }),
  wrap(async (req, res) => {
    ok(res, await remoteSessions.deviceDisconnected(req.service, req.params.ref, req.body, { ip: req.ip }));
  }));

router.post(`${R}/:ref/end`,
  requireService({ scope: credentials.SCOPES.REMOTE_SESSION_END }),
  wrap(async (req, res) => {
    ok(res, await remoteSessions.endSession(req.service, req.params.ref, req.body, { ip: req.ip }));
  }));

router.post(`${R}/:ref/terminate`,
  requireService({ scope: credentials.SCOPES.REMOTE_SESSION_TERMINATE }),
  wrap(async (req, res) => {
    ok(res, await remoteSessions.terminateSession(req.service, req.params.ref, req.body, { ip: req.ip, emergency: true }));
  }));

router.get(`${R}/:ref/audit`,
  requireService({ scope: credentials.SCOPES.REMOTE_AUDIT_READ }),
  wrap(async (req, res) => {
    ok(res, await remoteSessions.auditHistory(req.service, req.params.ref, req.query?.sourceUserId || ''));
  }));

module.exports = router;

