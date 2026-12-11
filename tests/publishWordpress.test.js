/**
 * WordPress adapter against the fake WordPress site
 * (tests/helpers/publishFakes/wordpress.js, built from the research mock spec).
 *
 * The adapter reaches the fake through the http.js test seam
 * PUBLISH_TEST_HOST_MAP ({"wp.test": "127.0.0.1:<port>"}), so every request
 * goes through the real siteFetch over a real socket. No Mongo: signals are
 * asserted with spies on the signals module.
 */

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

process.env.NODE_ENV = 'test';
delete process.env.PUBLISH_TEST_ALLOW_LOOPBACK;

const fakeWp = require('./helpers/publishFakes/wordpress');

const [EDITOR, AUTHOR, CONTRIB, READER] = fakeWp.USERS;
const SITE = 'https://wp.test';

let fake;
let wp;
let signals;
let errors;
const seenErrors = [];

before(async () => {
  fake = await fakeWp.start();
  // Test seams first, then the modules that read them.
  process.env.PUBLISH_TEST_HOST_MAP = JSON.stringify(fake.hostMap);
  errors = require('../src/services/publish/errors');
  signals = require('../src/services/publish/signals');
  wp = require('../src/services/publish/providers/wordpress');
});

after(async () => {
  await fake.close();
  delete process.env.PUBLISH_TEST_HOST_MAP;
});

beforeEach(() => fake.reset());

// ─── helpers ──────────────────────────────────────────────────────────────

function sha256(b) {
  return crypto.createHash('sha256').update(b).digest('hex');
}

function conn(user = EDITOR, over = {}) {
  return {
    _id: 'conn-1',
    provider: 'wordpress',
    siteUrl: SITE,
    settings: { restRoot: `${SITE}/wp-json/`, adminUrl: SITE, uploadImages: true, ...(over.settings || {}) },
    credentials: { username: user.login, password: user.password },
    account: { id: String(user.id), wpUserId: user.id, ...(over.account || {}) },
    detected: { seoPluginId: 'yoast', companionPlugin: false, capabilities: {}, ...(over.detected || {}) },
  };
}

function makeCtx() {
  const c = {
    connectionId: 'conn-1',
    steps: [],
    remoteWrites: 0,
    log(step) { c.steps.push(step); },
    markRemoteWrite() { c.remoteWrites += 1; },
    saveCredentials() {},
    now: () => Date.now(),
  };
  return c;
}

function pngBytes() {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(64)]);
}

function image(token, alt, { bytes, skipped } = {}) {
  const b = bytes || pngBytes();
  return {
    token,
    alt,
    caption: '',
    resolve: async () => (skipped
      ? { bytes: null, mime: '', publicUrl: null, skipped, hash: null, filename: null }
      : { bytes: b, mime: 'image/png', filename: `${alt.toLowerCase().replace(/\s+/g, '-')}.png`, publicUrl: `https://app.suparank.test/api/b2-image/${token.replace(':', '-')}.png`, hash: sha256(b), skipped: null }),
  };
}

function payload(over = {}) {
  return {
    mode: 'draft',
    title: 'How to Choose an SEO Agency',
    slug: 'choose-seo-agency',
    html: '<h2>Why it matters</h2><p>Intro.</p><figure><img src="sr-img:1" alt="Checklist screenshot"><figcaption>Checklist</figcaption></figure><p>End.</p>',
    excerpt: 'A practical checklist.',
    seoTitle: 'Choose an SEO Agency (2027 Guide)',
    metaDescription: 'A practical 12-point checklist for picking an SEO partner.',
    focusKeyword: 'seo agency',
    language: 'en',
    images: [image('sr-img:1', 'Checklist screenshot')],
    featuredImage: image('sr-img:0', 'Team reviewing a report'),
    categories: ['12'],
    tags: [45, { name: 'local seo' }],
    authorId: null,
    mediaMap: {},
    options: {},
    ...over,
  };
}

async function rejects(promise, code) {
  let caught = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected a ${code} error`);
  seenErrors.push(caught);
  assert.equal(caught.name, 'PublishError', `got ${caught && caught.stack}`);
  assert.equal(caught.code, code, `got ${caught.code}: ${caught.message}`);
  assert.doesNotMatch(caught.message, /\u2014/, 'no em dash in user copy');
  return caught;
}

function spySignals() {
  const calls = { capture: [], drift: [] };
  const origCapture = signals.capture;
  const origDrift = signals.recordDrift;
  signals.capture = (provider, res, opts) => {
    calls.capture.push({ provider, status: res && res.status, headers: res && res.headers, opts });
    return origCapture(provider, res, opts);
  };
  signals.recordDrift = (provider, opts) => {
    calls.drift.push({ provider, opts });
    return origDrift(provider, opts);
  };
  calls.restore = () => {
    signals.capture = origCapture;
    signals.recordDrift = origDrift;
  };
  return calls;
}

function lastPost() {
  const posts = [...fake.state.posts.values()];
  return posts[posts.length - 1];
}

function restCalls(method, routeRe) {
  return fake.requests.filter((r) => r.method === method && r.route && routeRe.test(r.route));
}

/** Follows the authorize screen of the fake like a browser would. */
function visitAuthorize(authorizeUrl, decision = 'approve') {
  const u = new URL(authorizeUrl);
  u.searchParams.set('__mock_decision', decision);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: fake.port, path: `${u.pathname}${u.search}`, headers: { host: 'wp.test' } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || null }));
    });
    req.on('error', reject);
    req.end();
  });
}

// ─── meta ─────────────────────────────────────────────────────────────────

describe('adapter shape', () => {
  test('meta pins the API and the verified WordPress version', () => {
    assert.equal(wp.id, 'wordpress');
    assert.equal(wp.name, 'WordPress');
    assert.equal(wp.meta.apiVersion, 'wp/v2');
    assert.equal(wp.meta.verifiedUpTo, '7.2');
    assert.ok(wp.meta.apiLabel);
    assert.match(wp.meta.docsUrl, /^https:\/\/developer\.wordpress\.org\//);
    assert.match(wp.meta.changelogUrl, /^https:\/\//);
    assert.equal(wp.APP_ID, '4f6b3a52-9a0e-4d2b-8c1e-5b7f2d9e6a31');
  });

  test('auth methods: authorize_app redirect and app_password paste', () => {
    const byId = Object.fromEntries(wp.authMethods.map((m) => [m.id, m]));
    assert.equal(byId.authorize_app.kind, 'redirect');
    assert.equal(byId.authorize_app.available(), true);
    assert.equal(byId.app_password.kind, 'paste');
    assert.deepEqual(byId.app_password.fields.map((f) => f.name), ['siteUrl', 'username', 'password']);
    assert.equal(byId.app_password.fields.find((f) => f.name === 'password').secret, true);
    assert.equal(wp.capabilities.bodyImages, 'upload');
    assert.equal(wp.capabilities.seo, 'plugin');
  });

  test('site keys and REST URLs', () => {
    const { parseSite, siteKeyOf, restUrl } = wp._internals;
    assert.equal(parseSite('WP.test/'), 'https://wp.test');
    assert.equal(parseSite('https://WP.TEST/Blog/'), 'https://wp.test/Blog');
    assert.equal(parseSite('https://wp.test/wp-admin/post.php?x=1'), 'https://wp.test');
    assert.equal(siteKeyOf('https://wp.test/Blog'), 'wp.test/blog');
    assert.equal(restUrl('https://wp.test/wp-json/', 'wp/v2/posts', { per_page: 5 }), 'https://wp.test/wp-json/wp/v2/posts?per_page=5');
    const plain = new URL(restUrl('https://wp.test/?rest_route=/', 'wp/v2/posts', { per_page: 5 }));
    assert.equal(plain.searchParams.get('rest_route'), '/wp/v2/posts');
    assert.equal(plain.searchParams.get('per_page'), '5');
  });
});

// ─── verify ───────────────────────────────────────────────────────────────

describe('verify', () => {
  test('ok: discovers the REST root, reads the user, detects version and SEO plugin', async () => {
    const out = await wp.verify({ method: 'app_password', fields: { siteUrl: 'wp.test/', username: EDITOR.login, password: EDITOR.password.match(/.{4}/g).join(' ') } }, makeCtx());
    assert.equal(out.siteUrl, SITE);
    assert.equal(out.siteKey, 'wp.test');
    assert.equal(out.name, 'WP Test & Friends');
    assert.equal(out.settings.restRoot, `${SITE}/wp-json/`);
    assert.equal(out.settings.adminUrl, SITE);
    assert.deepEqual(out.credentials, { username: EDITOR.login, password: EDITOR.password });
    assert.equal(out.account.id, '7');
    assert.equal(out.account.label, 'SupaRank Publisher');
    assert.equal(out.detected.platformVersion, '7.2');
    assert.equal(out.detected.seoPlugin, 'Yoast SEO');
    assert.equal(out.detected.seoPluginId, 'yoast');
    assert.equal(out.detected.apiVersion, 'wp/v2');
    assert.equal(out.detected.companionPlugin, false);
    assert.equal(out.detected.capabilities.canPublish, true);
    assert.equal(out.detected.capabilities.canUpload, true);
    assert.equal(out.tokenExpiresAt, null);
    // users/me is read with context=edit and our Basic credential.
    const me = restCalls('GET', /^\/wp\/v2\/users\/me$/)[0];
    assert.equal(me.query.context, 'edit');
    assert.equal(me.auth, EDITOR.login);
  });

  test('ok with an email login and a contributor reports it cannot publish', async () => {
    const out = await wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: CONTRIB.email, password: CONTRIB.password } });
    assert.equal(out.account.username, CONTRIB.login);
    assert.equal(out.detected.capabilities.canPublish, false);
    assert.equal(out.detected.capabilities.canUpload, false);
  });

  test('plain permalinks: the Link header points at ?rest_route=/', async () => {
    fake.setMode('plain_permalinks');
    const out = await wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: EDITOR.login, password: EDITOR.password } });
    assert.equal(out.settings.restRoot, `${SITE}/?rest_route=/`);
    assert.ok(restCalls('GET', /^\/wp\/v2\/users\/me$/).every((r) => r.path === '/'));
  });

  test('companion plugin: version and SEO plugin come from its status route', async () => {
    fake.setSeo('rankmath', { companion: true });
    fake.state.generator = false;
    const out = await wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: EDITOR.login, password: EDITOR.password } });
    assert.equal(out.detected.companionPlugin, true);
    assert.equal(out.detected.seoPlugin, 'Rank Math');
    assert.equal(out.detected.seoPluginVersion, '1.0.0');
    assert.equal(out.detected.platformVersion, '7.2');
  });

  test('bad credentials -> AUTH_FAILED without the password in the error', async () => {
    const err = await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: EDITOR.login, password: 'ZZZZ ZZZZ ZZZZ ZZZZ ZZZZ ZZZZ' } }), errors.CODES.AUTH_FAILED);
    assert.equal(err.detail.wpCode, 'incorrect_password');
    assert.match(err.message, /username and application password/);
    await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: 'nobody', password: EDITOR.password } }), errors.CODES.AUTH_FAILED);
  });

  test('a stripped Authorization header -> AUTH_FAILED with the host hint', async () => {
    fake.setMode('strip_auth');
    const err = await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: EDITOR.login, password: EDITOR.password } }), errors.CODES.AUTH_FAILED);
    assert.match(err.message, /Authorization header/);
    assert.equal(err.detail.reason, 'not_logged_in');
  });

  test('missing permission: a subscriber cannot connect', async () => {
    await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: READER.login, password: READER.password } }), errors.CODES.FORBIDDEN);
    fake.setMode('forbidden');
    const err = await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: EDITOR.login, password: EDITOR.password } }), errors.CODES.FORBIDDEN);
    assert.match(err.message, /Author or Editor/);
  });

  test('refusals: https, password format, not WordPress, app passwords off', async () => {
    await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: 'http://wp.test', username: EDITOR.login, password: EDITOR.password } }), errors.CODES.HTTPS_REQUIRED);
    await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: EDITOR.login, password: 'my login password!' } }), errors.CODES.INVALID_CREDENTIALS_FORMAT);
    await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: 'not a url', username: EDITOR.login, password: EDITOR.password } }), errors.CODES.INVALID_SITE_URL);
    await rejects(wp.verify({ method: 'nope', fields: {} }), errors.CODES.INVALID_CREDENTIALS_FORMAT);
    fake.setMode('not_wordpress');
    await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: EDITOR.login, password: EDITOR.password } }), errors.CODES.NOT_WORDPRESS);
    fake.setMode('app_passwords_disabled');
    await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: EDITOR.login, password: EDITOR.password } }), errors.CODES.APP_PASSWORDS_DISABLED);
  });

  test('blocked, rate limited and broken sites are classified at connect time', async () => {
    fake.setMode('html_waf');
    await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: EDITOR.login, password: EDITOR.password } }), errors.CODES.BLOCKED);
    fake.setMode('rate_limited');
    const rl = await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: EDITOR.login, password: EDITOR.password } }), errors.CODES.RATE_LIMITED);
    assert.equal(rl.retryAfter, 30);
    fake.setMode('server_error');
    await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: EDITOR.login, password: EDITOR.password } }), errors.CODES.UPSTREAM);
    fake.setMode('basic_auth_protected');
    await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: EDITOR.login, password: EDITOR.password } }), errors.CODES.BLOCKED);
  });
});

// ─── authorize application flow ───────────────────────────────────────────

describe('authorizeApp', () => {
  const successUrl = 'https://app.suparank.test/api/publish/wordpress/callback?state=s1';
  const rejectUrl = 'https://app.suparank.test/api/publish/wordpress/callback?state=s1&rejected=1';

  test('begin builds the authorize URL; approve -> verify -> revoke deletes only our password', async () => {
    const out = await wp.authorizeApp.begin({ siteUrl: 'wp.test', appName: 'SupaRank', appId: wp.APP_ID, successUrl, rejectUrl }, makeCtx());
    assert.equal(out.siteUrl, SITE);
    assert.equal(out.restRoot, `${SITE}/wp-json/`);
    const u = new URL(out.authorizeUrl);
    assert.equal(`${u.origin}${u.pathname}`, `${SITE}/wp-admin/authorize-application.php`);
    assert.equal(u.searchParams.get('app_name'), 'SupaRank');
    assert.equal(u.searchParams.get('app_id'), wp.APP_ID);
    assert.equal(u.searchParams.get('success_url'), successUrl);
    assert.equal(u.searchParams.get('reject_url'), rejectUrl);

    const visit = await visitAuthorize(out.authorizeUrl, 'approve');
    assert.equal(visit.status, 302);
    const back = new URL(visit.location);
    assert.equal(back.searchParams.get('state'), 's1');
    const fields = { siteUrl: back.searchParams.get('site_url'), username: back.searchParams.get('user_login'), password: back.searchParams.get('password') };
    assert.match(fields.password, / /, 'WordPress sends the password in chunks');
    const verified = await wp.verify({ method: 'authorize_app', fields }, makeCtx());
    assert.equal(verified.account.appPasswordAppId, wp.APP_ID);
    assert.ok(verified.account.appPasswordUuid);

    const connected = { ...conn(EDITOR), credentials: verified.credentials, account: verified.account };
    const before = fake.state.appPasswords.length;
    assert.deepEqual(await wp.revoke(connected, makeCtx()), { revoked: true });
    assert.equal(fake.state.appPasswords.length, before - 1);
    // A password the user made by hand (another app id) is never deleted.
    assert.deepEqual(await wp.revoke(conn(EDITOR), makeCtx()), { revoked: false });
    assert.equal(fake.state.appPasswords.length, before - 1);
  });

  test('reject comes back to reject_url', async () => {
    const out = await wp.authorizeApp.begin({ siteUrl: SITE, successUrl, rejectUrl });
    const visit = await visitAuthorize(out.authorizeUrl, 'reject');
    assert.equal(visit.status, 302);
    assert.equal(new URL(visit.location).searchParams.get('rejected'), '1');
  });

  test('begin refuses: app passwords off, not WordPress, http, https not detected', async () => {
    fake.setMode('app_passwords_disabled');
    await rejects(wp.authorizeApp.begin({ siteUrl: SITE, successUrl }), errors.CODES.APP_PASSWORDS_DISABLED);
    fake.setMode('not_wordpress');
    await rejects(wp.authorizeApp.begin({ siteUrl: SITE, successUrl }), errors.CODES.NOT_WORDPRESS);
    fake.setMode('ok');
    await rejects(wp.authorizeApp.begin({ siteUrl: 'http://wp.test', successUrl }), errors.CODES.HTTPS_REQUIRED);
    fake.setMode('insecure');
    await rejects(wp.authorizeApp.begin({ siteUrl: SITE, successUrl }), errors.CODES.HTTPS_REQUIRED);
  });
});

// ─── destinations ─────────────────────────────────────────────────────────

describe('listDestinations', () => {
  test('categories, tags and authors as ids and names', async () => {
    const d = await wp.listDestinations(conn(EDITOR), makeCtx());
    assert.deepEqual(d.categories, [{ id: '12', name: 'Guides' }, { id: '1', name: 'Uncategorized' }]);
    assert.deepEqual(d.tags.map((t) => t.name).sort(), ['agency', 'seo']);
    assert.ok(d.authors.some((a) => a.id === '7' && a.name === 'SupaRank Publisher'));
    assert.ok(d.authors.every((a) => Object.keys(a).join() === 'id,name'));
  });

  test('a user who may not list authors gets themselves', async () => {
    fake.setMode('forbidden');
    fake.inject({ method: 'GET', route: '/wp/v2/categories', status: 200, json: [] });
    fake.inject({ method: 'GET', route: '/wp/v2/tags', status: 200, json: [] });
    const d = await wp.listDestinations(conn(EDITOR), makeCtx());
    assert.deepEqual(d.authors, [{ id: '7', name: 'SupaRank Publisher' }]);
  });
});

// ─── create, publish, update ──────────────────────────────────────────────

describe('upsertPost', () => {
  test('create draft: draft first, images uploaded with alt text, tokens replaced, Yoast SEO written', async () => {
    const ctx = makeCtx();
    const out = await wp.upsertPost(conn(EDITOR), payload(), ctx);
    assert.equal(out.remoteStatus, 'draft');
    assert.equal(out.url, null);
    assert.equal(out.editUrl, `${SITE}/wp-admin/post.php?post=${out.remoteId}&action=edit`);
    assert.equal(out.slug, 'choose-seo-agency');
    assert.deepEqual(out.warnings, []);
    assert.equal(ctx.remoteWrites, 1);

    const post = fake.state.posts.get(Number(out.remoteId));
    assert.equal(post.status, 'draft');
    assert.equal(post.title, 'How to Choose an SEO Agency');
    assert.equal(post.excerpt, 'A practical checklist.');
    assert.deepEqual(post.categories, [12]);
    const localSeo = fake.state.tags.find((t) => t.name === 'local seo');
    assert.ok(localSeo, 'tag created by name');
    assert.deepEqual(post.tags.sort(), [45, localSeo.id].sort());

    // Two uploads (featured + body), raw bytes with Content-Disposition, then alt text.
    const uploads = restCalls('POST', /^\/wp\/v2\/media$/);
    assert.equal(uploads.length, 2);
    for (const u of uploads) {
      assert.equal(u.contentType, 'image/png');
      assert.match(u.contentDisposition, /^attachment; filename="[a-z0-9._-]+\.png"$/);
    }
    const media = [...fake.state.media.values()];
    assert.deepEqual(media.map((m) => m.alt_text).sort(), ['Checklist screenshot', 'Team reviewing a report']);
    const featured = media.find((m) => m.alt_text === 'Team reviewing a report');
    const body = media.find((m) => m.alt_text === 'Checklist screenshot');
    assert.equal(post.featured_media, featured.id);
    assert.ok(post.content.includes(`src="${body.source_url}"`), post.content);
    assert.ok(post.content.includes(`wp-image-${body.id}`), post.content);
    assert.ok(!post.content.includes('sr-img:'));

    // D13: SEO through Yoast's registered core meta.
    assert.equal(post.meta._yoast_wpseo_title, 'Choose an SEO Agency (2027 Guide)');
    assert.equal(post.meta._yoast_wpseo_metadesc, 'A practical 12-point checklist for picking an SEO partner.');
    assert.equal(post.meta._yoast_wpseo_focuskw, 'seo agency');

    // mediaMap: sha256 of bytes -> { remoteId, url }.
    assert.equal(Object.keys(out.mediaMap).length, 2);
    assert.ok(Object.values(out.mediaMap).every((m) => /^\d+$/.test(m.remoteId) && m.url.startsWith(`${SITE}/wp-content/uploads/`)));
  });

  test('publish live: created as draft, SEO before the flip, exact live URL from the re-read link', async () => {
    const out = await wp.upsertPost(conn(EDITOR), payload({ mode: 'publish' }), makeCtx());
    assert.equal(out.remoteStatus, 'published');
    assert.equal(out.url, `${SITE}/blog/choose-seo-agency/`);
    const writes = restCalls('POST', /^\/wp\/v2\/posts(\/\d+)?$/);
    assert.equal(writes[0].json.status, 'draft', 'created as a draft');
    const seoAt = writes.findIndex((w) => w.json && w.json.meta);
    const liveAt = writes.findIndex((w) => w.json && w.json.status === 'publish');
    assert.ok(seoAt > 0 && liveAt > seoAt, 'SEO fields are written before the post goes live');
    const reads = restCalls('GET', /^\/wp\/v2\/posts\/\d+$/);
    assert.ok(reads.length >= 1 && reads[reads.length - 1].query.context === 'edit', 'the post is read back');
    assert.equal(lastPost().status, 'publish');
  });

  test('publish with plain permalinks records the ?p= link WordPress reports', async () => {
    fake.setMode('plain_permalinks');
    const c = conn(EDITOR, { settings: { restRoot: `${SITE}/?rest_route=/` } });
    const out = await wp.upsertPost(c, payload({ mode: 'publish' }), makeCtx());
    assert.equal(out.url, `${SITE}/?p=${out.remoteId}`);
  });

  test('update: same remote post, media reused through mediaMap, live status kept', async () => {
    const featured = image('sr-img:0', 'Team reviewing a report');
    const body = image('sr-img:1', 'Checklist screenshot');
    const first = await wp.upsertPost(conn(EDITOR), payload({ mode: 'publish', featuredImage: featured, images: [body] }), makeCtx());
    fake.clearRequests();
    const ctx = makeCtx();
    const second = await wp.upsertPost(conn(EDITOR), payload({
      mode: 'draft',
      remoteId: first.remoteId,
      mediaMap: first.mediaMap,
      title: 'How to Choose an SEO Agency (updated)',
      featuredImage: featured,
      images: [body],
    }), ctx);
    assert.equal(second.remoteId, first.remoteId);
    assert.equal(second.remoteStatus, 'published');
    assert.equal(second.url, first.url);
    assert.equal(ctx.remoteWrites, 0, 'an update is not a create');
    assert.equal(restCalls('POST', /^\/wp\/v2\/media$/).length, 0, 'no second upload');
    assert.deepEqual(second.mediaMap, first.mediaMap);
    assert.ok(second.warnings.includes('The post is already live on the site, so it stays live.'));
    assert.equal(fake.state.posts.get(Number(first.remoteId)).title, 'How to Choose an SEO Agency (updated)');
    assert.equal(fake.state.posts.size, 1);
  });

  test('update of a post trashed or deleted on the site -> NOT_FOUND before any write (CORE sends a new post with the create fields)', async () => {
    const first = await wp.upsertPost(conn(EDITOR), payload(), makeCtx());
    fake.state.posts.get(Number(first.remoteId)).status = 'trash';
    fake.clearRequests();
    const ctx = makeCtx();
    // What CORE sends for an update nobody picked terms for.
    const update = payload({ remoteId: first.remoteId, slug: '', categories: [], tags: [], authorId: null, mediaMap: first.mediaMap });
    const err = await rejects(wp.upsertPost(conn(EDITOR), update, ctx), errors.CODES.NOT_FOUND);
    assert.equal(err.detail.reason, 'post_gone');
    assert.equal(err.detail.remoteId, undefined, 'no post to keep');
    assert.deepEqual(fake.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.route}`), [], 'nothing written');
    assert.equal(ctx.remoteWrites, 0);
    assert.equal(await wp.getStatus(conn(EDITOR), first.remoteId, makeCtx()).then((st) => st.exists), false, 'getStatus agrees, so CORE sends it again');
    fake.state.posts.delete(Number(first.remoteId));
    await rejects(wp.upsertPost(conn(EDITOR), update, makeCtx()), errors.CODES.NOT_FOUND);
    assert.equal(fake.state.posts.size, 0, 'no post was made with the update fields');
  });

  test('a contributor cannot publish: FORBIDDEN, and the saved draft id travels on the error', async () => {
    const err = await rejects(wp.upsertPost(conn(CONTRIB), payload({ mode: 'publish', featuredImage: null, images: [], html: '<p>Hi</p>' }), makeCtx()), errors.CODES.FORBIDDEN);
    assert.match(err.message, /saved as a draft/);
    assert.ok(err.detail.remoteId);
    assert.equal(fake.state.posts.get(Number(err.detail.remoteId)).status, 'draft');
  });

  test('author role: kses removes iframes (warning) and another author is not set', async () => {
    const c = conn(AUTHOR, { detected: { capabilities: { canEditOthers: false } } });
    const out = await wp.upsertPost(c, payload({
      html: '<p>Watch:</p><iframe src="https://www.youtube.com/embed/x"></iframe>',
      images: [],
      authorId: '7',
    }), makeCtx());
    assert.ok(out.warnings.some((w) => /embedded videos/.test(w)), out.warnings.join(' | '));
    assert.ok(out.warnings.some((w) => /another author/.test(w)));
    assert.equal(fake.state.posts.get(Number(out.remoteId)).author, AUTHOR.id);
  });
});

describe('goLive, getStatus, findExisting', () => {
  test('goLive publishes a draft and returns the live URL', async () => {
    const draft = await wp.upsertPost(conn(EDITOR), payload(), makeCtx());
    const live = await wp.goLive(conn(EDITOR), draft.remoteId, makeCtx());
    assert.equal(live.remoteId, draft.remoteId);
    assert.equal(live.remoteStatus, 'published');
    assert.equal(live.url, `${SITE}/blog/choose-seo-agency/`);
    // Already live: no second write.
    fake.clearRequests();
    const again = await wp.goLive(conn(EDITOR), draft.remoteId, makeCtx());
    assert.equal(again.url, live.url);
    assert.equal(restCalls('POST', /^\/wp\/v2\/posts\/\d+$/).length, 0);
  });

  test('goLive on a missing post -> NOT_FOUND', async () => {
    await rejects(wp.goLive(conn(EDITOR), '999999', makeCtx()), errors.CODES.NOT_FOUND);
  });

  test('getStatus: draft, published, missing, trashed', async () => {
    const draft = await wp.upsertPost(conn(EDITOR), payload(), makeCtx());
    let st = await wp.getStatus(conn(EDITOR), draft.remoteId, makeCtx());
    assert.deepEqual(st, { exists: true, remoteStatus: 'draft', url: null, editUrl: `${SITE}/wp-admin/post.php?post=${draft.remoteId}&action=edit` });
    await wp.goLive(conn(EDITOR), draft.remoteId, makeCtx());
    st = await wp.getStatus(conn(EDITOR), draft.remoteId, makeCtx());
    assert.equal(st.remoteStatus, 'published');
    assert.equal(st.url, `${SITE}/blog/choose-seo-agency/`);
    fake.state.posts.get(Number(draft.remoteId)).status = 'trash';
    st = await wp.getStatus(conn(EDITOR), draft.remoteId, makeCtx());
    assert.equal(st.exists, false);
    st = await wp.getStatus(conn(EDITOR), '424242', makeCtx());
    assert.deepEqual(st, { exists: false, remoteStatus: 'unknown', url: null, editUrl: null });
  });

  test('findExisting by remote id and by slug; another author\'s post is not ours', async () => {
    const createdAfter = new Date(Date.now() - 60 * 1000);
    const out = await wp.upsertPost(conn(EDITOR), payload({ mode: 'publish' }), makeCtx());
    const byId = await wp.findExisting(conn(EDITOR), { remoteId: out.remoteId }, makeCtx());
    assert.deepEqual(byId, { remoteId: out.remoteId, remoteStatus: 'published', url: out.url, editUrl: out.editUrl });
    const bySlug = await wp.findExisting(conn(EDITOR), { slug: 'choose-seo-agency', createdAfter }, makeCtx());
    assert.equal(bySlug.remoteId, out.remoteId);
    assert.equal(await wp.findExisting(conn(EDITOR), { slug: 'no-such-post', createdAfter }, makeCtx()), null);
    // An Author can only create posts as themselves: an Editor's post is not theirs.
    const asAuthor = conn(AUTHOR, { detected: { capabilities: { canEditOthers: false } } });
    assert.equal(await wp.findExisting(asAuthor, { slug: 'choose-seo-agency', createdAfter }, makeCtx()), null);
  });

  test('findExisting never adopts an older post that shares the slug (a retry cannot overwrite it)', async () => {
    // The admin published "best-crm-2026" by hand last month.
    const old = await wp.upsertPost(conn(EDITOR), payload({ mode: 'publish', slug: 'best-crm-2026', title: 'Best CRM 2026', images: [], featuredImage: null, html: '<p>Their own post.</p>' }), makeCtx());
    const oldPost = fake.state.posts.get(Number(old.remoteId));
    Object.assign(oldPost, { date_gmt: '2026-11-01T10:00:00', date: '2026-11-01T10:00:00' });
    const createdAfter = new Date(Date.now() - 60 * 1000);

    // The first send failed before the create: nothing of ours is on the site.
    assert.equal(await wp.findExisting(conn(EDITOR), { slug: 'best-crm-2026', createdAfter }, makeCtx()), null);
    // No createdAfter: no slug match is adopted at all.
    assert.equal(await wp.findExisting(conn(EDITOR), { slug: 'best-crm-2026' }, makeCtx()), null);

    // The first send created our draft, then lost the answer. WordPress keeps
    // the requested slug on a draft, so both posts share it: ours is found.
    const ours = await wp.upsertPost(conn(EDITOR), payload({ slug: 'best-crm-2026', title: 'Best CRM 2026', images: [], featuredImage: null, html: '<p>Our article.</p>' }), makeCtx());
    assert.equal(fake.state.posts.get(Number(ours.remoteId)).slug, 'best-crm-2026', 'a draft keeps the slug it asked for');
    const found = await wp.findExisting(conn(EDITOR), { slug: 'best-crm-2026', createdAfter }, makeCtx());
    assert.equal(found.remoteId, ours.remoteId);
    assert.equal(found.remoteStatus, 'draft');
    const listed = restCalls('GET', /^\/wp\/v2\/posts$/).pop();
    assert.ok(['date_gmt', 'modified_gmt'].every((f) => listed.query._fields.split(',').includes(f)));
    assert.equal(oldPost.content, '<p>Their own post.</p>', 'the site\'s post was never written');

    // An old post the site scheduled in WordPress carries a future date_gmt:
    // its old modified_gmt still marks it as not ours.
    const sched = await wp.upsertPost(conn(EDITOR), payload({ slug: 'launch-notes', images: [], featuredImage: null, html: '<p>Scheduled by the site.</p>' }), makeCtx());
    Object.assign(fake.state.posts.get(Number(sched.remoteId)), { status: 'future', date_gmt: '2027-06-01T09:00:00', modified_gmt: '2026-10-15T08:00:00' });
    assert.equal(await wp.findExisting(conn(EDITOR), { slug: 'launch-notes', createdAfter }, makeCtx()), null);

    // Published, our post gets the suffix; the live post keeps its slug.
    const live = await wp.goLive(conn(EDITOR), ours.remoteId, makeCtx());
    assert.equal(live.url, `${SITE}/blog/best-crm-2026-2/`);
    assert.equal(oldPost.slug, 'best-crm-2026');
  });

  test('findExisting finds our post when the job picked another author', async () => {
    const createdAfter = new Date(Date.now() - 60 * 1000);
    // An Editor connection publishes as the Author user.
    const ours = await wp.upsertPost(conn(EDITOR), payload({ slug: 'guest-author-post', authorId: String(AUTHOR.id), images: [], featuredImage: null, html: '<p>x</p>' }), makeCtx());
    assert.equal(fake.state.posts.get(Number(ours.remoteId)).author, AUTHOR.id);
    const found = await wp.findExisting(conn(EDITOR, { detected: { capabilities: { canEditOthers: true } } }), { slug: 'guest-author-post', createdAfter }, makeCtx());
    assert.equal(found && found.remoteId, ours.remoteId);
  });

  test('the fake lists posts newest first and keeps draft slugs as asked, like core', async () => {
    const b = await wp.upsertPost(conn(EDITOR), payload({ slug: 'same-slug', images: [], featuredImage: null, html: '<p>b</p>' }), makeCtx());
    const a = await wp.upsertPost(conn(EDITOR), payload({ slug: 'same-slug', images: [], featuredImage: null, html: '<p>a</p>' }), makeCtx());
    // `a` was made second but is dated earlier: newest first means `b` first.
    fake.state.posts.get(Number(a.remoteId)).date_gmt = '2026-11-01T10:00:00';
    assert.deepEqual([a, b].map((x) => fake.state.posts.get(Number(x.remoteId)).slug), ['same-slug', 'same-slug']);
    const found = await wp.findExisting(conn(EDITOR), { slug: 'same-slug', createdAfter: new Date(0) }, makeCtx());
    assert.equal(found.remoteId, b.remoteId);
    const listed = restCalls('GET', /^\/wp\/v2\/posts$/).pop();
    assert.deepEqual([listed.query.orderby, listed.query.order], ['date', 'desc']);
  });

  test('a slug match newer than createdAfter says createdAfterChecked (our live post); an older one is not returned', async () => {
    const createdAfter = new Date(Date.now() - 60 * 1000);
    // The first send created the post live, then its answer was lost.
    const ours = await wp.upsertPost(conn(EDITOR), payload({ mode: 'publish', slug: 'lost-answer', images: [], featuredImage: null, html: '<p>Ours.</p>' }), makeCtx());
    const found = await wp.findExisting(conn(EDITOR), { slug: 'lost-answer', createdAfter }, makeCtx());
    assert.deepEqual([found.remoteId, found.remoteStatus, found.createdAfterChecked], [ours.remoteId, 'published', true]);
    // Found by our saved id: nothing was checked, so no flag.
    const byId = await wp.findExisting(conn(EDITOR), { remoteId: ours.remoteId, slug: 'lost-answer', createdAfter }, makeCtx());
    assert.equal(byId.remoteId, ours.remoteId);
    assert.equal('createdAfterChecked' in byId, false);
    // Older than the first attempt: the site's post, never returned.
    Object.assign(fake.state.posts.get(Number(ours.remoteId)), { date_gmt: '2026-11-01T10:00:00', modified_gmt: '2026-11-01T10:00:00' });
    assert.equal(await wp.findExisting(conn(EDITOR), { slug: 'lost-answer', createdAfter }, makeCtx()), null);
  });

  test('a slug match dated after createdBefore (when the send last wrote) is not vouched for; one from inside the window comes first', async () => {
    const now = Date.now();
    const gmt = (ms) => new Date(ms).toISOString().slice(0, 19);
    const window = { createdAfter: new Date(now - 60 * 60 * 1000), createdBefore: new Date(now - 30 * 60 * 1000) };
    const base = { slug: 'window-post', images: [], featuredImage: null, html: '<p>x</p>' };
    // The client's own live copy, published after the interrupted send stopped writing.
    const theirs = await wp.upsertPost(conn(EDITOR), payload({ ...base, mode: 'publish', title: 'Their copy' }), makeCtx());
    Object.assign(fake.state.posts.get(Number(theirs.remoteId)), { date_gmt: gmt(now - 5 * 60 * 1000), modified_gmt: gmt(now - 5 * 60 * 1000) });
    let found = await wp.findExisting(conn(EDITOR), { slug: 'window-post', ...window }, makeCtx());
    assert.deepEqual([found.remoteId, found.remoteStatus, 'createdAfterChecked' in found], [theirs.remoteId, 'published', false], 'CORE leaves a live one alone');
    // Our draft from inside the window shares the slug: it comes first, vouched for.
    const ours = await wp.upsertPost(conn(EDITOR), payload({ ...base, title: 'Our article' }), makeCtx());
    Object.assign(fake.state.posts.get(Number(ours.remoteId)), { date_gmt: gmt(now - 50 * 60 * 1000), modified_gmt: gmt(now - 50 * 60 * 1000) });
    found = await wp.findExisting(conn(EDITOR), { slug: 'window-post', ...window }, makeCtx());
    assert.deepEqual([found.remoteId, found.createdAfterChecked], [ours.remoteId, true]);
    // Without createdBefore the window has no end (as before).
    found = await wp.findExisting(conn(EDITOR), { slug: 'window-post', createdAfter: window.createdAfter }, makeCtx());
    assert.equal(found.createdAfterChecked, true);
  });
});

describe('errors after the uploads, and updates', () => {
  const failure = { code: 'internal_server_error', message: 'There has been a critical error on this website.', data: { status: 500 } };

  test('a failure after the create carries the post and the media map; the retry reuses the uploads', async () => {
    const featured = image('sr-img:0', 'Team reviewing a report');
    const body = image('sr-img:1', 'Checklist screenshot');
    // The SEO write and the publish flip both fail after the post exists.
    fake.inject({ method: 'POST', route: /^\/wp\/v2\/posts\/\d+$/, status: 500, json: failure, times: 2 });
    const err = await rejects(wp.upsertPost(conn(EDITOR), payload({ mode: 'publish', featuredImage: featured, images: [body] }), makeCtx()), errors.CODES.UPSTREAM);
    assert.ok(fake.state.posts.has(Number(err.detail.remoteId)));
    assert.equal(err.remoteId, err.detail.remoteId);
    assert.equal(err.detail.editUrl, `${SITE}/wp-admin/post.php?post=${err.detail.remoteId}&action=edit`);
    assert.equal(Object.keys(err.detail.mediaMap).length, 2, 'both uploads travel on the error');
    assert.equal(fake.state.media.size, 2);

    fake.clearRequests();
    const out = await wp.upsertPost(conn(EDITOR), payload({
      mode: 'publish', remoteId: err.detail.remoteId, mediaMap: err.detail.mediaMap, featuredImage: featured, images: [body],
    }), makeCtx());
    assert.equal(out.remoteId, err.detail.remoteId);
    assert.equal(out.remoteStatus, 'published');
    assert.equal(restCalls('POST', /^\/wp\/v2\/media$/).length, 0, 'no second upload');
    assert.equal(fake.state.media.size, 2);
    assert.equal(fake.state.posts.size, 1);
  });

  test('a create that fails after the uploads carries the media map, and no post id', async () => {
    fake.inject({ method: 'POST', route: '/wp/v2/posts', status: 500, json: failure });
    const err = await rejects(wp.upsertPost(conn(EDITOR), payload(), makeCtx()), errors.CODES.UPSTREAM);
    assert.equal(fake.state.posts.size, 0);
    assert.equal(err.detail.remoteId, undefined);
    assert.equal(Object.keys(err.detail.mediaMap).length, 2);
  });

  test('a failed update keeps the post id and the media map so far (earlier uploads included)', async () => {
    const body = image('sr-img:1', 'Checklist screenshot');
    const first = await wp.upsertPost(conn(EDITOR), payload({ featuredImage: null, images: [body] }), makeCtx());
    fake.inject({ method: 'POST', route: new RegExp(`^/wp/v2/posts/${first.remoteId}$`), status: 500, json: failure });
    const err = await rejects(wp.upsertPost(conn(EDITOR), payload({
      remoteId: first.remoteId, mediaMap: first.mediaMap, images: [body], featuredImage: image('sr-img:0', 'New hero'),
    }), makeCtx()), errors.CODES.UPSTREAM);
    assert.equal(err.detail.remoteId, first.remoteId);
    assert.equal(Object.keys(err.detail.mediaMap).length, 2, 'the earlier upload and the new one');
    for (const [k, v] of Object.entries(first.mediaMap)) assert.deepEqual(err.detail.mediaMap[k], v);
  });

  test('an update leaves the slug, terms and author alone unless the person changed them', async () => {
    const created = await wp.upsertPost(conn(EDITOR), payload({ authorId: String(AUTHOR.id), images: [], featuredImage: null, html: '<p>One.</p>' }), makeCtx());
    const post = fake.state.posts.get(Number(created.remoteId));
    const tags = [...post.tags];
    assert.deepEqual([post.slug, post.categories, post.author], ['choose-seo-agency', [12], AUTHOR.id], 'a new post gets its slug, terms and author');
    assert.equal(tags.length, 2);

    const lean = { images: [], featuredImage: null, remoteId: created.remoteId, slug: '' };
    fake.clearRequests();
    await wp.upsertPost(conn(EDITOR), payload({ ...lean, categories: null, tags: null, authorId: null, html: '<p>Two.</p>' }), makeCtx());
    // An empty list is not a request to clear: WordPress would fall back to Uncategorized.
    await wp.upsertPost(conn(EDITOR), payload({ ...lean, categories: [], tags: [], authorId: '', html: '<p>Three.</p>' }), makeCtx());
    const writes = restCalls('POST', new RegExp(`^/wp/v2/posts/${created.remoteId}$`)).filter((r) => r.json && typeof r.json.content === 'string');
    assert.equal(writes.length, 2);
    for (const w of writes) {
      for (const k of ['slug', 'categories', 'tags', 'author']) assert.equal(k in w.json, false, `${k} is not sent on update`);
    }
    assert.deepEqual([post.slug, post.categories, post.tags, post.author, post.content], ['choose-seo-agency', [12], tags, AUTHOR.id, '<p>Three.</p>']);

    // A slug or terms the person picked are sent.
    await wp.upsertPost(conn(EDITOR), payload({ ...lean, slug: 'renamed-post', categories: ['1'], tags: [46], html: '<p>Four.</p>' }), makeCtx());
    assert.deepEqual([post.slug, post.categories, post.tags], ['renamed-post', [1], [46]]);
  });
});

// ─── SEO plugins (D13) ────────────────────────────────────────────────────

describe('SEO fields per plugin', () => {
  test('Rank Math: rankmath/v1/updateMeta with the post id, never 0', async () => {
    fake.setSeo('rankmath');
    const out = await wp.upsertPost(conn(EDITOR), payload({ images: [], featuredImage: null, html: '<p>x</p>' }), makeCtx());
    const call = restCalls('POST', /^\/rankmath\/v1\/updateMeta$/)[0];
    assert.equal(call.json.objectType, 'post');
    assert.equal(call.json.objectID, Number(out.remoteId));
    const post = fake.state.posts.get(Number(out.remoteId));
    assert.equal(post.meta.rank_math_title, 'Choose an SEO Agency (2027 Guide)');
    assert.equal(post.meta.rank_math_focus_keyword, 'seo agency');
    assert.equal(fake.state.homepageSeo, null);
    assert.deepEqual(out.warnings, []);
  });

  test('Rank Math not set up (route gone): warning, publish still succeeds', async () => {
    fake.setSeo('rankmath');
    fake.inject({ method: 'POST', route: '/rankmath/v1/updateMeta', status: 404, json: { code: 'rest_no_route', message: 'No route was found matching the URL and request method.', data: { status: 404 } } });
    const out = await wp.upsertPost(conn(EDITOR), payload({ mode: 'publish', images: [], featuredImage: null, html: '<p>x</p>' }), makeCtx());
    assert.equal(out.remoteStatus, 'published');
    assert.ok(out.warnings.some((w) => /Rank Math is not set up/.test(w)));
  });

  test('All in One SEO: aioseo_meta_data, read back', async () => {
    fake.setSeo('aioseo');
    const out = await wp.upsertPost(conn(EDITOR), payload({ images: [], featuredImage: null, html: '<p>x</p>' }), makeCtx());
    const post = fake.state.posts.get(Number(out.remoteId));
    assert.deepEqual(post.aioseo, { title: 'Choose an SEO Agency (2027 Guide)', description: 'A practical 12-point checklist for picking an SEO partner.', focus_keyword: 'seo agency' });
    assert.deepEqual(out.warnings, []);
  });

  test('SEOPress: core meta keys', async () => {
    fake.setSeo('seopress');
    const out = await wp.upsertPost(conn(EDITOR), payload({ images: [], featuredImage: null, html: '<p>x</p>' }), makeCtx());
    const post = fake.state.posts.get(Number(out.remoteId));
    assert.equal(post.meta._seopress_titles_title, 'Choose an SEO Agency (2027 Guide)');
    assert.equal(post.meta._seopress_analysis_target_kw, 'seo agency');
    assert.deepEqual(out.warnings, []);
  });

  test('old Yoast (keys not registered for REST): warning, nothing silently lost', async () => {
    fake.setSeo('yoast_old');
    const out = await wp.upsertPost(conn(EDITOR), payload({ images: [], featuredImage: null, html: '<p>x</p>' }), makeCtx());
    assert.ok(out.warnings.some((w) => /Yoast SEO did not let us set the SEO title and meta description and focus keyword/.test(w)), out.warnings.join(' | '));
  });

  test('a value WordPress drops silently is caught by the read back', async () => {
    // OPTIONS cannot be read, so we send blind; the key is not registered.
    fake.setSeo('yoast_old');
    fake.inject({ method: 'OPTIONS', route: '/wp/v2/posts', status: 403, json: { code: 'rest_forbidden', message: 'Sorry, you are not allowed to do that.', data: { status: 403 } } });
    const out = await wp.upsertPost(conn(EDITOR), payload({ images: [], featuredImage: null, html: '<p>x</p>' }), makeCtx());
    assert.ok(out.warnings.some((w) => /Yoast SEO did not keep the SEO title/.test(w)), out.warnings.join(' | '));
  });

  test('The SEO Framework: needs the companion; with it, core meta plus no-blogname flag', async () => {
    fake.setSeo('tsf');
    fake.state.injections.push({ method: 'GET', route: '/', status: 200, json: { namespaces: ['wp/v2', 'autodescription'] }, times: 1 });
    let out = await wp.upsertPost(conn(EDITOR), payload({ images: [], featuredImage: null, html: '<p>x</p>' }), makeCtx());
    assert.ok(out.warnings.some((w) => /SupaRank Connector/.test(w)));
    fake.setSeo('tsf', { companion: true });
    out = await wp.upsertPost(conn(EDITOR), payload({ slug: 'tsf-two', images: [], featuredImage: null, html: '<p>x</p>' }), makeCtx());
    const post = fake.state.posts.get(Number(out.remoteId));
    assert.equal(post.meta._genesis_title, 'Choose an SEO Agency (2027 Guide)');
    assert.equal(post.meta._tsf_title_no_blogname, '1');
    assert.deepEqual(out.warnings, []);
  });

  test('no SEO plugin: one plain warning', async () => {
    fake.setSeo('none');
    const out = await wp.upsertPost(conn(EDITOR), payload({ images: [], featuredImage: null, html: '<p>x</p>' }), makeCtx());
    assert.deepEqual(out.warnings, ['No SEO plugin was found on the site. The SEO title and meta description were not sent.']);
  });
});

// ─── images (D12) ─────────────────────────────────────────────────────────

describe('images', () => {
  test('a skipped image is left out with its figure and a warning', async () => {
    const out = await wp.upsertPost(conn(EDITOR), payload({
      featuredImage: null,
      images: [image('sr-img:1', 'Checklist screenshot', { skipped: 'The image could not be downloaded.' })],
    }), makeCtx());
    const post = fake.state.posts.get(Number(out.remoteId));
    assert.ok(!/<figure|<img|sr-img/.test(post.content), post.content);
    assert.ok(out.warnings.some((w) => /left out\. The image could not be downloaded\./.test(w)));
  });

  test('413 from the host on upload: warning, body image falls back to the public URL', async () => {
    fake.state.mediaLimitBytes = 10;
    const out = await wp.upsertPost(conn(EDITOR), payload(), makeCtx());
    const post = fake.state.posts.get(Number(out.remoteId));
    assert.equal(post.featured_media, 0);
    assert.ok(post.content.includes('src="https://app.suparank.test/api/b2-image/sr-img-1.png"'), post.content);
    assert.ok(out.warnings.some((w) => /too large for the site/.test(w)));
    assert.ok(out.warnings.some((w) => /featured image could not be uploaded/.test(w)));
  });

  test('uploads turned off: body images use the public URL, no featured image', async () => {
    const out = await wp.upsertPost(conn(EDITOR, { settings: { uploadImages: false } }), payload(), makeCtx());
    const post = fake.state.posts.get(Number(out.remoteId));
    assert.equal(fake.state.media.size, 0);
    assert.equal(post.featured_media, 0);
    assert.ok(post.content.includes('src="https://app.suparank.test/api/b2-image/sr-img-1.png"'), post.content);
    assert.ok(out.warnings.some((w) => /uploads are off/.test(w)));
  });

  test('the same image as featured and in the body is uploaded once', async () => {
    const bytes = pngBytes();
    const out = await wp.upsertPost(conn(EDITOR), payload({
      featuredImage: image('sr-img:0', 'Hero', { bytes }),
      images: [image('sr-img:1', 'Hero', { bytes })],
    }), makeCtx());
    assert.equal(fake.state.media.size, 1);
    assert.equal(Object.keys(out.mediaMap).length, 1);
  });

  test('a user without upload rights: images point to SupaRank, one warning', async () => {
    const out = await wp.upsertPost(conn(CONTRIB), payload({ mode: 'draft' }), makeCtx());
    assert.ok(out.warnings.some((w) => /cannot upload images/.test(w)));
    assert.equal(fake.state.media.size, 0);
  });

  test('the local token replacement works without images.js', () => {
    const html = '<p>a</p><figure><img src="sr-img:0" alt="x"><figcaption>c</figcaption></figure><img src="sr-img:1" alt="y">';
    const out = wp._internals.localFinalize(html, { 'sr-img:0': { url: 'https://wp.test/a.png', alt: 'New "alt"' }, 'sr-img:1': null });
    assert.equal(out, '<p>a</p><figure><img src="https://wp.test/a.png" alt="New &quot;alt&quot;"><figcaption>c</figcaption></figure>');
  });
});

// ─── error classification ─────────────────────────────────────────────────

describe('error classification', () => {
  const simple = () => payload({ images: [], featuredImage: null, html: '<p>x</p>' });

  test('401 invalid credentials -> AUTH_FAILED', async () => {
    fake.setMode('invalid_auth');
    const err = await rejects(wp.upsertPost(conn(EDITOR), simple(), makeCtx()), errors.CODES.AUTH_FAILED);
    assert.equal(err.providerStatus, 401);
  });

  test('401 anonymous on writes (header stripped) -> AUTH_FAILED with the hint', async () => {
    fake.setMode('strip_auth');
    const err = await rejects(wp.upsertPost(conn(EDITOR), simple(), makeCtx()), errors.CODES.AUTH_FAILED);
    assert.match(err.message, /Authorization header/);
  });

  test('403 rest_cannot_create -> FORBIDDEN', async () => {
    fake.setMode('forbidden');
    await rejects(wp.upsertPost(conn(EDITOR), simple(), makeCtx()), errors.CODES.FORBIDDEN);
  });

  test('404 on read -> NOT_FOUND; 404 rest_no_route -> NOT_CONNECTED', async () => {
    await rejects(wp.goLive(conn(EDITOR), '123', makeCtx()), errors.CODES.NOT_FOUND);
    fake.inject({ method: 'GET', route: /^\/wp\/v2\/posts\/\d+$/, status: 404, json: { code: 'rest_no_route', message: 'No route was found matching the URL and request method.', data: { status: 404 } } });
    await rejects(wp.getStatus(conn(EDITOR), '123', makeCtx()), errors.CODES.NOT_CONNECTED);
  });

  test('400 rest_invalid_param -> VALIDATION with the WordPress message', async () => {
    fake.inject({
      method: 'POST', route: '/wp/v2/posts', status: 400,
      json: { code: 'rest_invalid_param', message: 'Invalid parameter(s): slug', data: { status: 400, params: { slug: 'Invalid slug.' } } },
    });
    const err = await rejects(wp.upsertPost(conn(EDITOR), simple(), makeCtx()), errors.CODES.VALIDATION);
    assert.match(err.message, /Invalid parameter\(s\): slug/);
  });

  test('429 with Retry-After -> RATE_LIMITED, retryable', async () => {
    fake.setMode('rate_limited');
    const err = await rejects(wp.upsertPost(conn(EDITOR), simple(), makeCtx()), errors.CODES.RATE_LIMITED);
    assert.equal(err.retryAfter, 30);
    assert.equal(err.retryable, true);
  });

  test('5xx -> UPSTREAM retryable; maintenance keeps its Retry-After', async () => {
    fake.setMode('server_error');
    const err = await rejects(wp.upsertPost(conn(EDITOR), simple(), makeCtx()), errors.CODES.UPSTREAM);
    assert.equal(err.retryable, true);
    fake.setMode('maintenance');
    const m = await rejects(wp.getStatus(conn(EDITOR), '1', makeCtx()), errors.CODES.UPSTREAM);
    assert.equal(m.retryAfter, 600);
  });

  test('HTML WAF challenge -> BLOCKED', async () => {
    fake.setMode('html_waf');
    const err = await rejects(wp.upsertPost(conn(EDITOR), simple(), makeCtx()), errors.CODES.BLOCKED);
    assert.equal(err.retryable, false);
  });

  test('HTML 403 from a security module -> BLOCKED', async () => {
    fake.inject({ method: 'GET', route: /^\/wp\/v2\/posts\/\d+$/, status: 403, headers: { 'content-type': 'text/html' }, body: '<html><body>Access denied by mod_security</body></html>' });
    await rejects(wp.getStatus(conn(EDITOR), '5', makeCtx()), errors.CODES.BLOCKED);
  });

  test('HTML 200 where JSON was expected -> BLOCKED, not contract drift', async () => {
    const spy = spySignals();
    try {
      fake.inject({ method: 'GET', route: /^\/wp\/v2\/posts\/\d+$/, status: 200, headers: { 'content-type': 'text/html; charset=UTF-8' }, body: '<!doctype html><html><body>Please wait while we check your browser</body></html>' });
      await rejects(wp.getStatus(conn(EDITOR), '5', makeCtx()), errors.CODES.BLOCKED);
      assert.equal(spy.drift.length, 0);
    } finally {
      spy.restore();
    }
  });

  test('a JSON 401 without a WordPress code is a sign-in failure, not a password wall', () => {
    const res = { status: 401, ok: false, json: { error: 'unauthorized' }, text: '', isHtml: false, expectJson: true, headers: new Headers() };
    assert.equal(wp._internals.classify(res).code, errors.CODES.AUTH_FAILED);
    const wall = { status: 401, ok: false, json: null, text: '<html>401</html>', isHtml: true, expectJson: true, headers: new Headers({ 'www-authenticate': 'Basic realm="Staging"' }) };
    assert.equal(wp._internals.classify(wall).code, errors.CODES.BLOCKED);
  });

  test('contract_changed (link renamed) -> UNEXPECTED_RESPONSE and drift recorded', async () => {
    const spy = spySignals();
    try {
      fake.setMode('contract_changed');
      await rejects(wp.upsertPost(conn(EDITOR), simple(), makeCtx()), errors.CODES.UNEXPECTED_RESPONSE);
      assert.ok(spy.drift.some((d) => d.provider === 'wordpress' && d.opts.missing.includes('link') && /posts/.test(d.opts.endpoint)));
      // users/me lost `capabilities` too.
      await rejects(wp.verify({ method: 'app_password', fields: { siteUrl: SITE, username: EDITOR.login, password: EDITOR.password } }), errors.CODES.UNEXPECTED_RESPONSE);
      assert.ok(spy.drift.some((d) => d.opts.missing.includes('capabilities')));
      // and media lost `source_url`.
      await rejects(wp.upsertPost(conn(EDITOR), payload(), makeCtx()), errors.CODES.UNEXPECTED_RESPONSE);
      assert.ok(spy.drift.some((d) => d.opts.missing.includes('source_url')));
    } finally {
      spy.restore();
    }
  });

  test('deprecation headers reach signals.capture (Deprecation, Sunset and X-WP-Deprecated*)', async () => {
    const spy = spySignals();
    try {
      fake.setMode('deprecation');
      const out = await wp.upsertPost(conn(EDITOR), simple(), makeCtx());
      assert.equal(out.remoteStatus, 'draft');
      const wpCalls = spy.capture.filter((c) => c.provider === 'wordpress');
      assert.ok(wpCalls.some((c) => c.headers.get('deprecation') === '@1798761600'));
      assert.ok(wpCalls.some((c) => c.headers.get('sunset') === 'Fri, 31 Dec 2027 23:59:59 GMT'));
      assert.ok(wpCalls.some((c) => /^x-wp-deprecatedparam: who/.test(c.headers.get('deprecation') || '')));
      assert.ok(wpCalls.every((c) => c.opts.connectionId === 'conn-1'));
    } finally {
      spy.restore();
    }
  });
});

// ─── health ───────────────────────────────────────────────────────────────

describe('healthCheck', () => {
  test('ok: index + users/me + introspect, detected refreshed', async () => {
    const h = await wp.healthCheck(conn(EDITOR), makeCtx());
    assert.equal(h.ok, true);
    assert.equal(h.detected.seoPlugin, 'Yoast SEO');
    assert.equal(h.detected.platformVersion, '7.2');
    assert.equal(h.account.id, '7');
    assert.ok(restCalls('GET', /^\/wp\/v2\/users\/me\/application-passwords\/introspect$/).length === 1);
  });

  test('a known version is not fetched again within a week', async () => {
    const c = conn(EDITOR, { detected: { platformVersion: '7.1.5', platformVersionCheckedAt: new Date().toISOString() } });
    const h = await wp.healthCheck(c, makeCtx());
    assert.equal(h.detected.platformVersion, '7.1.5');
    assert.equal(fake.requests.filter((r) => r.path === '/feed/').length, 0);
  });

  test('failures come back as { ok: false, code, message }', async () => {
    fake.setMode('invalid_auth');
    let h = await wp.healthCheck(conn(EDITOR), makeCtx());
    assert.equal(h.ok, false);
    assert.equal(h.code, errors.CODES.AUTH_FAILED);
    assert.ok(h.message);
    fake.setMode('html_waf');
    h = await wp.healthCheck(conn(EDITOR), makeCtx());
    assert.equal(h.code, errors.CODES.BLOCKED);
    fake.setMode('ok');
    h = await wp.healthCheck(conn(READER), makeCtx());
    assert.equal(h.code, errors.CODES.FORBIDDEN);
  });
});

// ─── REST API closed to visitors ──────────────────────────────────────────

describe('a site that closes the REST API to visitors (401 rest_cannot_access)', () => {
  const fields = (user = EDITOR, password = user.password) => ({ siteUrl: SITE, username: user.login, password });

  test('verify reads the index signed in and connects', async () => {
    fake.setMode('rest_requires_login');
    const out = await wp.verify({ method: 'app_password', fields: fields() }, makeCtx());
    assert.equal(out.settings.restRoot, `${SITE}/wp-json/`);
    assert.equal(out.detected.seoPlugin, 'Yoast SEO');
    assert.equal(out.account.id, '7');
    const index = restCalls('GET', /^\/$/);
    assert.ok(index.some((r) => !r.hasAuthorization), 'asked as a visitor first');
    assert.ok(index.some((r) => r.auth === EDITOR.login), 'then signed in');
  });

  test('verify with a wrong password is a refused sign-in, not "not WordPress"', async () => {
    fake.setMode('rest_requires_login');
    const err = await rejects(wp.verify({ method: 'app_password', fields: fields(EDITOR, 'ZZZZ ZZZZ ZZZZ ZZZZ ZZZZ ZZZZ') }), errors.CODES.AUTH_FAILED);
    assert.equal(err.detail.wpCode, 'incorrect_password');
  });

  test('the authorize flow (no sign-in yet) reports the closed REST API, not "not WordPress"', async () => {
    fake.setMode('rest_requires_login');
    const err = await rejects(wp.authorizeApp.begin({ siteUrl: SITE, successUrl: 'https://app.suparank.test/cb' }), errors.CODES.BLOCKED);
    assert.match(err.message, /application password/);
    assert.equal(err.detail.reason, 'rest_closed');
  });

  test('healthCheck stays ok: the index is read signed in', async () => {
    fake.setMode('rest_requires_login');
    const h = await wp.healthCheck(conn(EDITOR), makeCtx());
    assert.equal(h.ok, true, `${h.code}: ${h.message}`);
    assert.ok(restCalls('GET', /^\/$/).every((r) => r.auth === EDITOR.login));
  });
});

// ─── secrets ──────────────────────────────────────────────────────────────

describe('secrets', () => {
  test('no thrown error carries a password or the Basic header', () => {
    assert.ok(seenErrors.length >= 20, `only ${seenErrors.length} errors collected`);
    const secrets = [];
    for (const u of fakeWp.USERS) {
      secrets.push(u.password, u.password.match(/.{4}/g).join(' '), Buffer.from(`${u.login}:${u.password}`).toString('base64'));
    }
    secrets.push('ZZZZZZZZZZZZZZZZZZZZZZZZ', 'ZZZZ ZZZZ ZZZZ ZZZZ ZZZZ ZZZZ');
    for (const err of seenErrors) {
      const text = [err.message, err.stack, JSON.stringify({ ...err, detail: err.detail })].join('\n');
      for (const s of secrets) assert.ok(!text.includes(s), `secret leaked in ${err.code}: ${err.message}`);
    }
  });

  test('upsert results carry no credentials', async () => {
    const out = await wp.upsertPost(conn(EDITOR), payload(), makeCtx());
    const text = JSON.stringify(out);
    assert.ok(!text.includes(EDITOR.password));
    assert.ok(!text.includes(Buffer.from(`${EDITOR.login}:${EDITOR.password}`).toString('base64')));
  });
});
