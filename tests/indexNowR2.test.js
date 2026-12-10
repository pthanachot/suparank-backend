/**
 * IndexNow round 2 (group BE-INDEXNOW): V-E2E-1, V-E2E-2 / F1, F2, F3, F4,
 * F5, F6 / SEC-1, F7, F8, F9, F10, F11. Real service and models on in-memory
 * MongoDB; the IndexNow endpoint, the key-file HTTP layer, DNS and Bing are
 * faked through indexNowService.__setTestDeps. No network.
 *
 *   node --test tests/indexNowR2.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const mongoose = require('mongoose');

process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
delete process.env.INDEXNOW_TEST_HOST_MAP;
delete process.env.INDEXNOW_TEST_ALLOW_LOOPBACK;

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Site = require('../src/models/Site');
const Sitemap = require('../src/models/Sitemap');
const IndexNowConfig = require('../src/models/IndexNowConfig');
const IndexNowSubmission = require('../src/models/IndexNowSubmission');
const IndexNowClaim = require('../src/models/IndexNowClaim');
const BingConnection = require('../src/models/BingConnection');
const BingSiteLink = require('../src/models/BingSiteLink');
const { encrypt } = require('../src/models/GscConnection');
const indexNow = require('../src/services/indexNowService');
const crawler = require('../src/services/sitemapCrawlerService');

const { _internals: I } = indexNow;
const oid = () => new mongoose.Types.ObjectId();
const PUBLIC = async () => [{ address: '93.184.216.34', family: 4 }];
const T0 = Date.parse('2026-12-10T10:00:00Z');
let clock = T0;

// ─── Fake IndexNow endpoint ────────────────────────────────────────────────
const posts = [];
let reply = { status: 200, headers: {} };
let postDelayMs = 0;
async function fakeFetch(url, opts) {
  const body = JSON.parse(opts.body);
  posts.push({ url, body });
  if (postDelayMs) await new Promise((r) => setTimeout(r, postDelayMs));
  const headers = reply.headers || {};
  return { status: reply.status, headers: { get: (h) => headers[String(h).toLowerCase()] ?? null } };
}

// ─── Fake key-file HTTP layer (http.request shape) ─────────────────────────
// keyRoutes(opts) -> { status, headers, body } | Error
let keyRoutes = () => ({ status: 404, body: 'not found' });
const keyHits = [];
function fakeHttpRequest(opts, cb) {
  const req = new EventEmitter();
  req.end = () => setImmediate(() => {
    keyHits.push({ protocol: opts.protocol, port: opts.port, path: opts.path, host: opts.hostname });
    const r = keyRoutes(opts);
    if (r instanceof Error) { req.emit('error', r); return; }
    const res = new PassThrough();
    res.statusCode = r.status;
    res.headers = r.headers || {};
    cb(res);
    res.end(r.body || '');
  });
  req.destroy = (e) => { if (e) req.emit('error', e); };
  return req;
}

// ─── Fake Bing ─────────────────────────────────────────────────────────────
const bingCalls = [];
const fakeBing = {
  submitUrlBatch: async (orgId, siteUrl, urls) => { bingCalls.push(urls); return {}; },
  getUrlSubmissionQuota: async () => ({ dailyQuota: 100, monthlyQuota: 1000 }),
};

before(async () => {
  await connect();
  await Promise.all([IndexNowSubmission.init(), IndexNowClaim.init(), IndexNowConfig.init()]);
}, { timeout: 120000 });
after(async () => { indexNow.__resetTestDeps(); crawler.__resetTestDeps(); await disconnect(); });
beforeEach(async () => {
  await clear();
  await IndexNowClaim.init();
  posts.length = 0;
  keyHits.length = 0;
  bingCalls.length = 0;
  reply = { status: 200, headers: {} };
  postDelayMs = 0;
  clock = T0;
  keyRoutes = () => ({ status: 404, body: 'not found' });
  indexNow.__resetTestDeps();
  indexNow.__setTestDeps({
    fetchImpl: fakeFetch,
    httpRequest: fakeHttpRequest,
    resolver: PUBLIC,
    now: () => clock,
    bingService: fakeBing,
  });
});

const HOST = 'www.alpha.test';

async function seedSite({ url = `https://${HOST}/`, organizationId = oid(), workspaceId = oid(), gscPropertyId } = {}) {
  return Site.create({ organizationId, workspaceId, url, gscPropertyId: gscPropertyId || url });
}

async function seedConfig(site, { key = crypto.randomBytes(16).toString('hex'), verified = true, published = true, sitemap = true, verifiedAt, host = HOST } = {}) {
  const doc = await IndexNowConfig.create({
    siteId: site._id,
    organizationId: site.organizationId,
    workspaceId: site.workspaceId,
    host,
    key: encrypt(key),
    keyLocation: `https://${host}/${key}.txt`,
    verifiedAt: verified ? (verifiedAt || new Date(clock - 60000)) : null,
    autoSubmit: { published, sitemap },
  });
  return { config: doc.toObject(), key };
}

async function seed(opts = {}) {
  const site = await seedSite(opts.site);
  const { config, key } = await seedConfig(site, opts.config);
  return { site, config, key };
}

const urlsOf = (i) => posts[i].body.urlList;

// ─── V-E2E-2 / F1: refused batches give the cap back ───────────────────────

test('F1 / V-E2E-2: a batch IndexNow refuses (422, 403, 429, 5xx, network) does not use the daily cap; accepted ones do', async () => {
  const { site } = await seed();
  for (const status of [422, 400, 500]) {
    reply = { status, headers: {} };
    await assert.rejects(indexNow.submitManual(site, [`https://${HOST}/r${status}`]), (e) => e.code === 'INDEXNOW_UPSTREAM');
    const view = await indexNow.statusView(site, { canManage: true });
    assert.equal(view.today.submittedUrls, 0, `after ${status}`);
  }
  // A network failure.
  indexNow.__setTestDeps({ fetchImpl: async () => { throw new Error('ECONNRESET'); } });
  await assert.rejects(indexNow.submitManual(site, [`https://${HOST}/net`]), (e) => e.code === 'INDEXNOW_UPSTREAM');
  indexNow.__setTestDeps({ fetchImpl: fakeFetch });
  assert.equal((await indexNow.statusView(site, { canManage: true })).today.submittedUrls, 0);

  // Two accepted (200, 202).
  reply = { status: 200, headers: {} };
  await indexNow.submitManual(site, [`https://${HOST}/a`]);
  reply = { status: 202, headers: {} };
  await indexNow.submitManual(site, [`https://${HOST}/b`]);
  assert.equal((await indexNow.statusView(site, { canManage: true })).today.submittedUrls, 2);

  // 429: refused, cap unchanged.
  reply = { status: 429, headers: {} };
  await assert.rejects(indexNow.submitManual(site, [`https://${HOST}/c`]), (e) => e.code === 'INDEXNOW_RATE_LIMITED');
  assert.equal((await indexNow.statusView(site, { canManage: true })).today.submittedUrls, 2);
});

test('F1: a 10,000-URL batch answered 422 leaves the whole cap for the next send', async () => {
  const { site } = await seed();
  const many = Array.from({ length: 10000 }, (_, i) => `https://${HOST}/p${i}`);
  reply = { status: 422, headers: {} };
  await assert.rejects(indexNow.submitManual(site, many), (e) => e.code === 'INDEXNOW_UPSTREAM');
  assert.equal((await indexNow.statusView(site, { canManage: true })).today.submittedUrls, 0);
  reply = { status: 200, headers: {} };
  const out = await indexNow.submitManual(site, [`https://${HOST}/next`]);
  assert.equal(out.accepted, 1);
});

// ─── F11: the counter survives remove + set up again ───────────────────────

test('F11: removing IndexNow and setting it up again keeps today\'s count (from the log)', async () => {
  const { site } = await seed();
  await indexNow.submitManual(site, [`https://${HOST}/1`, `https://${HOST}/2`, `https://${HOST}/3`]);
  reply = { status: 422, headers: {} };
  await assert.rejects(indexNow.submitManual(site, [`https://${HOST}/4`]));
  assert.equal((await indexNow.statusView(site, { canManage: true })).today.submittedUrls, 3);

  await indexNow.removeSite(site);
  const { created } = await indexNow.setupSite(site);
  assert.equal(created, true);
  const view = await indexNow.statusView(site, { canManage: true });
  assert.equal(view.today.submittedUrls, 3, 'refused and other-day rows do not count; accepted ones do');

  // Rows of an earlier UTC day do not count.
  await IndexNowSubmission.updateMany({ siteId: site._id }, { $set: { createdAt: new Date(T0 - 24 * 3600 * 1000) } });
  await indexNow.removeSite(site);
  await indexNow.setupSite(site);
  assert.equal((await indexNow.statusView(site, { canManage: true })).today.submittedUrls, 0);
});

// ─── V-E2E-1: queue during a 429 pause ─────────────────────────────────────

test('V-E2E-1: automatic URLs that arrive during a pause are queued (logged, de-duplicated, capped) and sent when it ends', async () => {
  const { site, config } = await seed();
  const pausedUntil = new Date(T0 + 10 * 60 * 1000);
  await IndexNowConfig.updateOne({ _id: config._id }, { $set: { pausedUntil } });

  const r1 = await indexNow.onSitemapChanges({ workspaceId: site.workspaceId, newUrls: [`https://${HOST}/s1`, `https://${HOST}/s2`] });
  assert.deepEqual(r1, [{ skipped: 'paused', queued: 2 }]);
  const r2 = await indexNow.onContentPublished({ workspaceId: site.workspaceId, url: `https://${HOST}/p1` });
  assert.deepEqual(r2, { skipped: 'paused', queued: 1 });
  // Same URLs again: de-duplicated.
  await indexNow.onSitemapChanges({ workspaceId: site.workspaceId, newUrls: [`https://${HOST}/s1`, `https://${HOST}/s2`] });
  assert.equal(posts.length, 0, 'nothing sent during the pause');

  let cfg = await IndexNowConfig.findById(config._id).lean();
  assert.deepEqual(cfg.pending.map((p) => [p.url, p.trigger]), [
    [`https://${HOST}/s1`, 'sitemap'], [`https://${HOST}/s2`, 'sitemap'], [`https://${HOST}/p1`, 'published'],
  ]);
  const queuedRows = await IndexNowSubmission.find({ siteId: site._id, status: 'queued' }).lean();
  assert.equal(queuedRows.length, 2, 'one log row per queued trigger call that added URLs');
  assert.match(queuedRows[0].error, /slow down/);
  const view = await indexNow.statusView(site, { canManage: false });
  assert.equal(view.queuedUrls, 3);
  assert.equal(view.today.submittedUrls, 0);
  assert.ok(I.flushTimers.has(String(config._id)), 'a timer is set for the end of the pause');

  // Still paused: flushing does nothing.
  assert.equal((await I.flushPending(config._id)).flushed, 0);
  assert.equal(posts.length, 0);

  // The pause ends: the queue goes out (published first), once.
  clock = pausedUntil.getTime() + 1000;
  const [f1, f2] = await Promise.all([I.flushPending(config._id), I.flushPending(config._id)]);
  assert.equal(f1.flushed + f2.flushed, 3);
  assert.equal(posts.length, 2);
  assert.deepEqual(urlsOf(0), [`https://${HOST}/p1`]);
  assert.deepEqual(urlsOf(1), [`https://${HOST}/s1`, `https://${HOST}/s2`]);
  cfg = await IndexNowConfig.findById(config._id).lean();
  assert.equal(cfg.pending.length, 0);
  assert.equal((await indexNow.statusView(site, { canManage: true })).today.submittedUrls, 3);
  // FN-10: the rows that said "these addresses wait" no longer read as waiting.
  assert.equal(await IndexNowSubmission.countDocuments({ siteId: site._id, status: 'queued' }), 0);
  const released = await IndexNowSubmission.find({ siteId: site._id, status: 'released' }).lean();
  assert.equal(released.length, 2);
  for (const row of released) assert.match(row.error, /waited for the pause to end\. The newer rows show what was sent\./);
  assert.equal(await IndexNowSubmission.countDocuments({ siteId: site._id, status: 'ok' }), 2, 'the sends are their own rows');
});

test('V-E2E-1: the next automatic send after the pause also sends the queue; a switched-off trigger drops its queue', async () => {
  const { site, config } = await seed();
  const pausedUntil = new Date(T0 + 10 * 60 * 1000);
  await IndexNowConfig.updateOne({ _id: config._id }, { $set: { pausedUntil } });
  await indexNow.onSitemapChanges({ workspaceId: site.workspaceId, newUrls: [`https://${HOST}/q1`] });
  await indexNow.onContentPublished({ workspaceId: site.workspaceId, url: `https://${HOST}/q2` });
  await IndexNowConfig.updateOne({ _id: config._id }, { $set: { 'autoSubmit.sitemap': false } });

  clock = pausedUntil.getTime() + 1000;
  const r = await indexNow.onContentPublished({ workspaceId: site.workspaceId, url: `https://${HOST}/after` });
  assert.equal(r.sent, 1);
  const end = Date.now() + 2000;
  while (posts.length < 2 && Date.now() < end) await new Promise((res) => setTimeout(res, 20));
  await new Promise((res) => setTimeout(res, 100));
  const sent = posts.map((p) => p.body.urlList).flat();
  assert.deepEqual(sent.sort(), [`https://${HOST}/after`, `https://${HOST}/q2`].sort(), 'q1 dropped: its trigger is off now');
  const cfg = await IndexNowConfig.findById(config._id).lean();
  assert.equal(cfg.pending.length, 0);
});

test('V-E2E-1: an automatic batch answered 429 is queued for after the pause; the queue is capped at 1,000', async () => {
  const { site, config } = await seed();
  reply = { status: 429, headers: { 'retry-after': '1200' } };
  const r = await indexNow.onContentPublished({ workspaceId: site.workspaceId, url: `https://${HOST}/x` });
  assert.equal(r.status, 'failed');
  let cfg = await IndexNowConfig.findById(config._id).lean();
  assert.equal(new Date(cfg.pausedUntil).getTime(), T0 + 1200 * 1000);
  assert.deepEqual(cfg.pending.map((p) => p.url), [`https://${HOST}/x`]);
  assert.equal(await IndexNowClaim.countDocuments({}), 0, 'the refused URL keeps no claim');

  const many = Array.from({ length: 1200 }, (_, i) => `https://${HOST}/m${i}`);
  const out = await indexNow.onSitemapChanges({ workspaceId: site.workspaceId, newUrls: many.slice(0, 1000) });
  assert.equal(out[0].queued, 999);
  cfg = await IndexNowConfig.findById(config._id).lean();
  assert.equal(cfg.pending.length, I.MAX_PENDING_URLS);
  const row = await IndexNowSubmission.findOne({ siteId: site._id, status: 'queued' }).lean();
  assert.match(row.error, /did not fit/);
});

// ─── F2: several Sites on one host ─────────────────────────────────────────

test('F2: three Sites of one workspace on the same host send each automatic URL once, with the first verified key', async () => {
  const organizationId = oid();
  const workspaceId = oid();
  const s1 = await seedSite({ organizationId, workspaceId, url: `https://${HOST}/`, gscPropertyId: `sc-domain:alpha.test` });
  const s2 = await seedSite({ organizationId, workspaceId, url: `https://${HOST}/`, gscPropertyId: `https://${HOST}/` });
  const s3 = await seedSite({ organizationId, workspaceId, url: `http://${HOST}/`, gscPropertyId: `http://${HOST}/` });
  const k2 = await seedConfig(s2, { verifiedAt: new Date(T0 - 3 * 3600 * 1000) });
  await seedConfig(s1, { verifiedAt: new Date(T0 - 3600 * 1000) });
  await seedConfig(s3, { verifiedAt: new Date(T0 - 1800 * 1000) });

  await indexNow.onContentPublished({ workspaceId, url: `https://${HOST}/post` });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.key, k2.key, 'the oldest verified config sends');

  await indexNow.onSitemapChanges({ workspaceId, newUrls: [`https://${HOST}/post`, `https://${HOST}/other`] });
  assert.equal(posts.length, 2);
  assert.deepEqual(urlsOf(1), [`https://${HOST}/other`], 'post was sent in the last 24 h by a sibling');

  // A manual send through another Site of the host also counts for the 24 h guard.
  await indexNow.submitManual(s3, [`https://${HOST}/manual`]);
  const r = await indexNow.onContentPublished({ workspaceId, url: `https://${HOST}/manual` });
  assert.deepEqual(r, { skipped: 'recent' });
  assert.equal(posts.length, 3);
});

test('F2: when the preferred Site is locked, the next one on the host sends', async () => {
  const organizationId = oid();
  const workspaceId = oid();
  const a = await seedSite({ organizationId, workspaceId, gscPropertyId: 'sc-domain:alpha.test' });
  const b = await seedSite({ organizationId, workspaceId, gscPropertyId: `https://${HOST}/` });
  await seedConfig(a, { verifiedAt: new Date(T0 - 7200000) });
  const kb = await seedConfig(b, { verifiedAt: new Date(T0 - 3600000) });
  await Site.updateOne({ _id: a._id }, { $set: { locked: true } });
  await indexNow.onContentPublished({ workspaceId, url: `https://${HOST}/z` });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.key, kb.key);
});

// ─── F8: concurrent triggers ───────────────────────────────────────────────

test('F8: a publish and a sitemap crawl at the same moment send the same URL once (atomic claim)', async () => {
  const { site } = await seed();
  postDelayMs = 50;
  const url = `https://${HOST}/c2`;
  await Promise.all([
    indexNow.onContentPublished({ workspaceId: site.workspaceId, url }),
    indexNow.onSitemapChanges({ workspaceId: site.workspaceId, newUrls: [url] }),
    indexNow.onSitemapChanges({ workspaceId: site.workspaceId, newUrls: [url, `https://${HOST}/c3`] }),
  ]);
  const sent = posts.map((p) => p.body.urlList).flat();
  assert.equal(sent.filter((u) => u === url).length, 1, JSON.stringify(sent));
  assert.equal(sent.filter((u) => u === `https://${HOST}/c3`).length, 1);
});

test('F8: claims of a refused send are given back; an expired claim can be taken again', async () => {
  const { site, config } = await seed();
  reply = { status: 500, headers: {} };
  await indexNow.onSitemapChanges({ workspaceId: site.workspaceId, newUrls: [`https://${HOST}/e`] });
  assert.equal(await IndexNowClaim.countDocuments({}), 0);
  reply = { status: 200, headers: {} };
  await indexNow.onSitemapChanges({ workspaceId: site.workspaceId, newUrls: [`https://${HOST}/e`] });
  assert.equal(posts.length, 2);
  assert.equal(await IndexNowClaim.countDocuments({}), 1);

  // A claim older than 24 h (TTL not run yet) does not block.
  const c = await I.claimUrls(config, [`https://${HOST}/old`]);
  assert.equal(c.claimed.length, 1);
  assert.equal((await I.claimUrls(config, [`https://${HOST}/old`])).claimed.length, 0);
  await IndexNowClaim.updateMany({}, { $set: { createdAt: new Date(T0 - 25 * 3600 * 1000) } });
  assert.equal((await I.claimUrls(config, [`https://${HOST}/old`])).claimed.length, 1);
});

// ─── F4: only proof un-verifies ────────────────────────────────────────────

test('F4: a timeout, network error or 5xx keeps the site verified and auto-send on; 404 and other text un-verify', async () => {
  const { site, config, key } = await seed();
  const check = async (route) => {
    keyRoutes = route;
    clock += 10000; // past the 5 s throttle
    return indexNow.verifySite(site);
  };

  let r = await check(() => new Error('socket timeout'));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'INDEXNOW_FETCH_FAILED');
  assert.equal(r.stillVerified, true);
  let cfg = await IndexNowConfig.findById(config._id).lean();
  assert.ok(cfg.verifiedAt, 'still verified after a timeout');
  assert.equal(cfg.lastCheckOk, false);
  assert.match(cfg.lastCheckError, /could not reach/);
  let view = await indexNow.statusView(site, { canManage: true });
  assert.equal(view.lastCheck.ok, false);
  assert.equal(view.lastCheck.stillVerified, true);
  assert.match(view.lastCheck.error, /could not reach/);
  assert.deepEqual(view.autoSubmitActive, { published: true, sitemap: true });
  const sent = await indexNow.onContentPublished({ workspaceId: site.workspaceId, url: `https://${HOST}/still` });
  assert.equal(sent.sent, 1, 'automatic sending goes on');

  r = await check(() => ({ status: 503, body: 'busy' }));
  assert.equal(r.code, 'INDEXNOW_FETCH_FAILED');
  assert.ok((await IndexNowConfig.findById(config._id).lean()).verifiedAt);
  r = await check(() => new Error('ECONNREFUSED'));
  assert.ok((await IndexNowConfig.findById(config._id).lean()).verifiedAt);

  r = await check(() => ({ status: 200, body: 'not-the-key' }));
  assert.equal(r.code, 'INDEXNOW_KEY_MISMATCH');
  assert.equal((await IndexNowConfig.findById(config._id).lean()).verifiedAt, null);
  view = await indexNow.statusView(site, { canManage: true });
  assert.deepEqual(view.autoSubmitActive, { published: false, sitemap: false });
  assert.deepEqual(view.autoSubmit, { published: true, sitemap: true }, 'the switches keep their saved value');

  r = await check(() => ({ status: 200, body: key }));
  assert.equal(r.ok, true);
  r = await check(() => ({ status: 404, body: 'nope' }));
  assert.equal(r.code, 'INDEXNOW_KEY_FILE_NOT_FOUND');
  assert.equal((await IndexNowConfig.findById(config._id).lean()).verifiedAt, null);
});

test('F4: a 403 from IndexNow itself still un-verifies', async () => {
  const { site, config } = await seed();
  reply = { status: 403, headers: {} };
  await assert.rejects(indexNow.submitManual(site, [`https://${HOST}/k`]));
  const cfg = await IndexNowConfig.findById(config._id).lean();
  assert.equal(cfg.verifiedAt, null);
  assert.equal(cfg.lastCheckCode, 'INDEXNOW_KEY_REJECTED');
});

// ─── F6 / SEC-1: the key never leaks through an error ──────────────────────

test('F6 / SEC-1: after a 404 check, nothing a reader gets contains the key; old rows are cleaned', async () => {
  const { site, config, key } = await seed({ config: { verified: false } });
  const r = await indexNow.verifySite(site);
  assert.equal(r.code, 'INDEXNOW_KEY_FILE_NOT_FOUND');
  assert.ok(!r.error.includes(key));
  const cfg = await IndexNowConfig.findById(config._id).lean();
  assert.ok(!cfg.lastCheckError.includes(key), 'not even stored');
  const reader = await indexNow.statusView(site, { canManage: false });
  assert.equal(reader.key, null);
  assert.equal(reader.keyFileUrl, null);
  assert.ok(!JSON.stringify(reader).includes(key));

  // A row stored before this fix.
  await IndexNowConfig.updateOne({ _id: config._id }, {
    $set: { lastCheckError: `We could not find the key file at https://${HOST}/${key}.txt. Upload it, then check again.` },
  });
  const again = await indexNow.statusView(site, { canManage: false });
  assert.ok(!JSON.stringify(again).includes(key));
  assert.match(again.lastCheck.error, /the key file/);
  const manager = await indexNow.statusView(site, { canManage: true });
  assert.equal(manager.key, key, 'managers still get the key itself');
  assert.equal(I.redactKey(`x ${key} y`, key, null), 'x (key) y');
});

// ─── F7, F9, F10 ───────────────────────────────────────────────────────────

test('F7: a trailing-dot host is refused with a plain reason, never sent', async () => {
  assert.deepEqual(I.checkOneUrl(`https://${HOST}./a`, HOST), { ok: false, reason: 'Remove the dot after the domain name.' });
  const { site } = await seed();
  const out = await indexNow.submitManual(site, [`https://${HOST}/a`, `https://${HOST}./b`]);
  assert.equal(out.accepted, 1);
  assert.deepEqual(out.rejected, [{ url: `https://${HOST}./b`, reason: 'Remove the dot after the domain name.' }]);
  assert.deepEqual(urlsOf(0), [`https://${HOST}/a`]);
  const auto = await indexNow.onContentPublished({ workspaceId: site.workspaceId, url: `https://${HOST}./c` });
  assert.deepEqual(auto, { skipped: 'no-urls' });
  assert.equal(posts.length, 1);
});

test('F9: Retry-After as an HTTP date sets the pause; delta seconds still work; bad values fall back to 10 minutes', async () => {
  const hdr = (v) => ({ headers: { get: () => v } });
  const twoHours = new Date(T0 + 2 * 3600 * 1000).toUTCString();
  assert.equal(I.retryAfterMs(hdr(twoHours)), 2 * 3600 * 1000);
  assert.equal(I.retryAfterMs(hdr('3600')), 3600 * 1000);
  assert.equal(I.retryAfterMs(hdr('soon')), 0);
  assert.equal(I.retryAfterMs(hdr(new Date(T0 - 1000).toUTCString())), 0);
  assert.equal(I.retryAfterMs(hdr(null)), 0);

  const { site, config } = await seed();
  reply = { status: 429, headers: { 'retry-after': twoHours } };
  await assert.rejects(indexNow.submitManual(site, [`https://${HOST}/r`]), (e) => e.code === 'INDEXNOW_RATE_LIMITED' && e.extra.retryAfter === 7200);
  let cfg = await IndexNowConfig.findById(config._id).lean();
  assert.equal(new Date(cfg.pausedUntil).getTime(), T0 + 2 * 3600 * 1000);

  // A Retry-After far out is capped at 24 h.
  clock = T0 + 3 * 3600 * 1000;
  reply = { status: 429, headers: { 'retry-after': String(400 * 24 * 3600) } };
  await assert.rejects(indexNow.submitManual(site, [`https://${HOST}/r2`]), (e) => e.code === 'INDEXNOW_RATE_LIMITED');
  cfg = await IndexNowConfig.findById(config._id).lean();
  assert.equal(new Date(cfg.pausedUntil).getTime(), clock + 24 * 3600 * 1000);
});

test('F10: a same-host redirect may not change the port or drop https; a plain same-host https redirect still works', async () => {
  const key = 'a'.repeat(32);
  const loc = `https://${HOST}/${key}.txt`;
  keyRoutes = (o) => (o.path === `/${key}.txt` ? { status: 301, headers: { location: `http://${HOST}/${key}.txt` } } : { status: 200, body: key });
  let r = await I.checkKeyFile({ host: HOST, key, keyLocation: loc });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'INDEXNOW_FETCH_FAILED');
  assert.ok(!r.error.includes(key));
  assert.ok(!keyHits.some((h) => h.protocol === 'http:'), 'the http hop is never requested');

  keyHits.length = 0;
  keyRoutes = (o) => (o.path === `/${key}.txt` ? { status: 302, headers: { location: `https://${HOST}:6379/${key}.txt` } } : { status: 200, body: key });
  r = await I.checkKeyFile({ host: HOST, key, keyLocation: loc });
  assert.equal(r.ok, false);
  assert.ok(!keyHits.some((h) => h.port === 6379));

  keyRoutes = (o) => (o.path === `/${key}.txt` ? { status: 301, headers: { location: `/files/${key}.txt` } } : { status: 200, body: key });
  r = await I.checkKeyFile({ host: HOST, key, keyLocation: loc });
  assert.equal(r.ok, true);
});

// ─── F5: never both channels ───────────────────────────────────────────────

async function linkBing(site) {
  await BingConnection.create({ organizationId: site.organizationId, apiKey: encrypt('bing-key-1234567890'), connectedBy: oid() }).catch(async (err) => {
    // Schema may require other fields; insert directly as a fallback.
    if (err && err.name === 'ValidationError') {
      await BingConnection.collection.insertOne({ organizationId: site.organizationId, apiKey: encrypt('bing-key-1234567890'), needsReconnect: false });
    } else throw err;
  });
  await BingSiteLink.create({ siteId: site._id, organizationId: site.organizationId, workspaceId: site.workspaceId, bingSiteUrl: `https://${HOST}/`, linkedBy: oid() }).catch(async (err) => {
    if (err && err.name === 'ValidationError') {
      await BingSiteLink.collection.insertOne({ siteId: site._id, organizationId: site.organizationId, workspaceId: site.workspaceId, bingSiteUrl: `https://${HOST}/` });
    } else throw err;
  });
}

test('F5: channel bing is refused once IndexNow is verified', async () => {
  const { site } = await seed();
  await linkBing(site);
  await assert.rejects(indexNow.submitManual(site, [`https://${HOST}/x`], { channel: 'bing' }), (e) => e.code === 'INDEXNOW_BING_NOT_NEEDED' && e.status === 409);
  assert.equal(bingCalls.length, 0);
});

test('F5: a URL sent through Bing is not sent through IndexNow within 24 h, and the reverse', async () => {
  const { site, config, key } = await seed({ config: { verified: false } });
  await linkBing(site);
  const viaBing = await indexNow.submitManual(site, [`https://${HOST}/y`]);
  assert.equal(viaBing.channel, 'bing');
  assert.equal(bingCalls.length, 1);

  // Verified 6 minutes later: 'auto' now means IndexNow, and /y is refused.
  clock += 6 * 60 * 1000;
  await IndexNowConfig.updateOne({ _id: config._id }, { $set: { verifiedAt: new Date(clock) } });
  await assert.rejects(indexNow.submitManual(site, [`https://${HOST}/y`]), (e) => e.code === 'INDEXNOW_BAD_URLS'
    && /Already sent to Bing/.test(e.extra.rejected[0].reason));
  const mixed = await indexNow.submitManual(site, [`https://${HOST}/y`, `https://${HOST}/z`]);
  assert.equal(mixed.accepted, 1);
  assert.deepEqual(posts[0].body.urlList, [`https://${HOST}/z`]);
  assert.equal(posts[0].body.key, key);
  // Automatic triggers also skip it.
  assert.deepEqual(await indexNow.onContentPublished({ workspaceId: site.workspaceId, url: `https://${HOST}/y` }), { skipped: 'recent' });

  // Reverse: IndexNow took /z; the key is un-verified later; Bing refuses /z.
  clock += 6 * 60 * 1000;
  await IndexNowConfig.updateOne({ _id: config._id }, { $set: { verifiedAt: null } });
  await assert.rejects(indexNow.submitManual(site, [`https://${HOST}/z`]), (e) => e.code === 'INDEXNOW_BAD_URLS'
    && /Already sent with IndexNow/.test(e.extra.rejected[0].reason));
  assert.equal(bingCalls.length, 1);

  // After 24 h it may go through again.
  clock += 25 * 3600 * 1000;
  const later = await indexNow.submitManual(site, [`https://${HOST}/z`]);
  assert.equal(later.channel, 'bing');
  assert.equal(bingCalls.length, 2);
});

// ─── F3: crawl reach ───────────────────────────────────────────────────────

test('F3: notifyIndexNow sends "new" rows only when both crawls reached the same pages, else only lastmod after the previous crawl', async () => {
  const calls = [];
  const original = indexNow.onSitemapChanges;
  const IndexNowConfigModel = require('../src/models/IndexNowConfig');
  const originalExists = IndexNowConfigModel.exists;
  let optedIn = true;
  const lookups = [];
  IndexNowConfigModel.exists = (filter) => { lookups.push(filter); return Promise.resolve(optedIn ? { _id: oid() } : null); };
  indexNow.onSitemapChanges = async (args) => { calls.push(args); return []; };
  const settle = () => new Promise((r) => setImmediate(r));
  try {
    const keyOf = (u) => u;
    const pages = [
      { url: 'https://c.test/old', fetchStatus: 'ok', diffStatus: 'new', lastmod: '2025-01-01' },
      { url: 'https://c.test/fresh', fetchStatus: 'ok', diffStatus: 'new', lastmod: '2026-12-09T12:00:00Z' },
      { url: 'https://c.test/nolastmod', fetchStatus: 'ok', diffStatus: 'new', lastmod: null },
    ];
    const sm = { workspaceId: oid(), _id: oid() };
    crawler._internals.notifyIndexNow(sm, pages, [], keyOf, { newIsNew: true, prevCrawledAt: new Date('2026-12-08T00:00:00Z') });
    crawler._internals.notifyIndexNow(sm, pages, [], keyOf, { newIsNew: false, prevCrawledAt: new Date('2026-12-08T00:00:00Z') });
    crawler._internals.notifyIndexNow(sm, pages, [], keyOf, { newIsNew: false, prevCrawledAt: null });
    await settle();
    assert.equal(lookups.length, 2, 'the third call has nothing to send, so it does not even look');
    assert.deepEqual(lookups[0], { workspaceId: sm.workspaceId, 'autoSubmit.sitemap': true });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].newUrls, ['https://c.test/old', 'https://c.test/fresh', 'https://c.test/nolastmod']);
    assert.deepEqual(calls[1].newUrls, ['https://c.test/fresh']);

    // No site of the workspace turned sitemap auto-submit on: the IndexNow
    // service is never called.
    optedIn = false;
    crawler._internals.notifyIndexNow(sm, pages, [], keyOf, { newIsNew: true, prevCrawledAt: null });
    await settle();
    assert.equal(lookups.length, 3);
    assert.equal(calls.length, 2, 'nothing handed over without an opted-in site');
  } finally {
    indexNow.onSitemapChanges = original;
    IndexNowConfigModel.exists = originalExists;
  }
});

test('F3: raising the page cap after a capped crawl sends no old, unchanged page; a later like-for-like crawl sends a real new page', async () => {
  const sitemapXml = (entries) => `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${
    entries.map(([loc, lastmod]) => `<url><loc>${loc}</loc><lastmod>${lastmod}</lastmod></url>`).join('')}</urlset>`;
  const resp = (status, type, body) => ({ ok: status < 400, status, headers: { get: (h) => (String(h).toLowerCase() === 'content-type' ? type : null) }, text: async () => body });
  let entries = Array.from({ length: 8 }, (_, i) => [`https://crawl.test/old${i}`, '2025-01-01']);
  crawler.__resetTestDeps();
  crawler.__resetCaches();
  crawler.__setTestDeps({
    resolver: PUBLIC,
    delayMs: 0,
    autoDrain: false,
    notify: async () => {},
    fetchImpl: async (url) => {
      if (url.endsWith('/robots.txt')) return resp(200, 'text/plain', 'User-agent: *\nAllow: /\nSitemap: https://crawl.test/sitemap.xml');
      if (url.startsWith('https://crawl.test/sitemap.xml')) return resp(200, 'application/xml', sitemapXml(entries));
      return resp(200, 'text/html', '<html><head><title>Page</title></head><body><p>Hello</p></body></html>');
    },
  });
  // The crawler stamps crawledAt with real time; the service clock follows it here.
  indexNow.__setTestDeps({ now: () => Date.now() });
  try {
    const organizationId = oid();
    const workspaceId = oid();
    const site = await Site.create({ organizationId, workspaceId, url: 'https://crawl.test/', gscPropertyId: 'https://crawl.test/' });
    await seedConfig(site, { host: 'crawl.test', verifiedAt: new Date(Date.now() - 60000) });
    const sm = await Sitemap.create({ organizationId, workspaceId, url: 'https://crawl.test' });

    await crawler.crawlSite(sm._id, { maxPages: 3 });
    let fresh = await Sitemap.findById(sm._id).lean();
    assert.equal(fresh.crawlStats.truncated, true, 'the first crawl is cut by its cap');
    await crawler.crawlSite(sm._id, { maxPages: 50 });
    fresh = await Sitemap.findById(sm._id).lean();
    assert.equal(fresh.crawlStatus, 'completed', fresh.crawlError);
    assert.ok(fresh.crawlStats.newUrls >= 5, 'the crawler itself reports the pages as new');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(posts.length, 0, `old pages were sent: ${JSON.stringify(posts.map((p) => p.body.urlList))}`);

    // Same cap, whole site seen both times: a page added since is new content.
    entries = [...entries, ['https://crawl.test/brand-new', '2025-01-01']];
    await crawler.crawlSite(sm._id, { maxPages: 50 });
    const end = Date.now() + 3000;
    while (!posts.length && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    assert.equal(posts.length, 1);
    assert.deepEqual(urlsOf(0), ['https://crawl.test/brand-new']);
  } finally {
    crawler.__resetTestDeps();
    crawler.__resetCaches();
  }
});
