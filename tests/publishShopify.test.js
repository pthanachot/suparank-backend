/**
 * Shopify adapter (pub/SPEC.md section 4, D6-D13) against the local fake
 * Shopify (tests/helpers/publishFakes/shopify.js). No network, no Mongo:
 * signals are asserted with spies on the signals module.
 *
 *   node --test tests/publishShopify.test.js
 */
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';
delete process.env.SHOPIFY_CLIENT_ID;
delete process.env.SHOPIFY_CLIENT_SECRET;

const fakeShopify = require('./helpers/publishFakes/shopify');

let fake;
let fx;
let adapter;
let signals;
let CODES;

const BLOG_1 = 'gid://shopify/Blog/1008414248';
const BLOG_2 = 'gid://shopify/Blog/1008414249';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');

// Every PublishError the tests saw, to prove no secret leaks into one.
const thrown = [];
const seen = { capture: [], drift: [], mismatch: [] };
const original = {};
const mintedTokens = [];

async function expectCode(promise, code) {
  let err;
  try {
    await promise;
  } catch (e) {
    err = e;
  }
  assert.ok(err, `expected ${code}, got success`);
  thrown.push(err);
  assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
  return err;
}

function conn(token, extra = {}) {
  return {
    _id: 'conn-shopify-1',
    provider: 'shopify',
    siteKey: fx.shop,
    account: { id: 'gid://shopify/Shop/548380009', label: 'Acme Coffee', shopDomain: fx.shop },
    credentials: { shopDomain: fx.shop, accessToken: token },
    scopes: ['read_content', 'write_content', 'write_files'],
    settings: { blogId: BLOG_1, authorName: 'Acme Coffee', uploadImages: true },
    ...extra,
  };
}

function image(token, { publicUrl = null, bytes = null, mime = 'image/png', alt = '', skipped = null } = {}) {
  return {
    token,
    alt,
    caption: '',
    resolve: async () => (skipped
      ? { skipped, bytes: null, mime: '', publicUrl: null }
      : { bytes, mime, filename: `${token.replace(':', '-')}.png`, publicUrl }),
  };
}

function payload(extra = {}) {
  return {
    mode: 'draft',
    title: 'How to brew pour-over coffee at home',
    slug: 'how-to-brew-pour-over-coffee',
    html: '<p>Start with fresh beans.</p><figure><img src="sr-img:0" alt="Dripper"><figcaption>A dripper</figcaption></figure><h2>What you need</h2><p>A filter.</p>',
    excerpt: 'A step-by-step guide to a clean cup.',
    seoTitle: 'Pour-Over Coffee at Home',
    metaDescription: 'Grind size, water temperature and pour technique.',
    focusKeyword: 'pour over coffee',
    language: 'en',
    images: [image('sr-img:0', { publicUrl: 'https://app.suparank.test/api/b2-image/a/dripper.png', bytes: PNG, alt: 'Dripper' })],
    featuredImage: image('featured', { publicUrl: 'https://app.suparank.test/api/b2-image/a/hero.png', bytes: PNG, alt: 'Pour-over coffee' }),
    categories: [],
    tags: ['Coffee', { name: 'Brewing guides' }],
    authorId: null,
    mediaMap: {},
    options: {},
    ...extra,
  };
}

function ctx(extra = {}) {
  const calls = { markRemoteWrite: 0, saved: [], logs: [] };
  return {
    calls,
    connectionId: 'conn-shopify-1',
    log: (step, note) => calls.logs.push([step, note]),
    markRemoteWrite: () => { calls.markRemoteWrite += 1; },
    saveCredentials: async (c) => { calls.saved.push(c); },
    now: () => Date.now(),
    ...extra,
  };
}

function lastGraphqlInput(root) {
  const req = fake.graphqlRequests().filter((r) => (r.rootFields || []).includes(root)).pop();
  return req && req.body && req.body.variables;
}

before(async () => {
  fake = await fakeShopify.start();
  fx = fake.state.fixtures;
  process.env.PUBLISH_SHOPIFY_API_BASE = fake.apiBaseTemplate;
  signals = require('../src/services/publish/signals');
  ({ CODES } = require('../src/services/publish/errors'));
  adapter = require('../src/services/publish/providers/shopify');
  adapter.__setTestDeps({ sleep: async () => {} });
  original.capture = signals.capture;
  original.recordDrift = signals.recordDrift;
  original.recordVersionMismatch = signals.recordVersionMismatch;
  signals.capture = (provider, res, meta) => {
    seen.capture.push({ provider, status: res.status, headers: res.headers, endpoint: meta && meta.endpoint });
    return original.capture(provider, res, meta);
  };
  signals.recordDrift = (provider, info) => {
    seen.drift.push({ provider, ...info });
    return original.recordDrift(provider, info);
  };
  signals.recordVersionMismatch = (provider, info) => {
    seen.mismatch.push({ provider, ...info });
    return original.recordVersionMismatch(provider, info);
  };
});

after(async () => {
  signals.capture = original.capture;
  signals.recordDrift = original.recordDrift;
  signals.recordVersionMismatch = original.recordVersionMismatch;
  adapter.__resetTestDeps();
  delete process.env.PUBLISH_SHOPIFY_API_BASE;
  await fake.close();
});

beforeEach(() => {
  fake.reset();
  seen.capture.length = 0;
  seen.drift.length = 0;
  seen.mismatch.length = 0;
});

// ─── adapter shape ────────────────────────────────────────────────────────

describe('adapter object', () => {
  test('meta pins the GraphQL Admin API 2026-10 and links the docs', () => {
    assert.equal(adapter.id, 'shopify');
    assert.equal(adapter.name, 'Shopify');
    assert.equal(adapter.meta.apiVersion, '2026-10');
    assert.equal(adapter.meta.apiLabel, 'GraphQL Admin API');
    assert.match(adapter.meta.docsUrl, /^https:\/\/shopify\.dev\//);
    assert.match(adapter.meta.changelogUrl, /^https:\/\/shopify\.dev\/changelog/);
    assert.equal(adapter.capabilities.seo, 'native');
    assert.equal(adapter.capabilities.featuredImage, true);
  });

  test('paste methods are always offered, OAuth only with the env app', () => {
    const byId = Object.fromEntries(adapter.authMethods.map((m) => [m.id, m]));
    assert.equal(byId.client_credentials.available(), true);
    assert.equal(byId.access_token.available(), true);
    assert.equal(byId.oauth.available(), false);
    assert.deepEqual(byId.client_credentials.fields.map((f) => [f.name, f.secret]), [['shopDomain', false], ['clientId', false], ['clientSecret', true]]);
    assert.deepEqual(byId.access_token.fields.map((f) => [f.name, f.secret]), [['shopDomain', false], ['accessToken', true]]);
  });

  test('shop domains are normalized, anything else is refused', () => {
    for (const input of ['mystore', 'MyStore.myshopify.com', 'https://mystore.myshopify.com/admin', 'mystore.myshopify.com.', 'admin.shopify.com/store/mystore/content']) {
      assert.equal(adapter.normalizeShopDomain(input), 'mystore.myshopify.com', input);
    }
    for (const bad of ['', 'www.acmecoffee.com', 'https://evil.com/mystore.myshopify.com', 'my store', 'ftp://mystore.myshopify.com', 'https://user:pw@mystore.myshopify.com', 'mystore.myshopify.com:8443', '-bad.myshopify.com']) {
      assert.throws(() => adapter.normalizeShopDomain(bad), (e) => e.code === CODES.INVALID_SITE_URL, bad);
    }
  });
});

// ─── verify ───────────────────────────────────────────────────────────────

describe('verify', () => {
  test('client_credentials mints a token, reads the shop, scopes and first blog', async () => {
    const out = await adapter.verify({
      method: 'client_credentials',
      fields: { shopDomain: 'https://acme-coffee.myshopify.com/admin', clientId: fx.clientId, clientSecret: fx.clientSecret },
    }, ctx());
    mintedTokens.push(out.credentials.accessToken);
    assert.equal(out.siteUrl, 'https://www.acmecoffee.com');
    assert.equal(out.siteKey, 'acme-coffee.myshopify.com');
    assert.equal(out.name, 'Acme Coffee');
    assert.equal(out.account.shopDomain, 'acme-coffee.myshopify.com');
    assert.equal(out.settings.blogId, BLOG_1);
    assert.equal(out.settings.authorName, 'Acme Coffee');
    assert.ok(out.scopes.includes('write_content'));
    assert.equal(out.detected.apiVersion, '2026-10');
    assert.equal(out.detected.capabilities.bodyImageImport, true);
    assert.equal(out.credentials.clientId, fx.clientId);
    assert.equal(out.credentials.clientSecret, fx.clientSecret);
    assert.match(out.credentials.accessToken, /^shpat_/);
    assert.ok(out.tokenExpiresAt instanceof Date);
    const ttl = out.tokenExpiresAt.getTime() - Date.now();
    assert.ok(ttl > 23 * 3600 * 1000 && ttl <= 86400 * 1000, `ttl ${ttl}`);
    assert.equal(out.keyHint, fx.clientSecret.slice(-4));

    const tokenReq = fake.requests.find((r) => r.path === '/admin/oauth/access_token');
    assert.equal(tokenReq.body.grant_type, 'client_credentials');
    assert.equal(tokenReq.shop, 'acme-coffee.myshopify.com');
    const gqlReqs = fake.graphqlRequests();
    assert.ok(gqlReqs.length >= 2);
    for (const r of gqlReqs) {
      assert.equal(r.path, '/admin/api/2026-10/graphql.json');
      assert.equal(r.headers['x-shopify-access-token'], out.credentials.accessToken);
    }
  });

  test('access_token reads the same fields without a token call', async () => {
    const out = await adapter.verify({ method: 'access_token', fields: { shopDomain: 'acme-coffee', accessToken: fx.fullToken } }, ctx());
    assert.equal(out.siteKey, 'acme-coffee.myshopify.com');
    assert.equal(out.tokenExpiresAt, null);
    assert.deepEqual(out.credentials, { shopDomain: 'acme-coffee.myshopify.com', accessToken: fx.fullToken });
    assert.equal(fake.requests.filter((r) => r.path === '/admin/oauth/access_token').length, 0);
  });

  test('bad credentials: wrong secret, unknown app, bad token', async () => {
    const wrong = await expectCode(adapter.verify({ method: 'client_credentials', fields: { shopDomain: fx.shop, clientId: fx.clientId, clientSecret: 'secret-wrong-value-123' } }, ctx()), CODES.AUTH_FAILED);
    assert.match(wrong.message, /Client ID or the Client secret/);
    await expectCode(adapter.verify({ method: 'client_credentials', fields: { shopDomain: fx.shop, clientId: 'cc-unknown-app', clientSecret: fx.clientSecret } }, ctx()), CODES.AUTH_FAILED);
    await expectCode(adapter.verify({ method: 'access_token', fields: { shopDomain: fx.shop, accessToken: 'shpat_' + '0'.repeat(32) } }, ctx()), CODES.AUTH_FAILED);
  });

  test('app not installed and other organization get their own messages', async () => {
    const notInstalled = await expectCode(adapter.verify({ method: 'client_credentials', fields: { shopDomain: fx.shop, clientId: fx.notInstalledClientId, clientSecret: fx.clientSecret } }, ctx()), CODES.AUTH_FAILED);
    assert.match(notInstalled.message, /not installed/);
    const otherOrg = await expectCode(adapter.verify({ method: 'client_credentials', fields: { shopDomain: fx.shop, clientId: fx.otherOrgClientId, clientSecret: fx.clientSecret } }, ctx()), CODES.FORBIDDEN);
    assert.match(otherOrg.message, /same organization/);
  });

  test('missing permission: a read-only app is refused naming write_content', async () => {
    const err = await expectCode(adapter.verify({ method: 'access_token', fields: { shopDomain: fx.shop, accessToken: fx.readOnlyToken } }, ctx()), CODES.FORBIDDEN);
    assert.match(err.message, /write_content/);
  });

  test('a store without a blog gets a clear message', async () => {
    const err = await expectCode(adapter.verify({ method: 'access_token', fields: { shopDomain: 'empty-shop', accessToken: fx.emptyShopToken } }, ctx()), CODES.VALIDATION);
    assert.match(err.message, /no blog/);
  });

  test('format checks and an unknown store', async () => {
    await expectCode(adapter.verify({ method: 'magic', fields: {} }, ctx()), CODES.INVALID_CREDENTIALS_FORMAT);
    await expectCode(adapter.verify({ method: 'client_credentials', fields: { shopDomain: fx.shop, clientId: 'x', clientSecret: fx.clientSecret } }, ctx()), CODES.INVALID_CREDENTIALS_FORMAT);
    await expectCode(adapter.verify({ method: 'access_token', fields: { shopDomain: fx.shop, accessToken: 'short' } }, ctx()), CODES.INVALID_CREDENTIALS_FORMAT);
    await expectCode(adapter.verify({ method: 'access_token', fields: { shopDomain: 'www.acmecoffee.com', accessToken: fx.fullToken } }, ctx()), CODES.INVALID_SITE_URL);
    await expectCode(adapter.verify({ method: 'access_token', fields: { shopDomain: 'nope-shop', accessToken: fx.fullToken } }, ctx()), CODES.INVALID_SITE_URL);
    await expectCode(adapter.verify({ method: 'client_credentials', fields: { shopDomain: 'nope-shop', clientId: fx.clientId, clientSecret: fx.clientSecret } }, ctx()), CODES.INVALID_SITE_URL);
  });
});

// ─── health, destinations, versions ───────────────────────────────────────

describe('health and destinations', () => {
  test('healthCheck ok, then auth refused and missing scope', async () => {
    const ok = await adapter.healthCheck(conn(fx.fullToken), ctx());
    assert.equal(ok.ok, true);
    assert.equal(ok.detected.apiVersion, '2026-10');
    assert.equal(ok.account.shopDomain, fx.shop);
    fake.setMode('invalid_auth');
    const bad = await adapter.healthCheck(conn(fx.fullToken), ctx());
    assert.deepEqual([bad.ok, bad.code], [false, CODES.AUTH_FAILED]);
    fake.reset();
    const noScope = await adapter.healthCheck(conn(fx.readOnlyToken), ctx());
    assert.deepEqual([noScope.ok, noScope.code], [false, CODES.FORBIDDEN]);
    assert.match(noScope.message, /write_content/);
  });

  test('listDestinations returns blogs, tags and authors as ids + names', async () => {
    const d = await adapter.listDestinations(conn(fx.fullToken), ctx());
    assert.deepEqual(d.blogs, [{ id: BLOG_1, name: 'Brewing guides' }, { id: BLOG_2, name: 'Coffee news' }]);
    assert.ok(d.tags.some((t) => t.id === 'Coffee' && t.name === 'Coffee'));
    assert.ok(d.authors.some((a) => a.id === 'Maya Lindqvist'));
  });

  test('listDestinations keeps blogs when tags and authors fail', async () => {
    fake.setMode('schema_error', { op: 'articleTags' });
    const d = await adapter.listDestinations(conn(fx.fullToken), ctx());
    assert.equal(d.blogs.length, 2);
    assert.deepEqual([d.tags, d.authors], [[], []]);
  });

  test('listApiVersions reads publicApiVersions for the monitor', async () => {
    const list = await adapter.listApiVersions(conn(fx.fullToken), ctx());
    assert.deepEqual(list.find((v) => v.handle === '2026-10'), { handle: '2026-10', displayName: '2026-10 (Latest)', supported: true });
    assert.equal(list.find((v) => v.handle === '2027-01').supported, false);
  });
});

// ─── publishing ───────────────────────────────────────────────────────────

describe('upsertPost, goLive, getStatus, findExisting', () => {
  let draftId;

  test('create draft: hidden article with author, summary, tags, handle, SEO and images', async () => {
    const c = ctx();
    const out = await adapter.upsertPost(conn(fx.fullToken), payload(), c);
    draftId = out.remoteId;
    assert.match(out.remoteId, /^gid:\/\/shopify\/Article\/\d+$/);
    assert.equal(out.remoteStatus, 'draft');
    assert.equal(out.url, null);
    assert.equal(out.slug, 'how-to-brew-pour-over-coffee');
    assert.equal(out.editUrl, `https://acme-coffee.myshopify.com/admin/articles/${out.remoteId.split('/').pop()}`);
    assert.equal(c.calls.markRemoteWrite, 1);

    const a = fake.article(out.remoteId);
    assert.equal(a.isPublished, false);
    assert.equal(a.blogId, BLOG_1);
    assert.equal(a.author.name, 'Acme Coffee');
    assert.equal(a.summary, '<p>A step-by-step guide to a clean cup.</p>');
    assert.deepEqual(a.tags, ['Coffee', 'Brewing guides']);
    assert.equal(a.metafields.get('global.title_tag').value, 'Pour-Over Coffee at Home');
    assert.equal(a.metafields.get('global.title_tag').type, 'single_line_text_field');
    assert.equal(a.metafields.get('global.description_tag').value, 'Grind size, water temperature and pour technique.');
    // Featured image by URL: Shopify downloaded it to its CDN.
    assert.match(a.image.url, /^https:\/\/cdn\.shopify\.com\/.+hero\.png/);
    assert.equal(a.image.altText, 'Pour-over coffee');
    // Body image imported into Shopify Files (write_files), token replaced.
    assert.doesNotMatch(a.body, /sr-img:/);
    assert.match(a.body, /<img[^>]+src="https:\/\/cdn\.shopify\.com\/s\/files\/1\/0000\/0001\/files\/[^"]+"/);
    assert.match(a.body, /<figcaption>A dripper<\/figcaption>/);
    const files = Object.entries(out.mediaMap).filter(([k]) => !k.startsWith('featured:'));
    assert.equal(files.length, 1);
    assert.match(files[0][1].remoteId, /^gid:\/\/shopify\/MediaImage\//);
    assert.ok(Object.keys(out.mediaMap).some((k) => k.startsWith('featured:')));
    assert.deepEqual(out.warnings, []);
    const input = lastGraphqlInput('articleCreate').article;
    assert.equal(input.isPublished, false);
    assert.equal(input.handle, 'how-to-brew-pour-over-coffee');
  });

  test('publish live returns the exact public URL', async () => {
    const out = await adapter.upsertPost(conn(fx.fullToken), payload({ mode: 'publish', slug: 'cold-brew-basics', title: 'Cold brew basics', images: [], html: '<p>Cold.</p>' }), ctx());
    assert.equal(out.remoteStatus, 'published');
    assert.equal(out.url, 'https://www.acmecoffee.com/blogs/brewing-guides/cold-brew-basics');
    assert.equal(fake.article(out.remoteId).isPublished, true);
  });

  test('a blog picked in the options wins over the connection default', async () => {
    const out = await adapter.upsertPost(conn(fx.fullToken), payload({ mode: 'publish', slug: 'roaster-news', images: [], html: '<p>x</p>', options: { blogId: BLOG_2 } }), ctx());
    assert.equal(out.url, 'https://www.acmecoffee.com/blogs/coffee-news/roaster-news');
  });

  test('update keeps the post, redirects a changed handle and reuses media', async () => {
    const first = await adapter.upsertPost(conn(fx.fullToken), payload({ slug: 'update-me' }), ctx());
    fake.reset();
    const out = await adapter.upsertPost(conn(fx.fullToken), payload({
      remoteId: first.remoteId, slug: 'updated-handle', title: 'Updated title', mediaMap: first.mediaMap,
    }), ctx());
    assert.equal(out.remoteId, first.remoteId);
    assert.equal(out.slug, 'updated-handle');
    const a = fake.article(first.remoteId);
    assert.equal(a.title, 'Updated title');
    assert.ok(fake.state.shops.get(fx.shop).redirects.some((r) => r.from === 'update-me' && r.to === 'updated-handle'));
    const input = lastGraphqlInput('articleUpdate');
    assert.equal(input.id, first.remoteId);
    assert.equal(input.article.redirectNewHandle, true);
    assert.equal('author' in input.article, false, 'author is not re-sent on update');
    assert.equal('image' in input.article, false, 'an unchanged featured image is not re-sent');
    assert.equal('blogId' in input.article, false);
    assert.equal(fake.graphqlRequests().filter((r) => (r.rootFields || []).includes('fileCreate')).length, 0, 'body media reused');
    assert.match(a.body, /cdn\.shopify\.com\/s\/files\/1\/0000\/0001\/files\//);
  });

  test('goLive makes the draft visible with its URL', async () => {
    const c = ctx();
    const out = await adapter.goLive(conn(fx.fullToken), draftId, c);
    assert.equal(out.remoteStatus, 'published');
    assert.equal(out.url, 'https://www.acmecoffee.com/blogs/brewing-guides/how-to-brew-pour-over-coffee');
    assert.equal(c.calls.markRemoteWrite, 1);
  });

  test('getStatus: existing, deleted and malformed ids', async () => {
    const st = await adapter.getStatus(conn(fx.fullToken), draftId, ctx());
    assert.deepEqual([st.exists, st.remoteStatus, st.url], [true, 'published', 'https://www.acmecoffee.com/blogs/brewing-guides/how-to-brew-pour-over-coffee']);
    const gone = await adapter.getStatus(conn(fx.fullToken), 'gid://shopify/Article/1', ctx());
    assert.deepEqual(gone, { exists: false, remoteStatus: 'unknown', url: null, editUrl: null });
    const junk = await adapter.getStatus(conn(fx.fullToken), 'not-an-id', ctx());
    assert.equal(junk.exists, false);
  });

  test('findExisting by remoteId, then by slug in the blog, else null', async () => {
    const createdAfter = new Date(Date.now() - 10 * 60 * 1000);
    const byId = await adapter.findExisting(conn(fx.fullToken), { remoteId: draftId }, ctx());
    assert.equal(byId.remoteId, draftId);
    assert.equal('createdAfterChecked' in byId, false, 'found by our saved id: nothing to check');
    const bySlug = await adapter.findExisting(conn(fx.fullToken), { slug: 'how-to-brew-pour-over-coffee', createdAfter }, ctx());
    assert.equal(bySlug.remoteId, draftId);
    assert.equal(bySlug.remoteStatus, 'published', 'made live by the goLive test above');
    assert.equal(bySlug.createdAfterChecked, true, 'a live handle match newer than the first attempt is ours');
    const q = lastGraphqlInput('articles');
    assert.equal(q.query, 'handle:how-to-brew-pour-over-coffee AND blog_id:1008414248');
    assert.equal(await adapter.findExisting(conn(fx.fullToken), { slug: 'never-sent', createdAfter }, ctx()), null);
    const otherBlog = await adapter.findExisting(conn(fx.fullToken), { slug: 'how-to-brew-pour-over-coffee', blogId: BLOG_2, createdAfter }, ctx());
    assert.equal(otherBlog, null);
  });

  test('a taken handle is a validation error with a plain message', async () => {
    const err = await expectCode(adapter.upsertPost(conn(fx.fullToken), payload(), ctx()), CODES.VALIDATION);
    assert.match(err.message, /already uses this URL handle/);
    assert.equal(err.detail.userErrorCode, 'TAKEN');
  });

  test('a deleted post on update is NOT_FOUND', async () => {
    await expectCode(adapter.upsertPost(conn(fx.fullToken), payload({ remoteId: 'gid://shopify/Article/1', images: [] }), ctx()), CODES.NOT_FOUND);
  });

  test('no blog configured is refused before any write', async () => {
    const c = ctx();
    await expectCode(adapter.upsertPost(conn(fx.fullToken, { settings: {} }), payload({ slug: 'no-blog' }), c), CODES.VALIDATION);
    assert.equal(c.calls.markRemoteWrite, 0);
  });
});

// ─── images (D12) ─────────────────────────────────────────────────────────

describe('images', () => {
  test('without write_files body images link to SupaRank with a warning', async () => {
    const out = await adapter.upsertPost(conn(fx.contentOnlyToken, { scopes: ['write_content'] }), payload({ slug: 'linked-images' }), ctx());
    const a = fake.article(out.remoteId);
    assert.match(a.body, /src="https:\/\/app\.suparank\.test\/api\/b2-image\/a\/dripper\.png"/);
    assert.match(a.image.url, /cdn\.shopify\.com/);
    assert.ok(out.warnings.some((w) => /write_files/.test(w)));
    assert.equal(fake.graphqlRequests().filter((r) => (r.rootFields || []).includes('fileCreate')).length, 0);
  });

  test('bytes without a public URL go through a staged upload', async () => {
    const out = await adapter.upsertPost(conn(fx.fullToken), payload({
      slug: 'staged-image',
      images: [image('sr-img:0', { bytes: PNG, alt: 'Dripper' })],
      featuredImage: null,
    }), ctx());
    const staged = [...fake.state.staged.values()].filter((s) => s.bytes);
    assert.ok(staged.some((s) => s.bytes.equals(PNG) && s.contentType === 'image/png'));
    const put = fake.requests.find((r) => r.method === 'PUT');
    assert.equal(put.headers['x-goog-acl'], 'private');
    const fileInput = lastGraphqlInput('fileCreate').files[0];
    assert.match(fileInput.originalSource, /^https:\/\/shopify-staged-uploads\.storage\.googleapis\.com\/tmp\//);
    assert.match(fake.article(out.remoteId).body, /cdn\.shopify\.com\/s\/files\/1\/0000\/0001\/files\//);
    assert.equal(fake.article(out.remoteId).image, null);
  });

  test('a skipped image is left out with a warning', async () => {
    const out = await adapter.upsertPost(conn(fx.fullToken), payload({
      slug: 'skipped-image',
      images: [image('sr-img:0', { skipped: 'The image could not be downloaded.' })],
      featuredImage: null,
    }), ctx());
    const a = fake.article(out.remoteId);
    assert.doesNotMatch(a.body, /sr-img:|<img/);
    assert.ok(out.warnings.some((w) => /Image 1 was left out/.test(w)));
  });

  test('a featured image Shopify cannot download is dropped, the post still goes out', async () => {
    const out = await adapter.upsertPost(conn(fx.fullToken), payload({
      slug: 'bad-hero',
      images: [],
      html: '<p>x</p>',
      featuredImage: image('featured', { publicUrl: 'https://app.suparank.test/api/b2-image/fail/hero.png', alt: 'Hero' }),
    }), ctx());
    assert.equal(fake.article(out.remoteId).image, null);
    assert.ok(out.warnings.some((w) => /featured image/.test(w)));
    assert.equal(Object.keys(out.mediaMap).some((k) => k.startsWith('featured:')), false);
  });

  test('a body image import that fails falls back to the public URL', async () => {
    const out = await adapter.upsertPost(conn(fx.fullToken), payload({
      slug: 'failed-import',
      images: [image('sr-img:0', { publicUrl: 'https://app.suparank.test/api/b2-image/fail/body.png', bytes: PNG, alt: 'Body' })],
      featuredImage: null,
    }), ctx());
    assert.match(fake.article(out.remoteId).body, /src="https:\/\/app\.suparank\.test\/api\/b2-image\/fail\/body\.png"/);
    assert.ok(out.warnings.some((w) => /link to SupaRank|links to SupaRank/.test(w)));
  });
});

// ─── error classification ─────────────────────────────────────────────────

describe('error classification', () => {
  let liveId;
  before(async () => {
    fake.reset();
    const out = await adapter.upsertPost(conn(fx.fullToken), payload({ slug: 'errors-fixture', images: [], featuredImage: null }), ctx());
    liveId = out.remoteId;
  });

  const status = () => adapter.getStatus(conn(fx.fullToken), liveId, ctx());

  test('401 -> AUTH_FAILED', async () => {
    fake.setMode('invalid_auth');
    await expectCode(status(), CODES.AUTH_FAILED);
  });

  test('403 app blocked -> FORBIDDEN, IP allowlist -> FORBIDDEN, non-expiring token -> AUTH_FAILED', async () => {
    fake.setMode('forbidden');
    const blocked = await expectCode(status(), CODES.FORBIDDEN);
    assert.match(blocked.message, /blocks all Admin API requests/);
    fake.setMode('ip_allowlist');
    const ip = await expectCode(status(), CODES.FORBIDDEN);
    assert.match(ip.message, /IP allowlist/);
    fake.setMode('non_expiring');
    await expectCode(status(), CODES.AUTH_FAILED);
  });

  test('ACCESS_DENIED (HTTP 200) -> FORBIDDEN naming the scope', async () => {
    fake.setMode('access_denied', { op: 'articleCreate' });
    const err = await expectCode(adapter.upsertPost(conn(fx.fullToken), payload({ slug: 'denied', images: [], featuredImage: null }), ctx()), CODES.FORBIDDEN);
    assert.match(err.message, /write_content/);
  });

  test('404 -> NOT_FOUND (store)', async () => {
    fake.setMode('not_found');
    const err = await expectCode(status(), CODES.NOT_FOUND);
    assert.match(err.message, /Shopify store/);
  });

  test('400 -> VALIDATION', async () => {
    fake.setMode('bad_request');
    await expectCode(status(), CODES.VALIDATION);
  });

  test('429 -> RATE_LIMITED with Retry-After', async () => {
    fake.setMode('rate_limited');
    const err = await expectCode(status(), CODES.RATE_LIMITED);
    assert.equal(err.retryAfter, 7);
    assert.equal(err.retryable, true);
  });

  test('THROTTLED -> RATE_LIMITED with the wait from throttleStatus', async () => {
    fake.setMode('throttled');
    const err = await expectCode(status(), CODES.RATE_LIMITED);
    assert.equal(err.retryAfter, 4); // (352 - 0) / 100 rounded up
  });

  test('5xx and INTERNAL_SERVER_ERROR -> UPSTREAM (retryable)', async () => {
    fake.setMode('server_error');
    const e1 = await expectCode(status(), CODES.UPSTREAM);
    assert.equal(e1.retryable, true);
    fake.setMode('internal_error');
    await expectCode(status(), CODES.UPSTREAM);
  });

  test('HTML WAF page -> BLOCKED', async () => {
    fake.setMode('html_waf');
    await expectCode(status(), CODES.BLOCKED);
  });

  test('402 -> PLAN_REQUIRED, 423 -> FORBIDDEN', async () => {
    fake.setMode('plan_frozen');
    await expectCode(status(), CODES.PLAN_REQUIRED);
    fake.setMode('locked');
    const locked = await expectCode(status(), CODES.FORBIDDEN);
    assert.match(locked.message, /locked or unavailable/);
  });

  test('a schema error -> UNEXPECTED_RESPONSE and a drift signal', async () => {
    fake.setMode('schema_error');
    await expectCode(status(), CODES.UNEXPECTED_RESPONSE);
    assert.ok(seen.drift.some((d) => d.provider === 'shopify' && d.missing.includes('Article.isPublished')));
  });

  test('contract_changed -> UNEXPECTED_RESPONSE and recordDrift with the missing fields', async () => {
    fake.setMode('contract_changed');
    await expectCode(adapter.verify({ method: 'access_token', fields: { shopDomain: fx.shop, accessToken: fx.fullToken } }, ctx()), CODES.UNEXPECTED_RESPONSE);
    assert.ok(seen.drift.some((d) => d.missing.includes('shop.primaryDomain.url')));
    seen.drift.length = 0;
    fake.setMode('contract_changed', { op: 'article' });
    await expectCode(adapter.upsertPost(conn(fx.fullToken), payload({ slug: 'drifted', images: [], featuredImage: null }), ctx()), CODES.UNEXPECTED_RESPONSE);
    assert.ok(seen.drift.length >= 1);
  });
});

// ─── signals ──────────────────────────────────────────────────────────────

describe('signals', () => {
  test('deprecation headers reach signals.capture', async () => {
    fake.setMode('deprecation');
    await adapter.healthCheck(conn(fx.fullToken), ctx());
    const hit = seen.capture.find((c) => c.provider === 'shopify' && c.headers.get('x-shopify-api-deprecated-reason'));
    assert.ok(hit, 'capture saw the response');
    assert.equal(hit.headers.get('x-shopify-api-deprecated-reason'), 'Article.metafieldDefinitions');
    assert.ok(hit.headers.get('sunset'));
    assert.ok(hit.headers.get('deprecation'));
    assert.match(hit.endpoint, /^POST \/admin\/api\/2026-10\/graphql\.json /);
  });

  test('a served version other than 2026-10 calls recordVersionMismatch', async () => {
    fake.setMode('version_mismatch');
    const res = await adapter.healthCheck(conn(fx.fullToken), ctx());
    assert.equal(res.ok, true);
    assert.equal(res.detected.apiVersion, '2027-01');
    assert.ok(seen.mismatch.some((m) => m.provider === 'shopify' && m.expected === '2026-10' && m.got === '2027-01'));
  });

  test('the pinned version does not raise a mismatch', async () => {
    await adapter.healthCheck(conn(fx.fullToken), ctx());
    assert.equal(seen.mismatch.length, 0);
  });
});

// ─── credentials refresh ──────────────────────────────────────────────────

describe('credentials', () => {
  test('refreshCredentials mints a new client credentials token', async () => {
    const c = conn(null, { credentials: { shopDomain: fx.shop, clientId: fx.clientId, clientSecret: fx.clientSecret, accessToken: 'shpat_old' } });
    const out = await adapter.refreshCredentials(c, ctx());
    mintedTokens.push(out.credentials.accessToken);
    assert.match(out.credentials.accessToken, /^shpat_/);
    assert.notEqual(out.credentials.accessToken, 'shpat_old');
    assert.equal(out.credentials.clientSecret, fx.clientSecret);
    assert.ok(out.tokenExpiresAt instanceof Date && out.tokenExpiresAt > new Date());
  });

  test('refreshCredentials on a plain access token is AUTH_FAILED', async () => {
    await expectCode(adapter.refreshCredentials(conn(fx.fullToken), ctx()), CODES.AUTH_FAILED);
  });

  test('a stale client credentials token is minted again before the call and saved', async () => {
    const stale = fake.issueToken(fx.shop, ['write_content'], { expiresIn: 10 });
    fake.expireToken(stale);
    const c = conn(null, {
      credentials: { shopDomain: fx.shop, clientId: fx.clientId, clientSecret: fx.clientSecret, accessToken: stale, tokenExpiresAt: new Date(Date.now() - 1000).toISOString() },
    });
    const cx = ctx();
    const d = await adapter.listDestinations(c, cx);
    assert.equal(d.blogs.length, 2);
    assert.equal(cx.calls.saved.length, 1);
    assert.notEqual(cx.calls.saved[0].accessToken, stale);
    mintedTokens.push(cx.calls.saved[0].accessToken);
  });

  test('sealed credentials strings are opened', async () => {
    const credentials = require('../src/services/publish/credentials');
    const sealed = credentials.seal({ shopDomain: fx.shop, accessToken: fx.fullToken });
    const res = await adapter.healthCheck(conn(null, { credentials: sealed }), ctx());
    assert.equal(res.ok, true);
  });
});

// ─── OAuth (public app) ───────────────────────────────────────────────────

describe('oauth', () => {
  before(() => {
    process.env.SHOPIFY_CLIENT_ID = fx.oauthClientId;
    process.env.SHOPIFY_CLIENT_SECRET = fx.oauthClientSecret;
  });
  after(() => {
    delete process.env.SHOPIFY_CLIENT_ID;
    delete process.env.SHOPIFY_CLIENT_SECRET;
  });

  async function authorize() {
    const url = adapter.oauth.authUrl({ state: 'st-123', redirectUri: fx.oauthRedirectUri, shop: 'acme-coffee' });
    const u = new URL(url);
    assert.equal(u.pathname.endsWith('/admin/oauth/authorize'), true);
    assert.equal(u.searchParams.get('scope'), 'write_content,write_files');
    const res = await fetch(url, { redirect: 'manual' });
    assert.equal(res.status, 302);
    return Object.fromEntries(new URL(res.headers.get('location')).searchParams);
  }

  test('available with the env app; exchange verifies the HMAC and reads the store', async () => {
    assert.equal(adapter.oauth.available(), true);
    const q = await authorize();
    const out = await adapter.oauth.exchange({ code: q.code, shop: q.shop, query: q, redirectUri: fx.oauthRedirectUri }, ctx());
    mintedTokens.push(out.credentials.accessToken, out.credentials.refreshToken);
    assert.equal(out.siteKey, 'acme-coffee.myshopify.com');
    assert.equal(out.authMethod, 'oauth');
    assert.match(out.credentials.refreshToken, /^shprt_/);
    assert.ok(out.tokenExpiresAt instanceof Date);
    const tokenReq = fake.requests.filter((r) => r.path === '/admin/oauth/access_token').pop();
    assert.equal(tokenReq.body.expiring, '1');

    // Refresh rotates the pair; the used refresh token is then dead.
    const c = conn(null, { credentials: out.credentials });
    const next = await adapter.refreshCredentials(c, ctx());
    mintedTokens.push(next.credentials.accessToken, next.credentials.refreshToken);
    assert.notEqual(next.credentials.refreshToken, out.credentials.refreshToken);
    await expectCode(adapter.refreshCredentials(c, ctx()), CODES.AUTH_FAILED);
  });

  test('a tampered HMAC, shop or old timestamp is refused', async () => {
    const q = await authorize();
    await expectCode(adapter.oauth.exchange({ code: q.code, shop: q.shop, query: { ...q, hmac: '0'.repeat(64) } }, ctx()), CODES.BAD_STATE);
    await expectCode(adapter.oauth.exchange({ code: q.code, shop: 'evil.myshopify.com', query: q }, ctx()), CODES.BAD_STATE);
    const old = { ...q, timestamp: String(Math.floor(Date.now() / 1000) - 3 * 86400) };
    old.hmac = fake.signQuery(old, fx.oauthClientSecret);
    await expectCode(adapter.oauth.exchange({ code: q.code, shop: q.shop, query: old }, ctx()), CODES.BAD_STATE);
    assert.equal(adapter.verifyCallbackHmac(q, fx.oauthClientSecret), true);
  });
});

// ─── retry safety (D14) ───────────────────────────────────────────────────

describe('retry safety', () => {
  const bare = { images: [], featuredImage: null };

  test('findExisting never adopts an older article that shares the handle', async () => {
    // The merchant's own live article from last month.
    const theirs = await adapter.upsertPost(conn(fx.fullToken), payload({ ...bare, mode: 'publish', slug: 'about-our-roastery', html: '<p>Their story.</p>' }), ctx());
    const theirArticle = fake.article(theirs.remoteId);
    theirArticle.createdAt = '2026-11-01T10:00:00Z';
    const theirBody = theirArticle.body;
    const createdAfter = new Date(Date.now() - 60 * 1000);

    assert.equal(await adapter.findExisting(conn(fx.fullToken), { slug: 'about-our-roastery', createdAfter }, ctx()), null);
    assert.equal(await adapter.findExisting(conn(fx.fullToken), { slug: 'about-our-roastery' }, ctx()), null, 'no createdAfter: no handle match');
    assert.match(fake.graphqlRequests().pop().body.query, /\bcreatedAt\b/, 'the lookup reads createdAt');

    // Our own fresh article with that handle (in the other blog) is found.
    const ours = await adapter.upsertPost(conn(fx.fullToken), payload({ ...bare, slug: 'about-our-roastery', options: { blogId: BLOG_2 } }), ctx());
    const found = await adapter.findExisting(conn(fx.fullToken), { slug: 'about-our-roastery', blogId: BLOG_2, createdAfter }, ctx());
    assert.equal(found.remoteId, ours.remoteId);
    assert.equal(found.createdAfterChecked, true);
    assert.equal(theirArticle.body, theirBody, 'the merchant\'s article was never written');
  });

  test('a handle match created after createdBefore (when the send last wrote) is found but not vouched for', async () => {
    const createdAfter = new Date(Date.now() - 60 * 60 * 1000);
    const createdBefore = new Date(Date.now() - 30 * 60 * 1000);
    // The merchant published their own copy after the interrupted send stopped writing.
    const theirs = await adapter.upsertPost(conn(fx.fullToken), payload({ ...bare, mode: 'publish', slug: 'after-the-window' }), ctx());
    const found = await adapter.findExisting(conn(fx.fullToken), { slug: 'after-the-window', createdAfter, createdBefore }, ctx());
    assert.deepEqual([found.remoteId, found.remoteStatus, 'createdAfterChecked' in found], [theirs.remoteId, 'published', false]);
    // Made inside the window: ours, vouched for.
    fake.article(theirs.remoteId).createdAt = new Date(Date.now() - 45 * 60 * 1000).toISOString();
    const ours = await adapter.findExisting(conn(fx.fullToken), { slug: 'after-the-window', createdAfter, createdBefore }, ctx());
    assert.equal(ours.createdAfterChecked, true);
  });

  test('a create that fails after the body image import carries the media map, and no article id', async () => {
    fake.setMode('server_error', { times: 1, op: 'articleCreate' });
    const p = payload({ slug: 'create-fails', featuredImage: null });
    const err = await expectCode(adapter.upsertPost(conn(fx.fullToken), p, ctx()), CODES.UPSTREAM);
    const files = Object.values(err.detail.mediaMap);
    assert.equal(files.length, 1);
    assert.match(files[0].remoteId, /^gid:\/\/shopify\/MediaImage\//);
    assert.equal(err.detail.remoteId, undefined);

    // The retry reuses the imported file.
    const out = await adapter.upsertPost(conn(fx.fullToken), { ...p, mediaMap: err.detail.mediaMap }, ctx());
    assert.equal(fake.graphqlRequests().filter((r) => (r.rootFields || []).includes('fileCreate')).length, 1, 'imported once');
    assert.ok(fake.article(out.remoteId).body.includes(files[0].url));
  });

  test('a failed update carries the article id and the media map', async () => {
    const first = await adapter.upsertPost(conn(fx.fullToken), payload({ ...bare, slug: 'update-fails' }), ctx());
    fake.setMode('server_error', { times: 1, op: 'articleUpdate' });
    const err = await expectCode(adapter.upsertPost(conn(fx.fullToken), payload({ remoteId: first.remoteId, slug: '', featuredImage: null }), ctx()), CODES.UPSTREAM);
    assert.equal(err.detail.remoteId, first.remoteId);
    assert.equal(err.detail.editUrl, first.editUrl);
    assert.equal(Object.keys(err.detail.mediaMap).length, 1, 'the body image imported for this update');
  });

  test('an update sends no handle, tags or author the person did not change; a new article gets them', async () => {
    const created = await adapter.upsertPost(conn(fx.fullToken), payload({ ...bare, slug: 'keep-my-edits' }), ctx());
    const createInput = lastGraphqlInput('articleCreate').article;
    assert.equal(createInput.handle, 'keep-my-edits');
    assert.deepEqual(createInput.tags, ['Coffee', 'Brewing guides']);
    assert.deepEqual(createInput.author, { name: 'Acme Coffee' });
    // The merchant edits the article in Shopify.
    const a = fake.article(created.remoteId);
    a.tags = ['Picked in Shopify'];
    a.author = { name: 'Head Roaster' };

    for (const terms of [{ tags: null, authorId: null }, { tags: [], authorId: '' }]) {
      await adapter.upsertPost(conn(fx.fullToken), payload({ ...bare, ...terms, remoteId: created.remoteId, slug: '', mode: 'keep' }), ctx());
      const input = lastGraphqlInput('articleUpdate').article;
      for (const k of ['handle', 'redirectNewHandle', 'tags', 'author', 'blogId', 'isPublished']) assert.equal(k in input, false, `${k} is not sent`);
    }
    assert.deepEqual([a.handle, a.tags, a.author.name], ['keep-my-edits', ['Picked in Shopify'], 'Head Roaster']);
  });

  test('a slug in another script gets a stable handle of its own, so a retry finds the article', async () => {
    const { handleFor } = adapter;
    assert.equal(handleFor('how-to-brew-pour-over-coffee'), 'how-to-brew-pour-over-coffee');
    assert.equal(handleFor('café-crème'), 'cafe-creme');
    const thai = handleFor('seo-ไทย-2026');
    const japanese = handleFor('seo-日本語-2026');
    assert.match(thai, /^seo-2026-[0-9a-f]{8}$/);
    assert.match(japanese, /^seo-2026-[0-9a-f]{8}$/);
    assert.notEqual(thai, japanese, 'slugs that differ only in another script stay apart');
    assert.match(handleFor('กาแฟดริปที่บ้าน'), /^post-[0-9a-f]{8}$/);
    assert.equal(handleFor('กาแฟดริปที่บ้าน'), handleFor(' กาแฟดริปที่บ้าน '), 'the same on every try');

    const createdAfter = new Date(Date.now() - 60 * 1000);
    const out = await adapter.upsertPost(conn(fx.fullToken), payload({ ...bare, title: 'กาแฟดริปที่บ้าน', slug: 'กาแฟดริปที่บ้าน' }), ctx());
    assert.equal(lastGraphqlInput('articleCreate').article.handle, handleFor('กาแฟดริปที่บ้าน'), 'a handle is always sent');
    assert.equal(out.slug, handleFor('กาแฟดริปที่บ้าน'));
    const found = await adapter.findExisting(conn(fx.fullToken), { slug: 'กาแฟดริปที่บ้าน', createdAfter }, ctx());
    assert.equal(found.remoteId, out.remoteId);

    const a = await adapter.upsertPost(conn(fx.fullToken), payload({ ...bare, slug: 'seo-ไทย-2026' }), ctx());
    const b = await adapter.upsertPost(conn(fx.fullToken), payload({ ...bare, slug: 'seo-日本語-2026' }), ctx());
    assert.notEqual(a.slug, b.slug, 'no TAKEN for the second one');
  });

  test('a failed read-back after the create carries the article id, so the next try updates it', async () => {
    fake.setMode('throttled', { times: 1, op: 'article' });
    const err = await expectCode(adapter.upsertPost(conn(fx.fullToken), payload({ ...bare, slug: 'read-back-fails' }), ctx()), CODES.RATE_LIMITED);
    assert.match(err.detail.remoteId, /^gid:\/\/shopify\/Article\/\d+$/);
    assert.ok(fake.article(err.detail.remoteId), 'the article exists in Shopify');
    assert.equal(err.detail.editUrl, `https://${fx.shop}/admin/articles/${err.detail.remoteId.split('/').pop()}`);
    assert.deepEqual(err.detail.mediaMap, {});
  });
});

// ─── secrets ──────────────────────────────────────────────────────────────

describe('secrets', () => {
  test('no secret appears in any error the adapter threw', () => {
    assert.ok(thrown.length >= 20, `checked ${thrown.length} errors`);
    const secrets = [fx.clientSecret, fx.fullToken, fx.contentOnlyToken, fx.readOnlyToken, fx.emptyShopToken, fx.oauthClientSecret, ...mintedTokens]
      .filter(Boolean);
    for (const err of thrown) {
      const text = `${err.message} ${JSON.stringify(err.detail || {})}`;
      for (const s of secrets) assert.equal(text.includes(s), false, `${err.code} leaked a secret`);
      assert.doesNotMatch(err.message, /—/, 'no em dash in copy');
    }
  });
});
