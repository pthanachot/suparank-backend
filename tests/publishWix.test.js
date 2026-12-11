/**
 * Wix adapter (pub/SPEC.md section 4, D6-D13, D18-D21) against the fake Wix
 * API in tests/helpers/publishFakes/wix.js (research provider-wix.md s. 11).
 * No network, no Mongo: signals are spied on.
 *
 *   node --test tests/publishWix.test.js
 */
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.NODE_ENV = 'test';

const { start, SCOPES } = require('./helpers/publishFakes/wix');
const signals = require('../src/services/publish/signals');
const { CODES } = require('../src/services/publish/errors');
const wix = require('../src/services/publish/providers/wix');

let fake;
const captured = [];
const drifts = [];
const realCapture = signals.capture;
const realDrift = signals.recordDrift;

// ─── helpers ────────────────────────────────────────────────────────────────

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(64)]);

function sha(v) {
  return crypto.createHash('sha256').update(v).digest('hex');
}

/** A payload image as images.js builds it: token, alt, caption and a memoized resolve(). */
function image(token, { publicUrl = null, bytes = null, mime = 'image/png', alt = '', caption = '', skipped = null, src } = {}) {
  let calls = 0;
  const entry = {
    token,
    alt,
    caption,
    src: src || publicUrl || `data:${mime};base64,AAAA`,
    resolve: async () => {
      calls += 1;
      if (skipped) return { skipped, bytes: null, mime: '', publicUrl: null, hash: null, filename: null };
      return { bytes, mime, publicUrl, filename: `${token.replace(':', '-')}.png`, hash: sha(bytes || publicUrl), skipped: null };
    },
  };
  Object.defineProperty(entry, 'calls', { get: () => calls });
  return entry;
}

function payload(overrides = {}) {
  return {
    mode: 'draft',
    title: 'How to Choose Trail Running Shoes',
    slug: 'trail-running-shoes',
    html: '<p>Choosing trail shoes starts with the <strong>terrain</strong>.</p>'
      + '<h2>1. Grip and lugs</h2>'
      + '<figure><img src="sr-img:0" alt="Outsole close-up" width="1200" height="800" style="width:100%;max-width:100%;height:auto" /><figcaption>Deep lugs bite into mud.</figcaption></figure>'
      + '<ul><li>Grip</li><li>Drop</li></ul>'
      + '<p>Read our <a href="https://example.com/sizing">sizing guide</a>.</p>',
    excerpt: 'A practical checklist for picking trail shoes.',
    seoTitle: 'Trail Running Shoes: How to Choose',
    metaDescription: 'Grip, drop, fit and protection explained.',
    focusKeyword: 'trail running shoes',
    language: 'en',
    images: [image('sr-img:0', { publicUrl: 'https://app.suparank.test/api/b2-image/a/outsole.png', bytes: PNG, alt: 'Outsole close-up' })],
    featuredImage: image('sr-img:featured', { publicUrl: 'https://app.suparank.test/api/b2-image/a/cover.jpg', bytes: Buffer.from('cover-bytes'), mime: 'image/jpeg', alt: 'Runner on a trail' }),
    categories: ['10a5d26e-5028-4f74-92be-e5163c06b58b', 'ffffffff-ffff-4fff-8fff-ffffffffffff'],
    tags: ['191dcdb7-9319-456d-9a66-eba05ef87bb7', { name: 'night running' }],
    authorId: null,
    mediaMap: {},
    options: {},
    ...overrides,
  };
}

function conn(extra = {}) {
  return {
    _id: 'conn-wix-1',
    provider: 'wix',
    credentials: { apiKey: fake.state.apiKey, siteId: fake.state.siteId },
    settings: { memberId: fake.state.members[0].id },
    ...extra,
  };
}

function ctx() {
  const steps = [];
  const c = {
    connectionId: 'conn-wix-1',
    steps,
    markedAt: null,
    log: (step, note) => steps.push({ step, note }),
    markRemoteWrite: () => { c.markedAt = fake.requests.length; },
    now: () => new Date(),
  };
  return c;
}

function calls(method, path) {
  return fake.requests.filter((r) => r.method === method && (path instanceof RegExp ? path.test(r.path) : r.path === path));
}

/** True when `text` holds the API key or any 6+ character segment of it. */
function leaks(text) {
  const s = String(text || '');
  const key = fake.state.apiKey;
  return s.includes(key) || key.split(/[^A-Za-z0-9]+/).filter((p) => p.length >= 6).some((p) => s.includes(p));
}

async function rejectsWith(promise, code) {
  let caught;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected a rejection with ${code}`);
  assert.equal(caught.code, code, `got ${caught.code}: ${caught.message}`);
  assert.ok(!leaks(caught.message), 'the API key leaked into an error message');
  assert.ok(!leaks(JSON.stringify(caught.detail || {})), 'the API key leaked into error detail');
  assert.ok(!/—/.test(caught.message), 'em dash in a user-facing message');
  return caught;
}

function nodesOfType(nodes, type, out = []) {
  for (const n of nodes || []) {
    if (n.type === type) out.push(n);
    nodesOfType(n.nodes, type, out);
  }
  return out;
}

// ─── lifecycle ──────────────────────────────────────────────────────────────

before(async () => {
  fake = await start();
  process.env.PUBLISH_WIX_API_BASE = fake.baseUrl;
  signals.capture = (provider, res, info) => {
    captured.push({ provider, status: res.status, deprecation: res.headers.get('deprecation'), sunset: res.headers.get('sunset'), endpoint: info && info.endpoint });
    return realCapture(provider, res, info);
  };
  signals.recordDrift = (provider, info) => {
    drifts.push({ provider, ...info });
    return realDrift(provider, info);
  };
});

after(async () => {
  signals.capture = realCapture;
  signals.recordDrift = realDrift;
  delete process.env.PUBLISH_WIX_API_BASE;
  await fake.close();
});

beforeEach(() => {
  fake.setMode('ok');
  fake.reset();
  captured.length = 0;
  drifts.length = 0;
  Object.assign(fake.state, {
    scopes: new Set(Object.values(SCOPES)), createStatus: 'UNPUBLISHED', base: 'https://www.acme-runs.com',
    convertLimit: 30000, fileReadyAfterPolls: 1, quotaExceeded: false, liveHiddenReads: 0, publishNeedsMember: false,
    dropSeoDescription: false, uploadAuthLeaks: 0, createDelayMs: 300, queryListsLive: false,
  });
  wix.__resetTestDeps();
  wix.__setTestDeps({ sleep: async () => {}, filePollDelaysMs: [0, 0, 0, 0], liveReadDelaysMs: [0, 0, 0, 0], recoveryDelayMs: 0 });
});

// ─── meta ───────────────────────────────────────────────────────────────────

describe('adapter shape', () => {
  test('meta pins the API and points at the docs and changelog', () => {
    assert.equal(wix.id, 'wix');
    assert.equal(wix.name, 'Wix');
    assert.equal(wix.meta.apiVersion, 'v3');
    assert.ok(wix.meta.apiLabel);
    assert.match(wix.meta.docsUrl, /^https:\/\/dev\.wix\.com\//);
    assert.equal(wix.meta.changelogUrl, 'https://dev.wix.com/changelog/json');
    // The keys the provider monitor reads.
    assert.equal(wix.meta.changelogFeedUrl, 'https://dev.wix.com/changelog/json');
    assert.equal(wix.meta.statusPageUrl, 'https://status.wix.com');
    assert.equal(wix.oauth, undefined, 'the Wix app install is P1 and not offered');
  });

  test('one paste method with the SPEC fields; only the key is secret', () => {
    assert.equal(wix.authMethods.length, 1);
    const m = wix.authMethods[0];
    assert.equal(m.id, 'api_key');
    assert.equal(m.kind, 'paste');
    assert.equal(m.available(), true);
    assert.deepEqual(m.fields.map((f) => [f.name, f.secret]), [['apiKey', true], ['siteId', false], ['accountId', false]]);
    assert.equal(wix.capabilities.seo, 'native');
    assert.equal(wix.capabilities.bodyImages, 'upload');
    assert.equal(wix.capabilities.embeds, false);
  });

  test('user-facing copy has no em dashes', () => {
    const all = [...Object.values(wix._internals.COPY), ...Object.values(wix._internals.WARN).map((w) => (typeof w === 'function' ? w(2) : w))];
    for (const s of all) assert.ok(!/—/.test(s), s);
  });
});

describe('live URL', () => {
  const { liveUrlFrom } = wix._internals;
  test('base with a scheme', () => {
    assert.equal(liveUrlFrom({ base: 'https://www.example.com', path: '/post/a-b' }), 'https://www.example.com/post/a-b');
  });
  test('free site base without a scheme keeps its path', () => {
    assert.equal(liveUrlFrom({ base: 'mysite.wixsite.com/mysite', path: '/post/a-b' }), 'https://mysite.wixsite.com/mysite/post/a-b');
  });
  test('doubled scheme from the SDK sample', () => {
    assert.equal(liveUrlFrom({ base: 'http://https://tadasz7.wixsite.com/blog', path: '/post/x' }), 'https://tadasz7.wixsite.com/blog/post/x');
  });
  test('trailing slash and missing leading slash', () => {
    assert.equal(liveUrlFrom({ base: 'https://a.com/', path: 'post/x' }), 'https://a.com/post/x');
  });
  test('missing base', () => {
    assert.equal(liveUrlFrom({ path: '/post/x' }), null);
    assert.equal(liveUrlFrom(null), null);
  });
});

// ─── verify ─────────────────────────────────────────────────────────────────

describe('verify', () => {
  test('ok with an account ID: site name and URL from the site list, author = first suitable member', async () => {
    const out = await wix.verify({ method: 'api_key', fields: { apiKey: fake.state.apiKey, siteId: fake.state.siteId, accountId: fake.state.accountId } }, ctx());
    assert.equal(out.siteKey, fake.state.siteId);
    assert.equal(out.name, 'Acme Runs');
    assert.equal(out.siteUrl, 'https://www.acme-runs.com');
    assert.equal(out.settings.memberId, fake.state.members[0].id);
    assert.deepEqual(out.credentials, { apiKey: fake.state.apiKey, siteId: fake.state.siteId, accountId: fake.state.accountId });
    assert.equal(out.account.id, fake.state.siteId);
    assert.equal(out.detected.apiVersion, 'v3');
    assert.equal(out.tokenExpiresAt, null);

    const cat = calls('GET', '/blog/v3/categories')[0];
    assert.equal(cat.headers.authorization, fake.state.apiKey, 'raw key, no Bearer prefix');
    assert.equal(cat.headers['wix-site-id'], fake.state.siteId);
    const list = calls('POST', '/site-list/v2/sites/query')[0];
    assert.equal(list.headers['wix-account-id'], fake.state.accountId);
    assert.equal(list.headers['wix-site-id'], undefined, 'never both site and account headers');
  });

  test('ok without an account ID: site URL from the URL Wix gives a category', async () => {
    const out = await wix.verify({ method: 'api_key', fields: { apiKey: `Bearer ${fake.state.apiKey}`, siteId: `https://manage.wix.com/dashboard/${fake.state.siteId}/home` } }, ctx());
    assert.equal(out.siteKey, fake.state.siteId, 'site ID taken from a pasted dashboard address');
    assert.equal(out.siteUrl, 'https://www.acme-runs.com');
    assert.equal(out.name, 'www.acme-runs.com');
    assert.equal(out.credentials.apiKey, fake.state.apiKey, 'Bearer prefix removed');
    assert.equal(calls('POST', '/site-list/v2/sites/query').length, 0);
  });

  test('prefers the author of an existing post', async () => {
    const author = { id: '0f0f0f0f-aaaa-4bbb-8ccc-dddddddddddd', status: 'APPROVED', profile: { nickname: 'Post Author' } };
    fake.state.members.push(author);
    try {
      const c = conn({ settings: { memberId: author.id } });
      const live = await wix.upsertPost(c, payload({ mode: 'publish', slug: 'by-author', images: [], featuredImage: null }), ctx());
      assert.equal(live.remoteStatus, 'published');
      const out = await wix.verify({ method: 'api_key', fields: { apiKey: fake.state.apiKey, siteId: fake.state.siteId } }, ctx());
      assert.equal(out.settings.memberId, author.id);
    } finally {
      fake.state.members.pop();
    }
  });

  test('bad fields are refused before any call', async () => {
    await rejectsWith(wix.verify({ method: 'api_key', fields: { apiKey: '', siteId: fake.state.siteId } }), CODES.INVALID_CREDENTIALS_FORMAT);
    await rejectsWith(wix.verify({ method: 'api_key', fields: { apiKey: 'IST.abc', siteId: 'not-a-site' } }), CODES.INVALID_CREDENTIALS_FORMAT);
    await rejectsWith(wix.verify({ method: 'api_key', fields: { apiKey: 'IST.abc', siteId: fake.state.siteId, accountId: 'nope' } }), CODES.INVALID_CREDENTIALS_FORMAT);
    assert.equal(fake.requests.length, 0);
  });

  test('bad key: Wix answers 403 with an empty body -> AUTH_FAILED with a plain hint', async () => {
    const err = await rejectsWith(wix.verify({ method: 'api_key', fields: { apiKey: 'IST.wrong-key-123456789', siteId: fake.state.siteId } }), CODES.AUTH_FAILED);
    assert.match(err.message, /account that owns the site/);
    assert.equal(err.providerStatus, 403);
  });

  test('key for another site -> AUTH_FAILED', async () => {
    await rejectsWith(wix.verify({ method: 'api_key', fields: { apiKey: fake.state.apiKey, siteId: '11111111-2222-4333-8444-555555555555' } }), CODES.AUTH_FAILED);
  });

  test('missing Blog permission -> FORBIDDEN', async () => {
    fake.state.scopes.delete(SCOPES.READ_BLOGS);
    const err = await rejectsWith(wix.verify({ method: 'api_key', fields: { apiKey: fake.state.apiKey, siteId: fake.state.siteId } }), CODES.FORBIDDEN);
    assert.match(err.message, /missing a permission/);
  });

  test('missing Members permission and no posts -> FORBIDDEN with the author reason', async () => {
    const saved = new Map(fake.state.posts);
    fake.state.posts.clear();
    fake.state.scopes.delete(SCOPES.READ_MEMBERS);
    try {
      const err = await rejectsWith(wix.verify({ method: 'api_key', fields: { apiKey: fake.state.apiKey, siteId: fake.state.siteId } }), CODES.FORBIDDEN);
      assert.match(err.message, /post author/);
    } finally {
      for (const [k, v] of saved) fake.state.posts.set(k, v);
    }
  });

  test('no members at all -> VALIDATION', async () => {
    const saved = fake.state.members.splice(0);
    const savedPosts = new Map(fake.state.posts);
    fake.state.posts.clear();
    try {
      const err = await rejectsWith(wix.verify({ method: 'api_key', fields: { apiKey: fake.state.apiKey, siteId: fake.state.siteId } }), CODES.VALIDATION);
      assert.match(err.message, /no members/);
    } finally {
      fake.state.members.push(...saved);
      for (const [k, v] of savedPosts) fake.state.posts.set(k, v);
    }
  });

  test('no posts yet: members Wix lists with status UNKNOWN (PUBLIC fieldset) can author; the first one is picked', async () => {
    // Wix's List Members reference: the PUBLIC fieldset returns status as
    // UNKNOWN for every member. Refusing UNKNOWN refused every member.
    const savedPosts = new Map(fake.state.posts);
    fake.state.posts.clear();
    try {
      const listed = calls('GET', '/members/v1/members').length;
      const out = await wix.verify({ method: 'api_key', fields: { apiKey: fake.state.apiKey, siteId: fake.state.siteId } }, ctx());
      assert.equal(out.settings.memberId, fake.state.members[0].id);
      const req = calls('GET', '/members/v1/members').slice(listed)[0];
      assert.ok(req, 'members were listed');
    } finally {
      for (const [k, v] of savedPosts) fake.state.posts.set(k, v);
    }
  });

  test('author pick: an existing post\'s author first, then a known APPROVED member, then the first usable one', () => {
    const { pickMember } = wix._internals;
    const hidden = { id: '0f0f0f0f-1111-4222-8333-444455556666', status: 'UNKNOWN' };
    const approved = { id: '1e1e1e1e-1111-4222-8333-444455556666', status: 'APPROVED' };
    assert.equal(pickMember([hidden, approved], null), approved.id);
    assert.equal(pickMember([hidden], null), hidden.id);
    assert.equal(pickMember([hidden, approved], { memberId: hidden.id }), hidden.id);
    assert.equal(pickMember([{ ...hidden, status: 'BLOCKED' }, { ...approved, status: 'PENDING' }], null), '');
  });

  test('Blog app missing: 428 BLOG_NOT_INSTALLED -> PLAN_REQUIRED', async () => {
    fake.setMode('blog_not_installed');
    const err = await rejectsWith(wix.verify({ method: 'api_key', fields: { apiKey: fake.state.apiKey, siteId: fake.state.siteId } }), CODES.PLAN_REQUIRED);
    assert.equal(err.message, 'Add the Wix Blog app to this site first.');
  });
});

// ─── health and destinations ────────────────────────────────────────────────

describe('healthCheck', () => {
  test('ok', async () => {
    const out = await wix.healthCheck(conn(), ctx());
    assert.equal(out.ok, true);
  });
  test('auth refused -> ok false AUTH_FAILED (never throws)', async () => {
    fake.setMode('invalid_auth');
    const out = await wix.healthCheck(conn(), ctx());
    assert.equal(out.ok, false);
    assert.equal(out.code, CODES.AUTH_FAILED);
  });
  test('author no longer a member -> ok false', async () => {
    const out = await wix.healthCheck(conn({ settings: { memberId: '99999999-9999-4999-8999-999999999999' } }), ctx());
    assert.equal(out.ok, false);
    assert.equal(out.code, CODES.VALIDATION);
    assert.match(out.message, /author/);
  });
});

describe('listDestinations', () => {
  test('categories, tags and members (ids + names; every member Wix lists, since the PUBLIC fieldset hides status)', async () => {
    const out = await wix.listDestinations(conn(), ctx());
    assert.deepEqual(out.categories.map((c) => c.name), ['Running', 'Gear']);
    assert.ok(out.tags.some((t) => t.name === 'trail'));
    // Wix returns status UNKNOWN under PUBLIC, so a blocked member cannot be
    // told apart here; only a status Wix does show (BLOCKED, PENDING, DELETED) is left out.
    assert.deepEqual(out.members, [
      { id: fake.state.members[0].id, name: 'Dana Writer' },
      { id: fake.state.members[1].id, name: 'Blocked Bob' },
    ]);
    assert.deepEqual(out.authors, out.members);
    for (const c of out.categories) assert.deepEqual(Object.keys(c).sort(), ['id', 'name']);
  });
  test('members permission missing: still lists categories and tags', async () => {
    fake.state.scopes.delete(SCOPES.READ_MEMBERS);
    const out = await wix.listDestinations(conn(), ctx());
    assert.equal(out.categories.length, 2);
    assert.deepEqual(out.members, []);
  });
});

// ─── create, publish, update, go live ───────────────────────────────────────

describe('upsertPost: create', () => {
  test('draft: Ricos via the converter, images in Wix Media, SEO fields, author, terms', async () => {
    const c = ctx();
    const p = payload({ slug: 'draft-one' });
    const out = await wix.upsertPost(conn(), p, c);
    assert.equal(out.remoteStatus, 'draft');
    assert.equal(out.url, null, 'drafts never carry a live URL');
    assert.ok(out.remoteId);
    assert.equal(out.editUrl, `https://manage.wix.com/dashboard/${fake.state.siteId}`);
    assert.equal(out.slug, 'draft-one');

    // Converter: once, with the IMAGE plugin, no SupaRank tokens left.
    const conv = calls('POST', '/ricos/v1/ricos-document/convert/to-ricos');
    assert.equal(conv.length, 1);
    assert.ok(conv[0].body.options.plugins.includes('IMAGE'));
    assert.ok(!conv[0].body.html.includes('sr-img:'));
    assert.match(conv[0].body.html, /static\.wixstatic\.com\/media\//);

    // Images imported from the public URL, then polled for size.
    const imports = calls('POST', '/site-media/v1/files/import');
    assert.equal(imports.length, 2, 'body image + featured image');
    assert.equal(imports[0].body.url, 'https://app.suparank.test/api/b2-image/a/outsole.png');
    assert.equal(imports[0].body.mediaType, 'IMAGE');
    assert.ok(calls('GET', '/site-media/v1/files/get-file-by-id').length >= 1);

    // The create call.
    const create = calls('POST', '/blog/v3/draft-posts')[0];
    assert.ok(c.markedAt !== null && c.markedAt < fake.requests.indexOf(create) + 1, 'markRemoteWrite before the create');
    assert.equal(create.body.publish, false);
    assert.deepEqual(create.body.fieldsets, ['URL']);
    const dp = create.body.draftPost;
    assert.equal(dp.title, p.title);
    assert.equal(dp.memberId, fake.state.members[0].id);
    assert.equal(dp.excerpt, p.excerpt);
    assert.equal(dp.seoSlug, 'draft-one');
    assert.deepEqual(dp.seoData.tags[0], { type: 'title', children: p.seoTitle, custom: false, disabled: false });
    assert.deepEqual(dp.seoData.tags[1].props, { name: 'description', content: p.metaDescription });
    assert.deepEqual(dp.seoData.settings.keywords, [{ term: 'trail running shoes', isMain: true }]);
    assert.equal(dp.language, undefined, 'language left out unless the site is multilingual');
    assert.deepEqual(dp.categoryIds, p.categories);
    assert.equal(dp.tagIds.length, 2);
    assert.equal(dp.tagIds[0], '191dcdb7-9319-456d-9a66-eba05ef87bb7');
    assert.ok(fake.state.tags.some((t) => t.label === 'night running' && t.id === dp.tagIds[1]), 'tag name created');

    // Featured image = Wix media id; body IMAGE node = Wix media id with size.
    const featuredFile = [...fake.state.files.values()].find((f) => f.sourceUrl && f.sourceUrl.endsWith('cover.jpg'));
    assert.deepEqual(dp.media, { wixMedia: { image: { id: featuredFile.id } }, displayed: true, custom: true, altText: 'Runner on a trail' });
    const imgs = nodesOfType(dp.richContent.nodes, 'IMAGE');
    assert.equal(imgs.length, 1);
    const bodyFile = [...fake.state.files.values()].find((f) => f.sourceUrl && f.sourceUrl.endsWith('outsole.png'));
    assert.deepEqual(imgs[0].imageData.image.src, { id: bodyFile.id });
    assert.equal(imgs[0].imageData.image.width, 1600);
    assert.equal(imgs[0].imageData.image.height, 900);
    assert.equal(imgs[0].imageData.altText, 'Outsole close-up');
    assert.equal(nodesOfType(dp.richContent.nodes, 'HEADING').length, 1);

    // mediaMap for the record (sha256 of bytes -> remote id).
    assert.equal(out.mediaMap[sha(PNG)].remoteId, bodyFile.id);
    assert.equal(out.mediaMap[sha(Buffer.from('cover-bytes'))].remoteId, featuredFile.id);
  });

  test('publish live: create says UNPUBLISHED, Get Post confirms, exact live URL', async () => {
    fake.state.createStatus = 'UNPUBLISHED';
    fake.state.liveHiddenReads = 2; // Get Post lags the publish
    const out = await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'live-one' }), ctx());
    assert.equal(out.remoteStatus, 'published');
    assert.equal(out.url, 'https://www.acme-runs.com/post/live-one');
    assert.equal(calls('POST', '/blog/v3/draft-posts')[0].body.publish, true);
    const reads = calls('GET', /^\/blog\/v3\/posts\/[^/]+$/);
    assert.equal(reads.length, 3);
    assert.deepEqual(reads[0].query.fieldsets, ['URL']);
  });

  test('publish live on a free site: url.base without a scheme', async () => {
    fake.state.base = 'acmeruns.wixsite.com/acme';
    fake.state.createStatus = 'PUBLISHED';
    const out = await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'free-site' }), ctx());
    assert.equal(out.url, 'https://acmeruns.wixsite.com/acme/post/free-site');
  });

  test('Wix suffixes a taken slug: the URL follows Wix, not our slug', async () => {
    await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'same-slug', images: [], featuredImage: null }), ctx());
    const second = await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'same-slug', images: [], featuredImage: null }), ctx());
    assert.equal(second.url, 'https://www.acme-runs.com/post/same-slug-1');
    assert.equal(second.slug, 'same-slug-1');
  });

  test('Get Post never confirms: draft status + warning, no URL', async () => {
    fake.state.liveHiddenReads = 10;
    const out = await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'never-visible', images: [], featuredImage: null }), ctx());
    assert.equal(out.remoteStatus, 'draft');
    assert.equal(out.url, null);
    assert.ok(out.warnings.some((w) => /not shown the post as live/.test(w)));
  });

  test('meta description not kept by Wix -> read-back warning', async () => {
    fake.state.dropSeoDescription = true;
    const out = await wix.upsertPost(conn(), payload({ slug: 'seo-readback', images: [], featuredImage: null }), ctx());
    assert.ok(out.warnings.includes(wix._internals.WARN.seoDescription));
    assert.ok(!out.warnings.includes(wix._internals.WARN.seoTitle));
  });

  test('no author anywhere -> VALIDATION before any write', async () => {
    await rejectsWith(wix.upsertPost(conn({ settings: {} }), payload(), ctx()), CODES.VALIDATION);
    assert.equal(calls('POST', '/blog/v3/draft-posts').length, 0);
  });

  test('author not a site member -> VALIDATION with the author hint', async () => {
    const err = await rejectsWith(wix.upsertPost(conn(), payload({ options: { memberId: '99999999-9999-4999-8999-999999999999' }, images: [], featuredImage: null }), ctx()), CODES.VALIDATION);
    assert.match(err.message, /author/);
  });

  test('payload memberId wins over the connection default', async () => {
    const other = { id: '12121212-3434-4565-8787-909090909090', status: 'OFFLINE', profile: { nickname: 'Guest' } };
    fake.state.members.push(other);
    try {
      await wix.upsertPost(conn(), payload({ options: { memberId: other.id }, slug: 'guest-author', images: [], featuredImage: null }), ctx());
      assert.equal(calls('POST', '/blog/v3/draft-posts')[0].body.draftPost.memberId, other.id);
    } finally {
      fake.state.members.pop();
    }
  });
});

describe('upsertPost: images (D12)', () => {
  test('bytes only (data: URI): upload URL flow, API key never sent to the upload host', async () => {
    const p = payload({
      slug: 'bytes-only',
      images: [image('sr-img:0', { bytes: PNG, alt: 'Outsole close-up' })],
      featuredImage: image('sr-img:featured', { bytes: Buffer.from('cover2'), mime: 'image/jpeg', alt: 'Cover' }),
    });
    const out = await wix.upsertPost(conn(), p, ctx());
    assert.equal(calls('POST', '/site-media/v1/files/import').length, 0);
    assert.equal(calls('POST', '/site-media/v1/files/generate-upload-url').length, 2);
    const puts = calls('PUT', /^\/_upload\//);
    assert.equal(puts.length, 2);
    assert.equal(fake.state.uploadAuthLeaks, 0);
    assert.equal(puts[0].headers['wix-site-id'], undefined);
    const dp = calls('POST', '/blog/v3/draft-posts')[0].body.draftPost;
    assert.ok(get(dp, 'media.wixMedia.image.id'));
    assert.ok(nodesOfType(dp.richContent.nodes, 'IMAGE')[0].imageData.image.src.id);
    assert.equal(Object.keys(out.mediaMap).length, 2);
  });

  test('a skipped image is left out with a warning; the publish goes on', async () => {
    const p = payload({ slug: 'skipped-image', images: [image('sr-img:0', { skipped: 'The image is larger than 10 MB.' })], featuredImage: null });
    const out = await wix.upsertPost(conn(), p, ctx());
    assert.ok(out.warnings.some((w) => /larger than 10 MB/.test(w)));
    const dp = calls('POST', '/blog/v3/draft-posts')[0].body.draftPost;
    assert.equal(nodesOfType(dp.richContent.nodes, 'IMAGE').length, 0);
    assert.ok(!calls('POST', '/ricos/v1/ricos-document/convert/to-ricos')[0].body.html.includes('sr-img'));
  });

  test('media quota full: images left out with a warning, post still created', async () => {
    fake.state.quotaExceeded = true;
    const out = await wix.upsertPost(conn(), payload({ slug: 'quota', images: [image('sr-img:0', { publicUrl: 'https://cdn.example.com/x.png' })] }), ctx());
    assert.ok(out.warnings.some((w) => /storage of this site is full/.test(w)));
    assert.ok(out.remoteId);
    assert.equal(calls('POST', '/blog/v3/draft-posts')[0].body.draftPost.media, undefined);
  });

  test('file never READY: size from the <img> attributes', async () => {
    fake.state.fileReadyAfterPolls = 99;
    await wix.upsertPost(conn(), payload({ slug: 'html-size', featuredImage: null }), ctx());
    const img = nodesOfType(calls('POST', '/blog/v3/draft-posts')[0].body.draftPost.richContent.nodes, 'IMAGE')[0];
    assert.equal(img.imageData.image.width, 1200);
    assert.equal(img.imageData.image.height, 800);
  });

  test('update reuses media from mediaMap (no second import)', async () => {
    const first = await wix.upsertPost(conn(), payload({ slug: 'reuse-media' }), ctx());
    fake.reset();
    const again = payload({ remoteId: first.remoteId, slug: 'reuse-media', mediaMap: first.mediaMap });
    await wix.upsertPost(conn(), again, ctx());
    assert.equal(calls('POST', '/site-media/v1/files/import').length, 0);
    const patch = calls('PATCH', /^\/blog\/v3\/draft-posts\//)[0];
    const img = nodesOfType(patch.body.draftPost.richContent.nodes, 'IMAGE')[0];
    assert.equal(img.imageData.image.src.id, first.mediaMap[sha(PNG)].remoteId);
  });
});

describe('upsertPost: long articles', () => {
  test('HTML over the converter limit is split at block boundaries; node ids stay unique', async () => {
    fake.state.convertLimit = 10000;
    const para = (i) => `<p>Paragraph ${i} ${'lorem ipsum dolor sit amet '.repeat(12)}</p>`;
    const html = Array.from({ length: 120 }, (_, i) => para(i)).join('')
      + `<ul>${Array.from({ length: 200 }, (_, i) => `<li>Item ${i} with some words</li>`).join('')}</ul>`;
    assert.ok(html.length > 40000);
    const out = await wix.upsertPost(conn(), payload({ slug: 'long-one', html, images: [], featuredImage: null }), ctx());
    const conv = calls('POST', '/ricos/v1/ricos-document/convert/to-ricos');
    assert.ok(conv.length >= 4);
    for (const c of conv) assert.ok(c.body.html.length <= 10000, `chunk of ${c.body.html.length}`);
    const nodes = calls('POST', '/blog/v3/draft-posts')[0].body.draftPost.richContent.nodes;
    assert.equal(nodesOfType(nodes, 'PARAGRAPH').filter((n) => /^Paragraph \d+/.test(get(n, 'nodes.0.textData.text') || '')).length, 120);
    assert.equal(nodesOfType(nodes, 'LIST_ITEM').length, 200);
    assert.ok(out.remoteId, 'the fake refuses duplicate node ids, so success proves they were made unique');
  });

  test('over 400 KB of Ricos -> VALIDATION, nothing created', async () => {
    const html = Array.from({ length: 3000 }, (_, i) => `<p>${i} ${'x'.repeat(150)}</p>`).join('');
    const err = await rejectsWith(wix.upsertPost(conn(), payload({ slug: 'too-big', html, images: [], featuredImage: null }), ctx()), CODES.VALIDATION);
    assert.match(err.message, /too long for Wix/);
    assert.equal(calls('POST', '/blog/v3/draft-posts').length, 0);
  });
});

describe('upsertPost: update', () => {
  test('publish mode on an existing post: PATCH with UPDATE_PUBLISH + memberId, live URL', async () => {
    const created = await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'upd-live', images: [], featuredImage: null }), ctx());
    fake.reset();
    const out = await wix.upsertPost(conn(), payload({ mode: 'publish', remoteId: created.remoteId, title: 'New title', slug: 'upd-live', images: [], featuredImage: null }), ctx());
    const patch = calls('PATCH', `/blog/v3/draft-posts/${created.remoteId}`)[0];
    assert.equal(patch.body.action, 'UPDATE_PUBLISH');
    assert.equal(patch.body.draftPost.id, created.remoteId);
    assert.equal(patch.body.draftPost.memberId, fake.state.members[0].id);
    assert.equal(patch.body.draftPost.title, 'New title');
    assert.equal(out.remoteId, created.remoteId);
    assert.equal(out.remoteStatus, 'published');
    assert.equal(out.url, 'https://www.acme-runs.com/post/upd-live');
    assert.equal(fake.state.posts.get(created.remoteId).title, 'New title');
    assert.equal(calls('POST', '/blog/v3/draft-posts').length, 0, 'no second create');
  });

  test('draft mode on a live post: UPDATE keeps the live post, with a warning', async () => {
    const created = await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'upd-draft', images: [], featuredImage: null }), ctx());
    fake.reset();
    const out = await wix.upsertPost(conn(), payload({ mode: 'draft', remoteId: created.remoteId, title: 'Pending title', slug: 'upd-draft', images: [], featuredImage: null }), ctx());
    assert.equal(calls('PATCH', `/blog/v3/draft-posts/${created.remoteId}`)[0].body.action, 'UPDATE');
    assert.equal(out.remoteStatus, 'published');
    assert.equal(out.url, 'https://www.acme-runs.com/post/upd-draft');
    assert.ok(out.warnings.includes(wix._internals.WARN.liveUnchanged));
    assert.notEqual(fake.state.posts.get(created.remoteId).title, 'Pending title');
  });

  test('pending Wix edits go live with UPDATE_PUBLISH: warned', async () => {
    const created = await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'pending', images: [], featuredImage: null }), ctx());
    fake.state.drafts.get(created.remoteId).hasUnpublishedChanges = true;
    const out = await wix.upsertPost(conn(), payload({ mode: 'publish', remoteId: created.remoteId, slug: 'pending', images: [], featuredImage: null }), ctx());
    assert.ok(out.warnings.includes(wix._internals.WARN.pendingEdits));
  });

  test('remote post gone -> NOT_FOUND before any write', async () => {
    await rejectsWith(wix.upsertPost(conn(), payload({ remoteId: '00000000-0000-4000-8000-000000000000' }), ctx()), CODES.NOT_FOUND);
    assert.equal(calls('PATCH', /draft-posts/).length, 0);
    assert.equal(calls('POST', '/site-media/v1/files/import').length, 0);
  });

  test('an update keeps the SEO tags and keywords set in Wix; only the title, description and main keyword change', async () => {
    const created = await wix.upsertPost(conn(), payload({ slug: 'seo-kept', images: [], featuredImage: null }), ctx());
    // The customer adds tags in the Wix SEO panel.
    const d = fake.state.drafts.get(created.remoteId);
    d.seoData = {
      tags: [
        { type: 'title', children: 'Old title', custom: false, disabled: false },
        { type: 'meta', props: { name: 'description', content: 'Old description' }, custom: false, disabled: false },
        { type: 'meta', props: { name: 'robots', content: 'noindex' }, custom: true, disabled: false },
        { type: 'meta', props: { property: 'og:image', content: 'https://static.wixstatic.com/media/og.jpg' }, custom: true, disabled: false },
        { type: 'link', props: { rel: 'canonical', href: 'https://www.acme-runs.com/post/original' }, custom: true, disabled: false },
      ],
      settings: { preventAutoRedirect: true, keywords: [{ term: 'old main', isMain: true }, { term: 'trail shoes', isMain: false }] },
    };
    fake.reset();
    const p = payload({ remoteId: created.remoteId, slug: 'seo-kept', images: [], featuredImage: null });
    await wix.upsertPost(conn(), p, ctx());
    const sent = calls('PATCH', `/blog/v3/draft-posts/${created.remoteId}`)[0].body.draftPost.seoData;
    assert.deepEqual(sent.tags.slice(0, 2), [
      { type: 'title', children: p.seoTitle, custom: false, disabled: false },
      { type: 'meta', props: { name: 'description', content: p.metaDescription }, custom: false, disabled: false },
    ]);
    assert.deepEqual(sent.tags.slice(2).map((t) => t.props.name || t.props.property || t.props.rel), ['robots', 'og:image', 'canonical']);
    assert.ok(!sent.tags.some((t) => t.children === 'Old title' || (t.props && t.props.content === 'Old description')));
    assert.deepEqual(sent.settings.keywords, [{ term: 'trail running shoes', isMain: true }, { term: 'trail shoes', isMain: false }]);
    assert.equal(sent.settings.preventAutoRedirect, true, 'the redirect setting chosen in Wix stays');
    assert.equal(fake.state.drafts.get(created.remoteId).seoData.tags.length, 5);
  });

  test('an update leaves the author, categories and tags set in Wix unless the person picked them', async () => {
    const other = { id: '12121212-3434-4565-8787-909090909091', status: 'ACTIVE', profile: { nickname: 'Editor' } };
    fake.state.members.push(other);
    try {
      const created = await wix.upsertPost(conn(), payload({ slug: 'keep-terms', images: [], featuredImage: null }), ctx());
      const sentOnCreate = calls('POST', '/blog/v3/draft-posts').pop().body.draftPost;
      assert.deepEqual([sentOnCreate.memberId, sentOnCreate.seoSlug, sentOnCreate.tagIds.length], [fake.state.members[0].id, 'keep-terms', 2]);
      assert.deepEqual(sentOnCreate.categoryIds, payload().categories);
      // The customer changes the author and the terms in Wix.
      const d = fake.state.drafts.get(created.remoteId);
      Object.assign(d, { memberId: other.id, categoryIds: [], tagIds: ['191dcdb7-9319-456d-9a66-eba05ef87bb7'] });

      fake.reset();
      for (const terms of [{ categories: null, tags: null, authorId: null }, { categories: [], tags: [], authorId: '' }]) {
        await wix.upsertPost(conn(), payload({ ...terms, remoteId: created.remoteId, slug: '', images: [], featuredImage: null }), ctx());
      }
      const patches = calls('PATCH', `/blog/v3/draft-posts/${created.remoteId}`);
      assert.equal(patches.length, 2);
      for (const p of patches) {
        for (const k of ['seoSlug', 'categoryIds', 'tagIds']) assert.equal(k in p.body.draftPost, false, `${k} is not sent on update`);
        assert.equal(p.body.draftPost.memberId, other.id, 'the author set in Wix is sent back as it is');
      }
      assert.deepEqual([d.memberId, d.categoryIds, d.tagIds, d.seoSlug], [other.id, [], ['191dcdb7-9319-456d-9a66-eba05ef87bb7'], 'keep-terms']);

      // What the person picked is sent.
      await wix.upsertPost(conn(), payload({ remoteId: created.remoteId, slug: '', authorId: fake.state.members[0].id, images: [], featuredImage: null }), ctx());
      const last = calls('PATCH', `/blog/v3/draft-posts/${created.remoteId}`).pop().body.draftPost;
      assert.equal(last.memberId, fake.state.members[0].id);
      assert.deepEqual(last.categoryIds, payload().categories);
      assert.equal(last.tagIds.length, 2);
    } finally {
      fake.state.members.pop();
    }
  });
});

describe('upsertPost: errors after the imports carry the media map', () => {
  const stranger = '99999999-9999-4999-8999-999999999999';

  test('a create Wix refuses after the imports: the retry reuses the files', async () => {
    const p = payload({ slug: 'refused-create' });
    const err = await rejectsWith(wix.upsertPost(conn(), { ...p, options: { memberId: stranger } }, ctx()), CODES.VALIDATION);
    assert.equal(err.detail.remoteId, undefined, 'no post was made');
    assert.equal(Object.keys(err.detail.mediaMap).length, 2, 'the body image and the featured image');
    const imports = calls('POST', '/site-media/v1/files/import').length;
    assert.equal(imports, 2);

    const out = await wix.upsertPost(conn(), { ...p, mediaMap: err.detail.mediaMap }, ctx());
    assert.equal(calls('POST', '/site-media/v1/files/import').length, imports, 'no second import');
    assert.deepEqual(out.mediaMap, err.detail.mediaMap);
  });

  test('a refused update keeps the post id and the new imports', async () => {
    const created = await wix.upsertPost(conn(), payload({ slug: 'refused-update', images: [], featuredImage: null }), ctx());
    const err = await rejectsWith(wix.upsertPost(conn(), payload({ remoteId: created.remoteId, slug: '', authorId: stranger }), ctx()), CODES.VALIDATION);
    assert.equal(err.detail.remoteId, created.remoteId);
    assert.equal(err.detail.editUrl, created.editUrl);
    assert.equal(Object.keys(err.detail.mediaMap).length, 2);
  });
});

describe('goLive', () => {
  test('publish endpoint, then the confirmed live URL', async () => {
    const d = await wix.upsertPost(conn(), payload({ slug: 'go-live', images: [], featuredImage: null }), ctx());
    assert.equal(d.remoteStatus, 'draft');
    fake.reset();
    const out = await wix.goLive(conn(), d.remoteId, ctx());
    assert.equal(calls('POST', `/blog/v3/draft-posts/${d.remoteId}/publish`).length, 1);
    assert.equal(out.remoteStatus, 'published');
    assert.equal(out.url, 'https://www.acme-runs.com/post/go-live');
  });

  test('publish endpoint wants an owner: falls back to UPDATE_PUBLISH with memberId', async () => {
    const d = await wix.upsertPost(conn(), payload({ slug: 'go-live-owner', images: [], featuredImage: null }), ctx());
    fake.state.publishNeedsMember = true;
    fake.reset();
    const out = await wix.goLive(conn(), d.remoteId, ctx());
    const patch = calls('PATCH', `/blog/v3/draft-posts/${d.remoteId}`)[0];
    assert.equal(patch.body.action, 'UPDATE_PUBLISH');
    assert.equal(patch.body.draftPost.memberId, fake.state.members[0].id);
    assert.equal(out.remoteStatus, 'published');
  });

  test('unknown post -> NOT_FOUND', async () => {
    await rejectsWith(wix.goLive(conn(), '00000000-0000-4000-8000-000000000001', ctx()), CODES.NOT_FOUND);
  });

  test('Get Post lags the publish: a retryable failure, and the retry only reads (no second publish)', async () => {
    const d = await wix.upsertPost(conn(), payload({ slug: 'go-live-lag', images: [], featuredImage: null }), ctx());
    fake.state.liveHiddenReads = 10;
    fake.reset();
    const err = await rejectsWith(wix.goLive(conn(), d.remoteId, ctx()), CODES.UPSTREAM);
    assert.equal(err.retryable, true);
    assert.equal(err.retryAfter, 60);
    assert.match(err.message, /The post does not show as live yet/);
    assert.equal(calls('POST', `/blog/v3/draft-posts/${d.remoteId}/publish`).length, 1);
    assert.equal(fake.state.drafts.get(d.remoteId).status, 'PUBLISHED', 'Wix took the publish');

    // Still lagging at the retry: Wix marks the draft PUBLISHED, so no second publish.
    await rejectsWith(wix.goLive(conn(), d.remoteId, ctx()), CODES.UPSTREAM);
    assert.equal(calls('POST', `/blog/v3/draft-posts/${d.remoteId}/publish`).length, 1);

    // The lag is over: the retry reads the live post and records its URL.
    fake.state.drafts.get(d.remoteId).liveHiddenLeft = 0;
    const out = await wix.goLive(conn(), d.remoteId, ctx());
    assert.equal(out.remoteStatus, 'published');
    assert.equal(out.url, 'https://www.acme-runs.com/post/go-live-lag');
    assert.equal(calls('POST', `/blog/v3/draft-posts/${d.remoteId}/publish`).length, 1, 'published once in all');
  });

  test('a post already live (published early in Wix) is read back, not published again', async () => {
    const d = await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'early-live', images: [], featuredImage: null }), ctx());
    fake.reset();
    const out = await wix.goLive(conn(), d.remoteId, ctx());
    assert.equal(out.url, 'https://www.acme-runs.com/post/early-live');
    assert.equal(calls('POST', /\/publish$/).length, 0);
    assert.equal(calls('PATCH', /draft-posts/).length, 0);
  });
});

describe('getStatus and findExisting', () => {
  test('getStatus: live, draft and missing', async () => {
    const live = await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'st-live', images: [], featuredImage: null }), ctx());
    const draft = await wix.upsertPost(conn(), payload({ slug: 'st-draft', images: [], featuredImage: null }), ctx());
    assert.deepEqual(await wix.getStatus(conn(), live.remoteId, ctx()), {
      exists: true, remoteStatus: 'published', url: 'https://www.acme-runs.com/post/st-live', editUrl: live.editUrl,
    });
    const ds = await wix.getStatus(conn(), draft.remoteId, ctx());
    assert.equal(ds.exists, true);
    assert.equal(ds.remoteStatus, 'draft');
    assert.equal(ds.url, null);
    const gone = await wix.getStatus(conn(), '00000000-0000-4000-8000-000000000002', ctx());
    assert.equal(gone.exists, false);
  });

  test('findExisting: by remoteId, by live slug, by draft title; null when nothing matches', async () => {
    const live = await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'fe-live', images: [], featuredImage: null }), ctx());
    const draft = await wix.upsertPost(conn(), payload({ title: 'Only a draft title', slug: 'fe-draft', images: [], featuredImage: null }), ctx());

    const byId = await wix.findExisting(conn(), { remoteId: live.remoteId }, ctx());
    assert.equal(byId.remoteStatus, 'published');
    assert.equal(byId.url, 'https://www.acme-runs.com/post/fe-live');

    const bySlug = await wix.findExisting(conn(), { slug: 'fe-live' }, ctx());
    assert.equal(bySlug.remoteId, live.remoteId);

    const byDraftSlug = await wix.findExisting(conn(), { slug: 'fe-draft' }, ctx());
    assert.equal(byDraftSlug.remoteId, draft.remoteId);
    assert.equal(byDraftSlug.remoteStatus, 'draft');

    const byTitle = await wix.findExisting(conn(), { title: 'Only a draft title' }, ctx());
    assert.equal(byTitle.remoteId, draft.remoteId);

    assert.equal(await wix.findExisting(conn(), { slug: 'nothing-here' }, ctx()), null);
    assert.equal(await wix.findExisting(conn(), { slug: 'fe-live', createdAfter: Date.now() + 60000 }, ctx()), null,
      'an older post with the same slug is not adopted');

    // An old draft of the site, edited since the first attempt, is not ours either.
    const old = fake.state.drafts.get(draft.remoteId);
    Object.assign(old, { createdDate: '2026-11-01T10:00:00.000Z', editedDate: new Date(Date.now() + 120000).toISOString() });
    assert.equal(await wix.findExisting(conn(), { slug: 'fe-draft', title: 'Only a draft title', createdAfter: Date.now() }, ctx()), null);
  });

  test('findExisting: createdAfterChecked only for a post Wix made at or after createdAfter', async () => {
    const createdAfter = Date.now() - 60000;
    // The first send created the post live, then its answer was lost.
    const live = await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'lost-live', images: [], featuredImage: null }), ctx());
    const bySlug = await wix.findExisting(conn(), { slug: 'lost-live', createdAfter }, ctx());
    assert.deepEqual([bySlug.remoteId, bySlug.remoteStatus, bySlug.createdAfterChecked], [live.remoteId, 'published', true]);
    // Get Post without createdDate (research 11, Get Post): the draft says when the post was made.
    delete fake.state.posts.get(live.remoteId).createdDate;
    fake.reset();
    const viaDraft = await wix.findExisting(conn(), { slug: 'lost-live', createdAfter }, ctx());
    assert.equal(viaDraft.createdAfterChecked, true);
    assert.equal(calls('GET', `/blog/v3/draft-posts/${live.remoteId}`).length, 1);
    // Found by our saved id, or looked up without createdAfter: no flag.
    assert.equal('createdAfterChecked' in await wix.findExisting(conn(), { remoteId: live.remoteId }, ctx()), false);
    assert.equal('createdAfterChecked' in await wix.findExisting(conn(), { slug: 'lost-live' }, ctx()), false);
    // An old post of the site that only went live after the first attempt:
    // made before it, so never ours. It is skipped like the other adapters
    // skip it (a refusal here would come back on every later send).
    fake.state.drafts.get(live.remoteId).createdDate = '2026-11-01T10:00:00.000Z';
    assert.equal(await wix.findExisting(conn(), { slug: 'lost-live', createdAfter }, ctx()), null);
    // When Wix does not say when it was made, it is returned, not vouched for (CORE leaves it alone).
    delete fake.state.drafts.get(live.remoteId).createdDate;
    const unknown = await wix.findExisting(conn(), { slug: 'lost-live', createdAfter }, ctx());
    assert.deepEqual([unknown.remoteId, 'createdAfterChecked' in unknown], [live.remoteId, false]);
    // A fresh draft found by its title.
    const draft = await wix.upsertPost(conn(), payload({ title: 'A lost draft', slug: 'lost-draft', images: [], featuredImage: null }), ctx());
    const byTitle = await wix.findExisting(conn(), { title: 'A lost draft', createdAfter }, ctx());
    assert.deepEqual([byTitle.remoteId, byTitle.createdAfterChecked], [draft.remoteId, true]);
  });

  test('findExisting: a post made after createdBefore (when the send last wrote) is found but not vouched for', async () => {
    const createdAfter = Date.now() - 60 * 60 * 1000;
    const createdBefore = new Date(Date.now() - 30 * 60 * 1000);
    // The client published their own copy after the interrupted send stopped writing.
    const theirs = await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'after-window', images: [], featuredImage: null }), ctx());
    const found = await wix.findExisting(conn(), { slug: 'after-window', createdAfter, createdBefore }, ctx());
    assert.deepEqual([found.remoteId, found.remoteStatus, 'createdAfterChecked' in found], [theirs.remoteId, 'published', false]);
    // Made inside the window: ours, vouched for (the live post and its draft agree).
    const inside = new Date(Date.now() - 45 * 60 * 1000).toISOString();
    fake.state.posts.get(theirs.remoteId).createdDate = inside;
    fake.state.drafts.get(theirs.remoteId).createdDate = inside;
    assert.equal((await wix.findExisting(conn(), { slug: 'after-window', createdAfter, createdBefore }, ctx())).createdAfterChecked, true);
    // A draft made after the window: found by its title, not vouched for.
    const late = await wix.upsertPost(conn(), payload({ title: 'A late draft', slug: 'late-draft', images: [], featuredImage: null }), ctx());
    const byTitle = await wix.findExisting(conn(), { title: 'A late draft', createdAfter, createdBefore }, ctx());
    assert.deepEqual([byTitle.remoteId, 'createdAfterChecked' in byTitle], [late.remoteId, false]);
  });

  test('findExisting: a draft Wix marks PUBLISHED is reported as live, with its live URL', async () => {
    fake.state.queryListsLive = true;
    const createdAfter = Date.now() - 60000;
    const live = await wix.upsertPost(conn(), payload({ mode: 'publish', title: 'Live by title', slug: 'live-by-title', images: [], featuredImage: null }), ctx());
    // Looked up by title only (the slug lookup has nothing to go on).
    const found = await wix.findExisting(conn(), { title: 'Live by title', createdAfter }, ctx());
    assert.deepEqual([found.remoteId, found.remoteStatus, found.url, found.createdAfterChecked], [live.remoteId, 'published', 'https://www.acme-runs.com/post/live-by-title', true]);
  });
});

describe('slow or failed create: no duplicates', () => {
  test('timeout after Wix saved the post: found by slug, not created twice', async () => {
    fake.setMode('slow_create');
    fake.state.createDelayMs = 500;
    wix.__setTestDeps({ writeTimeoutMs: 150 });
    const before = fake.state.drafts.size;
    const out = await wix.upsertPost(conn(), payload({ slug: 'slow-create', images: [], featuredImage: null }), ctx());
    assert.equal(fake.state.drafts.size, before + 1);
    assert.equal(out.remoteId, [...fake.state.drafts.values()].find((d) => d.seoSlug === 'slow-create').id);
    assert.equal(calls('POST', '/blog/v3/draft-posts').length, 1);
  });

  test('503 after Wix saved a live post: recovered, URL confirmed', async () => {
    fake.setMode('create_5xx_after_save');
    const out = await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'five-oh-three', images: [], featuredImage: null }), ctx());
    assert.equal(out.remoteStatus, 'published');
    assert.equal(out.url, 'https://www.acme-runs.com/post/five-oh-three');
    assert.equal(calls('POST', '/blog/v3/draft-posts').length, 1);
  });

  test('the write timeout is 90 s by default (Wix creates take 25-30 s)', () => {
    assert.equal(wix._internals.WRITE_TIMEOUT_MS, 90000);
    assert.equal(wix._internals.RATE_LIMIT_WAIT_S, 60);
  });
});

// ─── error classification ───────────────────────────────────────────────────

describe('error classification', () => {
  const cases = [
    ['unauthorized', CODES.AUTH_FAILED, 401],
    ['invalid_auth', CODES.AUTH_FAILED, 403],
    ['forbidden', CODES.FORBIDDEN, 403],
    ['not_found', CODES.NOT_FOUND, 404],
    ['validation', CODES.VALIDATION, 422],
    ['echo_secret', CODES.VALIDATION, 400],
    ['rate_limited', CODES.RATE_LIMITED, 429],
    ['rate_limited_bare', CODES.RATE_LIMITED, 429],
    ['server_error', CODES.UPSTREAM, 500],
    ['html_waf', CODES.BLOCKED, 403],
  ];
  for (const [mode, code, status] of cases) {
    test(`${mode} -> ${code}`, async () => {
      fake.setMode(mode);
      const err = await rejectsWith(wix.goLive(conn(), '00000000-0000-4000-8000-000000000003', ctx()), code);
      assert.equal(err.providerStatus, status);
      if (code === CODES.RATE_LIMITED) assert.equal(err.retryAfter, mode === 'rate_limited' ? 7 : 60);
      if (code === CODES.UPSTREAM || code === CODES.RATE_LIMITED) assert.equal(err.retryable, true);
      if (code === CODES.VALIDATION) assert.equal(err.retryable, false);
    });
  }

  test('a provider echo of the key never reaches any message (all methods)', async () => {
    fake.setMode('echo_secret');
    const key = fake.state.apiKey;
    const attempts = [
      () => wix.verify({ method: 'api_key', fields: { apiKey: key, siteId: fake.state.siteId } }),
      () => wix.listDestinations(conn(), ctx()),
      () => wix.upsertPost(conn(), payload(), ctx()),
      () => wix.getStatus(conn(), 'x1', ctx()),
      () => wix.findExisting(conn(), { slug: 'a' }, ctx()),
      () => wix.goLive(conn(), 'x2', ctx()),
    ];
    for (const run of attempts) {
      const err = await run().then(() => null, (e) => e);
      assert.ok(err, 'expected a failure');
      assert.ok(!leaks(err.message));
      assert.ok(!leaks(err.stack));
      assert.ok(!leaks(JSON.stringify(err.detail || {})));
    }
    const health = await wix.healthCheck(conn(), ctx());
    assert.ok(!leaks(JSON.stringify(health)));
  });

  test('POST_TITLE_REQUIRED -> VALIDATION with a plain sentence', async () => {
    const err = await rejectsWith(wix.upsertPost(conn(), payload({ mode: 'publish', title: '   ', slug: 'untitled', images: [], featuredImage: null }), ctx()), CODES.VALIDATION);
    assert.match(err.message, /post title/);
  });
});

// ─── contract drift and signals ─────────────────────────────────────────────

describe('contract drift', () => {
  test('verify: categories renamed -> UNEXPECTED_RESPONSE + drift signal', async () => {
    fake.setMode('contract_changed');
    await rejectsWith(wix.verify({ method: 'api_key', fields: { apiKey: fake.state.apiKey, siteId: fake.state.siteId } }), CODES.UNEXPECTED_RESPONSE);
    assert.ok(drifts.some((d) => d.provider === 'wix' && d.missing.includes('categories')));
  });

  test('upsert: converter document renamed -> UNEXPECTED_RESPONSE before any create', async () => {
    fake.setMode('contract_changed');
    await rejectsWith(wix.upsertPost(conn(), payload({ images: [], featuredImage: null }), ctx()), CODES.UNEXPECTED_RESPONSE);
    assert.ok(drifts.some((d) => d.missing.includes('document.nodes')));
    assert.equal(calls('POST', '/blog/v3/draft-posts').length, 0);
  });

  test('getStatus: post.url missing -> UNEXPECTED_RESPONSE', async () => {
    const live = await wix.upsertPost(conn(), payload({ mode: 'publish', slug: 'drift-url', images: [], featuredImage: null }), ctx());
    fake.setMode('contract_changed');
    await rejectsWith(wix.getStatus(conn(), live.remoteId, ctx()), CODES.UNEXPECTED_RESPONSE);
    assert.ok(drifts.some((d) => d.missing.some((m) => /post\.url/.test(m))));
  });
});

describe('signals', () => {
  test('every response goes through signals.capture; deprecation headers reach it', async () => {
    fake.setMode('deprecation');
    await wix.listDestinations(conn(), ctx());
    assert.ok(captured.length >= 3);
    for (const c of captured) {
      assert.equal(c.provider, 'wix');
      assert.equal(c.deprecation, '@1798761600');
      assert.equal(c.sunset, 'Thu, 01 Jul 2027 00:00:00 GMT');
      assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}/.test(c.endpoint), `endpoint carries an id: ${c.endpoint}`);
      assert.ok(!c.endpoint.includes('?'));
    }
  });

  test('endpoints for id paths are templates', async () => {
    await wix.getStatus(conn(), '00000000-0000-4000-8000-000000000004', ctx());
    assert.ok(captured.some((c) => c.endpoint === 'GET /blog/v3/posts/:id'));
    assert.ok(captured.some((c) => c.endpoint === 'GET /blog/v3/draft-posts/:id'));
  });
});

// ─── internals ──────────────────────────────────────────────────────────────

describe('internals', () => {
  test('splitHtml keeps every block and respects the limit', () => {
    const blocks = Array.from({ length: 50 }, (_, i) => `<p>${i} ${'a'.repeat(300)}</p>`);
    const chunks = wix._internals.splitHtml(blocks.join(''), 2000);
    assert.ok(chunks.length > 5);
    for (const c of chunks) assert.ok(c.length <= 2000);
    assert.equal(chunks.join(''), blocks.join(''));
  });

  test('local finalize replaces tokens and drops unknown ones', () => {
    const out = wix._internals.localFinalizeHtml('<figure><img src="sr-img:0" alt="a"></figure><img src="sr-img:1">', {
      'sr-img:0': { url: 'https://static.wixstatic.com/media/abc~mv2.png' },
      'sr-img:1': null,
    });
    assert.equal(out, '<figure><img src="https://static.wixstatic.com/media/abc~mv2.png" alt="a"></figure>');
  });

  test('fixRicosNodes drops external images and keeps Wix-owned ones', () => {
    const nodes = [
      { type: 'IMAGE', id: 'a', imageData: { image: { src: { url: 'https://evil.example/x.png' } } } },
      { type: 'IMAGE', id: 'a', imageData: { image: { src: { id: 'abc_123~mv2.png' }, width: 10, height: 10 } } },
      { type: 'PARAGRAPH', id: 'a', nodes: [] },
    ];
    const out = wix._internals.fixRicosNodes(nodes, []);
    assert.equal(out.dropped, 1);
    assert.equal(out.nodes.length, 2);
    assert.equal(new Set(out.nodes.map((n) => n.id)).size, 2);
  });

  test('readCredentials accepts a decrypted object and refuses empty ones', () => {
    const c = wix._internals.readCredentials({ creds: { apiKey: 'IST.k123456', siteId: 's' } });
    assert.equal(c.apiKey, 'IST.k123456');
    assert.throws(() => wix._internals.readCredentials({ credentials: {} }), (e) => e.code === CODES.AUTH_FAILED);
  });
});

function get(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
