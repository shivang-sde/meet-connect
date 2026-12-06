// ─────────────────────────────────────────────────────────────
// src/services/objectStorage.js  —  Oracle Cloud Object Storage
// ─────────────────────────────────────────────────────────────
// The Files app's storage. Buckets hold objects; "folders" are name
// prefixes ending in "/" (an empty "folder/" object keeps an empty
// folder visible).
//
// Credentials: the OCI config file + private key live in
// OCI_CONFIG_DIR (default secrets/oci, never committed or baked into
// the image). The config's key_file is read relative to that folder,
// so the server can be started from anywhere.
// OCI_NAMESPACE / OCI_COMPARTMENT_ID / OCI_REGION come from .env.
// ─────────────────────────────────────────────────────────────

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { v4: uuidv4 } = require('uuid');

let client = null;
let namespace = process.env.OCI_NAMESPACE || null;

function configDir() {
  return path.resolve(__dirname, '../..', process.env.OCI_CONFIG_DIR || 'secrets/oci');
}

// Is storage set up on this server? (the Files app says so instead of failing)
function isConfigured() {
  return fs.existsSync(path.join(configDir(), 'oci-config')) && !!process.env.OCI_COMPARTMENT_ID;
}

// [DEFAULT] profile of an OCI config file → { user, fingerprint, tenancy, region, key_file }
function readProfile() {
  const text = fs.readFileSync(path.join(configDir(), 'oci-config'), 'utf8');
  const out = {}; let inDefault = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) { inDefault = line === '[DEFAULT]'; continue; }
    const i = line.indexOf('=');
    if (inDefault && i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function getClient() {
  if (client) return client;
  const common = require('oci-common');
  const os = require('oci-objectstorage');
  const p = readProfile();
  const keyPath = path.resolve(configDir(), p.key_file || 'oci-private-key.pem');
  const provider = new common.SimpleAuthenticationDetailsProvider(
    p.tenancy, p.user, p.fingerprint, fs.readFileSync(keyPath, 'utf8'), p.pass_phrase || null,
    common.Region.fromRegionId(process.env.OCI_REGION || p.region)
  );
  client = new os.ObjectStorageClient({ authenticationDetailsProvider: provider });
  return client;
}

async function ns() {
  if (!namespace) namespace = (await getClient().getNamespace({})).value;
  return namespace;
}

// Turn the SDK's body (stream / web stream / buffer) into a Node stream
async function toStream(body) {
  if (!body) return Readable.from([]);
  if (typeof body.pipe === 'function') return body;
  if (Buffer.isBuffer(body) || typeof body === 'string') return Readable.from([Buffer.from(body)]);
  if (typeof body.getReader === 'function') return Readable.fromWeb(body);
  const chunks = [];
  for await (const c of body) chunks.push(Buffer.from(c));
  return Readable.from([Buffer.concat(chunks)]);
}

// ── Buckets ─────────────────────────────────────────────────
async function listBuckets() {
  const out = []; let page;
  do {
    const r = await getClient().listBuckets({ namespaceName: await ns(), compartmentId: process.env.OCI_COMPARTMENT_ID, limit: 1000, page });
    out.push(...r.items.map((b) => ({ name: b.name, createdAt: b.timeCreated })));
    page = r.opcNextPage;
  } while (page);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function createBucket(name) {
  const os = require('oci-objectstorage');
  await getClient().createBucket({
    namespaceName: await ns(),
    createBucketDetails: {
      name, compartmentId: process.env.OCI_COMPARTMENT_ID,
      publicAccessType: os.models.CreateBucketDetails.PublicAccessType.NoPublicAccess,
    },
  });
}

// Only an empty bucket; its pre-authenticated links go first
async function deleteBucket(name) {
  const any = await getClient().listObjects({ namespaceName: await ns(), bucketName: name, limit: 1 });
  if ((any.listObjects.objects || []).length) {
    const e = new Error('The bucket is not empty — delete its files first'); e.statusCode = 400; throw e;
  }
  let page;
  do {
    const r = await getClient().listPreauthenticatedRequests({ namespaceName: await ns(), bucketName: name, page });
    for (const par of r.items || []) await getClient().deletePreauthenticatedRequest({ namespaceName: await ns(), bucketName: name, parId: par.id });
    page = r.opcNextPage;
  } while (page);
  await getClient().deleteBucket({ namespaceName: await ns(), bucketName: name });
}

// Empty a bucket completely so it can be deleted: every file, every saved
// version (and delete marker) and unfinished uploads. onProgress(deleted).
// Oracle's retention rules can refuse — that error is passed on.
async function emptyBucket(name, onProgress = () => {}) {
  const N = await ns(); const c = getClient();
  let deleted = 0;
  const run = async (items, fn) => {   // 10 at a time
    for (let i = 0; i < items.length; i += 10) {
      await Promise.all(items.slice(i, i + 10).map(fn));
      deleted += Math.min(10, items.length - i); onProgress(deleted);
    }
  };
  // every version (a bucket that never had versioning lists its files here too)
  let passes = 0;
  const guard = () => { passes += 1; if (passes > 20000) throw new Error('Gave up emptying the bucket — Oracle keeps listing files that can’t be deleted'); };
  for (;;) {
    guard();
    const r = await c.listObjectVersions({ namespaceName: N, bucketName: name, fields: 'name', limit: 1000 });
    const items = r.objectVersionCollection?.items || [];
    if (!items.length) break;
    await run(items, (v) => c.deleteObject({ namespaceName: N, bucketName: name, objectName: v.name, versionId: v.versionId }).catch((e) => { if (e.statusCode !== 404) throw e; }));
  }
  // anything listObjectVersions didn't return
  for (;;) {
    guard();
    const r = await c.listObjects({ namespaceName: N, bucketName: name, limit: 1000 });
    const items = r.listObjects.objects || [];
    if (!items.length) break;
    await run(items, (o) => c.deleteObject({ namespaceName: N, bucketName: name, objectName: o.name }).catch((e) => { if (e.statusCode !== 404) throw e; }));
  }
  // unfinished multipart uploads
  let page;
  do {
    const r = await c.listMultipartUploads({ namespaceName: N, bucketName: name, page });
    for (const u of r.items || []) await c.abortMultipartUpload({ namespaceName: N, bucketName: name, objectName: u.object, uploadId: u.uploadId }).catch(() => {});
    page = r.opcNextPage;
  } while (page);
  return deleted;
}

// ── Objects ─────────────────────────────────────────────────
// One folder level: sub-folders + files directly under `prefix`
async function listFolder(bucket, prefix = '') {
  const folders = new Set(); const files = []; let start;
  do {
    const r = await getClient().listObjects({
      namespaceName: await ns(), bucketName: bucket, prefix: prefix || undefined, delimiter: '/',
      fields: 'name,size,timeModified,etag', limit: 1000, start,
    });
    const l = r.listObjects;
    (l.prefixes || []).forEach((p) => folders.add(p));
    for (const o of l.objects || []) if (o.name !== prefix) files.push(o);
    start = l.nextStartWith;
  } while (start);
  return {
    folders: [...folders].map((p) => ({ name: p.slice(prefix.length).replace(/\/$/, ''), prefix: p })),
    files: files.map((o) => ({ name: o.name.slice(prefix.length), objectName: o.name, size: Number(o.size || 0), lastModified: o.timeModified, etag: o.etag })),
  };
}

// Every object under `prefix` (all levels) — search, folder delete
async function listAll(bucket, prefix = '', max = 20000) {
  const out = []; let start;
  do {
    const r = await getClient().listObjects({
      namespaceName: await ns(), bucketName: bucket, prefix: prefix || undefined,
      fields: 'name,size,timeModified', limit: 1000, start,
    });
    out.push(...(r.listObjects.objects || []));
    start = r.listObjects.nextStartWith;
  } while (start && out.length < max);
  return out;
}

// Does this exact object exist? (a listing, so a miss isn't logged as an error by the SDK)
async function head(bucket, objectName) {
  const r = await getClient().listObjects({ namespaceName: await ns(), bucketName: bucket, prefix: objectName, fields: 'name,size,timeModified', limit: 1 });
  const o = (r.listObjects.objects || [])[0];
  return o && o.name === objectName ? { size: Number(o.size || 0), lastModified: o.timeModified } : null;
}

// Upload a buffer. Names keep the original file name, made safe; a short
// suffix is added only when the name is already taken.
async function upload(bucket, prefix, buffer, originalName, contentType) {
  const objectName = await freeName(bucket, prefix, originalName);
  await getClient().putObject({
    namespaceName: await ns(), bucketName: bucket, objectName,
    putObjectBody: buffer, contentLength: buffer.length, contentType: contentType || 'application/octet-stream',
  });
  return { objectName, size: buffer.length };
}

// Put an object under an exact name (overwrites)
async function putObject(bucket, objectName, buffer, contentType) {
  await getClient().putObject({
    namespaceName: await ns(), bucketName: bucket, objectName,
    putObjectBody: buffer, contentLength: buffer.length, contentType: contentType || 'application/octet-stream',
  });
}

// Stream an object; `range` = the browser's Range header (videos / large
// PDFs). The range is worked out here from the object's size — the SDK
// takes only start-end and doesn't return Content-Range.
async function download(bucket, objectName, range) {
  const common = require('oci-common');
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(range || '').trim());
  let want = null;
  if (m && (m[1] || m[2])) {
    const info = await head(bucket, objectName);
    if (!info) { const e = new Error('Not found'); e.statusCode = 404; throw e; }
    const size = info.size;
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size || start > end) { const e = new Error('Range not satisfiable'); e.statusCode = 416; e.size = size; throw e; }
    want = { start, end, size };
  }
  const r = await getClient().getObject({
    namespaceName: await ns(), bucketName: bucket, objectName,
    range: want ? new common.Range(want.start, want.end) : undefined,
  });
  return {
    stream: await toStream(r.value),
    contentType: r.contentType || 'application/octet-stream',
    contentLength: want ? want.end - want.start + 1 : (r.contentLength != null ? Number(r.contentLength) : null),
    contentRange: want ? `bytes ${want.start}-${want.end}/${want.size}` : null,
    partial: !!want,
  };
}

async function remove(bucket, objectName) {
  await getClient().deleteObject({ namespaceName: await ns(), bucketName: bucket, objectName });
}

async function createFolder(bucket, folderPath) {
  await getClient().putObject({
    namespaceName: await ns(), bucketName: bucket, objectName: folderPath,
    putObjectBody: Buffer.alloc(0), contentLength: 0, contentType: 'application/x-directory',
  });
}

// Short-lived read link — only for viewers that must fetch the file
// themselves (Office documents). Everything else streams through HRMS.
async function readLink(bucket, objectName, minutes = 10) {
  const os = require('oci-objectstorage');
  const expires = new Date(Date.now() + minutes * 60000);
  const r = await getClient().createPreauthenticatedRequest({
    namespaceName: await ns(), bucketName: bucket,
    createPreauthenticatedRequestDetails: {
      name: `hrms-view-${uuidv4()}`, objectName,
      accessType: os.models.CreatePreauthenticatedRequestDetails.AccessType.ObjectRead,
      timeExpires: expires,
    },
  });
  const region = process.env.OCI_REGION || readProfile().region;
  return { url: `https://objectstorage.${region}.oraclecloud.com${r.preauthenticatedRequest.accessUri}`, expiresAt: expires };
}

// ── Bucket facts (Oracle keeps approximate totals) ──────────
async function bucketInfo(name) {
  const r = await getClient().getBucket({ namespaceName: await ns(), bucketName: name, fields: ['approximateCount', 'approximateSize'] });
  const b = r.bucket;
  return {
    name: b.name, createdAt: b.timeCreated, publicAccess: b.publicAccessType, versioning: b.versioning,
    storageTier: b.storageTier, objects: b.approximateCount ?? null, size: b.approximateSize ?? null,
  };
}

// ── Large files: multipart upload ───────────────────────────
// The browser sends the file in parts; each part is streamed straight
// to Oracle (never held in memory), then Oracle joins them.
// Oracle: up to 10,000 parts, each at least 10 MiB except the last.
async function startMultipart(bucket, objectName, contentType) {
  const r = await getClient().createMultipartUpload({
    namespaceName: await ns(), bucketName: bucket,
    createMultipartUploadDetails: { object: objectName, contentType: contentType || 'application/octet-stream' },
  });
  return r.multipartUpload.uploadId;
}

async function uploadPart(bucket, objectName, uploadId, partNum, body, length) {
  const r = await getClient().uploadPart({
    namespaceName: await ns(), bucketName: bucket, objectName, uploadId,
    uploadPartNum: partNum, contentLength: length, uploadPartBody: body,
  });
  return r.eTag;
}

async function finishMultipart(bucket, objectName, uploadId, parts) {
  await getClient().commitMultipartUpload({
    namespaceName: await ns(), bucketName: bucket, objectName, uploadId,
    commitMultipartUploadDetails: { partsToCommit: parts.map((p) => ({ partNum: p.n, etag: p.etag })) },
  });
}

async function abortMultipart(bucket, objectName, uploadId) {
  await getClient().abortMultipartUpload({ namespaceName: await ns(), bucketName: bucket, objectName, uploadId });
}

// ── Versions (when the bucket keeps them) ───────────────────
async function setVersioning(bucket, enabled) {
  const os = require('oci-objectstorage');
  await getClient().updateBucket({
    namespaceName: await ns(), bucketName: bucket,
    updateBucketDetails: { versioning: enabled ? os.models.UpdateBucketDetails.Versioning.Enabled : os.models.UpdateBucketDetails.Versioning.Suspended },
  });
}

async function listVersions(bucket, objectName) {
  const out = []; let page;
  do {
    const r = await getClient().listObjectVersions({
      namespaceName: await ns(), bucketName: bucket, prefix: objectName,
      fields: 'name,size,timeModified,timeCreated,etag', limit: 1000, page,
    });
    for (const v of r.objectVersionCollection?.items || []) if (v.name === objectName) out.push(v);
    page = r.opcNextPage;
  } while (page && out.length < 500);
  const list = out.map((v) => ({
    versionId: v.versionId, size: Number(v.size || 0), lastModified: v.timeModified || v.timeCreated, isDeleteMarker: !!v.isDeleteMarker,
  })).sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified));
  // Oracle doesn't say which one is current: the newest (unless it's a delete marker)
  return list.map((v, i) => ({ ...v, isLatest: i === 0 && !v.isDeleteMarker }));
}

async function downloadVersion(bucket, objectName, versionId) {
  const r = await getClient().getObject({ namespaceName: await ns(), bucketName: bucket, objectName, versionId });
  return { stream: await toStream(r.value), contentType: r.contentType || 'application/octet-stream', contentLength: r.contentLength != null ? Number(r.contentLength) : null };
}

// Make an old version the current one (streams it back as a new version)
async function restoreVersion(bucket, objectName, versionId) {
  const r = await getClient().getObject({ namespaceName: await ns(), bucketName: bucket, objectName, versionId });
  await getClient().putObject({
    namespaceName: await ns(), bucketName: bucket, objectName,
    putObjectBody: await toStream(r.value), contentLength: Number(r.contentLength), contentType: r.contentType || 'application/octet-stream',
  });
}

async function deleteVersion(bucket, objectName, versionId) {
  await getClient().deleteObject({ namespaceName: await ns(), bucketName: bucket, objectName, versionId });
}

// Old fms.allatone.in share links are Oracle pre-authenticated URLs —
// revoking one deletes the matching PAR(s) so the URL stops working.
// Oracle never shows a PAR's URL again, so match on file + expiry time.
async function deleteParByUrl(url, expiresAt) {
  const m = /\/p\/[^/]+\/n\/[^/]+\/b\/([^/]+)\/o\/(.+)$/.exec(new URL(String(url || ''), 'https://x').pathname);
  if (!m) return 0;
  const bucket = decodeURIComponent(m[1]);
  const objectName = decodeURIComponent(m[2]);
  const at = expiresAt ? new Date(expiresAt).getTime() : null;
  let n = 0; let page;
  do {
    const r = await getClient().listPreauthenticatedRequests({ namespaceName: await ns(), bucketName: bucket, objectNamePrefix: objectName, page });
    for (const par of r.items || []) {
      // the old app saved times in IST, HRMS reads them as UTC: allow that 5½-hour shift
      const diff = at == null ? 0 : new Date(par.timeExpires).getTime() - at;
      const near = at == null || [0, 330, -330].some((m) => Math.abs(diff - m * 60000) < 5 * 60000);
      if (par.objectName === objectName && near) {
        await getClient().deletePreauthenticatedRequest({ namespaceName: await ns(), bucketName: bucket, parId: par.id });
        n += 1;
      }
    }
    page = r.opcNextPage;
  } while (page);
  return n;
}

// A free object name in the folder: the original (made safe), or with a short suffix if taken
async function freeName(bucket, prefix, originalName) {
  const ext = path.extname(originalName).slice(0, 12);
  const base = path.basename(originalName, path.extname(originalName)).replace(/[^\p{L}\p{M}\p{N}_.\- ()]+/gu, '_').trim().slice(0, 150) || 'file';
  const want = `${prefix}${base}${ext}`;
  return (await head(bucket, want)) ? `${prefix}${base}_${uuidv4().slice(0, 8)}${ext}` : want;
}

// Upload a file from disk (recordings, archives, backups): one put when
// small, otherwise multipart in 32 MiB parts so memory stays flat.
async function uploadFile(bucket, objectName, filePath, contentType) {
  const PART = 32 * 1024 * 1024;
  const size = fs.statSync(filePath).size;
  if (size <= PART) { await putObject(bucket, objectName, fs.readFileSync(filePath), contentType); return { objectName, size }; }
  const uploadId = await startMultipart(bucket, objectName, contentType);
  const fd = fs.openSync(filePath, 'r');
  try {
    const parts = [];
    for (let n = 1, pos = 0; pos < size; n += 1, pos += PART) {
      const buf = Buffer.alloc(Math.min(PART, size - pos));
      fs.readSync(fd, buf, 0, buf.length, pos);
      parts.push({ n, etag: await uploadPart(bucket, objectName, uploadId, n, buf, buf.length) });
    }
    await finishMultipart(bucket, objectName, uploadId, parts);
    return { objectName, size };
  } catch (e) {
    await abortMultipart(bucket, objectName, uploadId).catch(() => {});
    throw e;
  } finally { fs.closeSync(fd); }
}

// Make sure a bucket exists (created private on first use)
async function ensureBucket(name) {
  try { await getClient().getBucket({ namespaceName: await ns(), bucketName: name }); } catch (e) {
    if (e.statusCode !== 404) throw e;
    await createBucket(name);
  }
}

module.exports = {
  isConfigured, listBuckets, createBucket, deleteBucket, emptyBucket,
  listFolder, listAll, head, upload, download, remove, createFolder, readLink,
  bucketInfo, startMultipart, uploadPart, finishMultipart, abortMultipart, freeName, putObject, uploadFile, ensureBucket,
  setVersioning, listVersions, downloadVersion, restoreVersion, deleteVersion, deleteParByUrl,
  getClient, ns,
};
