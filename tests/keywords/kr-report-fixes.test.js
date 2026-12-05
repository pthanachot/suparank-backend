/**
 * Keyword Research bug report (Nov 24 2026) — the DB-backed half of the
 * regression pins (in-memory Mongo, vendors mocked at global fetch). The pure
 * half, which CI runs, is kr-report-unit.test.js.
 *
 *   KR-07/50/36  the cache schema stores null / periods, not re-defaults
 *   KR-09        a no-data search is free and leaves no history
 *   KR-17        whitespace-normalised keys on search, /cached and /detail
 *   KR-41        tier-info: a non-ObjectId orgId → 400 (CastError path)
 *   KR-52        a depth-2 result is billed at the existing 50-credit cap
 *   (missed)     /detail answers cache hits before the quota gate;
 *                cacheOnly never spends
 *
 * Run: node --test tests/keywords/kr-report-fixes.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATAFORSEO_LOGIN = 'test-login';
process.env.DATAFORSEO_PASSWORD = 'test-password';
process.env.SERPER_API_KEY = 'test-serper-key';

const db = require('../aiTracker/helpers/db');
const vendorMock = require('../aiTracker/helpers/vendorMock');
const ledger = require('../aiTracker/helpers/ledger');
const fx = require('./helpers/fixtures');
const { seedWorld, seedTierConfigs, buildReq, makeRes } = require('./helpers/world');
const { seedHttpTenant, seedGrid, startServer, request } = require('./helpers/httpWorld');

const keywordController = require('../../src/controllers/keywordController');
const tierController = require('../../src/controllers/tierController');
const KeywordSearch = require('../../src/models/KeywordSearch');
const KeywordDetail = require('../../src/models/KeywordDetail');
const KeywordResearchHistory = require('../../src/models/KeywordResearchHistory');
const UsageTracker = require('../../src/models/UsageTracker');
const TierConfig = require('../../src/models/TierConfig');
const Workspace = require('../../src/models/Workspace');
const tierService = require('../../src/services/tierService');

/** A related_keywords reply built from raw keyword_data objects. */
function dfsReply(items, seed = null) {
  return vendorMock.jsonReply({
    status_code: 20000,
    tasks: [{
      status_code: 20000,
      result: [{ ...(seed ? { seed_keyword_data: seed } : {}), items: items.map((kd) => ({ keyword_data: kd })) }],
    }],
  });
}

function lastDfsBody() {
  const call = [...vendorMock.calls].reverse().find((c) => c.vendor === 'dataforseo');
  return call ? JSON.parse(call.body)[0] : null;
}

/** History is written fire-and-forget; let it land before asserting on it. */
const settleWrites = () => new Promise((r) => setTimeout(r, 50));

before(async () => {
  await db.connect();
  await db.clear();
  await seedTierConfigs();
  vendorMock.install();
}, { timeout: 300_000 });

after(async () => {
  vendorMock.uninstall();
  await db.disconnect();
});

beforeEach(async () => {
  vendorMock.script({});
  await KeywordSearch.deleteMany({});
  await KeywordDetail.deleteMany({});
  await KeywordResearchHistory.deleteMany({});
  await UsageTracker.deleteMany({});
});

describe('KR-07 / KR-50 / KR-36 — the cache schema keeps unknown values unknown', () => {
  it('stores null rather than re-defaulting to 0 / informational, and keeps periods', async () => {
    const doc = await KeywordSearch.create({
      seedKeyword: 'schema null',
      country: 'JP',
      relatedKeywords: [{ keyword: 'a', keywordDifficulty: null, searchIntent: null, monthlyPeriods: ['2026-01'] }],
    });
    const back = await KeywordSearch.findById(doc._id).lean();
    assert.equal(back.relatedKeywords[0].keywordDifficulty, null);
    assert.equal(back.relatedKeywords[0].searchIntent, null);
    assert.deepEqual(back.relatedKeywords[0].monthlyPeriods, ['2026-01']);
  });

  it('a mapped no-difficulty row survives the cache round trip as null', async () => {
    const world = await seedWorld();
    vendorMock.script({ dataforseo: [dfsReply([{ keyword: 'head term', keyword_info: { search_volume: 2240000 } }], fx.dfsKeyword('مطاعم').keyword_data)] });
    const first = makeRes();
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'مطاعم', country: 'Saudi Arabia' } }), first);
    assert.equal(first.body.relatedKeywords[0].keywordDifficulty, null);
    const second = makeRes(); // cache hit
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'مطاعم', country: 'Saudi Arabia' } }), second);
    assert.equal(second.body.relatedKeywords[0].keywordDifficulty, null);
    assert.equal(vendorMock.calls.filter((c) => c.vendor === 'dataforseo').length, 1);
  });
});

describe('KR-52 — a depth-2 result keeps the approved billing', () => {
  it('72 delivered rows are billed at the existing 50-credit cap', async () => {
    const world = await seedWorld({ credits: 500 });
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(fx.dfsOk(72, 'deep seed'))] });
    const before = await ledger.snapshot(world.orgId);
    const res = makeRes();
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'deep seed' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.relatedKeywords.length, 72);
    await ledger.assertConservation(before, world.orgId, { settled: 50, label: 'depth-2 search' });
  });
});

describe('KR-17 — keywords are whitespace-normalised on every path', () => {
  it('search: vendor, cache key and history all use the normalised form', async () => {
    const world = await seedWorld();
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(fx.dfsOk(2, 'seo tools'))] });
    const res = makeRes();
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: '  SEO     tools ' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(lastDfsBody().keyword, 'seo tools');
    assert.ok(await KeywordSearch.findOne({ seedKeyword: 'seo tools' }), 'cache keyed normalised');
    await settleWrites();
    const hist = await KeywordResearchHistory.find({ workspaceId: world.ws._id }).lean();
    assert.deepEqual(hist.map((h) => h.seedKeyword), ['seo tools']);
  });

  it('/cached replays "seo   tools" from the "seo tools" history entry', async () => {
    const world = await seedWorld();
    await KeywordSearch.create({ seedKeyword: 'seo tools', country: 'US', relatedKeywords: [{ keyword: 'x' }], totalCount: 1 });
    await KeywordResearchHistory.create({ workspaceId: world.ws._id, seedKeyword: 'seo tools', country: 'US' });
    const res = makeRes();
    await keywordController.getCachedResults(await buildReq(world, { query: { kw: 'seo   tools', country: 'US' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.totalCount, 1);
  });

  it('/detail looks up the normalised keyword', async () => {
    const world = await seedWorld();
    await KeywordDetail.create({ keyword: 'seo tools', country: 'US', serpResults: [{ position: 1, title: 't' }] });
    const res = makeRes();
    await keywordController.getKeywordDetail(await buildReq(world, { query: { kw: 'SEO   tools', country: 'United States' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.fromCache, true);
  });
});

describe('KR-09 — a search that delivers no data is free and leaves no history', () => {
  it('fresh no-data, then the negative-cache replay: both free, no history, vendor called once', async () => {
    const world = await seedWorld();
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(fx.dfsEmpty)] });
    const before = await ledger.snapshot(world.orgId);
    for (let i = 0; i < 2; i++) {
      const res = makeRes();
      await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'c++ tutorial' } }), res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.body, { seedMetrics: null, relatedKeywords: [], totalCount: 0, seedSerp: null });
    }
    await settleWrites();
    assert.equal(vendorMock.calls.filter((c) => c.vendor === 'dataforseo').length, 1, 'second run served from the 1h negative cache');
    assert.equal(((await UsageTracker.findOne({ organizationId: world.orgId }).lean())?.keywordSearches ?? 0), 0, 'no lookup spent');
    assert.equal(await KeywordResearchHistory.countDocuments({ workspaceId: world.ws._id }), 0, 'nothing in history');
    await ledger.assertConservation(before, world.orgId, { settled: 0, label: 'no-data search' });
  });

  it('a seed-only result is still data: counted and in history', async () => {
    const world = await seedWorld();
    vendorMock.script({ dataforseo: [dfsReply([], fx.dfsKeyword('lonely seed').keyword_data)] });
    const res = makeRes();
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'lonely seed' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.seedMetrics.keyword, 'lonely seed');
    await settleWrites();
    assert.equal(await UsageTracker.countDocuments({ organizationId: world.orgId }), 1, 'quota counted');
    assert.equal(await KeywordResearchHistory.countDocuments({ workspaceId: world.ws._id }), 1, 'history written');
  });
});

/** This workspace ran `seed` in `country` and the cache holds `rows` for it. */
async function ownSearch(world, seed, country, rows) {
  await KeywordResearchHistory.create({ workspaceId: world.ws._id, seedKeyword: seed, country });
  await KeywordSearch.create({ seedKeyword: seed, country, relatedKeywords: rows.map((keyword) => ({ keyword })), totalCount: rows.length });
}

describe('/detail: cache-first for the workspace\'s own keywords; cacheOnly never spends and never leaks', () => {
  it('owned + cached → answered from cache, next() never called', async () => {
    const world = await seedWorld();
    await ownSearch(world, 'running shoes', 'US', ['cached kw']);
    await KeywordDetail.create({ keyword: 'cached kw', country: 'US', serpResults: [{ position: 1, title: 't' }] });
    const res = makeRes();
    let nextCalled = false;
    await keywordController.serveCachedDetail(await buildReq(world, { query: { kw: 'cached kw', from: 'Running  Shoes' } }), res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.body.fromCache, true);
  });

  it('owned miss → a parsed, cache-checked query for the next handler', async () => {
    const world = await seedWorld();
    await ownSearch(world, 'running shoes', 'TW', ['fresh kw']);
    const req = await buildReq(world, { query: { kw: ' Fresh   KW ', country: 'Taiwan', from: 'running shoes' } });
    let nextCalled = false;
    await keywordController.serveCachedDetail(req, makeRes(), () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(req.keywordDetailQuery.keyword, 'fresh kw');
    assert.equal(req.keywordDetailQuery.countryCode, 'TW');
    assert.equal(req.keywordDetailQuery.cacheChecked, true);
  });

  it('not owned → falls through to the quota gate unchanged (controller re-checks the cache)', async () => {
    const world = await seedWorld();
    await KeywordDetail.create({ keyword: 'someone elses kw', country: 'US', serpResults: [{ position: 1, title: 't' }] });
    const req = await buildReq(world, { query: { kw: 'someone elses kw' } });
    const res = makeRes();
    let nextCalled = false;
    await keywordController.serveCachedDetail(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true, 'no bypass of the quota gate for keywords the workspace never searched');
    assert.equal(res.body, null);
    assert.equal(req.keywordDetailQuery.cacheChecked, false);
  });

  it('the seed itself counts as owned', async () => {
    const world = await seedWorld();
    await ownSearch(world, 'seo tools', 'US', []);
    await KeywordDetail.create({ keyword: 'seo tools', country: 'US', serpResults: [] });
    const res = makeRes();
    await keywordController.serveCachedDetail(await buildReq(world, { query: { kw: 'seo tools', from: 'seo tools' } }), res, () => assert.fail('next called'));
    assert.equal(res.body.fromCache, true);
  });

  it('a locked (downgraded) history entry does not grant ownership', async () => {
    const world = await seedWorld();
    await KeywordResearchHistory.create({ workspaceId: world.ws._id, seedKeyword: 'locked seed', country: 'US', locked: true });
    await KeywordSearch.create({ seedKeyword: 'locked seed', country: 'US', relatedKeywords: [{ keyword: 'row' }] });
    await KeywordDetail.create({ keyword: 'row', country: 'US', serpResults: [] });
    let nextCalled = false;
    await keywordController.serveCachedDetail(await buildReq(world, { query: { kw: 'row', from: 'locked seed' } }), makeRes(), () => { nextCalled = true; });
    assert.equal(nextCalled, true);
  });

  it('cacheOnly, owned miss → 404 DETAIL_NOT_CACHED, no next(), no vendor', async () => {
    const world = await seedWorld();
    await ownSearch(world, 'running shoes', 'US', ['never loaded']);
    const res = makeRes();
    let nextCalled = false;
    await keywordController.serveCachedDetail(await buildReq(world, { query: { kw: 'never loaded', from: 'running shoes', cacheOnly: '1' } }), res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.code, 'DETAIL_NOT_CACHED');
    assert.equal(vendorMock.calls.length, 0);
  });

  it('review fix: cacheOnly cannot probe whether ANOTHER tenant loaded a keyword', async () => {
    const world = await seedWorld();
    // Cached globally by someone else; this workspace never searched it.
    await KeywordDetail.create({ keyword: 'competitor brand', country: 'US', serpResults: [{ position: 1, title: 't' }] });
    const cachedProbe = makeRes();
    await keywordController.serveCachedDetail(await buildReq(world, { query: { kw: 'competitor brand', cacheOnly: '1' } }), cachedProbe, () => assert.fail('next called'));
    const missProbe = makeRes();
    await keywordController.serveCachedDetail(await buildReq(world, { query: { kw: 'nobody looked', cacheOnly: '1' } }), missProbe, () => assert.fail('next called'));
    assert.deepEqual([cachedProbe.statusCode, cachedProbe.body], [missProbe.statusCode, missProbe.body], 'cached and uncached must be indistinguishable');
    assert.equal(cachedProbe.statusCode, 404);
  });

  it('invalid kw → 400 before anything else', async () => {
    const world = await seedWorld();
    const res = makeRes();
    await keywordController.serveCachedDetail(await buildReq(world, { query: { kw: '   ' } }), res, () => assert.fail('next called'));
    assert.equal(res.statusCode, 400);
  });

  it('a fresh detail reports fromCache:false, hits the vendor once and counts one lookup', async () => {
    const world = await seedWorld();
    await ownSearch(world, 'running shoes', 'US', ['fresh detail']);
    vendorMock.script({ serper: [vendorMock.jsonReply(fx.serperOk)] });
    const req = await buildReq(world, { query: { kw: 'fresh detail', country: 'United States', from: 'running shoes' } });
    let next = false;
    await keywordController.serveCachedDetail(req, makeRes(), () => { next = true; });
    assert.equal(next, true);
    const res = makeRes();
    await keywordController.getKeywordDetail(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.fromCache, false);
    assert.equal(vendorMock.calls.filter((c) => c.vendor === 'serper').length, 1);
    assert.equal(await UsageTracker.countDocuments({ organizationId: world.orgId }), 1);
  });
});

describe('over real HTTP: at the lookup limit, cached details still open (missed bug)', () => {
  let server;
  let tenant;

  before(async () => {
    await seedGrid();
    server = await startServer();
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    await seedTierConfigs(); // restore the shared tier rows
  });

  beforeEach(async () => {
    // world.js and httpWorld.js number workspaces from the same base; clear
    // so this file can use both helpers without a unique-index collision.
    await Workspace.deleteMany({});
    // Free tier with a 0-lookup allowance: every quota-gated call is "at limit".
    await TierConfig.updateOne({ tier: 'free' }, { $set: { maxKeywordLookupsPerMonth: 0 } });
    tierService.clearTierCache();
    tenant = await seedHttpTenant(`KRLIMIT${Date.now() % 100000}`);
  });

  const detailPath = (ws, kw, extra = '') => `/api/workspace/${ws.workspaceNumber}/keywords/detail?kw=${encodeURIComponent(kw)}&country=United%20States${extra}`;
  const own = async (seed, rows) => {
    await KeywordResearchHistory.create({ workspaceId: tenant.ws._id, seedKeyword: seed, country: 'US' });
    await KeywordSearch.create({ seedKeyword: seed, country: 'US', relatedKeywords: rows.map((keyword) => ({ keyword })) });
  };

  it('a cached detail from the workspace\'s own search → 200 from cache, no vendor call', async () => {
    await own('running shoes', ['seen before']);
    await KeywordDetail.create({ keyword: 'seen before', country: 'US', serpResults: [{ position: 1, title: 't' }] });
    const res = await request(server, 'GET', detailPath(tenant.ws, 'seen before', '&from=running%20shoes'), { token: tenant.token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.fromCache, true);
    assert.equal(vendorMock.calls.length, 0);
  });

  it('a cached detail of someone ELSE\'s search is still refused at the limit (no free reads)', async () => {
    await KeywordDetail.create({ keyword: 'their keyword', country: 'US', serpResults: [{ position: 1, title: 't' }] });
    const res = await request(server, 'GET', detailPath(tenant.ws, 'their keyword', '&from=anything'), { token: tenant.token });
    assert.equal(res.status, 429);
  });

  it('uncached detail → 429 QUOTA_EXCEEDED, still no vendor call', async () => {
    await own('running shoes', ['never seen']);
    const res = await request(server, 'GET', detailPath(tenant.ws, 'never seen', '&from=running%20shoes'), { token: tenant.token });
    assert.equal(res.status, 429);
    assert.equal(res.body.code, 'QUOTA_EXCEEDED');
    assert.ok(res.body.quota, 'quota details still sent (the UI links to plans, KR-33)');
    assert.equal(vendorMock.calls.length, 0);
  });

  it('uncached detail with cacheOnly=1 → 404 DETAIL_NOT_CACHED (never reaches the quota gate)', async () => {
    await own('running shoes', ['never seen']);
    const res = await request(server, 'GET', detailPath(tenant.ws, 'never seen', '&from=running%20shoes&cacheOnly=1'), { token: tenant.token });
    assert.equal(res.status, 404);
    assert.equal(res.body.code, 'DETAIL_NOT_CACHED');
  });
});

describe('KR-41 — tier-info: a non-ObjectId orgId → 400 via the CastError path', () => {
  it('against the real model', async () => {
    const r = makeRes();
    await tierController.getTierInfo({ user: { userId: 'u1' }, query: { orgId: 'not-an-object-id' } }, r);
    assert.equal(r.statusCode, 400);
    assert.equal(r.body.error, 'Invalid orgId');
  });
});
