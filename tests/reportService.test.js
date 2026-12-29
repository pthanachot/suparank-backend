const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const ReportSnapshot = require('../src/models/ReportSnapshot');
const ReportShare = require('../src/models/ReportShare');
const Workspace = require('../src/models/Workspace');
const Organization = require('../src/models/Organization');
const Content = require('../src/models/Content');
const AiTracker = require('../src/models/AiTracker');
const AiTrackerScan = require('../src/models/AiTrackerScan');
const AiTrackerPrompt = require('../src/models/AiTrackerPrompt');
const Site = require('../src/models/Site');
const GscPeriodStat = require('../src/models/GscPeriodStat');
const Opportunity = require('../src/models/Opportunity');
const brandService = require('../src/services/brandService');
const outcomeService = require('../src/services/outcomeService');
const aiVisitReport = require('../src/services/aiVisitReportService');
const reportService = require('../src/services/reportService');

const { ObjectId } = mongoose.Types;

// ─── Period helpers ──────────────────────────────────────────────

describe('reportService period validation', () => {
  it('accepts YYYY-MM', () => {
    assert.equal(reportService.isValidPeriod('2026-06'), true);
    assert.equal(reportService.isValidPeriod('1999-01'), true);
    assert.equal(reportService.isValidPeriod('2026-12'), true);
  });

  it('rejects malformed periods', () => {
    for (const bad of ['2026-13', '2026-00', '2026-6', '202606', '2026-06-01', 'garbage', '', null, undefined, 202606]) {
      assert.equal(reportService.isValidPeriod(bad), false, `expected invalid: ${bad}`);
    }
  });

  it('periodBounds returns UTC month [start, end)', () => {
    const { start, end } = reportService.periodBounds('2026-06');
    assert.equal(start.toISOString(), '2026-06-01T00:00:00.000Z');
    assert.equal(end.toISOString(), '2026-07-01T00:00:00.000Z');
  });

  it('previousPeriod handles the January wrap', () => {
    assert.equal(reportService.previousPeriod(new Date(Date.UTC(2026, 0, 15))), '2025-12');
    assert.equal(reportService.previousPeriod(new Date(Date.UTC(2026, 6, 1))), '2026-06');
    assert.equal(reportService.currentPeriod(new Date(Date.UTC(2026, 6, 3))), '2026-07');
  });

  it('formatPeriodLabel renders a human-readable month for client emails', () => {
    assert.equal(reportService.formatPeriodLabel('2026-06'), 'June 2026');
    assert.equal(reportService.formatPeriodLabel('2025-12'), 'December 2025');
    // malformed input falls back to the raw string, never throws
    assert.equal(reportService.formatPeriodLabel('nonsense'), 'nonsense');
    assert.equal(reportService.formatPeriodLabel(''), '');
    assert.equal(reportService.formatPeriodLabel(null), '');
  });
});

// ─── Token hashing (mirrors Invite semantics) ────────────────────

describe('ReportShare.hashToken', () => {
  it('is deterministic and does not store the raw token', () => {
    const raw = 'b'.repeat(64);
    assert.equal(ReportShare.hashToken(raw), ReportShare.hashToken(raw));
    assert.equal(ReportShare.hashToken(raw).length, 64); // sha256 hex
    assert.notEqual(ReportShare.hashToken(raw), raw);
    assert.notEqual(ReportShare.hashToken('a'), ReportShare.hashToken('b'));
  });
});

// ─── Stubbed-model harness ───────────────────────────────────────

const originals = {
  wsFindById: Workspace.findById,
  orgFindById: Organization.findById,
  contentCount: Content.countDocuments,
  contentAggregate: Content.aggregate,
  contentFind: Content.find,
  trackerFind: AiTracker.find,
  scanCount: AiTrackerScan.countDocuments,
  scanFindOne: AiTrackerScan.findOne,
  scanFind: AiTrackerScan.find,
  promptFind: AiTrackerPrompt.find,
  siteFind: Site.find,
  gscPeriodFind: GscPeriodStat.find,
  oppFind: Opportunity.find,
  snapFindOneAndUpdate: ReportSnapshot.findOneAndUpdate,
  snapFindById: ReportSnapshot.findById,
  snapFindOne: ReportSnapshot.findOne,
  shareCreate: ReportShare.create,
  shareFindOne: ReportShare.findOne,
  shareDeleteMany: ReportShare.deleteMany,
  getBrandForOrg: brandService.getBrandForOrg,
  getReportDeltas: outcomeService.getReportDeltas,
  aiVisitsAggregate: aiVisitReport.aggregateForReport,
  aiVisitsReason: aiVisitReport.aiVisitsReason,
  aiVisitsCompare: aiVisitReport.comparePreviousMonth,
};

let state;

beforeEach(() => {
  state = {
    workspace: { _id: new ObjectId(), name: 'Acme SEO', organizationId: new ObjectId() },
    contentTotal: 0,
    contentInPeriod: 0,
    scoredAgg: [],
    topContent: [],
    trackers: [],
    scansInPeriod: 0,
    latestScan: null,
    // Per-tracker overrides (Phase 1 per-monitor aggregation). Keys are
    // String(trackerId); when a key is present it wins over the scalar
    // fallbacks above.
    scansByTracker: null,
    latestScanByTracker: null,
    // Phase 4 per-tracker fixtures
    baselineScanByTracker: null,
    trendScansByTracker: null, // newest-first arrays (code reverses)
    opportunityRows: [],
    contentPrevInPeriod: 0,
    gscPeriodRowsByPeriod: null, // { 'YYYY-MM': rows } — wins over gscPeriodRows
    sites: [],
    trackerFindError: null,
    upserts: [],
    snapshotById: null,
    createdShares: [],
    shares: [], // emulated ReportShare store for findValidByToken
    deletedShareFilters: [],
    // query capture (F1/F2 period-bound assertions)
    contentCountQueries: [],
    contentAggregateMatch: null,
    contentFindQuery: null,
    scanFindOneQuery: null,
    scanFindOneQueries: [],
    scanCountQueries: [],
    scanTrendQueries: [],
    scanTrendLimits: [],
    scanTrendProjections: [],
    opportunityQueries: [],
    promptQueries: [],
    promptsByTracker: null,
    scanViewQueries: [],
    scanViewSelects: [],
  };

  Workspace.findById = () => ({ select: () => ({ lean: async () => state.workspace }) });
  // BRD-12 / LIFE-2: resolvePublicReport reads the workspace's current org.
  state.org = { lifecycleStatus: 'active' };
  state.orgLookups = [];
  Organization.findById = (id) => {
    state.orgLookups.push(String(id));
    return { select: () => ({ lean: async () => state.org }) };
  };

  // The createdInPeriod query is the only one with a $gte lower bound; the
  // total / scored / top queries are bounded by createdAt.$lt only (F1).
  // Phase 4 deltas add a PREVIOUS-period $gte query (2026-05 for the
  // fixtures' 2026-06) — disambiguate on the lower bound's month.
  Content.countDocuments = async (query) => {
    state.contentCountQueries.push(query);
    const gte = query.createdAt && query.createdAt.$gte;
    if (!gte) return state.contentTotal;
    return gte.toISOString().startsWith('2026-05')
      ? state.contentPrevInPeriod
      : state.contentInPeriod;
  };
  Content.aggregate = async (pipeline) => {
    state.contentAggregateMatch = pipeline?.[0]?.$match || null;
    return state.scoredAgg;
  };
  Content.find = (query) => {
    state.contentFindQuery = query;
    return {
      select: () => ({ sort: () => ({ limit: () => ({ lean: async () => state.topContent }) }) }),
    };
  };

  AiTracker.find = () => {
    const resolve = async () => {
      if (state.trackerFindError) throw state.trackerFindError;
      return state.trackers;
    };
    // Supports .select().lean() and .select().sort().lean() (Phase 1 adds
    // a deterministic name sort). The stub returns fixtures in state order.
    const chain = { select: () => chain, sort: () => chain, lean: resolve };
    return chain;
  };
  // Phase 1: _aggregateTracker queries per trackerId (bare id, not $in).
  // Per-tracker maps drive multi-monitor fixtures; scalar state remains the
  // fallback for single-monitor tests.
  AiTrackerScan.countDocuments = async (query) => {
    state.scanCountQueries.push(query);
    const key = String(query?.trackerId);
    if (state.scansByTracker && key in state.scansByTracker) return state.scansByTracker[key];
    return state.scansInPeriod;
  };
  // Phase 4: findOne serves BOTH the latest-scan query (completedAt < period
  // end) and the baseline query (completedAt < period START). All fixtures
  // use period 2026-06 — disambiguate on the $lt bound.
  const PERIOD_START_ISO = '2026-06-01T00:00:00.000Z';
  AiTrackerScan.findOne = (query) => {
    state.scanFindOneQuery = query;
    state.scanFindOneQueries.push(query);
    const resolve = async () => {
      const key = String(query?.trackerId);
      const isBaseline = query?.completedAt?.$lt?.toISOString?.() === PERIOD_START_ISO;
      if (isBaseline) {
        return (state.baselineScanByTracker && state.baselineScanByTracker[key]) || null;
      }
      if (state.latestScanByTracker && key in state.latestScanByTracker) {
        return state.latestScanByTracker[key];
      }
      return state.latestScan;
    };
    const chain = { sort: () => chain, select: () => chain, lean: resolve };
    return chain;
  };
  // QA retest 2 (N7): the report reads the monitor's VIEW (each active
  // prompt's latest delivered result), like the dashboard. Fixture scans of a
  // tracker (latest + trend + baseline) form its scan history; the active
  // prompts default to every promptId those fixtures carry.
  const fixtureScans = (key) => {
    const all = [
      state.latestScanByTracker && key in state.latestScanByTracker
        ? state.latestScanByTracker[key]
        : state.latestScan,
      ...((state.trendScansByTracker && state.trendScansByTracker[key]) || []),
      (state.baselineScanByTracker && state.baselineScanByTracker[key]) || null,
    ].filter(Boolean);
    return [...new Set(all)];
  };
  AiTrackerPrompt.find = (query) => {
    state.promptQueries.push(query);
    const key = String(query?.trackerId);
    const resolve = async () => {
      if (state.promptsByTracker && key in state.promptsByTracker) return state.promptsByTracker[key];
      const ids = new Set();
      for (const s of fixtureScans(key)) for (const r of s.results || []) if (r.promptId) ids.add(String(r.promptId));
      return [...ids].map((id) => ({ _id: id, lastScannedAt: null }));
    };
    const chain = { select: () => chain, limit: () => chain, lean: resolve };
    return chain;
  };
  // Phase 4 trend list: newest-first, slim projection. Fixtures store
  // newest-first arrays (the code reverses to ascending). Only the trend
  // query filters on trigger; the view reads (window, recent, baseline,
  // answers) are served from the fixture history.
  AiTrackerScan.find = (query) => {
    if (query && !('trigger' in query)) {
      state.scanViewQueries.push(query);
      const chain = {
        sort: () => chain,
        limit: () => chain,
        select: (proj) => {
          state.scanViewSelects.push({ query, proj });
          return chain;
        },
        lean: async () => {
          if (query._id) return []; // answers: fixtures already carry aiResponse
          const lt = query.completedAt?.$lt;
          const lte = query.completedAt?.$lte;
          const gte = query.completedAt?.$gte;
          return fixtureScans(String(query.trackerId))
            .filter((s) => !s.completedAt || ((!lt || s.completedAt < lt) && (!lte || s.completedAt <= lte) && (!gte || s.completedAt >= gte)))
            .sort((a, b) => new Date(b.completedAt || 0) - new Date(a.completedAt || 0));
        },
      };
      return chain;
    }
    state.scanTrendQueries.push(query);
    const chain = {
      sort: () => chain,
      limit: (n) => {
        state.scanTrendLimits.push(n);
        return chain;
      },
      select: (proj) => {
        state.scanTrendProjections.push(proj);
        return chain;
      },
      lean: async () => {
        const key = String(query?.trackerId);
        return (state.trendScansByTracker && state.trendScansByTracker[key]) || [];
      },
    };
    return chain;
  };
  // Phase 4 opportunities: the service issues one DB-sorted query per
  // source — emulate the sort + limit so ranking tests reflect real reads.
  Opportunity.find = (query) => {
    state.opportunityQueries.push(query);
    let limit = Infinity;
    const chain = {
      select: () => chain,
      sort: () => chain,
      limit: (n) => {
        limit = n;
        return chain;
      },
      lean: async () =>
        state.opportunityRows
          .filter((r) => r.source === query.source)
          .sort((a, b) => (b.metrics?.potentialClicks ?? -1) - (a.metrics?.potentialClicks ?? -1))
          .slice(0, limit),
    };
    return chain;
  };

  Site.find = () => ({ select: () => ({ lean: async () => state.sites }) });

  // Phase 2: period-scoped GSC rows. Default [] → snapshotStats fallback.
  // Phase 4 deltas query the PREVIOUS period too — rows are period-keyed
  // via gscPeriodRowsByPeriod; the first-call capture stays the current-
  // period query (aggregation runs before deltas).
  state.gscPeriodRows = [];
  state.gscPeriodFindQuery = null;
  GscPeriodStat.find = (query) => {
    if (!state.gscPeriodFindQuery) state.gscPeriodFindQuery = query;
    return {
      lean: async () => {
        if (state.gscPeriodRowsByPeriod) return state.gscPeriodRowsByPeriod[query.period] || [];
        return query.period === '2026-06' ? state.gscPeriodRows : [];
      },
    };
  };

  ReportSnapshot.findOneAndUpdate = async (filter, update) => {
    state.upserts.push({ filter, update });
    return {
      _id: new ObjectId(),
      workspaceId: filter.workspaceId,
      period: filter.period,
      generatedAt: update.$set.generatedAt,
      organizationId: update.$set.organizationId,
      data: update.$set.data,
    };
  };
  ReportSnapshot.findById = () => {
    const doc = state.snapshotById;
    return {
      select: () => ({ lean: async () => doc }),
      lean: async () => doc,
    };
  };
  // Phase 5: generateSnapshot reads the existing snapshot's commentary to
  // carry it forward through full regenerates.
  state.existingSnapshot = null;
  ReportSnapshot.findOne = () => ({
    select: () => ({ lean: async () => state.existingSnapshot }),
    lean: async () => state.existingSnapshot,
  });

  ReportShare.create = async (doc) => {
    const created = { _id: new ObjectId(), ...doc };
    state.createdShares.push(created);
    state.shares.push(created);
    return created;
  };
  // findValidByToken calls this.findOne({ tokenHash, expiresAt: { $gt: now } })
  ReportShare.findOne = (query) => {
    const now = query.expiresAt?.$gt || new Date();
    const match =
      state.shares.find((s) => s.tokenHash === query.tokenHash && s.expiresAt > now) || null;
    return Promise.resolve(match);
  };
  ReportShare.deleteMany = async (filter) => {
    state.deletedShareFilters.push(filter);
    return { deletedCount: 1 };
  };

  brandService.getBrandForOrg = async () => ({
    brand: {
      productName: 'AgencyBrand',
      logoUrl: 'https://cdn.example.com/logo.png',
      primaryColor: '#123456',
      hideAttribution: true,
      supportEmail: 'secret-internal@agency.com',
    },
  });

  // Rec 14: outcomes source — stubbed (its own queries are covered in
  // outcomeService.test.js). state.outcomeDeltas drives the fixture.
  state.outcomeDeltas = [];
  outcomeService.getReportDeltas = async () => {
    if (state.outcomeDeltasError) throw state.outcomeDeltasError;
    return state.outcomeDeltas;
  };

  // AI Visits source: stubbed (its Mongo reads and the month-over-month
  // rules are covered in aiVisitReport.test.js). undefined = no tracked site.
  state.aiVisitsByPeriod = {};
  state.aiVisitsCalls = [];
  state.aiVisitsError = null;
  state.aiVisitsReason = 'not_installed';
  state.aiVisitsCompare = null;
  state.aiVisitsCompareCalls = [];
  state.aiVisitsCompareError = null;
  aiVisitReport.aggregateForReport = async (wsId, period, bounds, opts) => {
    state.aiVisitsCalls.push({ period, bounds, opts });
    if (state.aiVisitsError) throw state.aiVisitsError;
    return state.aiVisitsByPeriod[period];
  };
  aiVisitReport.aiVisitsReason = async () => state.aiVisitsReason;
  aiVisitReport.comparePreviousMonth = async (wsId, current, period) => {
    state.aiVisitsCompareCalls.push({ current, period });
    if (state.aiVisitsCompareError) throw state.aiVisitsCompareError;
    return state.aiVisitsCompare;
  };
});

afterEach(() => {
  Workspace.findById = originals.wsFindById;
  Organization.findById = originals.orgFindById;
  Content.countDocuments = originals.contentCount;
  Content.aggregate = originals.contentAggregate;
  Content.find = originals.contentFind;
  AiTracker.find = originals.trackerFind;
  AiTrackerScan.countDocuments = originals.scanCount;
  AiTrackerScan.findOne = originals.scanFindOne;
  AiTrackerScan.find = originals.scanFind;
  AiTrackerPrompt.find = originals.promptFind;
  Site.find = originals.siteFind;
  GscPeriodStat.find = originals.gscPeriodFind;
  Opportunity.find = originals.oppFind;
  ReportSnapshot.findOneAndUpdate = originals.snapFindOneAndUpdate;
  ReportSnapshot.findById = originals.snapFindById;
  ReportSnapshot.findOne = originals.snapFindOne;
  ReportShare.create = originals.shareCreate;
  ReportShare.findOne = originals.shareFindOne;
  ReportShare.deleteMany = originals.shareDeleteMany;
  brandService.getBrandForOrg = originals.getBrandForOrg;
  outcomeService.getReportDeltas = originals.getReportDeltas;
  aiVisitReport.aggregateForReport = originals.aiVisitsAggregate;
  aiVisitReport.aiVisitsReason = originals.aiVisitsReason;
  aiVisitReport.comparePreviousMonth = originals.aiVisitsCompare;
});

// ─── generateSnapshot ────────────────────────────────────────────

describe('reportService.generateSnapshot', () => {
  it('rejects an invalid period with status 400 (no workspace lookup)', async () => {
    await assert.rejects(
      () => reportService.generateSnapshot(state.workspace._id, '2026-13'),
      (err) => err.status === 400
    );
    await assert.rejects(
      () => reportService.generateSnapshot(state.workspace._id, 'June 2026'),
      (err) => err.status === 400
    );
    assert.equal(state.upserts.length, 0);
  });

  it('404s when the workspace is missing', async () => {
    state.workspace = null;
    await assert.rejects(
      () => reportService.generateSnapshot(new ObjectId(), '2026-06'),
      (err) => err.status === 404
    );
  });

  it('aggregates content, tracker and gsc into an idempotent upsert', async () => {
    state.contentTotal = 12;
    state.contentInPeriod = 4;
    state.scoredAgg = [{ _id: null, avgScore: 71.4, count: 9 }];
    state.topContent = [
      { contentNumber: 11111111, title: 'Best article', score: 92, wordCount: 1800, _id: new ObjectId() },
      { contentNumber: 22222222, title: 'Second', score: 85, wordCount: 1200, _id: new ObjectId() },
    ];
    const t1 = new ObjectId();
    const t2 = new ObjectId();
    state.trackers = [
      { _id: t1, name: 'Main site', domain: 'acme.com' },
      { _id: t2, name: 'Shop', domain: 'shop.acme.com' },
    ];
    // Per-monitor fixtures: t1 carries the period's scans, t2 is idle —
    // pre-Phase-1 this workspace reported t2 as covered ("monitors: 2")
    // while its numbers came from a single cross-tracker findOne.
    state.scansByTracker = { [String(t1)]: 3, [String(t2)]: 0 };
    state.latestScanByTracker = {
      [String(t1)]: {
        completedAt: new Date('2026-06-28T00:00:00Z'),
        results: [
          {
            promptId: new ObjectId(),
            prompt: 'best seo tool',
            platforms: [
              { platformId: 'chatgpt', mentioned: true, cited: true, position: 1, error: false },
              { platformId: 'gemini', mentioned: false, cited: false, error: false },
              { platformId: 'claude', mentioned: true, cited: false, position: 10, error: false },
              { platformId: 'perplexity', mentioned: false, cited: false, error: true }, // errored — excluded
            ],
          },
        ],
        competitorResults: [
          { name: 'Us', mentions: 2, isOwn: true },
          { name: 'Rival', mentions: 6 },
        ],
      },
      [String(t2)]: null,
    };
    state.sites = [
      { url: 'https://acme.com', snapshotStats: { clicks: 100, impressions: 4000, ctr: 2.5, position: 12.4, updatedAt: new Date('2026-06-30') } },
      { url: 'https://acme.dev', snapshotStats: null }, // never synced — excluded
    ];

    const snapshot = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const { data } = snapshot;

    assert.equal(data.workspaceName, 'Acme SEO');

    // content
    assert.equal(data.content.total, 12);
    assert.equal(data.content.createdInPeriod, 4);
    assert.equal(data.content.avgScore, 71);
    assert.equal(data.content.scoredCount, 9);
    assert.equal(data.content.topContent.length, 2);
    assert.deepEqual(Object.keys(data.content.topContent[0]).sort(), ['contentNumber', 'score', 'title', 'wordCount']);

    // tracker: 3 valid platforms, 2 mentioned → 67% mention rate;
    // positions 1 & 10 → positionScore 50; citationRate 50 →
    // visibility = 66.7*0.4 + 50*0.3 + 50*0.3 = 56.7 → 57
    assert.equal(data.tracker.monitors, 2);
    assert.equal(data.tracker.scansInPeriod, 3); // summed per monitor: 3 + 0
    assert.equal(data.tracker.latest.mentionRate, 67);
    assert.equal(data.tracker.latest.visibility, 57);
    assert.equal(data.tracker.latest.shareOfVoice, 25); // 2 own / 8 total
    assert.ok(data.tracker.latest.scannedAt);

    // Phase 1: per-monitor rows — the idle monitor is visibly unscanned
    // instead of silently borrowing the other monitor's numbers.
    assert.equal(data.tracker.monitorsDetail.length, 2);
    assert.deepEqual(
      data.tracker.monitorsDetail.map((m) => m.name),
      ['Main site', 'Shop']
    );
    assert.equal(data.tracker.monitorsDetail[0].scansInPeriod, 3);
    assert.equal(data.tracker.monitorsDetail[0].latest.visibility, 57);
    assert.equal(data.tracker.monitorsDetail[1].scansInPeriod, 0);
    assert.equal(data.tracker.monitorsDetail[1].latest, null);

    // gsc: only the site with local snapshotStats counts. No period rows in
    // this fixture → snapshotStats fallback, which must self-identify as
    // approximate (trailing-28d data under a named month).
    assert.equal(data.gsc.sites, 1);
    assert.equal(data.gsc.clicks, 100);
    assert.equal(data.gsc.impressions, 4000);
    assert.equal(data.gsc.avgPosition, 12.4);
    assert.equal(data.gsc.approximate, true);

    assert.equal(data.sourceErrors, undefined);

    // Idempotent upsert keyed by {workspaceId, period}
    assert.equal(state.upserts.length, 1);
    assert.deepEqual(state.upserts[0].filter, { workspaceId: state.workspace._id, period: '2026-06' });
    assert.equal(state.upserts[0].update.$set.organizationId, state.workspace.organizationId);
  });

  it('bounds content queries by createdAt < periodEnd (library as of period end)', async () => {
    await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const end = new Date(Date.UTC(2026, 6, 1)); // 2026-07-01
    const start = new Date(Date.UTC(2026, 5, 1));

    // total: as-of-period-end, upper bound only
    const totalQuery = state.contentCountQueries.find((q) => q.createdAt && !q.createdAt.$gte);
    assert.ok(totalQuery, 'total count must be bounded by createdAt');
    assert.equal(totalQuery.createdAt.$lt.toISOString(), end.toISOString());

    // createdInPeriod: [start, end)
    const periodQuery = state.contentCountQueries.find((q) => q.createdAt && q.createdAt.$gte);
    assert.ok(periodQuery);
    assert.equal(periodQuery.createdAt.$gte.toISOString(), start.toISOString());
    assert.equal(periodQuery.createdAt.$lt.toISOString(), end.toISOString());

    // avgScore/scoredCount aggregate: bounded + score $gt 0 (default-0 = unscored)
    assert.ok(state.contentAggregateMatch);
    assert.equal(state.contentAggregateMatch.createdAt.$lt.toISOString(), end.toISOString());
    assert.deepEqual(state.contentAggregateMatch.score, { $gt: 0 });

    // topContent find: bounded + score $gt 0
    assert.ok(state.contentFindQuery);
    assert.equal(state.contentFindQuery.createdAt.$lt.toISOString(), end.toISOString());
    assert.deepEqual(state.contentFindQuery.score, { $gt: 0 });
  });

  it('bounds the latest tracker scan by completedAt < periodEnd, per tracker', async () => {
    const trackerId = new ObjectId();
    state.trackers = [{ _id: trackerId, name: 'Main', domain: 'acme.com' }];
    await reportService.generateSnapshot(state.workspace._id, '2026-06');

    const end = new Date(Date.UTC(2026, 6, 1));
    // Phase 4 also fires a baseline findOne ($lt = period START) — pick the
    // latest-scan query ($lt = period end) out of the capture list.
    const latestQuery = state.scanFindOneQueries.find(
      (q) => q.completedAt && q.completedAt.$lt.toISOString() === end.toISOString()
    );
    assert.ok(latestQuery, 'latest scan findOne must run');
    assert.equal(latestQuery.status, 'ready');
    // Phase 1: queried by bare trackerId (one query per monitor), not $in
    assert.equal(String(latestQuery.trackerId), String(trackerId));
    assert.equal(latestQuery.trackerId.$in, undefined);
  });

  it('empty workspace → zeroed content, tracker null, gsc null', async () => {
    const snapshot = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const { data } = snapshot;

    assert.deepEqual(data.content, {
      total: 0,
      createdInPeriod: 0,
      avgScore: 0,
      scoredCount: 0,
      topContent: [],
    });
    assert.equal(data.tracker, null); // no monitors
    assert.equal(data.gsc, null); // no local GSC stats
  });

  it('Rec 14: outcome deltas land under data.outcomes when qualifying rows exist', async () => {
    state.outcomeDeltas = [
      { title: 'Improved article', contentNumber: 1, positionDelta: -6, clicksDelta: 20, scoreDelta: 15 },
    ];
    const snapshot = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal(snapshot.data.outcomes.deltas.length, 1);
    assert.equal(snapshot.data.outcomes.deltas[0].positionDelta, -6);
    assert.equal(snapshot.data.sourceErrors, undefined);
  });

  it('Rec 14: no qualifying contents → outcomes null (key present, no fake table)', async () => {
    state.outcomeDeltas = [];
    const snapshot = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal(snapshot.data.outcomes, null);
  });

  it('Rec 14: outcome source failure isolated to sourceErrors', async () => {
    state.outcomeDeltasError = new Error('outcome db down');
    const snapshot = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal(snapshot.data.outcomes, null);
    assert.ok(snapshot.data.sourceErrors.some((e) => e.source === 'outcomes'));
    // Other sources unaffected.
    assert.ok(snapshot.data.content);
  });

  it('a failing source lands as null + sourceErrors, others survive', async () => {
    state.contentTotal = 5;
    state.trackerFindError = new Error('tracker collection unavailable');
    state.sites = [
      { url: 'https://acme.com', snapshotStats: { clicks: 10, impressions: 200, ctr: 5, position: 3, updatedAt: new Date('2026-06-28T00:00:00Z') } },
    ];

    const snapshot = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const { data } = snapshot;

    assert.equal(data.content.total, 5); // content still aggregated
    assert.equal(data.tracker, null); // failed source → null
    assert.equal(data.gsc.clicks, 10); // later source still aggregated
    assert.equal(data.sourceErrors.length, 1);
    assert.equal(data.sourceErrors[0].source, 'tracker');
    assert.match(data.sourceErrors[0].error, /unavailable/);
    assert.equal(state.upserts.length, 1); // still persisted — never throws partial
  });

  it('several failing sources: always the same order, and the same order of the parts', async () => {
    state.contentTotal = 5;
    state.trackerFindError = new Error('tracker down');
    state.aiVisitsError = new Error('ai visits down');
    state.outcomeDeltasError = new Error('outcomes down');
    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.deepEqual(data.sourceErrors, [
      { source: 'tracker', error: 'tracker down' },
      { source: 'aiVisits', error: 'ai visits down' },
      { source: 'outcomes', error: 'outcomes down' },
    ]);
    const parts = ['workspaceName', 'content', 'tracker', 'gsc', 'outcomes', 'reportTitle', 'gscReason', 'aiVisits', 'opportunities', 'deltas'];
    assert.deepEqual(Object.keys(data).filter((k) => parts.includes(k)), parts);
    assert.deepEqual([data.tracker, data.gsc, data.outcomes, data.aiVisits], [null, null, null, null]);
    assert.equal(data.content.total, 5);
  });
});

// ─── Phase 2: period-scoped GSC ──────────────────────────────────

describe('reportService period-scoped GSC', () => {
  it('prefers GscPeriodStat rows: period numbers, merged topQueries, no approximate flag', async () => {
    // snapshotStats deliberately carries DIFFERENT numbers — if any of them
    // surface, the aggregation read the wrong source.
    state.sites = [
      { url: 'https://acme.com', snapshotStats: { clicks: 99999, impressions: 99999, ctr: 9, position: 1, updatedAt: new Date() } },
    ];
    state.gscPeriodRows = [
      {
        clicks: 120,
        impressions: 3000,
        ctr: 4,
        position: 8,
        updatedAt: new Date('2026-07-02T00:00:00Z'),
        rangeEnd: '2026-06-30', // this site's month is complete
        topQueries: [
          { query: 'alpha', clicks: 50, impressions: 500, ctr: 10, position: 2 },
          { query: 'beta', clicks: 10, impressions: 300, ctr: 3.33, position: 9 },
        ],
      },
      {
        clicks: 30,
        impressions: 1000,
        ctr: 3,
        position: 12,
        updatedAt: new Date('2026-07-03T00:00:00Z'),
        rangeEnd: '2026-06-27', // synced earlier — 3 days short
        topQueries: [{ query: 'gamma', clicks: 40, impressions: 400, ctr: 10, position: 4 }],
      },
    ];

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');

    // Read path keyed by {workspaceId, period}
    assert.deepEqual(state.gscPeriodFindQuery, {
      workspaceId: state.workspace._id,
      period: '2026-06',
    });

    assert.equal(data.gsc.sites, 2);
    assert.equal(data.gsc.clicks, 150);
    assert.equal(data.gsc.impressions, 4000);
    // Sites fix W7: CTR from the summed totals (150 / 4000), position weighted
    // by impressions ((8*3000 + 12*1000) / 4000). This test used to pin the
    // unweighted per-site means (3.5 and 10).
    assert.equal(data.gsc.avgCtr, 3.75);
    assert.equal(data.gsc.avgPosition, 9);
    assert.equal(data.gsc.updatedAt.toISOString(), '2026-07-03T00:00:00.000Z');
    // Coverage = MIN rangeEnd — the date through which every site is complete
    assert.equal(data.gsc.dataThrough, '2026-06-27');
    // Real period data — never flagged approximate
    assert.equal(data.gsc.approximate, undefined);
    // topQueries merged across sites, sorted by clicks
    assert.deepEqual(
      data.gsc.topQueries.map((q) => q.query),
      ['alpha', 'gamma', 'beta']
    );
    // Display-safe scalar rows only
    assert.deepEqual(Object.keys(data.gsc.topQueries[0]).sort(), [
      'clicks',
      'ctr',
      'impressions',
      'position',
      'query',
    ]);
  });

  it('falls back to snapshotStats flagged approximate when no period rows exist', async () => {
    state.gscPeriodRows = [];
    state.sites = [
      { url: 'https://acme.com', snapshotStats: { clicks: 10, impressions: 200, ctr: 5, position: 3, updatedAt: new Date('2026-06-28T00:00:00Z') } },
    ];

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');

    assert.equal(data.gsc.clicks, 10);
    assert.equal(data.gsc.approximate, true);
    assert.equal(data.gsc.topQueries, undefined); // snapshotStats has none
    assert.equal(data.gsc.dataThrough, undefined); // coverage is a period-row concept
  });

  it('still returns gsc: null when neither period rows nor snapshotStats exist', async () => {
    state.gscPeriodRows = [];
    state.sites = [{ url: 'https://acme.dev', snapshotStats: null }];

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal(data.gsc, null);
  });
});

// ─── Phase 1: per-monitor tracker aggregation ────────────────────

describe('reportService per-monitor tracker aggregation', () => {
  /** One-prompt scan fixture: chatgpt-only, parameterized outcome. */
  function scanFixture({ completedAt, mentioned, cited, position, competitorResults }) {
    return {
      completedAt,
      results: [
        {
          promptId: new ObjectId(),
          prompt: 'q',
          platforms: [
            { platformId: 'chatgpt', mentioned, cited, position, error: false },
          ],
        },
      ],
      competitorResults,
    };
  }

  it('each monitor aggregates its own scans; roll-up merges across monitors', async () => {
    const t1 = new ObjectId();
    const t2 = new ObjectId();
    state.trackers = [
      { _id: t1, name: 'Main site', domain: 'acme.com' },
      { _id: t2, name: 'Docs', domain: 'docs.acme.com' },
    ];
    state.scansByTracker = { [String(t1)]: 2, [String(t2)]: 1 };
    state.latestScanByTracker = {
      // t1: mentioned + cited at position 1 → visibility 100
      [String(t1)]: scanFixture({
        completedAt: new Date('2026-06-20T00:00:00Z'),
        mentioned: true,
        cited: true,
        position: 1,
        competitorResults: [
          { name: 'Us', mentions: 3, isOwn: true },
          { name: 'RivalA', mentions: 3 },
        ],
      }),
      // t2: not mentioned → visibility 0
      [String(t2)]: scanFixture({
        completedAt: new Date('2026-06-25T00:00:00Z'),
        mentioned: false,
        cited: false,
        position: null,
        competitorResults: [
          { name: 'Us', mentions: 1, isOwn: true },
          { name: 'RivalA', mentions: 1 },
          { name: 'RivalB', mentions: 2 },
        ],
      }),
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const tracker = data.tracker;

    // Per-monitor rows keep their own metrics
    assert.equal(tracker.monitorsDetail.length, 2);
    const [m1, m2] = tracker.monitorsDetail;
    assert.equal(m1.latest.visibility, 100);
    assert.equal(m1.latest.mentionRate, 100);
    assert.equal(m1.latest.shareOfVoice, 50); // 3 own / 6 total
    assert.equal(m2.latest.visibility, 0);
    assert.equal(m2.latest.mentionRate, 0);
    assert.equal(m2.latest.shareOfVoice, 25); // 1 own / 4 total

    // Roll-up merges the union: 2 valid platform results, 1 mentioned
    assert.equal(tracker.scansInPeriod, 3); // 2 + 1
    assert.equal(tracker.latest.mentionRate, 50);
    // Own rows summed (3+1), competitors merged by name: RivalA 4, RivalB 2
    assert.equal(tracker.latest.shareOfVoice, 40); // 4 own / 10 total
    // Defect regression: the roll-up equals NEITHER monitor alone
    assert.notEqual(tracker.latest.visibility, m1.latest.visibility);
    assert.notEqual(tracker.latest.visibility, m2.latest.visibility);
    // scannedAt keeps its old semantic: newest completedAt as of period end
    assert.equal(tracker.latest.scannedAt.toISOString(), '2026-06-25T00:00:00.000Z');
  });

  it('merges persisted-shape scans (no isOwn — the schema strips it) via the name fallback', async () => {
    // Real persisted scans NEVER carry isOwn: competitorResultSchema has no
    // such path, so Mongoose strict casting drops the engine's flag at save
    // time. _computeScanMetrics then takes its fallback branch (ownMentions =
    // mentioned platform count; denominator = competitor mentions + own).
    // This pins the roll-up through _mergeLatestScans on that real shape.
    const t1 = new ObjectId();
    const t2 = new ObjectId();
    state.trackers = [
      { _id: t1, name: 'Main', domain: 'acme.com' },
      { _id: t2, name: 'Shop', domain: 'shop.acme.com' },
    ];
    state.scansByTracker = { [String(t1)]: 1, [String(t2)]: 1 };
    state.latestScanByTracker = {
      [String(t1)]: scanFixture({
        completedAt: new Date('2026-06-20T00:00:00Z'),
        mentioned: true,
        cited: false,
        position: 1,
        // own-brand row persists as a plain named row, isOwn stripped
        competitorResults: [
          { name: 'Acme', mentions: 2 },
          { name: 'RivalA', mentions: 3 },
        ],
      }),
      [String(t2)]: scanFixture({
        completedAt: new Date('2026-06-22T00:00:00Z'),
        mentioned: false,
        cited: false,
        position: null,
        competitorResults: [
          { name: 'Acme', mentions: 1 },
          { name: 'RivalA', mentions: 1 },
        ],
      }),
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const tracker = data.tracker;

    // Fallback SoV: ownMentions = 1 (merged mentioned count), denominator =
    // all competitor mentions (2+3+1+1 = 7, name-grouping preserves sums) + 1
    // → 1/8 = 12.5 → 13. A lost row (bad merge) would shift this number.
    assert.equal(tracker.latest.shareOfVoice, 13);
    assert.equal(tracker.latest.mentionRate, 50); // 1 of 2 valid results

    // Per-monitor rows use the same fallback independently
    assert.equal(tracker.monitorsDetail[0].latest.shareOfVoice, 17); // 1/(5+1)
    assert.equal(tracker.monitorsDetail[1].latest.shareOfVoice, 0); // 0 mentioned
  });

  it('single-monitor roll-up is bit-identical to the monitor row (pass-through)', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 1 };
    state.latestScanByTracker = {
      [String(t1)]: scanFixture({
        completedAt: new Date('2026-06-10T00:00:00Z'),
        mentioned: true,
        cited: false,
        position: 5,
        competitorResults: [
          { name: 'Us', mentions: 2, isOwn: true },
          { name: 'Rival', mentions: 2 },
        ],
      }),
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.deepEqual(data.tracker.latest, data.tracker.monitorsDetail[0].latest);
  });

  it('a monitor with no scans yields latest: null without poisoning the roll-up', async () => {
    const t1 = new ObjectId();
    const t2 = new ObjectId();
    state.trackers = [
      { _id: t1, name: 'Main', domain: 'acme.com' },
      { _id: t2, name: 'New client site', domain: 'new.acme.com' },
    ];
    state.scansByTracker = { [String(t1)]: 1, [String(t2)]: 0 };
    state.latestScanByTracker = {
      [String(t1)]: scanFixture({
        completedAt: new Date('2026-06-15T00:00:00Z'),
        mentioned: true,
        cited: true,
        position: 1,
        competitorResults: [{ name: 'Us', mentions: 1, isOwn: true }],
      }),
      [String(t2)]: null,
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const tracker = data.tracker;

    assert.equal(tracker.monitors, 2);
    assert.equal(tracker.monitorsDetail[1].latest, null);
    assert.equal(tracker.monitorsDetail[1].scansInPeriod, 0);
    // Roll-up is exactly the scanned monitor's metrics (single-scan merge)
    assert.deepEqual(tracker.latest, tracker.monitorsDetail[0].latest);
  });

  it('every monitor gets its own period-bounded queries', async () => {
    const t1 = new ObjectId();
    const t2 = new ObjectId();
    state.trackers = [
      { _id: t1, name: 'A', domain: 'a.com' },
      { _id: t2, name: 'B', domain: 'b.com' },
    ];

    await reportService.generateSnapshot(state.workspace._id, '2026-06');

    const end = new Date(Date.UTC(2026, 6, 1));
    const start = new Date(Date.UTC(2026, 5, 1));

    // Phase 4: each monitor now fires TWO findOnes — latest (< period end)
    // and baseline (< period START). Both per-id, both status-bounded.
    assert.equal(state.scanFindOneQueries.length, 4);
    const latestQueries = state.scanFindOneQueries.filter(
      (q) => q.completedAt.$lt.toISOString() === end.toISOString()
    );
    const baselineQueries = state.scanFindOneQueries.filter(
      (q) => q.completedAt.$lt.toISOString() === start.toISOString()
    );
    assert.equal(latestQueries.length, 2);
    assert.equal(baselineQueries.length, 2);
    for (const group of [latestQueries, baselineQueries]) {
      assert.deepEqual(
        group.map((q) => String(q.trackerId)).sort(),
        [String(t1), String(t2)].sort()
      );
      for (const q of group) assert.equal(q.status, 'ready');
    }

    // One count per monitor, each [start, end) bounded
    assert.equal(state.scanCountQueries.length, 2);
    for (const q of state.scanCountQueries) {
      assert.equal(q.status, 'ready');
      assert.equal(q.completedAt.$gte.toISOString(), start.toISOString());
      assert.equal(q.completedAt.$lt.toISOString(), end.toISOString());
    }

    // One trend list per monitor: [start, end) bounded, slim projection —
    // answer text must never be pulled for trend math.
    assert.equal(state.scanTrendQueries.length, 2);
    for (const q of state.scanTrendQueries) {
      assert.equal(q.status, 'ready');
      assert.equal(q.completedAt.$gte.toISOString(), start.toISOString());
      assert.equal(q.completedAt.$lt.toISOString(), end.toISOString());
    }
    for (const proj of state.scanTrendProjections) {
      assert.ok(proj.includes('results.platforms.mentioned'));
      assert.ok(!proj.includes('aiResponse'));
    }
    assert.ok(state.scanTrendLimits.every((n) => n === 31));
  });

  it('monitorsDetail is display-safe: no tracker ObjectIds in data.tracker', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 0 };
    state.latestScanByTracker = { [String(t1)]: null };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');

    assert.ok(data.tracker);
    const json = JSON.stringify(data.tracker);
    assert.ok(!json.includes(String(t1)), 'tracker ObjectId must not reach snapshot data');
    // QA retest 2 (N7): brandName is the display name ("Acme", not the
    // lower-cased domain label), used for the cover title.
    assert.deepEqual(Object.keys(data.tracker.monitorsDetail[0]).sort(), [
      'brandName',
      'domain',
      'latest',
      'name',
      'scansInPeriod',
    ]);
  });
});

// ─── Phase 3: tracker enrichment ─────────────────────────────────

describe('reportService tracker enrichment (Phase 3)', () => {
  it('bakes engines, funnel, competitors, citations and highlights from the latest scan', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 1 };
    state.latestScanByTracker = {
      [String(t1)]: {
        completedAt: new Date('2026-06-28T00:00:00Z'),
        results: [
          {
            promptId: new ObjectId(),
            prompt: 'best crm software',
            platforms: [
              {
                platformId: 'chatgpt', mentioned: true, cited: true, position: 1,
                citedUrls: ['https://acme.com/blog/crm', 'https://other.com/review'],
                brandRanking: [
                  { brandName: 'Acme', isTargetBrand: true, mentionCount: 2 },
                  { brandName: 'RivalCo', isTargetBrand: false, mentionCount: 1 },
                ],
                aiResponse: 'Many teams choose <b>Acme</b> for CRM work. See the [Acme guide](https://acme.com/blog/crm) for setup steps.',
                error: false,
              },
              { platformId: 'gemini', mentioned: false, cited: false, position: null, citedUrls: [], brandRanking: [], aiResponse: '', error: false },
            ],
          },
          {
            promptId: new ObjectId(),
            prompt: 'top marketing tools',
            platforms: [
              {
                platformId: 'chatgpt', mentioned: false, cited: false, position: null,
                citedUrls: ['https://rivalco.com/tools'],
                brandRanking: [{ brandName: 'RivalCo', isTargetBrand: false, mentionCount: 5 }],
                aiResponse: 'RivalCo leads the market for automation. <script>alert(1)</script> Most reviewers rank RivalCo first.',
                error: false,
              },
            ],
          },
          {
            promptId: new ObjectId(),
            prompt: 'how to run an seo audit',
            platforms: [
              {
                platformId: 'chatgpt', mentioned: false, cited: false, position: null,
                citedUrls: [], brandRanking: [],
                aiResponse: 'Start with a crawl of the site, then check indexation, then review titles and internal links in detail across templates.',
                error: false,
              },
            ],
          },
        ],
        competitorResults: [
          { name: 'Acme', mentions: 2, citations: 1, visibility: 33, isOwn: true },
          { name: 'RivalCo', mentions: 6, citations: 0, visibility: 66 },
        ],
      },
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const tracker = data.tracker;

    // Engines: per-platform, never blended-only. chatgpt saw all 3 prompts.
    assert.deepEqual(
      tracker.engines.map((e) => e.platformId),
      ['chatgpt', 'gemini']
    );
    const [chatgpt, gemini] = tracker.engines;
    assert.equal(chatgpt.prompts, 3);
    assert.equal(chatgpt.mentioned, 1);
    assert.equal(chatgpt.cited, 1);
    assert.equal(gemini.prompts, 1);
    assert.equal(gemini.mentioned, 0);

    // Funnel: prompt-level named vs linked
    assert.deepEqual(tracker.funnel, { prompts: 3, mentioned: 1, cited: 1 });

    // Competitors: own row first (persisted isOwn), rivals after
    assert.equal(tracker.competitors[0].isOwn, true);
    assert.equal(tracker.competitors[0].name, 'Acme');
    assert.equal(tracker.competitors[0].mentions, 2);
    // QA retest 2 (N7): rival rows are rebuilt from the delivered answers
    // (the dashboard's view), not copied from the scan's stored totals:
    // RivalCo appears in 2 of 4 engine answers (50) and one answer links
    // rivalco.com (1 citation). Before, the stored {citations 0, visibility
    // 66} were reported, which ignored hidden competitors and refreshes.
    assert.deepEqual(tracker.competitors[1], {
      name: 'RivalCo', mentions: 6, citations: 1, visibility: 50, isOwn: false, answers: 2,
    });

    // Citations won: ONLY own-domain URLs
    assert.deepEqual(tracker.citationsWon, [
      { url: 'https://acme.com/blog/crm', prompt: 'best crm software', platformId: 'chatgpt', answers: 1 },
    ]);

    // Highlights: one per kind, sanitized excerpts
    assert.equal(tracker.highlights.length, 3);
    const byKind = Object.fromEntries(tracker.highlights.map((h) => [h.kind, h]));
    assert.ok(byKind.win.excerpt.includes('Acme'));
    assert.ok(byKind.win.excerpt.includes('Acme guide'), 'markdown link text survives');
    assert.ok(!byKind.win.excerpt.includes('<b>'), 'HTML stripped');
    assert.ok(!byKind.win.excerpt.includes('](http'), 'markdown link syntax stripped');
    assert.equal(byKind.competitor.competitor, 'RivalCo');
    assert.ok(byKind.competitor.excerpt.includes('RivalCo'));
    assert.ok(!byKind.competitor.excerpt.includes('<'), 'tags stripped');
    assert.equal(byKind.absence.prompt, 'how to run an seo audit');
    assert.ok(byKind.absence.excerpt.startsWith('Start with a crawl'));

    // Prompt detail: best visibility first, display-safe rows
    assert.equal(tracker.promptsDetail.totalTracked, 3);
    assert.equal(tracker.promptsDetail.rows.length, 3);
    assert.equal(tracker.promptsDetail.rows[0].prompt, 'best crm software');
    assert.equal(tracker.promptsDetail.rows[0].monitor, undefined); // single monitor
    assert.deepEqual(Object.keys(tracker.promptsDetail.rows[0].engines[0]).sort(), [
      'cited', 'mentioned', 'platformId', 'position', 'rank', 'rankTotal',
    ]);
    assert.equal(tracker.promptsDetail.unnamed, 2);
    // Who is named instead: a rival, or nobody. null too where every answer names the brand or says nothing.
    assert.deepEqual(Object.fromEntries(tracker.promptsDetail.rows.map((r) => [r.prompt, r.instead])), {
      'best crm software': null,
      'top marketing tools': { name: 'RivalCo', answers: 1 },
      'how to run an seo audit': null,
    });

    // Nothing internal leaks: no promptIds anywhere in the baked tracker
    assert.ok(!JSON.stringify(tracker).includes('promptId'));
  });

  it('legacy scans: own rows fold by brand name, rivals merge across monitors', async () => {
    const t1 = new ObjectId();
    const t2 = new ObjectId();
    state.trackers = [
      { _id: t1, name: 'Main', domain: 'acme.com' },
      { _id: t2, name: 'Shop', domain: 'shop.acme.com' },
    ];
    state.scansByTracker = { [String(t1)]: 1, [String(t2)]: 1 };
    const promptFor = (prompt, mentioned) => ({
      promptId: new ObjectId(),
      prompt,
      platforms: [{ platformId: 'chatgpt', mentioned, cited: false, position: null, citedUrls: [], brandRanking: [], aiResponse: '', error: false }],
    });
    state.latestScanByTracker = {
      [String(t1)]: {
        completedAt: new Date('2026-06-20T00:00:00Z'),
        results: [promptFor('crm tools', true)],
        // No isOwn anywhere — the pre-Phase-3 persisted shape
        competitorResults: [
          { name: 'Acme', mentions: 2 },
          { name: 'RivalCo', mentions: 3 },
        ],
      },
      [String(t2)]: {
        completedAt: new Date('2026-06-21T00:00:00Z'),
        results: [promptFor('shop software', false)],
        competitorResults: [
          { name: 'acme', mentions: 1 }, // shop.acme.com → own brand 'acme'
          { name: 'RivalCo', mentions: 2 },
        ],
      },
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const tracker = data.tracker;

    // Own rows folded across monitors by isSameBrand(name, extractBrand(domain))
    assert.equal(tracker.competitors[0].isOwn, true);
    assert.equal(tracker.competitors[0].mentions, 3); // 2 + 1
    // Rivals alias-merged and summed
    assert.equal(tracker.competitors[1].name, 'RivalCo');
    assert.equal(tracker.competitors[1].mentions, 5); // 3 + 2
    assert.equal(tracker.competitors.length, 2);

    // Multi-monitor prompt rows carry their monitor name
    assert.deepEqual(
      tracker.promptsDetail.rows.map((r) => r.monitor).sort(),
      ['Main', 'Shop']
    );
  });

  it('the share of a brand is counted over the answers of all monitors, never the best monitor', () => {
    // Named in 8 of 10 and 2 of 10 answers; the rival in 9 of 10 and 1 of 10. One answer can say a name twice.
    const monitor = (name, own, rival, { lists = true } = {}) => ({
      tracker: { name, domain: 'acme.com' }, brandName: 'Acme', isHidden: null,
      view: {
        results: Array.from({ length: 10 }, (_, i) => ({
          prompt: `${name} ${i}`,
          platforms: [{
            platformId: 'chatgpt', mentioned: i < own, cited: false, citedUrls: [], position: null, aiResponse: '',
            brandRanking: lists ? [...(i < own ? [{ brandName: 'Acme', isTargetBrand: true, mentionCount: 3 }] : []), ...(i < rival ? [{ brandName: 'RivalCo', mentionCount: 2 }] : [])] : [],
          }],
        })),
        competitorResults: [
          { name: 'Acme', isOwn: true, mentions: own * 3, citations: 0, visibility: own * 10 },
          { name: 'RivalCo', mentions: rival * 2, citations: 0, visibility: rival * 10 },
        ],
      },
    });
    const rows = (...monitors) => reportService._trackerEnrichment(monitors).competitors.map((c) => [c.name, c.mentions, c.visibility, c.answers]);
    assert.deepEqual(rows(monitor('One', 8, 9), monitor('Two', 2, 1)), [['Acme', 30, 50, 10], ['RivalCo', 20, 50, 10]]);
    assert.deepEqual(rows(monitor('One', 8, 9)), [['Acme', 24, 80, 8], ['RivalCo', 18, 90, 9]]);
    // Scans from before the brand lists: the stored shares, weighted, and no count of answers.
    assert.deepEqual(rows(monitor('One', 8, 9, { lists: false }), monitor('Two', 2, 1)), [['Acme', 30, 50, undefined], ['RivalCo', 20, 50, undefined]]);
  });

  it('synthesizes the own row when no competitor row identifies us', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 1 };
    state.latestScanByTracker = {
      [String(t1)]: {
        completedAt: new Date('2026-06-20T00:00:00Z'),
        results: [
          {
            promptId: new ObjectId(),
            prompt: 'crm tools',
            platforms: [
              { platformId: 'chatgpt', mentioned: true, cited: true, position: 2, citedUrls: [], brandRanking: [], aiResponse: '', error: false },
              { platformId: 'gemini', mentioned: false, cited: false, position: null, citedUrls: [], brandRanking: [], aiResponse: '', error: false },
            ],
          },
        ],
        competitorResults: [{ name: 'RivalCo', mentions: 4 }],
      },
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const own = data.tracker.competitors[0];

    assert.equal(own.isOwn, true);
    // QA retest 2 (N7): brandDisplayName, the domain label capitalised when
    // no answer spells the brand (was the lower-cased 'acme').
    assert.equal(own.name, 'Acme');
    assert.equal(own.mentions, 1); // mentioned platform-results
    assert.equal(own.citations, 1);
    assert.equal(own.visibility, 100); // 1 of 1 prompts mentioned somewhere
  });

  it('caps prompt rows and citations; full answers never reach the payload', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 1 };
    const filler = 'filler '.repeat(300); // ~2100 chars between brand and sentinel
    state.latestScanByTracker = {
      [String(t1)]: {
        completedAt: new Date('2026-06-20T00:00:00Z'),
        results: Array.from({ length: 80 }, (_, i) => ({
          promptId: new ObjectId(),
          prompt: `keyword research question number ${i} with some extra words`,
          platforms: [
            {
              platformId: 'chatgpt', mentioned: true, cited: true, position: 1,
              citedUrls: [`https://acme.com/page-${i}`],
              brandRanking: [{ brandName: 'Acme', isTargetBrand: true, mentionCount: 1 }],
              aiResponse: `Acme is a solid choice for this. ${filler} ZZUNIQUEZZ`,
              error: false,
            },
          ],
        })),
        competitorResults: [{ name: 'Acme', mentions: 30, citations: 30, visibility: 100, isOwn: true }],
      },
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const tracker = data.tracker;

    assert.equal(tracker.promptsDetail.totalTracked, 80); // cap is never silent
    assert.equal(tracker.promptsDetail.rows.length, 60);
    assert.equal(tracker.citationsWon.length, 50);
    assert.equal(tracker.citationsWonCut, true);
    assert.equal(tracker.highlights.length, 1); // win only — nothing absent

    const json = JSON.stringify(tracker);
    assert.ok(!json.includes('ZZUNIQUEZZ'), 'answer tails must never be baked');
    assert.ok(json.length < 64000, `payload budget exceeded: ${json.length}`);
  });

  it('a long list keeps questions without a mention, the real place, and the answers behind each linked page', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 1 };
    const brands = (own, n) => Array.from({ length: n }, (_, i) => ({ brandName: i + 1 === own ? 'Acme' : `Rival ${i}`, isTargetBrand: i + 1 === own, mentionCount: 1 }));
    const answer = (platformId, own, citedUrls = []) => ({
      platformId, mentioned: own > 0, cited: own > 0 && citedUrls.length > 0, position: own === 3 ? 10 : own > 0 ? 6 : null, citedUrls,
      brandRanking: brands(own, 3), aiResponse: own > 0 ? 'Rival 0 and Acme are good choices.' : 'Rival 0 is a good choice.', error: false,
    });
    state.latestScanByTracker = {
      [String(t1)]: {
        completedAt: new Date('2026-06-20T00:00:00Z'),
        results: Array.from({ length: 90 }, (_, i) => ({
          promptId: new ObjectId(), prompt: `question ${String(i).padStart(2, '0')}`,
          platforms: i < 65
            ? [answer('chatgpt', 3, i < 3 ? ['https://acme.com/guide', 'https://www.acme.com/guide/?utm_source=chatgpt.com'] : []), answer('gemini', 2, i < 1 ? ['https://acme.com/guide', 'https://acme.com/'] : [])]
            : [answer('chatgpt', 0), answer('gemini', 0)],
        })),
        competitorResults: [{ name: 'Acme', mentions: 130, isOwn: true }],
      },
    };
    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const { promptsDetail: detail, citationsWon } = data.tracker;
    assert.deepEqual([detail.totalTracked, detail.unnamed, detail.rows.length], [90, 25, 60]);
    const without = detail.rows.filter((r) => !r.engines.some((e) => e.mentioned));
    assert.equal(without.length, 20, 'without a rule for them none of these questions would be on the list');
    assert.ok(detail.rows.slice(-20).every((r) => without.includes(r)), 'best visibility first, as before');
    // Third of 3 brands is not tenth: `position` is only the scaled score.
    assert.deepEqual(detail.rows[0].engines.map((e) => [e.position, e.rank, e.rankTotal]), [[10, 3, 3], [6, 2, 3]]);
    assert.deepEqual(citationsWon.map((c) => [c.url, c.answers]), [['https://acme.com/guide', 4], ['https://acme.com/', 1]]);
    assert.equal(data.tracker.citationsWonCut, undefined);
    assert.deepEqual(without[0].instead, { name: 'Rival 0', answers: 2 });
    assert.equal(detail.rows[0].instead, null, 'both engines name the brand: nobody is named instead');
  });

  it('named instead is the brand that comes first in most answers without the client', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 1 };
    const answer = (platformId, ...names) => ({
      platformId, mentioned: names.includes('Acme'), cited: false, position: names.includes('Acme') ? 1 : null, citedUrls: [],
      brandRanking: names.map((n) => ({ brandName: n, isTargetBrand: n === 'Acme', mentionCount: 1 })), aiResponse: `${names.join(', ')}.`, error: false,
    });
    const question = (prompt, ...platforms) => ({ promptId: new ObjectId(), prompt, platforms });
    state.latestScanByTracker = {
      [String(t1)]: {
        completedAt: new Date('2026-06-20T00:00:00Z'),
        results: [
          question('most first', answer('gemini', 'Beta', 'Delta'), answer('claude', 'Delta', 'Beta'), answer('chatgpt', 'Delta')),
          // Beta leads the answer that names the brand: that answer names nobody instead of it.
          question('partly named', answer('chatgpt', 'Beta', 'Acme'), answer('gemini', 'Beta', 'Acme'), answer('claude', 'Delta')),
          // One answer each: the engine order decides.
          question('a tie', answer('claude', 'Delta'), answer('chatgpt', 'Beta')),
        ],
        competitorResults: [{ name: 'Acme', mentions: 2, isOwn: true }],
      },
    };
    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.deepEqual(Object.fromEntries(data.tracker.promptsDetail.rows.map((r) => [r.prompt, r.instead])), {
      'most first': { name: 'Delta', answers: 2 },
      'partly named': { name: 'Delta', answers: 1 },
      'a tie': { name: 'Beta', answers: 1 },
    });
  });

  it('drops prompts whose every engine errored — outages are not "absence"', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 1 };
    state.latestScanByTracker = {
      [String(t1)]: {
        completedAt: new Date('2026-06-20T00:00:00Z'),
        results: [
          {
            promptId: new ObjectId(),
            prompt: 'healthy prompt',
            platforms: [
              { platformId: 'chatgpt', mentioned: true, cited: false, position: 3, citedUrls: [], brandRanking: [], aiResponse: '', error: false },
            ],
          },
          {
            promptId: new ObjectId(),
            prompt: 'vendor outage prompt',
            platforms: [
              { platformId: 'chatgpt', mentioned: false, cited: false, position: null, citedUrls: [], brandRanking: [], aiResponse: '', error: true },
              { platformId: 'gemini', mentioned: false, cited: false, position: null, citedUrls: [], brandRanking: [], aiResponse: '', error: true },
            ],
          },
        ],
        competitorResults: [{ name: 'Acme', mentions: 1, isOwn: true }],
      },
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const tracker = data.tracker;

    // The all-errored prompt is fully absent: not a "not mentioned" data
    // point, not a ghost row, not part of the tracked total.
    assert.deepEqual(tracker.funnel, { prompts: 1, mentioned: 1, cited: 0 });
    assert.equal(tracker.promptsDetail.totalTracked, 1);
    assert.equal(tracker.promptsDetail.rows.length, 1);
    assert.equal(tracker.promptsDetail.rows[0].prompt, 'healthy prompt');
    assert.ok(!JSON.stringify(tracker.promptsDetail).includes('vendor outage prompt'));
  });

  it('adds no enrichment keys when no monitor has scanned', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 0 };
    state.latestScanByTracker = { [String(t1)]: null };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');

    assert.equal(data.tracker.engines, undefined);
    assert.equal(data.tracker.funnel, undefined);
    assert.equal(data.tracker.promptsDetail, undefined);
    assert.equal(data.tracker.highlights, undefined);
  });
});

// ─── Phase 4: trend, deltas, recommendations ─────────────────────

describe('reportService trend + deltas + recommendations (Phase 4)', () => {
  // Every fixture scan answers the same tracked prompt (the report now reads
  // only the monitor's active prompts, QA retest 2 N7).
  const TREND_PID = new ObjectId();
  /** Single-prompt scan with one chatgpt result. */
  function trendScan(dateIso, { mentioned, cited, position = null, sentimentScore = null, trigger = 'cron' }) {
    return {
      completedAt: new Date(dateIso),
      trigger,
      results: [
        {
          promptId: TREND_PID,
          prompt: 'tracked prompt',
          platforms: [
            { platformId: 'chatgpt', mentioned, cited, position, sentimentScore, brandRanking: [], error: false },
          ],
        },
      ],
      competitorResults: [],
    };
  }

  it('builds the trend from real scans only, baseline first, ascending dates', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 2 };
    const scanB = trendScan('2026-06-15T00:00:00Z', { mentioned: true, cited: true, position: 1, sentimentScore: 80 });
    state.latestScanByTracker = { [String(t1)]: scanB };
    state.baselineScanByTracker = {
      [String(t1)]: trendScan('2026-05-20T00:00:00Z', { mentioned: false, cited: false }),
    };
    // Newest-first, as the DB sort returns them
    state.trendScansByTracker = {
      [String(t1)]: [scanB, trendScan('2026-06-08T00:00:00Z', { mentioned: true, cited: false })],
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const trend = data.tracker.trend;

    assert.equal(trend.length, 3); // baseline + 2 real scans — NO synthetic points
    assert.equal(trend[0].baseline, true);
    assert.equal(trend[0].date, '2026-05-20T00:00:00.000Z');
    assert.equal(trend[0].visibility, 0);
    assert.equal(trend[1].date, '2026-06-08T00:00:00.000Z');
    // mentioned, uncited, null position. QA H7: the unmeasured rank is left
    // out and its weight shared ((100·0.4 + 0·0.3) / 0.7 = 57); it used to
    // count as 50 (55), the same as the dashboard now does.
    assert.equal(trend[1].visibility, 57);
    assert.equal(trend[1].sentiment, null);
    assert.equal(trend[1].baseline, undefined);
    assert.equal(trend[2].date, '2026-06-15T00:00:00.000Z');
    assert.equal(trend[2].visibility, 100);
    assert.equal(trend[2].citationRate, 100);
    assert.equal(trend[2].sentiment, 80);
    // Single monitor → no attribution key
    assert.ok(trend.every((p) => p.monitor === undefined));

    // Baseline roll-up attached for deltas
    assert.equal(data.tracker.baseline.visibility, 0);
    assert.equal(data.tracker.baseline.scannedAt.toISOString(), '2026-05-20T00:00:00.000Z');
  });

  it('attributes trend points per monitor and interleaves by date', async () => {
    const t1 = new ObjectId();
    const t2 = new ObjectId();
    state.trackers = [
      { _id: t1, name: 'Main', domain: 'acme.com' },
      { _id: t2, name: 'Shop', domain: 'shop.acme.com' },
    ];
    state.scansByTracker = { [String(t1)]: 1, [String(t2)]: 1 };
    state.latestScanByTracker = {
      [String(t1)]: trendScan('2026-06-10T00:00:00Z', { mentioned: true, cited: false }),
      [String(t2)]: trendScan('2026-06-12T00:00:00Z', { mentioned: false, cited: false }),
    };
    state.trendScansByTracker = {
      [String(t1)]: [trendScan('2026-06-10T00:00:00Z', { mentioned: true, cited: false })],
      [String(t2)]: [trendScan('2026-06-12T00:00:00Z', { mentioned: false, cited: false })],
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const trend = data.tracker.trend;

    assert.deepEqual(
      trend.map((p) => [p.monitor, p.date]),
      [
        ['Main', '2026-06-10T00:00:00.000Z'],
        ['Shop', '2026-06-12T00:00:00.000Z'],
      ]
    );
  });

  it('bakes headline deltas vs the previous period across tracker, gsc and content', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 1 };
    state.latestScanByTracker = {
      [String(t1)]: trendScan('2026-06-15T00:00:00Z', { mentioned: true, cited: true, position: 1 }),
    };
    state.baselineScanByTracker = {
      [String(t1)]: trendScan('2026-05-20T00:00:00Z', { mentioned: false, cited: false }),
    };
    state.gscPeriodRowsByPeriod = {
      '2026-06': [{ clicks: 150, impressions: 4000, ctr: 3, position: 10, updatedAt: new Date(), rangeEnd: '2026-06-30', topQueries: [] }],
      '2026-05': [{ clicks: 100, impressions: 3000, ctr: 3, position: 11, updatedAt: new Date(), rangeEnd: '2026-05-31', topQueries: [] }],
    };
    state.contentInPeriod = 4;
    state.contentPrevInPeriod = 1;
    state.contentTotal = 12;

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');

    assert.deepEqual(data.deltas.tracker.visibility, { current: 100, previous: 0, delta: 100 });
    assert.deepEqual(data.deltas.tracker.mentionRate, { current: 100, previous: 0, delta: 100 });
    assert.deepEqual(data.deltas.gsc.clicks, { current: 150, previous: 100, delta: 50 });
    assert.deepEqual(data.deltas.gsc.impressions, { current: 4000, previous: 3000, delta: 1000 });
    assert.deepEqual(data.deltas.content.createdInPeriod, { current: 4, previous: 1, delta: 3 });
  });

  it('never compares approximate GSC against a real month', async () => {
    // Current month falls back to snapshotStats (approximate) while a real
    // previous-month row exists — comparing them would fabricate a trend.
    state.sites = [
      { url: 'https://acme.com', snapshotStats: { clicks: 10, impressions: 200, ctr: 5, position: 3, updatedAt: new Date('2026-06-28T00:00:00Z') } },
    ];
    state.gscPeriodRowsByPeriod = {
      '2026-06': [],
      '2026-05': [{ clicks: 100, impressions: 3000, ctr: 3, position: 11, updatedAt: new Date(), rangeEnd: '2026-05-31', topQueries: [] }],
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');

    assert.equal(data.gsc.approximate, true);
    assert.equal(data.deltas.gsc, null);
  });

  it('deltas.tracker is null without a pre-period baseline; trend still builds', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 1 };
    state.latestScanByTracker = {
      [String(t1)]: trendScan('2026-06-15T00:00:00Z', { mentioned: true, cited: true, position: 1 }),
    };
    state.trendScansByTracker = {
      [String(t1)]: [trendScan('2026-06-15T00:00:00Z', { mentioned: true, cited: true, position: 1 })],
    };
    // No baselineScanByTracker — brand-new tracker

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');

    assert.equal(data.tracker.baseline, undefined);
    assert.equal(data.tracker.trend.length, 1);
    assert.equal(data.deltas.tracker, null);
    // content delta still present, so deltas itself is not null
    assert.ok(data.deltas.content);
  });

  // QA retest 3 (T11): SEO (striking) rows now need Search Console data in
  // the report, so these two fixtures connect it (they used to have none).
  const GSC_ROW = { clicks: 10, impressions: 100, ctr: 10, position: 5, rangeEnd: '2026-06-30' };

  it('ranks opportunities AEO-gaps-first, potentialClicks within source, cap 3', async () => {
    state.gscPeriodRows = [GSC_ROW];
    state.opportunityRows = [
      { source: 'gsc_striking', query: 'striking big', page: '/a', metrics: { potentialClicks: 900 } },
      { source: 'ai_citation_gap', query: 'gap small', page: '/b', metrics: { potentialClicks: 100 } },
      { source: 'ai_citation_gap', topQuery: 'gap big', page: '/c', metrics: { potentialClicks: 300 } },
      { source: 'gsc_striking', query: 'striking small', page: '/d', metrics: { potentialClicks: 5 } },
    ];

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');

    assert.deepEqual(data.opportunities, [
      { source: 'ai_citation_gap', query: 'gap big', page: '/c', potentialClicks: 300 },
      { source: 'ai_citation_gap', query: 'gap small', page: '/b', potentialClicks: 100 },
      { source: 'gsc_striking', query: 'striking big', page: '/a', potentialClicks: 900 },
    ]);

    // One open-status query PER source (bounded windows — a shared cap
    // could let striking rows crowd out every citation-gap row)
    assert.equal(state.opportunityQueries.length, 2);
    assert.deepEqual(
      state.opportunityQueries.map((q) => q.source).sort(),
      ['ai_citation_gap', 'gsc_striking']
    );
    for (const q of state.opportunityQueries) assert.equal(q.status, 'open');
  });

  it('citation-gap rows survive even when striking rows dominate (crowd-out regression)', async () => {
    // Many high-click striking rows + one modest citation-gap row. A single
    // capped/unsorted window could return only striking rows; the per-source
    // queries guarantee the AEO-first slot.
    state.gscPeriodRows = [GSC_ROW];
    state.opportunityRows = [
      ...Array.from({ length: 8 }, (_, i) => ({
        source: 'gsc_striking',
        query: `striking ${i}`,
        page: `/s${i}`,
        metrics: { potentialClicks: 1000 + i },
      })),
      { source: 'ai_citation_gap', query: 'the one gap', page: '/gap', metrics: { potentialClicks: 2 } },
    ];

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');

    assert.equal(data.opportunities.length, 3);
    assert.equal(data.opportunities[0].source, 'ai_citation_gap');
    assert.equal(data.opportunities[0].query, 'the one gap');
    assert.equal(data.opportunities[1].source, 'gsc_striking');
  });

  it('QA retest 3 (T11): without Search Console data, SEO rows stay out of What\'s Next', async () => {
    state.opportunityRows = [
      { source: 'gsc_striking', query: 'striking big', page: '/a', metrics: { potentialClicks: 900 } },
      { source: 'ai_citation_gap', query: 'gap', page: '/b', metrics: { potentialClicks: 1 } },
    ];
    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal(data.gsc, null);
    assert.deepEqual(data.opportunities, [{ source: 'ai_citation_gap', query: 'gap', page: '/b', potentialClicks: 1 }]);

    state.opportunityRows = [{ source: 'gsc_striking', query: 'only seo', page: '/a', metrics: { potentialClicks: 9 } }];
    const again = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal(again.data.opportunities, null);
  });

  // QA retest 2 (N7): "What's Next" used to list the dashboard's on-page SEO
  // tips ("Create comprehensive content targeting this exact query") for the
  // weakest prompt without naming it (the old test pinned that). The actions
  // now name the prompt and the rival named first in that answer.
  it('promptSuggestions name the prompt and the rival named first (AI-visibility actions)', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com', dismissedCompetitors: ['HiddenCo'] }];
    state.scansByTracker = { [String(t1)]: 1 };
    const pl = (platformId, extra = {}) => ({
      platformId, mentioned: false, cited: false, position: null, brandRanking: [], citedUrls: [], aiResponse: '', error: false, ...extra,
    });
    state.latestScanByTracker = {
      [String(t1)]: {
        completedAt: new Date('2026-06-15T00:00:00Z'),
        results: [
          {
            promptId: new ObjectId(),
            prompt: 'strong prompt',
            platforms: [pl('chatgpt', { mentioned: true, cited: true, position: 1, brandRanking: [{ brandName: 'Acme', isTargetBrand: true }] })],
          },
          {
            promptId: new ObjectId(),
            prompt: 'best crm for sales teams',
            platforms: [
              // The hidden competitor is named first: the action skips it.
              pl('chatgpt', { brandRanking: [{ brandName: 'HiddenCo' }, { brandName: 'HubSpot' }] }),
              pl('gemini'),
            ],
          },
          {
            // Branded prompt: a mention is expected, so no action.
            promptId: new ObjectId(),
            prompt: 'is acme good',
            platforms: [pl('chatgpt')],
          },
        ],
        competitorResults: [{ name: 'Acme', mentions: 1, isOwn: true }],
      },
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const suggestions = data.tracker.promptSuggestions;

    assert.equal(suggestions.length, 1);
    assert.equal(
      suggestions[0],
      'Acme is not mentioned by ChatGPT or Gemini for “best crm for sales teams”. HubSpot is named first there. ' +
        'Next step: publish a page that answers this question directly and compares Acme with HubSpot.'
    );
    assert.ok(suggestions.every((s) => !s.includes('—')), 'no em dashes in client copy');
    // The hidden competitor never reaches the competitor table either.
    assert.ok(!data.tracker.competitors.some((c) => c.name === 'HiddenCo'));
  });

  // QA retest 2 (N7): a single-prompt refresh after the full scan made the
  // report describe that ONE prompt. The report now reads each active
  // prompt's latest delivered answer, and a refresh is never a trend point.
  it('a later single-prompt refresh does not shrink the report to one prompt', async () => {
    const t1 = new ObjectId();
    const pA = new ObjectId();
    const pB = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 2 };
    const res = (promptId, prompt, mentioned) => ({
      promptId, prompt,
      platforms: [{ platformId: 'chatgpt', mentioned, cited: false, position: null, brandRanking: [], citedUrls: [], aiResponse: '', error: false }],
    });
    const full = {
      _id: new ObjectId(), completedAt: new Date('2026-06-10T00:00:00Z'), trigger: 'manual',
      results: [res(pA, 'prompt a', true), res(pB, 'prompt b', false)], competitorResults: [],
    };
    const refresh = {
      _id: new ObjectId(), completedAt: new Date('2026-06-12T00:00:00Z'), trigger: 'single',
      results: [res(pB, 'prompt b', true)], competitorResults: [],
    };
    state.latestScanByTracker = { [String(t1)]: refresh };
    // The trend query filters trigger 'single' out in the DB.
    state.trendScansByTracker = { [String(t1)]: [full] };
    state.baselineScanByTracker = { [String(t1)]: null };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');

    assert.equal(data.tracker.promptsDetail.totalTracked, 2);
    // Both prompts now mentioned: A from the full scan, B from the refresh.
    assert.equal(data.tracker.latest.mentionRate, 100);
    assert.equal(data.tracker.funnel.mentioned, 2);
    const trendQuery = state.scanTrendQueries[0];
    assert.deepEqual(trendQuery.trigger, { $ne: 'single' });
    assert.equal(data.tracker.trend.length, 1);
  });

  it('paused or deleted prompts drop out of the report', async () => {
    const t1 = new ObjectId();
    const pA = new ObjectId();
    const pPaused = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 1 };
    state.latestScanByTracker = {
      [String(t1)]: {
        completedAt: new Date('2026-06-10T00:00:00Z'), trigger: 'manual',
        results: [
          { promptId: pA, prompt: 'kept', platforms: [{ platformId: 'chatgpt', mentioned: true, cited: true, position: 1, brandRanking: [], citedUrls: [], error: false }] },
          { promptId: pPaused, prompt: 'paused one', platforms: [{ platformId: 'chatgpt', mentioned: false, cited: false, position: null, brandRanking: [], citedUrls: [], error: false }] },
          { promptId: new ObjectId(), prompt: 'deleted one', platforms: [{ platformId: 'chatgpt', mentioned: false, cited: false, position: null, brandRanking: [], citedUrls: [], error: false }] },
        ],
        competitorResults: [],
      },
    };
    // UX audit review (C2 parity): the report reads the unlocked prompts,
    // paused ones included (the trend's score counts them, like the
    // dashboard chart), and keeps only the active ones everywhere else.
    state.promptsByTracker = { [String(t1)]: [{ _id: String(pA), lastScannedAt: null }, { _id: String(pPaused), active: false, lastScannedAt: null }] };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');

    assert.equal(data.tracker.promptsDetail.totalTracked, 1);
    assert.equal(data.tracker.promptsDetail.rows[0].prompt, 'kept');
    assert.equal(data.tracker.latest.mentionRate, 100);
    assert.equal(state.promptQueries[0].active, undefined);
    assert.deepEqual(state.promptQueries[0].locked, { $ne: true });
  });
});

// ─── Phase 3: isOwn now persists on scan competitor rows ─────────

describe('AiTrackerScan competitorResults.isOwn (Phase 3 schema fix)', () => {
  it('survives the schema cast (was silently stripped pre-Phase-3)', () => {
    const doc = new AiTrackerScan({
      trackerId: new ObjectId(),
      competitorResults: [
        { competitorId: new ObjectId(), name: 'Us', mentions: 1, isOwn: true },
        { competitorId: new ObjectId(), name: 'Rival', mentions: 2 },
      ],
    });
    const obj = doc.toObject();
    assert.equal(obj.competitorResults[0].isOwn, true);
    assert.equal(obj.competitorResults[1].isOwn, false); // default, not undefined
  });
});

// ─── Shares: create / resolve / expiry ───────────────────────────

describe('reportService shares', () => {
  const reportId = new ObjectId();
  const orgId = new ObjectId();
  const wsId = new ObjectId();

  function seedSnapshot() {
    state.snapshotById = {
      _id: reportId,
      workspaceId: wsId,
      organizationId: orgId,
      period: '2026-06',
      generatedAt: new Date('2026-07-01T03:30:00Z'),
      data: {
        workspaceName: 'Acme SEO',
        content: { total: 3, createdInPeriod: 1, avgScore: 80, scoredCount: 2, topContent: [] },
        tracker: null,
        gsc: null,
      },
    };
  }

  it('createShare stores only the hash and returns the raw token', async () => {
    seedSnapshot();
    const { share, rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });

    assert.equal(rawToken.length, 64);
    assert.equal(share.tokenHash, ReportShare.hashToken(rawToken));
    assert.notEqual(share.tokenHash, rawToken);
    assert.equal(share.internal, false);
    assert.equal(String(share.workspaceId), String(wsId));
    // ~90 days out
    const ttlMs = share.expiresAt.getTime() - Date.now();
    assert.ok(Math.abs(ttlMs - 90 * 24 * 60 * 60 * 1000) < 5000);
  });

  it('createShare 404s for a missing report', async () => {
    state.snapshotById = null;
    await assert.rejects(
      () => reportService.createShare(new ObjectId()),
      (err) => err.status === 404
    );
  });

  it('resolvePublicReport round-trips a valid token with a display-safe payload', async () => {
    seedSnapshot();
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });

    const resolved = await reportService.resolvePublicReport(rawToken);

    assert.ok(resolved);
    assert.equal(resolved.report.workspaceName, 'Acme SEO');
    assert.equal(resolved.report.period, '2026-06');
    assert.equal(resolved.report.content.total, 3);
    assert.equal(resolved.brand.productName, 'AgencyBrand');
    assert.equal(resolved.brand.primaryColor, '#123456');
    assert.equal(resolved.brand.hideAttribution, true);

    // No internal fields leak to the public payload
    const payloadJson = JSON.stringify(resolved);
    assert.equal(resolved.report._id, undefined);
    assert.equal(resolved.report.workspaceId, undefined);
    assert.equal(resolved.report.organizationId, undefined);
    assert.equal(resolved.brand.supportEmail, undefined);
    assert.ok(!payloadJson.includes(String(orgId)));
    assert.ok(!payloadJson.includes(String(wsId)));
    assert.ok(!payloadJson.includes(ReportShare.hashToken(rawToken)));
  });

  it('resolvePublicReport returns null for a wrong or expired token', async () => {
    seedSnapshot();
    const { share, rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });

    assert.equal(await reportService.resolvePublicReport('nope'), null);
    assert.equal(await reportService.resolvePublicReport(null), null);

    // Expire it — findValidByToken's expiresAt > now filter must reject it
    share.expiresAt = new Date(Date.now() - 1000);
    assert.equal(await reportService.resolvePublicReport(rawToken), null);
  });

  it('fractional ttlDays supports 15-minute internal PDF tokens', async () => {
    seedSnapshot();
    const { share } = await reportService.createShare(reportId, {
      ttlDays: 15 / (24 * 60),
      internal: true,
    });
    assert.equal(share.internal, true);
    const ttlMs = share.expiresAt.getTime() - Date.now();
    assert.ok(ttlMs > 14 * 60 * 1000 && ttlMs < 16 * 60 * 1000);
  });

  it('revokeShares deletes only user-facing (non-internal) PERIOD shares (crq C1: never a design link)', async () => {
    await reportService.revokeShares(reportId);
    assert.equal(state.deletedShareFilters.length, 1);
    assert.deepEqual(state.deletedShareFilters[0], {
      reportId,
      kind: { $ne: 'design' },
      internal: { $ne: true },
    });
    // A null reportId would match every design row (no reportId): refused.
    await reportService.revokeShares(null);
    assert.equal(state.deletedShareFilters.length, 1);
  });

  it('rotateShare revokes non-internal shares BEFORE minting the new one', async () => {
    seedSnapshot();
    const events = [];
    const origDeleteMany = ReportShare.deleteMany;
    const origCreate = ReportShare.create;
    ReportShare.deleteMany = async (filter) => {
      events.push('revoke');
      state.deletedShareFilters.push(filter);
      return { deletedCount: 1 };
    };
    ReportShare.create = async (doc) => {
      events.push('create');
      const created = { _id: new ObjectId(), ...doc };
      state.createdShares.push(created);
      state.shares.push(created);
      return created;
    };
    try {
      const { share, rawToken } = await reportService.rotateShare(reportId, { ttlDays: 90 });

      assert.deepEqual(events, ['revoke', 'create']); // one-live-link invariant
      assert.deepEqual(state.deletedShareFilters[0], { reportId, kind: { $ne: 'design' }, internal: { $ne: true } });
      assert.equal(rawToken.length, 64);
      assert.equal(share.internal, false);
    } finally {
      ReportShare.deleteMany = origDeleteMany;
      ReportShare.create = origCreate;
    }
  });

  it('public payload strips sourceErrors — names only, no internal error text', async () => {
    seedSnapshot();
    state.snapshotById.data.sourceErrors = [
      { source: 'tracker', error: 'MongoServerError: connection refused at 10.0.0.5:27017' },
      { source: 'gsc', error: 'ECONNRESET reading Site.snapshotStats' },
    ];
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });

    const resolved = await reportService.resolvePublicReport(rawToken);

    assert.ok(resolved);
    assert.equal(resolved.report.sourceErrors, undefined);
    assert.deepEqual(resolved.report.sourcesUnavailable, ['tracker', 'gsc']);

    // No err.message text crosses the public boundary
    const payloadJson = JSON.stringify(resolved);
    assert.ok(!payloadJson.includes('MongoServerError'));
    assert.ok(!payloadJson.includes('connection refused'));
    assert.ok(!payloadJson.includes('10.0.0.5'));
    assert.ok(!payloadJson.includes('ECONNRESET'));
  });

  it('public payload omits sourcesUnavailable entirely when no source failed', async () => {
    seedSnapshot();
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    const resolved = await reportService.resolvePublicReport(rawToken);
    assert.ok(resolved);
    assert.equal(resolved.report.sourceErrors, undefined);
    assert.equal(resolved.report.sourcesUnavailable, undefined);
  });

  it('a builder-only source (gsc_history) never reaches sourcesUnavailable: the classic page shows no warning', async () => {
    seedSnapshot();
    state.snapshotById.data.gsc = {
      sites: 1, clicks: 150, impressions: 4000, avgCtr: 3.5, avgPosition: 10, ratesWeighted: true, dataThrough: '2026-06-30',
    };
    // The history read failed during the cron run: the snapshot records it.
    state.snapshotById.data.sourceErrors = [{ source: 'gsc_history', error: 'range read timed out' }];
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });

    const resolved = await reportService.resolvePublicReport(rawToken);
    assert.equal('sourcesUnavailable' in resolved.report, false);
    assert.equal(resolved.report.gsc.clicks, 150, 'the Search Console numbers are complete');
    assert.ok(!JSON.stringify(resolved).includes('gsc_history'));
    // gsc passes whole: the formula marker is a plain boolean, nothing internal.
    assert.equal(resolved.report.gsc.ratesWeighted, true);

    // Mixed: the classic sources still show; the builder-only one never does
    // (object or legacy string form).
    state.snapshotById.data.sourceErrors = [
      { source: 'gsc_history', error: 'x' },
      { source: 'tracker', error: 'y' },
      'gsc_history',
      'outcomes',
    ];
    const mixed = await reportService.resolvePublicReport(rawToken);
    assert.deepEqual(mixed.report.sourcesUnavailable, ['tracker', 'outcomes']);
  });
});

// ─── Phase 9: worst-case payload budget + bounded query counts ───

describe('reportService worst case (Phase 9 hardening)', () => {
  it('agency worst case stays under the payload budget; queries scale with monitors, never prompts', async () => {
    // 10 monitors × 100 prompts × 2 engines with heavy answers, 31 trend
    // scans per monitor + baselines — the fixture the Phase 4 review
    // required before calling the payload budget proven.
    const MONITORS = 10;
    const PROMPTS = 100;
    const TREND_SCANS = 31;
    const filler = 'filler '.repeat(250); // ~1.7KB tail per answer

    const trackerIds = Array.from({ length: MONITORS }, () => new ObjectId());
    state.trackers = trackerIds.map((id, i) => ({
      _id: id,
      name: `Monitor ${String(i).padStart(2, '0')}`,
      domain: `client${i}.example.com`,
    }));
    state.scansByTracker = {};
    state.latestScanByTracker = {};
    state.baselineScanByTracker = {};
    state.trendScansByTracker = {};

    const slimScan = (dateIso, mentioned, promptId) => ({
      completedAt: new Date(dateIso),
      results: [
        { promptId, prompt: 'monitor question 0', platforms: [{ platformId: 'chatgpt', mentioned, cited: mentioned, position: mentioned ? 2 : null, brandRanking: [], error: false }] },
      ],
      competitorResults: [],
    });

    for (let i = 0; i < MONITORS; i++) {
      const key = String(trackerIds[i]);
      state.scansByTracker[key] = TREND_SCANS;
      const pids = Array.from({ length: PROMPTS }, () => new ObjectId());
      state.latestScanByTracker[key] = {
        completedAt: new Date('2026-06-28T00:00:00Z'),
        results: Array.from({ length: PROMPTS }, (_, p) => ({
          promptId: pids[p],
          prompt: `monitor ${i} question ${p} about ai visibility and rankings`,
          platforms: [
            {
              platformId: 'chatgpt', mentioned: true, cited: true, position: 1,
              citedUrls: [`https://client${i}.example.com/page-${p}`],
              brandRanking: [{ brandName: `Client${i}`, isTargetBrand: true, mentionCount: 1 }],
              aiResponse: `Client${i} is a solid option. ${filler}`,
              error: false,
            },
            {
              platformId: 'gemini', mentioned: false, cited: false, position: null,
              citedUrls: [], brandRanking: [],
              aiResponse: `Some other answer entirely. ${filler}`,
              error: false,
            },
          ],
        })),
        competitorResults: [
          { name: `Client${i}`, mentions: 40, citations: 20, visibility: 70, isOwn: true },
          { name: 'RivalCo', mentions: 55, citations: 5, visibility: 80 },
        ],
      };
      state.baselineScanByTracker[key] = slimScan('2026-05-20T00:00:00Z', false, pids[0]);
      // Newest-first, ALL dates valid June days (June has 30 — day 31 would
      // roll over to July 1 under Node's lenient parse and silently place a
      // point outside the period). Two scans share June 1: legal, real
      // trackers can scan twice a day under dev time-scale.
      state.trendScansByTracker[key] = Array.from({ length: TREND_SCANS }, (_, s) =>
        slimScan(`2026-06-${String(Math.max(1, 30 - s)).padStart(2, '0')}T03:00:00Z`, s % 2 === 0, pids[0])
      );
    }
    state.gscPeriodRowsByPeriod = {
      '2026-06': [{ clicks: 1500, impressions: 40000, ctr: 3.75, position: 9, updatedAt: new Date(), rangeEnd: '2026-06-30', topQueries: [] }],
      '2026-05': [{ clicks: 1200, impressions: 35000, ctr: 3.4, position: 10, updatedAt: new Date(), rangeEnd: '2026-05-31', topQueries: [] }],
    };
    state.contentTotal = 200;
    state.contentInPeriod = 12;
    state.contentPrevInPeriod = 9;

    const snapshot = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const { data } = snapshot;

    // ── Payload budget: the WHOLE baked document ──
    const bytes = JSON.stringify(data).length;
    assert.ok(bytes < 131072, `data payload budget exceeded: ${bytes} bytes (budget 128KB)`);
    // Answer text never leaks whole (excerpts only)
    assert.ok(!JSON.stringify(data).includes(filler));

    // ── Caps hold globally across monitors, disclosed ──
    assert.equal(data.tracker.promptsDetail.rows.length, 60);
    assert.equal(data.tracker.promptsDetail.totalTracked, MONITORS * PROMPTS);
    assert.ok(data.tracker.citationsWon.length <= 50);
    assert.equal(data.tracker.monitorsDetail.length, MONITORS);
    // Trend: (baseline + 31 real scans) per monitor, all real points
    assert.equal(data.tracker.trend.length, MONITORS * (TREND_SCANS + 1));

    // ── N+1 pin: query counts derive from MONITOR count, never prompt count ──
    assert.equal(state.scanCountQueries.length, MONITORS);
    assert.equal(state.scanFindOneQueries.length, MONITORS * 2); // latest + baseline
    assert.equal(state.scanTrendQueries.length, MONITORS);
    // The view (QA retest 2, N7): one prompt list + window + recent + at most
    // one answers read per monitor, plus (review #22) one baseline read per
    // monitor with a baseline (all of them here).
    assert.equal(state.promptQueries.length, MONITORS);
    // UX audit review (C2 parity): + one trend carry-forward read per monitor
    // (metrics projection, no answer text).
    assert.ok(state.scanViewQueries.length <= MONITORS * 5);
    const carryReads = state.scanViewSelects.filter((s) => s.proj === reportService.SCAN_METRICS_PROJECTION);
    assert.equal(carryReads.length, MONITORS);
    // Regression review (finding 14): the baseline read is its own slim
    // query, up to the baseline scan; the window read never reaches back
    // for it, and neither read fetches answer text.
    const baselineReads = state.scanViewSelects.filter((s) => s.query.completedAt && s.query.completedAt.$lte);
    assert.equal(baselineReads.length, MONITORS);
    for (const { query, proj } of baselineReads) {
      assert.equal(query.completedAt.$lte.toISOString(), '2026-05-20T00:00:00.000Z');
      assert.equal(typeof proj, 'string');
      assert.ok(!proj.includes('aiResponse') && !proj.includes('brandRanking') && !proj.includes('citedUrls'));
    }
    const windowReads = state.scanViewSelects.filter((s) => s.query.completedAt && s.query.completedAt.$gte && s.query.completedAt.$lt
      && s.proj !== reportService.SCAN_METRICS_PROJECTION);
    assert.equal(windowReads.length, MONITORS);
    for (const { proj } of carryReads) assert.ok(!proj.includes('aiResponse'));
    for (const { query } of windowReads) {
      // The 90-day floor before the period end (no prompt lastScannedAt here).
      assert.equal(query.completedAt.$gte.toISOString(), new Date(Date.UTC(2026, 6, 1) - 90 * 86400000).toISOString());
    }
    // Slim projection on every trend/baseline read — answers never fetched
    for (const proj of state.scanTrendProjections) {
      assert.ok(!proj.includes('aiResponse'));
    }
  });
});

// ─── Phase 5: commentary + public allowlist ──────────────────────

describe('reportService commentary (Phase 5)', () => {
  it('updateCommentary sets ONLY data.commentary — no re-aggregation, no generatedAt bump', async () => {
    const captured = [];
    const orig = ReportSnapshot.findOneAndUpdate;
    ReportSnapshot.findOneAndUpdate = async (filter, update, opts) => {
      captured.push({ filter, update, opts });
      return { _id: new ObjectId(), period: filter.period, data: { commentary: update.$set['data.commentary'] } };
    };
    try {
      const updated = await reportService.updateCommentary(state.workspace._id, '2026-06', 'Great month!');
      assert.ok(updated);
      assert.equal(captured.length, 1);
      assert.deepEqual(captured[0].filter, { workspaceId: state.workspace._id, period: '2026-06' });
      // The WHOLE update — nothing but the commentary path may be touched
      assert.deepEqual(captured[0].update, { $set: { 'data.commentary': 'Great month!' } });
      assert.deepEqual(captured[0].opts, { new: true });
      // No aggregation queries fired (the history-mutation regression)
      assert.equal(state.scanFindOneQueries.length, 0);
      assert.equal(state.contentCountQueries.length, 0);
    } finally {
      ReportSnapshot.findOneAndUpdate = orig;
    }
  });

  it('updateCommentary rejects invalid periods and returns null for missing snapshots', async () => {
    await assert.rejects(
      () => reportService.updateCommentary(state.workspace._id, '2026-13', 'x'),
      (err) => err.status === 400
    );
    const orig = ReportSnapshot.findOneAndUpdate;
    ReportSnapshot.findOneAndUpdate = async () => null;
    try {
      assert.equal(await reportService.updateCommentary(state.workspace._id, '2026-06', 'x'), null);
    } finally {
      ReportSnapshot.findOneAndUpdate = orig;
    }
  });

  it('service-level guards: exported seams reject invalid commentary themselves', async () => {
    // Defense-in-depth — the controller validates too, but these are
    // exported functions and the public payload is downstream of them.
    await assert.rejects(
      () => reportService.updateCommentary(state.workspace._id, '2026-06', 42),
      (err) => err.status === 400 && /string/.test(err.message)
    );
    await assert.rejects(
      () => reportService.updateCommentary(state.workspace._id, '2026-06', 'x'.repeat(1501)),
      (err) => err.status === 400 && /1500/.test(err.message)
    );
    await assert.rejects(
      () => reportService.generateSnapshot(state.workspace._id, '2026-06', { commentary: 'x'.repeat(1501) }),
      (err) => err.status === 400
    );
    assert.equal(state.upserts.length, 0, 'invalid commentary must never reach the upsert');
  });

  it('carried-forward legacy commentary is NOT re-validated (regeneration never bricks)', async () => {
    state.existingSnapshot = { data: { commentary: 'y'.repeat(2000) } }; // over today's cap
    const snap = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal(snap.data.commentary, 'y'.repeat(2000));
  });

  it('full regenerate carries existing commentary forward; provided value wins; empty clears', async () => {
    // Existing text, no new value → preserved
    state.existingSnapshot = { data: { commentary: 'keep me' } };
    let snap = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal(snap.data.commentary, 'keep me');

    // Provided value wins
    snap = await reportService.generateSnapshot(state.workspace._id, '2026-06', { commentary: 'fresh take' });
    assert.equal(snap.data.commentary, 'fresh take');

    // Empty string explicitly clears
    snap = await reportService.generateSnapshot(state.workspace._id, '2026-06', { commentary: '' });
    assert.equal(snap.data.commentary, undefined);

    // No existing, none provided → absent
    state.existingSnapshot = null;
    snap = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal(snap.data.commentary, undefined);
  });
});

describe('resolvePublicReport allowlist (Phase 5)', () => {
  const reportId = new ObjectId();

  function seedWith(data) {
    state.snapshotById = {
      _id: reportId,
      workspaceId: new ObjectId(),
      organizationId: new ObjectId(),
      period: '2026-06',
      generatedAt: new Date('2026-07-01T03:30:00Z'),
      data,
    };
  }

  it('unknown baked keys never cross the auth boundary', async () => {
    seedWith({
      workspaceName: 'Acme SEO',
      content: { total: 3 },
      tracker: null,
      gsc: null,
      commentary: 'A good month for citations.',
      // Simulated future mistakes — a bake this allowlist must contain
      _secret: 'internal-token',
      debugInternals: { mongoUri: 'mongodb://10.0.0.5' },
    });
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });

    const resolved = await reportService.resolvePublicReport(rawToken);

    assert.equal(resolved.report._secret, undefined);
    assert.equal(resolved.report.debugInternals, undefined);
    assert.ok(!JSON.stringify(resolved).includes('internal-token'));
    assert.ok(!JSON.stringify(resolved).includes('10.0.0.5'));
    // Known keys still flow — including null sections (UI renders
    // "not included" cards from null) and the commentary
    assert.equal(resolved.report.content.total, 3);
    assert.equal(resolved.report.tracker, null);
    assert.equal(resolved.report.commentary, 'A good month for citations.');
  });

  it('empty commentary stays off the public payload', async () => {
    seedWith({ workspaceName: 'Acme SEO', content: null, tracker: null, gsc: null, commentary: '' });
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    const resolved = await reportService.resolvePublicReport(rawToken);
    assert.equal(resolved.report.commentary, undefined);
  });

  it('opportunities and deltas are allowlisted through', async () => {
    seedWith({
      workspaceName: 'Acme SEO',
      content: null,
      tracker: null,
      gsc: null,
      opportunities: [{ source: 'ai_citation_gap', query: 'q', page: '/p', potentialClicks: 3 }],
      deltas: { tracker: null, gsc: null, content: { createdInPeriod: { current: 2, previous: 1, delta: 1 } } },
    });
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    const resolved = await reportService.resolvePublicReport(rawToken);
    assert.equal(resolved.report.opportunities[0].query, 'q');
    assert.equal(resolved.report.deltas.content.createdInPeriod.delta, 1);
  });

  // BRD-11: a failed brand lookup must not ship an org's report with the
  // platform brand. Strict resolution, then 503 (retryable).
  it('asks for strict brand resolution and exposes isCustom', async () => {
    seedWith({ workspaceName: 'Acme SEO', content: null, tracker: null, gsc: null });
    let opts = null;
    brandService.getBrandForOrg = async (_orgId, o) => {
      opts = o;
      return { brand: { productName: 'Acme Insights', primaryColor: '#123456', isCustom: true } };
    };
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    const resolved = await reportService.resolvePublicReport(rawToken);
    assert.deepEqual(opts, { strict: true });
    assert.equal(resolved.brand.productName, 'Acme Insights');
    assert.equal(resolved.brand.isCustom, true);
  });

  it('throws a 503 instead of falling back to the platform brand when the lookup fails', async () => {
    seedWith({ workspaceName: 'Acme SEO', content: null, tracker: null, gsc: null });
    brandService.getBrandForOrg = async () => {
      const err = new Error('flag lookup failed');
      err.code = 'BRAND_LOOKUP_FAILED';
      throw err;
    };
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    await assert.rejects(reportService.resolvePublicReport(rawToken), (err) => {
      assert.equal(err.status, 503);
      assert.equal(err.code, 'BRAND_UNAVAILABLE');
      return true;
    });
  });

  it('an org-less workspace keeps the fail-soft path (brand null, no throw)', async () => {
    seedWith({ workspaceName: 'Acme SEO', content: null, tracker: null, gsc: null });
    state.snapshotById.organizationId = null;
    state.workspace = { ...state.workspace, organizationId: null };
    let opts = null;
    brandService.getBrandForOrg = async (_orgId, o) => {
      opts = o;
      throw new Error('down');
    };
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    const resolved = await reportService.resolvePublicReport(rawToken);
    assert.deepEqual(opts, { strict: false });
    assert.equal(resolved.brand, null);
  });
});

// ─── BRD-12 / WSP-4 / ISO-8 / LIFE-2: the share's CURRENT workspace + org ─

describe('resolvePublicReport uses the workspace\'s current org', () => {
  const reportId = new ObjectId();
  const stampedOrg = new ObjectId();

  function seed() {
    state.snapshotById = {
      _id: reportId,
      workspaceId: state.workspace._id,
      organizationId: stampedOrg, // the org at generate time
      period: '2026-06',
      generatedAt: new Date('2026-07-01T03:30:00Z'),
      data: { workspaceName: 'Acme SEO', content: null, tracker: null, gsc: null },
    };
  }

  it('brands from the workspace\'s org, not the org stamped on the snapshot (moved workspace)', async () => {
    seed();
    const brandOrgs = [];
    brandService.getBrandForOrg = async (id) => {
      brandOrgs.push(String(id));
      return { brand: { productName: 'New Agency', isCustom: true } };
    };
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    const resolved = await reportService.resolvePublicReport(rawToken);
    assert.equal(resolved.brand.productName, 'New Agency');
    assert.deepEqual(brandOrgs, [String(state.workspace.organizationId)]);
    assert.deepEqual(state.orgLookups, [String(state.workspace.organizationId)]);
  });

  it('a share whose workspace is gone answers null (404)', async () => {
    seed();
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    state.workspace = null;
    assert.equal(await reportService.resolvePublicReport(rawToken), null);
    assert.equal(await reportService.resolvePublicReportMeta(rawToken), null);
  });

  it('a share whose org is gone answers null', async () => {
    seed();
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    state.org = null;
    assert.equal(await reportService.resolvePublicReport(rawToken), null);
  });

  for (const status of ['suspending', 'suspended', 'purging', 'restoring']) {
    it(`a share of a ${status} org answers null and counts no open`, async () => {
      seed();
      const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
      state.org = { lifecycleStatus: status };
      let brandCalls = 0;
      brandService.getBrandForOrg = async () => {
        brandCalls += 1;
        return { brand: {} };
      };
      assert.equal(await reportService.resolvePublicReport(rawToken), null);
      assert.equal(await reportService.resolvePublicReportMeta(rawToken), null);
      assert.equal(brandCalls, 0);
    });
  }

  it('a winding_down org keeps its links (D5 grace)', async () => {
    seed();
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    state.org = { lifecycleStatus: 'winding_down' };
    const resolved = await reportService.resolvePublicReport(rawToken);
    assert.ok(resolved);
    assert.equal(resolved.brand.productName, 'AgencyBrand');
  });
});

describe('resolvePublicReportMeta (link previews)', () => {
  const reportId = new ObjectId();
  const observeController = require('../src/controllers/observeController');
  const realRecord = observeController.recordObservation;
  let observed;
  beforeEach(() => {
    observed = [];
    observeController.recordObservation = (name) => observed.push(name);
  });
  afterEach(() => {
    observeController.recordObservation = realRecord;
  });

  function seed(data) {
    state.snapshotById = {
      _id: reportId,
      workspaceId: state.workspace._id,
      organizationId: state.workspace.organizationId,
      period: '2026-06',
      generatedAt: new Date('2026-07-01T03:30:00Z'),
      data,
    };
  }

  it('returns the title and the four display brand fields, and records no open', async () => {
    seed({ workspaceName: 'Acme SEO', content: null, tracker: null, gsc: null });
    brandService.getBrandForOrg = async () => ({
      brand: {
        productName: 'Acme Insights',
        logoUrl: 'https://cdn.acme.com/logo.png',
        logoIconUrl: 'https://cdn.acme.com/icon.png',
        faviconUrl: 'https://cdn.acme.com/fav.png',
        primaryColor: '#123456',
        supportEmail: 'help@acme.com',
        hideAttribution: true,
        isCustom: true,
      },
    });
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    const meta = await reportService.resolvePublicReportMeta(rawToken);
    assert.deepEqual(meta, {
      title: 'Acme SEO · June 2026 report',
      // crq M17: link previews get a description.
      description: 'June 2026 report prepared by Acme Insights.',
      brand: {
        productName: 'Acme Insights',
        faviconUrl: 'https://cdn.acme.com/fav.png',
        logoIconUrl: 'https://cdn.acme.com/icon.png',
        primaryColor: '#123456',
        isCustom: true,
      },
    });
    assert.deepEqual(observed, []);

    // The full payload still counts the open.
    await reportService.resolvePublicReport(rawToken);
    assert.deepEqual(observed, ['report_share_opened']);
  });

  it('prefers the baked report title', async () => {
    seed({ workspaceName: 'My Workspace', reportTitle: 'Pipedrive', content: null, tracker: null, gsc: null });
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    const meta = await reportService.resolvePublicReportMeta(rawToken);
    assert.equal(meta.title, 'Pipedrive · June 2026 report');
  });

  it('sends an uploaded icon absolute on the org host (SPEC-ASSETS, link previews read it off-site)', async () => {
    const domainService = require('../src/services/domainService');
    const realBaseUrl = domainService.resolveBaseUrl;
    const iconPath = '/api/public/report-assets/abcdefghijklmnopqrstuvwx';
    seed({ workspaceName: 'Acme SEO', content: null, tracker: null, gsc: null });
    brandService.getBrandForOrg = async () => ({
      brand: {
        productName: 'Acme Insights',
        logoUrl: iconPath,
        logoIconUrl: iconPath,
        faviconUrl: '',
        primaryColor: '#123456',
        isCustom: true,
      },
    });
    const calls = [];
    try {
      domainService.resolveBaseUrl = async (orgId) => {
        calls.push(String(orgId));
        return 'https://reports.acme.com';
      };
      const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
      calls.length = 0;
      const meta = await reportService.resolvePublicReportMeta(rawToken);
      assert.equal(meta.brand.logoIconUrl, `https://reports.acme.com${iconPath}`);
      assert.deepEqual(calls, [String(state.workspace.organizationId)]);

      // A failed host lookup falls back to the platform URL, never a 500.
      domainService.resolveBaseUrl = async () => {
        throw new Error('domain lookup failed');
      };
      const realError = console.error;
      console.error = () => {};
      try {
        const fallback = await reportService.resolvePublicReportMeta(rawToken);
        assert.match(fallback.brand.logoIconUrl, /^https?:\/\/[^/]+\/api\/public\/report-assets\/abcdefghijklmnopqrstuvwx$/);
      } finally {
        console.error = realError;
      }

      // An https icon is sent as is, with no host lookup.
      brandService.getBrandForOrg = async () => ({
        brand: { productName: 'Acme Insights', logoIconUrl: 'https://cdn.acme.com/icon.png', isCustom: true },
      });
      calls.length = 0;
      domainService.resolveBaseUrl = async (orgId) => {
        calls.push(String(orgId));
        return 'https://reports.acme.com';
      };
      const plain = await reportService.resolvePublicReportMeta(rawToken);
      assert.equal(plain.brand.logoIconUrl, 'https://cdn.acme.com/icon.png');
      assert.deepEqual(calls, []);
    } finally {
      domainService.resolveBaseUrl = realBaseUrl;
    }
  });

  it('null for unknown, revoked or expired tokens', async () => {
    seed({ workspaceName: 'Acme SEO' });
    assert.equal(await reportService.resolvePublicReportMeta('nope'), null);
    assert.equal(await reportService.resolvePublicReportMeta(undefined), null);
    const { share, rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    share.expiresAt = new Date(Date.now() - 1000);
    assert.equal(await reportService.resolvePublicReportMeta(rawToken), null);
  });

  it('throws the same 503 when the org brand cannot be resolved', async () => {
    seed({ workspaceName: 'Acme SEO' });
    brandService.getBrandForOrg = async () => {
      throw new Error('flag lookup failed');
    };
    const realError = console.error;
    console.error = () => {};
    try {
      const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
      await assert.rejects(reportService.resolvePublicReportMeta(rawToken), (err) => err.status === 503);
      await assert.rejects(reportService.resolvePublicReport(rawToken), (err) => err.status === 503);
      assert.deepEqual(observed, [], 'a 503 counts no open');
    } finally {
      console.error = realError;
    }
  });
});

// ─── Monthly email dedupe marker (cron reads/writes reportEmailedAt) ─

describe('ReportSnapshot.reportEmailedAt', () => {
  it('exists on the schema with default null (cron dedupe marker)', () => {
    const path = ReportSnapshot.schema.path('reportEmailedAt');
    assert.ok(path, 'reportEmailedAt must be a schema path');
    assert.equal(path.instance, 'Date');
    assert.equal(path.defaultValue, null);
  });

  it('newly generated snapshots do not set reportEmailedAt (email owed)', async () => {
    await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal(state.upserts.length, 1);
    const { update } = state.upserts[0];
    // generateSnapshot must never touch the marker — only the cron sets it
    assert.equal(update.$set.reportEmailedAt, undefined);
    assert.equal(update.$setOnInsert.reportEmailedAt, undefined);
  });
});

// ─── QA retest 2 (N7): cover title + AI-visibility actions (pure) ──

describe('reportService.reportTitleFor', () => {
  const tracker = { monitorsDetail: [{ name: 'Main', brandName: 'Pipedrive' }] };
  it('uses the monitored brand while the workspace keeps its default name', () => {
    assert.equal(reportService.reportTitleFor('My Workspace', tracker), 'Pipedrive');
    assert.equal(reportService.reportTitleFor('my workspace ', tracker), 'Pipedrive');
    assert.equal(reportService.reportTitleFor('', tracker), 'Pipedrive');
  });
  // QA retest 3 (T11) changed the multi-brand case: it used to keep "My
  // Workspace"; now up to three brands are named, four or more keep the name.
  it('keeps a name the user chose; names up to three monitored brands', () => {
    assert.equal(reportService.reportTitleFor('Acme SEO', tracker), 'Acme SEO');
    const two = { monitorsDetail: [{ brandName: 'Alpha' }, { brandName: 'Bravo' }] };
    assert.equal(reportService.reportTitleFor('My Workspace', two), 'Alpha and Bravo');
    const four = { monitorsDetail: ['Alpha', 'Bravo', 'Charlie', 'Delta'].map((b) => ({ brandName: b })) };
    assert.equal(reportService.reportTitleFor('My Workspace', four), 'My Workspace');
    assert.equal(reportService.reportTitleFor('My Workspace', null), 'My Workspace');
  });
});

describe('reportService AI-visibility actions', () => {
  const entry = (prompt, platforms) => ({
    e: { prompt, platforms, ownBrand: 'Pipedrive', domain: 'pipedrive.com', isHidden: null },
    vis: 0,
  });
  const p = (platformId, extra = {}) => ({ platformId, mentioned: false, cited: false, brandRanking: [], ...extra });

  it('orders by urgency, one action per prompt, capped at 3, no em dashes', () => {
    const out = reportService._aiVisibilityActions([
      entry('crm with email sync', [p('chatgpt', { mentioned: true, brandRanking: [{ brandName: 'Pipedrive', isTargetBrand: true }] })]),
      entry('best crm for startups', [
        p('chatgpt', { mentioned: true, brandRanking: [{ brandName: 'Pipedrive', isTargetBrand: true }] }),
        p('gemini', { brandRanking: [{ brandName: 'HubSpot' }] }),
      ]),
      entry('best crm for sales teams', [p('chatgpt', { brandRanking: [{ brandName: 'HubSpot' }, { brandName: 'Salesforce' }] })]),
      entry('simple crm', [p('chatgpt', { mentioned: true, cited: true, brandRanking: [{ brandName: 'Zoho' }, { brandName: 'Pipedrive', isTargetBrand: true }] })]),
      entry('pipedrive alternatives', [p('chatgpt', { brandRanking: [{ brandName: 'HubSpot' }] })]),
    ]);
    assert.equal(out.length, 3);
    assert.ok(out[0].startsWith('Pipedrive is not mentioned by ChatGPT for “best crm for sales teams”. HubSpot is named first there.'));
    assert.ok(out[1].startsWith('Pipedrive is named by ChatGPT but not by Gemini for “best crm for startups”. Gemini names HubSpot first.'));
    assert.ok(out[2].startsWith('Pipedrive is named after Zoho by ChatGPT for “simple crm”.'));
    assert.ok(!out.join(' ').includes('pipedrive alternatives'), 'branded prompts are left out');
    assert.ok(out.every((s) => !s.includes('—')));
  });

  it('says "named but not linked" when every engine names the brand and none links it', () => {
    const out = reportService._aiVisibilityActions([
      entry('crm with email sync', [p('chatgpt', { mentioned: true, brandRanking: [{ brandName: 'Pipedrive', isTargetBrand: true }] })]),
    ]);
    assert.deepEqual(out, [
      'Pipedrive is named but not linked for “crm with email sync”. Next step: publish a page on pipedrive.com that answers this question. AI answers can then cite it.',
    ]);
  });
});

// ─── AI Visits (aiv/SPEC.md D15) ─────────────────────────────────

describe('reportService AI Visits section', () => {
  const reportId = new ObjectId();

  /** A display-ready section; full month unless dataFrom/dataThrough are overridden. */
  function aiSection(period, overrides = {}) {
    const [y, m] = period.split('-').map(Number);
    const last = String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0');
    return {
      sites: 1,
      hosts: ['acme.com'],
      dataFrom: `${period}-01`,
      dataThrough: `${period}-${last}`,
      lowerBound: true,
      crawlerHits: 1200,
      answerFetches: 80,
      referralVisits: 35,
      byCompany: [{ id: 'openai', label: 'OpenAI', hits: 700, answerFetches: 60 }],
      byPurpose: [
        { purpose: 'user', hits: 80 },
        { purpose: 'search', hits: 400 },
        { purpose: 'agent', hits: 0 },
        { purpose: 'training', hits: 720 },
      ],
      topPages: [{ path: '/pricing', hits: 90, answerFetches: 12, referrals: 9 }],
      ...overrides,
    };
  }

  it('lands the section under data.aiVisits, read for the period bounds, with no reason', async () => {
    state.aiVisitsByPeriod = { '2026-06': aiSection('2026-06') };
    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');

    assert.deepEqual(data.aiVisits, aiSection('2026-06'));
    assert.equal('aiVisitsReason' in data, false);
    assert.equal(data.sourceErrors, undefined);
    const call = state.aiVisitsCalls[0];
    assert.equal(call.period, '2026-06');
    assert.equal(call.bounds.start.toISOString(), '2026-06-01T00:00:00.000Z');
    assert.equal(call.bounds.end.toISOString(), '2026-07-01T00:00:00.000Z');
  });

  it('no tracked site: the key stays absent, so older layouts render as before', async () => {
    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal('aiVisits' in data, false);
    assert.equal('aiVisitsReason' in data, false);
    assert.equal(data.deltas.aiVisits, undefined);
  });

  it('sites without coverage of the month: null plus the reason', async () => {
    state.aiVisitsByPeriod = { '2026-06': null };
    state.aiVisitsReason = 'not_receiving';
    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal(data.aiVisits, null);
    assert.equal(data.aiVisitsReason, 'not_receiving');
    assert.equal(data.sourceErrors, undefined);
  });

  it('a failing AI Visits source lands as null + sourceErrors, the others survive', async () => {
    state.contentTotal = 5;
    state.aiVisitsError = new Error('aivisitdays unavailable');
    const snapshot = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const { data } = snapshot;
    assert.equal(data.aiVisits, null);
    assert.equal('aiVisitsReason' in data, false);
    assert.deepEqual(data.sourceErrors, [{ source: 'aiVisits', error: 'aivisitdays unavailable' }]);
    assert.equal(data.content.total, 5);
    assert.equal(state.upserts.length, 1);
  });

  it('deltas: the month-over-month change lands under deltas.aiVisits', async () => {
    const change = {
      crawlerHits: { current: 1200, previous: 1000, delta: 200 },
      answerFetches: { current: 80, previous: 95, delta: -15 },
      referralVisits: null,
    };
    state.aiVisitsByPeriod = { '2026-06': aiSection('2026-06') };
    state.aiVisitsCompare = change;
    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.deepEqual(data.deltas.aiVisits, change);
    // Asked with the section just built, for the report month.
    assert.equal(state.aiVisitsCompareCalls.length, 1);
    assert.deepEqual(state.aiVisitsCompareCalls[0].current, aiSection('2026-06'));
    assert.equal(state.aiVisitsCompareCalls[0].period, '2026-06');
  });

  it('deltas: no comparison (partial month, sites changed) leaves the key out', async () => {
    state.aiVisitsByPeriod = { '2026-06': aiSection('2026-06', { dataFrom: '2026-06-03' }) };
    state.aiVisitsCompare = null;
    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal('aiVisits' in data.deltas, false);
    assert.ok(data.deltas.content, 'the other deltas stay');
  });

  it('deltas: a null or absent section asks for no comparison', async () => {
    state.aiVisitsByPeriod = { '2026-06': null };
    await reportService.generateSnapshot(state.workspace._id, '2026-06');
    state.aiVisitsByPeriod = {};
    await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal(state.aiVisitsCompareCalls.length, 0);
  });

  it('deltas: a failed comparison drops only the AI Visits pair', async () => {
    state.contentInPeriod = 4;
    state.contentPrevInPeriod = 1;
    state.aiVisitsByPeriod = { '2026-06': aiSection('2026-06') };
    state.aiVisitsCompareError = new Error('previous month read failed');
    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    assert.equal('aiVisits' in data.deltas, false);
    assert.deepEqual(data.deltas.content.createdInPeriod, { current: 4, previous: 1, delta: 3 });
    assert.equal(data.sourceErrors, undefined);
    assert.equal(data.aiVisits.crawlerHits, 1200);
  });

  function seedSnapshot(data) {
    state.snapshotById = {
      _id: reportId,
      workspaceId: new ObjectId(),
      organizationId: new ObjectId(),
      period: '2026-06',
      generatedAt: new Date('2026-07-01T03:30:00Z'),
      data,
    };
  }

  it('the public payload keeps aiVisits, aiVisitsReason and the AI Visits deltas', async () => {
    const deltas = {
      tracker: null,
      gsc: null,
      content: null,
      aiVisits: { crawlerHits: { current: 1200, previous: 1000, delta: 200 }, answerFetches: null, referralVisits: null },
    };
    seedSnapshot({ workspaceName: 'Acme SEO', content: null, tracker: null, gsc: null, aiVisits: aiSection('2026-06'), deltas });
    let { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    let resolved = await reportService.resolvePublicReport(rawToken);
    assert.deepEqual(resolved.report.aiVisits, aiSection('2026-06'));
    assert.deepEqual(resolved.report.deltas.aiVisits, deltas.aiVisits);

    seedSnapshot({ workspaceName: 'Acme SEO', content: null, tracker: null, gsc: null, aiVisits: null, aiVisitsReason: 'not_installed' });
    ({ rawToken } = await reportService.createShare(reportId, { ttlDays: 90 }));
    resolved = await reportService.resolvePublicReport(rawToken);
    assert.equal(resolved.report.aiVisits, null);
    assert.equal(resolved.report.aiVisitsReason, 'not_installed');
  });

  it('a failed AI Visits source reaches the public page by name only', async () => {
    seedSnapshot({
      workspaceName: 'Acme SEO',
      content: null,
      tracker: null,
      gsc: null,
      aiVisits: null,
      sourceErrors: [{ source: 'aiVisits', error: 'connection to 10.0.0.5 refused' }],
    });
    const { rawToken } = await reportService.createShare(reportId, { ttlDays: 90 });
    const resolved = await reportService.resolvePublicReport(rawToken);
    assert.equal(resolved.report.aiVisits, null);
    assert.deepEqual(resolved.report.sourcesUnavailable, ['aiVisits']);
    assert.ok(!JSON.stringify(resolved).includes('10.0.0.5'));
  });
});

// ─── Google surfaces (AI Overviews / AI Mode): the noAnswer state ──
//
// A noAnswer result (Google showed no AI Overview / AI Mode answer) is a
// measurement with nothing to score: every report metric leaves it out like
// an errored one, and a view, trend point or baseline with no measured answer
// is "no data", never a 0. Ported onto main's harness (gsport): the
// projection-mock cases of the snapshot are dropped (main tests U14 itself).

describe('reportService Google surfaces (noAnswer)', () => {
  const PID_A = new ObjectId();
  const PID_B = new ObjectId();
  const noAnswer = (platformId) => ({
    platformId, mentioned: false, cited: false, position: null, citedUrls: [], brandRanking: [], aiResponse: '', error: false, noAnswer: true,
  });
  const measured = (platformId, extra = {}) => ({
    platformId, mentioned: false, cited: false, position: null, citedUrls: [], brandRanking: [], aiResponse: '', error: false, ...extra,
  });

  it('leaves noAnswer engines out of rates, engines, funnel and rows; Google engines sort last', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 1 };
    state.latestScanByTracker = {
      [String(t1)]: {
        completedAt: new Date('2026-06-20T00:00:00Z'),
        results: [
          {
            promptId: PID_A,
            prompt: 'crm for startups',
            platforms: [
              measured('ai_mode', { brandRanking: [{ brandName: 'HubSpot', isTargetBrand: false }] }),
              noAnswer('ai_overview'),
              measured('chatgpt', { mentioned: true, position: 2, brandRanking: [{ brandName: 'Acme', isTargetBrand: true }] }),
            ],
          },
          {
            promptId: PID_B,
            prompt: 'only an overview was asked',
            platforms: [noAnswer('ai_overview')],
          },
        ],
        competitorResults: [],
      },
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');
    const tracker = data.tracker;

    // 1 mention of 2 measured answers (ChatGPT yes, AI Mode no). Counting the
    // two "no AI Overview" results as "not mentioned" would read 25.
    assert.equal(tracker.latest.mentionRate, 50);
    // The all-noAnswer prompt is not a "not mentioned" data point.
    assert.deepEqual(tracker.funnel, { prompts: 1, mentioned: 1, cited: 0 });
    assert.equal(tracker.promptsDetail.totalTracked, 1);
    assert.ok(!JSON.stringify(tracker.promptsDetail).includes('only an overview was asked'));
    // Engine roll-up: chat engines first, then the Google surfaces; an engine
    // with no measured answer has no row.
    assert.deepEqual(tracker.engines.map((e) => e.platformId), ['chatgpt', 'ai_mode']);
    assert.deepEqual(tracker.promptsDetail.rows[0].engines.map((e) => e.platformId).sort(), ['ai_mode', 'chatgpt']);
    // Client-facing sentences use the full Google name.
    assert.ok(tracker.promptSuggestions[0].includes('not by Google AI Mode'), tracker.promptSuggestions[0]);
    assert.ok(tracker.promptSuggestions[0].includes('Google AI Mode names HubSpot first'));
  });

  it('reports no latest numbers when every current answer is noAnswer', async () => {
    const t1 = new ObjectId();
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 1 };
    state.latestScanByTracker = {
      [String(t1)]: {
        completedAt: new Date('2026-06-20T00:00:00Z'),
        results: [{ promptId: PID_A, prompt: 'crm for startups', platforms: [noAnswer('ai_overview'), noAnswer('ai_mode')] }],
        competitorResults: [],
      },
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');

    assert.equal(data.tracker.latest, null);
    assert.equal(data.tracker.monitorsDetail[0].latest, null);
    // gsport review fix (D16): no engine rows, but the engines with no AI
    // answer are listed so the report's engine section can say so. The other
    // enrichment keys stay absent.
    assert.deepEqual(data.tracker.engines, []);
    assert.deepEqual(data.tracker.noAnswerEngines, [
      { platformId: 'ai_overview', noAnswer: 1 },
      { platformId: 'ai_mode', noAnswer: 1 },
    ]);
    for (const k of ['funnel', 'competitors', 'citationsWon', 'highlights', 'promptsDetail']) {
      assert.equal(data.tracker[k], undefined, k);
    }
  });

  it('skips a trend point and a baseline that hold no measured answer; projects noAnswer', async () => {
    const t1 = new ObjectId();
    const scan = (iso, platforms) => ({
      completedAt: new Date(iso),
      trigger: 'cron',
      results: [{ promptId: PID_A, prompt: 'crm for startups', platforms }],
      competitorResults: [],
    });
    const measuredScan = scan('2026-06-15T00:00:00Z', [measured('chatgpt', { mentioned: true, position: 1 }), noAnswer('ai_overview')]);
    state.trackers = [{ _id: t1, name: 'Main', domain: 'acme.com' }];
    state.scansByTracker = { [String(t1)]: 2 };
    state.latestScanByTracker = { [String(t1)]: measuredScan };
    state.baselineScanByTracker = { [String(t1)]: scan('2026-05-20T00:00:00Z', [noAnswer('ai_overview')]) };
    state.trendScansByTracker = {
      [String(t1)]: [measuredScan, scan('2026-06-08T00:00:00Z', [noAnswer('ai_overview'), noAnswer('ai_mode')])],
    };

    const { data } = await reportService.generateSnapshot(state.workspace._id, '2026-06');

    assert.equal(data.tracker.trend.length, 1, 'only the scan with a measured answer is a point');
    assert.equal(data.tracker.trend[0].date, '2026-06-15T00:00:00.000Z');
    assert.equal(data.tracker.trend[0].mentionRate, 100);
    assert.equal(data.tracker.baseline, undefined, 'a no-answer baseline is no baseline');
    assert.equal(data.deltas.tracker, null);
    assert.ok(state.scanTrendProjections.length > 0);
    for (const proj of state.scanTrendProjections) {
      assert.ok(proj.includes('results.platforms.noAnswer'), 'trend reads need noAnswer to skip it');
      assert.ok(proj.includes('results.promptId'), 'trend/baseline filter on active promptId');
    }
  });

  it('names a Google engine by its full name in an action', () => {
    const out = reportService._aiVisibilityActions([
      {
        e: {
          prompt: 'best crm for agencies',
          platforms: [measured('ai_overview', { brandRanking: [{ brandName: 'HubSpot' }] })],
          ownBrand: 'Pipedrive', domain: 'pipedrive.com', isHidden: null,
        },
        vis: 0,
      },
    ]);
    assert.ok(out[0].startsWith('Pipedrive is not mentioned by Google AI Overviews for “best crm for agencies”. HubSpot is named first there.'), out[0]);
  });
});
