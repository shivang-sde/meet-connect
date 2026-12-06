// ─────────────────────────────────────────────────────────────
// src/services/workingDays.js  —  the company's working days and holidays (from HRMS)
// ─────────────────────────────────────────────────────────────
// Repeating meetings can skip days off. HRMS keeps the week (Settings) and the holiday
// list; Connect fetches them every 5 minutes (hrms.calendar) and keeps the last answer
// if HRMS can't be reached.
//   ready() → load if old · isWorking('YYYY-MM-DD') · nextWorking('YYYY-MM-DD')
// ─────────────────────────────────────────────────────────────

const hrms = require('./hrms');

const REFRESH_MS = 5 * 60000;
let week = new Set([1, 2, 3, 4, 5]);   // 0 = Sunday
let holidays = new Set();
let loadedAt = 0;
let loading = null;

async function load() {
  const c = await hrms.calendar();
  if (Array.isArray(c?.week) && c.week.length) week = new Set(c.week.map(Number));
  if (Array.isArray(c?.holidays)) holidays = new Set(c.holidays.map(String));
  loadedAt = Date.now();
}
function ready() {
  if (Date.now() - loadedAt < REFRESH_MS) return Promise.resolve();
  if (!loading) loading = load().catch((e) => { loadedAt = Date.now() - REFRESH_MS + 60000; console.warn('working days:', e.message); }).finally(() => { loading = null; });
  return loading;
}

const isWorking = (ymd) => week.has(new Date(`${ymd}T00:00:00Z`).getUTCDay()) && !holidays.has(ymd);
function nextWorking(ymd) {
  let t = new Date(`${ymd}T00:00:00Z`);
  for (let i = 0; i < 31; i += 1) {
    const s = t.toISOString().slice(0, 10);
    if (isWorking(s)) return s;
    t = new Date(t.getTime() + 86400000);
  }
  return ymd;
}

module.exports = { ready, isWorking, nextWorking };
