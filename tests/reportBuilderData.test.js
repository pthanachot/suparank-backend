/**
 * Report builder data additions (generateSnapshot, free Mongo reads only):
 *   - gsc.history: Search Console totals month by month, 12 months ending at
 *     the report month (GscPeriodStat rows, gaps filled from earlier reports);
 *   - tracker.sources: the domains the AI answers cite.
 *
 * No database: mongoose statics are monkey-patched like
 * tests/reportService.test.js. The GscPeriodStat and ReportSnapshot reads run
 * through a small in-memory matcher, so the filters the service sends (range,
 * $in, $ne, $type) are exercised, not just echoed.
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

// ─── In-memory query matching (the operators the service uses) ──────

function getPath(doc, path) {
  return path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), doc);
}

function condMatches(value, cond) {
  const isOperatorObject =
    cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date) && !(cond instanceof ObjectId);
  if (!isOperatorObject) return String(value) === String(cond);
  return Object.entries(cond).every(([op, arg]) => {
    switch (op) {
      case '$gte': return value !== undefined && value >= arg;
      case '$lte': return value !== undefined && value <= arg;
      case '$lt': return value !== undefined && value < arg;
      case '$in': return arg.includes(value);
      case '$ne': return value !== arg;
      case '$type':
        if (arg === 'number') return typeof value === 'number';
        if (arg === 'string') return typeof value === 'string';
        throw new Error(`unsupported $type ${arg}`);
      default:
        throw new Error(`unsupported operator ${op}`);
    }
  });
}

function matches(doc, query) {
  return Object.entries(query).every(([path, cond]) => condMatches(getPath(doc, path), cond));
}

/** A lean read with a string projection keeps only the named (dotted) paths. */
function project(doc, projection) {
  if (!projection) return { ...doc };
  const out = {};
  for (const path of String(projection).split(/\s+/).filter(Boolean)) {
    const value = getPath(doc, path);
    if (value === undefined) continue;
    const keys = path.split('.');
    let target = out;
    for (const k of keys.slice(0, -1)) {
      target[k] = target[k] || {};
      target = target[k];
    }
    target[keys[keys.length - 1]] = value;
  }
  return out;
}

// ─── Stubbed-model harness ───────────────────────────────────────────

const STUBBED = [
  [Workspace, 'findById'], [Content, 'countDocuments'], [Content, 'aggregate'], [Content, 'find'],
  [AiTracker, 'find'], [AiTrackerScan, 'countDocuments'], [AiTrackerScan, 'findOne'], [AiTrackerScan, 'find'],
  [AiTrackerPrompt, 'find'], [Site, 'find'], [GscPeriodStat, 'find'], [Opportunity, 'find'],
  [ReportSnapshot, 'find'], [ReportSnapshot, 'findOne'], [ReportSnapshot, 'findOneAndUpdate'],
  [outcomeService, 'getReportDeltas'], [aiVisitReport, 'aggregateForReport'],
];
const originals = new Map();

const WS_ID = new ObjectId();
let state;

const chainOf = (resolve, extra = {}) => {
  const chain = { select: () => chain, sort: () => chain, limit: () => chain, lean: resolve, ...extra };
  return chain;
};

function gscRow(period, { clicks, impressions, ctr, position, rangeEnd }) {
  return {
    _id: new ObjectId(),
    workspaceId: WS_ID,
    siteId: new ObjectId(),
    period,
    clicks,
    impressions,
    ctr,
    position,
    rangeStart: `${period}-01`,
    rangeEnd: rangeEnd === undefined ? `${period}-${lastDay(period)}` : rangeEnd,
    updatedAt: new Date('2026-07-02T00:00:00Z'),
    topQueries: [{ query: `q ${period}`, clicks: 1, impressions: 10, ctr: 10, position: 3 }],
  };
}

function lastDay(period) {
  const [y, m] = period.split('-').map(Number);
  return String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0');
}

function storedReport(period, gsc) {
  return { _id: new ObjectId(), workspaceId: WS_ID, period, data: { workspaceName: 'Acme', gsc } };
}

beforeEach(() => {
  for (const [obj, key] of STUBBED) originals.set(`${obj.modelName || 'outcomeService'}.${key}`, obj[key]);
  state = {
    workspace: { _id: WS_ID, name: 'Acme', organizationId: new ObjectId() },
    gscRows: [],
    gscQueries: [],
    gscRangeError: null,
    // Emulates a read that raced a delete: the range read loses the report month.
    rangeReadDropsMonth: null,
    sites: [],
    reports: [],
    reportQueries: [],
    reportFindError: null,
    trackers: [],
    latestScan: null,
  };

  Workspace.findById = () => chainOf(async () => state.workspace);
  Content.countDocuments = async () => 0;
  Content.aggregate = async () => [];
  Content.find = () => chainOf(async () => []);
  Opportunity.find = () => chainOf(async () => []);
  outcomeService.getReportDeltas = async () => [];
  // AI Visits: no tracked site (the section key stays absent).
  aiVisitReport.aggregateForReport = async () => undefined;
  Site.find = () => chainOf(async () => state.sites);

  GscPeriodStat.find = (query, projection) => {
    state.gscQueries.push({ query, projection });
    const isRange = query && typeof query.period === 'object';
    return chainOf(async () => {
      if (isRange && state.gscRangeError) throw state.gscRangeError;
      return state.gscRows
        .filter((r) => matches(r, query))
        .filter((r) => !(isRange && r.period === state.rangeReadDropsMonth))
        .map((r) => project(r, projection));
    });
  };

  ReportSnapshot.find = (query, projection) => {
    state.reportQueries.push({ query, projection });
    return chainOf(async () => {
      if (state.reportFindError) throw state.reportFindError;
      return state.reports.filter((d) => matches(d, query)).map((d) => project(d, projection));
    });
  };
  ReportSnapshot.findOne = () => chainOf(async () => null); // generate's commentary read
  ReportSnapshot.findOneAndUpdate = async (filter, update) => ({
    _id: new ObjectId(),
    workspaceId: filter.workspaceId,
    period: filter.period,
    generatedAt: update.$set.generatedAt,
    data: update.$set.data,
  });

  // AI Tracker: one monitor, one ready scan (its latest), no baseline, no
  // in-period trend. The view reads (no `trigger` filter) serve that scan.
  AiTracker.find = () => chainOf(async () => state.trackers);
  AiTrackerScan.countDocuments = async () => (state.latestScan ? 1 : 0);
  AiTrackerScan.findOne = (query) =>
    chainOf(async () => {
      // The baseline read ends at the period start (2026-06): no scan before it.
      const lt = query?.completedAt?.$lt;
      return lt && lt.toISOString() === '2026-06-01T00:00:00.000Z' ? null : state.latestScan;
    });
  AiTrackerScan.find = (query) =>
    chainOf(async () => {
      if (!query || query._id || 'trigger' in query) return []; // answers read / trend scans
      const s = state.latestScan;
      return s && (!query.completedAt?.$lt || s.completedAt < query.completedAt.$lt) ? [s] : [];
    });
  AiTrackerPrompt.find = () =>
    chainOf(async () =>
      (state.latestScan?.results || []).map((r) => ({ _id: String(r.promptId), lastScannedAt: null }))
    );
});

afterEach(() => {
  for (const [obj, key] of STUBBED) obj[key] = originals.get(`${obj.modelName || 'outcomeService'}.${key}`);
});

const generate = (period = '2026-06') => reportService.generateSnapshot(WS_ID, period).then((s) => s.data);
const rangeQueries = () => state.gscQueries.filter((q) => q.query && typeof q.query.period === 'object');

// ─── gsc.history ─────────────────────────────────────────────────────

describe('gsc.history', () => {
  it('groups rows by month, ascending, and the report month equals the headline', async () => {
    state.gscRows = [
      gscRow('2026-06', { clicks: 120, impressions: 3000, ctr: 4, position: 8, rangeEnd: '2026-06-30' }),
      gscRow('2026-06', { clicks: 30, impressions: 1000, ctr: 3, position: 12, rangeEnd: '2026-06-30' }),
      gscRow('2026-04', { clicks: 50, impressions: 900, ctr: 5.5, position: 6 }),
      gscRow('2026-05', { clicks: 70, impressions: 1500, ctr: 4.68, position: 9.4 }),
      gscRow('2026-05', { clicks: 10, impressions: 500, ctr: 2, position: 14 }),
    ];

    const { gsc } = await generate();

    assert.deepEqual(gsc.history, [
      // Weighted by impressions (Sites fix W7): CTR = clicks / impressions,
      // position = sum(position x impressions) / impressions.
      { period: '2026-04', clicks: 50, impressions: 900, ctr: 5.56, position: 6 },
      { period: '2026-05', clicks: 80, impressions: 2000, ctr: 4, position: 10.6 },
      { period: '2026-06', clicks: 150, impressions: 4000, ctr: 3.75, position: 9 },
    ]);
    const last = gsc.history[gsc.history.length - 1];
    assert.deepEqual(
      { clicks: last.clicks, impressions: last.impressions, ctr: last.ctr, position: last.position },
      { clicks: gsc.clicks, impressions: gsc.impressions, ctr: gsc.avgCtr, position: gsc.avgPosition }
    );
    // Display-safe points: no ids, no top queries, no site counts.
    for (const p of gsc.history) {
      assert.deepEqual(Object.keys(p).filter((k) => k !== 'partial').sort(), ['clicks', 'ctr', 'impressions', 'period', 'position']);
    }
  });

  it('one range read with the 12-month window and only the fields a point needs', async () => {
    state.gscRows = [gscRow('2026-06', { clicks: 1, impressions: 10, ctr: 10, position: 2 })];
    await generate();

    // The headline read stays the first GscPeriodStat read, keyed by period.
    assert.deepEqual(state.gscQueries[0].query, { workspaceId: WS_ID, period: '2026-06' });
    const ranges = rangeQueries();
    assert.equal(ranges.length, 1);
    assert.deepEqual(ranges[0].query, { workspaceId: WS_ID, period: { $gte: '2025-07', $lte: '2026-06' } });
    assert.deepEqual(String(ranges[0].projection).split(/\s+/).sort(), ['clicks', 'ctr', 'impressions', 'period', 'position', 'rangeEnd', 'siteId']);
  });

  it('rounding parity: every point reads like that month\'s own report headline', async () => {
    state.gscRows = [
      gscRow('2026-05', { clicks: 11, impressions: 301, ctr: 3.33, position: 7.2 }),
      gscRow('2026-05', { clicks: 7, impressions: 205, ctr: 4.12, position: 8.4 }),
      gscRow('2026-05', { clicks: 3, impressions: 99, ctr: 2.5, position: 9.1, rangeEnd: '2026-05-28' }),
      gscRow('2026-06', { clicks: 5, impressions: 77, ctr: 1.11, position: 4.45 }),
      gscRow('2026-06', { clicks: 9, impressions: 88, ctr: 2.25, position: 5.5 }),
    ];

    const june = await generate('2026-06');
    const may = await generate('2026-05');

    const mayPoint = june.gsc.history.find((p) => p.period === '2026-05');
    // Weighted: CTR 21 / 605 = 3.471% -> 3.47; position 4790.1 / 605 = 7.917 -> 7.9.
    assert.deepEqual(mayPoint, { period: '2026-05', clicks: 21, impressions: 605, ctr: 3.47, position: 7.9, partial: true });
    assert.deepEqual(
      { clicks: mayPoint.clicks, impressions: mayPoint.impressions, ctr: mayPoint.ctr, position: mayPoint.position },
      { clicks: may.gsc.clicks, impressions: may.gsc.impressions, ctr: may.gsc.avgCtr, position: may.gsc.avgPosition }
    );
    // May's own report has a one-point history whose point is its headline.
    assert.deepEqual(may.gsc.history, [mayPoint]);
    // The shared reducer is the headline's: June's weighted position 5.01 -> 5, CTR 14 / 165 -> 8.48.
    assert.equal(june.gsc.avgPosition, 5);
    assert.equal(june.gsc.history[1].position, 5);
    assert.equal(june.gsc.avgCtr, 8.48);
    assert.deepEqual(reportService._reduceGscRows(state.gscRows.filter((r) => r.period === '2026-06')), {
      sites: 2, clicks: 14, impressions: 165, ctr: 8.48, position: 5, dataThrough: '2026-06-30',
    });
  });

  it('partial: true when the month\'s min rangeEnd is before its last day, or missing', async () => {
    state.gscRows = [
      gscRow('2026-02', { clicks: 1, impressions: 10, ctr: 10, position: 3, rangeEnd: '2026-02-28' }), // complete
      gscRow('2026-03', { clicks: 1, impressions: 10, ctr: 10, position: 3, rangeEnd: '2026-03-31' }),
      gscRow('2026-03', { clicks: 1, impressions: 10, ctr: 10, position: 3, rangeEnd: '2026-03-29' }), // one site lagged
      gscRow('2026-04', { clicks: 1, impressions: 10, ctr: 10, position: 3, rangeEnd: null }), // coverage unknown
      gscRow('2026-06', { clicks: 1, impressions: 10, ctr: 10, position: 3, rangeEnd: '2026-06-27' }), // in progress
    ];

    const { gsc } = await generate();

    const partial = Object.fromEntries(gsc.history.map((p) => [p.period, p.partial === true]));
    assert.deepEqual(partial, { '2026-02': false, '2026-03': true, '2026-04': true, '2026-06': true });
    assert.equal('partial' in gsc.history[0], false); // absent, not false
    // The report month's flag agrees with the headline's coverage.
    assert.equal(gsc.dataThrough, '2026-06-27');
  });

  it('each month keeps the rows the headline would keep: a locked site\'s frozen row is left out', async () => {
    // L11: the locked site stopped syncing on May 10; the live site has all of May.
    const live = new ObjectId();
    const locked = new ObjectId();
    state.sites = [{ _id: live, url: 'https://acme.com' }, { _id: locked, url: 'https://old.acme.com', locked: true }];
    state.gscRows = [
      { ...gscRow('2026-05', { clicks: 100, impressions: 2000, ctr: 5, position: 6, rangeEnd: '2026-05-31' }), siteId: live },
      { ...gscRow('2026-05', { clicks: 40, impressions: 1000, ctr: 4, position: 20, rangeEnd: '2026-05-10' }), siteId: locked },
      { ...gscRow('2026-06', { clicks: 120, impressions: 2400, ctr: 5, position: 6, rangeEnd: '2026-06-30' }), siteId: live },
    ];

    const june = await generate('2026-06');
    const may = await generate('2026-05');

    const mayPoint = june.gsc.history.find((p) => p.period === '2026-05');
    assert.deepEqual(mayPoint, { period: '2026-05', clicks: 100, impressions: 2000, ctr: 5, position: 6 });
    // The same numbers as May's own headline.
    assert.deepEqual(
      { clicks: may.gsc.clicks, impressions: may.gsc.impressions, ctr: may.gsc.avgCtr, position: may.gsc.avgPosition },
      { clicks: 100, impressions: 2000, ctr: 5, position: 6 }
    );
  });

  it('_isPartialMonth knows month lengths and leap years', () => {
    assert.equal(reportService._isPartialMonth('2026-06', '2026-06-30'), false);
    assert.equal(reportService._isPartialMonth('2026-06', '2026-06-29'), true);
    assert.equal(reportService._isPartialMonth('2026-12', '2026-12-31'), false);
    assert.equal(reportService._isPartialMonth('2024-02', '2024-02-29'), false);
    assert.equal(reportService._isPartialMonth('2024-02', '2024-02-28'), true);
    assert.equal(reportService._isPartialMonth('2025-02', '2025-02-28'), false);
    assert.equal(reportService._isPartialMonth('2026-06', null), true);
    assert.equal(reportService._isPartialMonth('2026-06', undefined), true);
  });

  it('_reduceGscRows: CTR and position are weighted by impressions, so a site with none weighs nothing', () => {
    const rows = [
      { clicks: 120, impressions: 4000, ctr: 3, position: 12, rangeEnd: '2026-11-30' },
      { clicks: 80, impressions: 2000, ctr: 4, position: 8, rangeEnd: '2026-11-28' },
      // A connected property with no impressions this month: the sync writes zeros.
      { clicks: 0, impressions: 0, ctr: 0, position: 0, rangeEnd: '2026-11-30' },
    ];
    const r = reportService._reduceGscRows(rows);
    assert.equal(r.sites, 3);
    assert.equal(r.clicks, 200);
    assert.equal(r.impressions, 6000);
    assert.equal(r.ctr, 3.33); // 200 / 6000, not the all-sites mean 2.33
    assert.equal(r.position, 10.7); // 64000 / 6000, not 6.7 (a fake improvement)
    assert.equal(r.dataThrough, '2026-11-28');
  });

  it('_reduceGscRows: no site with impressions keeps the "no data" zeros', () => {
    const r = reportService._reduceGscRows([
      { clicks: 0, impressions: 0, ctr: 0, position: 0, rangeEnd: '2026-11-30' },
      { clicks: 0, impressions: 0, ctr: 0, position: 0, rangeEnd: '2026-11-30' },
    ]);
    assert.equal(r.ctr, 0);
    assert.equal(r.position, 0);
    assert.equal(Number.isFinite(r.ctr) && Number.isFinite(r.position), true);
  });

  it('_shiftPeriod moves across year boundaries', () => {
    assert.equal(reportService._shiftPeriod('2026-01', -1), '2025-12');
    assert.equal(reportService._shiftPeriod('2026-06', -11), '2025-07');
    assert.equal(reportService._shiftPeriod('2025-12', 1), '2026-01');
    assert.equal(reportService._shiftPeriod('2026-03', -27), '2023-12');
    assert.equal(reportService._shiftPeriod('2026-03', 0), '2026-03');
  });

  it('fills months without rows from earlier reports baked from period rows, never from approximate or legacy ones', async () => {
    state.gscRows = [
      gscRow('2026-06', { clicks: 150, impressions: 4000, ctr: 3.5, position: 10 }),
      gscRow('2026-03', { clicks: 40, impressions: 800, ctr: 5, position: 7 }),
    ];
    state.reports = [
      // Real period numbers: used.
      storedReport('2026-04', { sites: 1, clicks: 60, impressions: 1200, avgCtr: 5, avgPosition: 6.5, dataThrough: '2026-04-30' }),
      // A mid-month report: used, labeled partial.
      storedReport('2026-01', { sites: 1, clicks: 20, impressions: 500, avgCtr: 4, avgPosition: 9, dataThrough: '2026-01-18' }),
      // The trailing-28-day fallback: never that month's data.
      storedReport('2026-05', { sites: 1, clicks: 999, impressions: 9999, avgCtr: 9, avgPosition: 1, approximate: true }),
      // Made before 7 Aug 2026: trailing 28 days with no flag and no dataThrough.
      storedReport('2026-02', { sites: 1, clicks: 888, impressions: 8888, avgCtr: 8, avgPosition: 2 }),
      // No GSC section at all.
      storedReport('2025-12', null),
      // Rows exist for March and its report counted no more sites: the rows win.
      storedReport('2026-03', { sites: 1, clicks: 777, impressions: 7777, avgCtr: 7, avgPosition: 3, dataThrough: '2026-03-31' }),
      // Outside the 12-month window.
      storedReport('2025-06', { sites: 1, clicks: 5, impressions: 50, avgCtr: 10, avgPosition: 2, dataThrough: '2025-06-30' }),
    ];

    const { gsc } = await generate();

    assert.deepEqual(gsc.history, [
      { period: '2026-01', clicks: 20, impressions: 500, ctr: 4, position: 9, partial: true },
      { period: '2026-03', clicks: 40, impressions: 800, ctr: 5, position: 7 },
      { period: '2026-04', clicks: 60, impressions: 1200, ctr: 5, position: 6.5 },
      { period: '2026-06', clicks: 150, impressions: 4000, ctr: 3.75, position: 10 },
    ]);

    // One read, for every month of the window before the report month (a
    // month with rows can still lose to its report: see below), with only
    // the fields a point needs plus the site count and the formula marker.
    assert.equal(state.reportQueries.length, 1);
    const { query, projection } = state.reportQueries[0];
    assert.deepEqual(query.period.$in, [
      '2025-07', '2025-08', '2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05',
    ]);
    assert.equal(String(query.workspaceId), String(WS_ID));
    assert.deepEqual(query['data.gsc.approximate'], { $ne: true });
    assert.deepEqual(query['data.gsc.clicks'], { $type: 'number' });
    assert.deepEqual(query['data.gsc.dataThrough'], { $type: 'string' });
    assert.deepEqual(String(projection).split(/\s+/).sort(), [
      'data.gsc.avgCtr', 'data.gsc.avgPosition', 'data.gsc.clicks', 'data.gsc.dataThrough', 'data.gsc.impressions',
      'data.gsc.ratesWeighted', 'data.gsc.sites', 'period',
    ]);
  });

  it('every month has rows and no report counted more sites: the rows win', async () => {
    state.gscRows = Array.from({ length: 12 }, (_, i) =>
      gscRow(reportService._shiftPeriod('2026-06', -i), { clicks: i, impressions: 10 * i, ctr: 1, position: 2 })
    );
    // Same site count as the rows, or fewer (a site added since): rows win.
    state.reports = [
      storedReport('2026-03', { sites: 1, clicks: 999, impressions: 9999, avgCtr: 9, avgPosition: 1, dataThrough: '2026-03-31', ratesWeighted: true }),
      storedReport('2026-04', { sites: 0, clicks: 888, impressions: 8888, avgCtr: 8, avgPosition: 2, dataThrough: '2026-04-30', ratesWeighted: true }),
    ];
    const { gsc } = await generate();
    assert.equal(gsc.history.length, 12);
    assert.deepEqual(gsc.history.find((p) => p.period === '2026-03'), { period: '2026-03', clicks: 3, impressions: 30, ctr: 10, position: 2 });
    assert.deepEqual(gsc.history.find((p) => p.period === '2026-04'), { period: '2026-04', clicks: 2, impressions: 20, ctr: 10, position: 2 });
    assert.equal(state.reportQueries.length, 1);
  });

  it('a month whose rows cover fewer sites than its own report comes from that report (a removed and re-added site)', async () => {
    // The blog kept its rows for every month. The main property was removed
    // and added back: its rows were deleted for every month, and the sync
    // wrote only the last two months again.
    const blog = new ObjectId();
    const main = new ObjectId();
    const row = (siteId, period, values) => ({ ...gscRow(period, values), siteId });
    state.gscRows = [
      ...['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06'].map((p) =>
        row(blog, p, { clicks: 300, impressions: 9000, ctr: 3.3, position: 14 })
      ),
      row(main, '2026-05', { clicks: 12000, impressions: 400000, ctr: 3, position: 8 }),
      row(main, '2026-06', { clicks: 12100, impressions: 401000, ctr: 3.02, position: 8 }),
    ];
    state.reports = [
      // Made since the formula change: its CTR and position are used too.
      storedReport('2026-02', { sites: 2, clicks: 12300, impressions: 409000, avgCtr: 3.15, avgPosition: 11, dataThrough: '2026-02-28', ratesWeighted: true }),
      // Made before it, over 2 sites: totals only (see the formula test).
      storedReport('2026-03', { sites: 2, clicks: 12250, impressions: 408000, avgCtr: 1.6, avgPosition: 4.1, dataThrough: '2026-03-31' }),
      // A mid-month report keeps its partial flag.
      storedReport('2026-04', { sites: 2, clicks: 6100, impressions: 200000, avgCtr: 3.1, avgPosition: 10.9, dataThrough: '2026-04-15', ratesWeighted: true }),
      // May has both sites' rows again: the rows win over its report.
      storedReport('2026-05', { sites: 2, clicks: 1, impressions: 2, avgCtr: 3, avgPosition: 4, dataThrough: '2026-05-31', ratesWeighted: true }),
    ];

    const { gsc } = await generate();

    assert.deepEqual(gsc.history, [
      // No report for January: the rows left are all there is.
      { period: '2026-01', clicks: 300, impressions: 9000, ctr: 3.33, position: 14 },
      { period: '2026-02', clicks: 12300, impressions: 409000, ctr: 3.15, position: 11 },
      { period: '2026-03', clicks: 12250, impressions: 408000, ctr: null, position: null },
      { period: '2026-04', clicks: 6100, impressions: 200000, ctr: 3.1, position: 10.9, partial: true },
      { period: '2026-05', clicks: 12300, impressions: 409000, ctr: 3.01, position: 8.1 },
      { period: '2026-06', clicks: 12400, impressions: 410000, ctr: 3.02, position: 8.1 },
    ]);
    // Display-safe points: the site count and the marker stay in the report.
    for (const p of gsc.history) {
      assert.deepEqual(Object.keys(p).filter((k) => k !== 'partial').sort(), ['clicks', 'ctr', 'impressions', 'period', 'position']);
    }
  });

  it('a report replaces rows only when it is eligible and counted MORE sites than the month has rows', async () => {
    const rowsFor = (period, n) =>
      Array.from({ length: n }, () => gscRow(period, { clicks: 10, impressions: 100, ctr: 10, position: 5 }));
    state.gscRows = [
      ...rowsFor('2026-01', 2), // report counted 1: rows win (a site was added since)
      ...rowsFor('2026-02', 2), // report counted 2: rows win
      ...rowsFor('2026-03', 1), // report counted 3: the report wins
      ...rowsFor('2026-04', 1), // report has no site count (legacy): rows win
      ...rowsFor('2026-05', 1), // report counted 3 but is the approximate fallback: rows win
      ...rowsFor('2025-12', 1), // report counted 3 but has no dataThrough (pre Aug 2026): rows win
      ...rowsFor('2026-06', 1),
    ];
    const report = (period, extra) =>
      storedReport(period, { clicks: 5000, impressions: 90000, avgCtr: 2, avgPosition: 7, dataThrough: `${period}-${lastDay(period)}`, ratesWeighted: true, ...extra });
    state.reports = [
      report('2026-01', { sites: 1 }),
      report('2026-02', { sites: 2 }),
      report('2026-03', { sites: 3 }),
      report('2026-04', {}),
      report('2026-05', { sites: 3, approximate: true }),
      report('2025-12', { sites: 3, dataThrough: undefined }),
    ];

    const { gsc } = await generate();

    const clicks = Object.fromEntries(gsc.history.map((p) => [p.period, p.clicks]));
    assert.deepEqual(clicks, {
      '2025-12': 10, '2026-01': 20, '2026-02': 20, '2026-03': 5000, '2026-04': 10, '2026-05': 10, '2026-06': 10,
    });
  });

  it('a month from a report keeps CTR and position only when the report used the same formula', async () => {
    state.gscRows = [gscRow('2026-06', { clicks: 150, impressions: 4000, ctr: 3.5, position: 10 })];
    const base = (period) => ({ clicks: 400, impressions: 9000, avgCtr: 1.6, avgPosition: 4.1, dataThrough: `${period}-${lastDay(period)}` });
    state.reports = [
      // Older multi-site report: its means counted 0-impression sites.
      storedReport('2026-01', { ...base('2026-01'), sites: 3 }),
      // Older single-site report: both formulas agree.
      storedReport('2026-02', { ...base('2026-02'), sites: 1 }),
      // Made since the change: marked.
      storedReport('2026-03', { ...base('2026-03'), sites: 3, ratesWeighted: true }),
      // Marked, but its rates are missing: totals only, never dropped.
      storedReport('2026-04', { ...base('2026-04'), sites: 2, ratesWeighted: true, avgCtr: null, avgPosition: undefined }),
      // No impressions total: not a usable month (a gap).
      storedReport('2026-05', { ...base('2026-05'), sites: 1, impressions: null }),
    ];

    const { gsc } = await generate();

    assert.deepEqual(gsc.history, [
      { period: '2026-01', clicks: 400, impressions: 9000, ctr: null, position: null },
      { period: '2026-02', clicks: 400, impressions: 9000, ctr: 1.6, position: 4.1 },
      { period: '2026-03', clicks: 400, impressions: 9000, ctr: 1.6, position: 4.1 },
      { period: '2026-04', clicks: 400, impressions: 9000, ctr: null, position: null },
      { period: '2026-06', clicks: 150, impressions: 4000, ctr: 3.75, position: 10 },
    ]);
  });

  it('new reports mark their rates as weighted by impressions (period rows and the fallback)', async () => {
    state.gscRows = [
      gscRow('2026-06', { clicks: 150, impressions: 4000, ctr: 3.5, position: 10 }),
      gscRow('2026-06', { clicks: 0, impressions: 0, ctr: 0, position: 0 }),
    ];
    const { gsc } = await generate();
    assert.equal(gsc.ratesWeighted, true);
    assert.equal(gsc.avgPosition, 10, 'the 0-impression site weighs nothing');
    assert.equal(gsc.history[gsc.history.length - 1].ratesWeighted, undefined, 'points stay display-safe');

    state.gscRows = [];
    // W5: the snapshot counts only when taken inside the period or up to 7 days after.
    state.sites = [{ _id: new ObjectId(), url: 'https://acme.com', snapshotStats: { clicks: 10, impressions: 200, ctr: 5, position: 3, updatedAt: new Date('2026-06-20T00:00:00Z') } }];
    const fallback = (await generate()).gsc;
    assert.equal(fallback.approximate, true);
    assert.equal(fallback.ratesWeighted, true);
  });

  it('a month with neither rows nor a report is a gap, never a zero', async () => {
    state.gscRows = [
      gscRow('2026-06', { clicks: 15, impressions: 400, ctr: 3.75, position: 9 }),
      gscRow('2026-02', { clicks: 12, impressions: 350, ctr: 3.43, position: 9.5 }),
    ];
    const { gsc } = await generate();
    assert.deepEqual(gsc.history.map((p) => p.period), ['2026-02', '2026-06']);
    assert.ok(gsc.history.every((p) => p.clicks > 0 && p.impressions > 0));
  });

  it('caps at 12 points ending at the report month, across a year boundary', async () => {
    // 16 months of rows, Oct 2024 to Jan 2026. Jan 2026's window is Feb 2025 to Jan 2026.
    state.gscRows = Array.from({ length: 16 }, (_, i) =>
      gscRow(reportService._shiftPeriod('2026-01', -i), { clicks: 100 + i, impressions: 1000, ctr: 2, position: 5 })
    );
    const { gsc } = await generate('2026-01');

    assert.equal(gsc.history.length, 12);
    assert.equal(gsc.history[0].period, '2025-02');
    assert.equal(gsc.history[11].period, '2026-01');
    const periods = gsc.history.map((p) => p.period);
    assert.deepEqual(periods, [...periods].sort()); // ascending
    assert.deepEqual(rangeQueries()[0].query.period, { $gte: '2025-02', $lte: '2026-01' });
  });

  it('_aggregateGscHistory never returns more than 12 points, even from an over-wide read', async () => {
    GscPeriodStat.find = () =>
      chainOf(async () =>
        Array.from({ length: 20 }, (_, i) => gscRow(reportService._shiftPeriod('2026-06', -i), { clicks: 1, impressions: 2, ctr: 3, position: 4 }))
      );
    const history = await reportService._aggregateGscHistory(WS_ID, '2026-06', {
      clicks: 1, impressions: 2, avgCtr: 3, avgPosition: 4, dataThrough: '2026-06-30',
    });
    assert.equal(history.length, 12);
    assert.equal(history[0].period, '2025-07');
    assert.equal(history[11].period, '2026-06');
  });

  it('approximate GSC (the snapshotStats fallback) gets no history and makes no history reads', async () => {
    state.gscRows = [gscRow('2026-05', { clicks: 70, impressions: 1500, ctr: 4.67, position: 9.4 })];
    state.sites = [{ _id: new ObjectId(), url: 'https://acme.com', snapshotStats: { clicks: 10, impressions: 200, ctr: 5, position: 3, updatedAt: new Date('2026-06-20T00:00:00Z') } }];
    state.reports = [storedReport('2026-04', { clicks: 60, impressions: 1200, avgCtr: 5, avgPosition: 6.5, dataThrough: '2026-04-30' })];

    const { gsc, sourceErrors } = await generate();

    assert.equal(gsc.approximate, true);
    assert.equal('history' in gsc, false);
    assert.equal(rangeQueries().length, 0);
    assert.equal(state.reportQueries.length, 0);
    assert.equal(sourceErrors, undefined);
  });

  it('no GSC data at all: gsc stays null, no history reads', async () => {
    const { gsc } = await generate();
    assert.equal(gsc, null);
    assert.equal(rangeQueries().length, 0);
    assert.equal(state.reportQueries.length, 0);
  });

  it('a history failure keeps the headline and lands in sourceErrors as gsc_history', async () => {
    state.gscRows = [gscRow('2026-06', { clicks: 150, impressions: 4000, ctr: 3.5, position: 10 })];
    state.gscRangeError = new Error('range read timed out');

    const { gsc, sourceErrors } = await generate();

    assert.equal(gsc.clicks, 150);
    assert.equal(gsc.avgCtr, 3.75);
    assert.equal('history' in gsc, false);
    assert.deepEqual(sourceErrors, [{ source: 'gsc_history', error: 'range read timed out' }]);
  });

  it('a failing report read (gap fill) is the same: headline kept, gsc_history error', async () => {
    state.gscRows = [gscRow('2026-06', { clicks: 150, impressions: 4000, ctr: 3.5, position: 10 })];
    state.reportFindError = new Error('reports unavailable');

    const { gsc, sourceErrors } = await generate();

    assert.equal(gsc.clicks, 150);
    assert.equal('history' in gsc, false);
    assert.equal(sourceErrors.length, 1);
    assert.equal(sourceErrors[0].source, 'gsc_history');
  });

  it('a range read that no longer sees the report month (raced a delete) ships no history and reads no reports', async () => {
    state.gscRows = [
      gscRow('2026-06', { clicks: 150, impressions: 4000, ctr: 3.5, position: 10 }),
      gscRow('2026-05', { clicks: 70, impressions: 1500, ctr: 4.67, position: 9.4 }),
    ];
    state.rangeReadDropsMonth = '2026-06';

    const { gsc, sourceErrors } = await generate();

    assert.equal(gsc.clicks, 150);
    assert.equal('history' in gsc, false);
    assert.equal(state.reportQueries.length, 0);
    assert.equal(sourceErrors, undefined);
  });

  it('the report month always comes from the headline, even when the range read sees newer numbers', async () => {
    // A sync landing between the two reads: the range read sees June updated.
    const june = gscRow('2026-06', { clicks: 150, impressions: 4000, ctr: 3.5, position: 10 });
    state.gscRows = [june];
    const realFind = GscPeriodStat.find;
    GscPeriodStat.find = (query, projection) => {
      const chain = realFind(query, projection);
      if (typeof query.period === 'object') june.clicks = 175; // after the headline read
      return chain;
    };

    const { gsc } = await generate();

    assert.equal(gsc.clicks, 150);
    assert.deepEqual(gsc.history, [{ period: '2026-06', clicks: 150, impressions: 4000, ctr: 3.75, position: 10 }]);
  });
});

// ─── tracker.sources ─────────────────────────────────────────────────

/** One enrichment entry (one prompt of one monitor), platforms already error-free. */
function entry(domain, platforms, prompt = 'best crm for startups') {
  return { monitorName: domain, domain, ownBrand: null, isHidden: null, prompt, platforms };
}
const ans = (platformId, citedUrls) => ({ platformId, mentioned: false, cited: false, citedUrls });

describe('tracker.sources (_trackerSources)', () => {
  it('counts a domain once per answer, lower-cased, with the leading www. stripped', () => {
    const sources = reportService._trackerSources([
      entry('acme.com', [
        ans('chatgpt', ['https://www.G2.com/a', 'https://g2.com/b', 'https://WWW.g2.com/c?x=1', 'https://news.g2.com/d']),
        ans('gemini', ['https://g2.com/e']),
      ]),
    ]);
    assert.equal(sources.totalAnswers, 2);
    assert.equal(sources.answersWithSources, 2);
    assert.deepEqual(sources.rows, [
      { domain: 'g2.com', answers: 2, prompts: 1, engines: ['chatgpt', 'gemini'], isOwn: false },
      { domain: 'news.g2.com', answers: 1, prompts: 1, engines: ['chatgpt'], isOwn: false },
    ]);
  });

  it('skips URLs that do not parse or are not http(s); an answer with none left has no sources', () => {
    const sources = reportService._trackerSources([
      entry('acme.com', [
        ans('chatgpt', ['not a url', 'ftp://files.example.com/x', 'javascript:alert(1)', '', null, 42, 'https://ok.example/']),
        ans('gemini', ['garbage', 'mailto:someone@example.com']),
        ans('claude', []),
        ans('perplexity', undefined),
      ]),
    ]);
    assert.equal(sources.totalAnswers, 4);
    assert.equal(sources.answersWithSources, 1);
    assert.deepEqual(sources.rows.map((r) => r.domain), ['ok.example']);
  });

  it('isOwn uses citationsWon\'s matcher: the monitor\'s domain and its subdomains, nothing that only looks alike', () => {
    const sources = reportService._trackerSources([
      entry('acme.com', [
        ans('chatgpt', ['https://www.acme.com/pricing', 'https://blog.acme.com/post', 'https://realacme.com/', 'https://acme.com.evil.io/x']),
      ]),
    ]);
    const own = Object.fromEntries(sources.rows.map((r) => [r.domain, r.isOwn]));
    assert.deepEqual(own, { 'acme.com': true, 'acme.com.evil.io': false, 'blog.acme.com': true, 'realacme.com': false });
  });

  it('isOwn follows the answer\'s own monitor (multi-monitor)', () => {
    const sources = reportService._trackerSources([
      entry('alpha.com', [ans('chatgpt', ['https://beta.com/x'])], 'question one'),
      entry('beta.com', [ans('chatgpt', ['https://beta.com/y'])], 'question two'),
      entry('beta.com', [ans('gemini', ['https://alpha-reviews.com/z'])], 'question three'),
    ]);
    const beta = sources.rows.find((r) => r.domain === 'beta.com');
    assert.deepEqual(beta, { domain: 'beta.com', answers: 2, prompts: 2, engines: ['chatgpt'], isOwn: true });
    assert.equal(sources.rows.find((r) => r.domain === 'alpha-reviews.com').isOwn, false);
  });

  it('distinct prompts and engines per domain; engines in the report order, then A to Z', () => {
    const sources = reportService._trackerSources([
      entry('acme.com', [
        ans('perplexity', ['https://wiki.example/a']),
        ans('grok', ['https://wiki.example/b']),
        ans('chatgpt', ['https://wiki.example/c']),
      ], 'p1'),
      entry('acme.com', [
        ans('deepseek', ['https://wiki.example/d']),
        ans('claude', ['https://wiki.example/e']),
        ans('chatgpt', ['https://wiki.example/f']),
      ], 'p2'),
    ]);
    assert.deepEqual(sources.rows, [
      { domain: 'wiki.example', answers: 6, prompts: 2, engines: ['chatgpt', 'claude', 'perplexity', 'deepseek', 'grok'], isOwn: false },
    ]);
  });

  it('sorts by answers desc, then domain A to Z', () => {
    const sources = reportService._trackerSources([
      entry('acme.com', [
        ans('chatgpt', ['https://zeta.com', 'https://beta.com', 'https://alpha.com']),
        ans('gemini', ['https://zeta.com', 'https://beta.com']),
        ans('claude', ['https://zeta.com']),
      ]),
    ]);
    assert.deepEqual(sources.rows.map((r) => [r.domain, r.answers]), [['zeta.com', 3], ['beta.com', 2], ['alpha.com', 1]]);
  });

  it('keeps the top 10 and appends the own domain when it falls outside them', () => {
    // 12 third-party domains cited by 3 answers each; the own site by one.
    const thirdParty = Array.from({ length: 12 }, (_, i) => `https://site${String(i).padStart(2, '0')}.example/page`);
    const sources = reportService._trackerSources([
      entry('acme.com', [
        ans('chatgpt', [...thirdParty, 'https://acme.com/pricing']),
        ans('gemini', thirdParty),
        ans('claude', thirdParty),
      ]),
    ]);
    assert.equal(sources.rows.length, 11);
    assert.deepEqual(sources.rows.slice(0, 10).map((r) => r.domain), thirdParty.slice(0, 10).map((u) => new URL(u).hostname));
    assert.deepEqual(sources.rows[10], { domain: 'acme.com', answers: 1, prompts: 1, engines: ['chatgpt'], isOwn: true });
  });

  it('an own domain inside the top 10 is not repeated; own hosts outside are capped at 3', () => {
    const inside = reportService._trackerSources([
      entry('acme.com', [ans('chatgpt', ['https://acme.com/a', 'https://other.example/b'])]),
    ]);
    assert.deepEqual(inside.rows.map((r) => r.domain), ['acme.com', 'other.example']);

    const thirdParty = Array.from({ length: 10 }, (_, i) => `https://site${i}.example/`);
    const ownHosts = ['a', 'b', 'c', 'd', 'e'].map((s) => `https://${s}.acme.com/`);
    const outside = reportService._trackerSources([
      entry('acme.com', [ans('chatgpt', [...thirdParty, ...ownHosts]), ans('gemini', thirdParty)]),
    ]);
    assert.equal(outside.rows.length, 13);
    assert.deepEqual(outside.rows.slice(10).map((r) => r.domain), ['a.acme.com', 'b.acme.com', 'c.acme.com']);
    assert.ok(outside.rows.slice(10).every((r) => r.isOwn));
  });

  it('null (key absent) when no answer cited anything', () => {
    assert.equal(reportService._trackerSources([entry('acme.com', [ans('chatgpt', []), ans('gemini', ['nope'])])]), null);
    assert.equal(reportService._trackerSources([]), null);
  });

  it('_sourceHost: hostnames only', () => {
    assert.equal(reportService._sourceHost('https://WWW.Example.COM/Path?q=1#x'), 'example.com');
    assert.equal(reportService._sourceHost('http://example.com.:8080/'), 'example.com');
    assert.equal(reportService._sourceHost('https://www2.example.com/'), 'www2.example.com');
    assert.equal(reportService._sourceHost('example.com/no-scheme'), null);
    assert.equal(reportService._sourceHost('data:text/plain,hi'), null);
  });
});

describe('tracker.sources in a generated report', () => {
  const answer = (platformId, citedUrls, extra = {}) => ({
    platformId, mentioned: false, cited: false, position: null, brandRanking: [], citedUrls, aiResponse: '', error: false, ...extra,
  });
  const scanOf = (results) => ({
    _id: new ObjectId(),
    completedAt: new Date('2026-06-20T00:00:00Z'),
    trigger: 'scheduled',
    status: 'ready',
    results: results.map((r) => ({ promptId: new ObjectId(), ...r })),
    competitorResults: [],
  });

  it('built from the view\'s answers: errored answers skipped, own site flagged, hostnames only', async () => {
    state.trackers = [{ _id: new ObjectId(), name: 'Acme', domain: 'acme.com', dismissedCompetitors: [] }];
    state.latestScan = scanOf([
      {
        prompt: 'best crm for startups',
        platforms: [
          answer('chatgpt', ['https://www.g2.com/crm', 'https://acme.com/pricing'], { mentioned: true, cited: true, position: 2 }),
          answer('gemini', ['https://g2.com/other']),
          answer('perplexity', ['https://errored.example/x'], { error: true }),
        ],
      },
      {
        prompt: 'crm with email sync',
        platforms: [answer('chatgpt', ['https://capterra.com/x']), answer('claude', [])],
      },
    ]);

    const { tracker } = await generate();

    assert.deepEqual(tracker.sources, {
      answersWithSources: 3,
      totalAnswers: 4,
      rows: [
        { domain: 'g2.com', answers: 2, prompts: 1, engines: ['chatgpt', 'gemini'], isOwn: false },
        { domain: 'acme.com', answers: 1, prompts: 1, engines: ['chatgpt'], isOwn: true },
        { domain: 'capterra.com', answers: 1, prompts: 1, engines: ['chatgpt'], isOwn: false },
      ],
    });
    // The own row agrees with citationsWon (same matcher).
    assert.deepEqual(tracker.citationsWon.map((c) => c.url), ['https://acme.com/pricing']);
    const json = JSON.stringify(tracker.sources);
    assert.ok(!json.includes('://') && !json.includes('/pricing') && !json.includes('errored'), json);
  });

  it('absent when no answer cited anything, while the other enrichment keys stay', async () => {
    state.trackers = [{ _id: new ObjectId(), name: 'Acme', domain: 'acme.com', dismissedCompetitors: [] }];
    state.latestScan = scanOf([
      { prompt: 'best crm', platforms: [answer('chatgpt', []), answer('gemini', ['https://cited.example/'], { error: true })] },
    ]);

    const { tracker } = await generate();

    assert.ok(Array.isArray(tracker.engines) && tracker.engines.length === 1);
    assert.equal('sources' in tracker, false);
  });
});

describe('tracker.competitorsOther (brands cut by the 10-rival cap)', () => {
  const answer = (platformId, extra = {}) => ({
    platformId, mentioned: true, cited: false, position: 1, brandRanking: [], citedUrls: [], aiResponse: '', error: false, ...extra,
  });
  const scanWith = (competitorResults) => ({
    _id: new ObjectId(),
    completedAt: new Date('2026-06-20T00:00:00Z'),
    trigger: 'scheduled',
    status: 'ready',
    results: [{ promptId: new ObjectId(), prompt: 'best crm', platforms: [answer('chatgpt')] }],
    competitorResults,
  });
  const rival = (i, mentions) => ({ name: `Rival ${String(i).padStart(2, '0')}`, mentions, citations: 0, visibility: 10, isOwn: false });

  it('aggregates the rivals beyond the cap so share charts stay exact', async () => {
    state.trackers = [{ _id: new ObjectId(), name: 'Acme', domain: 'acme.com', dismissedCompetitors: [] }];
    const rivals = Array.from({ length: 12 }, (_, i) => rival(i + 1, 30 - i));
    state.latestScan = scanWith([{ name: 'acme', mentions: 40, citations: 3, visibility: 50, isOwn: true }, ...rivals]);

    const { tracker } = await generate();

    assert.equal(tracker.competitors.length, 11, 'own row + 10 rivals');
    // Rivals sort by mentions desc: the two cut are the 19- and 20-mention ones.
    assert.deepEqual(tracker.competitorsOther, { brands: 2, mentions: 19 + 20 });
  });

  it('absent when nothing was cut', async () => {
    state.trackers = [{ _id: new ObjectId(), name: 'Acme', domain: 'acme.com', dismissedCompetitors: [] }];
    state.latestScan = scanWith([{ name: 'acme', mentions: 40, citations: 3, visibility: 50, isOwn: true }, rival(1, 9), rival(2, 8)]);

    const { tracker } = await generate();

    assert.equal(tracker.competitors.length, 3);
    assert.equal('competitorsOther' in tracker, false);
  });
});
