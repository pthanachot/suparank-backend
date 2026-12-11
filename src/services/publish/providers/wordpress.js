/**
 * WordPress adapter (pub/SPEC.md D6-D13, D18-D21, section 4).
 *
 * Self-hosted WordPress (and WordPress.com sites with hosting features)
 * through the core REST API `wp/v2`, signed in with an application password
 * over HTTP Basic auth. Research: pub/research/provider-wordpress.md and
 * pub/research/wp-seo-plugins-and-playground.md.
 *
 * Rules this file keeps:
 *   - Every request goes through http.siteFetch (SSRF pinned, same host
 *     redirects only, no https -> http downgrade).
 *   - A new post is always created as a draft. SEO fields are written next,
 *     then the post is flipped to publish, then it is read back. This avoids
 *     a live post without SEO, and WordPress drops unknown meta silently, so
 *     only the read back tells us what stuck (warnings, never failures).
 *   - The live URL is the `link` of the re-read post once its status is
 *     `publish` (a draft's link is the plain ?p=ID form).
 *   - Images are uploaded as bytes to the media library, alt text is set
 *     afterwards, and uploads are reused on update through mediaMap (D12).
 *   - A failed image or SEO field is a warning. It never fails the publish.
 *   - Nothing here logs or returns the application password. Errors carry
 *     a plain sentence, a code and WordPress's own error code only.
 */

const crypto = require('crypto');
const { PublishError, CODES, isPublishError, scrubSecrets } = require('../errors');
const httpc = require('../http');
const signals = require('../signals');
const credentialStore = require('../credentials');

const PROVIDER = 'wordpress';
const APP_NAME = 'SupaRank';
const APP_ID = '4f6b3a52-9a0e-4d2b-8c1e-5b7f2d9e6a31';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REST_REL = 'https://api.w.org/';

const POST_TIMEOUT_MS = 45000;
// Sub-size generation on upload can take many seconds on shared hosts.
const MEDIA_TIMEOUT_MS = 90000;
const POST_MAX_BYTES = 8 * 1024 * 1024;
const PAGE_MAX_BYTES = 2 * 1024 * 1024;
const MAX_TERM_PAGES = 5;
const MAX_WARNINGS = 10;
const VERSION_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;

const INDEX_FIELDS = 'name,description,url,home,namespaces,authentication';
const ME_FIELDS = 'id,username,name,slug,email,roles,capabilities,locale';
const READ_FIELDS = 'id,status,link,slug,generated_slug,author,featured_media,categories,tags,meta,aioseo_meta_data,content,modified_gmt';

const meta = Object.freeze({
  apiLabel: 'WordPress REST API',
  apiVersion: 'wp/v2',
  verifiedUpTo: '7.2',
  docsUrl: 'https://developer.wordpress.org/rest-api/',
  changelogUrl: 'https://make.wordpress.org/core/tag/rest-api/',
});

const authMethods = [
  {
    id: 'authorize_app',
    label: 'Sign in with WordPress',
    kind: 'redirect',
    available: () => true,
    fields: [{ name: 'siteUrl', label: 'Site address', secret: false }],
  },
  {
    id: 'app_password',
    label: 'Application password',
    kind: 'paste',
    available: () => true,
    fields: [
      { name: 'siteUrl', label: 'Site address', secret: false },
      { name: 'username', label: 'WordPress username', secret: false },
      { name: 'password', label: 'Application password', secret: true },
    ],
  },
];

const capabilities = Object.freeze({
  categories: true,
  tags: true,
  authors: true,
  featuredImage: true,
  seo: 'plugin',
  bodyImages: 'upload',
  embeds: true,
});

// SEO plugins: REST namespace -> our id, display name and post meta keys.
// Order is the priority when a site runs more than one (migrations).
const SEO_PLUGINS = [
  {
    id: 'yoast', name: 'Yoast SEO', namespace: 'yoast/v1',
    keys: { title: '_yoast_wpseo_title', description: '_yoast_wpseo_metadesc', keyword: '_yoast_wpseo_focuskw' },
  },
  {
    id: 'rank-math', name: 'Rank Math', namespace: 'rankmath/v1',
    keys: { title: 'rank_math_title', description: 'rank_math_description', keyword: 'rank_math_focus_keyword' },
  },
  { id: 'aioseo', name: 'All in One SEO', namespace: 'aioseo/v1', keys: null },
  {
    id: 'seopress', name: 'SEOPress', namespace: 'seopress/v1',
    keys: { title: '_seopress_titles_title', description: '_seopress_titles_desc', keyword: '_seopress_analysis_target_kw' },
  },
  {
    id: 'seo-framework', name: 'The SEO Framework', namespace: 'autodescription',
    keys: { title: '_genesis_title', description: '_genesis_description' },
  },
];
const FIELD_LABELS = { title: 'SEO title', description: 'meta description', keyword: 'focus keyword' };

// ─── small helpers ────────────────────────────────────────────────────────

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function fail(code, message, extra = {}) {
  return new PublishError(code, message, { provider: PROVIDER, ...extra });
}

function decodeEntities(s) {
  return String(s == null ? '' : s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function toId(v) {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function addWarning(list, text) {
  if (text && !list.includes(text) && list.length < MAX_WARNINGS) list.push(text);
}

function safeLog(ctx, step, note) {
  try {
    if (ctx && typeof ctx.log === 'function') ctx.log(step, note ? scrubSecrets(note).slice(0, 200) : undefined);
  } catch { /* logging never breaks a publish */ }
}

function getPath(obj, path) {
  return String(path).split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}

// ─── site URLs ────────────────────────────────────────────────────────────

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || /^127\./.test(h) || h === '::1';
}

// Plain http only for a loopback site under the test seam (D21).
function httpAllowed(u) {
  return httpc._internals.loopbackAllowed() && isLoopbackHost(u.hostname);
}

/**
 * The site address a user typed -> 'https://host[:port][/path]' (no trailing
 * slash, no query). A pasted wp-admin or wp-json address is cut back to the
 * site. Throws INVALID_SITE_URL or HTTPS_REQUIRED.
 */
function parseSite(raw) {
  let s = str(raw);
  if (!s || s.length > 2000) throw fail(CODES.INVALID_SITE_URL);
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { throw fail(CODES.INVALID_SITE_URL); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw fail(CODES.INVALID_SITE_URL);
  if (u.username || u.password) throw fail(CODES.INVALID_SITE_URL);
  if (!u.hostname || (!u.hostname.includes('.') && !u.hostname.includes(':') && !isLoopbackHost(u.hostname))) {
    throw fail(CODES.INVALID_SITE_URL);
  }
  if (u.protocol === 'http:' && !httpAllowed(u)) throw fail(CODES.HTTPS_REQUIRED);
  let path = u.pathname.replace(/\/+$/, '');
  path = path.replace(/\/(wp-admin|wp-json|wp-login\.php)(\/.*)?$/i, '');
  return `${u.protocol}//${u.host.toLowerCase()}${path}`;
}

/** host + path, lowercase, no trailing slash (D3). */
function siteKeyOf(siteUrl) {
  const u = new URL(siteUrl);
  return `${u.host}${u.pathname}`.toLowerCase().replace(/\/+$/, '');
}

/**
 * A URL the site reported (REST root, home, admin) made safe to use: same
 * host as the site, and https when the site is https (WordPress behind a
 * TLS proxy often reports http). Null when it points elsewhere.
 */
function sameSiteUrl(candidate, siteUrl) {
  let u;
  try { u = new URL(String(candidate), `${siteUrl}/`); } catch { return null; }
  const site = new URL(siteUrl);
  if (u.hostname.toLowerCase() !== site.hostname.toLowerCase()) return null;
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (site.protocol === 'https:' && u.protocol === 'http:') {
    u.protocol = 'https:';
    if (u.port === '80') u.port = '';
  }
  if (u.port !== site.port) return null;
  u.hash = '';
  return u;
}

function baseOf(u) {
  return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
}

/**
 * A REST URL for `route` under the stored root. Pretty roots ('/wp-json/')
 * append the route; plain-permalink roots ('/?rest_route=/') carry it in the
 * rest_route parameter, so the rest of the query joins with '&'.
 */
function restUrl(restRoot, route, query = {}) {
  const root = new URL(restRoot);
  const clean = String(route || '').replace(/^\/+/, '');
  let u;
  if (root.searchParams.has('rest_route')) {
    u = new URL(root.href);
    u.searchParams.set('rest_route', `/${clean}`);
  } else {
    const base = root.href.endsWith('/') ? root.href : `${root.href}/`;
    u = new URL(clean, base);
  }
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  }
  return u.href;
}

// ─── credentials ──────────────────────────────────────────────────────────

/** Application passwords: 24 letters and digits, often shown in groups of 4. */
function cleanPassword(raw) {
  const compact = typeof raw === 'string' ? raw.replace(/\s+/g, '') : '';
  if (!/^[A-Za-z0-9]{24}$/.test(compact)) {
    throw fail(CODES.INVALID_CREDENTIALS_FORMAT,
      'This does not look like an application password. Create one in WordPress under Users, then Profile, then Application Passwords.');
  }
  return compact;
}

function cleanUsername(raw) {
  const u = str(raw);
  // Basic auth splits on the first colon, so a login can never contain one.
  if (!u || u.length > 200 || u.includes(':')) {
    throw fail(CODES.INVALID_CREDENTIALS_FORMAT, 'Enter the WordPress username of the account to connect.');
  }
  return u;
}

/**
 * The opened credentials of a connection. CORE may hand them in as
 * ctx.credentials, as an object on conn.credentials, or as the sealed blob.
 */
function readCredentials(conn, ctx) {
  let c = (ctx && ctx.credentials) || (conn && conn.credentials);
  if (typeof c === 'string') c = credentialStore.open(c);
  if (!isPlainObject(c) || !str(c.username) || !str(c.password)) {
    throw fail(CODES.AUTH_FAILED, undefined, { detail: { reason: 'missing_credentials' } });
  }
  return c;
}

function basicAuth(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

// ─── transport ────────────────────────────────────────────────────────────

/** A request context: where the REST API lives and how we sign in. */
function session(conn, ctx = {}) {
  const restRoot = conn && conn.settings && conn.settings.restRoot;
  if (!restRoot) {
    throw fail(CODES.NOT_CONNECTED, undefined, { detail: { reason: 'no_rest_root' } });
  }
  const creds = readCredentials(conn, ctx);
  const siteUrl = (conn && conn.siteUrl) || baseOf(new URL(restRoot));
  return {
    conn,
    ctx,
    restRoot,
    siteUrl,
    adminBase: (conn.settings && conn.settings.adminUrl) || siteUrl,
    authHeader: basicAuth(creds.username, creds.password),
    connectionId: (ctx && ctx.connectionId) || (conn && conn._id ? String(conn._id) : null),
    caps: (conn.detected && isPlainObject(conn.detected.capabilities)) ? conn.detected.capabilities : {},
    userId: toId(conn.account && (conn.account.wpUserId || conn.account.id)),
    cannotUpload: false,
  };
}

// Core turns PHP deprecation notices into these headers when WP_DEBUG is on.
const DEBUG_HEADERS = ['x-wp-deprecatedfunction', 'x-wp-deprecatedparam', 'x-wp-doingitwrong'];

/** Hands WordPress's own deprecation headers to the monitor as deprecation signals. */
function forwardDebugHeaders(res, endpoint, connectionId) {
  try {
    for (const name of DEBUG_HEADERS) {
      const v = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get(name) : null;
      if (!v) continue;
      const headers = new Headers({ deprecation: `${name}: ${String(v).slice(0, 300)}` });
      // Status 200: the real status was already captured by siteFetch.
      signals.capture(PROVIDER, { status: 200, headers }, { endpoint, connectionId });
    }
  } catch { /* signals never break a publish */ }
}

/** One REST call. Returns the siteFetch result; never throws on a 4xx/5xx. */
async function call(s, method, route, opts = {}) {
  const url = restUrl(s.restRoot, route, opts.query);
  const headers = { accept: 'application/json', ...(opts.headers || {}) };
  if (opts.auth !== false && s.authHeader) headers.authorization = s.authHeader;
  let body = opts.body;
  if (opts.json !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8';
    body = JSON.stringify(opts.json);
  }
  const endpoint = `${method} /wp-json/${String(route || '').replace(/^\/+/, '')}`;
  const res = await httpc.siteFetch(url, {
    method,
    headers,
    body,
    timeoutMs: opts.timeoutMs,
    maxBytes: opts.maxBytes,
    endpoint,
    connectionId: s.connectionId,
    provider: PROVIDER,
  });
  forwardDebugHeaders(res, endpoint, s.connectionId);
  return res;
}

/**
 * Checks that `json` carries every field we rely on. A missing one is a
 * contract change: recorded for the monitor, then UNEXPECTED_RESPONSE.
 */
function requireFields(json, paths, endpoint, connectionId) {
  const missing = paths.filter((p) => {
    const v = getPath(json, p);
    return v === undefined || v === null;
  });
  if (!isPlainObject(json)) missing.splice(0, missing.length, ...paths);
  if (missing.length) {
    signals.recordDrift(PROVIDER, { endpoint, missing, connectionId });
    throw fail(CODES.UNEXPECTED_RESPONSE, undefined, { detail: { missing, endpoint } });
  }
  return json;
}

/**
 * The JSON body of a successful response. A 2xx HTML page (a WAF or cache
 * answering for WordPress) is BLOCKED, not a contract change.
 */
function jsonOf(res, op) {
  if (!res.ok) throw classify(res, { op });
  if (res.json === null) {
    throw httpc.classifyHttp(PROVIDER, res)
      || fail(CODES.UNEXPECTED_RESPONSE, undefined, { providerStatus: res.status, detail: { reason: 'empty_body' } });
  }
  return res.json;
}

// ─── error classification ─────────────────────────────────────────────────

function wpCode(res) {
  const j = res && res.json;
  return isPlainObject(j) && typeof j.code === 'string' ? j.code : '';
}

// 401 codes WordPress sends when the request reached it as anonymous. Bad
// credentials look like this on 7.2 too, and so does a host that strips the
// Authorization header, so the message names both.
// rest_cannot_access: the "Disable REST API" plugin refusing a visitor.
const ANONYMOUS_CODES = new Set([
  'rest_not_logged_in', 'rest_forbidden', 'rest_cannot_create', 'rest_cannot_edit', 'rest_cannot_publish',
  'rest_cannot_view', 'rest_forbidden_context', 'rest_forbidden_status', 'rest_cannot_read', 'rest_cannot_access',
]);
const DISABLED_CODES = new Set(['application_passwords_disabled', 'application_passwords_disabled_for_user']);

const MSG = {
  authAnonymous: 'WordPress did not see a valid sign-in. Check the username and application password. If they are right, your web host may be removing the Authorization header.',
  authVerify: 'WordPress did not accept this username and application password. Check both, then try again.',
  appPasswordsOff: 'Application passwords are turned off for this WordPress user. Turn them on, then connect again.',
  basicAuthWall: 'The site asks for a separate password before WordPress loads. Remove that protection, then try again.',
  cannotCreate: 'This WordPress user cannot create posts. Connect a user with the Author or Editor role.',
  cannotPublish: 'This WordPress user cannot publish posts. Send a draft, or connect a user with the Author or Editor role.',
  cannotPublishDraftSaved: 'This WordPress user cannot publish posts. The post was saved as a draft in WordPress.',
  cannotEdit: 'This WordPress user cannot edit this post. Connect a user with the Editor role.',
  cannotEditOthers: 'This WordPress user cannot set another author. Pick the connected user, or connect an Editor.',
  cannotWrite: 'This WordPress user cannot write posts. Connect a user with the Author or Editor role.',
  tooLarge: 'The site refused the post because it is too large. Shorten it, then try again.',
  moved: 'The site now sends us to another address. Connect it again with the new address.',
  restMissing: 'The WordPress REST API is not answering at the saved address. Connect the site again.',
  insecure: 'WordPress on this site does not detect https, so application passwords are off. Ask your web host to fix the https setup, then try again.',
  restClosed: 'This site lets only signed-in users use the WordPress REST API. Connect with an application password instead.',
};

/**
 * A PublishError for a failed WordPress response. WordPress error codes come
 * first; anything else falls back to the shared classifyHttp().
 * `op`: 'verify' | 'publish' | 'read' | 'media' | 'request'.
 */
function classify(res, { op = 'request' } = {}) {
  const status = Number(res && res.status) || 0;
  const code = wpCode(res);
  const base = { providerStatus: status, detail: { wpCode: code || null, op } };
  const cf = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('cf-mitigated') : null;

  if (status === 429) return httpc.classifyHttp(PROVIDER, res);
  if (cf === 'challenge' && status >= 400) {
    return fail(CODES.BLOCKED, undefined, { ...base, detail: { ...base.detail, reason: 'challenge' } });
  }
  // A 401 that is not WordPress JSON: a password wall (staging) in front of the site.
  if (status === 401 && res.json === null) {
    return fail(CODES.BLOCKED, MSG.basicAuthWall, { ...base, detail: { ...base.detail, reason: 'basic_auth' } });
  }
  if (DISABLED_CODES.has(code)) {
    return fail(CODES.AUTH_FAILED, MSG.appPasswordsOff, { ...base, detail: { ...base.detail, reason: 'app_passwords_disabled' } });
  }
  if (status === 401) {
    const anonymous = ANONYMOUS_CODES.has(code);
    let message;
    if (anonymous) message = MSG.authAnonymous;
    else if (op === 'verify') message = MSG.authVerify;
    return fail(CODES.AUTH_FAILED, message, {
      ...base, detail: { ...base.detail, reason: anonymous ? 'not_logged_in' : 'rejected' },
    });
  }
  if (code === 'rest_cannot_publish') {
    return fail(CODES.FORBIDDEN, op === 'publish' ? MSG.cannotPublishDraftSaved : MSG.cannotPublish, base);
  }
  if (code === 'rest_cannot_create' || code === 'rest_cannot_create_post') {
    return fail(CODES.FORBIDDEN, op === 'media' ? undefined : MSG.cannotCreate, base);
  }
  if (code === 'rest_cannot_edit_others') return fail(CODES.FORBIDDEN, MSG.cannotEditOthers, base);
  if (code === 'rest_cannot_edit' || code === 'rest_forbidden_context') return fail(CODES.FORBIDDEN, MSG.cannotEdit, base);
  if (status === 403 && code) return fail(CODES.FORBIDDEN, undefined, base);
  if (status === 404 && (code === 'rest_no_route' || !code)) {
    return fail(CODES.NOT_CONNECTED, MSG.restMissing, { ...base, detail: { ...base.detail, reason: 'rest_route_missing' } });
  }
  if (status === 410) return fail(CODES.NOT_FOUND, undefined, base);
  if (status === 413) return fail(CODES.VALIDATION, MSG.tooLarge, base);
  if (status >= 300 && status < 400) {
    return fail(CODES.INVALID_SITE_URL, MSG.moved, { ...base, retryable: false, detail: { ...base.detail, reason: 'moved' } });
  }
  const err = httpc.classifyHttp(PROVIDER, res);
  if (err) {
    if (isPlainObject(err.detail)) err.detail.wpCode = code || null;
    return err;
  }
  return fail(CODES.UNEXPECTED_RESPONSE, undefined, base);
}

// ─── discovery ────────────────────────────────────────────────────────────

/** REST root from a Link header: <https://site/wp-json/>; rel="https://api.w.org/". */
function rootFromLinkHeader(link) {
  if (!link) return null;
  const re = /<([^>]+)>\s*;([^,]*)/g;
  let m;
  while ((m = re.exec(String(link)))) {
    if (/rel\s*=\s*"?https:\/\/api\.w\.org\/"?/i.test(m[2])) return m[1].trim();
  }
  return null;
}

/** REST root from the HTML head: <link rel='https://api.w.org/' href='...' />. */
function rootFromHtml(html) {
  if (!html) return null;
  const tags = String(html).match(/<link\b[^>]*>/gi) || [];
  for (const tag of tags) {
    if (!/rel\s*=\s*["']https:\/\/api\.w\.org\/["']/i.test(tag)) continue;
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (href) return decodeEntities(href[1]);
  }
  return null;
}

function namespacesOf(json) {
  return isPlainObject(json) && Array.isArray(json.namespaces) ? json.namespaces.filter((n) => typeof n === 'string') : null;
}

function looksLikeIndex(json) {
  return isPlainObject(json) && ('routes' in json || 'authentication' in json || ('home' in json && 'url' in json));
}

/** Reads the index body we got from a candidate root. */
function describeIndex(root, json, siteUrl) {
  const auth = json.authentication;
  // Core sends [] (an empty PHP array) when application passwords are off.
  const ap = isPlainObject(auth) ? auth['application-passwords'] : null;
  const authorizationUrl = ap && isPlainObject(ap.endpoints) && typeof ap.endpoints.authorization === 'string'
    ? ap.endpoints.authorization : null;
  const homeUrl = sameSiteUrl(json.home || '', siteUrl);
  const wpUrl = sameSiteUrl(json.url || '', siteUrl);
  const publicBase = homeUrl ? baseOf(homeUrl) : siteUrl;
  let adminBase = wpUrl ? baseOf(wpUrl) : null;
  if (!adminBase && authorizationUrl) {
    const au = sameSiteUrl(authorizationUrl, siteUrl);
    const at = au ? au.pathname.indexOf('/wp-admin/') : -1;
    if (at >= 0) adminBase = baseOf(new URL(au.pathname.slice(0, at) || '/', au));
  }
  return {
    restRoot: root,
    name: decodeEntities(str(json.name)).slice(0, 120),
    publicBase,
    adminBase: adminBase || publicBase,
    namespaces: namespacesOf(json),
    authorizationUrl,
    appPasswords: !!authorizationUrl,
    // is_ssl() false behind a TLS proxy turns application passwords off.
    insecure: /^http:/i.test(String(json.url || json.home || '')) && /^https:/i.test(siteUrl),
  };
}

/**
 * Finds the REST root of the site at `siteUrl`: the Link header (or the
 * <link> tag) on the site, then /wp-json/, then ?rest_route=/. Throws
 * NOT_WORDPRESS when none answers like WordPress.
 *
 * Some sites close the REST API to visitors (a security plugin, or core's
 * rest_authentication_errors filter): the index answers 401 JSON. With
 * `authHeader` (verify) that root is asked again signed in; without it
 * (the authorize flow) the site is reported as BLOCKED, not as "not
 * WordPress".
 */
async function discover(siteUrl, ctx = {}, { authHeader = null } = {}) {
  const connectionId = (ctx && ctx.connectionId) || null;
  const candidates = [];
  let lastErr = null;
  let restClosed = false;
  try {
    const res = await httpc.siteFetch(`${siteUrl}/`, {
      method: 'GET', expectJson: false, maxBytes: PAGE_MAX_BYTES, endpoint: 'GET /', connectionId, provider: PROVIDER,
      headers: { accept: 'text/html,application/xhtml+xml' },
    });
    const found = rootFromLinkHeader(res.headers.get('link')) || (res.isHtml ? rootFromHtml(res.text) : null);
    const safe = found && sameSiteUrl(found, siteUrl);
    if (safe) candidates.push(safe.href);
    if (res.status === 403 || res.status === 503) {
      const e = classify(res);
      if (e.code === CODES.BLOCKED) lastErr = e;
    }
  } catch (err) {
    // DNS, private addresses, off-host redirects and https downgrades are
    // final. Only an oversized home page lets us go on to the fixed paths.
    const tooLarge = isPublishError(err) && isPlainObject(err.detail) && err.detail.reason === 'too_large';
    if (!tooLarge) throw err;
  }
  candidates.push(`${siteUrl}/wp-json/`, `${siteUrl}/?rest_route=/`);
  const origin = new URL(siteUrl).origin;
  if (`${origin}` !== siteUrl) candidates.push(`${origin}/wp-json/`, `${origin}/?rest_route=/`);

  const fetchIndex = async (root, authorization) => {
    const res = await httpc.siteFetch(restUrl(root, '', { _fields: INDEX_FIELDS }), {
      method: 'GET', endpoint: 'GET /wp-json/', connectionId, provider: PROVIDER,
      ...(authorization ? { headers: { authorization } } : {}),
    });
    forwardDebugHeaders(res, 'GET /wp-json/', connectionId);
    return res;
  };

  for (const root of [...new Set(candidates)]) {
    let res;
    try {
      res = await fetchIndex(root, null);
      if (res.status === 401 && wpCode(res)) {
        if (!authHeader) {
          restClosed = true;
          continue;
        }
        res = await fetchIndex(root, authHeader);
        // Refused while signed in: the sign-in itself is wrong (or stripped).
        if (res.status === 401) throw classify(res, { op: 'verify' });
      }
    } catch (err) {
      if (!isPublishError(err) || err.code === CODES.SITE_UNREACHABLE || err.code === CODES.AUTH_FAILED) throw err;
      lastErr = err;
      continue;
    }
    const ns = namespacesOf(res.json);
    if (res.ok && ns) {
      if (!ns.includes('wp/v2')) throw fail(CODES.NOT_WORDPRESS);
      return describeIndex(root, res.json, siteUrl);
    }
    if (res.ok && looksLikeIndex(res.json)) {
      requireFields(res.json, ['namespaces'], 'GET /wp-json/', connectionId);
    }
    if (!res.ok) {
      const e = classify(res);
      if ([CODES.BLOCKED, CODES.RATE_LIMITED, CODES.UPSTREAM].includes(e.code)) lastErr = e;
    }
  }
  if (lastErr && [CODES.BLOCKED, CODES.RATE_LIMITED, CODES.UPSTREAM].includes(lastErr.code)) throw lastErr;
  if (restClosed) throw fail(CODES.BLOCKED, MSG.restClosed, { detail: { reason: 'rest_closed' } });
  throw fail(CODES.NOT_WORDPRESS);
}

// ─── detection ────────────────────────────────────────────────────────────

function seoFromNamespaces(namespaces) {
  const ns = namespaces || [];
  const hits = SEO_PLUGINS.filter((p) => ns.some((n) => n === p.namespace || n.startsWith(`${p.namespace}/`)));
  return hits;
}

function pluginById(id) {
  return SEO_PLUGINS.find((p) => p.id === id) || null;
}

/**
 * The SupaRank Connector status (Appendix A of the SEO research): the active
 * SEO plugin, how to write it, which keys are registered for posts and the
 * WordPress version. Best effort: null on any failure.
 */
async function companionStatus(s) {
  try {
    const res = await call(s, 'GET', 'suparank/v1/status');
    if (!res.ok || !isPlainObject(res.json)) return null;
    const j = res.json;
    const list = Array.isArray(j.seo_plugins) ? j.seo_plugins.filter(isPlainObject) : [];
    const active = list.find((p) => p.slug === j.seo_plugin) || list[0] || null;
    const keys = {};
    if (active && isPlainObject(active.fields)) {
      const map = { title: 'title', description: 'description', focus_keyword: 'keyword', title_no_blogname: 'noBlogname' };
      for (const [field, ours] of Object.entries(map)) {
        const f = active.fields[field];
        if (isPlainObject(f) && typeof f.meta_key === 'string') {
          const reg = isPlainObject(f.registered_by) ? f.registered_by.post : undefined;
          if (reg !== null) keys[ours] = f.meta_key;
        }
      }
    }
    return {
      wordpressVersion: typeof j.wordpress_version === 'string' ? j.wordpress_version : null,
      plugin: active && typeof active.slug === 'string' ? active.slug : null,
      pluginVersion: active && typeof active.version === 'string' ? active.version : null,
      writeVia: active && typeof active.write_via === 'string' ? active.write_via : null,
      outputEnabled: active ? active.output_enabled : null,
      keys,
    };
  } catch (err) {
    if (isPublishError(err) && err.code === CODES.AUTH_FAILED) throw err;
    return null;
  }
}

/** WordPress version from the RSS generator tag (best effort; often removed). */
async function feedVersion(siteUrl, connectionId) {
  try {
    const res = await httpc.siteFetch(`${siteUrl}/feed/`, {
      method: 'GET', expectJson: false, maxBytes: PAGE_MAX_BYTES, endpoint: 'GET /feed/', connectionId, provider: PROVIDER,
      headers: { accept: 'application/rss+xml, application/xml;q=0.9, */*;q=0.5' },
    });
    if (!res.ok) return null;
    const m = /<generator>\s*https?:\/\/wordpress\.org\/\?v=(\d+\.\d+(?:\.\d+)?(?:-[a-z0-9.]+)?)\s*<\/generator>/i.exec(res.text || '');
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** Meta keys registered for REST on posts (OPTIONS schema probe); null when unknown. */
async function writableMetaKeys(s) {
  try {
    const res = await call(s, 'OPTIONS', 'wp/v2/posts');
    if (!res.ok) return null;
    const props = getPath(res.json, 'schema.properties.meta.properties');
    return isPlainObject(props) ? new Set(Object.keys(props)) : null;
  } catch (err) {
    if (isPublishError(err) && err.code === CODES.AUTH_FAILED) throw err;
    return null;
  }
}

/** users/me in edit context; throws a classified error. */
async function fetchMe(s, op) {
  const res = await call(s, 'GET', 'wp/v2/users/me', { query: { context: 'edit', _fields: ME_FIELDS } });
  return requireFields(jsonOf(res, op), ['id', 'capabilities'], 'GET /wp-json/wp/v2/users/me', s.connectionId);
}

function capsOf(me) {
  const c = isPlainObject(me.capabilities) ? me.capabilities : {};
  return {
    canWrite: c.edit_posts === true,
    canPublish: c.publish_posts === true,
    canUpload: c.upload_files === true,
    canEditOthers: c.edit_others_posts === true,
    canCreateCategories: c.manage_categories === true,
    canCreateTags: c.edit_posts === true,
    unfilteredHtml: c.unfiltered_html === true,
    isAdministrator: c.administrator === true || c.manage_options === true,
  };
}

/** Our own application password (uuid + app id), when the route exists. */
async function introspect(s) {
  try {
    const res = await call(s, 'GET', 'wp/v2/users/me/application-passwords/introspect', { query: { _fields: 'uuid,app_id,name' } });
    if (!res.ok || !isPlainObject(res.json) || typeof res.json.uuid !== 'string') return null;
    return { uuid: res.json.uuid, appId: typeof res.json.app_id === 'string' ? res.json.app_id : null };
  } catch {
    return null;
  }
}

function accountOf(me, username, intro) {
  return {
    id: String(me.id),
    label: decodeEntities(str(me.name) || str(me.username) || username).slice(0, 200),
    email: str(me.email) || null,
    username: str(me.username) || username,
    wpUserId: Number(me.id),
    roles: Array.isArray(me.roles) ? me.roles.filter((r) => typeof r === 'string').slice(0, 10) : [],
    appPasswordUuid: intro ? intro.uuid : null,
    appPasswordAppId: intro ? intro.appId : null,
  };
}

/** What we know about the site: version, SEO plugin, companion, user rights. */
async function detect(s, namespaces, caps, { previous, appPasswords } = {}) {
  const hits = seoFromNamespaces(namespaces);
  const companion = (namespaces || []).includes('suparank/v1');
  const status = companion ? await companionStatus(s) : null;
  const plugin = (status && pluginById(status.plugin)) || hits[0] || null;
  let platformVersion = status && status.wordpressVersion;
  let checkedAt = null;
  if (!platformVersion) {
    const prevAt = previous && previous.platformVersionCheckedAt ? new Date(previous.platformVersionCheckedAt).getTime() : 0;
    if (previous && previous.platformVersion && Date.now() - prevAt < VERSION_RECHECK_MS) {
      platformVersion = previous.platformVersion;
      checkedAt = previous.platformVersionCheckedAt;
    } else {
      platformVersion = await feedVersion(s.siteUrl, s.connectionId);
    }
  }
  return {
    platformVersion: platformVersion || null,
    platformVersionCheckedAt: checkedAt || new Date().toISOString(),
    seoPlugin: plugin ? plugin.name : null,
    seoPluginId: plugin ? plugin.id : null,
    seoPluginVersion: (status && status.pluginVersion) || null,
    seoPlugins: hits.map((p) => p.id),
    apiVersion: meta.apiVersion,
    companionPlugin: companion,
    capabilities: { ...caps, appPasswordsAdvertised: !!appPasswords },
  };
}

// ─── verify / authorize ───────────────────────────────────────────────────

async function verify(input, ctx = {}) {
  const method = input && input.method;
  if (method !== 'app_password' && method !== 'authorize_app') throw fail(CODES.INVALID_CREDENTIALS_FORMAT);
  const fields = isPlainObject(input.fields) ? input.fields : {};
  const site = parseSite(fields.siteUrl);
  const username = cleanUsername(fields.username);
  const password = cleanPassword(fields.password);
  const authHeader = basicAuth(username, password);

  const found = await discover(site, ctx, { authHeader });
  const s = {
    restRoot: found.restRoot,
    siteUrl: found.publicBase,
    authHeader,
    connectionId: (ctx && ctx.connectionId) || null,
  };
  let me;
  try {
    me = await fetchMe(s, 'verify');
  } catch (err) {
    if (isPublishError(err) && err.code === CODES.AUTH_FAILED && !found.appPasswords) {
      throw fail(found.insecure ? CODES.HTTPS_REQUIRED : CODES.APP_PASSWORDS_DISABLED, found.insecure ? MSG.insecure : undefined);
    }
    throw err;
  }
  const caps = capsOf(me);
  if (!caps.canWrite) throw fail(CODES.FORBIDDEN, MSG.cannotWrite, { detail: { reason: 'cannot_write' } });
  const intro = await introspect(s);
  const detected = await detect(s, found.namespaces, caps, { appPasswords: found.appPasswords });
  safeLog(ctx, 'verify', `wordpress ${detected.platformVersion || 'unknown'}`);
  return {
    siteUrl: found.publicBase,
    siteKey: siteKeyOf(found.publicBase),
    name: found.name || new URL(found.publicBase).host,
    account: accountOf(me, username, intro),
    credentials: { username, password },
    settings: { restRoot: found.restRoot, adminUrl: found.adminBase },
    detected,
    scopes: [],
    tokenExpiresAt: null,
  };
}

/**
 * Starts the "Authorize Application" flow: finds the authorization screen
 * of the site and returns where to send the browser. WordPress appends
 * site_url, user_login and password to successUrl on approval; CORE then
 * calls verify({ method: 'authorize_app', fields }).
 */
async function beginAuthorize({ siteUrl, appName, appId, successUrl, rejectUrl } = {}, ctx = {}) {
  const site = parseSite(siteUrl);
  if (!str(successUrl)) throw new TypeError('authorizeApp.begin: successUrl is required');
  const found = await discover(site, ctx);
  if (!found.authorizationUrl) {
    throw fail(found.insecure ? CODES.HTTPS_REQUIRED : CODES.APP_PASSWORDS_DISABLED, found.insecure ? MSG.insecure : undefined);
  }
  let auth;
  try { auth = new URL(found.authorizationUrl); } catch {
    signals.recordDrift(PROVIDER, { endpoint: 'GET /wp-json/', missing: ['authentication.application-passwords.endpoints.authorization'], connectionId: ctx.connectionId });
    throw fail(CODES.UNEXPECTED_RESPONSE);
  }
  if (auth.protocol !== 'https:' && !(auth.protocol === 'http:' && httpAllowed(auth))) throw fail(CODES.HTTPS_REQUIRED);
  auth.searchParams.set('app_name', str(appName) || APP_NAME);
  auth.searchParams.set('app_id', UUID_RE.test(str(appId)) ? str(appId) : APP_ID);
  auth.searchParams.set('success_url', str(successUrl));
  if (str(rejectUrl)) auth.searchParams.set('reject_url', str(rejectUrl));
  return { authorizeUrl: auth.href, siteUrl: found.publicBase, restRoot: found.restRoot };
}

// ─── health ───────────────────────────────────────────────────────────────

async function healthCheck(conn, ctx = {}) {
  try {
    const s = session(conn, ctx);
    // Signed in: a site that closes the REST API to visitors answers a
    // visitor with 401, which is not a refused sign-in.
    const idx = await call(s, 'GET', '', { query: { _fields: 'url,home,namespaces,authentication' } });
    requireFields(jsonOf(idx, 'read'), ['namespaces'], 'GET /wp-json/', s.connectionId);
    const me = await fetchMe(s, 'read');
    const caps = capsOf(me);
    if (!caps.canWrite) {
      return { ok: false, code: CODES.FORBIDDEN, message: MSG.cannotWrite };
    }
    const intro = await introspect(s);
    const ap = isPlainObject(idx.json.authentication) && isPlainObject(idx.json.authentication['application-passwords']);
    const detected = await detect(s, namespacesOf(idx.json), caps, { previous: conn.detected || null, appPasswords: ap });
    const creds = readCredentials(conn, ctx);
    return { ok: true, detected, account: accountOf(me, creds.username, intro) };
  } catch (err) {
    if (!isPublishError(err)) throw err;
    return { ok: false, code: err.code, message: err.message, retryable: err.retryable, retryAfter: err.retryAfter };
  }
}

// ─── destinations ─────────────────────────────────────────────────────────

async function listTerms(s, taxonomy, { orderby = 'name', order = 'asc', maxPages = MAX_TERM_PAGES } = {}) {
  const out = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const res = await call(s, 'GET', `wp/v2/${taxonomy}`, {
      query: { per_page: 100, page, orderby, order, _fields: 'id,name,parent' },
    });
    // Past the last page WordPress answers 400 rest_post_invalid_page_number.
    if (!res.ok && page > 1 && res.status === 400) break;
    jsonOf(res, 'read');
    if (!Array.isArray(res.json)) requireFields(null, ['[]'], `GET /wp-json/wp/v2/${taxonomy}`, s.connectionId);
    for (const t of res.json) {
      requireFields(t, ['id', 'name'], `GET /wp-json/wp/v2/${taxonomy}`, s.connectionId);
      out.push({ id: String(t.id), name: decodeEntities(t.name) });
    }
    const totalPages = Number(res.headers.get('x-wp-totalpages')) || 0;
    if (res.json.length < 100 || (totalPages && page >= totalPages)) break;
  }
  return out;
}

async function listAuthors(s) {
  const res = await call(s, 'GET', 'wp/v2/users', { query: { who: 'authors', per_page: 100, _fields: 'id,name' } });
  if (res.ok && Array.isArray(res.json)) {
    return res.json.filter((u) => isPlainObject(u) && u.id != null).map((u) => ({ id: String(u.id), name: decodeEntities(str(u.name)) }));
  }
  if (res.status === 401 && !wpCode(res).startsWith('rest_forbidden')) throw classify(res, { op: 'read' });
  // rest_forbidden_who (or `who` removed in a later release): offer the connected user only.
  const me = await fetchMe(s, 'read');
  return [{ id: String(me.id), name: decodeEntities(str(me.name) || str(me.username)) }];
}

async function listDestinations(conn, ctx = {}) {
  const s = session(conn, ctx);
  // One request at a time: shared hosts throttle parallel REST calls.
  const categories = await listTerms(s, 'categories');
  const tags = await listTerms(s, 'tags', { orderby: 'count', order: 'desc', maxPages: 3 });
  const authors = await listAuthors(s);
  return { categories, tags, authors };
}

// ─── posts ────────────────────────────────────────────────────────────────

function remoteStatusOf(status) {
  if (status === 'publish') return 'published';
  if (status === 'future') return 'scheduled';
  if (status === 'draft' || status === 'pending' || status === 'auto-draft') return 'draft';
  return 'unknown';
}

function editUrlFor(s, id) {
  return `${s.adminBase}/wp-admin/post.php?post=${encodeURIComponent(String(id))}&action=edit`;
}

function postIdOf(remoteId) {
  const id = toId(remoteId);
  if (!id) throw fail(CODES.NOT_FOUND, undefined, { detail: { reason: 'bad_remote_id' } });
  return id;
}

function checkPost(json, endpoint, s) {
  requireFields(json, ['id', 'status', 'link'], endpoint, s.connectionId);
  if (!toId(json.id) || typeof json.status !== 'string' || typeof json.link !== 'string') {
    signals.recordDrift(PROVIDER, { endpoint, missing: ['id', 'status', 'link'].filter((k) => k === 'id' ? !toId(json.id) : typeof json[k] !== 'string'), connectionId: s.connectionId });
    throw fail(CODES.UNEXPECTED_RESPONSE);
  }
  return json;
}

/** The post in edit context, or null when WordPress says it does not exist. */
async function readPost(s, remoteId, { allowMissing = false, fields = READ_FIELDS } = {}) {
  const id = postIdOf(remoteId);
  const res = await call(s, 'GET', `wp/v2/posts/${id}`, { query: { context: 'edit', _fields: fields }, maxBytes: POST_MAX_BYTES });
  const code = wpCode(res);
  // Only WordPress's own "no such post" counts as missing. An HTML 404 means
  // the REST API moved, and treating that as missing would duplicate posts.
  if (allowMissing && ((res.status === 404 && code === 'rest_post_invalid_id') || (res.status === 410 && code))) return null;
  return checkPost(jsonOf(res, 'read'), 'GET /wp-json/wp/v2/posts/:id', s);
}

async function writePost(s, id, body, op) {
  const route = id ? `wp/v2/posts/${id}` : 'wp/v2/posts';
  const res = await call(s, 'POST', route, {
    json: body, query: { _fields: READ_FIELDS }, timeoutMs: POST_TIMEOUT_MS, maxBytes: POST_MAX_BYTES,
  });
  return checkPost(jsonOf(res, op), id ? 'POST /wp-json/wp/v2/posts/:id' : 'POST /wp-json/wp/v2/posts', s);
}

function postResult(s, post, { warnings = [], mediaMap } = {}) {
  const status = post.status;
  const out = {
    remoteId: String(post.id),
    remoteStatus: remoteStatusOf(status),
    url: status === 'publish' ? liveLink(post.link, s) : null,
    editUrl: editUrlFor(s, post.id),
    slug: str(post.slug) || str(post.generated_slug) || '',
    warnings: warnings.slice(0, MAX_WARNINGS),
  };
  if (mediaMap !== undefined) out.mediaMap = mediaMap;
  return out;
}

/** The public URL from `link`: absolute http(s) or a contract problem. */
function liveLink(link, s) {
  try {
    const u = new URL(String(link));
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
  } catch { /* fall through */ }
  signals.recordDrift(PROVIDER, { endpoint: 'GET /wp-json/wp/v2/posts/:id', missing: ['link'], connectionId: s.connectionId });
  throw fail(CODES.UNEXPECTED_RESPONSE);
}

/** Flips a post to publish. The caller re-reads it for the final link. */
async function publishPost(s, id, warnings) {
  const post = await writePost(s, id, { status: 'publish' }, 'publish');
  if (post.status === 'future') addWarning(warnings, 'WordPress scheduled the post for a later date set on the site.');
  return post;
}

// ─── tags and authors ─────────────────────────────────────────────────────

const FATAL_FOR_STEP = new Set([CODES.AUTH_FAILED, CODES.RATE_LIMITED, CODES.UPSTREAM, CODES.BLOCKED, CODES.SITE_UNREACHABLE, CODES.UNEXPECTED_RESPONSE]);

async function findOrCreateTag(s, name, warnings) {
  const res = await call(s, 'GET', 'wp/v2/tags', { query: { search: name, per_page: 100, _fields: 'id,name' } });
  if (!res.ok) {
    const err = classify(res, { op: 'read' });
    if (FATAL_FOR_STEP.has(err.code)) throw err;
  } else if (Array.isArray(res.json)) {
    const hit = res.json.find((t) => isPlainObject(t) && decodeEntities(t.name).toLowerCase() === name.toLowerCase());
    if (hit && toId(hit.id)) return toId(hit.id);
  }
  if (s.caps.canCreateTags === false) {
    addWarning(warnings, 'Some tags do not exist on the site, and this user cannot create them. They were skipped.');
    return null;
  }
  const created = await call(s, 'POST', 'wp/v2/tags', { json: { name } });
  if (created.ok && isPlainObject(created.json) && toId(created.json.id)) return toId(created.json.id);
  // A tag created in between: WordPress names the existing id.
  if (wpCode(created) === 'term_exists') {
    const existing = toId(getPath(created.json, 'data.term_id'));
    if (existing) return existing;
  }
  const err = classify(created, { op: 'request' });
  if (FATAL_FOR_STEP.has(err.code)) throw err;
  addWarning(warnings, 'Some tags could not be created on the site. They were skipped.');
  return null;
}

async function resolveTags(s, tags, warnings) {
  const ids = [];
  const names = new Map();
  for (const t of Array.isArray(tags) ? tags : []) {
    const id = toId(isPlainObject(t) ? t.id : t);
    if (id) { ids.push(id); continue; }
    const name = isPlainObject(t) ? str(t.name).slice(0, 200) : '';
    if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  for (const name of names.values()) {
    const id = await findOrCreateTag(s, name, warnings);
    if (id) ids.push(id);
  }
  return [...new Set(ids)];
}

// ─── images ───────────────────────────────────────────────────────────────

const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif' };

function safeFilename(name, mime) {
  const ext = MIME_EXT[mime] || 'jpg';
  let base = String(name || '').toLowerCase().replace(/\.[a-z0-9]{2,5}$/, '').replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  base = base.slice(0, 80) || 'image';
  return `${base}.${ext}`;
}

function imageLabel(img) {
  const alt = str(img && img.alt);
  return alt ? `"${alt.slice(0, 60)}"` : 'An image';
}

/** Uploads bytes to the media library, then sets alt text. Null with a warning on failure. */
async function uploadMedia(s, resolved, img, warnings) {
  const filename = safeFilename(resolved.filename, resolved.mime);
  let res;
  try {
    res = await call(s, 'POST', 'wp/v2/media', {
      body: Buffer.isBuffer(resolved.bytes) ? resolved.bytes : Buffer.from(resolved.bytes),
      headers: {
        'content-type': resolved.mime || 'application/octet-stream',
        'content-disposition': `attachment; filename="${filename}"`,
      },
      query: { _fields: 'id,source_url,alt_text' },
      timeoutMs: MEDIA_TIMEOUT_MS,
    });
  } catch (err) {
    if (!isPublishError(err) || err.code === CODES.INVALID_SITE_URL) throw err;
    addWarning(warnings, `${imageLabel(img)} could not be uploaded to the site.`);
    return null;
  }
  if (!res.ok) {
    const code = wpCode(res);
    if (res.status === 413 || code === 'rest_upload_file_too_big' || code === 'rest_upload_limited_space' || code === 'rest_upload_user_quota_exceeded') {
      addWarning(warnings, `${imageLabel(img)} is too large for the site, so it was not uploaded.`);
      return null;
    }
    if (/^rest_upload_(image_type_not_supported|invalid_file_type|sideload_error|unknown_error)$/.test(code)) {
      addWarning(warnings, `The site does not accept the file type of ${imageLabel(img).toLowerCase()}, so it was not uploaded.`);
      return null;
    }
    const err = classify(res, { op: 'media' });
    if (err.code === CODES.AUTH_FAILED) throw err;
    if (err.code === CODES.FORBIDDEN || code === 'rest_cannot_create') {
      s.cannotUpload = true;
      addWarning(warnings, 'This WordPress user cannot upload images. Images point to SupaRank instead.');
      return null;
    }
    addWarning(warnings, `${imageLabel(img)} could not be uploaded to the site.`);
    return null;
  }
  const j = requireFields(jsonOf(res, 'media'), ['id', 'source_url'], 'POST /wp-json/wp/v2/media', s.connectionId);
  const id = toId(j.id);
  const alt = str(img.alt);
  const caption = str(img.caption);
  if (alt || caption) {
    const body = {};
    if (alt) body.alt_text = alt;
    if (caption) body.caption = caption;
    try {
      const upd = await call(s, 'POST', `wp/v2/media/${id}`, { json: body, query: { _fields: 'id,alt_text' } });
      if (!upd.ok) addWarning(warnings, 'The alt text of an image could not be saved.');
    } catch (err) {
      if (!isPublishError(err)) throw err;
      addWarning(warnings, 'The alt text of an image could not be saved.');
    }
  }
  return { id, url: String(j.source_url) };
}

/** An earlier upload (mediaMap) that still exists, or null. */
async function reuseMedia(s, prior) {
  const id = toId(prior && prior.remoteId);
  if (!id) return null;
  const res = await call(s, 'GET', `wp/v2/media/${id}`, { query: { context: 'edit', _fields: 'id,source_url' } });
  if (res.ok && isPlainObject(res.json) && toId(res.json.id)) {
    return { id, url: typeof res.json.source_url === 'string' ? res.json.source_url : String(prior.url || '') };
  }
  if (res.status === 404 || res.status === 410) return null;
  const err = classify(res, { op: 'read' });
  if (err.code === CODES.AUTH_FAILED) throw err;
  // Could not check: trust the earlier upload rather than upload it again.
  return prior.url ? { id, url: String(prior.url) } : null;
}

/**
 * One payload image -> { id, url } in the media library (uploaded or
 * reused), or { id: null, url: publicUrl } when it cannot be uploaded, or
 * null when it is left out.
 */
async function placeImage(s, img, state, warnings, { featured }) {
  let r;
  try {
    r = typeof img.resolve === 'function' ? await img.resolve() : null;
  } catch {
    r = null;
  }
  if (!r || r.skipped || (!r.bytes && !r.publicUrl)) {
    const reason = r && typeof r.skipped === 'string' ? ` ${r.skipped}` : '';
    addWarning(warnings, `${imageLabel(img)} was left out.${reason}`);
    return null;
  }
  const key = r.hash || (r.bytes ? sha256(r.bytes) : sha256(`src:${r.publicUrl}`));
  if (state.cache.has(key)) return state.cache.get(key);

  let placed = null;
  const prior = state.mediaMap[key];
  if (state.uploads && prior && prior.remoteId) placed = await reuseMedia(s, prior);
  if (!placed && state.uploads && r.bytes && !s.cannotUpload) {
    placed = await uploadMedia(s, r, img, warnings);
    if (placed) state.mediaMap[key] = { remoteId: String(placed.id), url: placed.url };
  }
  if (!placed) {
    if (featured) {
      if (state.uploads) addWarning(warnings, 'The featured image could not be uploaded, so the post has none.');
      return null;
    }
    if (!r.publicUrl) {
      addWarning(warnings, `${imageLabel(img)} was left out because it could not be uploaded.`);
      return null;
    }
    placed = { id: null, url: String(r.publicUrl) };
  }
  state.cache.set(key, placed);
  return placed;
}

async function sendImages(s, payload, mediaMap, warnings) {
  const uploads = !(s.conn.settings && s.conn.settings.uploadImages === false);
  const state = { mediaMap, cache: new Map(), uploads };
  const tokens = {};
  let featuredId = null;
  if (payload.featuredImage) {
    if (!uploads) {
      addWarning(warnings, 'Image uploads are off for this site, so no featured image was set.');
    } else {
      const placed = await placeImage(s, payload.featuredImage, state, warnings, { featured: true });
      if (placed && placed.id) featuredId = placed.id;
    }
  }
  for (const img of Array.isArray(payload.images) ? payload.images : []) {
    if (!img || typeof img.token !== 'string') continue;
    const placed = await placeImage(s, img, state, warnings, { featured: false });
    tokens[img.token] = placed ? { url: placed.url, wpId: placed.id, alt: typeof img.alt === 'string' ? img.alt : undefined } : null;
  }
  return { tokens, featuredId };
}

// ─── body ─────────────────────────────────────────────────────────────────

let imagesModule;
function imagesHelper() {
  if (imagesModule === undefined) {
    try {
      // eslint-disable-next-line global-require
      imagesModule = require('../images');
    } catch {
      imagesModule = null;
    }
  }
  return imagesModule && typeof imagesModule.finalizeHtml === 'function' ? imagesModule : null;
}

function escapeAttr(v) {
  return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function addClass(tag, cls) {
  if (/\bclass\s*=\s*"/i.test(tag)) return tag.replace(/\bclass\s*=\s*"([^"]*)"/i, (_, c) => `class="${`${c} ${cls}`.trim()}"`);
  if (/\bclass\s*=\s*'/i.test(tag)) return tag.replace(/\bclass\s*=\s*'([^']*)'/i, (_, c) => `class='${`${c} ${cls}`.trim()}'`);
  return tag.replace(/^<img\b/i, `<img class="${cls}"`);
}

const TOKEN_IMG = /<img\b[^>]*\bsrc\s*=\s*(["'])(sr-img:\d+)\1[^>]*>/gi;

/** Small stand-in for images.finalizeHtml when that module is not there. */
function localFinalize(html, map) {
  let out = html.replace(/<figure\b[^>]*>(?:(?!<\/figure>)[\s\S])*?<\/figure>/gi, (fig) => {
    const m = /\bsrc\s*=\s*(["'])(sr-img:\d+)\1/i.exec(fig);
    if (!m) return fig;
    const entry = map[m[2]];
    return entry && entry.url ? fig : '';
  });
  out = out.replace(TOKEN_IMG, (tag, q, token) => {
    const entry = map[token];
    if (!entry || !entry.url) return '';
    let next = tag.replace(/\bsrc\s*=\s*(["'])sr-img:\d+\1/i, `src="${escapeAttr(entry.url)}"`);
    if (typeof entry.alt === 'string') {
      next = /\balt\s*=/i.test(next)
        ? next.replace(/\balt\s*=\s*(["'])[^"']*\1/i, `alt="${escapeAttr(entry.alt)}"`)
        : next.replace(/^<img\b/i, `<img alt="${escapeAttr(entry.alt)}"`);
    }
    return next;
  });
  return out;
}

/**
 * Replaces every sr-img token. Uploaded images also get class wp-image-<id>,
 * which WordPress uses to add srcset, sizes and lazy loading when it renders.
 */
function finalizeBody(html, tokens) {
  let out = String(html || '');
  out = out.replace(TOKEN_IMG, (tag, q, token) => {
    const t = tokens[token];
    return t && t.wpId ? addClass(tag, `wp-image-${t.wpId}`) : tag;
  });
  const map = {};
  for (const [token, t] of Object.entries(tokens)) map[token] = t ? { url: t.url, ...(typeof t.alt === 'string' ? { alt: t.alt } : {}) } : null;
  const helper = imagesHelper();
  out = helper ? helper.finalizeHtml(out, map) : localFinalize(out, map);
  // A token without a payload image must never reach the site.
  if (/sr-img:\d+/.test(out)) out = localFinalize(out, {});
  return out;
}

// ─── SEO ──────────────────────────────────────────────────────────────────

function seoValues(payload) {
  return { title: str(payload.seoTitle), description: str(payload.metaDescription), keyword: str(payload.focusKeyword) };
}

function metaFor(keys, values) {
  const out = {};
  for (const field of ['title', 'description', 'keyword']) {
    if (keys[field] && values[field]) out[keys[field]] = values[field];
  }
  return out;
}

/** A core `meta` write: the object to send, and which key holds which field (read back). */
function metaPlan(plugin, values, keys, extra = {}) {
  const fieldKeys = {};
  for (const field of ['title', 'description', 'keyword']) {
    if (keys[field] && values[field]) fieldKeys[field] = keys[field];
  }
  return { via: 'meta', plugin, values, meta: { ...metaFor(keys, values), ...extra }, fieldKeys };
}

/**
 * How to write the SEO fields on this site (SEO research 3.5). Read only:
 * a failure here only means we fall back to what we stored at connect time.
 */
async function planSeo(s, payload, warnings) {
  const values = seoValues(payload);
  if (!values.title && !values.description && !values.keyword) return { via: 'none', values };
  let namespaces = null;
  try {
    const idx = await call(s, 'GET', '', { auth: false, query: { _fields: 'namespaces' } });
    if (idx.ok) namespaces = namespacesOf(idx.json);
  } catch (err) {
    if (isPublishError(err) && err.code === CODES.INVALID_SITE_URL) throw err;
  }
  if (!namespaces) {
    const d = s.conn.detected || {};
    const plugin = pluginById(d.seoPluginId);
    namespaces = [...(plugin ? [plugin.namespace] : []), ...(d.companionPlugin ? ['suparank/v1'] : [])];
  }
  const companion = namespaces.includes('suparank/v1') ? await companionStatus(s) : null;
  const plugin = (companion && pluginById(companion.plugin)) || seoFromNamespaces(namespaces)[0] || null;
  if (!plugin) {
    addWarning(warnings, 'No SEO plugin was found on the site. The SEO title and meta description were not sent.');
    return { via: 'none', values };
  }
  if (companion && companion.outputEnabled === false) {
    addWarning(warnings, `${plugin.name} is installed but not set up, so the site prints no SEO tags yet.`);
  }
  if (plugin.id === 'aioseo') return { via: 'aioseo', plugin, values };

  if (companion && Object.keys(companion.keys).length) {
    const keys = { ...companion.keys };
    // The SEO Framework appends the site name unless told not to.
    const extra = plugin.id === 'seo-framework' && keys.noBlogname && values.title ? { [keys.noBlogname]: '1' } : {};
    return metaPlan(plugin, values, keys, extra);
  }
  if (plugin.id === 'rank-math') return { via: 'rankmath', plugin, values };
  if (plugin.id === 'seo-framework') {
    addWarning(warnings, 'The SEO Framework needs the SupaRank Connector plugin before we can set SEO fields. They were not sent.');
    return { via: 'none', values };
  }
  // Yoast and SEOPress register their keys for core REST. Older Yoast did
  // not, and WordPress would drop them silently, so check the schema first.
  const writable = await writableMetaKeys(s);
  if (!writable) return metaPlan(plugin, values, plugin.keys);
  const keys = {};
  const dropped = [];
  for (const [field, key] of Object.entries(plugin.keys)) {
    if (!values[field]) continue;
    if (writable.has(key)) keys[field] = key;
    else dropped.push(FIELD_LABELS[field]);
  }
  if (dropped.length) {
    const hint = plugin.id === 'yoast' ? 'Update Yoast SEO to version 29 or later, or install the SupaRank Connector plugin.' : 'Install the SupaRank Connector plugin to fix this.';
    addWarning(warnings, `${plugin.name} did not let us set the ${dropped.join(' and ')}. ${hint}`);
  }
  if (!Object.keys(keys).length) return { via: 'none', values };
  return metaPlan(plugin, values, keys);
}

function seoFailed(plan, warnings, res) {
  const said = res ? httpc.providerMessage(res) : '';
  const tail = said ? ` WordPress said: ${said.replace(/[.\s]+$/, '')}.` : '';
  addWarning(warnings, `The SEO fields could not be saved in ${plan.plugin.name}.${tail}`);
}

/** Writes the SEO fields through the plugin's working path. Warns, never fails (except sign-in). */
async function writeSeo(s, id, plan, warnings) {
  if (!plan || plan.via === 'none') return;
  let res;
  if (plan.via === 'meta') {
    res = await call(s, 'POST', `wp/v2/posts/${id}`, { json: { meta: plan.meta }, query: { _fields: 'id,meta' } });
  } else if (plan.via === 'aioseo') {
    const data = {};
    if (plan.values.title) data.title = plan.values.title;
    if (plan.values.description) data.description = plan.values.description;
    if (plan.values.keyword) data.focus_keyword = plan.values.keyword;
    res = await call(s, 'POST', `wp/v2/posts/${id}`, { json: { aioseo_meta_data: data }, query: { _fields: 'id,aioseo_meta_data' } });
    const got = res.ok && isPlainObject(res.json) ? res.json.aioseo_meta_data : null;
    // AIOSEO before 5.0 keeps the focus keyword in `keyphrases`.
    if (plan.values.keyword && isPlainObject(got) && !('focus_keyword' in got) && 'keyphrases' in got) {
      await call(s, 'POST', `wp/v2/posts/${id}`, {
        json: { aioseo_meta_data: { keyphrases: { focus: { keyphrase: plan.values.keyword }, additional: [] } } },
        query: { _fields: 'id' },
      });
      plan.legacyKeyphrase = true;
    }
  } else if (plan.via === 'rankmath') {
    // objectID 0 would edit the home page SEO settings: postIdOf never returns 0.
    const metaBody = metaFor(plan.plugin.keys, plan.values);
    res = await call(s, 'POST', 'rankmath/v1/updateMeta', { json: { objectType: 'post', objectID: postIdOf(id), meta: metaBody } });
    if (res.ok && !isPlainObject(res.json)) {
      seoFailed(plan, warnings, null);
      return;
    }
  }
  if (res && !res.ok) {
    const code = wpCode(res);
    if (res.status === 401 && !code) throw classify(res, { op: 'request' });
    if (res.status === 404 && code === 'rest_no_route' && plan.via === 'rankmath') {
      addWarning(warnings, 'Rank Math is not set up on the site, so the SEO fields were not saved.');
      return;
    }
    if ((res.status === 401 || res.status === 403) && code) {
      addWarning(warnings, `This WordPress user cannot edit ${plan.plugin.name} fields, so they were not saved.`);
      return;
    }
    const err = classify(res, { op: 'request' });
    if ([CODES.RATE_LIMITED, CODES.BLOCKED].includes(err.code)) throw err;
    seoFailed(plan, warnings, res);
  }
}

function sameText(a, b) {
  const norm = (v) => decodeEntities(String(v == null ? '' : v)).replace(/\s*,\s*/g, ',').replace(/\s+/g, ' ').trim();
  return norm(a) === norm(b);
}

/** Compares what we sent with what WordPress kept, and warns on differences. */
function checkReadBack(post, { plan, fields, html, featuredId }, warnings) {
  if (plan && plan.via === 'meta' && plan.fieldKeys) {
    const lost = [];
    for (const [field, key] of Object.entries(plan.fieldKeys)) {
      const got = isPlainObject(post.meta) ? post.meta[key] : undefined;
      if (!sameText(got, plan.values[field])) lost.push(FIELD_LABELS[field]);
    }
    if (lost.length) addWarning(warnings, `${plan.plugin.name} did not keep the ${lost.join(' and ')}.`);
  }
  if (plan && plan.via === 'aioseo') {
    const got = isPlainObject(post.aioseo_meta_data) ? post.aioseo_meta_data : {};
    const lost = [];
    if (plan.values.title && !sameText(got.title, plan.values.title)) lost.push(FIELD_LABELS.title);
    if (plan.values.description && !sameText(got.description, plan.values.description)) lost.push(FIELD_LABELS.description);
    if (plan.values.keyword && !plan.legacyKeyphrase && !sameText(got.focus_keyword, plan.values.keyword)) lost.push(FIELD_LABELS.keyword);
    if (lost.length) addWarning(warnings, `${plan.plugin.name} did not keep the ${lost.join(' and ')}.`);
  }
  if (featuredId && toId(post.featured_media) !== featuredId) {
    addWarning(warnings, 'WordPress did not keep the featured image.');
  }
  if (Array.isArray(fields.categories) && Array.isArray(post.categories)) {
    const kept = new Set(post.categories.map(Number));
    if (fields.categories.some((c) => !kept.has(c))) addWarning(warnings, 'Some categories no longer exist on the site, so they were skipped.');
  }
  const raw = isPlainObject(post.content) ? post.content.raw : null;
  if (typeof raw === 'string' && /<iframe\b/i.test(html) && !/<iframe\b/i.test(raw)) {
    addWarning(warnings, 'WordPress removed embedded videos because this user cannot post raw HTML.');
  }
}

// ─── upsert / go live / status ────────────────────────────────────────────

function gmtDate(value, now) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime()) || d.getTime() > now) return null;
  return d.toISOString().slice(0, 19);
}

async function postFields(s, payload, { html, featuredId }, warnings) {
  const f = { title: str(payload.title), content: html };
  if (typeof payload.excerpt === 'string') f.excerpt = payload.excerpt.trim();
  if (str(payload.slug)) f.slug = str(payload.slug);
  const categories = [...new Set((Array.isArray(payload.categories) ? payload.categories : []).map(toId).filter(Boolean))];
  if (categories.length) f.categories = categories;
  const tags = await resolveTags(s, payload.tags, warnings);
  if (tags.length) f.tags = tags;
  const author = toId(payload.authorId);
  if (author) {
    if (s.caps.canEditOthers === false && s.userId && author !== s.userId) {
      addWarning(warnings, 'This WordPress user cannot set another author, so the post keeps the connected user as author.');
    } else {
      f.author = author;
    }
  }
  if (featuredId) f.featured_media = featuredId;
  // Only a past date: a future one would make WordPress schedule the post
  // itself, and scheduling is ours (D8).
  const now = s.ctx && typeof s.ctx.now === 'function' ? new Date(s.ctx.now()).getTime() : Date.now();
  if (payload.publishedAt) {
    const gmt = gmtDate(payload.publishedAt, now);
    if (gmt) f.date_gmt = gmt;
  }
  return f;
}

/**
 * An error after the uploads carries the media map built so far (CORE saves
 * it, so the next try reuses those uploads) and, once the post exists, its id
 * and edit link, so a retry updates that post instead of making a second one.
 */
function withRemote(err, s, id, mediaMap) {
  if (!isPublishError(err)) return err;
  const detail = { ...(isPlainObject(err.detail) ? err.detail : {}) };
  if (isPlainObject(mediaMap)) detail.mediaMap = mediaMap;
  if (id) {
    detail.remoteId = String(id);
    detail.editUrl = editUrlFor(s, id);
    err.remoteId = String(id);
  }
  err.detail = detail;
  return err;
}

async function upsertPost(conn, payload, ctx = {}) {
  const s = session(conn, ctx);
  const p = isPlainObject(payload) ? payload : {};
  const mode = p.mode === 'publish' ? 'publish' : 'draft';
  const warnings = [];
  const mediaMap = isPlainObject(p.mediaMap) ? { ...p.mediaMap } : {};

  let existing = null;
  if (p.remoteId) {
    existing = await readPost(s, p.remoteId, { allowMissing: true, fields: 'id,status,link,slug,modified_gmt' });
    // Deleted or in the trash: CORE checks getStatus and sends a new post
    // with what a new post gets (an update payload leaves the address, terms
    // and author out), before any write here.
    if (!existing || existing.status === 'trash') throw fail(CODES.NOT_FOUND, undefined, { detail: { reason: 'post_gone' } });
  }
  safeLog(ctx, 'seo_plan');
  const plan = await planSeo(s, p, warnings);
  // From the first upload on, an error carries the media map (and the post
  // once it exists): see withRemote.
  let id = existing ? toId(existing.id) : null;
  try {
    safeLog(ctx, 'images', `${(p.images || []).length} body, ${p.featuredImage ? 1 : 0} featured`);
    const media = await sendImages(s, p, mediaMap, warnings);
    const html = finalizeBody(p.html, media.tokens);
    const fields = await postFields(s, p, { html, featuredId: media.featuredId }, warnings);

    let post;
    if (existing) {
      safeLog(ctx, 'update', `post ${existing.id}`);
      post = await writePost(s, existing.id, fields, 'request');
    } else {
      // A new post is always a draft first (D13): SEO goes in before it is live.
      if (typeof ctx.markRemoteWrite === 'function') await ctx.markRemoteWrite();
      safeLog(ctx, 'create');
      post = await writePost(s, null, { ...fields, status: 'draft' }, 'request');
    }
    id = toId(post.id);
    safeLog(ctx, 'seo', plan.via);
    await writeSeo(s, id, plan, warnings);
    if (mode === 'publish' && post.status !== 'publish') {
      safeLog(ctx, 'publish', `post ${id}`);
      await publishPost(s, id, warnings);
    } else if (mode === 'draft' && existing && existing.status === 'publish') {
      // Unpublishing would break the recorded live URL; never do it silently.
      addWarning(warnings, 'The post is already live on the site, so it stays live.');
    }
    const final = await readPost(s, id);
    checkReadBack(final, { plan, fields, html, featuredId: media.featuredId }, warnings);
    return postResult(s, final, { warnings, mediaMap });
  } catch (err) {
    throw withRemote(err, s, id, mediaMap);
  }
}

async function goLive(conn, remoteId, ctx = {}) {
  const s = session(conn, ctx);
  const warnings = [];
  const post = await readPost(s, remoteId, { allowMissing: true, fields: 'id,status,link,slug' });
  if (!post || post.status === 'trash') throw fail(CODES.NOT_FOUND);
  if (post.status !== 'publish') {
    safeLog(ctx, 'publish', `post ${post.id}`);
    await publishPost(s, toId(post.id), warnings);
  }
  const final = await readPost(s, post.id, { fields: 'id,status,link,slug,generated_slug' });
  return postResult(s, final, { warnings });
}

async function getStatus(conn, remoteId, ctx = {}) {
  const s = session(conn, ctx);
  const post = await readPost(s, remoteId, { allowMissing: true, fields: 'id,status,link,slug' });
  if (!post || post.status === 'trash') return { exists: false, remoteStatus: 'unknown', url: null, editUrl: null };
  return {
    exists: true,
    remoteStatus: remoteStatusOf(post.status),
    url: post.status === 'publish' ? liveLink(post.link, s) : null,
    editUrl: editUrlFor(s, post.id),
  };
}

/** WordPress `date_gmt` ('2026-12-10T09:05:00', UTC without an offset) in ms, or null. */
function gmtMs(value) {
  const v = str(value);
  if (!v) return null;
  const t = Date.parse(/(z|[+-]\d{2}:?\d{2})$/i.test(v) ? v : `${v}Z`);
  return Number.isFinite(t) ? t : null;
}

/** createdAfter (Date, ms or ISO string) in ms, or null. */
function sinceMs(createdAfter) {
  if (createdAfter == null || createdAfter === '') return null;
  const t = createdAfter instanceof Date ? createdAfter.getTime() : (typeof createdAfter === 'number' ? createdAfter : Date.parse(String(createdAfter)));
  return Number.isFinite(t) ? t : null;
}

/**
 * Looks up a post after an interrupted create (D14): by remote id, then by
 * slug. A slug match is ours only when WordPress dated it (date_gmt) and
 * last changed it (modified_gmt) at or after `createdAfter`, the first
 * attempt of the send. An older post with that slug belongs to the site and
 * is never adopted, so a retry cannot overwrite it. (date_gmt alone is not
 * enough: a post scheduled in WordPress carries its future date.) Without
 * `createdAfter` no slug match is adopted. A slug match dated no later than
 * `createdBefore` (when the send's last write ended, if known) says so with
 * createdAfterChecked, so CORE may update it even when it is live (a create
 * in publish mode whose answer was lost). One dated later is not vouched
 * for: CORE never takes over such a live post.
 * WordPress keeps the slug of a draft as asked, so the site's own live post
 * and our draft can share it. A user who cannot set another author only
 * creates posts as themselves; for anyone else the job may have picked
 * another author, so the author is not a filter then.
 */
async function findExisting(conn, { remoteId, slug, createdAfter, createdBefore } = {}, ctx = {}) {
  const s = session(conn, ctx);
  if (toId(remoteId)) {
    const st = await getStatus(conn, remoteId, ctx);
    if (st.exists) return { remoteId: String(toId(remoteId)), remoteStatus: st.remoteStatus, url: st.url, editUrl: st.editUrl };
  }
  const wanted = str(slug);
  const since = sinceMs(createdAfter);
  if (!wanted || since === null) return null;
  const fields = 'id,slug,status,link,author,date_gmt,modified_gmt';
  let res = await call(s, 'GET', 'wp/v2/posts', {
    query: {
      slug: wanted, status: 'publish,future,draft,pending,private', context: 'edit', orderby: 'date', order: 'desc', per_page: 10, _fields: fields,
    },
  });
  // Users without edit rights may not list drafts: fall back to public posts.
  if (!res.ok && [400, 401, 403].includes(res.status) && wpCode(res)) {
    res = await call(s, 'GET', 'wp/v2/posts', { query: { slug: wanted, orderby: 'date', order: 'desc', per_page: 10, _fields: fields } });
  }
  jsonOf(res, 'read');
  if (!Array.isArray(res.json)) requireFields(null, ['[]'], 'GET /wp-json/wp/v2/posts', s.connectionId);
  const onlyOwn = !!s.userId && s.caps.canEditOthers === false;
  const fresh = (v) => gmtMs(v) !== null && gmtMs(v) >= since;
  const ours = res.json.filter((p) => isPlainObject(p) && fresh(p.date_gmt) && fresh(p.modified_gmt)
    && (!onlyOwn || p.author === undefined || toId(p.author) === s.userId));
  if (!ours.length) return null;
  const until = sinceMs(createdBefore);
  const inWindow = (p) => until === null || (gmtMs(p.date_gmt) !== null && gmtMs(p.date_gmt) <= until);
  // Posts dated while the send wrote first, then the connected user's own
  // post, else the newest.
  const pool = ours.some(inWindow) ? ours.filter(inWindow) : ours;
  const own = s.userId ? pool.find((p) => toId(p.author) === s.userId) : null;
  const post = checkPost(own || pool[0], 'GET /wp-json/wp/v2/posts', s);
  return {
    remoteId: String(post.id),
    remoteStatus: remoteStatusOf(post.status),
    url: post.status === 'publish' ? liveLink(post.link, s) : null,
    editUrl: editUrlFor(s, post.id),
    ...(inWindow(post) ? { createdAfterChecked: true } : {}),
  };
}

/**
 * Best effort on disconnect: deletes the application password, but only
 * one our Authorize Application flow created (our app_id). A password the
 * user made by hand may be in use elsewhere. Never throws.
 */
async function revoke(conn, ctx = {}) {
  try {
    const s = session(conn, ctx);
    const intro = await introspect(s);
    const uuid = (intro && intro.uuid) || (conn.account && conn.account.appPasswordUuid);
    const appId = (intro && intro.appId) || (conn.account && conn.account.appPasswordAppId);
    if (!uuid || !UUID_RE.test(uuid) || appId !== APP_ID) return { revoked: false };
    const res = await call(s, 'DELETE', `wp/v2/users/me/application-passwords/${uuid}`);
    return { revoked: res.ok };
  } catch {
    return { revoked: false };
  }
}

module.exports = {
  id: PROVIDER,
  name: 'WordPress',
  meta,
  authMethods,
  capabilities,
  verify,
  healthCheck,
  listDestinations,
  findExisting,
  upsertPost,
  goLive,
  getStatus,
  revoke,
  authorizeApp: { begin: beginAuthorize },
  APP_ID,
  APP_NAME,
  _internals: {
    parseSite, siteKeyOf, restUrl, classify, finalizeBody, localFinalize, rootFromLinkHeader, rootFromHtml,
    cleanPassword, discover, remoteStatusOf,
  },
};
