/**
 * Publish end to end against the five REAL adapters and their fake servers
 * (pub/SPEC.md sections 4 and 5, D8 to D16).
 *
 * Real express app with the real publishRoutes + publishCallbackRoutes, the
 * real controllers, services, queue, render.js and images.js, the real
 * WordPress / Webflow / Shopify / HubSpot / Wix adapters, in-memory MongoDB.
 * Each adapter talks over real sockets to its fake (tests/helpers/
 * publishFakes/<id>.js) through the http.js test seams; article images come
 * from a data: URI and from a local image host. Only IndexNow and the
 * outcome snapshot are spies (they are not part of Publish).
 *
 * For every provider: a refused sign-in stores nothing, a good one connects,
 * destinations list, a live publish of a realistic article (headings, lists,
 * a table, two images) records the exact live URL rule and edit URL, the
 * article gets its URL, the remote post has the SEO fields and images that
 * live in the provider's media store (no sr-img token left), an edit is
 * sent to the same remote post, a schedule goes out as a draft and goes
 * live when the queue clock passes it, and an editor may send drafts only.
 * Plus: retries after a failure that followed the create never duplicate the
 * post (WordPress, Wix), a 401 during a job flips the connection to
 * needs_reconnect and tells the managers once, the Shopify OAuth callback
 * hands its whole signed query to the adapter, the HubSpot app is uninstalled
 * only with the last connection of a portal, Webflow collection and field
 * map edits, workspace moves, and that no response carries a secret.
 *
 *   node --test tests/publishIntegration.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.ACCESS_TOKEN_SECRET = 'publish-integration-access-secret';
process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
process.env.APP_URL = 'https://app.suparank.test';
process.env.PUBLISH_TEST_ALLOW_LOOPBACK = '1';
// Never real storage, never a real provider app, from this file.
for (const k of Object.keys(process.env)) if (k.startsWith('B2_')) delete process.env[k];
for (const k of [
  'WEBFLOW_CLIENT_ID', 'WEBFLOW_CLIENT_SECRET', 'SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET', 'HUBSPOT_CLIENT_ID',
  'HUBSPOT_CLIENT_SECRET', 'WIX_APP_ID', 'WIX_APP_SECRET', 'PUBLISH_WEBFLOW_AUTH_BASE', 'PUBLISH_HUBSPOT_AUTHORIZE_URL',
  'PUBLISH_MONITOR_URL_OVERRIDES', 'PUBLISH_JOBS_ENABLED',
]) delete process.env[k];

const fakeWp = require('./helpers/publishFakes/wordpress');
const fakeWebflow = require('./helpers/publishFakes/webflow');
const fakeShopify = require('./helpers/publishFakes/shopify');
const fakeHubspot = require('./helpers/publishFakes/hubspot');
const fakeWix = require('./helpers/publishFakes/wix');

const [WP_EDITOR] = fakeWp.USERS;
const SEALED_RE = /[0-9a-f]{32}:[0-9a-f]{32}:[0-9a-f]+/;

// Two different 1x1 PNGs: the hero (featured) image and the body image.
const BODY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const HERO_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');
const DATA_URI = `data:image/png;base64,${BODY_PNG.toString('base64')}`;

const TITLE = 'How to brew better coffee at home';
const SLUG = 'how-to-brew-better-coffee-at-home';
const SEO_TITLE = 'Brew better coffee at home (2026 guide)';
const DESCRIPTION = 'A plain guide to better coffee at home, from beans to water.';

let wpF;
let wfF;
let shF;
let hsF;
let wxF;
let images;
let server;
let ownMongod = null;
let memory;
let m; // models
let registry;
let credentials;
let connectionService;
let publishService;
let jobQueue;
let signals;
let CODES;

const indexNowCalls = [];
const snapshots = [];
const responses = [];
const secrets = new Set();

// ─── local image host ─────────────────────────────────────────────────────

function startImageHost() {
  return new Promise((resolve) => {
    const hits = [];
    const srv = http.createServer((req, res) => {
      hits.push(req.url);
      if (req.url === '/images/hero.png') {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': HERO_PNG.length });
        res.end(HERO_PNG);
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });
    srv.listen(0, '127.0.0.1', () => resolve({
      hits,
      url: (p) => `http://127.0.0.1:${srv.address().port}${p}`,
      close: () => new Promise((r) => srv.close(r)),
    }));
  });
}

// ─── HTTP + seeding ───────────────────────────────────────────────────────

function api(method, path, { token, body, headers = {} } = {}) {
  const addr = server.address();
  const payload = body === undefined ? null : JSON.stringify(body);
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (payload) {
    h['Content-Type'] = 'application/json';
    h['Content-Length'] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: addr.address, port: addr.port, path, method, headers: h }, (res) => {
      let raw = '';
      res.on('data', (d) => { raw += d; });
      res.on('end', () => {
        responses.push(`${method} ${path} ${res.statusCode} ${raw}`);
        let j = null;
        try { j = raw ? JSON.parse(raw) : null; } catch { /* not JSON */ }
        resolve({ status: res.statusCode, body: j, raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** GET a URL and return its Location header (the fake's approval redirect). */
function redirectOf(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      res.resume();
      resolve(res.headers.location || null);
    }).on('error', reject);
  });
}

const tokenFor = (user, extra = {}) => jwt.sign(
  { userId: user._id.toString(), email: user.email, tokenVersion: 0, ...extra },
  process.env.ACCESS_TOKEN_SECRET,
  { algorithm: 'HS256', expiresIn: '1h' },
);
let n = 770000;
async function addUser(tag) {
  const i = n++;
  const user = await m.User.create({ userId: i, email: `${tag}-${i}@test.local`, password: 'x', name: tag, status: 'active', tokenVersion: 0 });
  return { user, token: tokenFor(user) };
}
async function addMember(t, tag, role) {
  const mem = await addUser(tag);
  await m.OrgMember.create({ organizationId: t.org._id, ownerId: t.org.ownerId, userId: mem.user._id, email: mem.user.email, role, status: 'active', accessScope: 'all' });
  return mem;
}
async function seedOrg(tag) {
  const owner = await addUser(`${tag}-owner`);
  const org = await m.Organization.create({ name: `Org ${tag}`, ownerId: owner.user._id, slug: `org-${tag}-${n++}` });
  const wsA = await m.Workspace.create({ workspaceNumber: n++, userId: owner.user._id, organizationId: org._id, name: 'Client A' });
  const wsB = await m.Workspace.create({ workspaceNumber: n++, userId: owner.user._id, organizationId: org._id, name: 'Client B' });
  const t = { org, owner, wsA, wsB };
  t.admin = await addMember(t, 'admin', 'admin');
  t.editor = await addMember(t, 'editor', 'editor');
  return t;
}
const P = (ws) => `/api/workspace/${ws.workspaceNumber}/publish`;

/** The article: an H1, a hero image (featured), text, lists, a table, a data: URI image with a caption. */
function articleBlocks({ title = TITLE, extra = null } = {}) {
  const blocks = [
    { id: 'b1', type: 'h1', text: title },
    { id: 'b2', type: 'img', src: images.url('/images/hero.png'), alt: 'A pour-over kettle', intrinsicWidth: 1200, intrinsicHeight: 800 },
    { id: 'b3', type: 'p', text: 'Good coffee starts with <strong>fresh beans</strong> and clean water.' },
    { id: 'b4', type: 'h2', text: 'What you need' },
    { id: 'b5', type: 'li', text: 'A burr grinder' },
    { id: 'b6', type: 'li', text: 'A kettle with a thin spout' },
    { id: 'b7', type: 'h2', text: 'Ratios that work' },
    { id: 'b8', type: 'table', tableData: { headers: ['Method', 'Coffee', 'Water'], rows: [['Pour-over', '15 g', '250 ml'], ['French press', '30 g', '500 ml']] } },
    { id: 'b9', type: 'ol', text: 'Heat the water' },
    { id: 'b10', type: 'ol', text: 'Grind the beans' },
    { id: 'b11', type: 'img', src: DATA_URI, alt: 'Coffee grounds in a filter', caption: 'Medium-fine grounds', intrinsicWidth: 800, intrinsicHeight: 600 },
    { id: 'b12', type: 'h3', text: 'A note on water' },
    { id: 'b13', type: 'p', text: 'Use filtered water at about 94 degrees.' },
  ];
  if (extra) blocks.push({ id: 'b14', type: 'p', text: extra });
  return blocks;
}

async function newContent(t, { title = TITLE, ws = t.wsA, ...over } = {}) {
  return m.Content.create({
    userId: t.owner.user._id,
    workspaceId: ws._id,
    contentNumber: n++,
    title,
    metaTitle: title === TITLE ? SEO_TITLE : '',
    description: DESCRIPTION,
    targetKeywords: ['brew coffee at home', 'coffee'],
    blocks: articleBlocks({ title }),
    revision: 3,
    status: 'optimizing',
    ...over,
  });
}

function sendJob(t, content, connection, body = {}, token = t.owner.token, ws = t.wsA) {
  return api('POST', `${P(ws)}/jobs`, { token, body: { contentNumber: content.contentNumber, connectionId: connection.id, mode: 'draft', ...body } });
}

async function jobAndRecord(t, jobId, ws = t.wsA) {
  const r = await api('GET', `${P(ws)}/jobs/${jobId}`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  return r.body;
}

const runQueue = () => jobQueue.tick();

async function noDrift(provider) {
  await signals.flush({ force: true });
  const drift = await m.PublishSignal.find({ provider, kind: 'contract_drift' }).lean();
  assert.deepEqual(drift.map((d) => `${d.endpoint} ${d.value}`), [], `the real ${provider} adapter and its fake agree on every shape`);
}

// ─── the five providers ───────────────────────────────────────────────────

const PROVIDERS = {
  wordpress: {
    name: 'WordPress',
    method: 'app_password',
    good: () => ({ siteUrl: 'https://wp.test', username: WP_EDITOR.login, password: WP_EDITOR.password }),
    bad: () => ({ siteUrl: 'https://wp.test', username: WP_EDITOR.login, password: 'zzzzZZZZ1111yyyyYYYY2222' }),
    destinations: 'categories',
    posts: () => [...wpF.state.posts.values()].filter((p) => p.status !== 'trash'),
    post: (id) => wpF.state.posts.get(Number(id)),
    isLive: (p) => p.status === 'publish',
    body: (p) => p.content,
    seo: (p) => ({ title: p.meta._yoast_wpseo_title, description: p.meta._yoast_wpseo_metadesc }),
    hasFeatured: (p) => p.featured_media > 0 && wpF.state.media.has(p.featured_media),
    liveUrl: (p) => `https://wp.test/blog/${p.slug}/`,
    editUrl: (id) => `https://wp.test/wp-admin/post.php?post=${id}&action=edit`,
    storedImage: /https:\/\/wp\.test\/wp-content\/uploads\/\d{4}\/\d{2}\/coffee-grounds-in-a-filter\.png/,
    stored(row) {
      assert.equal(row.siteKey, 'wp.test');
      assert.equal(row.settings.restRoot, 'https://wp.test/wp-json/');
      assert.equal(row.settings.adminUrl, 'https://wp.test', 'settings.adminUrl as verify() returns it');
      assert.equal(row.account.wpUserId, WP_EDITOR.id);
      assert.match(row.account.appPasswordUuid, /^[0-9a-f-]{36}$/);
      assert.equal(row.account.appPasswordAppId, fakeWp.USER_APP_ID);
      assert.equal(row.detected.seoPluginId, 'yoast');
      assert.ok(row.detected.platformVersionCheckedAt);
      assert.equal(row.detected.platformVersion, '7.2');
      assert.equal(row.keyHint, WP_EDITOR.password.slice(-4));
    },
  },
  webflow: {
    name: 'Webflow',
    method: 'site_token',
    good: () => ({ token: fakeWebflow.TOKENS.full }),
    bad: () => ({ token: crypto.randomBytes(32).toString('hex') }),
    destinations: 'collections',
    posts: () => wfF.state.items.filter((it) => it.collectionId === fakeWebflow.IDS.blog),
    post: (id) => wfF.state.items.find((it) => it.id === id),
    isLive: (it) => !!it.live,
    body: (it) => it.fieldData['post-body'],
    seo: (it) => ({ title: it.fieldData['seo-title'], description: it.fieldData['meta-description'] }),
    hasFeatured: (it) => !!(it.fieldData['main-image'] && /^https:\/\/cdn\.prod\.website-files\.com\//.test(it.fieldData['main-image'].url)),
    liveUrl: (it) => `https://www.acme.com/blog/${it.live.fieldData.slug}`,
    editUrl: () => 'https://acme-blog.design.webflow.com/?workflow=cms',
    storedImage: /https:\/\/cdn\.prod\.website-files\.com\/[0-9a-f]+\/[0-9a-f]+_coffee-grounds-in-a-filter\.png/,
    stored(row) {
      assert.equal(row.siteKey, fakeWebflow.IDS.site);
      assert.equal(row.siteUrl, 'https://www.acme.com');
      assert.deepEqual(row.scopes, ['sites:read', 'cms:read', 'cms:write', 'assets:read', 'assets:write'], 'conn.scopes from verify()');
      assert.equal(row.settings.siteId, fakeWebflow.IDS.site);
      assert.equal(row.settings.collectionId, fakeWebflow.IDS.blog);
      assert.equal(row.settings.collectionSlug, 'blog');
      assert.equal(row.settings.region, 'us');
      assert.equal(row.settings.fieldMap.body.slug, 'post-body');
      assert.equal(row.settings.fieldMap.seoTitle.slug, 'seo-title');
    },
  },
  shopify: {
    name: 'Shopify',
    method: 'client_credentials',
    good: () => ({ shopDomain: 'acme-coffee', clientId: shF.state.fixtures.clientId, clientSecret: shF.state.fixtures.clientSecret }),
    bad: () => ({ shopDomain: 'acme-coffee.myshopify.com', clientId: shF.state.fixtures.clientId, clientSecret: 'not-the-secret-123456' }),
    destinations: 'blogs',
    posts: () => [...shF.state.shops.get('acme-coffee.myshopify.com').articles.values()],
    post: (id) => shF.article(id),
    isLive: (a) => a.isPublished === true,
    body: (a) => a.body,
    seo: (a) => ({ title: (a.metafields.get('global.title_tag') || {}).value, description: (a.metafields.get('global.description_tag') || {}).value }),
    hasFeatured: (a) => !!(a.image && /^https:\/\/cdn\.shopify\.com\//.test(a.image.url)),
    liveUrl: (a) => `https://www.acmecoffee.com/blogs/brewing-guides/${a.handle}`,
    editUrl: (id) => `https://acme-coffee.myshopify.com/admin/articles/${String(id).split('/').pop()}`,
    storedImage: /https:\/\/cdn\.shopify\.com\/s\/files\/1\/0000\/0001\/files\/coffee-grounds-in-a-filter\.png/,
    stored(row) {
      assert.equal(row.siteKey, 'acme-coffee.myshopify.com');
      assert.equal(row.siteUrl, 'https://www.acmecoffee.com');
      assert.deepEqual(row.scopes, ['read_content', 'write_content', 'write_files'], 'verify().scopes stored');
      assert.equal(row.detected.capabilities.bodyImageImport, true);
      assert.equal(row.settings.blogId, 'gid://shopify/Blog/1008414248');
      assert.ok(row.tokenExpiresAt > new Date(), 'a 24 h client credentials token');
    },
  },
  hubspot: {
    name: 'HubSpot',
    method: 'service_key',
    good: () => ({ token: fakeHubspot.TOKENS.serviceKeyWithOauth }),
    bad: () => ({ token: ['pat', 'na1', '00000000', '1111', '2222', '3333', '444444444444'].join('-') }), // fake, built at run time (secret scanners)
    destinations: 'blogs',
    posts: () => [...hsF.portal().posts.values()].filter((p) => !p.deleted),
    post: (id) => hsF.portal().posts.get(String(id)),
    isLive: (p) => p.published === true,
    body: (p) => p.draft.postBody,
    seo: (p) => ({ title: p.draft.htmlTitle, description: p.draft.metaDescription }),
    hasFeatured: (p) => p.draft.useFeaturedImage !== false && /^https:\/\/1234567\.fs1\.hubspotusercontent-na1\.net\//.test(p.draft.featuredImage || ''),
    liveUrl: (p) => `https://www.example.com/blog/${p.live.slug}`,
    editUrl: (id) => `https://app.hubspot.com/blog/1234567/editor/${id}/content`,
    storedImage: /https:\/\/1234567\.fs1\.hubspotusercontent-na1\.net\/hubfs\/1234567\/suparank\/coffee-grounds-in-a-filter-[0-9a-f]{8}\.png/,
    stored(row) {
      assert.equal(row.siteKey, '1234567');
      assert.equal(row.account.hubspotPortalId, '1234567');
      assert.equal(row.account.uiDomain, 'app.hubspot.com');
      assert.equal(row.settings.blogId, '184993428123');
      assert.equal(row.settings.defaultAuthorId, '4183274253');
    },
  },
  wix: {
    name: 'Wix',
    method: 'api_key',
    good: () => ({ apiKey: wxF.state.apiKey, siteId: wxF.state.siteId }),
    bad: () => ({ apiKey: 'IST.this-is-not-the-key-000000000000', siteId: wxF.state.siteId }),
    destinations: 'members',
    posts: () => [...wxF.state.drafts.values()],
    post: (id) => wxF.state.drafts.get(id),
    isLive: (d) => d.status === 'PUBLISHED' && wxF.state.posts.has(d.id),
    body: (d) => JSON.stringify(d.richContent),
    seo: (d) => {
      const tags = (d.seoData && d.seoData.tags) || [];
      const title = tags.find((x) => x.type === 'title');
      const desc = tags.find((x) => x.type === 'meta' && x.props && x.props.name === 'description');
      return { title: title && title.children, description: desc && desc.props.content };
    },
    hasFeatured: (d) => !!(d.media && d.media.wixMedia && d.media.wixMedia.image && /~mv2\.png$/.test(d.media.wixMedia.image.id)),
    liveUrl: (d) => `https://www.acme-runs.com/post/${wxF.state.posts.get(d.id).slug}`,
    editUrl: () => `https://manage.wix.com/dashboard/${wxF.state.siteId}`,
    // IMAGE nodes point at the Wix media id of the uploaded bytes.
    storedImage: /"src":\{"id":"[0-9a-f]+_[0-9a-f]+~mv2\.png"\}/,
    stored(row) {
      assert.equal(row.siteKey, wxF.state.siteId);
      assert.equal(row.settings.memberId, '8a8b9b73-4da8-47a5-8268-4396e68a0605', 'settings.memberId from verify()');
      assert.equal(row.keyHint, wxF.state.apiKey.slice(-4), 'the hint is the API key');
    },
  },
};

async function connect(t, provider, { ws = t.wsA } = {}) {
  const spec = PROVIDERS[provider];
  const r = await api('POST', `${P(ws)}/connections`, { token: t.owner.token, body: { provider, method: spec.method, fields: spec.good() } });
  assert.equal(r.status, 201, r.raw);
  return r.body.connection;
}

/**
 * Connect (refused, then accepted), destinations, live publish, update,
 * schedule then go-live, editor rules. Resolves what later steps need.
 */
async function providerFlow(provider) {
  const spec = PROVIDERS[provider];
  const t = await seedOrg(provider);
  const base = P(t.wsA);

  // A refused sign-in: 409 AUTH_FAILED and nothing stored.
  let r = await api('POST', `${base}/connections`, { token: t.owner.token, body: { provider, method: spec.method, fields: spec.bad() } });
  assert.equal(r.status, 409, r.raw);
  assert.equal(r.body.code, CODES.AUTH_FAILED);
  assert.equal(await m.PublishConnection.countDocuments(), 0);

  // The site accepts it: stored sealed, with what verify() found.
  const conn = await connect(t, provider);
  assert.equal(conn.provider, provider);
  assert.equal(conn.status, 'connected');
  assert.equal(conn.health.status, 'ok');
  const row = await m.PublishConnection.findById(conn.id).select('+credentials').lean();
  assert.ok(SEALED_RE.test(row.credentials), 'one sealed blob');
  const opened = credentials.open(row.credentials);
  for (const k of ['password', 'token', 'accessToken', 'refreshToken', 'clientSecret', 'apiKey']) {
    if (typeof opened[k] === 'string' && opened[k]) secrets.add(opened[k]);
  }
  spec.stored(row);

  // Destinations (ids and names only).
  r = await api('GET', `${base}/connections/${conn.id}/destinations`, { token: t.editor.token });
  assert.equal(r.status, 200, r.raw);
  const list = r.body.destinations[spec.destinations];
  assert.ok(Array.isArray(list) && list.length > 0, `${provider} lists ${spec.destinations}`);
  for (const item of list) {
    assert.equal(typeof item.id, 'string');
    assert.ok(typeof item.name === 'string' && item.name.length > 0, 'every item has a name');
  }

  // ── publish live ──
  const content = await newContent(t);
  const before = spec.posts().length;
  const sent = await sendJob(t, content, conn, { mode: 'publish' });
  assert.equal(sent.status, 202, sent.raw);
  await runQueue();
  let jr = await jobAndRecord(t, sent.body.job.id);
  assert.equal(jr.job.state, 'succeeded', JSON.stringify(jr.job));
  assert.equal(jr.job.phase, 'verify', 'the last progress step shown');
  const stored = await m.PublishJob.findById(sent.body.job.id).lean();
  const steps = stored.steps.map((s) => s.step);
  for (const s of ['start', 'render', 'sent', 'done']) assert.ok(steps.includes(s), `step ${s} in ${steps.join(',')}`);
  let rec = jr.record;
  assert.equal(rec.remoteStatus, 'published');
  assert.equal(rec.lastJobId, sent.body.job.id);
  const post = spec.post(rec.remoteId);
  assert.ok(post, `the ${provider} post exists`);
  assert.equal(spec.posts().length, before + 1);
  assert.ok(spec.isLive(post));
  assert.equal(rec.url, spec.liveUrl(post), 'the live URL follows the provider rule');
  assert.ok(rec.url.includes(SLUG), `a new post gets the title slug: ${rec.url}`);
  assert.equal(rec.editUrl, spec.editUrl(rec.remoteId));
  assert.equal(jr.job.result.url, rec.url);

  let c = await m.Content.findById(content._id).lean();
  assert.equal(c.publishedUrl, rec.url);
  assert.equal(c.status, 'published');
  assert.equal(c.platform, spec.name);
  assert.ok(c.publishedAt);
  assert.equal(c.revision, 3, 'a non-body write');
  assert.ok(indexNowCalls.some((x) => x.url === rec.url && String(x.contentId) === String(content._id)), 'IndexNow told');
  assert.ok(snapshots.some((x) => x.doc.publishedUrl === rec.url && x.opts.source === 'publish'), 'day-0 outcome snapshot');

  let body = spec.body(post);
  assert.doesNotMatch(body, /sr-img/, 'every image token resolved');
  assert.match(body, spec.storedImage, 'the data: URI image now lives in the provider media store');
  for (const text of ['fresh beans', 'What you need', 'A burr grinder', 'Ratios that work', 'French press', 'Grind the beans', 'filtered water']) {
    assert.ok(body.includes(text), `${provider} body has "${text}"`);
  }
  assert.ok(!body.includes(TITLE), 'the H1 is the CMS title, not a body heading');
  assert.deepEqual(spec.seo(post), { title: SEO_TITLE, description: DESCRIPTION });
  assert.ok(spec.hasFeatured(post), 'the hero image is the featured image');
  assert.ok(images.hits.includes('/images/hero.png'), 'the hero came from the image host');

  // ── an edit goes to the same post ──
  await m.Content.updateOne({ _id: content._id }, { $set: { blocks: articleBlocks({ extra: 'Rinse the paper filter first.' }), revision: 4 } });
  r = await api('GET', `${base}/records`, { token: t.owner.token });
  assert.equal(r.body.records.find((x) => x.id === rec.id).changedSinceSent, true);
  const upd = await sendJob(t, content, conn, { mode: 'publish' });
  assert.equal(upd.status, 202, upd.raw);
  await runQueue();
  jr = await jobAndRecord(t, upd.body.job.id);
  assert.equal(jr.job.state, 'succeeded', JSON.stringify(jr.job));
  assert.equal(jr.record.remoteId, rec.remoteId, 'the same remote post');
  assert.equal(jr.record.changedSinceSent, false);
  assert.equal(spec.posts().length, before + 1, 'no second post');
  const updated = spec.post(rec.remoteId);
  assert.ok(spec.isLive(updated));
  body = spec.body(updated);
  assert.ok(body.includes('Rinse the paper filter first.'), `${provider} has the edit`);
  assert.doesNotMatch(body, /sr-img/);
  assert.equal(jr.record.url, spec.liveUrl(updated));
  c = await m.Content.findById(content._id).lean();
  assert.equal(c.publishedUrl, jr.record.url);

  // ── a schedule: a draft now, live when the clock passes it ──
  const second = await newContent(t, { title: 'Cold brew in twelve hours' });
  const at = Date.now() + 10 * 60 * 1000;
  const sch = await sendJob(t, second, conn, { mode: 'schedule', scheduledAt: new Date(at).toISOString() });
  assert.equal(sch.status, 202, sch.raw);
  await runQueue();
  jr = await jobAndRecord(t, sch.body.job.id);
  assert.equal(jr.job.state, 'queued');
  assert.equal(jr.job.phase, 'go_live');
  assert.equal(new Date(jr.job.runAt).getTime(), at);
  assert.equal(jr.record.remoteStatus, 'scheduled');
  const draft = spec.post(jr.record.remoteId);
  assert.ok(draft && !spec.isLive(draft), 'a remote draft the client can preview');
  c = await m.Content.findById(second._id).lean();
  assert.equal(c.status, 'scheduled');
  assert.equal(c.publishedUrl, '');
  jobQueue.__setTestDeps({ now: () => at + 1000 });
  try {
    await runQueue();
  } finally {
    jobQueue.__setTestDeps({ now: () => Date.now() });
  }
  jr = await jobAndRecord(t, sch.body.job.id);
  assert.equal(jr.job.state, 'succeeded', JSON.stringify(jr.job));
  assert.equal(jr.record.remoteStatus, 'published');
  const wentLive = spec.post(jr.record.remoteId);
  assert.ok(spec.isLive(wentLive));
  assert.equal(jr.record.url, spec.liveUrl(wentLive));
  assert.ok(jr.record.url.includes('cold-brew-in-twelve-hours'));
  c = await m.Content.findById(second._id).lean();
  assert.equal(c.status, 'published');
  assert.equal(c.publishedUrl, jr.record.url);
  const notes = await m.Notification.find({ userId: t.owner.user._id, type: 'publish.succeeded' }).lean();
  assert.equal(notes.length, 1, 'the scheduled go-live is a background job');

  // ── an editor sends drafts only (editorsCanPublish is off) ──
  const third = await newContent(t, { title: 'Grinder settings for espresso' });
  r = await sendJob(t, third, conn, { mode: 'publish' }, t.editor.token);
  assert.equal(r.status, 403, r.raw);
  assert.equal(r.body.code, CODES.LIVE_NOT_ALLOWED);
  r = await sendJob(t, third, conn, { mode: 'draft' }, t.editor.token);
  assert.equal(r.status, 202, r.raw);
  await runQueue();
  jr = await jobAndRecord(t, r.body.job.id);
  assert.equal(jr.job.state, 'succeeded', JSON.stringify(jr.job));
  assert.equal(jr.record.remoteStatus, 'draft');
  assert.ok(!spec.isLive(spec.post(jr.record.remoteId)));
  assert.equal((await m.Content.findById(third._id).lean()).publishedUrl, '', 'a draft never sets the URL');

  await noDrift(provider);
  return { t, conn, content, record: rec };
}

// ─── lifecycle ────────────────────────────────────────────────────────────

before(async () => {
  [wpF, wfF, shF, hsF, wxF] = await Promise.all([
    fakeWp.start(), fakeWebflow.start(), fakeShopify.start(), fakeHubspot.start(), fakeWix.start(),
  ]);
  images = await startImageHost();
  // Test seams first, then every module that reads them.
  process.env.PUBLISH_TEST_HOST_MAP = JSON.stringify(wpF.hostMap);
  process.env.PUBLISH_WEBFLOW_API_BASE = wfF.baseUrl;
  process.env.PUBLISH_SHOPIFY_API_BASE = shF.apiBaseTemplate;
  process.env.PUBLISH_HUBSPOT_API_BASE = hsF.baseUrl;
  process.env.PUBLISH_WIX_API_BASE = wxF.baseUrl;

  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] } });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  memory = require('./helpers/memoryMongo');
  await memory.connect();
  m = {
    FeatureFlag: require('../src/models/FeatureFlag'),
    User: require('../src/models/User'),
    Organization: require('../src/models/Organization'),
    OrgMember: require('../src/models/OrgMember'),
    Workspace: require('../src/models/Workspace'),
    Content: require('../src/models/Content'),
    Notification: require('../src/models/Notification'),
    PublishConnection: require('../src/models/PublishConnection'),
    PublishRecord: require('../src/models/PublishRecord'),
    PublishJob: require('../src/models/PublishJob'),
    PublishSignal: require('../src/models/PublishSignal'),
    PublishProviderStatus: require('../src/models/PublishProviderStatus'),
    OrgLock: require('../src/services/orgLock').OrgLock,
  };
  await Promise.all([
    m.PublishConnection.init(), m.PublishRecord.init(), m.PublishJob.init(), m.PublishSignal.init(), m.Content.init(),
    m.Workspace.init(), m.OrgLock.init(),
  ]);
  registry = require('../src/services/publish/providers');
  credentials = require('../src/services/publish/credentials');
  connectionService = require('../src/services/publish/connectionService');
  publishService = require('../src/services/publish/publishService');
  jobQueue = require('../src/services/publish/jobQueue');
  signals = require('../src/services/publish/signals');
  ({ CODES } = require('../src/services/publish/errors'));
  // The adapters' own waits (Wix media polls and recovery, Shopify file polls) are instant here.
  require('../src/services/publish/providers/wix').__setTestDeps({
    sleep: async () => {}, filePollDelaysMs: [0, 0, 0, 0], liveReadDelaysMs: [0, 0, 0], recoveryDelayMs: 0,
  });
  require('../src/services/publish/providers/shopify').__setTestDeps({ sleep: async () => {} });

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/workspace', require('../src/routes/publishRoutes'));
  app.use('/api/publish', require('../src/routes/publishCallbackRoutes'));
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
}, { timeout: 180000 });

beforeEach(async () => {
  await memory.clear();
  await require('../src/scripts/configPermissions').syncPermissions();
  await m.FeatureFlag.create({ key: 'publish', displayName: 'Publish', enabled: true, implemented: true });
  require('../src/middleware/permissions').clearPermissionCache();
  connectionService.__reset();
  registry.__resetTestAdapters();
  jobQueue.__resetTestDeps();
  jobQueue.__setTestDeps({ autoKick: false, enabled: () => true });
  indexNowCalls.length = 0;
  snapshots.length = 0;
  publishService.__resetTestDeps();
  // Real render and images; IndexNow and the outcome snapshot are not Publish.
  publishService.__setTestDeps({
    indexNow: () => ({ onContentPublished: async (args) => { indexNowCalls.push(args); return { skipped: 'test' }; } }),
    outcome: () => ({ snapshotContent: async (doc, opts) => { snapshots.push({ doc, opts }); } }),
  });
});

after(async () => {
  jobQueue.__resetTestDeps();
  publishService.__resetTestDeps();
  if (server) server.close();
  await Promise.all([wpF, wfF, shF, hsF, wxF, images].filter(Boolean).map((f) => f.close()));
  await memory.disconnect();
  if (ownMongod) await ownMongod.stop();
});

// ─── one flow per provider ────────────────────────────────────────────────

test('WordPress: connect, publish live, update, schedule, editor drafts; connection defaults fill the post (real adapter + fake site)', async () => {
  wpF.reset();
  const { t, conn, record } = await providerFlow('wordpress');

  // Defaults: categories, tags (plus a new tag name of this send) and author.
  let r = await api('PATCH', `${P(t.wsA)}/connections/${conn.id}`, {
    token: t.owner.token, body: { settings: { defaultCategoryIds: ['12'], defaultTagIds: ['45'], defaultAuthorId: '8' } },
  });
  assert.equal(r.status, 200, r.raw);
  const fourth = await newContent(t, { title: 'Storing coffee beans' });
  r = await sendJob(t, fourth, conn, { mode: 'draft', options: { tagNames: ['Brewing'] } });
  assert.equal(r.status, 202, r.raw);
  await runQueue();
  const jr = await jobAndRecord(t, r.body.job.id);
  assert.equal(jr.job.state, 'succeeded', JSON.stringify(jr.job));
  const withDefaults = wpF.state.posts.get(Number(jr.record.remoteId));
  assert.deepEqual(withDefaults.categories, [12]);
  const brewing = wpF.state.tags.find((x) => x.name === 'Brewing');
  assert.ok(brewing, 'the new tag name was created');
  assert.deepEqual([...withDefaults.tags].sort(), [45, brewing.id].sort());
  assert.equal(withDefaults.author, 8);

  // SEO fields went in before the post was live (draft first, then publish).
  const post = wpF.state.posts.get(Number(record.remoteId));
  assert.equal(post.meta._yoast_wpseo_focuskw, 'brew coffee at home');
  const writes = wpF.requests.filter((x) => x.method === 'POST' && /^\/wp\/v2\/posts/.test(x.route || '') && x.json);
  const create = writes.find((x) => x.route === '/wp/v2/posts');
  assert.equal(create.json.status, 'draft', 'a new post is a draft first (D13)');
  assert.equal(create.json.slug, SLUG, 'a new post gets the title slug');
  const update = writes.find((x) => x.route === `/wp/v2/posts/${record.remoteId}` && typeof x.json.content === 'string');
  assert.ok(update, 'the edit was sent to the same post');
  assert.ok(!('slug' in update.json), 'an update keeps the remote slug');
});

test('Webflow: connect, publish live, update, schedule, editor drafts (real adapter + fake API)', async () => {
  wfF.reset();
  await providerFlow('webflow');
  // One body image upload per article (live, scheduled, editor draft): the
  // update of the live one reused its upload through the record's mediaMap.
  const assets = Object.values(wfF.state.assets).filter((a) => a.uploaded);
  assert.equal(assets.length, 3);
});

test('Shopify: connect, publish live, update, schedule, editor drafts; a draft send never hides an article made live in Shopify', async () => {
  shF.reset();
  const { t, conn, content, record } = await providerFlow('shopify');
  const a = shF.article(record.remoteId);
  assert.equal(a.blogId, 'gid://shopify/Blog/1008414248');
  assert.ok(/<p>/.test(a.summary || ''), 'the summary is the description');

  // Our record still says draft, but the article is live in Shopify (the
  // client published it there). A draft send updates it and keeps it live:
  // the adapter gets 'keep', so no isPublished: false is ever sent.
  const updates = () => shF.graphqlRequests().filter((x) => x.body && x.body.operationName === 'SupaRankShopifyArticleUpdate');
  await m.PublishRecord.updateOne({ _id: record.id }, { $set: { remoteStatus: 'draft' } });
  let sent = await sendJob(t, content, conn, { mode: 'draft' });
  assert.equal(sent.status, 202, sent.raw);
  await runQueue();
  let jr = await jobAndRecord(t, sent.body.job.id);
  assert.equal(jr.job.state, 'succeeded', JSON.stringify(jr.job));
  const last = updates().pop();
  assert.equal(last.body.variables.id, record.remoteId);
  assert.ok(!('isPublished' in last.body.variables.article), 'the live status is kept, not set');
  assert.equal(shF.article(record.remoteId).isPublished, true, 'still live in Shopify');
  assert.equal(jr.record.remoteStatus, 'published', 'and recorded as live');

  // An editor's draft send to it: the run sees it is live, records that and
  // refuses (live content needs live permission), with no write to Shopify.
  await m.PublishRecord.updateOne({ _id: record.id }, { $set: { remoteStatus: 'draft' } });
  const writes = updates().length;
  sent = await sendJob(t, content, conn, { mode: 'draft' }, t.editor.token);
  assert.equal(sent.status, 202, sent.raw);
  await runQueue();
  jr = await jobAndRecord(t, sent.body.job.id);
  assert.equal(jr.job.state, 'failed');
  assert.equal(jr.job.error.code, CODES.LIVE_NOT_ALLOWED);
  assert.match(jr.job.error.message, /live on this site/);
  assert.equal(updates().length, writes, 'nothing was written');
  assert.equal(jr.record.remoteStatus, 'published');
  assert.equal(jr.record.lastError.code, CODES.LIVE_NOT_ALLOWED);
});

test('HubSpot: connect, publish live, update, schedule, editor drafts (real adapter + fake API)', async () => {
  hsF.reset();
  const { record } = await providerFlow('hubspot');
  const p = hsF.portal().posts.get(record.remoteId);
  assert.equal(p.live.postBody, p.draft.postBody, 'the update was pushed live');
  assert.equal(p.live.blogAuthorId, '4183274253');
});

test('Wix: connect, publish live, update, schedule, editor drafts; a create Wix saved but answered 503 is found, not sent twice', async () => {
  const { t, conn } = await providerFlow('wix');
  const before = wxF.state.drafts.size;
  wxF.setMode('create_5xx_after_save');
  try {
    const content = await newContent(t, { title: 'Water temperature for tea' });
    const sent = await sendJob(t, content, conn, { mode: 'publish' });
    assert.equal(sent.status, 202, sent.raw);
    await runQueue();
    const jr = await jobAndRecord(t, sent.body.job.id);
    assert.equal(jr.job.state, 'succeeded', JSON.stringify(jr.job));
    assert.equal(jr.record.remoteStatus, 'published');
    assert.equal(wxF.state.drafts.size, before + 1, 'the post Wix saved was found, not created again');
    assert.ok(jr.record.url.endsWith('/post/water-temperature-for-tea'));
  } finally {
    wxF.setMode('ok');
  }
});

// ─── retries never duplicate ──────────────────────────────────────────────

test('WordPress: a send that failed after the post was created is retried as an update (queue retry and person retry), never as a second post', async () => {
  wpF.reset();
  const t = await seedOrg('wpretry');
  const conn = await connect(t, 'wordpress');
  const base = P(t.wsA);

  // 500 on the two writes after the create (SEO meta, then the publish flip):
  // a retryable failure after the post exists.
  const content = await newContent(t);
  wpF.inject({ method: 'POST', route: /^\/wp\/v2\/posts\/\d+$/, status: 500, json: { code: 'internal_server_error', message: 'There has been a critical error on this website.', data: { status: 500 } }, times: 2 });
  const sent = await sendJob(t, content, conn, { mode: 'publish' });
  await runQueue();
  let job = await m.PublishJob.findById(sent.body.job.id).lean();
  assert.equal(job.state, 'queued', JSON.stringify(job.error));
  assert.equal(job.error.code, CODES.UPSTREAM);
  assert.equal(job.options.lookupFirst, true, 'the next attempt looks first');
  assert.equal(job.phase, 'send', 'back in the queue with its control phase');
  assert.equal(wpF.state.posts.size, 1, 'the post was created before the failure');
  const [postId] = [...wpF.state.posts.keys()];
  let rec = await m.PublishRecord.findOne({ contentId: content._id }).lean();
  assert.equal(rec.remoteId, String(postId), 'the record keeps the remote post (err.detail.remoteId)');
  assert.equal(rec.editUrl, `https://wp.test/wp-admin/post.php?post=${postId}&action=edit`);
  assert.equal(rec.remoteStatus, 'draft');

  jobQueue.__setTestDeps({ now: () => Date.now() + 61 * 1000 });
  try {
    await runQueue();
  } finally {
    jobQueue.__setTestDeps({ now: () => Date.now() });
  }
  job = await m.PublishJob.findById(sent.body.job.id).lean();
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  assert.equal(job.attempts, 2);
  assert.equal(wpF.state.posts.size, 1, 'no second post');
  assert.equal(wpF.state.media.size, 2, 'two images, two uploads: the retry reused them (err.detail.mediaMap)');
  rec = await m.PublishRecord.findOne({ contentId: content._id }).lean();
  assert.equal(rec.remoteStatus, 'published');
  assert.equal(rec.url, `https://wp.test/blog/${SLUG}/`);

  // A refusal after the create fails the job at once; the person's retry
  // updates that same draft.
  const second = await newContent(t, { title: 'A second article about grinders' });
  wpF.inject({ method: 'POST', route: /^\/wp\/v2\/posts\/\d+$/, status: 400, json: { code: 'rest_invalid_param', message: 'Invalid parameter(s): status', data: { status: 400 } }, times: 2 });
  const s2 = await sendJob(t, second, conn, { mode: 'publish' });
  await runQueue();
  job = await m.PublishJob.findById(s2.body.job.id).lean();
  assert.equal(job.state, 'failed');
  assert.equal(job.error.code, CODES.VALIDATION);
  assert.equal(wpF.state.posts.size, 2);
  const rec2 = await m.PublishRecord.findOne({ contentId: second._id }).lean();
  assert.ok(rec2.remoteId, 'the created draft is remembered');
  assert.equal(rec2.lastError.code, CODES.VALIDATION);
  const view = (await api('GET', `${base}/records?status=failed`, { token: t.owner.token })).body.records;
  assert.deepEqual(view.map((x) => [x.remoteId, x.lastJobId]), [[rec2.remoteId, s2.body.job.id]]);

  const retried = await api('POST', `${base}/jobs/${s2.body.job.id}/retry`, { token: t.owner.token });
  assert.equal(retried.status, 202, retried.raw);
  await runQueue();
  job = await m.PublishJob.findById(retried.body.job.id).lean();
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  assert.ok(job.steps.some((s) => s.step === 'lookup'), 'the retry looked the post up first');
  assert.equal(wpF.state.posts.size, 2, 'no third post');
  assert.equal(wpF.state.media.size, 4, 'each article uploaded its two images once');
  const final = await m.PublishRecord.findOne({ contentId: second._id }).lean();
  assert.equal(final.remoteId, rec2.remoteId);
  assert.equal(final.remoteStatus, 'published');
  assert.equal(final.lastError.code, null);
});

/** The real WordPress adapter, except that the answer of its next upsert is lost after the site applied it. */
function loseNextWordpressAnswer() {
  const real = registry.getAdapter('wordpress');
  const { PublishError } = require('../src/services/publish/errors');
  const lost = { next: true };
  registry.__setTestAdapter('wordpress', {
    ...real,
    async upsertPost(c, payload, ctx) {
      const res = await real.upsertPost(c, payload, ctx);
      if (!lost.next) return res;
      lost.next = false;
      throw new PublishError(CODES.SITE_UNREACHABLE, undefined, { provider: 'wordpress' });
    },
  });
  return lost;
}

test('WordPress: a live first send whose answer was lost is found by its slug on the retry and updated, never refused or sent twice', async () => {
  wpF.reset();
  const t = await seedOrg('wplost');
  const conn = await connect(t, 'wordpress');
  const content = await newContent(t);
  loseNextWordpressAnswer();
  const sent = await sendJob(t, content, conn, { mode: 'publish' });
  assert.equal(sent.status, 202, sent.raw);
  await runQueue();
  let job = await m.PublishJob.findById(sent.body.job.id).lean();
  assert.equal(job.state, 'queued', JSON.stringify(job.error));
  assert.equal(job.options.lookupFirst, true, 'the next attempt looks first');
  const live = [...wpF.state.posts.values()].filter((p) => p.status === 'publish');
  assert.equal(live.length, 1, 'the post went live before the answer was lost');
  assert.equal(live[0].slug, SLUG);
  assert.equal(await m.PublishRecord.countDocuments({ contentId: content._id, remoteId: { $ne: null } }), 0, 'we never learned its id');

  jobQueue.__setTestDeps({ now: () => Date.now() + 61 * 1000 });
  try {
    await runQueue();
  } finally {
    jobQueue.__setTestDeps({ now: () => Date.now() });
  }
  job = await m.PublishJob.findById(sent.body.job.id).lean();
  // Pending on the adapters: findExisting returns createdAfterChecked: true
  // for a slug match it dated at or after the first attempt.
  assert.equal(job.state, 'succeeded', `the retry adopts our own live post: ${JSON.stringify(job.error)}`);
  assert.notEqual(job.error && job.error.code, CODES.INTERRUPTED);
  assert.ok(job.steps.some((s) => s.step === 'lookup'));
  assert.equal(wpF.state.posts.size, 1, 'no second post');
  const rec = await m.PublishRecord.findOne({ contentId: content._id }).lean();
  assert.equal(rec.remoteId, String(live[0].id));
  assert.equal(rec.remoteStatus, 'published');
  assert.equal(rec.url, `https://wp.test/blog/${SLUG}/`);
});

test('WordPress: a live post of the site older than the first attempt is never taken over by a retry', async () => {
  wpF.reset();
  const t = await seedOrg('wpolder');
  const conn = await connect(t, 'wordpress');
  const content = await newContent(t, { title: 'Pour-over ratios' });

  // The site's own live post with that address, from two hours ago (sent by
  // us once, then unlinked: nothing here knows it any more).
  wpF.state.now = () => Date.now() - 2 * 60 * 60 * 1000;
  let sent = await sendJob(t, content, conn, { mode: 'publish' });
  await runQueue();
  const old = (await jobAndRecord(t, sent.body.job.id)).record;
  assert.equal(old.remoteStatus, 'published');
  assert.equal((await api('DELETE', `${P(t.wsA)}/records/${old.id}`, { token: t.owner.token })).status, 204);
  wpF.state.now = () => Date.now();
  const before = JSON.stringify(wpF.state.posts.get(Number(old.remoteId)));

  // A new send whose create failed (the site may have written): the retry looks first.
  wpF.inject({ method: 'POST', route: '/wp/v2/posts', status: 500, json: { code: 'internal_server_error', message: 'There has been a critical error on this website.', data: { status: 500 } } });
  sent = await sendJob(t, content, conn, { mode: 'publish' });
  await runQueue();
  let job = await m.PublishJob.findById(sent.body.job.id).lean();
  assert.equal(job.state, 'queued', JSON.stringify(job.error));
  assert.equal(job.options.lookupFirst, true);
  jobQueue.__setTestDeps({ now: () => Date.now() + 61 * 1000 });
  try {
    await runQueue();
  } finally {
    jobQueue.__setTestDeps({ now: () => Date.now() });
  }
  job = await m.PublishJob.findById(sent.body.job.id).lean();
  assert.ok(job.steps.some((s) => s.step === 'lookup'), 'the retry looked first');
  assert.equal(JSON.stringify(wpF.state.posts.get(Number(old.remoteId))), before, 'the older live post is untouched');
  const rec = await m.PublishRecord.findOne({ contentId: content._id }).lean();
  assert.notEqual(rec && rec.remoteId, old.remoteId, 'never recorded as ours');
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  assert.equal(wpF.state.posts.size, 2, 'our own new post');
  assert.equal(rec.url, 'https://wp.test/blog/pour-over-ratios-2/', 'WordPress gave it its own address');
});

test('WordPress: a 404 from an update of a post that is still on the site fails the job; it never creates a second post', async () => {
  wpF.reset();
  const t = await seedOrg('wp404');
  const conn = await connect(t, 'wordpress');
  const content = await newContent(t);
  let sent = await sendJob(t, content, conn, { mode: 'draft' });
  await runQueue();
  assert.equal((await m.PublishJob.findById(sent.body.job.id).lean()).state, 'succeeded');
  const rec = await m.PublishRecord.findOne({ contentId: content._id }).lean();
  const posts = wpF.state.posts.size;

  wpF.inject({ method: 'POST', route: /^\/wp\/v2\/posts\/\d+$/, status: 404, json: { code: 'rest_post_invalid_id', message: 'Invalid post ID.', data: { status: 404 } } });
  sent = await sendJob(t, content, conn, { mode: 'draft' });
  await runQueue();
  const job = await m.PublishJob.findById(sent.body.job.id).lean();
  assert.equal(job.state, 'failed', JSON.stringify(job.error));
  assert.equal(job.error.code, CODES.NOT_FOUND);
  assert.equal(wpF.state.posts.size, posts, 'no second post');
  assert.equal((await m.PublishRecord.findOne({ contentId: content._id }).lean()).remoteId, rec.remoteId, 'the record keeps its post');
});

test('WordPress: an update of a post the client trashed sends a new post with the article address, default terms and author', async () => {
  wpF.reset();
  const t = await seedOrg('wptrash');
  const conn = await connect(t, 'wordpress');
  const r = await api('PATCH', `${P(t.wsA)}/connections/${conn.id}`, {
    token: t.owner.token, body: { settings: { defaultCategoryIds: ['12'], defaultTagIds: ['45'], defaultAuthorId: '8' } },
  });
  assert.equal(r.status, 200, r.raw);
  const content = await newContent(t, { slug: 'brew-guide' });
  let sent = await sendJob(t, content, conn, { mode: 'publish' });
  await runQueue();
  const first = (await jobAndRecord(t, sent.body.job.id)).record;
  const old = wpF.state.posts.get(Number(first.remoteId));
  assert.deepEqual([old.slug, old.categories, old.tags, old.author], ['brew-guide', [12], [45], 8]);

  // The client moves the post to the trash; the article is sent again.
  old.status = 'trash';
  sent = await sendJob(t, content, conn, { mode: 'publish' });
  await runQueue();
  const jr = await jobAndRecord(t, sent.body.job.id);
  assert.equal(jr.job.state, 'succeeded', JSON.stringify(jr.job));
  assert.notEqual(jr.record.remoteId, first.remoteId);
  const post = wpF.state.posts.get(Number(jr.record.remoteId));
  assert.deepEqual([post.slug, post.categories, post.tags, post.author, post.status], ['brew-guide', [12], [45], 8, 'publish'], 'what a new post gets');
  assert.equal(jr.record.url, 'https://wp.test/blog/brew-guide/', 'the same address as before');
  assert.deepEqual([jr.record.categoryIds, jr.record.tagIds, jr.record.authorId], [['12'], ['45'], '8']);
  assert.ok(jr.job.result.warnings.includes('The earlier post was not found on the site. A new post was created.'));
  assert.equal((await m.Content.findById(content._id).lean()).publishedUrl, jr.record.url);
});

test('WordPress: a send after an interrupted one never takes over a live post the client published later at that address', async () => {
  wpF.reset();
  const t = await seedOrg('wplater');
  const conn = await connect(t, 'wordpress');
  const DAY = 24 * 60 * 60 * 1000;
  const content = await newContent(t, { title: 'Pour-over ratios' });

  // Four days ago: the send stopped right after it may have written (a restart), and no post was made.
  const first = (await sendJob(t, content, conn, { mode: 'publish' })).body.job;
  const claimed = await jobQueue.claimNext();
  assert.equal(String(claimed._id), first.id);
  await m.PublishJob.updateOne({ _id: claimed._id }, { $set: { remoteWriteStarted: true } });
  jobQueue.__setTestDeps({ now: () => Date.now() + 3 * 60 * 1000 });
  try {
    assert.deepEqual(await jobQueue.sweepStale(), { requeued: 0, failed: 1 });
  } finally {
    jobQueue.__setTestDeps({ now: () => Date.now() });
  }
  const fourDaysAgo = Date.now() - 4 * DAY;
  await m.PublishJob.updateOne({ _id: claimed._id }, {
    $set: { 'options.firstAttemptAt': new Date(fourDaysAgo).toISOString(), 'options.wroteUntil': new Date(fourDaysAgo + 3 * 60 * 1000).toISOString() },
  });

  // Two days ago: the client published their own copy at that address (sent
  // through us, then unlinked: nothing here knows it).
  wpF.state.now = () => Date.now() - 2 * DAY;
  const copy = await newContent(t, { title: 'Pour-over ratios' });
  const copySent = await sendJob(t, copy, conn, { mode: 'publish' });
  await runQueue();
  const theirs = (await jobAndRecord(t, copySent.body.job.id)).record;
  assert.equal((await api('DELETE', `${P(t.wsA)}/records/${theirs.id}`, { token: t.owner.token })).status, 204);
  wpF.state.now = () => Date.now();
  assert.equal(wpF.state.posts.get(Number(theirs.remoteId)).slug, 'pour-over-ratios');
  const before = JSON.stringify(wpF.state.posts.get(Number(theirs.remoteId)));

  // Today the person sends the article again from the dialog.
  const again = await sendJob(t, content, conn, { mode: 'publish' });
  assert.equal(again.status, 202, again.raw);
  await runQueue();
  const jr = await jobAndRecord(t, again.body.job.id);
  assert.ok((await m.PublishJob.findById(again.body.job.id).lean()).steps.some((s) => s.step === 'lookup'), 'it looked first');
  assert.equal(JSON.stringify(wpF.state.posts.get(Number(theirs.remoteId))), before, 'the client\'s post is untouched');
  assert.equal(jr.job.state, 'failed');
  assert.equal(jr.job.error.code, CODES.INTERRUPTED);
  assert.match(jr.job.error.message, /unlink this article in Published/);
  assert.equal(jr.record.remoteId, null, 'never recorded as ours');
  assert.equal(wpF.state.posts.size, 1, 'and no second post');

  // The way out the message names: unlink, then send again. The new post gets its own address.
  assert.equal((await api('DELETE', `${P(t.wsA)}/records/${jr.record.id}`, { token: t.owner.token })).status, 204);
  const fresh = await sendJob(t, content, conn, { mode: 'publish' });
  await runQueue();
  const done = await jobAndRecord(t, fresh.body.job.id);
  assert.equal(done.job.state, 'succeeded', JSON.stringify(done.job));
  assert.equal(done.record.url, 'https://wp.test/blog/pour-over-ratios-2/');
  assert.equal(JSON.stringify(wpF.state.posts.get(Number(theirs.remoteId))), before, 'the client\'s post is still untouched');
});

// ─── a refused sign-in during a job ───────────────────────────────────────

test('a provider 401 during a job flips the connection to needs_reconnect and tells the managers once', async () => {
  wpF.reset();
  const t = await seedOrg('wp401');
  const conn = await connect(t, 'wordpress');
  const base = P(t.wsA);
  const content = await newContent(t);

  wpF.setMode('invalid_auth');
  try {
    const sent = await sendJob(t, content, conn, { mode: 'publish' });
    assert.equal(sent.status, 202, sent.raw);
    await runQueue();
    const job = await m.PublishJob.findById(sent.body.job.id).lean();
    assert.equal(job.state, 'failed');
    assert.equal(job.error.code, CODES.AUTH_FAILED);
    let row = await m.PublishConnection.findById(conn.id).lean();
    assert.equal(row.status, 'needs_reconnect');
    assert.ok(row.needsReconnectAt);
    let notes = await m.Notification.find({ type: 'publish.connection_broken' }).lean();
    assert.deepEqual(notes.map((x) => String(x.userId)).sort(), [String(t.owner.user._id), String(t.admin.user._id)].sort(), 'owner and admin, once each');
    assert.ok(notes.every((x) => x.link === `/workspace/${t.wsA.workspaceNumber}/publish/connections`));
    assert.ok(notes.every((x) => !/—/.test(`${x.title} ${x.body}`)));

    // A test while it is still refused says so and tells nobody again.
    const check = await api('POST', `${base}/connections/${conn.id}/test`, { token: t.owner.token });
    assert.equal(check.status, 200, check.raw);
    assert.equal(check.body.check.ok, false);
    assert.equal(check.body.check.code, CODES.AUTH_FAILED);
    notes = await m.Notification.find({ type: 'publish.connection_broken' }).lean();
    assert.equal(notes.length, 2);

    // New sends wait for the reconnect.
    const refused = await sendJob(t, content, conn, { mode: 'publish' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, CODES.NOT_CONNECTED);
    row = await m.PublishConnection.findById(conn.id).lean();
    assert.equal(row.status, 'needs_reconnect');
  } finally {
    wpF.setMode('ok');
  }

  // Reconnected: the same row works again, nobody is told anything.
  const re = await api('PUT', `${base}/connections/${conn.id}/credentials`, {
    token: t.owner.token, body: { method: 'app_password', fields: PROVIDERS.wordpress.good() },
  });
  assert.equal(re.status, 200, re.raw);
  assert.equal(re.body.connection.status, 'connected');
  const again = await sendJob(t, content, conn, { mode: 'publish' });
  assert.equal(again.status, 202, again.raw);
  await runQueue();
  assert.equal((await m.PublishJob.findById(again.body.job.id).lean()).state, 'succeeded');
  assert.equal(await m.Notification.countDocuments({ type: 'publish.connection_broken' }), 2);
});

// ─── sign-in flows ────────────────────────────────────────────────────────

test('Shopify OAuth: the callback hands the whole signed query to the adapter; a tampered one is refused; a reconnect updates the same row; the rotated refresh token is saved', async () => {
  process.env.SHOPIFY_CLIENT_ID = shF.state.fixtures.oauthClientId;
  process.env.SHOPIFY_CLIENT_SECRET = shF.state.fixtures.oauthClientSecret;
  try {
    const t = await seedOrg('shopoauth');
    const base = P(t.wsA);
    const start = async () => {
      const r = await api('GET', `${base}/connections/oauth/shopify/auth-url?shop=acme-coffee`, { token: t.owner.token });
      assert.equal(r.status, 200, r.raw);
      assert.deepEqual(Object.keys(r.body).sort(), ['authUrl', 'nonce']);
      // The store approves: the fake answers with the signed redirect to our callback.
      const location = await redirectOf(r.body.authUrl);
      const u = new URL(location);
      assert.equal(`${u.origin}${u.pathname}`, 'https://app.suparank.test/api/publish/oauth/callback');
      return { nonce: r.body.nonce, query: Object.fromEntries(u.searchParams) };
    };
    const callback = (flow, hmacQuery = flow.query) => api('POST', '/api/publish/oauth/callback', {
      token: t.owner.token,
      body: { code: flow.query.code, state: flow.query.state, shop: flow.query.shop, hmacQuery },
      headers: { 'X-Publish-Nonce': flow.nonce },
    });

    const flow = await start();
    let r = await callback(flow, { ...flow.query, timestamp: String(Number(flow.query.timestamp) - 1) });
    assert.equal(r.status, 400, r.raw);
    assert.equal(r.body.code, CODES.BAD_STATE);
    assert.equal(r.body.success, false);
    assert.equal(r.body.provider, 'shopify');
    assert.equal(r.body.workspaceNumber, t.wsA.workspaceNumber, 'a number, as on success');
    assert.equal(await m.PublishConnection.countDocuments(), 0);

    r = await callback(flow);
    assert.equal(r.status, 200, r.raw);
    assert.deepEqual(r.body, { success: true, provider: 'shopify', workspaceNumber: t.wsA.workspaceNumber, connectionId: r.body.connectionId });
    const id = r.body.connectionId;
    let row = await m.PublishConnection.findById(id).select('+credentials').lean();
    assert.equal(row.authMethod, 'oauth');
    assert.deepEqual(row.scopes, ['write_content', 'write_files']);
    const first = credentials.open(row.credentials);
    assert.match(first.refreshToken, /^shprt_/);
    for (const v of [first.accessToken, first.refreshToken]) secrets.add(v);

    // The same store again: the row is updated, never PUBLISH_CONNECTION_EXISTS.
    await m.PublishConnection.updateOne({ _id: id }, { $set: { status: 'needs_reconnect', statusReason: 'rejected' } });
    r = await callback(await start());
    assert.equal(r.status, 200, r.raw);
    assert.equal(r.body.connectionId, id);
    assert.equal(await m.PublishConnection.countDocuments(), 1);
    row = await m.PublishConnection.findById(id).select('+credentials').lean();
    assert.equal(row.status, 'connected');
    const second = credentials.open(row.credentials);
    assert.notEqual(second.accessToken, first.accessToken);
    secrets.add(second.accessToken);
    secrets.add(second.refreshToken);

    // An expiring token is refreshed before the call; the whole credentials
    // object (with the rotated refresh token) is saved.
    await m.PublishConnection.updateOne({ _id: id }, { $set: { tokenExpiresAt: new Date(Date.now() + 5000) } });
    const check = await api('POST', `${base}/connections/${id}/test`, { token: t.owner.token });
    assert.equal(check.status, 200, check.raw);
    assert.equal(check.body.check.ok, true, JSON.stringify(check.body.check));
    row = await m.PublishConnection.findById(id).select('+credentials').lean();
    const third = credentials.open(row.credentials);
    assert.notEqual(third.refreshToken, second.refreshToken, 'the rotated refresh token is kept');
    assert.notEqual(third.accessToken, second.accessToken);
    assert.equal(third.shopDomain, 'acme-coffee.myshopify.com');
    assert.ok(row.tokenExpiresAt > new Date(Date.now() + 30 * 60 * 1000));
    secrets.add(third.accessToken);
    secrets.add(third.refreshToken);
  } finally {
    delete process.env.SHOPIFY_CLIENT_ID;
    delete process.env.SHOPIFY_CLIENT_SECRET;
  }
});

test('HubSpot OAuth: the app is uninstalled only with the last connection of a portal', async () => {
  process.env.HUBSPOT_CLIENT_ID = fakeHubspot.CLIENT.id;
  process.env.HUBSPOT_CLIENT_SECRET = fakeHubspot.CLIENT.secret;
  try {
    hsF.reset();
    hsF.addCode('na1-second-auth-code');
    const t = await seedOrg('hsoauth');
    const connectWith = async (ws, code) => {
      const r = await api('GET', `${P(ws)}/connections/oauth/hubspot/auth-url`, { token: t.owner.token });
      assert.equal(r.status, 200, r.raw);
      const state = new URL(r.body.authUrl).searchParams.get('state');
      const cb = await api('POST', '/api/publish/oauth/callback', {
        token: t.owner.token, body: { code, state }, headers: { 'X-Publish-Nonce': r.body.nonce },
      });
      assert.equal(cb.status, 200, cb.raw);
      return cb.body.connectionId;
    };
    const a = await connectWith(t.wsA, hsF.goodCode);
    const b = await connectWith(t.wsB, 'na1-second-auth-code');
    const rows = await m.PublishConnection.find({}).lean();
    assert.deepEqual(rows.map((x) => x.account.hubspotPortalId), ['1234567', '1234567']);
    const uninstalls = () => hsF.requests.filter((x) => x.method === 'DELETE' && /^\/appinstalls\//.test(x.path)).length;

    let r = await api('DELETE', `${P(t.wsA)}/connections/${a}`, { token: t.owner.token });
    assert.equal(r.status, 204, r.raw);
    assert.equal(uninstalls(), 0, 'another workspace still uses this portal');
    r = await api('DELETE', `${P(t.wsB)}/connections/${b}`, { token: t.owner.token });
    assert.equal(r.status, 204, r.raw);
    assert.equal(uninstalls(), 1, 'the last connection of the portal uninstalls the app');
  } finally {
    delete process.env.HUBSPOT_CLIENT_ID;
    delete process.env.HUBSPOT_CLIENT_SECRET;
  }
});

test('Webflow OAuth: the site picked at the start reaches the code exchange', async () => {
  process.env.WEBFLOW_CLIENT_ID = fakeWebflow.APP.clientId;
  process.env.WEBFLOW_CLIENT_SECRET = fakeWebflow.APP.clientSecret;
  process.env.PUBLISH_WEBFLOW_AUTH_BASE = wfF.origin;
  try {
    wfF.reset();
    const t = await seedOrg('wfoauth');
    const flow = async (siteId) => {
      const r = await api('GET', `${P(t.wsA)}/connections/oauth/webflow/auth-url?siteId=${encodeURIComponent(siteId)}`, { token: t.owner.token });
      assert.equal(r.status, 200, r.raw);
      const location = new URL(await redirectOf(r.body.authUrl));
      return api('POST', '/api/publish/oauth/callback', {
        token: t.owner.token,
        body: { code: location.searchParams.get('code'), state: location.searchParams.get('state') },
        headers: { 'X-Publish-Nonce': r.body.nonce },
      });
    };
    let r = await api('GET', `${P(t.wsA)}/connections/oauth/webflow/auth-url?siteId=not%20an%20id`, { token: t.owner.token });
    assert.equal(r.status, 400, r.raw);
    assert.equal(r.body.code, CODES.INVALID_CREDENTIALS_FORMAT);

    // The grant does not cover that site: the adapter says so (it got the id).
    r = await flow(fakeWebflow.IDS.site2);
    assert.equal(r.status, 422, r.raw);
    assert.equal(r.body.code, CODES.VALIDATION);
    assert.equal(r.body.provider, 'webflow');
    assert.equal(r.body.workspaceNumber, t.wsA.workspaceNumber);
    assert.equal(await m.PublishConnection.countDocuments(), 0);

    r = await flow(fakeWebflow.IDS.site);
    assert.equal(r.status, 200, r.raw);
    const row = await m.PublishConnection.findById(r.body.connectionId).lean();
    assert.equal(row.authMethod, 'oauth');
    assert.equal(row.settings.siteId, fakeWebflow.IDS.site);
  } finally {
    delete process.env.WEBFLOW_CLIENT_ID;
    delete process.env.WEBFLOW_CLIENT_SECRET;
    delete process.env.PUBLISH_WEBFLOW_AUTH_BASE;
  }
});

// ─── settings ─────────────────────────────────────────────────────────────

test('Webflow settings: another collection rebuilds the field map; a field map of slugs replaces it; wrong fields are refused', async () => {
  wfF.reset();
  const t = await seedOrg('wfsettings');
  const conn = await connect(t, 'webflow');
  const url = `${P(t.wsA)}/connections/${conn.id}`;

  let r = await api('PATCH', url, { token: t.owner.token, body: { settings: { fieldMap: { body: 'post-body', seoTitle: 'seo-title', metaDescription: '', mainImage: 'main-image' } } } });
  assert.equal(r.status, 200, r.raw);
  let row = await m.PublishConnection.findById(conn.id).lean();
  assert.deepEqual(row.settings.fieldMap, {
    body: { id: 'f0000000000000000000body', slug: 'post-body', type: 'RichText', displayName: 'Post Body' },
    summary: null,
    seoTitle: { id: 'f00000000000000000seottl', slug: 'seo-title', type: 'PlainText', displayName: 'SEO Title' },
    metaDescription: null,
    mainImage: { id: 'f00000000000000000mainim', slug: 'main-image', type: 'Image', displayName: 'Main Image' },
    mainImageAlt: null,
    publishDate: null,
  }, 'a full replace, stored as the adapter refs');
  assert.equal(r.body.connection.settings.fieldMap.body.slug, 'post-body');

  for (const [fieldMap, why] of [
    [{ body: 'no-such-field' }, 'unknown field'],
    [{ body: 'seo-title' }, 'the body needs a rich text field'],
    [{ seoTitle: 'seo-title' }, 'the body is required'],
    [{ body: 'post-body', summary: 'post-body' }, 'one field per part'],
  ]) {
    r = await api('PATCH', url, { token: t.owner.token, body: { settings: { fieldMap } } });
    assert.equal(r.status, 422, `${why}: ${r.raw}`);
    assert.equal(r.body.code, CODES.VALIDATION);
    assert.doesNotMatch(r.body.error, /—/);
  }

  // Another collection: the map is rebuilt from its fields.
  r = await api('PATCH', url, { token: t.owner.token, body: { settings: { collectionId: fakeWebflow.IDS.authors } } });
  assert.equal(r.status, 200, r.raw);
  row = await m.PublishConnection.findById(conn.id).lean();
  assert.equal(row.settings.collectionId, fakeWebflow.IDS.authors);
  assert.equal(row.settings.collectionSlug, 'author');
  assert.equal(row.settings.fieldMap.body.slug, 'bio');
  assert.equal(row.settings.fieldMap.mainImage.slug, 'picture');
  r = await api('PATCH', url, { token: t.owner.token, body: { settings: { collectionId: fakeWebflow.IDS.products } } });
  assert.equal(r.status, 422, 'an ecommerce collection is never a blog');
  r = await api('PATCH', url, { token: t.owner.token, body: { settings: { collectionId: fakeWebflow.IDS.blog } } });
  assert.equal(r.status, 200, r.raw);
  row = await m.PublishConnection.findById(conn.id).lean();
  assert.equal(row.settings.fieldMap.body.slug, 'post-body');
  assert.equal(row.settings.fieldMap.seoTitle.slug, 'seo-title');
  assert.equal(row.settings.collectionSlug, 'blog');

  // Destinations name Webflow fields by their display name.
  r = await api('GET', `${url}/destinations`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  const body = r.body.destinations.fields.find((f) => f.slug === 'post-body');
  assert.deepEqual(body, { id: 'f0000000000000000000body', name: 'Post Body', slug: 'post-body', type: 'RichText' });
});

test('provider banners follow the monitor rule: minor, major and critical only, from a read at most 30 minutes old', async () => {
  const t = await seedOrg('incident');
  const now = new Date();
  await m.PublishProviderStatus.create({ provider: 'shopify', statusPage: { indicator: 'minor', description: 'Admin API delays', checkedAt: now } });
  await m.PublishProviderStatus.create({ provider: 'wix', statusPage: { indicator: 'maintenance', description: 'Planned work', checkedAt: now } });
  await m.PublishProviderStatus.create({ provider: 'hubspot', statusPage: { indicator: 'major', description: 'Old news', checkedAt: new Date(Date.now() - 31 * 60 * 1000) } });
  const r = await api('GET', `${P(t.wsA)}/providers`, { token: t.editor.token });
  assert.equal(r.status, 200, r.raw);
  const byId = Object.fromEntries(r.body.providers.map((p) => [p.id, p]));
  assert.deepEqual(Object.keys(byId), ['wordpress', 'webflow', 'shopify', 'hubspot', 'wix'], 'the five real adapters load');
  assert.deepEqual(byId.shopify.incident, { indicator: 'minor', description: 'Admin API delays' });
  assert.equal(byId.wix.incident, null);
  assert.equal(byId.hubspot.incident, null, 'a stale read shows no banner');
});

test('a workspace moved to another organization takes its connections, records and jobs along', async () => {
  wpF.reset();
  const t = await seedOrg('move');
  const conn = await connect(t, 'wordpress');
  const content = await newContent(t);
  await sendJob(t, content, conn, { mode: 'draft' });
  await runQueue();
  const other = await m.Organization.create({ name: 'Org other', ownerId: t.owner.user._id, slug: `org-other-${n++}` });
  const moved = await connectionService.moveWorkspaceRows(t.wsA._id, other._id);
  assert.deepEqual(moved, { connections: 1, records: 1, jobs: 1 });
  for (const Model of [m.PublishConnection, m.PublishRecord, m.PublishJob]) {
    assert.equal(await Model.countDocuments({ organizationId: other._id }), 1);
    assert.equal(await Model.countDocuments({ organizationId: t.org._id }), 0);
  }
});

// ─── secrets ──────────────────────────────────────────────────────────────

test('no response in this file carried a credential or a sealed blob', () => {
  assert.ok(responses.length > 80, `only ${responses.length} responses were checked`);
  for (const v of [WP_EDITOR.password, fakeWebflow.TOKENS.full, fakeHubspot.TOKENS.serviceKeyWithOauth]) secrets.add(v);
  if (shF) secrets.add(shF.state.fixtures.clientSecret);
  if (wxF) secrets.add(wxF.state.apiKey);
  for (const raw of responses) {
    for (const secret of secrets) {
      const at = raw.indexOf(secret);
      assert.ok(at < 0, `a response carried a secret (${secret.slice(0, 4)}...): ${raw.slice(0, 80)} ... ${raw.slice(Math.max(0, at - 120), at)}`);
    }
    assert.doesNotMatch(raw, SEALED_RE, 'a response carried a sealed credential');
  }
});
