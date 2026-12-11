/**
 * Webflow adapter (pub/SPEC.md section 4, D6, D7, D11-D13; research
 * pub/research/provider-webflow.md).
 *
 * Webflow has no built-in blog: a "post" is an item of a CMS collection. On
 * connect we pick the blog collection (a RichText field plus name/slug) and
 * map its fields by type and name (body, summary, SEO title, meta
 * description, main image, image alt, publish date). The map keeps field ids
 * AND slugs: fieldData is keyed by slug, ids let us follow a rename.
 *
 * Writes:
 *   draft   POST /collections/:id/items/insert (staged, isDraft true)
 *   live    POST /collections/:id/items/live (create and publish in one call)
 *   update  PATCH /collections/:id/items/:id (staged) or .../items/:id/live
 *   goLive  POST /collections/:id/items/publish (202 with errors[] to check)
 * Webflow returns no URL. The live URL is https://<domain>/<collection
 * slug>/<item slug>, always with the slug Webflow sends back (duplicates get
 * a suffix).
 *
 * Images: the main image goes by public URL ({ url, alt }, Webflow downloads
 * it). Body images are uploaded to the site's Assets (two steps: Webflow then
 * S3) when the token can, else they keep the public SupaRank URL with a
 * warning. A failed image never fails the publish (D12).
 *
 * Nothing here logs or returns the token. Error messages come from
 * errors.js or are built from scrubbed provider text.
 */

const crypto = require('crypto');
const cheerio = require('cheerio');
const { PublishError, CODES, scrubSecrets } = require('../errors');
const httpc = require('../http');
const signals = require('../signals');

const PROVIDER = 'webflow';
const API_VERSION = 'v2';
const DEFAULT_API_BASE = 'https://api.webflow.com/v2';
const EU_API_BASE = 'https://api.eu.webflow.com/v2';
const DEFAULT_AUTH_BASE = 'https://webflow.com';
// Least privilege (Webflow Marketplace rule): only scopes an endpoint we call needs.
// GET /token/introspect needs none; /token/authorized_by is never called.
const OAUTH_SCOPES = ['sites:read', 'cms:read', 'cms:write', 'assets:write'];
const REQUIRED_SCOPES = ['sites:read', 'cms:read', 'cms:write'];
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024; // Webflow's image limit
const MAX_WARNINGS = 10;
const MAX_COLLECTION_PROBES = 6;

// Ecommerce collections show up in the collection list; never publish there.
const ECOMMERCE_SLUGS = new Set(['product', 'products', 'category', 'categories', 'sku', 'skus']);
const BLOG_SLUG_RE = /^(blog|blogs|posts?|articles?|news|journal|insights|resources|stories)$/i;
const BLOG_NAME_RE = /blog|post|article|news|journal|insight|stor(y|ies)/i;

const MSG = {
  tokenFormat: 'This does not look like a Webflow API token. Copy the whole token, then try again.',
  missingScope: (what) => `The Webflow token is missing a permission: ${what}. Create a new token with those permissions, then try again.`,
  scopeRefused: 'Webflow refused this action because the token is missing a permission. Create a new token with CMS read and write, then connect again.',
  noSite: 'This Webflow token does not cover any site. Create the token from the site settings, then try again.',
  siteNotCovered: 'This Webflow token does not cover that site. Check the site ID, then try again.',
  manySites: 'This Webflow sign-in covers several sites. Enter the site ID of the one to connect.',
  noBlog: 'We could not find a blog collection on this Webflow site. Add a collection with a rich text field, then try again.',
  collectionGone: 'The Webflow collection for posts was not found. Connect the site again to pick a collection.',
  bodyFieldGone: 'The body field of the Webflow collection was removed or renamed. Connect the site again to map the fields.',
  required: (name) => `The Webflow field "${name}" is required, and SupaRank does not fill it. Make the field optional in Webflow, then try again.`,
  oauthClient: 'The Webflow app settings on this server are not valid. Contact support.',
  notLive: 'Webflow did not publish the post.',
};

const WARN = {
  noFeaturedField: 'This Webflow collection has no image field, so the featured image was not sent.',
  featuredNoUrl: 'The featured image has no public address, so it was not sent.',
  featuredRefused: 'Webflow could not import the featured image, so it was left out.',
  noSeoTitle: 'This Webflow collection has no SEO title field, so the SEO title was not sent.',
  noMetaDescription: 'This Webflow collection has no meta description field, so the meta description was not sent.',
  bodyImagesLinked: 'Some body images link to SupaRank because they could not be uploaded to Webflow.',
  bodyImagesNoScope: 'Body images link to SupaRank because the Webflow token cannot upload assets.',
  imageSkipped: (reason) => `An image was left out. ${reason || 'It could not be read.'}`,
  table: 'A table was sent as a list. Webflow rich text has no tables.',
  code: 'A code block was sent as plain text. Webflow does not accept code blocks from the API.',
  embed: 'An embed was sent as a link. Webflow rich text does not accept embeds from the API.',
  details: 'A toggle block was sent as plain paragraphs.',
  bodyEmpty: 'Webflow saved the post without its body. Open the post in Webflow and check the content.',
  imagesDropped: 'Webflow dropped some images from the body. Open the post in Webflow and check the images.',
  draftOverLive: 'The post is still live. Webflow keeps these changes as a draft until you publish them.',
  truncated: (name) => `The text for the Webflow field "${name}" was too long, so it was shortened.`,
  slugTaken: 'Another Webflow item already uses this slug, so the post kept its current slug.',
};

// ─── small helpers ────────────────────────────────────────────────────────

function env(name) {
  return String(process.env[name] || '').trim();
}

function oauthAvailable() {
  return !!(env('WEBFLOW_CLIENT_ID') && env('WEBFLOW_CLIENT_SECRET'));
}

function authBase() {
  return String(httpc.urlOverride('PUBLISH_WEBFLOW_AUTH_BASE', DEFAULT_AUTH_BASE) || DEFAULT_AUTH_BASE).replace(/\/+$/, '');
}

function hasBaseOverride() {
  return !!env('PUBLISH_WEBFLOW_API_BASE');
}

/** The v2 API base for a region. A test / ops override wins for both regions. */
function apiBaseFor(region) {
  if (hasBaseOverride()) return httpc.apiBase(PROVIDER, DEFAULT_API_BASE);
  return region === 'eu' ? EU_API_BASE : DEFAULT_API_BASE;
}

/** https://api.webflow.com/v2 -> https://api.webflow.com (OAuth token endpoint host). */
function apiOrigin(base) {
  return String(base).replace(/\/v2$/, '');
}

function escText(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v) {
  return typeof v === 'string' ? v : '';
}

function noop() {}

function ctxOf(ctx) {
  const c = ctx || {};
  return {
    connectionId: c.connectionId || null,
    log: typeof c.log === 'function' ? c.log : noop,
    markRemoteWrite: typeof c.markRemoteWrite === 'function' ? c.markRemoteWrite : noop,
    now: typeof c.now === 'function' ? c.now : () => new Date(),
  };
}

function nowIso(c) {
  const n = c.now();
  return (n instanceof Date ? n : new Date(n)).toISOString();
}

function warnList() {
  const list = [];
  return {
    add(msg) { if (msg && !list.includes(msg) && list.length < MAX_WARNINGS) list.push(msg); },
    list,
  };
}

/** Lowercase a-z, 0-9 and hyphens, the slug form Webflow keeps. */
function cleanSlug(input) {
  const s = String(input || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 200)
    .replace(/-+$/g, '');
  return s;
}

function parseScopes(raw) {
  if (Array.isArray(raw)) return raw.map(String).map((s) => s.trim()).filter(Boolean);
  return String(raw || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

/** cms:write covers cms:read, sites:write covers sites:read. */
function hasScope(scopes, scope) {
  if (!Array.isArray(scopes)) return false;
  if (scopes.includes(scope)) return true;
  const [area, level] = scope.split(':');
  return level === 'read' && scopes.includes(`${area}:write`);
}

const SCOPE_LABELS = { 'sites:read': 'Sites read', 'cms:read': 'CMS read', 'cms:write': 'CMS write' };

/** The stored token. CORE may pass the credentials opened or still sealed. */
function tokenOf(conn) {
  let creds = conn && conn.credentials;
  if (typeof creds === 'string' && creds) {
    // eslint-disable-next-line global-require
    creds = require('../credentials').open(creds);
  }
  const token = isObj(creds) ? str(creds.token).trim() : '';
  if (!token) throw new PublishError(CODES.AUTH_FAILED, undefined, { provider: PROVIDER, detail: { reason: 'no_token' } });
  return token;
}

function settingsOf(conn) {
  const s = conn && conn.settings;
  if (!s) return {};
  return typeof s.toObject === 'function' ? s.toObject() : s;
}

function sessionFor(conn, ctx) {
  const settings = settingsOf(conn);
  return {
    token: tokenOf(conn),
    base: apiBaseFor(settings.region),
    connectionId: (ctx && ctx.connectionId) || (conn && (conn._id || conn.id)) || null,
  };
}

// ─── API calls and classification ─────────────────────────────────────────

/**
 * One Data API call. `template` is the path with :name placeholders (it is
 * also the signals endpoint, so it never carries real ids).
 */
async function api(session, method, template, { params = {}, query, json } = {}) {
  const path = template.replace(/:(\w+)/g, (_, k) => encodeURIComponent(String(params[k] == null ? '' : params[k])));
  const qs = query ? `?${new URLSearchParams(query).toString()}` : '';
  const res = await httpc.providerFetch(PROVIDER, `${session.base}${path}${qs}`, {
    method,
    json,
    headers: { authorization: `Bearer ${session.token}` },
    endpoint: `${method} /${API_VERSION}${template}`,
    connectionId: session.connectionId ? String(session.connectionId) : undefined,
  });
  res.endpoint = `${method} /${API_VERSION}${template}`;
  return res;
}

const PLAN_RE = /\bplan\b/i;
const PLAN_HINT_RE = /upgrade|not (?:available|supported|included)|limit|paid/i;

/** Webflow's validation details ([{ param, description }] or strings) as one short line. */
function detailsLine(j) {
  if (!j || !Array.isArray(j.details) || !j.details.length) return '';
  const first = j.details[0];
  let line = '';
  if (typeof first === 'string') line = first;
  else if (isObj(first)) {
    const param = str(first.param || first.field || first.path);
    const desc = str(first.description || first.message || first.msg);
    line = param && desc ? `${param.replace(/^fieldData\./, '')}: ${desc}` : (desc || param);
  }
  return scrubSecrets(line).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}

function routeRemoved(j) {
  return isObj(j) && (j.name === 'RouteNotFoundError' || j.errorEnum === 'RouteNotFound'
    || (isObj(j.meta) && j.meta.code === 'RouteNotFound'));
}

/**
 * The PublishError for a failed (or unusable) response. Webflow specific
 * codes first, then the shared classifier.
 */
function failure(res, session, { publishing = false, notFoundMessage } = {}) {
  const base = { provider: PROVIDER, providerStatus: res.status };
  const j = isObj(res.json) ? res.json : null;
  const code = j && typeof j.code === 'string' ? j.code : '';
  const said = httpc.providerMessage(res);

  // The legacy router answers removed routes with { msg, code: 404, name }.
  if (res.status === 404 && routeRemoved(j)) {
    signals.recordDrift(PROVIDER, { endpoint: res.endpoint, missing: ['route'], connectionId: idStr(session) });
    return new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, { ...base, detail: { reason: 'route_not_found' } });
  }
  if (code === 'unsupported_version') {
    signals.recordDrift(PROVIDER, { endpoint: res.endpoint, missing: ['version'], connectionId: idStr(session) });
    return new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, { ...base, detail: { reason: 'unsupported_version' } });
  }
  if (res.status === 403 && j) {
    if (code === 'missing_scopes' || code === 'insufficient_permissions') {
      return new PublishError(CODES.FORBIDDEN, MSG.scopeRefused, { ...base, detail: { reason: code } });
    }
    if ((publishing && code === 'forbidden') || (PLAN_RE.test(said) && PLAN_HINT_RE.test(said))) {
      return new PublishError(CODES.PLAN_REQUIRED, undefined, { ...base, detail: { reason: 'plan', providerMessage: said || null } });
    }
  }
  if ([400, 409, 422].includes(res.status) && j) {
    if (PLAN_RE.test(said) && PLAN_HINT_RE.test(said)) {
      return new PublishError(CODES.PLAN_REQUIRED, undefined, { ...base, detail: { reason: 'plan', providerMessage: said || null } });
    }
    const detail = detailsLine(j);
    const text = [said, detail].filter(Boolean).join(' ').replace(/[.\s]+$/, '');
    if (text) {
      return new PublishError(CODES.VALIDATION, `Webflow did not accept the post. Webflow said: ${text}.`, {
        ...base, detail: { providerMessage: said || null, field: detail || null, code: code || null },
      });
    }
  }
  if (res.status === 404 && notFoundMessage) {
    return new PublishError(CODES.NOT_FOUND, notFoundMessage, base);
  }
  const err = httpc.classifyHttp(PROVIDER, res);
  if (err) return err;
  // A 2xx without a JSON object we can read.
  signals.recordDrift(PROVIDER, { endpoint: res.endpoint, missing: ['body'], connectionId: idStr(session) });
  return new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, { ...base, detail: { reason: 'no_json' } });
}

function idStr(session) {
  return session && session.connectionId ? String(session.connectionId) : undefined;
}

/** The JSON object of a 2xx response, or throws the classified error. */
function okJson(res, session, opts) {
  if (res.ok && isObj(res.json)) return res.json;
  throw failure(res, session, opts);
}

/** Throws UNEXPECTED_RESPONSE (and records drift) when a field we rely on is missing. */
function requireShape(obj, checks, res, session) {
  const missing = checks.filter(([, ok]) => !ok(obj)).map(([path]) => path);
  if (!missing.length) return;
  signals.recordDrift(PROVIDER, { endpoint: res.endpoint, missing, connectionId: idStr(session) });
  throw new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, {
    provider: PROVIDER, providerStatus: res.status, detail: { reason: 'shape', missing },
  });
}

const isStr = (k) => (o) => isObj(o) && typeof o[k] === 'string' && o[k].length > 0;
const isArr = (k) => (o) => isObj(o) && Array.isArray(o[k]);

const ITEM_SHAPE = [
  ['id', isStr('id')],
  ['fieldData', (o) => isObj(o) && isObj(o.fieldData)],
  ['fieldData.slug', (o) => isObj(o) && isObj(o.fieldData) && typeof o.fieldData.slug === 'string' && !!o.fieldData.slug],
];

const FIELD_SHAPE = [
  ['fields', isArr('fields')],
  ['fields[].slug', (o) => isObj(o) && Array.isArray(o.fields) && o.fields.every((f) => isObj(f) && typeof f.slug === 'string')],
  ['fields[].type', (o) => isObj(o) && Array.isArray(o.fields) && o.fields.every((f) => isObj(f) && typeof f.type === 'string')],
  ['slug', isStr('slug')],
];

// ─── discovery (verify, OAuth, destinations) ──────────────────────────────

async function introspect(session) {
  const res = await api(session, 'GET', '/token/introspect');
  const j = okJson(res, session);
  requireShape(j, [['authorization', (o) => isObj(o.authorization)]], res, session);
  const a = j.authorization;
  const to = isObj(a.authorizedTo) ? a.authorizedTo : {};
  return {
    scopes: parseScopes(a.scope),
    siteIds: Array.isArray(to.siteIds) ? to.siteIds.map(String) : [],
    workspaceIds: Array.isArray(to.workspaceIds) ? to.workspaceIds.map(String) : [],
    rateLimit: Number.isFinite(Number(a.rateLimit)) ? Number(a.rateLimit) : null,
    grantType: str(a.grantType) || null,
  };
}

function checkScopes(scopes) {
  const missing = REQUIRED_SCOPES.filter((s) => !hasScope(scopes, s));
  if (!missing.length) return;
  throw new PublishError(CODES.FORBIDDEN, MSG.missingScope(missing.map((s) => SCOPE_LABELS[s] || s).join(', ')), {
    provider: PROVIDER, detail: { reason: 'missing_scopes', missing },
  });
}

/** Which site to connect: the one asked for, or the only one the token covers. */
async function pickSiteId(session, info, wanted) {
  let ids = info.siteIds;
  if (!ids.length) {
    // Workspace-wide grants list no sites; ask Webflow which ones we can see.
    const res = await api(session, 'GET', '/sites');
    const j = okJson(res, session);
    requireShape(j, [['sites', isArr('sites')]], res, session);
    ids = j.sites.filter((s) => isObj(s) && s.id).map((s) => String(s.id));
  }
  if (wanted) {
    if (ids.length && !ids.includes(wanted)) {
      throw new PublishError(CODES.VALIDATION, MSG.siteNotCovered, { provider: PROVIDER, detail: { reason: 'site_not_covered' } });
    }
    return wanted;
  }
  if (!ids.length) throw new PublishError(CODES.VALIDATION, MSG.noSite, { provider: PROVIDER, detail: { reason: 'no_site' } });
  if (ids.length > 1) throw new PublishError(CODES.VALIDATION, MSG.manySites, { provider: PROVIDER, detail: { reason: 'many_sites' } });
  return ids[0];
}

function domainHost(d) {
  const raw = str(isObj(d) ? (d.url || d.name || d.domain) : d).trim().toLowerCase();
  if (!raw) return '';
  try {
    return new URL(/^https?:\/\//.test(raw) ? raw : `https://${raw}`).host;
  } catch {
    return '';
  }
}

/**
 * The public origin of the site. Webflow does not say which custom domain
 * is canonical (research 3.2, UNVERIFIED): a domain flagged default or
 * primary wins if Webflow ever sends such a flag, then the www. entry, then
 * the first one, then <shortName>.webflow.io.
 */
function pickDomain(site, domains, region) {
  const list = (Array.isArray(domains) ? domains : []).filter((d) => domainHost(d));
  const flagged = list.find((d) => isObj(d) && (d.isDefault === true || d.default === true || d.isPrimary === true || d.primary === true));
  const www = list.find((d) => domainHost(d).startsWith('www.'));
  const chosen = flagged || www || list[0];
  if (chosen) return `https://${domainHost(chosen)}`;
  const short = cleanSlug(site.shortName);
  if (!short) return null;
  return `https://${short}.${region === 'eu' ? 'eu.webflow.io' : 'webflow.io'}`;
}

/** Locale folder of the primary locale ("/en"), usually empty. */
function localePrefix(site) {
  const primary = isObj(site.locales) && isObj(site.locales.primary) ? site.locales.primary : null;
  const sub = primary ? str(primary.subdirectory).trim().replace(/^\/+|\/+$/g, '') : '';
  return sub ? `/${sub}` : '';
}

async function loadSite(session, siteId) {
  const res = await api(session, 'GET', '/sites/:id', { params: { id: siteId } });
  const site = okJson(res, session, { notFoundMessage: MSG.siteNotCovered });
  requireShape(site, [['id', isStr('id')]], res, session);
  let domains = site.customDomains;
  if (!Array.isArray(domains)) {
    const dres = await api(session, 'GET', '/sites/:id/custom_domains', { params: { id: siteId } });
    const dj = okJson(dres, session);
    requireShape(dj, [['customDomains', isArr('customDomains')]], dres, session);
    domains = dj.customDomains;
  }
  return { site, domains };
}

async function listCollections(session, siteId) {
  const res = await api(session, 'GET', '/sites/:id/collections', { params: { id: siteId } });
  const j = okJson(res, session);
  requireShape(j, [
    ['collections', isArr('collections')],
    ['collections[].id', (o) => o.collections.every((c) => isObj(c) && typeof c.id === 'string')],
  ], res, session);
  return j.collections;
}

async function loadCollection(session, collectionId) {
  const res = await api(session, 'GET', '/collections/:id', { params: { id: collectionId } });
  const col = okJson(res, session, { notFoundMessage: MSG.collectionGone });
  requireShape(col, FIELD_SHAPE, res, session);
  return col;
}

function isEcommerce(c) {
  const slug = str(c.slug).toLowerCase();
  const name = str(c.displayName).toLowerCase();
  return ECOMMERCE_SLUGS.has(slug) || ['products', 'categories', 'skus', 'product', 'sku'].includes(name);
}

/** Higher is more blog like (slug first, then the name). */
function blogRank(c) {
  let r = 0;
  if (BLOG_SLUG_RE.test(str(c.slug))) r += 4;
  if (BLOG_NAME_RE.test(str(c.displayName)) || BLOG_NAME_RE.test(str(c.singularName))) r += 2;
  return r;
}

const fieldText = (f) => `${str(f.slug)} ${str(f.displayName)}`.toLowerCase();
const editable = (f) => f.isEditable !== false;

function ref(f) {
  return f ? { id: str(f.id) || null, slug: f.slug, type: f.type, displayName: str(f.displayName) || f.slug } : null;
}

/**
 * Map our article parts to the collection's fields by type and name
 * (research 3.8). Every entry keeps the field id, slug and type.
 */
function buildFieldMap(fields) {
  const pool = (Array.isArray(fields) ? fields : []).filter((f) => isObj(f) && f.slug && editable(f)
    && f.slug !== 'name' && f.slug !== 'slug');
  const used = new Set();
  const take = (f) => { if (f) used.add(f.slug); return ref(f); };
  const free = (type) => pool.filter((f) => f.type === type && !used.has(f.slug));
  const first = (list, re) => list.find((f) => re.test(fieldText(f)));

  const rich = free('RichText');
  const body = take(first(rich, /body|content|article|post/) || rich[0]);
  if (!body) return null;

  const plain = () => free('PlainText');
  const seoTitle = take(first(plain(), /(seo|meta|og)[\s_-]*title|title[\s_-]*(seo|meta|tag)/));
  const metaDescription = take(first(plain(), /(seo|meta|og)[\s_-]*desc|desc\w*[\s_-]*(seo|meta)/));
  const summary = take(first(plain(), /summary|excerpt|intro|teaser|description|subtitle/)
    || first(free('RichText'), /summary|excerpt|intro|teaser/));
  const images = free('Image');
  const mainImage = take(first(images, /main|hero|featured|cover|thumbnail|header|image/) || images[0]);
  const mainImageAlt = mainImage ? take(first(plain(), /\balt\b|alt[\s_-]*text|image[\s_-]*alt/)) : null;
  const dates = free('DateTime');
  const publishDate = take(first(dates, /publish|posted|release/) || first(dates, /date/));
  return { body, summary, seoTitle, metaDescription, mainImage, mainImageAlt, publishDate };
}

/** The blog collection: most blog like first, and it must have a RichText field. */
async function chooseBlogCollection(session, collections) {
  const candidates = collections.filter((c) => isObj(c) && c.id && !isEcommerce(c))
    .map((c, i) => ({ c, i, rank: blogRank(c) }))
    .sort((a, b) => b.rank - a.rank || a.i - b.i)
    .slice(0, MAX_COLLECTION_PROBES);
  for (const { c } of candidates) {
    // eslint-disable-next-line no-await-in-loop
    const full = await loadCollection(session, c.id);
    const fieldMap = buildFieldMap(full.fields);
    if (fieldMap) return { collection: full, fieldMap };
  }
  return null;
}

/** Everything verify and the OAuth exchange share once a token is known. */
async function discover(session, { siteId: wanted, region, info: known }) {
  const info = known || await introspect(session);
  checkScopes(info.scopes);
  const siteId = await pickSiteId(session, info, wanted);
  const { site, domains } = await loadSite(session, siteId);
  const collections = await listCollections(session, siteId);
  const blog = await chooseBlogCollection(session, collections);
  if (!blog) throw new PublishError(CODES.VALIDATION, MSG.noBlog, { provider: PROVIDER, detail: { reason: 'no_blog_collection' } });
  const siteUrl = pickDomain(site, domains, region);
  if (!siteUrl) {
    signals.recordDrift(PROVIDER, { endpoint: 'GET /v2/sites/:id', missing: ['shortName'], connectionId: idStr(session) });
    throw new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, { provider: PROVIDER, detail: { reason: 'no_domain' } });
  }
  const name = str(site.displayName) || str(site.shortName) || 'Webflow site';
  return {
    siteUrl,
    siteKey: String(site.id),
    name: name.slice(0, 120),
    account: { id: String(site.id), label: name.slice(0, 200), webflowSiteId: String(site.id), workspaceId: str(site.workspaceId) || null },
    settings: {
      siteId: String(site.id),
      shortName: str(site.shortName) || null,
      region: region === 'eu' ? 'eu' : 'us',
      localePrefix: localePrefix(site),
      collectionId: String(blog.collection.id),
      collectionSlug: str(blog.collection.slug),
      collectionName: str(blog.collection.displayName) || null,
      fieldMap: blog.fieldMap,
    },
    detected: {
      apiVersion: API_VERSION,
      platformVersion: null,
      capabilities: {
        rateLimit: info.rateLimit,
        grantType: info.grantType,
        assetsUpload: hasScope(info.scopes, 'assets:write'),
        collections: collections.length,
      },
    },
    scopes: info.scopes,
    tokenExpiresAt: null,
  };
}

function validToken(token) {
  return typeof token === 'string' && /^[A-Za-z0-9._~+/=-]{16,512}$/.test(token);
}

/** connect with a pasted site token (or an OAuth token on reconnect). */
async function verify(input, ctx) {
  const c = ctxOf(ctx);
  const fields = isObj(input && input.fields) ? input.fields : (input || {});
  const token = str(fields.token).trim();
  const siteId = str(fields.siteId).trim() || null;
  if (!validToken(token)) {
    throw new PublishError(CODES.INVALID_CREDENTIALS_FORMAT, MSG.tokenFormat, { provider: PROVIDER });
  }
  if (siteId && !/^[A-Za-z0-9_-]{6,64}$/.test(siteId)) {
    throw new PublishError(CODES.INVALID_CREDENTIALS_FORMAT, undefined, { provider: PROVIDER });
  }
  let region = 'us';
  let session = { token, base: apiBaseFor(region), connectionId: c.connectionId };
  let info = null;
  try {
    info = await introspect(session);
  } catch (err) {
    // EU-hosted workspaces have their own API host and tokens (research 2.1).
    if (!(err && err.code === CODES.AUTH_FAILED) || hasBaseOverride()) throw err;
    region = 'eu';
    session = { token, base: apiBaseFor(region), connectionId: c.connectionId };
  }
  c.log('verify', `region ${region}`);
  const found = await discover(session, { siteId, region, info });
  const method = (input && input.method) === 'oauth' ? 'oauth' : 'site_token';
  return { ...found, credentials: { token, kind: method } };
}

async function healthCheck(conn, ctx) {
  try {
    const session = sessionFor(conn, ctx);
    const settings = settingsOf(conn);
    const info = await introspect(session);
    checkScopes(info.scopes);
    if (settings.siteId && info.siteIds.length && !info.siteIds.includes(String(settings.siteId))) {
      return { ok: false, code: CODES.AUTH_FAILED, message: MSG.siteNotCovered };
    }
    if (settings.collectionId) {
      const col = await loadCollection(session, settings.collectionId);
      const resolved = resolveFieldMap(settingsOf(conn).fieldMap, col.fields);
      if (!resolved.body) return { ok: false, code: CODES.VALIDATION, message: MSG.bodyFieldGone };
    }
    return {
      ok: true,
      detected: { apiVersion: API_VERSION, capabilities: { rateLimit: info.rateLimit, assetsUpload: hasScope(info.scopes, 'assets:write') } },
    };
  } catch (err) {
    if (err && err.name === 'PublishError') return { ok: false, code: err.code, message: err.message };
    return { ok: false, code: CODES.UPSTREAM, message: 'The check could not finish. Try again in a few minutes.' };
  }
}

async function listDestinations(conn, ctx) {
  const session = sessionFor(conn, ctx);
  const settings = settingsOf(conn);
  const collections = await listCollections(session, settings.siteId || conn.siteKey);
  let fields = [];
  if (settings.collectionId) {
    const col = await loadCollection(session, settings.collectionId);
    fields = col.fields.filter(isObj).map((f) => ({
      id: str(f.id) || null, slug: f.slug, displayName: str(f.displayName) || f.slug, type: f.type, isRequired: f.isRequired === true,
    }));
  }
  return {
    collections: collections.filter((col) => isObj(col) && col.id && !isEcommerce(col))
      .map((col) => ({ id: String(col.id), name: str(col.displayName) || str(col.slug), slug: str(col.slug) })),
    fields,
    collectionId: settings.collectionId || null,
  };
}

// ─── items ────────────────────────────────────────────────────────────────

/**
 * The stored map against the current schema: a field is found by id first
 * (follows a slug rename), then by slug. Missing fields come back null.
 */
function resolveFieldMap(map, fields) {
  const out = {};
  const list = Array.isArray(fields) ? fields.filter(isObj) : [];
  for (const key of ['body', 'summary', 'seoTitle', 'metaDescription', 'mainImage', 'mainImageAlt', 'publishDate']) {
    const want = map && map[key];
    if (!want) { out[key] = null; continue; }
    const wantSlug = typeof want === 'string' ? want : want.slug;
    const wantId = typeof want === 'string' ? null : want.id;
    const f = (wantId && list.find((x) => x.id === wantId)) || list.find((x) => x.slug === wantSlug);
    out[key] = f ? ref(f) : null;
  }
  return out;
}

function liveUrl(conn, settings, collectionSlug, itemSlug) {
  const origin = String(conn.siteUrl || '').replace(/\/+$/, '');
  if (!origin || !collectionSlug || !itemSlug) return null;
  const prefix = str(settings.localePrefix);
  return `${origin}${prefix}/${encodeURIComponent(collectionSlug)}/${encodeURIComponent(itemSlug)}`;
}

/** Webflow's Designer CMS view for the site (UNVERIFIED deep link format). */
function editUrlFor(settings) {
  const short = cleanSlug(settings.shortName);
  return short ? `https://${short}.design.webflow.com/?workflow=cms` : 'https://webflow.com/dashboard';
}

function isPublished(item) {
  return !!(item && item.lastPublished) && item.isArchived !== true;
}

async function getItem(session, collectionId, itemId) {
  const res = await api(session, 'GET', '/collections/:cid/items/:iid', { params: { cid: collectionId, iid: itemId } });
  if (res.status === 404 && !routeRemoved(res.json)) return null;
  const item = okJson(res, session);
  requireShape(item, ITEM_SHAPE, res, session);
  return item;
}

/** The live copy (its slug is the one on the site), or null when not live. */
async function getLiveItem(session, collectionId, itemId) {
  const res = await api(session, 'GET', '/collections/:cid/items/:iid/live', { params: { cid: collectionId, iid: itemId } });
  if (res.status === 404 && !routeRemoved(res.json)) return null;
  const item = okJson(res, session);
  requireShape(item, ITEM_SHAPE, res, session);
  return item;
}

/** Items whose fieldData[key] is exactly `value` (the list filter, checked by hand too). */
async function findByField(session, collectionId, key, value) {
  const res = await api(session, 'GET', '/collections/:cid/items', { params: { cid: collectionId }, query: { [key]: value, limit: '100', offset: '0' } });
  const j = okJson(res, session);
  requireShape(j, [['items', isArr('items')]], res, session);
  // The filters are documented, but match by hand in case one is ignored.
  return j.items.filter((it) => isObj(it) && isObj(it.fieldData) && it.fieldData[key] === value);
}

function msOf(value) {
  if (value == null || value === '') return null;
  const t = value instanceof Date ? value.getTime() : (typeof value === 'number' ? value : Date.parse(String(value)));
  return Number.isFinite(t) ? t : null;
}

/** Created no later than `until` (ms; null = no bound). */
function madeBy(item, until) {
  return until === null || msOf(item.createdOn) <= until;
}

/**
 * The item created at or after `since` (ms): the newest one created no later
 * than `until` (ms or null), else the newest; null when none.
 */
function newestSince(items, since, until = null) {
  const fresh = items.filter((it) => msOf(it.createdOn) !== null && msOf(it.createdOn) >= since);
  fresh.sort((a, b) => msOf(b.createdOn) - msOf(a.createdOn));
  return fresh.find((it) => madeBy(it, until)) || fresh[0] || null;
}

/** Status, URL and slug of an item as the site shows it. */
async function describeItem(session, conn, settings, collectionSlug, item) {
  if (isPublished(item)) {
    const live = await getLiveItem(session, settings.collectionId, item.id);
    if (live) {
      const slug = live.fieldData.slug;
      return { remoteStatus: 'published', slug, url: liveUrl(conn, settings, collectionSlug, slug) };
    }
  }
  return { remoteStatus: 'draft', slug: str(item.fieldData && item.fieldData.slug) || null, url: null };
}

async function collectionSlugFor(session, settings) {
  if (settings.collectionSlug) return settings.collectionSlug;
  const col = await loadCollection(session, settings.collectionId);
  return col.slug;
}

function requireCollection(settings) {
  if (!settings.collectionId) {
    throw new PublishError(CODES.NOT_FOUND, MSG.collectionGone, { provider: PROVIDER, detail: { reason: 'no_collection' } });
  }
}

/**
 * The item of a record (D14): by remoteId, else by slug, else by name. A
 * slug or name match is ours only when Webflow created it at or after
 * `createdAfter` (the first attempt of the send): an older item belongs to
 * the site and is never adopted, so a retry cannot overwrite it. Without
 * `createdAfter` no slug or name match is adopted. The name finds our own
 * item when Webflow gave it a suffixed slug because the slug was taken.
 * A slug or name match created no later than `createdBefore` (when the
 * send's last write ended, if known) says so with createdAfterChecked, so
 * CORE may update it even when it is live (a create in publish mode whose
 * answer was lost). One created later is not vouched for: CORE never takes
 * over such a live item.
 */
async function findExisting(conn, { remoteId, slug, title, createdAfter, createdBefore } = {}, ctx) {
  const session = sessionFor(conn, ctx);
  const settings = settingsOf(conn);
  requireCollection(settings);
  let item = null;
  if (remoteId) item = await getItem(session, settings.collectionId, String(remoteId));
  const byId = !!item;
  const since = msOf(createdAfter);
  const until = msOf(createdBefore);
  if (!item && since !== null && slug) {
    item = newestSince(await findByField(session, settings.collectionId, 'slug', cleanSlug(slug) || String(slug)), since, until);
  }
  const name = String(title || '').trim();
  if (!item && since !== null && name) {
    item = newestSince(await findByField(session, settings.collectionId, 'name', name), since, until);
  }
  if (!item) return null;
  const collectionSlug = await collectionSlugFor(session, settings);
  const d = await describeItem(session, conn, settings, collectionSlug, item);
  const out = { remoteId: String(item.id), remoteStatus: d.remoteStatus, url: d.url, editUrl: editUrlFor(settings), slug: d.slug };
  if (!byId && madeBy(item, until)) out.createdAfterChecked = true;
  return out;
}

async function getStatus(conn, remoteId, ctx) {
  const session = sessionFor(conn, ctx);
  const settings = settingsOf(conn);
  requireCollection(settings);
  const item = await getItem(session, settings.collectionId, String(remoteId));
  if (!item) return { exists: false, remoteStatus: 'unknown', url: null, editUrl: null };
  const collectionSlug = await collectionSlugFor(session, settings);
  const d = await describeItem(session, conn, settings, collectionSlug, item);
  return { exists: true, remoteStatus: d.remoteStatus, url: d.url, editUrl: editUrlFor(settings), slug: d.slug };
}

/**
 * Publish a staged item. Publish Items answers 202 even when an item failed,
 * so the id must be in publishedItemIds (research 4.2b).
 */
async function publishItem(session, collectionId, itemId) {
  const res = await api(session, 'POST', '/collections/:cid/items/publish', {
    params: { cid: collectionId }, json: { itemIds: [itemId] },
  });
  const j = okJson(res, session, { publishing: true });
  requireShape(j, [['publishedItemIds', isArr('publishedItemIds')]], res, session);
  if (j.publishedItemIds.map(String).includes(String(itemId))) return;
  const errs = Array.isArray(j.errors) ? j.errors.map((e) => (typeof e === 'string' ? e : str(e && e.message))).filter(Boolean) : [];
  const said = scrubSecrets(errs.join(' ')).replace(/\s+/g, ' ').trim().slice(0, 300);
  if (/not found/i.test(said)) throw new PublishError(CODES.NOT_FOUND, undefined, { provider: PROVIDER, providerStatus: res.status });
  if (PLAN_RE.test(said) && PLAN_HINT_RE.test(said)) throw new PublishError(CODES.PLAN_REQUIRED, undefined, { provider: PROVIDER, providerStatus: res.status });
  throw new PublishError(CODES.VALIDATION, said ? `${MSG.notLive} Webflow said: ${said.replace(/[.\s]+$/, '')}.` : MSG.notLive, {
    provider: PROVIDER, providerStatus: res.status, detail: { reason: 'publish_errors' },
  });
}

async function goLive(conn, remoteId, ctx) {
  const c = ctxOf(ctx);
  const session = sessionFor(conn, ctx);
  const settings = settingsOf(conn);
  requireCollection(settings);
  const col = await loadCollection(session, settings.collectionId);
  c.markRemoteWrite();
  c.log('publish', 'items/publish');
  await publishItem(session, settings.collectionId, String(remoteId));
  const live = await getLiveItem(session, settings.collectionId, String(remoteId));
  if (!live) {
    signals.recordDrift(PROVIDER, { endpoint: 'GET /v2/collections/:cid/items/:iid/live', missing: ['live item'], connectionId: idStr(session) });
    throw new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, { provider: PROVIDER, detail: { reason: 'not_live_after_publish' } });
  }
  const slug = live.fieldData.slug;
  return {
    remoteId: String(remoteId), remoteStatus: 'published', url: liveUrl(conn, settings, col.slug, slug),
    editUrl: editUrlFor(settings), slug, warnings: [], mediaMap: undefined,
  };
}

// ─── body HTML for the RichText field ─────────────────────────────────────

/** Local stand in for images.finalizeHtml (used only when that module is missing). */
function localFinalize(html, map) {
  const $ = cheerio.load(String(html || ''), null, false);
  $('img').each((_, el) => {
    const src = String($(el).attr('src') || '');
    if (!/^sr-img:/.test(src)) return;
    const entry = map[src];
    if (entry && entry.url) {
      $(el).attr('src', entry.url);
      if (typeof entry.alt === 'string') $(el).attr('alt', entry.alt);
      return;
    }
    const fig = $(el).closest('figure');
    (fig.length ? fig : $(el)).remove();
  });
  return $.html();
}

function finalizeTokens(html, map) {
  let finalize = null;
  try {
    // eslint-disable-next-line global-require
    finalize = require('../images').finalizeHtml;
  } catch {
    finalize = null;
  }
  return typeof finalize === 'function' ? finalize(html, map) : localFinalize(html, map);
}

/**
 * Webflow RichText keeps a small set of elements (research section 7):
 * code blocks are emptied, tables and embeds are not native. Convert them to
 * markup the field keeps, and use Webflow's own figure markup for images.
 */
function toWebflowHtml(html, warn) {
  const $ = cheerio.load(String(html || ''), null, false);

  $('h1').each((_, el) => { el.tagName = 'h2'; el.name = 'h2'; });
  $('nav').remove();
  $('hr').remove();
  $('[style]').removeAttr('style');

  $('pre').each((_, el) => {
    const code = $(el).text().replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    const lines = code.split('\n').map(escText);
    $(el).replaceWith(code.trim() ? `<p><code>${lines.join('<br>')}</code></p>` : '');
    warn.add(WARN.code);
  });

  $('table').each((_, el) => {
    const t = $(el);
    const caption = t.find('caption').first().text().trim();
    let headRow = t.find('thead tr').first();
    let rows = t.find('tbody tr').toArray();
    if (!headRow.length) {
      const all = t.find('tr').toArray();
      if (all.length && $(all[0]).children('th').length) { headRow = $(all[0]); rows = all.slice(1); } else rows = all;
    }
    const headCells = headRow.length ? headRow.children('th,td').toArray() : [];
    const heads = headCells.map((c) => ($(c).text().trim() ? $(c).html().trim() : ''));
    const items = rows.map((r) => {
      const cells = $(r).children('th,td').toArray().map((c) => $(c).html().trim());
      const parts = cells.map((cell, i) => (heads[i] ? `<strong>${heads[i]}:</strong> ${cell}` : cell));
      return parts.some((p) => p) ? `<li>${parts.join('; ')}</li>` : '';
    }).filter(Boolean);
    const out = `${caption ? `<p><strong>${escText(caption)}</strong></p>` : ''}${items.length ? `<ul>${items.join('')}</ul>` : ''}`;
    t.replaceWith(out);
    warn.add(WARN.table);
  });

  $('iframe').each((_, el) => {
    const src = String($(el).attr('src') || '');
    $(el).replaceWith(/^https:\/\//i.test(src) ? `<p><a href="${escText(src).replace(/"/g, '&quot;')}">${escText(src)}</a></p>` : '');
    warn.add(WARN.embed);
  });

  $('details').each((_, el) => {
    const d = $(el);
    const summary = d.children('summary').first();
    const title = summary.length ? summary.html().trim() : '';
    summary.remove();
    const rest = d.html().trim();
    d.replaceWith(`${title ? `<p><strong>${title}</strong></p>` : ''}${rest ? `<p>${rest}</p>` : ''}`);
    warn.add(WARN.details);
  });

  $('figure').each((_, el) => {
    const fig = $(el);
    const img = fig.find('img').first();
    if (!img.length) {
      const text = fig.text().trim();
      fig.replaceWith(text ? `<p>${escText(text)}</p>` : '');
      return;
    }
    const src = String(img.attr('src') || '');
    const alt = String(img.attr('alt') || '');
    const cap = fig.find('figcaption').first().text().trim();
    const wrapper = fig.parent('div');
    const html2 = `<figure class="w-richtext-figure-type-image w-richtext-align-center"><div><img src="${src.replace(/"/g, '&quot;')}" alt="${escText(alt).replace(/"/g, '&quot;')}"></div>${cap ? `<figcaption>${escText(cap)}</figcaption>` : ''}</figure>`;
    // render.js wraps aligned images in a bare div; Webflow wants the figure on top.
    const onlyChild = wrapper.length && wrapper.contents().toArray()
      .every((n) => n === el || (n.type === 'text' && !String(n.data || '').trim()));
    if (onlyChild) wrapper.replaceWith(html2);
    else fig.replaceWith(html2);
  });

  $('img').each((_, el) => {
    for (const a of ['width', 'height', 'loading', 'decoding', 'fetchpriority', 'srcset', 'sizes']) $(el).removeAttr(a);
  });
  return $.html();
}

function countImages(html) {
  return (String(html || '').match(/<img\b/gi) || []).length;
}

// ─── images ───────────────────────────────────────────────────────────────

async function publicUrlOf(image, resolved) {
  if (resolved && typeof resolved.publicUrl === 'string' && /^https?:\/\//i.test(resolved.publicUrl)) return resolved.publicUrl;
  if (image && typeof image.ensurePublicUrl === 'function') {
    try {
      const u = await image.ensurePublicUrl();
      if (typeof u === 'string' && /^https?:\/\//i.test(u)) return u;
    } catch { /* no public URL */ }
  }
  return null;
}

async function safeResolve(image) {
  try {
    const r = await image.resolve();
    return isObj(r) ? r : { skipped: true };
  } catch (err) {
    return { skipped: true, reason: null };
  }
}

/** S3 upload targets come from Webflow; in production only https S3 hosts are used. */
function uploadUrlAllowed(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return false; }
  if (u.username || u.password) return false;
  if (process.env.NODE_ENV !== 'production') return u.protocol === 'https:' || u.protocol === 'http:';
  return u.protocol === 'https:' && /(^|\.)amazonaws\.com$/i.test(u.hostname);
}

/**
 * Two step Assets upload (research section 6): register the file with its
 * MD5, then POST the bytes to the presigned S3 form. Returns the hosted URL
 * and asset id. Throws on any failure (the caller falls back to the URL).
 */
async function uploadAsset(session, siteId, resolved) {
  const bytes = Buffer.isBuffer(resolved.bytes) ? resolved.bytes : Buffer.from(resolved.bytes);
  const fileName = (str(resolved.filename) || 'image').replace(/[^\w.-]+/g, '-').slice(-90);
  const fileHash = crypto.createHash('md5').update(bytes).digest('hex');
  const res = await api(session, 'POST', '/sites/:id/assets', { params: { id: siteId }, json: { fileName, fileHash, size: bytes.length } });
  const j = okJson(res, session);
  requireShape(j, [
    ['id', isStr('id')],
    ['uploadUrl', isStr('uploadUrl')],
    ['uploadDetails', (o) => isObj(o.uploadDetails)],
    ['hostedUrl', (o) => typeof o.hostedUrl === 'string' || typeof o.assetUrl === 'string'],
  ], res, session);
  if (!uploadUrlAllowed(j.uploadUrl)) throw new Error('upload target not allowed');
  const form = new FormData();
  for (const [k, v] of Object.entries(j.uploadDetails)) if (v != null) form.append(k, String(v));
  // S3 browser POST: the file must be the last field.
  form.append('file', new Blob([bytes], { type: str(resolved.mime) || 'application/octet-stream' }), fileName);
  const up = await httpc.providerFetch(PROVIDER, j.uploadUrl, {
    method: 'POST', body: form, expectJson: false, endpoint: 'POST s3:/upload', timeoutMs: 60000,
  });
  if (!up.ok) throw new Error(`upload failed ${up.status}`);
  return { remoteId: String(j.id), url: String(j.hostedUrl || j.assetUrl) };
}

/**
 * Body images: token -> { url, alt } for finalizeHtml. Uploads to Webflow
 * Assets when allowed, reusing earlier uploads (mediaMap, keyed by sha256 of
 * the bytes); otherwise the public SupaRank URL with a warning. New uploads
 * go into `mediaMap` as they happen, so an error later still carries them.
 */
async function prepareBodyImages(session, conn, payload, mediaMap, warn, c) {
  const settings = settingsOf(conn);
  const scopes = Array.isArray(conn.scopes) ? conn.scopes : null;
  const canUpload = settings.uploadImages !== false && (!scopes || !scopes.length || hasScope(scopes, 'assets:write'));
  if (settings.uploadImages !== false && !canUpload && (payload.images || []).length) warn.add(WARN.bodyImagesNoScope);
  const map = {};
  let uploadsWork = canUpload;
  for (const image of Array.isArray(payload.images) ? payload.images : []) {
    if (!image || !image.token) continue;
    // eslint-disable-next-line no-await-in-loop
    const r = await safeResolve(image);
    if (r.skipped) {
      warn.add(WARN.imageSkipped(r.reason));
      map[image.token] = null;
      continue;
    }
    const alt = typeof image.alt === 'string' ? image.alt : undefined;
    const hasBytes = r.bytes && r.bytes.length;
    const key = hasBytes ? crypto.createHash('sha256').update(r.bytes).digest('hex') : null;
    if (key && isObj(mediaMap[key]) && mediaMap[key].url) {
      map[image.token] = { url: mediaMap[key].url, alt };
      continue;
    }
    if (uploadsWork && hasBytes && r.bytes.length <= MAX_UPLOAD_BYTES) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const asset = await uploadAsset(session, settings.siteId || conn.siteKey, r);
        mediaMap[key] = asset;
        map[image.token] = { url: asset.url, alt };
        continue;
      } catch (err) {
        // A missing permission will not fix itself for the next image.
        if (err && (err.code === CODES.FORBIDDEN || err.code === CODES.AUTH_FAILED)) uploadsWork = false;
        c.log('image', 'asset upload failed, using the public address');
      }
    }
    // eslint-disable-next-line no-await-in-loop
    const url = await publicUrlOf(image, r);
    if (url) {
      map[image.token] = { url, alt };
      if (settings.uploadImages !== false) warn.add(WARN.bodyImagesLinked);
    } else {
      map[image.token] = null;
      warn.add(WARN.imageSkipped(null));
    }
  }
  return map;
}

// ─── fieldData ────────────────────────────────────────────────────────────

/** A text value in the form the field type wants, cut to its max length. */
function textValue(field, text, schemaField, warn) {
  let v = String(text);
  if (field.type === 'RichText') return `<p>${escText(v)}</p>`;
  const max = schemaField && isObj(schemaField.validations) ? Number(schemaField.validations.maxLength) : NaN;
  if (Number.isFinite(max) && max > 0 && v.length > max) {
    v = v.slice(0, max);
    warn.add(WARN.truncated(field.displayName || field.slug));
  }
  return v;
}

/**
 * The item already has this slug, or the one Webflow made from it at create
 * when it was taken: the slug plus "-" and 5 hex characters (research 16).
 */
function sameSlug(current, wanted) {
  if (!current || !wanted) return false;
  if (current === wanted) return true;
  return current.startsWith(`${wanted}-`) && /^[0-9a-f]{5}$/.test(current.slice(wanted.length + 1));
}

function buildFieldData({ payload, fields, schema, bodyHtml, featured, isCreate, existingSlug, warn, c }) {
  const bySlug = new Map((schema.fields || []).filter(isObj).map((f) => [f.slug, f]));
  const name = String(payload.title || '').trim() || 'Untitled';
  const nameField = bySlug.get('name');
  const fd = { name: textValue({ type: 'PlainText', slug: 'name', displayName: 'Name' }, name, nameField, warn) };
  // On an update a missing slug keeps the remote one: a new slug breaks
  // links. An unchanged one is left out too: sending back the slug Webflow
  // suffixed at create is refused as "not unique".
  const slug = cleanSlug(payload.slug) || (isCreate ? (cleanSlug(name) || `post-${Date.now().toString(36)}`) : '');
  if (slug && !(!isCreate && sameSlug(existingSlug, slug))) fd.slug = slug;
  fd[fields.body.slug] = bodyHtml;
  const put = (key, text, warnWhenMissing) => {
    const v = typeof text === 'string' ? text.trim() : '';
    if (!v) return;
    const f = fields[key];
    if (!f) { if (warnWhenMissing) warn.add(warnWhenMissing); return; }
    fd[f.slug] = textValue(f, v, bySlug.get(f.slug), warn);
  };
  put('summary', payload.excerpt);
  // Without an SEO title field the template shows the name, so only a
  // different SEO title is worth a warning.
  const seoTitle = String(payload.seoTitle || '').trim();
  put('seoTitle', seoTitle || name, seoTitle && seoTitle !== name ? WARN.noSeoTitle : null);
  put('metaDescription', payload.metaDescription, payload.metaDescription ? WARN.noMetaDescription : null);
  if (featured) {
    if (fields.mainImage) {
      fd[fields.mainImage.slug] = featured.alt ? { url: featured.url, alt: featured.alt } : { url: featured.url };
      if (fields.mainImageAlt && featured.alt) fd[fields.mainImageAlt.slug] = featured.alt;
    } else {
      warn.add(WARN.noFeaturedField);
    }
  }
  if (fields.publishDate && (payload.publishedAt || isCreate)) {
    const at = payload.publishedAt ? new Date(payload.publishedAt) : null;
    fd[fields.publishDate.slug] = at && !Number.isNaN(at.getTime()) ? at.toISOString() : nowIso(c);
  }
  return fd;
}

/** Required fields we do not fill: a clear error naming the field, before any write. */
function checkRequired(schema, fieldData) {
  for (const f of (schema.fields || []).filter(isObj)) {
    if (f.isRequired !== true || f.slug === 'name' || f.slug === 'slug') continue;
    const v = fieldData[f.slug];
    const empty = v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
    if (empty) {
      throw new PublishError(CODES.VALIDATION, MSG.required(str(f.displayName) || f.slug), {
        provider: PROVIDER, detail: { reason: 'required_field', field: f.slug },
      });
    }
  }
}

async function featuredImage(payload, warn) {
  const img = payload.featuredImage;
  if (!img || typeof img.resolve !== 'function') return null;
  const r = await safeResolve(img);
  if (r.skipped) { warn.add(WARN.imageSkipped(r.reason)); return null; }
  const url = await publicUrlOf(img, r);
  if (!url) { warn.add(WARN.featuredNoUrl); return null; }
  return { url, alt: typeof img.alt === 'string' && img.alt.trim() ? img.alt.trim() : '' };
}

/** A 400 that blames the image field: Webflow could not fetch the URL. */
function imageRefused(err, fields) {
  if (!err || err.code !== CODES.VALIDATION || !fields.mainImage) return false;
  const d = err.detail || {};
  const text = `${d.field || ''} ${d.providerMessage || ''} ${err.message}`;
  return text.includes(fields.mainImage.slug) || /image|file/i.test(text);
}

// ─── upsertPost ───────────────────────────────────────────────────────────

const WRITE_QUERY = { skipInvalidFiles: 'false' };

async function writeItem(session, settings, { op, itemId, fieldData, isDraft }) {
  const cid = settings.collectionId;
  let res;
  if (op === 'create_live') {
    res = await api(session, 'POST', '/collections/:cid/items/live', {
      params: { cid }, query: WRITE_QUERY, json: { isArchived: false, isDraft: false, fieldData },
    });
    const item = okJson(res, session, { publishing: true });
    requireShape(item, ITEM_SHAPE, res, session);
    return item;
  }
  if (op === 'create_draft') {
    res = await api(session, 'POST', '/collections/:cid/items/insert', {
      params: { cid }, query: WRITE_QUERY, json: { items: [{ isArchived: false, isDraft: true, fieldData }] },
    });
    const j = okJson(res, session);
    requireShape(j, [['items', (o) => Array.isArray(o.items) && o.items.length > 0]], res, session);
    requireShape(j.items[0], ITEM_SHAPE, res, session);
    return j.items[0];
  }
  if (op === 'patch_live') {
    res = await api(session, 'PATCH', '/collections/:cid/items/:iid/live', {
      params: { cid, iid: itemId }, query: WRITE_QUERY, json: { fieldData },
    });
    if (res.status === 409) return null; // "Item not published": caller falls back to staged + publish
    const item = okJson(res, session, { publishing: true });
    requireShape(item, ITEM_SHAPE, res, session);
    return item;
  }
  res = await api(session, 'PATCH', '/collections/:cid/items/:iid', {
    params: { cid, iid: itemId }, query: WRITE_QUERY, json: { isDraft, fieldData },
  });
  const item = okJson(res, session, { notFoundMessage: undefined });
  requireShape(item, ITEM_SHAPE, res, session);
  return item;
}

/** One write; when Webflow refuses the main image, try once more without it (D12). */
async function writeWithImageFallback(session, settings, args, fields, warn) {
  try {
    return await writeItem(session, settings, args);
  } catch (err) {
    if (!(fields.mainImage && args.fieldData[fields.mainImage.slug] && imageRefused(err, fields))) throw err;
    const fieldData = { ...args.fieldData };
    delete fieldData[fields.mainImage.slug];
    if (fields.mainImageAlt) delete fieldData[fields.mainImageAlt.slug];
    warn.add(WARN.featuredRefused);
    return writeItem(session, settings, { ...args, fieldData });
  }
}

/** Webflow refused the slug as already used by another item (research 16, shape UNVERIFIED). */
function slugRefused(err) {
  if (!err || err.code !== CODES.VALIDATION) return false;
  const d = err.detail || {};
  const text = `${d.field || ''} ${d.providerMessage || ''}`;
  return /\bslug\b/i.test(text) && /unique|already|in use|taken|exists/i.test(text);
}

/** An update. When Webflow refuses its new slug as taken, it is sent once more without it (warning). */
async function writeUpdate(session, settings, args, fields, warn) {
  try {
    return await writeWithImageFallback(session, settings, args, fields, warn);
  } catch (err) {
    if (!(args.fieldData.slug && slugRefused(err))) throw err;
    const fieldData = { ...args.fieldData };
    delete fieldData.slug;
    warn.add(WARN.slugTaken);
    return writeWithImageFallback(session, settings, { ...args, fieldData }, fields, warn);
  }
}

/** Defensive read back of the body (UNVERIFIED API sanitising, research 7). */
function checkEcho(item, bodySlug, sentHtml, warn) {
  const echoed = item && isObj(item.fieldData) ? item.fieldData[bodySlug] : undefined;
  if (typeof echoed !== 'string') return;
  if (sentHtml.trim() && !echoed.trim()) { warn.add(WARN.bodyEmpty); return; }
  if (countImages(echoed) < countImages(sentHtml)) warn.add(WARN.imagesDropped);
}

async function upsertPost(conn, payload, ctx) {
  const c = ctxOf(ctx);
  const session = sessionFor(conn, ctx);
  const settings = settingsOf(conn);
  requireCollection(settings);
  const warn = warnList();
  const live = payload.mode === 'publish';
  const remoteId = payload.remoteId ? String(payload.remoteId) : '';

  c.log('schema', 'read collection');
  const schema = await loadCollection(session, settings.collectionId);
  const fields = resolveFieldMap(settings.fieldMap, schema.fields);
  if (!fields.body) throw new PublishError(CODES.VALIDATION, MSG.bodyFieldGone, { provider: PROVIDER, detail: { reason: 'body_field_missing' } });

  let existing = null;
  if (remoteId) {
    existing = await getItem(session, settings.collectionId, remoteId);
    if (!existing) throw new PublishError(CODES.NOT_FOUND, undefined, { provider: PROVIDER, providerStatus: 404 });
  }

  // From the first upload on, an error carries the media map (CORE saves it,
  // so the next try reuses the uploads) and the item once it exists.
  const mediaMap = isObj(payload.mediaMap) ? { ...payload.mediaMap } : {};
  let itemId = existing ? remoteId : null;
  try {
    return await sendItem({
      c, conn, payload, session, settings, schema, fields, warn, live, remoteId, existing, mediaMap, created: (id) => { itemId = id; },
    });
  } catch (err) {
    if (err && err.name === 'PublishError') {
      err.detail = { ...(isObj(err.detail) ? err.detail : {}), mediaMap };
      if (itemId) Object.assign(err.detail, { remoteId: String(itemId), editUrl: editUrlFor(settings) });
    }
    throw err;
  }
}

/** Images, then the create or update, then the status as the site shows it. */
async function sendItem({
  c, conn, payload, session, settings, schema, fields, warn, live, remoteId, existing, mediaMap, created,
}) {
  c.log('images', `${(payload.images || []).length} body images`);
  const map = await prepareBodyImages(session, conn, payload, mediaMap, warn, c);
  const bodyHtml = toWebflowHtml(finalizeTokens(String(payload.html || ''), map), warn);
  const featured = await featuredImage(payload, warn);

  const fieldData = buildFieldData({
    payload, fields, schema, bodyHtml, featured, isCreate: !existing, existingSlug: existing ? str(existing.fieldData.slug) : '', warn, c,
  });
  if (!existing) checkRequired(schema, fieldData);

  let item;
  let fromLive = false; // the item came from a live endpoint, so it is the live copy
  c.markRemoteWrite();
  if (!existing) {
    c.log('create', live ? 'items/live' : 'items/insert');
    item = await writeWithImageFallback(session, settings, { op: live ? 'create_live' : 'create_draft', fieldData }, fields, warn);
    fromLive = live;
    created(item.id);
  } else if (live && isPublished(existing)) {
    c.log('update', 'items/:id/live');
    item = await writeUpdate(session, settings, { op: 'patch_live', itemId: remoteId, fieldData }, fields, warn);
    fromLive = !!item;
    if (!item) {
      item = await writeUpdate(session, settings, { op: 'patch', itemId: remoteId, fieldData, isDraft: false }, fields, warn);
      await publishItem(session, settings.collectionId, remoteId);
    }
  } else {
    c.log('update', 'items/:id');
    // 'keep' (CORE's update of a post that is not live) leaves isDraft as the
    // site has it: an item marked ready for the next site publish stays so.
    const isDraft = payload.mode === 'keep' ? undefined : !live;
    item = await writeUpdate(session, settings, { op: 'patch', itemId: remoteId, fieldData, isDraft }, fields, warn);
    if (live) {
      c.log('publish', 'items/publish');
      await publishItem(session, settings.collectionId, remoteId);
    }
  }
  checkEcho(item, fields.body.slug, bodyHtml, warn);

  const id = String(item.id);
  let status;
  if (live) {
    // The live copy carries the slug the site serves (Webflow may add a suffix).
    const liveItem = fromLive ? item : await getLiveItem(session, settings.collectionId, id);
    if (!liveItem) {
      signals.recordDrift(PROVIDER, { endpoint: 'GET /v2/collections/:cid/items/:iid/live', missing: ['live item'], connectionId: idStr(session) });
      throw new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, { provider: PROVIDER, detail: { reason: 'not_live_after_publish' } });
    }
    status = { remoteStatus: 'published', slug: liveItem.fieldData.slug, url: liveUrl(conn, settings, schema.slug, liveItem.fieldData.slug) };
  } else if (existing && isPublished(existing)) {
    warn.add(WARN.draftOverLive);
    status = await describeItem(session, conn, settings, schema.slug, existing);
  } else {
    status = { remoteStatus: 'draft', slug: item.fieldData.slug, url: null };
  }
  return {
    remoteId: id,
    remoteStatus: status.remoteStatus,
    url: status.url,
    editUrl: editUrlFor(settings),
    slug: status.slug,
    warnings: warn.list,
    mediaMap,
  };
}

// ─── OAuth (Webflow app, behind WEBFLOW_CLIENT_ID / WEBFLOW_CLIENT_SECRET) ─

function authUrl({ state, redirectUri } = {}) {
  const q = [
    ['response_type', 'code'],
    ['client_id', env('WEBFLOW_CLIENT_ID')],
    ['redirect_uri', redirectUri],
    ['scope', OAUTH_SCOPES.join(' ')],
    ['state', state],
  ].map(([k, v]) => `${k}=${encodeURIComponent(String(v || ''))}`).join('&');
  return `${authBase()}/oauth/authorize?${q}`;
}

/** Code -> token (no refresh token, no expiry), then the same discovery as verify. */
async function exchange({ code, redirectUri, query } = {}, ctx) {
  const c = ctxOf(ctx);
  if (!oauthAvailable()) throw new PublishError(CODES.NOT_CONFIGURED, undefined, { provider: PROVIDER });
  if (!code || typeof code !== 'string') throw new PublishError(CODES.BAD_STATE, undefined, { provider: PROVIDER });
  const base = apiBaseFor('us');
  const res = await httpc.providerFetch(PROVIDER, `${apiOrigin(base)}/oauth/access_token`, {
    method: 'POST',
    json: {
      client_id: env('WEBFLOW_CLIENT_ID'),
      client_secret: env('WEBFLOW_CLIENT_SECRET'),
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    },
    endpoint: 'POST /oauth/access_token',
  });
  const j = isObj(res.json) ? res.json : null;
  if (!res.ok) {
    const oauthErr = j && typeof j.error === 'string' ? j.error : '';
    if (oauthErr === 'invalid_client') throw new PublishError(CODES.NOT_CONFIGURED, MSG.oauthClient, { provider: PROVIDER, providerStatus: res.status });
    if (oauthErr === 'invalid_grant' || oauthErr === 'invalid_request') throw new PublishError(CODES.BAD_STATE, undefined, { provider: PROVIDER, providerStatus: res.status });
    if (oauthErr === 'access_denied') throw new PublishError(CODES.OAUTH_DENIED, undefined, { provider: PROVIDER, providerStatus: res.status });
    throw failure(res, { connectionId: c.connectionId });
  }
  if (!j) throw failure(res, { connectionId: c.connectionId });
  requireShape(j, [['access_token', isStr('access_token')]], res, { connectionId: c.connectionId });
  const session = { token: j.access_token, base, connectionId: c.connectionId };
  const siteId = query && typeof query.siteId === 'string' ? query.siteId.trim() : null;
  const found = await discover(session, { siteId: siteId || null, region: 'us' });
  return { ...found, credentials: { token: j.access_token, kind: 'oauth' } };
}

/** Best effort on disconnect: only OAuth grants can be revoked by us. Never throws. */
async function revoke(conn) {
  try {
    if (!conn || conn.authMethod !== 'oauth' || !oauthAvailable()) return;
    const token = tokenOf(conn);
    await httpc.providerFetch(PROVIDER, `${authBase()}/oauth/revoke_authorization`, {
      method: 'POST',
      json: { client_id: env('WEBFLOW_CLIENT_ID'), client_secret: env('WEBFLOW_CLIENT_SECRET'), access_token: token },
      endpoint: 'POST /oauth/revoke_authorization',
      timeoutMs: 10000,
    });
  } catch { /* best effort */ }
}

// ─── monitor hooks ────────────────────────────────────────────────────────

// Operations as the v2 OpenAPI spec names them (research 9.4), for the
// monitor's spec fingerprint.
const SPEC_PATHS = Object.freeze([
  'GET /token/introspect',
  'GET /sites',
  'GET /sites/{site_id}',
  'GET /sites/{site_id}/custom_domains',
  'GET /sites/{site_id}/collections',
  'GET /collections/{collection_id}',
  'GET /collections/{collection_id}/items',
  'GET /collections/{collection_id}/items/{item_id}',
  'GET /collections/{collection_id}/items/{item_id}/live',
  'POST /collections/{collection_id}/items/insert',
  'POST /collections/{collection_id}/items/live',
  'POST /collections/{collection_id}/items/publish',
  'POST /sites/{site_id}/assets',
]);

// Single item PATCH endpoints are hidden from the spec; the monitor can
// hash their doc pages instead.
const HIDDEN_DOC_PAGES = Object.freeze([
  'https://developers.webflow.com/data/v2.0.0/reference/cms/collection-items/staged-items/update-item.md',
  'https://developers.webflow.com/data/v2.0.0/reference/cms/collection-items/live-items/update-item-live.md',
]);

function listSpecPaths() {
  return SPEC_PATHS.slice();
}

function listDocPages() {
  return HIDDEN_DOC_PAGES.slice();
}

module.exports = {
  id: PROVIDER,
  name: 'Webflow',
  meta: {
    apiLabel: 'Webflow Data API v2',
    apiVersion: API_VERSION,
    docsUrl: 'https://developers.webflow.com/data/reference/rest-introduction',
    changelogUrl: 'https://developers.webflow.com/home/changelog.rss',
    // The monitor reads these two (providerWatch.watchFor).
    changelogFeedUrl: 'https://developers.webflow.com/home/changelog.rss',
    statusPageUrl: 'https://status.webflow.com',
    specUrl: 'https://developers.webflow.com/openapi/api-reference.json',
  },
  authMethods: [
    {
      id: 'site_token',
      label: 'Site API token',
      kind: 'paste',
      available: () => true,
      fields: [
        { name: 'token', label: 'API token', secret: true },
        { name: 'siteId', label: 'Site ID (optional)', secret: false },
      ],
    },
    {
      id: 'oauth',
      label: 'Sign in with Webflow',
      kind: 'oauth',
      available: oauthAvailable,
      fields: [],
    },
  ],
  capabilities: {
    categories: false, tags: false, authors: false, featuredImage: true, seo: 'mapped', bodyImages: 'upload', embeds: false,
  },
  verify,
  healthCheck,
  listDestinations,
  findExisting,
  upsertPost,
  goLive,
  getStatus,
  revoke,
  oauth: {
    available: oauthAvailable,
    authUrl,
    exchange,
  },
  listSpecPaths,
  listDocPages,
  _internals: { buildFieldMap, resolveFieldMap, pickDomain, toWebflowHtml, cleanSlug, localFinalize, uploadUrlAllowed, parseScopes },
};
