const { AppError } = require('../middleware/errorHandler');
const svc = require('../services/desktopAuthService');
const { setTokenCookies } = require('../utils/token');

function send(res, data) { res.json({ success: true, data }); }
function fail(next, e) { next(e); }

exports.start = async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await svc.start({
      source: body.source,
      redirectUri: body.redirectUri,
      codeChallenge: body.codeChallenge,
      codeChallengeMethod: body.codeChallengeMethod,
      state: body.state,
    });
    send(res, result);
  } catch (e) { fail(next, e); }
};

exports.verifyAttempt = async (req, res, next) => {
  try {
    const body = req.body || {};
    const serviceSource = req.service ? req.service.sourceSystem : null;
    const result = await svc.verifyAttempt(
      { attemptId: body.attemptId, state: body.state, source: body.source },
      serviceSource,
    );
    send(res, result);
  } catch (e) { fail(next, e); }
};

exports.complete = async (req, res, next) => {
  try {
    const body = req.body || {};
    const serviceSource = req.service ? req.service.sourceSystem : null;
    const result = await svc.complete(
      { attemptId: body.attemptId, state: body.state, userCode: body.userCode, handoffToken: body.handoffToken },
      serviceSource,
      req,
    );
    send(res, result);
  } catch (e) { fail(next, e); }
};

exports.exchange = async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await svc.exchange({
      attemptId: body.attemptId,
      code: body.code,
      codeVerifier: body.codeVerifier,
      state: body.state,
      redirectUri: body.redirectUri,
    });
    if (result.accessToken && result.refreshToken) {
      setTokenCookies(res, result.accessToken, result.refreshToken);
    }
    const { accessToken, refreshToken, ...rest } = result;
    send(res, rest);
  } catch (e) { fail(next, e); }
};

exports.recover = async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await svc.recover({
      attemptId: body.attemptId,
      code: body.code,
      codeVerifier: body.codeVerifier,
      state: body.state,
      redirectUri: body.redirectUri,
    });
    if (result.accessToken && result.refreshToken) {
      setTokenCookies(res, result.accessToken, result.refreshToken);
    }
    const { accessToken, refreshToken, ...rest } = result;
    send(res, rest);
  } catch (e) { fail(next, e); }
};

exports.cancel = async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await svc.cancel({ attemptId: body.attemptId, state: body.state });
    send(res, result);
  } catch (e) { fail(next, e); }
};

exports.status = async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await svc.status({ attemptId: body.attemptId, state: body.state });
    send(res, result);
  } catch (e) { fail(next, e); }
};