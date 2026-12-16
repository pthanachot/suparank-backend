/**
 * AI Tracker Retest 4, low fixes (lane L5): the Client Report.
 *
 *  1. Quote cleaner (_cleanAnswerText): a prose link holding "|" keeps its
 *     text; a bare URL with parentheses goes whole; "5 * 6 = 30" keeps its
 *     "*"; "Monday CRM (monday.com)" keeps the brand's own domain while a
 *     citation chip "(g2.com)" still goes.
 *  2. A monitor whose only runs are single refreshes counts and charts every
 *     run (the dashboard's loadDashboardScans fallback), carried forward.
 *  3. Trend points and the baseline count competitor totals the way the
 *     dashboard does (review sites and integration partners out).
 *
 * The real generateSnapshot runs over an in-memory scan store that filters,
 * sorts, limits and drops the answer text like the real projections.
 *
 * Run: node --test tests/lowL5ClientReport.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const reportService = require('../src/services/reportService');
const outcomeService = require('../src/services/outcomeService');
const aiVisitReport = require('../src/services/aiVisitReportService');
const ReportSnapshot = require('../src/models/ReportSnapshot');
const Workspace = require('../src/models/Workspace');
const Content = require('../src/models/Content');
const AiTracker = require('../src/models/AiTracker');
const AiTrackerPrompt = require('../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../src/models/AiTrackerScan');
const Site = require('../src/models/Site');
const GscPeriodStat = require('../src/models/GscPeriodStat');
const Opportunity = require('../src/models/Opportunity');

const { ObjectId } = mongoose.Types;
const clean = reportService._cleanAnswerText;

// ─── 1. Quote cleaner ──────────────────────────────────────────────

describe('L5: quote cleaner keeps prose, drops sources', () => {
  it('a prose link with "|" keeps its text mid-sentence', () => {
    assert.equal(
      clean('Pipedrive is the [CRM | sales tool](https://www.pipedrive.com/) teams love.'),
      'Pipedrive is the CRM | sales tool teams love.'
    );
  });
  it('a page-title link still goes: chip, end of sentence, or the site named last', () => {
    assert.equal(clean('Pipedrive is popular ([Pipedrive Reviews 2026 | G2](https://www.g2.com/products/pipedrive/reviews)).'), 'Pipedrive is popular.');
    assert.equal(clean('Pipedrive is popular [Pipedrive Reviews 2026 | G2](https://www.g2.com/products/pipedrive/reviews).'), 'Pipedrive is popular.');
    assert.equal(clean('Read [Pipedrive Reviews 2026 | G2](https://www.g2.com/products/pipedrive/reviews) before you buy.'), 'Read before you buy.');
    assert.equal(clean('- [Pipedrive Reviews 2026 | G2](https://www.g2.com/products/pipedrive/reviews)'), '');
  });
  it('a URL holding parentheses goes whole, bare or in parentheses', () => {
    assert.equal(
      clean('Wikipedia (https://en.wikipedia.org/wiki/Pipedrive_(software)) says it was founded in 2010.'),
      'Wikipedia says it was founded in 2010.'
    );
    assert.equal(clean('See https://en.wikipedia.org/wiki/Pipedrive_(software) for the history.'), 'See for the history.');
    assert.equal(clean('Pricing is on https://www.pipedrive.com/en/pricing.'), 'Pricing is on.');
  });
  it('arithmetic keeps its "*"; emphasis and a stray "*" still go', () => {
    assert.equal(clean('5 * 6 = 30, so 5 seats cost (5 * 6) a month.'), '5 * 6 = 30, so 5 seats cost (5 * 6) a month.');
    assert.equal(clean('It is **cloud-based** and *easy* to set up.'), 'It is cloud-based and easy to set up.');
    assert.equal(clean('Pipedrive * is easy.'), 'Pipedrive is easy.');
  });
  it('keeps a brand\'s own domain after its name; drops citation-chip domains', () => {
    assert.equal(clean('Try Monday CRM (monday.com) for pipelines.'), 'Try Monday CRM (monday.com) for pipelines.');
    assert.equal(clean('HubSpot (hubspot.com) and Zoho CRM (zoho.com) are options.'), 'HubSpot (hubspot.com) and Zoho CRM (zoho.com) are options.');
    assert.equal(clean('Pipedrive is popular (g2.com) with sales teams.'), 'Pipedrive is popular with sales teams.');
    assert.equal(clean('Pipedrive (g2.com, capterra.com) leads.'), 'Pipedrive leads.');
    assert.equal(clean('Monday CRM (monday.com/crm/pricing) costs less.'), 'Monday CRM costs less.');
    assert.equal(clean('Pipedrive (Pipedrive Reviews 2026 | G2) is good.'), 'Pipedrive is good.');
  });
  it('is stable on text it already cleaned', () => {
    const once = clean('Try Monday CRM (monday.com), 5 * 6 = 30, the [CRM | sales tool](https://www.pipedrive.com/) teams love.');
    assert.equal(clean(once), once);
  });
});

// ─── In-memory store (filter, sort, limit, answer text dropped) ───────

const same = (a, b) => (a == null && b == null) || (a != null && b != null && String(a) === String(b));
const isPlain = (v) => v && typeof v === 'object' && !(v instanceof Date) && !(v instanceof ObjectId) && !Array.isArray(v);
function matchValue(v, cond) {
  if (isPlain(cond) && Object.keys(cond).every((k) => k.startsWith('$'))) {
    return Object.entries(cond).every(([op, arg]) => {
      if (op === '$ne') return !same(v, arg);
      if (op === '$gte') return v != null && v >= arg;
      if (op === '$lt') return v != null && v < arg;
      // The view at the baseline reads up to the baseline scan, inclusive.
      if (op === '$lte') return v != null && v <= arg;
      if (op === '$in') return arg.some((a) => same(v, a));
      throw new Error(`test store: unsupported operator ${op}`);
    });
  }
  return same(v, cond);
}
const matches = (doc, q) => Object.entries(q || {}).every(([k, c]) => matchValue(doc[k], c));
const clone = (v) => (v instanceof Date ? new Date(v) : v instanceof ObjectId ? v : Array.isArray(v) ? v.map(clone)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v);
function project(doc, proj) {
  const out = clone(doc);
  const keepText = typeof proj === 'string' ? proj.includes('aiResponse') : !(proj && proj['results.platforms.aiResponse'] === 0);
  if (proj && !keepText) for (const r of out.results || []) for (const p of r.platforms || []) delete p.aiResponse;
  return out;
}
function chain(rows, { one = false } = {}) {
  let sort = null; let limit = null; let proj = null;
  const c = {
    sort: (s) => { sort = s; return c; },
    limit: (n) => { limit = n; return c; },
    select: (p) => { proj = p; return c; },
    lean: async () => {
      let out = [...rows];
      if (sort) { const [[k, d]] = Object.entries(sort); out.sort((a, b) => (a[k] < b[k] ? -d : a[k] > b[k] ? d : 0)); }
      if (limit != null) out = out.slice(0, limit);
      out = out.map((x) => project(x, proj));
      return one ? out[0] || null : out;
    },
  };
  return c;
}
const fixed = (value) => { const c = { select: () => c, sort: () => c, limit: () => c, lean: async () => value }; return c; };

// ─── Fixture: a Pipedrive monitor (generic data, no real ids) ──────

const PERIOD = '2026-12';
const WS = new ObjectId();
const TRACKER = new ObjectId();
const P1 = new ObjectId();
const P2 = new ObjectId();

function plat(mentioned, ranking, aiResponse) {
  return { platformId: 'chatgpt', mentioned, cited: false, position: mentioned ? 1 : null, sentimentScore: mentioned ? 70 : null, brandRanking: ranking, aiResponse, error: false };
}
const own = { brandName: 'Pipedrive', mentionCount: 2, isTargetBrand: true };
const hub = { brandName: 'HubSpot', mentionCount: 2, isTargetBrand: false };

function run(iso, trigger, promptIds, { mentioned = true, compRows = null } = {}) {
  return {
    _id: new ObjectId(), trackerId: TRACKER, status: 'ready', trigger, completedAt: new Date(iso),
    results: promptIds.map((pid) => ({ promptId: pid, prompt: 'best crm', platforms: [plat(mentioned, mentioned ? [own, hub] : [hub], 'Pipedrive and HubSpot are CRMs.')] })),
    competitorResults: compRows || [
      { name: 'pipedrive', isOwn: true, mentions: mentioned ? 2 * promptIds.length : 0 },
      { name: 'HubSpot', mentions: 2 * promptIds.length },
    ],
  };
}

let store;
const saved = [];
const STUBS = [[Workspace, 'findById'], [Content, 'countDocuments'], [Content, 'aggregate'], [Content, 'find'], [AiTracker, 'find'],
  [AiTrackerPrompt, 'find'], [AiTrackerScan, 'find'], [AiTrackerScan, 'findOne'], [AiTrackerScan, 'countDocuments'], [Site, 'find'],
  [GscPeriodStat, 'find'], [Opportunity, 'find'], [ReportSnapshot, 'findOne'], [ReportSnapshot, 'findOneAndUpdate'], [outcomeService, 'getReportDeltas'],
  [aiVisitReport, 'aggregateForReport']];

beforeEach(() => {
  for (const [o, k] of STUBS) saved.push([o, k, o[k]]);
  store = { scans: [], prompts: [
    { _id: P1, trackerId: TRACKER, active: true, locked: false, lastScannedAt: new Date('2026-12-05T09:00:00Z') },
    { _id: P2, trackerId: TRACKER, active: true, locked: false, lastScannedAt: new Date('2026-12-06T09:00:00Z') },
  ] };
  Workspace.findById = () => fixed({ _id: WS, name: 'My Workspace', organizationId: null });
  Content.countDocuments = async () => 0;
  Content.aggregate = async () => [];
  Content.find = () => fixed([]);
  AiTracker.find = () => fixed([{ _id: TRACKER, name: 'Pipedrive AI Visibility', domain: 'pipedrive.com', dismissedCompetitors: [] }]);
  AiTrackerPrompt.find = (q) => chain(store.prompts.filter((d) => matches(d, q)));
  AiTrackerScan.find = (q) => chain(store.scans.filter((d) => matches(d, q)));
  AiTrackerScan.findOne = (q) => chain(store.scans.filter((d) => matches(d, q)), { one: true });
  AiTrackerScan.countDocuments = async (q) => store.scans.filter((d) => matches(d, q)).length;
  Site.find = () => fixed([]);
  GscPeriodStat.find = () => ({ lean: async () => [] });
  Opportunity.find = () => fixed([]);
  ReportSnapshot.findOne = () => fixed(null);
  ReportSnapshot.findOneAndUpdate = async (filter, update) => ({ data: clone(update.$set.data) });
  outcomeService.getReportDeltas = async () => [];
  aiVisitReport.aggregateForReport = async () => undefined; // no AI Visits site
});
afterEach(() => { while (saved.length) { const [o, k, v] = saved.pop(); o[k] = v; } });

async function tracker() {
  const snap = await reportService.generateSnapshot(WS, PERIOD);
  return snap.data.tracker;
}

// ─── 2. Refresh-only monitor ───────────────────────────────────────

describe('L5: a monitor whose only runs are single refreshes', () => {
  it('counts every run and charts them, carried forward (the dashboard fallback)', async () => {
    store.scans = [
      run('2026-12-05T09:00:00Z', 'single', [P1]),
      run('2026-12-06T09:00:00Z', 'single', [P2], { mentioned: false }),
    ];
    const t = await tracker();
    assert.equal(t.scansInPeriod, 2);
    assert.equal(t.monitorsDetail[0].scansInPeriod, 2);
    assert.equal(t.trend.length, 2, JSON.stringify(t.trend));
    // Point 1: P1 only (named). Point 2: P1 carried + P2 (not named) = 50%.
    assert.equal(t.trend[0].mentionRate, 100);
    assert.equal(t.trend[1].mentionRate, 50);
  });
  it('a refresh before the period is the baseline, carried into the first point', async () => {
    store.scans = [
      run('2026-11-28T09:00:00Z', 'single', [P1]),
      run('2026-12-06T09:00:00Z', 'single', [P2], { mentioned: false }),
    ];
    const t = await tracker();
    assert.equal(t.scansInPeriod, 1);
    assert.equal(t.trend[0].baseline, true);
    assert.equal(t.trend[1].mentionRate, 50); // P1 from November + P2
  });
  it('once a full scan exists, refreshes are not counted (Retest 4 U14 rule stays)', async () => {
    store.scans = [
      run('2026-11-20T09:00:00Z', 'cron', [P1, P2]),
      run('2026-12-05T09:00:00Z', 'single', [P1]),
      run('2026-12-06T09:00:00Z', 'single', [P2]),
    ];
    const t = await tracker();
    assert.equal(t.scansInPeriod, 0);
    assert.equal((t.trend || []).filter((p) => !p.baseline).length, 0);
  });
});

// ─── 3. Trend mention share counts what the dashboard counts ───────

describe('L5: trend mention share uses the cleaned competitor rows', () => {
  it('an older scan that stored Gmail and G2 in its totals: they leave the denominator', async () => {
    const stored = [
      { name: 'pipedrive', isOwn: true, mentions: 4 },
      { name: 'HubSpot', mentions: 4 },
      { name: 'Gmail', mentions: 6 }, // integration partner, not in the cleaned brand lists
      { name: 'G2', mentions: 6 }, // review site (isPublisherName)
    ];
    store.scans = [
      run('2026-12-02T09:00:00Z', 'cron', [P1, P2], { compRows: stored }),
      run('2026-12-03T09:00:00Z', 'cron', [P1, P2], { compRows: stored }),
    ];
    const t = await tracker();
    // Own 4 of (4 + 4) = 50%, not 4 of 20 = 20%.
    assert.deepEqual(t.trend.map((p) => p.shareOfVoice), [50, 50]);
  });
  it('split names of one brand merge ("HubSpot" + "HubSpot CRM")', async () => {
    store.scans = [
      run('2026-12-02T09:00:00Z', 'cron', [P1, P2], { compRows: [
        { name: 'pipedrive', isOwn: true, mentions: 4 }, { name: 'HubSpot', mentions: 2 }, { name: 'HubSpot CRM', mentions: 2 },
      ] }),
    ];
    const t = await tracker();
    assert.equal(t.trend[0].shareOfVoice, 50);
  });
  it('the baseline is cleaned too, so the delta compares like with like', async () => {
    const stored = [{ name: 'pipedrive', isOwn: true, mentions: 4 }, { name: 'HubSpot', mentions: 4 }, { name: 'Capterra', mentions: 8 }];
    store.scans = [
      run('2026-11-20T09:00:00Z', 'cron', [P1, P2], { compRows: stored }),
      run('2026-12-03T09:00:00Z', 'cron', [P1, P2]),
    ];
    const t = await tracker();
    assert.equal(t.trend[0].baseline, true);
    assert.equal(t.trend[0].shareOfVoice, 50);
    assert.equal(t.baseline.shareOfVoice, 50);
  });
});
