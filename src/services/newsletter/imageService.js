/**
 * Images uploaded from the newsletter editor.
 *
 * Storage is the existing B2 service (services/imageStorage.js). Keys are
 * `images/newsletter/<yyyy>/<mm>/<16 hex>.<ext>`, which the public
 * /api/b2-image/* route serves (isServableImageKey: anything under images/).
 * The URL put in emails is `${appUrl()}/api/b2-image/<key>`: the frontend
 * rewrites that path to this backend, so mail clients only see the app domain.
 *
 * Only PNG, JPEG, GIF and WebP are accepted, decided by the file's MAGIC BYTES,
 * never by the declared type or the file name (an SVG is a document that can
 * carry script, and most mail clients do not show it anyway). Width and height
 * are read from the image header. Max 5 MB decoded.
 *
 * The same bytes uploaded twice return the first image (unique sha256), so a
 * pasted screenshot that is pasted again does not fill the library.
 */
const crypto = require('crypto');
const NewsletterAsset = require('../../models/NewsletterAsset');
const NewsletterCampaign = require('../../models/NewsletterCampaign');
const imageStorage = require('../imageStorage');
const { appUrl } = require('../../config/appUrl');

const MAX_BYTES = 5 * 1024 * 1024;
// Base64 length of MAX_BYTES (4 chars per 3 bytes, padded).
const MAX_BASE64_CHARS = Math.ceil(MAX_BYTES / 3) * 4;
const PAGE_SIZE = 24;
const KEY_PREFIX = 'images/newsletter/';
const IMAGE_ROUTE = '/api/b2-image/';
const USAGE_LIMIT = 20;

const MESSAGES = Object.freeze({
  storage_unavailable: 'Image upload needs file storage. Paste an image URL instead.',
  invalid_image: 'This file is not a valid image. Try another file.',
  unsupported_type: 'Use a PNG, JPEG, GIF or WebP image.',
  too_large: 'This image is over 5 MB. Use a smaller file.',
  storage_error: 'The upload did not finish. Try again.',
  delete_failed: 'The image could not be deleted from storage. Try again.',
  not_found: 'Image not found.',
});

class ImageError extends Error {
  constructor(status, code, message = MESSAGES[code], extra = undefined) {
    super(message || 'Request failed.');
    this.name = 'ImageError';
    this.status = status;
    this.code = code;
    if (extra) this.extra = extra;
  }
}

// ─── Image sniffing (magic bytes + header dimensions) ───────────────────────

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngInfo(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return { width: 0, height: 0 };
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function gifInfo(buf) {
  if (buf.length < 10) return null;
  const sig = buf.toString('ascii', 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
}

function webpInfo(buf) {
  if (buf.length < 16 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buf.toString('ascii', 12, 16);
  const none = { width: 0, height: 0 };
  if (buf.length < 30) return none;
  if (chunk === 'VP8 ') {
    // Lossy: 3-byte frame tag, start code 9d 01 2a, then 14-bit sizes.
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return none;
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    // Lossless: signature 0x2f, then (width - 1) and (height - 1) in 14 bits each.
    if (buf[20] !== 0x2f) return none;
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    // Extended: 24-bit (canvas width - 1) and (canvas height - 1).
    return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  }
  return none;
}

// Start-of-frame markers carry the size. C4 (DHT), C8 (JPG) and CC (DAC) are not frames.
const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegInfo(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
  const none = { width: 0, height: 0 };
  let i = 2;
  while (i + 1 < buf.length) {
    if (buf[i] !== 0xff) return none;
    let marker = buf[i + 1];
    // Fill bytes: any number of 0xFF before the marker.
    while (marker === 0xff && i + 2 < buf.length) {
      i += 1;
      marker = buf[i + 1];
    }
    // Markers without a length segment.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    // End of image or start of scan before any frame header: no size.
    if (marker === 0xd9 || marker === 0xda) return none;
    if (i + 4 > buf.length) return none;
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) return none;
    if (JPEG_SOF.has(marker)) {
      if (i + 9 > buf.length) return none;
      return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
    }
    i += 2 + len;
  }
  return none;
}

const SNIFFERS = [
  { type: 'image/png', ext: 'png', info: pngInfo },
  { type: 'image/jpeg', ext: 'jpg', info: jpegInfo },
  { type: 'image/gif', ext: 'gif', info: gifInfo },
  { type: 'image/webp', ext: 'webp', info: webpInfo },
];

/**
 * What the bytes really are: `{ type, ext, width, height }`, or null when they
 * are not a PNG, JPEG, GIF or WebP. width/height are 0 when the signature
 * matches but the header cannot be read (a damaged file).
 */
function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  for (const s of SNIFFERS) {
    const dims = s.info(buf);
    if (dims) return { type: s.type, ext: s.ext, width: dims.width || 0, height: dims.height || 0 };
  }
  return null;
}

// ─── Input parsing ──────────────────────────────────────────────────────────

/** Decode a base64 data URI. The declared type is ignored (the bytes decide). */
function decodeDataUri(dataUri) {
  if (typeof dataUri !== 'string' || !dataUri.startsWith('data:')) {
    throw new ImageError(400, 'invalid_image', 'Send the image as a base64 data URI.');
  }
  const comma = dataUri.indexOf(',');
  if (comma < 0 || comma > 200 || !/;base64$/i.test(dataUri.slice(0, comma))) {
    throw new ImageError(400, 'invalid_image', 'Send the image as a base64 data URI.');
  }
  const payload = dataUri.slice(comma + 1).replace(/\s+/g, '');
  if (!payload) throw new ImageError(400, 'invalid_image');
  if (payload.length > MAX_BASE64_CHARS) throw new ImageError(413, 'too_large');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) throw new ImageError(400, 'invalid_image');
  const buf = Buffer.from(payload, 'base64');
  if (buf.length === 0) throw new ImageError(400, 'invalid_image');
  if (buf.length > MAX_BYTES) throw new ImageError(413, 'too_large');
  return buf;
}

/** A display name: no path, no control characters, max 120 chars, the real extension. */
function cleanFilename(name, ext) {
  let base = String(name || '')
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f<>"]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  base = base.replace(/\.[A-Za-z0-9]{1,5}$/, '').slice(0, 120).trim();
  return `${base || 'image'}.${ext}`;
}

function buildKey(ext, now = new Date()) {
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${KEY_PREFIX}${yyyy}/${mm}/${crypto.randomBytes(8).toString('hex')}.${ext}`;
}

/** The URL emails use: on the app domain, served by the public image route. */
function publicUrl(key) {
  return `${appUrl()}${IMAGE_ROUTE}${key}`;
}

function serialize(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    url: publicUrl(doc.key),
    width: doc.width,
    height: doc.height,
    bytes: doc.bytes,
    contentType: doc.contentType,
    filename: doc.filename || '',
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
  };
}

// ─── Operations ─────────────────────────────────────────────────────────────

/**
 * Store one image. Returns `{ image, created }`; `created` is false when the
 * same bytes were already in the library (that image is returned instead).
 */
async function upload({ dataUri, filename } = {}, { by = '' } = {}) {
  if (!imageStorage.isEnabled()) throw new ImageError(503, 'storage_unavailable');

  const buf = decodeDataUri(dataUri);
  const info = sniffImage(buf);
  if (!info) throw new ImageError(400, 'unsupported_type');
  if (!(info.width > 0 && info.height > 0)) throw new ImageError(400, 'invalid_image');

  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const existing = await NewsletterAsset.findOne({ sha256 }).lean();
  if (existing) return { image: serialize(existing), created: false };

  const key = buildKey(info.ext);
  try {
    await imageStorage.uploadBuffer(buf, info.type, key);
  } catch (err) {
    console.error('[newsletter images] upload failed:', err && err.message);
    throw new ImageError(502, 'storage_error');
  }

  try {
    const doc = await NewsletterAsset.create({
      key,
      filename: cleanFilename(filename, info.ext),
      contentType: info.type,
      bytes: buf.length,
      width: info.width,
      height: info.height,
      sha256,
      uploadedBy: String(by || '').slice(0, 320),
    });
    return { image: serialize(doc.toObject()), created: true };
  } catch (err) {
    // Same bytes uploaded at the same moment: keep the first, drop our copy.
    if (err && err.code === 11000) {
      imageStorage.deleteObject(key).catch(() => {});
      const winner = await NewsletterAsset.findOne({ sha256 }).lean();
      if (winner) return { image: serialize(winner), created: false };
    }
    imageStorage.deleteObject(key).catch(() => {});
    throw err;
  }
}

/** Newest first, 24 per page. */
async function list({ page = 1 } = {}) {
  const p = Math.min(Math.max(parseInt(page, 10) || 1, 1), 10000);
  const [rows, total] = await Promise.all([
    NewsletterAsset.find({})
      .sort({ createdAt: -1, _id: -1 })
      .skip((p - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .lean(),
    NewsletterAsset.countDocuments({}),
  ]);
  return {
    images: rows.map(serialize),
    pagination: { page: p, limit: PAGE_SIZE, total, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)) },
    storageEnabled: imageStorage.isEnabled(),
  };
}

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * Campaigns (any kind, any status except canceled) whose content contains the
 * image. Matched on the key path, so a URL minted under an older app domain
 * still counts.
 */
async function findUsage(key) {
  const filter = {
    status: { $ne: 'canceled' },
    content: { $regex: escapeRegex(`${IMAGE_ROUTE}${key}`) },
  };
  const [rows, count] = await Promise.all([
    NewsletterCampaign.find(filter, { name: 1, subject: 1, status: 1, kind: 1 })
      .sort({ updatedAt: -1 })
      .limit(USAGE_LIMIT)
      .lean(),
    NewsletterCampaign.countDocuments(filter),
  ]);
  return {
    count,
    campaigns: rows.map((c) => ({
      id: String(c._id),
      name: c.name || '',
      subject: c.subject || '',
      status: c.status,
      kind: c.kind || 'campaign',
    })),
  };
}

/**
 * Delete an image from storage and the library. Refused with 409 `in_use`
 * while a non-canceled campaign uses it, unless `force`.
 */
async function remove(id, { force = false } = {}) {
  const asset = await NewsletterAsset.findById(id).lean();
  if (!asset) throw new ImageError(404, 'not_found');

  const usage = await findUsage(asset.key);
  if (usage.count > 0 && !force) {
    const n = usage.count;
    throw new ImageError(
      409,
      'in_use',
      `This image is used in ${n} ${n === 1 ? 'campaign' : 'campaigns'}. Deleting it breaks the image there.`,
      { usage }
    );
  }

  if (!imageStorage.isEnabled()) throw new ImageError(503, 'storage_unavailable', 'File storage is not set up, so the image cannot be deleted now.');
  try {
    await imageStorage.deleteObject(asset.key);
  } catch (err) {
    if (!imageStorage.isNotFoundError(err)) {
      console.error('[newsletter images] delete failed:', err && err.message);
      throw new ImageError(502, 'delete_failed');
    }
  }
  const res = await NewsletterAsset.deleteOne({ _id: asset._id });
  return { deleted: res.deletedCount === 1, key: asset.key, usage };
}

module.exports = {
  upload,
  list,
  remove,
  findUsage,
  sniffImage,
  decodeDataUri,
  cleanFilename,
  buildKey,
  publicUrl,
  serialize,
  ImageError,
  MESSAGES,
  MAX_BYTES,
  PAGE_SIZE,
  KEY_PREFIX,
};
