// ─────────────────────────────────────────────────────────────
// src/meet/identity.js  —  one person, several devices in a meeting
// ─────────────────────────────────────────────────────────────
// A signed-in person can be in a meeting on a laptop and a phone at the same
// time (like Teams). Their LiveKit identity is "<user id>~<device>":
//   uidOf(identity)  the person (guests "guest:<id>" stay as they are)
//   deviceId()       this browser / app's own id, kept per tab (sessionStorage), sent
//                    when joining — a rejoin from here replaces the old
//                    connection, another device joins next to it
// ─────────────────────────────────────────────────────────────

const KEY = 'allatone.deviceId';
let mem = null;

export const uidOf = (identity) => String(identity || '').split('~')[0];

export function deviceId() {
  if (mem) return mem;
  try { mem = sessionStorage.getItem(KEY); } catch { /* private window */ }
  if (!mem) {
    mem = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');
    try { sessionStorage.setItem(KEY, mem); } catch { /* */ }
  }
  return mem;
}
