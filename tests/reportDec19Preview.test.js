/**
 * Dec 19 (N1, owner's improvement 2): GET /:workspaceNumber/reports/:period/preview.
 *
 * The New report wizard previews the month it is about to build. The
 * preview is the month's data exactly as POST reports/generate would store
 * it (same aggregation, manualPrevious, the month's stored manual values and
 * commentary, the GA4 / Bing keep-old rule), and it is written NOWHERE: no
 * snapshot is created or changed, no audit row says a report was generated.
 *
 * Real in-memory MongoDB, the REAL route chain of workspaceRoutes.js
 * (limiter, resolveWorkspaceWithRole, requireFeature, requirePermission,
 * controller) with the Permission grid seeded from configPermissions. GA4
 * and Bing are stubbed through reportService._analyticsDeps.
 * Run: node --test tests/reportDec19Preview.test.js
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const express = require('express');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const Workspace = require('../src/models/Workspace');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const Permission = require('../src/models/Permission');
const FeatureFlag = require('../src/models/FeatureFlag');
const ReportSnapshot = require('../src/models/ReportSnapshot');
const Content = require('../src/models/Content');
const Site = require('../src/models/Site');
const GscPeriodStat = require('../src/models/GscPeriodStat');
const Ga4SiteLink = require('../src/models/Ga4SiteLink');
const { MATRIX, ROLE_NAMES } = require('../src/scripts/configPermissions');
const { clearPermissionCache } = require('../src/middleware/permissions');
const reportService = require('../src/services/reportService');
const reportController = require('../src/controllers/reportController');
const auditService = require('../src/services/auditService');
const router = require('../src/routes/workspaceRoutes');

const { ObjectId } = mongoose.Types;
const deps = reportService._analyticsDeps;
const realDeps = { ...deps };

// ─── World ───────────────────────────────────────────────────────

const U = {
  OWNER: new ObjectId(),
  EDITOR: new ObjectId(),
  VIEWER: new ObjectId(),
  CLIENT: new ObjectId(),
  OUTSIDER: new ObjectId(),
};
const ORG = new ObjectId();
const WS = { _id: new ObjectId(), n: 819001 };
const NOW = new Date('2026-12-17T05:00:00Z');
const MONTH = '2026-11';
const SITE = new ObjectId();

async function seedWorld() {
  await Permission.insertMany(
    MATRIX.flatMap(([resource, action, ...flags]) =>
      ROLE_NAMES.map((role, i) => ({ role, resource, action, allowed: flags[i] })))
  );
  await Organization.insertMany([{ _id: ORG, name: 'Agency', slug: 'agency-dec19', ownerId: U.OWNER }]);
  await Workspace.insertMany([
    { _id: WS._id, workspaceNumber: WS.n, userId: U.OWNER, organizationId: ORG, name: 'Fern & Co' },
  ]);
  const om = (userId, role) => ({ organizationId: ORG, ownerId: U.OWNER, userId, email: `${String(userId)}@a.test`, role, accessScope: 'all' });
  await OrgMember.insertMany([om(U.EDITOR, 'editor'), om(U.VIEWER, 'viewer'), { ...om(U.CLIENT, 'viewer'), accessScope: 'assigned' }]);
  await WorkspaceMember.insertMany([
    { workspaceId: WS._id, organizationId: ORG, userId: U.CLIENT, email: `${String(U.CLIENT)}@a.test`, role: 'client' },
  ]);
  await FeatureFlag.create({ key: 'analysis', displayName: 'Analysis', enabled: true, implemented: true });
}

/** Real numbers for the month: content, Search Console rows, a GA4 property. */
async function seedMonthData() {
  await Content.collection.insertMany([
    { workspaceId: WS._id, contentNumber: 1, title: 'Old guide', score: 70, wordCount: 1200, createdAt: new Date('2026-09-03T00:00:00Z') },
    { workspaceId: WS._id, contentNumber: 2, title: 'November post', score: 84, wordCount: 1800, createdAt: new Date('2026-11-10T00:00:00Z') },
    { workspaceId: WS._id, contentNumber: 3, title: 'Another November post', score: 62, wordCount: 900, createdAt: new Date('2026-11-21T00:00:00Z') },
  ]);
  await Site.collection.insertOne({ _id: SITE, workspaceId: WS._id, organizationId: ORG, url: 'https://fern.example' });
  const row = (period, clicks, impressions, rangeEnd) => ({
    siteId: SITE, workspaceId: WS._id, organizationId: ORG, period, clicks, impressions, ctr: 0, position: 8.4,
    topQueries: [{ query: 'fern pots', clicks: Math.round(clicks / 2), impressions: Math.round(impressions / 3), ctr: 4, position: 3.2 }],
    rangeStart: `${period}-01`, rangeEnd, updatedAt: new Date('2026-12-02T00:00:00Z'), createdAt: new Date('2026-12-02T00:00:00Z'),
  });
  await GscPeriodStat.collection.insertMany([row('2026-10', 300, 9000, '2026-10-31'), row(MONTH, 420, 11000, '2026-11-30')]);
  await Ga4SiteLink.collection.insertOne({ siteId: SITE, organizationId: ORG, workspaceId: WS._id, propertyId: 'properties/123456', displayName: 'Fern main' });
}

const TOTAL_METRICS = ['sessions', 'totalUsers', 'keyEvents', 'totalRevenue'];
function ga4Totals(byRange) {
  return {
    dimensionHeaders: [{ name: 'dateRange' }],
    metricHeaders: TOTAL_METRICS.map((name) => ({ name })),
    rows: Object.entries(byRange).map(([range, v]) => ({
      dimensionValues: [{ value: range }],
      metricValues: [v.sessions, v.users, v.keyEvents, v.revenue].map((x) => ({ value: String(x) })),
    })),
    metadata: { currencyCode: 'USD', timeZone: 'UTC' },
  };
}
function ga4Ai(byRange) {
  return {
    dimensionHeaders: [{ name: 'dateRange' }],
    metricHeaders: [{ name: 'sessions' }],
    rows: Object.entries(byRange).map(([range, sessions]) => ({ dimensionValues: [{ value: range }], metricValues: [{ value: String(sessions) }] })),
    metadata: { currencyCode: 'USD' },
  };
}

let state;
let audits;
const realFromReq = auditService.fromReq;
const realRecord = auditService.record;

before(async () => {
  await connect();
  await Promise.all([ReportSnapshot.init(), Workspace.init(), OrgMember.init()]);
});
after(async () => {
  await disconnect();
});
beforeEach(async () => {
  await clear();
  clearPermissionCache();
  await seedWorld();
  state = { ga4Calls: 0, ga4Error: null };
  deps.now = () => NOW;
  deps.ga4Reports = async () => {
    state.ga4Calls += 1;
    if (state.ga4Error) throw state.ga4Error;
    return [
      ga4Totals({ current: { sessions: 1200, users: 900, keyEvents: 30, revenue: 4500 }, previous: { sessions: 1000, users: 800, keyEvents: 25, revenue: 4000 } }),
      ga4Ai({ current: 40, previous: 25 }),
    ];
  };
  deps.bingOverview = async () => null;
  audits = [];
  auditService.fromReq = (_req, entry) => audits.push(entry);
  auditService.record = (entry) => audits.push(entry);
});
afterEach(() => {
  Object.assign(deps, realDeps);
  auditService.fromReq = realFromReq;
  auditService.record = realRecord;
});

// ─── Route-chain harness (as tests/orgReportTemplate.test.js) ────

function mkRes() {
  const res = { statusCode: 200, body: undefined, headers: {} };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.setHeader = res.set;
  return res;
}

const PREVIEW = '/reports/:period/preview';

function layerFor(method, p) {
  return router.stack.find((l) => l.route && l.route.path === `/:workspaceNumber${p}` && l.route.methods[method]);
}

/** Run a route's real handler chain. The rate limiter (resetKey) has its own test. */
async function hit(method, p, { user, params = {}, body, workspaceNumber = WS.n } = {}) {
  const layer = layerFor(method, p);
  assert.ok(layer, `route ${method.toUpperCase()} ${p} is registered`);
  const req = {
    method: method.toUpperCase(),
    params: { workspaceNumber: String(workspaceNumber), ...params },
    body,
    user: { userId: String(user), email: 'actor@a.test' },
    ip: '127.0.0.1',
    headers: {},
  };
  const res = mkRes();
  for (const { handle } of layer.route.stack) {
    if (typeof handle.resetKey === 'function') continue;
    let nextCalled = false;
    await handle(req, res, (err) => {
      if (err) throw err;
      nextCalled = true;
    });
    if (!nextCalled) break;
  }
  return res;
}

const preview = (user, period = MONTH, opts = {}) => hit('get', PREVIEW, { user, params: { period }, ...opts });
const getOne = (user, period = MONTH) => hit('get', '/reports/:period', { user, params: { period } });
const generate = (user, period = MONTH) => hit('post', '/reports/generate', { user, body: { period } });

const plain = (v) => JSON.parse(JSON.stringify(v));
const withoutStamps = ({ generatedAt: _g, preview: _p, ...rest }) => rest;

/** Every collection's document count (the preview must leave all of them alone). */
async function counts() {
  const cols = await mongoose.connection.db.collections();
  const out = {};
  for (const c of cols) out[c.collectionName] = await c.countDocuments();
  return out;
}

// ─── Service ─────────────────────────────────────────────────────

describe('previewSnapshotData', () => {
  it('equals what generate then stores for the same month, and writes nothing', async () => {
    await seedMonthData();
    const before = await counts();
    const data = await reportService.previewSnapshotData(WS._id, MONTH);
    assert.deepEqual(await counts(), before, 'no collection changed size');
    assert.equal(await ReportSnapshot.countDocuments({}), 0, 'no snapshot was created');

    // real numbers, not an empty month
    assert.equal(data.content.createdInPeriod, 2);
    assert.equal(data.content.total, 3);
    assert.equal(data.gsc.clicks, 420);
    assert.equal(data.gsc.impressions, 11000);
    assert.equal(data.deltas.gsc.clicks.previous, 300);
    assert.equal(data.ga4.sessions, 1200);
    assert.equal(data.ga4.status, 'ok');

    const snap = await reportService.generateSnapshot(WS._id, MONTH);
    assert.deepEqual(plain(data), plain(snap.toObject().data));
  });

  it('a month with a snapshot keeps its manual values and commentary, shows today\'s numbers, and leaves the snapshot as it was', async () => {
    await seedMonthData();
    await reportService.generateSnapshot(WS._id, MONTH);
    await reportService.saveManualValues(WS._id, MONTH, { leads: 7, revenue: 900, currency: 'THB' }, { now: NOW });
    await reportService.updateCommentary(WS._id, MONTH, 'A strong month for organic.');
    // a post added to the month after it was generated
    await Content.collection.insertOne({ workspaceId: WS._id, contentNumber: 4, title: 'Late add', score: 90, wordCount: 700, createdAt: new Date('2026-11-29T00:00:00Z') });

    const stored = await ReportSnapshot.findOne({ workspaceId: WS._id, period: MONTH }).lean();
    const data = await reportService.previewSnapshotData(WS._id, MONTH);

    assert.equal(data.content.createdInPeriod, 3, 'today\'s numbers');
    assert.equal(data.commentary, 'A strong month for organic.');
    assert.equal(data.manual.leads, 7);
    assert.equal(data.manual.revenue, 900);
    assert.equal(data.manual.currency, 'THB');

    const after = await ReportSnapshot.findOne({ workspaceId: WS._id, period: MONTH }).lean();
    assert.deepEqual(after, stored, 'same data, generatedAt and updatedAt');
    assert.equal(after.data.content.createdInPeriod, 2);
    assert.equal(await ReportSnapshot.countDocuments({}), 1);

    // and a generate now stores exactly what the preview showed
    const regen = await reportService.generateSnapshot(WS._id, MONTH);
    assert.deepEqual(plain(data), plain(regen.toObject().data));
  });

  it('fills manualPrevious from the month before, like generate', async () => {
    await ReportSnapshot.create({ workspaceId: WS._id, organizationId: ORG, period: '2026-10', data: { workspaceName: 'Fern & Co' } });
    await reportService.saveManualValues(WS._id, '2026-10', { leads: 5, revenue: 100 });
    const data = await reportService.previewSnapshotData(WS._id, MONTH);
    assert.deepEqual(data.manualPrevious, { leads: 5, revenue: 100, currency: 'USD' });
    assert.equal(await ReportSnapshot.countDocuments({ period: MONTH }), 0);
  });

  it('a failed GA4 read shows the stored GA4 numbers (the keep-old rule) and still writes nothing', async () => {
    await seedMonthData();
    const good = await reportService.generateSnapshot(WS._id, MONTH);
    assert.equal(good.data.ga4.sessions, 1200);
    const stored = await ReportSnapshot.findOne({ workspaceId: WS._id, period: MONTH }).lean();

    const warn = console.warn;
    console.warn = () => {};
    let data;
    try {
      state.ga4Error = Object.assign(new Error('x'), { code: 'GA4_QUOTA' });
      data = await reportService.previewSnapshotData(WS._id, MONTH);
    } finally {
      console.warn = warn;
    }
    assert.equal(data.ga4.status, 'ok');
    assert.equal(data.ga4.sessions, 1200, 'old GA4 numbers kept');
    assert.deepEqual(data.sourceErrors.map((e) => e.source), ['ga4']);
    assert.deepEqual(await ReportSnapshot.findOne({ workspaceId: WS._id, period: MONTH }).lean(), stored);
  });

  it('refuses a bad month (400 invalid_period) and a missing workspace (404)', async () => {
    for (const period of ['nope', '2026-13', '2026-1', '', undefined]) {
      await assert.rejects(
        () => reportService.previewSnapshotData(WS._id, period),
        (err) => err.status === 400 && err.code === 'invalid_period',
        `period ${JSON.stringify(period)}`
      );
    }
    await assert.rejects(() => reportService.previewSnapshotData(new ObjectId(), MONTH), (err) => err.status === 404);
    assert.equal(await ReportSnapshot.countDocuments({}), 0);
  });
});

// ─── Controller through the real route chain ─────────────────────

describe('GET /reports/:period/preview', () => {
  it('200 { report } shaped like GET /reports/:period, with generatedAt null and preview true; no snapshot and no audit row', async () => {
    await seedMonthData();
    const res = await preview(U.OWNER);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.report.period, MONTH);
    assert.equal(res.body.report.generatedAt, null);
    assert.equal(res.body.report.preview, true);
    assert.equal(res.body.report.content.createdInPeriod, 2);
    assert.equal(res.body.report.gsc.clicks, 420);
    assert.equal(await ReportSnapshot.countDocuments({}), 0);
    assert.equal(audits.length, 0, 'a preview is not a generate');
    // GET still says the month was never generated
    assert.equal((await getOne(U.OWNER)).statusCode, 404);

    const gen = await generate(U.OWNER);
    assert.equal(gen.statusCode, 200, JSON.stringify(gen.body));
    const got = await getOne(U.OWNER);
    assert.equal(got.statusCode, 200);
    assert.ok(got.body.report.generatedAt);
    assert.deepEqual(withoutStamps(plain(res.body.report)), withoutStamps(plain(got.body.report)));
    assert.equal('preview' in got.body.report, false);
  });

  it('editors may preview; viewers, clients and outsiders may not (the generate gates)', async () => {
    assert.equal((await preview(U.EDITOR)).statusCode, 200);
    for (const user of [U.VIEWER, U.CLIENT, U.OUTSIDER]) {
      const res = await preview(user);
      assert.equal(res.statusCode, 403, `user ${String(user)}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.report, undefined);
    }
    assert.equal((await preview(U.OWNER, MONTH, { workspaceNumber: 999999 })).statusCode, 404);
    assert.equal(await ReportSnapshot.countDocuments({}), 0);
  });

  it('a workspace without the analysis feature gets the same 404 as generate', async () => {
    await FeatureFlag.updateOne({ key: 'analysis' }, { $set: { enabled: false } });
    clearPermissionCache();
    const res = await preview(U.OWNER);
    assert.equal(res.statusCode, 404);
    assert.equal((await generate(U.OWNER)).statusCode, 404);
  });

  it('400 invalid_period for a malformed month and for a month that has not started', async () => {
    for (const period of ['nope', '2026-13', '2026-00', '26-11', '2099-01']) {
      const res = await preview(U.OWNER, period);
      assert.equal(res.statusCode, 400, period);
      assert.equal(res.body.code, 'invalid_period', period);
      assert.equal(typeof res.body.error, 'string');
      assert.doesNotMatch(res.body.error, /[;\u2014]/, 'plain copy');
    }
    assert.equal(await ReportSnapshot.countDocuments({}), 0);
    assert.equal(audits.length, 0);
  });

  it('a failing aggregation is a 500 with a plain message, never a write', async () => {
    const real = reportService.previewSnapshotData;
    const err = console.error;
    console.error = () => {};
    reportService.previewSnapshotData = async () => { throw new Error('boom'); };
    try {
      const res = mkRes();
      await reportController.previewReport({ params: { period: MONTH }, workspace: { _id: WS._id } }, res);
      assert.equal(res.statusCode, 500);
      assert.equal(res.body.error, 'Could not load the preview.');
    } finally {
      reportService.previewSnapshotData = real;
      console.error = err;
    }
  });
});

// ─── Route wiring and rate limit ─────────────────────────────────

describe('route wiring', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'workspaceRoutes.js'), 'utf8');
  const lines = src.split('\n');

  it('has the generate gates plus its own limiter, and is declared before GET /reports/:period', () => {
    const previewAt = lines.findIndex((l) => l.startsWith("router.get('/:workspaceNumber/reports/:period/preview',"));
    const getAt = lines.findIndex((l) => l.startsWith("router.get('/:workspaceNumber/reports/:period',"));
    const generateLine = lines.find((l) => l.startsWith("router.post('/:workspaceNumber/reports/generate',"));
    assert.ok(previewAt >= 0, 'route exists');
    assert.ok(previewAt < getAt, 'declared before GET /reports/:period');
    assert.ok(lines[previewAt].includes("reportPreviewLimiter, rwr, rf('analysis'), rp('analysis', 'use'), reportController.previewReport)"));
    assert.ok(generateLine.includes("rwr, rf('analysis'), rp('analysis', 'use'), reportController.generateReport)"));
    assert.match(src, /const reportPreviewLimiter = perUserLimiter\(30\);/);
  });

  it('a request for .../preview is routed to the preview, never to GET /reports/:period', () => {
    const url = `/${WS.n}/reports/${MONTH}/preview`;
    const first = router.stack.find((l) => l.route && l.route.methods.get && l.match(url));
    assert.ok(first, 'a GET route matches');
    assert.equal(first.route.path, `/:workspaceNumber${PREVIEW}`);
    const one = layerFor('get', '/reports/:period');
    assert.equal(one.match(url), false);
  });
});

describe('preview rate limit', () => {
  it('30 previews a minute per user, then 429 with Retry-After; another user keeps their own bucket', async () => {
    const limiter = layerFor('get', PREVIEW).route.stack[0].handle;
    assert.equal(typeof limiter.resetKey, 'function', 'the first handler is the rate limiter');
    const app = express();
    app.use((req, _res, next) => {
      req.user = { userId: req.headers['x-user'] };
      next();
    });
    app.get('/preview', limiter, (_req, res) => res.json({ ok: true }));
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    const url = `http://127.0.0.1:${server.address().port}/preview`;
    const realLog = console.log;
    const realWarn = console.warn;
    console.log = () => {};
    console.warn = () => {};
    try {
      const get = (user) => fetch(url, { headers: { 'x-user': user } });
      for (let i = 0; i < 30; i += 1) assert.equal((await get('preview-user-1')).status, 200, `call ${i + 1}`);
      const limited = await get('preview-user-1');
      assert.equal(limited.status, 429);
      assert.ok(Number(limited.headers.get('retry-after')) > 0);
      assert.equal((await limited.json()).error, 'rate_limited');
      assert.equal((await get('preview-user-2')).status, 200, 'per user, not global');
    } finally {
      console.log = realLog;
      console.warn = realWarn;
      await limiter.resetKey('preview-user-1');
      await limiter.resetKey('preview-user-2');
      await new Promise((r) => server.close(r));
    }
  });
});

// ─── Preview gate (review P1) ────────────────────────────────────
//
// Stepping through the wizard's months fires one preview per month at
// once, and each reads GA4 live. GA4 allows 10 requests at once per
// property, so the workspace's previews are bounded in flight, not only
// per minute.

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const flush = () => new Promise((r) => setImmediate(r));
async function waitFor(check, label) {
  const until = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const SIX_MONTHS = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'];

describe('preview gate', () => {
  const gated = reportService._previewGated;
  const gates = reportService._previewGates;

  it('runs at most 2 previews of a workspace at once, keeps at most 2 waiting, and turns the OLDEST waiting away with 429 preview_busy', async () => {
    assert.equal(reportService.PREVIEW_MAX_RUNNING, 2);
    assert.equal(reportService.PREVIEW_MAX_WAITING, 2);
    const key = 'gate-ws-order';
    const started = [];
    const holds = {};
    const build = (m) => () => {
      started.push(m);
      holds[m] = deferred();
      return holds[m].promise;
    };
    const outcomes = {};
    const calls = SIX_MONTHS.map((m) => gated(key, m, build(m)).then(
      (value) => { outcomes[m] = { value }; },
      (err) => { outcomes[m] = { err }; },
    ));
    await flush();

    assert.deepEqual(started, ['2026-06', '2026-07'], 'only two run');
    for (const m of ['2026-08', '2026-09']) {
      const { err } = outcomes[m] || {};
      assert.ok(err, `${m} was turned away`);
      assert.equal(err.status, 429);
      assert.equal(err.code, 'preview_busy');
      assert.equal(err.retryAfter, reportService.PREVIEW_BUSY_RETRY_AFTER_S);
      assert.doesNotMatch(err.message, /[;\u2014]/, 'plain copy');
    }
    assert.equal(outcomes['2026-10'], undefined, 'still waiting');
    assert.equal(outcomes['2026-11'], undefined, 'the newest month still waits, it is never turned away');
    assert.deepEqual(gates.get(key).waiting.map((e) => e.period), ['2026-10', '2026-11']);

    holds['2026-06'].resolve('june');
    await flush();
    assert.deepEqual(outcomes['2026-06'], { value: 'june' });
    assert.deepEqual(started, ['2026-06', '2026-07', '2026-10'], 'a freed slot starts the next waiting month');
    holds['2026-07'].resolve('july');
    await flush();
    assert.deepEqual(started, ['2026-06', '2026-07', '2026-10', '2026-11']);
    holds['2026-10'].resolve('october');
    holds['2026-11'].resolve('november');
    await Promise.all(calls);
    assert.deepEqual(outcomes['2026-11'], { value: 'november' });
    assert.equal(gates.has(key), false, 'an idle workspace leaves no gate behind');
  });

  it('a month already running or waiting is shared and built once; another workspace has its own gate', async () => {
    const key = 'gate-ws-share';
    const builds = {};
    const holds = {};
    const build = (m) => () => {
      builds[m] = (builds[m] || 0) + 1;
      holds[m] = holds[m] || deferred();
      return holds[m].promise;
    };
    const running = gated(key, '2026-01', build('2026-01'));
    assert.equal(gated(key, '2026-01', build('2026-01')), running, 'same promise while running');
    const second = gated(key, '2026-02', build('2026-02'));
    const waiting = gated(key, '2026-03', build('2026-03'));
    assert.equal(gated(key, '2026-03', build('2026-03')), waiting, 'same promise while waiting');
    const other = gated('gate-ws-other', '2026-03', build('other'));
    await flush();
    assert.deepEqual(builds, { '2026-01': 1, '2026-02': 1, other: 1 }, 'the other workspace did not wait');

    holds['2026-01'].resolve('jan');
    holds['2026-02'].resolve('feb');
    holds.other.resolve('other');
    await flush();
    holds['2026-03'].resolve('mar');
    assert.deepEqual(await Promise.all([running, second, waiting, other]), ['jan', 'feb', 'mar', 'other']);
    assert.equal(builds['2026-03'], 1);
    assert.equal(gates.has(key), false);
    assert.equal(gates.has('gate-ws-other'), false);
  });

  it('a build that throws or rejects frees its slot', async () => {
    const key = 'gate-ws-fail';
    await assert.rejects(gated(key, '2026-01', () => { throw new Error('sync boom'); }), /sync boom/);
    await assert.rejects(gated(key, '2026-02', () => Promise.reject(new Error('async boom'))), /async boom/);
    await flush();
    assert.equal(gates.has(key), false);
    assert.equal(await gated(key, '2026-01', async () => 'again'), 'again', 'the failed month can be asked again');
  });

  it('through the real route: six months at once read GA4 two at a time, the two oldest waiting get 429 preview_busy with Retry-After, and nothing is written', async () => {
    await seedMonthData();
    const hold = deferred();
    let inFlight = 0;
    let maxInFlight = 0;
    deps.ga4Reports = async () => {
      state.ga4Calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await hold.promise;
        return [
          ga4Totals({ current: { sessions: 1200, users: 900, keyEvents: 30, revenue: 4500 }, previous: { sessions: 1000, users: 800, keyEvents: 25, revenue: 4000 } }),
          ga4Ai({ current: 40, previous: 25 }),
        ];
      } finally {
        inFlight -= 1;
      }
    };
    const answered = [];
    const calls = SIX_MONTHS.map((m) => preview(U.OWNER, m).then((res) => {
      answered.push(res);
      return res;
    }));
    // Two previews hold GA4, two were turned away, two wait.
    await waitFor(() => inFlight === 2 && answered.length === 2, 'two running and two turned away');
    hold.resolve();
    const all = await Promise.all(calls);

    const busy = all.filter((r) => r.statusCode === 429);
    const ok = all.filter((r) => r.statusCode === 200);
    assert.equal(busy.length, 2, JSON.stringify(all.map((r) => r.statusCode)));
    assert.equal(ok.length, 4);
    for (const res of busy) {
      assert.equal(res.body.code, 'preview_busy');
      assert.equal(res.body.retryAfter, reportService.PREVIEW_BUSY_RETRY_AFTER_S);
      assert.equal(res.headers['Retry-After'], String(reportService.PREVIEW_BUSY_RETRY_AFTER_S));
      assert.equal(typeof res.body.error, 'string');
      assert.equal(res.body.report, undefined);
    }
    for (const res of ok) {
      assert.equal(res.body.report.preview, true);
      assert.equal(res.body.report.ga4.sessions, 1200);
    }
    assert.equal(maxInFlight, reportService.PREVIEW_MAX_RUNNING, 'GA4 never had more than two previews reading it');
    assert.equal(state.ga4Calls, 4, 'turned-away months never reached GA4');
    assert.equal(await ReportSnapshot.countDocuments({}), 0);
    assert.equal(audits.length, 0);
    assert.equal(reportService._previewGates.size, 0);
  });

  it('two previews of the same month at once read GA4 once and get the same answer', async () => {
    await seedMonthData();
    const hold = deferred();
    const realGa4 = deps.ga4Reports;
    deps.ga4Reports = async (...args) => {
      await hold.promise;
      return realGa4(...args);
    };
    const realPreview = reportService.previewSnapshotData;
    let asked = 0;
    reportService.previewSnapshotData = (...args) => {
      asked += 1;
      return realPreview(...args);
    };
    try {
      const both = Promise.all([preview(U.OWNER), preview(U.EDITOR)]);
      // Both requests reach the service while the first still reads GA4.
      await waitFor(() => asked === 2 && state.ga4Calls === 0 && reportService._previewGates.size === 1, 'both asked');
      hold.resolve();
      const [a, b] = await both;
      assert.equal(a.statusCode, 200);
      assert.equal(b.statusCode, 200);
      assert.deepEqual(plain(a.body), plain(b.body));
      assert.equal(state.ga4Calls, 1, 'one GA4 read for both');
    } finally {
      reportService.previewSnapshotData = realPreview;
    }
  });
});
