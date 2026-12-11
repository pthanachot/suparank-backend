'use strict';

/**
 * Fake Wix REST API for the Publish adapter tests, built from the mock spec
 * in pub/research/provider-wix.md section 11. A real local http server on
 * 127.0.0.1 with Wix's paths, headers, validation rules and error bodies.
 *
 *   const fake = await start();
 *   process.env.PUBLISH_WIX_API_BASE = fake.baseUrl;
 *   fake.setMode('rate_limited');
 *   fake.requests   // every request: { method, path, query, headers, body }
 *   fake.state      // members, categories, tags, drafts, posts, files, knobs
 *   await fake.close();
 *
 * Wix behaviour kept on purpose:
 *   - a wrong key / site answers 403 {"message":"","details":{}} (observed), not 401
 *   - a missing scope answers 403 PERMISSION_DENIED
 *   - 428 BLOG_NOT_INSTALLED on blog calls when the Blog app is missing
 *   - create needs memberId; publish:true may still say status UNPUBLISHED
 *   - url { base, path } only with fieldsets=URL; comma-separated fieldsets -> 400
 *   - Create Category does not dedupe; Create Tag does (label at the top level)
 *   - media import answers PENDING without `media`; the file turns READY later
 *   - the converter keeps <img> only with the IMAGE plugin (as src.url); node
 *     ids restart at n0 on every call (so joined chunks collide)
 *   - TEXT nodes directly under root / LIST_ITEM / BLOCKQUOTE / TABLE_CELL -> 400
 *   - IMAGE nodes without width/height -> 400; post over 400 KB -> 400
 *
 * Modes (setMode): ok, invalid_auth, unauthorized, forbidden, rate_limited
 * (429 + Retry-After 7), rate_limited_bare (429, no header, like real Wix),
 * server_error (500), html_waf (HTML 403 page), not_found, validation,
 * echo_secret (400 that echoes the Authorization header), blog_not_installed,
 * contract_changed (renames fields the adapter relies on), deprecation
 * (Deprecation / Sunset / Link headers on every response), slow_create (the
 * create is saved, the answer comes after state.createDelayMs),
 * create_5xx_after_save (the create is saved, the answer is 503).
 */

const http = require('http');
const crypto = require('crypto');
const cheerio = require('cheerio');

const SCOPES = Object.freeze({
  MANAGE_BLOG: 'SCOPE.DC-BLOG.MANAGE-BLOG',
  READ_BLOGS: 'SCOPE.DC-BLOG.READ-BLOGS',
  READ_DRAFTS: 'SCOPE.DC-BLOG.READ-DRAFT-POSTS',
  MANAGE_MEDIA: 'SCOPE.DC-MEDIA.MANAGE-MEDIAMANAGER',
  READ_MEDIA: 'SCOPE.DC-MEDIA.READ-MEDIAMANAGER',
  READ_MEMBERS: 'SCOPE.DC-MEMBERS.READ-MEMBERS',
  MANAGE_RICOS: 'SCOPE.DC-RICOS.MANAGE-DOCUMENTS',
  READ_SITES: 'SCOPE.ACC-DC-OS.READ-SITE',
});

const ACTIONS = ['UPDATE', 'UPDATE_PUBLISH', 'UPDATE_SCHEDULE', 'UPDATE_REVERT_TO_DRAFT', 'UPDATE_CANCEL_SCHEDULE', 'UPDATE_REJECT', 'UPDATE_PUBLICATION'];
const PLUGINS = ['ACTION_BUTTON', 'AUDIO', 'CODE_BLOCK', 'COLLAPSIBLE_LIST', 'DIVIDER', 'EMOJI', 'FILE', 'GALLERY', 'GIPHY', 'HASHTAG',
  'HEADING', 'HTML', 'IMAGE', 'INDENT', 'LAYOUT', 'LINE_SPACING', 'LINK', 'LINK_BUTTON', 'LINK_PREVIEW', 'MENTIONS', 'POLL', 'SPOILER',
  'TABLE', 'TEXT_COLOR', 'TEXT_HIGHLIGHT', 'VERTICAL_EMBED', 'VIDEO', 'FONT_FAMILY', 'CARD', 'SMART_BLOCK', 'TOC', 'SHAPE', 'SLOT'];
const MODES = ['ok', 'invalid_auth', 'unauthorized', 'forbidden', 'rate_limited', 'rate_limited_bare', 'server_error', 'html_waf',
  'not_found', 'validation', 'echo_secret', 'blog_not_installed', 'contract_changed', 'deprecation', 'slow_create', 'create_5xx_after_save'];
const EXT_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' };
const MAX_POST_BYTES = 400 * 1024;

const EMPTY = { message: '', details: {} };

function uuid() {
  return crypto.randomUUID();
}

function hex(n) {
  return crypto.randomBytes(n).toString('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function slugify(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 100) || 'post';
}

function clone(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

function validationError(message, field, rule = 'CUSTOM') {
  return { message, details: { validationError: { fieldViolations: [{ field, description: message, violatedRule: rule }] } } };
}

function appError(message, code, description) {
  return { message, details: { applicationError: { code, description: description || message } } };
}

// ─── tiny HTML -> Ricos converter (mock spec 11.2 #12) ─────────────────────

function makeConverter(plugins) {
  let n = 0;
  const id = () => `n${n++}`; // restarts per call on purpose
  const hasImage = plugins.includes('IMAGE');

  function textNodes($, el, decorations = []) {
    const out = [];
    $(el).contents().each((_, c) => {
      if (c.type === 'text') {
        const text = String(c.data || '').replace(/\s+/g, ' ');
        if (text) out.push({ type: 'TEXT', id: '', nodes: [], textData: { text, decorations: clone(decorations) } });
        return;
      }
      if (c.type !== 'tag') return;
      const tag = c.name;
      let more = decorations;
      if (tag === 'strong' || tag === 'b') more = [...decorations, { type: 'BOLD', fontWeightValue: 700 }];
      else if (tag === 'em' || tag === 'i') more = [...decorations, { type: 'ITALIC', italicData: true }];
      else if (tag === 'a') more = [...decorations, { type: 'LINK', linkData: { link: { url: c.attribs.href || '', target: 'BLANK', rel: { nofollow: false } } } }];
      else if (tag === 'br') { out.push({ type: 'TEXT', id: '', nodes: [], textData: { text: ' ', decorations: [] } }); return; }
      else if (tag === 'img') return; // inline images are not kept by this mock
      out.push(...textNodes($, c, more));
    });
    return out;
  }

  const paragraph = (nodes) => ({ type: 'PARAGRAPH', id: id(), nodes, paragraphData: {} });

  function imageNode($, img, captionEl) {
    const a = img.attribs || {};
    const node = {
      type: 'IMAGE',
      id: id(),
      nodes: [],
      imageData: {
        containerData: { width: { size: 'CONTENT' }, alignment: 'CENTER' },
        image: { src: { url: a.src || '' } },
        altText: a.alt || '',
      },
    };
    if (Number(a.width) > 0) node.imageData.image.width = Number(a.width);
    if (Number(a.height) > 0) node.imageData.image.height = Number(a.height);
    if (captionEl) node.nodes.push({ type: 'CAPTION', id: id(), nodes: textNodes($, captionEl) });
    return node;
  }

  function block($, el) {
    if (el.type === 'text') {
      const t = String(el.data || '').trim();
      return t ? [paragraph([{ type: 'TEXT', id: '', nodes: [], textData: { text: t.replace(/\s+/g, ' '), decorations: [] } }])] : [];
    }
    if (el.type !== 'tag') return [];
    const tag = el.name;
    if (tag === 'p') return [paragraph(textNodes($, el))];
    if (/^h[1-6]$/.test(tag)) return [{ type: 'HEADING', id: id(), nodes: textNodes($, el), headingData: { level: Number(tag[1]) } }];
    if (tag === 'ul' || tag === 'ol') {
      const items = $(el).children('li').toArray().map((li) => ({ type: 'LIST_ITEM', id: id(), nodes: [paragraph(textNodes($, li))] }));
      return [{ type: tag === 'ul' ? 'BULLETED_LIST' : 'ORDERED_LIST', id: id(), nodes: items }];
    }
    if (tag === 'blockquote') return [{ type: 'BLOCKQUOTE', id: id(), nodes: [paragraph(textNodes($, el))] }];
    if (tag === 'hr') return [{ type: 'DIVIDER', id: id(), nodes: [], dividerData: {} }];
    if (tag === 'pre') return [{ type: 'CODE_BLOCK', id: id(), nodes: [{ type: 'TEXT', id: '', nodes: [], textData: { text: $(el).text().replace(/\n/g, ' '), decorations: [] } }] }];
    if (tag === 'table') {
      const rows = $(el).find('tr').toArray().map((tr) => ({
        type: 'TABLE_ROW',
        id: id(),
        nodes: $(tr).children('td,th').toArray().map((td) => ({ type: 'TABLE_CELL', id: id(), nodes: [paragraph(textNodes($, td))] })),
      }));
      return [{ type: 'TABLE', id: id(), nodes: rows, tableData: {} }];
    }
    if (tag === 'figure') {
      const img = $(el).find('img').get(0);
      if (!img || !hasImage) return []; // images silently dropped without the IMAGE plugin
      return [imageNode($, img, $(el).find('figcaption').get(0))];
    }
    if (tag === 'img') return hasImage ? [imageNode($, el, null)] : [];
    // div, section and unknown wrappers: their children
    return $(el).contents().toArray().flatMap((c) => block($, c));
  }

  return (html) => {
    const $ = cheerio.load(html, null, false);
    return $.root().contents().toArray().flatMap((c) => block($, c));
  };
}

// ─── Ricos rules the create / update endpoints enforce ─────────────────────

function ricosViolation(nodes, parentType = 'ROOT') {
  for (const node of nodes || []) {
    if (!node || typeof node !== 'object') return 'Expected an object';
    if (node.type === 'TEXT' && ['ROOT', 'LIST_ITEM', 'BLOCKQUOTE', 'TABLE_CELL'].includes(parentType)) {
      return 'Expected a paragraph node but found TEXT';
    }
    if (node.type === 'TEXT' && typeof get(node, 'textData.text') === 'string' && node.textData.text.includes('\n')) {
      return 'Text must not contain line breaks';
    }
    if (node.type === 'IMAGE') {
      const img = get(node, 'imageData.image') || {};
      if (!(Number(img.width) > 0) || !(Number(img.height) > 0)) return 'imageData.image.width and height are required';
    }
    const inner = ricosViolation(node.nodes, node.type);
    if (inner) return inner;
  }
  return null;
}

function collectIds(nodes, out = []) {
  for (const n of nodes || []) {
    if (n && n.id) out.push(n.id);
    if (n && n.nodes) collectIds(n.nodes, out);
  }
  return out;
}

function get(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

// ─── server ─────────────────────────────────────────────────────────────────

function defaultState(opts = {}) {
  const memberA = { id: '8a8b9b73-4da8-47a5-8268-4396e68a0605', contactId: uuid(), status: 'APPROVED', profile: { nickname: 'Dana Writer', slug: 'dana' } };
  const memberB = { id: 'c3f0d2aa-1111-4c4c-9a9a-0123456789ab', contactId: uuid(), status: 'BLOCKED', profile: { nickname: 'Blocked Bob', slug: 'bob' } };
  return {
    // A realistic key: "IST." + a JWT-like string with - and _ in it.
    apiKey: opts.apiKey || `IST.eyJraWQiOiJQb3pIX2FDMiIsImFsZyI6IlJTMjU2In0.${crypto.randomBytes(48).toString('base64url')}-x_${hex(8)}`,
    siteId: opts.siteId || 'd6e22aef-5f4b-4c39-a0c1-2b9e0c4f7a10',
    accountId: opts.accountId || 'a1b2c3d4-0000-4e4e-8f8f-112233445566',
    siteDisplayName: opts.siteDisplayName || 'Acme Runs',
    // url.base as Wix gives it: a premium domain with the scheme, or a free site without one.
    base: opts.base || 'https://www.acme-runs.com',
    viewUrl: opts.viewUrl || 'https://www.acme-runs.com',
    scopes: new Set(opts.scopes || Object.values(SCOPES)),
    blogInstalled: opts.blogInstalled !== false,
    createStatus: opts.createStatus || 'UNPUBLISHED', // what create with publish:true reports
    convertLimit: opts.convertLimit || 30000,
    fileReadyAfterPolls: opts.fileReadyAfterPolls == null ? 1 : opts.fileReadyAfterPolls,
    fileDims: opts.fileDims || { width: 1600, height: 900 },
    quotaExceeded: false,
    createDelayMs: opts.createDelayMs || 300,
    liveHiddenReads: 0,        // Get Post answers 404 this many times after a publish (lag)
    publishNeedsMember: false, // POST /publish wants an owner (UNVERIFIED in docs)
    dropSeoDescription: false, // Wix does not keep the meta description tag
    queryListsLive: false,     // Query Draft Posts also lists PUBLISHED drafts (research: it does not)
    uploadAuthLeaks: 0,        // requests to the upload URL that carried an Authorization header
    members: opts.members || [memberA, memberB],
    categories: opts.categories || [
      { id: '10a5d26e-5028-4f74-92be-e5163c06b58b', label: 'Running', postCount: 1, slug: 'running', displayPosition: 0, language: 'en' },
      { id: '20b6e37f-6139-4085-a3cf-f6274d17c69c', label: 'Gear', postCount: 0, slug: 'gear', displayPosition: 1, language: 'en' },
    ],
    tags: opts.tags || [
      { id: '191dcdb7-9319-456d-9a66-eba05ef87bb7', label: 'trail', slug: 'trail', publishedPostCount: 1, language: 'en' },
    ],
    drafts: new Map(),
    posts: new Map(),
    files: new Map(),
    uploads: new Map(),
  };
}

async function start(opts = {}) {
  const state = defaultState(opts);
  const requests = [];
  let mode = 'ok';
  let baseUrl = '';

  function setMode(next) {
    if (!MODES.includes(next)) throw new Error(`unknown wix fake mode ${next}`);
    mode = next;
    state.blogInstalled = next === 'blog_not_installed' ? false : opts.blogInstalled !== false;
  }

  function send(res, status, body, extraHeaders = {}) {
    const headers = {
      'content-type': 'application/json',
      'x-wix-request-id': hex(8),
      'x-wix-responded-by': 'wix.blog.v3:mock',
      'access-control-expose-headers': 'x-wix-request-id, x-wix-consistent',
      ...extraHeaders,
    };
    if (mode === 'deprecation') {
      headers.deprecation = '@1798761600';
      headers.sunset = 'Thu, 01 Jul 2027 00:00:00 GMT';
      headers.link = '<https://dev.wix.com/changelog>; rel="deprecation"';
    }
    res.writeHead(status, headers);
    res.end(body === undefined ? '' : JSON.stringify(body));
  }

  function sendHtml(res, status, html) {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  }

  // URL fieldsets are repeated parameters; a comma-separated value is a 400.
  function fieldsetsOf(query, res) {
    const list = query.getAll('fieldsets');
    if (list.some((v) => v.includes(','))) {
      send(res, 400, validationError('fieldsets must be repeated, not comma separated', 'fieldsets'));
      return null;
    }
    return list;
  }

  function pagingLimit(raw, res, field) {
    if (raw == null || raw === '') return 50;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 100) {
      send(res, 400, validationError(`${field} must be between 1 and 100`, field, 'MAX'));
      return null;
    }
    return n;
  }

  function urlFor(slug) {
    return { base: state.base, path: `/post/${slug}` };
  }

  function uniqueSlug(slug, ownId) {
    const taken = (s) => [...state.drafts.values()].some((d) => d.id !== ownId && d.seoSlug === s);
    if (!taken(slug)) return slug;
    let n = 1;
    while (taken(`${slug}-${n}`)) n += 1;
    return `${slug}-${n}`;
  }

  function draftView(d, fieldsets, statusOverride) {
    const v = clone({ ...d, richContent: undefined });
    delete v.richContent;
    v.status = statusOverride || d.status;
    if (fieldsets.includes('URL')) v.url = urlFor(d.seoSlug);
    if (fieldsets.includes('RICH_CONTENT')) v.richContent = clone(d.richContent);
    if (state.dropSeoDescription && v.seoData && Array.isArray(v.seoData.tags)) {
      v.seoData.tags = v.seoData.tags.filter((t) => !(t.type === 'meta' && get(t, 'props.name') === 'description'));
    }
    return v;
  }

  function postView(p, fieldsets) {
    const v = {
      id: p.id, title: p.title, excerpt: p.excerpt, slug: p.slug, firstPublishedDate: p.firstPublishedDate,
      lastPublishedDate: p.lastPublishedDate, createdDate: p.createdDate, memberId: p.memberId, categoryIds: p.categoryIds,
      tagIds: p.tagIds, media: p.media, hashtags: [], commentingEnabled: true, minutesToRead: 3, featured: false,
      pinned: false, hasUnpublishedChanges: false, preview: false, moderationDetails: {}, language: 'en',
    };
    if (fieldsets.includes('URL')) v.url = urlFor(p.slug);
    if (fieldsets.includes('RICH_CONTENT')) v.richContent = clone(p.richContent);
    if (fieldsets.includes('SEO')) v.seoData = clone(p.seoData);
    return v;
  }

  function goLive(d) {
    const at = nowIso();
    d.status = 'PUBLISHED';
    d.firstPublishedDate = d.firstPublishedDate || at;
    d.hasUnpublishedChanges = false;
    state.posts.set(d.id, {
      ...clone(d), slug: d.seoSlug, lastPublishedDate: at, createdDate: d.createdDate,
    });
    d.liveHiddenLeft = state.liveHiddenReads;
  }

  // Checks shared by create and update (mock spec 11.2 #14, steps 2-6).
  function checkDraftFields(dp, { needOwner }) {
    if (needOwner && !dp.memberId) return { status: 400, body: { message: 'Missing post owner information', details: {} } };
    if (dp.memberId && !state.members.some((m) => m.id === dp.memberId)) {
      return { status: 400, body: appError(`INVALID_ARGUMENT: Invalid request body memberIds:[${dp.memberId}] do not exist`, 'INVALID_REQUEST_DATA') };
    }
    const limits = [['title', 200], ['excerpt', 500], ['seoSlug', 100]];
    for (const [f, max] of limits) {
      if (typeof dp[f] === 'string' && dp[f].length > max) return { status: 400, body: validationError(`draftPost.${f} must be at most ${max} characters`, `draftPost.${f}`, 'MAX') };
    }
    const arrays = [['categoryIds', 10], ['tagIds', 30], ['relatedPostIds', 3], ['hashtags', 100]];
    for (const [f, max] of arrays) {
      if (Array.isArray(dp[f]) && dp[f].length > max) return { status: 400, body: validationError(`draftPost.${f} has too many items`, `draftPost.${f}`, 'MAX') };
    }
    if (dp.richContent) {
      if (!Array.isArray(dp.richContent.nodes)) return { status: 400, body: { message: 'Expected an object', details: {} } };
      const v = ricosViolation(dp.richContent.nodes);
      if (v) return { status: 400, body: { message: v, details: {} } };
      const ids = collectIds(dp.richContent.nodes);
      if (new Set(ids).size !== ids.length) return { status: 400, body: { message: 'Node ids must be unique', details: {} } };
      if (Buffer.byteLength(JSON.stringify(dp.richContent)) > MAX_POST_BYTES) {
        return { status: 400, body: appError('Post content is too large', 'POST_CONTENT_TOO_LARGE') };
      }
    }
    if (dp.seoData && Array.isArray(dp.seoData.tags) && dp.seoData.tags.some((t) => t.type === 'title' && t.custom === true)) {
      return { status: 400, body: appError('Tag type is not allowed', 'TAG_TYPE_NOT_ALLOWED') };
    }
    if (dp.media && !get(dp, 'media.wixMedia.image.id')) return { status: 400, body: validationError('media.wixMedia.image.id is required', 'draftPost.media') };
    return null;
  }

  function scopeFor(method, path) {
    if (path.startsWith('/site-list/')) return SCOPES.READ_SITES;
    if (path.startsWith('/members/')) return SCOPES.READ_MEMBERS;
    if (path.startsWith('/ricos/')) return SCOPES.MANAGE_RICOS;
    if (path === '/site-media/v1/files/get-file-by-id') return SCOPES.READ_MEDIA;
    if (path.startsWith('/site-media/')) return SCOPES.MANAGE_MEDIA;
    if (path.startsWith('/blog/v3/draft-posts') && method === 'GET') return SCOPES.READ_DRAFTS;
    if (path === '/blog/v3/draft-posts/query') return SCOPES.READ_DRAFTS;
    if (path.startsWith('/blog/v3/draft-posts')) return SCOPES.MANAGE_BLOG;
    if (path === '/blog/v3/tags' && method === 'POST') return SCOPES.MANAGE_BLOG;
    if (path === '/blog/v3/categories' && method === 'POST') return SCOPES.MANAGE_BLOG;
    if (path.startsWith('/blog/')) return SCOPES.READ_BLOGS;
    return null;
  }

  /** Mode faults that replace the whole answer. Returns true when handled. */
  function fault(res, path) {
    if (mode === 'invalid_auth') { send(res, 403, EMPTY); return true; }
    if (mode === 'unauthorized') { send(res, 401, EMPTY); return true; }
    if (mode === 'forbidden') {
      send(res, 403, { message: 'PERMISSION_DENIED', details: { applicationError: { code: 'PERMISSION_DENIED', description: 'Missing permission' } } });
      return true;
    }
    if (mode === 'rate_limited') { send(res, 429, EMPTY, { 'retry-after': '7' }); return true; }
    if (mode === 'rate_limited_bare') { send(res, 429, EMPTY); return true; }
    if (mode === 'server_error') { send(res, 500, EMPTY); return true; }
    if (mode === 'html_waf') {
      sendHtml(res, 403, '<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body><h1>Sorry, you have been blocked</h1></body></html>');
      return true;
    }
    if (mode === 'not_found') { send(res, 404, { message: 'Entity not found', details: {} }); return true; }
    if (mode === 'validation') { send(res, 422, validationError('paging.limit must not be greater than 100', 'paging.limit', 'MAX')); return true; }
    if (mode === 'echo_secret' && path !== '/site-media/v1/files/get-file-by-id') {
      // A badly behaved upstream that echoes the key back.
      send(res, 400, { message: `Invalid request for key ${res.reqAuth || ''}`, details: {} });
      return true;
    }
    return false;
  }

  /** Wix auth rules (mock spec 11.1). Returns true when the request was refused. */
  function refuseAuth(req, res, method, path) {
    const auth = req.headers.authorization;
    if (!auth || auth !== state.apiKey) { send(res, 403, EMPTY); return true; }
    const siteHeader = req.headers['wix-site-id'];
    const accountHeader = req.headers['wix-account-id'];
    if (path.startsWith('/site-list/')) {
      if (siteHeader) { send(res, 400, { message: 'Send wix-site-id or wix-account-id, not both', details: {} }); return true; }
      if (accountHeader !== state.accountId) { send(res, 403, EMPTY); return true; }
    } else if (siteHeader !== state.siteId) {
      send(res, 403, EMPTY);
      return true;
    }
    const scope = scopeFor(method, path);
    if (scope && !state.scopes.has(scope)) {
      send(res, 403, { message: 'PERMISSION_DENIED', details: { applicationError: { code: 'PERMISSION_DENIED', description: 'Missing permission' } } });
      return true;
    }
    if (path.startsWith('/blog/') && !state.blogInstalled) {
      send(res, 428, appError('FAILED_PRECONDITION', 'BLOG_NOT_INSTALLED', "The Wix Blog app isn't installed on the site."));
      return true;
    }
    return false;
  }

  // Field renames for contract_changed (fields the adapter relies on).
  function changeContract(path, body) {
    if (!body || typeof body !== 'object') return body;
    if (path === '/blog/v3/categories') return { items: body.categories, metaData: body.metaData };
    if (path === '/ricos/v1/ricos-document/convert/to-ricos') return { document: { blocks: get(body, 'document.nodes'), metadata: { version: 2 } } };
    if (body.draftPost) {
      const { id, ...rest } = body.draftPost;
      return { draftPost: { ...rest, postId: id } };
    }
    if (body.post) {
      const { url, ...rest } = body.post;
      return { post: { ...rest, link: url } };
    }
    return body;
  }

  async function route(req, res, method, path, query, body) {
    const ok = (payload, status = 200) => send(res, status, mode === 'contract_changed' ? changeContract(path, payload) : payload);
    let m;

    // ── Account level: site list ──
    if (method === 'POST' && path === '/site-list/v2/sites/query') {
      return ok({
        sites: [{ id: state.siteId, displayName: state.siteDisplayName, published: true, premium: true, viewUrl: state.viewUrl, namespace: 'WIX', editorType: 'EDITOR', domainConnected: true }],
        metadata: { hasNext: false, cursors: {} },
      });
    }

    // ── Categories ──
    if (method === 'GET' && path === '/blog/v3/categories') {
      const fieldsets = fieldsetsOf(query, res);
      if (!fieldsets) return undefined;
      const limit = pagingLimit(query.get('paging.limit'), res, 'paging.limit');
      if (limit == null) return undefined;
      const offset = Number(query.get('paging.offset') || 0);
      const page = state.categories.slice(offset, offset + limit).map((c) => ({
        ...clone(c), ...(fieldsets.includes('URL') ? { url: { base: state.base, path: `/blog/categories/${c.slug}` } } : {}),
      }));
      return ok({ categories: page, metaData: { count: page.length, offset, total: state.categories.length } });
    }
    if (method === 'POST' && path === '/blog/v3/categories') {
      const label = get(body, 'category.label');
      if (typeof label !== 'string' || !label.trim() || label.length > 35) return send(res, 400, validationError('category.label must be 1 to 35 characters', 'category.label'));
      const cat = { id: uuid(), label, postCount: 0, slug: slugify(label), displayPosition: state.categories.length, language: 'en' };
      state.categories.push(cat); // no dedupe, like Wix
      return ok({ category: cat });
    }

    // ── Tags ──
    if (method === 'POST' && path === '/blog/v3/tags/query') {
      const limit = pagingLimit(get(body, 'query.paging.limit'), res, 'query.paging.limit');
      if (limit == null) return undefined;
      const offset = Number(get(body, 'query.paging.offset') || 0);
      const page = state.tags.slice(offset, offset + limit).map(clone);
      return ok({ tags: page, pagingMetadata: { count: page.length, offset, total: state.tags.length, tooManyToCount: false } });
    }
    if (method === 'POST' && path === '/blog/v3/tags') {
      const label = body && body.label;
      if (typeof label !== 'string' || !label.trim()) return send(res, 400, validationError('label must not be empty', 'label'));
      if (label.length > 200) return send(res, 400, validationError('label must be at most 200 characters', 'label', 'MAX'));
      let tag = state.tags.find((t) => t.label === label);
      if (!tag) {
        tag = { id: uuid(), label, slug: slugify(label), publishedPostCount: 0, language: body.language || 'en', createdDate: nowIso() };
        state.tags.push(tag);
      }
      return ok({ tag: clone(tag) });
    }

    // ── Members ──
    if (method === 'GET' && path === '/members/v1/members') {
      const limit = pagingLimit(query.get('paging.limit'), res, 'paging.limit');
      if (limit == null) return undefined;
      const offset = Number(query.get('paging.offset') || 0);
      // Like Wix: the default PUBLIC fieldset returns status, privacyStatus and
      // activityStatus as UNKNOWN; only EXTENDED or FULL show the real values.
      const sets = query.getAll('fieldsets');
      const detailed = sets.includes('EXTENDED') || sets.includes('FULL');
      const page = state.members.slice(offset, offset + limit).map(clone)
        .map((mem) => (detailed ? mem : { ...mem, status: 'UNKNOWN', privacyStatus: 'UNKNOWN', activityStatus: 'UNKNOWN' }));
      return ok({ members: page, metadata: { count: page.length, offset, total: state.members.length } });
    }
    if (method === 'GET' && (m = /^\/members\/v1\/members\/([^/]+)$/.exec(path))) {
      const member = state.members.find((x) => x.id === decodeURIComponent(m[1]));
      if (!member) return send(res, 404, appError('Member not found', 'MEMBER_NOT_FOUND'));
      return ok({ member: clone(member) });
    }

    // ── Media ──
    if (method === 'POST' && path === '/site-media/v1/files/import') {
      const url = body && body.url;
      if (typeof url !== 'string' || !/^https?:\/\/[^\s]+$/i.test(url)) return send(res, 400, validationError('url must be a valid URL', 'url'));
      const ext = (/\.([a-z0-9]+)(?:[?#]|$)/i.exec(url) || /\.([a-z0-9]+)$/i.exec(String(body.displayName || '')) || [])[1];
      const mime = body.mimeType || EXT_MIME[String(ext || '').toLowerCase()];
      if (!mime) return send(res, 400, validationError('Cannot determine the MIME type of the file', 'mimeType'));
      if (state.quotaExceeded) return send(res, 400, appError('Site quota has been exceeded.', 'SITE_QUOTA_EXCEEDED'));
      const fext = (mime.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
      const file = {
        id: `${hex(3)}_${hex(16)}~mv2.${fext}`, displayName: body.displayName || 'file', mediaType: 'IMAGE',
        operationStatus: 'PENDING', sourceUrl: url, private: false, siteId: state.siteId, mimeType: mime,
        parentFolderId: body.filePath || 'media-root', createdDate: nowIso(),
      };
      file.url = `https://static.wixstatic.com/media/${file.id}`;
      state.files.set(file.id, { ...file, pollsLeft: state.fileReadyAfterPolls });
      return ok({ file });
    }
    if (method === 'GET' && path === '/site-media/v1/files/get-file-by-id') {
      const stored = state.files.get(query.get('fileId') || '');
      if (!stored) return send(res, 404, { message: 'File not found', details: {} });
      const { pollsLeft, ...file } = stored;
      if (pollsLeft > 0) {
        stored.pollsLeft -= 1;
        return ok({ file });
      }
      stored.operationStatus = 'READY';
      return ok({
        file: {
          ...file, operationStatus: 'READY',
          media: { image: { image: { id: file.id, url: file.url, width: state.fileDims.width, height: state.fileDims.height } } },
        },
      });
    }
    if (method === 'POST' && path === '/site-media/v1/files/generate-upload-url') {
      if (!body || !body.mimeType) return send(res, 400, validationError('mimeType must not be empty', 'mimeType'));
      if (state.quotaExceeded) return send(res, 400, appError('Site quota has been exceeded.', 'SITE_QUOTA_EXCEEDED'));
      const token = hex(12);
      state.uploads.set(token, { mimeType: body.mimeType, fileName: body.fileName || 'file' });
      return ok({ uploadUrl: `${baseUrl}/_upload/${token}` });
    }

    // ── Ricos ──
    if (method === 'POST' && path === '/ricos/v1/ricos-document/convert/to-ricos') {
      const sources = ['html', 'markdown', 'plainText'].filter((k) => typeof (body && body[k]) === 'string');
      if (sources.length !== 1) return send(res, 400, validationError('Exactly one of html, markdown or plainText is required', 'html'));
      const text = body[sources[0]];
      if (text.length > state.convertLimit) return send(res, 400, validationError(`${sources[0]} must be at most ${state.convertLimit} characters`, sources[0], 'MAX'));
      const plugins = get(body, 'options.plugins') || [];
      if (!Array.isArray(plugins) || plugins.length > 100 || plugins.some((p) => !PLUGINS.includes(p))) {
        return send(res, 400, validationError('options.plugins has an invalid value', 'options.plugins'));
      }
      const nodes = sources[0] === 'html' ? makeConverter(plugins)(text) : [];
      return ok({ document: { nodes, metadata: { version: 1 } } });
    }

    // ── Draft posts ──
    if (method === 'POST' && path === '/blog/v3/draft-posts') {
      const dp = body && body.draftPost;
      if (!dp || typeof dp !== 'object') return send(res, 400, validationError('draftPost must not be empty', 'draftPost'));
      const bad = checkDraftFields(dp, { needOwner: true });
      if (bad) return send(res, bad.status, bad.body);
      if (body.publish === true && !String(dp.title || '').trim()) {
        return send(res, 400, appError('Post title is required to publish', 'POST_TITLE_REQUIRED'));
      }
      const at = nowIso();
      const d = {
        id: uuid(), title: dp.title || '', memberId: dp.memberId, excerpt: dp.excerpt || '',
        seoSlug: uniqueSlug(dp.seoSlug || slugify(dp.title), null), richContent: clone(dp.richContent) || { nodes: [] },
        seoData: clone(dp.seoData) || { tags: [] }, categoryIds: (dp.categoryIds || []).filter((cid) => state.categories.some((c) => c.id === cid)),
        tagIds: dp.tagIds || [], media: clone(dp.media) || null, status: 'UNPUBLISHED', hasUnpublishedChanges: false,
        createdDate: at, editedDate: at, minutesToRead: 3, language: 'en', hashtags: [], relatedPostIds: [], pricingPlanIds: [],
      };
      state.drafts.set(d.id, d);
      if (body.publish === true) goLive(d);
      const fieldsets = Array.isArray(body.fieldsets) ? body.fieldsets : [];
      const view = draftView(d, fieldsets, body.publish === true ? state.createStatus : 'UNPUBLISHED');
      if (body.publish === true) { view.changeOrigin = 'PUBLISH'; view.hasUnpublishedChanges = false; }
      if (mode === 'slow_create') {
        await new Promise((r) => { setTimeout(r, state.createDelayMs); });
        if (res.destroyed || res.writableEnded) return undefined;
      }
      if (mode === 'create_5xx_after_save') return send(res, 503, EMPTY);
      return ok({ draftPost: view });
    }
    if (method === 'POST' && path === '/blog/v3/draft-posts/query') {
      const limit = pagingLimit(get(body, 'query.paging.limit'), res, 'query.paging.limit');
      if (limit == null) return undefined;
      if (get(body, 'query.filter') && Object.keys(body.query.filter).some((k) => !['status', 'title'].includes(k))) {
        return send(res, 400, validationError('Field is not declared as filterable', 'query.filter'));
      }
      const list = [...state.drafts.values()].filter((d) => state.queryListsLive || d.status !== 'PUBLISHED').reverse().slice(0, limit);
      return ok({ draftPosts: list.map((d) => draftView(d, [])), pagingMetadata: { count: list.length, offset: 0, total: list.length } });
    }
    if ((m = /^\/blog\/v3\/draft-posts\/([^/]+)\/publish$/.exec(path)) && method === 'POST') {
      const d = state.drafts.get(decodeURIComponent(m[1]));
      if (!d) return send(res, 404, { message: 'Entity not found', details: {} });
      if (!String(d.title || '').trim()) return send(res, 400, appError('Post title is required to publish', 'POST_TITLE_REQUIRED'));
      if (state.publishNeedsMember) return send(res, 400, { message: 'Missing post owner information', details: {} });
      goLive(d);
      return ok({ postId: d.id });
    }
    if ((m = /^\/blog\/v3\/draft-posts\/([^/]+)$/.exec(path))) {
      const id = decodeURIComponent(m[1]);
      const d = state.drafts.get(id);
      if (method === 'GET') {
        const fieldsets = fieldsetsOf(query, res);
        if (!fieldsets) return undefined;
        if (!d) return send(res, 404, { message: 'Entity not found', details: {} });
        return ok({ draftPost: draftView(d, fieldsets) });
      }
      if (method === 'PATCH') {
        if (!d) return send(res, 404, { message: 'Entity not found', details: {} });
        const dp = (body && body.draftPost) || {};
        if (dp.id && dp.id !== id) return send(res, 400, validationError('draftPost.id must match the path', 'draftPost.id'));
        const action = body.action || 'UPDATE';
        if (!ACTIONS.includes(action)) return send(res, 400, { message: `action enum must be in [${ACTIONS.join(', ')}]`, details: {} });
        const needOwner = action === 'UPDATE_PUBLISH' || action === 'UPDATE_SCHEDULE';
        const bad = checkDraftFields(dp, { needOwner });
        if (bad) return send(res, bad.status, bad.body);
        const wasLive = d.status === 'PUBLISHED';
        for (const [k, v] of Object.entries(dp)) {
          if (k === 'id') continue;
          if (k === 'seoSlug') d.seoSlug = uniqueSlug(v, id);
          else if (k === 'categoryIds') d.categoryIds = (v || []).filter((cid) => state.categories.some((c) => c.id === cid));
          else d[k] = clone(v);
        }
        d.editedDate = nowIso();
        if (needOwner && !String(d.title || '').trim()) return send(res, 400, appError('Post title is required', 'POST_TITLE_REQUIRED'));
        let reportPending = false;
        if (action === 'UPDATE') {
          if (wasLive) d.hasUnpublishedChanges = true;
        } else if (action === 'UPDATE_PUBLISH') {
          goLive(d);
          reportPending = true; // Wix may still say true right after UPDATE_PUBLISH
        } else if (action === 'UPDATE_SCHEDULE') {
          if (!body.scheduledPublishDate) return send(res, 400, validationError('scheduledPublishDate must not be empty', 'scheduledPublishDate'));
          d.status = 'SCHEDULED';
        } else if (action === 'UPDATE_REVERT_TO_DRAFT') {
          state.posts.delete(id);
          d.status = 'UNPUBLISHED';
        }
        const fieldsets = Array.isArray(body.fieldsets) ? body.fieldsets : [];
        const view = draftView(d, fieldsets);
        if (reportPending) view.hasUnpublishedChanges = true;
        return ok({ draftPost: view });
      }
    }

    // ── Live posts (read only) ──
    if (method === 'GET' && (m = /^\/blog\/v3\/posts\/slugs\/([^/]+)$/.exec(path))) {
      const fieldsets = fieldsetsOf(query, res);
      if (!fieldsets) return undefined;
      const slug = decodeURIComponent(m[1]);
      const p = [...state.posts.values()].find((x) => x.slug === slug);
      if (!p) return send(res, 404, { message: 'Post not found', details: {} });
      return ok({ post: postView(p, fieldsets) });
    }
    if (method === 'POST' && path === '/blog/v3/posts/query') {
      const limit = pagingLimit(get(body, 'query.paging.limit'), res, 'query.paging.limit');
      if (limit == null) return undefined;
      const fieldsets = Array.isArray(body && body.fieldsets) ? body.fieldsets : [];
      const list = [...state.posts.values()].reverse().slice(0, limit).map((p) => postView(p, fieldsets));
      return ok({ posts: list, pagingMetadata: { count: list.length, offset: 0, total: state.posts.size } });
    }
    if (method === 'GET' && (m = /^\/blog\/v3\/posts\/([^/]+)$/.exec(path))) {
      const fieldsets = fieldsetsOf(query, res);
      if (!fieldsets) return undefined;
      const id = decodeURIComponent(m[1]);
      const p = state.posts.get(id);
      const d = state.drafts.get(id);
      if (!p) return send(res, 404, { message: 'Post not found', details: {} });
      if (d && d.liveHiddenLeft > 0) {
        d.liveHiddenLeft -= 1;
        return send(res, 404, { message: 'Post not found', details: {} });
      }
      return ok({ post: postView(p, fieldsets) });
    }

    return send(res, 404, { message: 'Not Found', details: {} });
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const path = u.pathname;
      const method = req.method;
      const raw = Buffer.concat(chunks);
      let body = null;
      const isUpload = path.startsWith('/_upload/');
      if (!isUpload && raw.length) {
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          send(res, 400, { message: 'Expected an object', details: {} });
          return;
        }
      }
      requests.push({ method, path, query: Object.fromEntries([...u.searchParams.keys()].map((k) => [k, u.searchParams.getAll(k)])), headers: { ...req.headers }, body: isUpload ? { bytes: raw.length } : body });
      try {
        // Pre-signed upload URL: on another Wix host in real life, no API key needed.
        if (isUpload && method === 'PUT') {
          if (req.headers.authorization) state.uploadAuthLeaks += 1;
          const up = state.uploads.get(path.slice('/_upload/'.length));
          if (!up) { send(res, 404, { message: 'Upload URL expired', details: {} }); return; }
          if (!raw.length) { send(res, 400, { message: 'Empty file', details: {} }); return; }
          const fext = (up.mimeType.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
          const file = {
            id: `${hex(3)}_${hex(16)}~mv2.${fext}`, displayName: u.searchParams.get('filename') || up.fileName, mediaType: 'IMAGE',
            operationStatus: 'PENDING', private: false, siteId: state.siteId, mimeType: up.mimeType, sizeInBytes: String(raw.length),
          };
          file.url = `https://static.wixstatic.com/media/${file.id}`;
          state.files.set(file.id, { ...file, pollsLeft: state.fileReadyAfterPolls });
          send(res, 200, { file });
          return;
        }
        res.reqAuth = req.headers.authorization;
        if (fault(res, path)) return;
        if (refuseAuth(req, res, method, path)) return;
        await route(req, res, method, path, u.searchParams, body);
      } catch (err) {
        if (!res.headersSent) send(res, 500, { message: '', details: {} });
        // eslint-disable-next-line no-console
        console.error('[wix fake] handler error', err && err.message);
      }
    });
  });

  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    port,
    state,
    requests,
    setMode,
    get mode() { return mode; },
    reset() { requests.length = 0; },
    close: () => new Promise((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

module.exports = { start, SCOPES, MODES, ACTIONS };
