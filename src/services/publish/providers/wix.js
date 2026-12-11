'use strict';

/**
 * Wix Blog adapter (pub/SPEC.md section 4, D6-D13, D18-D21).
 * Research: pub/research/provider-wix.md (sections 1-8, 10).
 *
 * Auth: a customer-pasted API key + site ID (D6). Every site-level call
 * sends `Authorization: <key>` and `wix-site-id: <siteId>`; the one
 * account-level call (site list, only when an account ID is given) sends
 * `wix-account-id` instead, never both (Wix rule).
 *
 * Body: Wix Blog has no HTML field. The body is a Ricos document built by
 * Wix's own converter (POST /ricos/v1/ricos-document/convert/to-ricos with
 * the IMAGE plugin). The HTML is split at top-level block boundaries under
 * 10,000 characters (the recipe limit; the schema says 30,000) and the node
 * lists are joined. Images are imported into Wix Media first (external URLs
 * do not render in posts) and every IMAGE node is pointed at its media id.
 *
 * Things Wix does that shape this file:
 *   - Bad credentials come back as 403 with an empty body, not 401.
 *   - 428 BLOG_NOT_INSTALLED when the Blog app is missing.
 *   - No rate-limit headers: on 429 we wait 60 s (Wix's advice).
 *   - A create takes 25-30 s and is not idempotent: 90 s timeout, and after
 *     an ambiguous failure we look for the post before anyone retries.
 *   - Right after a publish the draft status can still read UNPUBLISHED, so
 *     "live" is confirmed by reading the post (GET /blog/v3/posts/{id}).
 *   - The live URL is post.url { base, path } (fieldsets=URL); base may or
 *     may not carry the scheme. The URL pattern is configurable by the site,
 *     so it is never built by hand.
 *
 * Nothing here logs or returns the API key. Every thrown error goes through
 * redact() so even a provider echo of the key cannot reach a message.
 */

const crypto = require('crypto');
const cheerio = require('cheerio');
const { PublishError, CODES, isPublishError } = require('../errors');
const httpc = require('../http');
const signals = require('../signals');

const PROVIDER = 'wix';
const DEFAULT_API_BASE = 'https://www.wixapis.com';
const DASHBOARD_BASE = 'https://manage.wix.com/dashboard';
const STATIC_MEDIA_BASE = 'https://static.wixstatic.com/media';

const DEFAULT_TIMEOUT_MS = 20000;
const CONVERT_TIMEOUT_MS = 30000;
const WRITE_TIMEOUT_MS = 90000;      // create / update can take 25-30 s
const RATE_LIMIT_WAIT_S = 60;        // Wix: "wait a minute and then retry"
const CONVERT_CHUNK_CHARS = 10000;   // recipe limit (schema allows 30,000)
const MAX_POST_BYTES = 400 * 1024;   // Wix post size limit
const PAGE_LIMIT = 100;
const MAX_PAGES = 5;
const MAX_TITLE = 200;
const MAX_EXCERPT = 500;
const MAX_SLUG = 100;
const MAX_CATEGORIES = 10;
const MAX_TAGS = 30;
const MAX_ALT = 1000;
const MAX_KEYWORDS = 20;                // seoData.settings.keywords (research 3)
const MEDIA_FOLDER = '/SupaRank';
const FALLBACK_IMAGE_SIZE = { width: 1200, height: 800 };
// A post found after an ambiguous create must be this fresh to be ours.
const RECOVERY_WINDOW_MS = 10 * 60 * 1000;

const RICOS_PLUGINS = Object.freeze([
  'HEADING', 'LINK', 'IMAGE', 'TABLE', 'CODE_BLOCK', 'DIVIDER', 'HTML', 'VIDEO', 'COLLAPSIBLE_LIST',
  'INDENT', 'TEXT_COLOR', 'TEXT_HIGHLIGHT', 'LINK_BUTTON', 'GALLERY', 'LINE_SPACING',
]);

const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// Member statuses that cannot author a post. OFFLINE is a guest author and is
// fine. UNKNOWN is fine too: the PUBLIC fieldset we list members with returns
// status as UNKNOWN for every member (Wix List Members reference), so a known
// APPROVED member is only preferred, never required.
const UNSUITABLE_MEMBER_STATUS = new Set(['BLOCKED', 'PENDING', 'DELETED']);

const COPY = {
  blogMissing: 'Add the Wix Blog app to this site first.',
  authFailed: 'Wix did not accept this API key and site ID. Check that the key comes from the Wix account that owns the site. Check that the site ID is right.',
  permission: 'The Wix API key is missing a permission. Give the key access to Wix Blog, Ricos Documents, Media Manager and Members, then try again.',
  membersPermission: 'The Wix API key cannot read site members. Wix needs a site member as the post author. Give the key access to Members, then try again.',
  noMembers: 'This Wix site has no members. Wix needs a site member as the post author. Add a member in Wix, then try again.',
  noAuthor: 'Pick a post author for this Wix site. Open the connection settings and choose a member.',
  badAuthor: 'The post author is not a member of this Wix site anymore. Pick another author in the connection settings.',
  titleRequired: 'Wix needs a post title to publish. Add a title, then try again.',
  quota: 'The Wix media storage of this site is full.',
  tooLong: 'This article is too long for Wix. Wix allows about 400 KB per post.',
  badFields: 'Paste the Wix API key and the site ID.',
  badSiteId: 'The site ID does not look right. Copy it from the site dashboard address in Wix.',
  badAccountId: 'The account ID does not look right. Copy it from the API Keys page in Wix.',
  liveNotShownYet: 'Wix accepted the publish. The post does not show as live yet. We will check again in a few minutes.',
};

const WARN = {
  imageSkipped: (reason) => `An image was left out. ${reason}`.trim(),
  imageImport: 'An image could not be copied to Wix Media and was left out.',
  imageQuota: 'An image was left out. The Wix media storage of this site is full.',
  imageDropped: (n) => (n === 1 ? 'Wix did not keep one image from the article body.' : `Wix did not keep ${n} images from the article body.`),
  imageSize: 'The size of an image was not known yet. Check the image in Wix.',
  tagSkipped: 'A tag could not be created in Wix and was left out.',
  notLiveYet: 'Wix has not shown the post as live yet. We will check again and record the address when it is live.',
  pendingEdits: 'This post had unsaved edits in Wix. Those edits went live too.',
  liveUnchanged: 'The live post did not change. Your changes wait as a draft in Wix.',
  seoTitle: 'Wix did not confirm the SEO title. Check it in Wix.',
  seoDescription: 'Wix did not confirm the meta description. Check it in Wix.',
  categoriesLimit: `Wix allows ${MAX_CATEGORIES} categories per post. Only the first ${MAX_CATEGORIES} were sent.`,
  tagsLimit: `Wix allows ${MAX_TAGS} tags per post. Only the first ${MAX_TAGS} were sent.`,
};

// ─── test seams ─────────────────────────────────────────────────────────────

const defaultDeps = {
  sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  now: () => Date.now(),
  writeTimeoutMs: WRITE_TIMEOUT_MS,
  filePollDelaysMs: [300, 700, 1500, 2500, 3000],   // about 8 s for an import to turn READY
  liveReadDelaysMs: [0, 1000, 2000, 4000],          // Get Post right after a publish can lag
  recoveryDelayMs: 3000,                            // let a slow create land before we look for it
  chunkChars: CONVERT_CHUNK_CHARS,
};
let deps = { ...defaultDeps };

function __setTestDeps(overrides = {}) { deps = { ...deps, ...overrides }; }
function __resetTestDeps() { deps = { ...defaultDeps }; }

// ─── small helpers ──────────────────────────────────────────────────────────

function str(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function clip(v, max) {
  const s = str(v);
  return s.length > max ? s.slice(0, max).trim() : s;
}

function get(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function logStep(ctx, step, note) {
  try { if (ctx && typeof ctx.log === 'function') ctx.log(step, note); } catch { /* logging never fails a publish */ }
}

function connectionIdOf(conn, ctx) {
  const id = (ctx && ctx.connectionId) || (conn && (conn._id || conn.id));
  return id ? String(id) : undefined;
}

function settingsOf(conn) {
  return (conn && conn.settings && typeof conn.settings === 'object') ? conn.settings : {};
}

/**
 * The plain credentials of a connection. CORE may hand us the decrypted
 * object (conn.creds / conn.decryptedCredentials / conn.credentials as an
 * object) or the sealed blob (conn.credentials as a string), so all are read.
 */
function readCredentials(conn) {
  const direct = conn && (conn.creds || conn.decryptedCredentials);
  let creds = direct && typeof direct === 'object' ? direct : null;
  if (!creds && conn && conn.credentials && typeof conn.credentials === 'object') creds = conn.credentials;
  if (!creds && conn && typeof conn.credentials === 'string') {
    // Lazy: credentials.js loads the GSC model; unit tests pass objects.
    // eslint-disable-next-line global-require
    creds = require('../credentials').open(conn.credentials);
  }
  const apiKey = normalizeKey(creds && creds.apiKey);
  const siteId = str(creds && creds.siteId);
  if (!apiKey || !siteId) throw new PublishError(CODES.AUTH_FAILED, undefined, { provider: PROVIDER, detail: { reason: 'missing_credentials' } });
  return { apiKey, siteId, accountId: str(creds && creds.accountId) || null };
}

/** Accepts a key pasted with a "Bearer " prefix; Wix wants the raw key. */
function normalizeKey(v) {
  return str(v).replace(/^bearer\s+/i, '').trim();
}

/** A GUID from a pasted id or from a dashboard address like manage.wix.com/dashboard/<id>/home. */
function extractGuid(v) {
  const m = GUID.exec(str(v));
  return m ? m[0].toLowerCase() : '';
}

/**
 * Replaces the API key anywhere in an error before it leaves the adapter.
 * The shared scrubber may already have hidden part of an echoed key, so the
 * key's own segments (split at . - _) are hidden too, not only the whole key.
 */
function redact(err, creds) {
  const key = creds && creds.apiKey;
  if (!err || !key || key.length < 6) return err;
  const parts = [key, ...key.split(/[^A-Za-z0-9]+/).filter((s) => s.length >= 6)]
    .sort((a, b) => b.length - a.length);
  const scrub = (s) => {
    if (typeof s !== 'string') return s;
    let out = s;
    for (const p of parts) if (out.includes(p)) out = out.split(p).join('[hidden]');
    return out;
  };
  try {
    if (typeof err.message === 'string') err.message = scrub(err.message);
    if (typeof err.stack === 'string') err.stack = scrub(err.stack);
    if (err.detail && typeof err.detail === 'object') {
      for (const k of Object.keys(err.detail)) err.detail[k] = scrub(err.detail[k]);
    }
  } catch { /* best effort */ }
  return err;
}

async function guarded(creds, fn) {
  try {
    return await fn();
  } catch (err) {
    throw redact(err, creds);
  }
}

function editUrlFor(siteId) {
  // The dashboard address with the site ID is documented; deeper editor paths are not.
  return `${DASHBOARD_BASE}/${encodeURIComponent(siteId)}`;
}

// ─── HTTP ───────────────────────────────────────────────────────────────────

function apiRoot() {
  return httpc.apiBase(PROVIDER, DEFAULT_API_BASE);
}

/** Query string with repeated keys (Wix rejects comma-separated fieldsets). */
function queryString(query) {
  if (!query) return '';
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v == null) continue;
    if (Array.isArray(v)) v.forEach((x) => qs.append(k, String(x)));
    else qs.append(k, String(v));
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

/**
 * One Wix API call. `endpoint` is the path template for signals (no ids).
 * Site-level by default; `accountLevel` swaps wix-site-id for wix-account-id.
 */
function call(creds, method, path, { query, json, timeoutMs, endpoint, connectionId, accountLevel = false } = {}) {
  const headers = { authorization: creds.apiKey };
  if (accountLevel) headers['wix-account-id'] = creds.accountId;
  else headers['wix-site-id'] = creds.siteId;
  return httpc.providerFetch(PROVIDER, `${apiRoot()}${path}${queryString(query)}`, {
    method,
    headers,
    json,
    timeoutMs: timeoutMs || DEFAULT_TIMEOUT_MS,
    endpoint: `${method} ${endpoint || path}`,
    connectionId,
  });
}

// ─── error mapping ──────────────────────────────────────────────────────────

function appErrorCode(res) {
  const j = res && res.json;
  return str(get(j, 'details.applicationError.code')) || '';
}

function rawMessage(res) {
  const j = res && res.json;
  return j && typeof j.message === 'string' ? j.message : '';
}

/** Wix's system error body: `{"message":"","details":{}}` or nothing at all. */
function emptyWixBody(res) {
  if (!res) return true;
  if (res.json && typeof res.json === 'object') {
    const details = res.json.details;
    const noDetails = !details || (typeof details === 'object' && Object.keys(details).length === 0);
    return !str(res.json.message) && noDetails;
  }
  return !str(res.text);
}

function plainError(code, message, res, extra = {}) {
  return new PublishError(code, message, { provider: PROVIDER, providerStatus: res ? res.status : undefined, ...extra });
}

/**
 * Wix specific classification first, then the shared classifyHttp().
 * Never echoes a header or a request body.
 */
function wixError(res) {
  const status = Number(res && res.status) || 0;
  if (res && res.isHtml) return httpc.classifyHttp(PROVIDER, res) || plainError(CODES.UNEXPECTED_RESPONSE, undefined, res);
  const app = appErrorCode(res);
  const msg = rawMessage(res);
  if (status === 428 || app === 'BLOG_NOT_INSTALLED') {
    return plainError(CODES.PLAN_REQUIRED, COPY.blogMissing, res, { detail: { reason: 'blog_not_installed' } });
  }
  if (status === 429) {
    const retryAfter = httpc.retryAfterSeconds(res.headers) || RATE_LIMIT_WAIT_S;
    return plainError(CODES.RATE_LIMITED, undefined, res, { retryAfter });
  }
  if (status === 401) return plainError(CODES.AUTH_FAILED, COPY.authFailed, res);
  if (status === 403) {
    // Observed: a wrong key, a key from another account or a missing
    // wix-site-id all answer 403 with an empty body. A scope problem names it.
    if (app === 'PERMISSION_DENIED' || /PERMISSION_DENIED|permission/i.test(msg)) {
      return plainError(CODES.FORBIDDEN, COPY.permission, res, { detail: { reason: 'permission' } });
    }
    if (emptyWixBody(res)) return plainError(CODES.AUTH_FAILED, COPY.authFailed, res, { detail: { reason: 'empty_403' } });
  }
  if (status >= 400 && status < 500 && status !== 404) {
    if (app === 'POST_TITLE_REQUIRED') return plainError(CODES.VALIDATION, COPY.titleRequired, res);
    if (/missing post owner/i.test(msg) || /memberIds?\b.*do not exist/i.test(msg)) {
      return plainError(CODES.VALIDATION, COPY.badAuthor, res, { detail: { reason: 'author' } });
    }
    if (app === 'SITE_QUOTA_EXCEEDED') return plainError(CODES.VALIDATION, COPY.quota, res, { detail: { reason: 'quota' } });
  }
  return httpc.classifyHttp(PROVIDER, res) || plainError(CODES.UNEXPECTED_RESPONSE, undefined, res);
}

/** Throws unless `res` is a JSON success. */
function expectOk(res) {
  if (res.ok && !res.isHtml && res.json && typeof res.json === 'object') return res;
  if (res.ok && !res.isHtml) {
    // 2xx without a JSON object: the contract changed under us.
    throw plainError(CODES.UNEXPECTED_RESPONSE, undefined, res, { detail: { reason: 'not_json' } });
  }
  throw wixError(res);
}

/**
 * Checks fields we rely on. Missing ones are reported as contract drift
 * (signals) and fail with UNEXPECTED_RESPONSE.
 */
function requireFields(res, paths, { endpoint, connectionId, detail } = {}) {
  const missing = paths.filter((p) => {
    const v = get(res.json, p);
    return v === undefined || v === null || v === '';
  });
  if (!missing.length) return;
  signals.recordDrift(PROVIDER, { endpoint, missing, connectionId });
  throw plainError(CODES.UNEXPECTED_RESPONSE, undefined, res, { detail: { missing, ...(detail || {}) } });
}

function requireArray(res, path, opts) {
  if (Array.isArray(get(res.json, path))) return;
  signals.recordDrift(PROVIDER, { endpoint: opts.endpoint, missing: [path], connectionId: opts.connectionId });
  throw plainError(CODES.UNEXPECTED_RESPONSE, undefined, res, { detail: { missing: [path] } });
}

// ─── URLs and statuses ──────────────────────────────────────────────────────

/**
 * post.url { base, path } -> absolute URL. `base` may come with or without a
 * scheme (docs disagree), and a doubled scheme was seen in an SDK sample.
 */
function liveUrlFrom(url) {
  if (!url || typeof url !== 'object') return null;
  let base = str(url.base);
  const path = str(url.path);
  if (!base) return null;
  base = base.replace(/^(?:https?:\/\/)+(https?:\/\/)/i, '$1');
  if (!/^https?:\/\//i.test(base)) base = `https://${base.replace(/^\/+/, '')}`;
  const joined = `${base.replace(/\/+$/, '')}${path ? (path.startsWith('/') ? path : `/${path}`) : ''}`;
  try {
    const u = new URL(joined);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.href;
  } catch {
    return null;
  }
}

/** A site base for the connection (no post path). */
function siteUrlFromBase(url) {
  const full = liveUrlFrom({ base: url && url.base, path: '' });
  return full ? full.replace(/\/+$/, '') : null;
}

/** Draft status -> our remote status. Unknown enum values count as draft (Wix adds enums). */
function draftStatus(status) {
  const s = str(status).toUpperCase();
  if (s === 'SCHEDULED') return 'scheduled';
  if (s === 'DELETED') return 'unknown';
  return 'draft';
}

function dateMs(v) {
  const t = Date.parse(str(v));
  return Number.isFinite(t) ? t : null;
}

// ─── reads ──────────────────────────────────────────────────────────────────

/** GET /blog/v3/posts/{id}?fieldsets=URL. Returns the post or null when not live. */
async function readLivePost(creds, id, connectionId) {
  const endpoint = 'GET /blog/v3/posts/:id';
  const res = await call(creds, 'GET', `/blog/v3/posts/${encodeURIComponent(id)}`, {
    query: { fieldsets: ['URL'] }, endpoint: '/blog/v3/posts/:id', connectionId,
  });
  if (res.status === 404) return null;
  expectOk(res);
  requireFields(res, ['post.id', 'post.url.base'], { endpoint, connectionId, detail: { remoteId: id } });
  return res.json.post;
}

/** GET /blog/v3/draft-posts/{id}. Returns the draft or null on 404. */
async function readDraft(creds, id, connectionId) {
  const endpoint = 'GET /blog/v3/draft-posts/:id';
  const res = await call(creds, 'GET', `/blog/v3/draft-posts/${encodeURIComponent(id)}`, {
    query: { fieldsets: ['URL'] }, endpoint: '/blog/v3/draft-posts/:id', connectionId,
  });
  if (res.status === 404) return null;
  expectOk(res);
  requireFields(res, ['draftPost.id'], { endpoint, connectionId });
  return res.json.draftPost;
}

/**
 * Confirms a post is live and reads its exact public URL. Get Post can lag a
 * publish by a moment, so it is read a few times before we give up.
 */
async function confirmLive(creds, id, connectionId) {
  for (const delay of deps.liveReadDelaysMs) {
    if (delay > 0) await deps.sleep(delay);
    const post = await readLivePost(creds, id, connectionId);
    if (post) {
      const url = liveUrlFrom(post.url);
      if (!url) {
        signals.recordDrift(PROVIDER, { endpoint: 'GET /blog/v3/posts/:id', missing: ['post.url'], connectionId });
        throw plainError(CODES.UNEXPECTED_RESPONSE, undefined, null, { detail: { missing: ['post.url'], remoteId: id } });
      }
      return { post, url };
    }
  }
  return null;
}

/** Offset-paged list helper (categories, members, tags). */
async function pagedList(fetchPage, itemsPath) {
  const out = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const res = await fetchPage(page * PAGE_LIMIT);
    const items = get(res.json, itemsPath);
    out.push(...items);
    if (items.length < PAGE_LIMIT) break;
  }
  return out;
}

async function listCategories(creds, connectionId) {
  const endpoint = 'GET /blog/v3/categories';
  return pagedList(async (offset) => {
    const res = expectOk(await call(creds, 'GET', '/blog/v3/categories', {
      query: { 'paging.limit': PAGE_LIMIT, 'paging.offset': offset }, connectionId,
    }));
    requireArray(res, 'categories', { endpoint, connectionId });
    return res;
  }, 'categories');
}

async function listTags(creds, connectionId) {
  const endpoint = 'POST /blog/v3/tags/query';
  return pagedList(async (offset) => {
    const res = expectOk(await call(creds, 'POST', '/blog/v3/tags/query', {
      json: { query: { paging: { limit: PAGE_LIMIT, offset } } }, connectionId,
    }));
    requireArray(res, 'tags', { endpoint, connectionId });
    return res;
  }, 'tags');
}

async function listMembers(creds, connectionId) {
  const endpoint = 'GET /members/v1/members';
  return pagedList(async (offset) => {
    const res = expectOk(await call(creds, 'GET', '/members/v1/members', {
      query: { fieldsets: ['PUBLIC'], 'paging.limit': PAGE_LIMIT, 'paging.offset': offset }, connectionId,
    }));
    requireArray(res, 'members', { endpoint, connectionId });
    return res;
  }, 'members');
}

function memberName(m) {
  const p = (m && m.profile) || {};
  const c = (m && m.contact) || {};
  const full = [str(c.firstName), str(c.lastName)].filter(Boolean).join(' ');
  return str(p.nickname) || full || str(p.slug) || `Member ${String(m.id).slice(0, 6)}`;
}

function suitableMember(m) {
  return !!(m && str(m.id)) && !UNSUITABLE_MEMBER_STATUS.has(str(m.status).toUpperCase());
}

// ─── images ─────────────────────────────────────────────────────────────────

function tokenRegex(token) {
  const esc = String(token).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`["']${esc}["']`);
}

/** Width and height written on the rendered <img> of a token, when known. */
function htmlDims(html, token) {
  const esc = String(token).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`<img\\b[^>]*src=["']${esc}["'][^>]*>`, 'i').exec(html || '');
  if (!m) return null;
  const w = /\bwidth=["']?(\d+)/i.exec(m[0]);
  const h = /\bheight=["']?(\d+)/i.exec(m[0]);
  const width = w ? Number(w[1]) : 0;
  const height = h ? Number(h[1]) : 0;
  return width > 0 && height > 0 ? { width, height } : null;
}

function fileDims(file) {
  const img = get(file, 'media.image.image') || get(file, 'media.image') || null;
  const width = Number(img && img.width);
  const height = Number(img && img.height);
  return width > 0 && height > 0 ? { width, height } : null;
}

function mediaUrlFor(file) {
  const u = str(file && file.url);
  if (/^https:\/\//i.test(u)) return u;
  return `${STATIC_MEDIA_BASE}/${encodeURIComponent(file.id)}`;
}

/** Polls the file until READY to learn its size. Returns { dims, failed }. */
async function waitForFile(creds, fileId, connectionId) {
  for (const delay of deps.filePollDelaysMs) {
    if (delay > 0) await deps.sleep(delay);
    const res = await call(creds, 'GET', '/site-media/v1/files/get-file-by-id', {
      query: { fileId }, endpoint: '/site-media/v1/files/get-file-by-id', connectionId,
    });
    if (res.status === 404) continue; // an import can be invisible for a moment
    expectOk(res);
    const file = res.json.file || {};
    const state = str(file.operationStatus).toUpperCase();
    if (state === 'FAILED') return { dims: null, failed: true };
    const dims = fileDims(file);
    if (dims) return { dims, failed: false };
  }
  return { dims: null, failed: false };
}

/** Import from a public URL (Wix downloads it). */
async function importByUrl(creds, resolved, connectionId) {
  const json = {
    url: resolved.publicUrl,
    mediaType: 'IMAGE',
    displayName: resolved.filename || 'image',
    filePath: MEDIA_FOLDER,
  };
  if (resolved.mime) json.mimeType = resolved.mime;
  const res = expectOk(await call(creds, 'POST', '/site-media/v1/files/import', { json, connectionId }));
  requireFields(res, ['file.id'], { endpoint: 'POST /site-media/v1/files/import', connectionId });
  return res.json.file;
}

/**
 * Upload bytes (an image with no public URL, such as a data: URI). The upload
 * URL is on another Wix host, so the API key is NOT sent to it.
 */
async function importByBytes(creds, resolved, connectionId) {
  const mime = resolved.mime || 'image/jpeg';
  const fileName = resolved.filename || 'image';
  const gen = expectOk(await call(creds, 'POST', '/site-media/v1/files/generate-upload-url', {
    json: { mimeType: mime, fileName, filePath: MEDIA_FOLDER }, connectionId,
  }));
  requireFields(gen, ['uploadUrl'], { endpoint: 'POST /site-media/v1/files/generate-upload-url', connectionId });
  let target;
  try {
    target = new URL(gen.json.uploadUrl);
  } catch {
    throw plainError(CODES.UNEXPECTED_RESPONSE, undefined, gen, { detail: { reason: 'upload_url' } });
  }
  const httpOk = process.env.NODE_ENV !== 'production' && target.protocol === 'http:';
  if (target.protocol !== 'https:' && !httpOk) {
    throw plainError(CODES.UNEXPECTED_RESPONSE, undefined, gen, { detail: { reason: 'upload_url' } });
  }
  target.searchParams.set('filename', fileName);
  const res = await httpc.providerFetch(PROVIDER, target.href, {
    method: 'PUT',
    headers: { 'content-type': mime },
    body: resolved.bytes,
    timeoutMs: WRITE_TIMEOUT_MS,
    endpoint: 'PUT /site-media/upload',
    connectionId,
  });
  expectOk(res);
  requireFields(res, ['file.id'], { endpoint: 'PUT /site-media/upload', connectionId });
  return res.json.file;
}

// Errors that must stop the whole publish instead of skipping one image:
// the next calls would fail the same way, and nothing was written yet.
const FATAL_FOR_IMAGES = new Set([CODES.AUTH_FAILED, CODES.RATE_LIMITED, CODES.BLOCKED, CODES.PLAN_REQUIRED]);

/**
 * Imports one payload image into Wix Media (or reuses it from mediaMap).
 * Returns { id, url, width, height, alt, key } or null (skipped, warning added).
 */
async function importImage(creds, image, { html, mediaMap, cache, warnings, connectionId, needDims }) {
  let resolved;
  try {
    resolved = await image.resolve();
  } catch {
    resolved = { skipped: 'The image could not be read.' };
  }
  if (!resolved || resolved.skipped) {
    warnings.push(WARN.imageSkipped(str(resolved && resolved.skipped)));
    return null;
  }
  const key = resolved.hash || (resolved.bytes ? sha256(resolved.bytes) : null)
    || sha256(`src:${str(image.src) || str(resolved.publicUrl)}`);
  const alt = clip(image.alt, MAX_ALT);
  if (cache.has(key)) return { ...cache.get(key), alt };

  const known = mediaMap && mediaMap[key];
  if (known && str(known.remoteId)) {
    const dims = Number(known.width) > 0 && Number(known.height) > 0
      ? { width: Number(known.width), height: Number(known.height) }
      : (htmlDims(html, image.token) || FALLBACK_IMAGE_SIZE);
    const entry = { id: known.remoteId, url: str(known.url) || `${STATIC_MEDIA_BASE}/${known.remoteId}`, ...dims, key };
    cache.set(key, entry);
    return { ...entry, alt };
  }

  let file = null;
  try {
    if (resolved.publicUrl && /^https?:\/\//i.test(resolved.publicUrl)) {
      try {
        file = await importByUrl(creds, resolved, connectionId);
      } catch (err) {
        // Wix could not fetch our URL (private host in dev, firewall): send the bytes.
        // A full media store or a fatal error would fail the upload the same way.
        const quota = isPublishError(err) && err.detail && err.detail.reason === 'quota';
        if (!resolved.bytes || quota || (isPublishError(err) && FATAL_FOR_IMAGES.has(err.code))) throw err;
        file = await importByBytes(creds, resolved, connectionId);
      }
    } else if (resolved.bytes) {
      file = await importByBytes(creds, resolved, connectionId);
    }
  } catch (err) {
    if (isPublishError(err) && FATAL_FOR_IMAGES.has(err.code)) throw err;
    warnings.push(isPublishError(err) && err.detail && err.detail.reason === 'quota' ? WARN.imageQuota : WARN.imageImport);
    return null;
  }
  if (!file) {
    warnings.push(WARN.imageImport);
    return null;
  }

  let dims = fileDims(file);
  if (!dims && needDims) {
    let polled = { dims: null, failed: false };
    try {
      polled = await waitForFile(creds, file.id, connectionId);
    } catch (err) {
      if (isPublishError(err) && FATAL_FOR_IMAGES.has(err.code)) throw err;
    }
    if (polled.failed) {
      warnings.push(WARN.imageImport);
      return null;
    }
    dims = polled.dims || htmlDims(html, image.token);
    if (!dims) {
      warnings.push(WARN.imageSize);
      dims = FALLBACK_IMAGE_SIZE;
    }
  }
  const entry = { id: String(file.id), url: mediaUrlFor(file), ...(dims || {}), key };
  cache.set(key, entry);
  if (mediaMap) mediaMap[key] = { remoteId: entry.id, url: entry.url, width: entry.width || null, height: entry.height || null };
  return { ...entry, alt };
}

// ─── HTML -> Ricos ──────────────────────────────────────────────────────────

/** Local stand-in for images.finalizeHtml (token -> URL; unknown tokens dropped). */
function localFinalizeHtml(html, map) {
  return String(html || '').replace(/<img\b[^>]*?\bsrc=(["'])(sr-img:[^"']+)\1[^>]*>/gi, (tag, q, token) => {
    const entry = map[token];
    if (!entry || !entry.url) return '';
    const safeUrl = String(entry.url).replace(/"/g, '&quot;');
    return tag.replace(`${q}${token}${q}`, `"${safeUrl}"`);
  });
}

function finalizeHtml(html, map) {
  let images = null;
  try {
    // eslint-disable-next-line global-require
    images = require('../images');
  } catch {
    images = null;
  }
  if (images && typeof images.finalizeHtml === 'function') return images.finalizeHtml(html, map);
  return localFinalizeHtml(html, map);
}

function groupPieces(pieces, open, close, limit) {
  const out = [];
  let cur = '';
  for (const p of pieces) {
    if (cur && open.length + cur.length + p.length + close.length > limit) {
      out.push(`${open}${cur}${close}`);
      cur = '';
    }
    cur += p;
  }
  if (cur) out.push(`${open}${cur}${close}`);
  return out;
}

function piecesOf($, nodes, limit) {
  const out = [];
  for (const node of nodes) {
    const html = $.html(node);
    if (!html) continue;
    const children = node.children || [];
    if (html.length <= limit || node.type !== 'tag' || !children.length) {
      out.push(html);
      continue;
    }
    // An oversized container (long list, table): split its children and
    // repeat the wrapper around each group.
    const shell = $.html($(node).clone().empty());
    const close = `</${node.name}>`;
    const open = shell.endsWith(close) ? shell.slice(0, -close.length) : shell;
    const inner = piecesOf($, children, Math.max(1000, limit - open.length - close.length));
    out.push(...groupPieces(inner, open, close, limit));
  }
  return out;
}

/** Splits HTML at top-level block boundaries into chunks of at most `limit` characters. */
function splitHtml(html, limit = deps.chunkChars) {
  const src = String(html || '').trim();
  if (!src) return [];
  if (src.length <= limit) return [src];
  const $ = cheerio.load(src, null, false);
  return groupPieces(piecesOf($, $.root().contents().toArray(), limit), '', '', limit);
}

async function convertChunk(creds, chunk, connectionId) {
  const endpoint = 'POST /ricos/v1/ricos-document/convert/to-ricos';
  const res = expectOk(await call(creds, 'POST', '/ricos/v1/ricos-document/convert/to-ricos', {
    json: { html: chunk, options: { plugins: RICOS_PLUGINS } }, timeoutMs: CONVERT_TIMEOUT_MS, connectionId,
  }));
  requireArray(res, 'document.nodes', { endpoint, connectionId });
  return res.json.document.nodes;
}

function imageCandidates(node) {
  const img = (node.imageData && node.imageData.image) || {};
  const src = img.src;
  const list = [];
  if (typeof src === 'string') list.push(src);
  if (src && typeof src === 'object') list.push(src.url, src.id);
  list.push(img.url);
  return list.map(str).filter(Boolean);
}

function wixIdFromRef(ref) {
  const m = /^wix:image:\/\/v1\/([^/#?]+)/i.exec(ref);
  if (m) return m[1];
  const s = /^https:\/\/static\.wixstatic\.com\/media\/([^/?#]+)/i.exec(ref);
  return s ? decodeURIComponent(s[1]) : null;
}

/**
 * Points IMAGE nodes at Wix media ids (with width/height, which IMAGE nodes
 * need), drops images that would not render (external URLs), and keeps node
 * ids unique across converted chunks.
 */
function fixRicosNodes(nodes, media) {
  const byRef = new Map();
  for (const m of media) {
    byRef.set(m.url, m);
    byRef.set(m.id, m);
    byRef.set(`${STATIC_MEDIA_BASE}/${m.id}`, m);
  }
  const seen = new Set();
  let dropped = 0;
  let placed = 0;
  const uniqueId = (id) => {
    let n = 1;
    let next = `${id}-${n}`;
    while (seen.has(next)) { n += 1; next = `${id}-${n}`; }
    return next;
  };
  const visit = (list) => list.filter((node) => {
    if (!node || typeof node !== 'object') return false;
    if (typeof node.id === 'string' && node.id) {
      if (seen.has(node.id)) node.id = uniqueId(node.id);
      seen.add(node.id);
    }
    if (node.type === 'IMAGE') {
      const refs = imageCandidates(node);
      let match = null;
      for (const r of refs) {
        match = byRef.get(r) || byRef.get(r.split('?')[0]) || byRef.get(wixIdFromRef(r));
        if (match) break;
      }
      const img = (node.imageData && node.imageData.image) || {};
      if (match) {
        node.imageData = node.imageData || {};
        node.imageData.image = { ...img, src: { id: match.id }, width: match.width, height: match.height };
        if (!str(node.imageData.altText) && match.alt) node.imageData.altText = match.alt;
        if (!node.imageData.containerData) node.imageData.containerData = { width: { size: 'CONTENT' }, alignment: 'CENTER' };
        placed += 1;
      } else {
        // A Wix media id that we did not import is still a Wix file: keep it.
        const srcId = img.src && typeof img.src === 'object' ? str(img.src.id) : '';
        const wixOwned = (srcId && !/^https?:/i.test(srcId)) || refs.some((r) => wixIdFromRef(r));
        if (!wixOwned) { dropped += 1; return false; }
        placed += 1;
      }
    }
    if (Array.isArray(node.nodes)) node.nodes = visit(node.nodes);
    return true;
  });
  return { nodes: visit(nodes), dropped, placed };
}

/** The whole Ricos document for a payload body. */
async function buildRichContent(creds, html, media, connectionId, warnings) {
  const nodes = [];
  for (const chunk of splitHtml(html)) {
    nodes.push(...await convertChunk(creds, chunk, connectionId));
  }
  const fixed = fixRicosNodes(nodes, media);
  const lost = Math.max(fixed.dropped, media.length - fixed.placed);
  if (lost > 0) warnings.push(WARN.imageDropped(lost));
  const doc = { nodes: fixed.nodes };
  if (Buffer.byteLength(JSON.stringify(doc)) > MAX_POST_BYTES) {
    throw new PublishError(CODES.VALIDATION, COPY.tooLong, { provider: PROVIDER, retryable: false, detail: { reason: 'too_large' } });
  }
  return doc;
}

// ─── post fields ────────────────────────────────────────────────────────────

function seoDataFor(payload) {
  const tags = [];
  const title = clip(payload.seoTitle || payload.title, MAX_TITLE);
  const description = str(payload.metaDescription);
  // Do not set custom: true on the title tag; Wix rejects it (TAG_TYPE_NOT_ALLOWED).
  if (title) tags.push({ type: 'title', children: title, custom: false, disabled: false });
  if (description) tags.push({ type: 'meta', props: { name: 'description', content: description }, custom: false, disabled: false });
  const keyword = str(payload.focusKeyword);
  return {
    tags,
    settings: { preventAutoRedirect: false, keywords: keyword ? [{ term: keyword, isMain: true }] : [] },
  };
}

const isTitleTag = (t) => t.type === 'title';
const isDescriptionTag = (t) => t.type === 'meta' && str(get(t, 'props.name')).toLowerCase() === 'description';

/**
 * seoData for an update. Wix takes seoData.tags as the complete list
 * (research 5.1), so the tags set in Wix (robots, canonical, og:image...)
 * are sent back as they are. Only the title tag, the meta description tag
 * and the main keyword are ours; the other keywords and settings stay.
 */
function mergeSeoData(current, ours) {
  const cur = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  const curTags = Array.isArray(cur.tags) ? cur.tags.filter((t) => t && typeof t === 'object') : [];
  const replaceTitle = ours.tags.some(isTitleTag);
  const replaceDescription = ours.tags.some(isDescriptionTag);
  const kept = curTags.filter((t) => !(replaceTitle && isTitleTag(t)) && !(replaceDescription && isDescriptionTag(t)));
  const curSettings = cur.settings && typeof cur.settings === 'object' ? cur.settings : {};
  const curKeywords = Array.isArray(curSettings.keywords) ? curSettings.keywords.filter((k) => k && typeof k === 'object') : [];
  const main = ours.settings.keywords[0];
  const keywords = main
    ? [main, ...curKeywords.filter((k) => k.isMain !== true && str(k.term) !== main.term)].slice(0, MAX_KEYWORDS)
    : curKeywords;
  return {
    ...cur,
    tags: [...ours.tags, ...kept],
    settings: {
      ...curSettings,
      preventAutoRedirect: typeof curSettings.preventAutoRedirect === 'boolean' ? curSettings.preventAutoRedirect : ours.settings.preventAutoRedirect,
      keywords,
    },
  };
}

function resolveMemberId(conn, payload) {
  const options = (payload && payload.options) || {};
  const settings = settingsOf(conn);
  return str(options.memberId) || str(payload && payload.authorId) || str(settings.memberId) || str(settings.defaultAuthorId);
}

/** Tag ids for the post: ids pass through, { name } entries are created (Create Tag is idempotent by label). */
async function resolveTagIds(creds, tags, warnings, connectionId) {
  const ids = [];
  for (const t of Array.isArray(tags) ? tags : []) {
    if (ids.length >= MAX_TAGS) { warnings.push(WARN.tagsLimit); break; }
    if (typeof t === 'string' && t.trim()) { ids.push(t.trim()); continue; }
    const label = clip(t && (t.name || t.label), 200);
    if (!label) continue;
    try {
      const res = expectOk(await call(creds, 'POST', '/blog/v3/tags', { json: { label }, connectionId }));
      requireFields(res, ['tag.id'], { endpoint: 'POST /blog/v3/tags', connectionId });
      ids.push(String(res.json.tag.id));
    } catch (err) {
      if (isPublishError(err) && FATAL_FOR_IMAGES.has(err.code)) throw err;
      warnings.push(WARN.tagSkipped);
    }
  }
  return [...new Set(ids)];
}

function categoryIdsFor(conn, payload, warnings) {
  const list = Array.isArray(payload.categories) ? payload.categories : (settingsOf(conn).defaultCategoryIds || []);
  const ids = [...new Set(list.map((c) => str(typeof c === 'object' && c ? c.id : c)).filter(Boolean))];
  if (ids.length > MAX_CATEGORIES) warnings.push(WARN.categoriesLimit);
  return ids.slice(0, MAX_CATEGORIES);
}

/** Read-back of the SEO tags Wix stored, when the response carries them. */
function checkSeo(draftPost, payload, warnings) {
  const tags = get(draftPost, 'seoData.tags');
  if (!Array.isArray(tags)) return;
  const wantTitle = clip(payload.seoTitle || payload.title, MAX_TITLE);
  const wantDesc = str(payload.metaDescription);
  if (wantTitle && !tags.some((t) => t && t.type === 'title' && str(t.children) === wantTitle)) warnings.push(WARN.seoTitle);
  if (wantDesc && !tags.some((t) => t && t.type === 'meta' && get(t, 'props.name') === 'description'
    && str(get(t, 'props.content')) === wantDesc)) warnings.push(WARN.seoDescription);
}

/**
 * Every field we send on create and update (Wix replaces arrays and
 * richContent whole). An update (`existing` is the current draft) leaves the
 * author, categories and tags as they are on the site unless the person
 * picked them for this send; an empty list is not a request to clear them.
 * The author is still sent, as it is: publishing needs it from an API key.
 */
async function buildDraftPost(creds, conn, payload, ctx, { warnings, mediaMap, connectionId, existing = null }) {
  const memberId = existing
    ? str(payload.authorId) || str(existing.memberId) || resolveMemberId(conn, payload)
    : resolveMemberId(conn, payload);
  if (!memberId) throw new PublishError(CODES.VALIDATION, COPY.noAuthor, { provider: PROVIDER, detail: { reason: 'author' } });

  const html = String(payload.html || '');
  const cache = new Map();
  const tokenMap = {};
  const bodyMedia = [];
  logStep(ctx, 'images', 'Copying images to Wix Media');
  for (const image of Array.isArray(payload.images) ? payload.images : []) {
    if (!image || !image.token || typeof image.resolve !== 'function') continue;
    if (!tokenRegex(image.token).test(html)) continue;
    const m = await importImage(creds, image, { html, mediaMap, cache, warnings, connectionId, needDims: true });
    tokenMap[image.token] = m ? { url: m.url, alt: m.alt } : null;
    if (m && !bodyMedia.some((x) => x.id === m.id)) bodyMedia.push(m);
  }
  let media;
  const featured = payload.featuredImage;
  if (featured && typeof featured.resolve === 'function') {
    const m = await importImage(creds, featured, { html, mediaMap, cache, warnings, connectionId, needDims: false });
    if (m) {
      media = { wixMedia: { image: { id: m.id } }, displayed: true, custom: true };
      if (m.alt) media.altText = m.alt;
    }
  }

  logStep(ctx, 'convert', 'Converting the article to the Wix format');
  const finalHtml = finalizeHtml(html, tokenMap);
  const richContent = await buildRichContent(creds, finalHtml, bodyMedia, connectionId, warnings);

  const draftPost = { title: clip(payload.title, MAX_TITLE), memberId, richContent, seoData: seoDataFor(payload) };
  const excerpt = clip(payload.excerpt, MAX_EXCERPT);
  if (excerpt) draftPost.excerpt = excerpt;
  const slug = clip(payload.slug, MAX_SLUG);
  if (slug) draftPost.seoSlug = slug;
  if (!existing) {
    draftPost.categoryIds = categoryIdsFor(conn, payload, warnings);
    draftPost.tagIds = await resolveTagIds(creds, payload.tags, warnings, connectionId);
  } else {
    const categoryIds = Array.isArray(payload.categories) ? categoryIdsFor(conn, payload, warnings) : [];
    if (categoryIds.length) draftPost.categoryIds = categoryIds;
    const tagIds = Array.isArray(payload.tags) && payload.tags.length ? await resolveTagIds(creds, payload.tags, warnings, connectionId) : [];
    if (tagIds.length) draftPost.tagIds = tagIds;
  }
  if (media) draftPost.media = media;
  // `language` is left out on purpose: a non-default language on a site
  // without Wix Multilingual is unverified (research 3.5).
  return draftPost;
}

// ─── create / update ────────────────────────────────────────────────────────

/** A network error, a timeout or a 5xx on a write: Wix may have saved it anyway. */
function isAmbiguous(errOrRes) {
  if (isPublishError(errOrRes)) return errOrRes.code === CODES.UPSTREAM && !errOrRes.providerStatus;
  return !!errOrRes && Number(errOrRes.status) >= 500;
}

/** A post created at or after `since`, found by slug (live first) or title (drafts). */
async function findRecent(creds, { slug, title, since }, connectionId) {
  const fresh = (...dates) => dates.map(dateMs).some((t) => t !== null && t >= since);
  if (slug) {
    const live = await postBySlug(creds, slug, connectionId);
    if (live && fresh(live.firstPublishedDate, live.createdDate, live.lastPublishedDate)) {
      return { id: String(live.id), live: true };
    }
  }
  const draft = await draftByQuery(creds, { slug, title }, connectionId);
  if (draft && fresh(draft.createdDate, draft.editedDate)) return { id: String(draft.id), live: false };
  return null;
}

async function postBySlug(creds, slug, connectionId) {
  const res = await call(creds, 'GET', `/blog/v3/posts/slugs/${encodeURIComponent(slug)}`, {
    query: { fieldsets: ['URL'] }, endpoint: '/blog/v3/posts/slugs/:slug', connectionId,
  });
  if (res.status === 404) return null;
  expectOk(res);
  requireFields(res, ['post.id'], { endpoint: 'GET /blog/v3/posts/slugs/:slug', connectionId });
  return res.json.post;
}

/**
 * Non-live drafts matched by slug or title. Which draft fields are filterable
 * is not documented, so the newest page is read and matched here.
 */
async function draftByQuery(creds, { slug, title }, connectionId) {
  if (!slug && !title) return null;
  const res = await call(creds, 'POST', '/blog/v3/draft-posts/query', {
    json: { query: { paging: { limit: PAGE_LIMIT } } }, connectionId,
  });
  if (res.status === 400) return null; // query shape refused: no match rather than a failure
  expectOk(res);
  requireArray(res, 'draftPosts', { endpoint: 'POST /blog/v3/draft-posts/query', connectionId });
  const list = res.json.draftPosts;
  return list.find((d) => d && slug && str(d.seoSlug) === slug)
    || list.find((d) => d && title && str(d.title) === title)
    || null;
}

/** POST /blog/v3/draft-posts. Returns { id, draftPost | null } (null after a recovery). */
async function createPost(creds, draftPost, publish, ctx, connectionId) {
  const endpoint = 'POST /blog/v3/draft-posts';
  const startedAt = deps.now();
  if (ctx && typeof ctx.markRemoteWrite === 'function') await ctx.markRemoteWrite();
  logStep(ctx, 'create', publish ? 'Creating the post and publishing it' : 'Creating the draft');
  let res;
  let failure;
  try {
    res = await call(creds, 'POST', '/blog/v3/draft-posts', {
      json: { draftPost, publish, fieldsets: ['URL'] }, timeoutMs: deps.writeTimeoutMs, connectionId,
    });
    if (!res.ok && isAmbiguous(res)) failure = wixError(res);
  } catch (err) {
    if (!isAmbiguous(err)) throw err;
    failure = err;
  }
  if (failure) {
    // The create may have landed: look before anyone retries (no duplicates).
    logStep(ctx, 'recover', 'Checking whether Wix saved the post');
    await deps.sleep(deps.recoveryDelayMs);
    let found = null;
    try {
      found = await findRecent(creds, { slug: draftPost.seoSlug, title: draftPost.title, since: startedAt - 60000 }, connectionId);
    } catch { /* the lookup is best effort; the original error is what matters */ }
    if (!found) {
      failure.detail = { ...(failure.detail || {}), reason: (failure.detail && failure.detail.reason) || 'ambiguous_create', ambiguousCreate: true };
      throw failure;
    }
    return { id: found.id, draftPost: null, recovered: true, live: found.live };
  }
  expectOk(res);
  requireFields(res, ['draftPost.id'], { endpoint, connectionId });
  return { id: String(res.json.draftPost.id), draftPost: res.json.draftPost, recovered: false };
}

/** PATCH /blog/v3/draft-posts/{id} with an action. */
async function patchPost(creds, id, draftPost, action, connectionId) {
  const endpoint = 'PATCH /blog/v3/draft-posts/:id';
  const res = await call(creds, 'PATCH', `/blog/v3/draft-posts/${encodeURIComponent(id)}`, {
    json: { draftPost: { ...draftPost, id }, action, fieldsets: ['URL'] },
    timeoutMs: deps.writeTimeoutMs,
    endpoint: '/blog/v3/draft-posts/:id',
    connectionId,
  });
  expectOk(res);
  requireFields(res, ['draftPost.id'], { endpoint, connectionId });
  return res.json.draftPost;
}

/** Publishes an existing draft. The publish endpoint first; UPDATE_PUBLISH with memberId if Wix wants an owner. */
async function publishExisting(creds, conn, id, connectionId) {
  const res = await call(creds, 'POST', `/blog/v3/draft-posts/${encodeURIComponent(id)}/publish`, {
    json: {}, timeoutMs: deps.writeTimeoutMs, endpoint: '/blog/v3/draft-posts/:id/publish', connectionId,
  });
  if (res.ok) {
    expectOk(res);
    return;
  }
  const err = wixError(res);
  const memberId = resolveMemberId(conn, {});
  if (err.code === CODES.VALIDATION && err.detail && err.detail.reason === 'author' && memberId) {
    await patchPost(creds, id, { memberId }, 'UPDATE_PUBLISH', connectionId);
    return;
  }
  throw err;
}

/** The result shape for a post we just wrote. */
async function resultFor(creds, conn, id, { wantLive, draftPost, warnings, mediaMap, connectionId }) {
  const editUrl = editUrlFor(creds.siteId);
  if (wantLive) {
    const live = await confirmLive(creds, id, connectionId);
    if (live) {
      return {
        remoteId: id, remoteStatus: 'published', url: live.url, editUrl,
        slug: str(live.post.slug) || str(draftPost && draftPost.seoSlug) || null, warnings, mediaMap,
      };
    }
    warnings.push(WARN.notLiveYet);
  }
  return {
    remoteId: id,
    // Not confirmed live by Get Post: a draft (a draft status of PUBLISHED is not proof).
    remoteStatus: draftPost ? draftStatus(draftPost.status) : 'draft',
    url: null,
    editUrl,
    slug: str(draftPost && draftPost.seoSlug) || null,
    warnings,
    mediaMap,
  };
}

// ─── adapter methods ────────────────────────────────────────────────────────

function parseFields(input) {
  const fields = (input && input.fields) || {};
  const apiKey = normalizeKey(fields.apiKey);
  const rawSite = str(fields.siteId);
  if (!apiKey || !rawSite || /\s/.test(apiKey)) {
    throw new PublishError(CODES.INVALID_CREDENTIALS_FORMAT, COPY.badFields, { provider: PROVIDER });
  }
  const siteId = extractGuid(rawSite);
  if (!siteId) throw new PublishError(CODES.INVALID_CREDENTIALS_FORMAT, COPY.badSiteId, { provider: PROVIDER });
  const rawAccount = str(fields.accountId);
  const accountId = rawAccount ? extractGuid(rawAccount) : '';
  if (rawAccount && !accountId) throw new PublishError(CODES.INVALID_CREDENTIALS_FORMAT, COPY.badAccountId, { provider: PROVIDER });
  return { apiKey, siteId, accountId: accountId || null };
}

/** Site name and URL from the account's site list (needs an account ID). Best effort. */
async function siteFromAccount(creds, connectionId) {
  if (!creds.accountId) return null;
  let cursor = null;
  for (let page = 0; page < 3; page += 1) {
    const paging = cursor ? { limit: PAGE_LIMIT, cursor } : { limit: PAGE_LIMIT };
    const res = await call(creds, 'POST', '/site-list/v2/sites/query', {
      json: { query: { filter: { namespace: { $in: ['WIX', 'HEADLESS'] } }, cursorPaging: paging } },
      accountLevel: true,
      connectionId,
    });
    if (!res.ok || !res.json || !Array.isArray(res.json.sites)) return null;
    const site = res.json.sites.find((s) => s && str(s.id).toLowerCase() === creds.siteId);
    if (site) return { name: str(site.displayName) || null, url: str(site.viewUrl) || null };
    cursor = str(get(res.json, 'metadata.cursors.next'));
    if (!get(res.json, 'metadata.hasNext') || !cursor) return null;
  }
  return null;
}

/** The newest live post (for the site base URL and a likely author). Best effort. */
async function newestPost(creds, connectionId) {
  const res = await call(creds, 'POST', '/blog/v3/posts/query', {
    json: { query: { paging: { limit: 1 } }, fieldsets: ['URL'] }, connectionId,
  });
  if (!res.ok || !res.json || !Array.isArray(res.json.posts)) return null;
  return res.json.posts[0] || null;
}

function cleanSiteUrl(u) {
  const s = str(u);
  if (!s) return null;
  const full = liveUrlFrom({ base: s, path: '' });
  return full ? full.replace(/\/+$/, '') : null;
}

/** Picks the default author: an existing post's author first, then the first suitable member. */
function pickMember(members, post) {
  const authorOfPost = str(post && post.memberId);
  if (authorOfPost && (!members || members.some((m) => m && m.id === authorOfPost))) return authorOfPost;
  const list = (members || []).filter(suitableMember);
  const m = list.find((x) => str(x.status).toUpperCase() === 'APPROVED') || list[0];
  return m ? String(m.id) : '';
}

async function verify(input, ctx = {}) {
  const creds = parseFields(input);
  return guarded(creds, async () => {
    const connectionId = ctx.connectionId;
    // 1. Credentials + Blog app: one cheap Read Blog call.
    const catRes = await call(creds, 'GET', '/blog/v3/categories', {
      query: { 'paging.limit': 1, fieldsets: ['URL'] }, connectionId,
    });
    expectOk(catRes);
    requireArray(catRes, 'categories', { endpoint: 'GET /blog/v3/categories', connectionId });
    const firstCategory = catRes.json.categories[0] || null;

    // 2. Site name and URL: account site list when we can, else the URL Wix gives posts / categories.
    const post = await newestPost(creds, connectionId).catch(() => null);
    const listed = await siteFromAccount(creds, connectionId).catch(() => null);
    const siteUrl = cleanSiteUrl(listed && listed.url)
      || siteUrlFromBase(post && post.url)
      || siteUrlFromBase(firstCategory && firstCategory.url)
      || null;
    let name = (listed && listed.name) || null;
    if (!name && siteUrl) {
      try { name = new URL(siteUrl).host; } catch { name = null; }
    }
    name = name || 'Wix site';

    // 3. Author: Wix needs a site member as the post owner for API-key calls.
    let members = null;
    try {
      members = await listMembers(creds, connectionId);
    } catch (err) {
      if (!(isPublishError(err) && err.code === CODES.FORBIDDEN)) throw err;
    }
    const memberId = pickMember(members, post);
    if (!memberId) {
      if (members === null) throw new PublishError(CODES.FORBIDDEN, COPY.membersPermission, { provider: PROVIDER, detail: { reason: 'members_permission' } });
      throw new PublishError(CODES.VALIDATION, COPY.noMembers, { provider: PROVIDER, detail: { reason: 'no_members' } });
    }

    logStep(ctx, 'verify', 'Wix accepted the API key');
    const credentials = { apiKey: creds.apiKey, siteId: creds.siteId };
    if (creds.accountId) credentials.accountId = creds.accountId;
    return {
      siteUrl,
      siteKey: creds.siteId,
      name,
      account: { id: creds.siteId, label: name, wixSiteId: creds.siteId, ...(creds.accountId ? { wixAccountId: creds.accountId } : {}) },
      credentials,
      settings: { memberId },
      detected: {
        platformVersion: null,
        apiVersion: adapter.meta.apiVersion,
        capabilities: { membersReadable: members !== null, memberCount: members ? members.length : null },
      },
      scopes: [],
      tokenExpiresAt: null,
    };
  });
}

async function healthCheck(conn, ctx = {}) {
  let creds;
  try {
    creds = readCredentials(conn);
  } catch (err) {
    return { ok: false, code: err.code || CODES.AUTH_FAILED, message: err.message };
  }
  const connectionId = connectionIdOf(conn, ctx);
  try {
    return await guarded(creds, async () => {
      const res = await call(creds, 'GET', '/blog/v3/categories', { query: { 'paging.limit': 1 }, connectionId });
      expectOk(res);
      requireArray(res, 'categories', { endpoint: 'GET /blog/v3/categories', connectionId });
      const memberId = str(settingsOf(conn).memberId);
      if (memberId) {
        const m = await call(creds, 'GET', `/members/v1/members/${encodeURIComponent(memberId)}`, {
          endpoint: '/members/v1/members/:id', connectionId,
        });
        if (m.status === 404) return { ok: false, code: CODES.VALIDATION, message: COPY.badAuthor };
        // A key without the Members permission cannot check; that is not a broken connection.
        if (!m.ok && m.status !== 403) expectOk(m);
      }
      return { ok: true, detected: { apiVersion: adapter.meta.apiVersion } };
    });
  } catch (err) {
    if (!isPublishError(err)) throw err;
    return { ok: false, code: err.code, message: err.message };
  }
}

async function listDestinations(conn, ctx = {}) {
  const creds = readCredentials(conn);
  const connectionId = connectionIdOf(conn, ctx);
  return guarded(creds, async () => {
    const categories = (await listCategories(creds, connectionId))
      .filter((c) => c && c.id)
      .map((c) => ({ id: String(c.id), name: str(c.label) || String(c.id) }));
    const tags = (await listTags(creds, connectionId))
      .filter((t) => t && t.id)
      .map((t) => ({ id: String(t.id), name: str(t.label) || String(t.id) }));
    let members = [];
    try {
      members = (await listMembers(creds, connectionId))
        .filter(suitableMember)
        .map((m) => ({ id: String(m.id), name: memberName(m) }));
    } catch (err) {
      if (!(isPublishError(err) && err.code === CODES.FORBIDDEN)) throw err;
    }
    // Members are the authors on Wix; both keys are filled for the UI.
    return { categories, tags, members, authors: members };
  });
}

/**
 * The remote post for a record: by remoteId first, then by slug (live post),
 * then by slug or title among recent drafts. `createdAfter` (Date or ms)
 * ignores older posts, so a retry never adopts an unrelated post that
 * happens to share the slug: a live post Wix made before it (it only went
 * live since) is skipped like the other adapters skip it. A match Wix made
 * at or after `createdAfter` and no later than `createdBefore` (when the
 * send's last write ended, if known) says so with createdAfterChecked, so
 * CORE may update it even when it is live (a create in publish mode whose
 * answer was lost). Without `createdAfter` a match is still returned, never
 * with that flag. A draft Wix marks PUBLISHED is reported as live.
 */
async function findExisting(conn, { remoteId, slug, title, createdAfter, createdBefore } = {}, ctx = {}) {
  const creds = readCredentials(conn);
  const connectionId = connectionIdOf(conn, ctx);
  return guarded(creds, async () => {
    const editUrl = editUrlFor(creds.siteId);
    if (str(remoteId)) {
      const draft = await readDraft(creds, str(remoteId), connectionId);
      if (draft) {
        const live = await readLivePost(creds, str(remoteId), connectionId);
        if (live) return { remoteId: String(draft.id), remoteStatus: 'published', url: liveUrlFrom(live.url), editUrl, slug: str(live.slug) || null };
        return { remoteId: String(draft.id), remoteStatus: draftStatus(draft.status), url: null, editUrl, slug: str(draft.seoSlug) || null };
      }
    }
    const since = createdAfter ? new Date(createdAfter).getTime() : null;
    const before = createdBefore ? new Date(createdBefore).getTime() : NaN;
    const until = Number.isFinite(before) ? before : null;
    const recentEnough = (...dates) => since === null || dates.map(dateMs).some((t) => t !== null && t >= since);
    // Made while the send wrote: the only posts vouched for.
    const madeInWindow = (v) => since !== null && dateMs(v) !== null && dateMs(v) >= since && (until === null || dateMs(v) <= until);
    const s = str(slug);
    if (s) {
      const live = await postBySlug(creds, s, connectionId);
      if (live && recentEnough(live.firstPublishedDate, live.createdDate)) {
        // Get Post may not carry createdDate; the post's draft does.
        const created = since === null ? null : (live.createdDate || await draftCreatedDate(creds, live.id, connectionId));
        // Made before the first attempt: the site's own post, so the lookup
        // goes on to our drafts. When that date is unknown it is returned,
        // not vouched for (CORE then leaves it alone).
        if (!(since !== null && dateMs(created) !== null && dateMs(created) < since)) {
          const out = { remoteId: String(live.id), remoteStatus: 'published', url: liveUrlFrom(live.url), editUrl, slug: str(live.slug) || s };
          if (madeInWindow(created)) out.createdAfterChecked = true;
          return out;
        }
      }
    }
    const draft = await draftByQuery(creds, { slug: s, title: str(title) }, connectionId);
    // When it was created, not when it was last edited: an old draft of the
    // site edited since the first attempt is still not ours.
    if (draft && recentEnough(draft.createdDate || draft.editedDate)) {
      // A PUBLISHED draft is a live post: CORE's live rules must see it.
      const published = str(draft.status).toUpperCase() === 'PUBLISHED';
      const live = published ? await readLivePost(creds, String(draft.id), connectionId) : null;
      const out = {
        remoteId: String(draft.id),
        remoteStatus: published ? 'published' : draftStatus(draft.status),
        url: live ? liveUrlFrom(live.url) : null,
        editUrl,
        slug: str(live && live.slug) || str(draft.seoSlug) || null,
      };
      if (madeInWindow(draft.createdDate)) out.createdAfterChecked = true;
      return out;
    }
    return null;
  });
}

/** When Wix made a post, from its draft; null when that cannot be read (then nothing is vouched for). */
async function draftCreatedDate(creds, id, connectionId) {
  try {
    const draft = await readDraft(creds, String(id), connectionId);
    return draft ? draft.createdDate || null : null;
  } catch {
    return null;
  }
}

async function upsertPost(conn, payload, ctx = {}) {
  const creds = readCredentials(conn);
  const connectionId = connectionIdOf(conn, ctx);
  return guarded(creds, async () => {
    const warnings = [];
    const mediaMap = { ...((payload && payload.mediaMap) || {}) };
    const wantLive = payload.mode === 'publish';
    const remoteId = str(payload.remoteId);

    // Update: read the current draft first (status, pending edits in Wix).
    let existing = null;
    if (remoteId) {
      existing = await readDraft(creds, remoteId, connectionId);
      if (!existing) throw new PublishError(CODES.NOT_FOUND, undefined, { provider: PROVIDER, providerStatus: 404 });
    }

    // From the first import on, an error carries the media map (CORE saves
    // it, so the next try reuses the files) and the post once it exists.
    let postId = remoteId || null;
    try {
      const draftPost = await buildDraftPost(creds, conn, payload, ctx, { warnings, mediaMap, connectionId, existing });
      if (existing) draftPost.seoData = mergeSeoData(existing.seoData, draftPost.seoData);

      if (!remoteId) {
        const created = await createPost(creds, draftPost, wantLive, ctx, connectionId);
        postId = created.id;
        if (created.recovered && wantLive && !created.live) await publishExisting(creds, conn, created.id, connectionId);
        if (created.draftPost) checkSeo(created.draftPost, payload, warnings);
        return await resultFor(creds, conn, created.id, { wantLive, draftPost: created.draftPost, warnings, mediaMap, connectionId });
      }

      const wasLive = str(existing.status).toUpperCase() === 'PUBLISHED';
      // UPDATE keeps the live post as it is; UPDATE_PUBLISH sends the changes live.
      const action = wantLive ? 'UPDATE_PUBLISH' : 'UPDATE';
      if (wantLive && existing.hasUnpublishedChanges === true) warnings.push(WARN.pendingEdits);
      logStep(ctx, 'update', wantLive ? 'Updating the live post' : 'Updating the draft');
      const updated = await patchPost(creds, remoteId, draftPost, action, connectionId);
      checkSeo(updated, payload, warnings);
      if (!wantLive && wasLive) {
        warnings.push(WARN.liveUnchanged);
        return await resultFor(creds, conn, remoteId, { wantLive: true, draftPost: updated, warnings, mediaMap, connectionId });
      }
      return await resultFor(creds, conn, remoteId, { wantLive, draftPost: updated, warnings, mediaMap, connectionId });
    } catch (err) {
      if (isPublishError(err)) {
        err.detail = { ...(err.detail && typeof err.detail === 'object' ? err.detail : {}), mediaMap };
        if (postId) Object.assign(err.detail, { remoteId: String(postId), editUrl: editUrlFor(creds.siteId) });
      }
      throw err;
    }
  });
}

/**
 * Publishes a remote draft (scheduled go-live). Get Post can lag a publish
 * (research 3), so a publish Wix took but does not show yet is a retryable
 * failure, not "not live". Every try reads first: a post already live is
 * only read back, and a draft Wix already marks PUBLISHED is not published
 * a second time.
 */
async function goLive(conn, remoteId, ctx = {}) {
  const creds = readCredentials(conn);
  const connectionId = connectionIdOf(conn, ctx);
  return guarded(creds, async () => {
    const id = str(remoteId);
    if (!id) throw new PublishError(CODES.NOT_FOUND, undefined, { provider: PROVIDER });
    const editUrl = editUrlFor(creds.siteId);
    const liveResult = (post, url) => ({ remoteId: id, remoteStatus: 'published', url, editUrl, slug: str(post.slug) || null, warnings: [] });

    const already = await readLivePost(creds, id, connectionId);
    const alreadyUrl = already ? liveUrlFrom(already.url) : null;
    if (alreadyUrl) return liveResult(already, alreadyUrl);
    const draft = await readDraft(creds, id, connectionId);
    if (!draft) throw new PublishError(CODES.NOT_FOUND, undefined, { provider: PROVIDER, providerStatus: 404 });
    if (str(draft.status).toUpperCase() !== 'PUBLISHED') {
      logStep(ctx, 'go_live', 'Publishing the draft');
      await publishExisting(creds, conn, id, connectionId);
    }
    const live = await confirmLive(creds, id, connectionId);
    if (live) return liveResult(live.post, live.url);
    throw new PublishError(CODES.UPSTREAM, COPY.liveNotShownYet, {
      provider: PROVIDER, retryable: true, retryAfter: 60, detail: { reason: 'live_not_confirmed', remoteId: id },
    });
  });
}

async function getStatus(conn, remoteId, ctx = {}) {
  const creds = readCredentials(conn);
  const connectionId = connectionIdOf(conn, ctx);
  return guarded(creds, async () => {
    const id = str(remoteId);
    const editUrl = editUrlFor(creds.siteId);
    if (!id) return { exists: false, remoteStatus: 'unknown', url: null, editUrl };
    const live = await readLivePost(creds, id, connectionId);
    if (live) {
      const url = liveUrlFrom(live.url);
      return { exists: true, remoteStatus: 'published', url, editUrl };
    }
    const draft = await readDraft(creds, id, connectionId);
    if (!draft) return { exists: false, remoteStatus: 'unknown', url: null, editUrl };
    // A draft that says PUBLISHED but has no live post yet is not confirmed: keep checking.
    return { exists: str(draft.status).toUpperCase() !== 'DELETED', remoteStatus: draftStatus(draft.status), url: null, editUrl };
  });
}

/** API keys cannot be revoked by a third party; the owner deletes them in Wix. */
async function revoke() {
  return undefined;
}

const adapter = {
  id: PROVIDER,
  name: 'Wix',
  meta: {
    apiLabel: 'Wix Blog REST API',
    apiVersion: 'v3',
    ricosVersion: 'v1',
    siteMediaVersion: 'v1',
    docsUrl: 'https://dev.wix.com/docs/api-reference/business-solutions/blog/draft-posts/create-draft-post',
    changelogUrl: 'https://dev.wix.com/changelog/json',
    // The monitor reads these two (providerWatch.watchFor).
    changelogFeedUrl: 'https://dev.wix.com/changelog/json',
    statusPageUrl: 'https://status.wix.com',
    helpUrl: 'https://support.wix.com/en/article/managing-your-wix-api-keys',
  },
  authMethods: [{
    id: 'api_key',
    label: 'API key',
    kind: 'paste',
    available: () => true,
    fields: [
      { name: 'apiKey', label: 'API key', secret: true },
      { name: 'siteId', label: 'Site ID', secret: false },
      { name: 'accountId', label: 'Account ID (optional)', secret: false },
    ],
  }],
  capabilities: {
    categories: true,
    tags: true,
    authors: true,
    featuredImage: true,
    seo: 'native',
    bodyImages: 'upload',
    embeds: false,
  },
  verify,
  healthCheck,
  listDestinations,
  findExisting,
  upsertPost,
  goLive,
  getStatus,
  revoke,
  __setTestDeps,
  __resetTestDeps,
  _internals: {
    liveUrlFrom, splitHtml, fixRicosNodes, localFinalizeHtml, wixError, readCredentials, extractGuid, seoDataFor,
    pickMember, suitableMember,
    RICOS_PLUGINS, COPY, WARN, WRITE_TIMEOUT_MS, RATE_LIMIT_WAIT_S,
  },
};

module.exports = adapter;
