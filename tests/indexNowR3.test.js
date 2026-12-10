/**
 * IndexNow round 3 (backend):
 *   1. The Bing fallback works for orgs connected with Microsoft OAuth, not
 *      only with an API key; a refused sign-in is BING_REVOKED (reconnect).
 *   3. Manual submits (IndexNow and Bing) claim URLs atomically like the
 *      automatic triggers: two submits at once never send a URL twice; the
 *      second reports those URLs as just sent, not an error.
 *   4. Queued URLs survive a restart (resumePendingFlushes), and a flush that
 *      meets the daily cap keeps them for the next UTC day with a log row.
 *   6. The 429 reason says the real resume time when Retry-After is longer.
 * Real service and models on in-memory MongoDB; IndexNow and Bing are faked
 * through indexNowService.__setTestDeps. No network.
 *
 *   node --test tests/indexNowR3.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');

process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
delete process.env.INDEXNOW_TEST_HOST_MAP;
delete process.env.INDEXNOW_TEST_ALLOW_LOOPBACK;

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Site = require('../src/models/Site');
const IndexNowConfig = require('../src/models/IndexNowConfig');
const IndexNowSubmission = require('../src/models/IndexNowSubmission');
const IndexNowClaim = require('../src/models/IndexNowClaim');
const BingConnection = require('../src/models/BingConnection');
const BingSiteLink = require('../src/models/BingSiteLink');
const { encrypt } = require('../src/models/GscConnection');
const realBing = require('../src/services/bingService');
const indexNow = require('../src/services/indexNowService');

const { _internals: I } = indexNow;
const oid = () => new mongoose.Types.ObjectId();
const HOST = 'www.alpha.test';

const bingCalls = { submit: [] };
let submitError = null;
const fakeBing = {
  // The real auth rules, so the OAuth path is judged as in production.
  isConnected: realBing.isConnected,
  authTypeOf: realBing.authTypeOf,
  submitUrlBatch: async (orgId, siteUrl, urls) => {
    if (submitError) throw submitError;
    await new Promise((r) => setTimeout(r, 20));
    bingCalls.submit.push(urls);
    return {};
  },
  getUrlSubmissionQuota: async () => ({ dailyQuota: 100, monthlyQuota: 1000 }),
};

const posts = [];
function okFetch(delayMs = 20) {
  return async (url, init) => {
    posts.push(JSON.parse(init.body));
    await new Promise((r) => setTimeout(r, delayMs));
    return { status: 200, headers: { get: () => null }, body: null };
  };
}

before(async () => {
  await connect();
  await Promise.all([IndexNowSubmission.init(), IndexNowConfig.init(), IndexNowClaim.init()]);
}, { timeout: 120000 });
after(async () => { indexNow.__resetTestDeps(); await disconnect(); });
beforeEach(async () => {
  await clear();
  await IndexNowClaim.init();
  bingCalls.submit.length = 0;
  posts.length = 0;
  submitError = null;
  indexNow.__resetTestDeps();
  indexNow.__setTestDeps({ bingService: fakeBing, fetchImpl: async () => { throw new Error('no network in tests'); } });
});

async function seedSite({ verified = false, autoSubmit = { published: false, sitemap: false }, extra = {} } = {}) {
  const site = await Site.create({ organizationId: oid(), workspaceId: oid(), url: `https://${HOST}/`, gscPropertyId: `https://${HOST}/` });
  const key = crypto.randomBytes(16).toString('hex');
  const config = await IndexNowConfig.create({
    siteId: site._id, organizationId: site.organizationId, workspaceId: site.workspaceId,
    host: HOST, key: encrypt(key), keyLocation: `https://${HOST}/${key}.txt`,
    verifiedAt: verified ? new Date() : null, autoSubmit, ...extra,
  });
  return { site, config };
}

async function linkBing(site, conn) {
  await BingConnection.collection.insertOne({ organizationId: site.organizationId, ...conn });
  await BingSiteLink.collection.insertOne({ siteId: site._id, organizationId: site.organizationId, workspaceId: site.workspaceId, bingSiteUrl: `https://${HOST}/` });
}

const OAUTH = () => ({ authType: 'oauth', apiKey: null, refreshToken: encrypt('rt-1234567890'), needsReconnect: false });

// ─── 1. Bing fallback with Microsoft OAuth ──────────────────────────────────

test('R3-1: an org connected with Microsoft OAuth gets the Bing fallback (status and submit)', async () => {
  const { site } = await seedSite();
  await linkBing(site, OAUTH());
  const info = await I.bingFallbackInfo(site);
  assert.equal(info.available, true, 'OAuth connection counts as connected');

  const body = await indexNow.submitManual(site, [`https://${HOST}/a`], { channel: 'auto' });
  assert.equal(body.channel, 'bing');
  assert.equal(body.accepted, 1);
  assert.deepEqual(bingCalls.submit, [[`https://${HOST}/a`]]);
});

test('R3-1: a refused Microsoft sign-in is BING_REVOKED (reconnect), a refused key BING_INVALID_KEY', async () => {
  const { site } = await seedSite();
  await linkBing(site, { ...OAUTH(), needsReconnect: true });
  const info = await I.bingFallbackInfo(site);
  assert.equal(info.available, false);
  assert.equal(info.reconnect, 'BING_REVOKED');
  await assert.rejects(
    indexNow.submitManual(site, [`https://${HOST}/a`], { channel: 'bing' }),
    (err) => err.code === 'BING_REVOKED' && indexNow.ERROR_STATUS[err.code] === 409
  );

  await BingConnection.collection.updateOne({ organizationId: site.organizationId }, { $set: { authType: 'apikey', apiKey: encrypt('k-1234567890'), refreshToken: null } });
  await assert.rejects(
    indexNow.submitManual(site, [`https://${HOST}/a`], { channel: 'bing' }),
    (err) => err.code === 'BING_INVALID_KEY'
  );
  // Nothing connected at all stays BING_NOT_CONNECTED.
  await BingConnection.collection.deleteMany({});
  await assert.rejects(indexNow.submitManual(site, [`https://${HOST}/a`], { channel: 'bing' }), (err) => err.code === 'BING_NOT_CONNECTED');
  assert.equal(bingCalls.submit.length, 0);
});

test('R3-1: API key connections keep working', async () => {
  const { site } = await seedSite();
  await linkBing(site, { apiKey: encrypt('bing-key-1234567890'), needsReconnect: false });
  assert.equal((await I.bingFallbackInfo(site)).available, true);
  assert.equal(await I.bingConnected(site.organizationId), true);
});

// ─── 3. Manual submits claim URLs ───────────────────────────────────────────

test('R3-3: two manual IndexNow submits at once send each URL once; the second reports them as just sent', async () => {
  const { site } = await seedSite({ verified: true });
  indexNow.__setTestDeps({ fetchImpl: okFetch(30) });
  const urls = [`https://${HOST}/a`, `https://${HOST}/b`];
  const [one, two] = await Promise.all([
    indexNow.submitManual(site, urls, { channel: 'indexnow' }),
    indexNow.submitManual(site, urls, { channel: 'indexnow' }),
  ]);
  const sentUrls = posts.flatMap((p) => p.urlList);
  assert.equal(sentUrls.length, 2, 'each URL went to IndexNow once');
  assert.equal(new Set(sentUrls).size, 2);
  assert.equal(one.accepted + two.accepted, 2);
  const loser = one.accepted === 0 ? one : two;
  assert.equal(loser.rejectedCount, 2);
  for (const r of loser.rejected) assert.equal(r.reason, I.JUST_SENT_REASON);
  assert.doesNotMatch(I.JUST_SENT_REASON, /[\u2013\u2014]/);
});

test('R3-3: a failed manual send gives its claims back, so the URL can be sent again', async () => {
  const { site } = await seedSite({ verified: true });
  indexNow.__setTestDeps({ fetchImpl: async () => ({ status: 500, headers: { get: () => null }, body: null }) });
  await assert.rejects(indexNow.submitManual(site, [`https://${HOST}/a`], { channel: 'indexnow' }), (err) => err.code === 'INDEXNOW_UPSTREAM');
  assert.equal(await IndexNowClaim.countDocuments({}), 0, 'claim released');
  indexNow.__setTestDeps({ fetchImpl: okFetch(0) });
  const body = await indexNow.submitManual(site, [`https://${HOST}/a`], { channel: 'indexnow' });
  assert.equal(body.accepted, 1);
});

test('R3-3: a manual submit after the 5-minute rule may resend a URL it claimed before', async () => {
  const { site, config } = await seedSite({ verified: true });
  // An old claim (6 minutes ago) from an earlier manual submit.
  await IndexNowClaim.create({ workspaceId: config.workspaceId, host: HOST, urlHash: I.hashUrl(`https://${HOST}/a`), siteId: site._id, token: 'old', createdAt: new Date(Date.now() - 6 * 60 * 1000) });
  indexNow.__setTestDeps({ fetchImpl: okFetch(0) });
  const body = await indexNow.submitManual(site, [`https://${HOST}/a`], { channel: 'indexnow' });
  assert.equal(body.accepted, 1);
});

test('R3-3: two manual Bing submits at once send each URL once', async () => {
  const { site } = await seedSite();
  await linkBing(site, OAUTH());
  const urls = [`https://${HOST}/a`, `https://${HOST}/b`];
  const [one, two] = await Promise.all([
    indexNow.submitManual(site, urls, { channel: 'bing' }),
    indexNow.submitManual(site, urls, { channel: 'bing' }),
  ]);
  const sent = bingCalls.submit.flat();
  assert.equal(sent.length, 2);
  assert.equal(new Set(sent).size, 2);
  assert.equal(one.accepted + two.accepted, 2);
  const loser = one.accepted === 0 ? one : two;
  for (const r of loser.rejected) assert.equal(r.reason, I.JUST_SENT_REASON);
});

// ─── 4. Queue survives a restart; daily cap keeps URLs ──────────────────────

test('R3-4: resumePendingFlushes sets a timer for every config with queued URLs', async () => {
  const pausedUntil = new Date(Date.now() + 5 * 60 * 1000);
  const { config: a } = await seedSite({ verified: true, extra: { pending: [{ url: `https://${HOST}/q`, trigger: 'published' }], pausedUntil } });
  const { config: b } = await seedSite({ verified: true });
  const n = await indexNow.resumePendingFlushes();
  assert.equal(n, 1);
  const timer = I.flushTimers.get(String(a._id));
  assert.ok(timer, 'timer set for the queued config');
  assert.ok(timer.due >= pausedUntil.getTime(), 'not before the pause ends');
  assert.equal(I.flushTimers.has(String(b._id)), false);
});

test('R3-4: a flush at the daily cap keeps the queue for the next UTC day', async () => {
  const day = I.utcDay(Date.now());
  const { config } = await seedSite({
    verified: true, autoSubmit: { published: true, sitemap: false },
    extra: { pending: [{ url: `https://${HOST}/q`, trigger: 'published' }], daily: { day, count: indexNow.DAILY_URL_LIMIT } },
  });
  indexNow.__setTestDeps({ fetchImpl: okFetch(0) });
  const out = await I.flushPending(config._id);
  assert.equal(out.flushed, 0);
  assert.equal(posts.length, 0);
  const after1 = await IndexNowConfig.findById(config._id).lean();
  assert.equal(after1.pending.length, 1, 'still queued');
  const timer = I.flushTimers.get(String(config._id));
  assert.ok(timer && timer.due > Date.now(), 'retried later');
});

test('R3-4: a flush that meets the cap part way sends what fits and holds the rest with a log row', async () => {
  const day = I.utcDay(Date.now());
  const urls = [`https://${HOST}/1`, `https://${HOST}/2`, `https://${HOST}/3`];
  const { config } = await seedSite({
    verified: true, autoSubmit: { published: true, sitemap: false },
    extra: { pending: urls.map((url) => ({ url, trigger: 'published' })), daily: { day, count: indexNow.DAILY_URL_LIMIT - 1 } },
  });
  indexNow.__setTestDeps({ fetchImpl: okFetch(0) });
  await I.flushPending(config._id);
  assert.equal(posts.flatMap((p) => p.urlList).length, 1, 'one URL fit under the cap');
  const after1 = await IndexNowConfig.findById(config._id).lean();
  assert.equal(after1.pending.length, 2, 'the rest wait for tomorrow');
  const held = await IndexNowSubmission.findOne({ siteId: config.siteId, status: 'queued' }).lean();
  assert.ok(held, 'a log row says why');
  assert.equal(held.error, I.HELD_FOR_CAP_MESSAGE);
  assert.doesNotMatch(held.error, /[\u2013\u2014]/);
  assert.equal(held.urlCount, 2);
  assert.equal(await IndexNowClaim.countDocuments({}), 1, 'held URLs are not claimed');
});

// ─── 6. 429 message carries the real resume time ────────────────────────────

test('R3-6: a 429 with a long Retry-After says the real resume time', async () => {
  const threeHours = 3 * 60 * 60;
  indexNow.__setTestDeps({ fetchImpl: async () => ({ status: 429, headers: { get: (h) => (h === 'retry-after' ? String(threeHours) : null) }, body: null }) });
  const r = await I.postBatch({ host: HOST, key: 'k'.repeat(32), keyLocation: `https://${HOST}/k.txt`, urlList: [`https://${HOST}/a`] });
  assert.equal(r.httpStatus, 429);
  assert.equal(r.pauseMs, threeHours * 1000);
  assert.match(r.error, /3 hours/);
  assert.match(r.error, /\d\d:\d\d UTC/);
  assert.doesNotMatch(r.error, /at least 10 minutes/);
  // No Retry-After: the 10-minute floor, said as 10 minutes.
  indexNow.__setTestDeps({ fetchImpl: async () => ({ status: 429, headers: { get: () => null }, body: null }) });
  const r2 = await I.postBatch({ host: HOST, key: 'k'.repeat(32), keyLocation: `https://${HOST}/k.txt`, urlList: [`https://${HOST}/a`] });
  assert.match(r2.error, /10 minutes/);
  assert.doesNotMatch(r2.error, /[\u2013\u2014]/);
});
