const assert = require('assert');
const { isMeetingActive } = require('../src/updateGuard');

assert.strictEqual(isMeetingActive(null, () => false), false, 'no calls and no meeting window');
assert.strictEqual(isMeetingActive({ inSession: false }, () => false), false, 'idle calls');
assert.strictEqual(isMeetingActive({ inSession: true }, () => false), true, 'active call');
assert.strictEqual(isMeetingActive({ inSession: false }, () => true), true, 'meeting window open');
assert.strictEqual(isMeetingActive(undefined, undefined), false, 'missing providers');
console.log('updateGuard: all assertions passed');
