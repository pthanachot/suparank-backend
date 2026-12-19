/**
 * Report Builder v2 (data tokens and "Suggest highlights"):
 * tracker.baseline.engines, the per-engine counts at the last FULL scan
 * before the period, baked next to the baseline metrics. The builder uses it
 * to say "Gemini now names you" without reading a second snapshot.
 *
 * Same rules as the current tracker.engines roll-up: the carry-forward view
 * (each active prompt's latest delivered answer, here as it stood right
 * after the baseline scan), errored answers left out, ENGINE_ORDER then id,
 * merged across monitors. Review #22: an engine's row is kept only when it
 * answered exactly the same questions then as now, so "now names you" always
 * compares like with like; with no such engine the key stays absent. No
 * database: mongoose statics are monkey-patched like
 * tests/reportService.test.js.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const ReportSnapshot = require('../src/models/ReportSnapshot');
const Workspace = require('../src/models/Workspace');
const Content = require('../src/models/Content');
const AiTracker = require('../src/models/AiTracker');
const AiTrackerScan = require('../src/models/AiTrackerScan');
const AiTrackerPrompt = require('../src/models/AiTrackerPrompt');
const Site = require('../src/models/Site');
const GscPeriodStat = require('../src/models/GscPeriodStat');
const Opportunity = require('../src/models/Opportunity');
const outcomeService = require('../src/services/outcomeService');
const aiVisitReport = require('../src/services/aiVisitReportService');
const reportService = require('../src/services/reportService');

const { ObjectId } = mongoose.Types;

const PERIOD = '2026-06';
const PERIOD_START_ISO = '2026-06-01T00:00:00.000Z';

// ─── Pure roll-up ────────────────────────────────────────────────────

describe('_baselineEngines', () => {
  it('counts answers per engine, skips errored ones, sorts by the engine order', () => {
    const rows = reportService._baselineEngines({
      results: [
        { platforms: [
          { platformId: 'perplexity', mentioned: true, cited: true },
          { platformId: 'chatgpt', mentioned: true, cited: false },
          { platformId: 'gemini', mentioned: false, cited: false },
          { platformId: 'claude', mentioned: true, cited: true, error: 'timeout' },
        ] },
        { platforms: [
          { platformId: 'chatgpt', mentioned: false, cited: true },
          { platformId: 'grok', mentioned: true, cited: false },
          { platformId: 'gemini', mentioned: false, cited: false },
        ] },
      ],
    });
    assert.deepEqual(rows, [
      { platformId: 'chatgpt', prompts: 2, mentioned: 1, cited: 1 },
      { platformId: 'gemini', prompts: 2, mentioned: 0, cited: 0 },
      { platformId: 'perplexity', prompts: 1, mentioned: 1, cited: 1 },
      { platformId: 'grok', prompts: 1, mentioned: 1, cited: 0 },
    ]);
  });

  it('an engine whose every answer errored is absent, never a zero row', () => {
    const rows = reportService._baselineEngines({
      results: [{ platforms: [{ platformId: 'claude', error: 'outage' }, { platformId: 'gemini', mentioned: false }] }],
    });
    assert.deepEqual(rows.map((r) => r.platformId), ['gemini']);
  });

  it('is empty for an empty or malformed scan, never a throw', () => {
    assert.deepEqual(reportService._baselineEngines(null), []);
    assert.deepEqual(reportService._baselineEngines({}), []);
    assert.deepEqual(reportService._baselineEngines({ results: [null, { platforms: [null, { platformId: '' }, { platformId: 7 }] }] }), []);
  });
});

// ─── Through generateSnapshot ────────────────────────────────────────

const STUBBED = [
  [Workspace, 'findById'], [Content, 'countDocuments'], [Content, 'aggregate'], [Content, 'find'],
  [AiTracker, 'find'], [AiTrackerScan, 'countDocuments'], [AiTrackerScan, 'findOne'], [AiTrackerScan, 'find'],
  [AiTrackerPrompt, 'find'], [Site, 'find'], [GscPeriodStat, 'find'], [Opportunity, 'find'],
  [ReportSnapshot, 'find'], [ReportSnapshot, 'findOne'], [ReportSnapshot, 'findOneAndUpdate'],
  [outcomeService, 'getReportDeltas'], [aiVisitReport, 'aggregateForReport'],
];
const originals = new Map();
let state;

const chainOf = (resolve) => {
  const chain = { select: () => chain, sort: () => chain, limit: () => chain, lean: resolve };
  return chain;
};

function scan(completedAt, results) {
  return { _id: new ObjectId(), completedAt: new Date(completedAt), trigger: 'scheduled', status: 'ready', results, competitorResults: [] };
}

const P1 = new ObjectId();
const P2 = new ObjectId();
const P_PAUSED = new ObjectId();

beforeEach(() => {
  for (const [obj, key] of STUBBED) originals.set(`${obj.modelName || 'outcomeService'}.${key}`, obj[key]);
  state = {
    workspace: { _id: new ObjectId(), name: 'Acme', organizationId: new ObjectId() },
    trackers: [],
    latestByTracker: {},
    baselineByTracker: {},
    activeByTracker: {},
  };
  const fixtureScans = (key) => [state.latestByTracker[key], state.baselineByTracker[key]].filter(Boolean);

  Workspace.findById = () => chainOf(async () => state.workspace);
  Content.countDocuments = async () => 0;
  Content.aggregate = async () => [];
  Content.find = () => chainOf(async () => []);
  Opportunity.find = () => chainOf(async () => []);
  outcomeService.getReportDeltas = async () => [];
  aiVisitReport.aggregateForReport = async () => undefined; // no AI Visits site
  Site.find = () => chainOf(async () => []);
  GscPeriodStat.find = () => chainOf(async () => []);
  ReportSnapshot.find = () => chainOf(async () => []);
  ReportSnapshot.findOne = () => chainOf(async () => null);
  ReportSnapshot.findOneAndUpdate = async (filter, update) => ({
    _id: new ObjectId(),
    workspaceId: filter.workspaceId,
    period: filter.period,
    generatedAt: update.$set.generatedAt,
    data: update.$set.data,
  });

  AiTracker.find = () => chainOf(async () => state.trackers);
  AiTrackerScan.countDocuments = async () => 1;
  // findOne serves the latest scan (completedAt < period end) and the
  // baseline (completedAt < period START): disambiguate on the bound.
  AiTrackerScan.findOne = (query) =>
    chainOf(async () => {
      const key = String(query?.trackerId);
      const isBaseline = query?.completedAt?.$lt?.toISOString?.() === PERIOD_START_ISO;
      return (isBaseline ? state.baselineByTracker[key] : state.latestByTracker[key]) || null;
    });
  // View reads (no trigger filter) see the fixture history; the trend read
  // (trigger filter) has no in-period scans beyond the latest.
  AiTrackerScan.find = (query) =>
    chainOf(async () => {
      if (!query || query._id || 'trigger' in query) return [];
      const lt = query.completedAt?.$lt;
      const lte = query.completedAt?.$lte;
      const gte = query.completedAt?.$gte;
      return fixtureScans(String(query.trackerId))
        .filter((s) => (!lt || s.completedAt < lt) && (!lte || s.completedAt <= lte) && (!gte || s.completedAt >= gte))
        .sort((a, b) => b.completedAt - a.completedAt);
    });
  AiTrackerPrompt.find = (query) =>
    chainOf(async () => (state.activeByTracker[String(query?.trackerId)] || []).map((id) => ({ _id: String(id), lastScannedAt: null })));
});

afterEach(() => {
  for (const [obj, key] of STUBBED) obj[key] = originals.get(`${obj.modelName || 'outcomeService'}.${key}`);
});

const generate = () => reportService.generateSnapshot(state.workspace._id, PERIOD).then((s) => s.data);

function oneMonitor() {
  const t = new ObjectId();
  state.trackers = [{ _id: t, name: 'Main', domain: 'acme.com' }];
  state.activeByTracker[String(t)] = [P1, P2];
  state.latestByTracker[String(t)] = scan('2026-06-15T00:00:00Z', [
    { promptId: P1, prompt: 'best crm', platforms: [
      { platformId: 'chatgpt', mentioned: true, cited: true, position: 1 },
      { platformId: 'gemini', mentioned: true, cited: false, position: 2 },
      { platformId: 'claude', mentioned: false, cited: false },
    ] },
    { promptId: P2, prompt: 'crm for agencies', platforms: [
      { platformId: 'chatgpt', mentioned: false, cited: false },
      { platformId: 'gemini', mentioned: true, cited: false, position: 3 },
      { platformId: 'claude', mentioned: true, cited: false, position: 2 },
    ] },
  ]);
  state.baselineByTracker[String(t)] = scan('2026-05-20T00:00:00Z', [
    { promptId: P1, prompt: 'best crm', platforms: [
      { platformId: 'claude', mentioned: false, cited: false, error: 'timeout' },
      { platformId: 'gemini', mentioned: false, cited: false },
      { platformId: 'chatgpt', mentioned: true, cited: true, position: 1 },
    ] },
    { promptId: P2, prompt: 'crm for agencies', platforms: [
      { platformId: 'chatgpt', mentioned: false, cited: true },
      { platformId: 'gemini', mentioned: false, cited: false },
      { platformId: 'claude', mentioned: true, cited: false, position: 4 },
    ] },
    // A prompt paused since: never counted, exactly like the baseline metrics.
    { promptId: P_PAUSED, prompt: 'old question', platforms: [
      { platformId: 'gemini', mentioned: true, cited: true, position: 1 },
    ] },
  ]);
  return t;
}

/** Claude answers P1 at the baseline too (oneMonitor has it errored there). */
function claudeAnswersBoth(t) {
  state.baselineByTracker[String(t)].results[0].platforms[0] = { platformId: 'claude', mentioned: false, cited: false };
}

const counts = (rows) => rows.map(({ platformId, prompts, mentioned }) => ({ platformId, prompts, mentioned }));

describe('tracker.baseline.engines in a generated report', () => {
  it('bakes per-engine baseline counts over the active prompts', async () => {
    oneMonitor();
    const data = await generate();
    assert.ok(data.tracker.baseline, 'baseline present');
    assert.deepEqual(data.tracker.baseline.engines, [
      { platformId: 'chatgpt', prompts: 2, mentioned: 1, cited: 2 },
      { platformId: 'gemini', prompts: 2, mentioned: 0, cited: 0 },
    ]);
    // The existing baseline metrics are untouched and sit alongside.
    assert.equal(typeof data.tracker.baseline.visibility, 'number');
    assert.equal(new Date(data.tracker.baseline.scannedAt).toISOString(), '2026-05-20T00:00:00.000Z');
  });

  it('an engine that errored on a question at the baseline but answers it now is left out', async () => {
    oneMonitor();
    const data = await generate();
    // Claude answers both questions now, but only P2 at the baseline: 1 of 2
    // now against 1 of 1 then is not the same questions.
    assert.deepEqual(counts(data.tracker.engines).find((e) => e.platformId === 'claude'), { platformId: 'claude', prompts: 2, mentioned: 1 });
    assert.equal(data.tracker.baseline.engines.find((e) => e.platformId === 'claude'), undefined);
  });

  it('lists engines in the same order as the current tracker.engines', async () => {
    const t = oneMonitor();
    claudeAnswersBoth(t);
    const data = await generate();
    assert.deepEqual(
      data.tracker.baseline.engines.map((e) => e.platformId),
      data.tracker.engines.map((e) => e.platformId)
    );
    assert.deepEqual(data.tracker.baseline.engines.find((e) => e.platformId === 'claude'), { platformId: 'claude', prompts: 2, mentioned: 1, cited: 0 });
    // The builder's "now names you" rule reads exactly this pair: Gemini named
    // the brand in no baseline answer and names it now.
    const gemini = data.tracker.engines.find((e) => e.platformId === 'gemini');
    assert.equal(gemini.mentioned, 2);
    assert.equal(data.tracker.baseline.engines.find((e) => e.platformId === 'gemini').mentioned, 0);
  });

  it('merges across monitors, like the baseline metrics', async () => {
    const t1 = oneMonitor();
    const t2 = new ObjectId();
    const P3 = new ObjectId();
    state.trackers.push({ _id: t2, name: 'Shop', domain: 'shop.acme.com' });
    state.activeByTracker[String(t2)] = [P3];
    state.latestByTracker[String(t2)] = scan('2026-06-12T00:00:00Z', [
      { promptId: P3, prompt: 'crm pricing', platforms: [{ platformId: 'gemini', mentioned: true, cited: true, position: 1 }] },
    ]);
    state.baselineByTracker[String(t2)] = scan('2026-05-25T00:00:00Z', [
      { promptId: P3, prompt: 'crm pricing', platforms: [{ platformId: 'gemini', mentioned: true, cited: false, position: 2 }, { platformId: 'perplexity', mentioned: false, cited: false }] },
    ]);
    claudeAnswersBoth(t1);
    const data = await generate();
    // Perplexity answered P3 at the baseline but not now: left out. Gemini
    // answered the same three questions then and now, across both monitors.
    assert.deepEqual(data.tracker.baseline.engines, [
      { platformId: 'chatgpt', prompts: 2, mentioned: 1, cited: 2 },
      { platformId: 'gemini', prompts: 3, mentioned: 1, cited: 0 },
      { platformId: 'claude', prompts: 2, mentioned: 1, cited: 0 },
    ]);
  });

  it('a question added this month: no engine compares, so the key stays absent', async () => {
    const t = oneMonitor();
    claudeAnswersBoth(t);
    const P_NEW = new ObjectId();
    state.activeByTracker[String(t)].push(P_NEW);
    state.latestByTracker[String(t)].results.push({ promptId: P_NEW, prompt: 'crm with email sync', platforms: [
      { platformId: 'chatgpt', mentioned: true, cited: false, position: 2 },
      { platformId: 'gemini', mentioned: true, cited: false, position: 1 },
      { platformId: 'claude', mentioned: false, cited: false },
    ] });
    const data = await generate();
    assert.deepEqual(counts(data.tracker.engines).map((e) => e.prompts), [3, 3, 3]);
    // The baseline metrics stay; only the per-engine counts are left out.
    assert.ok(data.tracker.baseline, 'baseline present');
    assert.equal(data.tracker.baseline.engines, undefined);
  });

  it('no scan before the period: no baseline at all (old behavior kept)', async () => {
    const t = oneMonitor();
    delete state.baselineByTracker[String(t)];
    const data = await generate();
    assert.equal(data.tracker.baseline, undefined);
  });

  it('a baseline scan that answered none of the active prompts is no baseline', async () => {
    const t = oneMonitor();
    state.baselineByTracker[String(t)] = scan('2026-05-20T00:00:00Z', [
      { promptId: P_PAUSED, prompt: 'old question', platforms: [{ platformId: 'gemini', mentioned: true, cited: true }] },
    ]);
    const data = await generate();
    assert.equal(data.tracker.baseline, undefined);
  });

  it('crosses to the public payload unchanged (ids and counts only)', async () => {
    oneMonitor();
    const data = await generate();
    for (const e of data.tracker.baseline.engines) {
      assert.deepEqual(Object.keys(e).sort(), ['cited', 'mentioned', 'platformId', 'prompts']);
    }
  });
});

// ─── One scan history behind every read (review #22) ────────────────
//
// The reads above are served from two fixed scans. Here every read (the
// latest scan, the baseline, the trend, the current view and the view at
// the baseline) is answered from one list of scans, the way MongoDB would
// (an inclusion select returns only the fields it names), so cron scans
// that ask only the due prompts and refresh-only monitors behave as they do
// in production. Every read is logged in state.reads.

describe('tracker.baseline.engines compares like with like (review #22)', () => {
  const OPS = ['$lt', '$lte', '$gte'];
  const matches = (s, q = {}) => {
    if (q.trackerId && String(s.trackerId) !== String(q.trackerId)) return false;
    if (q.status && s.status !== q.status) return false;
    if (q.trigger && q.trigger.$ne !== undefined && s.trigger === q.trigger.$ne) return false;
    if (q._id && Array.isArray(q._id.$in) && !q._id.$in.map(String).includes(String(s._id))) return false;
    const c = q.completedAt || {};
    if (Object.keys(c).some((op) => !OPS.includes(op))) throw new Error(`test store: unsupported operator in ${JSON.stringify(c)}`);
    if (c.$lt && !(s.completedAt < c.$lt)) return false;
    if (c.$lte && !(s.completedAt <= c.$lte)) return false;
    if (c.$gte && !(s.completedAt >= c.$gte)) return false;
    return true;
  };
  // A copy per read: the service normalizes the scans it reads in place.
  const copy = (s) => JSON.parse(JSON.stringify(s), (k, v) => (k === 'completedAt' && v ? new Date(v) : v));
  // An inclusion select ('a b.c'): only those paths (and _id), like MongoDB.
  const pick = (v, paths) => {
    if (Array.isArray(v)) return v.map((x) => pick(x, paths));
    if (!v || typeof v !== 'object' || v instanceof Date) return v;
    const out = {};
    for (const [key] of paths) {
      if (key in out || !(key in v)) continue;
      const whole = paths.some((p) => p[0] === key && p.length === 1);
      out[key] = whole ? v[key] : pick(v[key], paths.filter((p) => p[0] === key).map((p) => p.slice(1)));
    }
    return out;
  };
  const project = (s, select) =>
    typeof select === 'string' && !/(^|\s)-/.test(select)
      ? pick(s, ['_id', ...select.trim().split(/\s+/)].map((p) => p.split('.')))
      : s;
  const read = (q, one = false) => {
    const entry = { q, one, select: null, sort: null, limit: null };
    state.reads.push(entry);
    const chain = {
      select: (p) => {
        entry.select = p;
        return chain;
      },
      sort: (s) => {
        entry.sort = s;
        return chain;
      },
      limit: (n) => {
        entry.limit = n;
        return chain;
      },
      lean: async () => {
        const rows = state.scans
          .filter((s) => matches(s, q))
          .sort((a, b) => b.completedAt - a.completedAt)
          .slice(0, one ? 1 : entry.limit ?? Infinity)
          .map((s) => project(copy(s), entry.select));
        return one ? rows[0] || null : rows;
      },
    };
    return chain;
  };

  beforeEach(() => {
    state.scans = [];
    state.reads = [];
    AiTrackerScan.find = (q) => read(q);
    AiTrackerScan.findOne = (q) => read(q, true);
    AiTrackerScan.countDocuments = async (q) => state.scans.filter((s) => matches(s, q)).length;
  });

  const run = (trackerId, at, trigger, results) => ({
    _id: new ObjectId(), trackerId, completedAt: new Date(at), trigger, status: 'ready', results, competitorResults: [],
  });
  const answers = (ids, engines) => ids.map((id) => ({
    promptId: id,
    prompt: `question ${id}`,
    platforms: engines.map(([platformId, names]) => ({ platformId, mentioned: names.has(String(id)), cited: false, position: names.has(String(id)) ? 2 : null })),
  }));
  const ids = (n) => Array.from({ length: n }, () => new ObjectId());

  it('a partial cron scan as the baseline: the view carried forward to it, not only the questions it asked', async () => {
    // 20 monthly and 4 weekly questions. The May 27 cron scan asked only the
    // 4 weekly ones; ChatGPT already named the brand in 6 monthly ones on May 5.
    const t = new ObjectId();
    const monthly = ids(20);
    const weekly = ids(4);
    const named = new Set(monthly.slice(0, 6).map(String));
    const asked = (list) => answers(list, [['chatgpt', named]]);
    state.trackers = [{ _id: t, name: 'Fernway', domain: 'fernwayoutdoor.com' }];
    state.activeByTracker[String(t)] = [...monthly, ...weekly];
    state.scans = [
      run(t, '2026-05-05T00:00:00Z', 'cron', asked([...monthly, ...weekly])),
      run(t, '2026-05-27T00:00:00Z', 'cron', asked(weekly)),
      run(t, '2026-06-03T00:00:00Z', 'cron', asked(weekly)),
      run(t, '2026-06-04T00:00:00Z', 'cron', asked(monthly)),
    ];
    const data = await generate();
    assert.deepEqual(counts(data.tracker.engines), [{ platformId: 'chatgpt', prompts: 24, mentioned: 6 }]);
    assert.equal(new Date(data.tracker.baseline.scannedAt).toISOString(), '2026-05-27T00:00:00.000Z');
    // 6 of 24 then, as now: ChatGPT does not "now name" the brand.
    assert.deepEqual(data.tracker.baseline.engines, [{ platformId: 'chatgpt', prompts: 24, mentioned: 6, cited: 0 }]);
  });

  it('a monitor added this month: the engines it answers are left out', async () => {
    // Main had a baseline; Shop was added in June, and ChatGPT names it in 6
    // of its 10 questions. Its answers land in the current ChatGPT row only.
    const main = new ObjectId();
    const shop = new ObjectId();
    const mainQs = ids(10);
    const shopQs = ids(10);
    const geminiNames = new Set(mainQs.slice(0, 2).map(String));
    state.trackers = [{ _id: main, name: 'Main', domain: 'acme.com' }, { _id: shop, name: 'Shop', domain: 'shop.acme.com' }];
    state.activeByTracker[String(main)] = mainQs;
    state.activeByTracker[String(shop)] = shopQs;
    const mainAnswers = () => answers(mainQs, [['chatgpt', new Set()], ['gemini', geminiNames]]);
    state.scans = [
      run(main, '2026-05-20T00:00:00Z', 'cron', mainAnswers()),
      run(main, '2026-06-15T00:00:00Z', 'cron', mainAnswers()),
      run(shop, '2026-06-16T00:00:00Z', 'manual', answers(shopQs, [['chatgpt', new Set(shopQs.slice(0, 6).map(String))]])),
    ];
    const data = await generate();
    assert.deepEqual(counts(data.tracker.engines), [
      { platformId: 'chatgpt', prompts: 20, mentioned: 6 },
      { platformId: 'gemini', prompts: 10, mentioned: 2 },
    ]);
    // ChatGPT's 0 of 10 then covered Main only: no ChatGPT row. Gemini
    // answered the same 10 Main questions then and now.
    assert.deepEqual(data.tracker.baseline.engines, [{ platformId: 'gemini', prompts: 10, mentioned: 2, cited: 0 }]);
  });

  it('a refresh-only monitor: its earlier runs carry forward to the baseline run', async () => {
    // Every run re-asks one question. The last run before June asked P3
    // only; ChatGPT had named the brand for P1 on May 3.
    const t = new ObjectId();
    const [p1, p2, p3] = ids(3);
    const yes = new Set([String(p1)]);
    state.trackers = [{ _id: t, name: 'Solo', domain: 'solo.io' }];
    state.activeByTracker[String(t)] = [p1, p2, p3];
    state.scans = [
      run(t, '2026-05-03T00:00:00Z', 'single', answers([p1], [['chatgpt', yes]])),
      run(t, '2026-05-10T00:00:00Z', 'single', answers([p2], [['chatgpt', yes]])),
      run(t, '2026-05-20T00:00:00Z', 'single', answers([p3], [['chatgpt', yes]])),
      run(t, '2026-06-05T00:00:00Z', 'single', answers([p1], [['chatgpt', yes]])),
    ];
    const data = await generate();
    assert.deepEqual(counts(data.tracker.engines), [{ platformId: 'chatgpt', prompts: 3, mentioned: 1 }]);
    assert.equal(new Date(data.tracker.baseline.scannedAt).toISOString(), '2026-05-20T00:00:00.000Z');
    assert.deepEqual(data.tracker.baseline.engines, [{ platformId: 'chatgpt', prompts: 3, mentioned: 1, cited: 0 }]);
  });

  it('the view stops at the baseline scan: a later refresh before the month is not counted', async () => {
    // The label says "at the May 20 scan", so a May 28 refresh is not in it.
    const t = new ObjectId();
    const [p1, p2] = ids(2);
    state.trackers = [{ _id: t, name: 'Main', domain: 'acme.com' }];
    state.activeByTracker[String(t)] = [p1, p2];
    state.scans = [
      run(t, '2026-05-20T00:00:00Z', 'cron', answers([p1, p2], [['gemini', new Set()]])),
      run(t, '2026-05-28T00:00:00Z', 'single', answers([p1], [['gemini', new Set([String(p1)])]])),
      run(t, '2026-06-15T00:00:00Z', 'cron', answers([p1, p2], [['gemini', new Set([String(p1)])]])),
    ];
    const data = await generate();
    assert.deepEqual(data.tracker.baseline.engines, [{ platformId: 'gemini', prompts: 2, mentioned: 0, cited: 0 }]);
  });

  // The current view's window starts at the oldest active prompt's
  // lastScannedAt (here June 20), and 14 June refreshes fill the 12 most
  // recent scans: only the window read reaching back finds May.
  function busyJune(t, prompts) {
    AiTrackerPrompt.find = (query) =>
      chainOf(async () => (state.activeByTracker[String(query?.trackerId)] || []).map((id) => ({ _id: String(id), lastScannedAt: new Date('2026-06-20T00:00:00Z') })));
    const [p1, , p3] = prompts;
    const names = new Set([String(p1)]);
    const refreshes = Array.from({ length: 14 }, (_, i) =>
      run(t, `2026-06-${String(2 + i).padStart(2, '0')}T00:00:00Z`, 'single', answers([p3], [['gemini', names]])));
    return [
      run(t, '2026-05-02T00:00:00Z', 'cron', answers(prompts, [['gemini', names]])),
      run(t, '2026-05-25T00:00:00Z', 'cron', answers([p3], [['gemini', names]])),
      ...refreshes,
    ];
  }

  it('the current window starts late in the month: the read still reaches the 90 days before the baseline scan', async () => {
    const t = new ObjectId();
    const qs = ids(3);
    state.trackers = [{ _id: t, name: 'Main', domain: 'acme.com' }];
    state.activeByTracker[String(t)] = qs;
    state.scans = [
      ...busyJune(t, qs),
      run(t, '2026-06-20T00:00:00Z', 'cron', answers(qs, [['gemini', new Set([String(qs[0])])]])),
    ];
    const data = await generate();
    assert.deepEqual(counts(data.tracker.engines), [{ platformId: 'gemini', prompts: 3, mentioned: 1 }]);
    assert.equal(new Date(data.tracker.baseline.scannedAt).toISOString(), '2026-05-25T00:00:00.000Z');
    // P3 from May 25, P1 and P2 carried from May 2.
    assert.deepEqual(data.tracker.baseline.engines, [{ platformId: 'gemini', prompts: 3, mentioned: 1, cited: 0 }]);
  });

  it('the wider read leaves the current view as it was', async () => {
    // P4 failed on every engine on June 20; its last delivered answer (May 2)
    // lies before the current window, so the current view leaves it out, as
    // before. The view at the baseline has it: not the same questions.
    const t = new ObjectId();
    const qs = ids(3);
    const p4 = new ObjectId();
    state.trackers = [{ _id: t, name: 'Main', domain: 'acme.com' }];
    state.activeByTracker[String(t)] = [...qs, p4];
    const june20 = run(t, '2026-06-20T00:00:00Z', 'cron', answers(qs, [['gemini', new Set([String(qs[0])])]]));
    june20.results.push({ promptId: p4, prompt: 'question 4', platforms: [{ platformId: 'gemini', error: 'timeout' }] });
    const history = busyJune(t, qs);
    history[0].results.push({ promptId: p4, prompt: 'question 4', platforms: [{ platformId: 'gemini', mentioned: true, cited: false, position: 1 }] });
    state.scans = [...history, june20];
    const data = await generate();
    assert.deepEqual(counts(data.tracker.engines), [{ platformId: 'gemini', prompts: 3, mentioned: 1 }]);
    assert.equal(data.tracker.promptsDetail.totalTracked, 3);
    assert.ok(data.tracker.baseline, 'baseline present');
    assert.equal(data.tracker.baseline.engines, undefined);
  });

  // ─── What the view reads cost (regression review, finding 14) ──────

  // Google surfaces (gsport): + noAnswer, so a "no AI answer" at the baseline
  // is not an answered question (_engineQuestions).
  const BASELINE_SELECT =
    'completedAt results.promptId results.platforms.platformId results.platforms.mentioned results.platforms.cited results.platforms.error results.platforms.noAnswer '
    // Tracker 2.0 (T4): a carried answer is not a delivery (promptDelivered).
    + 'results.platforms.carried';
  /** The view reads: no trigger filter, not the answers read by _id, not the
   *  trend's carry-forward read (UX audit review: its own metrics-projection
   *  read, one per monitor with trend points; see trendCarryReads). */
  const isCarryRead = (r) => r.select === reportService.SCAN_METRICS_PROJECTION;
  const viewReads = () => state.reads.filter((r) => !r.one && !('trigger' in r.q) && !r.q._id && !isCarryRead(r));
  const trendCarryReads = () => state.reads.filter((r) => !r.one && !('trigger' in r.q) && !r.q._id && isCarryRead(r));

  it('the current window is read from its own start; the baseline with one slim read of the 90 days before it', async () => {
    const t = new ObjectId();
    const qs = ids(3);
    state.trackers = [{ _id: t, name: 'Main', domain: 'acme.com' }];
    state.activeByTracker[String(t)] = qs;
    state.scans = [
      ...busyJune(t, qs),
      run(t, '2026-06-20T00:00:00Z', 'cron', answers(qs, [['gemini', new Set([String(qs[0])])]])),
    ];
    const data = await generate();
    assert.deepEqual(data.tracker.baseline.engines, [{ platformId: 'gemini', prompts: 3, mentioned: 1, cited: 0 }]);

    const reads = viewReads();
    assert.equal(reads.length, 3, 'window, the 12 most recent, the baseline');
    // The window starts at the oldest active prompt's lastScannedAt again,
    // never months back for the baseline.
    const windowRead = reads.find((r) => r.q.completedAt.$gte && r.q.completedAt.$lt);
    assert.deepEqual(windowRead.q.completedAt, { $gte: new Date('2026-06-20T00:00:00Z'), $lt: new Date('2026-07-01T00:00:00Z') });
    // The baseline read: May 25 back 90 days, inclusive of the scan itself,
    // newest first, capped like the window, only what engine counts use.
    const baseRead = reads.find((r) => r.q.completedAt.$lte);
    assert.ok(baseRead, 'one baseline read');
    assert.deepEqual(baseRead.q, {
      trackerId: t,
      status: 'ready',
      completedAt: { $gte: new Date('2026-02-24T00:00:00Z'), $lte: new Date('2026-05-25T00:00:00Z') },
    });
    assert.equal(baseRead.select, BASELINE_SELECT);
    assert.deepEqual(baseRead.sort, { completedAt: -1 });
    assert.equal(baseRead.limit, windowRead.limit);
    assert.equal(baseRead.limit, 500);
    // UX audit review (C2 parity): one carry-forward read for the trend,
    // from 35 days before the baseline scan, without answer text.
    const carry = trendCarryReads();
    assert.equal(carry.length, 1);
    assert.deepEqual(carry[0].q.completedAt, { $gte: new Date('2026-04-20T00:00:00Z'), $lt: new Date('2026-07-01T00:00:00Z') });
    assert.ok(!carry[0].select.includes('aiResponse'));
  });

  it('no baseline scan: no baseline read', async () => {
    const t = new ObjectId();
    const [p1, p2] = ids(2);
    state.trackers = [{ _id: t, name: 'Main', domain: 'acme.com' }];
    state.activeByTracker[String(t)] = [p1, p2];
    state.scans = [run(t, '2026-06-15T00:00:00Z', 'cron', answers([p1, p2], [['gemini', new Set([String(p1)])]]))];
    const data = await generate();
    assert.equal(data.tracker.baseline, undefined);
    assert.equal(viewReads().length, 2, 'window and the 12 most recent only');
    assert.ok(!state.reads.some((r) => r.q.completedAt && r.q.completedAt.$lte));
  });

  it('a prompt last answered long before the baseline still counts at the baseline when the recent scans carry it (unchanged)', async () => {
    // Monthly scans. P4 was last answered in January (every engine failed it
    // since). The current view carries it from the 12 most recent scans, and
    // so does the view at the May 10 baseline: the same 4 questions.
    const t = new ObjectId();
    const [p1, p2, p3, p4] = ids(4);
    state.trackers = [{ _id: t, name: 'Main', domain: 'acme.com' }];
    state.activeByTracker[String(t)] = [p1, p2, p3, p4];
    const month = (m, names) => {
      const s = run(t, `2026-0${m}-10T00:00:00Z`, 'cron', answers([p1, p2, p3, p4], [['chatgpt', new Set(names.map(String))]]));
      if (m > 1) s.results[3].platforms[0] = { platformId: 'chatgpt', error: 'timeout' };
      return s;
    };
    state.scans = [month(1, [p1, p4]), month(2, [p1]), month(3, [p1]), month(4, [p1]), month(5, [p1]), month(6, [p1, p2])];
    const data = await generate();
    assert.deepEqual(counts(data.tracker.engines), [{ platformId: 'chatgpt', prompts: 4, mentioned: 3 }]);
    assert.equal(new Date(data.tracker.baseline.scannedAt).toISOString(), '2026-05-10T00:00:00.000Z');
    assert.deepEqual(data.tracker.baseline.engines, [{ platformId: 'chatgpt', prompts: 4, mentioned: 2, cited: 0 }]);
  });

  it('every current number is the same whatever history lies behind the baseline', async () => {
    // Two stores that differ only in scans the current view never reads (before
    // the period, older than the 12 most recent, not the baseline scan): the
    // report is identical apart from baseline.engines, which reads them.
    const t = new ObjectId();
    const qs = ids(4);
    const named = (...list) => new Set(list.map((i) => String(qs[i])));
    state.trackers = [{ _id: t, name: 'Main', domain: 'acme.com', dismissedCompetitors: [] }];
    state.activeByTracker[String(t)] = qs;
    const withRanking = (s) => {
      for (const r of s.results) {
        for (const p of r.platforms) {
          p.brandRanking = [{ brandName: 'Acme', isTargetBrand: true, mentionCount: 1 }, { brandName: 'Rival', mentionCount: 2 }];
          p.citedUrls = ['https://rival.com/post'];
          p.aiResponse = 'Acme and Rival are both options.';
        }
      }
      return s;
    };
    const engines = (names) => [['chatgpt', names], ['gemini', names]];
    // Before the current window (it starts 90 days before July 1: April 2)
    // and after the 90 days before the May 25 baseline start (February 24).
    const old = [
      run(t, '2026-03-01T00:00:00Z', 'cron', answers(qs, engines(named(0, 1, 2)))),
      run(t, '2026-03-15T00:00:00Z', 'cron', answers(qs.slice(0, 2), engines(named(0, 1)))),
      run(t, '2026-03-25T00:00:00Z', 'cron', answers(qs.slice(0, 2), engines(named(1)))),
    ].map(withRanking);
    const kept = [
      run(t, '2026-05-25T00:00:00Z', 'cron', answers(qs.slice(0, 2), engines(named(0)))),
      ...Array.from({ length: 11 }, (_, i) =>
        run(t, `2026-06-${String(2 + i).padStart(2, '0')}T00:00:00Z`, i % 2 ? 'single' : 'cron', answers(qs.slice(i % 4, (i % 4) + 1), engines(named(i % 4))))),
      run(t, '2026-06-20T00:00:00Z', 'cron', answers(qs, engines(named(0, 2)))),
    ].map(withRanking);

    state.scans = [...old, ...kept];
    const full = await generate();
    state.scans = kept;
    state.reads = [];
    const pruned = await generate();

    assert.ok(full.tracker.baseline.engines, 'the full history compares at the baseline');
    assert.equal(pruned.tracker.baseline.engines, undefined, 'without it the baseline misses questions');
    const strip = (tracker) => {
      const c = JSON.parse(JSON.stringify(tracker));
      delete c.baseline.engines;
      return c;
    };
    assert.deepEqual(strip(pruned.tracker), strip(full.tracker));
    assert.ok(full.tracker.latest && full.tracker.engines.length > 0 && full.tracker.competitors.length > 0);
  });
});
