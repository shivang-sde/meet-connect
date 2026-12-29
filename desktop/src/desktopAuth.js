const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const core = require('./desktopAuthCore');

function createDesktopAuth(ctx) {
  const {
    app, safeStorage, session, shell, log = () => {},
    APP_URL, HRMS_URL, CRM_URL,
    getUserWindow = () => null,
    notifyRenderer = () => {},
  } = ctx;

  const partition = 'persist:allatone';
  const ses = session.fromPartition(partition);
  const pendingFile = path.join(app.getPath('userData'), 'desktop-auth-pending.bin');

  let pending = null;
  let handlingCallback = false;

  function available() {
    try { return !!safeStorage && safeStorage.isEncryptionAvailable(); } catch { return false; }
  }

  function savePending() {
    if (!pending) return;
    if (!available()) throw new Error('safeStorage unavailable');
    const buf = safeStorage.encryptString(JSON.stringify(pending));
    fs.writeFileSync(pendingFile, buf);
  }

  function loadPending() {
    try {
      if (!fs.existsSync(pendingFile)) return null;
      if (!available()) return null;
      const buf = fs.readFileSync(pendingFile);
      const text = safeStorage.decryptString(buf);
      const obj = JSON.parse(text);
      const v = core.validatePendingRecord(obj, Date.now());
      if (!v.ok) { clearPending(); return null; }
      return obj;
    } catch (e) {
      log('desktop-auth load pending failed', e.message);
      return null;
    }
  }

  function clearPending() {
    pending = null;
    try { if (fs.existsSync(pendingFile)) fs.unlinkSync(pendingFile); } catch { /* */ }
  }

  async function apiFetch(pathname, body) {
    const url = new URL(pathname, APP_URL).href;
    const res = await ses.fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, ok: res.ok, json };
  }

  function sourceBaseUrl(source) {
    return source === 'HRMS' ? HRMS_URL : CRM_URL;
  }

  async function cancelOldIfNeeded() {
    if (!pending) return true;
    try {
      const r = await apiFetch('/api/connect/desktop/cancel', { attemptId: pending.attemptId, state: pending.state });
      if (r.ok || (r.json && /cancel|expired|failed/i.test(JSON.stringify(r.json)))) {
        clearPending();
        return true;
      }
      // ambiguous/unconfirmed
      return false;
    } catch (e) {
      log('desktop-auth cancel old failed', e.message);
      return false;
    }
  }

  async function start(source) {
    if (source !== 'HRMS' && source !== 'CRM') return { ok: false, error: 'bad_source' };
    if (!available()) return { ok: false, error: 'safeStorage_unavailable' };

    if (pending) {
      const cancelled = await cancelOldIfNeeded();
      if (!cancelled) {
        return { ok: false, error: 'previous_attempt_unresolved' };
      }
    }

    const state = core.generateState();
    const codeVerifier = core.generateVerifier();
    const codeChallenge = core.codeChallenge(codeVerifier);
    let startRes;
    try {
      startRes = await apiFetch('/api/connect/desktop/start', {
        source,
        redirectUri: 'allatone-connect://auth/callback',
        codeChallenge,
        codeChallengeMethod: 'S256',
        state,
      });
    } catch (e) {
      return { ok: false, error: 'network_error' };
    }
    if (!startRes.ok || !startRes.json || !startRes.json.success || !startRes.json.data) {
      return { ok: false, error: (startRes.json && startRes.json.message) || 'start_failed' };
    }
    const data = startRes.json.data;
    const attemptId = data.attemptId;
    const userCode = data.userCode;
    const expiresInSeconds = data.expiresInSeconds || 600;
    const record = {
      attemptId,
      source,
      state,
      codeVerifier,
      userCode,
      redirectUri: 'allatone-connect://auth/callback',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
    };
    pending = record;
    try { savePending(); } catch (e) {
      clearPending();
      return { ok: false, error: 'safeStorage_unavailable' };
    }

    const url = core.buildFragmentUrl(source, attemptId, state, { hrms: HRMS_URL, crm: CRM_URL });
    try { shell.openExternal(url); } catch (e) { log('open external failed', e.message); }

    return { ok: true, userCode, expiresInSeconds, attemptId };
  }

  async function cancelCurrent() {
    if (!pending) return { ok: true };
    try {
      await apiFetch('/api/connect/desktop/cancel', { attemptId: pending.attemptId, state: pending.state });
    } catch { /* best effort */ }
    clearPending();
    return { ok: true };
  }

  async function exchangeAndVerify(record, code) {
    // returns { ok, error, user, workspaceId }
    const exchangeRes = await apiFetch('/api/connect/desktop/exchange', {
      attemptId: record.attemptId,
      code,
      codeVerifier: record.codeVerifier,
      state: record.state,
      redirectUri: record.redirectUri,
    });
    if (!exchangeRes.ok || !exchangeRes.json || !exchangeRes.json.success || !exchangeRes.json.data) {
      const err = exchangeRes.json && (exchangeRes.json.error || exchangeRes.json.code || exchangeRes.json.message);
      return { ok: false, error: err || 'exchange_failed', status: exchangeRes.status, data: exchangeRes.json };
    }
    const data = exchangeRes.json.data;
    // verify cookies
    try {
      const cookies = await ses.cookies.get({ url: APP_URL });
      const names = cookies.map((c) => c.name);
      // generic check: at least one cookie present
      if (!cookies || cookies.length === 0) {
        return { ok: false, error: 'missing_cookies' };
      }
    } catch (e) {
      return { ok: false, error: 'cookie_check_failed' };
    }
    // verify identity
    try {
      const meRes = await ses.fetch(new URL('/api/auth/me', APP_URL).href, { credentials: 'include' });
      if (!meRes.ok) return { ok: false, error: 'me_failed' };
      const meJson = await meRes.json();
      const me = meJson && meJson.data ? meJson.data : meJson;
      if (data.user && me && me.id && String(me.id) !== String(data.user.id || data.user)) {
        return { ok: false, error: 'identity_mismatch' };
      }
      if (data.workspaceId && me && me.workspaceId && String(me.workspaceId) !== String(data.workspaceId)) {
        return { ok: false, error: 'workspace_mismatch' };
      }
    } catch (e) {
      return { ok: false, error: 'me_failed' };
    }
    return { ok: true, data };
  }

  async function handleCallback(rawUrl) {
    if (handlingCallback) return { ok: false, error: 'callback_in_progress' };
    handlingCallback = true;
    try {
      const rec = pending || loadPending();
      if (!rec) {
        notifyRenderer({ type: 'desktop-auth-error', message: 'No pending sign-in.' });
        return { ok: false, error: 'no_pending_attempt' };
      }
      const v = core.validatePendingRecord(rec, Date.now());
      if (!v.ok) { clearPending(); notifyRenderer({ type: 'desktop-auth-error', message: 'Sign-in expired. Try again.' }); return { ok: false, error: 'invalid_pending' }; }
      pending = rec;

      const parsed = core.parseCallbackUrl(rawUrl);
      if (!parsed.ok) {
        // malformed; keep pending
        notifyRenderer({ type: 'desktop-auth-error', message: 'Malformed sign-in callback.' });
        return { ok: false, error: parsed.reason || 'malformed_callback' };
      }

      if (parsed.kind === 'error') {
        // state match if present
        if (parsed.state && !core.constantTimeEqual(parsed.state, pending.state)) {
          notifyRenderer({ type: 'desktop-auth-error', message: 'Sign-in failed.' });
          return { ok: false, error: 'state_mismatch' };
        }
        try { await apiFetch('/api/connect/desktop/cancel', { attemptId: pending.attemptId, state: pending.state }); } catch { /* */ }
        clearPending();
        notifyRenderer({ type: 'desktop-auth-error', message: parsed.errorDescription || 'Sign-in cancelled.' });
        return { ok: false, error: parsed.error };
      }

      if (!core.constantTimeEqual(parsed.state, pending.state)) {
        notifyRenderer({ type: 'desktop-auth-error', message: 'Sign-in failed.' });
        return { ok: false, error: 'state_mismatch' };
      }

      // exchange
      let result = await exchangeAndVerify(pending, parsed.code);
      if (result.ok) {
        clearPending();
        const win = getUserWindow();
        if (win && !win.isDestroyed()) {
          try { win.loadURL(`${APP_URL}/chatapp`); win.show(); win.focus(); } catch { /* */ }
        }
        notifyRenderer({ type: 'desktop-auth-success' });
        return { ok: true };
      }

      // recovery for ambiguous/terminal
      const err = result.error;
      const terminal = ['replayed_code','attempt_consumed','code_revoked','attempt_cancelled','attempt_expired','attempt_failed','state_mismatch','redirect_mismatch','source_mismatch','pkce_failed_terminal','identity_mismatch','malformed_callback','no_pending_attempt','user_cancelled'].includes(err);
      if (terminal) {
        clearPending();
        notifyRenderer({ type: 'desktop-auth-error', message: 'Sign-in did not complete. Try again.' });
        return { ok: false, error: err };
      }

      // retryable/ambiguous: check status
      try {
        const st = await apiFetch('/api/connect/desktop/status', { attemptId: pending.attemptId, state: pending.state });
        const status = st.json && st.json.data ? st.json.data.status : null;
        if (status === 'completed') {
          const rec = await apiFetch('/api/connect/desktop/recover', {
            attemptId: pending.attemptId,
            code: parsed.code,
            codeVerifier: pending.codeVerifier,
            state: pending.state,
            redirectUri: pending.redirectUri,
          });
          if (rec.ok && rec.json && rec.json.success) {
            // Verify cookies and identity only; recovery already rotated the session.
            let ok = true;
            try {
              const cookies = await ses.cookies.get({ url: APP_URL });
              if (!cookies || cookies.length === 0) ok = false;
            } catch { ok = false; }
            if (ok) {
              try {
                const meRes = await ses.fetch(new URL('/api/auth/me', APP_URL).href, { credentials: 'include' });
                if (!meRes.ok) ok = false;
              } catch { ok = false; }
            }
            if (ok) {
              clearPending();
              const win = getUserWindow();
              if (win && !win.isDestroyed()) win.loadURL(`${APP_URL}/chatapp`);
              notifyRenderer({ type: 'desktop-auth-success' });
              return { ok: true };
            }
            clearPending();
            notifyRenderer({ type: 'desktop-auth-error', message: 'Sign-in did not complete. Try again.' });
            return { ok: false, error: 'verification_failed' };
          }
          const recErr = rec.json && (rec.json.error || rec.json.code || rec.json.message);
          if (recErr === 'recovery_already_used' || recErr === 'recovery_expired') {
            clearPending();
            notifyRenderer({ type: 'desktop-auth-error', message: 'Sign-in did not complete. Try again.' });
            return { ok: false, error: recErr };
          }
          // ambiguous recovery failure: keep pending
          notifyRenderer({ type: 'desktop-auth-error', message: 'Sign-in may have completed; check your connection and try again.' });
          return { ok: false, error: 'ambiguous_recovery' };
        }
        if (status === 'code_issued') {
          const retry = await exchangeAndVerify(pending, parsed.code);
          if (retry.ok) {
            clearPending();
            const win = getUserWindow();
            if (win && !win.isDestroyed()) win.loadURL(`${APP_URL}/chatapp`);
            notifyRenderer({ type: 'desktop-auth-success' });
            return { ok: true };
          }
          clearPending();
          notifyRenderer({ type: 'desktop-auth-error', message: 'Sign-in did not complete. Try again.' });
          return { ok: false, error: retry.error };
        }
        // cancelled/expired/failed/not found
        clearPending();
        notifyRenderer({ type: 'desktop-auth-error', message: 'Sign-in did not complete. Try again.' });
        return { ok: false, error: status || 'not_completed' };
      } catch (e) {
        // ambiguous network: keep pending if completed? We don't know; keep pending
        notifyRenderer({ type: 'desktop-auth-error', message: 'Sign-in may have completed; check your connection and try again.' });
        return { ok: false, error: 'ambiguous_network' };
      }
    } finally {
      handlingCallback = false;
    }
  }

  function init() {
    // load pending on startup
    const rec = loadPending();
    if (rec) pending = rec;
  }

  return {
    available,
    init,
    start,
    cancelCurrent,
    handleCallback,
    getPending: () => pending,
  };
}

module.exports = { createDesktopAuth };
