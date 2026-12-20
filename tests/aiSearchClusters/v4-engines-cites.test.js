/**
 * AI Search Clusters v4 (kc/SPEC-v4.md): engine pricing, engine availability,
 * the multi-engine live check, cited titles, topDomains pages, more / drill
 * read model, legacy run compat.
 *
 * No network and no database: every engine call is stubbed on the scanEngine
 * module object and restored after each test.
 *
 * Run: node --test tests/aiSearchClusters/v4-engines-cites.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const scanEngine = require('../../src/services/aiTrackerScanEngine');
const { resolveCredits } = require('../../src/config/creditRules');
const {
  CREDIT_COSTS, CLUSTER_CHECK_ENGINES, clusteringRunCredits, clusteringSettleCredits, clusteringRunEngines,
} = require('../../src/config/creditCosts');
const evidence = require('../../src/services/aiSearchClusters/evidence');
const derive = require('../../src/services/aiSearchClusters/derive');

const ENGINE_FNS = ['searchChatGPTScraper', 'searchGeminiScraper', 'searchPerplexity', 'searchGoogleAiMode', 'searchGoogleAiOverview', 'searchClaude', 'searchPlatform'];
const ENV_KEYS = ['DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'TRACKER_SCRAPER_ENGINES', 'TRACKER_GOOGLE_ENGINES', 'PERPLEXITY_API_KEY', 'ANTHROPIC_API_KEY'];
const ENGINE_PRICE = { chatgpt: 5, gemini: 5, perplexity: 10, ai_mode: 10, ai_overview: 10, claude: 20 };

const realFns = {};
const savedEnv = {};
const realWarn = console.warn;

function allOn() {
  process.env.DATAFORSEO_LOGIN = 'l';
  process.env.DATAFORSEO_PASSWORD = 'p';
  delete process.env.TRACKER_SCRAPER_ENGINES;
  delete process.env.TRACKER_GOOGLE_ENGINES;
  process.env.PERPLEXITY_API_KEY = 'k';
  process.env.ANTHROPIC_API_KEY = 'k';
}

beforeEach(() => {
  for (const f of ENGINE_FNS) realFns[f] = scanEngine[f];
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  scanEngine.searchPlatform = async () => { throw new Error('the provider chain must never be used'); };
  console.warn = () => {};
});

afterEach(() => {
  for (const f of ENGINE_FNS) scanEngine[f] = realFns[f];
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  console.warn = realWarn;
});

/** Every combination (subset) of the six engines. */
function subsets(list) {
  const out = [];
  for (let mask = 0; mask < (1 << list.length); mask++) out.push(list.filter((_, i) => mask & (1 << i)));
  return out;
}

// ─── Pricing ────────────────────────────────────────────────────────────────

describe('clusteringRun pricing (v4)', () => {
  it('has the table values', () => {
    const spec = CREDIT_COSTS.clusteringRun;
    assert.equal(spec.credits, 15);
    assert.equal(spec.moreCredits, 10);
    assert.deepEqual({ ...spec.engineCredits }, ENGINE_PRICE);
    assert.deepEqual(CLUSTER_CHECK_ENGINES, evidence.CHECK_ENGINES, 'one engine order');
  });

  it('every engine combination: base + the sum of the ticked engines, for every mode and tier', () => {
    for (const engines of subsets(evidence.CHECK_ENGINES)) {
      const extra = engines.reduce((n, e) => n + ENGINE_PRICE[e], 0);
      for (const tier of ['free', 'starter', 'pro', 'agency', undefined]) {
        assert.equal(resolveCredits('clusteringRun', { tier, mode: 'new', checkEngines: engines }), 15 + extra, `new ${engines}`);
        assert.equal(resolveCredits('clusteringRun', { tier, mode: 'drill', checkEngines: engines }), 15 + extra, `drill ${engines}`);
        assert.equal(resolveCredits('clusteringRun', { tier, mode: 'more', checkEngines: engines }), 10 + extra, `more ${engines}`);
      }
    }
    assert.equal(resolveCredits('clusteringRun', { checkEngines: evidence.CHECK_ENGINES }), 75, 'all six');
  });

  it('dedupes, ignores unknown ids, and keeps the v3 aiCheck compat', () => {
    assert.equal(resolveCredits('clusteringRun', { tier: 'pro' }), 15);
    assert.equal(resolveCredits('clusteringRun', { tier: 'free' }), 15);
    assert.equal(resolveCredits('clusteringRun', { aiCheck: true }), 20);
    assert.equal(resolveCredits('clusteringRun', { aiCheck: 'true' }), 15);
    assert.equal(resolveCredits('clusteringRun', { mode: 'more', aiCheck: true }), 15);
    assert.equal(resolveCredits('clusteringRun', { checkEngines: ['claude', 'claude', 'bogus', 7, null] }), 35);
    assert.equal(resolveCredits('clusteringRun', { aiCheck: true, checkEngines: [] }), 15, 'checkEngines wins over aiCheck');
    assert.equal(resolveCredits('clusteringRun', { mode: 'weird' }), 15);
    assert.deepEqual(clusteringRunEngines({ checkEngines: ['claude', 'chatgpt'] }), ['chatgpt', 'claude']);
    assert.equal(clusteringRunCredits(), 15);
  });

  it('settles base + the ticked engines that answered; never above the hold', () => {
    assert.equal(clusteringSettleCredits({ mode: 'new', checkEngines: ['chatgpt', 'claude'], answeredEngines: ['claude'] }), 35);
    assert.equal(clusteringSettleCredits({ mode: 'more', checkEngines: ['chatgpt', 'claude'], answeredEngines: [] }), 10);
    assert.equal(clusteringSettleCredits({ mode: 'drill', checkEngines: ['gemini'], answeredEngines: ['gemini', 'claude'] }), 20, 'an engine not ticked is never charged');
    assert.equal(clusteringSettleCredits({ aiCheck: true, answeredEngines: ['chatgpt'] }), 20, 'v3 compat');
    for (const ticked of subsets(evidence.CHECK_ENGINES)) {
      for (const answered of [[], ticked, evidence.CHECK_ENGINES, ticked.slice(0, 1)]) {
        const held = resolveCredits('clusteringRun', { checkEngines: ticked });
        const settled = clusteringSettleCredits({ checkEngines: ticked, answeredEngines: answered });
        assert.ok(settled <= held && settled >= 15);
      }
    }
  });
});

// ─── Engine availability ────────────────────────────────────────────────────

describe('engineOptions / engineAvailable', () => {
  it('lists the six engines in order with labels and credits, none available with no env', () => {
    const opts = evidence.engineOptions();
    assert.deepEqual(opts.map((o) => o.id), ['chatgpt', 'gemini', 'perplexity', 'ai_mode', 'ai_overview', 'claude']);
    assert.deepEqual(opts.map((o) => o.label), ['ChatGPT', 'Gemini', 'Perplexity', 'Google AI Mode', 'Google AI Overviews', 'Claude']);
    assert.deepEqual(opts.map((o) => o.credits), [5, 5, 10, 10, 10, 20]);
    assert.ok(opts.every((o) => o.available === false));
    assert.equal(evidence.aiCheckAvailable(), false);
  });

  it('follows each engine rule', () => {
    allOn();
    assert.ok(evidence.engineOptions().every((o) => o.available === true));
    assert.equal(evidence.aiCheckAvailable(), true);
    process.env.TRACKER_SCRAPER_ENGINES = 'gemini';
    assert.equal(evidence.engineAvailable('chatgpt'), false);
    assert.equal(evidence.aiCheckAvailable(), false);
    assert.equal(evidence.engineAvailable('gemini'), true);
    process.env.TRACKER_GOOGLE_ENGINES = 'off';
    assert.equal(evidence.engineAvailable('ai_mode'), false);
    assert.equal(evidence.engineAvailable('ai_overview'), false);
    delete process.env.TRACKER_GOOGLE_ENGINES;
    delete process.env.DATAFORSEO_PASSWORD;
    assert.deepEqual(evidence.engineOptions().filter((o) => o.available).map((o) => o.id), ['perplexity', 'claude']);
    delete process.env.PERPLEXITY_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    assert.equal(evidence.engineAvailable('perplexity'), false);
    assert.equal(evidence.engineAvailable('claude'), false);
    assert.equal(evidence.engineAvailable('bogus'), false);
  });
});

// ─── checkClusters ──────────────────────────────────────────────────────────

describe('checkClusters (v4, many engines)', () => {
  /** Stubs every engine; returns the call log. */
  function stubAll(behave = {}) {
    const calls = [];
    const make = (engine, fn) => async (prompt, ctx, opts) => {
      calls.push({ engine, prompt, ctx, opts, fn });
      if (behave[engine]) return behave[engine](prompt);
      return {
        answer: `Answer from ${engine}`,
        citations: [`https://${engine}.example.com/page`, 'https://acme.com/blog'],
        sources: [{ url: `https://${engine}.example.com/page`, title: `${engine} page title` }],
        fanoutQueries: ['crm acme'],
      };
    };
    scanEngine.searchChatGPTScraper = make('chatgpt', 'searchChatGPTScraper');
    scanEngine.searchGeminiScraper = make('gemini', 'searchGeminiScraper');
    scanEngine.searchPerplexity = make('perplexity', 'searchPerplexity');
    scanEngine.searchGoogleAiMode = make('ai_mode', 'searchGoogleAiMode');
    scanEngine.searchGoogleAiOverview = make('ai_overview', 'searchGoogleAiOverview');
    scanEngine.searchClaude = make('claude', 'searchClaude');
    return calls;
  }

  it('asks each ticked engine once per page, in engine order, with titles, source check', async () => {
    allOn();
    const calls = stubAll();
    const market = { locationCode: 2826, languageCode: 'en' };
    const { answers, answeredEngines } = await evidence.checkClusters({
      clusters: [{ id: 'c1', prompts: ['first prompt', 'second'] }, { id: 'c2', prompts: ['other prompt'] }],
      engines: ['claude', 'chatgpt', 'ai_mode', 'chatgpt', 'bogus'],
      brandDomain: 'acme.com', market, ctx: { runId: 'r1' },
    });
    assert.equal(calls.length, 6, '2 pages x 3 engines, one call each');
    assert.deepEqual(answers.map((a) => a.map((e) => e.engine)), [['chatgpt', 'ai_mode', 'claude'], ['chatgpt', 'ai_mode', 'claude']]);
    assert.deepEqual(answeredEngines, ['chatgpt', 'ai_mode', 'claude']);
    assert.ok(calls.every((c) => c.prompt === 'first prompt' || c.prompt === 'other prompt'), 'the first prompt only');
    assert.deepEqual(calls.find((c) => c.engine === 'chatgpt').opts, { market });
    assert.deepEqual(calls.find((c) => c.engine === 'ai_mode').opts, { market });
    const ev = answers[0][0];
    assert.equal(ev.source, 'check');
    assert.equal(ev.status, 'ok');
    assert.equal(ev.prompt, 'first prompt');
    assert.equal(ev.brandCited, true);
    assert.deepEqual(ev.citations[0], { url: 'https://chatgpt.example.com/page', domain: 'chatgpt.example.com', title: 'chatgpt page title' });
    assert.deepEqual(ev.citations[1], { url: 'https://acme.com/blog', domain: 'acme.com', title: null });
    assert.deepEqual(ev.aiSearches, ['crm acme'], 'ChatGPT searches kept');
    assert.deepEqual(answers[0][2].aiSearches, [], 'only ChatGPT reports real searches');
    assert.equal(typeof ev.checkedAt, 'string');
    for (const key of ['status', 'reason', 'source', 'engine', 'prompt', 'citations', 'brandCited', 'brandMentioned', 'aiSearches', 'checkedAt']) {
      assert.ok(key in ev, key);
    }
  });

  it('skips an engine for a page that already has a tracker answer for THAT engine', async () => {
    allOn();
    const calls = stubAll();
    const trackerAnswer = { status: 'ok', source: 'tracker', engine: 'chatgpt', prompt: 'tracked', citations: [] };
    const { answers } = await evidence.checkClusters({
      clusters: [
        { id: 'c1', prompts: ['p1'], answers: [trackerAnswer] },
        { id: 'c2', prompts: ['p2'], evidence: { ...trackerAnswer, engine: 'gemini' } },
        { id: 'c3', prompts: ['p3'], answers: [{ ...trackerAnswer, status: 'failed' }] },
        { id: 'c4', prompts: ['p4'], answers: [{ ...trackerAnswer, source: 'check' }] },
      ],
      engines: ['chatgpt', 'gemini'],
    });
    assert.deepEqual(answers.map((a) => a.map((e) => e.engine)), [['gemini'], ['chatgpt'], ['chatgpt', 'gemini'], ['chatgpt', 'gemini']]);
    assert.equal(calls.length, 6);
  });

  it('uses the single engine function, never searchPlatform; skips unavailable engines', async () => {
    process.env.PERPLEXITY_API_KEY = 'k';
    const calls = stubAll();
    const { answers, answeredEngines } = await evidence.checkClusters({ clusters: [{ prompts: ['p'] }], engines: ['chatgpt', 'perplexity', 'claude'] });
    assert.deepEqual(calls.map((c) => c.fn), ['searchPerplexity']);
    assert.deepEqual(answers[0].map((e) => e.engine), ['perplexity']);
    assert.deepEqual(answeredEngines, ['perplexity']);
  });

  it('Google "no AI answer" is an ok measurement (reason no_answer) and counts as answered', async () => {
    allOn();
    stubAll({ ai_overview: () => ({ noAnswer: true, answer: '', citations: [] }) });
    const { answers, answeredEngines } = await evidence.checkClusters({ clusters: [{ prompts: ['p'] }], engines: ['ai_overview'], brandDomain: 'acme.com' });
    assert.deepEqual([answers[0][0].status, answers[0][0].reason, answers[0][0].source], ['ok', 'no_answer', 'check']);
    assert.deepEqual(answers[0][0].citations, []);
    assert.deepEqual(answeredEngines, ['ai_overview']);
  });

  it('a timeout or error is failed (no message), never retried, and not answered', async () => {
    allOn();
    const calls = stubAll({
      chatgpt: () => new Promise(() => {}),
      claude: () => { throw new Error('vendor secret'); },
    });
    const { answers, answeredEngines } = await evidence.checkClusters({ clusters: [{ prompts: ['p'] }], engines: ['chatgpt', 'claude'], deadlineMs: 20 });
    assert.deepEqual(answers[0].map((e) => [e.engine, e.status, e.reason, e.source]), [['chatgpt', 'failed', 'timeout', 'check'], ['claude', 'failed', 'error', 'check']]);
    assert.deepEqual(answeredEngines, []);
    assert.equal(calls.length, 2, 'no retry');
    assert.ok(!JSON.stringify(answers).includes('secret'));
  });

  it('respects the overall concurrency and reports progress per call; max 10 pages; empty prompt asks nothing', async () => {
    allOn();
    let inFlight = 0;
    let peak = 0;
    const slow = async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return { answer: '', citations: [] };
    };
    stubAll({ chatgpt: slow, gemini: slow });
    const progress = [];
    const clusters = Array.from({ length: 12 }, (_, i) => ({ prompts: [`p${i}`] }));
    clusters[1] = { prompts: [] };
    const { answers } = await evidence.checkClusters({ clusters, engines: ['chatgpt', 'gemini'], concurrency: 4, onProgress: (d, t) => progress.push([d, t]) });
    assert.equal(answers.length, 10);
    assert.deepEqual(answers[1], []);
    assert.equal(peak, 4);
    assert.equal(progress.length, 18);
    assert.deepEqual(progress[progress.length - 1], [18, 18]);
  });

  it('never throws on bad input', async () => {
    assert.deepEqual(await evidence.checkClusters(), { answers: [], answeredEngines: [] });
    assert.deepEqual(await evidence.checkClusters({ clusters: [{ prompts: ['p'] }], engines: 'chatgpt' }), { answers: [[]], answeredEngines: [] });
  });
});

describe('buildEvidence titles', () => {
  it('reads titles from sources, annotations and object citations, matched by URL', () => {
    const ev = evidence.buildEvidence({
      answer: '',
      citations: ['https://www.a.com/x?utm_source=openai', { url: 'https://b.com/y', title: '  B   title ' }, 'https://c.com/z', 'https://d.com/'],
      sources: [{ url: 'https://www.a.com/x?utm_source=openai', title: 'A title' }],
      annotations: [{ url: 'https://c.com/z', title: 'C title' }, { url: 'https://d.com/', title: '' }],
    }, { engine: 'chatgpt', prompt: 'p' });
    assert.deepEqual(ev.citations.map((c) => c.title), ['A title', 'B title', 'C title', null]);
  });
});

// ─── derive ─────────────────────────────────────────────────────────────────

function ok(engine, urls, extra = {}) {
  return {
    status: 'ok', reason: null, source: 'check', engine, prompt: `${engine} prompt`,
    citations: urls.map((u) => (typeof u === 'string' ? { url: u, domain: new URL(u).hostname.replace(/^www\./, '') } : u)),
    brandCited: false, brandMentioned: false, aiSearches: [], checkedAt: '2026-12-20T10:00:00.000Z', ...extra,
  };
}

function cluster(id, over = {}) {
  return {
    id, name: `Page ${id}`, summary: '', keyword: `kw ${id}`, keywordVolume: 100, intent: 'informational', stage: 'learn',
    isPillar: false, keywords: [], prompts: [`prompt ${id}`], tracked: [], fanout: [], page: { format: 'guide', title: 't', mustCover: [] },
    evidence: null, demand: 100, ...over,
  };
}

const RUN_ID = '6765a1b2c3d4e5f6a7b8c9d0';

function baseRun(over = {}) {
  return {
    _id: RUN_ID, topic: 'CRM', countryCode: 'US', countryName: 'United States', status: 'done', stage: 'done',
    createdAt: '2026-12-20T09:00:00.000Z', finishedAt: null, brandDomain: 'acme.com', clusters: [], ...over,
  };
}

describe('deriveRunView v4', () => {
  it('answers, evidence, opportunity and summary over ALL answers', () => {
    const tracker = ok('perplexity', ['https://g2.com/a'], { source: 'tracker', prompt: 'tracked prompt' });
    const run = baseRun({
      checkEngines: ['claude', 'chatgpt'],
      clusters: [
        // covered: one of several answers cites the brand
        cluster('c1', { answers: [ok('claude', ['https://acme.com/x'], { brandCited: true }), ok('chatgpt', ['https://g2.com/a']), tracker] }),
        // gap: ok answers, none cites
        cluster('c2', { answers: [ok('chatgpt', ['https://g2.com/b', 'https://g2.com/a'], { aiSearches: ['crm pricing'] })] }),
        // unchecked: only a Google no-answer and a failure
        cluster('c3', { answers: [{ ...ok('ai_mode', []), reason: 'no_answer' }, { ...ok('chatgpt', []), status: 'failed', reason: 'timeout' }] }),
        // no answers at all
        cluster('c4', { answers: [] }),
      ],
    });
    const view = derive.deriveRunView(run);
    const byId = Object.fromEntries(view.clusters.map((c) => [c.id, c]));
    assert.deepEqual(byId.c1.answers.map((a) => [a.source, a.engine]), [['tracker', 'perplexity'], ['check', 'chatgpt'], ['check', 'claude']], 'tracker first, then engine order');
    assert.equal(byId.c1.evidence.source, 'tracker', 'evidence = first ok answer');
    assert.equal(byId.c1.opportunity, 'covered');
    assert.equal(byId.c2.opportunity, 'gap');
    assert.equal(byId.c3.opportunity, 'unchecked');
    assert.equal(byId.c3.evidence.engine, 'chatgpt', 'no readable answer: the first answer in engine order');
    assert.equal(byId.c4.evidence, null);
    assert.deepEqual(byId.c4.answers, []);
    assert.equal(view.summary.checked, 2);
    assert.equal(view.summary.brandCited, 1);
    assert.equal(view.summary.aiSearches, 1);
    assert.deepEqual(view.checkEngines, ['chatgpt', 'claude']);
    assert.equal(view.aiCheck, true);
    assert.equal(view.engine, 'chatgpt');
  });

  it('topDomains: pages per domain over all answers, titles, clusters, engines, prompts (max 3), max 10 pages', () => {
    const t = (url, title) => ({ url, domain: new URL(url).hostname, title });
    const many = Array.from({ length: 12 }, (_, i) => `https://big.com/p${i}`);
    const run = baseRun({
      clusters: [
        cluster('c1', { answers: [
          ok('chatgpt', [t('https://g2.com/a', null)], { prompt: 'p one' }),
          ok('claude', [t('https://g2.com/a', 'G2 page A'), 'https://acme.com/'], { prompt: 'p two', brandCited: true }),
        ] }),
        cluster('c2', { answers: [
          ok('gemini', [t('https://g2.com/a', 'Other title'), 'https://g2.com/b'], { prompt: 'p three' }),
          ok('ai_mode', ['https://g2.com/a'], { prompt: 'p four' }),
          { ...ok('perplexity', ['https://ignored.com/x']), status: 'failed' },
        ] }),
        cluster('c3', { answers: [ok('chatgpt', many, { prompt: 'p big' })] }),
      ],
    });
    const view = derive.deriveRunView(run);
    const g2 = view.topDomains.find((d) => d.domain === 'g2.com');
    assert.deepEqual({ ...g2, pages: undefined }, { domain: 'g2.com', clusters: 2, citations: 5, isBrand: false, pages: undefined });
    assert.deepEqual(g2.pages[0], {
      url: 'https://g2.com/a', title: 'G2 page A', citations: 4,
      clusters: [{ id: 'c1', name: 'Page c1' }, { id: 'c2', name: 'Page c2' }],
      engines: ['chatgpt', 'gemini', 'ai_mode', 'claude'],
      prompts: ['p one', 'p two', 'p three'],
    });
    assert.deepEqual(g2.pages[1].url, 'https://g2.com/b');
    assert.equal(view.topDomains.find((d) => d.domain === 'big.com').pages.length, 10, 'max 10 pages');
    assert.ok(!view.topDomains.some((d) => d.domain === 'ignored.com'), 'failed answers do not count');
    assert.equal(view.topDomains.find((d) => d.domain === 'acme.com').isBrand, true);
    assert.equal(view.topDomains[0].domain, 'g2.com', 'ordering: clusters first');
  });

  it('more / drill fields: parent, children newest first, drills per cluster, kept, moreCount, mode', () => {
    const run = baseRun({
      mode: 'more', parentRunId: { toHexString: () => 'a'.repeat(24) }, parentClusterId: null, moreCount: 3,
      checkEngines: [],
      clusters: [cluster('c1', { kept: true }), cluster('c2')],
    });
    const children = [
      { _id: 'b'.repeat(24), mode: 'drill', status: 'done', topic: 'inside c1', parentClusterId: 'c1', createdAt: new Date('2026-12-20T11:00:00Z'), clusters: [{ x: 1 }] },
      { _id: 'c'.repeat(24), mode: 'more', status: 'running', topic: 'CRM', parentClusterId: null, createdAt: '2026-12-20T12:00:00Z' },
      { _id: 'd'.repeat(24), mode: 'drill', status: 'failed', topic: 'again c1', parentClusterId: 'c1', createdAt: '2026-12-20T13:00:00Z' },
      null,
    ];
    const parent = { runId: 'a'.repeat(24), topic: 'CRM', clusterId: null, clusterName: null };
    const view = derive.deriveRunView(run, { parent, children });
    assert.equal(view.mode, 'more');
    assert.equal(view.parentRunId, 'a'.repeat(24));
    assert.equal(view.parentClusterId, null);
    assert.equal(view.moreCount, 3);
    assert.deepEqual(view.parent, parent);
    assert.deepEqual(view.children.map((c) => c.runId), ['d'.repeat(24), 'c'.repeat(24), 'b'.repeat(24)]);
    assert.deepEqual(Object.keys(view.children[0]).sort(), ['createdAt', 'mode', 'parentClusterId', 'runId', 'status', 'topic']);
    const c1 = view.clusters.find((c) => c.id === 'c1');
    assert.equal(c1.kept, true);
    assert.deepEqual(c1.drills, [
      { runId: 'd'.repeat(24), status: 'failed', createdAt: '2026-12-20T13:00:00.000Z' },
      { runId: 'b'.repeat(24), status: 'done', createdAt: '2026-12-20T11:00:00.000Z' },
    ]);
    assert.deepEqual(view.clusters.find((c) => c.id === 'c2').drills, []);
    assert.deepEqual(view.checkEngines, []);
    assert.equal(view.aiCheck, false);
    assert.equal(view.engine, null);

    const drill = derive.deriveRunView(baseRun({ mode: 'drill', parentRunId: 'a'.repeat(24), parentClusterId: 'c4' }), { parent: { runId: 'a'.repeat(24), topic: 'CRM', clusterId: 'c4', clusterName: 'Pricing' } });
    assert.deepEqual([drill.mode, drill.parentClusterId, drill.parent.clusterName, drill.moreCount], ['drill', 'c4', 'Pricing', null]);
    assert.deepEqual(derive.deriveRunView(baseRun()).children, [], 'no extras');
    assert.equal(derive.deriveRunView(baseRun({ mode: 'bogus' })).mode, 'new');
  });

  it('RunSummary carries mode, parentRunId, parentClusterId', () => {
    const s = derive.summarizeRun(baseRun({ mode: 'drill', parentRunId: 'a'.repeat(24), parentClusterId: 'c2' }));
    assert.deepEqual([s.mode, s.parentRunId, s.parentClusterId], ['drill', 'a'.repeat(24), 'c2']);
    assert.deepEqual([derive.summarizeRun(baseRun()).mode, derive.summarizeRun(baseRun()).parentRunId], ['new', null]);
  });

  it('legacy runs: v3 evidence becomes answers, aiCheck maps to chatgpt, skipped evidence is no answer', () => {
    const run = baseRun({
      aiCheck: true, engine: 'chatgpt',
      clusters: [
        cluster('c1', { evidence: ok('chatgpt', ['https://acme.com/'], { brandCited: true }) }),
        cluster('c2', { evidence: { status: 'skipped', reason: 'not_requested', source: 'check', engine: null, prompt: 'p', citations: [] } }),
        cluster('c3', { evidence: { ...ok('chatgpt', []), status: 'failed', reason: 'error' } }),
      ],
    });
    const view = derive.deriveRunView(run);
    const byId = Object.fromEntries(view.clusters.map((c) => [c.id, c]));
    assert.equal(byId.c1.answers.length, 1);
    assert.equal(byId.c1.opportunity, 'covered');
    assert.deepEqual(byId.c2.answers, []);
    assert.equal(byId.c2.evidence.status, 'skipped', 'the stored evidence is still served');
    assert.equal(byId.c3.answers[0].status, 'failed');
    assert.deepEqual(view.checkEngines, ['chatgpt']);
    assert.equal(byId.c1.answers[0].citations[0].title, null, 'old citations read with title null');
    assert.ok(view.topDomains.every((d) => Array.isArray(d.pages)));
    assert.equal(byId.c1.kept, false);
  });
});
