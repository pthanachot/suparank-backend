'use strict';

/**
 * v4 review fixes (kc/SPEC-v4.md): the "more" page cap, aiCheck refusal on
 * more / drill, drill keywords surviving the 150-row caps, the stored
 * summary evidence, and answers that are not real. No DB: the parent read is
 * stubbed on the model; no vendor: every stage is a stub.
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const AiSearchClusterRun = require('../../src/models/AiSearchClusterRun');
const runner = require('../../src/services/aiSearchClusters/runner');
const controller = require('../../src/controllers/aiSearchClusterController');

const T = runner.__test;
const origFindOne = AiSearchClusterRun.findOne;
const PARENT_ID = 'a'.repeat(24);

function stubParent(parent) {
  AiSearchClusterRun.findOne = () => ({ select: () => ({ lean: async () => parent }) });
}

afterEach(() => {
  AiSearchClusterRun.findOne = origFindOne;
  T.resetDeps();
});

const io = { write: async () => {}, assertAlive: () => {}, progress: () => {} };

const page = (n, extra = {}) => ({
  id: `c${n}`,
  name: `Page ${n}`,
  keyword: `page ${n}`,
  isPillar: false,
  keywords: [{ keyword: `page ${n}`, volume: 10, source: 'google' }],
  prompts: [`what is page ${n}`],
  answers: [],
  evidence: null,
  ...extra,
});
const pages = (n) => Array.from({ length: n }, (_, i) => page(i + 1));

const fresh = (n) => Array.from({ length: n }, (_, i) => ({
  name: `New ${i + 1}`,
  keyword: `new ${i + 1}`,
  isPillar: false,
  keywords: [{ keyword: `new ${i + 1}`, volume: 20, source: 'google' }],
  prompts: [`best new ${i + 1}`],
}));

function stubStages({ group, gatherInputs, checkClusters } = {}) {
  const seen = { group: null, enrich: null };
  T.setDeps({
    gather: {
      gatherTracked: async () => [],
      // One Google keyword: a "new" run with no search data fails NO_SEARCH_DATA (kc/SPEC-ux.md 1).
      gatherInputs: gatherInputs || (async () => ({ keywords: [{ keyword: 'crm software', volume: 100, source: 'google' }], questions: [], tracked: [], inputs: null })),
    },
    group: {
      groupClusters: async (args) => {
        seen.group = args;
        return group ? group(args) : { clusters: fresh(args.count || 6) };
      },
    },
    demand: {
      enrichClusters: async ({ clusters }) => { seen.enrich = clusters; return { clusters }; },
      applyEnrich: (c) => c,
    },
    evidence: {
      marketFor: () => null,
      aiCheckAvailable: () => true,
      engineOptions: () => [
        { id: 'chatgpt', label: 'ChatGPT', credits: 5, available: true },
        { id: 'perplexity', label: 'Perplexity', credits: 10, available: true },
      ],
      checkClusters: checkClusters || (async ({ clusters }) => ({ answers: clusters.map(() => []), answeredEngines: [] })),
    },
  });
  return seen;
}

const baseRun = (extra = {}) => ({
  _id: 'f'.repeat(24),
  workspaceId: 'w'.repeat(24),
  topic: 'crm software',
  countryCode: 'US',
  countryName: 'United States',
  languageName: 'English',
  tier: 'pro',
  checkEngines: [],
  ...extra,
});

describe('readChildBody: kept plus new pages fit in one plan', () => {
  const ws = { _id: 'w'.repeat(24) };
  const parentWith = (n) => ({ _id: PARENT_ID, topic: 'crm', countryCode: 'US', status: 'done', clusters: pages(n) });

  it('refuses count when kept + count passes the cap, with the room left', async () => {
    stubParent(parentWith(18));
    stubStages();
    const ids = pages(16).map((c) => c.id);
    const r = await controller.__test.readChildBody({ parentRunId: PARENT_ID, keepClusterIds: ids, count: 3 }, ws, 'more');
    assert.equal(r.status, 400);
    assert.equal(r.body.field, 'count');
    assert.equal(r.body.error, 'A map can hold up to 18 topics. Keep fewer topics or find fewer new ones.');
  });

  it('refuses with field count when no room is left (owner decision)', async () => {
    stubParent(parentWith(18));
    stubStages();
    const r = await controller.__test.readChildBody({ parentRunId: PARENT_ID, keepClusterIds: pages(18).map((c) => c.id), count: 1 }, ws, 'more');
    assert.equal(r.status, 400);
    assert.equal(r.body.field, 'count');
    assert.equal(r.body.error, 'A map can hold up to 18 topics. Keep fewer topics or find fewer new ones.');
  });

  it('accepts a run that fits exactly', async () => {
    stubParent(parentWith(18));
    stubStages();
    const r = await controller.__test.readChildBody({ parentRunId: PARENT_ID, keepClusterIds: pages(10).map((c) => c.id), count: 8 }, ws, 'more');
    assert.ok(r.value, JSON.stringify(r));
    assert.equal(r.value.moreCount, 8);
    assert.equal(controller.MAX_MORE_PAGES, 18);
  });

  it('refuses aiCheck:true on more and drill when no engine can run it', async () => {
    stubParent(parentWith(3));
    stubStages();
    T.setDeps({ evidence: { aiCheckAvailable: () => false, engineOptions: () => [{ id: 'chatgpt', label: 'ChatGPT', credits: 5, available: false }] } });
    const more = await controller.__test.readChildBody({ parentRunId: PARENT_ID, keepClusterIds: ['c1'], count: 1, aiCheck: true }, ws, 'more');
    assert.equal(more.status, 400);
    assert.equal(more.body.field, 'aiCheck');
    const drill = await controller.__test.readChildBody({ parentRunId: PARENT_ID, parentClusterId: 'c1', aiCheck: true }, ws, 'drill');
    assert.equal(drill.status, 400);
    assert.equal(drill.body.field, 'aiCheck');
    const create = controller.__test.readCreateBody({ topic: 'crm software', countryCode: 'US', aiCheck: true, checkEngines: null });
    assert.equal(create.field, 'aiCheck');
  });
});

describe('pipeline "more": no paid new page is cut', () => {
  it('asks group for only the room left and keeps every new page', async () => {
    const parent = { _id: PARENT_ID, topic: 'crm', status: 'done', clusters: pages(16), pool: { keywords: [{ keyword: 'x', volume: 1 }], questions: [] } };
    stubParent(parent);
    const seen = stubStages();
    const out = await T.pipeline(baseRun({ mode: 'more', parentRunId: PARENT_ID, keepClusterIds: pages(16).map((c) => c.id), moreCount: 3 }), io);
    assert.equal(seen.group.count, 2);
    assert.equal(seen.enrich.length, 2);
    assert.equal(out.clusters.length, 18);
    assert.equal(out.clusters.filter((c) => !c.kept).length, 2);
  });

  it('fails refunded (DISCOVERY_EMPTY) before any paid stage when no room is left', async () => {
    const parent = { _id: PARENT_ID, topic: 'crm', status: 'done', clusters: pages(18), pool: { keywords: [{ keyword: 'x', volume: 1 }], questions: [] } };
    stubParent(parent);
    const seen = stubStages();
    await assert.rejects(
      T.pipeline(baseRun({ mode: 'more', parentRunId: PARENT_ID, keepClusterIds: pages(18).map((c) => c.id), moreCount: 1 }), io),
      (e) => e.code === 'DISCOVERY_EMPTY',
    );
    assert.equal(seen.group, null);
  });

  it('drops a stored skipped evidence from kept pages', async () => {
    const skipped = { status: 'skipped', reason: 'no_prompt', engine: 'chatgpt', source: 'check', citations: [] };
    const parent = { _id: PARENT_ID, topic: 'crm', status: 'done', clusters: [page(1, { evidence: skipped })], pool: { keywords: [{ keyword: 'x', volume: 1 }], questions: [] } };
    stubParent(parent);
    stubStages();
    const out = await T.pipeline(baseRun({ mode: 'more', parentRunId: PARENT_ID, keepClusterIds: ['c1'], moreCount: 1 }), io);
    const k = out.clusters.find((c) => c.id === 'c1');
    assert.deepEqual(k.answers, []);
  });
});

describe('pipeline "drill": the parent page keywords reach the model', () => {
  it('puts them first, ahead of 150 gathered rows, and keeps their source', async () => {
    const gathered = Array.from({ length: 150 }, (_, i) => ({ keyword: `gathered ${i}`, volume: 100, source: 'google' }));
    const paa = Array.from({ length: 10 }, (_, i) => `gathered question ${i}?`);
    const parent = {
      _id: PARENT_ID,
      topic: 'crm',
      status: 'done',
      clusters: [page(5, {
        keywords: [
          { keyword: 'crm pricing', volume: 50, source: 'google' },
          { keyword: 'crm pricing ai prompt', volume: null, source: 'ai' },
          { keyword: 'how much does crm cost?', volume: null, source: 'question' },
        ],
      })],
    };
    stubParent(parent);
    const seen = stubStages({ gatherInputs: async () => ({ keywords: gathered, questions: paa, tracked: [], inputs: null }) });
    await T.pipeline(baseRun({ mode: 'drill', topic: 'crm pricing', parentRunId: PARENT_ID, parentClusterId: 'c5' }), io);
    const kws = seen.group.keywords;
    assert.equal(kws[0].keyword, 'crm pricing');
    assert.equal(kws[1].keyword, 'crm pricing ai prompt');
    assert.equal(kws[1].source, 'ai');
    assert.equal(seen.group.questions[0], 'how much does crm cost?');
    const pool = T.storedPool(kws, seen.group.questions);
    assert.ok(pool.keywords.some((k) => k.keyword === 'crm pricing'), 'survives the pool cap');
  });
});

describe('stored evidence and missing answers', () => {
  it('summaryEvidence prefers a readable answer that cites the brand', () => {
    const a = { status: 'ok', engine: 'chatgpt', brandCited: false };
    const b = { status: 'ok', engine: 'perplexity', brandCited: true };
    const none = { status: 'ok', engine: 'ai_mode', reason: 'no_answer', brandCited: false };
    assert.equal(T.summaryEvidence([a, b]), b);
    assert.equal(T.summaryEvidence([none, a]), a);
    assert.equal(T.summaryEvidence([none]), null);
  });

  it('the live check stores the brand-citing answer as the summary evidence', async () => {
    stubStages({
      group: () => ({ clusters: fresh(6) }),
      checkClusters: async ({ clusters }) => ({
        answers: clusters.map((c) => [
          { status: 'ok', engine: 'chatgpt', prompt: c.prompts[0], citations: [{ url: 'https://x.com/a', domain: 'x.com' }], brandCited: false },
          { status: 'ok', engine: 'perplexity', prompt: c.prompts[0], citations: [{ url: 'https://acme.com/a', domain: 'acme.com' }], brandCited: true },
        ]),
        answeredEngines: ['chatgpt', 'perplexity'],
      }),
    });
    const out = await T.pipeline(baseRun({ mode: 'new', brandDomain: 'acme.com', checkEngines: ['chatgpt', 'perplexity'] }), io);
    for (const c of out.clusters) {
      assert.equal(c.answers.length, 2);
      assert.equal(c.evidence.engine, 'perplexity');
      assert.equal(c.evidence.brandCited, true);
    }
  });

  it('missingCheck says skipped / no_prompt when no call could be made', () => {
    assert.equal(T.missingCheck({ prompts: [] }, 'chatgpt').status, 'skipped');
    assert.equal(T.missingCheck({ prompts: [] }, 'chatgpt').reason, 'no_prompt');
    assert.equal(T.missingCheck({ prompts: ['p'] }, 'chatgpt').status, 'failed');
  });
});
