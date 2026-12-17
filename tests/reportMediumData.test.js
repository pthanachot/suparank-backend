/**
 * crq M13 / M12 (Client Reports medium pass, 2026-12-17):
 *   - data.ga4 / data.bing on the monthly snapshot (GA4 Data API and Bing
 *     Webmaster Tools, read at generation time; the network is stubbed
 *     through reportService._analyticsDeps);
 *   - manual values (leads, revenue) per workspace per month:
 *     PUT /reports/:period/manual-values, kept on regenerate,
 *     manualPrevious filled at generation and refreshed by the month before;
 *   - the public payload carries numbers only;
 *   - next-step copy has a verb (M12);
 *   - the 9 new metric keys of the widget spec.
 *
 * Real in-memory MongoDB for the snapshot rows and the site links.
 * Run: node --test tests/reportMediumData.test.js
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const ReportSnapshot = require('../src/models/ReportSnapshot');
const Workspace = require('../src/models/Workspace');
const Site = require('../src/models/Site');
const Ga4SiteLink = require('../src/models/Ga4SiteLink');
const BingSiteLink = require('../src/models/BingSiteLink');
const Permission = require('../src/models/Permission');
const reportService = require('../src/services/reportService');
const reportController = require('../src/controllers/reportController');
const auditService = require('../src/services/auditService');
const { requirePermission } = require('../src/middleware/permissions');
const { MATRIX } = require('../src/scripts/configPermissions');
const SPEC = require('../src/config/reportWidgetSpec.json');

const { ObjectId } = mongoose.Types;
const deps = reportService._analyticsDeps;
const realDeps = { ...deps };

const ORG = new ObjectId();
const OTHER_ORG = new ObjectId();
const WS = new ObjectId();
const NOW = new Date('2026-12-17T05:00:00Z'); // yesterday (UTC) = 2026-12-16

let state;

before(async () => {
  await connect();
});

after(async () => {
  await disconnect();
});

beforeEach(async () => {
  await clear();
  await Workspace.collection.insertOne({ _id: WS, workspaceNumber: 4242, organizationId: ORG, name: 'Fern & Co' });
  state = { ga4Calls: [], bingCalls: [], ga4Responses: null, ga4Error: null, bingOverview: null, bingError: null };
  deps.now = () => NOW;
  deps.ga4Reports = async (orgId, propertyId, bodies) => {
    state.ga4Calls.push({ orgId, propertyId, bodies });
    if (state.ga4Error) throw state.ga4Error;
    return state.ga4Responses;
  };
  deps.bingOverview = async (orgId, siteUrl) => {
    state.bingCalls.push({ orgId, siteUrl });
    if (state.bingError) throw state.bingError;
    return state.bingOverview;
  };
});

afterEach(() => {
  Object.assign(deps, realDeps);
});

// ─── fixtures ────────────────────────────────────────────────────

async function addSite(id = new ObjectId(), url = 'https://fern.example') {
  await Site.collection.insertOne({ _id: id, workspaceId: WS, organizationId: ORG, url });
  return id;
}

async function linkGa4(siteId, { propertyId = 'properties/123456', displayName = 'Fern main', org = ORG } = {}) {
  await Ga4SiteLink.collection.insertOne({ siteId, organizationId: org, workspaceId: WS, propertyId, displayName });
}

async function linkBing(siteId, { url = 'https://fern.example/', org = ORG } = {}) {
  await BingSiteLink.collection.insertOne({ siteId, organizationId: org, workspaceId: WS, bingSiteUrl: url });
}

const TOTAL_METRICS = ['sessions', 'totalUsers', 'keyEvents', 'totalRevenue'];

/** A GA4 runReport answer with a dateRange column (2 named ranges). */
function ga4Totals(byRange, currency = 'USD') {
  return {
    dimensionHeaders: [{ name: 'dateRange' }],
    metricHeaders: TOTAL_METRICS.map((name) => ({ name })),
    rows: Object.entries(byRange).map(([range, v]) => ({
      dimensionValues: [{ value: range }],
      metricValues: [v.sessions, v.users, v.keyEvents, v.revenue].map((x) => ({ value: String(x) })),
    })),
    metadata: { currencyCode: currency, timeZone: 'Asia/Bangkok' },
  };
}

function ga4Ai(byRange) {
  return {
    dimensionHeaders: [{ name: 'dateRange' }],
    metricHeaders: [{ name: 'sessions' }],
    rows: Object.entries(byRange).map(([range, sessions]) => ({
      dimensionValues: [{ value: range }],
      metricValues: [{ value: String(sessions) }],
    })),
    metadata: { currencyCode: 'USD' },
  };
}

/** Bing overview for '12m': one row per day from..to, `fn(date)` -> [clicks, impressions]. */
function bingOverview(from, to, fn, { note = null, endDate = to } = {}) {
  const dates = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${endDate}T00:00:00Z`); t += 86400000) {
    dates.push(new Date(t).toISOString().slice(0, 10));
  }
  const pairs = dates.map((d) => (d <= to ? fn(d) : [0, 0]));
  return {
    range: { startDate: from, endDate },
    previousRange: null,
    note,
    totals: {},
    timeSeries: { dates, clicks: pairs.map((p) => p[0]), impressions: pairs.map((p) => p[1]), ctr: [] },
  };
}

function fakeRes() {
  return {
    statusCode: 200,
    body: undefined,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(b) { this.body = b; return this; },
    setHeader(k, v) { this.headers[k] = v; },
  };
}

function fakeReq({ period = '2026-12', body = {}, role = 'editor' } = {}) {
  return {
    params: { workspaceNumber: '4242', period },
    body,
    workspace: { _id: WS, organizationId: ORG, workspaceNumber: 4242 },
    workspaceRole: role,
    user: { userId: new ObjectId() },
    headers: {},
  };
}

const NULL_GA4 = {
  status: 'error', propertyName: null, sessions: null, users: null, keyEvents: null, revenue: null,
  currency: null, aiSessions: null, dataThrough: null, previous: null,
};

// ─── GA4 ─────────────────────────────────────────────────────────

describe('M13 data.ga4', () => {
  it('reads the month in progress up to 2 days ago (GA4 lag) and the full previous month', async () => {
    const site = await addSite();
    await linkGa4(site);
    state.ga4Responses = [
      ga4Totals({
        current: { sessions: 1200, users: 900, keyEvents: 33.333, revenue: 4500.5 },
        previous: { sessions: 1000, users: 800, keyEvents: 30, revenue: 4000 },
      }),
      ga4Ai({ current: 40, previous: 25 }),
    ];
    const snap = await reportService.generateSnapshot(WS, '2026-12');
    assert.deepEqual(snap.data.ga4, {
      status: 'ok',
      propertyName: 'Fern main',
      sessions: 1200,
      users: 900,
      keyEvents: 33.33,
      revenue: 4500.5,
      currency: 'USD',
      aiSessions: 40,
      dataThrough: '2026-12-15',
      previous: { sessions: 1000, users: 800, keyEvents: 30, revenue: 4000, aiSessions: 25 },
    });
    assert.equal(state.ga4Calls.length, 1);
    const call = state.ga4Calls[0];
    assert.equal(call.orgId, String(ORG));
    assert.equal(call.propertyId, 'properties/123456');
    const ranges = [
      { startDate: '2026-12-01', endDate: '2026-12-15', name: 'current' },
      { startDate: '2026-11-01', endDate: '2026-11-30', name: 'previous' },
    ];
    assert.deepEqual(call.bodies[0].dateRanges, ranges);
    assert.deepEqual(call.bodies[0].metrics.map((m) => m.name), TOTAL_METRICS);
    assert.deepEqual(call.bodies[1].dateRanges, ranges);
    assert.deepEqual(call.bodies[1].metrics, [{ name: 'sessions' }]);
    assert.ok(call.bodies[1].dimensionFilter, 'AI sessions use the AI referrer filter');
    // stored on the snapshot row
    const stored = await ReportSnapshot.findOne({ workspaceId: WS, period: '2026-12' }).lean();
    assert.equal(stored.data.ga4.sessions, 1200);
  });

  it('a past month runs to its last day', async () => {
    const site = await addSite();
    await linkGa4(site);
    state.ga4Responses = [
      ga4Totals({ current: { sessions: 5, users: 4, keyEvents: 1, revenue: 10 }, previous: { sessions: 3, users: 3, keyEvents: 0, revenue: 0 } }),
      ga4Ai({}),
    ];
    const snap = await reportService.generateSnapshot(WS, '2026-10');
    assert.equal(snap.data.ga4.dataThrough, '2026-10-31');
    assert.deepEqual(state.ga4Calls[0].bodies[0].dateRanges, [
      { startDate: '2026-10-01', endDate: '2026-10-31', name: 'current' },
      { startDate: '2026-09-01', endDate: '2026-09-30', name: 'previous' },
    ]);
    // the query worked and found no AI referral: a real 0
    assert.equal(snap.data.ga4.aiSessions, 0);
    assert.equal(snap.data.ga4.previous.aiSessions, 0);
  });

  it('a property that tracks no revenue has revenue null, not 0', async () => {
    const site = await addSite();
    await linkGa4(site);
    state.ga4Responses = [
      ga4Totals({ current: { sessions: 10, users: 9, keyEvents: 2, revenue: 0 }, previous: { sessions: 8, users: 7, keyEvents: 1, revenue: 0 } }),
      ga4Ai({ current: 1 }),
    ];
    const { data } = await reportService.generateSnapshot(WS, '2026-12');
    assert.equal(data.ga4.revenue, null);
    assert.equal(data.ga4.previous.revenue, null);
    assert.equal(data.ga4.sessions, 10);
  });

  it('no previous-month row means no comparison (previous null)', async () => {
    const site = await addSite();
    await linkGa4(site);
    state.ga4Responses = [
      ga4Totals({ current: { sessions: 10, users: 9, keyEvents: 2, revenue: 5 } }),
      ga4Ai({ current: 1 }),
    ];
    const { data } = await reportService.generateSnapshot(WS, '2026-12');
    assert.equal(data.ga4.previous, null);
    assert.equal(data.ga4.sessions, 10);
  });

  it('the first of the month has no complete day: numbers null, previous month still read', async () => {
    const site = await addSite();
    await linkGa4(site);
    deps.now = () => new Date('2026-12-01T03:00:00Z');
    // one date range: GA4 sends no dateRange column
    state.ga4Responses = [
      {
        metricHeaders: TOTAL_METRICS.map((name) => ({ name })),
        rows: [{ metricValues: ['70', '60', '5', '0'].map((value) => ({ value })) }],
        metadata: {},
      },
      { metricHeaders: [{ name: 'sessions' }], rows: [{ metricValues: [{ value: '4' }] }] },
    ];
    const { data } = await reportService.generateSnapshot(WS, '2026-12');
    assert.deepEqual(state.ga4Calls[0].bodies[0].dateRanges, [{ startDate: '2026-11-01', endDate: '2026-11-30', name: 'previous' }]);
    assert.equal(data.ga4.sessions, null);
    assert.equal(data.ga4.dataThrough, null);
    assert.deepEqual(data.ga4.previous, { sessions: 70, users: 60, keyEvents: 5, revenue: null, aiSessions: 4 });
    assert.equal(data.ga4.currency, null);
  });

  it('no linked site: ga4 and bing are null and no provider is called', async () => {
    await addSite();
    const { data } = await reportService.generateSnapshot(WS, '2026-12');
    assert.equal(data.ga4, null);
    assert.equal(data.bing, null);
    assert.equal(state.ga4Calls.length, 0);
    assert.equal(state.bingCalls.length, 0);
  });

  it('a link made under another org (moved workspace) does not count', async () => {
    const site = await addSite();
    await linkGa4(site, { org: OTHER_ORG });
    await linkBing(site, { org: OTHER_ORG });
    const { data } = await reportService.generateSnapshot(WS, '2026-12');
    assert.equal(data.ga4, null);
    assert.equal(data.bing, null);
  });

  it('two linked sites: the oldest site\'s property is read', async () => {
    const older = await addSite(new ObjectId('000000010000000000000001'), 'https://old.example');
    const newer = await addSite(new ObjectId('ffffffff0000000000000001'), 'https://new.example');
    await linkGa4(newer, { propertyId: 'properties/222', displayName: 'New' });
    await linkGa4(older, { propertyId: 'properties/111', displayName: 'Old' });
    state.ga4Responses = [ga4Totals({ current: { sessions: 1, users: 1, keyEvents: 0, revenue: 0 } }), ga4Ai({})];
    const { data } = await reportService.generateSnapshot(WS, '2026-12');
    assert.equal(state.ga4Calls[0].propertyId, 'properties/111');
    assert.equal(data.ga4.propertyName, 'Old');
  });

  it('API errors set a status with null numbers and never fail the snapshot', async () => {
    const site = await addSite();
    await linkGa4(site);
    const cases = [
      [Object.assign(new Error('x'), { code: 'GA4_REVOKED' }), 'needs_reconnect'],
      [Object.assign(new Error('x'), { code: 'GA4_NOT_CONNECTED' }), 'not_connected'],
      [Object.assign(new Error('x'), { code: 'GA4_PROPERTY_FORBIDDEN' }), 'no_property'],
      [Object.assign(new Error('x'), { code: 'GA4_QUOTA' }), 'error'],
      // a raw Google failure goes through ga4Service.classifyGa4Error
      [Object.assign(new Error('backend error'), { response: { status: 500, data: {} } }), 'error'],
    ];
    const warn = console.warn;
    console.warn = () => {};
    try {
      for (const [err, status] of cases) {
        state.ga4Error = err;
        const snap = await reportService.generateSnapshot(WS, '2026-12');
        assert.ok(snap, 'snapshot saved');
        assert.deepEqual(snap.data.ga4, { ...NULL_GA4, status, propertyName: 'Fern main' }, status);
        // a failed read is a (builder-only) source error; a state is not
        assert.equal((snap.data.sourceErrors || []).some((e) => e.source === 'ga4'), status === 'error', status);
      }
    } finally {
      console.warn = warn;
    }
  });

  it('the real seam reads through ga4Service.runReport (quota block, coded errors)', async () => {
    const ga4Service = require('../src/services/ga4Service');
    const site = await addSite();
    await linkGa4(site);
    deps.ga4Reports = realDeps.ga4Reports;
    const realCtx = ga4Service.getAuthContext;
    const asked = [];
    let fail = null;
    ga4Service.getAuthContext = async (orgId) => ({
      orgId: String(orgId),
      data: {
        properties: {
          runReport: async ({ property, requestBody }) => {
            asked.push({ property, requestBody });
            if (fail) throw fail;
            return requestBody.dimensionFilter
              ? { data: ga4Ai({ current: 3, previous: 2 }) }
              : { data: ga4Totals({ current: { sessions: 20, users: 15, keyEvents: 1, revenue: 0 }, previous: { sessions: 10, users: 9, keyEvents: 0, revenue: 0 } }) };
          },
        },
      },
    });
    const warn = console.warn;
    console.warn = () => {};
    try {
      const { data } = await reportService.generateSnapshot(WS, '2026-12');
      assert.equal(asked.length, 2);
      assert.ok(asked.every((a) => a.property === 'properties/123456'));
      assert.equal(data.ga4.sessions, 20);
      assert.equal(data.ga4.aiSessions, 3);
      // a raw Google 403 comes back coded (GA4_PROPERTY_FORBIDDEN) from ga4Service
      fail = Object.assign(new Error('forbidden'), { response: { status: 403, data: { error: { status: 'PERMISSION_DENIED' } } } });
      const denied = await reportService.generateSnapshot(WS, '2026-11');
      assert.equal(denied.data.ga4.status, 'no_property');
      assert.equal(denied.data.ga4.sessions, null);
    } finally {
      ga4Service.getAuthContext = realCtx;
      ga4Service._clearCache();
      console.warn = warn;
    }
  });

  it('a provider that never answers is an error block, not a hung report', async () => {
    const site = await addSite();
    await linkGa4(site);
    await linkBing(site);
    deps.timeoutMs = 30;
    deps.ga4Reports = () => new Promise(() => {});
    deps.bingOverview = () => new Promise(() => {});
    const warn = console.warn;
    console.warn = () => {};
    try {
      const { data } = await reportService.generateSnapshot(WS, '2026-12');
      assert.deepEqual(data.ga4, { ...NULL_GA4, propertyName: 'Fern main' });
      assert.deepEqual(data.bing, { status: 'error', clicks: null, impressions: null, dataThrough: null, previous: null });
    } finally {
      console.warn = warn;
    }
  });

  it('a failing link read is an error block (not "not linked")', async () => {
    await addSite();
    const realFind = Ga4SiteLink.find;
    Ga4SiteLink.find = () => ({ lean: async () => { throw new Error('db down'); } });
    const warn = console.warn;
    console.warn = () => {};
    try {
      const { data } = await reportService.generateSnapshot(WS, '2026-12');
      assert.deepEqual(data.ga4, NULL_GA4);
      assert.equal(data.bing, null);
    } finally {
      Ga4SiteLink.find = realFind;
      console.warn = warn;
    }
  });

  it('no database connection: no ga4 / bing keys at all (model-stub unit tests)', async () => {
    const site = await addSite();
    await linkGa4(site);
    deps.connected = () => false;
    const { data } = await reportService.generateSnapshot(WS, '2026-12');
    assert.equal('ga4' in data, false);
    assert.equal('bing' in data, false);
  });
});

// ─── Bing ────────────────────────────────────────────────────────

describe('M13 data.bing', () => {
  const perDay = () => [1, 10];

  it('sums the month through Bing\'s last day and the whole previous month', async () => {
    const site = await addSite();
    await linkBing(site);
    state.bingOverview = bingOverview('2026-06-01', '2026-12-16', perDay);
    const { data } = await reportService.generateSnapshot(WS, '2026-12');
    assert.deepEqual(data.bing, {
      status: 'ok',
      clicks: 16,
      impressions: 160,
      dataThrough: '2026-12-16',
      previous: { clicks: 30, impressions: 300 },
    });
    assert.deepEqual(state.bingCalls, [{ orgId: String(ORG), siteUrl: 'https://fern.example/' }]);
  });

  it('stale Bing data: dataThrough is the last day with traffic', async () => {
    const site = await addSite();
    await linkBing(site);
    state.bingOverview = bingOverview('2026-06-01', '2026-12-05', perDay, {
      endDate: '2026-12-16',
      note: 'Bing\'s latest data is from 2026-12-05, so the days after it show no data yet.',
    });
    const { data } = await reportService.generateSnapshot(WS, '2026-12');
    assert.equal(data.bing.dataThrough, '2026-12-05');
    assert.equal(data.bing.clicks, 5);
    assert.deepEqual(data.bing.previous, { clicks: 30, impressions: 300 });
  });

  it('a month Bing\'s history does not cover from its first day is null, never a part shown as the month', async () => {
    const site = await addSite();
    await linkBing(site);
    state.bingOverview = bingOverview('2026-11-15', '2026-12-16', perDay, {
      note: 'Bing only has data from 2026-11-15, so this shows a shorter period.',
    });
    const { data } = await reportService.generateSnapshot(WS, '2026-12');
    assert.equal(data.bing.clicks, 16);
    assert.equal(data.bing.previous, null);
    const old = await reportService.generateSnapshot(WS, '2026-11');
    assert.equal(old.data.bing.clicks, null);
    assert.equal(old.data.bing.dataThrough, null);
  });

  it('with the real bingService.buildOverview: a stale window ends at Bing\'s latest day, a short history does not', async () => {
    const bingService = require('../src/services/bingService');
    const site = await addSite();
    await linkBing(site);
    const daily = (from, to) => {
      const rows = [];
      for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86400000) {
        rows.push({ date: new Date(t).toISOString().slice(0, 10), clicks: 2, impressions: 20 });
      }
      return rows;
    };
    // stale: Bing stopped on Dec 5 (more than 7 days before yesterday)
    state.bingOverview = bingService.buildOverview(daily('2026-06-01', '2026-12-05'), '12m', NOW.getTime(), 'https://fern.example/');
    assert.match(state.bingOverview.note, /latest data is from 2026-12-05/);
    let { data } = await reportService.generateSnapshot(WS, '2026-12');
    assert.deepEqual(data.bing, { status: 'ok', clicks: 10, impressions: 100, dataThrough: '2026-12-05', previous: { clicks: 60, impressions: 600 } });
    // short history only (data from Nov 15, fresh): the window end stands
    state.bingOverview = bingService.buildOverview(daily('2026-11-15', '2026-12-16'), '12m', NOW.getTime(), 'https://fern.example/');
    assert.match(state.bingOverview.note, /only has data from 2026-11-15/);
    ({ data } = await reportService.generateSnapshot(WS, '2026-12'));
    assert.equal(data.bing.dataThrough, '2026-12-16');
    assert.equal(data.bing.clicks, 32);
    assert.equal(data.bing.previous, null);
  });

  it('no Bing data at all: status ok, numbers null', async () => {
    const site = await addSite();
    await linkBing(site);
    state.bingOverview = { range: { startDate: '2025-12-17', endDate: '2026-12-16' }, note: 'Bing has no search data for this site yet.', timeSeries: { dates: [], clicks: [], impressions: [] } };
    const { data } = await reportService.generateSnapshot(WS, '2026-12');
    assert.deepEqual(data.bing, { status: 'ok', clicks: null, impressions: null, dataThrough: null, previous: null });
  });

  it('Bing errors map to statuses with null numbers', async () => {
    const site = await addSite();
    await linkBing(site);
    const warn = console.warn;
    console.warn = () => {};
    try {
      for (const [code, status] of [
        ['BING_INVALID_KEY', 'needs_reconnect'],
        ['BING_REVOKED', 'needs_reconnect'],
        ['BING_NOT_CONNECTED', 'not_connected'],
        ['BING_SITE_NOT_VERIFIED', 'no_property'],
        ['BING_QUOTA', 'error'],
        [undefined, 'error'],
      ]) {
        state.bingError = Object.assign(new Error('x'), code ? { code } : {});
        const { data } = await reportService.generateSnapshot(WS, '2026-12');
        assert.deepEqual(data.bing, { status, clicks: null, impressions: null, dataThrough: null, previous: null }, String(code));
      }
    } finally {
      console.warn = warn;
    }
  });
});

// ─── Manual values ───────────────────────────────────────────────

async function seedSnapshot(period, data = {}) {
  await ReportSnapshot.create({ workspaceId: WS, organizationId: ORG, period, data: { workspaceName: 'Fern & Co', ...data } });
}

describe('M13 manual values (service)', () => {
  it('saves, reads whole, and keeps the fields not sent', async () => {
    await seedSnapshot('2026-12');
    const saved = await reportService.saveManualValues(WS, '2026-12', { leads: 12, revenue: 3400.5, currency: 'EUR' }, { now: NOW });
    assert.equal(saved.data.manual.leads, 12);
    const out = reportService.presentReportData(saved.data);
    assert.deepEqual(out.manual, { leads: 12, revenue: 3400.5, currency: 'EUR', updatedAt: NOW.toISOString() });

    const again = await reportService.saveManualValues(WS, '2026-12', { leads: null });
    const read = reportService.presentReportData(again.data).manual;
    assert.equal(read.leads, null, 'null clears');
    assert.equal(read.revenue, 3400.5, 'revenue kept');
    assert.equal(read.currency, 'EUR');
  });

  it('a first save of one field reads with USD and nulls', async () => {
    await seedSnapshot('2026-12');
    const saved = await reportService.saveManualValues(WS, '2026-12', { leads: 0 });
    const read = reportService.presentReportData(saved.data).manual;
    assert.equal(read.leads, 0);
    assert.equal(read.revenue, null);
    assert.equal(read.currency, 'USD');
  });

  it('refuses bad values with 400 invalid_manual_value', async () => {
    await seedSnapshot('2026-12');
    const bad = [
      { leads: -1 }, { leads: 1e12 + 1 }, { revenue: '12' }, { revenue: NaN }, { revenue: Infinity },
      { currency: 'XYZ' }, { currency: null }, {}, { other: 1 }, null, [], 'x',
    ];
    for (const body of bad) {
      await assert.rejects(
        () => reportService.saveManualValues(WS, '2026-12', body),
        (err) => err.status === 400 && err.code === 'invalid_manual_value',
        JSON.stringify(body)
      );
    }
    // bounds are inclusive
    await reportService.saveManualValues(WS, '2026-12', { leads: 1e12, revenue: 0 });
    const stored = await ReportSnapshot.findOne({ workspaceId: WS, period: '2026-12' }).lean();
    assert.equal(stored.data.manual.leads, 1e12);
  });

  it('404 report_not_found without a snapshot; 400 on a bad period', async () => {
    await assert.rejects(
      () => reportService.saveManualValues(WS, '2026-12', { leads: 1 }),
      (err) => err.status === 404 && err.code === 'report_not_found'
    );
    await assert.rejects(() => reportService.saveManualValues(WS, '2026-13', { leads: 1 }), (err) => err.status === 400);
  });

  it('a regenerate keeps the month\'s manual values', async () => {
    await reportService.generateSnapshot(WS, '2026-12');
    await reportService.saveManualValues(WS, '2026-12', { leads: 7, revenue: 900, currency: 'THB' }, { now: NOW });
    const regen = await reportService.generateSnapshot(WS, '2026-12');
    assert.deepEqual(reportService.presentReportData(regen.data).manual, {
      leads: 7, revenue: 900, currency: 'THB', updatedAt: NOW.toISOString(),
    });
  });

  it('generation fills manualPrevious from the month before', async () => {
    await seedSnapshot('2026-11');
    await reportService.saveManualValues(WS, '2026-11', { leads: 5, revenue: 100 });
    const snap = await reportService.generateSnapshot(WS, '2026-12');
    assert.deepEqual(snap.data.manualPrevious, { leads: 5, revenue: 100, currency: 'USD' });
    // a month before with no values gives no manualPrevious
    const oct = await reportService.generateSnapshot(WS, '2026-10');
    assert.equal('manualPrevious' in oct.data, false);
  });

  it('saving month N refreshes manualPrevious on month N+1, and clearing removes it', async () => {
    await seedSnapshot('2026-11');
    await seedSnapshot('2026-12');
    await reportService.saveManualValues(WS, '2026-11', { leads: 9, currency: 'GBP' });
    let dec = await ReportSnapshot.findOne({ workspaceId: WS, period: '2026-12' }).lean();
    assert.deepEqual(dec.data.manualPrevious, { leads: 9, revenue: null, currency: 'GBP' });

    await reportService.saveManualValues(WS, '2026-11', { leads: 11 });
    dec = await ReportSnapshot.findOne({ workspaceId: WS, period: '2026-12' }).lean();
    assert.equal(dec.data.manualPrevious.leads, 11);

    await reportService.saveManualValues(WS, '2026-11', { leads: null });
    dec = await ReportSnapshot.findOne({ workspaceId: WS, period: '2026-12' }).lean();
    assert.equal('manualPrevious' in dec.data, false);
    // month N+1's own values are untouched
    assert.equal('manual' in dec.data, false);
  });

  it('the year boundary: December feeds January', async () => {
    await seedSnapshot('2026-12');
    await seedSnapshot('2027-01');
    await reportService.saveManualValues(WS, '2026-12', { revenue: 50 });
    const jan = await ReportSnapshot.findOne({ workspaceId: WS, period: '2027-01' }).lean();
    assert.deepEqual(jan.data.manualPrevious, { leads: null, revenue: 50, currency: 'USD' });
  });
});

describe('M13 manual values (controller and route)', () => {
  let realFromReq;
  let audits;
  beforeEach(() => {
    realFromReq = auditService.fromReq;
    audits = [];
    auditService.fromReq = (req, entry) => audits.push(entry);
  });
  afterEach(() => {
    auditService.fromReq = realFromReq;
  });

  it('200 { report } shaped like GET /reports/:period', async () => {
    await seedSnapshot('2026-12', { gsc: null });
    const res = fakeRes();
    await reportController.saveManualValues(fakeReq({ body: { leads: 3, revenue: 120.25, currency: 'SGD' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.report.period, '2026-12');
    assert.equal(res.body.report.manual.leads, 3);
    assert.equal(res.body.report.manual.revenue, 120.25);
    assert.equal(res.body.report.manual.currency, 'SGD');
    assert.ok(res.body.report.manual.updatedAt);

    const get = fakeRes();
    await reportController.getReport(fakeReq(), get);
    assert.deepEqual(Object.keys(res.body).sort(), Object.keys(get.body).sort());
    assert.deepEqual(JSON.parse(JSON.stringify(res.body.report)), JSON.parse(JSON.stringify(get.body.report)));
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, 'report.manual_values');
    assert.deepEqual(audits[0].meta, { period: '2026-12', fields: ['leads', 'revenue', 'currency'] });
  });

  it('400 invalid_manual_value and 404 report_not_found bodies', async () => {
    await seedSnapshot('2026-12');
    const bad = fakeRes();
    await reportController.saveManualValues(fakeReq({ body: { leads: -5 } }), bad);
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.body.code, 'invalid_manual_value');
    assert.equal(typeof bad.body.error, 'string');

    const missing = fakeRes();
    await reportController.saveManualValues(fakeReq({ period: '2026-09', body: { leads: 1 } }), missing);
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.body.code, 'report_not_found');

    const period = fakeRes();
    await reportController.saveManualValues(fakeReq({ period: 'nope', body: { leads: 1 } }), period);
    assert.equal(period.statusCode, 400);
    assert.equal(audits.length, 0);
  });

  it('the route is gated by analysis:use (editors yes, viewers and clients no)', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'workspaceRoutes.js'), 'utf8');
    const line = src.split('\n').find((l) => l.startsWith("router.put('/:workspaceNumber/reports/:period/manual-values',"));
    assert.ok(line, 'route exists');
    assert.ok(line.includes("rwr, rp('analysis', 'use'), reportController.saveManualValues)"));
    const row = MATRIX.find(([resource, action]) => resource === 'analysis' && action === 'use');
    // [resource, action, owner, admin, editor, viewer, client]
    assert.deepEqual(row.slice(2), [true, true, true, false, false]);

    await Permission.collection.insertMany([
      { role: 'editor', resource: 'analysis', action: 'use', allowed: true },
      { role: 'viewer', resource: 'analysis', action: 'use', allowed: false },
    ]);
    const gate = requirePermission('analysis', 'use');
    let passed = false;
    await gate({ workspaceRole: 'editor' }, fakeRes(), () => { passed = true; });
    assert.equal(passed, true);
    const refused = fakeRes();
    passed = false;
    await gate({ workspaceRole: 'viewer' }, refused, () => { passed = true; });
    assert.equal(passed, false);
    assert.equal(refused.statusCode, 403);
  });
});

// ─── Public payload ──────────────────────────────────────────────

/** A design doc with the given blocks on one page. */
function docWith(blocks) {
  return { schemaVersion: 1, format: 'a4-landscape', theme: { accent: '#2B5BE8', font: 'system' }, pages: [{ id: 'p_m13p0001', name: '', background: 'white', blocks }] };
}
let blockSeq = 0;
function kpi(metric, extra = {}) {
  blockSeq += 1;
  return { id: `b_kpi${String(blockSeq).padStart(4, '0')}`, type: 'kpi', x: 48, y: 48, w: 216, h: 128, props: { metric }, ...extra };
}
function scorecard(metrics) {
  blockSeq += 1;
  return { id: `b_sc${String(blockSeq).padStart(4, '0')}`, type: 'scorecard', x: 48, y: 200, w: 698, h: 112, props: { metrics } };
}
function heading(text) {
  blockSeq += 1;
  return { id: `b_h${String(blockSeq).padStart(4, '0')}`, type: 'heading', x: 48, y: 400, w: 480, h: 48, props: { text } };
}

const SENSITIVE_DATA = () => ({
  workspaceName: 'Fern & Co',
  gsc: null,
  ga4: {
    status: 'ok', propertyName: 'Internal GA name', propertyId: 'properties/9', sessions: 10, users: 8,
    keyEvents: 1, revenue: 777, currency: 'USD', aiSessions: 2, dataThrough: '2026-12-16',
    previous: { sessions: 9, users: 7, keyEvents: 1, revenue: 600, aiSessions: 1, secret: 'x' },
  },
  bing: { status: 'ok', clicks: 3, impressions: 40, dataThrough: '2026-12-16', previous: null, siteUrl: 'https://x/' },
  manual: { leads: 4, revenue: 50, currency: 'EUR', updatedAt: NOW, by: 'someone' },
  manualPrevious: { leads: 2, revenue: null, currency: 'EUR' },
});

describe('M13 public report payload', () => {
  it('the metric sources of a doc come from the spec\'s metric props (kpi.metric, scorecard.metrics), hidden blocks left out', () => {
    const doc = docWith([
      kpi('ga4.revenue'),
      scorecard(['gsc.clicks', 'bing.impressions']),
      kpi('manual.leads', { hidden: true }),
      heading('Revenue {{data_sources}}'),
    ]);
    assert.deepEqual([...reportService._docMetricSources(doc)].sort(), ['bing', 'ga4', 'gsc']);
    assert.equal(reportService._docMetricSources(null).size, 0);
    assert.equal(reportService._docMetricSources({ pages: 'x' }).size, 0);
  });

  it('a doc showing every metric gets every number and nothing else', () => {
    const snapshot = { period: '2026-12', generatedAt: NOW, data: SENSITIVE_DATA() };
    const doc = docWith([
      scorecard(['ga4.sessions', 'ga4.users', 'ga4.keyEvents', 'ga4.revenue', 'ga4.aiSessions']),
      scorecard(['bing.clicks', 'bing.impressions', 'manual.leads', 'manual.revenue']),
    ]);
    const report = reportService._publicReportBody(snapshot, undefined, doc);
    assert.deepEqual(report.ga4, {
      status: 'ok', sessions: 10, users: 8, keyEvents: 1, revenue: 777, aiSessions: 2,
      dataThrough: '2026-12-16', propertyName: null, currency: 'USD',
      previous: { sessions: 9, users: 7, keyEvents: 1, revenue: 600, aiSessions: 1 },
    });
    assert.deepEqual(report.bing, { status: 'ok', clicks: 3, impressions: 40, dataThrough: '2026-12-16', previous: null });
    assert.deepEqual(report.manual, { leads: 4, revenue: 50, currency: 'EUR', updatedAt: null });
    assert.deepEqual(report.manualPrevious, { leads: 2, revenue: null, currency: 'EUR' });
    assert.ok(!JSON.stringify(report).includes('Internal GA name'));
    assert.ok(!JSON.stringify(report).includes('properties/9'));
  });

  it('per metric: revenue is absent when only leads and sessions are shown', () => {
    const snapshot = { period: '2026-12', generatedAt: NOW, data: SENSITIVE_DATA() };
    const report = reportService._publicReportBody(snapshot, undefined, docWith([kpi('ga4.sessions'), kpi('manual.leads')]));
    assert.deepEqual(report.ga4, {
      status: 'ok', sessions: 10, dataThrough: '2026-12-16', propertyName: null, previous: { sessions: 9 },
    });
    assert.deepEqual(report.manual, { leads: 4, updatedAt: null });
    assert.deepEqual(report.manualPrevious, { leads: 2 });
    const json = JSON.stringify(report);
    for (const secret of ['777', '600', '"revenue"', 'currency', '"users"']) assert.ok(!json.includes(secret), secret);
    assert.equal('bing' in report, false);
  });

  it('a doc without GA4 widgets gets no ga4 key; with a ga4.revenue KPI it gets revenue and currency only', () => {
    const snapshot = { period: '2026-12', generatedAt: NOW, data: SENSITIVE_DATA() };
    const noGa4 = reportService._publicReportBody(snapshot, undefined, docWith([kpi('gsc.clicks'), scorecard(['bing.clicks']), heading('{{data_sources}}')]));
    assert.equal('ga4' in noGa4, false);
    assert.deepEqual(noGa4.bing, { status: 'ok', clicks: 3, dataThrough: '2026-12-16', previous: null });
    assert.ok(!JSON.stringify(noGa4).includes('777'));
    const withGa4 = reportService._publicReportBody(snapshot, undefined, docWith([kpi('ga4.revenue')]));
    assert.deepEqual(withGa4.ga4, {
      status: 'ok', revenue: 777, dataThrough: '2026-12-16', propertyName: null, currency: 'USD', previous: { revenue: 600 },
    });
    assert.equal('bing' in withGa4, false);
  });

  it('manual and manualPrevious only with a manual metric (a hidden one does not count)', () => {
    const snapshot = { period: '2026-12', generatedAt: NOW, data: SENSITIVE_DATA() };
    const without = reportService._publicReportBody(snapshot, undefined, docWith([kpi('ga4.sessions'), kpi('manual.revenue', { hidden: true })]));
    assert.equal('manual' in without, false);
    assert.equal('manualPrevious' in without, false);
    const withRevenue = reportService._publicReportBody(snapshot, undefined, docWith([scorecard(['gsc.clicks', 'manual.revenue'])]));
    assert.deepEqual(withRevenue.manual, { revenue: 50, currency: 'EUR', updatedAt: null });
    assert.deepEqual(withRevenue.manualPrevious, { revenue: null, currency: 'EUR' });
    assert.equal('ga4' in withRevenue, false);
  });

  it('a link with no doc (classic layout) gets none of the four', () => {
    const report = reportService._publicReportBody({ period: '2026-12', generatedAt: NOW, data: SENSITIVE_DATA() });
    for (const key of ['ga4', 'bing', 'manual', 'manualPrevious']) assert.equal(key in report, false, key);
  });

  it('old snapshots (no blocks) and not-linked (null) stay as they are', () => {
    const doc = docWith([kpi('ga4.sessions'), kpi('bing.clicks')]);
    const old = reportService._publicReportBody({ period: '2026-10', generatedAt: NOW, data: { workspaceName: 'A' } }, undefined, doc);
    for (const key of ['ga4', 'bing', 'manual', 'manualPrevious']) assert.equal(key in old, false, key);
    const none = reportService._publicReportBody({ period: '2026-10', generatedAt: NOW, data: { workspaceName: 'A', ga4: null, bing: null } }, undefined, doc);
    assert.equal(none.ga4, null);
    assert.equal(none.bing, null);
  });

  it('end to end: a monthly-email (frozen) link and a classic link through resolvePublicReport', async () => {
    const Organization = require('../src/models/Organization');
    const brandService = require('../src/services/brandService');
    const observeController = require('../src/controllers/observeController');
    await Organization.collection.insertOne({ _id: ORG, name: 'Agency', lifecycleStatus: 'active' });
    await seedSnapshot('2026-12', SENSITIVE_DATA());
    const snap = await ReportSnapshot.findOne({ workspaceId: WS, period: '2026-12' }).lean();
    const realBrand = brandService.getBrandForOrg;
    const realObserve = observeController.recordObservation;
    brandService.getBrandForOrg = async () => ({ brand: { productName: 'Agency', isCustom: true } });
    observeController.recordObservation = () => {};
    try {
      const frozenDoc = docWith([kpi('ga4.revenue')]);
      const { rawToken: frozenToken } = await reportService.createShare(snap._id, { frozen: { doc: frozenDoc, note: '', at: NOW } });
      const frozen = await reportService.resolvePublicReport(frozenToken);
      assert.ok(frozen.design && frozen.design.doc, 'renders the frozen doc');
      assert.equal(frozen.report.ga4.revenue, 777);
      for (const key of ['bing', 'manual', 'manualPrevious']) assert.equal(key in frozen.report, false, key);

      const { rawToken: classicToken } = await reportService.createShare(snap._id, {});
      const classic = await reportService.resolvePublicReport(classicToken);
      assert.equal(classic.design, undefined);
      for (const key of ['ga4', 'bing', 'manual', 'manualPrevious']) assert.equal(key in classic.report, false, key);

      // A design link renders the PUBLISHED doc: only its metrics cross.
      const ReportDesign = require('../src/models/ReportDesign');
      const ReportShare = require('../src/models/ReportShare');
      const designId = new ObjectId();
      await ReportDesign.collection.insertOne({
        _id: designId,
        workspaceId: WS,
        organizationId: ORG,
        name: 'Monthly',
        published: { doc: docWith([kpi('manual.leads'), kpi('bing.impressions')]), period: '2026-12', note: '', at: NOW },
      });
      const raw = 'd'.repeat(64);
      await ReportShare.collection.insertOne({
        kind: 'design',
        workspaceId: WS,
        organizationId: ORG,
        designId,
        tokenHash: ReportShare.hashToken(raw),
        expiresAt: new Date(Date.now() + 30 * 86400000),
        validUntil: null,
        revokedAt: null,
        createdAt: new Date(),
      });
      const viaDesign = await reportService.resolvePublicReport(raw);
      assert.deepEqual(viaDesign.link, { kind: 'design' });
      assert.deepEqual(viaDesign.report.manual, { leads: 4, updatedAt: null });
      assert.deepEqual(viaDesign.report.manualPrevious, { leads: 2 });
      assert.deepEqual(viaDesign.report.bing, { status: 'ok', impressions: 40, dataThrough: '2026-12-16', previous: null });
      assert.equal('ga4' in viaDesign.report, false);
      assert.ok(!JSON.stringify(viaDesign.report).includes('777'));
    } finally {
      brandService.getBrandForOrg = realBrand;
      observeController.recordObservation = realObserve;
    }
  });
});

// ─── M12 next-step copy ──────────────────────────────────────────

describe('M12 next steps have a verb', () => {
  const entry = (prompt, platforms) => ({
    e: { prompt, ownBrand: 'Pipedrive', domain: 'pipedrive.com', isHidden: null, platforms },
    vis: 0,
  });
  const p = (platformId, extra = {}) => ({ platformId, mentioned: false, cited: false, brandRanking: [], ...extra });

  it('every tier names an action and keeps one idea per sentence', () => {
    const out = reportService._aiVisibilityActions([
      entry('best crm for sales teams', [p('chatgpt', { brandRanking: [{ brandName: 'HubSpot' }] })]),
      entry('crm for agencies', [p('chatgpt')]),
      entry('crm with email sync', [p('chatgpt', { mentioned: true, brandRanking: [{ brandName: 'Pipedrive', isTargetBrand: true }] })]),
    ]);
    assert.deepEqual(out.map((s) => s.slice(s.indexOf('Next step:'))), [
      'Next step: publish a page that answers this question directly and compares Pipedrive with HubSpot.',
      'Next step: publish a page that answers this question directly. AI answers then have a source that names Pipedrive.',
      'Next step: publish a page on pipedrive.com that answers this question. AI answers can then cite it.',
    ]);
    for (const s of out) {
      assert.ok(!s.includes('—') && !s.includes(', so '), s);
    }
  });

  it('old stored next steps read in the new words; anything else is left alone', () => {
    const map = [
      ['X. Next step: a page on pipedrive.com that answers this question, so AI answers can cite it.',
        'X. Next step: publish a page on pipedrive.com that answers this question. AI answers can then cite it.'],
      ['X. Next step: a page that answers this question directly, so AI answers have a source that names Pipedrive.',
        'X. Next step: publish a page that answers this question directly. AI answers then have a source that names Pipedrive.'],
      ['X. Next step: a page that answers this question directly and compares Pipedrive with HubSpot.',
        'X. Next step: publish a page that answers this question directly and compares Pipedrive with HubSpot.'],
      ['X. Next step: open the page that answers this question with what sets Pipedrive apart from Zoho.',
        'X. Next step: start the page that answers this question with what sets Pipedrive apart from Zoho.'],
      ['X. Next step: make the page that answers this question easy to quote.', 'X. Next step: make the page that answers this question easy to quote.'],
    ];
    for (const [from, to] of map) assert.equal(reportService._currentActionCopy(from), to);
  });

  it('presentReportData rewrites stored actions without touching the stored data', () => {
    const old = 'Pipedrive is named but not linked for “crm”. Next step: a page on pipedrive.com that answers this question, so AI answers can cite it.';
    const data = { workspaceName: 'Pipedrive', reportTitle: 'Pipedrive', tracker: { promptSuggestions: [old] } };
    const out = reportService.presentReportData(data);
    assert.equal(out.tracker.promptSuggestions[0], 'Pipedrive is named but not linked for “crm”. Next step: publish a page on pipedrive.com that answers this question. AI answers can then cite it.');
    assert.equal(data.tracker.promptSuggestions[0], old);
  });
});

// ─── Metric keys ─────────────────────────────────────────────────

describe('M13 metric keys', () => {
  it('the widget spec lists the 9 new metrics after the old 15, in order', () => {
    assert.deepEqual(SPEC.metrics.slice(15), [
      'ga4.sessions', 'ga4.users', 'ga4.keyEvents', 'ga4.revenue', 'ga4.aiSessions',
      'bing.clicks', 'bing.impressions', 'manual.leads', 'manual.revenue',
    ]);
    assert.equal(SPEC.metrics.length, 24);
  });
});

// ─── Review fixes ────────────────────────────────────────────────

describe('review fixes', () => {
  it('a failed regenerate keeps the stored ok GA4 / Bing numbers and records a builder-only source error', async () => {
    const site = await addSite();
    await linkGa4(site);
    await linkBing(site);
    state.ga4Responses = [
      ga4Totals({ current: { sessions: 50, users: 40, keyEvents: 2, revenue: 0 }, previous: { sessions: 30, users: 20, keyEvents: 1, revenue: 0 } }),
      ga4Ai({ current: 5, previous: 4 }),
    ];
    state.bingOverview = bingOverview('2026-06-01', '2026-12-16', () => [1, 10]);
    const good = await reportService.generateSnapshot(WS, '2026-12');
    assert.equal(good.data.ga4.sessions, 50);
    assert.equal(good.data.bing.clicks, 16);

    const warn = console.warn;
    console.warn = () => {};
    try {
      state.ga4Error = Object.assign(new Error('x'), { code: 'GA4_QUOTA' });
      state.bingError = Object.assign(new Error('x'), { code: 'BING_UPSTREAM' });
      const again = await reportService.generateSnapshot(WS, '2026-12');
      assert.equal(again.data.ga4.status, 'ok');
      assert.equal(again.data.ga4.sessions, 50, 'old GA4 numbers kept');
      assert.equal(again.data.bing.clicks, 16, 'old Bing numbers kept');
      assert.deepEqual(again.data.sourceErrors.map((e) => e.source).sort(), ['bing', 'ga4']);
      // ok but empty (Bing window moved on) also keeps the stored numbers
      state.bingError = null;
      state.bingOverview = { range: { startDate: '2026-12-01', endDate: '2026-12-16' }, note: 'x', timeSeries: { dates: [], clicks: [], impressions: [] } };
      const third = await reportService.generateSnapshot(WS, '2026-12');
      assert.equal(third.data.bing.clicks, 16);
      // the classic public page does not list these sources as unavailable
      const pub = reportService._publicReportBody(again.toObject ? again.toObject() : again);
      assert.equal('sourcesUnavailable' in pub, false);
    } finally {
      console.warn = warn;
    }
  });

  it('a manual save landing between the read and the upsert is not lost (compare-and-set)', async () => {
    await reportService.generateSnapshot(WS, '2026-12');
    await reportService.saveManualValues(WS, '2026-12', { leads: 1 });
    const realFindOne = ReportSnapshot.findOne;
    let injected = false;
    ReportSnapshot.findOne = function patched(filter, ...rest) {
      const q = realFindOne.call(this, filter, ...rest);
      if (!injected && filter && filter.period === '2026-12' && !('data.manual' in filter)) {
        const realLean = q.lean.bind(q);
        q.lean = async (...args) => {
          const out = await realLean(...args).exec();
          injected = true;
          await ReportSnapshot.collection.updateOne({ workspaceId: WS, period: '2026-12' }, { $set: { 'data.manual.leads': 99 } });
          return out;
        };
      }
      return q;
    };
    try {
      const snap = await reportService.generateSnapshot(WS, '2026-12');
      assert.equal(injected, true);
      assert.equal(snap.data.manual.leads, 99);
    } finally {
      ReportSnapshot.findOne = realFindOne;
    }
    const stored = await ReportSnapshot.findOne({ workspaceId: WS, period: '2026-12' }).lean();
    assert.equal(stored.data.manual.leads, 99);
    assert.equal(await ReportSnapshot.countDocuments({ workspaceId: WS, period: '2026-12' }), 1);
  });

  it('leads must be whole numbers; -0 reads 0', async () => {
    await seedSnapshot('2026-12');
    await assert.rejects(
      () => reportService.saveManualValues(WS, '2026-12', { leads: 2.5 }),
      (err) => err.status === 400 && err.code === 'invalid_manual_value' && /whole number/.test(err.message)
    );
    await reportService.saveManualValues(WS, '2026-12', { leads: -0, revenue: 10.5 });
    const stored = await ReportSnapshot.findOne({ workspaceId: WS, period: '2026-12' }).lean();
    assert.ok(Object.is(stored.data.manual.leads, 0));
    assert.equal(stored.data.manual.revenue, 10.5);
  });
});

describe('review fixes: monthly email', () => {
  const monthly = require('../src/services/monthlyReportService');

  it('manualHash ignores updatedAt and treats "no values" like an old binding', () => {
    const a = monthly.manualHash({ manual: { leads: 3, revenue: 10, currency: 'EUR', updatedAt: new Date(1) } });
    const b = monthly.manualHash({ manual: { leads: 3, revenue: 10, currency: 'EUR', updatedAt: new Date(2) } });
    assert.equal(a, b);
    assert.notEqual(a, monthly.manualHash({ manual: { leads: 4, revenue: 10, currency: 'EUR' } }));
    assert.notEqual(a, monthly.manualHash({ manual: { leads: 3, revenue: 10, currency: 'EUR' }, manualPrevious: { leads: 1, revenue: null, currency: 'EUR' } }));
    assert.equal(monthly.manualHash({}), monthly.EMPTY_MANUAL_HASH);
    assert.equal(monthly.manualHash({ manual: { leads: null, revenue: null, currency: 'USD' } }), monthly.EMPTY_MANUAL_HASH);
  });

  it('a changed manual value breaks the approved binding; an old binding without the field still matches no values', () => {
    const base = { snapshotGeneratedAt: NOW, commentaryHash: 'c', designId: null, designVersion: null, designSig: null };
    const old = { ...base }; // stamped before manualHash existed
    assert.equal(monthly.bindingMatches(old, { ...base, manualHash: monthly.EMPTY_MANUAL_HASH }), true);
    const withValues = { ...base, manualHash: monthly.manualHash({ manual: { leads: 3 } }) };
    assert.equal(monthly.bindingMatches(old, withValues), false);
    assert.equal(monthly.bindingMatches(withValues, { ...base, manualHash: monthly.manualHash({ manual: { leads: 4 } }) }), false);
    assert.equal(monthly.bindingMatches(withValues, { ...withValues }), true);
  });

  it('snapshotHasData counts an ok GA4 / Bing number or a manual value', () => {
    assert.equal(monthly.snapshotHasData({ ga4: { status: 'ok', sessions: 0 } }), true);
    assert.equal(monthly.snapshotHasData({ bing: { status: 'ok', clicks: null, impressions: 12 } }), true);
    assert.equal(monthly.snapshotHasData({ ga4: { status: 'error', sessions: null } }), false);
    assert.equal(monthly.snapshotHasData({ ga4: { status: 'ok', sessions: null } }), false);
    assert.equal(monthly.snapshotHasData({ manual: { leads: 0, revenue: null } }), true);
    assert.equal(monthly.snapshotHasData({ manual: { leads: null, revenue: null } }), false);
  });
});
