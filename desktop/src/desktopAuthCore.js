// Pure helpers for desktop authentication. No Electron or network dependencies.
const crypto = require('crypto');

function base64Url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function generateState() {
  return base64Url(crypto.randomBytes(32));
}

function generateVerifier() {
  return base64Url(crypto.randomBytes(64));
}

function codeChallenge(verifier) {
  return base64Url(crypto.createHash('sha256').update(String(verifier)).digest());
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

const ALLOWED_CALLBACK_KEYS = new Set(['code', 'state', 'error', 'error_description']);

function parseCallbackUrl(raw) {
  const result = { ok: false, kind: null, code: null, state: null, error: null, errorDescription: null, reason: null };
  let u;
  try { u = new URL(raw); } catch (e) { result.reason = 'malformed_url'; return result; }
  if (u.protocol !== 'allatone-connect:') { result.reason = 'bad_scheme'; return result; }
  if (u.hostname !== 'auth') { result.reason = 'bad_host'; return result; } // note: URL host for scheme://auth/callback is 'auth'
  // Actually expected allatone-connect://auth/callback => hostname 'auth', pathname '/callback'
  if (u.pathname !== '/callback') { result.reason = 'bad_path'; return result; }
  // parse raw query manually to detect duplicates
  const params = new Map();
  const duplicate = new Set();
  const unknown = new Set();
  const rawQuery = u.search.startsWith('?') ? u.search.slice(1) : u.search;
  if (rawQuery) {
    for (const part of rawQuery.split('&')) {
      if (part === '') continue;
      const idx = part.indexOf('=');
      const key = idx >= 0 ? decodeURIComponent(part.slice(0, idx)) : decodeURIComponent(part);
      const value = idx >= 0 ? decodeURIComponent(part.slice(idx + 1)) : '';
      if (!ALLOWED_CALLBACK_KEYS.has(key)) unknown.add(key);
      if (params.has(key)) duplicate.add(key);
      params.set(key, value);
    }
  }
  if (duplicate.size) { result.reason = 'duplicate_parameter'; return result; }
  if (unknown.size) { result.reason = 'unknown_parameter'; return result; }
  const code = params.get('code');
  const state = params.get('state');
  const error = params.get('error');
  const desc = params.get('error_description');
  if (error) {
    if (code) { result.reason = 'error_with_code'; return result; }
    result.kind = 'error';
    result.error = error;
    result.errorDescription = desc || null;
    result.state = state || null;
    result.ok = true;
    return result;
  }
  if (!code || !state) { result.reason = 'missing_code_or_state'; return result; }
  result.kind = 'success';
  result.code = code;
  result.state = state;
  result.ok = true;
  return result;
}

function validatePendingRecord(record, nowMs = Date.now()) {
  if (!record || typeof record !== 'object') return { ok: false, reason: 'not_object' };
  const required = ['attemptId', 'source', 'state', 'codeVerifier', 'redirectUri', 'expiresAt'];
  for (const k of required) if (record[k] == null || record[k] === '') return { ok: false, reason: `missing_${k}` };
  if (record.source !== 'HRMS' && record.source !== 'CRM') return { ok: false, reason: 'bad_source' };
  if (record.redirectUri !== 'allatone-connect://auth/callback') return { ok: false, reason: 'bad_redirect' };
  if (typeof record.state !== 'string' || record.state.length < 32) return { ok: false, reason: 'bad_state' };
  if (typeof record.codeVerifier !== 'string' || record.codeVerifier.length < 43) return { ok: false, reason: 'bad_verifier' };
  const expires = Date.parse(record.expiresAt);
  if (Number.isNaN(expires) || expires <= nowMs) return { ok: false, reason: 'expired' };
  return { ok: true };
}

function buildFragmentUrl(source, attemptId, state, urls) {
  const base = source === 'HRMS' ? (urls && urls.hrms) : (urls && urls.crm);
  const hash = `#desktop_auth=${encodeURIComponent(attemptId)}&desktop_state=${encodeURIComponent(state)}`;
  if (source === 'HRMS') return `${base || 'https://hrms.sellspark.in'}/login${hash}`;
  return `${base || 'https://sparkcrm.sellspark.in'}/sign-in${hash}`;
}

module.exports = {
  base64Url,
  generateState,
  generateVerifier,
  codeChallenge,
  constantTimeEqual,
  parseCallbackUrl,
  validatePendingRecord,
  buildFragmentUrl,
};
