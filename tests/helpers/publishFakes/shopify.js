/**
 * Fake Shopify (GraphQL Admin API + OAuth token endpoint) for the Publish
 * adapter tests. Built from pub/research/provider-shopify.md section 11.
 *
 * One http server impersonates every https://{shop}.myshopify.com. The shop
 * comes from a path prefix (/shops/{shop}/admin/...) or, without the prefix,
 * from the Host header. Point the adapter at it with
 *   PUBLISH_SHOPIFY_API_BASE = fake.apiBaseTemplate   (`${baseUrl}/shops/{shop}`)
 *
 * What it checks like Shopify does:
 *   - POST only on graphql.json (405), JSON content type (400), a known and
 *     unexpired X-Shopify-Access-Token (401), the version path (fall forward
 *     to the oldest stable version for retired ones).
 *   - Access scopes per root field (ACCESS_DENIED, HTTP 200, data null).
 *   - ArticleCreateInput / ArticleUpdateInput fields (unknown field = a
 *     top-level INVALID_VARIABLE error) and the userErrors of the research
 *     validation list (BLANK, AUTHOR_FIELD_REQUIRED, AMBIGUOUS_*, NOT_FOUND,
 *     TAKEN, INVALID_PUBLISH_DATE, INVALID_TYPE, UPLOAD_FAILED, TOO_LONG).
 *   - A leaky bucket per token (2000 points, 100 points/s) and
 *     extensions.cost on every answer.
 *   - The client credentials, authorization code and refresh grants with
 *     the documented error strings.
 *
 * Fault modes (setMode(mode, { times, op })): ok, invalid_auth, forbidden,
 * non_expiring, ip_allowlist, rate_limited (429 + Retry-After), throttled,
 * access_denied, server_error, internal_error, html_waf, not_found,
 * bad_request, plan_frozen (402), locked (423), schema_error,
 * contract_changed, deprecation, version_mismatch. `times` limits the mode
 * to that many GraphQL calls; `op` limits it to calls that use that root
 * field (for example 'articleCreate').
 */

const http = require('node:http');
const crypto = require('node:crypto');

const ACCESSIBLE_VERSIONS = ['2026-01', '2026-04', '2026-07', '2026-10', '2027-01', 'unstable'];
const OLDEST_STABLE = '2026-01';
const INVALID_TOKEN = { errors: '[API] Invalid API key or access token (unrecognized login or wrong password)' };
const BUCKET_MAX = 2000;
const RESTORE_RATE = 100;

const READ_CONTENT = ['read_content', 'write_content', 'read_online_store_pages', 'write_online_store_pages'];
const WRITE_CONTENT = ['write_content', 'write_online_store_pages'];
const SCOPE_RULES = {
  blogs: { any: READ_CONTENT, need: 'read_content' },
  articleTags: { any: READ_CONTENT, need: 'read_content' },
  articleAuthors: { any: READ_CONTENT, need: 'read_content' },
  article: { any: READ_CONTENT, need: 'read_content' },
  articles: { any: READ_CONTENT, need: 'read_content' },
  articleCreate: { any: WRITE_CONTENT, need: 'write_content' },
  articleUpdate: { any: WRITE_CONTENT, need: 'write_content' },
  articleDelete: { any: WRITE_CONTENT, need: 'write_content' },
  fileCreate: { any: ['write_files'], need: 'write_files' },
  stagedUploadsCreate: { any: ['write_files'], need: 'write_files' },
  nodes: { any: ['read_files', 'write_files'], need: 'read_files' },
};
const QUERY_ROOTS = ['shop', 'currentAppInstallation', 'publicApiVersions', 'blogs', 'articleTags', 'articleAuthors', 'articles', 'article', 'nodes'];
const MUTATION_ROOTS = ['articleCreate', 'articleUpdate', 'articleDelete', 'fileCreate', 'stagedUploadsCreate'];
const CREATE_FIELDS = ['blogId', 'title', 'author', 'body', 'summary', 'handle', 'image', 'isPublished', 'publishDate', 'tags', 'templateSuffix', 'metafields'];
const UPDATE_FIELDS = [...CREATE_FIELDS, 'redirectNewHandle'];
const METAFIELD_TYPES = ['single_line_text_field', 'multi_line_text_field', 'number_integer', 'number_decimal', 'boolean', 'json', 'url', 'date', 'date_time'];

const rand = (n = 16) => crypto.randomBytes(n).toString('hex');

function slugify(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 255);
}

/** Shopify's OAuth callback HMAC: hex HMAC-SHA256 of the sorted k=v&... without hmac. */
function signQuery(params, secret) {
  const msg = Object.keys(params)
    .filter((k) => k !== 'hmac' && k !== 'signature')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return crypto.createHmac('sha256', secret).update(msg).digest('hex');
}

function defaultShops() {
  const acme = {
    domain: 'acme-coffee.myshopify.com',
    id: 'gid://shopify/Shop/548380009',
    name: 'Acme Coffee',
    primaryDomain: { url: 'https://www.acmecoffee.com', host: 'www.acmecoffee.com', sslEnabled: true },
    ianaTimezone: 'America/New_York',
    blogs: [
      { id: 'gid://shopify/Blog/1008414248', title: 'Brewing guides', handle: 'brewing-guides', commentPolicy: 'MODERATED', templateSuffix: null },
      { id: 'gid://shopify/Blog/1008414249', title: 'Coffee news', handle: 'coffee-news', commentPolicy: 'CLOSED', templateSuffix: null },
    ],
    articles: new Map(),
    authors: ['Maya Lindqvist', 'Jordan Patel'],
    seedTags: ['Brewing guides', 'Coffee', 'pour-over'],
    redirects: [],
  };
  const empty = {
    domain: 'empty-shop.myshopify.com',
    id: 'gid://shopify/Shop/548380010',
    name: 'Empty Shop',
    primaryDomain: { url: 'https://empty-shop.myshopify.com', host: 'empty-shop.myshopify.com', sslEnabled: true },
    ianaTimezone: 'UTC',
    blogs: [],
    articles: new Map(),
    authors: [],
    seedTags: [],
    redirects: [],
  };
  return new Map([[acme.domain, acme], [empty.domain, empty]]);
}

function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-request-id': rand(8), ...headers });
  res.end(text);
}

const WAF_PAGE = '<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head>'
  + '<body><h1>Sorry, you have been blocked</h1><p>Cloudflare Ray ID: 8f2a1c</p></body></html>';

/** Parses `name: $var | "str" | 12 | true | ENUM` arguments of `root(...)`. */
function rootArgs(query, root, variables) {
  const re = new RegExp(`\\b${root}\\s*\\(([^)]*)\\)`);
  const m = re.exec(query);
  const out = {};
  if (!m) return out;
  const argRe = /(\w+)\s*:\s*(\$\w+|"(?:[^"\\]|\\.)*"|-?\d+|true|false|null|[A-Z_]+)/g;
  let a;
  while ((a = argRe.exec(m[1]))) {
    const raw = a[2];
    let v;
    if (raw.startsWith('$')) v = variables[raw.slice(1)];
    else if (raw.startsWith('"')) v = JSON.parse(raw);
    else if (/^-?\d+$/.test(raw)) v = Number(raw);
    else if (raw === 'true' || raw === 'false') v = raw === 'true';
    else if (raw === 'null') v = null;
    else v = raw;
    out[a[1]] = v;
  }
  return out;
}

function hasRoot(query, name) {
  // `nodes { ... }` is also the selection of every connection: only
  // `nodes(ids: ...)` is the root field.
  const opener = name === 'nodes' ? '\\(' : '[({]';
  return new RegExp(`\\b${name}\\s*${opener}`).test(query);
}

/** alias -> { namespace, key } for `alias: metafield(namespace: "x", key: "y")`. */
function metafieldAliases(query) {
  const out = [];
  const re = /(\w+)\s*:\s*metafield\(\s*namespace:\s*"([^"]+)"\s*,\s*key:\s*"([^"]+)"\s*\)/g;
  let m;
  while ((m = re.exec(query))) out.push({ alias: m[1], namespace: m[2], key: m[3] });
  return out;
}

async function start(options = {}) {
  const shops = defaultShops();
  const state = {
    mode: 'ok',
    modeTimes: Infinity,
    modeOp: null,
    shops,
    tokens: new Map(),      // token -> { shop, scopes, expiresAt (ms|null) }
    apps: new Map(),        // clientId -> { secret, orgShops: Set, installed: Set, scopes, redirectUris }
    codes: new Map(),       // code -> { shop, clientId, scopes, used }
    refreshTokens: new Map(),
    files: new Map(),       // gid -> { status, polls, url, alt, fail }
    staged: new Map(),      // id -> { bytes, mime }
    buckets: new Map(),
    nextId: 1051293783,
    readyAfterPolls: options.readyAfterPolls == null ? 1 : options.readyAfterPolls,
    bodyLimit: options.bodyLimit || 64 * 1024,
    now: () => Date.now(),
  };
  const requests = [];

  function issueToken(shop, scopes, { expiresIn = null, prefix = 'shpat_' } = {}) {
    const token = `${prefix}${rand(16)}`;
    state.tokens.set(token, { shop, scopes: [...scopes], expiresAt: expiresIn ? state.now() + expiresIn * 1000 : null });
    return token;
  }

  // Fixtures the tests use.
  const ACME = 'acme-coffee.myshopify.com';
  state.fixtures = {
    shop: ACME,
    fullToken: issueToken(ACME, ['read_content', 'write_content', 'write_files']),
    contentOnlyToken: issueToken(ACME, ['write_content']),
    readOnlyToken: issueToken(ACME, ['read_content']),
    emptyShopToken: issueToken('empty-shop.myshopify.com', ['write_content']),
    clientId: 'cc-acme-publisher',
    clientSecret: `secret-${rand(12)}`,
    otherOrgClientId: 'cc-other-org',
    notInstalledClientId: 'cc-not-installed',
    oauthClientId: 'oauth-public-app',
    oauthClientSecret: `oauth-secret-${rand(12)}`,
    oauthRedirectUri: 'https://app.suparank.test/api/publish/oauth/callback',
  };
  const fx = state.fixtures;
  state.apps.set(fx.clientId, { secret: fx.clientSecret, orgShops: new Set([ACME, 'empty-shop.myshopify.com']), installed: new Set([ACME, 'empty-shop.myshopify.com']), scopes: ['read_content', 'write_content', 'write_files'], redirectUris: [] });
  state.apps.set(fx.otherOrgClientId, { secret: fx.clientSecret, orgShops: new Set(), installed: new Set([ACME]), scopes: ['write_content'], redirectUris: [] });
  state.apps.set(fx.notInstalledClientId, { secret: fx.clientSecret, orgShops: new Set([ACME]), installed: new Set(), scopes: ['write_content'], redirectUris: [] });
  state.apps.set(fx.oauthClientId, { secret: fx.oauthClientSecret, orgShops: new Set(), installed: new Set([ACME]), scopes: ['write_content', 'write_files'], redirectUris: [fx.oauthRedirectUri], public: true });

  let baseUrl = '';

  // ── helpers ──────────────────────────────────────────────────────────────

  function nextGid(type) {
    state.nextId += 1;
    return `gid://shopify/${type}/${state.nextId}`;
  }

  function takeMode(rootFields) {
    if (state.mode === 'ok') return 'ok';
    if (state.modeOp && !rootFields.includes(state.modeOp)) return 'ok';
    const mode = state.mode;
    state.modeTimes -= 1;
    if (state.modeTimes <= 0) { state.mode = 'ok'; state.modeOp = null; state.modeTimes = Infinity; }
    return mode;
  }

  function charge(token, cost) {
    const now = state.now();
    const b = state.buckets.get(token) || { available: BUCKET_MAX, at: now };
    b.available = Math.min(BUCKET_MAX, b.available + ((now - b.at) / 1000) * RESTORE_RATE);
    b.at = now;
    const ok = b.available >= cost;
    if (ok) b.available -= cost;
    state.buckets.set(token, b);
    return { ok, available: Math.floor(b.available) };
  }

  function costExt(requested, actual, available) {
    return { cost: { requestedQueryCost: requested, actualQueryCost: actual, throttleStatus: { maximumAvailable: BUCKET_MAX, currentlyAvailable: available, restoreRate: RESTORE_RATE } } };
  }

  function articleJson(shop, a, query, mode) {
    const blog = shop.blogs.find((b) => b.id === a.blogId) || {};
    const out = {
      id: a.id,
      title: a.title,
      handle: a.handle,
      body: a.body,
      summary: a.summary,
      isPublished: a.isPublished,
      publishedAt: a.publishedAt,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
      tags: [...a.tags],
      templateSuffix: a.templateSuffix,
      author: { name: a.author.name },
      blog: { id: blog.id, handle: blog.handle, title: blog.title },
      image: a.image ? { url: a.image.url, altText: a.image.altText, width: 1600, height: 900 } : null,
    };
    for (const { alias, namespace, key } of metafieldAliases(query)) {
      const mf = a.metafields.get(`${namespace}.${key}`);
      out[alias] = mf ? { value: mf.value } : null;
    }
    if (mode === 'contract_changed') {
      // A renamed field: the adapter must notice, not guess.
      out.urlHandle = out.handle;
      delete out.handle;
    }
    return out;
  }

  function shopJson(shop, mode) {
    const out = {
      id: shop.id,
      name: shop.name,
      myshopifyDomain: shop.domain,
      primaryDomain: { ...shop.primaryDomain },
      ianaTimezone: shop.ianaTimezone,
      url: shop.primaryDomain.url,
    };
    if (mode === 'contract_changed') {
      out.primaryDomainV2 = out.primaryDomain;
      delete out.primaryDomain;
    }
    return out;
  }

  function validateInputFields(input, allowed, typeName, varName) {
    for (const k of Object.keys(input || {})) {
      if (!allowed.includes(k)) {
        return {
          message: `Variable $${varName} of type ${typeName}! was provided invalid value for ${k} (Field is not defined on ${typeName})`,
          extensions: { code: 'INVALID_VARIABLE', value: input, problems: [{ path: [k], explanation: `Field is not defined on ${typeName}` }] },
        };
      }
    }
    return null;
  }

  function articleUserErrors(shop, input, { isCreate, existing }) {
    const errs = [];
    const f = (field) => ['article', field];
    if (isCreate || input.title !== undefined) {
      if (!String(input.title || '').trim()) errs.push({ code: 'BLANK', field: f('title'), message: "Title can't be blank" });
    }
    if (isCreate || input.author !== undefined) {
      const a = input.author || {};
      if (a.name && a.userId) errs.push({ code: 'AMBIGUOUS_AUTHOR', field: f('author'), message: 'Can only specify one of name or userId' });
      else if (!a.name && !a.userId) errs.push({ code: 'AUTHOR_FIELD_REQUIRED', field: f('author'), message: 'Author is required' });
    }
    let blogId = existing ? existing.blogId : null;
    if (isCreate || input.blogId !== undefined) {
      if (!input.blogId) errs.push({ code: 'BLOG_REFERENCE_REQUIRED', field: f('blogId'), message: 'Must reference or create a blog when creating an article.' });
      else if (!shop.blogs.some((b) => b.id === input.blogId)) errs.push({ code: 'NOT_FOUND', field: f('blogId'), message: 'Blog not found' });
      else blogId = input.blogId;
    }
    if (input.handle !== undefined && input.handle !== null) {
      const handle = slugify(input.handle);
      const clash = [...shop.articles.values()].some((x) => x.blogId === blogId && x.handle === handle && (!existing || x.id !== existing.id));
      if (clash) errs.push({ code: 'TAKEN', field: f('handle'), message: 'Handle has already been taken' });
    }
    if (input.isPublished === true && input.publishDate && Date.parse(input.publishDate) > state.now()) {
      errs.push({ code: 'INVALID_PUBLISH_DATE', field: f('publishDate'), message: "Can't set isPublished to true and also set a future publish date." });
    }
    for (const [i, mf] of (input.metafields || []).entries()) {
      if (!METAFIELD_TYPES.includes(mf.type)) errs.push({ code: 'INVALID_TYPE', field: ['article', 'metafields', String(i), 'type'], message: 'Type is invalid' });
    }
    if (input.image && /fail/i.test(String(input.image.url || ''))) {
      errs.push({ code: 'UPLOAD_FAILED', field: ['article', 'image'], message: 'Image upload failed' });
    }
    if (input.body && Buffer.byteLength(String(input.body)) > state.bodyLimit) {
      errs.push({ code: 'TOO_LONG', field: f('body'), message: 'Body is too long (maximum is 64 KB)' });
    }
    return errs;
  }

  function applyArticleInput(a, input) {
    const now = new Date(state.now()).toISOString();
    if (input.title !== undefined) a.title = input.title;
    if (input.body !== undefined) a.body = input.body;
    if (input.summary !== undefined) a.summary = input.summary;
    if (input.author !== undefined) a.author = { name: input.author.name };
    if (input.tags !== undefined) a.tags = [...(input.tags || [])];
    if (input.templateSuffix !== undefined) a.templateSuffix = input.templateSuffix;
    if (input.blogId !== undefined) a.blogId = input.blogId;
    if (input.image !== undefined) {
      a.image = input.image ? {
        url: `https://cdn.shopify.com/s/files/1/0000/0001/articles/${String(input.image.url).split('/').pop().split('?')[0]}?v=${state.now()}`,
        altText: input.image.altText || null,
      } : null;
    }
    for (const mf of input.metafields || []) a.metafields.set(`${mf.namespace}.${mf.key}`, { type: mf.type, value: mf.value });
    if (input.isPublished !== undefined) {
      a.isPublished = !!input.isPublished;
      a.publishedAt = a.isPublished ? (input.publishDate || a.publishedAt || now) : null;
    }
    a.updatedAt = now;
  }

  function runArticleCreate(shop, vars, query, mode) {
    const args = rootArgs(query, 'articleCreate', vars);
    const input = args.article || {};
    const bad = validateInputFields(input, CREATE_FIELDS, 'ArticleCreateInput', 'article');
    if (bad) return { topError: bad };
    const errs = articleUserErrors(shop, input, { isCreate: true });
    if (errs.length) return { value: { article: null, userErrors: errs } };
    const now = new Date(state.now()).toISOString();
    const a = {
      id: nextGid('Article'),
      blogId: input.blogId,
      title: '', handle: slugify(input.handle || input.title), body: '', summary: null,
      author: { name: '' }, tags: [], isPublished: false, publishedAt: null,
      createdAt: now, updatedAt: now, templateSuffix: null, image: null, metafields: new Map(),
    };
    applyArticleInput(a, input);
    a.handle = slugify(input.handle || input.title);
    shop.articles.set(a.id, a);
    return { value: { article: articleJson(shop, a, query, mode), userErrors: [] } };
  }

  function runArticleUpdate(shop, vars, query, mode) {
    const args = rootArgs(query, 'articleUpdate', vars);
    const input = args.article || {};
    const bad = validateInputFields(input, UPDATE_FIELDS, 'ArticleUpdateInput', 'article');
    if (bad) return { topError: bad };
    const a = shop.articles.get(args.id);
    if (!a) return { value: { article: null, userErrors: [{ code: 'NOT_FOUND', field: ['id'], message: 'Article not found' }] } };
    const errs = articleUserErrors(shop, input, { isCreate: false, existing: a });
    if (errs.length) return { value: { article: null, userErrors: errs } };
    const oldHandle = a.handle;
    applyArticleInput(a, input);
    if (input.handle) {
      a.handle = slugify(input.handle);
      if (input.redirectNewHandle && oldHandle !== a.handle) shop.redirects.push({ from: oldHandle, to: a.handle });
    }
    return { value: { article: articleJson(shop, a, query, mode), userErrors: [] } };
  }

  function runFileCreate(vars, query) {
    const args = rootArgs(query, 'fileCreate', vars);
    const files = Array.isArray(args.files) ? args.files : [];
    if (files.length > 250) return { topError: { message: 'The input array size of 251 is greater than the maximum allowed of 250.', extensions: { code: 'MAX_INPUT_SIZE_EXCEEDED' } } };
    const userErrors = [];
    const out = [];
    files.forEach((f, i) => {
      const src = String(f.originalSource || '');
      if (!/^https?:\/\//.test(src)) {
        userErrors.push({ code: 'INVALID', field: ['files', String(i), 'originalSource'], message: 'Image URL is invalid' });
        return;
      }
      if (String(f.alt || '').length > 512) {
        userErrors.push({ code: 'ALT_VALUE_LIMIT_EXCEEDED', field: ['files', String(i), 'alt'], message: 'The alt value exceeds the maximum limit of 512 characters.' });
        return;
      }
      const stagedId = (/\/tmp\/([a-f0-9]+)\//.exec(src) || [])[1];
      const stagedMissing = stagedId && !(state.staged.get(stagedId) || {}).bytes;
      const id = nextGid('MediaImage');
      const name = (f.filename || src.split('/').pop().split('?')[0] || 'image.png').replace(/[^\w.-]/g, '');
      state.files.set(id, {
        status: 'UPLOADED', polls: 0, alt: f.alt || '',
        fail: /fail/i.test(src) || stagedMissing,
        url: `https://cdn.shopify.com/s/files/1/0000/0001/files/${name}?v=${state.now()}`,
      });
      out.push({ id, fileStatus: 'UPLOADED', alt: f.alt || '', createdAt: new Date(state.now()).toISOString() });
    });
    if (userErrors.length) return { value: { files: null, userErrors } };
    return { value: { files: out, userErrors: [] } };
  }

  function runStagedUploads(vars, query) {
    const args = rootArgs(query, 'stagedUploadsCreate', vars);
    const input = Array.isArray(args.input) ? args.input : [];
    const targets = input.map((t) => {
      const id = rand(8);
      state.staged.set(id, { bytes: null, mime: t.mimeType, filename: t.filename });
      return {
        url: `${baseUrl}/staged-uploads/${id}?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Signature=${rand(16)}`,
        resourceUrl: `https://shopify-staged-uploads.storage.googleapis.com/tmp/${id}/${encodeURIComponent(t.filename || 'image')}`,
        parameters: [{ name: 'content_type', value: t.mimeType }, { name: 'acl', value: 'private' }],
      };
    });
    return { value: { stagedTargets: targets, userErrors: [] } };
  }

  function runNodes(vars, query) {
    const args = rootArgs(query, 'nodes', vars);
    return {
      value: (args.ids || []).map((id) => {
        const f = state.files.get(id);
        if (!f) return null;
        f.polls += 1;
        if (f.status === 'UPLOADED') f.status = 'PROCESSING';
        if (f.polls >= state.readyAfterPolls) f.status = f.fail ? 'FAILED' : 'READY';
        return {
          __typename: 'MediaImage',
          id,
          fileStatus: f.status,
          image: f.status === 'READY' ? { url: f.url } : null,
          fileErrors: f.status === 'FAILED' ? [{ code: 'MEDIA_UNAVAILABLE', message: 'File could not be processed.' }] : [],
        };
      }),
    };
  }

  function runArticles(shop, vars, query, mode) {
    const args = rootArgs(query, 'articles', vars);
    const q = String(args.query || '');
    const filters = {};
    for (const part of q.split(/\s+AND\s+/i)) {
      const m = /^(\w+):(?:"([^"]*)"|'([^']*)'|(\S+))$/.exec(part.trim());
      if (m) filters[m[1]] = m[2] ?? m[3] ?? m[4];
    }
    let list = [...shop.articles.values()];
    if (filters.handle) list = list.filter((a) => a.handle === filters.handle);
    if (filters.blog_id) list = list.filter((a) => a.blogId.endsWith(`/${filters.blog_id}`));
    if (filters.tag) list = list.filter((a) => a.tags.includes(filters.tag));
    if (filters.published_status) list = list.filter((a) => (filters.published_status === 'published' ? a.isPublished : !a.isPublished));
    const first = Math.min(Number(args.first) || 10, 250);
    return { value: { nodes: list.slice(0, first).map((a) => articleJson(shop, a, query, mode)), pageInfo: { hasNextPage: list.length > first, endCursor: null } } };
  }

  function runQueryRoot(root, shop, token, vars, query, mode) {
    switch (root) {
      case 'shop': return { value: shopJson(shop, mode) };
      case 'currentAppInstallation': return { value: { accessScopes: token.scopes.map((handle) => ({ handle })) } };
      case 'publicApiVersions':
        return {
          value: [
            ...['2026-01', '2026-04', '2026-07', '2026-10'].map((v) => ({ handle: v, displayName: v === '2026-10' ? '2026-10 (Latest)' : v, supported: true })),
            { handle: '2027-01', displayName: '2027-01 (Release candidate)', supported: false },
            { handle: 'unstable', displayName: 'unstable', supported: false },
          ],
        };
      case 'blogs': {
        const args = rootArgs(query, 'blogs', vars);
        const first = Math.min(Number(args.first) || 10, 250);
        let list = [...shop.blogs];
        if (args.sortKey === 'TITLE') list.sort((a, b) => a.title.localeCompare(b.title));
        const nodes = list.slice(0, first).map((b) => ({
          ...b,
          articlesCount: { count: [...shop.articles.values()].filter((a) => a.blogId === b.id).length, precision: 'EXACT' },
        }));
        return { value: { nodes, pageInfo: { hasNextPage: list.length > first, endCursor: list.length > first ? rand(6) : null } } };
      }
      case 'articleTags': {
        const tags = new Set(shop.seedTags);
        for (const a of shop.articles.values()) a.tags.forEach((t) => tags.add(t));
        return { value: [...tags].sort((a, b) => a.localeCompare(b)) };
      }
      case 'articleAuthors': {
        const names = new Set(shop.authors);
        for (const a of shop.articles.values()) names.add(a.author.name);
        return { value: { nodes: [...names].map((name) => ({ name })) } };
      }
      case 'article': {
        const args = rootArgs(query, 'article', vars);
        const a = shop.articles.get(args.id);
        return { value: a ? articleJson(shop, a, query, mode) : null };
      }
      case 'articles': return runArticles(shop, vars, query, mode);
      case 'nodes': return runNodes(vars, query);
      default: return { value: null };
    }
  }

  function runMutationRoot(root, shop, vars, query, mode) {
    switch (root) {
      case 'articleCreate': return runArticleCreate(shop, vars, query, mode);
      case 'articleUpdate': return runArticleUpdate(shop, vars, query, mode);
      case 'articleDelete': {
        const args = rootArgs(query, 'articleDelete', vars);
        if (!shop.articles.delete(args.id)) return { value: { deletedArticleId: null, userErrors: [{ code: 'NOT_FOUND', field: ['id'], message: 'Article not found' }] } };
        return { value: { deletedArticleId: args.id, userErrors: [] } };
      }
      case 'fileCreate': return runFileCreate(vars, query);
      case 'stagedUploadsCreate': return runStagedUploads(vars, query);
      default: return { value: null };
    }
  }

  // ── endpoints ────────────────────────────────────────────────────────────

  function handleGraphql(req, res, shop, version, rawBody) {
    const served = ACCESSIBLE_VERSIONS.includes(version) ? version : OLDEST_STABLE;
    const headers = { 'x-shopify-api-version': served };
    if (req.method !== 'POST') return sendJson(res, 405, { errors: 'Method Not Allowed' }, headers);
    if (!/application\/json/i.test(req.headers['content-type'] || '')) {
      return sendJson(res, 400, { errors: { query: 'Required parameter missing or invalid' } }, headers);
    }
    let body;
    try { body = JSON.parse(rawBody.toString('utf8') || 'null'); } catch { body = null; }
    if (!body || typeof body.query !== 'string' || !body.query.trim()) {
      return sendJson(res, 400, { errors: { query: 'Required parameter missing or invalid' } }, headers);
    }
    const query = body.query;
    const vars = body.variables && typeof body.variables === 'object' ? body.variables : {};
    const isMutation = /^\s*mutation\b/.test(query);
    const roots = (isMutation ? MUTATION_ROOTS : QUERY_ROOTS).filter((r) => hasRoot(query, r));
    const entry = requests[requests.length - 1];
    if (entry) { entry.rootFields = roots; entry.operationName = body.operationName || null; }

    const tokenValue = req.headers['x-shopify-access-token'];
    const token = tokenValue && state.tokens.get(tokenValue);
    if (!token || token.shop !== shop.domain || (token.expiresAt && token.expiresAt <= state.now())) {
      return sendJson(res, 401, INVALID_TOKEN, headers);
    }

    const mode = takeMode(roots);
    if (mode === 'deprecation') {
      headers['x-shopify-api-deprecated-reason'] = 'Article.metafieldDefinitions';
      headers.deprecation = '@1798038000';
      headers.sunset = 'Sat, 16 Oct 2027 15:00:00 GMT';
    }
    if (mode === 'version_mismatch') headers['x-shopify-api-version'] = '2027-01';
    switch (mode) {
      case 'invalid_auth': return sendJson(res, 401, INVALID_TOKEN, headers);
      case 'forbidden': return sendJson(res, 403, { errors: '[API] This app blocks all Admin API requests made with its access tokens.' }, headers);
      case 'non_expiring': return sendJson(res, 403, { errors: 'Non-expiring access tokens are no longer accepted for the Admin API. Use an expiring offline access token.' }, headers);
      case 'ip_allowlist': return sendJson(res, 403, { errors: '[API] This request was blocked by the IP allowlist of this app.' }, headers);
      case 'rate_limited': return sendJson(res, 429, { errors: 'Exceeded 2 calls per second for api client. Reduce request rates to resume uninterrupted service.' }, { ...headers, 'retry-after': '7' });
      case 'server_error': return sendJson(res, 500, { errors: 'Internal Server Error' }, headers);
      case 'not_found': return sendJson(res, 404, { errors: 'Not Found' }, headers);
      case 'bad_request': return sendJson(res, 400, { errors: { query: 'Required parameter missing or invalid' } }, headers);
      case 'plan_frozen': return sendJson(res, 402, { errors: "This shop's plan does not have access to this feature" }, headers);
      case 'locked': return sendJson(res, 423, { errors: 'This shop is unavailable' }, headers);
      case 'html_waf':
        res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cf-mitigated': 'challenge', ...headers });
        res.end(WAF_PAGE);
        return undefined;
      case 'throttled':
        return sendJson(res, 200, { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED', documentation: 'https://shopify.dev/api/usage/rate-limits' } }], extensions: costExt(352, 0, 0) }, headers);
      case 'access_denied':
        return sendJson(res, 200, { data: null, errors: [{ message: `Access denied for ${roots[0] || 'articleCreate'} field. Required access: \`write_content\` access scope.`, extensions: { code: 'ACCESS_DENIED', documentation: 'https://shopify.dev/api/usage/access-scopes' }, path: [roots[0] || 'articleCreate'] }] }, headers);
      case 'internal_error':
        return sendJson(res, 200, { errors: [{ message: 'Internal error. Looks like something went wrong on our end.', extensions: { code: 'INTERNAL_SERVER_ERROR', requestId: rand(8) } }] }, headers);
      case 'schema_error':
        return sendJson(res, 200, { errors: [{ message: "Field 'isPublished' doesn't exist on type 'Article'", locations: [{ line: 1, column: 80 }], path: ['query', 'article', 'isPublished'], extensions: { code: 'undefinedField', typeName: 'Article', fieldName: 'isPublished' } }] }, headers);
      default: break;
    }

    // Scopes first, like Shopify: a missing scope fails the whole operation.
    for (const r of roots) {
      const rule = SCOPE_RULES[r];
      if (rule && !rule.any.some((s) => token.scopes.includes(s))) {
        return sendJson(res, 200, { data: null, errors: [{ message: `Access denied for ${r} field. Required access: \`${rule.need}\` access scope.`, extensions: { code: 'ACCESS_DENIED', documentation: 'https://shopify.dev/api/usage/access-scopes' }, path: [r] }] }, headers);
      }
    }

    const requested = roots.reduce((n, r) => n + (isMutation ? 10 : (Number(rootArgs(query, r, vars).first) || 1)), 0) || 1;
    const bucket = charge(tokenValue, requested);
    if (!bucket.ok) {
      return sendJson(res, 200, { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }], extensions: costExt(requested, 0, bucket.available) }, headers);
    }

    const data = {};
    for (const r of roots) {
      const out = isMutation ? runMutationRoot(r, shop, vars, query, mode) : runQueryRoot(r, shop, token, vars, query, mode);
      if (out.topError) return sendJson(res, 200, { errors: [out.topError] }, headers);
      data[r] = out.value;
    }
    return sendJson(res, 200, { data, extensions: costExt(requested, requested, bucket.available) }, headers);
  }

  function parseForm(req, raw) {
    const ct = req.headers['content-type'] || '';
    const text = raw.toString('utf8');
    if (/application\/json/i.test(ct)) {
      try { return JSON.parse(text || '{}'); } catch { return null; }
    }
    if (/application\/x-www-form-urlencoded/i.test(ct)) return Object.fromEntries(new URLSearchParams(text));
    return null;
  }

  function oauthError(res, status, code, description) {
    return sendJson(res, status, { error: code, error_description: description });
  }

  function handleToken(req, res, shop, raw) {
    if (req.method !== 'POST') return sendJson(res, 405, { errors: 'Method Not Allowed' });
    const form = parseForm(req, raw);
    if (!form) return oauthError(res, 400, 'invalid_request', 'Unsupported content type.');
    const app = state.apps.get(form.client_id);
    const grant = form.grant_type || (form.code ? 'authorization_code' : '');

    if (grant === 'client_credentials') {
      if (form.client_assertion) return oauthError(res, 400, 'invalid_request', 'Client assertions are not supported by this fake.');
      if (!app) return oauthError(res, 400, 'application_cannot_be_found', 'Oauth error application_cannot_be_found: The application cannot be found.');
      if (form.client_secret !== app.secret) return oauthError(res, 401, 'invalid_client', 'Client authentication failed.');
      if (!app.orgShops.has(shop.domain)) return oauthError(res, 400, 'shop_not_permitted', 'Oauth error shop_not_permitted: Client credentials cannot be performed on this shop.');
      if (!app.installed.has(shop.domain)) return oauthError(res, 400, 'app_not_installed', 'Oauth error app_not_installed: The app is not installed on this shop.');
      const token = issueToken(shop.domain, app.scopes, { expiresIn: 86399 });
      return sendJson(res, 200, { access_token: token, scope: app.scopes.join(','), expires_in: 86399 });
    }

    if (grant === 'authorization_code') {
      if (!app || form.client_secret !== app.secret) return oauthError(res, 401, 'invalid_client', 'Client authentication failed.');
      const c = state.codes.get(form.code);
      if (!c || c.used || c.shop !== shop.domain || c.clientId !== form.client_id) {
        return oauthError(res, 400, 'invalid_request', 'The authorization code was not found or was already used.');
      }
      c.used = true;
      const expiring = String(form.expiring) === '1';
      const token = issueToken(shop.domain, c.scopes, { expiresIn: expiring ? 3600 : null });
      const body = { access_token: token, scope: c.scopes.join(',') };
      if (expiring) {
        const rt = `shprt_${rand(16)}`;
        state.refreshTokens.set(rt, { shop: shop.domain, clientId: form.client_id, scopes: c.scopes, active: true });
        Object.assign(body, { expires_in: 3600, refresh_token: rt, refresh_token_expires_in: 7776000 });
      }
      return sendJson(res, 200, body);
    }

    if (grant === 'refresh_token') {
      if (!app || form.client_secret !== app.secret) return oauthError(res, 401, 'invalid_client', 'Client authentication failed.');
      const r = state.refreshTokens.get(form.refresh_token);
      if (!r || !r.active || r.shop !== shop.domain) {
        return oauthError(res, 401, 'invalid_request', 'This request requires an active refresh_token');
      }
      r.active = false;
      const rt = `shprt_${rand(16)}`;
      state.refreshTokens.set(rt, { ...r, active: true });
      const token = issueToken(shop.domain, r.scopes, { expiresIn: 3600 });
      return sendJson(res, 200, { access_token: token, scope: r.scopes.join(','), expires_in: 3600, refresh_token: rt, refresh_token_expires_in: 7776000 });
    }

    return oauthError(res, 400, 'unsupported_grant_type', 'The grant type is not supported.');
  }

  function handleAuthorize(req, res, shop, url) {
    const p = url.searchParams;
    const app = state.apps.get(p.get('client_id'));
    if (!app) return sendJson(res, 400, { errors: 'Invalid client_id' });
    if (!app.redirectUris.includes(p.get('redirect_uri'))) return sendJson(res, 400, { errors: 'The redirect_uri is not whitelisted' });
    const code = rand(16);
    state.codes.set(code, { shop: shop.domain, clientId: p.get('client_id'), scopes: app.scopes, used: false });
    const params = { code, shop: shop.domain, state: p.get('state') || '', timestamp: String(Math.floor(state.now() / 1000)) };
    params.hmac = signQuery(params, app.secret);
    const target = new URL(p.get('redirect_uri'));
    for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
    res.writeHead(302, { location: target.toString() });
    res.end();
    return undefined;
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://fake.local');
      let path = url.pathname;
      let shopDomain = String(req.headers.host || '').split(':')[0].toLowerCase();
      const prefixed = /^\/shops\/([^/]+)(\/.*)$/.exec(path);
      if (prefixed) { shopDomain = decodeURIComponent(prefixed[1]).toLowerCase(); path = prefixed[2]; }
      let parsedBody = null;
      try { parsedBody = /json/i.test(req.headers['content-type'] || '') ? JSON.parse(raw.toString('utf8') || 'null') : null; } catch { parsedBody = null; }
      if (!parsedBody && /x-www-form-urlencoded/i.test(req.headers['content-type'] || '')) parsedBody = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
      requests.push({ method: req.method, path, shop: shopDomain, query: Object.fromEntries(url.searchParams), headers: { ...req.headers }, body: parsedBody, bytes: raw.length });

      const staged = /^\/staged-uploads\/([a-f0-9]+)$/.exec(url.pathname);
      if (staged) {
        const entry = state.staged.get(staged[1]);
        if (!entry || req.method !== 'PUT') return sendJson(res, 403, { error: 'AccessDenied' });
        entry.bytes = raw;
        entry.contentType = req.headers['content-type'] || null;
        res.writeHead(200, { 'content-length': '0' });
        return res.end();
      }

      const shop = state.shops.get(shopDomain);
      if (!shop) return sendJson(res, 404, { errors: 'Not Found' });
      const gql = /^\/admin\/api\/([^/]+)\/graphql\.json$/.exec(path);
      if (gql) return handleGraphql(req, res, shop, gql[1], raw);
      if (path === '/admin/oauth/access_token') return handleToken(req, res, shop, raw);
      if (path === '/admin/oauth/authorize' && req.method === 'GET') return handleAuthorize(req, res, shop, url);
      return sendJson(res, 404, { errors: 'Not Found' });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    port,
    apiBaseTemplate: `${baseUrl}/shops/{shop}`,
    state,
    requests,
    /** setMode('throttled', { times: 1, op: 'articleCreate' }). */
    setMode(mode, { times, op } = {}) {
      state.mode = mode || 'ok';
      state.modeTimes = Number.isFinite(times) && times > 0 ? times : Infinity;
      state.modeOp = op || null;
    },
    reset() {
      state.mode = 'ok';
      state.modeTimes = Infinity;
      state.modeOp = null;
      state.buckets.clear();
      requests.length = 0;
    },
    issueToken,
    expireToken(token) {
      const t = state.tokens.get(token);
      if (t) t.expiresAt = state.now() - 1000;
    },
    article(id) {
      for (const shop of state.shops.values()) if (shop.articles.has(id)) return shop.articles.get(id);
      return null;
    },
    graphqlRequests() {
      return requests.filter((r) => /graphql\.json$/.test(r.path));
    },
    signQuery,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

module.exports = { start, signQuery, ACCESSIBLE_VERSIONS };
