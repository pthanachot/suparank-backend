/**
 * Webflow adapter (pub/SPEC.md section 4, D6-D13, D18-D21) against the local
 * fake Webflow API (tests/helpers/publishFakes/webflow.js). No network, no
 * Mongo: signals are observed with a spy on the signals module.
 *
 *   node --test tests/publishWebflow.test.js
 */
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
delete process.env.WEBFLOW_CLIENT_ID;
delete process.env.WEBFLOW_CLIENT_SECRET;

const fakeLib = require('./helpers/publishFakes/webflow');

const { TOKENS, IDS } = fakeLib;
let fake;
let adapter;
let signals;
let CODES;

const captured = [];
const drifts = [];

before(async () => {
  fake = await fakeLib.start();
  // Test seams first, then the modules (SPEC D20).
  process.env.PUBLISH_WEBFLOW_API_BASE = fake.baseUrl;
  process.env.PUBLISH_WEBFLOW_AUTH_BASE = fake.origin;
  signals = require('../src/services/publish/signals');
  ({ CODES } = require('../src/services/publish/errors'));
  adapter = require('../src/services/publish/providers/webflow');
  const realCapture = signals.capture;
  const realDrift = signals.recordDrift;
  signals.capture = (provider, res, opts) => {
    captured.push({
      provider, status: res && res.status, endpoint: opts && opts.endpoint,
      deprecation: res && res.headers && res.headers.get('deprecation'),
      sunset: res && res.headers && res.headers.get('sunset'),
      link: res && res.headers && res.headers.get('link'),
    });
    return realCapture(provider, res, opts);
  };
  signals.recordDrift = (provider, opts) => {
    drifts.push({ provider, ...opts });
    return realDrift(provider, opts);
  };
});

after(async () => {
  signals.__reset();
  await fake.close();
});

beforeEach(() => {
  fake.reset();
  captured.length = 0;
  drifts.length = 0;
  delete process.env.WEBFLOW_CLIENT_ID;
  delete process.env.WEBFLOW_CLIENT_SECRET;
});

// ─── helpers ──────────────────────────────────────────────────────────────

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), crypto.randomBytes(64)]);
const PNG2 = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), crypto.randomBytes(80)]);

function makeCtx() {
  const events = [];
  return {
    events,
    connectionId: '6571a00000000000000000cc',
    log: (step, note) => events.push({ kind: 'log', step, note }),
    markRemoteWrite: () => events.push({ kind: 'write', at: fake.requests.length }),
    saveCredentials: async () => {},
    now: () => new Date('2026-12-10T09:00:00.000Z'),
  };
}

function image(token, { bytes = PNG, mime = 'image/png', filename = 'chart.png', publicUrl = 'https://app.suparank.test/api/b2-image/ws/chart.png', alt = 'A chart', skipped = false, reason } = {}) {
  return {
    token, alt, caption: '',
    resolve: async () => (skipped ? { skipped: true, reason } : { bytes, mime, filename, publicUrl }),
  };
}

function payload(extra = {}) {
  return {
    mode: 'draft',
    title: 'How to Choose a Keyword Tool',
    slug: 'choose-keyword-tool',
    html: '<h2>Why it matters</h2><p>Keyword research drives <strong>traffic</strong>.</p>'
      + '<figure><img src="sr-img:0" alt="A chart"><figcaption>Monthly volume</figcaption></figure>',
    excerpt: 'A short checklist for picking a keyword tool.',
    seoTitle: 'Keyword Tool Checklist',
    metaDescription: 'Compare volume, difficulty and price before you buy.',
    focusKeyword: 'keyword tool',
    language: 'en',
    images: [image('sr-img:0')],
    featuredImage: image('sr-img:featured', { filename: 'hero.jpg', mime: 'image/jpeg', publicUrl: 'https://app.suparank.test/api/b2-image/ws/hero.jpg', alt: 'Laptop with charts' }),
    categories: [], tags: [], authorId: null,
    mediaMap: {},
    options: {},
    ...extra,
  };
}

async function connect(token = TOKENS.full, fields = {}) {
  const v = await adapter.verify({ method: 'site_token', fields: { token, ...fields } }, makeCtx());
  return {
    _id: '6571a00000000000000000cc',
    provider: 'webflow',
    authMethod: 'site_token',
    siteUrl: v.siteUrl,
    siteKey: v.siteKey,
    credentials: v.credentials,
    scopes: v.scopes,
    settings: { ...v.settings, uploadImages: true, featuredFromFirstImage: true },
  };
}

async function rejects(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail('expected a rejection');
  return null;
}

const blogItems = () => fake.state.items.filter((i) => i.collectionId === IDS.blog);
const calls = (method, re) => fake.requests.filter((r) => r.method === method && re.test(r.path));

// ─── meta ─────────────────────────────────────────────────────────────────

describe('meta and auth methods', () => {
  test('meta pins the API and points at docs and changelog', () => {
    assert.equal(adapter.id, 'webflow');
    assert.equal(adapter.name, 'Webflow');
    assert.equal(adapter.meta.apiVersion, 'v2');
    assert.match(adapter.meta.apiLabel, /Webflow Data API v2/);
    assert.match(adapter.meta.docsUrl, /^https:\/\/developers\.webflow\.com\//);
    assert.equal(adapter.meta.changelogUrl, 'https://developers.webflow.com/home/changelog.rss');
    // The keys the provider monitor reads.
    assert.equal(adapter.meta.changelogFeedUrl, 'https://developers.webflow.com/home/changelog.rss');
    assert.equal(adapter.meta.statusPageUrl, 'https://status.webflow.com');
    assert.equal(adapter.capabilities.seo, 'mapped');
    assert.equal(adapter.capabilities.bodyImages, 'upload');
    assert.equal(adapter.capabilities.embeds, false);
    assert.equal(adapter.refreshCredentials, undefined, 'Webflow tokens have no refresh');
  });

  test('site_token is always available; oauth only with client id and secret', () => {
    const paste = adapter.authMethods.find((m) => m.id === 'site_token');
    assert.equal(paste.kind, 'paste');
    assert.equal(paste.available(), true);
    assert.deepEqual(paste.fields.map((f) => [f.name, f.secret]), [['token', true], ['siteId', false]]);
    const oauth = adapter.authMethods.find((m) => m.id === 'oauth');
    assert.equal(oauth.kind, 'oauth');
    assert.equal(oauth.available(), false);
    assert.equal(adapter.oauth.available(), false);
    process.env.WEBFLOW_CLIENT_ID = 'id';
    assert.equal(oauth.available(), false);
    process.env.WEBFLOW_CLIENT_SECRET = 'secret';
    assert.equal(oauth.available(), true);
    assert.equal(adapter.oauth.available(), true);
  });

  test('listSpecPaths lists the v2 operations we call', () => {
    const paths = adapter.listSpecPaths();
    for (const p of ['GET /token/introspect', 'GET /sites/{site_id}', 'GET /collections/{collection_id}',
      'POST /collections/{collection_id}/items/insert', 'POST /collections/{collection_id}/items/live',
      'POST /collections/{collection_id}/items/publish', 'POST /sites/{site_id}/assets']) {
      assert.ok(paths.includes(p), p);
    }
    assert.ok(adapter.listDocPages().every((u) => u.startsWith('https://developers.webflow.com/')));
  });
});

// ─── verify ───────────────────────────────────────────────────────────────

describe('verify', () => {
  test('ok: picks the site, the www domain and the blog collection, maps fields by id and slug', async () => {
    const v = await adapter.verify({ method: 'site_token', fields: { token: TOKENS.full } }, makeCtx());
    assert.equal(v.siteUrl, 'https://www.acme.com');
    assert.equal(v.siteKey, IDS.site);
    assert.equal(v.name, 'Acme Blog');
    assert.equal(v.account.webflowSiteId, IDS.site);
    assert.equal(v.account.label, 'Acme Blog');
    assert.deepEqual(v.credentials, { token: TOKENS.full, kind: 'site_token' });
    assert.ok(v.scopes.includes('cms:write'));
    assert.equal(v.tokenExpiresAt, null);
    assert.equal(v.detected.apiVersion, 'v2');
    assert.equal(v.detected.capabilities.assetsUpload, true);
    assert.equal(v.settings.collectionId, IDS.blog);
    assert.equal(v.settings.collectionSlug, 'blog');
    assert.equal(v.settings.siteId, IDS.site);
    const m = v.settings.fieldMap;
    assert.deepEqual([m.body.slug, m.body.id], ['post-body', 'f0000000000000000000body']);
    assert.equal(m.summary.slug, 'post-summary');
    assert.equal(m.seoTitle.slug, 'seo-title');
    assert.equal(m.metaDescription.slug, 'meta-description');
    assert.equal(m.mainImage.slug, 'main-image');
    assert.equal(m.mainImageAlt.slug, 'main-image-alt');
    assert.equal(m.publishDate.slug, 'published-date');
    // Bearer auth on every call; the Products (ecommerce) collection is never read.
    assert.ok(fake.requests.every((r) => r.headers.authorization === `Bearer ${TOKENS.full}`));
    assert.equal(calls('GET', new RegExp(`/collections/${IDS.products}$`)).length, 0);
    assert.equal(calls('GET', /\/token\/introspect$/).length, 1);
  });

  test('a domain flagged default wins; no custom domain falls back to <shortName>.webflow.io', async () => {
    fake.state.sites[0].customDomains[0].isDefault = true;
    const flagged = await adapter.verify({ fields: { token: TOKENS.full } }, makeCtx());
    assert.equal(flagged.siteUrl, 'https://acme.com');
    const starter = await adapter.verify({ fields: { token: TOKENS.starter } }, makeCtx());
    assert.equal(starter.siteUrl, 'https://beta-notes.webflow.io');
    assert.equal(starter.settings.collectionSlug, 'posts');
    assert.equal(starter.settings.fieldMap.body.slug, 'content');
    assert.equal(starter.settings.fieldMap.seoTitle, null);
  });

  test('bad credentials: revoked token, invalid_auth mode, bad format', async () => {
    let err = await rejects(adapter.verify({ fields: { token: TOKENS.revoked } }, makeCtx()));
    assert.equal(err.code, CODES.AUTH_FAILED);
    fake.setMode('invalid_auth');
    err = await rejects(adapter.verify({ fields: { token: TOKENS.full } }, makeCtx()));
    assert.equal(err.code, CODES.AUTH_FAILED);
    fake.setMode('ok');
    err = await rejects(adapter.verify({ fields: { token: 'not a token' } }, makeCtx()));
    assert.equal(err.code, CODES.INVALID_CREDENTIALS_FORMAT);
    err = await rejects(adapter.verify({ fields: {} }, makeCtx()));
    assert.equal(err.code, CODES.INVALID_CREDENTIALS_FORMAT);
  });

  test('missing permission: token without CMS scopes, or a 403 missing_scopes', async () => {
    let err = await rejects(adapter.verify({ fields: { token: TOKENS.noCms } }, makeCtx()));
    assert.equal(err.code, CODES.FORBIDDEN);
    assert.match(err.message, /CMS read, CMS write/);
    assert.doesNotMatch(err.message, /—/);
    fake.setMode('forbidden');
    err = await rejects(adapter.verify({ fields: { token: TOKENS.full } }, makeCtx()));
    assert.equal(err.code, CODES.FORBIDDEN);
  });

  test('workspace-wide token: several sites need a site ID; an uncovered site ID is refused', async () => {
    let err = await rejects(adapter.verify({ fields: { token: TOKENS.workspace } }, makeCtx()));
    assert.equal(err.code, CODES.VALIDATION);
    assert.match(err.message, /several sites/);
    const v = await adapter.verify({ fields: { token: TOKENS.workspace, siteId: IDS.site2 } }, makeCtx());
    assert.equal(v.siteKey, IDS.site2);
    err = await rejects(adapter.verify({ fields: { token: TOKENS.full, siteId: IDS.site2 } }, makeCtx()));
    assert.equal(err.code, CODES.VALIDATION);
  });

  test('a site without a blog collection is refused with a plain message', async () => {
    fake.state.collections = fake.state.collections.filter((c) => c.id !== IDS.blog && c.id !== IDS.authors);
    const err = await rejects(adapter.verify({ fields: { token: TOKENS.full } }, makeCtx()));
    assert.equal(err.code, CODES.VALIDATION);
    assert.match(err.message, /blog collection/);
  });

  test('sealed credentials are opened by the adapter', async () => {
    const conn = await connect();
    const { seal } = require('../src/services/publish/credentials');
    const sealed = { ...conn, credentials: seal(conn.credentials) };
    const check = await adapter.healthCheck(sealed, makeCtx());
    assert.equal(check.ok, true);
  });
});

// ─── destinations and health ──────────────────────────────────────────────

describe('listDestinations and healthCheck', () => {
  test('collections (no ecommerce) and the chosen collection fields', async () => {
    const conn = await connect();
    const d = await adapter.listDestinations(conn, makeCtx());
    assert.deepEqual(d.collections.map((c) => c.slug).sort(), ['author', 'blog']);
    assert.ok(d.collections.every((c) => c.id && c.name));
    const name = d.fields.find((f) => f.slug === 'name');
    assert.deepEqual(name, { id: 'f0000000000000000000name', slug: 'name', displayName: 'Name', type: 'PlainText', isRequired: true });
    assert.ok(d.fields.find((f) => f.slug === 'post-body' && f.type === 'RichText'));
    assert.equal(d.collectionId, IDS.blog);
  });

  test('healthCheck: ok, revoked token, removed body field', async () => {
    const conn = await connect();
    assert.equal((await adapter.healthCheck(conn, makeCtx())).ok, true);
    fake.state.tokens[TOKENS.full].revoked = true;
    let check = await adapter.healthCheck(conn, makeCtx());
    assert.deepEqual([check.ok, check.code], [false, CODES.AUTH_FAILED]);
    fake.state.tokens[TOKENS.full].revoked = false;
    const blog = fake.state.collections.find((c) => c.id === IDS.blog);
    blog.fields = blog.fields.filter((f) => f.type !== 'RichText');
    check = await adapter.healthCheck(conn, makeCtx());
    assert.deepEqual([check.ok, check.code], [false, CODES.VALIDATION]);
  });

  test('a renamed field is followed by its id', async () => {
    const conn = await connect();
    const blog = fake.state.collections.find((c) => c.id === IDS.blog);
    blog.fields.find((f) => f.slug === 'post-body').slug = 'article-body';
    const out = await adapter.upsertPost(conn, payload(), makeCtx());
    const item = blogItems().find((i) => i.id === out.remoteId);
    assert.match(item.fieldData['article-body'], /Why it matters/);
  });
});

// ─── create / publish / update ────────────────────────────────────────────

describe('upsertPost', () => {
  test('create draft: staged insert, SEO fields, main image by URL, body image uploaded to Assets', async () => {
    const conn = await connect();
    const ctx = makeCtx();
    const before = fake.requests.length;
    const out = await adapter.upsertPost(conn, payload(), ctx);
    assert.equal(out.remoteStatus, 'draft');
    assert.equal(out.url, null);
    assert.equal(out.slug, 'choose-keyword-tool');
    assert.match(out.editUrl, /^https:\/\/acme-blog\.design\.webflow\.com\//);
    assert.ok(out.remoteId);

    const insert = calls('POST', /\/items\/insert$/);
    assert.equal(insert.length, 1);
    assert.match(insert[0].query, /skipInvalidFiles=false/);
    const entry = insert[0].body.items[0];
    assert.equal(entry.isDraft, true);
    const fd = entry.fieldData;
    assert.equal(fd.name, 'How to Choose a Keyword Tool');
    assert.equal(fd['seo-title'], 'Keyword Tool Checklist');
    assert.equal(fd['meta-description'], 'Compare volume, difficulty and price before you buy.');
    assert.equal(fd['post-summary'], 'A short checklist for picking a keyword tool.');
    assert.deepEqual(fd['main-image'], { url: 'https://app.suparank.test/api/b2-image/ws/hero.jpg', alt: 'Laptop with charts' });
    assert.equal(fd['main-image-alt'], 'Laptop with charts');
    assert.equal(fd['published-date'], '2026-12-10T09:00:00.000Z');
    // Body image: uploaded to Webflow Assets, src is the hosted URL, Webflow figure markup.
    assert.equal(fake.state.uploads.length, 1);
    assert.match(fd['post-body'], /<figure class="w-richtext-figure-type-image[^"]*"><div><img src="https:\/\/cdn\.prod\.website-files\.com\/[^"]+_chart\.png" alt="A chart"><\/div><figcaption>Monthly volume<\/figcaption><\/figure>/);
    assert.doesNotMatch(fd['post-body'], /sr-img:/);
    const key = crypto.createHash('sha256').update(PNG).digest('hex');
    assert.match(out.mediaMap[key].url, /^https:\/\/cdn\.prod\.website-files\.com\//);
    assert.ok(out.mediaMap[key].remoteId);
    // markRemoteWrite right before the create (after the asset upload).
    const write = ctx.events.find((e) => e.kind === 'write');
    const createIndex = fake.requests.findIndex((r) => r.method === 'POST' && /\/items\/insert$/.test(r.path));
    assert.ok(write && write.at === createIndex, 'markRemoteWrite is called right before the create');
    assert.ok(createIndex > before);
    assert.equal(blogItems().find((i) => i.id === out.remoteId).isDraft, true);
  });

  test('publish live: one create+publish call and the exact live URL with the slug Webflow returned', async () => {
    const conn = await connect();
    // Another post already holds the slug: Webflow adds a suffix.
    await adapter.upsertPost(conn, payload({ images: [], featuredImage: null }), makeCtx());
    const out = await adapter.upsertPost(conn, payload({ mode: 'publish' }), makeCtx());
    assert.equal(out.remoteStatus, 'published');
    assert.match(out.slug, /^choose-keyword-tool-[0-9a-f]{5}$/);
    assert.equal(out.url, `https://www.acme.com/blog/${out.slug}`);
    const live = calls('POST', /\/items\/live$/);
    assert.equal(live.length, 1);
    assert.equal(live[0].body.isDraft, false);
    assert.match(live[0].query, /skipInvalidFiles=false/);
    assert.equal(calls('POST', /\/items\/publish$/).length, 0);
    const item = blogItems().find((i) => i.id === out.remoteId);
    assert.ok(item.live && item.lastPublished);
  });

  test('update: draft stays draft, then publish, then live update, then draft over live', async () => {
    const conn = await connect();
    const created = await adapter.upsertPost(conn, payload(), makeCtx());
    fake.requests.length = 0;

    // 1. Draft update: staged PATCH with isDraft true; no slug when none is given.
    const d = await adapter.upsertPost(conn, payload({ remoteId: created.remoteId, slug: '', title: 'Updated title', mediaMap: created.mediaMap }), makeCtx());
    assert.equal(d.remoteId, created.remoteId);
    assert.equal(d.remoteStatus, 'draft');
    const patch1 = calls('PATCH', new RegExp(`/items/${created.remoteId}$`));
    assert.equal(patch1.length, 1);
    assert.equal(patch1[0].body.isDraft, true);
    assert.equal('slug' in patch1[0].body.fieldData, false);
    assert.equal(fake.state.uploads.length, 1, 'mediaMap reuse: no second upload');

    // 2. Publish an item that was never live: staged PATCH then Publish Items.
    const p = await adapter.upsertPost(conn, payload({ remoteId: created.remoteId, mode: 'publish', title: 'Live title' }), makeCtx());
    assert.equal(p.remoteStatus, 'published');
    assert.equal(p.url, 'https://www.acme.com/blog/choose-keyword-tool');
    assert.equal(calls('POST', /\/items\/publish$/).length, 1);

    // 3. Live update goes through the live PATCH.
    const l = await adapter.upsertPost(conn, payload({ remoteId: created.remoteId, mode: 'publish', title: 'Live title 2' }), makeCtx());
    assert.equal(l.remoteStatus, 'published');
    assert.equal(calls('PATCH', /\/items\/[^/]+\/live$/).length, 1);
    const item = blogItems().find((i) => i.id === created.remoteId);
    assert.equal(item.live.fieldData.name, 'Live title 2');

    // 4. Draft over a live post: the live copy stays, with a warning.
    const dl = await adapter.upsertPost(conn, payload({ remoteId: created.remoteId, mode: 'draft', title: 'Staged only' }), makeCtx());
    assert.equal(dl.remoteStatus, 'published');
    assert.equal(dl.url, 'https://www.acme.com/blog/choose-keyword-tool');
    assert.ok(dl.warnings.some((w) => /still live/.test(w)));
    assert.equal(item.live.fieldData.name, 'Live title 2');
    assert.equal(item.fieldData.name, 'Staged only');
  });

  test('update of a deleted remote post is NOT_FOUND', async () => {
    const conn = await connect();
    const err = await rejects(adapter.upsertPost(conn, payload({ remoteId: '6571a0000000000000000fff' }), makeCtx()));
    assert.equal(err.code, CODES.NOT_FOUND);
  });

  test('required custom field left empty: VALIDATION naming the field, nothing written', async () => {
    const conn = await connect();
    fake.state.collections.find((c) => c.id === IDS.blog).fields.find((f) => f.slug === 'author').isRequired = true;
    const ctx = makeCtx();
    const err = await rejects(adapter.upsertPost(conn, payload(), ctx));
    assert.equal(err.code, CODES.VALIDATION);
    assert.match(err.message, /"Author"/);
    assert.equal(calls('POST', /\/items\/(insert|live)$/).length, 0);
    assert.equal(ctx.events.some((e) => e.kind === 'write'), false);
  });

  test('long SEO title is cut to the field max length with a warning', async () => {
    const conn = await connect();
    const out = await adapter.upsertPost(conn, payload({ seoTitle: 'x'.repeat(90) }), makeCtx());
    assert.equal(calls('POST', /\/items\/insert$/)[0].body.items[0].fieldData['seo-title'].length, 70);
    assert.ok(out.warnings.some((w) => /SEO Title/.test(w)));
  });
});

describe('goLive, getStatus, findExisting', () => {
  test('goLive publishes a draft and returns the live URL', async () => {
    const conn = await connect();
    const created = await adapter.upsertPost(conn, payload(), makeCtx());
    const ctx = makeCtx();
    const out = await adapter.goLive(conn, created.remoteId, ctx);
    assert.equal(out.remoteStatus, 'published');
    assert.equal(out.url, 'https://www.acme.com/blog/choose-keyword-tool');
    assert.deepEqual(calls('POST', /\/items\/publish$/)[0].body, { itemIds: [created.remoteId] });
    assert.ok(ctx.events.some((e) => e.kind === 'write'));
  });

  test('goLive: errors[] in a 202 is a failure, not a success', async () => {
    const conn = await connect();
    const err = await rejects(adapter.goLive(conn, '6571a0000000000000000fff', makeCtx()));
    assert.equal(err.code, CODES.NOT_FOUND);
  });

  test('getStatus: draft, published, missing', async () => {
    const conn = await connect();
    const created = await adapter.upsertPost(conn, payload(), makeCtx());
    let s = await adapter.getStatus(conn, created.remoteId, makeCtx());
    assert.deepEqual([s.exists, s.remoteStatus, s.url], [true, 'draft', null]);
    await adapter.goLive(conn, created.remoteId, makeCtx());
    s = await adapter.getStatus(conn, created.remoteId, makeCtx());
    assert.deepEqual([s.exists, s.remoteStatus, s.url], [true, 'published', 'https://www.acme.com/blog/choose-keyword-tool']);
    s = await adapter.getStatus(conn, '6571a0000000000000000fff', makeCtx());
    assert.equal(s.exists, false);
  });

  test('findExisting by remoteId, by slug, or null', async () => {
    const conn = await connect();
    const createdAfter = new Date(Date.now() - 60 * 1000);
    const created = await adapter.upsertPost(conn, payload({ mode: 'publish' }), makeCtx());
    const byId = await adapter.findExisting(conn, { remoteId: created.remoteId }, makeCtx());
    assert.deepEqual([byId.remoteId, byId.remoteStatus, byId.url], [created.remoteId, 'published', created.url]);
    assert.equal('createdAfterChecked' in byId, false, 'found by our saved id: nothing to check');
    const bySlug = await adapter.findExisting(conn, { slug: 'choose-keyword-tool', createdAfter }, makeCtx());
    assert.equal(bySlug.remoteId, created.remoteId);
    assert.equal(bySlug.createdAfterChecked, true, 'a live slug match newer than the first attempt is ours');
    assert.equal(await adapter.findExisting(conn, { slug: 'nothing-here', createdAfter }, makeCtx()), null);
    const fallback = await adapter.findExisting(conn, { remoteId: '6571a0000000000000000fff', slug: 'choose-keyword-tool', createdAfter }, makeCtx());
    assert.equal(fallback.remoteId, created.remoteId);
    assert.equal(fallback.createdAfterChecked, true);
  });

  test('findExisting never adopts an older item that shares the slug; our suffixed item is found by name', async () => {
    const conn = await connect();
    // The customer's own live post, from last month.
    const theirs = await adapter.upsertPost(conn, payload({ mode: 'publish', slug: 'best-crm-tools', title: 'Their CRM list', images: [], featuredImage: null }), makeCtx());
    const theirItem = blogItems().find((i) => i.id === theirs.remoteId);
    theirItem.createdOn = '2026-11-01T10:00:00.000Z';
    const createdAfter = new Date(Date.now() - 60 * 1000);
    const ask = { slug: 'best-crm-tools', title: 'Best CRM Tools', createdAfter };

    // Nothing of ours on the site: no match, so the retry creates a new item.
    assert.equal(await adapter.findExisting(conn, ask, makeCtx()), null);
    assert.equal(await adapter.findExisting(conn, { slug: 'best-crm-tools' }, makeCtx()), null, 'no createdAfter: no slug match');

    // Our first create landed with a suffixed slug, then its answer was lost.
    const ours = await adapter.upsertPost(conn, payload({ mode: 'publish', slug: 'best-crm-tools', title: 'Best CRM Tools', images: [], featuredImage: null }), makeCtx());
    assert.match(ours.slug, /^best-crm-tools-[0-9a-f]{5}$/);
    const found = await adapter.findExisting(conn, ask, makeCtx());
    assert.equal(found.remoteId, ours.remoteId);
    assert.equal(found.remoteStatus, 'published');
    assert.equal(found.url, ours.url);
    assert.equal(found.createdAfterChecked, true);
    assert.equal(theirItem.live.fieldData.name, 'Their CRM list', 'the site\'s item was never written');
  });

  test('an item created after createdBefore (when the send last wrote) is found but not vouched for', async () => {
    const conn = await connect();
    const createdAfter = new Date(Date.now() - 60 * 60 * 1000);
    const createdBefore = new Date(Date.now() - 30 * 60 * 1000);
    // The client published their own copy after the interrupted send stopped writing.
    const theirs = await adapter.upsertPost(conn, payload({ mode: 'publish', slug: 'after-window', title: 'Their copy', images: [], featuredImage: null }), makeCtx());
    const ask = { slug: 'after-window', title: 'Their copy', createdAfter, createdBefore };
    const found = await adapter.findExisting(conn, ask, makeCtx());
    assert.deepEqual([found.remoteId, found.remoteStatus, 'createdAfterChecked' in found], [theirs.remoteId, 'published', false]);
    // Made inside the window: ours, vouched for.
    blogItems().find((i) => i.id === theirs.remoteId).createdOn = new Date(Date.now() - 45 * 60 * 1000).toISOString();
    assert.equal((await adapter.findExisting(conn, ask, makeCtx())).createdAfterChecked, true);
  });
});

describe('errors after the uploads carry the media map', () => {
  const insert = (m, p) => m === 'POST' && /\/items\/insert$/.test(p);

  test('a create that fails after the asset upload: the retry reuses the upload', async () => {
    const conn = await connect();
    fake.setMode('server_error', { match: insert });
    const err = await rejects(adapter.upsertPost(conn, payload(), makeCtx()));
    assert.equal(err.code, CODES.UPSTREAM);
    const key = crypto.createHash('sha256').update(PNG).digest('hex');
    assert.match(err.detail.mediaMap[key].url, /^https:\/\/cdn\.prod\.website-files\.com\//);
    assert.equal(err.detail.remoteId, undefined, 'no item was made');
    assert.equal(fake.state.uploads.length, 1);

    fake.setMode('ok');
    const out = await adapter.upsertPost(conn, payload({ mediaMap: err.detail.mediaMap }), makeCtx());
    assert.equal(fake.state.uploads.length, 1, 'no second upload');
    assert.equal(out.mediaMap[key].url, err.detail.mediaMap[key].url);
  });

  test('a failed update keeps the item id and the new upload', async () => {
    const conn = await connect();
    const created = await adapter.upsertPost(conn, payload({ images: [], html: '<p>One.</p>' }), makeCtx());
    fake.setMode('server_error', { match: (m, p) => m === 'PATCH' && p.endsWith(`/items/${created.remoteId}`) });
    const err = await rejects(adapter.upsertPost(conn, payload({ remoteId: created.remoteId, slug: '', mediaMap: created.mediaMap }), makeCtx()));
    assert.equal(err.code, CODES.UPSTREAM);
    assert.equal(err.detail.remoteId, created.remoteId);
    assert.match(err.detail.editUrl, /^https:\/\/acme-blog\.design\.webflow\.com\//);
    assert.equal(Object.keys(err.detail.mediaMap).length, 1);
  });
});

describe('updates: slug and draft flag', () => {
  test('an update after Webflow suffixed the slug at create leaves the slug out, so it is not refused', async () => {
    const conn = await connect();
    await adapter.upsertPost(conn, payload({ slug: 'pricing-guide', title: 'Their pricing guide', images: [], featuredImage: null }), makeCtx());
    const ours = await adapter.upsertPost(conn, payload({ mode: 'publish', slug: 'pricing-guide', images: [], featuredImage: null }), makeCtx());
    assert.match(ours.slug, /^pricing-guide-[0-9a-f]{5}$/);
    fake.requests.length = 0;
    const upd = await adapter.upsertPost(conn, payload({
      mode: 'publish', remoteId: ours.remoteId, slug: 'pricing-guide', title: 'Pricing guide, updated', images: [], featuredImage: null,
    }), makeCtx());
    assert.equal(upd.remoteStatus, 'published');
    assert.equal(upd.slug, ours.slug);
    assert.equal(upd.url, ours.url);
    const patches = calls('PATCH', /\/items\/[^/]+\/live$/);
    assert.equal(patches.length, 1);
    assert.equal('slug' in patches[0].body.fieldData, false);
    assert.equal(blogItems().find((i) => i.id === ours.remoteId).live.fieldData.name, 'Pricing guide, updated');
    assert.ok(!upd.warnings.some((w) => /slug/.test(w)));
  });

  test('a new slug that another item uses: the update keeps the current slug, with a warning', async () => {
    const conn = await connect();
    await adapter.upsertPost(conn, payload({ slug: 'taken-slug', title: 'Another post', images: [], featuredImage: null }), makeCtx());
    const ours = await adapter.upsertPost(conn, payload({ slug: 'our-slug', images: [], featuredImage: null }), makeCtx());
    fake.requests.length = 0;
    const upd = await adapter.upsertPost(conn, payload({ mode: 'keep', remoteId: ours.remoteId, slug: 'taken-slug', title: 'Renamed', images: [], featuredImage: null }), makeCtx());
    assert.equal(upd.slug, 'our-slug');
    assert.ok(upd.warnings.includes('Another Webflow item already uses this slug, so the post kept its current slug.'));
    const patches = calls('PATCH', new RegExp(`/items/${ours.remoteId}$`));
    assert.deepEqual(patches.map((p) => p.body.fieldData.slug), ['taken-slug', undefined]);
    assert.equal(blogItems().find((i) => i.id === ours.remoteId).fieldData.name, 'Renamed');
  });

  test("mode 'keep' leaves isDraft as the site has it (an item marked ready stays ready)", async () => {
    const conn = await connect();
    const ours = await adapter.upsertPost(conn, payload({ images: [], featuredImage: null }), makeCtx());
    const item = blogItems().find((i) => i.id === ours.remoteId);
    item.isDraft = false; // marked ready for the next site publish in Webflow
    fake.requests.length = 0;
    const upd = await adapter.upsertPost(conn, payload({ mode: 'keep', remoteId: ours.remoteId, title: 'Edited', images: [], featuredImage: null }), makeCtx());
    assert.equal(upd.remoteStatus, 'draft');
    const patch = calls('PATCH', new RegExp(`/items/${ours.remoteId}$`))[0];
    assert.equal('isDraft' in patch.body, false);
    assert.equal(item.isDraft, false);
    assert.equal(item.fieldData.name, 'Edited');
  });
});

// ─── images and body HTML ─────────────────────────────────────────────────

describe('images (D12) and body HTML', () => {
  test('a skipped image is left out with a warning; it never fails the publish', async () => {
    const conn = await connect();
    const html = '<p>Intro</p><figure><img src="sr-img:0" alt="ok"></figure><figure><img src="sr-img:1" alt="bad"></figure>';
    const out = await adapter.upsertPost(conn, payload({
      html, images: [image('sr-img:0'), image('sr-img:1', { skipped: true, reason: 'The image could not be downloaded.' })],
    }), makeCtx());
    const body = blogItems().find((i) => i.id === out.remoteId).fieldData['post-body'];
    assert.equal((body.match(/<img/g) || []).length, 1);
    assert.doesNotMatch(body, /sr-img/);
    assert.ok(out.warnings.some((w) => /could not be downloaded/.test(w)));
  });

  test('token without assets:write: body images keep the public URL with a warning', async () => {
    const conn = await connect(TOKENS.noAssets);
    const out = await adapter.upsertPost(conn, payload(), makeCtx());
    const body = blogItems().find((i) => i.id === out.remoteId).fieldData['post-body'];
    assert.match(body, /src="https:\/\/app\.suparank\.test\/api\/b2-image\/ws\/chart\.png"/);
    assert.equal(calls('POST', /\/assets$/).length, 0);
    assert.ok(out.warnings.some((w) => /cannot upload assets/.test(w)));
  });

  test('a failed asset upload falls back to the public URL', async () => {
    const conn = await connect();
    fake.setMode('server_error', { match: (m, p) => /\/assets$/.test(p) });
    const out = await adapter.upsertPost(conn, payload(), makeCtx());
    const body = blogItems().find((i) => i.id === out.remoteId).fieldData['post-body'];
    assert.match(body, /b2-image\/ws\/chart\.png/);
    assert.ok(out.warnings.some((w) => /link to SupaRank/.test(w)));
  });

  test('Webflow refuses the featured image: the post goes out without it', async () => {
    const conn = await connect();
    const out = await adapter.upsertPost(conn, payload({
      featuredImage: image('sr-img:featured', { publicUrl: 'https://app.suparank.test/hero.too-big' }),
    }), makeCtx());
    assert.equal(calls('POST', /\/items\/insert$/).length, 2);
    const item = blogItems().find((i) => i.id === out.remoteId);
    assert.equal(item.fieldData['main-image'], undefined);
    assert.ok(out.warnings.some((w) => /featured image/.test(w)));
  });

  test('a featured image with no public URL is skipped with a warning', async () => {
    const conn = await connect();
    const out = await adapter.upsertPost(conn, payload({
      featuredImage: { token: 'sr-img:featured', alt: '', resolve: async () => ({ bytes: PNG2, mime: 'image/png', filename: 'x.png', publicUrl: null }) },
    }), makeCtx());
    assert.equal(calls('POST', /\/items\/insert$/)[0].body.items[0].fieldData['main-image'], undefined);
    assert.ok(out.warnings.some((w) => /no public address/.test(w)));
  });

  test('tables, code blocks, embeds and h1 become markup RichText keeps', async () => {
    const conn = await connect();
    const html = '<h1>Title again</h1><p>Lead</p>'
      + '<table><caption>Plans</caption><thead><tr><th>Plan</th><th>Price</th></tr></thead><tbody><tr><td>Basic</td><td><strong>$9</strong></td></tr><tr><td>Pro</td><td>$29</td></tr></tbody></table>'
      + '<pre><code class="language-js">const a = 1 &lt; 2;\nconsole.log(a);</code></pre>'
      + '<iframe src="https://www.youtube-nocookie.com/embed/abcdefghijk"></iframe>'
      + '<hr><div style="text-align:center"><figure><img src="sr-img:0" alt="A chart" style="width:80%"></figure></div>';
    const out = await adapter.upsertPost(conn, payload({ html }), makeCtx());
    const body = blogItems().find((i) => i.id === out.remoteId).fieldData['post-body'];
    assert.ok(body.length > 0, 'the fake empties a body with <pre>; ours has none');
    assert.doesNotMatch(body, /<pre|<table|<iframe|<h1|<hr|style=/);
    assert.match(body, /<h2>Title again<\/h2>/);
    assert.match(body, /<p><strong>Plans<\/strong><\/p><ul><li><strong>Plan:<\/strong> Basic; <strong>Price:<\/strong> <strong>\$9<\/strong><\/li>/);
    assert.match(body, /<p><code>const a = 1 &lt; 2;<br>console\.log\(a\);<\/code><\/p>/);
    assert.match(body, /<p><a href="https:\/\/www\.youtube-nocookie\.com\/embed\/abcdefghijk">/);
    assert.match(body, /^.*<figure class="w-richtext-figure-type-image w-richtext-align-center"><div><img src="https:\/\/cdn/);
    assert.doesNotMatch(body, /<div style/);
    for (const re of [/table was sent as a list/, /code block was sent/, /embed was sent as a link/]) {
      assert.ok(out.warnings.some((w) => re.test(w)), String(re));
    }
    assert.ok(out.warnings.every((w) => !w.includes('—')));
  });

  test('SEO fields per D13; a collection without SEO fields warns', async () => {
    const conn = await connect(TOKENS.starter);
    const out = await adapter.upsertPost(conn, payload({ images: [], featuredImage: null }), makeCtx());
    const fd = calls('POST', /\/items\/insert$/)[0].body.items[0].fieldData;
    assert.deepEqual(Object.keys(fd).sort(), ['content', 'name', 'slug']);
    assert.ok(out.warnings.some((w) => /no SEO title field/.test(w)));
    assert.ok(out.warnings.some((w) => /no meta description field/.test(w)));
  });
});

// ─── errors ───────────────────────────────────────────────────────────────

describe('error classification', () => {
  test('401, 403, 404, 400, 429, 5xx and HTML', async () => {
    const conn = await connect();
    const cases = [
      ['invalid_auth', CODES.AUTH_FAILED],
      ['forbidden', CODES.FORBIDDEN],
      ['rate_limited', CODES.RATE_LIMITED],
      ['server_error', CODES.UPSTREAM],
      ['html_waf', CODES.BLOCKED],
    ];
    for (const [mode, code] of cases) {
      fake.setMode(mode);
      // eslint-disable-next-line no-await-in-loop
      const err = await rejects(adapter.upsertPost(conn, payload(), makeCtx()));
      assert.equal(err.code, code, mode);
      if (mode === 'rate_limited') {
        assert.equal(err.retryAfter, 60);
        assert.equal(err.retryable, true);
      }
      if (mode === 'server_error') assert.equal(err.retryable, true);
    }
    fake.setMode('ok');
    fake.state.collections = fake.state.collections.filter((c) => c.id !== IDS.blog);
    const gone = await rejects(adapter.upsertPost(conn, payload(), makeCtx()));
    assert.equal(gone.code, CODES.NOT_FOUND);
    assert.match(gone.message, /collection/);
  });

  test('400 validation keeps the provider text', async () => {
    const conn = await connect();
    const a = await adapter.upsertPost(conn, payload({ images: [], featuredImage: null }), makeCtx());
    fake.setMode('validation', { match: (m) => m === 'PATCH' });
    const err = await rejects(adapter.upsertPost(conn, payload({ remoteId: a.remoteId, slug: 'other-post', images: [], featuredImage: null }), makeCtx()));
    fake.setMode('ok');
    assert.equal(err.code, CODES.VALIDATION);
    assert.equal(err.status, 422);
    assert.match(err.message, /post-summary: Must be at most 10 characters/);
    assert.equal(calls('PATCH', /\/items\/[^/]+$/).length, 1, 'only a refused slug is sent again without it');
  });

  test('429 only on the write still carries Retry-After', async () => {
    const conn = await connect();
    fake.setMode('rate_limited', { match: (m, p) => m === 'POST' && /\/items\/live$/.test(p) });
    const err = await rejects(adapter.upsertPost(conn, payload({ mode: 'publish' }), makeCtx()));
    assert.equal(err.code, CODES.RATE_LIMITED);
    assert.equal(err.retryAfter, 60);
  });

  test('Starter plan refusal is PLAN_REQUIRED (create live and goLive)', async () => {
    const conn = await connect(TOKENS.starter);
    let err = await rejects(adapter.upsertPost(conn, payload({ mode: 'publish', images: [], featuredImage: null }), makeCtx()));
    assert.equal(err.code, CODES.PLAN_REQUIRED);
    const draft = await adapter.upsertPost(conn, payload({ images: [], featuredImage: null }), makeCtx());
    err = await rejects(adapter.goLive(conn, draft.remoteId, makeCtx()));
    assert.equal(err.code, CODES.PLAN_REQUIRED);
  });

  test('a removed route (legacy RouteNotFound) is UNEXPECTED_RESPONSE with a drift signal', async () => {
    const conn = await connect();
    fake.setMode('route_removed', { match: (m, p) => /\/items\/insert$/.test(p) });
    const err = await rejects(adapter.upsertPost(conn, payload({ images: [], featuredImage: null }), makeCtx()));
    assert.equal(err.code, CODES.UNEXPECTED_RESPONSE);
    assert.ok(drifts.some((d) => d.provider === 'webflow' && d.missing.includes('route')));
  });

  test('contract_changed: verify and create fail with UNEXPECTED_RESPONSE and record drift', async () => {
    fake.setMode('contract_changed');
    let err = await rejects(adapter.verify({ fields: { token: TOKENS.full } }, makeCtx()));
    assert.equal(err.code, CODES.UNEXPECTED_RESPONSE);
    assert.ok(drifts.some((d) => d.missing.includes('authorization')));

    fake.setMode('ok');
    const conn = await connect();
    drifts.length = 0;
    fake.setMode('contract_changed', { match: (m, p) => /\/items\/(live|insert)$/.test(p) });
    err = await rejects(adapter.upsertPost(conn, payload({ mode: 'publish' }), makeCtx()));
    assert.equal(err.code, CODES.UNEXPECTED_RESPONSE);
    const d = drifts.find((x) => x.provider === 'webflow');
    assert.ok(d && d.missing.includes('id') && d.missing.includes('fieldData'));
    assert.equal(d.endpoint, 'POST /v2/collections/:cid/items/live');
  });

  test('deprecation headers reach signals.capture and its buffer', async () => {
    const conn = await connect();
    fake.setMode('deprecation');
    const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(mongoose.connection), 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });
    try {
      signals.__reset();
      await adapter.getStatus(conn, '6571a0000000000000000fff', makeCtx());
      const hit = captured.find((c) => c.deprecation);
      assert.ok(hit, 'capture saw the Deprecation header');
      assert.equal(hit.provider, 'webflow');
      assert.equal(hit.sunset, 'Thu, 01 Jul 2027 00:00:00 GMT');
      assert.match(hit.endpoint, /^GET \/v2\/collections\/:cid\/items\/:iid$/);
      const kinds = [...signals._internals.buffer.values()].filter((h) => h.provider === 'webflow').map((h) => h.kind);
      assert.ok(kinds.includes('deprecation'));
      assert.ok(kinds.includes('sunset'));
    } finally {
      signals.__reset(); // drop the buffer before its timer writes anywhere
      delete mongoose.connection.readyState;
      if (desc) assert.equal(typeof mongoose.connection.readyState, 'number');
    }
  });

  test('no secret appears in any thrown error', async () => {
    const conn = await connect();
    const errs = [];
    for (const mode of ['invalid_auth', 'forbidden', 'rate_limited', 'server_error', 'html_waf', 'contract_changed', 'route_removed']) {
      fake.setMode(mode);
      // eslint-disable-next-line no-await-in-loop
      errs.push(await rejects(adapter.upsertPost(conn, payload(), makeCtx())));
      // eslint-disable-next-line no-await-in-loop
      errs.push(await rejects(adapter.verify({ fields: { token: TOKENS.full } }, makeCtx())));
    }
    fake.setMode('ok');
    errs.push(await rejects(adapter.verify({ fields: { token: TOKENS.revoked } }, makeCtx())));
    process.env.WEBFLOW_CLIENT_ID = fake.app.clientId;
    process.env.WEBFLOW_CLIENT_SECRET = 'wrong-secret-0123456789abcdef0123456789';
    errs.push(await rejects(adapter.oauth.exchange({ code: 'nope', redirectUri: 'https://app.test/cb' }, makeCtx())));
    const secrets = [TOKENS.full, TOKENS.revoked, fake.app.clientSecret, 'wrong-secret-0123456789abcdef0123456789'];
    for (const err of errs) {
      const text = `${err.message} ${JSON.stringify(err.detail || {})} ${err.stack || ''}`;
      for (const s of secrets) assert.equal(text.includes(s), false, `${err.code} leaks a secret`);
      assert.doesNotMatch(err.message, /—/);
    }
  });
});

// ─── OAuth ────────────────────────────────────────────────────────────────

describe('oauth', () => {
  test('authUrl, exchange, single-use code, revoke', async () => {
    process.env.WEBFLOW_CLIENT_ID = fake.app.clientId;
    process.env.WEBFLOW_CLIENT_SECRET = fake.app.clientSecret;
    const redirectUri = 'https://app.suparank.test/api/publish/oauth/callback';
    const url = adapter.oauth.authUrl({ state: 'st-123', redirectUri });
    assert.ok(url.startsWith(`${fake.origin}/oauth/authorize?`));
    assert.match(url, /response_type=code/);
    assert.match(url, /scope=sites%3Aread%20cms%3Aread%20cms%3Awrite%20assets%3Awrite/);
    assert.match(url, /state=st-123/);
    assert.match(url, new RegExp(`client_id=${fake.app.clientId}`));

    const res = await fetch(url, { redirect: 'manual' });
    assert.equal(res.status, 302);
    const back = new URL(res.headers.get('location'));
    assert.equal(back.searchParams.get('state'), 'st-123');
    const code = back.searchParams.get('code');

    const out = await adapter.oauth.exchange({ code, redirectUri, query: {} }, makeCtx());
    assert.equal(out.siteKey, IDS.site);
    assert.equal(out.siteUrl, 'https://www.acme.com');
    assert.equal(out.credentials.kind, 'oauth');
    assert.match(out.credentials.token, /^[0-9a-f]{64}$/);
    assert.equal(out.tokenExpiresAt, null);
    assert.equal(out.settings.collectionId, IDS.blog);

    const again = await rejects(adapter.oauth.exchange({ code, redirectUri }, makeCtx()));
    assert.equal(again.code, CODES.BAD_STATE);

    await adapter.revoke({ authMethod: 'oauth', credentials: out.credentials, settings: out.settings }, makeCtx());
    assert.equal(fake.state.tokens[out.credentials.token].revoked, true);
    // Site tokens cannot be revoked by us: no call, no throw.
    const before = fake.requests.length;
    await adapter.revoke({ authMethod: 'site_token', credentials: { token: TOKENS.full } }, makeCtx());
    assert.equal(fake.requests.length, before);
  });

  test('exchange without the app configured, or with a bad client secret', async () => {
    let err = await rejects(adapter.oauth.exchange({ code: 'x', redirectUri: 'https://a.test/cb' }, makeCtx()));
    assert.equal(err.code, CODES.NOT_CONFIGURED);
    process.env.WEBFLOW_CLIENT_ID = fake.app.clientId;
    process.env.WEBFLOW_CLIENT_SECRET = 'bad';
    err = await rejects(adapter.oauth.exchange({ code: 'x', redirectUri: 'https://a.test/cb' }, makeCtx()));
    assert.equal(err.code, CODES.NOT_CONFIGURED);
  });
});

// ─── internals ────────────────────────────────────────────────────────────

describe('internals', () => {
  test('local finalize matches the images module contract', () => {
    const { localFinalize } = adapter._internals;
    const html = '<p>a</p><figure><img src="sr-img:0" alt="x"></figure><figure><img src="sr-img:1"></figure>';
    const out = localFinalize(html, { 'sr-img:0': { url: 'https://cdn.test/a.png', alt: 'Alt' } });
    assert.match(out, /<img src="https:\/\/cdn\.test\/a\.png" alt="Alt">/);
    assert.doesNotMatch(out, /sr-img/);
    assert.equal((out.match(/<figure/g) || []).length, 1);
  });

  test('S3 upload targets: any http(s) in tests, only https S3 in production', () => {
    const { uploadUrlAllowed } = adapter._internals;
    assert.equal(uploadUrlAllowed('http://127.0.0.1:9/s3/upload/x'), true);
    process.env.NODE_ENV = 'production';
    try {
      assert.equal(uploadUrlAllowed('http://127.0.0.1:9/s3/upload/x'), false);
      assert.equal(uploadUrlAllowed('https://evil.example/upload'), false);
      assert.equal(uploadUrlAllowed('https://webflow-prod-assets.s3.amazonaws.com/'), true);
    } finally {
      process.env.NODE_ENV = 'test';
    }
  });
});
