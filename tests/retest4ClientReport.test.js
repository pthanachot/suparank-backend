/**
 * QA retest 4 (U14): Client Report problems after a refresh.
 *
 *  1. The "Visibility Trend" section disappeared after Refresh. The trend and
 *     baseline reads used a slim projection without results.promptId, and
 *     _scanTrendPoint keeps only the monitor's active prompts BY ID, so every
 *     point (and the baseline, so the deltas) was dropped.
 *  2. Quotes showed raw markdown ("**...**") and a G2 page title from a
 *     citation link inside the ChatGPT quote.
 *  3. "12 scans this period" counted 4 single-prompt refreshes; Scan History
 *     counts full scans only ("8 scans recorded").
 *
 * The flow runs end to end through the controller (Refresh = POST generate
 * { period }, then GET), over an in-memory scan store that applies
 * the real query filters AND projections, so a field a projection leaves out
 * is really missing (the stub harness in reportService.test.js ignores
 * projections, which is how (1) shipped).
 *
 * Run: node --test tests/retest4ClientReport.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const reportService = require('../src/services/reportService');
const reportController = require('../src/controllers/reportController');
const auditService = require('../src/services/auditService');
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

// ─── In-memory store: filters, sort, limit and projections like MongoDB ──

function clone(v) {
  if (v instanceof Date) return new Date(v.getTime());
  if (v instanceof ObjectId) return v;
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) o[k] = clone(v[k]);
    return o;
  }
  return v;
}

const isPlain = (v) => v && typeof v === 'object' && !(v instanceof Date) && !(v instanceof ObjectId) && !Array.isArray(v);

/** Inclusion projection over dotted paths (arrays are walked element-wise). */
function include(src, paths) {
  if (Array.isArray(src)) return src.map((el) => include(el, paths)).filter((x) => x !== undefined);
  if (!isPlain(src)) return undefined;
  const groups = new Map();
  for (const p of paths) {
    const [head, ...rest] = p;
    if (!groups.has(head)) groups.set(head, []);
    groups.get(head).push(rest);
  }
  const out = {};
  for (const [head, rests] of groups) {
    if (!(head in src)) continue;
    if (rests.some((r) => r.length === 0)) out[head] = clone(src[head]);
    else {
      const v = include(src[head], rests);
      if (v !== undefined) out[head] = v;
    }
  }
  return out;
}

function drop(obj, path) {
  if (Array.isArray(obj)) return obj.forEach((el) => drop(el, path));
  if (!isPlain(obj)) return undefined;
  const [head, ...rest] = path;
  if (rest.length === 0) delete obj[head];
  else drop(obj[head], rest);
  return undefined;
}

function project(doc, proj) {
  if (!proj) return clone(doc);
  let incl = [];
  let excl = [];
  if (typeof proj === 'string') {
    for (const f of proj.split(/\s+/).filter(Boolean)) {
      if (f.startsWith('-')) excl.push(f.slice(1));
      else incl.push(f);
    }
  } else {
    for (const [k, v] of Object.entries(proj)) (v ? incl : excl).push(k);
  }
  if (incl.length > 0) {
    const out = include(doc, [...incl, '_id'].map((p) => p.split('.')));
    return out;
  }
  const out = clone(doc);
  for (const p of excl) drop(out, p.split('.'));
  return out;
}

const same = (a, b) => (a == null && b == null) || (a != null && b != null && String(a) === String(b));

function matchValue(v, cond) {
  if (isPlain(cond) && Object.keys(cond).every((k) => k.startsWith('$'))) {
    for (const [op, arg] of Object.entries(cond)) {
      if (op === '$ne') { if (same(v, arg)) return false; }
      else if (op === '$gte') { if (!(v != null && v >= arg)) return false; }
      else if (op === '$gt') { if (!(v != null && v > arg)) return false; }
      else if (op === '$lt') { if (!(v != null && v < arg)) return false; }
      else if (op === '$lte') { if (!(v != null && v <= arg)) return false; }
      else if (op === '$in') { if (!arg.some((a) => same(v, a))) return false; }
      else throw new Error(`test store: unsupported operator ${op}`);
    }
    return true;
  }
  return same(v, cond);
}

const matches = (doc, query) => Object.entries(query || {}).every(([k, c]) => matchValue(doc[k], c));

function queryChain(collection, query, { one = false } = {}) {
  let sort = null;
  let limit = null;
  let proj = null;
  const run = async () => {
    let rows = collection.filter((d) => matches(d, query));
    if (sort) {
      const [[key, dir]] = Object.entries(sort);
      rows = [...rows].sort((a, b) => (a[key] < b[key] ? -dir : a[key] > b[key] ? dir : 0));
    }
    if (limit != null) rows = rows.slice(0, limit);
    rows = rows.map((d) => project(d, proj));
    return one ? rows[0] || null : rows;
  };
  const chain = {
    sort: (s) => { sort = s; return chain; },
    limit: (n) => { limit = n; return chain; },
    select: (p) => { proj = p; return chain; },
    lean: run,
  };
  return chain;
}

function emptyChain(value) {
  const chain = { select: () => chain, sort: () => chain, limit: () => chain, lean: async () => value };
  return chain;
}

// ─── Fixture: the tester's Pipedrive monitor (generic data, no real ids) ──

const PERIOD = '2026-12';
const WORKSPACE_ID = new ObjectId();
const TRACKER_ID = new ObjectId();
const P_WIN = new ObjectId();
const P_RIVAL = new ObjectId();

const CHATGPT_WIN_ANSWER = [
  '**Pipedrive** is a **cloud-based customer relationship management (CRM) platform focused on sales** teams. ([g2.com](https://www.g2.com/products/pipedrive/reviews?utm_source=openai))',
  '',
  '### Why teams pick it',
  '- Visual pipeline view ([Pipedrive Reviews 2026 | G2](https://www.g2.com/products/pipedrive/reviews))',
  '- Pricing starts at $14 per user, see [the Pipedrive pricing page](https://www.pipedrive.com/en/pricing).',
  '',
  'Sources:',
  '- [Pipedrive Reviews 2026 | G2](https://www.g2.com/products/pipedrive/reviews)',
].join('\n');

const RIVAL_ANSWER = [
  'Top picks for small teams:',
  '1. **HubSpot CRM**: free plan, strong marketing tools [1]',
  '2. *Salesforce*: enterprise depth (https://www.salesforce.com)',
  '',
  '| CRM | Price |',
  '|---|---|',
  '| HubSpot | Free |',
].join('\n');

function result(promptId, prompt, { mentioned, cited, aiResponse, rival = null }) {
  return {
    promptId,
    prompt,
    platforms: [
      {
        platformId: 'chatgpt',
        mentioned,
        cited,
        position: mentioned ? 1 : null,
        sentimentScore: mentioned ? 70 : null,
        citedUrls: cited ? ['https://www.pipedrive.com/en/pricing'] : [],
        brandRanking: rival
          ? [{ brandName: rival, position: 1, mentionCount: 3, isTargetBrand: false }]
          : mentioned ? [{ brandName: 'Pipedrive', position: 1, mentionCount: 2, isTargetBrand: true }] : [],
        aiResponse,
        error: false,
      },
    ],
  };
}

function fullScan(iso, trigger, { winMentioned = true, recorded = null } = {}) {
  return {
    _id: new ObjectId(),
    trackerId: TRACKER_ID,
    status: 'ready',
    trigger,
    completedAt: new Date(iso),
    // UX audit (score lane): a recorded score is trusted at the current
    // scoreVersion (test report v3: read from the module, 3 since H1).
    ...(recorded != null ? { recorded: { visibility: recorded, scoreVersion: require('../src/services/aiTrackerVisibility').SCORE_VERSION } } : {}),
    results: [
      result(P_WIN, 'what is pipedrive crm', { mentioned: winMentioned, cited: winMentioned, aiResponse: CHATGPT_WIN_ANSWER }),
      result(P_RIVAL, 'best crm for small sales teams', { mentioned: false, cited: false, aiResponse: RIVAL_ANSWER, rival: 'HubSpot CRM' }),
    ],
    competitorResults: [
      { name: 'pipedrive', isOwn: true, mentions: winMentioned ? 2 : 0, citations: winMentioned ? 1 : 0 },
      { name: 'HubSpot CRM', mentions: 3, citations: 0 },
    ],
  };
}

function singleRefresh(iso) {
  return {
    _id: new ObjectId(),
    trackerId: TRACKER_ID,
    status: 'ready',
    trigger: 'single',
    completedAt: new Date(iso),
    results: [result(P_RIVAL, 'best crm for small sales teams', { mentioned: false, cited: false, aiResponse: RIVAL_ANSWER, rival: 'HubSpot CRM' })],
    competitorResults: [{ name: 'HubSpot CRM', mentions: 3, citations: 0 }],
  };
}

/** 8 full scans (every trigger kind, one legacy scan with none) + 4 refreshes in December. */
function decemberScans() {
  return [
    fullScan('2026-12-01T09:00:00Z', 'manual', { winMentioned: false, recorded: 30 }),
    fullScan('2026-12-02T09:00:00Z', 'cron', { recorded: 50 }),
    fullScan('2026-12-03T09:00:00Z', 'refresh_all', { recorded: 52 }),
    fullScan('2026-12-04T09:00:00Z', 'cron'),
    fullScan('2026-12-05T09:00:00Z', null), // legacy scan: no trigger, counts as full
    fullScan('2026-12-06T09:00:00Z', 'cron', { recorded: 61 }),
    fullScan('2026-12-07T09:00:00Z', 'refresh_all', { recorded: 66 }),
    fullScan('2026-12-08T09:00:00Z', 'cron', { recorded: 64 }),
    singleRefresh('2026-12-06T12:00:00Z'),
    singleRefresh('2026-12-07T12:00:00Z'),
    singleRefresh('2026-12-08T10:00:00Z'),
    singleRefresh('2026-12-08T11:00:00Z'),
  ];
}

// ─── Stubs ────────────────────────────────────────────────────────

const originals = {};
const STUBBED = [
  [Workspace, 'findById'], [Content, 'countDocuments'], [Content, 'aggregate'], [Content, 'find'],
  [AiTracker, 'find'], [AiTrackerPrompt, 'find'], [AiTrackerScan, 'find'], [AiTrackerScan, 'findOne'],
  [AiTrackerScan, 'countDocuments'], [Site, 'find'], [GscPeriodStat, 'find'], [Opportunity, 'find'],
  [ReportSnapshot, 'findOne'], [ReportSnapshot, 'findOneAndUpdate'], [auditService, 'fromReq'],
  [outcomeService, 'getReportDeltas'], [aiVisitReport, 'aggregateForReport'],
];

let store;

beforeEach(() => {
  for (const [obj, key] of STUBBED) originals[`${obj.modelName || 'svc'}.${key}`] = obj[key];
  store = {
    scans: decemberScans(),
    prompts: [
      { _id: P_WIN, trackerId: TRACKER_ID, active: true, locked: false, lastScannedAt: new Date('2026-12-08T09:00:00Z') },
      { _id: P_RIVAL, trackerId: TRACKER_ID, active: true, locked: false, lastScannedAt: new Date('2026-12-08T11:00:00Z') },
    ],
    snapshot: null,
  };
  Workspace.findById = () => emptyChain({ _id: WORKSPACE_ID, name: 'My Workspace', organizationId: null });
  Content.countDocuments = async () => 0;
  Content.aggregate = async () => [];
  Content.find = () => emptyChain([]);
  AiTracker.find = () => emptyChain([{ _id: TRACKER_ID, name: 'Pipedrive AI Visibility', domain: 'pipedrive.com', dismissedCompetitors: [] }]);
  AiTrackerPrompt.find = (q) => queryChain(store.prompts, q);
  AiTrackerScan.find = (q) => queryChain(store.scans, q);
  AiTrackerScan.findOne = (q) => queryChain(store.scans, q, { one: true });
  AiTrackerScan.countDocuments = async (q) => store.scans.filter((d) => matches(d, q)).length;
  Site.find = () => emptyChain([]);
  GscPeriodStat.find = () => ({ lean: async () => [] });
  Opportunity.find = () => emptyChain([]);
  outcomeService.getReportDeltas = async () => [];
  aiVisitReport.aggregateForReport = async () => undefined; // no AI Visits site
  auditService.fromReq = () => {};
  // The stored report: generate's read of the old commentary (.select().lean())
  // and the controller's GET (awaited document).
  ReportSnapshot.findOne = () => {
    const chain = {
      select: () => chain,
      lean: async () => (store.snapshot ? clone(store.snapshot) : null),
      then: (res, rej) => Promise.resolve(store.snapshot ? clone(store.snapshot) : null).then(res, rej),
    };
    return chain;
  };
  ReportSnapshot.findOneAndUpdate = async (filter, update) => {
    store.snapshot = {
      _id: store.snapshot?._id || new ObjectId(),
      workspaceId: filter.workspaceId,
      period: filter.period,
      generatedAt: update.$set.generatedAt,
      data: clone(update.$set.data),
    };
    return clone(store.snapshot);
  };
});

afterEach(() => {
  for (const [obj, key] of STUBBED) obj[key] = originals[`${obj.modelName || 'svc'}.${key}`];
});

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

/**
 * Refresh, then a page reload. The Client Report page's Refresh button posts
 * { period } (performance-cards/page.tsx generate()); with no commentary the
 * controller runs a full generateSnapshot. Then GET /reports/:period.
 */
async function refreshThenReload() {
  const req = { body: { period: PERIOD }, params: { period: PERIOD }, workspace: { _id: WORKSPACE_ID }, user: {} };
  const posted = mockRes();
  await reportController.generateReport(req, posted);
  assert.equal(posted.statusCode, 200, JSON.stringify(posted.body));
  const got = mockRes();
  await reportController.getReport(req, got);
  assert.equal(got.statusCode, 200);
  return { posted: posted.body.report, reloaded: got.body.report };
}

const FULL_DATES = [
  '2026-12-01T09:00:00.000Z', '2026-12-02T09:00:00.000Z', '2026-12-03T09:00:00.000Z', '2026-12-04T09:00:00.000Z',
  '2026-12-05T09:00:00.000Z', '2026-12-06T09:00:00.000Z', '2026-12-07T09:00:00.000Z', '2026-12-08T09:00:00.000Z',
];

// ─── 1. Trend survives refresh ────────────────────────────────────

describe('U14: the Visibility Trend survives a refresh', () => {
  it('the trend/baseline projection carries the prompt id the active-prompt filter needs', () => {
    const fields = reportService.SCAN_METRICS_PROJECTION.split(/\s+/);
    assert.ok(fields.includes('results.promptId'));
    assert.ok(!fields.some((f) => f.includes('aiResponse')));
  });

  it('refresh + reload: one point per full scan, single refreshes are never points', async () => {
    const { posted, reloaded } = await refreshThenReload();
    for (const report of [posted, reloaded]) {
      const trend = report.tracker.trend;
      assert.ok(Array.isArray(trend), 'trend is present');
      assert.deepEqual(trend.map((p) => p.date), FULL_DATES);
      // The score each full scan recorded (dashboard chart / Scan History).
      assert.deepEqual(trend.slice(0, 3).map((p) => p.visibility), [30, 50, 52]);
      assert.equal(trend[7].visibility, 64);
      assert.ok(trend.every((p) => !p.baseline));
    }
  });

  it('a full scan before the period is the baseline again, so the deltas come back', async () => {
    store.scans.push(fullScan('2026-11-28T09:00:00Z', 'cron', { winMentioned: false, recorded: 20 }));
    store.scans.push(singleRefresh('2026-11-29T09:00:00Z')); // never the baseline
    const { reloaded } = await refreshThenReload();
    assert.equal(reloaded.tracker.trend.length, 9);
    assert.equal(reloaded.tracker.trend[0].baseline, true);
    assert.equal(reloaded.tracker.trend[0].date, '2026-11-28T09:00:00.000Z');
    assert.ok(reloaded.tracker.baseline, 'baseline roll-up present');
    assert.equal(new Date(reloaded.tracker.baseline.scannedAt).toISOString(), '2026-11-28T09:00:00.000Z');
    assert.ok(reloaded.deltas && reloaded.deltas.tracker, 'tracker deltas present');
  });

  it('a period with one full scan has one point (the page needs two for a trend); refreshes add none', async () => {
    store.scans = [fullScan('2026-12-02T09:00:00Z', 'cron'), singleRefresh('2026-12-03T09:00:00Z'), singleRefresh('2026-12-04T09:00:00Z')];
    const { reloaded } = await refreshThenReload();
    assert.equal(reloaded.tracker.trend.length, 1);
    assert.equal(reloaded.tracker.scansInPeriod, 1);
  });

  it('a period with only refreshes has no trend and 0 scans, yet still reports the latest answers', async () => {
    store.scans = [
      fullScan('2026-11-20T09:00:00Z', 'cron'),
      singleRefresh('2026-12-03T09:00:00Z'),
      singleRefresh('2026-12-04T09:00:00Z'),
    ];
    const { reloaded } = await refreshThenReload();
    // The November scan is the baseline point only: one point is no trend.
    assert.equal(reloaded.tracker.trend.length, 1);
    assert.equal(reloaded.tracker.trend[0].baseline, true);
    assert.equal(reloaded.tracker.scansInPeriod, 0);
    assert.equal(reloaded.tracker.funnel.prompts, 2);
  });
});

// ─── UX audit review (score lane): report trend = dashboard chart ──

describe('UX audit review: the report trend shows the dashboard chart value for older scans', () => {
  const P_SUBJ = new ObjectId();
  const SUBJ_TEXT = 'If you are looking for Pipedrive alternatives, HubSpot is a strong pick.';
  const subjectOnly = () => ({
    promptId: P_SUBJ,
    prompt: 'best pipedrive alternatives',
    platforms: [{
      platformId: 'chatgpt', mentioned: false, cited: false, position: null, sentimentScore: null, citedUrls: [],
      // Stored before Dec 8: no ownSubjectOnly flag.
      brandRanking: [{ brandName: 'HubSpot', position: 1, mentionCount: 2, isTargetBrand: false }],
      aiResponse: SUBJ_TEXT, error: false,
    }],
  });
  // Pre-score-v2 scans: a pooled recorded score with no scoreVersion.
  const legacy = (iso, trigger, recorded, { failRival = false } = {}) => {
    const s = fullScan(iso, trigger);
    s.recorded = { visibility: recorded };
    s.results.push(subjectOnly());
    if (failRival) s.results[1].platforms[0] = { platformId: 'chatgpt', error: true };
    return s;
  };

  it('pre-flag subject-only answers and skipped prompts score like the dashboard', async () => {
    const { computeTrendData } = require('../src/controllers/aiTrackerController').__test;
    const { normalizeScansInPlace } = require('../src/services/aiTrackerView');
    store.prompts.push({ _id: P_SUBJ, trackerId: TRACKER_ID, active: true, locked: false, lastScannedAt: new Date('2026-12-04T09:00:00Z') });
    store.scans = [
      legacy('2026-11-28T09:00:00Z', 'cron', 61),
      legacy('2026-12-02T09:00:00Z', 'cron', 61),
      // A run whose rival prompt failed: carried forward from Dec 2.
      legacy('2026-12-03T09:00:00Z', 'cron', 40, { failRival: true }),
      singleRefresh('2026-12-03T12:00:00Z'),
      legacy('2026-12-04T09:00:00Z', 'refresh_all', 61),
    ];
    const { reloaded } = await refreshThenReload();
    const trend = reloaded.tracker.trend;

    // The dashboard: every run with its answers, normalized on read.
    const all = clone(store.scans).sort((a, b) => b.completedAt - a.completedAt);
    normalizeScansInPlace(all, 'pipedrive');
    const full = all.filter((s) => s.trigger !== 'single');
    const ids = new Set([String(P_WIN), String(P_RIVAL), String(P_SUBJ)]);
    const dash = computeTrendData(full, all, ids, [], 'pipedrive.com', { recordedIds: ids });

    assert.deepEqual(trend.map((p) => p.date), dash.map((p) => p.date));
    assert.deepEqual(trend.map((p) => p.visibility), dash.map((p) => p.recordedValue));
    // The subject-only prompt is left out: the average of 100 and 0 is 50
    // (33 if it counted as a miss), and the run whose rival prompt failed
    // keeps that prompt's last answer (100 without the carry-forward).
    assert.deepEqual(trend.map((p) => p.visibility), [50, 50, 50, 50]);
    assert.equal(trend[0].baseline, true);
    assert.equal(reloaded.tracker.baseline.visibility, 50);
  });
});

// ─── 3. Scan count matches Scan History ───────────────────────────

describe('U14: "N scans this period" counts full scans only', () => {
  it('8 full scans + 4 single refreshes reads 8, the number Scan History shows', async () => {
    const { posted, reloaded } = await refreshThenReload();
    for (const report of [posted, reloaded]) {
      assert.equal(report.tracker.scansInPeriod, 8);
      assert.equal(report.tracker.monitorsDetail[0].scansInPeriod, 8);
    }
  });
});

// ─── 2. Quotes are plain text ─────────────────────────────────────

describe('U14: quotes are plain text', () => {
  it('the ChatGPT quote has no markdown, no citation chip and no G2 page title', async () => {
    const { reloaded } = await refreshThenReload();
    const win = reloaded.tracker.highlights.find((h) => h.kind === 'win');
    assert.ok(win, 'win highlight present');
    assert.match(win.excerpt, /^Pipedrive is a cloud-based customer relationship management \(CRM\) platform focused on sales teams\. /);
    assert.ok(win.excerpt.includes('Why teams pick it. Visual pipeline view. Pricing starts at $14 per user, see the Pipedrive pricing page.'));
    for (const bad of ['**', '###', 'G2', 'g2.com', 'http', '[', '](', 'Sources']) {
      assert.ok(!win.excerpt.includes(bad), `quote must not contain ${bad}: ${win.excerpt}`);
    }
    const rival = reloaded.tracker.highlights.find((h) => h.kind === 'competitor');
    assert.equal(
      rival.excerpt,
      'Top picks for small teams: HubSpot CRM: free plan, strong marketing tools. Salesforce: enterprise depth. CRM, Price. HubSpot, Free'
    );
  });

  it('cleans each kind of markup', () => {
    const c = reportService._cleanAnswerText;
    assert.equal(c('**Bold** and __also__, *italic* and _this_, ~~gone~~ `code`'), 'Bold and also, italic and this, gone code');
    assert.equal(c('snake_case_name stays; a flattened list: * HubSpot * Zoho'), 'snake_case_name stays; a flattened list: HubSpot Zoho');
    assert.equal(c('# Title\nBody text'), 'Title. Body text');
    assert.equal(c('> quoted line'), 'quoted line');
    assert.equal(c('Intro\n\n---\n\nMore'), 'Intro. More');
    // Links: prose keeps its text; sources lose it.
    assert.equal(c('Read [the pricing guide](https://acme.com/pricing) first.'), 'Read the pricing guide first.');
    assert.equal(c('Acme leads [acme.com](https://acme.com).'), 'Acme leads.');
    assert.equal(c('Acme leads ([Acme Review | G2](https://g2.com/x), [capterra.com](https://capterra.com/y)).'), 'Acme leads.');
    assert.equal(c('Acme is popular [Best CRMs 2026 - Forbes Advisor](https://www.forbes.com/advisor/crm).'), 'Acme is popular.');
    assert.equal(c('Acme is popular [1][2] and cheap [^3].'), 'Acme is popular and cheap.');
    assert.equal(c('See https://acme.com/a?b=c. Then (https://acme.com) more.'), 'See. Then more.');
    assert.equal(c('Built on (Node.js) since v2.0 (2019).'), 'Built on (Node.js) since v2.0 (2019).');
    assert.equal(c('Wait... really?'), 'Wait... really?');
    assert.equal(c('<p>Hello <b>there</b></p>'), 'Hello there');
  });

  it('is stable on text it already cleaned', () => {
    const once = reportService._cleanAnswerText(CHATGPT_WIN_ANSWER);
    assert.equal(reportService._cleanAnswerText(once), once);
    const twice = reportService._cleanAnswerText(RIVAL_ANSWER);
    assert.equal(reportService._cleanAnswerText(twice), twice);
  });
});

// ─── Old snapshots (stored before this fix) on read ───────────────

describe('U14: a snapshot stored before the fix, on read', () => {
  function oldData() {
    return {
      workspaceName: 'My Workspace',
      reportTitle: 'Pipedrive',
      tracker: {
        monitors: 1,
        scansInPeriod: 12,
        latest: { visibility: 64, mentionRate: 50, shareOfVoice: 40, scannedAt: '2026-12-08T11:00:00.000Z' },
        monitorsDetail: [{ name: 'Pipedrive AI Visibility', domain: 'pipedrive.com', brandName: 'Pipedrive', scansInPeriod: 12 }],
        highlights: [
          {
            kind: 'win',
            prompt: 'what is pipedrive crm',
            platformId: 'chatgpt',
            // What the old cleaner stored: links flattened to their text.
            excerpt: '**Pipedrive** is a **cloud-based customer relationship management (CRM) platform focused on sales** teams. (g2.com) ### Why teams pick it - Visual pipeline view (Pipedrive Reviews 2026 | G2)…',
          },
          { kind: 'absence', prompt: 'x', platformId: 'gemini', excerpt: 'Already plain text.' },
        ],
      },
    };
  }

  it('presentReportData strips the markdown and the flattened chips; plain quotes stay as stored', () => {
    const data = oldData();
    const out = reportService.presentReportData(data);
    assert.equal(
      out.tracker.highlights[0].excerpt,
      'Pipedrive is a cloud-based customer relationship management (CRM) platform focused on sales teams. Why teams pick it - Visual pipeline view…'
    );
    assert.equal(out.tracker.highlights[1], data.tracker.highlights[1]); // untouched, same object
    // Every other key is served as stored.
    assert.equal(out.tracker.scansInPeriod, 12);
    assert.equal(out.tracker.latest, data.tracker.latest);
  });

  it('never mutates the stored data', () => {
    const data = oldData();
    reportService.presentReportData(data);
    assert.deepEqual(data, oldData());
  });

  it('the in-app GET serves the cleaned quotes; the next refresh rebuilds trend and count', async () => {
    store.snapshot = { _id: new ObjectId(), period: PERIOD, generatedAt: new Date('2026-12-08T12:00:00Z'), data: oldData() };
    const got = mockRes();
    await reportController.getReport({ params: { period: PERIOD }, workspace: { _id: WORKSPACE_ID } }, got);
    assert.ok(!got.body.report.tracker.highlights[0].excerpt.includes('**'));
    // Trend and count are not in the old snapshot's data: they come back on
    // the next (free) refresh.
    assert.equal(got.body.report.tracker.trend, undefined);
    const { reloaded } = await refreshThenReload();
    assert.equal(reloaded.tracker.trend.length, 8);
    assert.equal(reloaded.tracker.scansInPeriod, 8);
  });
});

// ─── v3 review (lane E): the report reads the "Wrong?" corrections ──

describe('v3 review (lane E, contract 1): the client report applies answer corrections like the dashboard', () => {
  it('"Not my brand" on the latest answer: the report no longer counts that mention', async () => {
    const base = await refreshThenReload();
    assert.equal(base.reloaded.tracker.funnel.mentioned, 1);
    // The answer the dashboard shows for the win prompt: the newest full scan.
    const latestFull = store.scans
      .filter((s) => s.trigger !== 'single')
      .sort((a, b) => b.completedAt - a.completedAt)[0];
    store.prompts[0].corrections = [{ engine: 'chatgpt', kind: 'not_my_brand', scanId: latestFull._id, createdAt: new Date() }];
    store.snapshot = null;
    const fixed = await refreshThenReload();
    assert.equal(fixed.reloaded.tracker.funnel.mentioned, 0);
  });
});
