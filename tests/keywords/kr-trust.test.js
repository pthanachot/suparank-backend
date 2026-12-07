/**
 * KR trust fix (fix/kr-trust) — regression pins for the backend half:
 * null-for-unknown metrics and the new row fields (A/B/C), the canonical
 * keyword (D), same-workspace dedupe (E), the exact lookup limit (F), the
 * /cached 404 codes (G), the seed SERP + navigational intent (I) and
 * multilingual question detection (J).
 *
 * Run: node --test tests/keywords/kr-trust.test.js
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

const KeywordSearch = require('../../src/models/KeywordSearch');
const KeywordDetail = require('../../src/models/KeywordDetail');
const KeywordResearchHistory = require('../../src/models/KeywordResearchHistory');
const UsageTracker = require('../../src/models/UsageTracker');
const UserUsageTracker = require('../../src/models/UserUsageTracker');
const keywordController = require('../../src/controllers/keywordController');
const keywordService = require('../../src/services/keywordService');
const tierService = require('../../src/services/tierService');

const {
  canonicalKeyword, isQuestionKeyword, isNavigationalSerp, normalizeStoredItem, mapDataForSEOKeyword,
  fetchRelatedKeywords,
} = keywordService;

const settleWrites = () => new Promise((r) => setTimeout(r, 50));
const dfsCalls = () => vendorMock.calls.filter((c) => c.vendor === 'dataforseo').length;
const serperCalls = () => vendorMock.calls.filter((c) => c.vendor === 'serper').length;
const orgCount = async (world) => (await UsageTracker.findOne({ organizationId: world.orgId }).lean())?.keywordSearches ?? 0;

function dfsReply(items, seedData = null) {
  return vendorMock.jsonReply({
    status_code: 20000,
    tasks: [{ status_code: 20000, result: [{ ...(seedData ? { seed_keyword_data: seedData } : {}), items }] }],
  });
}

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
  await UserUsageTracker.deleteMany({});
});

// ─── A: mapper ──────────────────────────────────────────────────────────────

describe('A — the mapper reports unknown as null and carries the new fields', () => {
  it('difficulty and CPC of 0 are null; volume 0 stays 0; missing volume is null; null months stay null', () => {
    const row = mapDataForSEOKeyword({
      keyword: 'zero row',
      keyword_info: {
        search_volume: 0,
        cpc: 0,
        monthly_searches: [
          { year: 2026, month: 2, search_volume: null },
          { year: 2026, month: 1, search_volume: 10 },
        ],
      },
      keyword_properties: { keyword_difficulty: 0 },
    });
    assert.equal(row.keywordDifficulty, null);
    assert.equal(row.cpc, null);
    assert.equal(row.searchVolume, 0, 'a real 0 is a real 0');
    assert.deepEqual(row.monthlySearches, [10, null]);

    const bare = mapDataForSEOKeyword({ keyword: 'bare', keyword_info: { cpc: Number.NaN }, keyword_properties: { keyword_difficulty: Infinity } });
    assert.equal(bare.searchVolume, null);
    assert.equal(bare.cpc, null);
    assert.equal(bare.keywordDifficulty, null);

    const real = mapDataForSEOKeyword({ keyword: 'real', keyword_info: { search_volume: 90, cpc: 1.25 }, keyword_properties: { keyword_difficulty: 37 } });
    assert.equal(real.searchVolume, 90);
    assert.equal(real.cpc, 1.25);
    assert.equal(real.keywordDifficulty, 37);
  });

  it('secondaryIntents, coreKeyword and avgBacklinks are mapped', () => {
    const row = mapDataForSEOKeyword({
      keyword: 'crm software',
      keyword_properties: { keyword_difficulty: 61, core_keyword: 'crm software' },
      search_intent_info: { main_intent: 'Commercial', foreign_intent: ['commercial', 'Transactional', 'bogus', 'transactional', 'navigational'] },
      avg_backlinks_info: { backlinks: 1200.5, referring_domains: 310, rank: 412, dofollow: 900 },
    }, { depth: 2 });
    assert.equal(row.searchIntent, 'commercial');
    assert.deepEqual(row.secondaryIntents, ['transactional', 'navigational'], 'lowercased, valid only, minus main, deduped');
    assert.equal(row.coreKeyword, 'crm software');
    assert.equal(row.depth, 2);
    assert.deepEqual(row.avgBacklinks, { backlinks: 1200.5, referringDomains: 310, rank: 412 });

    const none = mapDataForSEOKeyword({ keyword: 'x' });
    assert.deepEqual(none.secondaryIntents, []);
    assert.equal(none.coreKeyword, null);
    assert.equal(none.depth, null);
    assert.equal(none.avgBacklinks, null);
  });

  it('fetchRelatedKeywords passes item depth, gives the seed depth 0 and dedupes by canonical form', async () => {
    vendorMock.script({
      dataforseo: [dfsReply([
        { depth: 1, keyword_data: { keyword: 'แนะนำ ร้าน' } },
        { depth: 2, keyword_data: { keyword: 'แนะนํา ร้าน' } }, // same keyword, decomposed SARA AM
        { depth: 2, keyword_data: { keyword: 'ﾗﾝﾆﾝｸﾞｼｭｰｽﾞ' } },
        { keyword_data: { keyword: 'no depth' } },
        { depth: 0, keyword_data: { keyword: 'แนะนำ' } }, // the seed itself
      ], { keyword: 'แนะนำ' })],
    });
    const { seed, related } = await fetchRelatedKeywords('แนะนํา', 'Thailand');
    assert.equal(seed.depth, 0);
    assert.deepEqual(related.map((r) => r.keyword), ['แนะนำ ร้าน', 'ﾗﾝﾆﾝｸﾞｼｭｰｽﾞ', 'no depth']);
    assert.deepEqual(related.map((r) => r.depth), [1, 2, null]);
    const body = JSON.parse(vendorMock.calls[0].body);
    assert.equal(body[0].keyword, 'แนะนำ', 'the vendor seed is the canonical form');
  });
});

// ─── B: model ───────────────────────────────────────────────────────────────

describe('B — the cache schema keeps null and stores the new fields', () => {
  it('cpc / searchVolume default null, null months survive, new fields round-trip', async () => {
    await KeywordSearch.create({
      seedKeyword: 'schema probe',
      country: 'US',
      seedMetrics: { keyword: 'schema probe' },
      relatedKeywords: [{
        keyword: 'r1', monthlySearches: [5, null, 7], secondaryIntents: ['commercial'], coreKeyword: 'r',
        depth: 1, avgBacklinks: { backlinks: 3, referringDomains: 2, rank: 1 },
      }],
    });
    const doc = await KeywordSearch.findOne({ seedKeyword: 'schema probe' }).lean();
    assert.equal(doc.seedMetrics.cpc, null);
    assert.equal(doc.seedMetrics.searchVolume, null);
    assert.equal(doc.seedMetrics.coreKeyword, null);
    assert.equal(doc.seedMetrics.depth, null);
    assert.equal(doc.seedMetrics.avgBacklinks, null);
    assert.deepEqual(doc.seedMetrics.secondaryIntents, []);
    const r = doc.relatedKeywords[0];
    assert.deepEqual(r.monthlySearches, [5, null, 7]);
    assert.deepEqual(r.secondaryIntents, ['commercial']);
    assert.equal(r.coreKeyword, 'r');
    assert.equal(r.depth, 1);
    assert.deepEqual(r.avgBacklinks, { backlinks: 3, referringDomains: 2, rank: 1 });
    assert.equal(r.avgBacklinks._id, undefined, 'no _id on the subdocument');
  });
});

// ─── C: normalizeStoredItem ─────────────────────────────────────────────────

describe('C — rows served from the cache are brought up to the contract', () => {
  it('normalizeStoredItem maps 0 / non-finite to null and defaults the new fields', () => {
    const row = normalizeStoredItem({
      keyword: 'old row', searchVolume: 0, keywordDifficulty: 0, cpc: 0, searchIntent: 'informational',
      monthlySearches: [1, 2], monthlyPeriods: ['2026-01', '2026-02'], serpFeatures: ['video'], isQuestion: false,
    });
    assert.deepEqual(row, {
      keyword: 'old row', searchVolume: 0, keywordDifficulty: null, cpc: null, searchIntent: 'informational',
      secondaryIntents: [], monthlySearches: [1, 2], monthlyPeriods: ['2026-01', '2026-02'], serpFeatures: ['video'],
      isQuestion: false, coreKeyword: null, depth: null, avgBacklinks: null,
    });
    assert.equal(normalizeStoredItem({ keyword: 'n', keywordDifficulty: Number.NaN, cpc: Infinity }).cpc, null);
    assert.equal(normalizeStoredItem({ keyword: 'n', keywordDifficulty: 44, cpc: 0.5 }).keywordDifficulty, 44);
    assert.equal(normalizeStoredItem(null), null);
  });

  it('a pre-fix cache row (0 for unknowns, no new fields) is replayed normalized on /cached and refetched by /search (KR agency H4)', async () => {
    const world = await seedWorld();
    await KeywordSearch.collection.insertOne({
      seedKeyword: 'legacy row',
      country: 'US',
      seedMetrics: { keyword: 'legacy row', searchVolume: 500, keywordDifficulty: 0, cpc: 0, searchIntent: 'commercial', monthlySearches: [], monthlyPeriods: [], serpFeatures: [], isQuestion: false },
      relatedKeywords: [{ keyword: 'legacy related', searchVolume: 0, keywordDifficulty: 0, cpc: 0, searchIntent: null, monthlySearches: [0], monthlyPeriods: [], serpFeatures: [], isQuestion: false }],
      totalCount: 1,
      fetchedAt: new Date(),
    });
    await KeywordDetail.create({ keyword: 'legacy row', country: 'US', serpResults: fx.serperOk.organic, paaQuestions: fx.serperOk.peopleAlsoAsk });
    await KeywordResearchHistory.create({ workspaceId: world.ws._id, seedKeyword: 'legacy row', country: 'US', searchedAt: new Date() });

    // Free replay serves the old row, brought up to the contract.
    const replay = makeRes();
    await keywordController.getCachedResults(await buildReq(world, { query: { kw: 'legacy row', country: 'US' } }), replay);
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.body.relatedKeywords[0].keywordDifficulty, null);
    assert.equal(replay.body.relatedKeywords[0].depth, null);
    assert.equal(replay.body.relatedKeywords[0].avgBacklinks, null);
    assert.equal(replay.body.seedMetrics.cpc, null);
    assert.deepEqual(replay.body.seedMetrics.secondaryIntents, []);
    assert.equal(replay.body.seedSerp.topDomain, 'example.com');

    // A paid search does not re-serve it: the vendor is asked again and the
    // cache row is rewritten in the current format.
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(fx.dfsOk(2))] });
    const res = makeRes();
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'legacy row' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(dfsCalls(), 1, 'an old-format row is refetched');
    assert.equal(res.body.totalCount, 2);
    assert.equal(serperCalls(), 0, 'a fresh KeywordDetail still serves the seed SERP');
    const row = await KeywordSearch.findOne({ seedKeyword: 'legacy row', country: 'US' }).lean();
    assert.equal(row.rowsVersion, keywordController.__test.KEYWORD_ROWS_VERSION);
  });
});

// ─── D: canonical keyword ───────────────────────────────────────────────────

describe('D — one canonical keyword', () => {
  it('Thai SARA AM spellings and half-width katakana fold to one key', () => {
    assert.equal(canonicalKeyword('แนะนำ'), canonicalKeyword('แนะนํา'));
    assert.equal(canonicalKeyword('แนะนํา'), 'แนะนำ');
    assert.equal(canonicalKeyword('ﾗﾝﾆﾝｸﾞｼｭｰｽﾞ'), 'ランニングシューズ');
    assert.equal(canonicalKeyword('  SEO \t  Tools '), 'seo tools');
    assert.equal(canonicalKeyword('ＳＥＯ'), 'seo', 'full-width Latin folds too');
    assert.equal(canonicalKeyword('ໍາ'), 'ຳ', 'Lao equivalent');
  });

  it('the controller key is the canonical form', () => {
    const { normalizeKeyword } = keywordController.__test;
    assert.equal(normalizeKeyword('แนะนํา'), canonicalKeyword('แนะนํา'));
    assert.equal(normalizeKeyword('ﾗﾝﾆﾝｸﾞｼｭｰｽﾞ'), 'ランニングシューズ');
  });

  it('two spellings of one Thai keyword hit the same cache row', async () => {
    const world = await seedWorld();
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(fx.dfsOk(2, 'แนะนำ'))], serper: [vendorMock.jsonReply(fx.serperOk)] });
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'แนะนำ', country: 'Thailand' } }), makeRes());
    const res = makeRes();
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'แนะนํา', country: 'Thailand' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.totalCount, 2);
    assert.equal(dfsCalls(), 1, 'the second spelling was a cache hit');
    assert.equal(await KeywordSearch.countDocuments({}), 1);
  });
});

// ─── E: same-workspace dedupe vs different workspaces ───────────────────────

describe('E — concurrent duplicates', () => {
  it('different workspaces searching the same keyword at once are each charged (one vendor call)', { timeout: 60_000 }, async () => {
    const a = await seedWorld();
    const b = await seedWorld();
    vendorMock.script({ dataforseo: [{ ...vendorMock.jsonReply(fx.dfsOk(4)), delayMs: 300, repeat: true }] });
    const beforeA = await ledger.snapshot(a.orgId);
    const beforeB = await ledger.snapshot(b.orgId);
    const [ra, rb] = await Promise.all([a, b].map(async (w) => {
      const res = makeRes();
      await keywordController.searchKeywords(await buildReq(w, { body: { keyword: 'tenant shared' } }), res);
      return res;
    }));
    assert.equal(ra.statusCode, 200);
    assert.equal(rb.statusCode, 200);
    assert.equal(dfsCalls(), 1, 'the cross-tenant vendor single-flight is kept');
    await ledger.assertConservation(beforeA, a.orgId, { settled: 4, label: 'workspace A' });
    await ledger.assertConservation(beforeB, b.orgId, { settled: 4, label: 'workspace B' });
    assert.equal(await orgCount(a), 1);
    assert.equal(await orgCount(b), 1);
  });

  it('a free-slot search and a paid search of the same keyword are not merged', { timeout: 60_000 }, async () => {
    const world = await seedWorld();
    vendorMock.script({ dataforseo: [{ ...vendorMock.jsonReply(fx.dfsOk(3)), delayMs: 200, repeat: true }] });
    const [paid, free] = await Promise.all([
      (async () => { const r = makeRes(); await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'split source' } }), r); return r; })(),
      (async () => { const r = makeRes(); await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'split source', quotaSource: 'free' } }), r); return r; })(),
    ]);
    assert.equal(paid.statusCode, 200);
    assert.equal(free.statusCode, 200);
    // Both requests built a monthly org quota in the harness: each counted once.
    assert.equal(await orgCount(world), 2);
  });
});

// ─── F: exact limit + releases ──────────────────────────────────────────────

describe('F — the lookup limit is exact', () => {
  it('two different keywords at 49/50 on the free lifetime limit: one 200, one 429, counter 50', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ tier: 'free', credits: 0 });
    await UserUsageTracker.increment(world.userId, 'keywordSearches', 49);
    vendorMock.script({ dataforseo: [{ ...vendorMock.jsonReply(fx.dfsOk(2)), delayMs: 150, repeat: true }] });
    const results = await Promise.all(['limit one', 'limit two'].map(async (kw) => {
      const res = makeRes();
      await keywordController.searchKeywords(await buildReq(world, { body: { keyword: kw } }), res);
      return res;
    }));
    const statuses = results.map((r) => r.statusCode).sort();
    assert.deepEqual(statuses, [200, 429]);
    const denied = results.find((r) => r.statusCode === 429);
    assert.equal(denied.body.code, 'QUOTA_EXCEEDED');
    assert.equal(denied.body.quota.limit, 50);
    assert.equal(denied.body.quota.limitType, 'lifetime');
    assert.equal(denied.body.quota.limitKey, 'maxKeywordLookupsPerMonth');
    assert.equal(await UserUsageTracker.getCount(world.userId, 'keywordSearches'), 50);
    assert.equal(dfsCalls(), 1, 'the denied search never reached the vendor');
  });

  it('reserveQuota creates a missing counter and stops at the limit', async () => {
    const world = await seedWorld();
    const tq = { orgId: world.orgId, userId: world.userId, counterKey: 'keywordSearches', period: '2099-01', limit: 2, isUserLevel: false };
    const got = await Promise.all([1, 2, 3, 4].map(() => tierService.reserveQuota(tq)));
    assert.equal(got.filter(Boolean).length, 2);
    assert.equal(await UsageTracker.getCount(world.orgId, 'keywordSearches', '2099-01'), 2);
    assert.equal(await tierService.reserveQuota({ ...tq, limit: null, period: null }), true, 'unlimited always reserves');
  });

  it('a no-data search releases its reservation', async () => {
    const world = await seedWorld();
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(fx.dfsEmpty)] });
    const res = makeRes();
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'nothing here' } }), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { seedMetrics: null, relatedKeywords: [], totalCount: 0, seedSerp: null });
    assert.equal(await orgCount(world), 0);
  });

  it('a vendor failure releases its reservation', async () => {
    const world = await seedWorld();
    const before = await ledger.snapshot(world.orgId);
    vendorMock.script({ dataforseo: [{ status: 500, text: 'down' }] });
    const res = makeRes();
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'vendor down' } }), res);
    assert.equal(res.statusCode, 500);
    assert.equal(await orgCount(world), 0);
    await ledger.assertConservation(before, world.orgId, { settled: 0, label: 'vendor failure' });
  });
});

// ─── G: /cached codes ───────────────────────────────────────────────────────

describe('G — /cached tells "never ran" from "expired"', () => {
  it('NOT_IN_HISTORY when the workspace never ran it; EXPIRED when the cache is gone', async () => {
    const world = await seedWorld();
    const none = makeRes();
    await keywordController.getCachedResults(await buildReq(world, { query: { kw: 'never ran', country: 'US' } }), none);
    assert.equal(none.statusCode, 404);
    assert.deepEqual(none.body, { error: 'No saved results for this search', code: 'NOT_IN_HISTORY' });

    await KeywordResearchHistory.create({ workspaceId: world.ws._id, seedKeyword: 'ran long ago', country: 'US', searchedAt: new Date() });
    await KeywordSearch.create({
      seedKeyword: 'ran long ago', country: 'US', seedMetrics: { keyword: 'ran long ago' }, relatedKeywords: [], totalCount: 0,
      fetchedAt: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000),
    });
    const gone = makeRes();
    await keywordController.getCachedResults(await buildReq(world, { query: { kw: 'ran long ago', country: 'US' } }), gone);
    assert.equal(gone.statusCode, 404);
    assert.deepEqual(gone.body, { error: 'The saved results have expired', code: 'EXPIRED' });
  });
});

// ─── I: seed SERP ───────────────────────────────────────────────────────────

describe('I — seed SERP', () => {
  it('a fresh search returns seedSerp from Serper and stores it for a free detail open', async () => {
    const world = await seedWorld();
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(fx.dfsOk(3))], serper: [vendorMock.jsonReply(fx.serperOk)] });
    const before = await ledger.snapshot(world.orgId);
    const res = makeRes();
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'seo tools' } }), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.seedSerp, {
      paaQuestions: [{ question: 'What is the best SEO tool?', snippet: 'It depends.', link: 'https://example.com/faq' }],
      topDomain: 'example.com',
      navigational: false,
      topDomains: ['example.com', 'other.com'],
    });
    assert.equal(serperCalls(), 1);
    const detail = await KeywordDetail.findOne({ keyword: 'seo tools', country: 'US' }).lean();
    assert.ok(detail, 'the seed SERP is cached in KeywordDetail');
    await ledger.assertConservation(before, world.orgId, { settled: 3, label: 'seed SERP is not billed' });
    assert.equal(await orgCount(world), 1, 'one lookup, not two');
  });

  it('a Serper failure never fails or bills the search: seedSerp is null', async () => {
    const world = await seedWorld();
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(fx.dfsOk(2))], serper: [{ status: 500, text: 'serper down' }] });
    const before = await ledger.snapshot(world.orgId);
    const res = makeRes();
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'serper down kw' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.totalCount, 2);
    assert.equal(res.body.seedSerp, null);
    assert.ok(!JSON.stringify(res.body).includes('serper down'));
    await ledger.assertConservation(before, world.orgId, { settled: 2, label: 'rows only' });
    assert.equal(await KeywordDetail.countDocuments({}), 0);
  });

  it('a navigational SERP relabels the seed in the RESPONSE only', async () => {
    const world = await seedWorld();
    vendorMock.script({
      dataforseo: [vendorMock.jsonReply(fx.dfsOk(2, 'asana'))],
      serper: [vendorMock.jsonReply({ organic: [{ position: 1, title: 'Asana', link: 'https://asana.com/', snippet: '' }], peopleAlsoAsk: [] })],
    });
    const res = makeRes();
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'Asana' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.seedSerp.navigational, true);
    assert.equal(res.body.seedSerp.topDomain, 'asana.com');
    assert.equal(res.body.seedMetrics.searchIntent, 'navigational');
    assert.ok(res.body.seedMetrics.secondaryIntents.includes('commercial'), 'the vendor label is kept as secondary');
    const cached = await KeywordSearch.findOne({ seedKeyword: 'asana' }).lean();
    assert.equal(cached.seedMetrics.searchIntent, 'commercial', 'the cache keeps the vendor label');

    await settleWrites();
    const replay = makeRes();
    vendorMock.script({});
    await keywordController.getCachedResults(await buildReq(world, { query: { kw: 'asana', country: 'US' } }), replay);
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.body.seedMetrics.searchIntent, 'navigational');
    assert.equal(vendorMock.calls.length, 0, '/cached never calls a vendor');
  });

  it('/cached returns seedSerp null when no KeywordDetail is cached (no Serper call)', async () => {
    const world = await seedWorld();
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(fx.dfsOk(1))] });
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'no serp kw' } }), makeRes());
    await settleWrites();
    vendorMock.script({});
    const replay = makeRes();
    await keywordController.getCachedResults(await buildReq(world, { query: { kw: 'no serp kw', country: 'US' } }), replay);
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.body.seedSerp, null);
    assert.equal(vendorMock.calls.length, 0);
  });

  it('a cache-hit search without a fresh KeywordDetail fetches the seed SERP once', async () => {
    const world = await seedWorld();
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(fx.dfsOk(1))], serper: [{ status: 503, text: 'x' }, vendorMock.jsonReply(fx.serperOk)] });
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'late serp' } }), makeRes());
    const res = makeRes();
    await keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'late serp' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.seedSerp.topDomain, 'example.com');
    assert.equal(dfsCalls(), 1);
    assert.equal(serperCalls(), 2);
  });
});

describe('I — isNavigationalSerp', () => {
  const top = (link) => [{ position: 1, link, title: '', snippet: '' }];
  it('required cases', () => {
    assert.equal(isNavigationalSerp('asana', top('https://asana.com/')), true);
    assert.equal(isNavigationalSerp('spirit halloween', top('https://www.spirithalloween.com/')), true);
    assert.equal(isNavigationalSerp('microsoft planner', top('https://www.microsoft.com/en-us/microsoft-365/planner')), true);
    assert.equal(isNavigationalSerp("nike air max men's", top('https://www.nike.com/w/mens-air-max-shoes')), false);
    assert.equal(isNavigationalSerp('best crm', top('https://www.hubspot.com/products/crm')), false);
  });
  it('two-part suffixes, hyphens and empty input', () => {
    assert.equal(isNavigationalSerp('argos', top('https://www.argos.co.uk/')), true);
    assert.equal(isNavigationalSerp('lazada', top('https://www.lazada.co.th/')), true);
    assert.equal(isNavigationalSerp('coca cola', top('https://www.coca-cola.com/')), true);
    assert.equal(isNavigationalSerp('asana', []), false);
    assert.equal(isNavigationalSerp('', top('https://asana.com/')), false);
    assert.equal(isNavigationalSerp('microsoft excel', top('https://www.microsoft.com/en-us/microsoft-365/planner')), false);
  });
});

// ─── J: multilingual questions ──────────────────────────────────────────────

describe('J — multilingual question detection', () => {
  const yes = [
    'how to tie a tie', "what's a crm", 'cómo hacer pan', '¿como hacer pan', 'por qué el cielo es azul',
    'o que é seo', 'comment faire', 'est-ce que', 'wie viel kostet', 'come fare', 'hoe werkt seo',
    'bagaimana cara', 'di mana beli', 'nasıl yapılır', 'jak zrobić', 'как сделать', 'як зробити',
    'كيف اصنع', 'איך לעשות', 'cách nấu phở', 'tại sao', 'phở là gì', '김치 만드는 방법', '왜 하늘은',
    'ทำอาหารยังไง', 'ร้านไหนดี ไหม', 'ラーメンとは', 'ラーメン 作り方 方法', 'seo tools?', 'seo？',
  ];
  const no = ['comodo antivirus', 'seo tools', 'whatsapp web', 'nikon camera', 'ร้านอาหาร', 'ラーメン', 'cachet', ''];
  for (const kw of yes) it(`question: ${kw}`, () => assert.equal(isQuestionKeyword(kw), true));
  for (const kw of no) it(`not a question: "${kw}"`, () => assert.equal(isQuestionKeyword(kw), false));
  it('runs the canonical form (full-width and upper case)', () => {
    assert.equal(isQuestionKeyword('ＨＯＷ to'), true);
    assert.equal(isQuestionKeyword('CÓMO hacer'), true);
  });
});

// ─── K: coverage telemetry ──────────────────────────────────────────────────

describe('K — coverage counts', () => {
  it('counts missing KD / CPC and zero volume over seed + related', () => {
    const { coverageCounts } = keywordController.__test;
    assert.deepEqual(
      coverageCounts(
        { keywordDifficulty: null, cpc: 1, searchVolume: 0 },
        [{ keywordDifficulty: 5, cpc: null, searchVolume: 10 }, { keywordDifficulty: null, cpc: null, searchVolume: null }],
      ),
      { kdMissing: 2, cpcMissing: 2, zeroVolume: 2 },
    );
  });
});

// ─── Review fixes (independent review, 5 Dec) ────────────────────────────────

describe('Review fixes', () => {
  it('a history row saved before the canonical fold still replays, by its stored key or the new one', async () => {
    const world = await seedWorld();
    // Pre-release rows carried the old key: trim, collapse, lowercase only.
    const stored = keywordController.__test.legacyKeyword('ｉＰｈｏｎｅ　１５');
    assert.equal(stored, 'ｉｐｈｏｎｅ １５');
    assert.equal(keywordController.__test.normalizeKeyword(stored), 'iphone 15');
    await KeywordResearchHistory.create({ workspaceId: world.ws._id, seedKeyword: stored, country: 'US', searchedAt: new Date() });
    await KeywordSearch.create({
      seedKeyword: stored, country: 'US',
      seedMetrics: { keyword: stored, searchVolume: 100, keywordDifficulty: 0, cpc: 0 },
      relatedKeywords: [{ keyword: 'iphone 15 case', searchVolume: 50, keywordDifficulty: 20, cpc: 1 }],
      totalCount: 1, fetchedAt: new Date(),
    });
    for (const kw of [stored, 'iphone 15']) {
      const res = makeRes();
      await keywordController.getCachedResults(await buildReq(world, { query: { kw, country: 'US' } }), res);
      assert.equal(res.statusCode, 200, `replay by "${kw}"`);
      assert.equal(res.body.relatedKeywords.length, 1);
      assert.equal(res.body.seedMetrics.keywordDifficulty, null, 'old zeros are still cleaned');
    }
  });

  it('a Thai row saved with the decomposed ำ replays by the standard spelling', async () => {
    const world = await seedWorld();
    const stored = 'แนะนํา'; // U+0E4D U+0E32, as an older client could store it
    await KeywordResearchHistory.create({ workspaceId: world.ws._id, seedKeyword: stored, country: 'TH', searchedAt: new Date() });
    await KeywordSearch.create({ seedKeyword: stored, country: 'TH', seedMetrics: { keyword: stored }, relatedKeywords: [], totalCount: 0, fetchedAt: new Date() });
    const res = makeRes();
    await keywordController.getCachedResults(await buildReq(world, { query: { kw: 'แนะนำ', country: 'TH' } }), res);
    assert.equal(res.statusCode, 200);
  });

  it('another workspace\'s legacy row is never matched', async () => {
    const owner = await seedWorld();
    const other = await seedWorld();
    await KeywordResearchHistory.create({ workspaceId: owner.ws._id, seedKeyword: 'ｓｅｏ', country: 'US', searchedAt: new Date() });
    await KeywordSearch.create({ seedKeyword: 'ｓｅｏ', country: 'US', seedMetrics: { keyword: 'ｓｅｏ' }, relatedKeywords: [], totalCount: 0, fetchedAt: new Date() });
    const res = makeRes();
    await keywordController.getCachedResults(await buildReq(other, { query: { kw: 'seo', country: 'US' } }), res);
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.code, 'NOT_IN_HISTORY');
  });

  it('a duplicate of an in-flight search shares its outcome before the quota gate', { timeout: 60_000 }, async () => {
    const world = await seedWorld();
    vendorMock.script({ dataforseo: [{ ...vendorMock.jsonReply(fx.dfsOk(3)), delayMs: 300, repeat: true }] });
    const firstRes = makeRes();
    const first = keywordController.searchKeywords(await buildReq(world, { body: { keyword: 'in flight seed' } }), firstRes);
    await new Promise((r) => setTimeout(r, 30)); // let the first request register itself
    let nextCalled = false;
    const dupRes = makeRes();
    await keywordController.serveInFlightDuplicate(
      await buildReq(world, { body: { keyword: '  In Flight   Seed ' } }), dupRes, () => { nextCalled = true; },
    );
    await first;
    assert.equal(nextCalled, false, 'the duplicate never reaches requireQuota');
    assert.equal(dupRes.statusCode, 200);
    assert.deepEqual(dupRes.body, firstRes.body);
    assert.equal(await orgCount(world), 1, 'one lookup for both');

    // Nothing in flight: the request goes on to the gates as before.
    let passed = false;
    await keywordController.serveInFlightDuplicate(await buildReq(world, { body: { keyword: 'in flight seed' } }), makeRes(), () => { passed = true; });
    assert.equal(passed, true);
  });

  it('reserveQuota still reports the reservation when the workspace counter fails', async () => {
    const world = await seedWorld();
    const WorkspaceUsageTracker = require('../../src/models/WorkspaceUsageTracker');
    const original = WorkspaceUsageTracker.increment;
    WorkspaceUsageTracker.increment = async () => { throw new Error('workspace counter down'); };
    try {
      const tq = {
        orgId: world.orgId, userId: world.userId, counterKey: 'keywordSearches', period: '2099-02', limit: 5,
        isUserLevel: false, workspaceId: world.ws._id, workspacePeriod: '2099-02',
      };
      assert.equal(await tierService.reserveQuota(tq), true);
      assert.equal(await UsageTracker.getCount(world.orgId, 'keywordSearches', '2099-02'), 1);
    } finally {
      WorkspaceUsageTracker.increment = original;
    }
  });
});
