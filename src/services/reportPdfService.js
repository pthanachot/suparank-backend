/**
 * Report → PDF rendering (Phase 14). Env-gated external, cloudflareService
 * style: puppeteer is an optional heavyweight — when it (or its browser
 * binary) is missing, isAvailable() is false and generatePdf throws a
 * 501-status error that the controller maps to a clean JSON response.
 *
 * Rendering strategy: mint a short-lived INTERNAL ReportShare token, point
 * headless Chrome at the frontend's public report page
 * (`${FRONTEND_URL}/r/<token>?pdf=1`), print to A4, delete the token.
 * The frontend page is the single source of report presentation — no
 * duplicate HTML template to keep in sync.
 *
 * Report Builder: with a `designId` the internal token carries the design,
 * so the page renders that layout. Its pages are sized by the design's own
 * format (the page emits `@page { size: Wpx Hpx; margin: 0 }`), so Chrome
 * gets a viewport of one page and prints with preferCSSPageSize instead of
 * forcing A4.
 *
 * Network (review fix): Chrome only ever talks to the frontend itself. A
 * design's image URLs only have to start with https://, and any editor can
 * place hundreds of them, so every render runs with request interception:
 *  - the frontend's own origin, data: and blob: URLs continue;
 *  - an https image on any other origin is fetched HERE, through the shared
 *    SSRF guard (fetchExternalImage: no private, loopback or link-local
 *    address, pinned DNS, every redirect hop checked again, image/* only,
 *    5 MB, 5 s), and Chrome gets the bytes; at most 50 per PDF. A body sent
 *    with no type or a generic binary type (S3 and GCS defaults) passes
 *    when its first bytes are a raster image, as Chrome renders it too;
 *  - everything else is aborted.
 * A design PDF waits for the HTML (domcontentloaded), then for the page's
 * own ready marker, which DesignReport sets once its images and fonts
 * settle (5 s caps): one image that never answers no longer holds the
 * render for the 60 s navigation timeout. The page of an AI Audit has the
 * same marker (printReady.ts) and the same wait. The classic page keeps
 * networkidle0 (the 5 s image fetch cap bounds it now). A puppeteer timeout
 * answers 504 with a clear message.
 *
 * Client Reports v3: generatePng renders ONE page of a design the same way
 * (same internal token, interception, ready marker and concurrency slot),
 * at deviceScaleFactor 2 with print media, and screenshots that page's
 * `.rb-print-page` box. Report images (/api/public/report-assets/...) are
 * same-origin through the frontend proxy, so they load like any page asset.
 */

const fs = require('fs');
const https = require('https');
const net = require('net');
const zlib = require('zlib');
const ReportShare = require('../models/ReportShare');
const reportService = require('./reportService');
const reportDesignService = require('./reportDesignService');
const { resolveAllowedAddresses, pinnedLookup } = require('./ssrfGuard');
const { appUrl, isConfigured } = require('../config/appUrl');
const { createPdfCapability } = require('./reportPdfCapability');

const INTERNAL_TOKEN_TTL_DAYS = 15 / (24 * 60); // 15 minutes
const NAV_TIMEOUT_MS = 60 * 1000;
const RENDER_STATE_TIMEOUT_MS = 30 * 1000;

// External images (review fix). Per image: https only on every hop, at most
// 3 redirects, an image/* type (or raster bytes sent untyped, see below), at
// most 5 MB, 5 s in all (DNS, redirects and body). Per PDF: at most 50
// distinct image URLs.
const EXTERNAL_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const EXTERNAL_IMAGE_TIMEOUT_MS = 5000;
const EXTERNAL_IMAGE_MAX_REDIRECTS = 3;
const MAX_EXTERNAL_IMAGES = 50;
const IMAGE_TYPE_RE = /^image\/[a-z0-9][a-z0-9.+-]*$/;
// Types that say nothing about the bytes: none at all, or the generic binary
// type an upload gets without one (S3 serves binary/octet-stream, GCS
// application/octet-stream). Chrome still renders a raster image sent this
// way, so the body's first bytes decide (sniffImageType). Never SVG: Chrome
// needs image/svg+xml for it.
const UNTYPED_IMAGE_TYPES = new Set(['', 'application/octet-stream', 'binary/octet-stream']);
// A picture of one page takes a second or two. Chrome itself waits three
// minutes before it gives up, and holds the render's slot for all of them.
const limits = { screenshotMs: 30 * 1000, closeMs: 5 * 1000 };
const PNG_FAILED_MESSAGE = 'The picture could not be made. Try again, or download the SVG.';
const PDF_TIMEOUT_MESSAGE = 'The PDF took too long to render. Try again in a minute.';

// Concurrency cap: each generatePdf spawns a full Chromium. Without a cap a
// client-role user firing parallel PDF requests can OOM the box. Saturated
// requests fail fast with 429 rather than queueing unboundedly.
const MAX_CONCURRENT_PDF = 2;
let _activePdfCount = 0;
// Renders whose file is ready and whose Chrome is just closing.
const _closing = new Set();

// Lazy require — puppeteer may not be installed/downloaded in every env.
let _puppeteer;
let _loadError = null;

function _loadPuppeteer() {
  if (_puppeteer !== undefined) return _puppeteer;
  try {
    // eslint-disable-next-line global-require
    _puppeteer = require('puppeteer');
  } catch (err) {
    _puppeteer = null;
    _loadError = err.message;
  }
  return _puppeteer;
}

/**
 * True when puppeteer is installed AND its browser binary exists on disk.
 * Async because puppeteer v22+ made executablePath() return a Promise
 * (it resolves the managed-browser cache lazily).
 */
async function isAvailable() {
  const puppeteer = _loadPuppeteer();
  if (!puppeteer) return false;
  try {
    const execPath =
      process.env.PUPPETEER_EXECUTABLE_PATH || (await puppeteer.executablePath());
    return typeof execPath === 'string' && execPath.length > 0 && fs.existsSync(execPath);
  } catch {
    return false;
  }
}

// Required for containerized deploys (Railway/Docker run as root without a
// usable sandbox; /dev/shm is tiny in containers). Shared by every render
// and the capability probe, so the probe starts Chrome the same way.
const LAUNCH_ARGS = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'];

// UX lane 2 (#1): can a PDF be made right now? One cached launch probe per
// process (reportPdfCapability). Every UI that offers Download PDF asks it.
const capability = createPdfCapability({
  isAvailable: () => isAvailable(),
  loadPuppeteer: () => _loadPuppeteer(),
  isConfigured: () => isConfigured(),
  launchArgs: LAUNCH_ARGS,
});

/** { available, checking, reason }: never throws, waits at most `waitMs` for the probe. */
function pdfStatus(opts) {
  return capability.status(opts);
}

function _unavailableError(detail) {
  const err = new Error(
    `PDF export is not available on this server${detail ? ` (${detail})` : ''}. ` +
      'Install puppeteer and its Chromium binary to enable it.'
  );
  err.status = 501;
  return err;
}

/** Puppeteer's TimeoutError: the navigation, or the page's ready marker. */
function _isTimeoutError(err) {
  return Boolean(err) && err.name === 'TimeoutError' && !err.status;
}

function _timeoutError(cause) {
  const err = new Error(PDF_TIMEOUT_MESSAGE, { cause });
  err.status = 504;
  return err;
}

/** The picture did not come: too slow, or Chrome's own refusal to take it. */
function _pictureError(cause) {
  const err = new Error(PNG_FAILED_MESSAGE, { cause });
  err.status = 504;
  err.code = 'png_failed';
  return err;
}

/** `promise`, or a rejection after `ms`. A late answer is dropped. */
function _within(promise, ms, what) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
  });
  promise.catch(() => {});
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Closes Chrome; one that does not answer is ended, so it holds no slot. */
async function _closeBrowser(browser) {
  try {
    await _within(browser.close(), limits.closeMs, 'browser close');
  } catch (err) {
    console.error('[reportPdf] browser close failed:', err.message);
    try {
      browser.process?.()?.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

// ─── Request interception (review fix) ──────────────────────────

/**
 * What the PDF's Chrome may do with one request (pure):
 *  - 'continue': the frontend's own origin (the page, its scripts, styles,
 *    fonts, data and same-origin images), and data: / blob: URLs;
 *  - 'fetch': an https image on another origin (fetchExternalImage);
 *  - 'abort': anything else (third-party scripts, frames, fetches, fonts,
 *    an http image, a URL that does not parse).
 * Chrome raises a new request for every redirect hop of a continued
 * request, so a same-origin URL that redirects elsewhere is classified
 * again at the hop.
 */
function classifyPdfRequest(rawUrl, resourceType, appOrigin) {
  const url = String(rawUrl || '');
  if (/^(data|blob):/i.test(url)) return 'continue';
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'abort';
  }
  if (appOrigin && u.origin === appOrigin) return 'continue';
  if (resourceType === 'image' && u.protocol === 'https:') return 'fetch';
  return 'abort';
}

/**
 * One PDF's external images: at most `max` distinct URLs are fetched, each
 * once (Chrome can ask twice for one image: ImageBlock's probe and its
 * <img>, or one logo on every page). get(url) returns that URL's fetch (a
 * promise, shared by every request for the URL), or null past the cap and
 * once closed.
 */
function createExternalImages({ fetchImage, max = MAX_EXTERNAL_IMAGES } = {}) {
  const loads = new Map();
  let closed = false;
  return {
    get(url) {
      if (closed) return null;
      if (loads.has(url)) return loads.get(url);
      if (loads.size >= max) return null;
      const load = Promise.resolve().then(() => fetchImage(url));
      load.catch(() => {}); // the request handler answers a failure; never unhandled
      loads.set(url, load);
      return load;
    },
    get size() {
      return loads.size;
    },
    close() {
      closed = true;
      loads.clear();
    },
  };
}

/**
 * The 'request' handler of one PDF render. Every intercepted request ends
 * in exactly one continue, respond or abort, also when something throws: a
 * request left unanswered would stall the render until its timeout. The
 * returned promise never rejects.
 */
function createPdfRequestHandler({ appOrigin, images }) {
  return async function onRequest(request) {
    let answered = false;
    const answer = async (act) => {
      if (answered) return;
      answered = true;
      try {
        await act();
      } catch {
        // The page closed or the request is gone: nothing left to answer.
      }
    };
    try {
      const url = request.url();
      const decision = classifyPdfRequest(url, request.resourceType(), appOrigin);
      if (decision === 'continue') {
        await answer(() => request.continue());
        return;
      }
      const load = decision === 'fetch' ? images.get(url) : null;
      if (!load) {
        await answer(() => request.abort('blockedbyclient'));
        return;
      }
      const image = await load;
      await answer(() => request.respond({ status: 200, contentType: image.contentType, body: image.body }));
    } catch {
      await answer(() => request.abort('failed'));
    }
  };
}

// ─── Guarded server-side image fetch (review fix) ───────────────

function _imageError(message) {
  const err = new Error(`PDF image refused: ${message}`);
  err.code = 'PDF_IMAGE';
  return err;
}

/** The body is over the byte cap (v3: the Figma import retries at scale 1). */
function _tooLargeImageError() {
  const err = _imageError('too large');
  err.tooLarge = true;
  return err;
}

/** A header's value as one lower-case string ('' when absent). */
function _headerOf(res, name) {
  const v = res && res.headers ? res.headers[name] : undefined;
  return (Array.isArray(v) ? v.join(', ') : String(v || '')).trim().toLowerCase();
}

function _httpsUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw _imageError('invalid URL');
  }
  if (url.protocol !== 'https:') throw _imageError('https only');
  return url;
}

/** Settles like `promise`, or rejects as soon as `signal` aborts. */
function _untilAborted(promise, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(_imageError('timed out or cancelled'));
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener('abort', stop, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', stop);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', stop);
        reject(err);
      }
    );
  });
}

/**
 * One GET to the hop's checked addresses only: the socket's lookup is
 * pinned to them (ssrfGuard.pinnedLookup), no connection pooling, the TLS
 * certificate checked against the host name. Resolves once the headers are in.
 */
function _requestImage(url, addresses, { httpsRequest, signal }) {
  const host = url.hostname.startsWith('[') && url.hostname.endsWith(']') ? url.hostname.slice(1, -1) : url.hostname;
  const request = httpsRequest || https.request;
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = request(
        {
          protocol: 'https:',
          hostname: host,
          port: url.port ? Number(url.port) : undefined,
          path: `${url.pathname}${url.search}`,
          method: 'GET',
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; SupaRankBot/1.0; report PDF)',
            Accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8',
            'Accept-Encoding': 'identity',
          },
          lookup: pinnedLookup(addresses),
          agent: false,
          signal,
          ...(net.isIP(host) ? {} : { servername: host }),
        },
        resolve
      );
    } catch (err) {
      reject(err);
      return;
    }
    req.on('error', reject);
    req.end();
  });
}

/** The body as bytes, at most maxBytes after decoding (a gzip/deflate/br body is decoded). */
async function _readImageBody(res, maxBytes) {
  const encoding = _headerOf(res, 'content-encoding');
  const identity = !encoding || encoding === 'identity';
  if (identity && Number(_headerOf(res, 'content-length') || 0) > maxBytes) throw _tooLargeImageError();
  let stream = res;
  if (!identity) {
    let decoder = null;
    if (encoding === 'gzip' || encoding === 'x-gzip') decoder = zlib.createGunzip();
    else if (encoding === 'deflate') decoder = zlib.createInflate();
    else if (encoding === 'br') decoder = zlib.createBrotliDecompress();
    if (!decoder) throw _imageError(`unknown content encoding ${encoding}`);
    res.on('error', (err) => decoder.destroy(err));
    stream = res.pipe(decoder);
  }
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) throw _tooLargeImageError();
      chunks.push(buf);
    }
  } finally {
    if (stream !== res) stream.destroy();
  }
  return Buffer.concat(chunks);
}

/** True when `buf` holds `latin1` (one char per byte) at `offset`. */
function _hasBytesAt(buf, offset, latin1) {
  return buf.length >= offset + latin1.length && buf.toString('latin1', offset, offset + latin1.length) === latin1;
}

// AVIF and HEIF: the image brands of an ISO BMFF ftyp box and their types.
const AVIF_BRANDS = new Set(['avif', 'avis']);
const HEIF_BRAND_TYPES = new Map([
  ['heic', 'image/heic'],
  ['heix', 'image/heic'],
  ['heim', 'image/heic'],
  ['heis', 'image/heic'],
  ['hevc', 'image/heic-sequence'],
  ['hevx', 'image/heic-sequence'],
  ['hevm', 'image/heic-sequence'],
  ['hevs', 'image/heic-sequence'],
  ['mif1', 'image/heif'],
  ['msf1', 'image/heif-sequence'],
]);
// An ftyp box is short: its size, type, major brand and minor version, then
// at most 32 compatible brands are read (a bound on the work, not a check).
const FTYP_SCAN_BYTES = 16 + 4 * 32;

/**
 * AVIF or HEIF: an ISO BMFF file that opens with an ftyp box naming an image
 * brand, as its major brand or a compatible one. An AVIF brand wins (an AVIF
 * file often lists mif1 too). A video (isom, mp41, qt) is not an image.
 */
function _isoBmffImageType(buf) {
  if (buf.length < 16 || !_hasBytesAt(buf, 4, 'ftyp')) return null;
  const end = Math.min(buf.readUInt32BE(0), buf.length, FTYP_SCAN_BYTES);
  if (end < 16) return null;
  const brands = [buf.toString('latin1', 8, 12)]; // the major brand; 12-16 is the minor version
  for (let i = 16; i + 4 <= end; i += 4) brands.push(buf.toString('latin1', i, i + 4));
  if (brands.some((brand) => AVIF_BRANDS.has(brand))) return 'image/avif';
  const heif = brands.find((brand) => HEIF_BRAND_TYPES.has(brand));
  return heif ? HEIF_BRAND_TYPES.get(heif) : null;
}

/**
 * The raster image type of a body, from its first bytes, or null. The
 * signatures are those of the WHATWG MIME Sniffing image table (PNG, JPEG,
 * GIF, WebP, ICO and CUR, BMP), plus the ftyp box of AVIF and HEIF. SVG is
 * text and never matches; nor does HTML, JSON or a video.
 */
function sniffImageType(body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
  if (_hasBytesAt(buf, 0, '\x89PNG\r\n\x1a\n')) return 'image/png';
  if (_hasBytesAt(buf, 0, '\xff\xd8\xff')) return 'image/jpeg';
  if (_hasBytesAt(buf, 0, 'GIF87a') || _hasBytesAt(buf, 0, 'GIF89a')) return 'image/gif';
  if (_hasBytesAt(buf, 0, 'RIFF') && _hasBytesAt(buf, 8, 'WEBPVP')) return 'image/webp';
  if (_hasBytesAt(buf, 0, '\x00\x00\x01\x00') || _hasBytesAt(buf, 0, '\x00\x00\x02\x00')) return 'image/x-icon';
  if (_hasBytesAt(buf, 0, 'BM')) return 'image/bmp';
  return _isoBmffImageType(buf);
}

/**
 * Fetch one external image for the PDF, server-side and guarded (the same
 * guard as the sitemap crawler and the brand voice draft):
 *  - https only, on every hop;
 *  - each hop's host resolved ONCE and every address checked
 *    (ssrfGuard.resolveAllowedAddresses: no private, loopback, link-local
 *    or blocked name), then connected through pinnedLookup, so the socket
 *    can only reach a checked address (no DNS rebinding);
 *  - at most 3 redirects, every hop checked again;
 *  - a 2xx with an image/* content type, at most 5 MB. With no type, or
 *    application/octet-stream or binary/octet-stream, the body's first bytes
 *    must be a raster image, and Chrome gets that type (sniffImageType);
 *  - 5 s in all, and stopped early by `deps.signal` (the render ended).
 * Throws on anything else; the caller aborts Chrome's request.
 * `deps` is the test seam: { resolver, httpsRequest, signal, timeoutMs, maxBytes }.
 * @returns {Promise<{ contentType: string, body: Buffer }>}
 */
async function fetchExternalImage(rawUrl, deps = {}) {
  const timeoutMs = deps.timeoutMs || EXTERNAL_IMAGE_TIMEOUT_MS;
  const maxBytes = deps.maxBytes || EXTERNAL_IMAGE_MAX_BYTES;
  // A plain timer (cleared once the fetch settles), so the cap holds even
  // when nothing else is pending.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const signal = deps.signal ? AbortSignal.any([deps.signal, deadline.signal]) : deadline.signal;
  let res = null;
  const work = (async () => {
    let current = String(rawUrl || '');
    for (let hop = 0; ; hop += 1) {
      const url = _httpsUrl(current);
      const target = await resolveAllowedAddresses(url.href, { resolver: deps.resolver, timeoutMs });
      if (signal.aborted) throw _imageError('timed out or cancelled');
      res = await _requestImage(url, target.addresses, { httpsRequest: deps.httpsRequest, signal });
      const status = res.statusCode || 0;
      const location = status >= 300 && status < 400 && res.headers ? res.headers.location : null;
      if (location) {
        res.destroy();
        res = null;
        if (hop >= EXTERNAL_IMAGE_MAX_REDIRECTS) throw _imageError('too many redirects');
        try {
          current = new URL(String(location), url).href;
        } catch {
          throw _imageError('bad redirect');
        }
        continue;
      }
      if (status < 200 || status >= 300) throw _imageError(`status ${status}`);
      const declared = _headerOf(res, 'content-type').split(';')[0].trim();
      const untyped = UNTYPED_IMAGE_TYPES.has(declared);
      if (!untyped && !IMAGE_TYPE_RE.test(declared)) throw _imageError('not an image');
      const body = await _readImageBody(res, maxBytes);
      const contentType = untyped ? sniffImageType(body) : declared;
      if (!contentType) throw _imageError('not an image');
      return { contentType, body };
    }
  })();
  work.catch(() => {}); // settled through _untilAborted; a late failure is never unhandled
  try {
    return await _untilAborted(work, signal);
  } finally {
    clearTimeout(timer);
    if (res) res.destroy();
  }
}

/**
 * Render a report snapshot to a PDF Buffer. Always closes the browser and
 * always deletes the internal share row, even on failure.
 * Throws err.status=501 when puppeteer is unavailable / FRONTEND_URL is not
 * configured, 429 when the concurrency cap is saturated, 503 when the
 * report page renders its error state (never a silent broken PDF), and 504
 * when the page did not load or mark itself ready in time (a puppeteer
 * TimeoutError, never an unexplained 500).
 * `designId` (optional, already validated against the report's workspace by
 * the caller) prints that Report Builder design.
 * `frozen` (crq wave 2, the PUBLIC PDF of a monthly email's link only):
 * { doc, note, at } the link froze when the email went out. It is copied
 * onto the internal row, so the page prints that state (pages sized by the
 * frozen doc), never later edits. The signed-in editor PDF passes none and
 * prints the live draft on purpose.
 */
async function generatePdf(reportId, { designId = null, frozen = null } = {}) {
  const frozenState = frozen && typeof frozen === 'object' && !Array.isArray(frozen) ? frozen : null;
  let format = null;
  if (frozenState) {
    // The frozen doc decides (null = the classic A4 layout was sent).
    const doc = frozenState.doc && typeof frozenState.doc === 'object' ? frozenState.doc : null;
    if (doc) format = () => _docFormat(doc);
  } else if (designId) {
    // Report Builder: the design's page size, looked up in the share's
    // workspace (the same tenant check the public page applies). A design
    // deleted meanwhile has no format: the page then refuses (410) and
    // the render fails with 503.
    format = (share) => reportDesignService.getDesignFormat(designId, share.workspaceId);
  }
  return _withPdfSlot(() =>
    _generatePdf({
      // Internal 15-minute token so the headless browser can load the page
      // without auth. Marked internal so it never shows up as a "shared"
      // state and survives share revocation semantics.
      mint: () =>
        reportService.createShare(reportId, {
          ttlDays: INTERNAL_TOKEN_TTL_DAYS,
          internal: true,
          ...(designId ? { designId } : {}),
          ...(frozenState ? { frozen: frozenState } : {}),
        }),
      format,
    })
  );
}

/**
 * Client Reports v3: one page of a design as a PNG (2x). `designId` is
 * required (already validated against the report's workspace by the
 * caller). `pageNumber` (1-based) is the page's position among the PRINTED
 * pages, the nth `.rb-print-page` (the print leaves out pages with no data
 * this month, and the editor's Export menu counts the same way with
 * emptiness.visiblePageIndexes on the same month). Past the last printed
 * page: 404 page_not_found. A picture that does not come within 30 seconds:
 * 504 png_failed. Same errors, cap and cleanup as generatePdf otherwise.
 */
async function generatePng(reportId, { designId, pageNumber = 1 } = {}) {
  if (!designId) {
    const err = new Error('Choose a report design to export a page.');
    err.status = 400;
    throw err;
  }
  return _withPdfSlot(() =>
    _generatePdf({
      mint: () => reportService.createShare(reportId, { ttlDays: INTERNAL_TOKEN_TTL_DAYS, internal: true, designId }),
      format: (share) => reportDesignService.getDesignFormat(designId, share.workspaceId),
      png: { pageNumber: Number.isInteger(pageNumber) && pageNumber >= 1 ? pageNumber : 1 },
    })
  );
}

/** 404 for a page number past the last printed page. */
function pageNotFoundError() {
  const err = new Error('This page is not in the report.');
  err.status = 404;
  err.code = 'page_not_found';
  return err;
}

/** A doc's page format (a known one, else the default). */
function _docFormat(doc) {
  const f = doc && typeof doc.format === 'string' ? doc.format : undefined;
  return typeof f === 'string' && Object.prototype.hasOwnProperty.call(reportDesignService.FORMATS, f)
    ? f
    : reportDesignService.DEFAULT_FORMAT;
}

/**
 * crq (M17): the PDF of a DESIGN link (what the client sees on it: the
 * published layout, month and note). Mints an INTERNAL design-kind token
 * (same design and workspace, 15 minutes, no password) so the renderer
 * loads the published state, and sizes the pages by the PUBLISHED doc's
 * format. `shareLean` = { workspaceId, organizationId, designId } of the
 * client's link. Same errors, cap and cleanup as generatePdf.
 */
async function generateDesignLinkPdf(shareLean) {
  return _withPdfSlot(() =>
    _generatePdf({
      mint: () => reportService.createInternalDesignShare(shareLean),
      format: async () => {
        const found = await reportDesignService.getPublishedForShare(shareLean.designId, shareLean.workspaceId);
        const f = found && found.published && found.published.doc ? found.published.doc.format : undefined;
        if (!found || !found.published) return null;
        return typeof f === 'string' && Object.prototype.hasOwnProperty.call(reportDesignService.FORMATS, f)
          ? f
          : reportDesignService.DEFAULT_FORMAT;
      },
    })
  );
}

/**
 * AI Audits: the PDF of one finished audit, printed from its own public page
 * (/audit/r/<token>). `rawToken` is the audit's report token, already checked
 * by the caller (services/visibilityAudit/pdf), so no internal ReportShare is
 * made. Prints A4 like the classic report. Same errors, cap and cleanup as
 * generatePdf.
 */
async function generateAuditPdf({ rawToken }) {
  return _withPdfSlot(() =>
    _generatePdf({
      mint: async () => ({ share: null, rawToken }),
      path: (token) => `/audit/r/${encodeURIComponent(token)}?pdf=1`,
      marksPainted: true,
    })
  );
}

/**
 * The concurrency cap and the timeout mapping around one render. `render`
 * answers { file, closed }: the file is given at once, the place stays taken
 * until Chrome is gone.
 */
async function _withPdfSlot(render) {
  // A place that is about to be free is not "busy".
  while (_activePdfCount >= MAX_CONCURRENT_PDF && _closing.size > 0) await Promise.race(_closing);
  if (_activePdfCount >= MAX_CONCURRENT_PDF) {
    const err = new Error('PDF generation busy. Try again shortly.');
    err.status = 429;
    throw err;
  }
  _activePdfCount++;
  let closing = null;
  try {
    const { file, closed } = await render();
    closing = closed.finally(() => { _closing.delete(closing); _activePdfCount--; });
    _closing.add(closing);
    return file;
  } catch (err) {
    // The browser and the internal token are already cleaned up here.
    if (_isTimeoutError(err)) {
      console.warn('[reportPdf] render timed out:', err.message);
      throw _timeoutError(err);
    }
    throw err;
  } finally {
    if (!closing) _activePdfCount--;
  }
}

/**
 * One render. `mint()` makes the internal token ({ share, rawToken });
 * `format(share)` (optional) answers the design's page format, or null for
 * the classic A4 page. `png` (v3, { pageNumber }): screenshot that printed
 * design page at 2x instead of printing a PDF. `path(rawToken)` (optional):
 * another page of the app than /r/<token>; its `mint` may answer share null.
 * `marksPainted`: that page marks itself ready once its images and fonts are
 * there. Answers { file, closed }; `closed` never rejects.
 */
async function _generatePdf({ mint, format = null, png = null, path = (token) => `/r/${token}?pdf=1`, marksPainted = false }) {
  if (!(await isAvailable())) throw _unavailableError(_loadError);
  const puppeteer = _loadPuppeteer();

  // Refuse to silently guess the origin — an unconfigured host would render
  // somebody's dev box (or nothing) into the PDF. This gates on "was an origin
  // explicitly configured", not on one specific var, so APP_URL satisfies it too.
  if (!isConfigured()) {
    const err = new Error(
      'PDF export is not configured on this server: neither APP_URL nor FRONTEND_URL is set.'
    );
    err.status = 501;
    throw err;
  }
  const baseUrl = appUrl();
  let appOrigin;
  try {
    appOrigin = new URL(baseUrl).origin;
  } catch {
    const err = new Error('PDF export is not configured on this server: APP_URL is not a valid URL.');
    err.status = 501;
    throw err;
  }

  // This render's external images (review fix): fetched through the SSRF
  // guard, at most MAX_EXTERNAL_IMAGES, and stopped when the render ends.
  const renderAbort = new AbortController();
  const images = createExternalImages({
    fetchImage: (url) => fetchExternalImage(url, { signal: renderAbort.signal }),
  });
  const onRequest = createPdfRequestHandler({ appOrigin, images });

  // Chrome starts while the link is made: neither needs the other.
  const launching = Promise.resolve().then(() => puppeteer.launch({ headless: true, args: LAUNCH_ARGS }));
  launching.catch(() => {}); // told below, after the errors of the link

  let share = null;
  /** Ends the render. The link is gone when this answers; { closed } says when Chrome is. */
  const cleanUp = async () => {
    // Stop any image fetch still running; its request is answered (or the
    // page is gone) and nothing is left holding a socket.
    renderAbort.abort();
    images.close();
    const closed = launching.then(_closeBrowser, () => {});
    // Best-effort: the TTL index is the backstop if this delete fails
    if (share) {
      try {
        await ReportShare.deleteOne({ _id: share._id });
      } catch (err) {
        console.error('[reportPdf] internal share cleanup failed:', err.message);
      }
    }
    return { closed };
  };

  let file;
  try {
    const minted = await mint();
    share = minted.share;
    const { rawToken } = minted;
    // Report Builder: one design page per viewport (null = classic A4).
    let designPage = null;
    if (format) {
      const f = await format(share);
      if (f) designPage = reportDesignService.pageSize(f);
    }
    if (png && !designPage) {
      // The design was deleted meanwhile: nothing to screenshot.
      const err = new Error('Design not found');
      err.status = 404;
      throw err;
    }

    let browser;
    try {
      browser = await launching;
      capability.record(true);
    } catch (err) {
      // Maybe passing: drop the cached answer so the next status call
      // probes again (a probe that fails then turns the PDF items off).
      capability.renderLaunchFailed();
      throw _unavailableError(`browser launch failed: ${err.message}`);
    }

    const page = await browser.newPage();
    // Before the first request: Chrome reaches only the frontend; images
    // elsewhere come through the guarded fetch; the rest is refused. The
    // handler answers every request exactly once and never rejects.
    page.on('request', (request) => {
      onRequest(request).catch(() => {});
    });
    await page.setRequestInterception(true);
    if (designPage) {
      // One design page per viewport, so the layout renders at 1:1 (a PNG
      // at 2x device pixels, with print media like the PDF).
      await page.setViewport(
        png
          ? { width: designPage.width, height: designPage.height, deviceScaleFactor: 2 }
          : { width: designPage.width, height: designPage.height }
      );
      if (png) await page.emulateMediaType('print');
    }
    await page.goto(`${baseUrl}${path(rawToken)}`, {
      // A design marks itself ready only once its images and fonts settle
      // (5 s caps), so waiting for an idle network here would let one image
      // that never answers hold the render for the full timeout. The
      // classic page marks itself ready at once, so it keeps networkidle0.
      waitUntil: designPage || marksPainted ? 'domcontentloaded' : 'networkidle0',
      timeout: NAV_TIMEOUT_MS,
    });

    // The page sets data-report-state="ready" once the report rendered and
    // "error" on the invalid-link card — this selector is the real render
    // signal (networkidle0 alone can't tell a report from an error card).
    await page.waitForSelector('[data-report-state]', {
      timeout: RENDER_STATE_TIMEOUT_MS,
    });
    const reportState = await page.$eval('[data-report-state]', (el) =>
      el.getAttribute('data-report-state')
    );
    if (reportState !== 'ready') {
      const err = new Error(
        `Report page failed to render (state: ${reportState || 'unknown'}). ` +
          'The share token may be invalid or the report data failed to load.'
      );
      err.status = 503;
      throw err;
    }

    if (png) {
      const boxes = await page.$$('.rb-print-page');
      const box = boxes[png.pageNumber - 1];
      if (!box) throw pageNotFoundError();
      try {
        file = Buffer.from(await _within(box.screenshot({ type: 'png', omitBackground: false }), limits.screenshotMs, 'the picture'));
      } catch (err) {
        console.warn('[reportPdf] no picture:', err.message);
        throw _pictureError(err);
      }
    } else {
      // A design sizes its own pages through @page CSS (Chrome's A4 is
      // 793.7 x 1122.5 CSS px, so forcing 'A4' would shift every page).
      file = Buffer.from(designPage
        ? await page.pdf({ printBackground: true, preferCSSPageSize: true })
        : await page.pdf({ format: 'A4', printBackground: true }));
    }
  } catch (err) {
    await (await cleanUp()).closed;
    throw err;
  }
  return { file, closed: (await cleanUp()).closed };
}

module.exports = {
  isAvailable,
  pdfStatus,
  // The shared capability (tests reset or record through it).
  _pdfCapability: capability,
  LAUNCH_ARGS,
  // The lazy puppeteer require, shared with reportImportService (PDF import).
  _loadPuppeteer,
  generatePdf,
  generateDesignLinkPdf,
  generateAuditPdf,
  generatePng,
  pageNotFoundError,
  // Request interception and the guarded image fetch, for unit tests.
  classifyPdfRequest,
  createExternalImages,
  createPdfRequestHandler,
  fetchExternalImage,
  sniffImageType,
  EXTERNAL_IMAGE_MAX_BYTES,
  EXTERNAL_IMAGE_TIMEOUT_MS,
  EXTERNAL_IMAGE_MAX_REDIRECTS,
  MAX_EXTERNAL_IMAGES,
  PDF_TIMEOUT_MESSAGE,
  PNG_FAILED_MESSAGE,
  // Test seam: tests shorten the waits, the app never does.
  _limits: limits,
};
