// ─────────────────────────────────────────────────────────────
// src/routes/remoteRoutes.js  —  /api/remote (Phase 5.6, native Connect)
// ─────────────────────────────────────────────────────────────
// The native Connect path for an employee who is signed in to Connect:
// consent decisions, withdrawal, disconnect reports and the input
// authorization check. Every route needs a signed-in principal with an
// active workspace context, and the service re-checks that the caller is
// the session employee (consent/withdraw/disconnect) or requester (input)
// from the session row — never from client-supplied identity fields.
//
// HRMS flow does not use these routes: HRMS forwards a signed employee
// assertion to /api/service/v1/remote/... instead. Both paths land in the
// same remoteSessionService state machine.
// ─────────────────────────────────────────────────────────────

const express = require('express');
const { authenticate } = require('../middleware/auth');
const { requireWorkspace } = require('../middleware/workspace');
const remote = require('../services/remoteSessionService');

const router = express.Router();
const wrap = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (e) { next(e); } };
const ok = (res, data) => res.json({ success: true, data });

router.use(authenticate);
router.use(requireWorkspace);

router.get('/sessions/:ref', wrap(async (req, res) => {
  const session = await remote.sessionForPrincipal(
    req.user.principalId, req.user.workspaceId, req.params.ref);
  if (!session) return res.status(404).json({ success: false, code: 'REMOTE_SESSION_NOT_FOUND', message: 'Remote session not found.' });
  if (session.requesterPrincipalId !== req.user.principalId
    && session.employeePrincipalId !== req.user.principalId) {
    return res.status(403).json({ success: false, code: 'REMOTE_NOT_A_PARTY', message: 'That user is not a party to this remote session.' });
  }
  ok(res, session);
}));

router.post('/sessions/:ref/consent-decision', wrap(async (req, res) => {
  ok(res, await remote.consentDecisionForPrincipal(
    req.user.principalId, req.user.workspaceId, req.params.ref, req.body, { ip: req.ip }));
}));

router.post('/sessions/:ref/withdraw-consent', wrap(async (req, res) => {
  ok(res, await remote.withdrawForPrincipal(
    req.user.principalId, req.user.workspaceId, req.params.ref, { ip: req.ip }));
}));

router.post('/sessions/:ref/device-disconnected', wrap(async (req, res) => {
  ok(res, await remote.deviceDisconnectedForPrincipal(
    req.user.principalId, req.user.workspaceId, req.params.ref, { ip: req.ip }));
}));

router.post('/sessions/:ref/authorize-input', wrap(async (req, res) => {
  const out = await remote.authorizeInputForPrincipal(
    req.user.principalId, req.user.workspaceId, req.params.ref, { ip: req.ip, via: 'rest' });
  if (!out.session) return res.status(404).json({ success: false, code: 'REMOTE_SESSION_NOT_FOUND', message: 'Remote session not found.' });
  if (!out.allowed) return res.status(403).json({ success: false, code: 'CONTROL_NOT_AUTHORIZED', message: 'Remote control is not authorized for this session.' });
  ok(res, out);
}));

module.exports = router;
