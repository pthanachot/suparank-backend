/**
 * HubSpot CMS blog adapter (pub/SPEC.md D6, D7, D8, D12, D13, section 4).
 * Research: pub/research/provider-hubspot.md.
 *
 * API: date-versioned paths pinned to 2026-09 (posts, blog settings, authors,
 * tags, OAuth tokens) and 2026-03 for Files (2026-09 Files still carries a
 * PUBLIC_BETA banner). One host for every data center: https://api.hubapi.com
 * (PUBLISH_HUBSPOT_API_BASE overrides it for the fakes).
 *
 * Auth:
 *   oauth        app install (HUBSPOT_CLIENT_ID / HUBSPOT_CLIENT_SECRET).
 *                Access tokens live 30 minutes. CORE calls refreshCredentials
 *                single-flight; we keep the newest refresh token.
 *   service_key  pasted HubSpot service key (public beta), sent as Bearer.
 *
 * Publishing (research section 4 and 5):
 *   new post, draft     POST /posts
 *   new post, live      POST /posts with state PUBLISHED
 *   update, draft post  PATCH /posts/{id} (adds state PUBLISHED to go live)
 *   update, live post   PATCH /posts/{id}/draft, then POST .../draft/push-live
 *                       when publishing (a draft-only update leaves live alone)
 * The live URL is never computed: we read the post back and store `url`.
 *
 * Every call goes through http.providerFetch with a path template as the
 * endpoint (no ids), so signals.capture sees Deprecation / Sunset / Link
 * headers per endpoint. Tokens and client secrets never reach a log line or
 * an error message.
 */

const crypto = require('crypto');
const httpc = require('../http');
const signals = require('../signals');
const { PublishError, CODES } = require('../errors');

const PROVIDER = 'hubspot';
const NAME = 'HubSpot';
const API_VERSION = '2026-09';
const FILES_VERSION = '2026-03';
const DEFAULT_API_BASE = 'https://api.hubapi.com';
const DEFAULT_AUTHORIZE_URL = 'https://app.hubspot.com/oauth/authorize';
const DEFAULT_UI_DOMAIN = 'app.hubspot.com';
const ACCESS_TOKEN_TTL_S = 30 * 60;
const UPLOAD_FOLDER = '/suparank';
const LIST_PAGE_SIZE = 100;
const LIST_MAX_PAGES = 5;
const UPLOAD_TIMEOUT_MS = 60000;
const MAX_WARNINGS = 10;

// D6: granular scopes. `oauth` covers account details and the uninstall call.
const OAUTH_SCOPES = Object.freeze([
  'cms.blogs.blog_posts.read',
  'cms.blogs.blog_posts.write',
  'cms.blogs.blog_posts.publish',
  'cms.blogs.settings.read',
  'files.read',
  'files.write',
  'oauth',
]);

const P = Object.freeze({
  posts: `/cms/blogs/${API_VERSION}/posts`,
  post: (id) => `/cms/blogs/${API_VERSION}/posts/${encodeURIComponent(id)}`,
  draft: (id) => `/cms/blogs/${API_VERSION}/posts/${encodeURIComponent(id)}/draft`,
  pushLive: (id) => `/cms/blogs/${API_VERSION}/posts/${encodeURIComponent(id)}/draft/push-live`,
  blogs: `/cms/blog-settings/${API_VERSION}/settings`,
  blog: (id) => `/cms/blog-settings/${API_VERSION}/settings/${encodeURIComponent(id)}`,
  authors: `/cms/blogs/${API_VERSION}/authors`,
  tags: `/cms/blogs/${API_VERSION}/tags`,
  files: `/files/${FILES_VERSION}/files`,
  account: `/account-info/${API_VERSION}/details`,
  token: `/oauth/${API_VERSION}/token`,
  revoke: `/oauth/${API_VERSION}/token/revoke`,
  uninstall: `/appinstalls/${API_VERSION}/external-install`,
});

// Path templates for signals (no ids, see signals.normalizeEndpoint).
const E = Object.freeze({
  listPosts: `GET /cms/blogs/${API_VERSION}/posts`,
  createPost: `POST /cms/blogs/${API_VERSION}/posts`,
  getPost: `GET /cms/blogs/${API_VERSION}/posts/:id`,
  patchPost: `PATCH /cms/blogs/${API_VERSION}/posts/:id`,
  patchDraft: `PATCH /cms/blogs/${API_VERSION}/posts/:id/draft`,
  pushLive: `POST /cms/blogs/${API_VERSION}/posts/:id/draft/push-live`,
  blogs: `GET /cms/blog-settings/${API_VERSION}/settings`,
  blog: `GET /cms/blog-settings/${API_VERSION}/settings/:id`,
  authors: `GET /cms/blogs/${API_VERSION}/authors`,
  listTags: `GET /cms/blogs/${API_VERSION}/tags`,
  createTag: `POST /cms/blogs/${API_VERSION}/tags`,
  upload: `POST /files/${FILES_VERSION}/files`,
  account: `GET /account-info/${API_VERSION}/details`,
  token: `POST /oauth/${API_VERSION}/token`,
  revoke: `POST /oauth/${API_VERSION}/token/revoke`,
  uninstall: `DELETE /appinstalls/${API_VERSION}/external-install`,
});

// Field names HubSpot reports on validation errors, in customer words.
const FIELD_LABELS = Object.freeze({
  name: 'title',
  contentGroupId: 'blog',
  slug: 'URL slug',
  blogAuthorId: 'author',
  metaDescription: 'meta description',
  htmlTitle: 'SEO title',
  featuredImage: 'featured image',
  featuredImageAltText: 'featured image alt text',
  postBody: 'article body',
  postSummary: 'summary',
  tagIds: 'tags',
  language: 'language',
  publishDate: 'publish date',
});

const env = (name) => String(process.env[name] || '').trim();
const base = () => httpc.apiBase(PROVIDER, DEFAULT_API_BASE);
const nowMs = (ctx) => (ctx && typeof ctx.now === 'function' ? Number(ctx.now()) : Date.now());

function log(ctx, step, note) {
  try { if (ctx && typeof ctx.log === 'function') ctx.log(step, note); } catch { /* logging never fails a publish */ }
}

function err(code, message, extra = {}) {
  return new PublishError(code, message, { provider: PROVIDER, ...extra });
}

// ─── credentials ──────────────────────────────────────────────────────────

/**
 * The decrypted credentials of a connection. CORE may hand them over in
 * ctx.credentials, as conn.creds, or leave the sealed blob in
 * conn.credentials (selected with +credentials); all three work.
 */
function credsOf(conn, ctx) {
  const raw = (ctx && ctx.credentials) || (conn && conn.creds) || (conn && conn.credentials);
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string' && raw) return require('../credentials').open(raw);
  throw err(CODES.AUTH_FAILED, 'The saved HubSpot sign-in is missing. Connect HubSpot again.', { detail: { reason: 'no_credentials' } });
}

function accessTokenOf(creds) {
  const t = creds && (creds.accessToken || creds.access_token || creds.token);
  if (typeof t !== 'string' || !t.trim()) {
    throw err(CODES.AUTH_FAILED, 'The saved HubSpot sign-in is missing. Connect HubSpot again.', { detail: { reason: 'no_token' } });
  }
  return t.trim();
}

function tokenFor(conn, ctx) {
  return accessTokenOf(credsOf(conn, ctx));
}

// ─── HTTP plumbing ────────────────────────────────────────────────────────

async function hsFetch(token, method, path, { query, json, form, body, endpoint, ctx, timeoutMs } = {}) {
  let url = `${base()}${path}`;
  if (query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v != null && v !== '') qs.set(k, String(v));
    const s = qs.toString();
    if (s) url += `?${s}`;
  }
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  return httpc.providerFetch(PROVIDER, url, {
    method, headers, json, form, body, endpoint, connectionId: ctx && ctx.connectionId, ...(timeoutMs ? { timeoutMs } : {}),
  });
}

function retryAfterOr(res, fallback) {
  const s = httpc.retryAfterSeconds(res.headers);
  return s || fallback;
}

/** Seconds until the next UTC midnight (HubSpot resets daily limits at portal midnight; the portal zone is unknown here). */
function secondsToUtcMidnight(ms) {
  const d = new Date(ms);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.min(Math.max(Math.ceil((next - ms) / 1000), 15 * 60), 24 * 60 * 60);
}

/** 429: Retry-After when sent (it usually is not), else the policy window. */
function rateLimitError(res, ctx) {
  const j = res.json && typeof res.json === 'object' ? res.json : {};
  const policy = String(j.policyName || '').toUpperCase();
  if (policy === 'DAILY') {
    return err(CODES.RATE_LIMITED, 'HubSpot says this account used up its daily API limit. We will try again later.', {
      providerStatus: 429, retryAfter: retryAfterOr(res, secondsToUtcMidnight(nowMs(ctx))), detail: { policy: 'DAILY' },
    });
  }
  const intervalMs = Number(res.headers && res.headers.get && res.headers.get('x-hubspot-ratelimit-interval-milliseconds'));
  const windowS = Number.isFinite(intervalMs) && intervalMs > 0 ? Math.ceil(intervalMs / 1000) : 10;
  return err(CODES.RATE_LIMITED, undefined, {
    providerStatus: 429, retryAfter: retryAfterOr(res, windowS), detail: { policy: policy || null },
  });
}

const SCOPE_RE = /^[a-z0-9][a-z0-9._-]{1,80}$/i;

function missingScopes(j) {
  const out = new Set();
  for (const e of Array.isArray(j.errors) ? j.errors : []) {
    const ctxScopes = e && e.context && (e.context.requiredGranularScopes || e.context.requiredScopes);
    for (const s of Array.isArray(ctxScopes) ? ctxScopes : []) if (typeof s === 'string' && SCOPE_RE.test(s)) out.add(s);
  }
  return [...out];
}

function forbiddenError(res) {
  const j = res.json;
  const scopes = missingScopes(j);
  if (scopes.length || String(j.category || '') === 'MISSING_SCOPES') {
    const list = scopes.length ? `: ${scopes.join(', ')}` : '';
    return err(CODES.FORBIDDEN, `HubSpot refused this action. The connection is missing a permission${list}. Connect again and allow it.`, {
      providerStatus: 403, detail: { category: 'MISSING_SCOPES', scopes },
    });
  }
  // Without a scope list a 403 usually means the HubSpot plan lacks blog tools.
  return err(CODES.FORBIDDEN, 'HubSpot refused this action. The HubSpot plan or the key may not allow blog publishing.', {
    providerStatus: 403, detail: { category: typeof j.category === 'string' ? j.category.slice(0, 60) : null },
  });
}

/** The field a HubSpot validation error points at (2027-03 `in`, else context or message), or null. */
function invalidField(j) {
  const known = Object.keys(FIELD_LABELS);
  for (const e of Array.isArray(j.errors) ? j.errors : []) {
    if (!e || typeof e !== 'object') continue;
    const cands = [e.in, e.context && e.context.propertyName, e.context && e.context.property, e.context && e.context.field];
    for (const c of cands) {
      const v = Array.isArray(c) ? c[0] : c;
      if (typeof v === 'string' && known.includes(v)) return v;
    }
  }
  const text = [j.message, ...(Array.isArray(j.errors) ? j.errors.map((e) => (e && e.message) || e) : [])]
    .filter((x) => typeof x === 'string').join(' ');
  return known.find((f) => new RegExp(`\\b${f}\\b`).test(text)) || null;
}

function validationError(res) {
  const field = invalidField(res.json);
  const generic = httpc.classifyHttp(PROVIDER, res);
  if (!field) return generic;
  return err(CODES.VALIDATION, `HubSpot did not accept the post. The ${FIELD_LABELS[field]} is missing or not valid.`, {
    providerStatus: res.status, detail: { field, providerMessage: generic && generic.detail ? generic.detail.providerMessage : null },
  });
}

/** A PublishError for a failed HubSpot response (HubSpot specifics first, then classifyHttp). */
function hubspotError(res, ctx, { notFoundCode } = {}) {
  const status = Number(res.status) || 0;
  const j = res.json && typeof res.json === 'object' && !Array.isArray(res.json) ? res.json : null;
  if (status === 429) return rateLimitError(res, ctx);
  if (status === 477) { // portal moving data centers
    return err(CODES.UPSTREAM, 'HubSpot is moving this account to another data center. We will try again later.', {
      providerStatus: 477, retryAfter: retryAfterOr(res, 60),
    });
  }
  if (status === 423) return err(CODES.UPSTREAM, undefined, { providerStatus: 423, retryAfter: retryAfterOr(res, 2) });
  if (status === 403 && j) return forbiddenError(res);
  if ((status === 400 || status === 409 || status === 422) && j) return validationError(res);
  return httpc.classifyHttp(PROVIDER, res, { notFoundCode })
    || err(CODES.UNEXPECTED_RESPONSE, undefined, { providerStatus: status });
}

function drift(endpoint, missing, ctx) {
  signals.recordDrift(PROVIDER, { endpoint, missing, connectionId: ctx && ctx.connectionId });
  return err(CODES.UNEXPECTED_RESPONSE, undefined, { detail: { endpoint, missing } });
}

/** The JSON body of a successful response, or a thrown PublishError. */
function expectOk(res, endpoint, ctx, opts = {}) {
  if (!res.ok || (res.json === null && res.isHtml)) throw hubspotError(res, ctx, opts);
  if (opts.noBody) return null;
  if (!res.json || typeof res.json !== 'object') throw drift(endpoint, ['<json body>'], ctx);
  return res.json;
}

function requireFields(obj, fields, endpoint, ctx) {
  const missing = fields.filter((f) => obj == null || obj[f] == null || obj[f] === '');
  if (missing.length) throw drift(endpoint, missing, ctx);
}

function requireList(json, endpoint, ctx) {
  if (!json || !Array.isArray(json.results)) throw drift(endpoint, ['results'], ctx);
  return json.results;
}

async function listAll(token, path, endpoint, ctx, { query = {}, maxPages = LIST_MAX_PAGES } = {}) {
  const out = [];
  let after = null;
  for (let page = 0; page < maxPages; page += 1) {
    const res = await hsFetch(token, 'GET', path, { query: { limit: LIST_PAGE_SIZE, ...query, after }, endpoint, ctx });
    const json = expectOk(res, endpoint, ctx);
    out.push(...requireList(json, endpoint, ctx));
    after = json.paging && json.paging.next && json.paging.next.after;
    if (!after) break;
  }
  return out;
}

// ─── account discovery (verify, oauth.exchange) ───────────────────────────

/**
 * Portal details. Needs the `oauth` scope, which a service key may not
 * offer (UNVERIFIED), so a 403 returns null and the caller falls back.
 */
async function fetchAccount(token, ctx) {
  const res = await hsFetch(token, 'GET', P.account, { endpoint: E.account, ctx });
  if (res.status === 403 && res.json) return null;
  const json = expectOk(res, E.account, ctx);
  requireFields(json, ['portalId'], E.account, ctx);
  return json;
}

function blogView(b) {
  return { id: String(b.id), name: String(b.name || b.publicTitle || b.slug || b.id) };
}

function authorView(a) {
  return { id: String(a.id), name: String(a.displayName || a.fullName || a.name || a.email || a.id) };
}

function hostOf(url) {
  try { return new URL(String(url)).hostname.toLowerCase(); } catch { return ''; }
}

function httpsUrl(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href.replace(/\/+$/, '') : null;
  } catch { return null; }
}

const UI_DOMAIN_RE = /^app(-[a-z0-9]+)?\.hubspot(qa)?\.com$/i;

async function discover(token, ctx, { preferBlogId } = {}) {
  const account = await fetchAccount(token, ctx);
  const blogs = await listAll(token, P.blogs, E.blogs, ctx);
  for (const b of blogs) requireFields(b, ['id'], E.blogs, ctx);
  if (!blogs.length) {
    throw err(CODES.PLAN_REQUIRED, 'This HubSpot account has no blog. Create a blog in HubSpot, then connect again.', {
      detail: { reason: 'no_blog' },
    });
  }
  const authors = await listAll(token, P.authors, E.authors, ctx, { maxPages: 1 });
  const blog = blogs.find((b) => String(b.id) === String(preferBlogId || '')) || blogs[0];
  const portalId = account ? String(account.portalId) : (blog.portalId != null ? String(blog.portalId) : null);
  const siteUrl = httpsUrl(blog.absoluteUrl);
  // D3: siteKey is the portal id. Without the oauth scope the portal id may be
  // unknown; the blog host is the next most stable id.
  const siteKey = portalId || `host:${hostOf(blog.absoluteUrl) || `blog-${blog.id}`}`;
  const uiDomain = account && typeof account.uiDomain === 'string' && UI_DOMAIN_RE.test(account.uiDomain)
    ? account.uiDomain.toLowerCase() : DEFAULT_UI_DOMAIN;
  const authorId = authors[0] && authors[0].id != null ? String(authors[0].id) : null;
  return {
    siteUrl,
    siteKey,
    name: String(blog.name || blog.publicTitle || NAME).slice(0, 120),
    account: {
      id: portalId,
      label: blog.name ? `${blog.name}${portalId ? ` (portal ${portalId})` : ''}` : (portalId ? `HubSpot portal ${portalId}` : NAME),
      hubspotPortalId: portalId,
      uiDomain,
      dataHostingLocation: account && typeof account.dataHostingLocation === 'string' ? account.dataHostingLocation : null,
    },
    settings: { blogId: String(blog.id), defaultAuthorId: authorId, authorId },
    detected: {
      apiVersion: API_VERSION,
      platformVersion: null,
      capabilities: { blogs: blogs.length, authors: authors.length, filesVersion: FILES_VERSION, accountInfo: !!account },
    },
    blogs: blogs.map(blogView),
    authors: authors.map(authorView),
  };
}

function connectionResult(found, extra) {
  const { blogs, authors, ...rest } = found; // eslint-disable-line no-unused-vars
  return { ...rest, ...extra };
}

// ─── OAuth ────────────────────────────────────────────────────────────────

function oauthAvailable() {
  return !!(env('HUBSPOT_CLIENT_ID') && env('HUBSPOT_CLIENT_SECRET'));
}

function authorizeBase() {
  return httpc.urlOverride('PUBLISH_HUBSPOT_AUTHORIZE_URL', DEFAULT_AUTHORIZE_URL);
}

function authUrl({ state, redirectUri } = {}) {
  const u = new URL(authorizeBase());
  u.searchParams.set('client_id', env('HUBSPOT_CLIENT_ID'));
  u.searchParams.set('redirect_uri', String(redirectUri || ''));
  u.searchParams.set('scope', OAUTH_SCOPES.join(' '));
  u.searchParams.set('state', String(state || ''));
  return u.toString();
}

function isBadGrant(j) {
  if (!j) return false;
  return String(j.status || '') === 'BAD_REFRESH_TOKEN' || ['invalid_grant', 'invalid_request', 'invalid_client'].includes(String(j.error || ''));
}

/**
 * POST /oauth/2026-09/token. Every parameter rides in the form body (never
 * the URL). `onRefused` is the code for a refused code or refresh token.
 */
async function tokenRequest(params, ctx, { onRefused }) {
  if (!oauthAvailable()) throw err(CODES.NOT_CONFIGURED);
  const res = await hsFetch(null, 'POST', P.token, {
    form: { ...params, client_id: env('HUBSPOT_CLIENT_ID'), client_secret: env('HUBSPOT_CLIENT_SECRET') },
    endpoint: E.token, ctx,
  });
  if (!res.ok) {
    const j = res.json && typeof res.json === 'object' ? res.json : null;
    if ((res.status === 400 || res.status === 401) && (isBadGrant(j) || res.status === 401)) {
      throw onRefused === CODES.OAUTH_DENIED
        ? err(CODES.OAUTH_DENIED, 'HubSpot did not accept the sign-in. Start again and allow access.', { providerStatus: res.status })
        : err(CODES.AUTH_FAILED, 'HubSpot no longer accepts the saved sign-in. Connect HubSpot again.', {
          providerStatus: res.status, detail: { reason: 'bad_refresh_token' },
        });
    }
    throw hubspotError(res, ctx);
  }
  const json = expectOk(res, E.token, ctx);
  requireFields(json, ['access_token'], E.token, ctx);
  const expiresIn = Number(json.expires_in);
  return {
    accessToken: String(json.access_token),
    refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : null,
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : ACCESS_TOKEN_TTL_S,
    scopes: Array.isArray(json.scopes) ? json.scopes.filter((s) => typeof s === 'string' && SCOPE_RE.test(s)) : [],
    hubId: json.hub_id != null ? String(json.hub_id) : null,
  };
}

async function exchange({ code, redirectUri } = {}, ctx = {}) {
  if (typeof code !== 'string' || !code.trim()) throw err(CODES.OAUTH_DENIED);
  const t = await tokenRequest({ grant_type: 'authorization_code', code: code.trim(), redirect_uri: String(redirectUri || '') }, ctx, {
    onRefused: CODES.OAUTH_DENIED,
  });
  if (!t.refreshToken) throw drift(E.token, ['refresh_token'], ctx);
  const found = await discover(t.accessToken, ctx);
  if (!found.account.id && t.hubId) {
    found.account.id = t.hubId;
    found.account.hubspotPortalId = t.hubId;
    found.siteKey = t.hubId;
  }
  return connectionResult(found, {
    credentials: { kind: 'oauth', accessToken: t.accessToken, refreshToken: t.refreshToken },
    tokenExpiresAt: new Date(nowMs(ctx) + t.expiresIn * 1000),
    scopes: t.scopes,
  });
}

/**
 * New access token from the refresh token. HubSpot may rotate the refresh
 * token; the newest one is kept. CORE saves the result (CAS) single-flight.
 */
async function refreshCredentials(conn, ctx = {}) {
  const creds = credsOf(conn, ctx);
  const refreshToken = creds.refreshToken || creds.refresh_token;
  if (typeof refreshToken !== 'string' || !refreshToken) {
    throw err(CODES.AUTH_FAILED, undefined, { detail: { reason: 'no_refresh_token' } });
  }
  const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken }, ctx, { onRefused: CODES.AUTH_FAILED });
  return {
    credentials: { ...creds, kind: 'oauth', accessToken: t.accessToken, refreshToken: t.refreshToken || refreshToken },
    tokenExpiresAt: new Date(nowMs(ctx) + t.expiresIn * 1000),
    ...(t.scopes.length ? { scopes: t.scopes } : {}),
  };
}

/**
 * Best effort on disconnect, never throws. OAuth: revoke our refresh token.
 * The app uninstall call revokes EVERY token of the portal, which would break
 * another workspace connected to the same portal, so it runs only when CORE
 * passes ctx.uninstallApp (last connection for this portal). Service keys
 * cannot be revoked through the API: the customer deletes them in HubSpot.
 */
async function revoke(conn, ctx = {}) {
  try {
    const creds = credsOf(conn, ctx);
    const refreshToken = creds.refreshToken || creds.refresh_token;
    if (!refreshToken || !oauthAvailable()) return { revoked: false };
    if (ctx.uninstallApp && creds.accessToken) {
      await hsFetch(creds.accessToken, 'DELETE', P.uninstall, { endpoint: E.uninstall, ctx }).catch(() => null);
    }
    const res = await hsFetch(null, 'POST', P.revoke, {
      form: {
        client_id: env('HUBSPOT_CLIENT_ID'), client_secret: env('HUBSPOT_CLIENT_SECRET'), token: refreshToken, token_type_hint: 'refresh_token',
      },
      endpoint: E.revoke, ctx,
    });
    return { revoked: !!res.ok };
  } catch {
    return { revoked: false };
  }
}

// ─── verify / health / destinations ───────────────────────────────────────

const TOKEN_RE = /^[\x21-\x7e]{10,4096}$/;

async function verify(input = {}, ctx = {}) {
  const method = input.method || 'service_key';
  const fields = input.fields || {};
  if (method === 'oauth') {
    // Re-validation of stored OAuth credentials (reconnect paths).
    const token = accessTokenOf(fields);
    const found = await discover(token, ctx, { preferBlogId: fields.blogId });
    return connectionResult(found, {
      credentials: { kind: 'oauth', accessToken: token, refreshToken: fields.refreshToken || null },
      scopes: [],
      tokenExpiresAt: fields.tokenExpiresAt ? new Date(fields.tokenExpiresAt) : null,
    });
  }
  if (method !== 'service_key') {
    throw err(CODES.INVALID_CREDENTIALS_FORMAT, 'This sign-in method is not available for HubSpot.');
  }
  const token = typeof fields.token === 'string' ? fields.token.trim() : '';
  if (!TOKEN_RE.test(token)) {
    throw err(CODES.INVALID_CREDENTIALS_FORMAT, 'This does not look like a HubSpot service key. Copy the whole key from HubSpot.');
  }
  const found = await discover(token, ctx, { preferBlogId: fields.blogId });
  return connectionResult(found, { credentials: { kind: 'service_key', token }, scopes: [], tokenExpiresAt: null });
}

async function healthCheck(conn, ctx = {}) {
  try {
    const token = tokenFor(conn, ctx);
    const blogs = await listAll(token, P.blogs, E.blogs, ctx, { maxPages: 2 });
    const blogId = conn && conn.settings && conn.settings.blogId;
    if (!blogs.length) {
      return { ok: false, code: CODES.PLAN_REQUIRED, message: 'This HubSpot account has no blog.' };
    }
    if (blogId && !blogs.some((b) => String(b.id) === String(blogId))) {
      return { ok: false, code: CODES.NOT_FOUND, message: 'The HubSpot blog of this connection is gone. Pick another blog.' };
    }
    const res = await hsFetch(token, 'GET', P.authors, { query: { limit: 1 }, endpoint: E.authors, ctx });
    requireList(expectOk(res, E.authors, ctx), E.authors, ctx);
    return { ok: true, detected: { apiVersion: API_VERSION } };
  } catch (e) {
    if (e && e.name === 'PublishError') return { ok: false, code: e.code, message: e.message };
    return { ok: false, code: CODES.UPSTREAM, message: 'We could not check HubSpot. Try again in a few minutes.' };
  }
}

async function listDestinations(conn, ctx = {}) {
  const token = tokenFor(conn, ctx);
  const blogs = await listAll(token, P.blogs, E.blogs, ctx);
  const authors = await listAll(token, P.authors, E.authors, ctx);
  const tags = await listAll(token, P.tags, E.listTags, ctx);
  const named = (x) => x && x.id != null;
  return {
    blogs: blogs.filter(named).map(blogView),
    authors: authors.filter(named).map(authorView),
    tags: tags.filter(named).map((t) => ({ id: String(t.id), name: String(t.name || t.id) })),
  };
}

// ─── posts: reading ───────────────────────────────────────────────────────

function remoteStatusOf(post) {
  const state = String(post.currentState || post.state || '').toUpperCase();
  if (post.currentlyPublished === true || state === 'PUBLISHED') return 'published';
  if (state.includes('SCHEDULED')) return 'scheduled';
  if (state === 'DRAFT' || state.startsWith('DRAFT') || post.currentlyPublished === false) return 'draft';
  return 'unknown';
}

function editUrlFor(conn, postId) {
  const account = (conn && conn.account) || {};
  const portalId = account.hubspotPortalId || account.id;
  if (!portalId || !/^\d+$/.test(String(portalId))) return null;
  const ui = typeof account.uiDomain === 'string' && UI_DOMAIN_RE.test(account.uiDomain) ? account.uiDomain : DEFAULT_UI_DOMAIN;
  // Deep link format is UNVERIFIED in the docs; this is the editor route the app uses today.
  return `https://${ui}/blog/${portalId}/editor/${encodeURIComponent(postId)}/content`;
}

async function getPost(token, id, ctx) {
  const res = await hsFetch(token, 'GET', P.post(id), { endpoint: E.getPost, ctx });
  const json = expectOk(res, E.getPost, ctx);
  requireFields(json, ['id'], E.getPost, ctx);
  if (json.state == null && json.currentState == null && json.currentlyPublished == null) {
    throw drift(E.getPost, ['state'], ctx);
  }
  return json;
}

/** The shared result shape; a live post must carry its generated `url`. */
function postResult(conn, post, ctx, extra = {}) {
  const remoteStatus = remoteStatusOf(post);
  let url = null;
  if (remoteStatus === 'published') {
    url = httpsUrl(post.url);
    if (!url) throw drift(E.getPost, ['url'], ctx);
  }
  return {
    remoteId: String(post.id),
    remoteStatus,
    url,
    editUrl: editUrlFor(conn, String(post.id)),
    slug: typeof post.slug === 'string' ? post.slug : null,
    ...extra,
  };
}

async function getStatus(conn, remoteId, ctx = {}) {
  const token = tokenFor(conn, ctx);
  try {
    const post = await getPost(token, remoteId, ctx);
    const r = postResult(conn, post, ctx);
    return { exists: true, remoteStatus: r.remoteStatus, url: r.url, editUrl: r.editUrl };
  } catch (e) {
    if (e && e.code === CODES.NOT_FOUND) return { exists: false, remoteStatus: 'unknown', url: null, editUrl: null };
    throw e;
  }
}

function msOf(value) {
  if (value == null || value === '') return null;
  const t = value instanceof Date ? value.getTime() : (typeof value === 'number' ? value : Date.parse(String(value)));
  return Number.isFinite(t) ? t : null;
}

/** When HubSpot created the post: the schema says `created`, the guide `createdAt` (research 4). */
function createdMs(post) {
  return msOf(post.created) ?? msOf(post.createdAt);
}

/** Made no later than `until` (ms; null = no bound). */
function madeBy(post, until) {
  return until === null || createdMs(post) <= until;
}

/**
 * The post in the blog with this slug created at or after `since` (ms): the
 * newest one made no later than `until` (ms or null), else the newest.
 */
async function findBySlug(token, blogId, slug, since, until, ctx) {
  const res = await hsFetch(token, 'GET', P.posts, {
    query: { contentGroupId__eq: blogId, slug__eq: slug, limit: 10 }, endpoint: E.listPosts, ctx,
  });
  const list = requireList(expectOk(res, E.listPosts, ctx), E.listPosts, ctx)
    .filter((p) => p && p.id != null && createdMs(p) !== null && createdMs(p) >= since);
  list.sort((a, b) => createdMs(b) - createdMs(a));
  return list.find((p) => madeBy(p, until)) || list[0] || null;
}

async function blogSlug(token, blogId, ctx) {
  const res = await hsFetch(token, 'GET', P.blog(blogId), { endpoint: E.blog, ctx });
  if (!res.ok) return null;
  return res.json && typeof res.json.slug === 'string' ? res.json.slug.replace(/^\/+|\/+$/g, '') : null;
}

/**
 * Looks a post up by id, then by slug in the blog the job used (else the
 * connection's). The docs disagree on whether `slug` includes the blog path
 * (UNVERIFIED), so both forms are tried. A slug match is ours only when
 * HubSpot created the post at or after `createdAfter` (the first attempt of
 * the send): an older post with that slug is the customer's and is never
 * adopted, so a retry cannot overwrite it. Without `createdAfter` no slug
 * match is adopted. A slug match made no later than `createdBefore` (when
 * the send's last write ended, if known) says so with createdAfterChecked,
 * so CORE may update it even when it is live (a create in publish mode whose
 * answer was lost). One made later is not vouched for: CORE never takes
 * over such a live post.
 */
async function findExisting(conn, { remoteId, slug, blogId: jobBlogId, createdAfter, createdBefore } = {}, ctx = {}) {
  const token = tokenFor(conn, ctx);
  if (remoteId) {
    try {
      return postResultLite(conn, await getPost(token, remoteId, ctx), ctx);
    } catch (e) {
      if (!e || e.code !== CODES.NOT_FOUND) throw e;
    }
  }
  const blogId = String(jobBlogId || (conn && conn.settings && conn.settings.blogId) || '');
  const clean = String(slug || '').trim().replace(/^\/+|\/+$/g, '');
  const since = msOf(createdAfter);
  const until = msOf(createdBefore);
  if (!clean || !blogId || since === null) return null;
  let post = await findBySlug(token, blogId, clean, since, until, ctx);
  if (!post && !clean.includes('/')) {
    const prefix = await blogSlug(token, blogId, ctx);
    if (prefix) post = await findBySlug(token, blogId, `${prefix}/${clean}`, since, until, ctx);
  }
  if (!post) return null;
  return { ...postResultLite(conn, post, ctx), ...(madeBy(post, until) ? { createdAfterChecked: true } : {}) };
}

function postResultLite(conn, post, ctx) {
  const r = postResult(conn, post, ctx);
  return { remoteId: r.remoteId, remoteStatus: r.remoteStatus, url: r.url, editUrl: r.editUrl };
}

// ─── images ───────────────────────────────────────────────────────────────

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function stemOf(filename) {
  const s = String(filename || 'image').replace(/\.[a-z0-9]+$/i, '').replace(/[^a-z0-9-]+/gi, '-').replace(/^-+|-+$/g, '');
  return (s || 'image').slice(0, 60);
}

async function uploadFile(token, resolved, key, ctx) {
  const form = new FormData();
  const filename = resolved.filename || `image-${key.slice(0, 8)}`;
  form.append('file', new Blob([resolved.bytes], { type: resolved.mime || 'application/octet-stream' }), filename);
  form.append('options', JSON.stringify({ access: 'PUBLIC_INDEXABLE' }));
  form.append('folderPath', UPLOAD_FOLDER);
  // A short hash keeps two different images with the same alt text apart.
  form.append('fileName', `${stemOf(filename)}-${key.slice(0, 8)}`);
  const res = await hsFetch(token, 'POST', P.files, { body: form, endpoint: E.upload, ctx, timeoutMs: UPLOAD_TIMEOUT_MS });
  const json = expectOk(res, E.upload, ctx);
  const url = httpsUrl(json.url || json.defaultHostingUrl);
  if (json.id == null || !url) throw drift(E.upload, [json.id == null ? 'id' : 'url'], ctx);
  return { remoteId: String(json.id), url };
}

/**
 * One payload image -> { url, alt } or null (skipped with a warning).
 * D12: bytes go to HubSpot Files (reused through mediaMap on updates); when
 * the upload is not possible the public SupaRank URL is used with a warning.
 */
async function placeImage(token, image, state, ctx) {
  let resolved;
  try {
    resolved = await image.resolve();
  } catch {
    resolved = null;
  }
  const label = image.alt ? `"${String(image.alt).slice(0, 60)}"` : 'One image';
  if (!resolved || resolved.skipped) {
    state.warn(`${label} was left out. ${resolved && typeof resolved.skipped === 'string' ? resolved.skipped : 'It could not be read.'}`);
    return null;
  }
  const key = resolved.hash || (resolved.bytes ? sha256(resolved.bytes) : sha256(String(resolved.publicUrl || image.token || '')));
  if (state.mediaMap[key] && state.mediaMap[key].url) return { url: state.mediaMap[key].url, alt: image.alt || '' };

  if (resolved.bytes && state.uploadImages) {
    try {
      const up = await uploadFile(token, resolved, key, ctx);
      state.mediaMap[key] = up;
      return { url: up.url, alt: image.alt || '' };
    } catch (e) {
      if (e && e.code === CODES.AUTH_FAILED) throw e;
      log(ctx, 'image_upload_failed', e && e.code);
      state.uploadFailed = true;
    }
  }
  let publicUrl = resolved.publicUrl || null;
  if (!publicUrl && typeof image.ensurePublicUrl === 'function') {
    try { publicUrl = await image.ensurePublicUrl(); } catch { publicUrl = null; }
  }
  publicUrl = httpsUrl(publicUrl);
  if (!publicUrl) {
    state.warn(`${label} was left out. It could not be stored in HubSpot.`);
    return null;
  }
  state.linked += 1;
  return { url: publicUrl, alt: image.alt || '' };
}

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Fallback for images.finalizeHtml: swap each token, drop unresolved images. */
function localFinalize(html, map) {
  return String(html || '').replace(/<img\b[^>]*?\bsrc="(sr-img:\d+)"[^>]*>/gi, (tag, token) => {
    const entry = map[token];
    if (!entry || !entry.url) return '';
    return tag.replace(`src="${token}"`, `src="${escapeAttr(entry.url)}"`);
  });
}

function finalizeHtml(html, map) {
  let fn = null;
  try {
    fn = require('../images').finalizeHtml;
  } catch {
    fn = null;
  }
  const out = typeof fn === 'function' ? fn(html, map) : localFinalize(html, map);
  // A token that survived (odd markup) must never reach the CMS.
  return /sr-img:/.test(out) ? localFinalize(out, map) : out;
}

// ─── posts: writing ───────────────────────────────────────────────────────

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The excerpt is the article's plain-text description (D13): always escaped. */
function summaryHtml(excerpt) {
  const s = String(excerpt || '').trim();
  if (!s) return null;
  return `<p>${escapeHtml(s)}</p>`;
}

const LANG_RE = /^[a-z]{2,3}(-[a-z0-9]{2,4})?$/;

/** tagIds as int64 numbers. Names are looked up, then created when allowed. */
async function resolveTags(token, tags, language, state, ctx) {
  const ids = [];
  let refused = false;
  for (const t of Array.isArray(tags) ? tags : []) {
    if (t == null) continue;
    if (typeof t === 'object' && typeof t.name === 'string' && t.name.trim()) {
      const name = t.name.trim().slice(0, 100);
      const res = await hsFetch(token, 'GET', P.tags, { query: { name__eq: name, limit: 1 }, endpoint: E.listTags, ctx });
      const found = requireList(expectOk(res, E.listTags, ctx), E.listTags, ctx)[0];
      let id = found && found.id;
      if (id == null && !refused) {
        // Creating needs the optional cms.blogs.tags.write scope. A refused or
        // failed tag never fails the publish.
        try {
          const cr = await hsFetch(token, 'POST', P.tags, { json: { name, ...(language ? { language } : {}) }, endpoint: E.createTag, ctx });
          id = expectOk(cr, E.createTag, ctx).id;
        } catch (e) {
          if (e && e.code === CODES.AUTH_FAILED) throw e;
          refused = true;
        }
      }
      if (id != null) ids.push(String(id));
      continue;
    }
    ids.push(String(typeof t === 'object' ? t.id : t));
  }
  if (refused) state.warn('Some new tags were not added. HubSpot did not let us create tags.');
  const out = [];
  for (const id of [...new Set(ids)]) {
    const n = Number(id);
    if (/^\d+$/.test(id) && Number.isSafeInteger(n)) out.push(n);
  }
  return out;
}

/** The author a post gets when nobody picked one: the connection's default. */
function defaultAuthorOf(conn) {
  const settings = (conn && conn.settings) || {};
  return String(settings.defaultAuthorId || settings.authorId || '');
}

/**
 * D13 + research section 4: the post fields we own. Nested objects are never
 * sent. An update sends the author only when the person picked one: the
 * author set in HubSpot stays otherwise.
 */
async function buildPostBody(token, conn, payload, state, ctx, { isUpdate = false } = {}) {
  const settings = (conn && conn.settings) || {};
  const opts = payload.options || {};
  const blogId = String(opts.blogId || settings.blogId || '');
  if (!blogId) throw err(CODES.VALIDATION, 'Pick a HubSpot blog for this connection, then try again.', { detail: { field: 'contentGroupId' } });

  const map = {};
  for (const img of Array.isArray(payload.images) ? payload.images : []) {
    if (!img || !img.token || typeof img.resolve !== 'function') continue;
    map[img.token] = await placeImage(token, img, state, ctx);
  }
  let featured = null;
  if (payload.featuredImage && typeof payload.featuredImage.resolve === 'function') {
    featured = await placeImage(token, payload.featuredImage, state, ctx);
  }
  if (state.uploadFailed) state.warn('Some images could not be stored in HubSpot. They are linked from SupaRank instead.');
  else if (state.linked) state.warn('Some images are linked from SupaRank, not stored in HubSpot.');

  const language = String(payload.language || '').trim().toLowerCase().replace('_', '-');
  const body = {
    name: String(payload.title || '').trim(),
    contentGroupId: blogId,
    slug: String(payload.slug || '').trim().replace(/^\/+|\/+$/g, '') || undefined,
    blogAuthorId: String(payload.authorId || (isUpdate ? '' : defaultAuthorOf(conn))) || undefined,
    htmlTitle: String(payload.seoTitle || payload.title || '').trim() || undefined,
    metaDescription: String(payload.metaDescription || '').trim() || undefined,
    postBody: finalizeHtml(payload.html || '', map),
    postSummary: summaryHtml(payload.excerpt) || undefined,
    language: LANG_RE.test(language) ? language : undefined,
  };
  if (featured) {
    body.useFeaturedImage = true;
    body.featuredImage = featured.url;
    body.featuredImageAltText = String(featured.alt || '').slice(0, 250);
  } else if (!isUpdate) {
    // useFeaturedImage defaults to true and blocks publishing without an
    // image. An update leaves it alone: the client may have picked an image
    // in HubSpot (sendPost turns it off only when it would block publishing).
    body.useFeaturedImage = false;
  }
  const tagIds = await resolveTags(token, payload.tags, body.language, state, ctx);
  if (tagIds.length) body.tagIds = tagIds;
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  if (!body.name) throw err(CODES.VALIDATION, 'The article needs a title before it can go to HubSpot.', { detail: { field: 'name' } });
  return body;
}

/** HubSpot's publish rules, checked before the call so the customer gets a clear reason. */
function checkPublishable(post) {
  const need = (field, message) => err(CODES.VALIDATION, message, { detail: { field } });
  if (!post.slug) throw need('slug', 'HubSpot needs a URL slug to publish. Add one, then try again.');
  if (!post.blogAuthorId) throw need('blogAuthorId', 'HubSpot needs a blog author to publish. Pick an author for this connection, then try again.');
  if (!post.metaDescription) throw need('metaDescription', 'HubSpot needs a meta description to publish. Add one to the article, then try again.');
  if (post.useFeaturedImage !== false && !post.featuredImage) {
    throw need('featuredImage', 'HubSpot needs a featured image to publish. Add one, or turn the featured image off.');
  }
}

function markWrite(ctx) {
  try { if (ctx && typeof ctx.markRemoteWrite === 'function') ctx.markRemoteWrite(); } catch { /* bookkeeping only */ }
}

async function patch(token, path, endpoint, json, ctx) {
  const res = await hsFetch(token, 'PATCH', path, { json, endpoint, ctx });
  return expectOk(res, endpoint, ctx);
}

async function pushLive(token, id, ctx) {
  const res = await hsFetch(token, 'POST', P.pushLive(id), { endpoint: E.pushLive, ctx });
  expectOk(res, E.pushLive, ctx, { noBody: true });
}

function newState(conn, payload) {
  const warnings = [];
  return {
    mediaMap: { ...((payload && payload.mediaMap) || {}) },
    uploadImages: !(conn && conn.settings && conn.settings.uploadImages === false),
    uploadFailed: false,
    linked: 0,
    warnings,
    warn(w) { if (!warnings.includes(w) && warnings.length < MAX_WARNINGS) warnings.push(w); },
  };
}

/**
 * Create (payload.remoteId empty) or update a post. mode 'publish' makes it
 * live; mode 'draft' never changes what is live. Returns the SPEC shape.
 */
/**
 * An error after the uploads carries the media map so far (CORE saves it, so
 * the next try reuses the files) and, once the post exists, its id and edit
 * link, so the next try updates it instead of making a second post.
 */
function withPost(e, conn, id, mediaMap) {
  if (e && e.name === 'PublishError') {
    e.detail = { ...(e.detail && typeof e.detail === 'object' ? e.detail : {}), mediaMap };
    if (id) {
      e.detail.remoteId = String(id);
      const editUrl = editUrlFor(conn, String(id));
      if (editUrl) e.detail.editUrl = editUrl;
    }
  }
  return e;
}

async function upsertPost(conn, payload = {}, ctx = {}) {
  const token = tokenFor(conn, ctx);
  const state = newState(conn, payload);
  let id = payload.remoteId ? String(payload.remoteId) : null;
  try {
    return await sendPost(token, conn, payload, state, ctx, (created) => { id = created; });
  } catch (e) {
    throw withPost(e, conn, id, state.mediaMap);
  }
}

async function sendPost(token, conn, payload, state, ctx, onCreated) {
  const live = payload.mode === 'publish';
  let id = payload.remoteId ? String(payload.remoteId) : null;
  const body = await buildPostBody(token, conn, payload, state, ctx, { isUpdate: !!id });

  if (!id) {
    if (live) checkPublishable(body);
    log(ctx, 'create_post', live ? 'published' : 'draft');
    markWrite(ctx);
    const res = await hsFetch(token, 'POST', P.posts, { json: live ? { ...body, state: 'PUBLISHED' } : body, endpoint: E.createPost, ctx });
    const created = expectOk(res, E.createPost, ctx);
    requireFields(created, ['id'], E.createPost, ctx);
    id = String(created.id);
    onCreated(id);
  } else {
    const current = await getPost(token, id, ctx);
    const wasLive = remoteStatusOf(current) === 'published';
    // The post stays in its blog: a new default blog on the connection would
    // move it and change its public URL.
    const changes = { ...body };
    delete changes.contentGroupId;
    // HubSpot needs an author to publish: a post without one gets the default.
    if (live && !changes.blogAuthorId && !current.blogAuthorId && defaultAuthorOf(conn)) changes.blogAuthorId = defaultAuthorOf(conn);
    // Nor can it publish with the featured image on and no image: only then
    // is it turned off (as goLive does), so an image set in HubSpot stays.
    if (live && !('useFeaturedImage' in changes) && current.useFeaturedImage !== false && !current.featuredImage) {
      changes.useFeaturedImage = false;
    }
    if (live) checkPublishable({ ...current, ...changes });
    markWrite(ctx);
    if (wasLive) {
      // PATCH /posts/{id} would change the live page at once. Stage on the
      // draft, then push it live only when asked to publish.
      log(ctx, 'update_draft', 'live post');
      await patch(token, P.draft(id), E.patchDraft, changes, ctx);
      if (live) {
        await pushLive(token, id, ctx);
      } else {
        state.warn('The post is live in HubSpot. Your changes are saved as a HubSpot draft and are not live yet.');
      }
    } else if (live) {
      log(ctx, 'update_post', 'publish');
      await patch(token, P.post(id), E.patchPost, { ...changes, state: 'PUBLISHED' }, ctx);
    } else {
      log(ctx, 'update_post', 'draft');
      await patch(token, P.post(id), E.patchPost, changes, ctx);
    }
  }

  const post = await getPost(token, id, ctx);
  const result = postResult(conn, post, ctx);
  if (live && result.remoteStatus !== 'published') {
    state.warn('HubSpot did not confirm that the post is live yet. We will check again later.');
  }
  return { ...result, warnings: state.warnings, mediaMap: state.mediaMap };
}

/**
 * Makes an existing remote draft live (scheduled go-live, D8). A post that
 * is live already (published early in HubSpot) is only read back: our
 * content went live with it, and its draft buffer may hold the customer's
 * unfinished edits, which push-live would publish.
 */
async function goLive(conn, remoteId, ctx = {}) {
  const token = tokenFor(conn, ctx);
  const id = String(remoteId);
  const current = await getPost(token, id, ctx);
  const warnings = [];
  let post = current;
  if (remoteStatusOf(current) === 'published') {
    log(ctx, 'go_live', 'already live');
  } else {
    markWrite(ctx);
    const settings = (conn && conn.settings) || {};
    const fix = { state: 'PUBLISHED' };
    const author = settings.defaultAuthorId || settings.authorId;
    if (!current.blogAuthorId && author) fix.blogAuthorId = String(author);
    if (!current.featuredImage && current.useFeaturedImage !== false) fix.useFeaturedImage = false;
    checkPublishable({ ...current, ...fix });
    log(ctx, 'go_live', 'publish draft');
    await patch(token, P.post(id), E.patchPost, fix, ctx);
    post = await getPost(token, id, ctx);
  }
  const result = postResult(conn, post, ctx);
  if (result.remoteStatus !== 'published') warnings.push('HubSpot did not confirm that the post is live yet. We will check again later.');
  return { ...result, warnings };
}

// ─── adapter ──────────────────────────────────────────────────────────────

module.exports = {
  id: PROVIDER,
  name: NAME,
  meta: {
    apiLabel: 'HubSpot CMS Blog Posts API',
    apiVersion: API_VERSION,
    filesApiVersion: FILES_VERSION,
    supportedUntil: '2028-03',
    docsUrl: 'https://developers.hubspot.com/docs/api-reference/latest/cms/blogs/posts/guide',
    changelogUrl: 'https://developers.hubspot.com/changelog',
    changelogFeedUrl: 'https://developers.hubspot.com/changelog/rss.xml',
    statusPageUrl: 'https://status.hubspot.com',
  },
  authMethods: [
    { id: 'oauth', label: 'Connect with HubSpot', kind: 'oauth', available: oauthAvailable, fields: [] },
    {
      id: 'service_key',
      label: 'Service key',
      kind: 'paste',
      available: () => true,
      fields: [{ name: 'token', label: 'Service key', secret: true }],
    },
  ],
  capabilities: {
    categories: false, tags: true, authors: true, featuredImage: true, seo: 'native', bodyImages: 'upload', embeds: true, blogs: true,
  },
  verify,
  healthCheck,
  listDestinations,
  findExisting,
  upsertPost,
  goLive,
  getStatus,
  revoke,
  refreshCredentials,
  oauth: {
    available: oauthAvailable,
    authUrl,
    exchange,
    scopes: OAUTH_SCOPES,
  },
  _internals: {
    API_VERSION, FILES_VERSION, OAUTH_SCOPES, P, E, localFinalize, remoteStatusOf, secondsToUtcMidnight, invalidField, credsOf,
  },
};
