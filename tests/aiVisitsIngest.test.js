/**
 * AI Visits public ingest end to end (aiv/SPEC.md section 5): a real express
 * app with the body parsers of src/index.js (the D10 block, run as-is) and the
 * real public router, real keys, an in-memory MongoDB and real HTTP.
 *
 *   node --test tests/aiVisitsIngest.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const { createRequire } = require('node:module');
const express = require('express');
const mongoose = require('mongoose');

// Sealing the server key needs an encryption key (dev default only in development/test).
if (!process.env.GSC_TOKEN_ENCRYPTION_KEY) process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const db = require('./helpers/memoryMongo');
const keys = require('../src/services/aiVisits/keys');
const aggregator = require('../src/services/aiVisits/aggregator');
const ipRanges = require('../src/services/aiVisits/ipRanges');
const catalog = require('../src/services/aiVisits/catalog');
const controller = require('../src/controllers/aiVisitsIngestController');
const tierService = require('../src/services/tierService');
const AiVisitSite = require('../src/models/AiVisitSite');
const AiVisitDay = require('../src/models/AiVisitDay');
const AiVisitPage = require('../src/models/AiVisitPage');
const TierConfig = require('../src/models/TierConfig');
const Workspace = require('../src/models/Workspace');

const TODAY = new Date().toISOString().slice(0, 10);
const UA = {
  gptbot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.4; +https://openai.com/gptbot',
  chatgptUser: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
  chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  check: 'Mozilla/5.0 (compatible; AIVisitsCheck/1.0)',
};

/** The express app: index.js's body parser block, the public router, index.js's 413 mapping. */
function buildApp() {
  const src = fs.readFileSync(require.resolve('../src/index.js'), 'utf8');
  const start = src.indexOf("app.use(['/api/auth', '/api/invites'], express.json(");
  const end = src.indexOf("app.use(require('./middleware/mongoSanitize'))");
  assert.ok(start > 0 && end > start, 'body parsing block found in index.js');
  const app = express();
  app.set('trust proxy', 1);
  // eslint-disable-next-line no-new-func
  new Function('app', 'express', 'require', src.slice(start, end))(app, express, createRequire(require.resolve('../src/index.js')));
  assert.match(src, /app\.use\('\/api\/public\/ai-visits', require\('\.\/routes\/aiVisitsPublicRoutes'\)\);/);
  app.use('/api/public/ai-visits', require('../src/routes/aiVisitsPublicRoutes'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large', code: 'PAYLOAD_TOO_LARGE' });
    return res.status(500).json({ error: err.message });
  });
  return app;
}

let server;
let base;
let site;
let secret;
let workspace;
let wsNumber = 772000;

function request(method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const h = { ...headers };
    if (payload !== null && !Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) h['Content-Type'] = 'application/json';
    if (payload !== null) h['Content-Length'] = Buffer.byteLength(payload);
    const req = http.request(`${base}${path}`, { method, headers: h }, (res) => {
      let raw = '';
      res.on('data', (d) => { raw += d; });
      res.on('end', () => {
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text: raw, body: json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

const collect = (body, { key = secret, headers = {} } = {}) => request('POST', '/api/public/ai-visits/collect', {
  body,
  headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...headers },
});
const beacon = (body, headers = {}) => request('POST', '/api/public/ai-visits/b', {
  body,
  headers: { 'Content-Type': 'text/plain;charset=UTF-8', ...headers },
});

async function dayDoc() {
  await aggregator.flush();
  return AiVisitDay.findOne({ siteId: site._id, day: TODAY }).lean();
}

before(async () => {
  await db.connect();
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
}, { timeout: 120000 });

after(async () => {
  if (server) server.close();
  aggregator._reset();
  controller._reset();
  keys._reset();
  ipRanges._reset();
  await db.disconnect();
});

const savedIngestEnv = process.env.AI_VISITS_INGEST;

beforeEach(async () => {
  if (savedIngestEnv === undefined) delete process.env.AI_VISITS_INGEST; else process.env.AI_VISITS_INGEST = savedIngestEnv;
  aggregator._reset();
  controller._reset();
  keys._reset();
  ipRanges._reset();
  await db.clear();
  await TierConfig.create({ tier: 'free', displayName: 'Free', aiVisitsDailyEventCap: 1000 });
  tierService.clearTierCache();
  secret = keys.generateSecret();
  const organizationId = new mongoose.Types.ObjectId();
  // A real workspace: keys stop working for a site whose workspace is gone.
  workspace = await Workspace.create({ workspaceNumber: wsNumber++, userId: new mongoose.Types.ObjectId(), organizationId, name: 'Ingest' });
  site = await AiVisitSite.create({
    organizationId,
    workspaceId: workspace._id,
    host: 'example.com',
    extraHosts: ['example-staging.net'],
    publicKey: keys.generatePublicKey(),
    secretHash: keys.hashSecret(secret),
    secretSealed: keys.sealSecret(secret),
    secretHint: keys.hint(secret),
  });
});

// ─── keys ─────────────────────────────────────────────────────────────────

test('keys: shapes, hash, sealed copy, hint, cached lookups with the plan cap', async () => {
  assert.match(site.publicKey, /^aiv_pk_[0-9A-Za-z]{24}$/);
  assert.match(secret, /^aiv_sk_[0-9A-Za-z]{40}$/);
  assert.notEqual(keys.generateSecret(), keys.generateSecret());
  assert.equal(keys.hashSecret(secret), crypto.createHash('sha256').update(secret).digest('hex'));
  assert.equal(keys.openSecret(site.secretSealed), secret);
  assert.equal(keys.openSecret('broken'), null);
  assert.equal(keys.openSecret(null), null);
  assert.equal(keys.hint(secret), secret.slice(-4));
  assert.equal(keys.hint('short'), null);
  const ctx = await keys.lookupBySecret(secret);
  assert.deepEqual({ ...ctx, extraHosts: [...ctx.extraHosts] }, {
    siteId: String(site._id),
    workspaceId: String(site.workspaceId),
    organizationId: String(site.organizationId),
    host: 'example.com',
    extraHosts: ['example-staging.net'],
    enabled: true,
    dailyCap: 1000,
  });
  assert.equal(await keys.lookupBySecret(secret), ctx, 'cached');
  assert.equal((await keys.lookupByPublicKey(site.publicKey)).siteId, String(site._id));
  assert.equal(await keys.lookupBySecret('aiv_sk_nope'), null, 'wrong shape: no database read');
  const unknown = keys.generateSecret();
  assert.deepEqual(keys.peekSecret(unknown), { hit: false, value: undefined });
  assert.equal(await keys.lookupBySecret(unknown), null);
  assert.deepEqual(keys.peekSecret(unknown), { hit: true, value: null });
  assert.equal(keys.peekSecret(secret).value, ctx);
  assert.deepEqual(keys.peekSecret('nope'), { hit: true, value: null });
  assert.equal(keys.peekPublicKey(site.publicKey).value.siteId, String(site._id));
  const sizeWithMiss = keys._cacheSize();
  assert.equal(await keys.lookupBySecret(unknown), null, 'misses are cached too');
  assert.equal(keys._cacheSize(), sizeWithMiss);
  await AiVisitSite.updateOne({ _id: site._id }, { $set: { enabled: false } });
  assert.equal((await keys.lookupBySecret(secret)).enabled, true, 'still cached');
  keys.invalidate(site._id);
  assert.equal((await keys.lookupBySecret(secret)).enabled, false);
});

test('keys: the lookup cache holds 10000 entries, misses included (no database read per request past 1000 sites)', async () => {
  assert.equal(keys.CACHE_MAX, 10000);
  const made = Array.from({ length: 2100 }, () => keys.generateSecret());
  for (let i = 0; i < made.length; i += 300) await Promise.all(made.slice(i, i + 300).map((s) => keys.lookupBySecret(s)));
  assert.equal(keys._cacheSize(), 2100, 'past the old 2000');
  assert.deepEqual(keys.peekSecret(made[0]), { hit: true, value: null }, 'the oldest miss is still cached');
});

test('keys: a site past the plan limit is paused (oldest kept); a site whose workspace is gone has no key at all', async () => {
  // The plan tracks 1 site (schema default) and the org has a newer second one.
  const secret2 = keys.generateSecret();
  const newer = await AiVisitSite.create({
    organizationId: site.organizationId,
    workspaceId: workspace._id,
    host: 'newer.com',
    publicKey: keys.generatePublicKey(),
    secretHash: keys.hashSecret(secret2),
    secretSealed: keys.sealSecret(secret2),
  });
  assert.equal((await keys.lookupBySecret(secret)).enabled, true, 'the oldest site is kept');
  assert.equal((await keys.lookupBySecret(secret2)).enabled, false, 'past maxAiVisitSites: treated as paused');
  assert.equal((await keys.lookupByPublicKey(newer.publicKey)).enabled, false);
  const over = await collect({ v: 1, source: 'api', hits: [{ ua: UA.gptbot, path: '/' }] }, { key: secret2 });
  assert.equal(over.status, 401);
  assert.equal(over.body.code, 'AIV_BAD_KEY');
  assert.equal((await collect({ v: 1, source: 'api', hits: [{ ua: UA.gptbot, path: '/' }] })).status, 202);
  // An upgrade: once the cached entry goes (60 s, or invalidate), it collects.
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxAiVisitSites: 5 } });
  tierService.clearTierCache();
  keys.invalidate(newer._id);
  assert.equal((await keys.lookupBySecret(secret2)).enabled, true);

  // A purge that failed half way left the site row but deleted the workspace.
  await Workspace.deleteOne({ _id: workspace._id });
  keys._reset();
  assert.equal(await keys.lookupBySecret(secret), null);
  assert.equal(await keys.lookupByPublicKey(site.publicKey), null);
  const gone = await collect({ v: 1, source: 'api', hits: [{ ua: UA.gptbot, path: '/' }] });
  assert.equal(gone.status, 401);
  assert.equal(gone.body.code, 'AIV_BAD_KEY');
});

// ─── POST /collect ────────────────────────────────────────────────────────

test('collect: 401 without a valid key (missing, malformed, unknown, paused site)', async () => {
  for (const key of [null, 'nope', 'aiv_sk_short', keys.generateSecret()]) {
    const r = await collect({ v: 1, source: 'api', hits: [] }, { key });
    assert.equal(r.status, 401, String(key));
    assert.equal(r.body.code, 'AIV_BAD_KEY');
    assert.doesNotMatch(r.body.error, /[–—]|SupaRank/i);
  }
  const basic = await collect({ hits: [] }, { key: null, headers: { Authorization: `Basic ${secret}` } });
  assert.equal(basic.status, 401);
  await AiVisitSite.updateOne({ _id: site._id }, { $set: { enabled: false } });
  keys.invalidate(site._id);
  const paused = await collect({ v: 1, source: 'api', hits: [{ ua: UA.gptbot, path: '/' }] });
  assert.equal(paused.status, 401);
  assert.equal(paused.body.code, 'AIV_BAD_KEY');
});

test('collect: 400 on a body that is not valid', async () => {
  const bad = [
    '{"v":1,',
    '',
    '"just a string"',
    { v: 2, source: 'api', hits: [] },
    { v: 1, source: 'api', hits: 'nope' },
    { v: 1, source: 'api', hits: Array.from({ length: 101 }, () => ({ ua: UA.gptbot, path: '/' })) },
    { v: 1, test: 'yes' },
  ];
  for (const body of bad) {
    const r = await collect(body);
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal(r.body.code, 'AIV_BAD_BODY');
  }
});

test('collect: 202 counts AI bot hits, ignores browsers, the probe and broken hits, records the install check', async () => {
  await AiVisitSite.updateOne({ _id: site._id }, { $set: { 'check.nonce': 'abc123', 'check.requestedAt': new Date(Date.now() - 60000) } });
  const r = await collect({
    v: 1,
    source: 'wordpress',
    hits: [
      { ua: UA.gptbot, path: '/blog/post?utm_source=x', status: 200, ip: '20.15.240.70' },
      { ua: UA.chatgptUser, path: 'https://example.com/pricing', status: '404', ip: '173.245.48.1', cfip: '8.8.8.8' },
      { ua: UA.chrome, path: '/' },
      { ua: catalog.PROBE_UA, path: '/' },
      { ua: UA.check, path: '/?aiv_check=abc123', status: 200 },
      { ua: 42, path: '/' },
      'not a hit',
    ],
  });
  assert.equal(r.status, 202);
  assert.deepEqual(r.body, { ok: true, accepted: 3, ignored: 4 });
  assert.equal(r.headers['cache-control'], 'no-store');
  const day = await dayDoc();
  assert.equal(day.hits, 2);
  assert.deepEqual(day.bots.gptbot, { n: 1, s2: 1 }, 'no ranges loaded: unknown, neither v nor u');
  assert.deepEqual(day.bots['chatgpt-user'], { n: 1, s4: 1 });
  const page = await AiVisitPage.findOne({ siteId: site._id, path: '/blog/post' }).lean();
  assert.equal(page.n, 1);
  assert.ok(await AiVisitPage.findOne({ siteId: site._id, path: '/pricing' }).lean());
  const s = await AiVisitSite.findById(site._id).lean();
  assert.ok(s.check.receivedAt instanceof Date, 'the install check arrived');
  assert.equal(s.check.source, 'wordpress');
  assert.ok(s.lastBySource.wordpress instanceof Date);
});

test('collect: IP verification uses the picked address (Cloudflare edge -> CF-Connecting-IP)', async () => {
  ipRanges._setRanges('openai-gptbot', ['20.15.240.64/28']);
  const r = await collect({
    v: 1,
    source: 'php',
    hits: [
      { ua: UA.gptbot, path: '/a', status: 200, ip: '20.15.240.70' },
      { ua: UA.gptbot, path: '/a', status: 200, ip: '173.245.48.1', cfip: '20.15.240.71' },
      { ua: UA.gptbot, path: '/a', status: 200, ip: '45.10.10.10' },
      { ua: UA.gptbot, path: '/a', status: 200, ip: '10.0.0.4', xff: '20.15.240.72' },
      { ua: UA.gptbot, path: '/a', status: 200 },
    ],
  });
  assert.equal(r.status, 202);
  const day = await dayDoc();
  assert.deepEqual(day.bots.gptbot, { n: 5, v: 3, u: 1, s2: 5 });
});

test('collect: X-Forwarded-For is read from the right behind a private proxy, so a forged left entry is never verified', async () => {
  ipRanges._setRanges('openai-gptbot', ['20.15.240.64/28']);
  // 40 in-range addresses: padding on the left of a long chain.
  const pad = Array.from({ length: 40 }, (_, i) => `20.15.240.${64 + (i % 16)}`).join(', ');
  const r = await collect({
    v: 1,
    source: 'wordpress',
    hits: [
      // The site's proxy appended the real address, which is in range: verified.
      { ua: UA.gptbot, path: '/a', status: 200, ip: '10.0.0.4', xff: '9.9.9.9, 20.15.240.72' },
      // A scraper sent a GPTBot address, its proxy appended the scraper's: not verified
      // (unknown: a CDN hop in front of the proxy looks the same).
      { ua: UA.gptbot, path: '/a', status: 200, ip: '10.0.0.4', xff: '20.15.240.73, 45.10.10.10' },
      // No in-range address anywhere: a possible fake.
      { ua: UA.gptbot, path: '/a', status: 200, ip: '127.0.0.1', xff: '9.9.9.9, 45.10.10.10, 10.0.0.9' },
      // A public socket address: X-Forwarded-For is not trusted at all.
      { ua: UA.gptbot, path: '/a', status: 200, ip: '45.10.10.10', xff: '20.15.240.74' },
      // Left padding past 300 characters cannot push the real (right) end out.
      { ua: UA.gptbot, path: '/a', status: 200, ip: '10.0.0.4', xff: `${pad}, 45.10.10.10` },
      // Cloudflare in front of the site's own proxy: CF-Connecting-IP.
      { ua: UA.gptbot, path: '/a', status: 200, ip: '10.0.0.4', xff: '45.10.10.10, 173.245.48.1', cfip: '20.15.240.75' },
    ],
  });
  assert.equal(r.status, 202);
  assert.equal(r.body.accepted, 6);
  const day = await dayDoc();
  assert.deepEqual(day.bots.gptbot, { n: 6, v: 2, u: 2, s2: 6 });
});

test('collect: a hit for another public website is ignored; the site, www, subdomains, extra hosts and internal names count', async () => {
  const hosts = [
    ['example.com', true], ['www.example.com', true], ['WWW.Example.COM:443', true], ['shop.example.com', true],
    ['example-staging.net', true], ['127.0.0.1:8080', true], ['localhost:3000', true], ['app', true],
    ['backend.internal', true], ['', true], [undefined, true],
    ['other.com', false], ['example.com.evil.net', false], ['notexample.com', false], ['my-app.vercel.app', false],
  ];
  const r = await collect({ v: 1, source: 'node', hits: hosts.map(([host]) => ({ ua: UA.gptbot, path: '/', status: 200, host })) });
  assert.equal(r.status, 202);
  const counted = hosts.filter(([, ok]) => ok).length;
  assert.deepEqual(r.body, { ok: true, accepted: counted, ignored: hosts.length - counted });
  assert.equal((await dayDoc()).hits, counted);
});

test('collect: the install check takes server time, so a tracker whose clock is behind still passes', async () => {
  const requestedAt = new Date();
  await AiVisitSite.updateOne({ _id: site._id }, { $set: { 'check.nonce': 'n0nce9', 'check.requestedAt': requestedAt } });
  const behind = requestedAt.getTime() - 2000;
  const r = await collect({ v: 1, source: 'php', hits: [{ ua: UA.check, path: '/?aiv_check=n0nce9', status: 200, ts: behind }] });
  assert.equal(r.status, 202);
  await aggregator.flush();
  const s = await AiVisitSite.findById(site._id).lean();
  assert.ok(s.check.receivedAt >= s.check.requestedAt, 'receivedAt is never before requestedAt');

  // A tracker that drops the query string (no nonce): matched by the time
  // this server received it, not by the tracker's clock.
  const second = new Date();
  await AiVisitSite.updateOne({ _id: site._id }, { $set: { 'check.nonce': 'other', 'check.requestedAt': second, 'check.receivedAt': null } });
  await collect({ v: 1, source: 'php', hits: [{ ua: UA.check, path: '/', status: 200, ts: second.getTime() - 2000 }] });
  await aggregator.flush();
  const s2 = await AiVisitSite.findById(site._id).lean();
  assert.ok(s2.check.receivedAt instanceof Date, 'a receipt');
  assert.ok(s2.check.receivedAt >= second);
});

test('collect: hit times within 10 minutes are kept, others become server time', async () => {
  const old = Date.now() - 3 * 24 * 60 * 60 * 1000;
  const recent = Date.now() - 60 * 1000;
  await collect({ v: 1, source: 'node', hits: [{ ua: UA.gptbot, path: '/', ts: old }, { ua: UA.gptbot, path: '/', ts: Math.floor(recent / 1000) }] });
  await aggregator.flush();
  const days = await AiVisitDay.find({ siteId: site._id }).lean();
  assert.deepEqual(days.map((d) => d.day), [TODAY], 'the 3-day-old ts was not trusted');
  const s = await AiVisitSite.findById(site._id).lean();
  assert.ok(Math.abs(s.firstEventAt.getTime() - Math.floor(recent / 1000) * 1000) < 1000);
});

test('collect: test:true answers 200 with the site and records lastTestAt and the plugin details', async () => {
  const r = await collect({ v: 1, source: 'wordpress', test: true, meta: { plugin: '1.0.0', wp: '6.8.1', php: '8.3.4', cache: 'wp-rocket' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, site: 'example.com' });
  const s = await AiVisitSite.findById(site._id).lean();
  assert.ok(s.lastTestAt instanceof Date);
  assert.deepEqual({ ...s.plugin, at: undefined }, { version: '1.0.0', wp: '6.8.1', php: '8.3.4', cache: 'wp-rocket', at: undefined });
  assert.ok(s.plugin.at instanceof Date);
  assert.equal(s.lastEventAt, null, 'a test is not data');
  // A later test that only sends the plugin version keeps the other details.
  await collect({ v: 1, source: 'wordpress', test: true, meta: { plugin: '1.1.0' } });
  const s2 = await AiVisitSite.findById(site._id).lean();
  assert.deepEqual([s2.plugin.version, s2.plugin.wp, s2.plugin.php, s2.plugin.cache], ['1.1.0', '6.8.1', '8.3.4', 'wp-rocket']);
});

test('collect: a sendBeacon style text/plain body is read the same way', async () => {
  const r = await collect(JSON.stringify({ v: 1, source: 'api', hits: [{ ua: UA.gptbot, path: '/' }] }), { headers: { 'Content-Type': 'text/plain' } });
  assert.equal(r.status, 202);
  assert.equal(r.body.accepted, 1);
});

test('collect: a body over 64 KB is refused by the parser (413)', async () => {
  const hits = Array.from({ length: 100 }, () => ({ ua: UA.gptbot, path: `/${'a'.repeat(700)}` }));
  const r = await collect({ v: 1, source: 'api', hits });
  assert.equal(r.status, 413);
  assert.equal(r.body.code, 'PAYLOAD_TOO_LARGE');
});

test('collect: 429 with Retry-After past the per-key limit, and past the per-IP limit for unknown keys', async () => {
  controller._setLimits({ collect: 2, unknown: 2 });
  assert.equal((await collect({ v: 1, source: 'api', hits: [] })).status, 202);
  assert.equal((await collect({ v: 1, source: 'api', hits: [] })).status, 202);
  const limited = await collect({ v: 1, source: 'api', hits: [] });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, 'AIV_RATE_LIMITED');
  assert.ok(limited.body.retryAfter >= 1 && limited.body.retryAfter <= 60);
  assert.equal(limited.headers['retry-after'], String(limited.body.retryAfter));
  assert.doesNotMatch(limited.body.error, /[–—]/);

  // Unknown keys: two database reads that found nothing, then this address
  // gets no more reads this minute.
  const unknown = keys.generateSecret();
  assert.equal((await collect({ hits: [] }, { key: unknown })).status, 401);
  assert.equal((await collect({ hits: [] }, { key: keys.generateSecret() })).status, 401);
  const blocked = await collect({ hits: [] }, { key: keys.generateSecret() });
  assert.equal(blocked.status, 429, 'the third unknown key from this address');
  assert.equal(blocked.body.code, 'AIV_RATE_LIMITED');
  // A key the cache already knows is never held by that gate (shared egress IPs).
  assert.equal((await collect({ hits: [] }, { key: unknown })).status, 401, 'a cached miss');
  controller._setLimits({ collect: 1000 });
  assert.equal((await collect({ v: 1, source: 'api', hits: [] })).status, 202, 'a cached valid key');
  // Malformed keys have their own bucket and never cost a database read.
  assert.equal((await collect({ hits: [] }, { key: 'aiv_sk_bad' })).status, 401);
  assert.equal((await collect({ hits: [] }, { key: 'aiv_sk_bad2' })).status, 401);
  assert.equal((await collect({ hits: [] }, { key: 'nope' })).status, 429);
});

test('kill switch: AI_VISITS_INGEST=off answers 503 on collect; the beacon still answers 204 and records nothing', async () => {
  process.env.AI_VISITS_INGEST = 'off';
  const r = await collect({ v: 1, source: 'api', hits: [{ ua: UA.gptbot, path: '/' }] });
  assert.equal(r.status, 503);
  assert.equal(r.body.code, 'AIV_DISABLED');
  const b = await beacon({ k: site.publicKey, p: '/', r: 'chatgpt.com', h: 'example.com' });
  assert.equal(b.status, 204);
  assert.equal(await dayDoc(), null);
});

// ─── POST /b ──────────────────────────────────────────────────────────────

test('beacon: counts AI referrals from the site, its subdomains and extra hosts; always 204', async () => {
  const k = site.publicKey;
  const cases = [
    [{ k, p: '/pricing?utm_source=chatgpt.com', r: 'chatgpt.com', h: 'example.com' }, {}, true],
    [{ k, p: '/blog', r: 'www.perplexity.ai', h: 'www.example.com' }, {}, true],
    [{ k, p: '/blog', r: '', u: 'claude', h: 'shop.example.com' }, {}, true],
    [{ k, p: '/staging', r: 'gemini.google.com', h: 'example-staging.net' }, { Origin: 'https://example-staging.net' }, true],
    [{ k, p: '/', r: 'chatgpt.com' }, { Origin: 'https://example.com' }, true],
    // Not counted:
    [{ k, p: '/', r: 'chatgpt.com', h: 'evil.com' }, {}, false],
    [{ k, p: '/', r: 'chatgpt.com', h: 'example.com' }, { Origin: 'https://copycat.net' }, false],
    [{ k, p: '/', r: 'chatgpt.com', h: 'example.com' }, { Referer: 'https://copycat.net/page' }, false],
    [{ k, p: '/', r: 'chatgpt.com', h: 'notexample.com' }, {}, false],
    [{ k, p: '/', r: 'www.google.com', h: 'example.com' }, {}, false],
    [{ k, p: '/', r: 'chatgpt.com' }, {}, false],
    [{ k: keys.generatePublicKey(), p: '/', r: 'chatgpt.com', h: 'example.com' }, {}, false],
    [{ k: 'nope', p: '/', r: 'chatgpt.com', h: 'example.com' }, {}, false],
  ];
  for (const [body, headers] of cases) {
    const r = await beacon(body, headers);
    assert.equal(r.status, 204, JSON.stringify(body));
    assert.equal(r.text, '');
  }
  for (const body of ['', 'not json', '[1,2]', '{"k":5}']) assert.equal((await beacon(body)).status, 204);
  const day = await dayDoc();
  assert.equal(day.refs, cases.filter((c) => c[2]).length);
  assert.equal(day.hits, 0);
  assert.deepEqual(day.assistants, { chatgpt: 2, perplexity: 1, claude: 1, gemini: 1 });
  const pricing = await AiVisitPage.findOne({ siteId: site._id, path: '/pricing' }).lean();
  assert.deepEqual([pricing.rn, pricing.r], [1, { chatgpt: 1 }]);
  const s = await AiVisitSite.findById(site._id).lean();
  assert.ok(s.lastBySource.tag instanceof Date);
  assert.ok(s.lastRefAt instanceof Date);
});

test('beacon: utm_source=aiv-check is the tag install check; a body over 64 KB still answers 204', async () => {
  await AiVisitSite.updateOne({ _id: site._id }, { $set: { 'check.requestedAt': new Date(Date.now() - 60000) } });
  const r = await beacon({ k: site.publicKey, p: '/', u: 'aiv-check', h: 'example.com' });
  assert.equal(r.status, 204);
  await aggregator.flush();
  const s = await AiVisitSite.findById(site._id).lean();
  assert.ok(s.check.receivedAt instanceof Date);
  assert.equal(s.check.source, 'tag');
  assert.equal(await AiVisitDay.countDocuments({ siteId: site._id }), 0, 'a check is never counted');
  const big = await beacon(JSON.stringify({ k: site.publicKey, p: `/${'a'.repeat(70 * 1024)}`, r: 'chatgpt.com', h: 'example.com' }));
  assert.equal(big.status, 204);
});

test('beacon: past the per-key limit the beacon is answered but not counted', async () => {
  controller._setLimits({ beacon: 2 });
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await beacon({ k: site.publicKey, p: '/', r: 'chatgpt.com', h: 'example.com' })).status, 204);
  }
  assert.equal((await dayDoc()).refs, 2);
});

test('beacon: one sender counts at most 20 a minute per site (IPv6 by /64)', async () => {
  const body = { k: site.publicKey, p: '/', r: 'chatgpt.com', h: 'example.com' };
  for (let i = 0; i < 25; i += 1) assert.equal((await beacon(body, { 'X-Forwarded-For': '203.0.113.5' })).status, 204);
  for (let i = 0; i < 5; i += 1) await beacon(body, { 'X-Forwarded-For': '203.0.113.6' });
  for (let i = 0; i < 25; i += 1) await beacon(body, { 'X-Forwarded-For': `2001:db8:1:2::${(i + 1).toString(16)}` });
  assert.equal((await dayDoc()).refs, 20 + 5 + 20);
  assert.equal(controller.senderKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(controller.senderKey('::ffff:203.0.113.5'), '203.0.113.5');
});

test('beacon: beacons that do not count (another host, no AI assistant) never spend the site budget', async () => {
  controller._setLimits({ beacon: 3 });
  const k = site.publicKey;
  for (let i = 0; i < 10; i += 1) await beacon({ k, p: '/', r: 'chatgpt.com', h: 'evil.com' }, { 'X-Forwarded-For': `198.51.100.${i}` });
  for (let i = 0; i < 10; i += 1) await beacon({ k, p: '/', r: 'www.google.com', h: 'example.com' }, { 'X-Forwarded-For': `198.51.100.${20 + i}` });
  for (let i = 0; i < 3; i += 1) await beacon({ k, p: '/', r: 'chatgpt.com', h: 'example.com' }, { 'X-Forwarded-For': `198.51.100.${40 + i}` });
  const day = await dayDoc();
  assert.ok(day, 'the real beacons were counted');
  assert.equal(day.refs, 3);
});

test('beacon: behind Cloudflare every visitor is its own sender (CF-Connecting-IP); from other addresses that header is ignored (V2-1)', async () => {
  const body = { k: site.publicKey, p: '/', r: 'chatgpt.com', h: 'example.com' };
  // A white label domain behind Cloudflare: req.ip is the edge (172.70.0.9) for every visitor.
  for (let i = 0; i < 30; i += 1) {
    await beacon(body, { 'X-Forwarded-For': `198.51.100.${i}, 172.70.0.9`, 'CF-Connecting-IP': `198.51.100.${i}` });
  }
  assert.equal((await dayDoc()).refs, 30, 'past 20 a minute through one edge address');
  // Not a Cloudflare address: a header the sender wrote changes nothing.
  for (let i = 0; i < 25; i += 1) await beacon(body, { 'X-Forwarded-For': '203.0.113.7', 'CF-Connecting-IP': `198.51.100.${100 + i}` });
  assert.equal((await dayDoc()).refs, 30 + 20);
  // One visitor through two edges is still one sender.
  for (let i = 0; i < 25; i += 1) await beacon(body, { 'X-Forwarded-For': `203.0.113.8, 172.70.0.${i % 2 ? 9 : 10}`, 'CF-Connecting-IP': '203.0.113.8' });
  assert.equal((await dayDoc()).refs, 30 + 20 + 20);
  const req = (ip, cf) => ({ ip, socket: {}, get: (h) => (h === 'cf-connecting-ip' ? cf : undefined) });
  assert.equal(controller.senderIp(req('172.70.0.9', '2001:db8::5')), '2001:db8::5');
  assert.equal(controller.senderIp(req('172.70.0.9', 'not an address')), '172.70.0.9');
  assert.equal(controller.senderIp(req('172.70.0.9', undefined)), '172.70.0.9');
  assert.equal(controller.senderIp(req('198.51.100.1', '203.0.113.9')), '198.51.100.1');
});

test('beacon: junk beacons never use up a real sender\'s budget (V2-1)', async () => {
  // 20 beacons that do not count (another host, no AI assistant), then 10 real visitors, all through one address.
  for (let i = 0; i < 10; i += 1) await beacon({ k: site.publicKey, p: '/', r: 'chatgpt.com', h: 'not-the-site.example' }, { 'X-Forwarded-For': '203.0.113.66, 172.70.0.9' });
  for (let i = 0; i < 10; i += 1) await beacon({ k: site.publicKey, p: '/', r: 'www.google.com', h: 'example.com' }, { 'X-Forwarded-For': '203.0.113.66, 172.70.0.9' });
  for (let i = 0; i < 10; i += 1) await beacon({ k: site.publicKey, p: `/r${i}`, r: 'chatgpt.com', h: 'example.com' }, { 'X-Forwarded-For': '203.0.113.66, 172.70.0.9' });
  const day = await dayDoc();
  assert.ok(day, 'the real visitors were counted');
  assert.equal(day.refs, 10);
});

test('beacon: the tag install check counts up to 5 a minute per site and never floods the recent list', async () => {
  await AiVisitSite.updateOne({ _id: site._id }, { $set: { 'check.requestedAt': new Date(Date.now() - 60000) } });
  const recorded = [];
  const realRecord = aggregator.record;
  aggregator.record = (ctx, event) => {
    recorded.push(event.kind);
    return realRecord(ctx, event);
  };
  try {
    for (let i = 0; i < 7; i += 1) {
      await beacon({ k: site.publicKey, p: '/', u: 'aiv-check', h: 'example.com' }, { 'X-Forwarded-For': `198.51.100.${i}` });
    }
  } finally {
    aggregator.record = realRecord;
  }
  assert.deepEqual(recorded, ['check', 'check', 'check', 'check', 'check'], 'the 6th and 7th in the minute are not counted');
  await beacon({ k: site.publicKey, p: '/x', r: 'chatgpt.com', h: 'example.com' });
  await aggregator.flush();
  const s = await AiVisitSite.findById(site._id).lean();
  assert.ok(s.check.receivedAt instanceof Date);
  assert.deepEqual(s.recent.map((e) => e.kind), ['check', 'ref']);
});

test('beacon: a second tag test within a minute still moves lastBySource.tag (V5-4, V6-4)', async () => {
  const test1 = await beacon({ k: site.publicKey, p: '/', u: 'aiv-check', h: 'example.com' });
  assert.equal(test1.status, 204);
  await aggregator.flush();
  const first = (await AiVisitSite.findById(site._id).lean()).lastBySource.tag;
  assert.ok(first instanceof Date);
  await new Promise((r) => setTimeout(r, 20));
  await beacon({ k: site.publicKey, p: '/', u: 'aiv-check', h: 'example.com' });
  await aggregator.flush();
  const second = (await AiVisitSite.findById(site._id).lean()).lastBySource.tag;
  assert.ok(second > first, `${second && second.toISOString()} after ${first.toISOString()}`);
});

test('a flood of referral beacons never stops bot counting: bots and referrals have separate daily budgets', async () => {
  await TierConfig.updateOne({ tier: 'free' }, { $set: { aiVisitsDailyEventCap: 3 } });
  tierService.clearTierCache();
  for (let i = 0; i < 6; i += 1) await beacon({ k: site.publicKey, p: `/forged/${i}`, r: 'chatgpt.com', h: 'example.com' });
  const r = await collect({ v: 1, source: 'wordpress', hits: [1, 2, 3].map((i) => ({ ua: UA.gptbot, path: `/b${i}`, status: 200 })) });
  assert.equal(r.status, 202);
  const day = await dayDoc();
  assert.deepEqual([day.hits, day.refs, day.capped], [3, 3, 3]);
});

// ─── GET /t.js and /patterns ──────────────────────────────────────────────

test('t.js: served with a one hour public cache, 503 when the tag module is missing', async () => {
  controller._setTagLoader(() => '(function(){})();');
  const ok = await request('GET', '/api/public/ai-visits/t.js');
  assert.equal(ok.status, 200);
  assert.match(ok.headers['content-type'], /^application\/javascript/);
  assert.equal(ok.headers['cache-control'], 'public, max-age=3600');
  assert.equal(ok.text, '(function(){})();');

  controller._setTagLoader(() => { const e = new Error("Cannot find module './tagScript'"); e.code = 'MODULE_NOT_FOUND'; throw e; });
  const missing = await request('GET', '/api/public/ai-visits/t.js');
  assert.equal(missing.status, 503);
  assert.equal(missing.body.code, 'AIV_UNAVAILABLE');
  assert.equal(missing.headers['cache-control'], 'no-store');
  controller._setTagLoader(() => '');
  assert.equal((await request('GET', '/api/public/ai-visits/t.js')).status, 503);

  // The real module (lane C), when it is there.
  controller._setTagLoader(null);
  let real = null;
  try { real = require('../src/services/aiVisits/tagScript').TAG_JS; } catch { real = null; }
  const served = await request('GET', '/api/public/ai-visits/t.js');
  if (typeof real === 'string' && real) {
    assert.equal(served.status, 200);
    assert.equal(served.text, real);
  } else {
    assert.equal(served.status, 503);
  }
});

test('patterns: catalog version, lower-case UA tokens and the AI referrer hosts, cached one hour', async () => {
  const r = await request('GET', '/api/public/ai-visits/patterns');
  assert.equal(r.status, 200);
  assert.equal(r.headers['cache-control'], 'public, max-age=3600');
  assert.deepEqual(Object.keys(r.body).sort(), ['hosts', 'tokens', 'v']);
  assert.equal(r.body.v, catalog.CATALOG_VERSION);
  assert.ok(r.body.tokens.includes('gptbot'));
  assert.ok(r.body.tokens.includes('aivisitscheck'));
  assert.ok(r.body.hosts.includes('chatgpt.com'));
  assert.ok(r.body.tokens.every((t) => t === t.toLowerCase()));
});
