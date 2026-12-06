// ─────────────────────────────────────────────────────────────
// src/services/fsTime.js  —  Times in the Files (fs_*) tables
// ─────────────────────────────────────────────────────────────
// The database server's clock is IST, so NOW() / DEFAULT CURRENT_TIMESTAMP
// store IST wall-clock times — and the old Files app also wrote IST. The
// HRMS pool reads every DATETIME as UTC, so fs_* times come back 5½ hours
// late. These helpers keep Files consistent with what is stored:
//   toDb(date)   a moment → IST wall-clock text for an INSERT / UPDATE
//   fromDb(d)    a DATETIME the pool read → the real moment
// FS_DB_OFFSET_MINUTES (default 330 = IST) if the database runs elsewhere.
// ─────────────────────────────────────────────────────────────

const OFF = (Number(process.env.FS_DB_OFFSET_MINUTES ?? 330) || 0) * 60000;

function toDb(date) {
  if (!date) return null;
  const d = new Date(new Date(date).getTime() + OFF);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

function fromDb(value) {
  if (!value) return null;
  return new Date(new Date(value).getTime() - OFF);
}

module.exports = { toDb, fromDb };
