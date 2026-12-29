/**
 * Client Dashboard over real HTTP: both routers, the real controller, services
 * and models, an in-memory MongoDB, JWTs and the permission grid. The data
 * service is a fake: it answers what it was asked, so a test can read which
 * numbers, sources and dates a request reached.
 */
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'dash-access-secret';
process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || 'ab'.repeat(32);
process.env.NODE_ENV = 'test';
process.env.APP_URL = 'https://app.platform.test';

const mongo = require('./memoryMongo');
const { syncPermissions } = require('../../src/scripts/configPermissions');
const models = Object.fromEntries([
  'FeatureFlag', 'TierConfig', 'Subscription', 'User', 'Organization', 'OrgMember', 'WorkspaceMember', 'Workspace',
  'Site', 'AiTracker', 'AiVisitSite', 'Sitemap', 'ClientDashboard', 'DashboardShare', 'DashboardCounter', 'BrandConfig', 'AuditLog', 'ObservationEvent',
].map((name) => [name, require(`../../src/models/${name}`)]));
const permissions = require('../../src/middleware/permissions');
const tierService = require('../../src/services/tierService');
const flagService = require('../../src/services/flagService');
const brandService = require('../../src/services/brandService');
const service = require('../../src/services/dashboards/service');
const share = require('../../src/services/dashboards/share');

let server;
let ownMongod = null;
let n = 951000;

// ─── The fake data service ──────────────────────────────────────

const asked = []; // every runDashboardQuery call
let answerWith = null;

function fakeResult(query) {
  const values = (value) => Object.fromEntries(query.metrics.map((m) => [m, value]));
  const base = {
    status: 'ok', range: { start: '2026-11-01', end: '2026-11-28' }, previousRange: null, dataThrough: '2026-11-28',
    settlingFrom: null, currency: null, totals: Object.fromEntries(query.metrics.map((m) => [m, { value: 7, previous: 5, change: 2, changePct: null }])),
    notes: [], asOf: '2026-11-30T00:00:00.000Z', stale: false, propertyId: 'sc-domain:secret.example',
  };
  if (query.dimension === 'date') base.series = { dates: ['2026-11-01'], values: Object.fromEntries(query.metrics.map((m) => [m, [7]])) };
  else if (query.dimension) base.rows = [{ key: 'k1', label: 'Row', values: values(3), meta: { url: 'https://example.com/a', date: '2026-11-09', monitorId: 'secret-monitor' }, internal: 'secret' }];
  return base;
}

const dashboardData = {
  async runDashboardQuery(call) {
    asked.push(call);
    if (answerWith) return answerWith(call);
    return { generatedAt: '2026-11-30T00:00:00.000Z', results: Object.fromEntries(call.queries.map((q) => [q.id, fakeResult(q)])) };
  },
  async connectionStates() {
    return { gsc: { status: 'ok' } };
  },
};

// ─── HTTP ───────────────────────────────────────────────────────

function call(method, path, { token, body, headers = {} } = {}) {
  const { address, port } = server.address();
  const payload = body === undefined ? null : JSON.stringify(body);
  const all = { ...headers };
  if (token) all.Authorization = `Bearer ${token}`;
  if (payload) Object.assign(all, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  return new Promise((resolve, reject) => {
    const req = http.request({ host: address, port, path, method, headers: all }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { /* not JSON */ }
        resolve({ status: res.statusCode, body: json, raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ─── Seeds ──────────────────────────────────────────────────────

async function addUser(tag) {
  const i = n++;
  const user = await models.User.create({ userId: i, email: `${tag}-${i}@test.local`, password: 'x', name: tag, status: 'active', tokenVersion: 0 });
  const token = jwt.sign({ userId: String(user._id), email: user.email, tokenVersion: 0 }, process.env.ACCESS_TOKEN_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  return { user, token };
}

function forgetPlans() {
  tierService.clearTierCache();
  brandService.clearBrandCache();
}

// The Stripe id is unique, and an empty one counts as a value.
const subscribe = (org, planId, status = 'active') => models.Subscription.create({ organizationId: org._id, planId, status, stripeSubscriptionId: `sub_test_${n++}` });

/** An organization with two workspaces. `plan` null = Free. */
async function seedOrg(tag, plan = 'professional-monthly') {
  const owner = await addUser(`${tag}-owner`);
  const org = await models.Organization.create({ name: `Org ${tag}`, ownerId: owner.user._id, slug: `org-${tag}-${n++}` });
  const workspace = (name) => models.Workspace.create({ workspaceNumber: n++, userId: owner.user._id, organizationId: org._id, name });
  const wsA = await workspace('Client A');
  const wsB = await workspace('Client B');
  if (plan) await subscribe(org, plan);
  return { org, owner, wsA, wsB };
}

async function setPlan(org, planId) {
  await models.Subscription.deleteMany({ organizationId: org._id });
  if (planId) await subscribe(org, planId);
  forgetPlans();
}

/** An org-wide member, or a person with a grant on `ws` only. */
async function addMember(t, role, ws = null) {
  const m = await addUser(role);
  const common = { organizationId: t.org._id, ownerId: t.org.ownerId, userId: m.user._id, email: m.user.email, status: 'active' };
  if (ws) {
    await models.OrgMember.create({ ...common, role: 'viewer', accessScope: 'assigned' });
    await models.WorkspaceMember.create({ workspaceId: ws._id, organizationId: t.org._id, userId: m.user._id, email: m.user.email, role });
  } else {
    await models.OrgMember.create({ ...common, role, accessScope: 'all' });
  }
  return m;
}

async function addSources(t, ws, host = 'example.com') {
  const site = await models.Site.create({ workspaceId: ws._id, organizationId: t.org._id, url: `https://${host}/`, label: host, gscPropertyId: `sc-domain:${host}`, gscPropertyType: 'DOMAIN' });
  const monitor = await models.AiTracker.create({ workspaceId: ws._id, name: host, domain: host, defaultModels: ['chatgpt', 'perplexity'] });
  return { siteId: String(site._id), monitorId: String(monitor._id) };
}

const tile = (id, extra = {}) => ({ id, type: 'kpi', x: 0, y: 0, w: 3, h: 3, metrics: ['gsc.clicks'], ...extra });
const doc = (extra = {}) => ({
  v: 1,
  tabs: [
    { id: 'search', name: 'Google Search', tiles: [tile('clicks'), { id: 'line', type: 'trend', x: 3, y: 0, w: 6, h: 5, metrics: ['gsc.clicks'] }] },
    { id: 'website', name: 'Website', tiles: [tile('visits', { metrics: ['ga4.sessions'] })] },
  ],
  ...extra,
});

const W = (ws, rest = '') => `/api/workspace/${ws.workspaceNumber}/client-dashboards${rest}`;
const P = (token, rest = '') => `/api/public/dashboards/${token}${rest}`;

async function start() {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] } });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  await mongo.connect();
  await Promise.all([models.ClientDashboard.init(), models.DashboardShare.init()]);
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/workspace', require('../../src/routes/clientDashboardRoutes'));
  app.use('/api/public/dashboards', require('../../src/routes/dashboardPublicRoutes'));
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
}

async function reset() {
  await mongo.clear();
  await syncPermissions();
  await models.FeatureFlag.create([
    { key: 'clientDashboards', displayName: 'Client Dashboard', enabled: true, implemented: true },
    { key: 'whiteLabel', displayName: 'White label', enabled: true, implemented: true },
  ]);
  await models.TierConfig.create([
    { tier: 'free', displayName: 'Free' },
    { tier: 'professional', displayName: 'Pro', custom: { brandedReports: true } },
    { tier: 'agency', displayName: 'Agency', custom: { whiteLabel: true, brandedReports: true } },
  ]);
  forgetPlans();
  flagService.clearFlagCache();
  permissions.clearPermissionCache();
  share._reset();
  asked.length = 0;
  answerWith = null;
  service._deps.dashboardData = () => dashboardData;
}

async function stop() {
  if (server) await new Promise((r) => server.close(r));
  await mongo.disconnect();
  if (ownMongod) await ownMongod.stop();
}

module.exports = {
  ...models,
  asked,
  answerWith: (fn) => { answerWith = fn; },
  call,
  start,
  stop,
  reset,
  forgetPlans,
  addUser,
  addMember,
  addSources,
  seedOrg,
  subscribe,
  setPlan,
  tile,
  doc,
  W,
  P,
  permissions,
  flagService,
};
