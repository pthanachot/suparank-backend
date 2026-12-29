'use strict';

/**
 * v4 modes (kc/SPEC-v4.md 3a / 3b) through the runner's pipeline, every
 * stage stubbed with __test.setDeps() and the parent read stubbed on the
 * model. No DB, no vendor.
 *
 *  - "more": keep / count, the 18-page cap, the rejected pages passed to the
 *    grouping call and dropped from the pool, a pool built from the parent's
 *    clusters when it has none (never a paid gather), ids that continue,
 *    kept answers preserved, settle at 10 + the answered engines.
 *  - "drill": the parent page keywords and questions reserved ahead of the
 *    caps with their sources, settle at 15 + the answered engines.
 *  - The check stage budget and its in-flight limit (review F5), no
 *    invented answer (F8), list and detail agree on brand citations (F2).
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const AiSearchClusterRun = require('../../src/models/AiSearchClusterRun');
const runner = require('../../src/services/aiSearchClusters/runner');
const controller = require('../../src/controllers/aiSearchClusterController');
const derive = require('../../src/services/aiSearchClusters/derive');
const group = require('../../src/services/aiSearchClusters/group');
const evidence = require('../../src/services/aiSearchClusters/evidence');
const scanEngine = require('../../src/services/aiTrackerScanEngine');

const T = runner.__test;
const origFindOne = AiSearchClusterRun.findOne;
const PARENT_ID = 'b'.repeat(24);
const realWarn = console.warn;

afterEach(() => {
  AiSearchClusterRun.findOne = origFindOne;
  T.resetDeps();
  console.warn = realWarn;
});

function stubParent(parent) {
  AiSearchClusterRun.findOne = () => ({ select: () => ({ lean: async () => parent }) });
}

const io = { write: async () => {}, assertAlive: () => {}, progress: () => {} };

const page = (n, extra = {}) => ({
  id: `c${n}`,
  name: `Page ${n}`,
  keyword: `page ${n}`,
  isPillar: n === 1,
  keywords: [
    { keyword: `page ${n}`, volume: 10 * n, difficulty: 5, intent: 'informational', cpc: 1, source: 'google' },
    { keyword: `page ${n} extra`, volume: 3, source: 'google' },
    { keyword: `how does page ${n} work?`, volume: null, source: 'question' },
  ],
  prompts: [`what is page ${n}`],
  answers: [],
  evidence: null,
  ...extra,
});
const pages = (n) => Array.from({ length: n }, (_, i) => page(i + 1));

const fresh = (n, prefix = 'New') => Array.from({ length: n }, (_, i) => ({
  name: `${prefix} ${i + 1}`,
  keyword: `${prefix.toLowerCase()} ${i + 1}`,
  isPillar: false,
  keywords: [{ keyword: `${prefix.toLowerCase()} ${i + 1}`, volume: 20, source: 'google' }],
  prompts: [`best ${prefix.toLowerCase()} ${i + 1}`],
}));

function stubStages({ group: groupFn, gatherInputs, checkClusters } = {}) {
  const seen = { group: null, enrich: null, gatherCalls: 0, check: null };
  T.setDeps({
    gather: {
      gatherTracked: async () => [],
      gatherInputs: async (args) => {
        seen.gatherCalls++;
        // One Google keyword: a "new" run with no search data fails NO_SEARCH_DATA (kc/SPEC-ux.md 1).
        return gatherInputs ? gatherInputs(args) : { keywords: [{ keyword: 'crm software', volume: 100, source: 'google' }], questions: [], tracked: [], inputs: null };
      },
    },
    group: {
      groupClusters: async (args) => {
        seen.group = args;
        return groupFn ? groupFn(args) : { clusters: fresh(args.count || 6) };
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
      checkClusters: async (args) => {
        seen.check = args;
        return checkClusters ? checkClusters(args) : { answers: args.clusters.map(() => []), answeredEngines: [] };
      },
    },
  });
  return seen;
}

const baseRun = (extra = {}) => ({
  _id: 'e'.repeat(24),
  workspaceId: 'w'.repeat(24),
  topic: 'crm software',
  countryCode: 'US',
  countryName: 'United States',
  languageName: 'English',
  tier: '',
  checkEngines: [],
  ...extra,
});

const okAnswer = (engine, cited, prompt = 'p') => ({
  status: 'ok', engine, source: 'check', prompt,
  citations: [{ url: cited ? 'https://acme.com/a' : 'https://other.com/a', domain: cited ? 'acme.com' : 'other.com' }],
  brandCited: cited,
});

describe('mode "more"', () => {
  const pool = { keywords: [{ keyword: 'pool one', volume: 9 }, { keyword: 'page 3', volume: 30 }, { keyword: 'page 1', volume: 10 }], questions: ['pool question?'] };

  it('asks for count new pages next to the kept ones and continues the ids', async () => {
    stubParent({ _id: PARENT_ID, topic: 'crm', status: 'done', clusters: pages(5), pool });
    const seen = stubStages();
    const out = await T.pipeline(baseRun({ mode: 'more', parentRunId: PARENT_ID, keepClusterIds: ['c1', 'c2'], moreCount: 3 }), io);
    assert.equal(seen.group.count, 3);
    assert.deepEqual(seen.group.exclude.map((e) => e.name), ['Page 1', 'Page 2']);
    assert.deepEqual(out.clusters.map((c) => c.id), ['c1', 'c2', 'c6', 'c7', 'c8']);
    assert.deepEqual(out.clusters.map((c) => c.kept), [true, true, false, false, false]);
    assert.equal(seen.enrich.length, 3, 'only new pages are enriched');
  });

  it('passes the unticked pages as rejected and drops their main keywords from the pool', async () => {
    stubParent({ _id: PARENT_ID, topic: 'crm', status: 'done', clusters: pages(4), pool });
    const seen = stubStages();
    await T.pipeline(baseRun({ mode: 'more', parentRunId: PARENT_ID, keepClusterIds: ['c1', 'c2'], moreCount: 2 }), io);
    assert.deepEqual(seen.group.rejected, [{ name: 'Page 3', keyword: 'page 3' }, { name: 'Page 4', keyword: 'page 4' }]);
    const kws = seen.group.keywords.map((k) => k.keyword);
    assert.ok(!kws.includes('page 3'), 'a rejected main keyword leaves the pool');
    assert.ok(!kws.includes('page 1'), 'a kept keyword leaves the pool');
    assert.ok(kws.includes('pool one'));
  });

  it('builds the pool from the parent clusters when the parent has none, with no paid gather', async () => {
    stubParent({ _id: PARENT_ID, topic: 'crm', status: 'done', clusters: pages(3) });
    const seen = stubStages({ gatherInputs: () => { throw new Error('mode more must never gather'); } });
    await T.pipeline(baseRun({ mode: 'more', parentRunId: PARENT_ID, keepClusterIds: ['c1'], moreCount: 2 }), io);
    assert.equal(seen.gatherCalls, 0);
    const kws = seen.group.keywords;
    // c2 / c3 main keywords are rejected; their other rows stay, with metrics.
    assert.deepEqual(kws.map((k) => k.keyword), ['page 2 extra', 'page 3 extra']);
    assert.equal(kws[0].volume, 3);
    assert.deepEqual(seen.group.questions, ['how does page 2 work?', 'how does page 3 work?']);
    const p = T.poolFromClusters(pages(2));
    assert.equal(p.keywords[0].volume, 10);
    assert.equal(p.keywords[0].difficulty, 5);
    assert.deepEqual(p.questions, ['how does page 1 work?', 'how does page 2 work?']);
  });

  it('keeps the kept pages answers and stores their summary evidence', async () => {
    const answers = [okAnswer('chatgpt', false), okAnswer('perplexity', true)];
    // An older parent stored the first ok answer as evidence.
    stubParent({ _id: PARENT_ID, topic: 'crm', status: 'done', clusters: [page(1, { answers, evidence: answers[0] }), page(2)], pool });
    stubStages();
    const out = await T.pipeline(baseRun({ mode: 'more', parentRunId: PARENT_ID, keepClusterIds: ['c1'], moreCount: 1, brandDomain: 'acme.com' }), io);
    const k = out.clusters.find((c) => c.id === 'c1');
    assert.equal(k.answers.length, 2);
    assert.equal(k.evidence.engine, 'perplexity');
    // The runs list (no clusters.answers) and the detail agree.
    const run = { _id: 'e'.repeat(24), status: 'done', brandDomain: 'acme.com', clusters: out.clusters };
    const listRow = { ...run, clusters: out.clusters.map(({ answers: _a, ...rest }) => rest) };
    assert.equal(derive.summarizeRun(listRow).brandCitedClusters, derive.summarizeRun(run).brandCitedClusters);
    assert.equal(derive.summarizeRun(run).brandCitedClusters, 1);
  });

  it('caps kept plus new pages at 18 before enrich and check', async () => {
    stubParent({ _id: PARENT_ID, topic: 'crm', status: 'done', clusters: pages(17), pool });
    const seen = stubStages({ group: () => ({ clusters: fresh(4) }) });
    const out = await T.pipeline(baseRun({ mode: 'more', parentRunId: PARENT_ID, keepClusterIds: pages(17).map((c) => c.id), moreCount: 4, checkEngines: ['chatgpt'] }), io);
    assert.equal(seen.group.count, 1);
    assert.equal(seen.enrich.length, 1);
    assert.equal(seen.check.clusters.length, 1);
    assert.equal(out.clusters.length, 18);
  });

  it('the controller refuses keep + count over 18 and meta serves maxPages', async () => {
    stubParent({ _id: PARENT_ID, topic: 'crm', countryCode: 'US', status: 'done', clusters: pages(18) });
    stubStages();
    const r = await controller.__test.readChildBody({ parentRunId: PARENT_ID, keepClusterIds: pages(15).map((c) => c.id), count: 4 }, { _id: 'w'.repeat(24) }, 'more');
    assert.equal(r.status, 400);
    assert.deepEqual([r.body.field, r.body.error], ['count', 'A map can hold up to 18 topics. Keep fewer topics or find fewer new ones.']);
    assert.equal(controller.MAX_MORE_PAGES, 18);
  });

  it('settles at 10 plus the engines that answered', () => {
    const run = { creditAmount: 25, mode: 'more', tier: '' };
    assert.equal(T.settleAmountOf(run, []), 10);
    assert.equal(T.settleAmountOf(run, ['chatgpt']), 15);
    assert.equal(T.settleAmountOf(run, ['chatgpt', 'perplexity']), 25);
  });
});

describe('group: rejected pages and count', () => {
  it('puts the rejected pages in the prompt and drops a new cluster that repeats one', () => {
    const { input } = group.buildGroupPrompt({ topic: 't', countryName: 'United States', exclude: [{ name: 'Kept', keyword: 'kept' }], rejected: [{ name: 'Gone', keyword: 'gone kw' }], count: 2 });
    assert.match(input, /Pages the user rejected \(do not recreate them\):\n1\. Gone \| gone kw/);
    const kws = [{ keyword: 'gone kw', volume: 5 }, { keyword: 'fresh a', volume: 5 }, { keyword: 'fresh b', volume: 5 }];
    const raw = (name, kw) => ({ name, summary: '', keyword: kw, keywordRefs: [], trackedRefs: [], intent: 'informational', stage: 'learn', isPillar: false, prompts: [`a long question about ${kw} today`], fanout: [], page: { format: 'guide', title: '', mustCover: [] } });
    const out = group.normalizeGrouping({ clusters: [raw('Gone', 'gone kw'), raw('Fresh A', 'fresh a'), raw('Fresh B', 'fresh b')] }, {
      keywords: kws, exclude: [{ name: 'Kept', keyword: 'kept' }], rejected: [{ name: 'Gone', keyword: 'gone kw' }], count: 2,
    });
    assert.deepEqual(out.map((c) => c.name), ['Fresh A', 'Fresh B']);
  });
});

describe('mode "drill"', () => {
  it('reserves the parent page keywords and questions ahead of the caps, sources kept', async () => {
    const gathered = Array.from({ length: 150 }, (_, i) => ({ keyword: `gathered ${i}`, volume: 100, source: 'google' }));
    const paa = Array.from({ length: 10 }, (_, i) => `gathered question ${i}?`);
    stubParent({
      _id: PARENT_ID, topic: 'crm', status: 'done',
      clusters: [page(4, {
        keywords: [
          { keyword: 'gathered 3', volume: 100, source: 'google' },
          { keyword: 'crm for dentists', volume: 40, source: 'google' },
          { keyword: 'crm prompt idea', volume: null, source: 'ai' },
          { keyword: 'is a crm worth it?', volume: null, source: 'question' },
        ],
      })],
    });
    const seen = stubStages({ gatherInputs: async () => ({ keywords: gathered, questions: paa, tracked: [], inputs: null }) });
    await T.pipeline(baseRun({ mode: 'drill', topic: 'crm for dentists', parentRunId: PARENT_ID, parentClusterId: 'c4' }), io);
    const kws = seen.group.keywords;
    assert.deepEqual(kws.slice(0, 2).map((k) => [k.keyword, k.source]), [['crm for dentists', 'google'], ['crm prompt idea', 'ai']]);
    assert.equal(kws.filter((k) => k.keyword === 'gathered 3').length, 1, 'deduped');
    assert.equal(seen.group.questions[0], 'is a crm worth it?');
    const pool = T.storedPool(kws, seen.group.questions);
    assert.ok(pool.keywords.some((k) => k.keyword === 'crm prompt idea' && k.source === 'ai'));
    assert.ok(pool.questions.includes('is a crm worth it?'));
  });

  it('settles at 15 plus the engines that answered', () => {
    const run = { creditAmount: 30, mode: 'drill', tier: '' };
    assert.equal(T.settleAmountOf(run, []), 15);
    assert.equal(T.settleAmountOf(run, ['perplexity']), 25);
  });
});

describe('check stage: no invented answer, a budget, a real concurrency limit', () => {
  it('a page no call was made for gets no answer (review F8)', async () => {
    stubStages({
      group: () => ({ clusters: fresh(4) }),
      // The engine went away: nothing was asked for any page.
      checkClusters: async ({ clusters }) => ({ answers: clusters.map(() => []), answeredEngines: [] }),
    });
    const out = await T.pipeline(baseRun({ mode: 'new', checkEngines: ['chatgpt'], brandDomain: 'acme.com' }), io);
    for (const c of out.clusters) {
      assert.deepEqual(c.answers, []);
      assert.equal(c.evidence, null);
    }
  });

  it('passes what is left of the run to the check stage (review F5)', async () => {
    const seen = stubStages({ group: () => ({ clusters: fresh(4) }) });
    await T.pipeline(baseRun({ mode: 'new', checkEngines: ['chatgpt'], startedAt: new Date(Date.now() - 9 * 60 * 1000) }), io);
    assert.ok(seen.check.budgetMs <= 31 * 1000 && seen.check.budgetMs >= 0, String(seen.check.budgetMs));
    assert.equal(T.checkBudgetMs({ startedAt: new Date(Date.now() - 20 * 60 * 1000) }), 0);
  });

  it('never has more than `concurrency` vendor calls in flight and stops at the budget', async () => {
    const savedFn = scanEngine.searchPerplexity;
    const savedKey = process.env.PERPLEXITY_API_KEY;
    process.env.PERPLEXITY_API_KEY = 'k';
    console.warn = () => {};
    let started = 0;
    let finish;
    const hang = new Promise((r) => { finish = r; });
    scanEngine.searchPerplexity = () => { started++; return hang; };
    try {
      const clusters = Array.from({ length: 6 }, (_, i) => ({ prompts: [`question ${i}`] }));
      const r = await evidence.checkClusters({ clusters, engines: ['perplexity'], concurrency: 2, deadlineMs: 20, budgetMs: 150 });
      assert.equal(started, 2, 'timed-out calls keep their slot');
      assert.equal(r.answers.flat().length, 6);
      assert.ok(r.answers.flat().every((a) => a.status === 'failed' && a.reason === 'timeout'));
      assert.deepEqual(r.answeredEngines, []);
    } finally {
      finish(null);
      scanEngine.searchPerplexity = savedFn;
      if (savedKey === undefined) delete process.env.PERPLEXITY_API_KEY;
      else process.env.PERPLEXITY_API_KEY = savedKey;
    }
  });
});
