/**
 * Report images (Client Reports v3, SPEC-V3 section 8): the workspace's
 * uploaded or Figma-imported PNG, JPEG and WebP files that reports use as
 * page art (page.backgroundImage) or in image blocks (url = the asset path).
 *
 *  - list: newest first, at most 100, never the bytes;
 *  - upload: the raw body, its Content-Type checked against the file's magic
 *    bytes, width and height read from the header bytes (PNG IHDR, JPEG SOFn,
 *    WebP VP8 / VP8L / VP8X; no image package), each side 1..8000 px, at most
 *    5 MB, at most 200 per workspace;
 *  - Figma import: a frame link + a personal access token. The images API
 *    renders the frame as a PNG (scale 2, once more at scale 1 when it is
 *    too large), then the PNG is fetched through the SSRF guard
 *    (reportPdfService.fetchExternalImage: https only, every hop's address
 *    checked and pinned, 5 MB, 15 s). The token is used for that one request
 *    and is never stored, logged or echoed. At most 10 imports per workspace
 *    per 10 minutes (in memory, per process);
 *  - public read by asset id (no auth): the id is 192 random bits;
 *  - remove from the library (wave 2): the image is hidden (hiddenAt), so the
 *    reports that use it keep showing it. Hidden images leave the list and
 *    the 200 cap; at most 1000 are stored per workspace (hidden ones
 *    included). Wave 3 (SEC-4): a workspace stores at most 300 MB of images
 *    (hidden ones included). Wave 4: removing always hides; a purge deletes
 *    the hidden images no report, template or sent email of the org uses
 *    once they were hidden over an hour ago. It runs on every removal and
 *    before an upload is refused for a cap, so a workspace never gets stuck;
 *  - workspace deletion (wave 3, CR3-4 / INT-3): images that another
 *    workspace's reports or sent emails, or an agency template, still use
 *    move to the org (workspaceId null) instead of being deleted
 *    (keepReferencedAssets); deleteOrgData removes them with the org.
 *
 * Everything here is free: no AI model, no credits, no paid API.
 * Errors carry err.status + err.code (+ a plain message the UI shows), like
 * reportDesignService; the controller maps them to JSON.
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const ReportAsset = require('../models/ReportAsset');
const ReportDesign = require('../models/ReportDesign');
const ReportShare = require('../models/ReportShare');
const OrgReportTemplate = require('../models/OrgReportTemplate');
const Workspace = require('../models/Workspace');
const reportDesignService = require('./reportDesignService');

const ASSET_MAX_BYTES = 5 * 1024 * 1024;
const ASSETS_PER_WORKSPACE = 200;
// Stored per workspace, hidden images included (wave 2: removing only hides).
const ASSETS_STORED_MAX = 1000;
// Wave 3 (SEC-4): stored bytes per workspace, hidden images included.
const STORAGE_MAX_BYTES = 300 * 1024 * 1024;
// Wave 4: a hidden image nothing uses is purged once it was hidden this long
// (an editor tab that placed it and has not saved yet gets an hour).
const PURGE_AFTER_MS = 60 * 60 * 1000;
const MAX_SIDE = 8000;
const LIST_MAX = 100;
const NAME_MAX = 120;
const MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

const FIGMA_API = 'https://api.figma.com/v1/images';
const FIGMA_TIMEOUT_MS = 15 * 1000;
const FIGMA_RATE_MAX = 10;
const FIGMA_RATE_WINDOW_MS = 10 * 60 * 1000;
const FIGMA_HOSTS = new Set(['figma.com', 'www.figma.com']);
const FIGMA_KINDS = new Set(['file', 'design', 'proto', 'board']);
const FIGMA_KEY_RE = /^[A-Za-z0-9]{8,128}$/;
const FIGMA_NODE_RE = /^(\d{1,12})[-:](\d{1,12})$/;
// A personal access token is printable ASCII (figd_...). Anything else is
// refused before it reaches a header (an invalid header value error would
// carry the token in its message).
const FIGMA_TOKEN_RE = /^[\x21-\x7e]{1,256}$/;

// ─── Errors (plain copy: no em dash, no semicolon) ──────────────

const MESSAGES = {
  bad_image: 'This file is not a PNG, JPG or WebP image.',
  too_large: 'Images can be up to 5 MB.',
  too_many_pixels: `This image is too large. Keep each side under ${MAX_SIDE} px.`,
  asset_cap: `This workspace has reached ${ASSETS_PER_WORKSPACE} report images. Remove one to add another.`,
  asset_stored_cap: 'This workspace has reached its limit for report images.',
  asset_storage: 'This workspace has used its 300 MB of report images. Remove images you no longer use.',
  not_found: 'This image is not in the library.',
  figma_link: 'Paste a link to a frame. In Figma, right-click the frame and pick Copy link to selection.',
  figma_token_missing: 'Paste your Figma access token.',
  figma_token: 'Figma did not accept that token.',
  figma_not_found: 'Figma could not find that frame. Check the link and that the token can open the file.',
  figma_unavailable: 'Figma did not answer. Try again in a minute.',
  figma_rate: 'You can import 10 Figma frames every 10 minutes. Try again in a few minutes.',
};

function _error(status, code, message = MESSAGES[code]) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

const badImage = () => _error(400, 'bad_image');
const tooLarge = () => _error(413, 'too_large');
const tooManyPixels = () => _error(413, 'too_large', MESSAGES.too_many_pixels);
const assetCap = () => _error(409, 'asset_cap');
const assetStoredCap = () => _error(409, 'asset_cap', MESSAGES.asset_stored_cap);
const assetStorage = () => _error(409, 'asset_storage');
const assetNotFound = () => _error(404, 'not_found');
const figmaLink = () => _error(400, 'figma_link');
const figmaToken = () => _error(401, 'figma_token');
const figmaNotFound = () => _error(404, 'figma_not_found');
const figmaUnavailable = () => _error(502, 'figma_unavailable');

function _isId(v) {
  return mongoose.isObjectIdOrHexString(v);
}

// ─── Image headers (no package) ─────────────────────────────────

function _at(buf, offset, latin1) {
  return buf.length >= offset + latin1.length && buf.toString('latin1', offset, offset + latin1.length) === latin1;
}

/** PNG: the 8-byte signature, then the IHDR chunk (width, height u32 BE). */
function _pngSize(buf) {
  if (!_at(buf, 0, '\x89PNG\r\n\x1a\n') || !_at(buf, 12, 'IHDR') || buf.length < 24) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

// JPEG markers that carry a frame header (SOF0..SOF15 minus DHT, JPG, DAC).
const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/** JPEG: SOI, then segments until the first SOFn (height, width u16 BE). */
function _jpegSize(buf) {
  if (!_at(buf, 0, '\xff\xd8\xff')) return null;
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) return null;
    let marker = buf[i + 1];
    while (marker === 0xff && i + 2 < buf.length) {
      i += 1; // fill bytes
      marker = buf[i + 1];
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2; // no length
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // end or scan data before any frame header
    if (i + 4 > buf.length) return null;
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) return null;
    if (JPEG_SOF.has(marker)) {
      if (i + 9 > buf.length || len < 7) return null;
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

/** WebP: RIFF....WEBP, then a VP8 (lossy), VP8L (lossless) or VP8X (extended) chunk. */
function _webpSize(buf) {
  if (!_at(buf, 0, 'RIFF') || !_at(buf, 8, 'WEBP')) return null;
  if (_at(buf, 12, 'VP8 ')) {
    if (buf.length < 30 || buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (_at(buf, 12, 'VP8L')) {
    if (buf.length < 25 || buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (_at(buf, 12, 'VP8X')) {
    if (buf.length < 30) return null;
    return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  }
  return null;
}

/**
 * The type and size of an image from its bytes, or null when it is not a
 * readable PNG, JPEG or WebP. Pure.
 * @returns {{ mime: string, width: number, height: number } | null}
 */
function imageInfo(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : null;
  if (!buf || buf.length === 0) return null;
  const readers = [
    ['image/png', _pngSize],
    ['image/jpeg', _jpegSize],
    ['image/webp', _webpSize],
  ];
  for (const [mime, read] of readers) {
    const size = read(buf);
    if (size) return { mime, width: size.width, height: size.height };
  }
  return null;
}

/**
 * Check an image body against its declared type (`mime`, null = any of the
 * three): 400 bad_image when it is empty, not one of the three types, not
 * what it says it is, or has an unreadable header; 413 too_large over 5 MB
 * or with a side over 8000 px. Returns { mime, width, height }.
 */
function checkImage(bytes, mime = null) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw badImage();
  if (bytes.length > ASSET_MAX_BYTES) throw tooLarge();
  if (mime !== null && !MIME_TYPES.includes(mime)) throw badImage();
  const info = imageInfo(bytes);
  if (!info || (mime !== null && info.mime !== mime)) throw badImage();
  if (!(info.width >= 1 && info.height >= 1)) throw badImage();
  if (info.width > MAX_SIDE || info.height > MAX_SIDE) throw tooManyPixels();
  return info;
}

// ─── Shapes ─────────────────────────────────────────────────────

/** A display name: control characters removed, trimmed, at most 120 characters, else the fallback. */
function cleanName(raw, fallback = 'Report image') {
  const s = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, NAME_MAX).trim() : '';
  return s || fallback;
}

/** A new public id: 32 base64url characters (192 random bits). */
function newAssetId() {
  return crypto.randomBytes(24).toString('base64url');
}

/** API shape (never the bytes, never the workspace or the author). */
function serializeAsset(a) {
  return {
    id: a.assetId,
    url: reportDesignService.assetPath(a.assetId),
    name: typeof a.name === 'string' ? a.name : '',
    mime: a.mime,
    size: a.size,
    width: a.width,
    height: a.height,
    kind: a.kind,
    createdAt: a.createdAt ? new Date(a.createdAt).toISOString() : null,
  };
}

// ─── Reads ──────────────────────────────────────────────────────

/** The workspace's images, newest first, at most 100 (no bytes, never the removed ones). */
async function listAssets(workspaceId) {
  if (!_isId(workspaceId)) return [];
  // hiddenAt: null also matches rows stored before the field existed.
  const rows = await ReportAsset.find({ workspaceId, hiddenAt: null })
    .select('-bytes')
    .sort({ createdAt: -1, _id: -1 })
    .limit(LIST_MAX)
    .lean();
  return rows.map(serializeAsset);
}

/**
 * { mime, bytes } of a public asset id, or null (bad or unknown id). A
 * removed (hidden) image is still served: reports that use it keep working.
 */
async function getPublicAsset(assetId) {
  if (!reportDesignService.isAssetId(assetId)) return null;
  const a = await ReportAsset.findOne({ assetId }).select('mime bytes');
  if (!a || !a.bytes) return null;
  return { mime: a.mime, bytes: Buffer.from(a.bytes) };
}

// ─── Writes ─────────────────────────────────────────────────────

/** Bytes the workspace stores (hidden images included). */
async function storedBytes(workspaceId) {
  const [row] = await ReportAsset.aggregate([
    { $match: { workspaceId: new mongoose.Types.ObjectId(String(workspaceId)) } },
    { $group: { _id: null, total: { $sum: '$size' } } },
  ]);
  return row && typeof row.total === 'number' ? row.total : 0;
}

/**
 * The caps as an error, or null: 200 listed (not hidden) images, 1000
 * stored, 300 MB stored (wave 3, SEC-4). `extra` = 1 after the insert
 * landed (the row counts itself, its bytes too); before it, `incoming` is
 * the new image's size (at least 1: any image needs a byte).
 */
async function _capError(workspaceId, extra = 0, incoming = 1) {
  const [listed, stored, bytes] = await Promise.all([
    ReportAsset.countDocuments({ workspaceId, hiddenAt: null }),
    ReportAsset.countDocuments({ workspaceId }),
    storedBytes(workspaceId),
  ]);
  if (listed > ASSETS_PER_WORKSPACE - 1 + extra) return assetCap();
  if (stored > ASSETS_STORED_MAX - 1 + extra) return assetStoredCap();
  if (bytes + (extra ? 0 : Math.max(1, incoming)) > STORAGE_MAX_BYTES) return assetStorage();
  return null;
}

/**
 * Wave 4: the caps as an error, or null, purging old hidden images first
 * when a cap is hit (so a workspace full of removed images is never stuck).
 */
async function _capErrorAfterPurge(workspaceId, extra = 0, incoming = 1) {
  const err = await _capError(workspaceId, extra, incoming);
  if (!err) return null;
  const purged = await _purgeQuietly(workspaceId);
  return purged > 0 ? _capError(workspaceId, extra, incoming) : err;
}

async function _assertBelowCap(workspaceId, incoming = 1) {
  const err = await _capErrorAfterPurge(workspaceId, 0, incoming);
  if (err) throw err;
}

/**
 * Store a checked image. The early count and the insert are not atomic, so
 * the workspace is counted again once it landed: over the cap, the new row
 * is deleted and the request gets the same 409 (same pattern as the design
 * cap). Returns the API shape.
 */
async function _store({ workspaceId, organizationId, userId, bytes, info, name, kind, figma = null }) {
  await _assertBelowCap(workspaceId, bytes.length);
  const created = await ReportAsset.create({
    assetId: newAssetId(),
    workspaceId,
    organizationId: organizationId || null,
    kind,
    mime: info.mime,
    bytes,
    size: bytes.length,
    width: info.width,
    height: info.height,
    name,
    figma,
    createdBy: userId && _isId(userId) ? userId : null,
  });
  const over = await _capErrorAfterPurge(workspaceId, 1);
  if (over) {
    await ReportAsset.deleteOne({ _id: created._id });
    throw over;
  }
  return serializeAsset(created.toObject());
}

// ─── References (wave 3) ────────────────────────────────────────

const DOC_PATHS = ['doc', 'published.doc', 'templateUndo.doc'];

/** The asset ids a sanitized-shape doc uses: page art and image blocks showing an asset path. */
function _collectAssetIds(doc, into) {
  const pages = doc && typeof doc === 'object' && Array.isArray(doc.pages) ? doc.pages : [];
  const prefix = reportDesignService.assetPath('');
  for (const p of pages) {
    if (!p || typeof p !== 'object') continue;
    const art = p.backgroundImage;
    if (art && typeof art.assetId === 'string') into.add(art.assetId);
    for (const b of Array.isArray(p.blocks) ? p.blocks : []) {
      const url = b && b.props && b.props.url;
      if (typeof url === 'string' && url.startsWith(prefix)) into.add(url.slice(prefix.length));
    }
  }
}

function _docFilter(path, ids, urls) {
  return [{ [`${path}.pages.backgroundImage.assetId`]: { $in: ids } }, { [`${path}.pages.blocks.props.url`]: { $in: urls } }];
}

function _docProjection(paths) {
  const out = {};
  for (const path of paths) {
    out[`${path}.pages.backgroundImage.assetId`] = 1;
    out[`${path}.pages.blocks.props.url`] = 1;
  }
  return out;
}

const _get = (obj, path) => path.split('.').reduce((v, k) => (v && typeof v === 'object' ? v[k] : undefined), obj);

/**
 * Which of `assetIds` are still used (a Set of ids): by a report of
 * `workspaceIds` (its doc, its published doc, or the doc an "Undo update"
 * would restore), by an email sent from one of them (a period link's frozen
 * doc), or by an agency template of `organizationId`.
 */
async function referencedAssetIds(assetIds, { workspaceIds = [], organizationId = null } = {}) {
  const ids = [...new Set((assetIds || []).filter((id) => reportDesignService.isAssetId(id)))];
  const used = new Set();
  if (ids.length === 0) return used;
  const urls = ids.map((id) => reportDesignService.assetPath(id));
  const found = new Set();
  if (workspaceIds.length > 0) {
    const designs = await ReportDesign.find({
      workspaceId: { $in: workspaceIds },
      $or: DOC_PATHS.flatMap((p) => _docFilter(p, ids, urls)),
    })
      .select(_docProjection(DOC_PATHS))
      .lean();
    for (const d of designs) for (const p of DOC_PATHS) _collectAssetIds(_get(d, p), found);
    const shares = await ReportShare.find({ workspaceId: { $in: workspaceIds }, $or: _docFilter('frozen.doc', ids, urls) })
      .select(_docProjection(['frozen.doc']))
      .lean();
    for (const s of shares) _collectAssetIds(_get(s, 'frozen.doc'), found);
  }
  if (organizationId) {
    const templates = await OrgReportTemplate.find({ organizationId, $or: _docFilter('doc', ids, urls) })
      .select(_docProjection(['doc']))
      .lean();
    for (const t of templates) _collectAssetIds(t.doc, found);
  }
  for (const id of ids) if (found.has(id)) used.add(id);
  return used;
}

/** The workspace's live org id, else the one stored on its images, else null. */
async function _orgOf(workspaceId, rows = []) {
  const ws = await Workspace.findById(workspaceId).select('organizationId').lean();
  if (ws && ws.organizationId) return ws.organizationId;
  const withOrg = rows.find((r) => r && r.organizationId);
  return withOrg ? withOrg.organizationId : null;
}

/**
 * Wave 4: delete the workspace's images that were hidden at least
 * PURGE_AFTER_MS before `now` and that no report of any workspace of the org
 * (doc, published doc, undo doc), sent email or agency template of the org
 * uses (their public URL then 404s). Images hidden less than an hour ago,
 * listed images and used ones stay. Returns { purged } (rows deleted).
 */
async function purgeHiddenAssets(workspaceId, { now = new Date() } = {}) {
  if (!_isId(workspaceId)) return { purged: 0 };
  const cutoff = new Date(now.getTime() - PURGE_AFTER_MS);
  const old = { workspaceId, hiddenAt: { $ne: null, $lte: cutoff } };
  const rows = await ReportAsset.find(old).select('assetId organizationId').lean();
  if (rows.length === 0) return { purged: 0 };
  const organizationId = await _orgOf(workspaceId, rows);
  const workspaceIds = organizationId
    ? (await Workspace.find({ organizationId }).select('_id').lean()).map((w) => w._id)
    : [];
  if (!workspaceIds.some((id) => String(id) === String(workspaceId))) workspaceIds.push(workspaceId);
  const used = await referencedAssetIds(rows.map((r) => r.assetId), { workspaceIds, organizationId });
  const unused = rows.map((r) => r.assetId).filter((id) => !used.has(id));
  if (unused.length === 0) return { purged: 0 };
  const res = await ReportAsset.deleteMany({ ...old, assetId: { $in: unused } });
  return { purged: (res && res.deletedCount) || 0 };
}

/** The purge as a side step: a failure is logged (code only) and purges nothing. */
async function _purgeQuietly(workspaceId, now = new Date()) {
  try {
    return (await purgeHiddenAssets(workspaceId, { now })).purged;
  } catch (err) {
    console.warn(`[report-assets] purge failed (${(err && (err.code || err.name)) || 'error'})`);
    return 0;
  }
}

/**
 * DELETE report-assets/:assetId (wave 2, "Remove from library"). Wave 4:
 * the image is always HIDDEN: it leaves the list and the 200 cap, its bytes
 * stay and the public route keeps serving them, so every report, PDF and
 * client link that uses it keeps showing it. Then the purge runs: hidden
 * images no one uses go once they were hidden over an hour ago (a removed
 * image placed in an unsaved editor tab survives that hour). Idempotent for
 * a hidden image; a purged one answers 404 not_found (the picker reads that
 * as gone), as does a malformed id or an image of another workspace.
 * Returns { removed, purged } (removed false when it was hidden already).
 */
async function removeAsset(workspaceId, assetId, { now = new Date() } = {}) {
  if (!_isId(workspaceId) || !reportDesignService.isAssetId(assetId)) throw assetNotFound();
  const row = await ReportAsset.findOne({ workspaceId, assetId }).select('_id').lean();
  if (!row) throw assetNotFound();
  const res = await ReportAsset.updateOne({ workspaceId, assetId, hiddenAt: null }, { $set: { hiddenAt: now } });
  const purged = await _purgeQuietly(workspaceId, now);
  return { removed: res.matchedCount > 0, purged };
}

/**
 * Workspace deletion (wave 3, CR3-4 / INT-3): the images of `workspaceId`
 * that another workspace of its org (reports, published and undo docs,
 * sent emails) or one of the org's agency templates still uses move to the
 * org (workspaceId null, organizationId = the org), so those reports never
 * lose an image. The caller then deletes what is left by workspaceId.
 * Without an org nothing else can use them. Returns { kept } (moved count).
 */
async function keepReferencedAssets(workspaceId) {
  const rows = await ReportAsset.find({ workspaceId }).select('assetId organizationId').lean();
  if (!rows || rows.length === 0) return { kept: 0 };
  const organizationId = await _orgOf(workspaceId, rows);
  if (!organizationId) return { kept: 0 };
  const others = (await Workspace.find({ organizationId, _id: { $ne: workspaceId } }).select('_id').lean()).map((w) => w._id);
  const used = await referencedAssetIds(rows.map((r) => r.assetId), { workspaceIds: others, organizationId });
  if (used.size === 0) return { kept: 0 };
  const res = await ReportAsset.updateMany(
    { workspaceId, assetId: { $in: [...used] } },
    { $set: { workspaceId: null, organizationId } }
  );
  return { kept: (res && res.modifiedCount) || 0 };
}

/**
 * POST report-assets: `bytes` the raw body (a Buffer, or anything else when
 * the body parser did not take it: 400), `mime` the request's Content-Type.
 */
async function uploadAsset({ workspaceId, organizationId = null, userId = null, bytes, mime, name } = {}) {
  if (!_isId(workspaceId)) throw _error(400, 'bad_request', 'Invalid workspace');
  const info = checkImage(Buffer.isBuffer(bytes) ? bytes : null, typeof mime === 'string' ? mime : '');
  return _store({ workspaceId, organizationId, userId, bytes, info, name: cleanName(name), kind: 'upload' });
}

// ─── Figma ──────────────────────────────────────────────────────

/**
 * { fileKey, nodeId ("12:34") } of a Figma frame link, or null.
 * https://(www.)figma.com/(file|design|proto|board)/<key>/<anything>?node-id=<a-b or a:b>;
 * a branch link (/design/<key>/branch/<branchKey>/...) uses the branch key.
 */
function parseFigmaUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 2048) return null;
  let u;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !FIGMA_HOSTS.has(u.hostname.toLowerCase()) || u.username || u.password) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length < 2 || !FIGMA_KINDS.has(parts[0])) return null;
  let fileKey = parts[1];
  if (parts[2] === 'branch' && parts[3]) fileKey = parts[3];
  if (!FIGMA_KEY_RE.test(fileKey)) return null;
  const m = FIGMA_NODE_RE.exec(String(u.searchParams.get('node-id') || '').trim());
  if (!m) return null;
  return { fileKey, nodeId: `${m[1]}:${m[2]}` };
}

/** workspaceId -> import times (ms) in the current window. */
const _figmaHits = new Map();

/** Take one import slot of the workspace (10 per 10 minutes), or throw 429 figma_rate. */
function _takeFigmaSlot(workspaceId, now) {
  const key = String(workspaceId);
  const since = now - FIGMA_RATE_WINDOW_MS;
  const hits = (_figmaHits.get(key) || []).filter((t) => t > since);
  if (hits.length >= FIGMA_RATE_MAX) {
    _figmaHits.set(key, hits);
    const err = _error(429, 'figma_rate');
    err.retryAfter = Math.max(1, Math.ceil((hits[0] + FIGMA_RATE_WINDOW_MS - now) / 1000));
    throw err;
  }
  hits.push(now);
  _figmaHits.set(key, hits);
  // Forget idle workspaces now and then so the map stays small.
  if (_figmaHits.size > 1000) {
    for (const [k, v] of _figmaHits) if (!v.some((t) => t > since)) _figmaHits.delete(k);
  }
}

function _resetFigmaRate() {
  _figmaHits.clear();
}

/**
 * The PNG URL Figma renders for the frame at `scale`. Errors: 401
 * figma_token (401, 403), 404 figma_not_found (400, 404, or no image for
 * the node), 502 figma_unavailable (network, timeout, 429, 5xx, a bad
 * answer). Never logs or echoes the token or Figma's answer.
 */
async function _figmaImageUrl({ fileKey, nodeId }, token, scale, fetchFn) {
  const url = `${FIGMA_API}/${encodeURIComponent(fileKey)}?ids=${encodeURIComponent(nodeId)}&format=png&scale=${scale}`;
  let res;
  try {
    res = await fetchFn(url, {
      method: 'GET',
      headers: { 'X-Figma-Token': token, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(FIGMA_TIMEOUT_MS),
    });
  } catch (err) {
    console.warn(`[report-assets] Figma images API unreachable (${(err && (err.code || err.name)) || 'error'})`);
    throw figmaUnavailable();
  }
  const status = res && typeof res.status === 'number' ? res.status : 0;
  if (status === 401 || status === 403) throw figmaToken();
  if (status === 400 || status === 404) throw figmaNotFound();
  if (status < 200 || status >= 300) {
    console.warn(`[report-assets] Figma images API answered ${status}`);
    throw figmaUnavailable();
  }
  let body;
  try {
    body = await res.json();
  } catch {
    throw figmaUnavailable();
  }
  const images = body && typeof body === 'object' && body.images && typeof body.images === 'object' ? body.images : null;
  if (!images) throw figmaUnavailable();
  const src = Object.prototype.hasOwnProperty.call(images, nodeId) ? images[nodeId] : null;
  // null: Figma could not render that node (deleted, hidden, or not a frame).
  if (typeof src !== 'string' || !src.startsWith('https://')) throw figmaNotFound();
  return src;
}

/**
 * POST report-assets/figma: import one frame as a PNG report image.
 * `deps` is the test seam: { fetch (the Figma API call), fetchImage (the
 * guarded PNG fetch), now }.
 */
async function importFigma({ workspaceId, organizationId = null, userId = null, url, token, name } = {}, deps = {}) {
  if (!_isId(workspaceId)) throw _error(400, 'bad_request', 'Invalid workspace');
  const frame = parseFigmaUrl(url);
  if (!frame) throw figmaLink();
  const tok = typeof token === 'string' ? token.trim() : '';
  if (!tok) throw _error(400, 'figma_token', MESSAGES.figma_token_missing);
  if (!FIGMA_TOKEN_RE.test(tok)) throw figmaToken();
  await _assertBelowCap(workspaceId);
  _takeFigmaSlot(workspaceId, typeof deps.now === 'number' ? deps.now : Date.now());

  const fetchFn = deps.fetch || globalThis.fetch;
  const fetchImage =
    deps.fetchImage ||
    ((src) => require('./reportPdfService').fetchExternalImage(src, { timeoutMs: FIGMA_TIMEOUT_MS, maxBytes: ASSET_MAX_BYTES }));

  let stored = null;
  for (const scale of [2, 1]) {
    const src = await _figmaImageUrl(frame, tok, scale, fetchFn);
    let image;
    try {
      image = await fetchImage(src);
    } catch (err) {
      if (err && err.tooLarge) {
        if (scale === 2) continue;
        throw tooLarge();
      }
      console.warn(`[report-assets] Figma PNG fetch failed (${(err && (err.code || err.name)) || 'error'})`);
      throw figmaUnavailable();
    }
    const bytes = image && Buffer.isBuffer(image.body) ? image.body : null;
    let info;
    try {
      info = checkImage(bytes, 'image/png');
    } catch (err) {
      // A frame over 8000 px at scale 2 is tried once more at scale 1.
      if (err.status === 413 && scale === 2) continue;
      if (err.status === 413) throw err;
      throw figmaUnavailable();
    }
    stored = { bytes, info };
    break;
  }
  if (!stored) throw tooLarge();
  return _store({
    workspaceId,
    organizationId,
    userId,
    bytes: stored.bytes,
    info: stored.info,
    name: cleanName(name, `Figma frame ${frame.nodeId}`),
    kind: 'figma',
    figma: { fileKey: frame.fileKey, nodeId: frame.nodeId },
  });
}

module.exports = {
  ASSET_MAX_BYTES,
  ASSETS_PER_WORKSPACE,
  ASSETS_STORED_MAX,
  STORAGE_MAX_BYTES,
  PURGE_AFTER_MS,
  MAX_SIDE,
  LIST_MAX,
  NAME_MAX,
  MIME_TYPES,
  MESSAGES,
  FIGMA_RATE_MAX,
  FIGMA_RATE_WINDOW_MS,
  FIGMA_TIMEOUT_MS,
  imageInfo,
  checkImage,
  cleanName,
  newAssetId,
  serializeAsset,
  listAssets,
  getPublicAsset,
  uploadAsset,
  removeAsset,
  purgeHiddenAssets,
  storedBytes,
  referencedAssetIds,
  keepReferencedAssets,
  parseFigmaUrl,
  importFigma,
  _resetFigmaRate,
};
