'use strict';

/**
 * Publish: turn the image tokens of a rendered body (render.js, "sr-img:N")
 * into bytes or a public URL, and write the final URLs back (SPEC D12).
 *
 * A stored img src takes one of five forms (research code-content-and-outcomes
 * section 5), and every one is handled here:
 *   /api/b2-image/<key>   our private bucket: bytes through imageStorage, and
 *                         the public form ${appUrl()}/api/b2-image/<key>
 *   data:image/...        decoded here (size capped)
 *   legacy public B2 URL  mapped to the /api/b2-image form (migratePublicUrl)
 *   writing-engine URL    usually loopback or a private host: refused by the
 *                         SSRF guard and skipped with a reason
 *   external http(s)      fetched through the SSRF guard: every hop resolved
 *                         once, checked and pinned, 15 s, 10 MB
 * A failed image is skipped with a plain reason. It never fails the publish.
 */

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const net = require('net');
const { resolveAllowedAddresses, pinnedLookup } = require('../ssrfGuard');
const { appUrl } = require('../../config/appUrl');
const { parseFragment, serializeNodes, MAX_IMAGES } = require('./render');
const { _internals: publishHttp } = require('./http');

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 3;
const B2_PREFIX = '/api/b2-image/';

const MIME_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
};
const EXT_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml' };

const REASON = {
  empty: 'The image has no address.',
  notAbsolute: 'The image address is not a full web address.',
  storageOff: 'Image storage is not set up, so this image could not be read.',
  storageRead: 'The image could not be read from our image storage.',
  badKey: 'The image address does not point to an article image.',
  tooLarge: 'The image is larger than 10 MB.',
  notImage: 'The file is not a supported image type.',
  badData: 'The embedded image data is not valid.',
  privateHost: 'The image is on a private or local address that your site cannot reach.',
  engineHost: 'The image was never copied to our image storage. Open the article and save it again.',
  fetchFailed: 'The image could not be downloaded.',
  timeout: 'The image took too long to download.',
  limit: `Only the first ${MAX_IMAGES} images are sent.`,
};

/* ── Test seams ──────────────────────────────────────────────────────────── */

const defaultDeps = {
  fetchImpl: null, // null = pinned http(s) request (pinnedRequest below)
  resolver: undefined, // ssrfGuard's default (real DNS)
  imageStorage: null, // lazy require('../imageStorage')
  appUrl: () => appUrl(),
  timeoutMs: FETCH_TIMEOUT_MS,
};
let deps = { ...defaultDeps };

/** Inject { fetchImpl, resolver, imageStorage, appUrl, timeoutMs } (tests only). */
function __setTestDeps(overrides = {}) { deps = { ...deps, ...overrides }; }
function __resetTestDeps() { deps = { ...defaultDeps }; }

function storage() {
  // Lazy: imageStorage builds its S3 client at load when B2 is configured.
  return deps.imageStorage || require('../imageStorage');
}

/* ── Small helpers ───────────────────────────────────────────────────────── */

function tokenIndex(token) {
  const m = /^sr-img:(\d+)$/.exec(String(token || ''));
  return m ? Number(m[1]) : null;
}

function slugifyName(s) {
  return String(s || '')
    .normalize('NFKD').replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
}

/** "best-crm-dashboard.png" from the alt text, else "image-3.png". */
function filenameFor(image, mime) {
  const ext = MIME_EXT[mime] || 'bin';
  const idx = tokenIndex(image && image.token);
  const base = slugifyName(image && image.alt) || (idx === null ? 'image' : `image-${idx + 1}`);
  return `${base}.${ext}`;
}

/** The image type from the first bytes. SVG is markup, so it is checked by text. */
function sniffMime(buf) {
  if (!buf || buf.length < 4) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length >= 12 && buf.slice(4, 8).toString('ascii') === 'ftyp' && /^avi[fs]$/.test(buf.slice(8, 12).toString('ascii'))) return 'image/avif';
  const head = buf.slice(0, 512).toString('utf8').replace(/^﻿/, '').trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  return '';
}

function result(fields) {
  return { bytes: null, mime: '', publicUrl: null, skipped: null, hash: null, ...fields };
}

function skipped(reason) {
  return result({ skipped: reason });
}

/**
 * The checked bytes and their type: the content decides the type, and an
 * SVG is cleaned the same way as on upload (imageStorage) or refused.
 */
function checkedImage(bytes, declaredMime) {
  if (!bytes || bytes.length === 0) return { error: REASON.notImage };
  if (bytes.length > MAX_IMAGE_BYTES) return { error: REASON.tooLarge };
  const declared = String(declaredMime || '').split(';')[0].trim().toLowerCase();
  const sniffed = sniffMime(bytes);
  const mime = sniffed || (declared === 'image/svg+xml' ? declared : '');
  if (!MIME_EXT[mime]) return { error: REASON.notImage };
  if (mime !== 'image/svg+xml') return { bytes, mime };
  try {
    const clean = storage().prepareImageForStorage(bytes, 'image/svg+xml');
    return { bytes: clean.buffer, mime: 'image/svg+xml' };
  } catch {
    return { error: REASON.notImage };
  }
}

function withBytes(bytes, declaredMime, publicUrl) {
  const c = checkedImage(bytes, declaredMime);
  if (c.error) return skipped(c.error);
  return result({
    bytes: c.bytes,
    mime: c.mime,
    publicUrl,
    hash: crypto.createHash('sha256').update(c.bytes).digest('hex'),
  });
}

/* ── Source forms ────────────────────────────────────────────────────────── */

function fromDataUri(src, maxBytes) {
  const m = /^data:([^;,]*)((?:;[^;,]*)*),([\s\S]*)$/i.exec(src);
  if (!m || !/^image\//i.test(m[1])) return skipped(REASON.badData);
  const isBase64 = /;base64/i.test(m[2]);
  const payload = m[3];
  // Refuse before decoding: the decoded size is about 3/4 of the base64 text.
  const estimate = isBase64 ? Math.floor(payload.replace(/\s+/g, '').length * 3 / 4) : payload.length;
  if (estimate > maxBytes + 3) return skipped(REASON.tooLarge);
  let bytes;
  try {
    bytes = isBase64 ? Buffer.from(payload.replace(/\s+/g, ''), 'base64') : Buffer.from(decodeURIComponent(payload), 'utf8');
  } catch {
    return skipped(REASON.badData);
  }
  if (bytes.length > maxBytes) return skipped(REASON.tooLarge);
  return withBytes(bytes, m[1], null);
}

async function fromB2Path(path, maxBytes) {
  const store = storage();
  const key = path.slice(B2_PREFIX.length).split(/[?#]/)[0];
  if (!store.isServableImageKey(key)) return skipped(REASON.badKey);
  if (!store.isEnabled()) return skipped(REASON.storageOff);
  let bytes;
  try {
    bytes = await store.getObjectBuffer(key, maxBytes);
  } catch (err) {
    return skipped(/too large/i.test(String(err && err.message)) ? REASON.tooLarge : REASON.storageRead);
  }
  const ext = (/\.([a-z0-9]+)$/i.exec(key) || [])[1];
  return withBytes(bytes, EXT_MIME[String(ext || '').toLowerCase()] || '', `${deps.appUrl()}${B2_PREFIX}${key}`);
}

class ImageFetchError extends Error {
  constructor(reason, message) {
    super(message || reason);
    this.reason = reason;
  }
}

/**
 * One GET to the checked addresses only. Resolves once the headers are in.
 * `mapped` ({ host, port }, PUBLISH_TEST_HOST_MAP only) connects over plain
 * http to that fake and keeps the original Host header, like siteFetch.
 */
function pinnedRequest(url, { lookup, connectHost, signal, mapped = null }) {
  const isHttps = !mapped && url.protocol === 'https:';
  const request = isHttps ? https.request : http.request;
  return new Promise((resolve, reject) => {
    const req = request({
      protocol: mapped ? 'http:' : url.protocol,
      hostname: connectHost,
      port: mapped ? mapped.port : url.port ? Number(url.port) : undefined,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: { Accept: 'image/*', 'User-Agent': 'SupaRank-Publisher/1.0', Host: url.host },
      lookup,
      agent: false,
      signal,
      ...(isHttps && !net.isIP(connectHost) ? { servername: connectHost } : {}),
    }, (res) => resolve({
      status: res.statusCode || 0,
      headers: { get: (n) => { const v = res.headers[String(n).toLowerCase()]; return Array.isArray(v) ? v[0] : (v == null ? null : String(v)); } },
      body: res,
    }));
    req.on('error', reject);
    req.end();
  });
}

/** Read at most maxBytes from a web stream, a Node stream or arrayBuffer(). */
async function readCapped(res, maxBytes) {
  const body = res.body;
  const chunks = [];
  let total = 0;
  const push = (value) => {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    total += buf.length;
    if (total > maxBytes) throw new ImageFetchError(REASON.tooLarge);
    chunks.push(buf);
  };
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        push(value);
      }
    } catch (err) {
      try { await reader.cancel(); } catch { /* already closing */ }
      throw err;
    }
  } else if (body && typeof body[Symbol.asyncIterator] === 'function') {
    try {
      for await (const value of body) push(value);
    } catch (err) {
      if (typeof body.destroy === 'function') body.destroy();
      throw err;
    }
  } else if (typeof res.arrayBuffer === 'function') {
    push(Buffer.from(await res.arrayBuffer()));
  }
  return Buffer.concat(chunks, total);
}

/** SPEC D20 test seam: PUBLISH_TEST_ALLOW_LOOPBACK=1 lets a fake server on
 *  loopback serve images. Never honoured in production. */
function loopbackAllowed() {
  return process.env.NODE_ENV !== 'production' && process.env.PUBLISH_TEST_ALLOW_LOOPBACK === '1';
}

function loopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost') return '127.0.0.1';
  if ((net.isIP(h) === 4 && h.startsWith('127.')) || h === '::1') return h;
  return null;
}

/**
 * SPEC D20 test seam, as in http.js siteFetch: PUBLISH_TEST_HOST_MAP maps a
 * fake image host to a local 'ip:port' ({ host, port }), or null. Never in
 * production (testHostMap returns null there).
 */
function mappedHost(hostname) {
  const map = publishHttp.testHostMap();
  const target = map && map[publishHttp.normHost(hostname)];
  const m = target && /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(target);
  return m ? { host: m[1], port: Number(m[2]) } : null;
}

/** Resolve one hop through the guard. A refused host is a skip reason, not an error. */
async function checkHop(urlStr, { isEngine }) {
  const loop = loopbackAllowed() ? loopbackHost(new URL(urlStr).hostname) : null;
  if (loop) return { host: loop, addresses: null };
  try {
    const checked = await resolveAllowedAddresses(urlStr, { resolver: deps.resolver });
    return checked;
  } catch (err) {
    if (err && err.code === 'SSRF_DNS') throw new ImageFetchError(REASON.fetchFailed, 'dns');
    throw new ImageFetchError(isEngine ? REASON.engineHost : REASON.privateHost, 'blocked');
  }
}

/** Let go of a body we will not read, so its socket is freed. */
function discard(res) {
  const body = res && res.body;
  if (!body) return;
  if (typeof body.resume === 'function') body.resume();
  else if (typeof body.cancel === 'function') body.cancel().catch(() => {});
}

async function fetchExternal(src, maxBytes, { isEngine }) {
  // A ref'd timer (not AbortSignal.timeout, whose timer is unref'd): a
  // stalled download must end as "too slow", whatever else keeps the
  // process alive.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new ImageFetchError(REASON.timeout)), deps.timeoutMs);
  const signal = controller.signal;
  let current = src;
  try {
    for (let hop = 0; ; hop++) {
      const url = new URL(current);
      // Every hop, redirects included, goes through the guard again.
      const mapped = deps.fetchImpl ? null : mappedHost(url.hostname);
      const checked = mapped ? { host: mapped.host, addresses: null } : await checkHop(url.href, { isEngine });
      const res = deps.fetchImpl
        ? await deps.fetchImpl(url.href, { redirect: 'manual', signal, headers: { Accept: 'image/*' } })
        : await pinnedRequest(url, { lookup: checked.addresses ? pinnedLookup(checked.addresses) : undefined, connectHost: checked.host, signal, mapped });
      if (res.status < 200 || res.status >= 300) discard(res);
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc || hop >= MAX_REDIRECTS) throw new ImageFetchError(REASON.fetchFailed, 'redirects');
        const next = new URL(loc, url);
        if (next.protocol !== 'https:' && next.protocol !== 'http:') throw new ImageFetchError(REASON.fetchFailed, 'scheme');
        // An https image never drops to http.
        if (url.protocol === 'https:' && next.protocol !== 'https:') throw new ImageFetchError(REASON.fetchFailed, 'downgrade');
        current = next.href;
        continue;
      }
      if (res.status < 200 || res.status >= 300) throw new ImageFetchError(REASON.fetchFailed, `status ${res.status}`);
      const declared = Number(res.headers.get('content-length'));
      if (declared && declared > maxBytes) throw new ImageFetchError(REASON.tooLarge);
      const bytes = await readCapped(res, maxBytes);
      return withBytes(bytes, res.headers.get('content-type'), src);
    }
  } catch (err) {
    if (signal.aborted) return skipped(REASON.timeout);
    if (err instanceof ImageFetchError) return skipped(err.reason);
    return skipped(REASON.fetchFailed);
  } finally {
    clearTimeout(timer);
  }
}

/** The engine's image path (imageStorage ENGINE_IMAGE_PATH_PREFIX + its file
 *  names). Only the skip reason depends on it, so the path is enough: the
 *  origin check would load the engine client module for nothing. */
function looksLikeEngineUrl(src) {
  try {
    return new URL(src).pathname.startsWith('/api/images/img_');
  } catch {
    return false;
  }
}

/* ── Public API ──────────────────────────────────────────────────────────── */

/** The bytes and URL for one src, without the per-image file name. */
async function resolveSource(src, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  const s = String(src || '').trim();
  if (!s) return skipped(REASON.empty);
  try {
    if (/^data:/i.test(s)) return fromDataUri(s, maxBytes);
    if (s.startsWith(B2_PREFIX)) return await fromB2Path(s, maxBytes);
    const migrated = storage().migratePublicUrl(s);
    if (migrated) return await fromB2Path(migrated, maxBytes);
    if (/^https?:\/\//i.test(s)) return await fetchExternal(s, maxBytes, { isEngine: looksLikeEngineUrl(s) });
    return skipped(REASON.notAbsolute);
  } catch {
    return skipped(REASON.fetchFailed);
  }
}

/**
 * Resolve one image entry of renderForCms (images[] or featuredImage).
 * Never throws.
 * @returns {Promise<{ bytes: Buffer|null, mime: string, filename: string|null, publicUrl: string|null, skipped: string|null, hash: string|null }>}
 *   hash = sha256 of the bytes (the mediaMap key of SPEC D12), null when skipped.
 */
async function resolveImage(image, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  // ctx also carries workspaceId and contentNumber; only ensurePublicUrl needs them.
  const r = await resolveSource(image && image.src, { maxBytes });
  return { ...r, filename: r.skipped ? null : filenameFor(image, r.mime) };
}

/**
 * A public URL for a resolved image: the one it has, or the bytes uploaded
 * to SupaRank storage (B2) when it is enabled. null when neither works.
 */
async function ensurePublicUrl(resolved, { workspaceId, contentNumber } = {}) {
  if (!resolved || resolved.skipped) return null;
  if (resolved.publicUrl) return resolved.publicUrl;
  if (!resolved.bytes) return null;
  const store = storage();
  if (!store.isEnabled() || !workspaceId || contentNumber == null) return null;
  try {
    const path = await store.uploadImage(resolved.bytes, resolved.mime, String(workspaceId), contentNumber);
    resolved.publicUrl = `${deps.appUrl()}${path}`;
    return resolved.publicUrl;
  } catch {
    return null;
  }
}

/**
 * The payload images of SPEC section 4: each entry gets a memoized
 * resolve() (same src = one download) and ensurePublicUrl(). Entries past
 * MAX_IMAGES resolve as skipped.
 */
function makeImageResolvers(images, ctx = {}) {
  const sources = new Map(); // src -> Promise<core result>
  const uploads = new Map(); // src -> Promise<publicUrl|null>
  const coreFor = (src) => {
    if (!sources.has(src)) sources.set(src, resolveSource(src, { maxBytes: ctx.maxBytes || MAX_IMAGE_BYTES }));
    return sources.get(src);
  };
  return (Array.isArray(images) ? images : []).filter(Boolean).map((img, i) => {
    const overLimit = i >= MAX_IMAGES;
    const src = String(img.src || '').trim();
    const resolve = async () => {
      if (overLimit) return { ...skipped(REASON.limit), filename: null };
      const core = await coreFor(src);
      return { ...core, filename: core.skipped ? null : filenameFor(img, core.mime) };
    };
    const publicUrl = async () => {
      if (overLimit) return null;
      if (!uploads.has(src)) uploads.set(src, coreFor(src).then((core) => ensurePublicUrl(core, ctx)));
      return uploads.get(src);
    };
    return { ...img, resolve, ensurePublicUrl: publicUrl };
  });
}

function removeNode(node) {
  const parent = node.parent;
  const list = parent ? parent.children : null;
  if (!list) return null;
  const at = list.indexOf(node);
  if (at >= 0) list.splice(at, 1);
  return parent;
}

function isBlankContainer(node) {
  return (node.children || []).every((c) => c.type === 'text' && !String(c.data || '').trim());
}

/**
 * Replace the sr-img tokens with final URLs.
 * @param {string} html the body from renderForCms (or an adapter's copy of it)
 * @param {Object<string, { url: string, alt?: string }|null>} map token -> final image; null or missing = left out
 * @returns {string} the body; a left-out image goes with its <figure> (and an empty alignment wrapper)
 */
function finalizeHtml(html, map = {}) {
  if (!html || !/sr-img:/.test(html)) return html || '';
  const root = { type: 'root', children: parseFragment(html) };
  const fixParents = (node) => (node.children || []).forEach((c) => { c.parent = node; fixParents(c); });
  fixParents(root);

  const imgs = [];
  const collect = (node) => (node.children || []).forEach((c) => {
    if (c.type === 'tag' && c.name === 'img' && /^sr-img:/.test(String((c.attribs || {}).src || ''))) imgs.push(c);
    collect(c);
  });
  collect(root);

  for (const img of imgs) {
    const entry = map[img.attribs.src];
    const url = entry && typeof entry.url === 'string' ? entry.url.trim() : '';
    if (url && /^(https?:)?\/\//i.test(url)) {
      img.attribs.src = url;
      if (typeof entry.alt === 'string') img.attribs.alt = entry.alt;
      continue;
    }
    let target = img;
    if (img.parent && img.parent.name === 'figure') target = img.parent;
    const parent = removeNode(target);
    if (parent && parent.type === 'tag' && parent.name === 'div' && isBlankContainer(parent)) removeNode(parent);
  }
  return serializeNodes(root.children, { bareBooleans: true });
}

module.exports = {
  resolveImage,
  ensurePublicUrl,
  makeImageResolvers,
  finalizeHtml,
  sniffMime,
  filenameFor,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  FETCH_TIMEOUT_MS,
  REASON,
  __setTestDeps,
  __resetTestDeps,
};
