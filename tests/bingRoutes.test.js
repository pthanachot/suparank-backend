/**
 * Bing Webmaster Tools routes (ints/SPEC.md, group BE-BING).
 *
 * Real bingRoutes + sitesRoutes (as index.js mounts them), real controllers,
 * services and models, in-memory MongoDB, and a fake Bing JSON API on a local
 * HTTP server (BING_WMT_API_BASE seam). No network.
 *
 * Covers: who may connect / link (org-wide), key validation and encryption,
 * the key never leaves the server, host-based suggestions, linking only
 * verified sites in the account, overview / queries / pages / crawl / quota
 * shapes (Microsoft dates, weekly aggregation), error mapping (invalid key ->
 * needsReconnect, throttle -> 429 + retryAfter, not verified -> 409), the
 * dateRange whitelist, a moved workspace's link, and site deletion.
 *
 *   node --test tests/bingRoutes.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.ACCESS_TOKEN_SECRET = 'bing-access-secret';
process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';

// ─── Fake Bing Webmaster API ───────────────────────────────────────────────
const GOOD_KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const OTHER_KEY = 'ffffeeeeddddccccbbbbaaaa99998888';
const BAD_KEY = '00000000000000000000000000000000';
const DAY = 86400000;
const msDate = (iso) => `/Date(${Date.parse(`${iso}T07:00:00Z`)}-0700)/`;
const isoDaysAgo = (n) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);

const bing = {
  calls: [],
  sites: {
    [GOOD_KEY]: [
      { Url: 'https://www.alpha.test/', IsVerified: true, AuthenticationCode: 'SECRET-AUTH', DnsVerificationCode: 'SECRET-DNS' },
      { Url: 'http://beta.test/', IsVerified: false, AuthenticationCode: 'x', DnsVerificationCode: 'y' },
      { Url: 'https://gamma.test/', IsVerified: true },
    ],
    [OTHER_KEY]: [{ Url: 'https://other.test/', IsVerified: true }],
  },
  failNext: null, // { status, body }
};

function trafficRows() {
  // 60 days of data ending 2 days ago: day i has i clicks and 10*i impressions.
  const rows = [];
  for (let i = 1; i <= 60; i++) {
    const iso = isoDaysAgo(62 - i);
    rows.push({ __type: 'RankAndTrafficStats:#Microsoft.Bing.Webmaster.Api', Date: msDate(iso), Clicks: i, Impressions: i * 10 });
  }
  return rows;
}
function weeklyRows(field) {
  const rows = [];
  for (let w = 0; w < 6; w++) {
    const iso = isoDaysAgo(3 + w * 7);
    rows.push({ Query: field === 'q' ? 'alpha shoes' : 'https://www.alpha.test/shoes', Date: msDate(iso), Clicks: 10, Impressions: 100, AvgImpressionPosition: w === 0 ? 2 : 4, AvgClickPosition: 2 });
    rows.push({ Query: field === 'q' ? 'alpha boots' : 'https://www.alpha.test/boots', Date: msDate(iso), Clicks: 1, Impressions: 300, AvgImpressionPosition: -1, AvgClickPosition: -1 });
  }
  return rows;
}

const fakeBing = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const method = url.pathname.split('/').pop();
  const key = url.searchParams.get('apikey');
  const siteUrl = url.searchParams.get('siteUrl');
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    bing.calls.push({ method, key, siteUrl, body: raw ? JSON.parse(raw) : null });
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
    if (bing.failNext) { const f = bing.failNext; bing.failNext = null; return send(f.status, f.body); }
    if (!bing.sites[key]) return send(400, { ErrorCode: 3, Message: 'InvalidApiKey' });
    if (method === 'GetUserSites') return send(200, { d: bing.sites[key] });
    const owned = bing.sites[key].find((s) => s.Url === siteUrl && s.IsVerified);
    if (!owned) return send(400, { ErrorCode: 14, Message: 'NotAuthorized' });
    switch (method) {
      case 'GetRankAndTrafficStats': return send(200, { d: trafficRows() });
      case 'GetQueryStats': return send(200, { d: weeklyRows('q') });
      case 'GetPageStats': return send(200, { d: weeklyRows('p') });
      case 'GetCrawlStats': return send(200, { d: [
        { Date: msDate(isoDaysAgo(3)), CrawledPages: 40, CrawlErrors: 2, InIndex: 120, InLinks: 9, Code2xx: 38, Code301: 1, Code302: 0, Code4xx: 1, Code5xx: 0, AllOtherCodes: 0, BlockedByRobotsTxt: 3, ContainsMalware: 0 },
        { Date: msDate(isoDaysAgo(2)), CrawledPages: 50, CrawlErrors: 0, InIndex: 125, InLinks: 9, Code2xx: 50, Code301: 0, Code302: 0, Code4xx: 0, Code5xx: 0, AllOtherCodes: 0, BlockedByRobotsTxt: 3, ContainsMalware: 0 },
      ] });
      case 'GetCrawlIssues': return send(200, { d: [
        { Url: 'https://www.alpha.test/gone', HttpCode: 404, Issues: 4, InLinks: 5 },
        { Url: 'https://www.alpha.test/moved', HttpCode: 301, Issues: 1 | 16, InLinks: 1 },
      ] });
      case 'GetUrlSubmissionQuota': return send(200, { d: { __type: 'UrlSubmissionQuota', DailyQuota: 95, MonthlyQuota: 2700 } });
      case 'SubmitUrlBatch': return send(200, { d: null });
      default: return send(400, { ErrorCode: 16, Message: 'Deprecated' });
    }
  });
});

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const { syncPermissions } = require('../src/scripts/configPermissions');
const FeatureFlag = require('../src/models/FeatureFlag');
const TierConfig = require('../src/models/TierConfig');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const Workspace = require('../src/models/Workspace');
const Site = require('../src/models/Site');
const BingConnection = require('../src/models/BingConnection');
const BingSiteLink = require('../src/models/BingSiteLink');
const permissions = require('../src/middleware/permissions');
const tierService = require('../src/services/tierService');
const bingService = require('../src/services/bingService');

let server;
function api(method, path, { token, body } = {}) {
  const addr = server.address();
  const payload = body === undefined ? null : JSON.stringify(body);
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(payload); }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: addr.address, port: addr.port, path, method, headers }, (res) => {
      let raw = ''; res.on('data', (d) => { raw += d; });
      res.on('end', () => { let j = null; try { j = raw ? JSON.parse(raw) : null; } catch { /* */ } resolve({ status: res.statusCode, body: j, raw, headers: res.headers }); });
    });
    req.on('error', reject); if (payload) req.write(payload); req.end();
  });
}

const tokenFor = (user) => jwt.sign({ userId: user._id.toString(), email: user.email, tokenVersion: 0 }, process.env.ACCESS_TOKEN_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
let n = 770000;
async function addUser(tag) {
  const i = n++;
  const user = await User.create({ userId: i, email: `${tag}-${i}@test.local`, password: 'x', name: tag, status: 'active', tokenVersion: 0 });
  return { user, token: tokenFor(user) };
}
async function seedOrg(tag) {
  const owner = await addUser(`${tag}-owner`);
  const org = await Organization.create({ name: `Org ${tag}`, ownerId: owner.user._id, slug: `org-${tag}-${n++}` });
  const wsA = await Workspace.create({ workspaceNumber: n++, userId: owner.user._id, organizationId: org._id, name: 'Client A' });
  const wsB = await Workspace.create({ workspaceNumber: n++, userId: owner.user._id, organizationId: org._id, name: 'Client B' });
  const alpha = await Site.create({ organizationId: org._id, workspaceId: wsA._id, url: 'https://alpha.test/', gscPropertyId: `sc-domain:alpha-${n++}.test`, gscPropertyType: 'DOMAIN' });
  const delta = await Site.create({ organizationId: org._id, workspaceId: wsA._id, url: 'https://delta.test/', gscPropertyId: `https://delta-${n++}.test/` });
  return { org, owner, wsA, wsB, alpha, delta };
}
async function addMember(t, tag, role, scope, ws) {
  const m = await addUser(tag);
  await OrgMember.create({ organizationId: t.org._id, ownerId: t.org.ownerId, userId: m.user._id, email: m.user.email, role, status: 'active', accessScope: scope });
  if (ws) await WorkspaceMember.create({ workspaceId: ws._id, organizationId: t.org._id, userId: m.user._id, email: m.user.email, role });
  return m;
}
const W = (ws) => `/api/workspace/${ws.workspaceNumber}/sites`;
async function connectBing(t, key = GOOD_KEY) {
  const r = await api('PUT', `${W(t.wsA)}/bing/connection`, { token: t.owner.token, body: { apiKey: key } });
  assert.equal(r.status, 200, r.raw);
  return r;
}
async function linkAlpha(t) {
  const r = await api('PUT', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: t.owner.token, body: { bingSiteUrl: 'https://www.alpha.test/' } });
  assert.equal(r.status, 200, r.raw);
  return r;
}

let ownMongod = null;
before(async () => {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] } });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  await connect();
  await Promise.all([Site.init(), BingConnection.init(), BingSiteLink.init()]);
  await new Promise((r) => fakeBing.listen(0, '127.0.0.1', r));
  process.env.BING_WMT_API_BASE = `http://127.0.0.1:${fakeBing.address().port}/webmaster/api.svc/json/`;
  const app = express();
  app.use(express.json());
  app.use('/api/workspace', require('../src/routes/sitesRoutes'));
  app.use('/api/workspace', require('../src/routes/bingRoutes'));
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
}, { timeout: 120000 });

beforeEach(async () => {
  await clear();
  await syncPermissions();
  await FeatureFlag.create({ key: 'sites', displayName: 'Sites', enabled: true, implemented: true });
  await TierConfig.create({ tier: 'free', displayName: 'Free', maxSites: 10, sitesSyncFrequency: 'daily' });
  tierService.clearTierCache();
  permissions.clearPermissionCache();
  bingService._cache.clear();
  require('../src/controllers/bingController')._keyTries.clear();
  bing.calls.length = 0;
  bing.failNext = null;
});

after(async () => {
  if (server) server.close();
  fakeBing.close();
  await disconnect();
  if (ownMongod) await ownMongod.stop();
});

// ─── connection ────────────────────────────────────────────────────────────

test('connect: format check, invalid key refused without saving, good key stored encrypted', async () => {
  const t = await seedOrg('conn');
  const st0 = await api('GET', `${W(t.wsA)}/bing/status`, { token: t.owner.token });
  assert.equal(st0.status, 200, st0.raw);
  assert.equal(st0.body.connected, false);
  assert.equal(st0.body.canManageConnection, true);

  for (const apiKey of [undefined, '', 'short', { $gt: '' }, ['x'], 'has space in it 1234567890', 'https://evil.test/?k=1234567890']) {
    const r = await api('PUT', `${W(t.wsA)}/bing/connection`, { token: t.owner.token, body: { apiKey } });
    assert.equal(r.status, 400, `${JSON.stringify(apiKey)}: ${r.raw}`);
    assert.equal(r.body.code, 'BING_BAD_KEY_FORMAT');
  }
  assert.equal(bing.calls.length, 0, 'bad formats never reach Bing');

  const bad = await api('PUT', `${W(t.wsA)}/bing/connection`, { token: t.owner.token, body: { apiKey: BAD_KEY } });
  assert.equal(bad.status, 409, bad.raw);
  assert.equal(bad.body.code, 'BING_INVALID_KEY');
  assert.equal(await BingConnection.countDocuments(), 0);

  const ok = await connectBing(t);
  assert.deepEqual(ok.body, { connected: true, sitesCount: 3 });
  const row = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.ok(row.apiKey && !row.apiKey.includes(GOOD_KEY), 'stored encrypted');
  assert.equal(row.keyHint, GOOD_KEY.slice(-4));

  const st = await api('GET', `${W(t.wsA)}/bing/status`, { token: t.owner.token });
  assert.equal(st.body.connected, true);
  assert.equal(st.body.sitesCount, 3);
  assert.equal(st.body.needsReconnect, false);
  assert.equal(st.body.keyHint, GOOD_KEY.slice(-4));
  assert.ok(st.body.connectedAt);
  assert.ok(!st.raw.includes(GOOD_KEY));

  // A bad key later does not touch the saved one.
  const bad2 = await api('PUT', `${W(t.wsA)}/bing/connection`, { token: t.owner.token, body: { apiKey: BAD_KEY } });
  assert.equal(bad2.status, 409);
  const still = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(still.apiKey, row.apiKey);
});

test('connect: at most 10 key checks per org per 10 minutes (no key-testing oracle)', async () => {
  const t = await seedOrg('tries');
  for (let i = 0; i < 10; i++) {
    const r = await api('PUT', `${W(t.wsA)}/bing/connection`, { token: t.owner.token, body: { apiKey: BAD_KEY } });
    assert.equal(r.status, 409, r.raw);
  }
  const calls = bing.calls.length;
  const r = await api('PUT', `${W(t.wsA)}/bing/connection`, { token: t.owner.token, body: { apiKey: GOOD_KEY } });
  assert.equal(r.status, 429, r.raw);
  assert.equal(r.body.code, 'BING_TOO_MANY_TRIES');
  assert.ok(r.body.retryAfter > 0 && r.body.retryAfter <= 600);
  assert.equal(r.headers['retry-after'], String(r.body.retryAfter));
  assert.equal(bing.calls.length, calls, 'Bing not called');
  assert.equal(await BingConnection.countDocuments(), 0);
  // Another org is not affected.
  const u = await seedOrg('tries2');
  await connectBing(u);
});

test('who: only org-wide managers connect, list and link; viewers read; keyHint only for managers', async () => {
  const t = await seedOrg('who');
  await connectBing(t);
  const assigned = await addMember(t, 'assigned', 'admin', 'assigned', t.wsA);
  const viewer = await addMember(t, 'viewer', 'viewer', 'all');
  const all = await addMember(t, 'alladmin', 'admin', 'all');

  for (const [method, path, body] of [
    ['PUT', `${W(t.wsA)}/bing/connection`, { apiKey: OTHER_KEY }],
    ['DELETE', `${W(t.wsA)}/bing/connection`],
    ['GET', `${W(t.wsA)}/bing/sites`],
    ['PUT', `${W(t.wsA)}/${t.alpha._id}/bing`, { bingSiteUrl: 'https://www.alpha.test/' }],
    ['DELETE', `${W(t.wsA)}/${t.alpha._id}/bing`],
  ]) {
    const r = await api(method, path, { token: assigned.token, body });
    assert.equal(r.status, 403, `${method} ${path}: ${r.raw}`);
    assert.equal(r.body.code, 'GSC_FORBIDDEN_ORG');
    const v = await api(method, path, { token: viewer.token, body });
    assert.equal(v.status, 403, `viewer ${method} ${path}: ${v.raw}`);
  }
  const conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.ok(conn.apiKey, 'still connected');

  const sa = await api('GET', `${W(t.wsA)}/bing/status`, { token: assigned.token });
  assert.equal(sa.status, 200);
  assert.equal(sa.body.connected, true);
  assert.equal(sa.body.canManageConnection, false);
  assert.equal(sa.body.keyHint, null);

  const sites = await api('GET', `${W(t.wsA)}/bing/sites`, { token: all.token });
  assert.equal(sites.status, 200, sites.raw);

  await linkAlpha(t);
  const vo = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/overview`, { token: viewer.token });
  assert.equal(vo.status, 200, vo.raw);
});

test('sites list: host-based suggestions, verification codes never returned', async () => {
  const t = await seedOrg('list');
  await connectBing(t);
  const r = await api('GET', `${W(t.wsA)}/bing/sites`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.body.sites.length, 3);
  const alpha = r.body.sites.find((s) => s.siteUrl === 'https://www.alpha.test/');
  assert.deepEqual(alpha.suggestedSiteIds, [String(t.alpha._id)], 'www. and scheme ignored');
  assert.equal(alpha.isVerified, true);
  assert.deepEqual(r.body.sites.find((s) => s.siteUrl === 'http://beta.test/').suggestedSiteIds, []);
  assert.ok(!r.raw.includes('SECRET-AUTH') && !r.raw.includes('SECRET-DNS'));
  assert.ok(!r.raw.includes(GOOD_KEY));

  // Cached: a second call does not reach Bing; fresh=1 does.
  const before = bing.calls.length;
  await api('GET', `${W(t.wsA)}/bing/sites`, { token: t.owner.token });
  assert.equal(bing.calls.length, before);
  await api('GET', `${W(t.wsA)}/bing/sites?fresh=1`, { token: t.owner.token });
  assert.equal(bing.calls.length, before + 1);
});

test('link: suggestion, only verified sites of this account, unlink', async () => {
  const t = await seedOrg('link');
  const nc = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: t.owner.token });
  assert.equal(nc.status, 200);
  assert.equal(nc.body.connected, false);
  assert.equal(nc.body.linked, false);

  await connectBing(t);
  const g = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: t.owner.token });
  assert.equal(g.body.linked, false);
  assert.deepEqual(g.body.suggestion, { bingSiteUrl: 'https://www.alpha.test/', isVerified: true });
  const gd = await api('GET', `${W(t.wsA)}/${t.delta._id}/bing`, { token: t.owner.token });
  assert.equal(gd.body.suggestion, null);

  for (const bingSiteUrl of [undefined, '', { $ne: null }, 'javascript:alert(1)', `https://x.test/${'a'.repeat(2100)}`]) {
    const r = await api('PUT', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: t.owner.token, body: { bingSiteUrl } });
    assert.equal(r.status, 400, r.raw);
    assert.equal(r.body.code, 'BING_BAD_SITE');
  }
  const notMine = await api('PUT', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: t.owner.token, body: { bingSiteUrl: 'https://other.test/' } });
  assert.equal(notMine.status, 400);
  assert.equal(notMine.body.code, 'BING_SITE_NOT_FOUND');
  const unverified = await api('PUT', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: t.owner.token, body: { bingSiteUrl: 'http://beta.test' } });
  assert.equal(unverified.status, 409);
  assert.equal(unverified.body.code, 'BING_SITE_NOT_VERIFIED');
  assert.equal(await BingSiteLink.countDocuments(), 0);

  // Case and trailing slash do not matter; the stored form is Bing's.
  const ok = await api('PUT', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: t.owner.token, body: { bingSiteUrl: 'HTTPS://WWW.ALPHA.TEST' } });
  assert.equal(ok.status, 200, ok.raw);
  assert.equal(ok.body.bingSiteUrl, 'https://www.alpha.test/');
  const link = await BingSiteLink.findOne({ siteId: t.alpha._id }).lean();
  assert.equal(String(link.organizationId), String(t.org._id));
  assert.equal(String(link.workspaceId), String(t.wsA._id));

  const g2 = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: t.owner.token });
  assert.equal(g2.body.linked, true);
  assert.equal(g2.body.isVerified, true);
  assert.equal(g2.body.bingSiteUrl, 'https://www.alpha.test/');

  // A site of another workspace is not reachable here.
  const other = await api('GET', `${W(t.wsB)}/${t.alpha._id}/bing`, { token: t.owner.token });
  assert.equal(other.status, 404);

  const un = await api('DELETE', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: t.owner.token });
  assert.equal(un.status, 200);
  assert.equal(await BingSiteLink.countDocuments(), 0);
});

// ─── data ──────────────────────────────────────────────────────────────────

test('data: not connected 400, not linked 409, bad dateRange 400', async () => {
  const t = await seedOrg('gates');
  const nc = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/overview`, { token: t.owner.token });
  assert.equal(nc.status, 400);
  assert.equal(nc.body.code, 'BING_NOT_CONNECTED');
  await connectBing(t);
  const nl = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/queries`, { token: t.owner.token });
  assert.equal(nl.status, 409);
  assert.equal(nl.body.code, 'BING_NOT_LINKED');
  for (const q of ['dateRange=90d', 'dateRange[$gt]=', 'dateRange=7d&dateRange=28d']) {
    const r = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/overview?${q}`, { token: t.owner.token });
    assert.equal(r.status, 400, `${q}: ${r.raw}`);
    assert.equal(r.body.code, 'INVALID_DATE_RANGE');
  }
  const bad = await api('GET', `${W(t.wsA)}/not-an-id/bing/overview`, { token: t.owner.token });
  assert.equal(bad.status, 400);
});

test('overview, queries, pages, crawl, quota: shapes from the fake Bing API', async () => {
  const t = await seedOrg('data');
  await connectBing(t);
  await linkAlpha(t);

  const o = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/overview?dateRange=7d`, { token: t.owner.token });
  assert.equal(o.status, 200, o.raw);
  // Last 7 data days are i = 54..60 -> clicks 399, impressions 3990.
  assert.equal(o.body.range.endDate, isoDaysAgo(2));
  assert.equal(o.body.timeSeries.dates.length, 7);
  assert.equal(o.body.totals.clicks, 399);
  assert.equal(o.body.totals.impressions, 3990);
  assert.equal(o.body.totals.ctr, 10);
  assert.equal(o.body.totals.position, null);
  // Previous 7 days: i = 47..53 -> 350 clicks.
  assert.equal(o.body.previousTotals.clicks, 350);
  assert.equal(o.body.ai.available, false);
  assert.match(o.body.ai.note, /Copilot/);
  assert.ok(!/[–—]/.test(o.body.ai.note), 'no en/em dashes in copy');
  const lastCall = bing.calls[bing.calls.length - 1];
  assert.equal(lastCall.method, 'GetRankAndTrafficStats');
  assert.equal(lastCall.siteUrl, 'https://www.alpha.test/');

  // 3m asks for more than Bing has (60 days): shorter window, a note, no comparison.
  const o3 = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/overview?dateRange=3m`, { token: t.owner.token });
  assert.equal(o3.status, 200);
  assert.equal(o3.body.timeSeries.dates.length, 60);
  assert.match(o3.body.note, /only has data from/);
  assert.equal(o3.body.previousTotals, null);
  assert.equal(o3.body.previousRange, null);

  const q = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/queries?dateRange=28d`, { token: t.owner.token });
  assert.equal(q.status, 200, q.raw);
  // 28 days ending at the latest week -> 4 weeks.
  assert.deepEqual(q.body.rows[0], { query: 'alpha shoes', clicks: 40, impressions: 400, ctr: 10, position: 3.5 });
  assert.deepEqual(q.body.rows[1], { query: 'alpha boots', clicks: 4, impressions: 1200, ctr: 0.33, position: null });
  assert.equal(q.body.truncated, false);
  assert.match(q.body.note, /by week/);

  const p = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/pages?dateRange=7d`, { token: t.owner.token });
  assert.equal(p.status, 200);
  assert.equal(p.body.rows[0].page, 'https://www.alpha.test/shoes');
  assert.equal(p.body.rows[0].clicks, 10);
  assert.equal(p.body.rows[0].position, 2);

  const c = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/crawl`, { token: t.owner.token });
  assert.equal(c.status, 200, c.raw);
  assert.deepEqual(c.body.timeSeries.crawledPages, [40, 50]);
  assert.deepEqual(c.body.timeSeries.inIndex, [120, 125]);
  assert.equal(c.body.latest.inIndex, 125);
  assert.deepEqual(c.body.issues[0], { url: 'https://www.alpha.test/gone', httpCode: 404, inLinks: 5, issues: ['Client error (4xx)'] });
  assert.deepEqual(c.body.issues[1].issues, ['Redirect (301)', 'Blocked by robots.txt']);

  const qq = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/quota`, { token: t.owner.token });
  assert.equal(qq.status, 200);
  assert.deepEqual(qq.body, { dailyQuota: 95, monthlyQuota: 2700 });

  // Every Bing call carried the key in the query string only, never in a response.
  for (const r of [o, o3, q, p, c, qq]) assert.ok(!r.raw.includes(GOOD_KEY));
});

test('errors: invalid key flags needsReconnect and stops calls; throttle 429 + retryAfter; not verified 409', async () => {
  const t = await seedOrg('errs');
  await connectBing(t);
  await linkAlpha(t);

  bing.failNext = { status: 400, body: { ErrorCode: 4, Message: 'ThrottleUser' } };
  const th = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/overview`, { token: t.owner.token });
  assert.equal(th.status, 429, th.raw);
  assert.equal(th.body.code, 'BING_QUOTA');
  assert.equal(th.body.retryAfter, 60);
  assert.equal(th.headers['retry-after'], '60');

  bing.failNext = { status: 500, body: { oops: true } };
  const up = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/pages`, { token: t.owner.token });
  assert.equal(up.status, 502);
  assert.equal(up.body.code, 'BING_UPSTREAM');

  // The site was removed from (or unverified in) the Bing account.
  bing.sites[GOOD_KEY][0].IsVerified = false;
  try {
    const nv = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/quota`, { token: t.owner.token });
    assert.equal(nv.status, 409, nv.raw);
    assert.equal(nv.body.code, 'BING_SITE_NOT_VERIFIED');
  } finally {
    bing.sites[GOOD_KEY][0].IsVerified = true;
  }

  // The user regenerated the key in Bing: the stored one is now refused.
  bing.failNext = { status: 400, body: { ErrorCode: 3, Message: 'InvalidApiKey' } };
  const ik = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/queries`, { token: t.owner.token });
  assert.equal(ik.status, 409, ik.raw);
  assert.equal(ik.body.code, 'BING_INVALID_KEY');
  const conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(conn.needsReconnect, true);
  assert.equal(conn.needsReconnectReason, 'invalid_key');
  const calls = bing.calls.length;
  const again = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/crawl`, { token: t.owner.token });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'BING_INVALID_KEY');
  assert.equal(bing.calls.length, calls, 'no call with a key known to be refused');
  const st = await api('GET', `${W(t.wsA)}/bing/status`, { token: t.owner.token });
  assert.equal(st.body.needsReconnect, true);
  assert.equal(st.body.reconnectReason, 'invalid_key');

  // Saving a working key clears it.
  await connectBing(t);
  const st2 = await api('GET', `${W(t.wsA)}/bing/status`, { token: t.owner.token });
  assert.equal(st2.body.needsReconnect, false);
  const ok = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/crawl`, { token: t.owner.token });
  assert.equal(ok.status, 200, ok.raw);

  // A broken server encryption key is an ops problem: 502, the org's key is not flagged,
  // and saving a key is refused with 503 before Bing is called.
  const savedKey = process.env.GSC_TOKEN_ENCRYPTION_KEY;
  process.env.GSC_TOKEN_ENCRYPTION_KEY = 'not-hex';
  bingService._cache.clear();
  try {
    const ops = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/overview`, { token: t.owner.token });
    assert.equal(ops.status, 502, ops.raw);
    assert.equal(ops.body.code, 'BING_UPSTREAM');
    const put = await api('PUT', `${W(t.wsA)}/bing/connection`, { token: t.owner.token, body: { apiKey: GOOD_KEY } });
    assert.equal(put.status, 503);
    assert.equal(put.body.code, 'BING_NOT_CONFIGURED');
  } finally {
    process.env.GSC_TOKEN_ENCRYPTION_KEY = savedKey;
  }
  const after = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(after.needsReconnect, false);
});

test('disconnect keeps links; data answers BING_NOT_CONNECTED; a moved workspace link does not count', async () => {
  const t = await seedOrg('disc');
  await connectBing(t);
  await linkAlpha(t);
  const d = await api('DELETE', `${W(t.wsA)}/bing/connection`, { token: t.owner.token });
  assert.equal(d.status, 200);
  assert.deepEqual(d.body, { connected: false });
  assert.equal(await BingConnection.countDocuments(), 0);
  assert.equal(await BingSiteLink.countDocuments(), 1);
  const o = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/overview`, { token: t.owner.token });
  assert.equal(o.body.code, 'BING_NOT_CONNECTED');

  await connectBing(t);
  // The link was made by another org (the workspace moved): not linked here.
  await BingSiteLink.updateOne({ siteId: t.alpha._id }, { $set: { organizationId: new (require('mongoose').Types.ObjectId)() } });
  const g = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: t.owner.token });
  assert.equal(g.body.linked, false);
  const o2 = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing/overview`, { token: t.owner.token });
  assert.equal(o2.status, 409);
  assert.equal(o2.body.code, 'BING_NOT_LINKED');
});

test('deleting the site removes its Bing link (sitesController.deleteSite)', async () => {
  const t = await seedOrg('del');
  await connectBing(t);
  await linkAlpha(t);
  assert.equal(await BingSiteLink.countDocuments({ siteId: t.alpha._id }), 1);
  const r = await api('DELETE', `${W(t.wsA)}/${t.alpha._id}`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  assert.equal(await BingSiteLink.countDocuments({ siteId: t.alpha._id }), 0);
});
