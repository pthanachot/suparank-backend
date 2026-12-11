/**
 * HubSpot Publish adapter against a faithful local fake of the HubSpot API
 * (tests/helpers/publishFakes/hubspot.js, built from research section 11).
 * No network, no MongoDB: signals are observed through a spy on the module.
 *
 *   node --test tests/publishHubspot.test.js
 */
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.NODE_ENV = 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const fakeHubspot = require('./helpers/publishFakes/hubspot');

const { TOKENS, CLIENT } = fakeHubspot;
process.env.HUBSPOT_CLIENT_ID = CLIENT.id;
process.env.HUBSPOT_CLIENT_SECRET = CLIENT.secret;

const signals = require('../src/services/publish/signals');
const { CODES } = require('../src/services/publish/errors');
const adapter = require('../src/services/publish/providers/hubspot');

const BLOG_ID = '184993428123';
const AUTHOR_ID = '4183274253';
const TAG_ID = '12345678901';
const SECRETS = [...Object.values(TOKENS), CLIENT.secret, 'na1-aaaa-bbbb-cccc-dddd-eeeeeeeeeeee'];

let fake;
const thrown = [];
const captured = [];
const drifts = [];
const realCapture = signals.capture;
const realDrift = signals.recordDrift;

// ─── helpers ──────────────────────────────────────────────────────────────

function png(seed) {
  const head = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([head, Buffer.from(`fake-png-${seed}`)]);
}

function image(token, alt, seed, extra = {}) {
  const bytes = png(seed);
  let calls = 0;
  return {
    token,
    alt,
    caption: '',
    get calls() { return calls; },
    resolve: async () => {
      calls += 1;
      return {
        bytes, mime: 'image/png', filename: `${alt.toLowerCase().replace(/\s+/g, '-')}.png`, publicUrl: null, skipped: null,
        hash: crypto.createHash('sha256').update(bytes).digest('hex'), ...extra,
      };
    },
  };
}

function conn(overrides = {}) {
  return {
    _id: 'conn1',
    provider: 'hubspot',
    authMethod: 'service_key',
    account: { id: '1234567', hubspotPortalId: '1234567', uiDomain: 'app.hubspot.com' },
    settings: { blogId: BLOG_ID, defaultAuthorId: AUTHOR_ID, uploadImages: true },
    creds: { kind: 'service_key', token: TOKENS.serviceKey },
    ...overrides,
  };
}

function ctx(extra = {}) {
  const c = { connectionId: 'conn1', steps: [], writes: 0, now: () => Date.now(), ...extra };
  c.log = (step, note) => c.steps.push([step, note]);
  c.markRemoteWrite = () => { c.writes += 1; };
  return c;
}

function payload(overrides = {}) {
  return {
    mode: 'draft',
    title: 'How to Choose an SEO Agency',
    slug: `choose-seo-agency-${crypto.randomBytes(3).toString('hex')}`,
    html: '<p>Intro paragraph.</p><h2>Check case studies</h2><p>Text.</p>',
    excerpt: 'A practical checklist for choosing an SEO agency.',
    seoTitle: 'Choose an SEO Agency | Acme',
    metaDescription: 'A practical 12-point checklist for choosing an SEO agency.',
    focusKeyword: 'seo agency',
    language: 'en',
    images: [],
    featuredImage: null,
    categories: [],
    tags: [],
    authorId: null,
    mediaMap: {},
    options: {},
    ...overrides,
  };
}

/** Runs `fn`, expects a PublishError with `code`, keeps it for the secret scan. */
async function rejects(fn, code) {
  try {
    await fn();
  } catch (e) {
    thrown.push(e);
    assert.equal(e.name, 'PublishError', `expected PublishError, got ${e && e.stack}`);
    assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`);
    return e;
  }
  assert.fail(`expected ${code}, nothing was thrown`);
  return null;
}

const reqs = (method, re) => fake.requests.filter((r) => r.method === method && re.test(r.path));

// ─── lifecycle ────────────────────────────────────────────────────────────

before(async () => {
  fake = await fakeHubspot.start();
  process.env.PUBLISH_HUBSPOT_API_BASE = fake.baseUrl;
  signals.capture = (provider, res, opts) => {
    captured.push({ provider, status: res.status, headers: res.headers, endpoint: opts && opts.endpoint, connectionId: opts && opts.connectionId });
    return realCapture(provider, res, opts);
  };
  signals.recordDrift = (provider, opts) => {
    drifts.push({ provider, ...opts });
    return realDrift(provider, opts);
  };
});

after(async () => {
  signals.capture = realCapture;
  signals.recordDrift = realDrift;
  signals.__reset();
  await fake.close();
  // Final guard: no secret in any error message or detail seen in this file.
  for (const e of thrown) {
    const text = `${e.message} ${JSON.stringify(e.detail || {})}`;
    for (const s of SECRETS) assert.ok(!text.includes(s), `secret leaked in ${e.code}: ${text}`);
  }
});

beforeEach(() => {
  fake.reset();
  captured.length = 0;
  drifts.length = 0;
});

// ─── meta ─────────────────────────────────────────────────────────────────

describe('adapter shape', () => {
  test('meta pins the 2026-09 date version and names docs and changelog', () => {
    assert.equal(adapter.id, 'hubspot');
    assert.equal(adapter.name, 'HubSpot');
    assert.equal(adapter.meta.apiVersion, '2026-09');
    assert.equal(adapter.meta.filesApiVersion, '2026-03');
    assert.ok(adapter.meta.apiLabel);
    assert.match(adapter.meta.docsUrl, /^https:\/\/developers\.hubspot\.com\//);
    assert.match(adapter.meta.changelogUrl, /^https:\/\/developers\.hubspot\.com\/changelog/);
  });

  test('auth methods: oauth only when the client id and secret are set; service key paste', () => {
    const oauth = adapter.authMethods.find((m) => m.id === 'oauth');
    const key = adapter.authMethods.find((m) => m.id === 'service_key');
    assert.equal(oauth.kind, 'oauth');
    assert.equal(key.kind, 'paste');
    assert.deepEqual(key.fields, [{ name: 'token', label: 'Service key', secret: true }]);
    assert.equal(oauth.available(), true);
    const saved = process.env.HUBSPOT_CLIENT_SECRET;
    delete process.env.HUBSPOT_CLIENT_SECRET;
    try {
      assert.equal(oauth.available(), false);
      assert.equal(adapter.oauth.available(), false);
    } finally {
      process.env.HUBSPOT_CLIENT_SECRET = saved;
    }
  });

  test('every path is date versioned (no /cms/v3 or /oauth/v1)', () => {
    const { P } = adapter._internals;
    const paths = Object.values(P).map((p) => (typeof p === 'function' ? p('1') : p));
    for (const p of paths) assert.doesNotMatch(p, /\/v[1-4]\//);
    assert.equal(P.posts, '/cms/blogs/2026-09/posts');
    assert.equal(P.blogs, '/cms/blog-settings/2026-09/settings');
    assert.equal(P.files, '/files/2026-03/files');
    assert.equal(P.token, '/oauth/2026-09/token');
  });
});

// ─── verify ───────────────────────────────────────────────────────────────

describe('verify', () => {
  test('service key with the oauth scope: portal id, blog, author and defaults', async () => {
    const r = await adapter.verify({ method: 'service_key', fields: { token: `  ${TOKENS.serviceKeyWithOauth} ` } }, ctx());
    assert.equal(r.siteKey, '1234567');
    assert.equal(r.account.id, '1234567');
    assert.equal(r.account.hubspotPortalId, '1234567');
    assert.equal(r.siteUrl, 'https://www.example.com/blog');
    assert.equal(r.name, 'Company Blog');
    assert.equal(r.settings.blogId, BLOG_ID);
    assert.equal(r.settings.defaultAuthorId, AUTHOR_ID);
    assert.equal(r.settings.authorId, AUTHOR_ID);
    assert.equal(r.detected.apiVersion, '2026-09');
    assert.deepEqual(r.credentials, { kind: 'service_key', token: TOKENS.serviceKeyWithOauth });
    assert.equal(r.tokenExpiresAt, null);
    assert.ok(!('blogs' in r) && !('authors' in r));
    const call = reqs('GET', /^\/account-info\/2026-09\/details$/)[0];
    assert.equal(call.headers.authorization, `Bearer ${TOKENS.serviceKeyWithOauth}`);
  });

  test('service key without the oauth scope falls back to the blog host as the site key', async () => {
    const r = await adapter.verify({ method: 'service_key', fields: { token: TOKENS.serviceKey } }, ctx());
    assert.equal(r.siteKey, 'host:www.example.com');
    assert.equal(r.account.id, null);
    assert.equal(r.settings.blogId, BLOG_ID);
  });

  test('bad key -> AUTH_FAILED', async () => {
    await rejects(() => adapter.verify({ method: 'service_key', fields: { token: 'pat-na1-not-a-real-key-000000' } }, ctx()), CODES.AUTH_FAILED);
  });

  test('malformed key -> INVALID_CREDENTIALS_FORMAT without a call', async () => {
    await rejects(() => adapter.verify({ method: 'service_key', fields: { token: 'short' } }, ctx()), CODES.INVALID_CREDENTIALS_FORMAT);
    await rejects(() => adapter.verify({ method: 'service_key', fields: { token: 'has spaces in the key value' } }, ctx()), CODES.INVALID_CREDENTIALS_FORMAT);
    assert.equal(fake.requests.length, 0);
  });

  test('missing permission -> FORBIDDEN naming the scope', async () => {
    const t = ['pat', 'na1', '12121212', '2222', '3333', '4444', '555555555555'].join('-'); // fake, built at run time (secret scanners)
    fake.state.tokens.set(t, { portalId: 1234567, kind: 'service_key', scopes: ['files.read'], revoked: false });
    const e = await rejects(() => adapter.verify({ method: 'service_key', fields: { token: t } }, ctx()), CODES.FORBIDDEN);
    assert.match(e.message, /cms\.blogs\.settings\.read/);
    assert.doesNotMatch(e.message, /—/);
  });

  test('account without a blog -> PLAN_REQUIRED', async () => {
    const e = await rejects(() => adapter.verify({ method: 'service_key', fields: { token: TOKENS.noBlog } }, ctx()), CODES.PLAN_REQUIRED);
    assert.match(e.message, /^This HubSpot account has no blog\./);
  });
});

// ─── destinations, health ─────────────────────────────────────────────────

describe('destinations and health', () => {
  test('listDestinations returns ids and names only', async () => {
    const d = await adapter.listDestinations(conn(), ctx());
    assert.deepEqual(d.blogs, [{ id: BLOG_ID, name: 'Company Blog' }]);
    assert.deepEqual(d.authors, [{ id: AUTHOR_ID, name: 'Jane Doe' }]);
    assert.deepEqual(d.tags, [{ id: TAG_ID, name: 'Marketing' }]);
  });

  test('listDestinations follows paging.next.after', async () => {
    const portal = fake.portal();
    for (let i = 0; i < 130; i += 1) portal.tags.push({ id: String(30000000000 + i), name: `Tag ${i}` });
    const d = await adapter.listDestinations(conn(), ctx());
    assert.equal(d.tags.length, 131);
    assert.ok(reqs('GET', /\/tags$/).some((r) => r.query.after));
  });

  test('healthCheck ok, blog gone, auth refused', async () => {
    assert.deepEqual(await adapter.healthCheck(conn(), ctx()), { ok: true, detected: { apiVersion: '2026-09' } });
    const gone = await adapter.healthCheck(conn({ settings: { blogId: '999' } }), ctx());
    assert.equal(gone.ok, false);
    assert.equal(gone.code, CODES.NOT_FOUND);
    fake.setMode('invalid_auth');
    const bad = await adapter.healthCheck(conn(), ctx());
    assert.equal(bad.ok, false);
    assert.equal(bad.code, CODES.AUTH_FAILED);
  });
});

// ─── posts ────────────────────────────────────────────────────────────────

describe('upsertPost', () => {
  test('create draft: SEO fields, no state, no live URL', async () => {
    const c = ctx();
    const p = payload({ tags: [TAG_ID, { name: 'Marketing' }] });
    const r = await adapter.upsertPost(conn(), p, c);
    assert.equal(r.remoteStatus, 'draft');
    assert.equal(r.url, null);
    assert.match(r.remoteId, /^\d+$/);
    assert.equal(r.slug, p.slug);
    assert.equal(r.editUrl, `https://app.hubspot.com/blog/1234567/editor/${r.remoteId}/content`);
    assert.equal(c.writes, 1);
    const sent = reqs('POST', /^\/cms\/blogs\/2026-09\/posts$/)[0].body;
    assert.equal(sent.state, undefined);
    assert.equal(sent.name, p.title);
    assert.equal(sent.contentGroupId, BLOG_ID);
    assert.equal(sent.slug, p.slug);
    assert.equal(sent.blogAuthorId, AUTHOR_ID);
    assert.equal(sent.htmlTitle, p.seoTitle);
    assert.equal(sent.metaDescription, p.metaDescription);
    assert.equal(sent.postSummary, '<p>A practical checklist for choosing an SEO agency.</p>');
    assert.equal(sent.language, 'en');
    assert.equal(sent.useFeaturedImage, false);
    assert.deepEqual(sent.tagIds, [Number(TAG_ID)]);
    assert.ok(!('widgets' in sent) && !('layoutSections' in sent));
  });

  test('SEO title falls back to the title (D13)', async () => {
    await adapter.upsertPost(conn(), payload({ seoTitle: '' }), ctx());
    const sent = reqs('POST', /\/posts$/)[0].body;
    assert.equal(sent.htmlTitle, 'How to Choose an SEO Agency');
  });

  test('publish live: images uploaded, tokens replaced, URL read back exactly', async () => {
    const body = image('sr-img:0', 'Agency chart', 'body');
    const hero = image('sr-img:1', 'Team at work', 'hero');
    const p = payload({
      mode: 'publish',
      html: '<p>Intro.</p><figure><img src="sr-img:0" alt="Agency chart"><figcaption>Chart</figcaption></figure><p>End.</p>',
      images: [body],
      featuredImage: hero,
    });
    const r = await adapter.upsertPost(conn(), p, ctx());
    assert.equal(r.remoteStatus, 'published');
    assert.equal(r.url, `https://www.example.com/blog/${p.slug}`);
    assert.deepEqual(r.warnings, []);
    assert.equal(Object.keys(r.mediaMap).length, 2);

    const uploads = reqs('POST', /^\/files\/2026-03\/files$/);
    assert.equal(uploads.length, 2);
    for (const u of uploads) {
      assert.equal(u.bodyKind, 'multipart');
      assert.equal(JSON.parse(u.body.options).access, 'PUBLIC_INDEXABLE');
      assert.equal(u.body.folderPath, '/suparank');
      assert.ok(u.body.file.data.length > 8);
    }
    const sent = reqs('POST', /\/posts$/)[0].body;
    assert.equal(sent.state, 'PUBLISHED');
    assert.doesNotMatch(sent.postBody, /sr-img:/);
    assert.match(sent.postBody, /src="https:\/\/1234567\.fs1\.hubspotusercontent-na1\.net\/hubfs\/1234567\/suparank\/agency-chart-[0-9a-f]{8}\.png"/);
    assert.equal(sent.useFeaturedImage, true);
    assert.match(sent.featuredImage, /hubfs\/1234567\/suparank\/team-at-work-/);
    assert.equal(sent.featuredImageAltText, 'Team at work');
    // the live URL comes from a read back, not from the create answer
    const reads = reqs('GET', /^\/cms\/blogs\/2026-09\/posts\/\d+$/);
    assert.equal(reads.length, 1);
  });

  test('publish live is refused locally when a publish field is missing', async () => {
    const e = await rejects(() => adapter.upsertPost(conn(), payload({ mode: 'publish', metaDescription: '' }), ctx()), CODES.VALIDATION);
    assert.equal(e.detail.field, 'metaDescription');
    assert.match(e.message, /meta description/);
    assert.equal(reqs('POST', /\/posts$/).length, 0);
    const noAuthor = conn({ settings: { blogId: BLOG_ID } });
    const e2 = await rejects(() => adapter.upsertPost(noAuthor, payload({ mode: 'publish' }), ctx()), CODES.VALIDATION);
    assert.equal(e2.detail.field, 'blogAuthorId');
  });

  test('HubSpot validation errors name the field', async () => {
    const e = await rejects(() => adapter.upsertPost(conn(), payload({ mode: 'publish', authorId: '1' }), ctx()), CODES.VALIDATION);
    assert.equal(e.detail.field, 'blogAuthorId');
    assert.match(e.message, /The author is missing or not valid\./);
    assert.equal(e.status, 422);
    const e2 = await rejects(() => adapter.upsertPost(conn(), payload({ options: { blogId: '42' } }), ctx()), CODES.VALIDATION);
    assert.equal(e2.detail.field, 'contentGroupId');
    assert.match(e2.message, /blog/);
  });

  test('update of a live post: staged draft then push-live, images reused', async () => {
    const body = image('sr-img:0', 'Agency chart', 'body');
    const hero = image('sr-img:1', 'Team at work', 'hero');
    const html = '<p>Intro.</p><img src="sr-img:0" alt="Agency chart">';
    const first = await adapter.upsertPost(conn(), payload({ mode: 'publish', slug: 'live-post', html, images: [body], featuredImage: hero }), ctx());
    fake.requests.length = 0;

    const second = await adapter.upsertPost(conn(), payload({
      mode: 'publish', slug: 'live-post', remoteId: first.remoteId, title: 'Updated title', html, images: [body], featuredImage: hero,
      mediaMap: first.mediaMap,
    }), ctx());
    assert.equal(second.remoteStatus, 'published');
    assert.equal(second.url, 'https://www.example.com/blog/live-post');
    assert.equal(reqs('POST', /\/files$/).length, 0, 'media reused through mediaMap');
    assert.equal(reqs('PATCH', /\/posts\/\d+\/draft$/).length, 1);
    assert.equal(reqs('POST', /\/draft\/push-live$/).length, 1);
    assert.equal(reqs('PATCH', /\/posts\/\d+$/).length, 0, 'never PATCH the live post directly');
    assert.equal(fake.portal().posts.get(first.remoteId).live.name, 'Updated title');
  });

  test('draft update of a live post leaves the live page alone and warns', async () => {
    const first = await adapter.upsertPost(conn(), payload({ mode: 'publish', slug: 'keep-live' }), ctx());
    const r = await adapter.upsertPost(conn(), payload({ mode: 'draft', slug: 'keep-live', remoteId: first.remoteId, title: 'Draft edit' }), ctx());
    assert.equal(r.remoteStatus, 'published');
    assert.equal(r.url, 'https://www.example.com/blog/keep-live');
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /not live yet/);
    const post = fake.portal().posts.get(first.remoteId);
    assert.equal(post.live.name, 'How to Choose an SEO Agency');
    assert.equal(post.draft.name, 'Draft edit');
    assert.equal(reqs('POST', /push-live$/).length, 0);
  });

  test('update of a remote draft with mode publish uses PATCH state PUBLISHED', async () => {
    const first = await adapter.upsertPost(conn(), payload({ slug: 'was-draft' }), ctx());
    const r = await adapter.upsertPost(conn(), payload({ mode: 'publish', slug: 'was-draft', remoteId: first.remoteId }), ctx());
    assert.equal(r.remoteStatus, 'published');
    assert.equal(r.url, 'https://www.example.com/blog/was-draft');
    const patchCall = reqs('PATCH', /\/posts\/\d+$/)[0];
    assert.equal(patchCall.body.state, 'PUBLISHED');
  });

  test('update of a deleted post -> NOT_FOUND', async () => {
    await rejects(() => adapter.upsertPost(conn(), payload({ remoteId: '404404404' }), ctx()), CODES.NOT_FOUND);
  });

  test('image problems never fail the publish', async () => {
    const broken = {
      token: 'sr-img:0', alt: 'Broken', resolve: async () => ({ bytes: null, mime: '', publicUrl: null, skipped: 'The image could not be downloaded.' }),
    };
    const ok = image('sr-img:1', 'Fine image', 'fine');
    fake.setMode('forbidden', { match: /^POST \/files\// });
    const ensure = async () => 'https://app.suparank.ai/api/b2-image/ws/1/fine.png';
    const r = await adapter.upsertPost(conn(), payload({
      html: '<p>a</p><figure><img src="sr-img:0" alt="Broken"></figure><p>b</p><img src="sr-img:1" alt="Fine image">',
      images: [broken, { ...ok, resolve: ok.resolve, ensurePublicUrl: ensure }],
    }), ctx());
    const sent = reqs('POST', /\/posts$/)[0].body;
    assert.doesNotMatch(sent.postBody, /sr-img:/);
    assert.doesNotMatch(sent.postBody, /Broken/);
    assert.match(sent.postBody, /https:\/\/app\.suparank\.ai\/api\/b2-image\/ws\/1\/fine\.png/);
    assert.ok(r.warnings.some((w) => /"Broken" was left out\. The image could not be downloaded\./.test(w)));
    assert.ok(r.warnings.some((w) => /linked from SupaRank/.test(w)));
    for (const w of r.warnings) assert.doesNotMatch(w, /—/);
  });

  test('uploadImages off: public URL is used without an upload', async () => {
    const img = image('sr-img:0', 'Linked', 'linked', { publicUrl: 'https://cdn.suparank.ai/x.png' });
    const c = conn({ settings: { blogId: BLOG_ID, defaultAuthorId: AUTHOR_ID, uploadImages: false } });
    await adapter.upsertPost(c, payload({ html: '<img src="sr-img:0" alt="Linked">', images: [img] }), ctx());
    assert.equal(reqs('POST', /\/files$/).length, 0);
    assert.match(reqs('POST', /\/posts$/)[0].body.postBody, /https:\/\/cdn\.suparank\.ai\/x\.png/);
  });

  test('new tag names: existing reused, creation refused becomes a warning', async () => {
    const r = await adapter.upsertPost(conn(), payload({ tags: [{ name: 'Marketing' }, { name: 'Brand new' }] }), ctx());
    assert.deepEqual(reqs('POST', /\/posts$/)[0].body.tagIds, [Number(TAG_ID)]);
    assert.ok(r.warnings.some((w) => /tags/.test(w)));
  });

  test('sealed credentials in conn.credentials are opened', async () => {
    const { seal } = require('../src/services/publish/credentials');
    const c = conn({ creds: undefined, credentials: seal({ kind: 'service_key', token: TOKENS.serviceKey }) });
    const r = await adapter.upsertPost(c, payload(), ctx());
    assert.equal(r.remoteStatus, 'draft');
  });
});

// ─── go live, status, find ────────────────────────────────────────────────

describe('goLive, getStatus, findExisting', () => {
  test('goLive publishes a remote draft and reads the URL back', async () => {
    const d = await adapter.upsertPost(conn(), payload({ slug: 'scheduled-one' }), ctx());
    const c = ctx();
    const r = await adapter.goLive(conn(), d.remoteId, c);
    assert.equal(r.remoteStatus, 'published');
    assert.equal(r.url, 'https://www.example.com/blog/scheduled-one');
    assert.equal(c.writes, 1);
    assert.deepEqual(reqs('PATCH', /\/posts\/\d+$/)[0].body, { state: 'PUBLISHED' });
  });

  test('goLive fills the default author and refuses a post without a meta description', async () => {
    const d = await adapter.upsertPost(conn({ settings: { blogId: BLOG_ID } }), payload({ slug: 'no-author' }), ctx());
    const r = await adapter.goLive(conn(), d.remoteId, ctx());
    assert.equal(r.remoteStatus, 'published');
    assert.equal(reqs('PATCH', /\/posts\/\d+$/)[0].body.blogAuthorId, AUTHOR_ID);

    const d2 = await adapter.upsertPost(conn(), payload({ slug: 'no-meta', metaDescription: '' }), ctx());
    fake.requests.length = 0;
    const e = await rejects(() => adapter.goLive(conn(), d2.remoteId, ctx()), CODES.VALIDATION);
    assert.equal(e.detail.field, 'metaDescription');
    assert.equal(reqs('PATCH', /./).length, 0);
  });

  test('goLive on a post already live in HubSpot reads it back and never pushes the draft buffer', async () => {
    // Published early in HubSpot; the customer is now editing it (autosaved draft).
    const d = await adapter.upsertPost(conn(), payload({ mode: 'publish', slug: 'already-live' }), ctx());
    fake.portal().posts.get(d.remoteId).draft.name = 'Half-finished edit';
    fake.requests.length = 0;
    const c = ctx();
    const r = await adapter.goLive(conn(), d.remoteId, c);
    assert.equal(r.remoteStatus, 'published');
    assert.equal(r.url, 'https://www.example.com/blog/already-live');
    assert.equal(reqs('POST', /push-live$/).length, 0);
    assert.equal(reqs('PATCH', /./).length, 0);
    assert.equal(c.writes, 0, 'nothing was written');
    assert.equal(fake.portal().posts.get(d.remoteId).live.name, 'How to Choose an SEO Agency');
  });

  test('getStatus: live, draft, missing', async () => {
    const live = await adapter.upsertPost(conn(), payload({ mode: 'publish', slug: 'status-live' }), ctx());
    const draft = await adapter.upsertPost(conn(), payload({ slug: 'status-draft' }), ctx());
    assert.deepEqual(await adapter.getStatus(conn(), live.remoteId, ctx()), {
      exists: true, remoteStatus: 'published', url: 'https://www.example.com/blog/status-live', editUrl: live.editUrl,
    });
    const s = await adapter.getStatus(conn(), draft.remoteId, ctx());
    assert.equal(s.remoteStatus, 'draft');
    assert.equal(s.url, null);
    assert.deepEqual(await adapter.getStatus(conn(), '999999', ctx()), { exists: false, remoteStatus: 'unknown', url: null, editUrl: null });
  });

  test('findExisting by id, by slug, by blog-prefixed slug, or null', async () => {
    const createdAfter = new Date(Date.now() - 60 * 1000);
    const a = await adapter.upsertPost(conn(), payload({ mode: 'publish', slug: 'find-me' }), ctx());
    const byId = await adapter.findExisting(conn(), { remoteId: a.remoteId }, ctx());
    assert.deepEqual(byId, { remoteId: a.remoteId, remoteStatus: 'published', url: 'https://www.example.com/blog/find-me', editUrl: a.editUrl });
    const bySlug = await adapter.findExisting(conn(), { remoteId: '123', slug: 'find-me', createdAfter }, ctx());
    assert.equal(bySlug.remoteId, a.remoteId);
    assert.equal(bySlug.remoteStatus, 'published');
    assert.equal(bySlug.createdAfterChecked, true, 'a live slug match newer than the first attempt is ours');
    const b = await adapter.upsertPost(conn(), payload({ slug: 'blog/prefixed-post' }), ctx());
    const prefixed = await adapter.findExisting(conn(), { slug: 'prefixed-post', createdAfter }, ctx());
    assert.equal(prefixed.remoteId, b.remoteId);
    assert.equal(await adapter.findExisting(conn(), { slug: 'nothing-here', createdAfter }, ctx()), null);
    const q = reqs('GET', /\/posts$/)[0].query;
    assert.equal(q.contentGroupId__eq, BLOG_ID);
  });

  test('findExisting never adopts an older post that shares the slug (a retry cannot overwrite it)', async () => {
    // The customer's own live "pricing" page from last month.
    const theirs = await adapter.upsertPost(conn(), payload({ mode: 'publish', slug: 'pricing', title: 'Our pricing' }), ctx());
    const theirPost = fake.portal().posts.get(theirs.remoteId);
    theirPost.created = '2026-11-01T10:00:00Z';
    const createdAfter = new Date(Date.now() - 60 * 1000);
    assert.equal(await adapter.findExisting(conn(), { slug: 'pricing', createdAfter }, ctx()), null);
    assert.equal(await adapter.findExisting(conn(), { slug: 'pricing' }, ctx()), null, 'no createdAfter: no slug match');
    assert.equal(theirPost.live.name, 'Our pricing');
    // A fresh post of ours with that slug is found.
    theirPost.created = new Date().toISOString();
    const found = await adapter.findExisting(conn(), { slug: 'pricing', createdAfter }, ctx());
    assert.equal(found.remoteId, theirs.remoteId);
    assert.equal(found.createdAfterChecked, true);
  });

  test('a slug match made after createdBefore (when the send last wrote) is found but not vouched for', async () => {
    const createdAfter = new Date(Date.now() - 60 * 60 * 1000);
    const createdBefore = new Date(Date.now() - 30 * 60 * 1000);
    // The client published their own copy after the interrupted send stopped writing.
    const theirs = await adapter.upsertPost(conn(), payload({ mode: 'publish', slug: 'after-window', title: 'Their copy' }), ctx());
    const found = await adapter.findExisting(conn(), { slug: 'after-window', createdAfter, createdBefore }, ctx());
    assert.deepEqual([found.remoteId, found.remoteStatus, 'createdAfterChecked' in found], [theirs.remoteId, 'published', false]);
    // Made inside the window: ours, vouched for.
    fake.portal().posts.get(theirs.remoteId).created = new Date(Date.now() - 45 * 60 * 1000).toISOString();
    const ours = await adapter.findExisting(conn(), { slug: 'after-window', createdAfter, createdBefore }, ctx());
    assert.equal(ours.createdAfterChecked, true);
  });

  test('findExisting looks in the blog the job used, not only the default blog', async () => {
    const OTHER = '184993428999';
    fake.portal().blogs.push({ ...fake.portal().blogs[0], id: OTHER, name: 'News', slug: 'news', absoluteUrl: 'https://www.example.com/news' });
    const createdAfter = new Date(Date.now() - 60 * 1000);
    const ours = await adapter.upsertPost(conn(), payload({ slug: 'second-blog-post', options: { blogId: OTHER } }), ctx());
    assert.equal(fake.portal().posts.get(ours.remoteId).draft.contentGroupId, OTHER);
    const found = await adapter.findExisting(conn(), { slug: 'second-blog-post', blogId: OTHER, createdAfter }, ctx());
    assert.equal(found && found.remoteId, ours.remoteId);
    assert.equal(reqs('GET', /\/posts$/).pop().query.contentGroupId__eq, OTHER);
  });
});

describe('updates and summaries', () => {
  test('an update never re-sends contentGroupId, so a new default blog does not move the post', async () => {
    const first = await adapter.upsertPost(conn(), payload({ mode: 'publish', slug: 'stays-put' }), ctx());
    const OTHER = '184993428999';
    fake.portal().blogs.push({ ...fake.portal().blogs[0], id: OTHER, name: 'News', slug: 'news', absoluteUrl: 'https://www.example.com/news' });
    // The manager changed the connection's default blog since.
    const moved = conn({ settings: { blogId: OTHER, defaultAuthorId: AUTHOR_ID, uploadImages: true } });
    fake.requests.length = 0;
    const r = await adapter.upsertPost(moved, payload({ mode: 'publish', slug: 'stays-put', remoteId: first.remoteId, title: 'Updated', options: { blogId: OTHER } }), ctx());
    for (const call of reqs('PATCH', /\/posts\/\d+(\/draft)?$/)) assert.equal('contentGroupId' in call.body, false);
    assert.equal(r.url, 'https://www.example.com/blog/stays-put', 'the public URL did not change');
    assert.equal(fake.portal().posts.get(first.remoteId).live.contentGroupId, BLOG_ID);
  });

  test('the summary is the plain-text description: always escaped, even when it starts with "<"', async () => {
    await adapter.upsertPost(conn(), payload({ excerpt: '<10 minute guide to <b>SEO</b> & more' }), ctx());
    assert.equal(reqs('POST', /\/posts$/)[0].body.postSummary, '<p>&lt;10 minute guide to &lt;b&gt;SEO&lt;/b&gt; &amp; more</p>');
  });

  test('an update sends no slug, author or tags unless the person picked them; a new post gets them', async () => {
    const OTHER_AUTHOR = '4183274999';
    fake.portal().authors.push({ ...fake.portal().authors[0], id: OTHER_AUTHOR, fullName: 'Sam Roe', displayName: 'Sam Roe', name: 'Sam Roe' });
    const created = await adapter.upsertPost(conn(), payload({ slug: 'keeps-author', tags: [TAG_ID] }), ctx());
    const sent = reqs('POST', /\/posts$/)[0].body;
    assert.deepEqual([sent.slug, sent.blogAuthorId, sent.tagIds], ['keeps-author', AUTHOR_ID, [Number(TAG_ID)]]);

    fake.requests.length = 0;
    for (const terms of [{ tags: null, authorId: null }, { tags: [], authorId: '' }]) {
      await adapter.upsertPost(conn(), payload({ ...terms, remoteId: created.remoteId, slug: '' }), ctx());
    }
    const patches = reqs('PATCH', /\/posts\/\d+$/);
    assert.equal(patches.length, 2);
    for (const p of patches) {
      for (const k of ['slug', 'blogAuthorId', 'tagIds', 'contentGroupId']) assert.equal(k in p.body, false, `${k} is not sent on update`);
    }
    // What the person picked is sent.
    await adapter.upsertPost(conn(), payload({ remoteId: created.remoteId, slug: '', authorId: OTHER_AUTHOR, tags: [TAG_ID] }), ctx());
    const last = reqs('PATCH', /\/posts\/\d+$/).pop().body;
    assert.deepEqual([last.blogAuthorId, last.tagIds], [OTHER_AUTHOR, [Number(TAG_ID)]]);
  });

  test('an update without a featured image keeps the one set in HubSpot; publishing turns the setting off only when there is no image', async () => {
    const hero = image('sr-img:1', 'Team at work', 'hero');
    const created = await adapter.upsertPost(conn(), payload({ slug: 'keeps-hero', featuredImage: hero }), ctx());
    const post = fake.portal().posts.get(created.remoteId);
    const heroUrl = post.live.featuredImage;
    assert.ok(heroUrl);
    fake.requests.length = 0;
    // The article has no featured image now (or the toggle is off): as a draft, then live.
    await adapter.upsertPost(conn(), payload({ remoteId: created.remoteId, slug: '', featuredImage: null }), ctx());
    const live = await adapter.upsertPost(conn(), payload({ mode: 'publish', remoteId: created.remoteId, slug: '', featuredImage: null }), ctx());
    assert.equal(live.remoteStatus, 'published');
    const patches = reqs('PATCH', /\/posts\/\d+$/);
    assert.equal(patches.length, 2);
    for (const p of patches) assert.equal('useFeaturedImage' in p.body, false, 'not sent on update');
    assert.deepEqual([post.live.useFeaturedImage, post.live.featuredImage], [true, heroUrl], 'the featured image stays');

    // The setting on with no image would block publishing: only then is it turned off.
    const bare = await adapter.upsertPost(conn(), payload({ slug: 'no-hero' }), ctx());
    for (const side of ['live', 'draft']) Object.assign(fake.portal().posts.get(bare.remoteId)[side], { useFeaturedImage: true, featuredImage: '' });
    fake.requests.length = 0;
    const pub = await adapter.upsertPost(conn(), payload({ mode: 'publish', remoteId: bare.remoteId, slug: '' }), ctx());
    assert.equal(pub.remoteStatus, 'published');
    assert.equal(reqs('PATCH', /\/posts\/\d+$/)[0].body.useFeaturedImage, false);
  });

  test('publishing an update of a post with no author fills the default (HubSpot needs one)', async () => {
    const draft = await adapter.upsertPost(conn({ settings: { blogId: BLOG_ID } }), payload({ slug: 'no-author-yet' }), ctx());
    fake.requests.length = 0;
    const r = await adapter.upsertPost(conn(), payload({ mode: 'publish', remoteId: draft.remoteId, slug: '' }), ctx());
    assert.equal(r.remoteStatus, 'published');
    assert.equal(reqs('PATCH', /\/posts\/\d+$/)[0].body.blogAuthorId, AUTHOR_ID);
  });
});

describe('errors after the uploads carry the media map', () => {
  test('a create that fails after the uploads: the retry reuses the files', async () => {
    const body = image('sr-img:0', 'Agency chart', 'body');
    const hero = image('sr-img:1', 'Team at work', 'hero');
    const p = payload({ html: '<p>Intro.</p><img src="sr-img:0" alt="Agency chart">', images: [body], featuredImage: hero });
    fake.setMode('server_error', { match: /^POST \/cms\/blogs\/2026-09\/posts$/ });
    const e = await rejects(() => adapter.upsertPost(conn(), p, ctx()), CODES.UPSTREAM);
    assert.equal(Object.keys(e.detail.mediaMap).length, 2);
    assert.equal(e.detail.remoteId, undefined, 'no post was made');

    fake.setMode('ok');
    fake.requests.length = 0;
    const r = await adapter.upsertPost(conn(), { ...p, mediaMap: e.detail.mediaMap }, ctx());
    assert.equal(reqs('POST', /\/files$/).length, 0, 'no second upload');
    assert.deepEqual(r.mediaMap, e.detail.mediaMap);
  });

  test('a read-back that fails after the create carries the post id and the files', async () => {
    const body = image('sr-img:0', 'Agency chart', 'body');
    fake.setMode('server_error', { match: /^GET \/cms\/blogs\/2026-09\/posts\/\d+$/ });
    const e = await rejects(() => adapter.upsertPost(conn(), payload({ html: '<img src="sr-img:0" alt="Agency chart">', images: [body] }), ctx()), CODES.UPSTREAM);
    assert.ok(fake.portal().posts.has(e.detail.remoteId), 'the post exists in HubSpot');
    assert.equal(e.detail.editUrl, `https://app.hubspot.com/blog/1234567/editor/${e.detail.remoteId}/content`);
    assert.equal(Object.keys(e.detail.mediaMap).length, 1);
  });
});

// ─── error classification ─────────────────────────────────────────────────

describe('error classification', () => {
  const create = () => adapter.upsertPost(conn(), payload(), ctx());

  test('401 INVALID_AUTHENTICATION and EXPIRED_AUTHENTICATION -> AUTH_FAILED', async () => {
    fake.setMode('invalid_auth');
    await rejects(create, CODES.AUTH_FAILED);
    fake.setMode('expired_auth');
    await rejects(create, CODES.AUTH_FAILED);
  });

  test('403 MISSING_SCOPES -> FORBIDDEN with the scope; HTML 403 -> BLOCKED', async () => {
    fake.setMode('forbidden', { match: /^POST \/cms\/blogs\/2026-09\/posts$/ });
    const e = await rejects(create, CODES.FORBIDDEN);
    assert.match(e.message, /cms\.blogs\.blog_posts\.publish/);
    fake.setMode('html_waf');
    await rejects(create, CODES.BLOCKED);
  });

  test('404 -> NOT_FOUND', async () => {
    await rejects(() => adapter.goLive(conn(), '31337', ctx()), CODES.NOT_FOUND);
  });

  test('429 ten second policy -> RATE_LIMITED with Retry-After', async () => {
    fake.setMode('rate_limited');
    const e = await rejects(create, CODES.RATE_LIMITED);
    assert.equal(e.retryAfter, 7);
    assert.equal(e.retryable, true);
  });

  test('429 without Retry-After uses the policy window', async () => {
    fake.state.rateLimit = 2;
    const e = await rejects(async () => {
      for (let i = 0; i < 5; i += 1) await adapter.getStatus(conn(), '1', ctx());
    }, CODES.RATE_LIMITED);
    assert.equal(e.retryAfter, 10);
  });

  test('429 DAILY -> RATE_LIMITED with a computed wait', async () => {
    fake.setMode('rate_limited_daily');
    const e = await rejects(create, CODES.RATE_LIMITED);
    assert.ok(e.retryAfter >= 15 * 60 && e.retryAfter <= 24 * 3600, `retryAfter ${e.retryAfter}`);
    assert.match(e.message, /daily API limit/);
  });

  test('5xx, 503 and 477 -> UPSTREAM, retryable', async () => {
    fake.setMode('server_error');
    const e = await rejects(create, CODES.UPSTREAM);
    assert.equal(e.retryable, true);
    fake.setMode('unavailable');
    assert.equal((await rejects(create, CODES.UPSTREAM)).retryAfter, 20);
    fake.setMode('migrating');
    assert.equal((await rejects(create, CODES.UPSTREAM)).retryAfter, 30);
  });

  test('a provider message that echoes the token never reaches the error', async () => {
    fake.setMode('leaky_error');
    const e = await rejects(create, CODES.VALIDATION);
    const text = `${e.message} ${JSON.stringify(e.detail)}`;
    assert.ok(!text.includes(TOKENS.serviceKey));
  });

  test('network failure -> UPSTREAM', async () => {
    const saved = process.env.PUBLISH_HUBSPOT_API_BASE;
    process.env.PUBLISH_HUBSPOT_API_BASE = 'http://127.0.0.1:1';
    try {
      await rejects(create, CODES.UPSTREAM);
    } finally {
      process.env.PUBLISH_HUBSPOT_API_BASE = saved;
    }
  });
});

// ─── contract drift, deprecation signals ──────────────────────────────────

describe('signals', () => {
  test('contract_changed -> UNEXPECTED_RESPONSE and a drift signal', async () => {
    fake.setMode('contract_changed');
    await rejects(() => adapter.verify({ method: 'service_key', fields: { token: TOKENS.serviceKeyWithOauth } }, ctx()), CODES.UNEXPECTED_RESPONSE);
    assert.ok(drifts.some((d) => d.provider === 'hubspot' && d.endpoint === 'GET /account-info/2026-09/details' && d.missing.includes('portalId')));
    await rejects(() => adapter.listDestinations(conn(), ctx()), CODES.UNEXPECTED_RESPONSE);
    assert.ok(drifts.some((d) => d.endpoint === 'GET /cms/blog-settings/2026-09/settings' && d.missing.includes('results')));
    const c = ctx();
    await rejects(() => adapter.upsertPost(conn(), payload(), c), CODES.UNEXPECTED_RESPONSE);
    assert.ok(drifts.some((d) => d.endpoint === 'POST /cms/blogs/2026-09/posts' && d.missing.includes('id') && d.connectionId === 'conn1'));
  });

  test('a live post without url is drift, never a guessed URL', async () => {
    const d = await adapter.upsertPost(conn(), payload({ slug: 'no-url' }), ctx());
    // A live post whose answer has an empty `url`: the adapter must not build one.
    fake.portal().posts.get(d.remoteId).published = true;
    fake.portal().blogs[0].absoluteUrl = '';
    await rejects(() => adapter.getStatus(conn(), d.remoteId, ctx()), CODES.UNEXPECTED_RESPONSE);
    assert.ok(drifts.some((x) => x.endpoint === 'GET /cms/blogs/2026-09/posts/:id' && x.missing.includes('url')));
  });

  test('deprecation headers reach signals.capture with a templated endpoint', async () => {
    const d = await adapter.upsertPost(conn(), payload({ slug: 'deprecated' }), ctx());
    captured.length = 0;
    fake.setMode('deprecation');
    await adapter.getStatus(conn(), d.remoteId, ctx());
    const hit = captured.find((x) => x.endpoint === 'GET /cms/blogs/2026-09/posts/:id');
    assert.ok(hit, JSON.stringify(captured.map((x) => x.endpoint)));
    assert.equal(hit.provider, 'hubspot');
    assert.equal(hit.connectionId, 'conn1');
    assert.equal(hit.headers.get('deprecation'), '@1798761600');
    assert.match(hit.headers.get('sunset'), /2028/);
    assert.match(hit.headers.get('link'), /rel="deprecation"/);
    for (const x of captured) assert.doesNotMatch(String(x.endpoint), /\d{6,}/, 'endpoint carries no ids');
  });

  test('every adapter call passes an endpoint template to capture', async () => {
    await adapter.upsertPost(conn(), payload({ mode: 'publish', featuredImage: image('sr-img:9', 'Hero', 'h') }), ctx());
    await adapter.listDestinations(conn(), ctx());
    const endpoints = new Set(captured.map((x) => x.endpoint));
    for (const e of endpoints) assert.match(e, /^(GET|POST|PATCH|DELETE) \/(cms|files|account-info|oauth|appinstalls)\//);
    assert.ok(endpoints.has('POST /files/2026-03/files'));
  });
});

// ─── OAuth ────────────────────────────────────────────────────────────────

describe('oauth', () => {
  test('authUrl carries client id, redirect, granular scopes and state', () => {
    const u = new URL(adapter.oauth.authUrl({ state: 'st4te', redirectUri: 'https://app.suparank.ai/api/publish/oauth/callback' }));
    assert.equal(u.origin + u.pathname, 'https://app.hubspot.com/oauth/authorize');
    assert.equal(u.searchParams.get('client_id'), CLIENT.id);
    assert.equal(u.searchParams.get('redirect_uri'), 'https://app.suparank.ai/api/publish/oauth/callback');
    assert.equal(u.searchParams.get('state'), 'st4te');
    assert.deepEqual(u.searchParams.get('scope').split(' ').sort(), [
      'cms.blogs.blog_posts.publish', 'cms.blogs.blog_posts.read', 'cms.blogs.blog_posts.write', 'cms.blogs.settings.read',
      'files.read', 'files.write', 'oauth',
    ]);
    assert.ok(!u.toString().includes(CLIENT.secret));
  });

  test('exchange: form-encoded token call, credentials, 30 minute expiry, portal id', async () => {
    const at = Date.now();
    const r = await adapter.oauth.exchange({ code: fake.goodCode, redirectUri: 'https://app.suparank.ai/api/publish/oauth/callback' });
    assert.equal(r.siteKey, '1234567');
    assert.equal(r.credentials.kind, 'oauth');
    assert.match(r.credentials.accessToken, /^CKX-/);
    assert.equal(r.credentials.refreshToken, fake.refreshToken);
    const ttl = r.tokenExpiresAt.getTime() - at;
    assert.ok(ttl > 29 * 60e3 && ttl <= 30 * 60e3 + 5e3, `ttl ${ttl}`);
    assert.ok(r.scopes.includes('cms.blogs.blog_posts.publish'));
    assert.equal(r.settings.blogId, BLOG_ID);
    const tokenCall = reqs('POST', /^\/oauth\/2026-09\/token$/)[0];
    assert.equal(tokenCall.bodyKind, 'form');
    assert.equal(tokenCall.body.grant_type, 'authorization_code');
    assert.deepEqual(tokenCall.query, {});
    assert.equal(tokenCall.headers.authorization, undefined);
  });

  test('exchange with a used or bad code -> OAUTH_DENIED', async () => {
    await adapter.oauth.exchange({ code: fake.goodCode, redirectUri: 'https://x.test/cb' });
    await rejects(() => adapter.oauth.exchange({ code: fake.goodCode, redirectUri: 'https://x.test/cb' }), CODES.OAUTH_DENIED);
    await rejects(() => adapter.oauth.exchange({ code: '', redirectUri: 'https://x.test/cb' }), CODES.OAUTH_DENIED);
  });

  test('refreshCredentials: new access token, keeps or rotates the refresh token', async () => {
    const c = conn({ authMethod: 'oauth', creds: { kind: 'oauth', accessToken: TOKENS.expired, refreshToken: fake.refreshToken } });
    const r1 = await adapter.refreshCredentials(c, ctx());
    assert.notEqual(r1.credentials.accessToken, TOKENS.expired);
    assert.equal(r1.credentials.refreshToken, fake.refreshToken);
    assert.ok(r1.tokenExpiresAt instanceof Date);
    const call = reqs('POST', /\/oauth\/2026-09\/token$/)[0];
    assert.equal(call.body.grant_type, 'refresh_token');
    assert.equal(call.bodyKind, 'form');

    fake.state.rotateRefresh = true;
    const r2 = await adapter.refreshCredentials(c, ctx());
    assert.notEqual(r2.credentials.refreshToken, fake.refreshToken);
    assert.match(r2.credentials.refreshToken, /^na1-/);
    // the refreshed access token works
    const d = await adapter.listDestinations(conn({ creds: r2.credentials }), ctx());
    assert.equal(d.blogs.length, 1);
  });

  test('expired access token -> AUTH_FAILED; revoked refresh token -> AUTH_FAILED', async () => {
    const c = conn({ authMethod: 'oauth', creds: { kind: 'oauth', accessToken: TOKENS.expired, refreshToken: fake.refreshToken } });
    await rejects(() => adapter.listDestinations(c, ctx()), CODES.AUTH_FAILED);
    fake.state.refreshTokens.get(fake.refreshToken).revoked = true;
    const e = await rejects(() => adapter.refreshCredentials(c, ctx()), CODES.AUTH_FAILED);
    assert.match(e.message, /Connect HubSpot again/);
    await rejects(() => adapter.refreshCredentials(conn(), ctx()), CODES.AUTH_FAILED);
  });

  test('revoke: refresh token revoked, no app uninstall unless asked, never throws', async () => {
    const c = conn({ authMethod: 'oauth', creds: { kind: 'oauth', accessToken: TOKENS.oauthAccess, refreshToken: fake.refreshToken } });
    const r = await adapter.revoke(c, ctx());
    assert.deepEqual(r, { revoked: true });
    assert.equal(fake.state.refreshTokens.get(fake.refreshToken).revoked, true);
    assert.equal(reqs('DELETE', /external-install/).length, 0);
    const revokeCall = reqs('POST', /\/token\/revoke$/)[0];
    assert.equal(revokeCall.body.token_type_hint, 'refresh_token');
    assert.deepEqual(revokeCall.query, {});

    fake.reset();
    await adapter.revoke(c, ctx({ uninstallApp: true }));
    assert.equal(reqs('DELETE', /^\/appinstalls\/2026-09\/external-install$/).length, 1);
    assert.equal(fake.state.tokens.get(TOKENS.oauthAccess).revoked, true);

    assert.deepEqual(await adapter.revoke(conn(), ctx()), { revoked: false });
    assert.deepEqual(await adapter.revoke({}, ctx()), { revoked: false });
    const saved = process.env.PUBLISH_HUBSPOT_API_BASE;
    process.env.PUBLISH_HUBSPOT_API_BASE = 'http://127.0.0.1:1';
    try {
      assert.deepEqual(await adapter.revoke(c, ctx()), { revoked: false });
    } finally {
      process.env.PUBLISH_HUBSPOT_API_BASE = saved;
    }
  });

  test('without client credentials the token calls are NOT_CONFIGURED', async () => {
    const saved = process.env.HUBSPOT_CLIENT_ID;
    delete process.env.HUBSPOT_CLIENT_ID;
    try {
      await rejects(() => adapter.oauth.exchange({ code: fake.goodCode, redirectUri: 'https://x.test/cb' }), CODES.NOT_CONFIGURED);
    } finally {
      process.env.HUBSPOT_CLIENT_ID = saved;
    }
  });
});

// ─── local finalize fallback ──────────────────────────────────────────────

test('local finalize swaps tokens and drops unresolved images', () => {
  const { localFinalize } = adapter._internals;
  const out = localFinalize('<p>a</p><img src="sr-img:0" alt="x"><img alt="y" src="sr-img:1">', { 'sr-img:0': { url: 'https://h.test/a.png?x=1&y="2"' } });
  assert.equal(out, '<p>a</p><img src="https://h.test/a.png?x=1&amp;y=&quot;2&quot;" alt="x">');
});
