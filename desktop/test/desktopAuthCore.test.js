const assert = require('assert');
const core = require('../src/desktopAuthCore');

// state/PKCE
const s = core.generateState();
assert.strictEqual(s.length, 43);
const v = core.generateVerifier();
assert.ok(v.length >= 43);
const c = core.codeChallenge(v);
assert.strictEqual(c.length, 43);
assert.ok(core.constantTimeEqual('abc', 'abc'));
assert.ok(!core.constantTimeEqual('abc', 'abd'));

// callback parsing
const ok = core.parseCallbackUrl('allatone-connect://auth/callback?code=CODE123&state=' + encodeURIComponent(s));
assert.ok(ok.ok && ok.kind === 'success' && ok.code === 'CODE123');
const dup = core.parseCallbackUrl('allatone-connect://auth/callback?code=a&code=b&state=' + s);
assert.ok(!dup.ok && dup.reason === 'duplicate_parameter');
const unknown = core.parseCallbackUrl('allatone-connect://auth/callback?code=a&state=' + s + '&foo=bar');
assert.ok(!unknown.ok && unknown.reason === 'unknown_parameter');
const badScheme = core.parseCallbackUrl('https://example.com/auth/callback?code=a&state=' + s);
assert.ok(!badScheme.ok);
const errCb = core.parseCallbackUrl('allatone-connect://auth/callback?error=access_denied&state=' + s);
assert.ok(errCb.ok && errCb.kind === 'error');

// pending validation
const rec = { attemptId: 'a', source: 'HRMS', state: s, codeVerifier: v, redirectUri: 'allatone-connect://auth/callback', expiresAt: new Date(Date.now() + 10000).toISOString() };
assert.ok(core.validatePendingRecord(rec).ok);
const expired = { ...rec, expiresAt: new Date(Date.now() - 1000).toISOString() };
assert.ok(!core.validatePendingRecord(expired).ok);

// fragment URL
const url = core.buildFragmentUrl('HRMS', 'att', s, { hrms: 'https://hrms.sellspark.in' });
assert.ok(url.includes('#desktop_auth=att'));

console.log('desktopAuthCore tests: PASS');
