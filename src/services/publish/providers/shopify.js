/**
 * Shopify adapter: Online Store blog articles through the GraphQL Admin API
 * (pub/SPEC.md D6-D13, D18-D21, section 4; research
 * pub/research/provider-shopify.md).
 *
 * Shape of the integration:
 *   - One endpoint: POST https://{shop}/admin/api/2026-10/graphql.json with
 *     X-Shopify-Access-Token. PUBLISH_SHOPIFY_API_BASE overrides the origin
 *     part `https://{shop}` (a template that keeps the {shop} placeholder,
 *     for example http://127.0.0.1:4010/shops/{shop}).
 *   - Most failures come back as HTTP 200 with top-level `errors` (THROTTLED,
 *     ACCESS_DENIED, ...) or mutation `userErrors`. Both are checked on every
 *     call; a mutation only succeeded when neither is present.
 *   - No API field holds the public URL: it is computed from
 *     shop.primaryDomain.url + /blogs/{blog handle}/{article handle}, read
 *     back right after each write so a renamed handle or domain is seen.
 *   - Auth: client_credentials (the merchant's own Dev Dashboard app; we
 *     mint 24 h tokens and mint again on refresh), access_token (legacy
 *     shpat_ token), and oauth (public app, expiring offline tokens with
 *     refresh) when SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET are set.
 *   - Images (D12): the featured image goes by URL (Shopify downloads it).
 *     Body images are imported into Shopify Files when the app has
 *     write_files, else they link to the public SupaRank URL with a warning.
 *   - SEO (D13): metafields global.title_tag and global.description_tag.
 *
 * Nothing here logs or returns a secret. Error messages are written here or
 * by errors.js; provider text only reaches them through scrubSecrets.
 */

const crypto = require('crypto');
const { PublishError, CODES, scrubSecrets, isPublishError } = require('../errors');
const httpc = require('../http');
const signals = require('../signals');
const credentials = require('../credentials');

const PROVIDER = 'shopify';
const API_VERSION = '2026-10';
const GRAPHQL_PATH = `/admin/api/${API_VERSION}/graphql.json`;
const TOKEN_PATH = '/admin/oauth/access_token';
const DEFAULT_ORIGIN = 'https://{shop}';
const MYSHOPIFY = '.myshopify.com';
const WRITE_SCOPES = ['write_content', 'write_online_store_pages'];
const FILES_SCOPE = 'write_files';
const OAUTH_SCOPES = 'write_content,write_files';
const MAX_ALT = 512;
const MAX_TAGS = 250;
const BODY_WARN_BYTES = 60 * 1024;
const BLOG_PAGES = 5;
const FILE_POLLS = 5;
const FILE_POLL_MS = 1000;
const TOKEN_EARLY_MS = 60 * 1000;
const OAUTH_MAX_AGE_S = 24 * 60 * 60;
// MediaImage takes PNG, GIF, JPEG, WEBP, HEIC. Others stay links.
const IMPORTABLE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/heic']);

const defaultDeps = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
};
let deps = { ...defaultDeps };

function __setTestDeps(overrides = {}) { deps = { ...deps, ...overrides }; }
function __resetTestDeps() { deps = { ...defaultDeps }; }

// ─── small helpers ────────────────────────────────────────────────────────

function fail(code, message, opts = {}) {
  return new PublishError(code, message, { provider: PROVIDER, ...opts });
}

function log(ctx, step, note) {
  try {
    if (ctx && typeof ctx.log === 'function') ctx.log(step, note);
  } catch { /* logging never breaks a publish */ }
}

function nowMs(ctx) {
  try {
    if (ctx && typeof ctx.now === 'function') {
      const v = ctx.now();
      const ms = v instanceof Date ? v.getTime() : Number(v);
      if (Number.isFinite(ms)) return ms;
    }
  } catch { /* fall back to the clock */ }
  return deps.now();
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function oneLine(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

/** Shopify handles are [a-z0-9-]; we always send one so a retry can find the post. */
function slugify(s) {
  return String(s || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 255);
}

function sha256(v) {
  return crypto.createHash('sha256').update(v).digest('hex');
}

// A letter or digit outside ASCII (Thai, Japanese, Cyrillic...).
const NON_ASCII_WORD_CHAR = /(?=[^\x00-\x7f])[\p{L}\p{N}]/u; // eslint-disable-line no-control-regex

/**
 * The article handle for a slug: sent on create, looked for on a retry.
 * Letters of other scripts do not fit [a-z0-9-], so a slug that had some
 * gets a short hash of the whole slug. Two slugs that differ only there stay
 * apart, a slug with no Latin letter still gets a handle, and every try of
 * one send computes the same handle, so a retry can find the article.
 */
function handleFor(slug) {
  const raw = String(slug || '').normalize('NFC').trim().toLowerCase();
  const ascii = slugify(raw);
  if (!NON_ASCII_WORD_CHAR.test(raw.normalize('NFKD').replace(/[̀-ͯ]/g, ''))) return ascii;
  const tag = sha256(raw).slice(0, 8);
  return ascii ? `${ascii.slice(0, 240).replace(/-+$/, '')}-${tag}` : `post-${tag}`;
}

function plural(n, one, many) {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

function numericId(gid) {
  const m = /\/(\d+)$/.exec(String(gid || ''));
  return m ? m[1] : null;
}

function hasScope(scopes, wanted) {
  const list = Array.isArray(scopes) ? scopes : [];
  return (Array.isArray(wanted) ? wanted : [wanted]).some((w) => list.includes(w));
}

// ─── shop domains ─────────────────────────────────────────────────────────

const SHOP_LABEL = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SHOP_HOST = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

function invalidShop() {
  return fail(CODES.INVALID_SITE_URL, 'Use the myshopify.com address of the store, like mystore.myshopify.com.', {
    detail: { reason: 'shop_domain' },
  });
}

/**
 * 'mystore', 'MyStore.myshopify.com', 'https://mystore.myshopify.com/admin',
 * 'admin.shopify.com/store/mystore' -> 'mystore.myshopify.com'.
 * A custom domain cannot be mapped to a store, so it is refused.
 */
function normalizeShopDomain(input) {
  const s = String(input == null ? '' : input).trim().toLowerCase();
  if (!s || s.length > 255) throw invalidShop();
  let host = s;
  if (s.includes('/') || s.includes(':')) {
    let u;
    try {
      u = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(s) ? s : `https://${s}`);
    } catch {
      throw invalidShop();
    }
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.port) throw invalidShop();
    host = u.hostname;
    if (host === 'admin.shopify.com') {
      const m = /^\/store\/([a-z0-9][a-z0-9-]*)(?:\/|$)/.exec(u.pathname);
      if (!m || !SHOP_LABEL.test(m[1])) throw invalidShop();
      return `${m[1]}${MYSHOPIFY}`;
    }
  }
  host = host.replace(/\.$/, '');
  if (host.endsWith(MYSHOPIFY)) {
    const label = host.slice(0, -MYSHOPIFY.length);
    if (SHOP_LABEL.test(label)) return host;
    throw invalidShop();
  }
  if (SHOP_LABEL.test(host)) return `${host}${MYSHOPIFY}`;
  throw invalidShop();
}

/** The origin for a shop: https://{shop}, or the PUBLISH_SHOPIFY_API_BASE template. */
function shopOrigin(shop) {
  const template = httpc.apiBase(PROVIDER, DEFAULT_ORIGIN) || DEFAULT_ORIGIN;
  return template.replace(/\{shop\}/g, shop);
}

function adminArticleUrl(shop, articleGid) {
  const id = numericId(articleGid);
  return id ? `https://${shop}/admin/articles/${id}` : null;
}

// ─── credentials ──────────────────────────────────────────────────────────

/**
 * The opened credentials of a connection. CORE may hand us the decrypted
 * object or the sealed string, so both are accepted.
 */
function readCreds(conn) {
  const c = conn && conn.credentials;
  if (c && typeof c === 'object') return c;
  if (typeof c === 'string' && c) return credentials.open(c);
  if (conn && conn.creds && typeof conn.creds === 'object') return conn.creds;
  throw fail(CODES.AUTH_FAILED, undefined, { detail: { reason: 'missing_credentials' } });
}

function connShop(conn, creds) {
  const raw = (creds && creds.shopDomain)
    || (conn && conn.account && conn.account.shopDomain)
    || (conn && conn.siteKey);
  return normalizeShopDomain(raw);
}

function connId(conn, ctx) {
  const id = (ctx && ctx.connectionId) || (conn && (conn._id || conn.id));
  return id ? String(id) : undefined;
}

function cleanField(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function badFormat(message) {
  return fail(CODES.INVALID_CREDENTIALS_FORMAT, message, { detail: { reason: 'format' } });
}

// ─── token endpoint ───────────────────────────────────────────────────────

function tokenFailure(res, purpose) {
  const j = res.json && typeof res.json === 'object' ? res.json : {};
  const text = `${typeof j.error === 'string' ? j.error : ''} ${typeof j.error_description === 'string' ? j.error_description : ''}`;
  const base = { providerStatus: res.status, detail: { reason: purpose } };
  if (/shop_not_permitted/i.test(text)) {
    return fail(CODES.FORBIDDEN, 'Shopify only allows this for a store in the same organization as the app. Create the app from the Dev Dashboard of this store.', base);
  }
  if (/app_not_installed/i.test(text)) {
    return fail(CODES.AUTH_FAILED, 'The app is not installed on this store. Install it from the Dev Dashboard, then try again.', base);
  }
  if (purpose === 'client_credentials' && (/application_cannot_be_found|invalid_client/i.test(text) || res.status === 401 || res.status === 400)) {
    return fail(CODES.AUTH_FAILED, 'Shopify did not accept the Client ID or the Client secret. Check both, then try again.', base);
  }
  if (purpose === 'refresh' && (res.status === 401 || res.status === 400 || /refresh_token/i.test(text))) {
    return fail(CODES.AUTH_FAILED, 'The Shopify sign-in has expired. Connect the store again.', base);
  }
  if (purpose === 'code' && (res.status === 400 || res.status === 401)) {
    return fail(CODES.BAD_STATE, 'The Shopify sign-in could not be finished. Start again.', base);
  }
  if (res.status === 404) {
    return fail(CODES.INVALID_SITE_URL, 'We could not find this Shopify store. Check the store address.', base);
  }
  const classified = httpc.classifyHttp(PROVIDER, res);
  if (classified && classified.code !== CODES.VALIDATION) return classified;
  return fail(CODES.AUTH_FAILED, undefined, base);
}

/** POST /admin/oauth/access_token. Returns the token JSON or throws. */
async function requestToken(shop, form, { purpose, connectionId }) {
  const res = await httpc.providerFetch(PROVIDER, `${shopOrigin(shop)}${TOKEN_PATH}`, {
    method: 'POST', form, endpoint: `POST ${TOKEN_PATH}`, connectionId,
  });
  if (!res.ok) throw tokenFailure(res, purpose);
  const j = res.json;
  if (!j || typeof j.access_token !== 'string' || !j.access_token) {
    signals.recordDrift(PROVIDER, { endpoint: `POST ${TOKEN_PATH}`, missing: ['access_token'], connectionId });
    throw fail(CODES.UNEXPECTED_RESPONSE, undefined, { providerStatus: res.status, detail: { reason: 'token_shape' } });
  }
  return j;
}

function expiresAt(json, ctx, fallbackSeconds) {
  const secs = Number(json && json.expires_in);
  const s = Number.isFinite(secs) && secs > 0 ? secs : fallbackSeconds;
  return s ? new Date(nowMs(ctx) + s * 1000) : null;
}

function scopesFrom(json) {
  return String((json && json.scope) || '').split(',').map((x) => x.trim()).filter(Boolean);
}

/** Client credentials grant: a 24 h token for the merchant's own app. */
async function mintClientToken(shop, clientId, clientSecret, ctx, connectionId) {
  const json = await requestToken(shop, {
    grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret,
  }, { purpose: 'client_credentials', connectionId });
  log(ctx, 'shopify.token', 'client credentials token minted');
  return { accessToken: json.access_token, tokenExpiresAt: expiresAt(json, ctx, 86399), scopes: scopesFrom(json) };
}

function oauthApp() {
  const clientId = String(process.env.SHOPIFY_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.SHOPIFY_CLIENT_SECRET || '').trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/** Refresh grant (expiring offline tokens). Rotates the refresh token too. */
async function refreshOAuthToken(shop, creds, ctx, connectionId) {
  const app = oauthApp();
  if (!app) throw fail(CODES.NOT_CONFIGURED, undefined, { detail: { reason: 'oauth_app' } });
  const json = await requestToken(shop, {
    grant_type: 'refresh_token', refresh_token: creds.refreshToken, client_id: app.clientId, client_secret: app.clientSecret,
  }, { purpose: 'refresh', connectionId });
  log(ctx, 'shopify.token', 'access token refreshed');
  return oauthCreds(shop, json, ctx, creds);
}

function oauthCreds(shop, json, ctx, previous = {}) {
  const tokenExpiresAt = expiresAt(json, ctx, null);
  const rtSecs = Number(json.refresh_token_expires_in);
  return {
    shopDomain: shop,
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : previous.refreshToken || null,
    refreshTokenExpiresAt: Number.isFinite(rtSecs) && rtSecs > 0
      ? new Date(nowMs(ctx) + rtSecs * 1000).toISOString()
      : previous.refreshTokenExpiresAt || null,
    tokenExpiresAt: tokenExpiresAt ? tokenExpiresAt.toISOString() : null,
  };
}

// ─── GraphQL calls ────────────────────────────────────────────────────────

/** A session: where and how to call one store. Never logged. */
async function sessionFor(conn, ctx = {}) {
  const creds = readCreds(conn);
  const shop = connShop(conn, creds);
  const connectionId = connId(conn, ctx);
  let token = cleanField(creds.accessToken);
  const exp = Date.parse(creds.tokenExpiresAt || (conn && conn.tokenExpiresAt) || '');
  const stale = Number.isFinite(exp) && exp - nowMs(ctx) < TOKEN_EARLY_MS;
  // CORE refreshes before calling us. This covers a token that is missing
  // or already stale anyway (a client-credentials connection can always
  // mint a new one), so a publish does not fail on a refresh race.
  if ((!token || stale) && creds.clientId && creds.clientSecret) {
    const minted = await mintClientToken(shop, creds.clientId, creds.clientSecret, ctx, connectionId);
    token = minted.accessToken;
    const next = { ...creds, accessToken: token, tokenExpiresAt: minted.tokenExpiresAt ? minted.tokenExpiresAt.toISOString() : null };
    if (ctx && typeof ctx.saveCredentials === 'function') {
      try { await ctx.saveCredentials(next); } catch { /* CAS lost: another run saved a newer token */ }
    }
  }
  if (!token) throw fail(CODES.AUTH_FAILED, undefined, { detail: { reason: 'missing_token' } });
  return {
    shop, token, connectionId, ctx, scopes: Array.isArray(conn && conn.scopes) ? conn.scopes : null, servedVersion: null,
  };
}

function drift(s, endpoint, missing) {
  signals.recordDrift(PROVIDER, { endpoint, missing, connectionId: s.connectionId });
  return fail(CODES.UNEXPECTED_RESPONSE, undefined, { detail: { reason: 'shape', missing } });
}

function scopeMessage(scope) {
  return `The Shopify app is missing the ${scope} permission. Add it to the app in Shopify, then connect again.`;
}

/** Seconds to wait after THROTTLED: (requested - available) / restoreRate, at least 1 s. */
function throttleWait(extensions) {
  const cost = extensions && extensions.cost;
  const t = cost && cost.throttleStatus;
  const requested = Number(cost && cost.requestedQueryCost);
  const available = Number(t && t.currentlyAvailable);
  const rate = Number(t && t.restoreRate);
  if (!Number.isFinite(requested) || !Number.isFinite(available) || !Number.isFinite(rate) || rate <= 0) return 1;
  return Math.min(Math.max(Math.ceil((requested - available) / rate), 1), 60);
}

/** Top-level GraphQL `errors` (HTTP 200) -> PublishError. */
function graphqlError(s, endpoint, errors, extensions) {
  const first = errors[0] && typeof errors[0] === 'object' ? errors[0] : {};
  const ext = first.extensions && typeof first.extensions === 'object' ? first.extensions : {};
  const code = String(ext.code || '').toUpperCase();
  const said = scrubSecrets(String(first.message || '')).replace(/\s+/g, ' ').trim().slice(0, 300);
  const detail = { graphqlCode: code || null, providerMessage: said || null };
  switch (code) {
    case 'THROTTLED':
      return fail(CODES.RATE_LIMITED, undefined, { retryAfter: throttleWait(extensions), detail });
    case 'ACCESS_DENIED': {
      const scope = (/required access:\s*`?([a-z_]+)`?/i.exec(said) || [])[1] || 'write_content';
      return fail(CODES.FORBIDDEN, scopeMessage(scope), { detail: { ...detail, scope } });
    }
    case 'SHOP_INACTIVE':
      return fail(CODES.FORBIDDEN, 'This Shopify store is locked or unavailable. Check the store in Shopify, then try again.', { detail });
    case 'INTERNAL_SERVER_ERROR':
      // A mutation may have been saved before this error. The retry looks the
      // post up first (D14), and we always send a handle, so no duplicate.
      return fail(CODES.UPSTREAM, undefined, { detail });
    default: {
      // Schema errors (undefinedField and friends) mean the API changed
      // under us: tell the monitor.
      const where = ext.typeName && ext.fieldName ? `${ext.typeName}.${ext.fieldName}` : `graphql:${code || 'error'}`;
      signals.recordDrift(PROVIDER, { endpoint, missing: [where], connectionId: s.connectionId });
      return fail(CODES.UNEXPECTED_RESPONSE, undefined, { detail });
    }
  }
}

/** Shopify's non-GraphQL errors are { errors: "text" }; the shared reader skips that form. */
function errorText(res) {
  const j = res && res.json;
  if (j && typeof j.errors === 'string') {
    return scrubSecrets(j.errors).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  }
  return httpc.providerMessage(res);
}

/** HTTP status and body of a GraphQL response -> PublishError | null. */
function classifyGraphql(s, res, endpoint) {
  const status = res.status;
  const base = { providerStatus: status };
  const jsonBody = res.json !== null && !res.isHtml;
  if (status === 401) return fail(CODES.AUTH_FAILED, undefined, base);
  if (status === 402) {
    return fail(CODES.PLAN_REQUIRED, 'This Shopify store is frozen or its plan does not allow this. Check the store billing in Shopify, then try again.', base);
  }
  if (status === 423) {
    return fail(CODES.FORBIDDEN, 'This Shopify store is locked or unavailable. Check the store in Shopify, then try again.', base);
  }
  if (status === 403 && jsonBody) {
    const said = errorText(res);
    const detail = { providerMessage: said || null };
    if (/non-expiring access token/i.test(said)) {
      return fail(CODES.AUTH_FAILED, 'Shopify no longer accepts this kind of access token. Connect the store again with a Client ID and Client secret.', { ...base, detail });
    }
    if (/allow ?list|ip address/i.test(said)) {
      return fail(CODES.FORBIDDEN, 'Shopify blocked our request with the IP allowlist of the app. Allow the SupaRank addresses or turn the allowlist off, then try again.', { ...base, detail });
    }
    if (/blocks all admin api requests/i.test(said)) {
      return fail(CODES.FORBIDDEN, 'The Shopify app blocks all Admin API requests. Turn the app back on in the Dev Dashboard, then try again.', { ...base, detail });
    }
    return fail(CODES.FORBIDDEN, undefined, { ...base, detail });
  }
  if (status === 404 && !res.isHtml) {
    // graphql.json only 404s when the store (or the API path) is gone.
    return fail(CODES.NOT_FOUND, 'We could not find this Shopify store. Check the store address.', { ...base, detail: { reason: 'shop' } });
  }
  const httpErr = httpc.classifyHttp(PROVIDER, res);
  if (httpErr) return httpErr;
  const j = res.json;
  if (!j || typeof j !== 'object') return drift(s, endpoint, ['body']);
  if (Array.isArray(j.errors) && j.errors.length) return graphqlError(s, endpoint, j.errors, j.extensions);
  if (!j.data || typeof j.data !== 'object') return drift(s, endpoint, ['data']);
  return null;
}

/** One GraphQL operation. Returns `data`; throws PublishError on any failure. */
async function gql(s, op, query, variables = {}) {
  const endpoint = `POST ${GRAPHQL_PATH} ${op}`;
  const res = await httpc.providerFetch(PROVIDER, `${shopOrigin(s.shop)}${GRAPHQL_PATH}`, {
    method: 'POST',
    headers: { 'x-shopify-access-token': s.token },
    json: { query, variables, operationName: op },
    endpoint,
    connectionId: s.connectionId,
  });
  const served = String((res.headers && res.headers.get('x-shopify-api-version')) || '').trim();
  if (served) {
    s.servedVersion = served;
    // Shopify serves the oldest stable version when ours is retired (fall forward).
    if (served !== API_VERSION) {
      signals.recordVersionMismatch(PROVIDER, { expected: API_VERSION, got: served, endpoint, connectionId: s.connectionId });
    }
  }
  const err = classifyGraphql(s, res, endpoint);
  if (err) throw err;
  return res.json.data;
}

/** Mutation userErrors -> PublishError (VALIDATION unless the post is gone). */
function userErrorsError(list) {
  const first = list[0] || {};
  const code = String(first.code || '').toUpperCase();
  const field = Array.isArray(first.field) ? first.field.map(String) : [];
  const said = scrubSecrets(String(first.message || '')).replace(/\s+/g, ' ').replace(/[.\s]+$/, '').trim().slice(0, 300);
  const detail = {
    userErrorCode: code || null,
    userErrors: list.slice(0, 5).map((e) => ({
      code: e && e.code ? String(e.code) : null,
      field: Array.isArray(e && e.field) ? e.field.map(String) : null,
      message: scrubSecrets(String((e && e.message) || '')).slice(0, 200),
    })),
  };
  if (code === 'NOT_FOUND' && field.includes('blogId')) {
    return fail(CODES.VALIDATION, 'The Shopify blog of this connection no longer exists. Pick another blog in the connection settings.', { detail });
  }
  if (code === 'NOT_FOUND') return fail(CODES.NOT_FOUND, undefined, { detail });
  if (code === 'TAKEN') {
    return fail(CODES.VALIDATION, 'Another Shopify article in this blog already uses this URL handle. Change the slug, then try again.', { detail });
  }
  if (code === 'TOO_LONG') {
    return fail(CODES.VALIDATION, 'The article is too long for Shopify. Shorten it, then try again.', { detail });
  }
  if (code === 'UPLOAD_FAILED') {
    return fail(CODES.VALIDATION, 'Shopify could not download the featured image.', { detail });
  }
  const message = said ? `Shopify did not accept the post. Shopify said: ${said}.` : undefined;
  return fail(CODES.VALIDATION, message, { detail });
}

// ─── reading the store ────────────────────────────────────────────────────

const SHOP_FIELDS = 'shop { id name myshopifyDomain primaryDomain { url host } }';

const VERIFY_QUERY = `query SupaRankShopifyVerify {
  ${SHOP_FIELDS}
  currentAppInstallation { accessScopes { handle } }
}`;

const BLOGS_QUERY = `query SupaRankShopifyBlogs($first: Int!, $after: String) {
  blogs(first: $first, after: $after) { nodes { id title handle } pageInfo { hasNextPage endCursor } }
}`;

const TAGS_AUTHORS_QUERY = `query SupaRankShopifyTagsAuthors {
  articleTags(limit: 250, sort: ALPHABETICAL)
  articleAuthors(first: 100) { nodes { name } }
}`;

const VERSIONS_QUERY = `query SupaRankShopifyVersions {
  publicApiVersions { handle displayName supported }
}`;

const ARTICLE_FIELDS = `id handle title isPublished publishedAt createdAt updatedAt
  blog { id handle }
  image { url altText }
  seoTitle: metafield(namespace: "global", key: "title_tag") { value }
  seoDescription: metafield(namespace: "global", key: "description_tag") { value }`;

const ARTICLE_QUERY = `query SupaRankShopifyArticle($id: ID!) {
  article(id: $id) { ${ARTICLE_FIELDS} }
  shop { myshopifyDomain primaryDomain { url } }
}`;

const FIND_QUERY = `query SupaRankShopifyFindArticle($first: Int!, $query: String!) {
  articles(first: $first, query: $query) { nodes { ${ARTICLE_FIELDS} } }
  shop { myshopifyDomain primaryDomain { url } }
}`;

const CREATE_MUTATION = `mutation SupaRankShopifyArticleCreate($article: ArticleCreateInput!) {
  articleCreate(article: $article) { article { id handle } userErrors { code field message } }
}`;

const UPDATE_MUTATION = `mutation SupaRankShopifyArticleUpdate($id: ID!, $article: ArticleUpdateInput!) {
  articleUpdate(id: $id, article: $article) { article { id handle } userErrors { code field message } }
}`;

const STAGED_MUTATION = `mutation SupaRankShopifyStagedUploads($input: [StagedUploadInput!]!) {
  stagedUploadsCreate(input: $input) { stagedTargets { url resourceUrl parameters { name value } } userErrors { field message } }
}`;

const FILE_CREATE_MUTATION = `mutation SupaRankShopifyFileCreate($files: [FileCreateInput!]!) {
  fileCreate(files: $files) { files { id fileStatus alt } userErrors { code field message } }
}`;

const FILE_STATUS_QUERY = `query SupaRankShopifyFileStatus($ids: [ID!]!) {
  nodes(ids: $ids) { id ... on MediaImage { fileStatus image { url } } }
}`;

function endpointFor(op) {
  return `POST ${GRAPHQL_PATH} ${op}`;
}

/** shop { ... } with the fields we rely on, or drift. */
function readShop(s, data, op, { full = true } = {}) {
  const shop = data && data.shop;
  const url = shop && shop.primaryDomain && shop.primaryDomain.url;
  const missing = [];
  if (!shop || typeof shop !== 'object') missing.push('shop');
  else {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) missing.push('shop.primaryDomain.url');
    if (typeof shop.myshopifyDomain !== 'string' || !shop.myshopifyDomain) missing.push('shop.myshopifyDomain');
    if (full && (typeof shop.id !== 'string' || !shop.id)) missing.push('shop.id');
    if (full && typeof shop.name !== 'string') missing.push('shop.name');
  }
  if (missing.length) throw drift(s, endpointFor(op), missing);
  return {
    id: shop.id || null,
    name: oneLine(shop.name || ''),
    myshopifyDomain: String(shop.myshopifyDomain).toLowerCase(),
    primaryUrl: url.replace(/\/+$/, ''),
    primaryHost: (shop.primaryDomain && shop.primaryDomain.host) || null,
  };
}

function readScopes(s, data, op) {
  const inst = data && data.currentAppInstallation;
  const list = inst && inst.accessScopes;
  if (!Array.isArray(list)) throw drift(s, endpointFor(op), ['currentAppInstallation.accessScopes']);
  return list.map((x) => (x && typeof x.handle === 'string' ? x.handle : null)).filter(Boolean);
}

function requireWriteScope(scopes) {
  if (!hasScope(scopes, WRITE_SCOPES)) {
    throw fail(CODES.FORBIDDEN, scopeMessage('write_content'), { detail: { reason: 'scope', scope: 'write_content' } });
  }
}

async function listBlogs(s) {
  const out = [];
  let after = null;
  for (let page = 0; page < BLOG_PAGES; page += 1) {
    const data = await gql(s, 'SupaRankShopifyBlogs', BLOGS_QUERY, { first: 50, after });
    const conn = data && data.blogs;
    if (!conn || !Array.isArray(conn.nodes)) throw drift(s, endpointFor('SupaRankShopifyBlogs'), ['blogs.nodes']);
    for (const b of conn.nodes) {
      if (!b || typeof b.id !== 'string' || typeof b.handle !== 'string') {
        throw drift(s, endpointFor('SupaRankShopifyBlogs'), ['blogs.nodes.id', 'blogs.nodes.handle']);
      }
      out.push({ id: b.id, name: oneLine(b.title || b.handle), handle: b.handle });
    }
    const info = conn.pageInfo || {};
    if (!info.hasNextPage || !info.endCursor) break;
    after = info.endCursor;
  }
  return out;
}

/** One article node + shop -> the adapter view, or drift. */
function articleView(s, node, shop, op) {
  const missing = [];
  if (typeof node.id !== 'string' || !node.id) missing.push('article.id');
  if (typeof node.handle !== 'string' || !node.handle) missing.push('article.handle');
  if (typeof node.isPublished !== 'boolean') missing.push('article.isPublished');
  if (!node.blog || typeof node.blog.handle !== 'string' || !node.blog.handle) missing.push('article.blog.handle');
  if (missing.length) throw drift(s, endpointFor(op), missing);
  const published = node.isPublished === true;
  const liveUrl = `${shop.primaryUrl}/blogs/${encodeURIComponent(node.blog.handle)}/${encodeURIComponent(node.handle)}`;
  return {
    remoteId: node.id,
    remoteStatus: published ? 'published' : 'draft',
    // A hidden article answers 404 to visitors: only a live one has a URL.
    url: published ? liveUrl : null,
    plannedUrl: liveUrl,
    editUrl: adminArticleUrl(shop.myshopifyDomain || s.shop, node.id),
    slug: node.handle,
    blogId: node.blog.id || null,
    createdAt: typeof node.createdAt === 'string' ? node.createdAt : null,
    image: node.image && typeof node.image.url === 'string' ? node.image : null,
    seoTitle: node.seoTitle && typeof node.seoTitle.value === 'string' ? node.seoTitle.value : null,
    seoDescription: node.seoDescription && typeof node.seoDescription.value === 'string' ? node.seoDescription.value : null,
  };
}

/** article(id) read back with the shop domain. null when it does not exist. */
async function readArticle(s, id) {
  const op = 'SupaRankShopifyArticle';
  const data = await gql(s, op, ARTICLE_QUERY, { id: String(id) });
  const shop = readShop(s, data, op, { full: false });
  if (!('article' in data)) throw drift(s, endpointFor(op), ['article']);
  if (!data.article) return null;
  return articleView(s, data.article, shop, op);
}

function isGid(v, type) {
  return new RegExp(`^gid://shopify/${type}/\\d+$`).test(String(v || ''));
}

// ─── images ───────────────────────────────────────────────────────────────

let imagesModule;
function finalizeImpl() {
  if (imagesModule === undefined) {
    try {
      // eslint-disable-next-line global-require
      imagesModule = require('../images');
    } catch {
      imagesModule = null;
    }
  }
  return imagesModule && typeof imagesModule.finalizeHtml === 'function' ? imagesModule.finalizeHtml : null;
}

/** Minimal token replacement for when images.js is not available. */
function localFinalize(html, map) {
  return String(html || '').replace(/<img\b[^>]*?\bsrc\s*=\s*(["'])(sr-img:\d+)\1[^>]*>/gi, (tag, q, token) => {
    const entry = map[token];
    const url = entry && typeof entry.url === 'string' ? entry.url : '';
    if (!url) return '';
    return tag.replace(`${q}${token}${q}`, `${q}${escapeHtml(url)}${q}`);
  });
}

function finalizeHtml(html, map) {
  const impl = finalizeImpl();
  if (impl) {
    try {
      return impl(html, map);
    } catch { /* fall back to the local replace */ }
  }
  return localFinalize(html, map);
}

/** Resolves one payload image; null (with a warning) when it cannot be used. */
async function resolvePayloadImage(img, label, warnings) {
  if (!img || typeof img.resolve !== 'function') return null;
  let r;
  try {
    r = await img.resolve();
  } catch {
    warnings.push(`${label} could not be read. It was left out.`);
    return null;
  }
  if (!r || r.skipped) {
    const reason = r && typeof r.skipped === 'string' ? ` ${r.skipped}` : '';
    warnings.push(`${label} was left out.${reason}`);
    return null;
  }
  let publicUrl = typeof r.publicUrl === 'string' && /^https?:\/\//i.test(r.publicUrl) ? r.publicUrl : null;
  if (!publicUrl && typeof img.ensurePublicUrl === 'function') {
    try { publicUrl = (await img.ensurePublicUrl()) || null; } catch { publicUrl = null; }
  }
  const bytes = r.bytes && r.bytes.length ? r.bytes : null;
  const key = r.hash || (bytes ? sha256(bytes) : sha256(String(publicUrl || img.src || img.token || '')));
  return {
    bytes,
    mime: String(r.mime || '').toLowerCase(),
    filename: r.filename || null,
    publicUrl,
    alt: oneLine(img.alt || '').slice(0, MAX_ALT),
    key,
  };
}

/** Staged upload (bytes only): returns resourceUrl per item index, or null. */
async function stageUploads(s, items, warnings) {
  const out = new Map();
  if (!items.length) return out;
  const op = 'SupaRankShopifyStagedUploads';
  const data = await gql(s, op, STAGED_MUTATION, {
    input: items.map(({ r }, i) => ({
      filename: r.filename || `image-${i + 1}.${(r.mime.split('/')[1] || 'png').replace('jpeg', 'jpg')}`,
      mimeType: r.mime,
      resource: 'IMAGE',
      httpMethod: 'PUT',
      fileSize: String(r.bytes.length),
    })),
  });
  const payload = data && data.stagedUploadsCreate;
  if (!payload || !Array.isArray(payload.stagedTargets)) throw drift(s, endpointFor(op), ['stagedUploadsCreate.stagedTargets']);
  for (const [i, item] of items.entries()) {
    const t = payload.stagedTargets[i];
    if (!t || typeof t.url !== 'string' || typeof t.resourceUrl !== 'string') continue;
    // For PUT targets the parameters travel as headers. Shopify's examples
    // send content_type as Content-Type and acl as x-goog-acl (UNVERIFIED
    // for every bucket, so other names pass through unchanged).
    const headers = { 'content-type': item.r.mime };
    for (const p of Array.isArray(t.parameters) ? t.parameters : []) {
      if (!p || typeof p.name !== 'string' || typeof p.value !== 'string') continue;
      if (p.name === 'content_type') headers['content-type'] = p.value;
      else if (p.name === 'acl') headers['x-goog-acl'] = p.value;
      else headers[p.name] = p.value;
    }
    try {
      const res = await httpc.providerFetch(PROVIDER, t.url, {
        method: 'PUT', headers, body: item.r.bytes, expectJson: false, endpoint: 'PUT staged-upload', connectionId: s.connectionId,
      });
      if (res.ok) out.set(item.token, t.resourceUrl);
    } catch { /* the image falls back below */ }
  }
  if (out.size < items.length) warnings.push(`${plural(items.length - out.size, 'image', 'images')} could not be uploaded to Shopify.`);
  return out;
}

/**
 * Imports images into Shopify Files (fileCreate) and waits until each is
 * READY. Returns Map token -> { id, url } for the ones that made it.
 */
async function importFiles(s, items, warnings) {
  const done = new Map();
  const staged = await stageUploads(s, items.filter((it) => !it.r.publicUrl && it.r.bytes), warnings);
  const sources = items
    .map((it) => ({ ...it, source: it.r.publicUrl || staged.get(it.token) || null }))
    .filter((it) => it.source);
  if (!sources.length) return done;

  const op = 'SupaRankShopifyFileCreate';
  const data = await gql(s, op, FILE_CREATE_MUTATION, {
    files: sources.map((it) => ({
      originalSource: it.source,
      contentType: 'IMAGE',
      alt: it.r.alt,
      ...(it.r.filename ? { filename: it.r.filename } : {}),
    })),
  });
  const payload = data && data.fileCreate;
  if (!payload) throw drift(s, endpointFor(op), ['fileCreate']);
  if (Array.isArray(payload.userErrors) && payload.userErrors.length) {
    warnings.push('Shopify did not accept some images. They link to SupaRank instead.');
    return done;
  }
  if (!Array.isArray(payload.files)) throw drift(s, endpointFor(op), ['fileCreate.files']);

  const pending = new Map();
  sources.forEach((it, i) => {
    const f = payload.files[i];
    if (f && typeof f.id === 'string') pending.set(f.id, it.token);
  });
  for (let poll = 0; poll < FILE_POLLS && pending.size; poll += 1) {
    if (poll > 0) await deps.sleep(FILE_POLL_MS);
    const statusOp = 'SupaRankShopifyFileStatus';
    const st = await gql(s, statusOp, FILE_STATUS_QUERY, { ids: [...pending.keys()] });
    if (!st || !Array.isArray(st.nodes)) throw drift(s, endpointFor(statusOp), ['nodes']);
    for (const node of st.nodes) {
      if (!node || !pending.has(node.id)) continue;
      if (node.fileStatus === 'READY' && node.image && typeof node.image.url === 'string') {
        done.set(pending.get(node.id), { id: node.id, url: node.image.url });
        pending.delete(node.id);
      } else if (node.fileStatus === 'FAILED') {
        pending.delete(node.id);
      }
    }
  }
  return done;
}

/**
 * Body images (D12): reuse what an earlier send imported (mediaMap), import
 * the rest into Shopify Files when allowed, else link the public SupaRank URL.
 * Returns the finalizeHtml map: token -> { url, alt } | null.
 */
async function prepareBodyImages(s, images, { mediaMap, canImport, warnings }) {
  const map = {};
  const toImport = [];
  let linked = 0;
  const list = Array.isArray(images) ? images : [];
  for (const [i, img] of list.entries()) {
    const token = (img && img.token) || `sr-img:${i}`;
    const r = await resolvePayloadImage(img, `Image ${i + 1}`, warnings);
    if (!r) { map[token] = null; continue; }
    const known = mediaMap[r.key];
    if (known && typeof known.url === 'string' && known.url) {
      map[token] = { url: known.url, alt: r.alt };
    } else if (canImport && IMPORTABLE_MIME.has(r.mime) && (r.publicUrl || r.bytes)) {
      toImport.push({ token, r });
    } else if (r.publicUrl) {
      map[token] = { url: r.publicUrl, alt: r.alt };
      linked += 1;
    } else {
      map[token] = null;
      warnings.push(`Image ${i + 1} has no public address. It was left out.`);
    }
  }
  if (toImport.length) {
    let done = new Map();
    try {
      done = await importFiles(s, toImport, warnings);
    } catch (err) {
      // A failed import never fails the publish (D12), but a dead sign-in does.
      if (isPublishError(err) && err.code === CODES.AUTH_FAILED) throw err;
      warnings.push('Shopify could not store the body images. They link to SupaRank instead.');
    }
    for (const { token, r } of toImport) {
      const got = done.get(token);
      if (got) {
        map[token] = { url: got.url, alt: r.alt };
        mediaMap[r.key] = { remoteId: got.id, url: got.url };
      } else if (r.publicUrl) {
        map[token] = { url: r.publicUrl, alt: r.alt };
        linked += 1;
      } else {
        map[token] = null;
        warnings.push('An image could not be stored in Shopify. It was left out.');
      }
    }
  }
  if (linked) {
    warnings.push(canImport
      ? `${plural(linked, 'body image links', 'body images link')} to SupaRank instead of Shopify.`
      : 'Body images link to SupaRank. Add the write_files permission to the Shopify app to store them in Shopify.');
  }
  return map;
}

const FEATURED_PREFIX = 'featured:';

/**
 * Featured image (D12): Shopify downloads it from a URL. Returns
 * { input: { url, altText } | null, key } where input is null when the same
 * image was already sent (an update does not re-send it).
 */
async function prepareFeatured(s, featured, { mediaMap, canImport, warnings, isUpdate }) {
  if (!featured) return { input: null, key: null };
  const r = await resolvePayloadImage(featured, 'The featured image', warnings);
  if (!r) return { input: null, key: null };
  const key = `${FEATURED_PREFIX}${r.key}`;
  if (isUpdate && mediaMap[key]) return { input: null, key };
  let url = r.publicUrl;
  if (!url && canImport && r.bytes && IMPORTABLE_MIME.has(r.mime)) {
    try {
      const done = await importFiles(s, [{ token: 'featured', r }], warnings);
      url = done.get('featured') ? done.get('featured').url : null;
    } catch (err) {
      if (isPublishError(err) && err.code === CODES.AUTH_FAILED) throw err;
      url = null;
    }
  }
  if (!url) {
    warnings.push('The featured image has no public address. It was left out.');
    return { input: null, key: null };
  }
  return { input: { url, altText: r.alt || null }, key };
}

// ─── article input ────────────────────────────────────────────────────────

function normalizeTags(tags) {
  const out = [];
  for (const t of Array.isArray(tags) ? tags : []) {
    const name = oneLine(typeof t === 'string' ? t : t && (t.name || t.id));
    if (name && !out.includes(name)) out.push(name.slice(0, 255));
  }
  return out.slice(0, MAX_TAGS);
}

function authorName(conn, payload) {
  const settings = (conn && conn.settings) || {};
  const account = (conn && conn.account) || {};
  return oneLine(payload.authorId || settings.authorName || settings.defaultAuthorId || account.label || (conn && conn.name) || 'Staff')
    .slice(0, 255);
}

function seoMetafields(payload) {
  const out = [];
  const title = oneLine(payload.seoTitle || payload.title);
  const description = oneLine(payload.metaDescription);
  if (title) out.push({ namespace: 'global', key: 'title_tag', type: 'single_line_text_field', value: title });
  if (description) out.push({ namespace: 'global', key: 'description_tag', type: 'single_line_text_field', value: description });
  return out;
}

function buildArticleInput(conn, payload, { isUpdate, blogId, html, featured, ctx }) {
  const input = {};
  if (!isUpdate) input.blogId = blogId;
  input.title = oneLine(payload.title);
  input.body = html;
  if (payload.excerpt) input.summary = `<p>${escapeHtml(oneLine(payload.excerpt))}</p>`;
  const handle = handleFor(payload.slug);
  if (handle) {
    input.handle = handle;
    // Keep old links working when a slug changes on update.
    if (isUpdate) input.redirectNewHandle = true;
  }
  // The author is free text. Re-sending it on update would overwrite an
  // author the merchant picked in Shopify, so only when asked.
  if (!isUpdate || payload.authorId) input.author = { name: authorName(conn, payload) };
  const tags = normalizeTags(payload.tags);
  if (tags.length) input.tags = tags;
  if (payload.mode === 'publish') {
    input.isPublished = true;
    const at = Date.parse(payload.publishedAt || '');
    // A past date backdates the post. A future one is refused with
    // isPublished (INVALID_PUBLISH_DATE): our scheduler handles those (D8).
    if (Number.isFinite(at) && at <= nowMs(ctx)) input.publishDate = new Date(at).toISOString();
  } else if (payload.mode === 'draft' || !isUpdate) {
    // The default when omitted is not documented: always say it on create.
    input.isPublished = false;
  }
  if (featured) input.image = featured;
  const metafields = seoMetafields(payload);
  if (metafields.length) input.metafields = metafields;
  return input;
}

async function writeArticle(s, remoteId, input) {
  if (remoteId) {
    const op = 'SupaRankShopifyArticleUpdate';
    const data = await gql(s, op, UPDATE_MUTATION, { id: String(remoteId), article: input });
    return mutationArticle(s, data && data.articleUpdate, op, 'articleUpdate');
  }
  const op = 'SupaRankShopifyArticleCreate';
  const data = await gql(s, op, CREATE_MUTATION, { article: input });
  return mutationArticle(s, data && data.articleCreate, op, 'articleCreate');
}

function mutationArticle(s, payload, op, root) {
  if (!payload || typeof payload !== 'object') throw drift(s, endpointFor(op), [root]);
  if (Array.isArray(payload.userErrors) && payload.userErrors.length) throw userErrorsError(payload.userErrors);
  if (!payload.article || typeof payload.article.id !== 'string' || !payload.article.id) {
    throw drift(s, endpointFor(op), [`${root}.article.id`]);
  }
  return payload.article;
}

function seoWarnings(view, payload) {
  const out = [];
  const wantTitle = oneLine(payload.seoTitle || payload.title);
  const wantDesc = oneLine(payload.metaDescription);
  if (wantTitle && oneLine(view.seoTitle) !== wantTitle) out.push('Shopify did not keep the SEO title.');
  if (wantDesc && oneLine(view.seoDescription) !== wantDesc) out.push('Shopify did not keep the meta description.');
  return out;
}

function resultOf(view, warnings, mediaMap) {
  return {
    remoteId: view.remoteId,
    remoteStatus: view.remoteStatus,
    url: view.url,
    editUrl: view.editUrl,
    slug: view.slug,
    warnings: [...new Set(warnings)].slice(0, 10),
    ...(mediaMap ? { mediaMap } : {}),
  };
}

// ─── adapter methods ──────────────────────────────────────────────────────

/** Reads the store with a fresh token and builds the connection fields. */
async function probe(s, creds, { tokenExpiresAt, ctx, method }) {
  const op = 'SupaRankShopifyVerify';
  let data;
  try {
    data = await gql(s, op, VERIFY_QUERY);
  } catch (err) {
    // While connecting, a missing store is a wrong address, not a lost post.
    if (isPublishError(err) && err.code === CODES.NOT_FOUND) {
      throw fail(CODES.INVALID_SITE_URL, 'We could not find this Shopify store. Check the store address.', { providerStatus: err.providerStatus });
    }
    throw err;
  }
  const shop = readShop(s, data, op);
  const scopes = readScopes(s, data, op);
  requireWriteScope(scopes);
  const blogs = await listBlogs(s);
  if (!blogs.length) {
    throw fail(CODES.VALIDATION, 'This Shopify store has no blog yet. Create a blog in Shopify, then try again.', {
      detail: { reason: 'no_blog' },
    });
  }
  log(ctx, 'shopify.verify', `${blogs.length} blogs`);
  const siteUrl = /^https:\/\//i.test(shop.primaryUrl) ? shop.primaryUrl : `https://${shop.myshopifyDomain}`;
  const secret = method === 'client_credentials' ? creds.clientSecret : creds.accessToken;
  return {
    siteUrl,
    siteKey: shop.myshopifyDomain,
    name: shop.name || shop.myshopifyDomain,
    account: { id: shop.id, label: shop.name || shop.myshopifyDomain, shopDomain: shop.myshopifyDomain },
    credentials: { ...creds, shopDomain: shop.myshopifyDomain },
    settings: { blogId: blogs[0].id, authorName: shop.name || null },
    detected: {
      apiVersion: s.servedVersion || API_VERSION,
      platformVersion: null,
      primaryDomain: shop.primaryHost,
      capabilities: { bodyImageImport: hasScope(scopes, FILES_SCOPE) },
    },
    scopes,
    tokenExpiresAt: tokenExpiresAt || null,
    keyHint: credentials.hint(secret),
  };
}

/**
 * verify({ method, fields }, ctx). Methods: client_credentials
 * { shopDomain, clientId, clientSecret } and access_token { shopDomain, accessToken }.
 */
async function verify(input = {}, ctx = {}) {
  const method = input.method || input.authMethod;
  const fields = (input.fields && typeof input.fields === 'object') ? input.fields : input;
  const connectionId = connId(null, ctx);
  if (method !== 'client_credentials' && method !== 'access_token') {
    throw badFormat('Pick a way to connect Shopify.');
  }
  const shop = normalizeShopDomain(fields.shopDomain || fields.shop);
  if (method === 'client_credentials') {
    const clientId = cleanField(fields.clientId);
    const clientSecret = cleanField(fields.clientSecret);
    if (!/^[\w.-]{8,128}$/.test(clientId)) throw badFormat('The Client ID does not look right. Copy it again from the Dev Dashboard.');
    if (!/^\S{8,256}$/.test(clientSecret)) throw badFormat('The Client secret does not look right. Copy it again from the Dev Dashboard.');
    const minted = await mintClientToken(shop, clientId, clientSecret, ctx, connectionId);
    const creds = {
      shopDomain: shop,
      clientId,
      clientSecret,
      accessToken: minted.accessToken,
      tokenExpiresAt: minted.tokenExpiresAt ? minted.tokenExpiresAt.toISOString() : null,
    };
    const s = { shop, token: minted.accessToken, connectionId, ctx, scopes: null, servedVersion: null };
    return probe(s, creds, { tokenExpiresAt: minted.tokenExpiresAt, ctx, method });
  }
  const accessToken = cleanField(fields.accessToken);
  if (!/^\S{20,256}$/.test(accessToken)) throw badFormat('The access token does not look right. Copy it again from Shopify.');
  const creds = { shopDomain: shop, accessToken };
  const s = { shop, token: accessToken, connectionId, ctx, scopes: null, servedVersion: null };
  return probe(s, creds, { tokenExpiresAt: null, ctx, method });
}

/** Cheap read-only check (D15). Returns { ok, code?, message?, detected?, account? }. */
async function healthCheck(conn, ctx = {}) {
  try {
    const s = await sessionFor(conn, ctx);
    const op = 'SupaRankShopifyVerify';
    const data = await gql(s, op, VERIFY_QUERY);
    const shop = readShop(s, data, op);
    const scopes = readScopes(s, data, op);
    if (!hasScope(scopes, WRITE_SCOPES)) return { ok: false, code: CODES.FORBIDDEN, message: scopeMessage('write_content') };
    return {
      ok: true,
      detected: {
        apiVersion: s.servedVersion || API_VERSION,
        primaryDomain: shop.primaryHost,
        capabilities: { bodyImageImport: hasScope(scopes, FILES_SCOPE) },
      },
      account: { id: shop.id, label: shop.name || shop.myshopifyDomain, shopDomain: shop.myshopifyDomain },
      scopes,
    };
  } catch (err) {
    if (!isPublishError(err)) throw err;
    return { ok: false, code: err.code, message: err.message, ...(err.retryAfter ? { retryAfter: err.retryAfter } : {}) };
  }
}

/** Blogs, tags and author names (ids + names only). Tags and authors are best effort. */
async function listDestinations(conn, ctx = {}) {
  const s = await sessionFor(conn, ctx);
  const blogs = (await listBlogs(s)).map(({ id, name }) => ({ id, name }));
  let tags = [];
  let authors = [];
  try {
    const data = await gql(s, 'SupaRankShopifyTagsAuthors', TAGS_AUTHORS_QUERY);
    if (Array.isArray(data.articleTags)) {
      tags = data.articleTags.filter((t) => typeof t === 'string' && t).map((t) => ({ id: t, name: t }));
    }
    const nodes = data.articleAuthors && Array.isArray(data.articleAuthors.nodes) ? data.articleAuthors.nodes : [];
    authors = nodes.filter((a) => a && typeof a.name === 'string' && a.name).map((a) => ({ id: a.name, name: a.name }));
  } catch (err) {
    if (isPublishError(err) && (err.code === CODES.AUTH_FAILED || err.code === CODES.RATE_LIMITED)) throw err;
    log(ctx, 'shopify.destinations', 'tags and authors unavailable');
  }
  return { blogs, tags, authors };
}

/** Create (no payload.remoteId) or update one article. */
async function upsertPost(conn, payload = {}, ctx = {}) {
  const s = await sessionFor(conn, ctx);
  const settings = (conn && conn.settings) || {};
  const options = payload.options || {};
  const isUpdate = !!payload.remoteId;
  const blogId = options.blogId || settings.blogId;
  if (!isUpdate && !isGid(blogId, 'Blog')) {
    throw fail(CODES.VALIDATION, 'Pick a Shopify blog for this connection first.', { detail: { reason: 'blog' } });
  }
  const warnings = [];
  const mediaMap = { ...((payload.mediaMap && typeof payload.mediaMap === 'object') ? payload.mediaMap : {}) };
  const caps = (conn && conn.detected && conn.detected.capabilities) || {};
  const canImport = (hasScope(s.scopes, FILES_SCOPE) || caps.bodyImageImport === true) && settings.uploadImages !== false;

  const bodyMap = await prepareBodyImages(s, payload.images, { mediaMap, canImport, warnings });
  const html = finalizeHtml(payload.html || '', bodyMap);
  if (Buffer.byteLength(html) > BODY_WARN_BYTES) warnings.push('The article is over 60 KB. Shopify may refuse very long articles.');
  const featured = await prepareFeatured(s, payload.featuredImage, { mediaMap, canImport, warnings, isUpdate });

  const input = buildArticleInput(conn, payload, { isUpdate, blogId, html, featured: featured.input, ctx });
  if (ctx && typeof ctx.markRemoteWrite === 'function') ctx.markRemoteWrite();
  log(ctx, isUpdate ? 'shopify.update' : 'shopify.create', payload.mode || 'keep');
  let article;
  try {
    try {
      article = await writeArticle(s, isUpdate ? payload.remoteId : null, input);
    } catch (err) {
      // A featured image Shopify cannot download never fails the publish (D12).
      if (!(isPublishError(err) && err.detail && err.detail.userErrorCode === 'UPLOAD_FAILED' && input.image)) throw err;
      delete input.image;
      featured.input = null;
      warnings.push('Shopify could not download the featured image. The post was sent without it.');
      article = await writeArticle(s, isUpdate ? payload.remoteId : null, input);
    }
  } catch (err) {
    // The files imported so far go back with the error (CORE keeps them for
    // the next try), with the article when this was an update.
    if (isPublishError(err)) {
      err.detail = { ...(err.detail && typeof err.detail === 'object' ? err.detail : {}), mediaMap };
      if (isUpdate) Object.assign(err.detail, { remoteId: String(payload.remoteId), editUrl: adminArticleUrl(s.shop, payload.remoteId) });
    }
    throw err;
  }

  // The article exists from here: an error carries its id (and the media
  // already imported), so CORE keeps it and the next try updates it.
  let view;
  try {
    view = await readArticle(s, article.id);
    if (!view) throw drift(s, endpointFor('SupaRankShopifyArticle'), ['article']);
  } catch (err) {
    if (isPublishError(err)) {
      err.detail = {
        ...(err.detail && typeof err.detail === 'object' ? err.detail : {}),
        remoteId: article.id, editUrl: adminArticleUrl(s.shop, article.id), mediaMap,
      };
    }
    throw err;
  }
  if (featured.input && featured.key) {
    for (const k of Object.keys(mediaMap)) if (k.startsWith(FEATURED_PREFIX)) delete mediaMap[k];
    mediaMap[featured.key] = { remoteId: view.remoteId, url: view.image ? view.image.url : featured.input.url };
  }
  warnings.push(...seoWarnings(view, payload));
  if (payload.mode === 'publish' && view.remoteStatus !== 'published') warnings.push('Shopify kept the post hidden.');
  return resultOf(view, warnings, mediaMap);
}

/** Makes an existing remote draft visible. */
async function goLive(conn, remoteId, ctx = {}) {
  const s = await sessionFor(conn, ctx);
  if (ctx && typeof ctx.markRemoteWrite === 'function') ctx.markRemoteWrite();
  log(ctx, 'shopify.go_live');
  await writeArticle(s, remoteId, { isPublished: true });
  const view = await readArticle(s, remoteId);
  if (!view) throw fail(CODES.NOT_FOUND);
  if (view.remoteStatus !== 'published') {
    throw fail(CODES.UNEXPECTED_RESPONSE, 'Shopify did not make the post visible. Check the post in Shopify, then try again.', {
      detail: { reason: 'still_hidden' },
    });
  }
  return resultOf(view, []);
}

async function getStatus(conn, remoteId, ctx = {}) {
  const s = await sessionFor(conn, ctx);
  const view = isGid(remoteId, 'Article') ? await readArticle(s, remoteId) : null;
  if (!view) return { exists: false, remoteStatus: 'unknown', url: null, editUrl: null };
  return { exists: true, remoteStatus: view.remoteStatus, url: view.url, editUrl: view.editUrl, slug: view.slug };
}

function msOf(value) {
  if (value == null || value === '') return null;
  const t = value instanceof Date ? value.getTime() : (typeof value === 'number' ? value : Date.parse(String(value)));
  return Number.isFinite(t) ? t : null;
}

/**
 * By remoteId first, then by handle in the blog (retry safety, D14). A
 * handle match is ours only when Shopify created the article at or after
 * `createdAfter` (the first attempt of the send): an older article with
 * that handle is the merchant's and is never adopted, so a retry cannot
 * overwrite it. Without `createdAfter` no handle match is adopted. A handle
 * match created no later than `createdBefore` (when the send's last write
 * ended, if known) says so with createdAfterChecked, so CORE may update it
 * even when it is live (a create in publish mode whose answer was lost). One
 * created later is not vouched for: CORE never takes over such a live post.
 */
async function findExisting(conn, { remoteId, slug, blogId, createdAfter, createdBefore } = {}, ctx = {}) {
  const s = await sessionFor(conn, ctx);
  const pick = (v) => ({ remoteId: v.remoteId, remoteStatus: v.remoteStatus, url: v.url, editUrl: v.editUrl, slug: v.slug });
  if (isGid(remoteId, 'Article')) {
    const view = await readArticle(s, remoteId);
    if (view) return pick(view);
  }
  const handle = handleFor(slug);
  const since = msOf(createdAfter);
  if (!handle || since === null) return null;
  const blog = blogId || (conn && conn.settings && conn.settings.blogId);
  const blogNum = isGid(blog, 'Blog') ? numericId(blog) : null;
  const op = 'SupaRankShopifyFindArticle';
  const data = await gql(s, op, FIND_QUERY, { first: 5, query: `handle:${handle}${blogNum ? ` AND blog_id:${blogNum}` : ''}` });
  const shop = readShop(s, data, op, { full: false });
  const nodes = data.articles && Array.isArray(data.articles.nodes) ? data.articles.nodes : null;
  if (!nodes) throw drift(s, endpointFor(op), ['articles.nodes']);
  const until = msOf(createdBefore);
  const matches = [];
  for (const node of nodes) {
    const view = articleView(s, node, shop, op);
    // The search is a filter, not an exact match: check it ourselves.
    const fresh = msOf(view.createdAt) !== null && msOf(view.createdAt) >= since;
    if (view.slug === handle && (!blogNum || numericId(view.blogId) === blogNum) && fresh) matches.push(view);
  }
  const madeBy = (v) => until === null || msOf(v.createdAt) <= until;
  const view = matches.find(madeBy) || matches[0];
  if (!view) return null;
  return { ...pick(view), ...(madeBy(view) ? { createdAfterChecked: true } : {}) };
}

/**
 * New credentials for an expiring token: client credentials mint again,
 * OAuth uses the refresh token. A plain access token cannot be renewed.
 */
async function refreshCredentials(conn, ctx = {}) {
  const creds = readCreds(conn);
  const shop = connShop(conn, creds);
  const connectionId = connId(conn, ctx);
  if (creds.clientId && creds.clientSecret) {
    const minted = await mintClientToken(shop, creds.clientId, creds.clientSecret, ctx, connectionId);
    const tokenExpiresAt = minted.tokenExpiresAt;
    return {
      credentials: { ...creds, shopDomain: shop, accessToken: minted.accessToken, tokenExpiresAt: tokenExpiresAt ? tokenExpiresAt.toISOString() : null },
      tokenExpiresAt,
    };
  }
  if (creds.refreshToken) {
    const next = await refreshOAuthToken(shop, creds, ctx, connectionId);
    return { credentials: next, tokenExpiresAt: next.tokenExpiresAt ? new Date(next.tokenExpiresAt) : null };
  }
  throw fail(CODES.AUTH_FAILED, 'This Shopify access token cannot be renewed. Connect the store again.', { detail: { reason: 'no_refresh' } });
}

/** For the monitor (D17.1): publicApiVersions through one healthy connection. */
async function listApiVersions(conn, ctx = {}) {
  const s = await sessionFor(conn, ctx);
  const op = 'SupaRankShopifyVersions';
  const data = await gql(s, op, VERSIONS_QUERY);
  if (!Array.isArray(data.publicApiVersions)) throw drift(s, endpointFor(op), ['publicApiVersions']);
  return data.publicApiVersions
    .filter((v) => v && typeof v.handle === 'string')
    .map((v) => ({ handle: v.handle, displayName: typeof v.displayName === 'string' ? v.displayName : v.handle, supported: v.supported === true }));
}

// ─── OAuth (public app, behind SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET) ──

function callbackParams(query) {
  if (!query) return {};
  if (typeof query === 'string') return Object.fromEntries(new URLSearchParams(query.replace(/^\?/, '')));
  if (query instanceof URLSearchParams) return Object.fromEntries(query);
  if (typeof query === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(query)) if (typeof v === 'string') out[k] = v;
    return out;
  }
  return {};
}

function safeEqualHex(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

/**
 * Shopify signs the callback with hex HMAC-SHA256 over the sorted params
 * without `hmac`. Docs join raw `k=v`; the official library URL-encodes.
 * Both are accepted (research marks the exact encoding as ambiguous).
 */
function verifyCallbackHmac(params, secret) {
  const keys = Object.keys(params).filter((k) => k !== 'hmac' && k !== 'signature').sort();
  const raw = keys.map((k) => `${k}=${params[k]}`).join('&');
  const encoded = new URLSearchParams(keys.map((k) => [k, params[k]])).toString();
  const given = String(params.hmac || '').toLowerCase();
  return [raw, encoded].some((msg) => safeEqualHex(crypto.createHmac('sha256', secret).update(msg).digest('hex'), given));
}

const oauth = {
  available() {
    return !!oauthApp();
  },

  authUrl({ state, redirectUri, shop }) {
    const app = oauthApp();
    if (!app) throw fail(CODES.NOT_CONFIGURED, undefined, { detail: { reason: 'oauth_app' } });
    const domain = normalizeShopDomain(shop);
    const u = new URL(`${shopOrigin(domain)}/admin/oauth/authorize`);
    u.searchParams.set('client_id', app.clientId);
    u.searchParams.set('scope', OAUTH_SCOPES);
    u.searchParams.set('redirect_uri', String(redirectUri || ''));
    u.searchParams.set('state', String(state || ''));
    return u.toString();
  },

  async exchange({ code, shop, query } = {}, ctx = {}) {
    const app = oauthApp();
    if (!app) throw fail(CODES.NOT_CONFIGURED, undefined, { detail: { reason: 'oauth_app' } });
    const params = callbackParams(query);
    const denied = () => fail(CODES.BAD_STATE, 'The Shopify sign-in could not be verified. Start again.', { detail: { reason: 'hmac' } });
    if (!params.hmac || !verifyCallbackHmac(params, app.clientSecret)) throw denied();
    const domain = String(params.shop || shop || '').toLowerCase();
    if (!SHOP_HOST.test(domain)) throw denied();
    if (shop && normalizeShopDomain(shop) !== domain) throw denied();
    const ts = Number(params.timestamp);
    if (!Number.isFinite(ts) || Math.abs(nowMs(ctx) / 1000 - ts) > OAUTH_MAX_AGE_S) throw denied();
    const theCode = String(code || params.code || '');
    if (!theCode || (params.code && params.code !== theCode)) throw denied();

    const json = await requestToken(domain, {
      client_id: app.clientId, client_secret: app.clientSecret, code: theCode, expiring: '1',
    }, { purpose: 'code', connectionId: undefined });
    const creds = oauthCreds(domain, json, ctx);
    const s = { shop: domain, token: creds.accessToken, connectionId: undefined, ctx, scopes: null, servedVersion: null };
    const out = await probe(s, creds, { tokenExpiresAt: creds.tokenExpiresAt ? new Date(creds.tokenExpiresAt) : null, ctx, method: 'oauth' });
    return { ...out, authMethod: 'oauth' };
  },
};

// ─── the adapter object ───────────────────────────────────────────────────

module.exports = {
  id: PROVIDER,
  name: 'Shopify',
  meta: {
    apiLabel: 'GraphQL Admin API',
    apiVersion: API_VERSION,
    // Released 2026-10-01; stable for 12 months, answers until the 16th.
    supportEndsAt: '2027-10-01T15:00:00Z',
    accessibleUntil: '2027-10-16T15:00:00Z',
    docsUrl: 'https://shopify.dev/docs/api/admin-graphql',
    changelogUrl: 'https://shopify.dev/changelog',
    changelogFeedUrl: 'https://shopify.dev/changelog/feed.xml',
    statusPageUrl: 'https://www.shopifystatus.com',
  },
  authMethods: [
    {
      id: 'client_credentials',
      label: 'Client ID and secret',
      kind: 'paste',
      available: () => true,
      fields: [
        { name: 'shopDomain', label: 'Store address', secret: false },
        { name: 'clientId', label: 'Client ID', secret: false },
        { name: 'clientSecret', label: 'Client secret', secret: true },
      ],
    },
    {
      id: 'access_token',
      label: 'Admin API access token',
      kind: 'paste',
      available: () => true,
      fields: [
        { name: 'shopDomain', label: 'Store address', secret: false },
        { name: 'accessToken', label: 'Admin API access token', secret: true },
      ],
    },
    {
      id: 'oauth',
      label: 'Install the SupaRank app',
      kind: 'oauth',
      available: () => oauth.available(),
      fields: [{ name: 'shopDomain', label: 'Store address', secret: false }],
    },
  ],
  capabilities: {
    categories: false,
    tags: true,
    authors: true,
    featuredImage: true,
    seo: 'native',
    bodyImages: 'upload',
    embeds: false,
    blogs: true,
  },
  verify,
  healthCheck,
  listDestinations,
  findExisting,
  upsertPost,
  goLive,
  getStatus,
  refreshCredentials,
  listApiVersions,
  oauth,
  // Helpers for tests and the monitor.
  normalizeShopDomain,
  verifyCallbackHmac,
  handleFor,
  API_VERSION,
  __setTestDeps,
  __resetTestDeps,
};
