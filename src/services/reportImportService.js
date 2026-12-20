/**
 * Import a PDF or a Word file into a report (Dec 20, SPEC-ASSETS sections 3
 * and 4, lane ASSETS-BE). Free: no AI model, no credits, no paid API.
 *
 * PDF (importPdf): each page becomes one report image (ReportAsset kind
 * 'page'), so the browser can add one report page per PDF page with the
 * image as page art. It looks exactly like the original (Canva, Google
 * Slides, last month's report).
 *  - Rendering: puppeteer's Chrome (the PDF export's dependency, checked
 *    with reportPdfService.isAvailable) runs pdf.js v2.0.550 from
 *    pdf-parse's bundle. ALWAYS isEvalSupported: false (CVE-2024-4367: that
 *    build compiles font glyphs with new Function otherwise). The page is
 *    network-dead: about:blank, request interception aborting every other
 *    request, a fresh browser and context per import, and a deadline.
 *  - Each page is drawn at 2560 px on its long side. PNG when it fits in
 *    5 MB, else JPEG at 0.9, else drawn again smaller (0.7x a step) until
 *    it fits. Then it goes through the same checks and caps as an upload
 *    (reportAssetService.storeAsset). All or nothing: when a page cannot be
 *    stored, the pages this import stored are deleted again.
 *  - Per page it also answers the size in points, the page's text (for alt
 *    text and search) and a tone ('dark' when the mean luminance is low,
 *    so text placed on it turns light).
 *  - At most 2 imports run at once per process and 1 per person (429
 *    import_busy), at most 30 pages per import (maxPages 1..30), 30 MB per
 *    file, 100 s in all and 30 s per page. pdf.js skips images over 40
 *    megapixels, pages over 14400 pt are refused. The Chrome gets a minimal
 *    env (no secrets) and no network at the browser level (SEC-3, SEC-4).
 *  - Errors: 400 bad_pdf (not a PDF, broken), 400 pdf_password, 413
 *    too_large, 429 import_busy, 501 pdf_unavailable, 504 import_timeout,
 *    409 asset_cap / asset_storage (from the caps), 503 pdf_reader_stopped
 *    (Chrome went away during a page and it does not look like memory;
 *    a page crash or an OOM kill is 413 too detailed). When the request goes
 *    away (`signal`), drawing stops before the next page and the pages
 *    stored so far are deleted (499 import_cancelled, nobody reads it).
 *
 * DOCX (importDocx): stateless, stores nothing. mammoth turns the file into
 * semantic HTML (images collected through convertImage, never data: URIs),
 * then cheerio maps it to the report's own blocks:
 *  - heading h1 | h2 | h3 (Title style -> h1, h4-h6 -> h3), at most 200
 *    characters;
 *  - text in the Text block's light markup: **bold**, [label](https://...)
 *    links (https only), "- " and "1. " list lines. Consecutive paragraphs
 *    and lists share one text block (blank line between) up to 4000
 *    characters;
 *  - image { image: <index into images>, alt }; images are answered as
 *    { mime, base64, alt } for the browser to prepare and upload like any
 *    image (PNG, JPEG, GIF, WebP, BMP, SVG; EMF, WMF and TIFF are left out
 *    with a note);
 *  - table { rows: string[][] } (cells are plain text).
 *  Caps: 15 MB file, 300 blocks, 40 images (one per zip part, 10 MB each,
 *  25 MB in all), 500 image references. We read the zip ourselves and hand
 *  mammoth our own zip object (checkDocxZip + openDocxFile): declared sizes
 *  are capped from every central header, real sizes while inflating, and
 *  each part is inflated at most once, so a zip bomb is refused, not
 *  unpacked. XML parts: 8 MB each, 16 MB in all. At most 2 Word imports
 *  run at once per process (429 import_busy) and each answers within 20 s
 *  (504 import_timeout). Errors: 400 bad_docx, 413 too_large, 413
 *  docx_too_large (a well-formed file over the XML caps).
 *
 * Errors carry err.status + err.code + a plain message the UI shows as is.
 */

/* global window, document */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const reportAssetService = require('./reportAssetService');

// ─── Limits ─────────────────────────────────────────────────────

const PDF_MAX_BYTES = 30 * 1024 * 1024;
const PDF_MAX_PAGES = 30;
const PDF_RENDER_SIDE = 2560;
const PDF_MIN_SIDE = 640;
const PDF_TEXT_MAX = 2000;
const PDF_TIMEOUT_MS = 100 * 1000;
const PDF_MAX_CONCURRENT = 2;
const PDF_BUSY_RETRY_S = 15;
// SEC-4: per page, at most 30 s of drawing; pdf.js skips an image over 40
// megapixels (a decoded image is at most 160 MB); a page over 200 inches
// (14400 pt, the PDF format's own limit) on a side is refused.
const PDF_PAGE_TIMEOUT_MS = 30 * 1000;
const PDF_MAX_IMAGE_PIXELS = 40 * 1000 * 1000;
const PDF_MAX_PAGE_PT = 14400;
// SEC-4: the renderer's JavaScript heap (pdf.js and its decoded data).
const PDF_RENDERER_HEAP_MB = 1024;
// A PDF may carry a few bytes before its header (Acrobat reads it within the first 1024).
const PDF_MAGIC_WINDOW = 1024;
const PDFJS_DIR_PARTS = ['pdf-parse', 'lib', 'pdf.js', 'v2.0.550', 'build'];

const DOCX_MAX_BYTES = 15 * 1024 * 1024;
const DOCX_MAX_BLOCKS = 300;
const DOCX_MAX_IMAGES = 40;
const DOCX_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
// SEC-2 / BE-2: all the images one import answers (each part once), and the
// image references mammoth may hand us (repeats of one part included).
const DOCX_IMAGES_MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const DOCX_MAX_IMAGE_REFS = 500;
const DOCX_TEXT_BLOCK_MAX = 4000;
const DOCX_HEADING_MAX = 200;
const DOCX_ALT_MAX = 300;
const DOCX_TABLE_MAX_ROWS = 200;
const DOCX_TABLE_MAX_CELLS = 20;
const DOCX_CELL_MAX = 300;
// The zip: entries, the unpacked size of one entry and of all of them.
const ZIP_MAX_ENTRIES = 2000;
const ZIP_MAX_ENTRY_BYTES = 100 * 1024 * 1024;
const ZIP_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
// mammoth parses the XML parts into memory: much tighter caps for them (a
// 300-page report's document.xml is about 5 MB). A 24 MB document.xml took
// 14.7 s and 3.2 GB of memory, so: 8 MB per part, 16 MB of XML in all.
const ZIP_MAX_XML_ENTRY_BYTES = 8 * 1024 * 1024;
const ZIP_MAX_XML_TOTAL_BYTES = 16 * 1024 * 1024;
// At most 2 Word imports at once per process, each answered within 20 s.
const DOCX_MAX_CONCURRENT = 2;
const DOCX_TIMEOUT_MS = 20 * 1000;
const DOCX_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/svg+xml']);
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

// ─── Errors (plain copy: no em dash, no semicolon) ──────────────

const MESSAGES = {
  bad_pdf: 'This file is not a PDF we can read. Save it as PDF again and try again.',
  pdf_password: 'This PDF has a password. Remove the password and try again.',
  pdf_too_large: 'PDF files can be up to 30 MB.',
  import_busy: 'Other imports are running right now. Try again in a few seconds.',
  import_running: 'Your other PDF import is still running. Try again when it is done.',
  pdf_unavailable: 'PDF import is not available right now.',
  import_timeout: 'This PDF took too long to read. Try fewer pages or a smaller file.',
  import_cancelled: 'The import was cancelled.',
  pdf_empty: 'This PDF has no pages.',
  bad_docx: 'This file is not a Word .docx file. Save it as .docx and try again.',
  docx_old: 'This is an old Word file (.doc) or it has a password. Save it as .docx without a password and try again.',
  docx_too_large: 'Word files can be up to 15 MB.',
  docx_timeout: 'This Word file took too long to read. Try a shorter document.',
  docx_text_too_large: 'This Word file has too much text to import. Split it into smaller files and try again.',
  pdf_reader_stopped: 'The PDF reader stopped. Try again.',
};

function _error(status, code, message = MESSAGES[code]) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

const badPdf = () => _error(400, 'bad_pdf');
const badDocx = () => _error(400, 'bad_docx');
// A well-formed .docx whose XML is over the 8 MB / 16 MB caps: a size answer, not "not a Word file".
const docxTooMuchText = () => _error(413, 'docx_too_large', MESSAGES.docx_text_too_large);

// ─── PDF: checks ────────────────────────────────────────────────

/** True when `bytes` (a Buffer) has the %PDF- header in its first 1024 bytes. */
function isPdf(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 8) return false;
  return bytes.subarray(0, PDF_MAGIC_WINDOW).indexOf('%PDF-', 0, 'latin1') !== -1;
}

/** maxPages from a query value: an integer 1..30, else 30. */
function clampMaxPages(raw) {
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n) || n < 1) return PDF_MAX_PAGES;
  return Math.min(PDF_MAX_PAGES, Math.floor(n));
}

/** A file name without its folder and extension, for page names ("deck page 3"). */
function baseName(raw, fallback) {
  const s = typeof raw === 'string' ? raw : '';
  const file = s.split(/[\\/]/).pop() || '';
  const stem = file.replace(/\.[A-Za-z0-9]{1,8}$/, '');
  return reportAssetService.cleanName(stem, fallback).slice(0, 100).trim() || fallback;
}

// ─── PDF: concurrency ───────────────────────────────────────────

let _active = 0;
// SEC-6: at most one running PDF import per person (per workspace when no person).
const _holders = new Set();

function _takeSlot(holder = null) {
  const key = holder ? String(holder) : null;
  if (key && _holders.has(key)) {
    const err = _error(429, 'import_busy', MESSAGES.import_running);
    err.retryAfter = PDF_BUSY_RETRY_S;
    throw err;
  }
  if (_active >= PDF_MAX_CONCURRENT) {
    const err = _error(429, 'import_busy');
    err.retryAfter = PDF_BUSY_RETRY_S;
    throw err;
  }
  _active += 1;
  if (key) _holders.add(key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    _active -= 1;
    if (key) _holders.delete(key);
  };
}

/** Imports running now (tests). */
function activeImports() {
  return _active;
}

// ─── PDF: the renderer (puppeteer + pdf.js, network-dead) ───────

let _pdfjs = null;

/** pdf.js 2.0.550 (pdf.js + pdf.worker.js) from pdf-parse's bundle, read once. */
function _pdfjsSources() {
  if (_pdfjs) return _pdfjs;
  const dir = path.join(path.dirname(require.resolve('pdf-parse/package.json')), ...PDFJS_DIR_PARTS.slice(1));
  _pdfjs = {
    worker: fs.readFileSync(path.join(dir, 'pdf.worker.js'), 'utf8'),
    main: fs.readFileSync(path.join(dir, 'pdf.js'), 'utf8'),
  };
  return _pdfjs;
}

/**
 * Reject with 504 import_timeout once `deadline` (ms epoch) passes, and
 * with 499 import_cancelled as soon as `signal` aborts (BE-3: the slot and
 * the browser go right away, not after the page being drawn).
 */
function _beforeDeadline(promise, deadline, signal = null) {
  const left = deadline - Date.now();
  if (left <= 0) return Promise.reject(_error(504, 'import_timeout'));
  if (signal && signal.aborted) return Promise.reject(_error(499, 'import_cancelled'));
  let timer;
  let onAbort = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(_error(504, 'import_timeout')), left);
    if (signal && typeof signal.addEventListener === 'function') {
      onAbort = () => reject(_error(499, 'import_cancelled'));
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}

// SEC-3: the import Chrome gets only what it needs to start, never the
// backend's secrets (database URI, API keys, tokens).
const CHROME_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TZ', 'FONTCONFIG_PATH', 'FONTCONFIG_FILE', 'LD_LIBRARY_PATH', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME'];

/** A minimal environment for the import Chrome (from `env`, default process.env). */
function chromeEnv(env = process.env) {
  const out = {};
  for (const k of CHROME_ENV_KEYS) if (typeof env[k] === 'string' && env[k]) out[k] = env[k];
  return out;
}

/**
 * The import Chrome's launch options (SEC-3, SEC-4). `sandbox` false adds
 * --no-sandbox (root in a container cannot use it). Browser-wide network
 * denial on top of the page's request interception: every host name
 * resolves to nothing, every HTTP or WebSocket connection goes to a dead
 * proxy, WebRTC gets no UDP. The renderer's heap is capped.
 */
function chromeLaunchOptions({ sandbox = false, env = process.env } = {}) {
  return {
    headless: true,
    // WEDGE: no DevTools call may wait longer than this (puppeteer's default is 180 s).
    protocolTimeout: 45 * 1000,
    env: chromeEnv(env),
    args: [
      ...(sandbox ? [] : ['--no-sandbox', '--disable-setuid-sandbox']),
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--proxy-server=127.0.0.1:9',
      '--proxy-bypass-list=<-loopback>',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      `--js-flags=--max-old-space-size=${PDF_RENDERER_HEAP_MB}`,
    ],
  };
}

// null: not tried yet. Root can never use the sandbox. A failed sandbox
// launch is tried again after SANDBOX_RETRY_MS (one transient failure must
// not turn the sandbox off for the life of the process).
let _sandboxWorks = null;
let _sandboxFailedAt = 0;
const SANDBOX_RETRY_MS = 10 * 60 * 1000;

/** True when the next launch should try the sandbox (`now` for tests). */
function _trySandbox(now = Date.now()) {
  if (_sandboxWorks !== false) return true;
  return now - _sandboxFailedAt >= SANDBOX_RETRY_MS;
}

/** Record a sandbox launch result (tests call it too). */
function _sandboxResult(ok, now = Date.now()) {
  if (ok) {
    if (_sandboxWorks === false) console.warn('[report-import] Chrome sandbox works again');
    _sandboxWorks = true;
    _sandboxFailedAt = 0;
    return;
  }
  _sandboxWorks = false;
  _sandboxFailedAt = now;
  console.warn(`[report-import] Chrome sandbox unavailable, using --no-sandbox (trying it again in ${SANDBOX_RETRY_MS / 60000} minutes)`);
}

// WEDGE: every browser this process started and has not closed yet. A
// browser is closed with a hard deadline: close(), then SIGKILL.
const _liveBrowsers = new Set();
const BROWSER_CLOSE_MS = 5 * 1000;
// Each setup step (new page, inject pdf.js, open the file) gets at most this
// long. A step that hangs is named in the log and the import ends at once
// instead of holding the slot until the 100 s deadline.
const PDF_SETUP_STEP_MS = 20 * 1000;

/** Browsers started and not closed yet (tests, the soak). */
function liveBrowsers() {
  return _liveBrowsers.size;
}

/** Close a browser for sure: close() within 5 s, else kill its process. Never throws, never hangs. */
async function _closeBrowser(browser, closeMs = BROWSER_CLOSE_MS) {
  if (!browser) return;
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(() => browser.close()),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(_error(504, 'close_timeout', 'close timed out')), closeMs);
      }),
    ]);
  } catch (err) {
    console.warn(`[report-import] browser close failed (${(err && (err.code || err.name)) || 'error'}), killing it`);
    try {
      const proc = typeof browser.process === 'function' ? browser.process() : null;
      if (proc && typeof proc.kill === 'function' && proc.exitCode === null) proc.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  } finally {
    clearTimeout(timer);
    _liveBrowsers.delete(browser);
  }
}

/**
 * True when a browser that went away during a page render looks like it ran
 * out of memory: Chrome reported the page crashed (`crashed`), or its
 * process was killed with SIGKILL (the system's out-of-memory killer, we
 * only kill it later, in _closeBrowser). Waits up to `waitMs` for the
 * process to exit. Never throws.
 */
async function _diedOfMemory(browser, crashed, waitMs = 250) {
  if (crashed) return true;
  try {
    const proc = browser && typeof browser.process === 'function' ? browser.process() : null;
    if (!proc) return false;
    if (proc.exitCode === null && !proc.signalCode && typeof proc.once === 'function') {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          if (typeof proc.off === 'function') proc.off('exit', done);
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        proc.once('exit', done);
      });
    }
    return proc.signalCode === 'SIGKILL';
  } catch {
    return false;
  }
}

/* The functions below run INSIDE the render page (page.evaluate). */

/* istanbul ignore next */
function _inPageOpen() {
  const lib = window['pdfjs-dist/build/pdf'];
  if (!lib) return Promise.resolve({ error: 'PdfJsMissing' });
  // The worker code is on the page already: pdf.js runs it in-thread.
  lib.GlobalWorkerOptions.workerSrc = 'about:blank#unused';
  // pdf.js draws in requestAnimationFrame steps. This page is never shown,
  // and a headless page may get no frames at all (macOS with the display
  // asleep), which hangs every render: draw on timers instead.
  window.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const data = window.__pdfBytes;
  window.__pdfBytes = null;
  return lib
    .getDocument({ data, isEvalSupported: false, disableFontFace: false, maxImageSize: window.__pdfMaxImagePixels })
    .promise.then((doc) => {
      window.__pdfDoc = doc;
      return { numPages: doc.numPages };
    })
    .catch((e) => ({ error: (e && e.name) || 'Error' }));
}

/* istanbul ignore next */
async function _inPageRender(n, side, minSide, maxBytes, textMax, maxPt) {
  const doc = window.__pdfDoc;
  const page = await doc.getPage(n);
  const base = page.getViewport(1);
  // SEC-4: an absurd page size is refused before any canvas exists. The
  // canvas itself is always drawn at `side` px on the long side or less.
  if (!(base.width > 0 && base.height > 0 && base.width <= maxPt && base.height <= maxPt)) {
    page.cleanup();
    return { error: 'PageSize' };
  }
  const widthPt = Math.round(base.width * 100) / 100;
  const heightPt = Math.round(base.height * 100) / 100;
  const sizeOf = (url) => Math.floor(((url.length - url.indexOf(',') - 1) * 3) / 4);
  let tone = 'light';
  let out = null;
  let target = side;
  for (let attempt = 0; attempt < 6 && !out; attempt += 1) {
    const scale = target / Math.max(base.width, base.height, 1);
    const vp = page.getViewport(scale);
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(vp.width));
    c.height = Math.max(1, Math.round(vp.height));
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: g, viewport: vp }).promise;
    if (attempt === 0) {
      // Mean luminance on a 32 x 32 copy.
      const s = document.createElement('canvas');
      s.width = 32;
      s.height = 32;
      const sg = s.getContext('2d');
      sg.drawImage(c, 0, 0, 32, 32);
      const px = sg.getImageData(0, 0, 32, 32).data;
      let sum = 0;
      for (let i = 0; i < px.length; i += 4) sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
      tone = sum / (px.length / 4) < 128 ? 'dark' : 'light';
    }
    const png = c.toDataURL('image/png');
    if (sizeOf(png) <= maxBytes) out = { mime: 'image/png', url: png };
    else {
      const jpg = c.toDataURL('image/jpeg', 0.9);
      if (sizeOf(jpg) <= maxBytes) out = { mime: 'image/jpeg', url: jpg };
    }
    c.width = 0;
    c.height = 0;
    if (target <= minSide) break;
    target = Math.max(minSide, Math.round(target * 0.7));
  }
  let text = '';
  try {
    const content = await page.getTextContent();
    text = content.items
      .map((it) => it.str)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, textMax);
  } catch (e) {
    text = '';
  }
  page.cleanup();
  if (!out) return { widthPt, heightPt, tone, text, error: 'TooLarge' };
  return { widthPt, heightPt, tone, text, mime: out.mime, base64: out.url.slice(out.url.indexOf(',') + 1) };
}

/**
 * Render the PDF's pages 1..maxPages one by one; `onPage(n, page)` gets
 * each ({ widthPt, heightPt, tone, text, mime, bytes }) before the next is
 * drawn (so at most one page image is in memory). Returns { numPages }.
 * `deps.launch` is the test seam (a puppeteer-like browser).
 */
async function renderPdfPages(
  bytes,
  { maxPages = PDF_MAX_PAGES, deadline = Date.now() + PDF_TIMEOUT_MS, onPage, signal = null, pageTimeoutMs = PDF_PAGE_TIMEOUT_MS, setupStepMs = PDF_SETUP_STEP_MS } = {},
  deps = {}
) {
  let launch = deps.launch;
  if (!launch) {
    // The PDF export's lazy puppeteer require (puppeteer may not be installed everywhere).
    const pdfService = require('./reportPdfService');
    const available = await pdfService.isAvailable();
    const puppeteer = available ? pdfService._loadPuppeteer() : null;
    if (!puppeteer) throw _error(501, 'pdf_unavailable');
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    // SEC-3: keep Chrome's sandbox when the platform allows it (not root,
    // and it started once). Containers that run as root go without.
    launch = async () => {
      if (!isRoot && _trySandbox()) {
        try {
          const b = await puppeteer.launch(chromeLaunchOptions({ sandbox: true }));
          _sandboxResult(true);
          return b;
        } catch (err) {
          if (_sandboxWorks === true) throw err;
          _sandboxResult(false);
        }
      }
      return puppeteer.launch(chromeLaunchOptions({ sandbox: false }));
    };
  }
  let browser;
  const launching = Promise.resolve()
    .then(launch)
    .then((b) => {
      if (b) _liveBrowsers.add(b);
      return b;
    });
  try {
    browser = await _beforeDeadline(launching, Math.min(deadline, Date.now() + Math.max(setupStepMs, 30 * 1000)));
  } catch (err) {
    // A browser that starts after the deadline is closed as soon as it does.
    launching.then((b) => _closeBrowser(b)).catch(() => {});
    if (err && err.code === 'import_timeout') {
      console.warn('[report-import] browser launch timed out');
      throw err;
    }
    console.warn(`[report-import] browser launch failed (${(err && (err.code || err.name)) || 'error'})`);
    throw _error(501, 'pdf_unavailable');
  }
  // WEDGE: a browser that dies (killed, crashed) leaves puppeteer's calls
  // waiting forever. Its 'disconnected' event ends the import at once.
  let onGone = null;
  const gone = new Promise((_, reject) => {
    onGone = () => reject(_error(501, 'pdf_unavailable'));
    if (typeof browser.once === 'function') browser.once('disconnected', onGone);
  });
  gone.catch(() => {});
  const alive = (promise) => Promise.race([promise, gone]);
  // WEDGE: a setup step that hangs ends the import at once and names itself.
  const step = async (name, promise) => {
    try {
      return await _beforeDeadline(alive(promise), Math.min(deadline, Date.now() + setupStepMs), signal);
    } catch (err) {
      if (err && err.code === 'pdf_unavailable') console.warn(`[report-import] browser went away during ${name}`);
      if (err && err.code === 'import_timeout') console.warn(`[report-import] ${name} timed out`);
      throw err;
    }
  };
  try {
    const context = typeof browser.createBrowserContext === 'function' ? await step('new context', browser.createBrowserContext()) : browser;
    const page = await step('new page', context.newPage());
    // SEC-4: a renderer that dies (out of memory) is a page too detailed.
    // The crash also ends the wait at once (the page's calls may never settle).
    let crashed = false;
    if (typeof page.on === 'function') page.on('error', () => {
      crashed = true;
      if (onGone) onGone();
    });
    // Network-dead: nothing but about:blank, ever.
    await step('request interception', page.setRequestInterception(true));
    page.on('request', (r) => {
      const ok = r.url() === 'about:blank';
      (ok ? r.continue() : r.abort('blockedbyclient')).catch(() => {});
    });
    await step('about:blank', page.goto('about:blank'));
    const src = _pdfjsSources();
    // The bytes go in before pdf.js loads (its shims replace window.atob).
    await step(
      'load bytes',
      page.evaluate((b64, maxPx) => {
        window.__pdfBytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        window.__pdfMaxImagePixels = maxPx;
      }, bytes.toString('base64'), PDF_MAX_IMAGE_PIXELS)
    );
    // pdf.js goes in through the main world (a plain evaluate). WEDGE:
    // addScriptTag runs in puppeteer's isolated world and hands back an
    // element handle, two more things that can wait forever.
    const inject = (code) => {
      const s = document.createElement('script');
      s.text = code;
      (document.head || document.documentElement).appendChild(s);
      s.remove();
      return true;
    };
    await step('load pdf.js worker', page.evaluate(inject, src.worker));
    await step('load pdf.js', page.evaluate(inject, src.main));
    const opened = await step('open file', page.evaluate(_inPageOpen));
    if (!opened || opened.error) {
      if (opened && opened.error === 'PasswordException') throw _error(400, 'pdf_password');
      if (opened && opened.error === 'PdfJsMissing') throw _error(501, 'pdf_unavailable');
      throw badPdf();
    }
    const numPages = Number(opened.numPages) || 0;
    if (numPages < 1) throw _error(400, 'bad_pdf', MESSAGES.pdf_empty);
    const last = Math.min(numPages, maxPages);
    for (let n = 1; n <= last; n += 1) {
      // The person left (closed the tab, cancelled): stop drawing.
      if (signal && signal.aborted) throw _error(499, 'import_cancelled');
      const tooDetailed = () => _error(413, 'too_large', `Page ${n} is too detailed to import. Try a smaller file.`);
      // SEC-4: one page gets at most 30 s, within the import's deadline.
      const pageDeadline = Math.min(deadline, Date.now() + pageTimeoutMs);
      let r;
      try {
        r = await _beforeDeadline(
          alive(page.evaluate(_inPageRender, n, PDF_RENDER_SIDE, PDF_MIN_SIDE, reportAssetService.ASSET_MAX_BYTES, PDF_TEXT_MAX, PDF_MAX_PAGE_PT)),
          pageDeadline,
          signal
        );
      } catch (err) {
        if (err && err.code === 'import_timeout' && pageDeadline < deadline) throw tooDetailed();
        // The browser went away while drawing this page. Too detailed only
        // when it looks like memory, else the reader stopped (try again).
        if (err && err.code === 'pdf_unavailable') {
          if (await _diedOfMemory(browser, crashed)) throw tooDetailed();
          console.warn(`[report-import] browser went away during page ${n}`);
          throw _error(503, 'pdf_reader_stopped');
        }
        if (err && err.status) throw err;
        if (crashed) throw tooDetailed();
        // pdf.js failed on this page (a broken object): the file is broken.
        throw badPdf();
      }
      if (r && r.error === 'PageSize') throw _error(400, 'bad_pdf', `Page ${n} is too big to import. Save it smaller and try again.`);
      if (!r || r.error || typeof r.base64 !== 'string') throw tooDetailed();
      await onPage(n, {
        widthPt: r.widthPt,
        heightPt: r.heightPt,
        tone: r.tone === 'dark' ? 'dark' : 'light',
        text: typeof r.text === 'string' ? r.text : '',
        mime: r.mime,
        bytes: Buffer.from(r.base64, 'base64'),
      });
    }
    return { numPages };
  } finally {
    if (typeof browser.off === 'function' && onGone) browser.off('disconnected', onGone);
    await _closeBrowser(browser);
  }
}

/**
 * POST report-assets/import/pdf: store pages 1..maxPages of the PDF as
 * report images (kind 'page'). Returns { pages: [{ asset, widthPt,
 * heightPt, text, tone }], pageCount, truncated }. `deps` is the test seam
 * ({ launch, timeoutMs }).
 */
async function importPdf({ workspaceId, organizationId = null, userId = null, bytes, name, maxPages, signal = null } = {}, deps = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw badPdf();
  if (bytes.length > PDF_MAX_BYTES) throw _error(413, 'too_large', MESSAGES.pdf_too_large);
  if (!isPdf(bytes)) throw badPdf();
  const limit = clampMaxPages(maxPages);
  // Caps first, so a full workspace never waits for a render.
  // Pages are never listed: only the stored and 300 MB caps apply.
  await reportAssetService.assertRoomFor(workspaceId, { count: 1, listed: false });
  const release = _takeSlot(userId || workspaceId);
  const stored = [];
  const pages = [];
  try {
    const stem = baseName(name, 'PDF');
    const timeoutMs = typeof deps.timeoutMs === 'number' ? deps.timeoutMs : PDF_TIMEOUT_MS;
    const { numPages } = await renderPdfPages(
      bytes,
      {
        maxPages: limit,
        deadline: Date.now() + timeoutMs,
        signal,
        ...(typeof deps.pageTimeoutMs === 'number' ? { pageTimeoutMs: deps.pageTimeoutMs } : {}),
        ...(typeof deps.setupStepMs === 'number' ? { setupStepMs: deps.setupStepMs } : {}),
        onPage: async (n, page) => {
          const asset = await reportAssetService.storeAsset({
            workspaceId,
            organizationId,
            userId,
            bytes: page.bytes,
            name: `${stem} page ${n}`,
            kind: 'page',
          });
          stored.push(asset.id);
          pages.push({ asset, widthPt: page.widthPt, heightPt: page.heightPt, text: page.text, tone: page.tone });
        },
      },
      deps
    );
    return { pages, pageCount: numPages, truncated: numPages > pages.length };
  } catch (err) {
    // All or nothing: a failed import leaves no page images behind.
    if (stored.length > 0) {
      try {
        await reportAssetService.discardAssets(workspaceId, stored);
      } catch (e) {
        console.warn(`[report-import] could not discard pages (${(e && (e.code || e.name)) || 'error'})`);
      }
    }
    throw err;
  } finally {
    release();
  }
}

// ─── DOCX: the zip check ────────────────────────────────────────

/**
 * Read a .docx zip's central directory ourselves (SEC-1). We are the ONLY
 * zip reader of an import: mammoth gets the zip file object below
 * (openDocxFile), never the raw bytes, so no other parser (JSZip) can see a
 * different set of entries than the one checked here.
 *  - The central directory must end exactly at the end record (no gap, no
 *    overlap), every header is read while the header signature continues,
 *    and that count must equal the end record's count. No ZIP64, no
 *    multi-disk, no encrypted entry, no repeated name, methods 0 and 8 only,
 *    a stored entry's sizes must agree.
 *  - Declared caps: at most 2000 entries, 100 MB per entry, 200 MB in all,
 *    8 MB per XML part and 16 MB of XML in all.
 *  - The data of every entry lies inside the file (local header checked).
 * The real unpacked sizes are enforced while inflating (openDocxFile: never
 * more than the declared size), and an entry is inflated at most once.
 * The main part is not looked up by name here: mammoth finds it through
 * _rels/.rels (BE-4) and fails cleanly when there is none.
 * Returns Map<name, { method, compSize, size, start }>. Throws 400 bad_docx.
 * Pure (Buffer in).
 */
function checkDocxZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw badDocx();
  // End of central directory: scan back over a comment of up to 64 KB.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw badDocx();
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const entriesHere = buf.readUInt16LE(eocd + 8);
  const entries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || entriesHere !== entries) throw badDocx();
  if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff || entries > ZIP_MAX_ENTRIES) throw badDocx();
  // Exactly adjacent: a gap would make other readers shift every offset.
  if (cdOffset + cdSize !== eocd) throw badDocx();
  const out = new Map();
  let p = cdOffset;
  let total = 0;
  let xmlTotal = 0;
  let xmlOver = false;
  while (p + 4 <= eocd && buf.readUInt32LE(p) === 0x02014b50) {
    if (out.size >= entries || p + 46 > eocd) throw badDocx();
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen > eocd) throw badDocx();
    const entryName = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (p > eocd) throw badDocx();
    if (compSize === 0xffffffff || size === 0xffffffff || local === 0xffffffff) throw badDocx();
    // Encrypted entries (bit 0) cannot be read.
    if (flags & 1) throw badDocx();
    if (!entryName || out.has(entryName)) throw badDocx();
    if (size > ZIP_MAX_ENTRY_BYTES) throw badDocx();
    total += size;
    if (total > ZIP_MAX_TOTAL_BYTES) throw badDocx();
    if (/\.(?:xml|rels)$/i.test(entryName)) {
      // Too much XML is a size answer, given once the whole zip checks out.
      if (size > ZIP_MAX_XML_ENTRY_BYTES) xmlOver = true;
      xmlTotal += size;
      if (xmlTotal > ZIP_MAX_XML_TOTAL_BYTES) xmlOver = true;
    }
    if (method !== 0 && method !== 8) throw badDocx();
    if (method === 0 && compSize !== size) throw badDocx();
    if (local + 30 > cdOffset || buf.readUInt32LE(local) !== 0x04034b50) throw badDocx();
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + compSize > cdOffset) throw badDocx();
    out.set(entryName, { method, compSize, size, start });
  }
  // Every header the end record counts, and nothing after them.
  if (out.size !== entries || p !== eocd) throw badDocx();
  if (xmlOver) throw docxTooMuchText();
  return out;
}

const _readError = (code) => {
  const err = new Error(code);
  err.code = code;
  return err;
};

/**
 * The zip file object mammoth reads the .docx through ({ file } input), on
 * top of checkDocxZip's entries. Each entry is inflated at most once (a
 * cache by part), never past its declared size. Text reads (the XML parts)
 * count against the XML caps. Binary reads (only images) are refused
 * before inflating when the part is over `mediaMaxBytes` ('too_big'), when
 * `mediaMaxParts` distinct images were read ('over_cap'), or when the new
 * part would pass `mediaTotalBytes` ('over_budget'). A cached part comes
 * back as the SAME Buffer, so a caller can dedupe images by part.
 */
function openDocxFile(buf, entries, { mediaMaxBytes = DOCX_IMAGE_MAX_BYTES, mediaMaxParts = DOCX_MAX_IMAGES, mediaTotalBytes = DOCX_IMAGES_MAX_TOTAL_BYTES } = {}) {
  const cache = new Map();
  const mediaSeen = new Set();
  let xmlRead = 0;
  let mediaParts = 0;
  let mediaBytes = 0;
  // Distinct image parts refused for the cap (a part referenced 500 times counts once).
  const refusedParts = new Set();
  // Distinct new image parts refused because the reference cap had passed (cachedOnly).
  const refusedRefParts = new Set();
  const inflate = (e) => {
    if (e.method === 0) return buf.subarray(e.start, e.start + e.compSize);
    let data;
    try {
      data = zlib.inflateRawSync(buf.subarray(e.start, e.start + e.compSize), { maxOutputLength: Math.max(1, e.size) });
    } catch {
      throw badDocx();
    }
    // The real unpacked size may not pass the declared one.
    if (data.length > e.size) throw badDocx();
    return data;
  };
  const stats = { inflated: 0, refusedParts, refusedRefParts };
  return {
    stats,
    exists: (name) => entries.has(name),
    read(name, encoding) {
      return Promise.resolve().then(() => {
        const e = entries.get(name);
        if (!e) throw _readError('missing');
        const text = typeof encoding === 'string' && encoding !== 'base64';
        const newMedia = !text && !mediaSeen.has(name);
        if (newMedia) {
          if (e.size > mediaMaxBytes) throw _readError('too_big');
          // 'over_cap' only when `mediaMaxParts` distinct images really came in.
          if (mediaParts >= mediaMaxParts) {
            refusedParts.add(name);
            throw _readError('over_cap');
          }
          // Past the reference cap a new image is refused for that reason alone.
          if (stats.cachedOnly) {
            refusedRefParts.add(name);
            throw _readError('over_refs');
          }
          if (mediaBytes + e.size > mediaTotalBytes) throw _readError('over_budget');
        }
        if (text && e.size > ZIP_MAX_XML_ENTRY_BYTES) throw docxTooMuchText();
        let data = cache.get(name);
        if (!data) {
          data = inflate(e);
          stats.inflated += 1;
          cache.set(name, data);
        }
        if (newMedia) {
          mediaSeen.add(name);
          mediaParts += 1;
          mediaBytes += data.length;
        }
        if (text) {
          xmlRead += data.length;
          if (xmlRead > ZIP_MAX_XML_TOTAL_BYTES) throw docxTooMuchText();
          return new TextDecoder(encoding).decode(data);
        }
        if (encoding === 'base64') return data.toString('base64');
        return data;
      });
    },
    write() {
      throw _readError('read_only');
    },
    toArrayBuffer() {
      return Promise.reject(_readError('read_only'));
    },
  };
}

// ─── DOCX: HTML to blocks ───────────────────────────────────────

const _ws = (s) => String(s || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, '').replace(/[ \t\r\f\v\u00a0]+/g, ' ');

/** An https link's URL as the light markup can carry it (it ends at a space or ")"). */
function _markupHref(href) {
  if (typeof href !== 'string') return null;
  const h = href.trim().replace(/ /g, '%20');
  if (!/^https:\/\/[^\s]+$/i.test(h) || h.length > 2048) return null;
  try {
    // eslint-disable-next-line no-new
    new URL(h);
  } catch {
    return null;
  }
  return h.replace(/\)/g, '%29').replace(/\(/g, '%28');
}

/**
 * The light-markup text of an element's inline content, split around its
 * images: [{ text } | { img: src, alt }] in document order.
 */
function _inlineParts($, el) {
  const parts = [];
  let buf = '';
  const flush = () => {
    if (buf) parts.push({ text: buf });
    buf = '';
  };
  const walk = (node, ctx) => {
    $(node)
      .contents()
      .each((_, n) => {
        if (n.type === 'text') {
          buf += _ws(n.data);
          return;
        }
        if (n.type !== 'tag') return;
        const tag = n.name;
        if (tag === 'img') {
          flush();
          parts.push({ img: $(n).attr('src') || '', alt: $(n).attr('alt') || '' });
          return;
        }
        if (tag === 'br') {
          buf += '\n';
          return;
        }
        if ((tag === 'strong' || tag === 'b') && !ctx.bold) {
          const inner = _inlineParts($, n);
          // Bold text with an image inside keeps the image, the text stays plain.
          if (inner.some((x) => x.img !== undefined)) {
            for (const x of inner) {
              if (x.img !== undefined) {
                flush();
                parts.push(x);
              } else buf += x.text;
            }
            return;
          }
          const t = inner.map((x) => x.text).join('');
          const core = t.trim();
          if (!core) {
            buf += t;
            return;
          }
          const lead = t.match(/^\s*/)[0];
          const trail = t.match(/\s*$/)[0];
          buf += `${lead}**${core.replace(/\*\*/g, '')}**${trail}`;
          return;
        }
        if (tag === 'a') {
          const href = _markupHref($(n).attr('href'));
          const inner = _inlineParts($, n);
          if (inner.some((x) => x.img !== undefined)) {
            for (const x of inner) {
              if (x.img !== undefined) {
                flush();
                parts.push(x);
              } else buf += x.text;
            }
            return;
          }
          const label = inner.map((x) => x.text).join('').replace(/\s+/g, ' ').trim();
          if (href && label) buf += `[${label.replace(/[[\]]/g, '')}](${href})`;
          else buf += label;
          return;
        }
        walk(n, ctx);
      });
  };
  walk(el, { bold: false });
  flush();
  return parts;
}

const _clip = (s, max) => (s.length > max ? s.slice(0, max).trim() : s);

/** The plain text of a cell or heading (no markup), whitespace collapsed. */
function _plain($, el) {
  return _ws($(el).text()).replace(/\s+/g, ' ').trim();
}

/** The rows of a table: [[cell text]], header first, at most 200 x 20. */
function _tableRows($, table) {
  const $t = $(table);
  const trs = $t.children('thead, tbody, tfoot').children('tr').add($t.children('tr'));
  const rows = [];
  trs.each((_, tr) => {
    if (rows.length >= DOCX_TABLE_MAX_ROWS) return;
    const cells = [];
    $(tr)
      .children('td, th')
      .each((__, cell) => {
        if (cells.length >= DOCX_TABLE_MAX_CELLS) return;
        cells.push(_clip(_plain($, cell), DOCX_CELL_MAX));
      });
    if (cells.some((c) => c)) rows.push(cells);
  });
  return { rows, cut: trs.length > DOCX_TABLE_MAX_ROWS };
}

/** The "- " / "1. " lines of a list (nested items keep their own marker). */
function _listLines($, list, out) {
  const ordered = list.name === 'ol';
  let i = 0;
  $(list)
    .children('li')
    .each((_, li) => {
      i += 1;
      const nested = $(li).children('ul, ol');
      const clone = $(li).clone();
      clone.children('ul, ol').remove();
      const text = _inlineParts($, clone)
        .filter((x) => x.text !== undefined)
        .map((x) => x.text)
        .join('')
        .replace(/\s*\n\s*/g, ' ')
        .trim();
      if (text) out.push(`${ordered ? `${i}.` : '-'} ${text}`);
      nested.each((__, sub) => _listLines($, sub, out));
    });
  return out;
}

/**
 * Map mammoth's HTML to blocks. `images` is mammoth's collected image list
 * (src "asset:<n>" points into it). Returns { blocks, used (image indexes
 * in block order), notes }.
 */
function htmlToBlocks(html, { maxBlocks = DOCX_MAX_BLOCKS } = {}) {
  // eslint-disable-next-line global-require
  const cheerio = require('cheerio');
  const $ = cheerio.load(`<body>${html}</body>`);
  const blocks = [];
  let text = '';
  let cut = false;
  let tablesCut = false;
  const push = (block) => {
    if (blocks.length >= maxBlocks) {
      cut = true;
      return;
    }
    blocks.push(block);
  };
  const flushText = () => {
    const t = text.replace(/\n{3,}/g, '\n\n').trim();
    if (t) push({ type: 'text', text: t });
    text = '';
  };
  const addText = (piece) => {
    const p = piece.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').trim();
    if (!p) return;
    if (text && text.length + 2 + p.length > DOCX_TEXT_BLOCK_MAX) flushText();
    text = text ? `${text}\n\n${p}` : p;
  };
  const addImage = (src, alt) => {
    const m = /^asset:(\d+)$/.exec(String(src || ''));
    if (!m) return;
    flushText();
    push({ type: 'image', image: Number(m[1]), alt: _clip(_ws(alt).trim(), DOCX_ALT_MAX) });
  };
  $('body')
    .children()
    .each((_, el) => {
      if (cut) return;
      const tag = el.name;
      if (/^h[1-6]$/.test(tag)) {
        const t = _clip(_plain($, el), DOCX_HEADING_MAX);
        // Images inside a heading still come in.
        $(el)
          .find('img')
          .each((__, im) => addImage($(im).attr('src'), $(im).attr('alt')));
        if (!t) return;
        flushText();
        push({ type: 'heading', level: tag === 'h1' ? 'h1' : tag === 'h2' ? 'h2' : 'h3', text: t });
        return;
      }
      if (tag === 'ul' || tag === 'ol') {
        const lines = _listLines($, el, []);
        $(el)
          .find('img')
          .each((__, im) => addImage($(im).attr('src'), $(im).attr('alt')));
        if (lines.length) addText(lines.join('\n'));
        return;
      }
      if (tag === 'table') {
        const { rows, cut: rowsCut } = _tableRows($, el);
        if (rowsCut) tablesCut = true;
        if (rows.length === 0) return;
        flushText();
        push({ type: 'table', rows });
        return;
      }
      // p, and anything else mammoth may emit (blockquote, div): inline content.
      for (const part of _inlineParts($, el)) {
        if (part.img !== undefined) addImage(part.img, part.alt);
        else addText(part.text);
      }
    });
  if (!cut) flushText();
  const notes = [];
  if (cut) notes.push(`The document was cut after ${maxBlocks} blocks.`);
  if (tablesCut) notes.push(`Table rows after ${DOCX_TABLE_MAX_ROWS} were left out.`);
  return { blocks, notes };
}

/**
 * POST report-assets/import/docx: the Word file as blocks + its images.
 * Stores nothing. Returns { blocks, images: [{ mime, base64, alt }], warnings }.
 */
let _docxActive = 0;

/** Word imports running now (tests). */
function activeDocxImports() {
  return _docxActive;
}

/**
 * POST report-assets/import/docx with a per-process cap (2 at once, else 429
 * import_busy) and a deadline (20 s, else 504 import_timeout). The slot is
 * held until the conversion really ends, so a slow file cannot let more run.
 * `deps.timeoutMs` is the test seam.
 */
async function importDocx(input = {}, deps = {}) {
  if (_docxActive >= DOCX_MAX_CONCURRENT) {
    const err = _error(429, 'import_busy');
    err.retryAfter = 5;
    throw err;
  }
  _docxActive += 1;
  const work = Promise.resolve().then(() => _importDocx(input));
  work.catch(() => {}).finally(() => {
    _docxActive -= 1;
  });
  const timeoutMs = typeof deps.timeoutMs === 'number' ? deps.timeoutMs : DOCX_TIMEOUT_MS;
  try {
    return await _beforeDeadline(work, Date.now() + timeoutMs);
  } catch (err) {
    if (err && err.code === 'import_timeout') throw _error(504, 'import_timeout', MESSAGES.docx_timeout);
    throw err;
  }
}

async function _importDocx({ bytes } = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw badDocx();
  if (bytes.length > DOCX_MAX_BYTES) throw _error(413, 'too_large', MESSAGES.docx_too_large);
  // An old .doc, or a .docx with a password (both are OLE files, not zips).
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0xd0cf11e0 && bytes.readUInt32BE(4) === 0xa1b11ae1) {
    throw _error(400, 'bad_docx', MESSAGES.docx_old);
  }
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== 0x04034b50) throw badDocx();
  const entries = checkDocxZip(bytes);
  // mammoth reads through our zip object only (SEC-1): checked entries,
  // capped inflation, each part inflated once (SEC-2).
  const file = openDocxFile(bytes, entries);

  // eslint-disable-next-line global-require
  const mammoth = require('mammoth');
  const collected = [];
  // One image per zip part (SEC-2): the cached part is the same Buffer.
  const byPart = new Map();
  const skipped = { unsupported: new Set(), overCap: 0, overRefs: 0, tooBig: 0, overBudget: 0, unreadable: 0 };
  let refs = 0;
  let html;
  try {
    const result = await mammoth.convertToHtml(
      { file },
      {
        styleMap: ["p[style-name='Title'] => h1:fresh", "p[style-name='Subtitle'] => h2:fresh"],
        // Images never become data: URIs: they are collected and the HTML
        // keeps their index.
        convertImage: mammoth.images.imgElement(async (image) => {
          refs += 1;
          // Past 500 references only images already read come in (a repeat
          // costs nothing). A new image is refused and counted once.
          if (refs > DOCX_MAX_IMAGE_REFS) file.stats.cachedOnly = true;
          const type = String(image.contentType || '').toLowerCase();
          if (!DOCX_IMAGE_TYPES.has(type)) {
            skipped.unsupported.add((type.split('/')[1] || 'unknown').replace(/^x-/, '').toUpperCase());
            return { src: '' };
          }
          let buf;
          try {
            // Our zip object's Buffer as is (readAsBuffer would copy it).
            buf = await image.readAsArrayBuffer();
          } catch (err) {
            const c = err && err.code;
            if (c === 'too_big') skipped.tooBig += 1;
            else if (c === 'over_cap') skipped.overCap = file.stats.refusedParts.size;
            else if (c === 'over_refs') skipped.overRefs = file.stats.refusedRefParts.size;
            else if (c === 'over_budget') skipped.overBudget += 1;
            else skipped.unreadable += 1;
            return { src: '' };
          }
          if (byPart.has(buf)) return { src: `asset:${byPart.get(buf)}` };
          if (!buf || buf.length === 0) {
            skipped.unreadable += 1;
            return { src: '' };
          }
          collected.push({ mime: type, bytes: Buffer.from(buf.buffer, buf.byteOffset, buf.length), alt: typeof image.altText === 'string' ? image.altText : '' });
          byPart.set(buf, collected.length - 1);
          return { src: `asset:${collected.length - 1}` };
        }),
      }
    );
    html = typeof result.value === 'string' ? result.value : '';
  } catch (err) {
    // Our zip object's size answer comes through mammoth as is.
    if (err && err.code === 'docx_too_large' && err.status === 413) throw err;
    console.warn(`[report-import] docx conversion failed (${(err && (err.code || err.name)) || 'error'})`);
    throw badDocx();
  }

  const { blocks, notes } = htmlToBlocks(html);
  // Only the images a block shows go back, numbered in block order.
  const images = [];
  const index = new Map();
  for (const b of blocks) {
    if (b.type !== 'image') continue;
    const src = collected[b.image];
    if (!src) {
      b.image = -1;
      continue;
    }
    if (!index.has(b.image)) {
      index.set(b.image, images.length);
      images.push({ mime: src.mime, base64: src.bytes.toString('base64'), alt: _clip(_ws(src.alt).trim(), DOCX_ALT_MAX) });
    }
    b.image = index.get(b.image);
    if (!b.alt) b.alt = images[b.image].alt;
  }
  const kept = blocks.filter((b) => b.type !== 'image' || (b.image >= 0 && b.image < images.length));

  const warnings = [...notes];
  if (skipped.unsupported.size > 0) {
    warnings.push(`Images in ${[...skipped.unsupported].sort().join(', ')} format were left out. Save them as PNG or JPG to add them.`);
  }
  if (skipped.overCap > 0) warnings.push(`Images after the first ${DOCX_MAX_IMAGES} were left out.`);
  if (skipped.overRefs > 0) warnings.push(`Some images after the first ${DOCX_MAX_IMAGE_REFS} in the document were left out.`);
  if (skipped.tooBig > 0) warnings.push('Images over 10 MB were left out.');
  if (skipped.overBudget > 0) warnings.push('Images after the first 25 MB were left out.');
  if (skipped.unreadable > 0) warnings.push('Some images could not be read and were left out.');
  if (kept.length === 0) warnings.push('This document has no text or images to add.');
  return { blocks: kept, images, warnings };
}

module.exports = {
  PDF_MAX_BYTES,
  PDF_MAX_PAGES,
  PDF_MAX_CONCURRENT,
  PDF_TIMEOUT_MS,
  PDF_RENDER_SIDE,
  DOCX_MAX_BYTES,
  DOCX_MAX_BLOCKS,
  DOCX_MAX_IMAGES,
  DOCX_IMAGES_MAX_TOTAL_BYTES,
  DOCX_MAX_IMAGE_REFS,
  DOCX_MAX_CONCURRENT,
  DOCX_TIMEOUT_MS,
  ZIP_MAX_XML_ENTRY_BYTES,
  ZIP_MAX_XML_TOTAL_BYTES,
  activeDocxImports,
  DOCX_MIME,
  MESSAGES,
  isPdf,
  clampMaxPages,
  baseName,
  renderPdfPages,
  importPdf,
  chromeEnv,
  chromeLaunchOptions,
  PDF_MAX_IMAGE_PIXELS,
  PDF_PAGE_TIMEOUT_MS,
  activeImports,
  liveBrowsers,
  _closeBrowser,
  _trySandbox,
  _sandboxResult,
  SANDBOX_RETRY_MS,
  checkDocxZip,
  openDocxFile,
  htmlToBlocks,
  importDocx,
};
