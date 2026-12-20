'use strict';

/**
 * UX/UI pass (kc/SPEC-ux.md, kc/AUDIT-ux.md) for Search Clusters, backend side.
 * No DB, no vendor: the runner's pipeline with stubbed stages and a stubbed
 * parent read; derive is pure.
 *
 *  - Issue 1: a "new" or "drill" run with no Google keywords and no questions
 *    fails NO_SEARCH_DATA before the group call (a drill's parent page
 *    keywords count as data; "more" never gathers).
 *  - Issue 10: topDomains merges host variants of one site, and the brand row
 *    is always there when the run has a brand.
 *  - Issue 11: inputs.keywordsPlaced / keywordsDropped and
 *    summary.answersChecked / answersCited / promptsUnchecked.
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const AiSearchClusterRun = require('../../src/models/AiSearchClusterRun');
const runner = require('../../src/services/aiSearchClusters/runner');
const derive = require('../../src/services/aiSearchClusters/derive');

const T = runner.__test;
const D = derive.__test;
const origFindOne = AiSearchClusterRun.findOne;
const PARENT_ID = 'b'.repeat(24);

afterEach(() => {
  AiSearchClusterRun.findOne = origFindOne;
  T.resetDeps();
});

const io = { write: async () => {}, assertAlive: () => {}, progress: () => {} };

function stubParent(parent) {
  AiSearchClusterRun.findOne = () => ({ select: () => ({ lean: async () => parent }) });
}

function stubStages(gathered) {
  const seen = { group: null };
  T.setDeps({
    gather: {
      gatherTracked: async () => [],
      gatherInputs: async () => gathered,
    },
    group: {
      groupClusters: async (args) => {
        seen.group = args;
        const n = args.count || 3;
        return {
          clusters: Array.from({ length: n }, (_, i) => ({
            name: `New ${i + 1}`, keyword: `new ${i + 1}`, isPillar: i === 0, prompts: [`best new ${i + 1}`], keywords: [],
          })),
        };
      },
    },
    demand: { enrichClusters: async ({ clusters }) => ({ clusters }), applyEnrich: (c) => c },
    evidence: { marketFor: () => null, checkClusters: async () => ({ answers: [], answeredEngines: [] }) },
  });
  return seen;
}

const baseRun = (extra = {}) => ({
  _id: 'e'.repeat(24),
  workspaceId: 'w'.repeat(24),
  topic: 'zqxv flarnbit kwozzle',
  countryCode: 'US',
  countryName: 'United States',
  languageName: 'English',
  tier: '',
  checkEngines: [],
  ...extra,
});

const EMPTY = { keywords: [], questions: [], tracked: [{ prompt: 'AceQuiz overview', evidence: null }], inputs: null };

describe('issue 1: NO_SEARCH_DATA', () => {
  it('serves plain copy for the code', () => {
    assert.deepEqual(runner.runError('NO_SEARCH_DATA'), {
      code: 'NO_SEARCH_DATA',
      message: 'We found no Google search data for this topic, so we did not build a plan. You were not charged. Try a broader or more common topic.',
    });
    assert.ok(!/[\u2013\u2014]/.test(runner.ERROR_COPY.NO_SEARCH_DATA), 'no en or em dashes');
  });

  it('a "new" run with no keywords and no questions fails before group, even with tracked prompts', async () => {
    const seen = stubStages(EMPTY);
    await assert.rejects(T.pipeline(baseRun(), io), (e) => e.code === 'NO_SEARCH_DATA');
    assert.equal(seen.group, null, 'no plan is built');
  });

  it('D8: when the keyword source failed, the run fails SEARCH_DATA_UNAVAILABLE and does not blame the topic', async () => {
    const seen = stubStages({ ...EMPTY, keywordsUnavailable: true });
    await assert.rejects(T.pipeline(baseRun(), io), (e) => e.code === 'SEARCH_DATA_UNAVAILABLE');
    assert.equal(seen.group, null, 'no plan is built');
    const err = runner.runError('SEARCH_DATA_UNAVAILABLE');
    assert.equal(err.code, 'SEARCH_DATA_UNAVAILABLE');
    assert.ok(/not available right now/.test(err.message));
    assert.ok(!/broader/.test(err.message));
    assert.ok(!/[\u2013\u2014]/.test(err.message), 'no en or em dashes');
  });

  it('D8: gather marks a missing keyword source as unavailable, an empty answer as not', async () => {
    const gather = require('../../src/services/aiSearchClusters/gather');
    const saved = process.env.DATAFORSEO_LOGIN;
    const savedPw = process.env.DATAFORSEO_PASSWORD;
    delete process.env.DATAFORSEO_LOGIN;
    delete process.env.DATAFORSEO_PASSWORD;
    try {
      const g = await gather.gatherInputs({ workspaceId: null, topic: 'crm for small business', countryCode: 'US', countryName: 'United States' });
      assert.equal(g.keywords.length, 0);
      assert.equal(g.keywordsUnavailable, true, 'no DataForSEO credentials: the source is unavailable');
    } finally {
      if (saved !== undefined) process.env.DATAFORSEO_LOGIN = saved;
      if (savedPw !== undefined) process.env.DATAFORSEO_PASSWORD = savedPw;
    }
  });

  it('a "new" run with questions only, or keywords only, still builds', async () => {
    stubStages({ keywords: [], questions: ['what is x?'], tracked: [], inputs: null });
    assert.equal((await T.pipeline(baseRun(), io)).clusters.length, 3);
    stubStages({ keywords: [{ keyword: 'x', volume: 10, source: 'google' }], questions: [], tracked: [], inputs: null });
    assert.equal((await T.pipeline(baseRun(), io)).clusters.length, 3);
  });

  it('a "drill" run is seeded by its parent page keywords; with none it fails NO_SEARCH_DATA', async () => {
    const parentPage = { id: 'c2', name: 'Page 2', keyword: 'page 2', keywords: [{ keyword: 'page 2', volume: 50, source: 'google' }] };
    stubParent({ _id: PARENT_ID, topic: 't', status: 'done', clusters: [parentPage] });
    const seen = stubStages({ keywords: [], questions: [], tracked: [], inputs: null });
    const out = await T.pipeline(baseRun({ mode: 'drill', parentRunId: PARENT_ID, parentClusterId: 'c2' }), io);
    assert.equal(out.clusters.length, 3);
    assert.deepEqual(seen.group.keywords.map((k) => k.keyword), ['page 2']);

    stubParent({ _id: PARENT_ID, topic: 't', status: 'done', clusters: [{ ...parentPage, keywords: [] }] });
    stubStages({ keywords: [], questions: [], tracked: [], inputs: null });
    await assert.rejects(
      T.pipeline(baseRun({ mode: 'drill', parentRunId: PARENT_ID, parentClusterId: 'c2' }), io),
      (e) => e.code === 'NO_SEARCH_DATA',
    );
  });
});

describe('issue 10: topDomains', () => {
  it('siteOf: registrable domain, brand TLDs, platforms, IPs', () => {
    assert.equal(D.siteOf('gemini.google'), 'google.com');
    assert.equal(D.siteOf('gemini.google.com'), 'google.com');
    assert.equal(D.siteOf('www.example.com'), 'example.com');
    assert.equal(D.siteOf('m.example.com'), 'example.com');
    assert.equal(D.siteOf('en.m.wikipedia.org'), 'wikipedia.org');
    assert.equal(D.siteOf('www.bbc.co.uk'), 'bbc.co.uk');
    assert.equal(D.siteOf('alice.github.io'), 'alice.github.io', 'every platform subdomain is its own site');
    assert.equal(D.siteOf('example.com.'), 'example.com');
    assert.equal(D.siteOf('10.0.0.3'), '10.0.0.3');
    assert.equal(D.siteOf('localhost'), 'localhost');
  });

  const ok = (urls, over = {}) => ({
    status: 'ok', reason: null, source: 'check', engine: 'chatgpt', prompt: 'p',
    citations: urls.map((url) => ({ url, domain: new URL(url).hostname.replace(/^www\./, '') })),
    brandCited: false, brandMentioned: false, aiSearches: [], checkedAt: null, ...over,
  });
  const cluster = (id, answers) => ({ id, name: `Page ${id}`, keyword: id, prompts: [], keywords: [], fanout: [], answers });

  it('merges host variants of one site into one row', () => {
    const run = {
      _id: 'a'.repeat(24), status: 'done', brandDomain: 'acequiz.ai',
      clusters: [
        cluster('c1', [ok(['https://gemini.google/a', 'https://www.quizlet.com/x'])]),
        cluster('c2', [ok(['https://gemini.google.com/b', 'https://m.quizlet.com/y'])]),
      ],
    };
    const top = derive.deriveRunView(run).topDomains;
    const google = top.find((d) => d.domain === 'google.com');
    assert.deepEqual({ clusters: google.clusters, citations: google.citations, pages: google.pages.length }, { clusters: 2, citations: 2, pages: 2 });
    const quizlet = top.find((d) => d.domain === 'quizlet.com');
    assert.deepEqual({ clusters: quizlet.clusters, citations: quizlet.citations }, { clusters: 2, citations: 2 });
    assert.ok(!top.some((d) => ['gemini.google', 'gemini.google.com', 'm.quizlet.com'].includes(d.domain)));
  });

  it('the brand row is always there with a brand: 0 when not cited, merged over its own subdomains', () => {
    const notCited = derive.deriveRunView({
      _id: 'a'.repeat(24), status: 'done', brandDomain: 'https://www.acequiz.ai/',
      clusters: [cluster('c1', [ok(['https://quizlet.com/x'])])],
    }).topDomains;
    assert.deepEqual(notCited.find((d) => d.isBrand), { domain: 'acequiz.ai', clusters: 0, citations: 0, isBrand: true, pages: [] });

    const cited = derive.deriveRunView({
      _id: 'a'.repeat(24), status: 'done', brandDomain: 'acequiz.ai',
      clusters: [cluster('c1', [ok(['https://blog.acequiz.ai/a', 'https://www.acequiz.ai/b'])]), cluster('c2', [ok(['https://acequiz.ai/c'])])],
    }).topDomains;
    const brandRows = cited.filter((d) => d.isBrand);
    assert.equal(brandRows.length, 1);
    assert.deepEqual({ domain: brandRows[0].domain, clusters: brandRows[0].clusters, citations: brandRows[0].citations }, { domain: 'acequiz.ai', clusters: 2, citations: 3 });

    const noBrand = derive.deriveRunView({ _id: 'a'.repeat(24), status: 'done', clusters: [cluster('c1', [ok(['https://quizlet.com/x'])])] }).topDomains;
    assert.ok(noBrand.every((d) => d.isBrand === false));
    assert.deepEqual(derive.deriveRunView({ _id: 'a'.repeat(24), status: 'queued' }).topDomains, [], 'no brand, no answers: empty');
  });
});

describe('issue 11: counts that explain the gaps', () => {
  const ans = (engine, prompt, cited, over = {}) => ({
    status: 'ok', reason: null, source: 'check', engine, prompt,
    citations: [{ url: cited ? 'https://acme.com/a' : 'https://other.com/a', domain: cited ? 'acme.com' : 'other.com' }],
    brandCited: cited, brandMentioned: false, aiSearches: [], checkedAt: null, ...over,
  });
  const kw = (keyword, source = 'google') => ({ keyword, volume: 10, difficulty: null, intent: null, cpc: null, source });

  const run = {
    _id: 'a'.repeat(24), status: 'done', mode: 'new', brandDomain: 'acme.com',
    inputs: { keywordSource: 'fresh', googleKeywords: 72, questions: 3, trackedPrompts: 1 },
    clusters: [
      {
        id: 'c1', name: 'A', keyword: 'a', isPillar: true,
        keywords: [kw('a'), kw('a b'), kw('what is a?', 'question'), kw('a made up', 'ai')],
        prompts: ['Best A tools', 'a for teams'],
        tracked: [{ promptId: 'p1', trackerId: 't1', prompt: 'tracked a' }],
        fanout: [],
        answers: [
          ans('chatgpt', 'best a tools', true), // matches "Best A tools" (case and spaces)
          ans('perplexity', 'Best A tools', false),
          { ...ans('ai_overview', 'tracked a', false), reason: 'no_answer' }, // no AI answer: not measured
          { ...ans('gemini', 'a for teams', false), status: 'failed' },
        ],
      },
      {
        id: 'c2', name: 'B', keyword: 'b',
        keywords: [kw('b'), kw('A')], // "A" repeats c1's keyword: one placed key
        prompts: ['b prompt'],
        tracked: [],
        fanout: [],
        answers: [ans('chatgpt', 'b prompt', false)],
      },
    ],
  };

  it('summary: answers checked and cited, prompts with no measured answer', () => {
    const s = derive.deriveRunView(run).summary;
    assert.equal(s.answersChecked, 3, 'readable answers only');
    assert.equal(s.answersCited, 1);
    // c1: "a for teams" (failed only) and "tracked a" (no AI answer) are unchecked; c2 answered.
    assert.equal(s.promptsUnchecked, 2);
    assert.equal(s.prompts + s.tracked, 4);
    assert.equal(s.checked, 2, 'clusters with a readable answer (unchanged)');
    assert.equal(derive.deriveRunView({ ...run, brandDomain: null }).summary.answersCited, 0, 'no brand: 0 cited');
  });

  it('inputs: keywords placed (= summary.keywords) and dropped (fetched minus placed)', () => {
    const view = derive.deriveRunView(run);
    // Placed: a, a b, what is a?, b (the "ai" row and the repeat do not count).
    assert.equal(view.inputs.keywordsPlaced, 4);
    assert.equal(view.inputs.keywordsPlaced, view.summary.keywords);
    assert.equal(view.inputs.keywordsDropped, 72 + 3 - 4);
    const failed = derive.deriveRunView({ ...run, status: 'failed', clusters: [] });
    assert.deepEqual([failed.inputs.keywordsPlaced, failed.inputs.keywordsDropped], [0, 0], 'no pages: nothing dropped yet');
  });

  it('a "more" run counts only its new pages against the pool it was offered', () => {
    const more = {
      ...run,
      mode: 'more',
      inputs: { keywordSource: 'cache', googleKeywords: 10, questions: 0, trackedPrompts: 0 },
      clusters: [
        { ...run.clusters[0], kept: true },
        { id: 'c3', name: 'New', keyword: 'n', kept: false, keywords: [kw('n1'), kw('n2'), kw('a')], prompts: [], tracked: [], fanout: [], answers: [] },
      ],
    };
    const view = derive.deriveRunView(more);
    assert.equal(view.inputs.keywordsPlaced, 5, 'all pages: a, a b, what is a?, n1, n2');
    assert.equal(view.inputs.keywordsDropped, 8, '10 offered, 2 placed in the new page');
  });

  it('a v2 run without inputs reads zeros', () => {
    assert.deepEqual(D.viewInputs(undefined), {
      keywordSource: 'none', keywordsFetchedAt: null, googleKeywords: 0, questions: 0, trackedPrompts: 0, keywordsPlaced: 0, keywordsDropped: 0,
    });
  });
});
