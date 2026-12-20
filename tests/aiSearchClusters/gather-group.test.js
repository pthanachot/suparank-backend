/**
 * Search Clusters v3 (kc/SPEC-v3.md): the gather and group stages.
 *   gather.js  gatherInputs (kr_history -> cache -> fresh -> none, PAA questions, tracked prompts)
 *   group.js   buildGroupPrompt, normalizeGrouping, GROUP_SCHEMA, groupClusters
 *
 * Real Mongo (mongodb-memory-server replset via tests/aiTracker/helpers/db)
 * for gather; global fetch and the vendor cost ledger are stubbed per test,
 * so no vendor is ever called.
 *
 * Run: node --test tests/aiSearchClusters/gather-group.test.js
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const db = require('../aiTracker/helpers/db');
const vendorCostLedger = require('../../src/services/vendorCostLedger');
const KeywordResearchHistory = require('../../src/models/KeywordResearchHistory');
const KeywordSearch = require('../../src/models/KeywordSearch');
const KeywordDetail = require('../../src/models/KeywordDetail');
const AiTracker = require('../../src/models/AiTracker');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const gather = require('../../src/services/aiSearchClusters/gather');
const group = require('../../src/services/aiSearchClusters/group');

const { gatherInputs } = gather;
const { groupClusters, buildGroupPrompt, normalizeGrouping, GROUP_SCHEMA } = group;

const oid = () => new mongoose.Types.ObjectId();
const DAY = 24 * 60 * 60 * 1000;

// ─── Shared stubs ───────────────────────────────────────────────────────────

const ENV_KEYS = ['CHATGPT_API_KEY', 'DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'TRACKER_OPENAI_UTILITY_MODEL'];
const savedEnv = {};
const realFetch = globalThis.fetch;
const realWarn = console.warn;
const realLedger = {
  recordPromptResearch: vendorCostLedger.recordPromptResearch,
  recordDataForSeo: vendorCostLedger.recordDataForSeo,
};

let warnings = [];
let ledger = [];
let fetchCalls = [];

function stubFetch(handler) {
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), init, body: init.body ? JSON.parse(init.body) : null };
    fetchCalls.push(call);
    return handler(call);
  };
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

before(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  await db.connect();
  await db.clear();
}, { timeout: 300_000 });

after(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await db.disconnect();
});

beforeEach(async () => {
  for (const k of ENV_KEYS) delete process.env[k];
  warnings = [];
  ledger = [];
  fetchCalls = [];
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  vendorCostLedger.recordPromptResearch = (ctx, payload) => { ledger.push({ kind: 'prompt_research', ctx, ...payload }); return null; };
  vendorCostLedger.recordDataForSeo = (ctx, payload) => { ledger.push({ kind: 'dataforseo', ctx, ...payload }); return null; };
  stubFetch(() => { throw new Error('unexpected network call'); });
  group.__test.setTimings({ retryDelay: 0 });
  await Promise.all([
    KeywordResearchHistory.collection.deleteMany({}),
    KeywordSearch.collection.deleteMany({}),
    KeywordDetail.collection.deleteMany({}),
    AiTracker.collection.deleteMany({}),
    AiTrackerPrompt.collection.deleteMany({}),
    AiTrackerScan.collection.deleteMany({}),
  ]);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
  vendorCostLedger.recordPromptResearch = realLedger.recordPromptResearch;
  vendorCostLedger.recordDataForSeo = realLedger.recordDataForSeo;
  group.__test.resetTimings();
});

// ─── Fixtures ───────────────────────────────────────────────────────────────

function stored(keyword, searchVolume, extra = {}) {
  return {
    keyword, searchVolume, keywordDifficulty: 30, cpc: 2.5, searchIntent: 'commercial', ...extra,
  };
}

async function seedSearch(seedKeyword, country, { rowsVersion = 2, fetchedAt = new Date(), related, seedMetrics } = {}) {
  await KeywordSearch.collection.insertOne({
    seedKeyword,
    country,
    seedMetrics: seedMetrics === undefined ? stored('', 5000, { searchIntent: 'informational' }) : seedMetrics,
    relatedKeywords: related || [
      stored('best crm', 1200),
      stored('crm software', 2400),
      stored('crm meaning', null, { keywordDifficulty: 0, cpc: 0, searchIntent: null }),
      stored('CRM  Software', 10), // a spelling of "crm software": deduped
    ],
    totalCount: 4,
    rowsVersion,
    fetchedAt,
  });
}

async function seedHistory(workspaceId, seedKeyword, country, extra = {}) {
  await KeywordResearchHistory.collection.insertOne({
    workspaceId, seedKeyword, country, searchedAt: new Date(), locked: false, createdOnPlan: 'paid', ...extra,
  });
}

async function krCounts() {
  return {
    history: await KeywordResearchHistory.countDocuments({}),
    searches: await KeywordSearch.countDocuments({}),
    details: await KeywordDetail.countDocuments({}),
  };
}

const dfsKeyword = (keyword, volume, kd = 20, intent = 'commercial') => ({
  keyword,
  keyword_info: { search_volume: volume, cpc: 1.2 },
  keyword_properties: { keyword_difficulty: kd },
  search_intent_info: { main_intent: intent },
});

function dfsRelated(seed, items) {
  return {
    status_code: 20000,
    cost: 0.02,
    tasks: [{
      status_code: 20000,
      cost: 0.02,
      result: [{ seed_keyword_data: dfsKeyword(seed, 5000, 50, 'informational'), items: items.map((kd) => ({ keyword_data: kd, depth: 1 })) }],
    }],
  };
}

function dfsSuggestions(items) {
  return { status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, result: [{ items }] }] };
}

// ─── gather: Google keywords ────────────────────────────────────────────────

describe('gatherInputs: Google keywords', () => {
  it('kr_history: the workspace\'s own unlocked search, seed keyword falls back to the seed, volume desc nulls last, $0', async () => {
    const ws = oid();
    const fetchedAt = new Date(Date.now() - 2 * DAY);
    await seedHistory(ws, 'crm', 'UK');
    await seedSearch('crm', 'UK', { fetchedAt, rowsVersion: 1 });
    const before = await krCounts();

    const out = await gatherInputs({ workspaceId: ws, topic: '  CRM ', countryCode: 'UK', countryName: 'United Kingdom' });

    assert.equal(out.inputs.keywordSource, 'kr_history');
    assert.equal(out.inputs.keywordsFetchedAt.getTime(), fetchedAt.getTime());
    assert.deepEqual(out.keywords.map((k) => k.keyword), ['crm', 'crm software', 'best crm', 'crm meaning']);
    assert.deepEqual(out.keywords[0], { keyword: 'crm', volume: 5000, difficulty: 30, intent: 'informational', cpc: 2.5, source: 'google' });
    // KR's legacy 0 (unknown) values come back as null; a missing intent stays null.
    assert.deepEqual(out.keywords[3], { keyword: 'crm meaning', volume: null, difficulty: null, intent: null, cpc: null, source: 'google' });
    assert.equal(out.inputs.googleKeywords, 4);
    assert.equal(fetchCalls.length, 0);
    assert.deepEqual(await krCounts(), before, 'no KR history or cache write');
  });

  it('GB is read as KR\'s UK code', async () => {
    const ws = oid();
    await seedHistory(ws, 'crm', 'UK');
    await seedSearch('crm', 'UK');
    const out = await gatherInputs({ workspaceId: ws, topic: 'crm', countryCode: 'GB', countryName: 'United Kingdom' });
    assert.equal(out.inputs.keywordSource, 'kr_history');
  });

  it('K1: another workspace\'s history is not kr_history (the global row is a paid cache read)', async () => {
    const ws = oid();
    await seedHistory(oid(), 'crm', 'US');
    await seedSearch('crm', 'US');
    const out = await gatherInputs({ workspaceId: ws, topic: 'crm', countryCode: 'US', countryName: 'United States' });
    assert.equal(out.inputs.keywordSource, 'cache');
    assert.equal(out.keywords.length, 4);
    assert.equal(fetchCalls.length, 0);
  });

  it('K1: a locked own history entry is ignored', async () => {
    const ws = oid();
    await seedHistory(ws, 'crm', 'US', { locked: true });
    await seedSearch('crm', 'US');
    const out = await gatherInputs({ workspaceId: ws, topic: 'crm', countryCode: 'US', countryName: 'United States' });
    assert.equal(out.inputs.keywordSource, 'cache');
  });

  it('an own history whose rows expired is not used; a stale or old-format global row is not a cache hit', async () => {
    const ws = oid();
    await seedHistory(ws, 'crm', 'US');
    await seedSearch('crm', 'US', { fetchedAt: new Date(Date.now() - 15 * DAY) });
    let out = await gatherInputs({ workspaceId: ws, topic: 'crm', countryCode: 'US', countryName: 'United States' });
    assert.equal(out.inputs.keywordSource, 'none', 'no creds: no fresh fetch');
    assert.equal(out.inputs.keywordsFetchedAt, null);

    await KeywordSearch.collection.deleteMany({});
    await seedSearch('crm', 'US', { rowsVersion: 1 });
    out = await gatherInputs({ workspaceId: oid(), topic: 'crm', countryCode: 'US', countryName: 'United States' });
    assert.equal(out.inputs.keywordSource, 'none');
    assert.equal(fetchCalls.length, 0);
  });

  it('fresh: Labs related + suggestions, merged, booked under the run ctx; no KR cache, history or quota write', async () => {
    process.env.DATAFORSEO_LOGIN = 'login';
    process.env.DATAFORSEO_PASSWORD = 'pw';
    stubFetch(({ url }) => {
      if (url.includes('related_keywords')) return jsonResponse(dfsRelated('crm', [dfsKeyword('crm software', 2400), dfsKeyword('crm tools', null)]));
      if (url.includes('keyword_suggestions')) return jsonResponse(dfsSuggestions([dfsKeyword('crm software', 2400), dfsKeyword('free crm', 900)]));
      throw new Error(`unexpected ${url}`);
    });
    const ctx = { organizationId: oid(), workspaceId: oid(), userId: oid(), tier: 'pro' };
    const before = await krCounts();

    const out = await gatherInputs({ workspaceId: ctx.workspaceId, topic: 'CRM', countryCode: 'DE', countryName: 'Germany', ctx });

    assert.equal(out.inputs.keywordSource, 'fresh');
    assert.equal(out.inputs.keywordsFetchedAt, null);
    assert.deepEqual(out.keywords.map((k) => k.keyword), ['crm', 'crm software', 'free crm', 'crm tools']);
    assert.equal(out.keywords[1].difficulty, 20);
    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[0].body[0].location_code, 2276, 'Germany by location code');
    const booked = ledger.filter((l) => l.kind === 'dataforseo');
    assert.equal(booked.length, 2);
    for (const b of booked) assert.equal(b.ctx, ctx);
    assert.deepEqual(await krCounts(), before, 'no KR cache or history write');
  });

  it('fresh: a failed related_keywords call still keeps the suggestions; both failing is none', async () => {
    process.env.DATAFORSEO_LOGIN = 'login';
    process.env.DATAFORSEO_PASSWORD = 'pw';
    stubFetch(({ url }) => {
      if (url.includes('related_keywords')) return jsonResponse({ error: 'boom' }, 500);
      return jsonResponse(dfsSuggestions([dfsKeyword('free crm', 900)]));
    });
    let out = await gatherInputs({ workspaceId: oid(), topic: 'crm', countryCode: 'US', countryName: 'United States' });
    assert.equal(out.inputs.keywordSource, 'fresh');
    assert.deepEqual(out.keywords.map((k) => k.keyword), ['free crm']);
    assert.ok(warnings.some((w) => w.includes('related_keywords') && w.includes('failed')));
    assert.ok(warnings.every((w) => !w.includes('boom')), 'vendor text never logged');

    stubFetch(() => { throw new TypeError('network down'); });
    out = await gatherInputs({ workspaceId: oid(), topic: 'crm', countryCode: 'US', countryName: 'United States' });
    assert.equal(out.inputs.keywordSource, 'none');
    assert.deepEqual(out.keywords, []);
  });

  it('none: China is never sent to Labs; a fresh empty row (KR negative cache) is not refetched', async () => {
    process.env.DATAFORSEO_LOGIN = 'login';
    process.env.DATAFORSEO_PASSWORD = 'pw';
    let out = await gatherInputs({ workspaceId: oid(), topic: 'crm', countryCode: 'CN', countryName: 'China' });
    assert.equal(out.inputs.keywordSource, 'none');

    await seedSearch('crm', 'US', { seedMetrics: null, related: [] });
    out = await gatherInputs({ workspaceId: oid(), topic: 'crm', countryCode: 'US', countryName: 'United States' });
    assert.equal(out.inputs.keywordSource, 'none');

    // KR's resolveCountry would silently fall back to the US: a name that is not the code's market buys nothing.
    out = await gatherInputs({ workspaceId: oid(), topic: 'crm', countryCode: 'DE', countryName: 'Deutschland' });
    assert.equal(out.inputs.keywordSource, 'none');
    assert.equal(fetchCalls.length, 0);
  });

  it('keeps at most 150 rows, highest volume first', async () => {
    const related = Array.from({ length: 200 }, (_, i) => stored(`crm kw ${i}`, i));
    await seedSearch('crm', 'US', { related });
    const out = await gatherInputs({ workspaceId: oid(), topic: 'crm', countryCode: 'US', countryName: 'United States' });
    assert.equal(out.keywords.length, 150);
    assert.equal(out.keywords[0].keyword, 'crm');
    assert.equal(out.keywords[1].keyword, 'crm kw 199');
    for (let i = 1; i < out.keywords.length; i++) assert.ok(out.keywords[i - 1].volume >= out.keywords[i].volume);
  });

  it('never throws: a bad workspace id and DB errors are fail-soft', async () => {
    const out = await gatherInputs({ workspaceId: 'not-an-id', topic: 'crm', countryCode: 'US', countryName: 'United States' });
    assert.equal(out.inputs.keywordSource, 'none');
    assert.deepEqual(out.tracked, []);
    const empty = await gatherInputs();
    assert.deepEqual(empty.inputs, { keywordSource: 'none', keywordsFetchedAt: null, googleKeywords: 0, questions: 0, trackedPrompts: 0 });
  });
});

// ─── gather: questions ──────────────────────────────────────────────────────

describe('gatherInputs: questions', () => {
  it('reads PAA from a fresh KeywordDetail row, deduped, max 10; a stale row is ignored', async () => {
    await KeywordDetail.collection.insertOne({
      keyword: 'crm',
      country: 'US',
      paaQuestions: [
        ...Array.from({ length: 12 }, (_, i) => ({ question: `What is CRM question ${i}?` })),
        { question: 'What is CRM question 0?' },
      ],
      fetchedAt: new Date(),
    });
    await KeywordDetail.collection.insertOne({ keyword: 'crm', country: 'DE', paaQuestions: [{ question: 'Was ist CRM?' }], fetchedAt: new Date(Date.now() - 20 * DAY) });

    const out = await gatherInputs({ workspaceId: oid(), topic: 'CRM', countryCode: 'US', countryName: 'United States' });
    assert.equal(out.questions.length, 10);
    assert.equal(out.questions[0], 'What is CRM question 0?');
    assert.equal(out.inputs.questions, 10);

    const de = await gatherInputs({ workspaceId: oid(), topic: 'crm', countryCode: 'DE', countryName: 'Germany' });
    assert.deepEqual(de.questions, []);
    assert.equal(fetchCalls.length, 0, 'no Serper call');
  });
});

// ─── gather: tracked prompts ────────────────────────────────────────────────

describe('gatherInputs: tracked prompts', () => {
  async function seedTracker(ws, { domain = 'acme.com', name = 'Acme' } = {}) {
    const trackerId = oid();
    await AiTracker.collection.insertOne({ _id: trackerId, workspaceId: ws, name, domain, createdAt: new Date() });
    return trackerId;
  }

  async function seedPrompt(trackerId, prompt, extra = {}) {
    const _id = oid();
    await AiTrackerPrompt.collection.insertOne({
      _id, trackerId, prompt, active: true, locked: false, createdAt: new Date(), ...extra,
    });
    return _id;
  }

  const answer = (platformId, extra = {}) => ({
    platformId,
    mentioned: false,
    cited: false,
    citedUrls: [],
    aiResponse: 'Some answer text.',
    error: false,
    noAnswer: false,
    fanoutQueries: [],
    ...extra,
  });

  it('picks the best measured engine (chatgpt > ai_mode > perplexity ...) and checks the RUN\'s brand', async () => {
    const ws = oid();
    const trackerId = await seedTracker(ws);
    const p1 = await seedPrompt(trackerId, 'Which CRM is best for a small agency?', { createdAt: new Date(Date.now() - 1000) });
    const p2 = await seedPrompt(trackerId, 'How much does a CRM cost per month?');
    await seedPrompt(trackerId, 'A paused prompt', { active: false });
    await seedPrompt(trackerId, 'A locked prompt', { locked: true });
    const answeredAt = new Date(Date.now() - 3 * DAY);
    await AiTrackerScan.collection.insertOne({
      trackerId,
      status: 'ready',
      completedAt: new Date(Date.now() - 2 * DAY),
      results: [
        {
          promptId: p1,
          prompt: 'Which CRM is best for a small agency?',
          platforms: [
            answer('chatgpt', { error: true }),
            answer('ai_mode', { noAnswer: true }),
            answer('gemini', { cited: true }),
            answer('perplexity', {
              answeredAt,
              cited: false,
              mentioned: false,
              aiResponse: 'Teams like Brandco for its pipeline view.',
              sources: [{ url: 'https://www.example.org/crm' }],
              citedUrls: ['https://blog.brandco.io/crm-guide', 'https://www.example.org/crm'],
              fanoutQueries: ['crm for agencies'],
            }),
          ],
        },
        {
          promptId: p2,
          prompt: 'How much does a CRM cost per month?',
          platforms: [answer('chatgpt', { fanoutQueries: ['crm price', 'CRM price', 'crm cost uk'], citedUrls: ['https://acme.com/pricing'], cited: true })],
        },
      ],
    });
    // A newer scan still running is not read.
    await AiTrackerScan.collection.insertOne({ trackerId, status: 'running', completedAt: null, results: [] });

    const out = await gatherInputs({ workspaceId: ws, topic: 'crm', countryCode: 'US', countryName: 'United States', brandDomain: 'https://www.brandco.io/' });

    assert.equal(out.inputs.trackedPrompts, 2);
    assert.deepEqual(out.tracked.map((t) => t.promptId), [String(p2), String(p1)], 'newest prompt first');
    const t1 = out.tracked[1];
    assert.equal(t1.engine, 'perplexity');
    assert.equal(t1.trackerId, String(trackerId));
    assert.equal(t1.cited, true, 'cited against the run brand, not the tracker flag');
    assert.equal(t1.mentioned, true);
    assert.equal(t1.answeredAt.getTime(), answeredAt.getTime());
    assert.deepEqual(t1.fanoutQueries, [], 'perplexity related questions are not searches');
    assert.equal(t1.evidence.status, 'ok');
    assert.equal(t1.evidence.source, 'tracker');
    assert.equal(t1.evidence.engine, 'perplexity');
    assert.equal(t1.evidence.prompt, 'Which CRM is best for a small agency?');
    assert.deepEqual(t1.evidence.citations.map((c) => c.domain), ['example.org', 'blog.brandco.io']);
    assert.equal(t1.evidence.brandCited, true);
    assert.equal(t1.evidence.checkedAt.getTime(), answeredAt.getTime());

    const t2 = out.tracked[0];
    assert.equal(t2.engine, 'chatgpt');
    assert.equal(t2.cited, false, 'acme.com is not the run brand');
    assert.deepEqual(t2.fanoutQueries, ['crm price', 'crm cost uk']);
    assert.deepEqual(t2.evidence.aiSearches, ['crm price', 'crm cost uk']);
    assert.ok(t2.answeredAt instanceof Date, 'falls back to the scan time');
    assert.equal(warnings.length, 0);
  });

  it('with no run brand, uses the tracker\'s own cited / mentioned flags; no measured answer gives null evidence', async () => {
    const ws = oid();
    const trackerId = await seedTracker(ws);
    const p1 = await seedPrompt(trackerId, 'Best CRM for startups?');
    const p2 = await seedPrompt(trackerId, 'Is a CRM worth it?', { createdAt: new Date(Date.now() - 1000) });
    await AiTrackerScan.collection.insertOne({
      trackerId,
      status: 'ready',
      completedAt: new Date(),
      results: [
        { promptId: p1, prompt: 'Best CRM for startups?', platforms: [answer('claude', { cited: true, mentioned: true })] },
        { promptId: p2, prompt: 'Is a CRM worth it?', platforms: [answer('chatgpt', { error: true })] },
      ],
    });
    // Another workspace's tracker is never read.
    const other = await seedTracker(oid(), { name: 'Other' });
    await seedPrompt(other, 'Not mine');

    const out = await gatherInputs({ workspaceId: ws, topic: 'crm', countryCode: 'US', countryName: 'United States' });
    assert.equal(out.tracked.length, 2);
    const [a, b] = out.tracked;
    assert.equal(a.engine, 'claude');
    assert.equal(a.cited, true);
    assert.equal(a.mentioned, true);
    assert.equal(a.evidence.brandCited, true);
    assert.deepEqual(b, {
      promptId: String(p2), trackerId: String(trackerId), prompt: 'Is a CRM worth it?', engine: null, cited: null, mentioned: null, answeredAt: null, fanoutQueries: [], evidence: null,
    });
  });

  it('a one-prompt scan does not hide the other prompts\' answers in the scan before it', async () => {
    const ws = oid();
    const trackerId = await seedTracker(ws);
    const p1 = await seedPrompt(trackerId, 'Prompt one about crm');
    const p2 = await seedPrompt(trackerId, 'Prompt two about crm', { createdAt: new Date(Date.now() - 1000) });
    await AiTrackerScan.collection.insertOne({
      trackerId, status: 'ready', completedAt: new Date(Date.now() - DAY),
      results: [
        { promptId: p1, prompt: 'Prompt one about crm', platforms: [answer('gemini')] },
        { promptId: p2, prompt: 'Prompt two about crm', platforms: [answer('gemini')] },
      ],
    });
    await AiTrackerScan.collection.insertOne({
      trackerId, status: 'ready', completedAt: new Date(),
      results: [{ promptId: p1, prompt: 'Prompt one about crm', platforms: [answer('chatgpt')] }],
    });
    const out = await gatherInputs({ workspaceId: ws, topic: 'crm', countryCode: 'US', countryName: 'United States' });
    assert.deepEqual(out.tracked.map((t) => t.engine), ['chatgpt', 'gemini']);
  });
});

// ─── group: prompt and schema ───────────────────────────────────────────────

const KEYWORDS = [
  { keyword: 'crm software', volume: 2400, difficulty: 35, intent: 'commercial', cpc: 3, source: 'google' },
  { keyword: 'best crm', volume: 1200, difficulty: 40, intent: 'commercial', cpc: 4, source: 'google' },
  { keyword: 'crm pricing', volume: 800, difficulty: 20, intent: 'commercial', cpc: 5, source: 'google' },
  { keyword: 'crm cost', volume: 300, difficulty: 15, intent: 'commercial', cpc: null, source: 'google' },
  { keyword: 'what is a crm', volume: 5000, difficulty: 60, intent: 'informational', cpc: null, source: 'google' },
  { keyword: 'crm meaning', volume: null, difficulty: null, intent: null, cpc: null, source: 'google' },
  { keyword: 'crm setup', volume: 90, difficulty: 10, intent: 'informational', cpc: null, source: 'google' },
];
const QUESTIONS = ['What does a CRM do?', 'How much does a CRM cost?'];
const TRACKED = [
  { promptId: 'p1', trackerId: 'tr', prompt: 'Which CRM is best for a 5 person team?', engine: 'chatgpt', cited: false, mentioned: false, answeredAt: null, fanoutQueries: [], evidence: null },
  { promptId: 'p2', trackerId: 'tr', prompt: 'How do I move my contacts into a CRM?', engine: null, cited: null, mentioned: null, answeredAt: null, fanoutQueries: [], evidence: null },
];

function gc(name, keyword, over = {}) {
  return {
    name,
    summary: `People ask about ${name.toLowerCase()}.`,
    keyword,
    keywordRefs: [],
    trackedRefs: [],
    intent: 'commercial',
    stage: 'choose',
    isPillar: false,
    prompts: [`I need help with ${name.toLowerCase()}, what should I know first?`, `Explain ${name.toLowerCase()} simply for a small shop owner.`],
    fanout: [`${keyword} guide`, `${keyword} tips`, keyword],
    page: { format: 'guide', title: `${name} guide`, mustCover: ['Main options compared side by side', 'Typical monthly prices', 'Steps to get started'] },
    ...over,
  };
}

describe('buildGroupPrompt / GROUP_SCHEMA', () => {
  it('lists refs compactly with only known metrics, plus market, language and user prompts', () => {
    const { instructions, input } = buildGroupPrompt({
      topic: 'CRM', countryName: 'Germany', userPrompts: ['My own prompt here'], keywords: KEYWORDS, questions: QUESTIONS, tracked: TRACKED, today: '2026-12-20',
    });
    assert.match(input, /^Topic: CRM$/m);
    assert.match(input, /^Market: Germany$/m);
    assert.match(input, /^Market language: German$/m);
    assert.match(input, /^Today: 2026-12-20$/m);
    assert.match(input, /^k1 \| crm software \| 2400\/mo \| KD 35 \| commercial$/m);
    assert.match(input, /^k6 \| crm meaning$/m);
    assert.match(input, /^q2 \| How much does a CRM cost\?$/m);
    assert.match(input, /^t1 \| Which CRM is best for a 5 person team\?$/m);
    assert.match(input, /^1\. My own prompt here$/m);
    assert.match(instructions, /5 to 10 clusters/);
    assert.match(instructions, /same search intent/);
    assert.ok(!/[–—]/.test(instructions), 'no em or en dashes in the instructions');
  });

  it('says so when there are no keywords, questions or tracked prompts', () => {
    const { input } = buildGroupPrompt({ topic: 'x', countryName: 'United States' });
    assert.match(input, /Google keywords: none\. Choose each cluster keyword yourself\./);
    assert.match(input, /People also ask: none\./);
    assert.match(input, /Tracked prompts: none\./);
    assert.match(input, /User prompts: none\./);
  });

  it('is a strict schema named search_clusters with refs', () => {
    assert.equal(GROUP_SCHEMA.name, 'search_clusters');
    assert.equal(GROUP_SCHEMA.strict, true);
    const item = GROUP_SCHEMA.schema.properties.clusters.items;
    for (const k of ['keywordRefs', 'trackedRefs', 'keyword', 'prompts', 'fanout', 'page']) assert.ok(item.required.includes(k), k);
    const walk = (node) => {
      if (node && node.type === 'object') {
        assert.equal(node.additionalProperties, false);
        assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort());
        Object.values(node.properties).forEach(walk);
      }
      if (node && node.type === 'array') walk(node.items);
    };
    walk(GROUP_SCHEMA.schema);
  });
});

// ─── group: normalizeGrouping ───────────────────────────────────────────────

describe('normalizeGrouping', () => {
  const opts = { keywords: KEYWORDS, questions: QUESTIONS, tracked: TRACKED, userPrompts: [] };

  it('places refs once (first cluster in model order wins), drops unknown refs, reads refs leniently', () => {
    const parsed = {
      clusters: [
        gc('Pricing', 'crm pricing', { keywordRefs: ['k3', 'K004 | crm cost', 'q2', 'k99', 'x1', 7] }),
        gc('CRM basics', 'what is a crm', { isPillar: true, keywordRefs: ['k5', 'k6', 'q1', 'k3'], intent: 'informational', stage: 'learn' }),
        gc('Best CRM tools', 'best crm', { keywordRefs: ['k2', 'k1'] }),
      ],
    };
    const out = normalizeGrouping(parsed, opts);
    assert.equal(out.length, 3);
    assert.equal(out[0].name, 'CRM basics', 'the pillar moves first');
    assert.equal(out[0].id, 'c1');
    assert.equal(out[0].isPillar, true);
    const pricing = out.find((c) => c.name === 'Pricing');
    assert.deepEqual(pricing.keywords.map((k) => [k.keyword, k.source]), [['crm pricing', 'google'], ['crm cost', 'google'], ['How much does a CRM cost?', 'question']]);
    assert.ok(!out[0].keywords.some((k) => k.keyword === 'crm pricing'), 'k3 stays with the first cluster in model order');
    assert.deepEqual(out[0].keywords.map((k) => k.keyword), ['what is a crm', 'crm meaning', 'What does a CRM do?']);
    // Same fields as normalizeDiscovery, plus keywords and tracked.
    for (const k of ['id', 'name', 'summary', 'keyword', 'intent', 'stage', 'isPillar', 'prompts', 'fanout', 'page', 'evidence', 'keywordVolume', 'demand', 'keywords', 'tracked']) {
      assert.ok(Object.prototype.hasOwnProperty.call(pricing, k), k);
    }
    assert.equal(pricing.keywordVolume, 800);
    assert.deepEqual(pricing.keywords[0], { keyword: 'crm pricing', volume: 800, difficulty: 20, intent: 'commercial', cpc: 5, source: 'google' });
  });

  it('main keyword: the model\'s when it is in the cluster (KR spelling kept), else the highest volume, else a free matching keyword, else the model\'s own', () => {
    const parsed = {
      clusters: [
        gc('Overview', '  CRM   Software ', { isPillar: true, keywordRefs: ['k6', 'k1'] }),
        gc('Best tools', 'top crm apps', { keywordRefs: ['k4', 'k2'] }),
        gc('Setup', 'crm setup?', { keywordRefs: [] }),
        gc('Migration', 'crm data migration', { keywordRefs: [] }),
      ],
    };
    const out = normalizeGrouping(parsed, opts);
    const by = Object.fromEntries(out.map((c) => [c.name, c]));
    assert.equal(by.Overview.keyword, 'crm software');
    assert.deepEqual(by.Overview.keywords.map((k) => k.keyword), ['crm software', 'crm meaning']);
    assert.equal(by['Best tools'].keyword, 'best crm', 'highest volume of the cluster');
    assert.deepEqual(by['Best tools'].keywords.map((k) => k.keyword), ['best crm', 'crm cost']);
    assert.equal(by.Setup.keyword, 'crm setup', 'an unplaced input keyword equal to the model keyword is pulled in');
    assert.deepEqual(by.Setup.keywords.map((k) => k.keyword), ['crm setup']);
    assert.ok(!by.Setup.fanout.some((f) => f.query === 'crm setup'), 'the fan-out never repeats the main keyword');
    assert.equal(by.Migration.keyword, 'crm data migration', 'no keyword: the model\'s own, measured later');
    assert.deepEqual(by.Migration.keywords, []);
    assert.equal(by.Migration.keywordVolume, null);
  });

  it('places tracked prompts, drops a new prompt that copies one, and keeps a cluster held only by tracked prompts', () => {
    const parsed = {
      clusters: [
        gc('Choosing a CRM', 'best crm', {
          isPillar: true,
          keywordRefs: ['k2'],
          trackedRefs: ['t1', 't7'],
          prompts: ['Which CRM is best for a 5 person team?', 'What CRM should a two person bakery pick?'],
        }),
        gc('Moving data', 'crm import', { trackedRefs: [], prompts: ['how do I move my contacts into a CRM'] }),
        gc('Pricing', 'crm pricing', { keywordRefs: ['k3'], trackedRefs: ['t1'] }),
        gc('Basics', 'what is a crm', { keywordRefs: ['k5'] }),
      ],
    };
    const out = normalizeGrouping(parsed, opts);
    const by = Object.fromEntries(out.map((c) => [c.name, c]));
    assert.deepEqual(by['Choosing a CRM'].tracked.map((t) => t.promptId), ['p1']);
    assert.deepEqual(by['Choosing a CRM'].prompts, ['What CRM should a two person bakery pick?']);
    assert.ok(by['Moving data'], 'kept: it holds a tracked prompt the model copied');
    assert.deepEqual(by['Moving data'].prompts, []);
    assert.deepEqual(by['Moving data'].tracked.map((t) => t.promptId), ['p2']);
    assert.deepEqual(by.Pricing.tracked, [], 't1 is already placed');
    assert.equal(by['Choosing a CRM'].tracked[0], TRACKED[0], 'the tracked item as gathered');
  });

  it('keeps user prompts word for word in exactly one cluster', () => {
    const userPrompts = ['  What is the cheapest CRM for a florist?  ', 'can a crm send invoices'];
    const parsed = {
      clusters: [
        gc('Pricing', 'crm pricing', { prompts: ['what is the cheapest crm for a florist', 'Is a CRM worth paying for at 3 users?'] }),
        gc('Basics', 'what is a crm', { isPillar: true, prompts: ['What is the cheapest CRM for a florist?', 'What does a CRM actually do all day?'] }),
        gc('Tools', 'best crm'),
      ],
    };
    const out = normalizeGrouping(parsed, { ...opts, userPrompts });
    const all = out.flatMap((c) => c.prompts);
    assert.equal(all.filter((p) => p === 'What is the cheapest CRM for a florist?').length, 1);
    assert.ok(out.find((c) => c.name === 'Pricing').prompts.includes('What is the cheapest CRM for a florist?'));
    assert.ok(out[0].prompts.includes('can a crm send invoices'), 'an unplaced user prompt goes to the pillar');
  });

  it('works with no keywords at all (the model invents keyword and fan-out)', () => {
    const parsed = {
      clusters: [
        gc('Basics', 'what is a crm', { isPillar: true, keywordRefs: ['k1'] }),
        gc('Pricing', 'crm pricing'),
        gc('Tools', 'best crm'),
      ],
    };
    const out = normalizeGrouping(parsed, { keywords: [], questions: [], tracked: [] });
    assert.equal(out.length, 3);
    for (const c of out) {
      assert.deepEqual(c.keywords, []);
      assert.deepEqual(c.tracked, []);
      assert.ok(c.fanout.length >= 2);
    }
    assert.equal(out[0].keyword, 'what is a crm');
  });

  it('merges same-keyword clusters with their refs, caps at 10, and returns [] below 3', () => {
    const merged = normalizeGrouping({
      clusters: [
        gc('Pricing', 'crm pricing', { keywordRefs: ['k3'] }),
        gc('Prices', 'CRM pricing', { keywordRefs: ['k4'] }),
        gc('Basics', 'what is a crm', { keywordRefs: ['k5'] }),
        gc('Tools', 'best crm', { keywordRefs: ['k2'] }),
      ],
    }, opts);
    assert.equal(merged.length, 3);
    assert.deepEqual(merged.find((c) => c.name === 'Pricing').keywords.map((k) => k.keyword), ['crm pricing', 'crm cost']);

    const many = normalizeGrouping({ clusters: Array.from({ length: 14 }, (_, i) => gc(`Cluster ${i}`, `crm topic ${i}`)) }, opts);
    assert.equal(many.length, 10);
    assert.equal(many.filter((c) => c.isPillar).length, 1);

    assert.deepEqual(normalizeGrouping({ clusters: [gc('A one', 'a'), gc('B two', 'b')] }, opts), []);
    assert.deepEqual(normalizeGrouping(null, opts), []);
  });
});

// ─── group: groupClusters ───────────────────────────────────────────────────

function chatReply(parsed) {
  return jsonResponse({ choices: [{ message: { content: JSON.stringify(parsed) } }], usage: { prompt_tokens: 1000, completion_tokens: 2000 } });
}

const GOOD = {
  clusters: [
    gc('CRM basics', 'what is a crm', { isPillar: true, keywordRefs: ['k5', 'k6'] }),
    gc('Pricing', 'crm pricing', { keywordRefs: ['k3', 'k4'] }),
    gc('Best tools', 'best crm', { keywordRefs: ['k2', 'k1'], trackedRefs: ['t1'] }),
  ],
};

describe('groupClusters', () => {
  const args = { topic: 'crm', countryName: 'United States', keywords: KEYWORDS, questions: QUESTIONS, tracked: TRACKED, ctx: { workspaceId: 'w' } };

  it('AI_UNAVAILABLE without CHATGPT_API_KEY, no call', async () => {
    await assert.rejects(groupClusters(args), (err) => err.code === 'AI_UNAVAILABLE');
    assert.equal(fetchCalls.length, 0);
  });

  it('one chat call, strict schema, no web search; booked as ai_search_clusters', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    stubFetch(() => chatReply(GOOD));
    const out = await groupClusters(args);
    assert.equal(out.api, 'chat');
    assert.equal(out.clusters.length, 3);
    assert.equal(fetchCalls.length, 1);
    const [call] = fetchCalls;
    assert.equal(call.url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(call.body.response_format.type, 'json_schema');
    assert.equal(call.body.response_format.json_schema.name, 'search_clusters');
    assert.equal(call.body.max_completion_tokens, 12000);
    assert.equal(call.body.tools, undefined);
    assert.ok(!('temperature' in call.body));
    assert.match(call.body.messages[1].content, /k1 \| crm software/);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].api, 'chat');
    assert.equal(ledger[0].action, 'ai_search_clusters');
    assert.equal(ledger[0].model, out.model);
    assert.deepEqual(ledger[0].ctx, { workspaceId: 'w' });
  });

  it('retries once after an http error, a network error or too few clusters', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    for (const first of [jsonResponse({ error: 'rate' }, 429), new TypeError('socket'), chatReply({ clusters: [GOOD.clusters[0]] })]) {
      fetchCalls = [];
      const queue = [first, chatReply(GOOD)];
      stubFetch(() => { const next = queue.shift(); if (next instanceof Error) throw next; return next; });
      const out = await groupClusters(args);
      assert.equal(out.clusters.length, 3);
      assert.equal(fetchCalls.length, 2);
    }
  });

  it('DISCOVERY_FAILED when both attempts fail; DISCOVERY_EMPTY when they parse but give fewer than 3', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    stubFetch(() => jsonResponse({ error: 'down' }, 500));
    await assert.rejects(groupClusters(args), (err) => err.code === 'DISCOVERY_FAILED');
    assert.equal(fetchCalls.length, 2);

    fetchCalls = [];
    stubFetch(() => jsonResponse({ choices: [{ message: { content: 'not json' } }] }));
    await assert.rejects(groupClusters(args), (err) => err.code === 'DISCOVERY_FAILED');

    fetchCalls = [];
    ledger = [];
    stubFetch(() => chatReply({ clusters: [GOOD.clusters[0], GOOD.clusters[1]] }));
    await assert.rejects(groupClusters(args), (err) => err.code === 'DISCOVERY_EMPTY');
    assert.equal(fetchCalls.length, 2);
    assert.equal(ledger.length, 2, 'each 2xx is booked');
  });

  it('times out a hung call and retries; never logs user text', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    group.__test.setTimings({ chat: 30 });
    let n = 0;
    globalThis.fetch = (url, init) => {
      fetchCalls.push({ url });
      n++;
      if (n === 1) {
        return new Promise((_, reject) => {
          init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
      }
      return Promise.resolve(chatReply(GOOD));
    };
    const out = await groupClusters({ ...args, userPrompts: ['secret user prompt text'] });
    assert.equal(out.clusters.length, 3);
    assert.ok(warnings.some((w) => w.includes('timeout')));
    for (const w of warnings) {
      assert.ok(!w.includes('crm') && !w.includes('secret'), 'no topic or prompt text in logs');
    }
  });
});
