/**
 * Publish REST API (pub/SPEC.md section 5) end to end.
 *
 * Real publishRoutes + publishCallbackRoutes (as index.js mounts them), real
 * controllers, services, queue and models, in-memory MongoDB. The CMS is a
 * fake adapter registered with the provider registry's __setTestAdapter (an
 * in-memory WordPress, and an OAuth platform in the HubSpot slot). The
 * renderer and image resolver are injected fakes; IndexNow and the outcome
 * snapshot are spies. No network.
 *
 * Covers: who may read, manage and send (owner, admin, editor, viewer,
 * client), impersonation (reads only), the feature flag, connect validated
 * before store, the per-org try limit and the 10 connection limit, settings
 * whitelist, reconnect, test, destinations, workspace isolation, publish end
 * to end (record, Content.publishedUrl / status / publishedAt / platform,
 * IndexNow, outcome snapshot, revision untouched), done articles keep their
 * status, drafts never set the URL, editor live opt-in, schedule then
 * go-live, cancel restores the article, one active job, 30 jobs per hour,
 * retry looks the post up first, records refresh and unlink, disconnect, the
 * OAuth and WordPress authorize callbacks, and that no response ever carries
 * a secret.
 *
 *   node --test tests/publishRoutes.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.ACCESS_TOKEN_SECRET = 'publish-access-secret';
process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
process.env.APP_URL = 'https://app.suparank.test';

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const { syncPermissions } = require('../src/scripts/configPermissions');
const FeatureFlag = require('../src/models/FeatureFlag');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const Workspace = require('../src/models/Workspace');
const Content = require('../src/models/Content');
const AuditLog = require('../src/models/AuditLog');
const Notification = require('../src/models/Notification');
const PublishConnection = require('../src/models/PublishConnection');
const PublishRecord = require('../src/models/PublishRecord');
const PublishJob = require('../src/models/PublishJob');
const { OrgLock } = require('../src/services/orgLock');
const permissions = require('../src/middleware/permissions');
const registry = require('../src/services/publish/providers');
const credentials = require('../src/services/publish/credentials');
const connectionService = require('../src/services/publish/connectionService');
const publishService = require('../src/services/publish/publishService');
const jobQueue = require('../src/services/publish/jobQueue');
const { PublishError, CODES } = require('../src/services/publish/errors');

const GOOD_PASSWORD = 'abcd EFGH ijkl MNOP qrst UVWX';
const HS_ACCESS = 'hs-access-SECRET-0000111122223333';
const HS_REFRESH = 'hs-refresh-SECRET-4444555566667777';
const SEALED_RE = /[0-9a-f]{32}:[0-9a-f]{32}:[0-9a-f]+/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}
/** One queue pass with the queue clock moved past a retry back-off. */
async function tickLater(ms = 61 * 1000) {
  jobQueue.__setTestDeps({ now: () => Date.now() + ms });
  try {
    await jobQueue.tick();
  } finally {
    jobQueue.__setTestDeps({ now: () => Date.now() });
  }
}
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(10);
  }
  return false;
}

// ─── fake CMS adapters ────────────────────────────────────────────────────

function makeCms(id, name, { oauth = false } = {}) {
  const state = { calls: [], posts: new Map(), next: 100, failNext: null, begin: null, revoked: 0 };
  const take = () => {
    const f = state.failNext;
    state.failNext = null;
    if (f) throw f;
  };
  const urlOf = (p) => `https://alpha.test/${p.slug}/`;
  const view = (p) => ({
    remoteId: p.id,
    remoteStatus: p.status,
    url: p.status === 'published' ? urlOf(p) : null,
    editUrl: `https://alpha.test/wp-admin/post.php?post=${p.id}&action=edit`,
    slug: p.slug,
    warnings: [],
    mediaMap: { [`hash${p.id}`]: { remoteId: `m${p.id}`, url: 'https://alpha.test/m.png' } },
  });
  const adapter = {
    id,
    name,
    meta: { apiLabel: 'REST API', apiVersion: 'v1', docsUrl: `https://docs.${id}.test/connect` },
    authMethods: [
      {
        id: 'app_password', label: 'Application password', kind: 'paste', available: () => true,
        fields: [{ name: 'siteUrl', label: 'Site address', secret: false }, { name: 'username', label: 'User name', secret: false }, { name: 'password', label: 'Application password', secret: true }],
      },
      { id: 'authorize_app', label: 'Sign in to WordPress', kind: 'redirect', available: () => true, fields: [] },
    ],
    capabilities: { categories: true, tags: true, authors: true, featuredImage: true, seo: 'plugin', bodyImages: 'upload', embeds: true },
    async verify(input) {
      state.calls.push({ op: 'verify', method: input.method });
      take();
      const f = input.fields || {};
      if (f.password !== GOOD_PASSWORD) throw new PublishError(CODES.AUTH_FAILED, undefined, { provider: id });
      const host = new URL(/^https?:/.test(f.siteUrl) ? f.siteUrl : `https://${f.siteUrl}`).hostname;
      return {
        siteUrl: `https://${host}`,
        siteKey: host,
        name: `${host} blog`,
        account: { id: '1', label: f.username, wpUserId: 1 },
        credentials: { username: f.username, password: f.password },
        settings: { restRoot: `https://${host}/wp-json/` },
        detected: { platformVersion: '7.2', seoPlugin: 'yoast', apiVersion: 'wp/v2' },
        scopes: [],
        tokenExpiresAt: null,
      };
    },
    async healthCheck(conn) {
      state.calls.push({ op: 'health', user: conn.credentials.username || 'oauth' });
      take();
      return { ok: true };
    },
    async listDestinations() {
      state.calls.push({ op: 'destinations' });
      return {
        categories: [{ id: 1, name: 'News', count: 4 }],
        tags: [{ id: 2, name: 'SEO' }],
        authors: [{ id: 3, name: 'Ann', email: 'ann@alpha.test' }],
      };
    },
    async findExisting(conn, { remoteId, slug, title, createdAfter, createdBefore }) {
      state.calls.push({ op: 'find', remoteId, slug, title, createdAfter, createdBefore });
      const p = (remoteId && state.posts.get(remoteId)) || [...state.posts.values()].find((x) => slug && x.slug === slug);
      return p ? { remoteId: p.id, remoteStatus: p.status, url: p.status === 'published' ? urlOf(p) : null, editUrl: null } : null;
    },
    async upsertPost(conn, payload, ctx) {
      state.calls.push({
        op: 'upsert', remoteId: payload.remoteId, mode: payload.mode, title: payload.title, slug: payload.slug, seoTitle: payload.seoTitle,
        metaDescription: payload.metaDescription, focusKeyword: payload.focusKeyword, categories: payload.categories, tags: payload.tags,
        authorId: payload.authorId, html: payload.html, mediaMap: payload.mediaMap, blogId: payload.options.blogId,
        user: conn.credentials.username, ctxUser: ctx.credentials.username,
      });
      ctx.markRemoteWrite(); // some adapters do not await it: it must never reject
      take();
      let p = payload.remoteId ? state.posts.get(payload.remoteId) : null;
      if (payload.remoteId && !p) throw new PublishError(CODES.NOT_FOUND, undefined, { provider: id });
      if (!p) {
        p = { id: String(state.next++) };
        state.posts.set(p.id, p);
      }
      // Like the real adapters: an update without a slug keeps the post's.
      p.slug = payload.slug || p.slug || `post-${p.id}`;
      p.title = payload.title;
      p.status = payload.mode === 'publish' ? 'published' : 'draft';
      return view(p);
    },
    async goLive(conn, remoteId) {
      state.calls.push({ op: 'goLive', remoteId });
      take();
      const p = state.posts.get(remoteId);
      p.status = 'published';
      return view(p);
    },
    async getStatus(conn, remoteId) {
      state.calls.push({ op: 'status', remoteId });
      const p = state.posts.get(remoteId);
      return p ? { exists: true, remoteStatus: p.status, url: p.status === 'published' ? urlOf(p) : null, editUrl: null } : { exists: false };
    },
    async revoke() {
      state.revoked += 1;
    },
    authorizeApp: {
      async begin(args) {
        state.begin = args;
        const host = new URL(args.siteUrl).hostname;
        return {
          authorizeUrl: `https://${host}/wp-admin/authorize-application.php?app_name=${encodeURIComponent(args.appName)}&success_url=${encodeURIComponent(args.successUrl)}`,
          siteUrl: `https://${host}`,
          restRoot: `https://${host}/wp-json/`,
        };
      },
    },
  };
  if (oauth) {
    adapter.authMethods = [
      { id: 'oauth', label: `Sign in with ${name}`, kind: 'oauth', available: () => true, fields: [] },
      { id: 'service_key', label: 'Service key', kind: 'paste', available: () => true, fields: [{ name: 'token', label: 'Service key', secret: true }] },
    ];
    delete adapter.authorizeApp;
    adapter.oauth = {
      available: () => true,
      authUrl: ({ state: s, redirectUri }) => `https://app.${id}.test/oauth/authorize?state=${encodeURIComponent(s)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
      async exchange({ code, redirectUri }) {
        state.calls.push({ op: 'exchange', code, redirectUri });
        if (code !== 'good-code') throw new PublishError(CODES.BAD_STATE, `${name} did not finish the sign-in. Start again.`, { provider: id });
        return {
          credentials: { accessToken: HS_ACCESS, refreshToken: HS_REFRESH },
          tokenExpiresAt: new Date(Date.now() + 1800 * 1000),
          scopes: ['cms.blogs.blog_posts.write'],
          account: { id: '555', label: 'Portal 555' },
          siteUrl: 'https://portal-555.hs-sites.test',
          siteKey: '555',
          name: 'Portal 555',
          settings: { blogId: '42' },
          detected: { apiVersion: '2026-09' },
        };
      },
    };
  }
  return { adapter, state };
}

let wp;
let hs;

// ─── HTTP + seeding ───────────────────────────────────────────────────────

let server;
const responses = [];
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
        responses.push(`${method} ${path} ${res.statusCode} ${raw} ${JSON.stringify(res.headers)}`);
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

const tokenFor = (user, extra = {}) => jwt.sign(
  { userId: user._id.toString(), email: user.email, tokenVersion: 0, ...extra },
  process.env.ACCESS_TOKEN_SECRET,
  { algorithm: 'HS256', expiresIn: '1h' },
);
let n = 990000;
async function addUser(tag) {
  const i = n++;
  const user = await User.create({ userId: i, email: `${tag}-${i}@test.local`, password: 'x', name: tag, status: 'active', tokenVersion: 0 });
  return { user, token: tokenFor(user) };
}
async function addMember(t, tag, role, scope = 'all') {
  const m = await addUser(tag);
  await OrgMember.create({ organizationId: t.org._id, ownerId: t.org.ownerId, userId: m.user._id, email: m.user.email, role, status: 'active', accessScope: scope });
  return m;
}
async function seedOrg(tag) {
  const owner = await addUser(`${tag}-owner`);
  const org = await Organization.create({ name: `Org ${tag}`, ownerId: owner.user._id, slug: `org-${tag}-${n++}` });
  const wsA = await Workspace.create({ workspaceNumber: n++, userId: owner.user._id, organizationId: org._id, name: 'Client A' });
  const wsB = await Workspace.create({ workspaceNumber: n++, userId: owner.user._id, organizationId: org._id, name: 'Client B' });
  const t = { org, owner, wsA, wsB };
  t.admin = await addMember(t, 'admin', 'admin');
  t.editor = await addMember(t, 'editor', 'editor');
  t.viewer = await addMember(t, 'viewer', 'viewer');
  t.client = await addMember(t, 'client', 'client');
  return t;
}
const P = (ws) => `/api/workspace/${ws.workspaceNumber}/publish`;

async function newContent(t, { ws, ...over } = {}) {
  return Content.create({
    userId: t.owner.user._id,
    workspaceId: (ws || t.wsA)._id,
    contentNumber: n++,
    title: 'Best CRM for agencies',
    metaTitle: 'Best CRM (2026)',
    description: 'A plain guide to picking a CRM.',
    targetKeywords: ['best crm', 'crm'],
    blocks: [{ id: 'h', type: 'h1', text: 'Best CRM' }, { id: 'p', type: 'p', text: 'Hello <b>world</b>' }],
    revision: 3,
    ...over,
  });
}

async function connectWp(t, { ws = t.wsA, siteUrl = 'https://alpha.test', token = t.owner.token } = {}) {
  const r = await api('POST', `${P(ws)}/connections`, {
    token, body: { provider: 'wordpress', method: 'app_password', fields: { siteUrl, username: 'admin', password: GOOD_PASSWORD } },
  });
  assert.equal(r.status, 201, r.raw);
  return r.body.connection;
}

async function sendJob(t, content, connection, body = {}, token = t.owner.token, ws = t.wsA) {
  return api('POST', `${P(ws)}/jobs`, { token, body: { contentNumber: content.contentNumber, connectionId: connection.id, mode: 'draft', ...body } });
}

const indexNowCalls = [];
const snapshots = [];
const renderCalls = [];

let ownMongod = null;
before(async () => {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] } });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  await connect();
  await Promise.all([
    PublishConnection.init(), PublishRecord.init(), PublishJob.init(), Content.init(), Workspace.init(), OrgLock.init(),
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api/workspace', require('../src/routes/publishRoutes'));
  app.use('/api/publish', require('../src/routes/publishCallbackRoutes'));
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
}, { timeout: 120000 });

beforeEach(async () => {
  await clear();
  await syncPermissions();
  await FeatureFlag.create({ key: 'publish', displayName: 'Publish', enabled: true, implemented: true });
  permissions.clearPermissionCache();
  connectionService.__reset();
  wp = makeCms('wordpress', 'WordPress');
  hs = makeCms('hubspot', 'HubSpot', { oauth: true });
  registry.__setTestAdapter('wordpress', wp.adapter);
  registry.__setTestAdapter('hubspot', hs.adapter);
  jobQueue.__resetTestDeps();
  jobQueue.__setTestDeps({ autoKick: false, enabled: () => true });
  indexNowCalls.length = 0;
  snapshots.length = 0;
  renderCalls.length = 0;
  publishService.__resetTestDeps();
  publishService.__setTestDeps({
    render: () => ({
      renderForCms: (content, opts) => {
        renderCalls.push({ title: content.title, opts });
        return { html: '<p>Hello <b>world</b></p>', images: [], featuredImage: null, warnings: [] };
      },
    }),
    images: () => ({
      makeImageResolvers: (list) => list.map((i) => ({ ...i, resolve: async () => ({ skipped: 'test' }), ensurePublicUrl: async () => null })),
    }),
    indexNow: () => ({ onContentPublished: async (args) => { indexNowCalls.push(args); return { skipped: 'test' }; } }),
    outcome: () => ({ snapshotContent: async (doc, opts) => { snapshots.push({ doc, opts }); } }),
  });
});

after(async () => {
  registry.__resetTestAdapters();
  jobQueue.__resetTestDeps();
  publishService.__resetTestDeps();
  if (server) server.close();
  await disconnect();
  if (ownMongod) await ownMongod.stop();
});

// ─── who may do what ──────────────────────────────────────────────────────

test('roles: owner, admin, editor and viewer read; client does not; only owner and admin manage; the flag gates it all', async () => {
  const t = await seedOrg('roles');
  for (const [who, manage, publish] of [['owner', true, true], ['admin', true, true], ['editor', false, true], ['viewer', false, false]]) {
    const r = await api('GET', `${P(t.wsA)}/providers`, { token: t[who].token });
    assert.equal(r.status, 200, `${who}: ${r.raw}`);
    assert.equal(r.body.canManage, manage, who);
    assert.equal(r.body.canPublish, publish, who);
    assert.equal(r.body.maxConnections, 10);
    assert.equal(r.body.used, 0);
  }
  const prov = (await api('GET', `${P(t.wsA)}/providers`, { token: t.owner.token })).body.providers.find((p) => p.id === 'wordpress');
  assert.deepEqual(prov.authMethods[0], {
    id: 'app_password', label: 'Application password', kind: 'paste', available: true,
    fields: [{ name: 'siteUrl', label: 'Site address', secret: false }, { name: 'username', label: 'User name', secret: false }, { name: 'password', label: 'Application password', secret: true }],
  });
  assert.equal(prov.docsUrl, 'https://docs.wordpress.test/connect');
  assert.equal(prov.incident, null);

  assert.equal((await api('GET', `${P(t.wsA)}/connections`, { token: t.client.token })).status, 403);
  for (const who of ['editor', 'viewer', 'client']) {
    const r = await api('POST', `${P(t.wsA)}/connections`, {
      token: t[who].token, body: { provider: 'wordpress', method: 'app_password', fields: { siteUrl: 'https://alpha.test', username: 'a', password: GOOD_PASSWORD } },
    });
    assert.equal(r.status, 403, `${who}: ${r.raw}`);
  }
  assert.equal(wp.state.calls.length, 0, 'nobody without manage reaches the site');

  await FeatureFlag.updateOne({ key: 'publish' }, { $set: { enabled: false } });
  permissions.clearPermissionCache();
  assert.equal((await api('GET', `${P(t.wsA)}/providers`, { token: t.owner.token })).status, 404);
});

test('providers: a fresh incident on the provider status page is shown; "none" and a read older than 30 minutes are not', async () => {
  const t = await seedOrg('incident');
  const PublishProviderStatus = require('../src/models/PublishProviderStatus');
  await PublishProviderStatus.create({ provider: 'wordpress', statusPage: { indicator: 'major', description: 'Partial outage', checkedAt: new Date() } });
  await PublishProviderStatus.create({ provider: 'hubspot', statusPage: { indicator: 'none', description: 'All good', checkedAt: new Date() } });
  let r = await api('GET', `${P(t.wsA)}/providers`, { token: t.viewer.token });
  let byId = Object.fromEntries(r.body.providers.map((p) => [p.id, p]));
  assert.deepEqual(byId.wordpress.incident, { indicator: 'major', description: 'Partial outage' });
  assert.equal(byId.hubspot.incident, null);

  // The 10 minute checks stopped reading the page: the banner goes away
  // (monitor/statusPages.bannerFor), and a row never read shows none.
  await PublishProviderStatus.updateOne({ provider: 'wordpress' }, { $set: { 'statusPage.checkedAt': new Date(Date.now() - 31 * 60 * 1000) } });
  await PublishProviderStatus.updateOne({ provider: 'hubspot' }, { $set: { statusPage: { indicator: 'critical', description: 'Down' } } });
  r = await api('GET', `${P(t.wsA)}/providers`, { token: t.viewer.token });
  byId = Object.fromEntries(r.body.providers.map((p) => [p.id, p]));
  assert.equal(byId.wordpress.incident, null);
  assert.equal(byId.hubspot.incident, null);
});

test('impersonation: a support session reads but every write is refused', async () => {
  const t = await seedOrg('imp');
  const conn = await connectWp(t);
  const content = await newContent(t);
  const queued = (await sendJob(t, content, conn)).body.job;
  const imp = tokenFor(t.owner.user, { impersonatedBy: 'support-admin-1' });

  const list = await api('GET', `${P(t.wsA)}/connections`, { token: imp });
  assert.equal(list.status, 200);
  assert.equal(list.body.canManage, false);
  assert.equal(list.body.canPublish, false);
  assert.equal(list.body.connections.length, 1);
  assert.equal((await api('GET', `${P(t.wsA)}/content/${content.contentNumber}`, { token: imp })).status, 200);

  const writes = [
    ['POST', `${P(t.wsA)}/connections`, { provider: 'wordpress', method: 'app_password', fields: { siteUrl: 'https://beta.test', username: 'a', password: GOOD_PASSWORD } }],
    ['PATCH', `${P(t.wsA)}/connections/${conn.id}`, { editorsCanPublish: true }],
    ['PUT', `${P(t.wsA)}/connections/${conn.id}/credentials`, { method: 'app_password', fields: { siteUrl: 'https://alpha.test', username: 'a', password: GOOD_PASSWORD } }],
    ['POST', `${P(t.wsA)}/connections/${conn.id}/test`],
    ['DELETE', `${P(t.wsA)}/connections/${conn.id}`],
    ['POST', `${P(t.wsA)}/connections/wordpress/authorize`, { siteUrl: 'https://alpha.test' }],
    ['GET', `${P(t.wsA)}/connections/oauth/hubspot/auth-url`],
    ['POST', `${P(t.wsA)}/jobs`, { contentNumber: content.contentNumber, connectionId: conn.id, mode: 'publish' }],
    ['POST', `${P(t.wsA)}/jobs/${queued.id}/cancel`],
    ['POST', `${P(t.wsA)}/jobs/${queued.id}/retry`],
    ['POST', '/api/publish/oauth/callback', { code: 'good-code', state: 'x.y' }],
    ['POST', '/api/publish/wordpress/callback', { state: 'x.y', siteUrl: 'https://alpha.test', userLogin: 'a', password: GOOD_PASSWORD }],
  ];
  for (const [method, path, body] of writes) {
    const r = await api(method, path, { token: imp, body });
    assert.equal(r.status, 403, `${method} ${path}: ${r.raw}`);
  }
  assert.equal(await PublishConnection.countDocuments(), 1);
  assert.equal((await PublishJob.findById(queued.id).lean()).state, 'queued');
  assert.equal(wp.state.calls.length, 1, 'only the owner\'s own verify reached the site');
});

// ─── connect ──────────────────────────────────────────────────────────────

test('connect: the input is checked, the site answers before anything is stored, the secret never comes back', async () => {
  const t = await seedOrg('conn');
  const base = { provider: 'wordpress', method: 'app_password' };
  for (const body of [
    { ...base },
    { ...base, fields: {} },
    { ...base, fields: 'x' },
    { provider: 'myspace', method: 'app_password', fields: { a: 'b' } },
    { ...base, method: 'password', fields: { a: 'b' } },
    { ...base, fields: { siteUrl: { $gt: '' } } },
  ]) {
    const r = await api('POST', `${P(t.wsA)}/connections`, { token: t.owner.token, body });
    assert.equal(r.status, 400, `${JSON.stringify(body)}: ${r.raw}`);
  }
  // A redirect method cannot be pasted.
  const redirect = await api('POST', `${P(t.wsA)}/connections`, {
    token: t.owner.token, body: { ...base, method: 'authorize_app', fields: { siteUrl: 'https://alpha.test' } },
  });
  assert.equal(redirect.status, 400);
  assert.equal(redirect.body.code, CODES.INVALID_CREDENTIALS_FORMAT);
  assert.equal(wp.state.calls.length, 0, 'bad input never reaches the site');

  const refused = await api('POST', `${P(t.wsA)}/connections`, {
    token: t.owner.token, body: { ...base, fields: { siteUrl: 'https://alpha.test', username: 'admin', password: 'wrong' } },
  });
  assert.equal(refused.status, 409, refused.raw);
  assert.equal(refused.body.code, CODES.AUTH_FAILED);
  assert.equal(await PublishConnection.countDocuments(), 0, 'nothing stored after a refusal');

  const conn = await connectWp(t);
  assert.equal(conn.provider, 'wordpress');
  assert.equal(conn.name, 'alpha.test blog');
  assert.equal(conn.siteUrl, 'https://alpha.test');
  assert.equal(conn.authMethod, 'app_password');
  assert.equal(conn.status, 'connected');
  assert.equal(conn.keyHint, 'UVWX', 'last 4 characters for a manager');
  assert.deepEqual(conn.account, { label: 'admin' });
  assert.equal(conn.settings.restRoot, 'https://alpha.test/wp-json/');
  assert.equal(conn.health.status, 'ok');
  assert.deepEqual(conn.detected, { platformVersion: '7.2', seoPlugin: 'yoast', apiVersion: 'wp/v2' });
  assert.deepEqual(conn.counts, { published: 0, drafts: 0, failed: 0 });
  assert.equal(conn.editorsCanPublish, false);

  const row = await PublishConnection.findById(conn.id).select('+credentials').lean();
  assert.ok(row.credentials && !row.credentials.includes('EFGH'), 'stored sealed');
  assert.deepEqual(credentials.open(row.credentials), { username: 'admin', password: GOOD_PASSWORD });
  assert.equal(String(row.connectedBy), String(t.owner.user._id));

  const again = await api('POST', `${P(t.wsA)}/connections`, {
    token: t.admin.token, body: { ...base, fields: { siteUrl: 'https://alpha.test', username: 'other', password: GOOD_PASSWORD } },
  });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, CODES.CONNECTION_EXISTS);

  const asEditor = await api('GET', `${P(t.wsA)}/connections`, { token: t.editor.token });
  assert.equal(asEditor.body.connections[0].keyHint, null, 'keyHint is for managers only');
  const one = await api('GET', `${P(t.wsA)}/connections/${conn.id}`, { token: t.viewer.token });
  assert.equal(one.status, 200);
  assert.equal(one.body.connection.keyHint, null);

  assert.ok(await until(async () => AuditLog.exists({ action: 'publish.connect', organizationId: t.org._id })));
});

test('connect: at most 10 credential checks per org per 10 minutes, and 10 connections per workspace', async () => {
  const t = await seedOrg('limits');
  const wrong = { provider: 'wordpress', method: 'app_password', fields: { siteUrl: 'https://alpha.test', username: 'a', password: 'wrong' } };
  for (let i = 0; i < 10; i += 1) {
    const r = await api('POST', `${P(t.wsA)}/connections`, { token: t.owner.token, body: wrong });
    assert.equal(r.status, 409, r.raw);
  }
  const calls = wp.state.calls.length;
  const r = await api('POST', `${P(t.wsB)}/connections`, { token: t.admin.token, body: { ...wrong, fields: { ...wrong.fields, password: GOOD_PASSWORD } } });
  assert.equal(r.status, 429, 'per org, across its workspaces and members');
  assert.equal(r.body.code, CODES.TOO_MANY_TRIES);
  assert.ok(r.body.retryAfter > 0 && r.body.retryAfter <= 600);
  assert.equal(r.headers['retry-after'], String(r.body.retryAfter));
  assert.equal(wp.state.calls.length, calls, 'the site was not called');

  connectionService._tries.clear();
  for (let i = 0; i < 10; i += 1) {
    await PublishConnection.create({
      organizationId: t.org._id, workspaceId: t.wsA._id, provider: 'wordpress', siteKey: `s${i}.test`, authMethod: 'app_password',
      credentials: credentials.seal({ username: 'a', password: 'b' }),
    });
  }
  const full = await api('POST', `${P(t.wsA)}/connections`, {
    token: t.owner.token, body: { ...wrong, fields: { ...wrong.fields, password: GOOD_PASSWORD } },
  });
  assert.equal(full.status, 429);
  assert.equal(full.body.code, CODES.CONNECTION_LIMIT);
  assert.equal(wp.state.calls.length, calls, 'the limit is checked before the site is asked');
  assert.equal((await api('GET', `${P(t.wsA)}/providers`, { token: t.owner.token })).body.used, 10);
});

test('settings are whitelisted; a reconnect replaces the credential only after the site accepts it', async () => {
  const t = await seedOrg('settings');
  const conn = await connectWp(t);
  const patch = await api('PATCH', `${P(t.wsA)}/connections/${conn.id}`, {
    token: t.admin.token,
    body: {
      name: 'Main blog',
      editorsCanPublish: true,
      settings: { defaultMode: 'publish', defaultCategoryIds: ['1', '1', '7'], defaultAuthorId: '3', restRoot: 'https://evil.test/wp-json/', uploadImages: false },
      credentials: 'stolen',
    },
  });
  assert.equal(patch.status, 200, patch.raw);
  assert.equal(patch.body.connection.name, 'Main blog');
  assert.equal(patch.body.connection.editorsCanPublish, true);
  assert.equal(patch.body.connection.settings.defaultMode, 'publish');
  assert.deepEqual(patch.body.connection.settings.defaultCategoryIds, ['1', '1', '7']);
  assert.equal(patch.body.connection.settings.uploadImages, false);
  assert.equal(patch.body.connection.settings.restRoot, 'https://alpha.test/wp-json/', 'restRoot is never set by a person');
  assert.equal((await api('PATCH', `${P(t.wsA)}/connections/${conn.id}`, { token: t.admin.token, body: {} })).status, 400);
  assert.equal((await api('PATCH', `${P(t.wsA)}/connections/${conn.id}`, { token: t.editor.token, body: { editorsCanPublish: true } })).status, 403);

  const before = (await PublishConnection.findById(conn.id).select('+credentials').lean()).credentials;
  await PublishConnection.updateOne({ _id: conn.id }, { $set: { status: 'needs_reconnect', statusReason: 'auth_failed' } });
  const bad = await api('PUT', `${P(t.wsA)}/connections/${conn.id}/credentials`, {
    token: t.owner.token, body: { method: 'app_password', fields: { siteUrl: 'https://alpha.test', username: 'admin', password: 'nope' } },
  });
  assert.equal(bad.status, 409);
  let row = await PublishConnection.findById(conn.id).select('+credentials').lean();
  assert.equal(row.credentials, before, 'the old credential stays');
  assert.equal(row.status, 'needs_reconnect');

  const other = await api('PUT', `${P(t.wsA)}/connections/${conn.id}/credentials`, {
    token: t.owner.token, body: { method: 'app_password', fields: { siteUrl: 'https://beta.test', username: 'admin', password: GOOD_PASSWORD } },
  });
  assert.equal(other.status, 400, 'credentials of another site cannot re-point a connection');
  assert.equal(other.body.code, CODES.INVALID_CREDENTIALS_FORMAT);

  const good = await api('PUT', `${P(t.wsA)}/connections/${conn.id}/credentials`, {
    token: t.owner.token, body: { method: 'app_password', fields: { siteUrl: 'https://alpha.test', username: 'editor2', password: GOOD_PASSWORD } },
  });
  assert.equal(good.status, 200, good.raw);
  assert.equal(good.body.connection.status, 'connected');
  assert.equal(good.body.connection.statusReason, null);
  assert.equal(good.body.connection.name, 'Main blog', 'settings and name survive a reconnect');
  assert.equal(good.body.connection.settings.defaultMode, 'publish');
  row = await PublishConnection.findById(conn.id).select('+credentials').lean();
  assert.equal(credentials.open(row.credentials).username, 'editor2');
});

test('test connection and destinations (ids and names only, cached 10 minutes)', async () => {
  const t = await seedOrg('dest');
  const conn = await connectWp(t);
  const check = await api('POST', `${P(t.wsA)}/connections/${conn.id}/test`, { token: t.owner.token });
  assert.equal(check.status, 200, check.raw);
  assert.equal(check.body.check.ok, true);
  assert.ok(check.body.check.checkedAt);
  assert.equal(check.body.connection.health.status, 'ok');
  assert.equal((await api('POST', `${P(t.wsA)}/connections/${conn.id}/test`, { token: t.editor.token })).status, 403);

  const d = await api('GET', `${P(t.wsA)}/connections/${conn.id}/destinations`, { token: t.editor.token });
  assert.equal(d.status, 200, d.raw);
  assert.deepEqual(d.body.destinations.categories, [{ id: '1', name: 'News' }]);
  assert.deepEqual(d.body.destinations.authors, [{ id: '3', name: 'Ann' }], 'no email or other fields');
  assert.equal(d.body.destinations.blogs, null);
  assert.ok(d.body.fetchedAt);
  await api('GET', `${P(t.wsA)}/connections/${conn.id}/destinations?refresh=1`, { token: t.editor.token });
  assert.equal(wp.state.calls.filter((c) => c.op === 'destinations').length, 1, 'a refresh within seconds answers from the cache');
  connectionService.__setTestDeps({ now: () => Date.now() + 20 * 1000 });
  await api('GET', `${P(t.wsA)}/connections/${conn.id}/destinations?refresh=1`, { token: t.editor.token });
  assert.equal(wp.state.calls.filter((c) => c.op === 'destinations').length, 2);
});

test('workspace isolation: another workspace sees neither the connection nor its jobs', async () => {
  const t = await seedOrg('iso');
  const conn = await connectWp(t);
  const content = await newContent(t);
  const job = (await sendJob(t, content, conn)).body.job;
  assert.equal((await api('GET', `${P(t.wsB)}/connections/${conn.id}`, { token: t.owner.token })).status, 404);
  assert.equal((await api('GET', `${P(t.wsB)}/jobs/${job.id}`, { token: t.owner.token })).status, 404);
  const other = await newContent(t, { ws: t.wsB });
  const r = await sendJob(t, other, conn, {}, t.owner.token, t.wsB);
  assert.equal(r.status, 404, 'a connection of another workspace cannot be used');
  assert.equal((await api('GET', `${P(t.wsA)}/connections/not-an-id`, { token: t.owner.token })).status, 400);
});

// ─── publishing ───────────────────────────────────────────────────────────

test('publish end to end: the record, the article URL and status, IndexNow and the outcome snapshot', async () => {
  const t = await seedOrg('e2e');
  const conn = await connectWp(t);
  const content = await newContent(t);
  const sent = await sendJob(t, content, conn, { mode: 'publish', options: { categoryIds: ['1'], tagNames: ['crm'], tagIds: ['2'] } });
  assert.equal(sent.status, 202, sent.raw);
  assert.equal(sent.body.job.state, 'queued');
  assert.equal(sent.body.job.mode, 'publish');
  assert.equal(sent.body.job.contentTitle, 'Best CRM for agencies');

  await jobQueue.tick();
  // A new post with no slug chosen gets one from the title (a retry finds it by slug).
  const LIVE = 'https://alpha.test/best-crm-for-agencies/';
  const got = await api('GET', `${P(t.wsA)}/jobs/${sent.body.job.id}`, { token: t.viewer.token });
  assert.equal(got.status, 200);
  assert.equal(got.body.job.state, 'succeeded', got.raw);
  assert.equal(got.body.job.result.url, LIVE);
  assert.equal(got.body.job.result.remoteStatus, 'published');
  assert.equal(got.body.record.remoteStatus, 'published');
  assert.equal(got.body.record.url, LIVE);
  assert.equal(got.body.record.changedSinceSent, false);
  assert.equal(got.body.record.lastJobId, sent.body.job.id);
  assert.ok(got.body.record.firstPublishedAt && got.body.record.lastPublishedAt);

  const [upsert] = wp.state.calls.filter((c) => c.op === 'upsert');
  assert.equal(upsert.mode, 'publish');
  assert.equal(upsert.remoteId, null);
  assert.equal(upsert.slug, 'best-crm-for-agencies');
  assert.equal(upsert.title, 'Best CRM for agencies');
  assert.equal(upsert.seoTitle, 'Best CRM (2026)');
  assert.equal(upsert.metaDescription, 'A plain guide to picking a CRM.');
  assert.equal(upsert.focusKeyword, 'best crm');
  assert.deepEqual(upsert.categories, ['1']);
  assert.deepEqual(upsert.tags, ['2', { name: 'crm' }]);
  assert.equal(upsert.user, 'admin', 'the adapter got the opened credentials');
  assert.equal(upsert.ctxUser, 'admin');
  assert.equal(renderCalls[0].opts.allowEmbeds, true, 'from capabilities.embeds');
  assert.equal(renderCalls[0].opts.featuredFromFirstImage, true);

  const c = await Content.findById(content._id).lean();
  assert.equal(c.publishedUrl, LIVE);
  assert.equal(c.status, 'published');
  assert.equal(c.platform, 'WordPress');
  assert.ok(c.publishedAt);
  assert.equal(c.revision, 3, 'a non-body write never moves the revision');

  assert.deepEqual(indexNowCalls.map((x) => [String(x.workspaceId), x.url, String(x.contentId)]), [[String(t.wsA._id), LIVE, String(content._id)]]);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].opts.source, 'publish');
  assert.equal(snapshots[0].doc.publishedUrl, LIVE);
  assert.deepEqual(snapshots[0].doc.targetKeywords, ['best crm', 'crm']);
  assert.equal(snapshots[0].doc.blocks, undefined, 'a lean doc');

  assert.ok(await until(async () => AuditLog.exists({ action: 'content.publish', resourceId: String(content._id) })));
  assert.equal(await Notification.countDocuments({ type: 'publish.succeeded' }), 0, 'the person was watching');
  const list = await api('GET', `${P(t.wsA)}/connections`, { token: t.owner.token });
  assert.deepEqual(list.body.connections[0].counts, { published: 1, drafts: 0, failed: 0 });
  assert.ok(list.body.connections[0].lastPublishedAt);
});

test('drafts never set the URL; an update goes to the same post; a done article keeps its status', async () => {
  const t = await seedOrg('done');
  const conn = await connectWp(t);
  const content = await newContent(t, { status: 'done' });
  assert.equal((await sendJob(t, content, conn, { mode: 'draft', options: { slug: 'best crm guide' } })).status, 202);
  await jobQueue.tick();
  let c = await Content.findById(content._id).lean();
  assert.equal(c.publishedUrl, '');
  assert.equal(c.status, 'done');
  let rec = await PublishRecord.findOne({ contentId: content._id }).lean();
  assert.equal(rec.remoteStatus, 'draft');
  assert.equal(rec.url, null);
  assert.equal(rec.slug, 'best-crm-guide');
  assert.deepEqual(Object.keys(rec.mediaMap), ['hash100']);
  assert.equal(indexNowCalls.length, 0);

  assert.equal((await sendJob(t, content, conn, { mode: 'publish' })).status, 202);
  await jobQueue.tick();
  const upserts = wp.state.calls.filter((x) => x.op === 'upsert');
  assert.equal(upserts.length, 2);
  assert.equal(upserts[1].remoteId, '100', 'the same remote post');
  assert.deepEqual(upserts[1].mediaMap, { hash100: { remoteId: 'm100', url: 'https://alpha.test/m.png' } }, 'media uploaded before is reused');
  assert.equal(wp.state.posts.size, 1);
  assert.equal(upserts[1].slug, '', 'an update keeps the post address');
  c = await Content.findById(content._id).lean();
  assert.equal(c.status, 'done', 'the done lock holds (D10)');
  assert.equal(c.publishedUrl, 'https://alpha.test/best-crm-guide/');

  await Content.updateOne({ _id: content._id }, { $set: { revision: 9 } });
  const recs = await api('GET', `${P(t.wsA)}/records`, { token: t.owner.token });
  assert.equal(recs.body.records[0].changedSinceSent, true);
  rec = await PublishRecord.findOne({ contentId: content._id }).lean();
  assert.equal(rec.contentRevision, 3);
});

test('an update never changes the slug, categories, tags or author nobody picked; the record keeps what was last sent', async () => {
  const t = await seedOrg('keep');
  const conn = await connectWp(t);
  const patch = (settings) => api('PATCH', `${P(t.wsA)}/connections/${conn.id}`, { token: t.owner.token, body: { settings } });
  assert.equal((await patch({ defaultCategoryIds: ['1'], defaultTagIds: ['2'], defaultAuthorId: '3' })).status, 200);
  const content = await newContent(t, { slug: 'best-crm' });
  const upserts = () => wp.state.calls.filter((c) => c.op === 'upsert');
  const recordView = async () => (await api('GET', `${P(t.wsA)}/records`, { token: t.owner.token })).body.records[0];

  // A new post: the article's slug and the connection's defaults.
  await sendJob(t, content, conn, { mode: 'publish' });
  await jobQueue.tick();
  let up = upserts().pop();
  assert.deepEqual([up.remoteId, up.slug, up.categories, up.tags, up.authorId], [null, 'best-crm', ['1'], ['2'], '3']);
  let view = await recordView();
  assert.deepEqual([view.slug, view.categoryIds, view.tagIds, view.authorId], ['best-crm', ['1'], ['2'], '3']);

  // The article's slug and the defaults change; an update sent without
  // picks leaves the live post as it is.
  await Content.updateOne({ _id: content._id }, { $set: { slug: 'best-crm-2026' } });
  assert.equal((await patch({ defaultCategoryIds: ['9'], defaultTagIds: ['8'], defaultAuthorId: '7' })).status, 200);
  const sent = await sendJob(t, content, conn, { mode: 'publish' });
  assert.equal(sent.status, 202, sent.raw);
  const job = await PublishJob.findById(sent.body.job.id).lean();
  assert.deepEqual([job.options.categoryIds, job.options.tagIds, job.options.authorId], [null, null, null], 'no defaults for an update');
  await jobQueue.tick();
  up = upserts().pop();
  assert.equal(up.remoteId, '100');
  assert.equal(up.slug, '', 'never the article slug: the live address stays');
  assert.deepEqual([up.categories, up.tags, up.authorId], [[], [], null]);
  assert.equal(wp.state.posts.get('100').slug, 'best-crm');
  assert.equal((await Content.findById(content._id).lean()).publishedUrl, 'https://alpha.test/best-crm/');
  view = await recordView();
  assert.deepEqual([view.slug, view.categoryIds, view.tagIds, view.authorId], ['best-crm', ['1'], ['2'], '3'], 'what was last sent');

  // What the person picks for an update is sent as it is, and remembered.
  // An empty list clears nothing (the adapters leave the post's terms), so
  // the record keeps the tags it had.
  await sendJob(t, content, conn, { mode: 'publish', options: { slug: 'crm-guide', categoryIds: ['5'], tagIds: [], authorId: '6' } });
  await jobQueue.tick();
  up = upserts().pop();
  assert.deepEqual([up.remoteId, up.slug, up.categories, up.tags, up.authorId], ['100', 'crm-guide', ['5'], [], '6']);
  view = await recordView();
  assert.deepEqual([view.slug, view.categoryIds, view.tagIds, view.authorId], ['crm-guide', ['5'], ['2'], '6']);

  // A record from before these fields says "not known".
  await PublishRecord.updateOne({ _id: view.id }, { $unset: { categoryIds: 1, tagIds: 1, authorId: 1 } });
  view = await recordView();
  assert.deepEqual([view.categoryIds, view.tagIds, view.authorId], [null, null, null]);
});

test('an update whose post was deleted on the site is sent as a new post with the connection defaults', async () => {
  const t = await seedOrg('regone');
  const conn = await connectWp(t);
  await api('PATCH', `${P(t.wsA)}/connections/${conn.id}`, { token: t.owner.token, body: { settings: { defaultCategoryIds: ['1'], defaultAuthorId: '3' } } });
  const content = await newContent(t);
  await sendJob(t, content, conn, { mode: 'draft' });
  await jobQueue.tick();
  wp.state.posts.clear();
  await sendJob(t, content, conn, { mode: 'draft' });
  await jobQueue.tick();
  const ups = wp.state.calls.filter((c) => c.op === 'upsert');
  assert.deepEqual(ups.map((c) => [c.remoteId, c.slug, c.categories, c.authorId]), [
    [null, 'best-crm-for-agencies', ['1'], '3'], ['100', '', [], null], [null, 'best-crm-for-agencies', ['1'], '3'],
  ]);
});

test('a fresh send after a first send that stopped after writing looks the post up first: one post', async () => {
  const t = await seedOrg('interrupted');
  const conn = await connectWp(t);
  const content = await newContent(t);
  const first = (await sendJob(t, content, conn, { mode: 'draft' })).body.job;
  // The run wrote the post, then its process stopped before it saved anything.
  const claimed = await jobQueue.claimNext();
  assert.equal(String(claimed._id), first.id);
  await PublishJob.updateOne({ _id: claimed._id }, { $set: { remoteWriteStarted: true } });
  wp.state.posts.set('100', { id: '100', slug: 'best-crm-for-agencies', status: 'draft' });
  wp.state.next = 101;
  jobQueue.__setTestDeps({ now: () => Date.now() + 3 * 60 * 1000 });
  try {
    assert.deepEqual(await jobQueue.sweepStale(), { requeued: 0, failed: 1 });
  } finally {
    jobQueue.__setTestDeps({ now: () => Date.now() });
  }
  const swept = await PublishJob.findById(first.id).lean();
  assert.equal(swept.error.code, CODES.INTERRUPTED);
  const rec = await PublishRecord.findOne({ contentId: content._id }).lean();
  assert.equal(rec.remoteId, null, 'nothing told us the post id');
  assert.equal(String(rec.lastJobId), first.id);

  // The person sends again from the dialog (not Retry).
  const again = await sendJob(t, content, conn, { mode: 'draft' });
  assert.equal(again.status, 202, again.raw);
  const stored = await PublishJob.findById(again.body.job.id).lean();
  assert.equal(stored.options.lookupFirst, true);
  assert.equal(stored.options.retryOf, undefined, 'a new send, not a retry');
  assert.equal(stored.options.firstAttemptAt, swept.options.firstAttemptAt, 'posts from the first attempt on are ours');
  assert.equal(stored.options.wroteUntil, swept.options.wroteUntil, 'up to when the stopped run may have written');
  await jobQueue.tick();
  const find = wp.state.calls.filter((c) => c.op === 'find').pop();
  assert.equal(find.slug, 'best-crm-for-agencies');
  assert.ok(find.createdAfter.getTime() <= new Date(swept.createdAt).getTime());
  assert.equal(find.createdBefore.getTime(), Date.parse(swept.options.wroteUntil) + 60 * 1000, 'a post made later is not from that send');
  assert.equal(wp.state.calls.filter((c) => c.op === 'upsert').pop().remoteId, '100', 'the post is updated');
  assert.equal(wp.state.posts.size, 1, 'one post');
  assert.equal((await PublishJob.findById(again.body.job.id).lean()).state, 'succeeded');

  // A first send that failed before any write: the next send does not look up.
  const other = await newContent(t, { title: 'Another CRM article' });
  publishService.__setTestDeps({
    render: () => ({ renderForCms: () => { throw new PublishError(CODES.CONTENT_EMPTY); } }),
  });
  const failed = (await sendJob(t, other, conn, { mode: 'draft' })).body.job;
  await jobQueue.tick();
  const failedJob = await PublishJob.findById(failed.id).lean();
  assert.equal(failedJob.state, 'failed');
  assert.equal(failedJob.remoteWriteStarted, false);
  assert.ok(await PublishRecord.exists({ contentId: other._id, lastJobId: failedJob._id }));
  const next = await sendJob(t, other, conn, { mode: 'draft' });
  assert.equal(next.status, 202, next.raw);
  assert.equal((await PublishJob.findById(next.body.job.id).lean()).options.lookupFirst, undefined);
});

test('media uploaded before a failure that left no post is kept on the record and reused', async () => {
  const t = await seedOrg('media');
  const conn = await connectWp(t);
  const content = await newContent(t);
  // A failed first send leaves a record (status unknown).
  wp.state.failNext = new PublishError(CODES.VALIDATION, 'WordPress did not accept the post.', { provider: 'wordpress' });
  const first = (await sendJob(t, content, conn, { mode: 'draft' })).body.job;
  await jobQueue.tick();
  assert.equal((await PublishRecord.findOne({ contentId: content._id }).lean()).remoteStatus, 'unknown');

  // The retry uploads an image, then fails before the post exists.
  const uploaded = { img1: { remoteId: 'm7', url: 'https://alpha.test/m7.png' } };
  wp.state.failNext = new PublishError(CODES.VALIDATION, 'WordPress did not accept the post.', { provider: 'wordpress', detail: { mediaMap: uploaded } });
  const retried = await api('POST', `${P(t.wsA)}/jobs/${first.id}/retry`, { token: t.owner.token });
  assert.equal(retried.status, 202, retried.raw);
  await jobQueue.tick();
  let rec = await PublishRecord.findOne({ contentId: content._id }).lean();
  assert.deepEqual(rec.mediaMap, uploaded);
  assert.equal(rec.remoteId, null);
  assert.equal(rec.remoteStatus, 'unknown');

  // The next try starts from those uploads.
  const again = await api('POST', `${P(t.wsA)}/jobs/${retried.body.job.id}/retry`, { token: t.owner.token });
  assert.equal(again.status, 202, again.raw);
  await jobQueue.tick();
  assert.deepEqual(wp.state.calls.filter((c) => c.op === 'upsert').pop().mediaMap, uploaded);
  rec = await PublishRecord.findOne({ contentId: content._id }).lean();
  assert.equal(rec.remoteId, '100');

  // A first attempt that uploaded and failed before the post existed: the
  // record is made now, so the queue's own retry reuses the uploads too.
  const other = await newContent(t, { title: 'Another CRM article' });
  wp.state.failNext = new PublishError(CODES.UPSTREAM, undefined, { provider: 'wordpress', detail: { mediaMap: uploaded } });
  const otherJob = (await sendJob(t, other, conn, { mode: 'draft' })).body.job;
  await jobQueue.tick();
  rec = await PublishRecord.findOne({ contentId: other._id }).lean();
  assert.deepEqual(rec.mediaMap, uploaded);
  assert.deepEqual([rec.remoteId, rec.remoteStatus, rec.lastError.code, String(rec.lastJobId)], [null, 'unknown', null, otherJob.id], 'a retry is queued');
  await tickLater();
  assert.equal((await PublishJob.findById(otherJob.id).lean()).state, 'succeeded');
  assert.deepEqual(wp.state.calls.filter((c) => c.op === 'upsert').pop().mediaMap, uploaded, 'the queue retry starts from those uploads');

  // Such a send canceled while it waits for its retry leaves no record behind.
  const third = await newContent(t, { title: 'A third CRM article' });
  wp.state.failNext = new PublishError(CODES.UPSTREAM, undefined, { provider: 'wordpress', detail: { mediaMap: uploaded } });
  const thirdJob = (await sendJob(t, third, conn, { mode: 'draft' })).body.job;
  await jobQueue.tick();
  assert.ok(await PublishRecord.exists({ contentId: third._id }));
  const canceled = await api('POST', `${P(t.wsA)}/jobs/${thirdJob.id}/cancel`, { token: t.owner.token });
  assert.equal(canceled.status, 200, canceled.raw);
  assert.equal(await PublishRecord.exists({ contentId: third._id }), null);
  // A record that names a post, or a failure, is never removed by a cancel.
  assert.ok(await PublishRecord.exists({ contentId: content._id }));
  assert.ok(await PublishRecord.exists({ contentId: other._id }));
});

test('an article that is locked, empty or missing is refused before a job exists', async () => {
  const t = await seedOrg('refuse');
  const conn = await connectWp(t);
  const locked = await newContent(t, { locked: true });
  const empty = await newContent(t, { blocks: [{ id: 'h', type: 'h1', text: 'Only a title' }, { id: 'p', type: 'p', text: '<br>' }] });
  let r = await sendJob(t, locked, conn);
  assert.equal(r.status, 403);
  assert.equal(r.body.code, CODES.CONTENT_LOCKED);
  r = await sendJob(t, empty, conn);
  assert.equal(r.status, 400);
  assert.equal(r.body.code, CODES.CONTENT_EMPTY);
  r = await api('POST', `${P(t.wsA)}/jobs`, { token: t.owner.token, body: { contentNumber: 123, connectionId: conn.id, mode: 'draft' } });
  assert.equal(r.status, 404);
  await PublishConnection.updateOne({ _id: conn.id }, { $set: { status: 'needs_reconnect' } });
  r = await sendJob(t, await newContent(t), conn);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, CODES.NOT_CONNECTED);
  assert.equal(await PublishJob.countDocuments(), 0);
});

test('editors send drafts; live and schedule only where the connection allows it; viewers cannot send', async () => {
  const t = await seedOrg('editor');
  const conn = await connectWp(t);
  const a = await newContent(t);
  assert.equal((await sendJob(t, a, conn, { mode: 'draft' }, t.editor.token)).status, 202);
  await jobQueue.tick();
  const b = await newContent(t);
  for (const body of [{ mode: 'publish' }, { mode: 'schedule', scheduledAt: new Date(Date.now() + 10 * 60 * 1000).toISOString() }]) {
    const r = await sendJob(t, b, conn, body, t.editor.token);
    assert.equal(r.status, 403, r.raw);
    assert.equal(r.body.code, CODES.LIVE_NOT_ALLOWED);
    assert.doesNotMatch(r.body.error, /—/);
  }
  // A post that is live changes live content even as a "draft" send.
  assert.equal((await sendJob(t, a, conn, { mode: 'publish' })).status, 202);
  await jobQueue.tick();
  const live = await sendJob(t, a, conn, { mode: 'draft' }, t.editor.token);
  assert.equal(live.status, 403);
  assert.match(live.body.error, /live on this site/);

  assert.equal((await sendJob(t, b, conn, { mode: 'draft' }, t.viewer.token)).status, 403);

  const state = await api('GET', `${P(t.wsA)}/content/${b.contentNumber}`, { token: t.editor.token });
  assert.equal(state.body.canPublish, true);
  assert.deepEqual(state.body.canPublishLive, { [conn.id]: false });

  await api('PATCH', `${P(t.wsA)}/connections/${conn.id}`, { token: t.owner.token, body: { editorsCanPublish: true } });
  assert.equal((await sendJob(t, b, conn, { mode: 'publish' }, t.editor.token)).status, 202, 'opted in');
  await jobQueue.tick();
  assert.equal((await Content.findById(b._id).lean()).status, 'published');
  const after = await api('GET', `${P(t.wsA)}/content/${b.contentNumber}`, { token: t.editor.token });
  assert.deepEqual(after.body.canPublishLive, { [conn.id]: true });
});

test('schedule: the draft goes now, the post goes live at the time, and the person is told', async () => {
  const t = await seedOrg('sched');
  const conn = await connectWp(t);
  const content = await newContent(t, { status: 'optimizing' });
  for (const scheduledAt of [undefined, 'soon', new Date(Date.now() + 60 * 1000).toISOString(), new Date(Date.now() + 400 * 24 * 3600 * 1000).toISOString()]) {
    const r = await sendJob(t, content, conn, { mode: 'schedule', scheduledAt });
    assert.equal(r.status, 400, `${scheduledAt}: ${r.raw}`);
    assert.equal(r.body.code, CODES.SCHEDULE_INVALID);
  }
  const at = new Date(Date.now() + 5 * 60 * 1000);
  const sent = await sendJob(t, content, conn, { mode: 'schedule', scheduledAt: at.toISOString() });
  assert.equal(sent.status, 202, sent.raw);
  await jobQueue.tick();

  let job = (await api('GET', `${P(t.wsA)}/jobs/${sent.body.job.id}`, { token: t.owner.token })).body;
  assert.equal(job.job.state, 'queued');
  assert.equal(job.job.phase, 'go_live');
  assert.equal(new Date(job.job.runAt).getTime(), at.getTime());
  assert.equal(job.record.remoteStatus, 'scheduled');
  assert.equal(new Date(job.record.scheduledAt).getTime(), at.getTime());
  let c = await Content.findById(content._id).lean();
  assert.equal(c.status, 'scheduled');
  assert.equal(new Date(c.scheduledAt).getTime(), at.getTime());
  assert.equal(c.publishedUrl, '', 'not live yet');
  assert.equal(wp.state.calls.filter((x) => x.op === 'upsert')[0].mode, 'draft');

  const again = await sendJob(t, content, conn, { mode: 'publish' });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, CODES.IN_PROGRESS);
  assert.match(again.body.error, /scheduled/);

  jobQueue.__setTestDeps({ now: () => at.getTime() + 1000 });
  await jobQueue.tick();
  job = (await api('GET', `${P(t.wsA)}/jobs/${sent.body.job.id}`, { token: t.owner.token })).body;
  assert.equal(job.job.state, 'succeeded');
  assert.equal(job.record.remoteStatus, 'published');
  assert.deepEqual(wp.state.calls.filter((x) => x.op === 'goLive').map((x) => x.remoteId), ['100']);
  c = await Content.findById(content._id).lean();
  assert.equal(c.status, 'published');
  assert.equal(c.publishedUrl, 'https://alpha.test/best-crm-for-agencies/');
  assert.equal(indexNowCalls.length, 1);
  const notes = await Notification.find({ userId: t.owner.user._id, type: 'publish.succeeded' }).lean();
  assert.equal(notes.length, 1, 'a scheduled go-live is a background job');
  assert.equal(notes[0].link, `/workspace/${t.wsA.workspaceNumber}/publish`);
  assert.doesNotMatch(`${notes[0].title} ${notes[0].body}`, /—/);
});

test('cancel: a scheduled job is canceled and the article gets its status back; a running or finished job is not', async () => {
  const t = await seedOrg('cancel');
  const conn = await connectWp(t);
  const content = await newContent(t, { status: 'optimizing' });
  const at = new Date(Date.now() + 5 * 60 * 1000);
  const sent = await sendJob(t, content, conn, { mode: 'schedule', scheduledAt: at.toISOString() });
  await jobQueue.tick();
  assert.equal((await Content.findById(content._id).lean()).status, 'scheduled');

  const r = await api('POST', `${P(t.wsA)}/jobs/${sent.body.job.id}/cancel`, { token: t.editor.token });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.body.job.state, 'canceled');
  const c = await Content.findById(content._id).lean();
  assert.equal(c.status, 'optimizing', 'the status before the schedule');
  assert.equal(c.scheduledAt, null);
  assert.equal((await PublishRecord.findOne({ contentId: content._id }).lean()).remoteStatus, 'draft', 'the draft stays on the site');
  assert.ok(await until(async () => AuditLog.exists({ action: 'publish.cancel' })));

  const twice = await api('POST', `${P(t.wsA)}/jobs/${sent.body.job.id}/cancel`, { token: t.owner.token });
  assert.equal(twice.status, 409);

  const other = await newContent(t);
  const queued = (await sendJob(t, other, conn)).body.job;
  await PublishJob.updateOne({ _id: queued.id }, { $set: { state: 'running', runId: 'r', heartbeatAt: new Date() } });
  const running = await api('POST', `${P(t.wsA)}/jobs/${queued.id}/cancel`, { token: t.owner.token });
  assert.equal(running.status, 409);
  assert.equal(running.body.code, CODES.IN_PROGRESS);
});

test('one active job per article and site; at most 30 new jobs per workspace per hour', async () => {
  const t = await seedOrg('busy');
  const conn = await connectWp(t);
  const content = await newContent(t);
  assert.equal((await sendJob(t, content, conn)).status, 202);
  const dup = await sendJob(t, content, conn);
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, CODES.IN_PROGRESS);

  const { ObjectId } = require('mongoose').Types;
  const docs = Array.from({ length: 29 }, () => ({
    organizationId: t.org._id, workspaceId: t.wsA._id, contentId: new ObjectId(), connectionId: new ObjectId(), provider: 'wordpress',
    state: 'succeeded', active: false, running: false, createdAt: new Date(), updatedAt: new Date(),
  }));
  await PublishJob.collection.insertMany(docs);
  const over = await sendJob(t, await newContent(t), conn);
  assert.equal(over.status, 429, over.raw);
  assert.equal(over.body.code, CODES.LIMIT);
  assert.ok(over.body.retryAfter > 3000 && over.body.retryAfter <= 3600);
  assert.equal(over.headers['retry-after'], String(over.body.retryAfter));
  // Another workspace has its own hour.
  assert.equal((await sendJob(t, await newContent(t, { ws: t.wsB }), await connectWp(t, { ws: t.wsB }), {}, t.owner.token, t.wsB)).status, 202);
});

test('failures and retries: a retryable error waits and retries; a retry looks the post up first, so nothing is posted twice', async () => {
  const t = await seedOrg('retry');
  const conn = await connectWp(t);
  const content = await newContent(t);

  // A timeout after the write may have reached the site: retried after 1 minute, looking first.
  wp.state.failNext = new PublishError(CODES.UPSTREAM, undefined, { provider: 'wordpress' });
  const first = (await sendJob(t, content, conn, { mode: 'publish', options: { slug: 'my-post' } })).body.job;
  await jobQueue.tick();
  let job = (await api('GET', `${P(t.wsA)}/jobs/${first.id}`, { token: t.owner.token })).body.job;
  assert.equal(job.state, 'queued');
  assert.equal(job.attempts, 1);
  assert.equal(job.error.code, CODES.UPSTREAM);
  assert.equal(job.error.retryable, true);
  // The post did get created on the site.
  wp.state.posts.set('100', { id: '100', slug: 'my-post', status: 'draft' });
  wp.state.next = 101;
  jobQueue.__setTestDeps({ now: () => Date.now() + 61 * 1000 });
  await jobQueue.tick();
  job = (await api('GET', `${P(t.wsA)}/jobs/${first.id}`, { token: t.owner.token })).body.job;
  assert.equal(job.state, 'succeeded', JSON.stringify(job));
  assert.deepEqual(wp.state.calls.filter((c) => c.op === 'find').map((c) => c.slug), ['my-post']);
  assert.equal(wp.state.posts.size, 1, 'no duplicate post');
  jobQueue.__setTestDeps({ now: () => Date.now() });

  // A refusal fails at once; the person retries; the retry looks first too.
  const second = await newContent(t);
  wp.state.failNext = new PublishError(CODES.VALIDATION, 'WordPress did not accept the post. WordPress said: Sorry, you are not allowed to do that.', { provider: 'wordpress' });
  const failed = (await sendJob(t, second, conn, { mode: 'draft', options: { slug: 'second' } })).body.job;
  await jobQueue.tick();
  job = (await api('GET', `${P(t.wsA)}/jobs/${failed.id}`, { token: t.owner.token })).body.job;
  assert.equal(job.state, 'failed');
  assert.equal(job.error.code, CODES.VALIDATION);
  assert.match(job.error.message, /Sorry, you are not allowed/);
  assert.equal(await Notification.countDocuments({ type: 'publish.failed' }), 0, 'the person was watching');
  // A failed first send shows in Published (with the job to retry).
  const failedRec = await PublishRecord.findOne({ contentId: second._id }).lean();
  assert.equal(failedRec.lastError.code, CODES.VALIDATION);
  assert.equal(String(failedRec.lastJobId), failed.id);
  assert.equal(failedRec.remoteId, null);
  const failedView = (await api('GET', `${P(t.wsA)}/records?status=failed`, { token: t.viewer.token })).body.records;
  assert.deepEqual(failedView.map((r) => [r.contentNumber, r.lastJobId, r.remoteStatus]), [[second.contentNumber, failed.id, 'unknown']]);

  wp.state.posts.set('500', { id: '500', slug: 'second', status: 'draft' });
  const retried = await api('POST', `${P(t.wsA)}/jobs/${failed.id}/retry`, { token: t.editor.token });
  assert.equal(retried.status, 202, retried.raw);
  assert.notEqual(retried.body.job.id, failed.id, 'a new job');
  await jobQueue.tick();
  const finds = wp.state.calls.filter((c) => c.op === 'find');
  assert.equal(finds[finds.length - 1].slug, 'second');
  const upserts = wp.state.calls.filter((c) => c.op === 'upsert');
  assert.equal(upserts[upserts.length - 1].remoteId, '500', 'updated, not created again');
  assert.equal((await PublishJob.findById(retried.body.job.id).lean()).state, 'succeeded');
  assert.ok(await until(async () => AuditLog.exists({ action: 'publish.retry' })));

  const done = await api('POST', `${P(t.wsA)}/jobs/${retried.body.job.id}/retry`, { token: t.owner.token });
  assert.equal(done.status, 409, 'a finished job is not retried');

  const listing = await api('GET', `${P(t.wsA)}/jobs?state=failed`, { token: t.viewer.token });
  assert.equal(listing.body.total, 1);
  assert.equal(listing.body.jobs[0].id, failed.id);
});

test('an ambiguous create (the site may have saved it) is never sent again blindly: failed as interrupted, the retry looks first', async () => {
  const t = await seedOrg('ambig');
  const conn = await connectWp(t);
  const content = await newContent(t);
  wp.state.failNext = new PublishError(CODES.UPSTREAM, undefined, { provider: 'wordpress', detail: { ambiguousCreate: true } });
  const sent = (await sendJob(t, content, conn, { mode: 'publish' })).body.job;
  await jobQueue.tick();
  const got = (await api('GET', `${P(t.wsA)}/jobs/${sent.id}`, { token: t.owner.token })).body;
  assert.equal(got.job.state, 'failed', 'not retried by the queue on its own');
  assert.equal(got.job.error.code, CODES.INTERRUPTED);
  assert.equal(got.job.error.retryable, false);
  assert.equal(got.record.lastError.code, CODES.INTERRUPTED);

  // The site did save it.
  wp.state.posts.set('100', { id: '100', slug: 'best-crm-for-agencies', status: 'draft' });
  wp.state.next = 101;
  const retried = await api('POST', `${P(t.wsA)}/jobs/${sent.id}/retry`, { token: t.owner.token });
  assert.equal(retried.status, 202, retried.raw);
  await jobQueue.tick();
  const find = wp.state.calls.filter((c) => c.op === 'find').pop();
  assert.equal(find.slug, 'best-crm-for-agencies');
  assert.equal(find.title, 'Best CRM for agencies');
  assert.ok(find.createdAfter instanceof Date, 'Wix ignores older posts that share the slug');
  assert.ok(find.createdAfter.getTime() <= new Date(sent.createdAt).getTime(), 'from the first attempt, not the retry');
  assert.equal(wp.state.calls.filter((c) => c.op === 'upsert').pop().remoteId, '100');
  assert.equal(wp.state.posts.size, 1, 'no second post');
  assert.equal((await PublishJob.findById(retried.body.job.id).lean()).state, 'succeeded');
});

test('a post deleted on the site is sent again as a new post', async () => {
  const t = await seedOrg('gone');
  const conn = await connectWp(t);
  const content = await newContent(t);
  await sendJob(t, content, conn, { mode: 'draft' });
  await jobQueue.tick();
  wp.state.posts.clear();
  const again = (await sendJob(t, content, conn, { mode: 'draft' })).body.job;
  await jobQueue.tick();
  const rec = await PublishRecord.findOne({ contentId: content._id }).lean();
  assert.equal(rec.remoteId, '101');
  assert.equal(rec.lastError.code, null);
  // An update keeps the remote status ('keep': never 'draft', which would
  // hide a live Shopify article); the post sent again as new is a draft.
  const ups = wp.state.calls.filter((c) => c.op === 'upsert');
  assert.deepEqual(ups.map((c) => [c.remoteId, c.mode, c.slug]), [
    [null, 'draft', 'best-crm-for-agencies'], ['100', 'keep', ''], [null, 'draft', 'best-crm-for-agencies'],
  ]);
  const job = await PublishJob.findById(again.id).lean();
  assert.ok(job.result.warnings.includes('The earlier post was not found on the site. A new post was created.'), 'the person is told');
});

test('a sign-in refused right after the create is refreshed once and the repeat updates that post: one post, uploads reused', async () => {
  const t = await seedOrg('authretry');
  const conn = await connectWp(t);
  const content = await newContent(t);
  let refreshes = 0;
  wp.adapter.refreshCredentials = async (c) => {
    refreshes += 1;
    return { credentials: { ...c.credentials }, tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000) };
  };
  const realUpsert = wp.adapter.upsertPost;
  const uploaded = { img1: { remoteId: 'm7', url: 'https://alpha.test/m7.png' } };
  let refuse = true;
  wp.adapter.upsertPost = async (c, payload, ctx) => {
    const res = await realUpsert(c, payload, ctx);
    if (!refuse) return res;
    refuse = false;
    // The post and an upload were made, then the token ran out (like a
    // HubSpot read-back answering 401 after POST /posts).
    throw new PublishError(CODES.AUTH_FAILED, undefined, { provider: 'wordpress', detail: { remoteId: res.remoteId, mediaMap: uploaded } });
  };
  const sent = await sendJob(t, content, conn, { mode: 'publish' });
  assert.equal(sent.status, 202, sent.raw);
  await jobQueue.tick();
  let job = await PublishJob.findById(sent.body.job.id).lean();
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  assert.equal(refreshes, 1);
  assert.equal(wp.state.posts.size, 1, 'one post');
  const ups = wp.state.calls.filter((x) => x.op === 'upsert');
  assert.deepEqual(ups.map((u) => [u.remoteId, u.mode, u.slug]), [[null, 'publish', 'best-crm-for-agencies'], ['100', 'publish', '']],
    'the repeat after the refresh updates the post the first call made');
  assert.deepEqual(ups[1].mediaMap, uploaded, 'and reuses its uploads');
  let rec = await PublishRecord.findOne({ contentId: content._id }).lean();
  assert.deepEqual([rec.remoteId, rec.remoteStatus, rec.slug], ['100', 'published', 'best-crm-for-agencies']);
  assert.equal((await PublishConnection.findById(conn.id).lean()).status, 'connected');
  assert.equal(job.steps.filter((s) => s.step === 'remote_saved').length, 1, 'the kept post is said once');

  // A failed update of that post: the record already names it, so nothing is said about keeping it.
  wp.state.failNext = new PublishError(CODES.VALIDATION, 'WordPress did not accept the post.', { provider: 'wordpress', detail: { remoteId: '100' } });
  const upd = await sendJob(t, content, conn, { mode: 'publish' });
  await jobQueue.tick();
  job = await PublishJob.findById(upd.body.job.id).lean();
  assert.equal(job.state, 'failed');
  assert.equal(job.steps.some((s) => s.step === 'remote_saved'), false);
  rec = await PublishRecord.findOne({ contentId: content._id }).lean();
  assert.equal(rec.remoteId, '100');
});

test('a retry looks the post up by what the earlier attempt sent, made no later than that attempt ended', async () => {
  const t = await seedOrg('sentas');
  const conn = await connectWp(t);
  const content = await newContent(t);
  // The create lands but its answer is lost: retried in 1 minute, looking first.
  const realUpsert = wp.adapter.upsertPost;
  let lose = true;
  wp.adapter.upsertPost = async (c, payload, ctx) => {
    const res = await realUpsert(c, payload, ctx);
    if (!lose) return res;
    lose = false;
    throw new PublishError(CODES.SITE_UNREACHABLE, undefined, { provider: 'wordpress' });
  };
  const sent = (await sendJob(t, content, conn, { mode: 'draft' })).body.job;
  await jobQueue.tick();
  let job = await PublishJob.findById(sent.id).lean();
  assert.equal(job.state, 'queued', JSON.stringify(job.error));
  assert.deepEqual([job.options.sentSlug, job.options.sentTitle], ['best-crm-for-agencies', 'Best CRM for agencies']);
  assert.ok(Date.parse(job.options.wroteUntil) > 0, 'when the attempt that wrote ended');

  // The person renames the article while the retry waits (autosave).
  await Content.updateOne({ _id: content._id }, { $set: { title: 'Best CRM tools for agencies' } });
  await tickLater();
  job = await PublishJob.findById(sent.id).lean();
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  const find = wp.state.calls.filter((c) => c.op === 'find').pop();
  assert.deepEqual([find.slug, find.title], ['best-crm-for-agencies', 'Best CRM for agencies'], 'what the first attempt sent');
  assert.equal(find.createdBefore.getTime(), Date.parse(job.options.wroteUntil) + 60 * 1000, 'made no later than that attempt ended');
  assert.equal(wp.state.posts.size, 1, 'one post');
  assert.equal(wp.state.calls.filter((c) => c.op === 'upsert').pop().remoteId, '100');

  // A Retry of a send that wrote passes both on.
  wp.state.failNext = new PublishError(CODES.VALIDATION, 'WordPress did not accept the post.', { provider: 'wordpress' });
  const other = await newContent(t, { title: 'Another CRM article' });
  const failed = (await sendJob(t, other, conn, { mode: 'draft' })).body.job;
  await jobQueue.tick();
  const failedJob = await PublishJob.findById(failed.id).lean();
  assert.equal(failedJob.state, 'failed');
  const retried = await api('POST', `${P(t.wsA)}/jobs/${failed.id}/retry`, { token: t.owner.token });
  assert.equal(retried.status, 202, retried.raw);
  const stored = await PublishJob.findById(retried.body.job.id).lean();
  assert.deepEqual(
    [stored.options.lookupFirst, stored.options.sentSlug, stored.options.sentTitle, stored.options.wroteUntil],
    [true, 'another-crm-article', 'Another CRM article', failedJob.options.wroteUntil],
  );
});

// ─── records ──────────────────────────────────────────────────────────────

test('records: list and filter; refresh records a post the client published; unlink forgets it locally', async () => {
  const t = await seedOrg('records');
  const conn = await connectWp(t);
  const live = await newContent(t, { title: 'Live article' });
  const draft = await newContent(t, { title: 'Draft article' });
  await sendJob(t, live, conn, { mode: 'publish' });
  await sendJob(t, draft, conn, { mode: 'draft' });
  await jobQueue.tick();

  let r = await api('GET', `${P(t.wsA)}/records`, { token: t.viewer.token });
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 2);
  assert.equal(r.body.page, 1);
  assert.equal(r.body.records[0].connectionName, 'alpha.test blog');
  assert.equal((await api('GET', `${P(t.wsA)}/records?status=published`, { token: t.viewer.token })).body.total, 1);
  r = await api('GET', `${P(t.wsA)}/records?q=draft%20art`, { token: t.viewer.token });
  assert.deepEqual(r.body.records.map((x) => x.contentTitle), ['Draft article']);
  assert.equal((await api('GET', `${P(t.wsA)}/records?q=${draft.contentNumber}`, { token: t.viewer.token })).body.total, 1);
  assert.equal((await api('GET', `${P(t.wsA)}/records?connectionId=nope`, { token: t.viewer.token })).body.total, 0);
  assert.equal((await api('GET', `${P(t.wsA)}/records?status=failed`, { token: t.viewer.token })).body.total, 0);

  const draftRec = await PublishRecord.findOne({ contentId: draft._id }).lean();
  wp.state.posts.get(draftRec.remoteId).status = 'published';
  const refreshed = await api('POST', `${P(t.wsA)}/records/${draftRec._id}/refresh`, { token: t.editor.token });
  assert.equal(refreshed.status, 200, refreshed.raw);
  assert.equal(refreshed.body.record.remoteStatus, 'published');
  assert.equal(refreshed.body.record.url, `https://alpha.test/${wp.state.posts.get(draftRec.remoteId).slug}/`);
  assert.equal((await Content.findById(draft._id).lean()).publishedUrl, refreshed.body.record.url);
  assert.equal((await api('POST', `${P(t.wsA)}/records/${draftRec._id}/refresh`, { token: t.viewer.token })).status, 403);

  const unlinked = await api('DELETE', `${P(t.wsA)}/records/${draftRec._id}`, { token: t.editor.token });
  assert.equal(unlinked.status, 204);
  assert.equal(await PublishRecord.countDocuments({ _id: draftRec._id }), 0);
  assert.ok(wp.state.posts.has(draftRec.remoteId), 'the remote post stays');
  assert.equal((await api('DELETE', `${P(t.wsA)}/records/${draftRec._id}`, { token: t.editor.token })).status, 404);
});

test('content view for the editor: records, active jobs, connections, live permission and readiness', async () => {
  const t = await seedOrg('view');
  const conn = await connectWp(t);
  const content = await newContent(t, { analysisStatus: 'ready' });
  await sendJob(t, content, conn, { mode: 'publish' });
  await jobQueue.tick();
  await sendJob(t, content, conn, { mode: 'publish' });
  const r = await api('GET', `${P(t.wsA)}/content/${content.contentNumber}`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  assert.deepEqual(r.body.content, {
    contentNumber: content.contentNumber, title: 'Best CRM for agencies', status: 'published', publishedUrl: 'https://alpha.test/best-crm-for-agencies/', revision: 3, slug: '',
  });
  assert.equal(r.body.canManage, true);
  const asEditor = await api('GET', `${P(t.wsA)}/content/${content.contentNumber}`, { token: t.editor.token });
  assert.equal(asEditor.body.canManage, false, 'editors publish but do not connect sites');
  assert.equal(r.body.records.length, 1);
  assert.equal(r.body.records[0].activeJob.state, 'queued');
  assert.equal(r.body.activeJobs.length, 1);
  assert.equal(r.body.connections.length, 1);
  assert.equal(r.body.canPublish, true);
  assert.deepEqual(r.body.canPublishLive, { [conn.id]: true });
  assert.deepEqual(r.body.readiness, { analysisReady: true, hasPrimaryKeyword: true, gscConnected: false });
  assert.equal((await api('GET', `${P(t.wsA)}/content/1`, { token: t.owner.token })).status, 404);
});

test('disconnect: revoked at the site, its jobs canceled, a schedule undone, its records kept as history', async () => {
  const t = await seedOrg('disc');
  const conn = await connectWp(t);
  const live = await newContent(t);
  await sendJob(t, live, conn, { mode: 'publish' });
  await jobQueue.tick();
  const sched = await newContent(t, { status: 'optimizing' });
  await sendJob(t, sched, conn, { mode: 'schedule', scheduledAt: new Date(Date.now() + 10 * 60 * 1000).toISOString() });
  await jobQueue.tick();
  assert.equal((await Content.findById(sched._id).lean()).status, 'scheduled');
  const queued = (await sendJob(t, await newContent(t), conn)).body.job;

  assert.equal((await api('DELETE', `${P(t.wsA)}/connections/${conn.id}`, { token: t.editor.token })).status, 403);
  const r = await api('DELETE', `${P(t.wsA)}/connections/${conn.id}`, { token: t.admin.token });
  assert.equal(r.status, 204, r.raw);
  assert.equal(wp.state.revoked, 1);
  assert.equal(await PublishConnection.countDocuments(), 0);
  assert.equal((await PublishJob.findById(queued.id).lean()).state, 'canceled');
  assert.equal(await PublishJob.countDocuments({ active: true }), 0);
  assert.equal((await Content.findById(sched._id).lean()).status, 'optimizing');
  const recs = await api('GET', `${P(t.wsA)}/records`, { token: t.owner.token });
  assert.equal(recs.body.total, 2);
  assert.ok(recs.body.records.every((x) => x.connectionDeleted === true));
  assert.equal((await Content.findById(live._id).lean()).publishedUrl, 'https://alpha.test/best-crm-for-agencies/', 'the article keeps its URL');
  assert.equal((await sendJob(t, live, conn)).status, 404);
  assert.ok(await until(async () => AuditLog.exists({ action: 'publish.disconnect' })));
});

// ─── sign-in flows ────────────────────────────────────────────────────────

test('OAuth: the auth URL, then the callback stores a checked grant; state, nonce, user and role are all enforced', async () => {
  const t = await seedOrg('oauth');
  assert.equal((await api('GET', `${P(t.wsA)}/connections/oauth/wordpress/auth-url`, { token: t.owner.token })).status, 404);
  assert.equal((await api('GET', `${P(t.wsA)}/connections/oauth/myspace/auth-url`, { token: t.owner.token })).status, 404);
  assert.equal((await api('GET', `${P(t.wsA)}/connections/oauth/hubspot/auth-url`, { token: t.editor.token })).status, 403);

  const start = async (who) => {
    const r = await api('GET', `${P(t.wsA)}/connections/oauth/hubspot/auth-url`, { token: t[who].token });
    assert.equal(r.status, 200, r.raw);
    const u = new URL(r.body.authUrl);
    assert.equal(u.searchParams.get('redirect_uri'), 'https://app.suparank.test/api/publish/oauth/callback');
    assert.match(r.body.nonce, /^[0-9a-f]{32}$/);
    return { state: u.searchParams.get('state'), nonce: r.body.nonce };
  };
  const callback = (token, nonce, body) => api('POST', '/api/publish/oauth/callback', { token, body, headers: { 'X-Publish-Nonce': nonce } });

  const flow = await start('owner');
  let r = await callback(t.owner.token, 'f'.repeat(32), { code: 'good-code', state: flow.state });
  assert.equal(r.status, 400, 'wrong nonce');
  assert.equal(r.body.code, CODES.BAD_STATE);
  r = await callback(t.admin.token, flow.nonce, { code: 'good-code', state: flow.state });
  assert.equal(r.status, 400, 'another user');
  r = await callback(t.owner.token, flow.nonce, { code: 'good-code', state: flow.state, provider: 'wix' });
  assert.equal(r.status, 400, 'another provider');
  r = await callback(t.owner.token, flow.nonce, { code: 'bad-code', state: flow.state });
  assert.equal(r.status, 400);
  assert.equal(r.body.success, false);
  assert.equal(r.body.provider, 'hubspot', 'a verified state names the flow');
  assert.equal(String(r.body.workspaceNumber), String(t.wsA.workspaceNumber));
  assert.equal(await PublishConnection.countDocuments(), 0);

  r = await callback(t.owner.token, flow.nonce, { code: 'good-code', state: flow.state });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.body.success, true);
  assert.equal(r.body.provider, 'hubspot');
  assert.equal(String(r.body.workspaceNumber), String(t.wsA.workspaceNumber));
  const row = await PublishConnection.findById(r.body.connectionId).select('+credentials').lean();
  assert.equal(row.authMethod, 'oauth');
  assert.equal(row.siteKey, '555');
  assert.equal(row.keyHint, null);
  assert.equal(row.settings.blogId, '42');
  assert.ok(row.tokenExpiresAt);
  assert.deepEqual(credentials.open(row.credentials), { accessToken: HS_ACCESS, refreshToken: HS_REFRESH });
  assert.equal(hs.state.calls.find((c) => c.op === 'exchange').redirectUri, 'https://app.suparank.test/api/publish/oauth/callback');
  assert.ok(await until(async () => AuditLog.exists({ action: 'publish.connect', resourceId: String(row._id) })));

  // The same portal again: a reconnect of the same row.
  const again = await start('owner');
  r = await callback(t.owner.token, again.nonce, { code: 'good-code', state: again.state });
  assert.equal(r.status, 200);
  assert.equal(r.body.connectionId, String(row._id));
  assert.equal(await PublishConnection.countDocuments(), 1);

  // A manager who lost the role between start and callback.
  const demoted = await start('admin');
  await OrgMember.updateOne({ organizationId: t.org._id, userId: t.admin.user._id }, { $set: { role: 'editor' } });
  r = await callback(t.admin.token, demoted.nonce, { code: 'good-code', state: demoted.state });
  assert.equal(r.status, 403, r.raw);
  assert.equal(r.body.code, CODES.FORBIDDEN);
  assert.equal(r.body.success, false);
});

test('WordPress authorize: success and reject URLs on the app host; the callback checks the password before storing it', async () => {
  const t = await seedOrg('wpauth');
  const start = await api('POST', `${P(t.wsA)}/connections/wordpress/authorize`, { token: t.owner.token, body: { siteUrl: 'https://alpha.test' } });
  assert.equal(start.status, 200, start.raw);
  assert.match(start.body.authorizeUrl, /^https:\/\/alpha\.test\/wp-admin\/authorize-application\.php\?/);
  const { begin } = wp.state;
  assert.equal(begin.appName, 'SupaRank');
  assert.equal(begin.appId, '4f6b3a52-9a0e-4d2b-8c1e-5b7f2d9e6a31');
  assert.match(begin.successUrl, /^https:\/\/app\.suparank\.test\/api\/publish\/wordpress\/callback\?state=/);
  assert.equal(begin.rejectUrl, `${begin.successUrl}&rejected=1`);
  const state = new URL(begin.successUrl).searchParams.get('state');
  const callback = (body, nonce = start.body.nonce) => api('POST', '/api/publish/wordpress/callback', { token: t.owner.token, body, headers: { 'X-Publish-Nonce': nonce } });

  let r = await callback({ state, siteUrl: 'https://evil.test', userLogin: 'admin', password: GOOD_PASSWORD });
  assert.equal(r.status, 400, 'another site than the one started with');
  assert.equal(r.body.code, CODES.BAD_STATE);
  r = await callback({ state, siteUrl: 'https://alpha.test', userLogin: 'admin', password: 'wrong' });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, CODES.AUTH_FAILED);
  assert.equal(await PublishConnection.countDocuments(), 0);
  r = await callback({ state, siteUrl: 'https://alpha.test' });
  assert.equal(r.status, 400, 'zod: missing fields');

  r = await callback({ state, siteUrl: 'https://www.alpha.test', userLogin: 'admin', password: GOOD_PASSWORD });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.body.provider, 'wordpress');
  const row = await PublishConnection.findById(r.body.connectionId).select('+credentials').lean();
  assert.equal(row.authMethod, 'authorize_app');
  assert.equal(row.keyHint, 'UVWX');
  assert.deepEqual(credentials.open(row.credentials), { username: 'admin', password: GOOD_PASSWORD });
  assert.deepEqual(wp.state.calls.filter((c) => c.op === 'verify').map((c) => c.method), ['authorize_app', 'authorize_app']);
});

// ─── review fixes (run-time live permission, lookups, schedules, throttles) ─

test('an editor\'s draft send never changes a post that went live in the CMS, also when a retry looks it up first (D5)', async () => {
  const t = await seedOrg('d5look');
  const conn = await connectWp(t);
  const content = await newContent(t);
  assert.equal((await sendJob(t, content, conn, { mode: 'draft' }, t.editor.token)).status, 202);
  await jobQueue.tick();
  assert.equal(wp.state.posts.get('100').status, 'draft');

  // The queue's retry: the next draft send fails after its write started,
  // then the client publishes the post in WordPress.
  wp.state.failNext = new PublishError(CODES.UPSTREAM, undefined, { provider: 'wordpress' });
  const sent = (await sendJob(t, content, conn, { mode: 'draft' }, t.editor.token)).body.job;
  await jobQueue.tick();
  let job = await PublishJob.findById(sent.id).lean();
  assert.equal(job.state, 'queued');
  assert.equal(job.options.lookupFirst, true);
  Object.assign(wp.state.posts.get('100'), { status: 'published', title: 'The client edit' });
  let writes = wp.state.calls.filter((c) => c.op === 'upsert').length;
  await tickLater();
  job = await PublishJob.findById(sent.id).lean();
  assert.equal(job.state, 'failed', JSON.stringify(job.error));
  assert.equal(job.error.code, CODES.LIVE_NOT_ALLOWED);
  assert.equal(wp.state.calls.filter((c) => c.op === 'upsert').length, writes, 'nothing was written');
  assert.equal(wp.state.posts.get('100').title, 'The client edit');
  let rec = await PublishRecord.findOne({ contentId: content._id }).lean();
  assert.equal(rec.remoteStatus, 'published', 'what the site said is recorded');

  // A person's retry: the first send wrote, then failed for good; the client
  // publishes the post; the editor retries.
  const second = await newContent(t, { title: 'Second article' });
  wp.state.failNext = new PublishError(CODES.VALIDATION, 'WordPress did not accept the post.', { provider: 'wordpress' });
  const failed = (await sendJob(t, second, conn, { mode: 'draft' }, t.editor.token)).body.job;
  await jobQueue.tick();
  assert.equal((await PublishJob.findById(failed.id).lean()).state, 'failed');
  wp.state.posts.set('300', { id: '300', slug: 'second-article', status: 'published', title: 'Live in WordPress' });
  await PublishRecord.updateOne({ contentId: second._id }, { $set: { remoteId: '300', remoteStatus: 'draft' } });
  const retried = await api('POST', `${P(t.wsA)}/jobs/${failed.id}/retry`, { token: t.editor.token });
  assert.equal(retried.status, 202, retried.raw);
  writes = wp.state.calls.filter((c) => c.op === 'upsert').length;
  await jobQueue.tick();
  job = await PublishJob.findById(retried.body.job.id).lean();
  assert.equal(job.state, 'failed', JSON.stringify(job.error));
  assert.equal(job.error.code, CODES.LIVE_NOT_ALLOWED);
  assert.ok(job.steps.some((s) => s.step === 'lookup'), 'it looked the post up first');
  assert.equal(wp.state.calls.filter((c) => c.op === 'upsert').length, writes);
  assert.equal(wp.state.posts.get('300').title, 'Live in WordPress');
  rec = await PublishRecord.findOne({ contentId: second._id }).lean();
  assert.equal(rec.remoteStatus, 'published');
});

test('a retry never takes over a live post of the client that has the same slug', async () => {
  const t = await seedOrg('slugtake');
  const conn = await connectWp(t);
  const clientPost = () => ({ id: '900', slug: 'best-crm-for-agencies', status: 'published', title: 'The client post' });
  wp.state.posts.set('900', clientPost());
  wp.state.next = 901;

  // The queue's retry after a failed create looks the slug up and finds the client's live post.
  const content = await newContent(t);
  wp.state.failNext = new PublishError(CODES.UPSTREAM, undefined, { provider: 'wordpress' });
  const sent = (await sendJob(t, content, conn, { mode: 'draft' })).body.job;
  await jobQueue.tick();
  await tickLater();
  const job = await PublishJob.findById(sent.id).lean();
  assert.equal(job.state, 'failed', JSON.stringify(job.error));
  assert.equal(job.error.code, CODES.INTERRUPTED);
  assert.equal(job.error.retryable, false);
  assert.match(job.error.message, /live post with this address/);
  assert.doesNotMatch(job.error.message, /—/);
  assert.deepEqual(wp.state.posts.get('900'), clientPost(), 'the client post is untouched');
  assert.ok(!wp.state.calls.some((c) => c.op === 'upsert' && c.remoteId === '900'));
  assert.notEqual((await PublishRecord.findOne({ contentId: content._id }).lean()).remoteId, '900');

  // A send that failed before any write: the person's retry does not look a
  // post up at all. It creates its own post.
  const other = await newContent(t);
  publishService.__setTestDeps({
    render: () => ({ renderForCms: () => { throw new PublishError(CODES.VALIDATION, 'The article could not be prepared.'); } }),
  });
  const early = (await sendJob(t, other, conn, { mode: 'draft' })).body.job;
  await jobQueue.tick();
  const earlyJob = await PublishJob.findById(early.id).lean();
  assert.equal(earlyJob.state, 'failed');
  assert.equal(earlyJob.remoteWriteStarted, false);
  publishService.__setTestDeps({
    render: () => ({ renderForCms: () => ({ html: '<p>Hello <b>world</b></p>', images: [], featuredImage: null, warnings: [] }) }),
  });
  const finds = wp.state.calls.filter((c) => c.op === 'find').length;
  const retried = await api('POST', `${P(t.wsA)}/jobs/${early.id}/retry`, { token: t.owner.token });
  assert.equal(retried.status, 202, retried.raw);
  await jobQueue.tick();
  assert.equal((await PublishJob.findById(retried.body.job.id).lean()).state, 'succeeded');
  assert.equal(wp.state.calls.filter((c) => c.op === 'find').length, finds, 'no lookup');
  assert.deepEqual(wp.state.posts.get('900'), clientPost());
  const rec = await PublishRecord.findOne({ contentId: other._id }).lean();
  assert.ok(rec.remoteId && rec.remoteId !== '900', 'its own new post');
});

test('a "not found" from an update of a post that is still on the site never creates a second post', async () => {
  const t = await seedOrg('nfwrite');
  const conn = await connectWp(t);
  const content = await newContent(t);
  await sendJob(t, content, conn, { mode: 'draft' });
  await jobQueue.tick();
  // A later step of the update answered 404 (HubSpot push-live, Webflow
  // publish) although the post is there.
  wp.state.failNext = new PublishError(CODES.NOT_FOUND, undefined, { provider: 'wordpress' });
  const sent = (await sendJob(t, content, conn, { mode: 'draft' })).body.job;
  await jobQueue.tick();
  const job = await PublishJob.findById(sent.id).lean();
  assert.equal(job.state, 'failed', JSON.stringify(job.error));
  assert.equal(job.error.code, CODES.NOT_FOUND);
  assert.equal(wp.state.posts.size, 1, 'no second post');
  assert.equal((await PublishRecord.findOne({ contentId: content._id }).lean()).remoteId, '100');
});

test('schedules on two sites: canceling both gives the article its status from before the first', async () => {
  const t = await seedOrg('twosched');
  const a = await connectWp(t);
  const b = await connectWp(t, { siteUrl: 'https://beta.test' });
  const content = await newContent(t, { status: 'optimizing' });
  const at = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const ja = (await sendJob(t, content, a, { mode: 'schedule', scheduledAt: at })).body.job;
  await jobQueue.tick();
  const jb = (await sendJob(t, content, b, { mode: 'schedule', scheduledAt: at })).body.job;
  await jobQueue.tick();
  assert.equal((await Content.findById(content._id).lean()).status, 'scheduled');
  assert.equal((await PublishJob.findById(jb.id).lean()).previousContentStatus, 'optimizing', 'never "scheduled"');

  assert.equal((await api('POST', `${P(t.wsA)}/jobs/${ja.id}/cancel`, { token: t.owner.token })).status, 200);
  assert.equal((await Content.findById(content._id).lean()).status, 'scheduled', 'the other site is still scheduled');
  assert.equal((await api('POST', `${P(t.wsA)}/jobs/${jb.id}/cancel`, { token: t.owner.token })).status, 200);
  const c = await Content.findById(content._id).lean();
  assert.equal(c.status, 'optimizing');
  assert.equal(c.scheduledAt, null);
});

test('a scheduled go-live checks again that the person who scheduled it may still publish live', async () => {
  const t = await seedOrg('golive');
  const conn = await connectWp(t);
  await api('PATCH', `${P(t.wsA)}/connections/${conn.id}`, { token: t.owner.token, body: { editorsCanPublish: true } });
  const goLiveLater = async (job, at) => {
    jobQueue.__setTestDeps({ now: () => at.getTime() + 1000 });
    try {
      await jobQueue.tick();
    } finally {
      jobQueue.__setTestDeps({ now: () => Date.now() });
    }
    return PublishJob.findById(job.id).lean();
  };

  // An editor schedules while editors may publish; an owner turns it off before the time.
  const content = await newContent(t, { status: 'optimizing' });
  const at = new Date(Date.now() + 5 * 60 * 1000);
  const sent = await sendJob(t, content, conn, { mode: 'schedule', scheduledAt: at.toISOString() }, t.editor.token);
  assert.equal(sent.status, 202, sent.raw);
  await jobQueue.tick();
  assert.equal((await Content.findById(content._id).lean()).status, 'scheduled');
  await api('PATCH', `${P(t.wsA)}/connections/${conn.id}`, { token: t.owner.token, body: { editorsCanPublish: false } });
  let job = await goLiveLater(sent.body.job, at);
  assert.equal(job.state, 'failed', JSON.stringify(job.error));
  assert.equal(job.error.code, CODES.LIVE_NOT_ALLOWED);
  assert.doesNotMatch(job.error.message, /—/);
  assert.equal(wp.state.calls.filter((c) => c.op === 'goLive').length, 0, 'nothing went live');
  let c = await Content.findById(content._id).lean();
  assert.equal(c.status, 'optimizing', 'the schedule ended');
  assert.equal(c.publishedUrl, '');
  assert.equal(await Notification.countDocuments({ userId: t.editor.user._id, type: 'publish.failed' }), 1);

  // An admin schedules, then leaves the organization.
  const later = await newContent(t, { status: 'optimizing' });
  const at2 = new Date(Date.now() + 6 * 60 * 1000);
  const sent2 = await sendJob(t, later, conn, { mode: 'schedule', scheduledAt: at2.toISOString() }, t.admin.token);
  assert.equal(sent2.status, 202, sent2.raw);
  await jobQueue.tick();
  await OrgMember.deleteOne({ organizationId: t.org._id, userId: t.admin.user._id });
  job = await goLiveLater(sent2.body.job, at2);
  assert.equal(job.error && job.error.code, CODES.LIVE_NOT_ALLOWED);
  assert.equal(wp.state.calls.filter((c) => c.op === 'goLive').length, 0);
  c = await Content.findById(later._id).lean();
  assert.equal(c.status, 'optimizing');

  // The owner's schedule still goes live.
  const third = await newContent(t, { status: 'optimizing' });
  const at3 = new Date(Date.now() + 7 * 60 * 1000);
  const sent3 = await sendJob(t, third, conn, { mode: 'schedule', scheduledAt: at3.toISOString() });
  await jobQueue.tick();
  job = await goLiveLater(sent3.body.job, at3);
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  assert.equal((await Content.findById(third._id).lean()).status, 'published');
});

test('test connection and refresh call the site a few times at most in a short window', async () => {
  const t = await seedOrg('throttle');
  const conn = await connectWp(t);
  for (let i = 0; i < 5; i += 1) {
    const r = await api('POST', `${P(t.wsA)}/connections/${conn.id}/test`, { token: i % 2 ? t.admin.token : t.owner.token });
    assert.equal(r.status, 200, r.raw);
  }
  const checks = () => wp.state.calls.filter((c) => c.op === 'health').length;
  const before = checks();
  const over = await api('POST', `${P(t.wsA)}/connections/${conn.id}/test`, { token: t.owner.token });
  assert.equal(over.status, 429, over.raw);
  assert.equal(over.body.code, CODES.TOO_MANY_TRIES);
  assert.ok(over.body.retryAfter > 0 && over.body.retryAfter <= 600);
  assert.equal(over.headers['retry-after'], String(over.body.retryAfter));
  assert.doesNotMatch(over.body.error, /—/);
  assert.equal(checks(), before, 'the site was not called');
  // Another connection has its own count.
  const other = await connectWp(t, { siteUrl: 'https://beta.test' });
  assert.equal((await api('POST', `${P(t.wsA)}/connections/${other.id}/test`, { token: t.owner.token })).status, 200);

  const content = await newContent(t);
  await sendJob(t, content, conn, { mode: 'draft' });
  await jobQueue.tick();
  const rec = await PublishRecord.findOne({ contentId: content._id }).lean();
  const refresh = () => api('POST', `${P(t.wsA)}/records/${rec._id}/refresh`, { token: t.editor.token });
  assert.equal((await refresh()).status, 200);
  const statuses = wp.state.calls.filter((c) => c.op === 'status').length;
  const again = await refresh();
  assert.equal(again.status, 429, again.raw);
  assert.equal(again.body.code, CODES.TOO_MANY_TRIES);
  assert.ok(again.body.retryAfter > 0 && again.body.retryAfter <= 15);
  assert.equal(wp.state.calls.filter((c) => c.op === 'status').length, statuses);
  connectionService.__setTestDeps({ now: () => Date.now() + 16 * 1000 });
  assert.equal((await refresh()).status, 200, 'a few seconds later it may ask again');
});

test('a schedule run that a disconnect canceled mid-send, or that the sweep stopped, never leaves the article scheduled', async () => {
  const t = await seedOrg('lostsched');
  const conn = await connectWp(t);
  const content = await newContent(t, { status: 'optimizing' });
  const entered = deferred();
  const gate = deferred();
  const upsert = wp.adapter.upsertPost;
  wp.adapter.upsertPost = async function slowUpsert(...args) {
    entered.resolve();
    await gate.promise;
    return upsert.apply(this, args);
  };
  let sent;
  try {
    sent = await sendJob(t, content, conn, { mode: 'schedule', scheduledAt: new Date(Date.now() + 10 * 60 * 1000).toISOString() });
    assert.equal(sent.status, 202, sent.raw);
    const ticking = jobQueue.tick();
    await entered.promise;
    const del = await api('DELETE', `${P(t.wsA)}/connections/${conn.id}`, { token: t.owner.token });
    assert.equal(del.status, 204, del.raw);
    gate.resolve();
    await ticking;
  } finally {
    wp.adapter.upsertPost = upsert;
  }
  assert.equal((await PublishJob.findById(sent.body.job.id).lean()).state, 'canceled');
  let c = await Content.findById(content._id).lean();
  assert.equal(c.status, 'optimizing', 'the run that finished after the cancel did not keep it scheduled');
  assert.equal(c.scheduledAt, null);
  assert.notEqual((await PublishRecord.findOne({ contentId: content._id }).lean()).remoteStatus, 'scheduled');

  // A run that marked the article scheduled and then died (no heartbeat):
  // the sweep fails it, and the schedule ends with it.
  const conn2 = await connectWp(t, { siteUrl: 'https://gamma.test' });
  const art = await newContent(t, { status: 'optimizing' });
  const s2 = (await sendJob(t, art, conn2, { mode: 'schedule', scheduledAt: new Date(Date.now() + 10 * 60 * 1000).toISOString() })).body.job;
  const old = new Date(Date.now() - 5 * 60 * 1000);
  await PublishJob.updateOne({ _id: s2.id }, { $set: { state: 'running', phase: 'verify', runId: 'dead', heartbeatAt: old, claimedAt: old, attempts: 1, remoteWriteStarted: true } });
  await PublishRecord.create({
    organizationId: t.org._id, workspaceId: t.wsA._id, contentId: art._id, contentNumber: art.contentNumber, connectionId: conn2.id,
    provider: 'wordpress', remoteId: '777', remoteStatus: 'scheduled', scheduledAt: new Date(Date.now() + 10 * 60 * 1000),
  });
  await Content.updateOne({ _id: art._id }, { $set: { status: 'scheduled', scheduledAt: new Date(Date.now() + 10 * 60 * 1000) } });
  const swept = await jobQueue.sweepStale();
  assert.equal(swept.failed, 1);
  c = await Content.findById(art._id).lean();
  assert.equal(c.status, 'optimizing');
  assert.equal((await PublishRecord.findOne({ contentId: art._id }).lean()).remoteStatus, 'draft');
});

// ─── secrets ──────────────────────────────────────────────────────────────

test('no response in this file carried a secret or a sealed credential', () => {
  assert.ok(responses.length > 100, `only ${responses.length} responses were checked`);
  for (const raw of responses) {
    for (const secret of [GOOD_PASSWORD, 'EFGH ijkl', HS_ACCESS, HS_REFRESH, 'hs-access', 'hs-refresh']) {
      assert.ok(!raw.includes(secret), `a response carried a secret: ${raw.slice(0, 200)}`);
    }
    assert.doesNotMatch(raw, SEALED_RE, 'a response carried a sealed credential');
  }
});
