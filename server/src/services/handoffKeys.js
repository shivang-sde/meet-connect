// Trusted HRMS handoff signing keys for Connect-side validation.
// Keys are configured independently of token contents (never from the token).

const fs = require('fs');

let override = null;

function readPem(envValue, pathValue) {
  if (envValue) return String(envValue).replace(/\\n/g, '\n');
  if (pathValue) return fs.readFileSync(String(pathValue), 'utf8');
  return null;
}

function loadFromEnv() {
  const map = new Map();
  if (process.env.HRMS_HANDOFF_TRUSTED_KEYS) {
    try {
      const obj = JSON.parse(process.env.HRMS_HANDOFF_TRUSTED_KEYS);
      for (const [k, v] of Object.entries(obj || {})) {
        map.set(String(k), String(v).replace(/\\n/g, '\n'));
      }
    } catch { /* ignore */ }
  }
  const curKid = process.env.HRMS_HANDOFF_KID || process.env.HRMS_HANDOFF_CURRENT_KID;
  const curKey = readPem(
    process.env.HRMS_HANDOFF_PUBLIC_KEY || process.env.HRMS_HANDOFF_CURRENT_PUBLIC_KEY,
    process.env.HRMS_HANDOFF_PUBLIC_KEY_PATH || process.env.HRMS_HANDOFF_CURRENT_PUBLIC_KEY_PATH
  );
  if (curKid && curKey) map.set(String(curKid), curKey);

  const prevKid = process.env.HRMS_HANDOFF_PREVIOUS_KID;
  const prevKey = readPem(process.env.HRMS_HANDOFF_PREVIOUS_PUBLIC_KEY, process.env.HRMS_HANDOFF_PREVIOUS_PUBLIC_KEY_PATH);
  if (prevKid && prevKey) map.set(String(prevKid), prevKey);

  return map;
}

function getKeys() {
  if (override && override.size) return override;
  return loadFromEnv();
}

function setKeys(keys) {
  if (keys instanceof Map) override = new Map(keys);
  else if (keys && typeof keys === 'object') override = new Map(Object.entries(keys));
  else override = new Map();
}

function reset() { override = null; }

module.exports = { getKeys, setKeys, reset, loadFromEnv };
