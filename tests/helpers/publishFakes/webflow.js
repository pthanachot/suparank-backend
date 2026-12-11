/**
 * A local imitation of the Webflow Data API v2 for the Publish adapter tests
 * (built from pub/research/provider-webflow.md section 11, the mock server
 * spec). One http.createServer on 127.0.0.1 serves:
 *   /v2/...                      the Data API (token check, scopes, rate limit,
 *                                request validation, real JSON shapes)
 *   /oauth/authorize             302 back to redirect_uri with a one-time code
 *   /oauth/access_token          code -> token ({ error } on failure)
 *   /oauth/revoke_authorization  { did_revoke: true }
 *   /s3/upload/:id               the presigned S3 form POST of the Assets API
 * Unknown routes answer with Webflow's legacy RouteNotFound shape.
 *
 * Modes (setMode): ok, invalid_auth, forbidden, rate_limited, server_error,
 * html_waf, contract_changed, deprecation, route_removed, starter_plan,
 * validation (a 400 validation_error naming a field that is not the slug).
 * setMode(mode, { match }) limits a fault to requests where
 * match(method, path) is true.
 *
 *   const fake = await start();
 *   process.env.PUBLISH_WEBFLOW_API_BASE = fake.baseUrl;   // http://127.0.0.1:<port>/v2
 */

const http = require('node:http');
const crypto = require('node:crypto');

const hex64 = (seed) => crypto.createHash('sha256').update(`webflow-fake:${seed}`).digest('hex');

const TOKENS = Object.freeze({
  full: hex64('full'),
  noCms: hex64('no-cms'),
  noAssets: hex64('no-assets'),
  workspace: hex64('workspace'),
  starter: hex64('starter'),
  revoked: hex64('revoked'),
});

const IDS = Object.freeze({
  workspace: '6571a0000000000000000001',
  site: '6571a0000000000000000010',
  site2: '6571a0000000000000000011',
  blog: '6571a0000000000000000100',
  authors: '6571a0000000000000000101',
  products: '6571a0000000000000000102',
  starterBlog: '6571a0000000000000000103',
  optSeo: '6571a0000000000000000200',
  authorJane: '6571a0000000000000000300',
  cmsLocale: '6571a0000000000000000400',
  locale: '6571a0000000000000000401',
});

const APP = Object.freeze({
  clientId: 'wf_client_test_7c1e',
  clientSecret: hex64('client-secret'),
  scopes: ['sites:read', 'cms:read', 'cms:write', 'assets:read', 'assets:write', 'authorized_user:read'],
});

const FULL_SCOPE = 'sites:read,cms:read,cms:write,assets:read,assets:write';
const ISO = '2026-12-01T00:00:00.000Z';
const MAX_IMAGE = 4 * 1024 * 1024;

function field(id, slug, type, displayName, extra = {}) {
  return { id, slug, type, displayName, isRequired: false, isEditable: true, helpText: '', validations: null, ...extra };
}

function blogFields() {
  return [
    field('f0000000000000000000name', 'name', 'PlainText', 'Name', { isRequired: true, validations: { maxLength: 256 } }),
    field('f0000000000000000000slug', 'slug', 'PlainText', 'Slug', { isRequired: true }),
    field('f0000000000000000000body', 'post-body', 'RichText', 'Post Body'),
    field('f00000000000000000summry', 'post-summary', 'PlainText', 'Post Summary'),
    field('f00000000000000000seottl', 'seo-title', 'PlainText', 'SEO Title', { validations: { maxLength: 70 } }),
    field('f00000000000000000metads', 'meta-description', 'PlainText', 'Meta Description'),
    field('f00000000000000000mainim', 'main-image', 'Image', 'Main Image'),
    field('f00000000000000000imgalt', 'main-image-alt', 'PlainText', 'Main Image Alt Text'),
    field('f00000000000000000pubdat', 'published-date', 'DateTime', 'Published Date'),
    field('f00000000000000000catgry', 'category', 'Option', 'Category', { validations: { options: [{ id: IDS.optSeo, name: 'SEO' }] } }),
    field('f00000000000000000author', 'author', 'Reference', 'Author', { validations: { collectionId: IDS.authors } }),
  ];
}

function seed() {
  const now = ISO;
  return {
    app: { ...APP },
    tokens: {
      [TOKENS.full]: { id: 'auth_full', grantType: 'client_credentials', scope: FULL_SCOPE, siteIds: [IDS.site], workspaceIds: [], rateLimit: 120 },
      [TOKENS.noCms]: { id: 'auth_nocms', grantType: 'client_credentials', scope: 'sites:read', siteIds: [IDS.site], workspaceIds: [], rateLimit: 120 },
      [TOKENS.noAssets]: { id: 'auth_noassets', grantType: 'client_credentials', scope: 'sites:read,cms:read,cms:write', siteIds: [IDS.site], workspaceIds: [], rateLimit: 120 },
      [TOKENS.workspace]: { id: 'auth_ws', grantType: 'authorization_code', scope: `${FULL_SCOPE},authorized_user:read`, siteIds: [], workspaceIds: [IDS.workspace], rateLimit: 120 },
      [TOKENS.starter]: { id: 'auth_starter', grantType: 'client_credentials', scope: FULL_SCOPE, siteIds: [IDS.site2], workspaceIds: [], rateLimit: 60 },
      [TOKENS.revoked]: { id: 'auth_revoked', grantType: 'client_credentials', scope: FULL_SCOPE, siteIds: [IDS.site], workspaceIds: [], rateLimit: 120, revoked: true },
    },
    codes: {},
    oauthSiteIds: [IDS.site],
    sites: [
      {
        id: IDS.site, workspaceId: IDS.workspace, displayName: 'Acme Blog', shortName: 'acme-blog', plan: 'premium',
        createdOn: now, lastPublished: now, lastUpdated: now, previewUrl: null, timeZone: 'Europe/London', parentFolderId: null,
        customDomains: [
          { id: '6571a0000000000000000020', url: 'acme.com', lastPublished: now },
          { id: '6571a0000000000000000021', url: 'www.acme.com', lastPublished: now },
        ],
        locales: { primary: { id: IDS.locale, cmsLocaleId: IDS.cmsLocale, enabled: true, displayName: 'English', redirect: false, subdirectory: '', tag: 'en-US' }, secondary: [] },
        dataCollectionEnabled: true, dataCollectionType: 'always',
      },
      {
        id: IDS.site2, workspaceId: IDS.workspace, displayName: 'Beta Notes', shortName: 'beta-notes', plan: 'starter',
        createdOn: now, lastPublished: now, lastUpdated: now, previewUrl: null, timeZone: 'UTC', parentFolderId: null,
        customDomains: [],
        locales: { primary: { id: IDS.locale, cmsLocaleId: IDS.cmsLocale, enabled: true, displayName: 'English', redirect: false, subdirectory: '', tag: 'en-US' }, secondary: [] },
        dataCollectionEnabled: false, dataCollectionType: 'optOut',
      },
    ],
    // Authors and Products come first on purpose: the adapter must rank, not take the first.
    collections: [
      {
        id: IDS.authors, siteId: IDS.site, displayName: 'Authors', singularName: 'Author', slug: 'author', createdOn: now, lastUpdated: now,
        fields: [
          field('fa000000000000000000name', 'name', 'PlainText', 'Name', { isRequired: true }),
          field('fa000000000000000000slug', 'slug', 'PlainText', 'Slug', { isRequired: true }),
          field('fa0000000000000000000bio', 'bio', 'RichText', 'Bio'),
          field('fa00000000000000000photo', 'picture', 'Image', 'Picture'),
        ],
        fieldGroups: [],
      },
      {
        id: IDS.products, siteId: IDS.site, displayName: 'Products', singularName: 'Product', slug: 'product', createdOn: now, lastUpdated: now,
        fields: [
          field('fp000000000000000000name', 'name', 'PlainText', 'Name', { isRequired: true }),
          field('fp000000000000000000slug', 'slug', 'PlainText', 'Slug', { isRequired: true }),
          field('fp000000000000000000desc', 'description', 'RichText', 'Description'),
        ],
        fieldGroups: [],
      },
      {
        id: IDS.blog, siteId: IDS.site, displayName: 'Blog Posts', singularName: 'Blog Post', slug: 'blog', createdOn: now, lastUpdated: now,
        fields: blogFields(), fieldGroups: [{ displayName: 'Content', fieldIds: ['f0000000000000000000body'], description: 'Main content' }],
      },
      {
        id: IDS.starterBlog, siteId: IDS.site2, displayName: 'Posts', singularName: 'Post', slug: 'posts', createdOn: now, lastUpdated: now,
        fields: [
          field('fs000000000000000000name', 'name', 'PlainText', 'Name', { isRequired: true }),
          field('fs000000000000000000slug', 'slug', 'PlainText', 'Slug', { isRequired: true }),
          field('fs000000000000000000body', 'content', 'RichText', 'Content'),
        ],
        fieldGroups: [],
      },
    ],
    items: [
      {
        id: IDS.authorJane, collectionId: IDS.authors, cmsLocaleId: IDS.cmsLocale, isDraft: false, isArchived: false,
        createdOn: now, lastUpdated: now, lastPublished: now,
        fieldData: { name: 'Jane Doe', slug: 'jane-doe' }, live: { fieldData: { name: 'Jane Doe', slug: 'jane-doe' }, lastPublished: now },
      },
    ],
    assets: {},
    uploads: [],
    revoked: [],
    rate: {},
    options: { pre: 'empty', unknownFields: 'reject' },
  };
}

// ─── response helpers ─────────────────────────────────────────────────────

function v2Error(status, code, message, details = []) {
  return { status, json: { message, code, externalReference: null, details } };
}

const E = {
  auth: () => v2Error(401, 'not_authorized', 'Request not authorized'),
  scopes: () => v2Error(403, 'missing_scopes', 'Provided access token is valid, but is missing the required scopes.'),
  notFound: (what = 'resource') => v2Error(404, 'resource_not_found', `Requested resource not found: The ${what} cannot be found`),
  validation: (message, details = []) => v2Error(400, 'validation_error', message, details),
  rate: () => v2Error(429, 'too_many_requests', 'Too Many Requests'),
  planForbidden: () => v2Error(403, 'forbidden', "Forbidden: Publishing CMS items is not available on this site's plan. Upgrade the site plan to publish items."),
};

function routeNotFound(path) {
  return {
    status: 404,
    json: {
      msg: `Route not found: ${path}`, code: 404, name: 'RouteNotFoundError', path,
      err: `RouteNotFoundError: Route not found: ${path}`, errorEnum: 'RouteNotFound', meta: { code: 'RouteNotFound' },
    },
  };
}

const WAF_PAGE = '<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body><h1>Sorry, you have been blocked</h1><p>Cloudflare Ray ID: 8f00000000000000</p></body></html>';

// contract_changed: rename the fields the adapter relies on.
function breakContract(json) {
  if (!json || typeof json !== 'object') return json;
  const renameItem = (it) => {
    if (!it || typeof it !== 'object' || !('fieldData' in it)) return it;
    const { id, fieldData, ...rest } = it;
    return { ...rest, itemId: id, field_data: fieldData };
  };
  const out = { ...json };
  if (out.authorization) { out.auth = out.authorization; delete out.authorization; }
  if (Array.isArray(out.collections)) { out.data = out.collections; delete out.collections; }
  if (Array.isArray(out.fields)) { out.schema = out.fields; delete out.fields; }
  if (Array.isArray(out.items)) out.items = out.items.map(renameItem);
  if (Array.isArray(out.publishedItemIds)) { out.published = out.publishedItemIds; delete out.publishedItemIds; }
  return renameItem(out);
}

// ─── multipart (S3 form POST) ─────────────────────────────────────────────

function parseMultipart(buf, boundary) {
  const parts = [];
  const delim = Buffer.from(`--${boundary}`);
  let pos = buf.indexOf(delim);
  while (pos !== -1) {
    const start = pos + delim.length;
    if (buf.slice(start, start + 2).toString() === '--') break;
    const next = buf.indexOf(delim, start);
    if (next === -1) break;
    const part = buf.slice(start + 2, next - 2);
    const headEnd = part.indexOf('\r\n\r\n');
    if (headEnd === -1) break;
    const head = part.slice(0, headEnd).toString('utf8');
    const name = (/name="([^"]*)"/i.exec(head) || [])[1] || '';
    const filename = (/filename="([^"]*)"/i.exec(head) || [])[1];
    parts.push({ name, filename, body: part.slice(headEnd + 4) });
    pos = next;
  }
  return parts;
}

// ─── server ───────────────────────────────────────────────────────────────

async function start({ port = 0 } = {}) {
  let state = seed();
  let mode = 'ok';
  let match = null;
  const requests = [];
  let origin = '';
  let counter = 0;

  const newId = () => {
    counter += 1;
    return `6572${crypto.randomBytes(8).toString('hex').slice(0, 14)}${String(counter).padStart(6, '0')}`;
  };

  const siteById = (id) => state.sites.find((s) => s.id === id);
  const colById = (id) => state.collections.find((c) => c.id === id);
  const canSite = (tok, site) => !!site && (tok.siteIds.includes(site.id) || tok.workspaceIds.includes(site.workspaceId));
  const scopesOf = (tok) => String(tok.scope || '').split(',').filter(Boolean);
  const hasScope = (tok, s) => {
    const list = scopesOf(tok);
    const [area, level] = s.split(':');
    return list.includes(s) || (level === 'read' && list.includes(`${area}:write`));
  };

  function itemJson(it) {
    return {
      id: it.id, cmsLocaleId: it.cmsLocaleId, lastPublished: it.lastPublished, lastUpdated: it.lastUpdated,
      createdOn: it.createdOn, isArchived: it.isArchived, isDraft: it.isDraft, fieldData: { ...it.fieldData },
    };
  }
  function liveJson(it) {
    return { ...itemJson(it), fieldData: { ...it.live.fieldData }, lastPublished: it.live.lastPublished };
  }

  function nowIso() { return new Date().toISOString(); }

  /** Validates and normalises fieldData against the schema. Returns { fieldData } or { error }. */
  function checkFieldData(col, fd, { create, skipInvalidFiles, selfId }) {
    if (!fd || typeof fd !== 'object' || Array.isArray(fd)) return { error: E.validation('Validation Error', [{ param: 'fieldData', description: 'fieldData is required' }]) };
    const out = {};
    const bySlug = new Map(col.fields.map((f) => [f.slug, f]));
    for (const [k, v] of Object.entries(fd)) {
      const f = bySlug.get(k);
      if (!f) {
        if (state.options.unknownFields === 'reject') return { error: E.validation(`Validation Error: Field '${k}' is not part of the collection schema`, [{ param: `fieldData.${k}`, description: 'Field not found in schema' }]) };
        continue;
      }
      if (f.type === 'Image') {
        if (v === null) { out[k] = null; continue; }
        const url = v && typeof v === 'object' ? String(v.url || '') : '';
        const bad = !/^https?:\/\//i.test(url) || /\.too-big(\?|$)/.test(url) || /\/missing\//.test(url);
        if (bad) {
          if (!skipInvalidFiles) return { error: E.validation('Validation Error: Remote file could not be fetched', [{ param: k, description: 'Invalid file: the image could not be downloaded' }]) };
          continue;
        }
        const fileId = crypto.randomBytes(12).toString('hex');
        const name = url.split('/').pop().split('?')[0] || 'image.jpg';
        out[k] = { fileId, url: `https://cdn.prod.website-files.com/${col.siteId}/${fileId}_${name}`, alt: v.alt == null ? null : String(v.alt) };
        continue;
      }
      if (f.type === 'RichText') {
        const s = String(v == null ? '' : v);
        out[k] = state.options.pre === 'empty' && /<pre[\s>]/i.test(s) ? '' : s;
        continue;
      }
      if (f.type === 'Option') {
        const ok = (f.validations && f.validations.options || []).some((o) => o.id === v);
        if (v != null && !ok) return { error: E.validation('Validation Error', [{ param: k, description: 'Invalid option id' }]) };
        out[k] = v;
        continue;
      }
      if (f.type === 'Reference') {
        const target = f.validations && f.validations.collectionId;
        const ok = state.items.some((it) => it.id === v && it.collectionId === target);
        if (v != null && !ok) return { error: E.validation('Validation Error', [{ param: k, description: 'Referenced item not found' }]) };
        out[k] = v;
        continue;
      }
      if (f.type === 'DateTime') {
        if (v != null && Number.isNaN(Date.parse(v))) return { error: E.validation('Validation Error', [{ param: k, description: 'Invalid date' }]) };
        out[k] = v;
        continue;
      }
      if (f.type === 'PlainText') {
        const s = String(v == null ? '' : v);
        const max = f.validations && f.validations.maxLength;
        if (max && s.length > max) return { error: E.validation('Validation Error', [{ param: k, description: `Must be at most ${max} characters` }]) };
        out[k] = s;
        continue;
      }
      out[k] = v;
    }
    if (create) {
      if (!out.name || !String(out.name).trim()) return { error: E.validation('Validation Error', [{ param: 'fieldData.name', description: 'Field is required' }]) };
      if (!out.slug || !String(out.slug).trim()) return { error: E.validation('Validation Error', [{ param: 'fieldData.slug', description: 'Field is required' }]) };
      for (const f of col.fields) {
        if (f.isRequired && f.slug !== 'name' && f.slug !== 'slug' && (out[f.slug] == null || out[f.slug] === '')) {
          return { error: E.validation('Validation Error', [{ param: `fieldData.${f.slug}`, description: 'Field is required' }]) };
        }
      }
    }
    if (out.slug != null) {
      const s = String(out.slug);
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s)) return { error: E.validation('Validation Error', [{ param: 'slug', description: 'Slug may only contain lowercase letters, numbers and hyphens' }]) };
      const taken = state.items.some((it) => it.collectionId === col.id && it.id !== selfId && it.fieldData.slug === s);
      if (taken) {
        if (!create) return { error: E.validation('Validation Error', [{ param: 'slug', description: 'Unique value is already in database' }]) };
        out.slug = `${s}-${crypto.randomBytes(3).toString('hex').slice(0, 5)}`;
      }
    }
    return { fieldData: out };
  }

  function createItem(col, fd, { live }) {
    const at = nowIso();
    const it = {
      id: newId(), collectionId: col.id, cmsLocaleId: IDS.cmsLocale, isDraft: !live, isArchived: false,
      createdOn: at, lastUpdated: at, lastPublished: live ? at : null, fieldData: fd, live: null,
    };
    if (live) it.live = { fieldData: { ...fd }, lastPublished: at };
    state.items.push(it);
    return it;
  }

  function publish(it) {
    const at = nowIso();
    it.isDraft = false;
    it.lastPublished = at;
    it.live = { fieldData: { ...it.fieldData }, lastPublished: at };
  }

  // ── routes ──
  // Each: [method, regex, scope|null, handler(ctx) -> { status, json, headers? }]
  const routes = [
    ['GET', /^\/v2\/token\/introspect$/, null, ({ tok }) => {
      const body = {
        authorization: {
          id: tok.id, createdOn: ISO, lastUsed: nowIso(), grantType: tok.grantType, rateLimit: tok.rateLimit, scope: tok.scope,
          authorizedTo: { siteIds: tok.siteIds.slice(), workspaceIds: tok.workspaceIds.slice(), userIds: [] },
        },
      };
      if (tok.grantType === 'authorization_code') body.application = { id: 'app_1', description: 'SupaRank', homepage: 'https://suparank.ai', displayName: 'SupaRank' };
      return { status: 200, json: body };
    }],
    ['GET', /^\/v2\/token\/authorized_by$/, 'authorized_user:read', ({ tok }) => {
      if (tok.grantType !== 'authorization_code') return v2Error(403, 'forbidden', 'Site tokens cannot call authorization endpoints.');
      return { status: 200, json: { id: 'user_1', email: 'owner@example.com', firstName: 'Ada', lastName: 'Owner' } };
    }],
    ['GET', /^\/v2\/sites$/, 'sites:read', ({ tok }) => ({
      status: 200, json: { sites: state.sites.filter((s) => canSite(tok, s)).map(siteJson) },
    })],
    ['GET', /^\/v2\/sites\/([^/]+)$/, 'sites:read', ({ tok, m }) => {
      const site = siteById(m[1]);
      if (!canSite(tok, site)) return E.notFound('site');
      return { status: 200, json: siteJson(site) };
    }],
    ['GET', /^\/v2\/sites\/([^/]+)\/custom_domains$/, 'sites:read', ({ tok, m }) => {
      const site = siteById(m[1]);
      if (!canSite(tok, site)) return E.notFound('site');
      return { status: 200, json: { customDomains: site.customDomains.map((d) => ({ ...d })) } };
    }],
    ['GET', /^\/v2\/sites\/([^/]+)\/collections$/, 'cms:read', ({ tok, m }) => {
      const site = siteById(m[1]);
      if (!canSite(tok, site)) return E.notFound('site');
      return {
        status: 200,
        json: {
          collections: state.collections.filter((c) => c.siteId === site.id).map((c) => ({
            id: c.id, displayName: c.displayName, singularName: c.singularName, slug: c.slug, createdOn: c.createdOn, lastUpdated: c.lastUpdated,
          })),
        },
      };
    }],
    ['GET', /^\/v2\/collections\/([^/]+)$/, 'cms:read', ({ tok, m }) => {
      const col = colById(m[1]);
      if (!col || !canSite(tok, siteById(col.siteId))) return E.notFound('collection');
      const { siteId, ...rest } = col; // eslint-disable-line no-unused-vars
      return { status: 200, json: JSON.parse(JSON.stringify(rest)) };
    }],
    ['GET', /^\/v2\/collections\/([^/]+)\/items$/, 'cms:read', ({ tok, m, query }) => {
      const col = colById(m[1]);
      if (!col || !canSite(tok, siteById(col.siteId))) return E.notFound('collection');
      const limit = query.get('limit') ? Number(query.get('limit')) : 100;
      const offset = query.get('offset') ? Number(query.get('offset')) : 0;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return E.validation('Validation Error', [{ param: 'limit', description: 'limit must be between 1 and 100' }]);
      let list = state.items.filter((it) => it.collectionId === col.id);
      if (query.get('slug')) list = list.filter((it) => it.fieldData.slug === query.get('slug'));
      if (query.get('name')) list = list.filter((it) => it.fieldData.name === query.get('name'));
      return { status: 200, json: { items: list.slice(offset, offset + limit).map(itemJson), pagination: { limit, offset, total: list.length } } };
    }],
    ['GET', /^\/v2\/collections\/([^/]+)\/items\/([^/]+)\/live$/, 'cms:read', ({ tok, m }) => {
      const col = colById(m[1]);
      if (!col || !canSite(tok, siteById(col.siteId))) return E.notFound('collection');
      const it = state.items.find((x) => x.collectionId === col.id && x.id === m[2]);
      if (!it || !it.live) return E.notFound('item');
      return { status: 200, json: liveJson(it) };
    }],
    ['GET', /^\/v2\/collections\/([^/]+)\/items\/([^/]+)$/, 'cms:read', ({ tok, m }) => {
      const col = colById(m[1]);
      if (!col || !canSite(tok, siteById(col.siteId))) return E.notFound('collection');
      const it = state.items.find((x) => x.collectionId === col.id && x.id === m[2]);
      if (!it) return E.notFound('item');
      return { status: 200, json: itemJson(it) };
    }],
    ['POST', /^\/v2\/collections\/([^/]+)\/items\/insert$/, 'cms:write', ({ tok, m, body, query }) => {
      const col = colById(m[1]);
      if (!col || !canSite(tok, siteById(col.siteId))) return E.notFound('collection');
      if (!body || !Array.isArray(body.items) || !body.items.length) return E.validation('Validation Error', [{ param: 'items', description: 'items is required' }]);
      if (body.items.length > 100) return v2Error(400, 'batch_too_large', 'Too many items in one request');
      const allowed = new Set(['id', 'cmsLocaleIds', 'allCmsLocales', 'isDraft', 'isArchived', 'fieldData']);
      const prepared = [];
      for (const [i, entry] of body.items.entries()) {
        const unknown = Object.keys(entry || {}).find((k) => !allowed.has(k));
        if (unknown) return E.validation(`Validation Error: unrecognized property ${unknown}`, [{ param: `items[${i}].${unknown}`, description: 'Unrecognized property' }]);
        if (entry.allCmsLocales !== undefined && (entry.allCmsLocales !== true || entry.cmsLocaleIds || entry.id)) {
          return E.validation('Validation Error', [{ param: `items[${i}].allCmsLocales`, description: 'Invalid locale selector' }]);
        }
        const r = checkFieldData(col, entry.fieldData, { create: true, skipInvalidFiles: query.get('skipInvalidFiles') !== 'false' });
        if (r.error) return r.error;
        prepared.push({ entry, fd: r.fieldData });
      }
      const created = prepared.map(({ entry, fd }) => {
        const it = createItem(col, fd, { live: false });
        it.isDraft = entry.isDraft !== false;
        it.isArchived = entry.isArchived === true;
        return itemJson(it);
      });
      return { status: 202, json: { items: created } };
    }],
    ['POST', /^\/v2\/collections\/([^/]+)\/items\/live$/, 'cms:write', ({ tok, m, body, query }) => {
      const col = colById(m[1]);
      const site = col && siteById(col.siteId);
      if (!col || !canSite(tok, site)) return E.notFound('collection');
      if (site.plan === 'starter' || mode === 'starter_plan') return E.planForbidden();
      if (!body || (body.fieldData && body.items) || (!body.fieldData && !body.items)) {
        return E.validation('Validation Error: send fieldData or items, not both', [{ param: 'fieldData', description: 'fieldData XOR items' }]);
      }
      const r = checkFieldData(col, body.fieldData, { create: true, skipInvalidFiles: query.get('skipInvalidFiles') !== 'false' });
      if (r.error) return r.error;
      const it = createItem(col, r.fieldData, { live: true });
      return { status: 202, json: liveJson(it) };
    }],
    ['POST', /^\/v2\/collections\/([^/]+)\/items\/publish$/, 'cms:write', ({ tok, m, body }) => {
      const col = colById(m[1]);
      const site = col && siteById(col.siteId);
      if (!col || !canSite(tok, site)) return E.notFound('collection');
      if (site.plan === 'starter' || mode === 'starter_plan') return E.planForbidden();
      const ids = Array.isArray(body && body.itemIds) ? body.itemIds
        : (Array.isArray(body && body.items) ? body.items.map((x) => x && x.id) : null);
      if (!ids || !ids.length) return E.validation('Validation Error', [{ param: 'itemIds', description: 'itemIds is required' }]);
      const published = [];
      const errors = [];
      for (const id of ids) {
        const it = state.items.find((x) => x.collectionId === col.id && x.id === id);
        if (!it) { errors.push(`Staging item ID ${id} not found.`); continue; }
        publish(it);
        published.push(id);
      }
      return { status: 202, json: { publishedItemIds: published, errors } };
    }],
    ['PATCH', /^\/v2\/collections\/([^/]+)\/items\/([^/]+)\/live$/, 'cms:write', ({ tok, m, body, query }) => {
      const col = colById(m[1]);
      const site = col && siteById(col.siteId);
      if (!col || !canSite(tok, site)) return E.notFound('collection');
      if (site.plan === 'starter' || mode === 'starter_plan') return E.planForbidden();
      const it = state.items.find((x) => x.collectionId === col.id && x.id === m[2]);
      if (!it) return E.notFound('item');
      if (!it.live) return v2Error(409, 'conflict', 'Conflict with server data. Item not published');
      const r = checkFieldData(col, body && body.fieldData, { create: false, selfId: it.id, skipInvalidFiles: query.get('skipInvalidFiles') !== 'false' });
      if (r.error) return r.error;
      it.fieldData = { ...it.fieldData, ...r.fieldData };
      it.lastUpdated = nowIso();
      publish(it);
      return { status: 200, json: liveJson(it) };
    }],
    ['PATCH', /^\/v2\/collections\/([^/]+)\/items\/([^/]+)$/, 'cms:write', ({ tok, m, body, query }) => {
      const col = colById(m[1]);
      if (!col || !canSite(tok, siteById(col.siteId))) return E.notFound('collection');
      const it = state.items.find((x) => x.collectionId === col.id && x.id === m[2]);
      if (!it) return E.notFound('item');
      const r = checkFieldData(col, body && body.fieldData, { create: false, selfId: it.id, skipInvalidFiles: query.get('skipInvalidFiles') !== 'false' });
      if (r.error) return r.error;
      it.fieldData = { ...it.fieldData, ...r.fieldData };
      if (typeof body.isDraft === 'boolean') it.isDraft = body.isDraft; // never unpublishes (2025-07-07 change)
      it.lastUpdated = nowIso();
      return { status: 200, json: itemJson(it) };
    }],
    ['DELETE', /^\/v2\/collections\/([^/]+)\/items\/([^/]+)\/live$/, 'cms:write', ({ m }) => {
      const it = state.items.find((x) => x.collectionId === m[1] && x.id === m[2]);
      if (!it) return E.notFound('item');
      it.live = null;
      it.isDraft = true;
      it.lastPublished = null;
      return { status: 204 };
    }],
    ['DELETE', /^\/v2\/collections\/([^/]+)\/items\/([^/]+)$/, 'cms:write', ({ m }) => {
      const at = state.items.findIndex((x) => x.collectionId === m[1] && x.id === m[2]);
      if (at === -1) return E.notFound('item');
      state.items.splice(at, 1);
      return { status: 204 };
    }],
    ['POST', /^\/v2\/sites\/([^/]+)\/assets$/, 'assets:write', ({ tok, m, body }) => {
      const site = siteById(m[1]);
      if (!canSite(tok, site)) return E.notFound('site');
      const fileName = body && typeof body.fileName === 'string' ? body.fileName : '';
      const fileHash = body && typeof body.fileHash === 'string' ? body.fileHash : '';
      if (!fileName || fileName.length >= 100) return E.validation('Validation Error', [{ param: 'fileName', description: 'fileName is required and must be under 100 characters' }]);
      if (!/^[0-9a-f]{32}$/.test(fileHash)) return E.validation('Validation Error', [{ param: 'fileHash', description: 'fileHash must be an MD5 hex digest' }]);
      const id = newId();
      const contentType = /\.png$/i.test(fileName) ? 'image/png' : (/\.webp$/i.test(fileName) ? 'image/webp' : 'image/jpeg');
      const uploadDetails = {
        acl: 'public-read', bucket: 'webflow-prod-assets', 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
        'X-Amz-Credential': 'AKIAFAKE/20261210/us-east-1/s3/aws4_request', 'X-Amz-Date': '20261210T000000Z',
        key: `${site.id}/${id}_${fileName}`, Policy: Buffer.from(`policy-${id}`).toString('base64'),
        'X-Amz-Signature': crypto.createHash('sha256').update(id).digest('hex'), success_action_status: '201',
        'content-type': contentType, 'Cache-Control': 'max-age=31536000, must-revalidate',
      };
      const hostedUrl = `https://cdn.prod.website-files.com/${site.id}/${id}_${fileName}`;
      state.assets[id] = { id, siteId: site.id, fileName, fileHash, size: body.size, uploadDetails, hostedUrl, uploaded: false, altText: null };
      return {
        status: 200,
        json: {
          uploadDetails, contentType, id, parentFolder: null, uploadUrl: `${origin}/s3/upload/${id}`,
          assetUrl: `https://s3.amazonaws.com/webflow-prod-assets/${site.id}/${id}_${fileName}`, hostedUrl,
          originalFileName: fileName, createdOn: nowIso(), lastUpdated: nowIso(),
        },
      };
    }],
    ['PATCH', /^\/v2\/assets\/([^/]+)$/, 'assets:write', ({ m, body }) => {
      const a = state.assets[m[1]];
      if (!a) return E.notFound('asset');
      if (body && typeof body.altText === 'string') a.altText = body.altText;
      return { status: 200, json: { id: a.id, originalFileName: a.fileName, hostedUrl: a.hostedUrl, altText: a.altText } };
    }],
  ];

  function siteJson(s) {
    const { plan, ...rest } = s; // eslint-disable-line no-unused-vars
    return JSON.parse(JSON.stringify(rest));
  }

  // ── OAuth + S3 (no bearer token) ──
  function oauthRoute(method, path, query, body) {
    if (method === 'GET' && path === '/oauth/authorize') {
      if (query.get('response_type') !== 'code' || query.get('client_id') !== state.app.clientId) return { status: 400, json: { error: 'invalid_request' } };
      const redirect = query.get('redirect_uri') || '';
      if (!/^https?:\/\//.test(redirect)) return { status: 400, json: { error: 'invalid_request' } };
      const scopes = String(query.get('scope') || '').split(' ').filter(Boolean);
      if (!scopes.every((s) => state.app.scopes.includes(s))) return { status: 400, json: { error: 'invalid_scope' } };
      const code = crypto.randomBytes(16).toString('hex');
      state.codes[code] = { redirectUri: redirect, scopes, used: false, expiresAt: Date.now() + 15 * 60 * 1000 };
      const to = new URL(redirect);
      to.searchParams.set('code', code);
      if (query.get('state')) to.searchParams.set('state', query.get('state'));
      return { status: 302, headers: { location: to.toString() } };
    }
    if (method === 'POST' && path === '/oauth/access_token') {
      if (!body || body.client_id !== state.app.clientId || body.client_secret !== state.app.clientSecret) return { status: 400, json: { error: 'invalid_client' } };
      const c = state.codes[body.code];
      if (!c || c.used || c.expiresAt < Date.now() || (c.redirectUri && body.redirect_uri !== c.redirectUri)) return { status: 400, json: { error: 'invalid_grant' } };
      c.used = true;
      const token = crypto.randomBytes(32).toString('hex');
      state.tokens[token] = {
        id: `auth_${token.slice(0, 6)}`, grantType: 'authorization_code', scope: c.scopes.join(','),
        siteIds: state.oauthSiteIds.slice(), workspaceIds: [IDS.workspace], rateLimit: 120,
      };
      return { status: 200, json: { access_token: token, token_type: 'bearer' } };
    }
    if (method === 'POST' && path === '/oauth/revoke_authorization') {
      if (!body || body.client_id !== state.app.clientId || body.client_secret !== state.app.clientSecret) return { status: 400, json: { error: 'invalid_client' } };
      const tok = body.access_token && state.tokens[body.access_token];
      if (!tok) return { status: 400, json: { error: 'invalid_token' } };
      tok.revoked = true;
      state.revoked.push(body.access_token);
      return { status: 200, json: { did_revoke: true } };
    }
    return null;
  }

  function s3Upload(id, req, raw) {
    const a = state.assets[id];
    const xml = (code, msg) => ({ status: 400, text: `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${msg}</Message></Error>`, type: 'application/xml' });
    if (!a) return xml('NoSuchUpload', 'Unknown upload');
    const boundary = (/boundary=(?:"([^"]+)"|([^;]+))/i.exec(req.headers['content-type'] || '') || []).slice(1).find(Boolean);
    if (!boundary) return xml('InvalidRequest', 'Expected multipart/form-data');
    const parts = parseMultipart(raw, boundary);
    if (!parts.length || parts[parts.length - 1].name !== 'file') return xml('InvalidArgument', 'The file must be the last field');
    for (const [k, v] of Object.entries(a.uploadDetails)) {
      const p = parts.find((x) => x.name === k);
      if (!p || p.body.toString('utf8') !== String(v)) return xml('AccessDenied', `Missing or changed policy field ${k}`);
    }
    const file = parts[parts.length - 1].body;
    if (file.length > MAX_IMAGE) return xml('EntityTooLarge', 'Your proposed upload exceeds the maximum allowed size');
    const md5 = crypto.createHash('md5').update(file).digest('hex');
    if (md5 !== a.fileHash) return xml('BadDigest', 'The Content-MD5 you specified did not match what we received');
    a.uploaded = true;
    state.uploads.push({ id, size: file.length, filename: parts[parts.length - 1].filename });
    return { status: 201, text: `<?xml version="1.0" encoding="UTF-8"?><PostResponse><Location>${a.hostedUrl}</Location><Key>${a.uploadDetails.key}</Key></PostResponse>`, type: 'application/xml' };
  }

  // ── fault modes ──
  function fault(method, path, isV2) {
    if (mode === 'ok' || mode === 'deprecation' || mode === 'contract_changed' || mode === 'starter_plan') return null;
    if (match && !match(method, path)) return null;
    if (!isV2) return null;
    switch (mode) {
      case 'invalid_auth': return E.auth();
      case 'forbidden': return path === '/v2/token/introspect' ? null : E.scopes();
      case 'rate_limited': return { ...E.rate(), headers: { 'retry-after': '60' } };
      case 'server_error': return v2Error(500, 'internal_error', 'An internal error occurred');
      case 'html_waf': return { status: 403, text: WAF_PAGE, type: 'text/html; charset=UTF-8' };
      case 'route_removed': return routeNotFound(path);
      case 'validation': return E.validation('Validation Error', [{ param: 'fieldData.post-summary', description: 'Must be at most 10 characters' }]);
      default: return null;
    }
  }

  function send(res, out, extraHeaders = {}) {
    const headers = { ...extraHeaders, ...(out.headers || {}) };
    if (mode === 'deprecation' && (!match || match(res.req.method, res.req.url.split('?')[0]))) {
      headers.deprecation = '@1798761600';
      headers.sunset = 'Thu, 01 Jul 2027 00:00:00 GMT';
      headers.link = '<https://developers.webflow.com/home/changelog>; rel="deprecation"; type="text/html"';
    }
    let payload = '';
    if (out.json !== undefined) {
      let json = out.json;
      if (mode === 'contract_changed' && out.status < 300 && (!match || match(res.req.method, res.req.url.split('?')[0]))) json = breakContract(json);
      payload = JSON.stringify(json);
      headers['content-type'] = 'application/json; charset=utf-8';
    } else if (out.text !== undefined) {
      payload = out.text;
      headers['content-type'] = out.type || 'text/plain';
    }
    headers['x-response-time'] = '12ms';
    res.writeHead(out.status, headers);
    res.end(out.status === 204 ? undefined : payload);
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://fake.local');
      const path = url.pathname;
      const isJson = /application\/json/i.test(req.headers['content-type'] || '');
      let body = null;
      if (isJson && raw.length) {
        try { body = JSON.parse(raw.toString('utf8')); } catch {
          requests.push({ method: req.method, path, query: url.search, headers: req.headers, body: null });
          send(res, E.validation('Validation Error: invalid JSON body'));
          return;
        }
      }
      requests.push({ method: req.method, path, query: url.search, headers: { ...req.headers }, body: body !== null ? body : (raw.length ? { bytes: raw.length } : null) });

      if (path.startsWith('/oauth/')) {
        const out = oauthRoute(req.method, path, url.searchParams, body);
        send(res, out || routeNotFound(path));
        return;
      }
      const s3 = /^\/s3\/upload\/([^/]+)$/.exec(path);
      if (s3 && req.method === 'POST') { send(res, s3Upload(s3[1], req, raw)); return; }

      const isV2 = path.startsWith('/v2/');
      const forced = fault(req.method, path, isV2);
      if (forced) { send(res, forced); return; }
      if (!isV2) { send(res, routeNotFound(path)); return; }

      // Auth
      const authz = String(req.headers.authorization || '');
      const tokenStr = /^Bearer\s+(.+)$/i.exec(authz);
      const tok = tokenStr && state.tokens[tokenStr[1].trim()];
      if (!tok || tok.revoked) { send(res, E.auth()); return; }

      // Rate limit: fixed 60 s window per token.
      const now = Date.now();
      const win = state.rate[tok.id] && now - state.rate[tok.id].start < 60000 ? state.rate[tok.id] : (state.rate[tok.id] = { start: now, count: 0 });
      win.count += 1;
      const rlHeaders = { 'x-ratelimit-limit': String(tok.rateLimit), 'x-ratelimit-remaining': String(Math.max(0, tok.rateLimit - win.count)) };
      if (win.count > tok.rateLimit) { send(res, { ...E.rate(), headers: { 'retry-after': '60' } }, rlHeaders); return; }

      for (const [method, re, scope, handler] of routes) {
        if (method !== req.method) continue;
        const m = re.exec(path);
        if (!m) continue;
        if (scope && !hasScope(tok, scope)) { send(res, E.scopes(), rlHeaders); return; }
        let out;
        try {
          out = handler({ tok, m, body: body || {}, query: url.searchParams, req });
        } catch (err) {
          out = v2Error(500, 'internal_error', 'An internal error occurred');
        }
        send(res, out, rlHeaders);
        return;
      }
      send(res, routeNotFound(path), rlHeaders);
    });
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;

  return {
    origin,
    baseUrl: `${origin}/v2`,
    port: server.address().port,
    get state() { return state; },
    requests,
    tokens: TOKENS,
    ids: IDS,
    app: APP,
    setMode(next, opts = {}) {
      mode = next || 'ok';
      match = typeof opts.match === 'function' ? opts.match : null;
    },
    get mode() { return mode; },
    reset() {
      state = seed();
      mode = 'ok';
      match = null;
      requests.length = 0;
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = { start, TOKENS, IDS, APP, parseMultipart };
