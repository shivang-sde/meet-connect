// ─────────────────────────────────────────────────────────────
// src/services/attachmentStore.js  —  HRMS attachments in Oracle Cloud
// ─────────────────────────────────────────────────────────────
// Every attachment HRMS keeps (leave / ticket / policy / receipt files,
// photos, logos …) lives in one private bucket, ATTACHMENTS_BUCKET
// (default hrms-attachments), one folder per module.
//
// The modules keep working with the same file paths as before — a
// path under uploads/ maps 1:1 to an object:
//     uploads/leave-attachments/ab12.pdf  →  leave-attachments/ab12.pdf
//     uploads/ab12.pdf (old root files)   →  attachments/ab12.pdf
// Reads try the bucket first and fall back to the local file, so files
// not copied yet (scripts/migrateUploadsToBucket.js) keep working.
// New uploads go to the bucket only. ATTACHMENTS_STORAGE=local (or no
// Oracle set-up) keeps everything on disk, as before.
// ─────────────────────────────────────────────────────────────

const fs = require('fs');
const path = require('path');
const storage = require('./objectStorage');

const UPLOADS = path.resolve(__dirname, '../../uploads');
const BUCKET = process.env.ATTACHMENTS_BUCKET || 'hrms-attachments';

const enabled = () => storage.isConfigured() && (process.env.ATTACHMENTS_STORAGE || 'bucket') !== 'local';

// uploads/… path → object name (null if the path is outside uploads/)
function keyOf(absPath) {
  if (!absPath) return null;
  const rel = path.relative(UPLOADS, path.resolve(absPath)).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.includes('/') ? rel : `attachments/${rel}`;
}

// Create the bucket the first time it's needed
let bucketReady = null;
function ensureBucket() {
  if (!bucketReady) {
    bucketReady = storage.bucketInfo(BUCKET).catch(async (err) => {
      if (err.statusCode !== 404) throw err;
      await storage.createBucket(BUCKET);
    }).catch((err) => { bucketReady = null; throw err; });
  }
  return bucketReady;
}

async function putBuffer(key, buffer, contentType) {
  await ensureBucket();
  await storage.putObject(BUCKET, key, buffer, contentType);
}

// ── Write ───────────────────────────────────────────────────
// Instead of fs.promises.writeFile(absPath, buffer)
async function writeFile(absPath, buffer, contentType) {
  const key = keyOf(absPath);
  if (!enabled() || !key) {
    await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
    return fs.promises.writeFile(absPath, buffer);
  }
  return putBuffer(key, buffer, contentType);
}

// A file already on disk (e.g. written by multer) → bucket; the local copy is removed
async function adopt(absPath, contentType) {
  const key = keyOf(absPath);
  if (!enabled() || !key) return;
  const buf = await fs.promises.readFile(absPath);
  await putBuffer(key, buf, contentType);
  await fs.promises.unlink(absPath).catch(() => {});
}

// Wrap a multer storage engine (diskStorage): files land on disk, then move
// to the bucket. file.path stays the same, so the modules don't change.
function bucketStorage(engine) {
  return {
    _handleFile(req, file, cb) {
      engine._handleFile(req, file, (err, info) => {
        if (err) return cb(err);
        adopt(info.path, file.mimetype).then(() => cb(null, info)).catch((e) => {
          fs.unlink(info.path, () => {});
          cb(e);
        });
      });
    },
    _removeFile(req, file, cb) { remove(file.path).then(() => cb(null), () => cb(null)); },
  };
}

// ── Read ────────────────────────────────────────────────────
async function inBucket(absPath) {
  const key = keyOf(absPath);
  if (!enabled() || !key) return null;
  return storage.head(BUCKET, key).catch(() => null);
}

// Instead of fs.existsSync(absPath)
async function exists(absPath) {
  if (!absPath) return false;
  if (await inBucket(absPath)) return true;
  return fs.existsSync(absPath);
}

// Instead of fs.promises.readFile(absPath); throws { code: 'ENOENT' } when missing
async function readFile(absPath) {
  if (await inBucket(absPath)) {
    const r = await storage.download(BUCKET, keyOf(absPath));
    const chunks = [];
    for await (const c of r.stream) chunks.push(Buffer.from(c));
    return Buffer.concat(chunks);
  }
  return fs.promises.readFile(absPath);
}

// Instead of res.sendFile / res.download / createReadStream().pipe(res).
// opts: { download: bool, fileName, type }. Resolves false when the file is
// nowhere (the caller answers 404); Range requests work (video / big PDFs).
async function send(req, res, absPath, opts = {}) {
  const name = opts.fileName || path.basename(absPath || 'file');
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  const disposition = `${opts.download ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
  const info = await inBucket(absPath);
  if (!info) {
    if (!absPath || !fs.existsSync(absPath)) return false;
    if (opts.type) res.type(opts.type);
    if (opts.download) { res.download(path.resolve(absPath), name); return true; }
    res.setHeader('Content-Disposition', disposition);
    res.sendFile(path.resolve(absPath));
    return true;
  }
  const r = await storage.download(BUCKET, keyOf(absPath), req.headers.range);
  res.status(r.partial ? 206 : 200);
  if (opts.type) res.type(opts.type); else res.type(path.extname(name) || path.extname(absPath) || 'application/octet-stream');
  res.setHeader('Content-Disposition', disposition);
  res.setHeader('Accept-Ranges', 'bytes');
  if (r.contentLength != null) res.setHeader('Content-Length', r.contentLength);
  if (r.contentRange) res.setHeader('Content-Range', r.contentRange);
  r.stream.on('error', (e) => { console.warn('attachment stream:', e.message); res.destroy(e); });
  r.stream.pipe(res);
  return true;
}

// ── Delete (bucket and any local copy) ──────────────────────
async function remove(absPath) {
  if (!absPath) return;
  const key = keyOf(absPath);
  if (enabled() && key) await storage.remove(BUCKET, key).catch(() => {});
  await fs.promises.unlink(absPath).catch(() => {});
}

module.exports = { BUCKET, UPLOADS, enabled, keyOf, ensureBucket, writeFile, adopt, bucketStorage, exists, readFile, send, remove };
