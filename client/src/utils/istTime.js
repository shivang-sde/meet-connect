// ─────────────────────────────────────────────────────────────
// src/utils/istTime.js  —  every date and time on screen is India time (IST)
// ─────────────────────────────────────────────────────────────
// Sellspark runs on India time (the server and its database are IST). A
// browser formats dates in its own computer's time zone, so someone abroad
// (or with a PC set to another zone) saw other times. Imported first in
// main.jsx: toLocaleString / toLocaleDateString / toLocaleTimeString and
// Intl.DateTimeFormat default to Asia/Kolkata when no timeZone is given.
// A timeZone passed on purpose (e.g. 'UTC' for date-only values) is kept.
// ─────────────────────────────────────────────────────────────

export const IST = 'Asia/Kolkata';

const withIst = (options) => (options && options.timeZone ? options : { ...(options || {}), timeZone: IST });

if (typeof Intl !== 'undefined' && !Intl.DateTimeFormat.allatoneIst) {
  const Native = Intl.DateTimeFormat;
  const Ist = function DateTimeFormat(locales, options) {
    return new Native(locales, withIst(options));
  };
  Ist.prototype = Native.prototype;
  Ist.supportedLocalesOf = Native.supportedLocalesOf.bind(Native);
  Ist.allatoneIst = true;
  Intl.DateTimeFormat = Ist;

  for (const name of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
    const original = Date.prototype[name];
    // eslint-disable-next-line no-extend-native
    Date.prototype[name] = function toLocaleIst(locales, options) { return original.call(this, locales, withIst(options)); };
  }
}
