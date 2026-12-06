// ─────────────────────────────────────────────────────────────
// src/services/meetingTime.js  —  time zones and repeating meetings
// ─────────────────────────────────────────────────────────────
// A meeting is stored as one moment (UTC) plus the zone it was planned
// in. Repeating meetings keep one link: after each occurrence the start
// moves to the next one, worked out on the wall clock of that zone (so
// "every Monday 10:00" stays 10:00 across daylight-saving changes).
//   zoneOk(tz)                  is it a real IANA zone?
//   when(date, tz, long)        "Monday, 22 October, 3:00 pm (IST)"
//   recurrenceFrom(input, start, tz)   checked {freq, until} or null
//   nextOccurrence(rec, start, tz)     the next start after `start`, or null
//   describe(rec, start, tz)    "Repeats every week on Monday until 30 Nov 2026"
//   rrule(rec, tz)              the RRULE line for the calendar file
// ─────────────────────────────────────────────────────────────

const DEFAULT_TZ = 'Asia/Kolkata';
const FREQS = ['daily', 'weekdays', 'weekly', 'monthly', 'quarterly', 'half_yearly', 'yearly'];
const MONTHS_APART = { monthly: 1, quarterly: 3, half_yearly: 6, yearly: 12 };
const workingDays = require('./workingDays');
workingDays.ready();

function zoneOk(tz) {
  if (!tz || typeof tz !== 'string' || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
const zone = (tz) => (zoneOk(tz) ? tz : DEFAULT_TZ);

// wall-clock parts of a moment in a zone
function partsIn(tz, date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: zone(tz), hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute, s: +p.second, wd: p.weekday };
}
// wall clock in a zone → the moment
function zonedToUtc(tz, y, m, d, h, min) {
  const want = Date.UTC(y, m - 1, d, h, min);
  let t = want;
  for (let i = 0; i < 2; i++) {
    const p = partsIn(tz, new Date(t));
    t += want - Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s);
  }
  return new Date(t);
}
const ymd = (p) => `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;

function when(date, tz, long = true) {
  if (!date) return 'now';
  return new Date(date).toLocaleString('en-IN', {
    timeZone: zone(tz), ...(long ? { weekday: 'long', day: 'numeric', month: 'long' } : { day: 'numeric', month: 'short' }), hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  });
}

function recurrenceFrom(input, start, tz) {
  if (!input || !input.freq) return null;
  if (!FREQS.includes(input.freq)) { const e = new Error('Choose how often the meeting repeats'); e.statusCode = 400; throw e; }
  let until = null;
  if (input.until) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(input.until))) { const e = new Error('Choose a valid “repeat until” date'); e.statusCode = 400; throw e; }
    until = String(input.until);
    if (start && until < ymd(partsIn(tz, new Date(start)))) { const e = new Error('“Repeat until” must be after the first meeting'); e.statusCode = 400; throw e; }
  }
  const years = input.freq === 'yearly' ? 5 : 2;
  if (until && start && new Date(`${until}T00:00:00Z`) - new Date(start) > years * 366 * 86400000) { const e = new Error(`A meeting can repeat for up to ${years === 5 ? 'five' : 'two'} years`); e.statusCode = 400; throw e; }
  // by month: keeps the day and month it started on (31st → 28 Feb → 31 Mar), so a date
  // moved off a holiday doesn't move the rest. shift: a day off → the next working day.
  if (MONTHS_APART[input.freq] && start) {
    const p = partsIn(tz, new Date(start));
    return { freq: input.freq, ...(until ? { until } : {}), day: p.d, anchor: `${p.y}-${String(p.m).padStart(2, '0')}`, ...(input.workdays ? { shift: true } : {}) };
  }
  return { freq: input.freq, ...(until ? { until } : {}) };
}

function nextOccurrence(rec, start, tz) {
  if (!rec || !FREQS.includes(rec.freq) || !start) return null;
  const p = partsIn(tz, new Date(start));
  if (rec.anchor) {
    const [ay, am] = rec.anchor.split('-').map(Number);
    const after = ymd(p);
    for (let i = 0; i < 600; i += 1) {
      const at = new Date(Date.UTC(ay, am - 1 + i * MONTHS_APART[rec.freq], 1));
      const last = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate();
      const plain = `${at.toISOString().slice(0, 8)}${String(Math.min(rec.day, last)).padStart(2, '0')}`;
      if (rec.until && plain > rec.until) return null;
      const on = rec.shift && i > 0 ? workingDays.nextWorking(plain) : plain;
      if (on <= after) continue;
      const [oy, om, od] = on.split('-').map(Number);
      return zonedToUtc(tz, oy, om, od, p.h, p.min);
    }
    return null;
  }
  let { y, m, d } = p;
  const step = () => {
    if (rec.freq === 'monthly') {
      m += 1; if (m > 12) { m = 1; y += 1; }
      const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
      return Math.min(rec.day || p.d, last);   // 31st → the month's last day
    }
    const t = new Date(Date.UTC(y, m - 1, d + (rec.freq === 'weekly' ? 7 : 1)));
    y = t.getUTCFullYear(); m = t.getUTCMonth() + 1;
    return t.getUTCDate();
  };
  for (let i = 0; i < 400; i++) {
    d = step();
    const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (rec.freq === 'weekdays' && (wd === 0 || wd === 6)) continue;
    const date = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (rec.until && date > rec.until) return null;
    return zonedToUtc(tz, y, m, d, p.h, p.min);
  }
  return null;
}

// every start from `start` (inclusive) before `to`
function occurrences(rec, start, tz, to, max = 100) {
  const out = [];
  let t = start ? new Date(start) : null;
  while (t && t < to && out.length < max) { out.push(t); t = rec ? nextOccurrence(rec, t, tz) : null; }
  return out;
}

function describe(rec, start, tz) {
  if (!rec) return '';
  const p = start ? partsIn(tz, new Date(start)) : null;
  const day = p ? new Date(Date.UTC(p.y, p.m - 1, p.d)).toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'UTC' }) : '';
  const base = { daily: 'every day', weekdays: 'every weekday (Mon–Fri)', weekly: `every week${day ? ` on ${day}` : ''}`, monthly: `every month${p ? ` on day ${rec.day || p.d}` : ''}`, quarterly: `every 3 months${p ? ` on day ${rec.day || p.d}` : ''}`, half_yearly: `every 6 months${p ? ` on day ${rec.day || p.d}` : ''}`, yearly: 'every year' }[rec.freq];
  const until = rec.until ? ` until ${new Date(`${rec.until}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}` : '';
  return `Repeats ${base}${until}${rec.shift ? ' (a day off moves to the next working day)' : ''}`;
}

function rrule(rec, tz) {
  if (!rec) return null;
  const f = { daily: 'FREQ=DAILY', weekdays: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', weekly: 'FREQ=WEEKLY', monthly: 'FREQ=MONTHLY', quarterly: 'FREQ=MONTHLY;INTERVAL=3', half_yearly: 'FREQ=MONTHLY;INTERVAL=6', yearly: 'FREQ=YEARLY' }[rec.freq];
  if (!f) return null;
  if (!rec.until) return `RRULE:${f}`;
  const [y, m, d] = rec.until.split('-').map(Number);
  const end = zonedToUtc(tz, y, m, d, 23, 59);
  return `RRULE:${f};UNTIL=${end.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')}`;
}

module.exports = { DEFAULT_TZ, FREQS, zoneOk, zone, partsIn, zonedToUtc, when, recurrenceFrom, nextOccurrence, occurrences, describe, rrule };
