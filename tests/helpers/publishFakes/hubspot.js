/**
 * Fake HubSpot API for the Publish adapter tests, built from the mock server
 * spec in pub/research/provider-hubspot.md section 11.
 *
 *   const fake = await start();
 *   process.env.PUBLISH_HUBSPOT_API_BASE = fake.baseUrl;
 *
 * Real paths (date versions 2026-09, Files 2026-03 and 2026-09), Bearer auth
 * with per-token scopes (403 MISSING_SCOPES), HubSpot error bodies and
 * headers, publish rules (slug, author, meta description, featured image),
 * draft vs live buffers, multipart file uploads and the 2026-09 OAuth token
 * endpoints (form encoded only; secrets in the query string are refused).
 *
 * Fault modes (setMode(mode, { match })): ok, invalid_auth, expired_auth,
 * forbidden, rate_limited (429 + Retry-After), rate_limited_daily (429 DAILY,
 * no Retry-After), server_error (502), unavailable (503 + Retry-After),
 * migrating (477), html_waf (HTML 403 page), contract_changed (renames and
 * drops fields the adapter relies on), deprecation (Deprecation / Sunset /
 * Link headers on every answer), leaky_error (a 400 whose message echoes the
 * caller's token). `match` is an optional RegExp tested against
 * "METHOD /path" so one endpoint can fail while the rest work.
 */
const http = require('node:http');
const crypto = require('node:crypto');

const API_VERSIONS = new Set(['2026-09']);
const FILE_VERSIONS = new Set(['2026-03', '2026-09']);
const LANGS = new Set(['en', 'en-us', 'en-gb', 'de', 'fr', 'es', 'nl', 'th', 'ja', 'pt', 'pt-br', 'it']);

const ALL_SCOPES = [
  'oauth', 'cms.blogs.blog_posts.read', 'cms.blogs.blog_posts.write', 'cms.blogs.blog_posts.publish',
  'cms.blogs.settings.read', 'files.read', 'files.write',
];

// Fake service keys in HubSpot's shape, built at run time so the source never
// holds a string that secret scanners read as a real key (public repo).
const fakeKey = (head) => ['pat', 'na1', head, '2222', '3333', '4444', '555555555555'].join('-');

const TOKENS = Object.freeze({
  serviceKey: fakeKey('11111111'),
  serviceKeyWithOauth: fakeKey('99999999'),
  noBlog: fakeKey('00000000'),
  readOnly: fakeKey('77777777'),
  oauthAccess: 'CKXyz-oauth-access-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaa1',
  expired: 'CKXyz-oauth-expired-token-bbbbbbbbbbbbbbbbbbbbbbbbbbbb2',
});

const CLIENT = Object.freeze({ id: 'fake-client-id-123', secret: 'fake-client-secret-abcdef123456' });
const GOOD_CODE = 'na1-good-auth-code';
const REFRESH = 'na1-aaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const uuid = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();

function seed() {
  const portal = {
    portalId: 1234567,
    uiDomain: 'app.hubspot.com',
    blogs: [{
      id: '184993428123', name: 'Company Blog', publicTitle: 'Our Blog', description: '', slug: 'blog',
      absoluteUrl: 'https://www.example.com/blog', language: 'en', allowComments: true, htmlTitle: '', listingPageId: '1',
      translatedFromId: null, publicAccessRules: [], publicAccessRulesEnabled: false,
      created: '2024-01-15T10:30:00Z', updated: '2024-06-20T14:45:00Z', deletedAt: null,
    }],
    authors: [{
      id: '4183274253', fullName: 'Jane Doe', displayName: 'Jane Doe', name: 'Jane Doe', slug: 'jane-doe', email: 'jane@example.com',
      bio: '', avatar: '', website: '', twitter: '', linkedin: '', facebook: '', language: null, translatedFromId: null,
      created: '2024-01-15T10:30:00Z', updated: '2024-01-15T10:30:00Z', deletedAt: null,
    }],
    tags: [{ id: '12345678901', name: 'Marketing', language: 'en', translatedFromId: null, created: nowIso(), updated: nowIso(), deletedAt: null }],
    posts: new Map(),
    files: [],
  };
  const empty = { portalId: 7654321, uiDomain: 'app-eu1.hubspot.com', blogs: [], authors: [], tags: [], posts: new Map(), files: [] };
  const tokens = new Map([
    [TOKENS.serviceKey, { portalId: 1234567, kind: 'service_key', scopes: ALL_SCOPES.filter((s) => s !== 'oauth'), revoked: false }],
    [TOKENS.serviceKeyWithOauth, { portalId: 1234567, kind: 'service_key', scopes: ALL_SCOPES, revoked: false }],
    [TOKENS.noBlog, { portalId: 7654321, kind: 'service_key', scopes: ALL_SCOPES, revoked: false }],
    [TOKENS.readOnly, { portalId: 1234567, kind: 'service_key', scopes: ['cms.blogs.blog_posts.read', 'cms.blogs.settings.read'], revoked: false }],
    [TOKENS.oauthAccess, { portalId: 1234567, kind: 'oauth', scopes: ALL_SCOPES, revoked: false, expiresAt: Date.now() + 1800e3 }],
    [TOKENS.expired, { portalId: 1234567, kind: 'oauth', scopes: ALL_SCOPES, revoked: false, expiresAt: Date.now() - 60e3 }],
  ]);
  return {
    portals: new Map([[1234567, portal], [7654321, empty]]),
    tokens,
    refreshTokens: new Map([[REFRESH, { portalId: 1234567, revoked: false }]]),
    codes: new Map([[GOOD_CODE, { portalId: 1234567, redirectUri: null, used: false }]]),
    rotateRefresh: false,
    nextId: 190000000001,
    nextFileId: 122692044001,
    nextTagId: 22345678901,
    rateLimit: 110,
    rateWindow: new Map(),
    mode: 'ok',
    modeMatch: null,
  };
}

// ─── response helpers ─────────────────────────────────────────────────────

function send(res, status, body, headers = {}) {
  const extra = { 'x-hubspot-correlation-id': uuid(), ...headers };
  for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  if (body === undefined || status === 204) {
    res.statusCode = status;
    res.end();
    return;
  }
  if (typeof body === 'string') {
    if (!res.getHeader('content-type')) res.setHeader('content-type', 'text/plain');
    res.statusCode = status;
    res.end(body);
    return;
  }
  res.setHeader('content-type', 'application/json;charset=utf-8');
  res.statusCode = status;
  res.end(JSON.stringify(body));
}

const hsError = (category, message, extra = {}) => ({ status: 'error', message, correlationId: uuid(), category, ...extra });

function unauthorized(res) {
  send(res, 401, hsError('INVALID_AUTHENTICATION',
    'Authentication credentials not found. This API supports OAuth 2.0 authentication and you can find more details at https://developers.hubspot.com/docs/methods/auth/oauth-overview'),
  { 'x-hubspot-auth-failure': '401 Unauthorized' });
}

function missingScope(res, scopes) {
  send(res, 403, hsError('MISSING_SCOPES', "This app hasn't been granted all required scopes to make this call.", {
    errors: [{ message: 'One or more of the following scopes are required.', context: { requiredGranularScopes: scopes } }],
  }));
}

function validation(res, message, field) {
  send(res, 400, hsError('VALIDATION_ERROR', message, { errors: [{ message, ...(field ? { in: field } : {}) }] }));
}

function notFound(res) {
  send(res, 404, hsError('OBJECT_NOT_FOUND', 'resource not found'));
}

// ─── request parsing ──────────────────────────────────────────────────────

function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!m) return null;
  const boundary = Buffer.from(`--${m[1] || m[2]}`);
  const parts = {};
  let pos = buf.indexOf(boundary);
  while (pos !== -1) {
    const start = pos + boundary.length;
    if (buf.slice(start, start + 2).toString() === '--') break;
    const next = buf.indexOf(boundary, start);
    if (next === -1) break;
    const chunk = buf.slice(start + 2, next - 2); // strip leading CRLF and trailing CRLF
    const sep = chunk.indexOf('\r\n\r\n');
    const head = chunk.slice(0, sep).toString('utf8');
    const data = chunk.slice(sep + 4);
    const name = /name="([^"]*)"/i.exec(head);
    const filename = /filename="([^"]*)"/i.exec(head);
    const type = /content-type:\s*([^\r\n]+)/i.exec(head);
    if (name) {
      parts[name[1]] = filename
        ? { filename: filename[1], contentType: type ? type[1].trim() : '', data }
        : data.toString('utf8');
    }
    pos = next;
  }
  return parts;
}

function parseBody(req, raw) {
  const type = String(req.headers['content-type'] || '');
  if (!raw.length) return { kind: 'none', value: null };
  if (/application\/json/i.test(type)) {
    try { return { kind: 'json', value: JSON.parse(raw.toString('utf8')) }; } catch { return { kind: 'bad_json', value: null }; }
  }
  if (/application\/x-www-form-urlencoded/i.test(type)) {
    return { kind: 'form', value: Object.fromEntries(new URLSearchParams(raw.toString('utf8'))) };
  }
  if (/multipart\/form-data/i.test(type)) return { kind: 'multipart', value: parseMultipart(raw, type) };
  return { kind: 'raw', value: raw.toString('utf8') };
}

// ─── domain helpers ───────────────────────────────────────────────────────

function postView(portal, p, which = 'live') {
  const data = which === 'draft' ? p.draft : p.live;
  const blog = portal.blogs.find((b) => b.id === data.contentGroupId);
  const state = p.published ? 'PUBLISHED' : (p.scheduledAt ? 'SCHEDULED' : 'DRAFT');
  return {
    id: p.id,
    slug: data.slug,
    contentGroupId: data.contentGroupId,
    campaign: '',
    categoryId: 3,
    state,
    name: data.name,
    authorName: 'Jane Admin',
    createdById: '12345678',
    updatedById: '12345678',
    domain: '',
    language: data.language || (blog && blog.language) || 'en',
    translatedFromId: '',
    translations: {},
    blogAuthorId: data.blogAuthorId || '',
    tagIds: data.tagIds || [],
    htmlTitle: data.htmlTitle || '',
    useFeaturedImage: data.useFeaturedImage !== false,
    featuredImage: data.featuredImage || '',
    featuredImageAltText: data.featuredImageAltText || '',
    metaDescription: data.metaDescription || '',
    postBody: data.postBody || '',
    postSummary: data.postSummary || '',
    rssBody: '',
    rssSummary: '',
    currentlyPublished: p.published,
    archivedInDashboard: false,
    created: p.created,
    updated: p.updated,
    createdAt: p.created,
    updatedAt: p.updated,
    publishDate: p.publishDate,
    currentState: state,
    url: blog && blog.absoluteUrl ? `${blog.absoluteUrl}/${data.slug}` : '',
    widgets: {},
    widgetContainers: {},
  };
}

/** Returns [message, field] when `data` breaks a publish rule, else null. */
function publishProblem(data) {
  if (!data.slug || data.slugTemporary) return ['You will need to set a specific slug before the post can be published.', 'slug'];
  if (!data.blogAuthorId) return ['A blog author is required to publish.', 'blogAuthorId'];
  if (!data.metaDescription) return ['A meta description is required to publish.', 'metaDescription'];
  if (data.useFeaturedImage !== false && !data.featuredImage) return ['A featured image is required unless useFeaturedImage is false.', 'featuredImage'];
  return null;
}

const POST_FIELDS = [
  'name', 'contentGroupId', 'slug', 'blogAuthorId', 'htmlTitle', 'metaDescription', 'postBody', 'postSummary',
  'useFeaturedImage', 'featuredImage', 'featuredImageAltText', 'tagIds', 'language', 'publishDate', 'linkRelCanonicalUrl',
];

/** Validates and copies the writable top-level fields. Returns [fields, error]. */
function postFields(portal, body, { creating }) {
  const out = {};
  for (const k of POST_FIELDS) if (Object.prototype.hasOwnProperty.call(body, k)) out[k] = body[k];
  if (creating) {
    if (!out.name) return [null, ['name is required', 'name']];
    if (!out.contentGroupId) return [null, ['contentGroupId is required', 'contentGroupId']];
  }
  if (out.contentGroupId != null && !portal.blogs.some((b) => b.id === String(out.contentGroupId))) {
    return [null, [`Blog ${out.contentGroupId} does not exist`, 'contentGroupId']];
  }
  if (out.language != null && !LANGS.has(out.language)) return [null, [`Unknown language ${out.language}`, 'language']];
  if (out.tagIds != null) {
    if (!Array.isArray(out.tagIds) || out.tagIds.some((t) => typeof t !== 'number')) return [null, ['tagIds must be int64 numbers', 'tagIds']];
    if (out.tagIds.some((t) => !portal.tags.some((x) => x.id === String(t)))) return [null, ['Unknown tag id', 'tagIds']];
  }
  if (out.blogAuthorId && !portal.authors.some((a) => a.id === String(out.blogAuthorId))) {
    return [null, ['Unknown blog author', 'blogAuthorId']];
  }
  return [out, null];
}

function slugTaken(portal, blogId, slug, exceptId) {
  for (const p of portal.posts.values()) {
    if (p.deleted || p.id === exceptId) continue;
    if (p.draft.contentGroupId === blogId && p.draft.slug === slug) return true;
  }
  return false;
}

// Scope table from research section 2.1: any listed scope is enough.
function scopesFor(method, path) {
  if (/^\/cms\/blog-settings\//.test(path)) return ['cms.blogs.settings.read'];
  if (/^\/cms\/blogs\/[^/]+\/posts\/[^/]+\/draft\/push-live$/.test(path)) return ['cms.blogs.blog_posts.publish'];
  if (/^\/cms\/blogs\/[^/]+\/posts\/schedule$/.test(path)) return ['cms.blogs.blog_posts.publish'];
  if (/^\/cms\/blogs\/[^/]+\/posts/.test(path)) {
    if (method === 'GET') return ['cms.blogs.blog_posts.read'];
    if (method === 'DELETE') return ['cms.blogs.blog_posts.publish'];
    return ['cms.blogs.blog_posts.write', 'cms.blogs.blog_posts.publish'];
  }
  if (/^\/cms\/blogs\/[^/]+\/authors/.test(path)) return method === 'GET' ? ['cms.blogs.blog_posts.read', 'cms.blogs.authors.read'] : ['cms.blogs.authors.write'];
  if (/^\/cms\/blogs\/[^/]+\/tags/.test(path)) return method === 'GET' ? ['cms.blogs.blog_posts.read', 'cms.blogs.tags.read'] : ['cms.blogs.tags.write'];
  if (/^\/files\//.test(path)) return method === 'GET' ? ['files.read', 'files'] : ['files.write', 'files'];
  if (/^\/account-info\/|^\/appinstalls\//.test(path)) return ['oauth'];
  return [];
}

// ─── server ───────────────────────────────────────────────────────────────

async function start() {
  const state = seed();
  const requests = [];

  function setMode(mode, { match } = {}) {
    state.mode = mode || 'ok';
    state.modeMatch = match || null;
  }

  function deprecationHeaders() {
    return {
      deprecation: '@1798761600',
      sunset: 'Wed, 01 Mar 2028 00:00:00 GMT',
      link: '<https://developers.hubspot.com/changelog/sweeping-changes-to-2027.03-api-endpoints>; rel="deprecation"',
    };
  }

  function rateHeaders(token) {
    const w = state.rateWindow.get(token) || { at: Date.now(), n: 0 };
    return {
      'x-hubspot-ratelimit-max': String(state.rateLimit),
      'x-hubspot-ratelimit-remaining': String(Math.max(0, state.rateLimit - w.n)),
      'x-hubspot-ratelimit-interval-milliseconds': '10000',
    };
  }

  function overRate(token) {
    const now = Date.now();
    let w = state.rateWindow.get(token);
    if (!w || now - w.at >= 10000) { w = { at: now, n: 0 }; state.rateWindow.set(token, w); }
    w.n += 1;
    return w.n > state.rateLimit;
  }

  /** Applies a fault mode. Returns true when the request was answered. */
  function fault(req, res, path, ctxHeaders, token) {
    const mode = state.mode;
    if (mode === 'ok' || mode === 'deprecation' || mode === 'contract_changed') return false;
    if (state.modeMatch && !state.modeMatch.test(`${req.method} ${path}`)) return false;
    switch (mode) {
      case 'invalid_auth': unauthorized(res); return true;
      case 'expired_auth':
        send(res, 401, hsError('EXPIRED_AUTHENTICATION', 'The OAuth token used to make this call expired 1 minute(s) ago.'));
        return true;
      case 'forbidden': missingScope(res, ['cms.blogs.blog_posts.publish']); return true;
      case 'rate_limited':
        send(res, 429, { status: 'error', message: 'You have reached your ten_secondly_rolling limit.', errorType: 'RATE_LIMIT',
          correlationId: uuid(), policyName: 'TEN_SECONDLY_ROLLING' }, { 'retry-after': '7', ...ctxHeaders });
        return true;
      case 'rate_limited_daily':
        send(res, 429, { status: 'error', message: 'You have reached your daily limit.', errorType: 'RATE_LIMIT',
          correlationId: uuid(), policyName: 'DAILY', requestId: uuid() }, ctxHeaders);
        return true;
      case 'server_error': send(res, 502, '<html><body>502 Bad Gateway</body></html>', { 'content-type': 'text/html' }); return true;
      case 'unavailable': send(res, 503, hsError('SERVICE_UNAVAILABLE', 'Service unavailable'), { 'retry-after': '20' }); return true;
      case 'migrating': send(res, 477, hsError('MIGRATION_IN_PROGRESS', 'Portal is migrating'), { 'retry-after': '30' }); return true;
      case 'html_waf':
        send(res, 403, '<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>Sorry, you have been blocked</body></html>',
          { 'content-type': 'text/html; charset=UTF-8', 'cf-ray': '8a1b2c3d4e5f' });
        return true;
      case 'leaky_error':
        validation(res, `Request with token ${token} for portal failed: Bearer ${token} is not allowed here`, null);
        return true;
      default: return false;
    }
  }

  /** contract_changed: rename and drop the fields adapters read. */
  function drift(body) {
    if (state.mode !== 'contract_changed' || !body || typeof body !== 'object') return body;
    const out = { ...body };
    if (Array.isArray(out.results)) { out.items = out.results; delete out.results; }
    if ('id' in out && 'slug' in out && 'contentGroupId' in out) { out.objectId = out.id; delete out.id; delete out.url; }
    if ('portalId' in out) { out.hubId = out.portalId; delete out.portalId; }
    if ('defaultHostingUrl' in out) { delete out.url; delete out.defaultHostingUrl; }
    return out;
  }

  // ── OAuth (no Bearer; form body only) ──
  function oauthRoute(req, res, path, query, parsed) {
    const leaked = ['client_secret', 'code', 'refresh_token', 'token'].some((k) => query.has(k));
    if (leaked) { send(res, 400, { status: 'BAD_REQUEST', message: 'Sensitive parameters must be sent in the request body', error: 'invalid_request' }); return; }
    if (parsed.kind !== 'form') { send(res, 400, { status: 'BAD_REQUEST', message: 'Content-Type must be application/x-www-form-urlencoded', error: 'invalid_request' }); return; }
    const f = parsed.value;
    if (f.client_id !== CLIENT.id || f.client_secret !== CLIENT.secret) {
      send(res, 400, { status: 'BAD_CLIENT_ID', message: 'missing or invalid client id', error: 'invalid_client', error_description: 'missing or invalid client id' });
      return;
    }
    const m = /^\/oauth\/([^/]+)\/token(\/revoke|\/introspect)?$/.exec(path);
    if (!m || !API_VERSIONS.has(m[1])) { notFound(res); return; }
    if (m[2] === '/revoke') {
      const rt = state.refreshTokens.get(f.token);
      if (rt) rt.revoked = true;
      send(res, 200, '');
      return;
    }
    if (m[2] === '/introspect') {
      const rt = state.refreshTokens.get(f.token);
      send(res, 200, rt && !rt.revoked ? { active: true, hub_id: rt.portalId, scopes: ALL_SCOPES, token_use: 'refresh_token', token_type: 'Bearer' } : { active: false });
      return;
    }
    let portalId;
    if (f.grant_type === 'authorization_code') {
      const c = state.codes.get(f.code);
      if (!c || c.used || !f.redirect_uri) {
        send(res, 400, { status: 'BAD_AUTH_CODE', message: 'missing or unknown auth code', error: 'invalid_grant', error_description: 'missing or unknown auth code' });
        return;
      }
      c.used = true;
      portalId = c.portalId;
    } else if (f.grant_type === 'refresh_token') {
      const rt = state.refreshTokens.get(f.refresh_token);
      if (!rt || rt.revoked) {
        send(res, 400, { error: 'invalid_grant', error_description: 'refresh token is invalid, expired or revoked', status: 'BAD_REFRESH_TOKEN',
          message: 'refresh token is invalid, expired or revoked' });
        return;
      }
      portalId = rt.portalId;
    } else {
      send(res, 400, { error: 'unsupported_grant_type', status: 'BAD_GRANT_TYPE', message: 'unsupported grant type' });
      return;
    }
    const access = `CKX-${crypto.randomBytes(24).toString('hex')}`;
    state.tokens.set(access, { portalId, kind: 'oauth', scopes: ALL_SCOPES, revoked: false, expiresAt: Date.now() + 1800e3 });
    let refresh = f.refresh_token || REFRESH;
    if (f.grant_type === 'authorization_code' || state.rotateRefresh) {
      refresh = f.grant_type === 'refresh_token' ? `na1-${uuid()}` : refresh;
      state.refreshTokens.set(refresh, { portalId, revoked: false });
    }
    send(res, 200, { token_type: 'bearer', refresh_token: refresh, access_token: access, hub_id: portalId, scopes: ALL_SCOPES, expires_in: 1800 });
  }

  // ── authenticated API ──
  function apiRoute(req, res, path, query, parsed, rec) {
    const auth = String(req.headers.authorization || '');
    const m = /^Bearer\s+(\S+)$/.exec(auth);
    const token = m ? m[1] : null;
    const t = token ? state.tokens.get(token) : null;
    const rh = token ? rateHeaders(token) : {};
    const extra = state.mode === 'deprecation' ? { ...rh, ...deprecationHeaders() } : rh;
    if (fault(req, res, path, extra, token)) return;
    if (!t || t.revoked) { unauthorized(res); return; }
    if (t.expiresAt && t.expiresAt < Date.now()) {
      send(res, 401, hsError('EXPIRED_AUTHENTICATION', 'The OAuth token used to make this call expired 1 minute(s) ago.'));
      return;
    }
    if (overRate(token)) {
      send(res, 429, { status: 'error', message: 'You have reached your ten_secondly_rolling limit.', errorType: 'RATE_LIMIT',
        correlationId: uuid(), policyName: 'TEN_SECONDLY_ROLLING' }, extra);
      return;
    }
    const need = scopesFor(req.method, path);
    if (need.length && !need.some((s) => t.scopes.includes(s))) { missingScope(res, need); return; }
    rec.portalId = t.portalId;
    const portal = state.portals.get(t.portalId);
    const ok = (status, body, headers = {}) => send(res, status, drift(body), { ...extra, ...headers });

    let r;
    // account info + uninstall
    if ((r = /^\/account-info\/([^/]+)\/details$/.exec(path)) && req.method === 'GET') {
      if (!API_VERSIONS.has(r[1])) return notFound(res);
      return ok(200, { portalId: portal.portalId, accountType: 'STANDARD', timeZone: 'US/Eastern', companyCurrency: 'USD', additionalCurrencies: [],
        utcOffset: '-05:00', utcOffsetMilliseconds: -18000000, uiDomain: portal.uiDomain, dataHostingLocation: 'na1' });
    }
    if ((r = /^\/appinstalls\/([^/]+)\/external-install$/.exec(path)) && req.method === 'DELETE') {
      for (const tok of state.tokens.values()) if (tok.portalId === portal.portalId && tok.kind === 'oauth') tok.revoked = true;
      for (const rt of state.refreshTokens.values()) if (rt.portalId === portal.portalId) rt.revoked = true;
      return ok(204);
    }
    // blog settings
    if ((r = /^\/cms\/blog-settings\/([^/]+)\/settings(?:\/([^/]+))?$/.exec(path)) && req.method === 'GET') {
      if (!API_VERSIONS.has(r[1])) return notFound(res);
      if (r[2]) {
        const blog = portal.blogs.find((b) => b.id === r[2]);
        return blog ? ok(200, blog) : notFound(res);
      }
      return ok(200, { total: portal.blogs.length, results: portal.blogs });
    }
    // files
    if ((r = /^\/files\/([^/]+)\/files$/.exec(path)) && req.method === 'POST') {
      if (!FILE_VERSIONS.has(r[1])) return notFound(res);
      return uploadFile(portal, parsed, ok, res);
    }
    if ((r = /^\/cms\/blogs\/([^/]+)\/(.*)$/.exec(path))) {
      if (!API_VERSIONS.has(r[1])) return notFound(res);
      return blogsRoute(req, res, r[2], query, parsed, portal, ok);
    }
    return notFound(res);
  }

  function listEnvelope(items, query, ok) {
    const limit = Math.min(Number(query.get('limit')) || 100, 100);
    const after = Number(query.get('after') ? Buffer.from(query.get('after'), 'base64').toString() : 0) || 0;
    const page = items.slice(after, after + limit);
    const body = { total: items.length, results: page };
    if (after + limit < items.length) {
      const next = Buffer.from(String(after + limit)).toString('base64');
      body.paging = { next: { after: next, link: `?after=${next}` } };
    }
    return ok(200, body);
  }

  function uploadFile(portal, parsed, ok, res) {
    if (parsed.kind !== 'multipart' || !parsed.value) return validation(res, 'Expected multipart/form-data', 'file');
    const parts = parsed.value;
    if (!parts.file || typeof parts.file !== 'object') return validation(res, 'file is required', 'file');
    let options;
    try { options = JSON.parse(parts.options || ''); } catch { return validation(res, 'options must be a JSON string', 'options'); }
    if (!options || !options.access) return validation(res, 'options.access is required', 'options');
    if (Boolean(parts.folderId) === Boolean(parts.folderPath)) return validation(res, 'Exactly one of folderId or folderPath is required', 'folderPath');
    const ext = (/\.([a-z0-9]+)$/i.exec(parts.file.filename || '') || [])[1] || 'bin';
    const name = parts.fileName || String(parts.file.filename || 'file').replace(/\.[^.]+$/, '');
    const folder = String(parts.folderPath || '/').replace(/\/+$/, '');
    const url = `https://${portal.portalId}.fs1.hubspotusercontent-na1.net/hubfs/${portal.portalId}${folder}/${name}.${ext}`;
    const file = {
      id: String(state.nextFileId++), name, path: `${folder}/${name}.${ext}`, size: parts.file.data.length, width: 1200, height: 630,
      extension: ext, type: 'IMG', encoding: ext, access: options.access, url, defaultHostingUrl: url, isUsableInContent: true,
      archived: false, parentFolderId: '122692510820', createdAt: nowIso(), updatedAt: nowIso(),
      mime: parts.file.contentType, bytes: parts.file.data,
    };
    portal.files.push(file);
    const { mime, bytes, ...view } = file; // eslint-disable-line no-unused-vars
    return ok(201, view);
  }

  function blogsRoute(req, res, rest, query, parsed, portal, ok) {
    const json = parsed.kind === 'json' ? parsed.value : null;
    if (['POST', 'PATCH'].includes(req.method) && parsed.kind !== 'json' && parsed.kind !== 'none') {
      return validation(res, 'Request body must be JSON', null);
    }
    // authors
    if (rest === 'authors' && req.method === 'GET') return listEnvelope(portal.authors, query, ok);
    // tags
    if (rest === 'tags' && req.method === 'GET') {
      const eq = query.get('name__eq');
      return listEnvelope(eq ? portal.tags.filter((t) => t.name === eq) : portal.tags, query, ok);
    }
    if (rest === 'tags' && req.method === 'POST') {
      if (!json || !json.name) return validation(res, 'name is required', 'name');
      const tag = { id: String(state.nextTagId++), name: json.name, language: json.language || null, translatedFromId: null,
        created: nowIso(), updated: nowIso(), deletedAt: null };
      portal.tags.push(tag);
      return ok(201, tag, { location: `https://api.hubapi.com/cms/blogs/2026-09/tags/${tag.id}` });
    }
    // posts collection
    if (rest === 'posts' && req.method === 'GET') {
      let list = [...portal.posts.values()].filter((p) => !p.deleted);
      if (query.get('contentGroupId__eq')) list = list.filter((p) => p.live.contentGroupId === query.get('contentGroupId__eq'));
      if (query.get('slug__eq')) list = list.filter((p) => p.live.slug === query.get('slug__eq'));
      return listEnvelope(list.map((p) => postView(portal, p)), query, ok);
    }
    if (rest === 'posts' && req.method === 'POST') {
      if (!json) return validation(res, 'Request body is required', null);
      const [fields, problem] = postFields(portal, json, { creating: true });
      if (problem) return validation(res, problem[0], problem[1]);
      if (!fields.slug) { fields.slug = String(fields.name).toLowerCase().replace(/[^a-z0-9]+/g, '-'); fields.slugTemporary = true; }
      if (slugTaken(portal, fields.contentGroupId, fields.slug, null)) return validation(res, 'This slug is already in use', 'slug');
      const publishing = json.state === 'PUBLISHED';
      if (publishing) {
        const p = publishProblem(fields);
        if (p) return validation(res, p[0], p[1]);
      }
      const at = nowIso();
      const post = {
        id: String(state.nextId++), live: { ...fields }, draft: { ...fields }, published: publishing, scheduledAt: null,
        created: at, updated: at, publishDate: fields.publishDate || at, deleted: false,
      };
      portal.posts.set(post.id, post);
      return ok(201, postView(portal, post), { location: `https://api.hubapi.com/cms/blogs/2026-09/posts/${post.id}` });
    }
    let r;
    if ((r = /^posts\/([^/]+)(\/draft(?:\/push-live|\/reset)?)?$/.exec(rest))) {
      const post = portal.posts.get(r[1]);
      if (!post || post.deleted) return notFound(res);
      const sub = r[2] || '';
      if (!sub && req.method === 'GET') return ok(200, postView(portal, post));
      if (sub === '/draft' && req.method === 'GET') return ok(200, postView(portal, post, 'draft'));
      if (!sub && req.method === 'DELETE') { post.deleted = true; return ok(204); }
      if ((!sub || sub === '/draft') && req.method === 'PATCH') {
        if (!json) return validation(res, 'Request body is required', null);
        const [fields, problem] = postFields(portal, json, { creating: false });
        if (problem) return validation(res, problem[0], problem[1]);
        if (fields.slug) fields.slugTemporary = false;
        const merged = { ...post.draft, ...fields };
        if (fields.slug && slugTaken(portal, merged.contentGroupId, fields.slug, post.id)) return validation(res, 'This slug is already in use', 'slug');
        if (!sub && json.state === 'PUBLISHED') {
          const p = publishProblem(merged);
          if (p) return validation(res, p[0], p[1]);
        }
        post.draft = merged;
        if (!sub) {
          post.live = { ...post.live, ...fields };
          if (json.state === 'PUBLISHED') { post.published = true; post.scheduledAt = null; post.publishDate = nowIso(); }
          if (json.state === 'DRAFT') post.published = false;
        }
        post.updated = nowIso();
        return ok(200, postView(portal, post, sub ? 'draft' : 'live'));
      }
      if (sub === '/draft/push-live' && req.method === 'POST') {
        const p = publishProblem(post.draft);
        if (p) return validation(res, p[0], p[1]);
        post.live = { ...post.draft };
        post.published = true;
        post.updated = nowIso();
        return ok(204);
      }
      if (sub === '/draft/reset' && req.method === 'POST') { post.draft = { ...post.live }; return ok(204); }
    }
    return notFound(res);
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const u = new URL(req.url, 'http://fake.hubspot.local');
      const parsed = parseBody(req, raw);
      const rec = {
        method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: { ...req.headers },
        bodyKind: parsed.kind, body: parsed.value,
      };
      requests.push(rec);
      try {
        if (u.pathname.startsWith('/oauth/')) {
          if (req.method !== 'POST') return notFound(res);
          return oauthRoute(req, res, u.pathname, u.searchParams, parsed);
        }
        return apiRoute(req, res, u.pathname, u.searchParams, parsed, rec);
      } catch (e) {
        send(res, 500, hsError('INTERNAL_ERROR', `fake crashed: ${e && e.message}`));
        return undefined;
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    state,
    requests,
    setMode,
    tokens: TOKENS,
    client: CLIENT,
    goodCode: GOOD_CODE,
    refreshToken: REFRESH,
    portal: (id = 1234567) => state.portals.get(id),
    /** Adds an auth code for the OAuth exchange tests. */
    addCode(code, portalId = 1234567) { state.codes.set(code, { portalId, used: false }); },
    reset() {
      const fresh = seed();
      for (const k of Object.keys(fresh)) state[k] = fresh[k];
      requests.length = 0;
    },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

module.exports = { start, TOKENS, CLIENT, ALL_SCOPES };
