/**
 * Bing round 2 fixes (ints/SPEC.md group BE-BING; findings V-BING-BE-1..6,
 * V-E2E-4, V-FE-8, SEC-3, SEC-5, OAuth microsoftAccount follow-up).
 *
 * Units on bingService / bingOAuth plus routes on an in-memory MongoDB with a
 * fake Bing JSON API on a local HTTP server. No network.
 *
 *   node --test tests/bingR2.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.ACCESS_TOKEN_SECRET = 'bing-r2-access-secret';
process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';

const DAY = 86400000;
const NOW = Date.parse('2026-12-10T05:00:00Z'); // a Thursday
const isoAt = (now, n) => new Date(now - n * DAY).toISOString().slice(0, 10);
const iso = (n) => isoAt(NOW, n);
const msDate = (d) => `/Date(${Date.parse(`${d}T08:00:00Z`)}-0800)/`;
const DASHES = /[–—]/;

// ─── fake Bing ─────────────────────────────────────────────────────────────
const GOOD_KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const BEARER = 'r2-access-token';
const bing = { calls: [], failNext: null };
const realIsoDaysAgo = (n) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);

function trafficRows() {
  const rows = [];
  for (let i = 2; i < 40; i++) rows.push({ Date: msDate(realIsoDaysAgo(i)), Clicks: 1, Impressions: 10 });
  return rows;
}
function weekly(field) {
  // 60 Saturday-dated weeks, newest one on the last Saturday at least 6 days ago.
  const rows = [];
  const today = new Date(Date.now());
  const back = ((today.getUTCDay() + 1) % 7) + 7; // days back to an older Saturday
  for (let w = 0; w < 60; w++) {
    const d = realIsoDaysAgo(back + 7 * w);
    rows.push({ Query: field === 'q' ? 'alpha shoes' : 'https://www.alpha.test/shoes', Date: msDate(d), Clicks: 10, Impressions: 100, AvgImpressionPosition: 3 });
  }
  return rows;
}

const fakeBing = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const method = url.pathname.split('/').pop();
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    bing.calls.push({ method, key: url.searchParams.get('apikey'), auth: req.headers.authorization || null, siteUrl: url.searchParams.get('siteUrl'), body: raw ? JSON.parse(raw) : null });
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (bing.failNext) { const f = bing.failNext; bing.failNext = null; return send(f.status, f.body); }
    const key = url.searchParams.get('apikey');
    const bearer = req.headers.authorization === `Bearer ${BEARER}`;
    if (key !== GOOD_KEY && !bearer) return send(400, { ErrorCode: 3, Message: 'InvalidApiKey' });
    switch (method) {
      case 'GetUserSites': return send(200, { d: [{ Url: 'https://www.alpha.test/', IsVerified: true }] });
      case 'GetRankAndTrafficStats': return send(200, { d: trafficRows() });
      case 'GetQueryStats': return send(200, { d: weekly('q') });
      case 'GetPageStats': return send(200, { d: weekly('p') });
      case 'GetCrawlStats': return send(200, { d: [{ Date: msDate(realIsoDaysAgo(3)), CrawledPages: 5 }, { Date: msDate(realIsoDaysAgo(60)), CrawledPages: 1 }] });
      case 'GetCrawlIssues': return send(200, { d: [] });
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
const { encrypt } = require('../src/models/GscConnection');
const permissions = require('../src/middleware/permissions');
const tierService = require('../src/services/tierService');
const bingService = require('../src/services/bingService');
const bingOAuth = require('../src/services/bingOAuth');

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
      res.on('end', () => { let j = null; try { j = raw ? JSON.parse(raw) : null; } catch { /* */ } resolve({ status: res.statusCode, body: j, raw }); });
    });
    req.on('error', reject); if (payload) req.write(payload); req.end();
  });
}
const tokenFor = (user) => jwt.sign({ userId: user._id.toString(), email: user.email, tokenVersion: 0 }, process.env.ACCESS_TOKEN_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
let n = 880000;
async function addUser(tag) {
  const i = n++;
  const user = await User.create({ userId: i, email: `${tag}-${i}@test.local`, password: 'x', name: tag, status: 'active', tokenVersion: 0 });
  return { user, token: tokenFor(user) };
}
async function seedOrg(tag) {
  const owner = await addUser(`${tag}-owner`);
  const org = await Organization.create({ name: `Org ${tag}`, ownerId: owner.user._id, slug: `org-${tag}-${n++}` });
  const wsA = await Workspace.create({ workspaceNumber: n++, userId: owner.user._id, organizationId: org._id, name: 'Client A' });
  const alpha = await Site.create({ organizationId: org._id, workspaceId: wsA._id, url: 'https://alpha.test/', gscPropertyId: `sc-domain:alpha-${n++}.test`, gscPropertyType: 'DOMAIN' });
  return { org, owner, wsA, alpha };
}
async function addMember(t, tag, role, scope, ws) {
  const m = await addUser(tag);
  await OrgMember.create({ organizationId: t.org._id, ownerId: t.org.ownerId, userId: m.user._id, email: m.user.email, role, status: 'active', accessScope: scope });
  if (ws) await WorkspaceMember.create({ workspaceId: ws._id, organizationId: t.org._id, userId: m.user._id, email: m.user.email, role });
  return m;
}
const W = (ws) => `/api/workspace/${ws.workspaceNumber}/sites`;
async function connectKey(t) {
  const r = await api('PUT', `${W(t.wsA)}/bing/connection`, { token: t.owner.token, body: { apiKey: GOOD_KEY } });
  assert.equal(r.status, 200, r.raw);
}
async function linkAlpha(t) {
  const r = await api('PUT', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: t.owner.token, body: { bingSiteUrl: 'https://www.alpha.test/' } });
  assert.equal(r.status, 200, r.raw);
}
const callsOf = (method) => bing.calls.filter((c) => c.method === method).length;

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
  process.env.BING_WMT_API_BASE = `http://127.0.0.1:${fakeBing.address().port}/webmaster/api.svc/json`;
  process.env.BING_WMT_OAUTH_API_BASE = `http://127.0.0.1:${fakeBing.address().port}/oauth/api.svc/json`;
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

// ─── V-BING-BE-1 / V-E2E-4 / V-FE-8: per-site Bing link ────────────────────

test('ai.reportUrl opens this site in Bing Webmaster Tools; the note says to choose AI Performance', () => {
  assert.equal(
    bingService.aiReportUrl('https://www.alpha.test/'),
    'https://www.bing.com/webmasters/home/dashboard?siteUrl=https%3A%2F%2Fwww.alpha.test%2F'
  );
  assert.equal(bingService.aiReportUrl(null), 'https://www.bing.com/webmasters/');
  assert.equal(bingService.aiReportUrl('javascript:alert(1)'), 'https://www.bing.com/webmasters/');
  const o = bingService.buildOverview([], '7d', NOW, 'https://www.alpha.test/');
  assert.equal(o.ai.available, false);
  assert.match(o.ai.reportUrl, /^https:\/\/www\.bing\.com\/webmasters\/home\/dashboard\?siteUrl=https%3A%2F%2Fwww\.alpha\.test%2F$/);
  assert.match(o.ai.note, /AI Performance/);
  assert.match(o.ai.note, /choose AI Performance there/);
  assert.ok(!DASHES.test(o.ai.note));
});

// ─── V-BING-BE-2: whole weeks ──────────────────────────────────────────────

test('weekly tables: whole weeks only, week-aligned range in the response and the note, 12m at most 52 weeks', () => {
  // Saturday-dated weeks; NOW is Thu 2026-12-10, newest week starts Sat 2026-11-28 (ends Fri 12-04).
  const sat0 = '2026-11-28';
  const rows = [];
  for (let w = 0; w < 60; w++) {
    const d = new Date(Date.parse(`${sat0}T00:00:00Z`) - w * 7 * DAY).toISOString().slice(0, 10);
    rows.push({ Query: 'q', Date: msDate(d), Clicks: 10, Impressions: 100 });
  }
  const r7 = bingService.buildTopRows(rows, '7d', 'query', NOW);
  assert.deepEqual(r7.range, { startDate: '2026-11-28', endDate: '2026-12-04' }, '7d is one whole week, not one day');
  assert.equal(r7.weeks, 1);
  assert.equal(r7.rows[0].clicks, 10);
  assert.match(r7.note, /Showing 1 week from Nov 28 to Dec 4, 2026\./);

  const r28 = bingService.buildTopRows(rows, '28d', 'query', NOW);
  assert.deepEqual(r28.range, { startDate: '2026-11-07', endDate: '2026-12-04' });
  assert.equal(r28.weeks, 4);
  assert.equal(r28.rows[0].clicks, 40);
  assert.match(r28.note, /Showing 4 weeks from Nov 7 to Dec 4, 2026\./);

  const r12 = bingService.buildTopRows(rows, '12m', 'query', NOW);
  assert.equal(r12.weeks, 52);
  assert.equal(r12.rows[0].clicks, 520, '52 weekly rows, not 53');
  assert.equal(r12.range.endDate, '2026-12-04');
  assert.equal(r12.range.startDate, '2025-12-06');
  assert.match(r12.note, /from Dec 6, 2025 to Dec 4, 2026/);

  assert.equal(bingService.buildTopRows(rows, '3m', 'query', NOW).weeks, 12);
  assert.equal(bingService.buildTopRows(rows, '6m', 'query', NOW).weeks, 25);

  // Fewer weeks than the period: a shorter span, said so.
  const short = bingService.buildTopRows(rows.slice(0, 2), '28d', 'query', NOW);
  assert.deepEqual(short.range, { startDate: '2026-11-21', endDate: '2026-12-04' });
  assert.equal(short.weeks, 2);
  assert.match(short.note, /only has data from 2026-11-21/);

  // The newest week still running: the end is yesterday, never a future day.
  const running = bingService.buildTopRows([{ Query: 'q', Date: msDate('2026-12-05'), Clicks: 1, Impressions: 1 }], '7d', 'query', NOW);
  assert.deepEqual(running.range, { startDate: '2026-12-05', endDate: '2026-12-09' });

  // Newest week far too old: nothing, with the calendar period and a reason.
  const stale = bingService.buildTopRows([{ Query: 'q', Date: msDate('2026-09-05'), Clicks: 1, Impressions: 1 }], '7d', 'query', NOW);
  assert.deepEqual(stale.rows, []);
  assert.equal(stale.weeks, 0);
  assert.deepEqual(stale.range, { startDate: iso(7), endDate: iso(1) });
  assert.match(stale.note, /too old/);

  for (const r of [r7, r28, r12, short, running, stale]) assert.ok(!DASHES.test(r.note));
});

// ─── V-BING-BE-3: stale daily data ─────────────────────────────────────────

test('overview: data older than the window gives no previous comparison and says how old it is', () => {
  // Daily rows ending 10 days ago (the finding's case).
  const raw = [];
  for (let i = 10; i < 60; i++) raw.push({ Date: msDate(iso(i)), Clicks: 1, Impressions: 10 });
  const daily = bingService.normalizeDaily(raw);
  const o = bingService.buildOverview(daily, '7d', NOW);
  assert.deepEqual(o.range, { startDate: iso(7), endDate: iso(1) });
  assert.equal(o.totals.clicks, 0);
  assert.equal(o.previousTotals, null, 'no fake -100% drop');
  assert.equal(o.previousRange, null);
  assert.match(o.note, new RegExp(`latest data is from ${iso(10)}`));

  // Window partly covered (28d, data stops 10 days ago): still no comparison, with a note.
  const o28 = bingService.buildOverview(daily, '28d', NOW);
  assert.ok(o28.totals.clicks > 0);
  assert.equal(o28.previousTotals, null);
  assert.match(o28.note, /days after it show no data yet/);
  assert.ok(!DASHES.test(o.note) && !DASHES.test(o28.note));

  // Fresh data keeps the comparison and no note.
  const fresh = bingService.normalizeDaily(Array.from({ length: 30 }, (_, k) => ({ Date: msDate(iso(k + 2)), Clicks: 1, Impressions: 10 })));
  const of = bingService.buildOverview(fresh, '7d', NOW);
  assert.equal(of.note, null);
  assert.ok(of.previousTotals);
});

// ─── V-BING-BE-4: URL submission errors ────────────────────────────────────

test('classifyBingError: InvalidUrl / NotFound / InvalidParameter on a submission are about the URLs', () => {
  const c = (bingErrorCode, method) => bingService.classifyBingError({ bingErrorCode, httpStatus: 400, siteScoped: true, method });
  assert.deepEqual(c(7, 'SubmitUrlBatch'), { code: 'BING_BAD_URLS', reason: 'invalid_url' });
  assert.deepEqual(c(11, 'SubmitUrlBatch'), { code: 'BING_BAD_URLS', reason: 'not_found' });
  assert.deepEqual(c(8, 'SubmitUrl'), { code: 'BING_BAD_URLS', reason: 'invalid_parameter' });
  assert.equal(c(14, 'SubmitUrlBatch').code, 'BING_SITE_NOT_VERIFIED');
  assert.equal(c(13, 'SubmitUrlBatch').code, 'BING_SITE_NOT_VERIFIED');
  assert.equal(c(7, 'GetQueryStats').code, 'BING_SITE_NOT_VERIFIED', 'reports keep the site meaning');
  assert.equal(bingService.BING_ERROR_STATUS.BING_BAD_URLS, 400);
  assert.ok(!DASHES.test(bingService.bingErrorMessage('BING_BAD_URLS')));
});

test('callApi: SubmitUrlBatch answered ErrorCode 7 / 11 throws BING_BAD_URLS with a plain message', async () => {
  for (const [code, reason, re] of [[7, 'invalid_url', /valid web addresses/], [11, 'not_found', /could not find/]]) {
    bing.failNext = { status: 400, body: { ErrorCode: code, Message: 'x' } };
    await assert.rejects(
      bingService.callApi(GOOD_KEY, 'SubmitUrlBatch', { body: { siteUrl: 'https://www.alpha.test/', urlList: ['https://www.alpha.test/a'] } }),
      (err) => {
        assert.equal(err.code, 'BING_BAD_URLS');
        assert.equal(err.reason, reason);
        assert.equal(err.bingErrorCode, code);
        assert.match(err.message, re);
        assert.ok(!/verified/i.test(err.message));
        return true;
      }
    );
  }
});

// ─── V-BING-BE-6: the auth layer carries an API key or a bearer token ──────

test('callApi: an API key goes in the query string, an OAuth token in Authorization: Bearer', async () => {
  await bingService.callApi(GOOD_KEY, 'GetUserSites');
  await bingService.callApi({ apiKey: GOOD_KEY }, 'GetUserSites');
  await bingService.callApi({ accessToken: BEARER }, 'GetUserSites');
  const [a, b, c] = bing.calls;
  assert.equal(a.key, GOOD_KEY);
  assert.equal(a.auth, null);
  assert.equal(b.key, GOOD_KEY);
  assert.equal(c.key, null, 'no apikey with a bearer token');
  assert.equal(c.auth, `Bearer ${BEARER}`);
});

// ─── SEC-5: URL overrides in production ────────────────────────────────────

test('SEC-5: in production only https Bing URL overrides are used; others are ignored with a log line', (t) => {
  const saved = { NODE_ENV: process.env.NODE_ENV, A: process.env.BING_WMT_API_BASE, T: process.env.BING_OAUTH_TOKEN_URL };
  const errors = [];
  t.mock.method(console, 'error', (...args) => { errors.push(args.join(' ')); });
  try {
    process.env.NODE_ENV = 'production';
    process.env.BING_WMT_API_BASE = 'http://127.0.0.1:9/json';
    assert.equal(bingService.apiBase(), 'https://ssl.bing.com/webmaster/api.svc/json');
    process.env.BING_OAUTH_TOKEN_URL = 'http://evil.test/token';
    assert.equal(bingOAuth.tokenUrl(), 'https://www.bing.com/webmasters/oauth/token');
    process.env.BING_OAUTH_TOKEN_URL = 'https://user:pw@evil.test/token';
    assert.equal(bingOAuth.tokenUrl(), 'https://www.bing.com/webmasters/oauth/token');
    process.env.BING_OAUTH_TOKEN_URL = 'not a url';
    assert.equal(bingOAuth.tokenUrl(), 'https://www.bing.com/webmasters/oauth/token');
    process.env.BING_WMT_API_BASE = 'https://bing-proxy.example/json/';
    assert.equal(bingService.apiBase(), 'https://bing-proxy.example/json');
    assert.ok(errors.length >= 3, 'ignored overrides are logged');
    assert.ok(errors.every((e) => !e.includes('evil.test') && !e.includes('127.0.0.1')), 'the value itself is not logged');
    // Logged once per value, not on every call.
    const before = errors.length;
    process.env.BING_OAUTH_TOKEN_URL = 'http://evil.test/token';
    bingOAuth.tokenUrl();
    assert.equal(errors.length, before);

    // Outside production the rig may use http.
    process.env.NODE_ENV = 'test';
    process.env.BING_WMT_API_BASE = 'http://127.0.0.1:9/json';
    assert.equal(bingService.apiBase(), 'http://127.0.0.1:9/json');
  } finally {
    process.env.NODE_ENV = saved.NODE_ENV;
    process.env.BING_WMT_API_BASE = saved.A;
    if (saved.T === undefined) delete process.env.BING_OAUTH_TOKEN_URL;
    else process.env.BING_OAUTH_TOKEN_URL = saved.T;
  }
});

// ─── SEC-3: read-only callers never make the site-link GET call Bing ───────

test('SEC-3: GET /:siteId/bing asks Bing only for org-wide managers; read-only callers get no suggestion', async () => {
  const t = await seedOrg('sec3');
  await connectKey(t);
  const viewer = await addMember(t, 'viewer', 'viewer', 'all');
  const assigned = await addMember(t, 'assigned', 'admin', 'assigned', t.wsA);
  bingService._cache.clear();
  bing.calls.length = 0;

  for (const who of [viewer, assigned]) {
    const r = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: who.token });
    assert.equal(r.status, 200, r.raw);
    assert.equal(r.body.connected, true);
    assert.equal(r.body.linked, false);
    assert.equal(r.body.suggestion, null);
    assert.equal(r.body.isVerified, null);
  }
  assert.equal(callsOf('GetUserSites'), 0, 'no Bing call for read-only callers');

  const own = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: t.owner.token });
  assert.deepEqual(own.body.suggestion, { bingSiteUrl: 'https://www.alpha.test/', isVerified: true });
  assert.equal(callsOf('GetUserSites'), 1);

  await linkAlpha(t);
  bingService._cache.clear();
  bing.calls.length = 0;
  const lv = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: viewer.token });
  assert.equal(lv.body.linked, true);
  assert.equal(lv.body.bingSiteUrl, 'https://www.alpha.test/');
  assert.equal(lv.body.isVerified, null);
  assert.equal(callsOf('GetUserSites'), 0);
  const lo = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: t.owner.token });
  assert.equal(lo.body.isVerified, true);
});

// ─── OAuth follow-up: microsoftAccount only for managers ───────────────────

test('status: microsoftAccount goes only to org-wide managers', async () => {
  const t = await seedOrg('msa');
  await BingConnection.create({
    organizationId: t.org._id,
    authType: 'oauth',
    refreshToken: encrypt('refresh-token'),
    accessToken: encrypt(BEARER),
    tokenExpiresAt: new Date(Date.now() + 3600 * 1000),
    microsoftAccount: 'owner@outlook.test',
    connectedAt: new Date(),
  });
  const assigned = await addMember(t, 'assigned', 'admin', 'assigned', t.wsA);
  const viewer = await addMember(t, 'viewer', 'viewer', 'all');
  const own = await api('GET', `${W(t.wsA)}/bing/status`, { token: t.owner.token });
  assert.equal(own.status, 200, own.raw);
  assert.equal(own.body.authType, 'oauth');
  assert.equal(own.body.microsoftAccount, 'owner@outlook.test');
  for (const who of [assigned, viewer]) {
    const r = await api('GET', `${W(t.wsA)}/bing/status`, { token: who.token });
    assert.equal(r.status, 200, r.raw);
    assert.equal(r.body.connected, true);
    assert.equal(r.body.microsoftAccount, null);
    assert.ok(!r.raw.includes('owner@outlook.test'));
  }
});

// ─── V-BING-BE-5 + V-BING-BE-1 over HTTP: one Bing call per method ─────────

test('switching ranges cuts the cached raw answers: one Bing call per method; overview carries the per-site link', async () => {
  const t = await seedOrg('cache');
  await connectKey(t);
  await linkAlpha(t);
  bingService._cache.clear();
  bing.calls.length = 0;
  const base = `${W(t.wsA)}/${t.alpha._id}/bing`;
  for (const range of ['7d', '28d', '3m', '6m', '12m']) {
    for (const part of ['overview', 'queries', 'pages', 'crawl']) {
      const r = await api('GET', `${base}/${part}?dateRange=${range}`, { token: t.owner.token });
      assert.equal(r.status, 200, `${part} ${range}: ${r.raw}`);
      if (part === 'overview') {
        assert.equal(r.body.ai.reportUrl, 'https://www.bing.com/webmasters/home/dashboard?siteUrl=https%3A%2F%2Fwww.alpha.test%2F');
      }
      if (part === 'queries') {
        assert.equal(r.body.weeks, { '7d': 1, '28d': 4, '3m': 12, '6m': 25, '12m': 52 }[range]);
        assert.equal(r.body.rows[0].clicks, 10 * r.body.weeks);
      }
    }
  }
  assert.equal(callsOf('GetRankAndTrafficStats'), 1);
  assert.equal(callsOf('GetQueryStats'), 1);
  assert.equal(callsOf('GetPageStats'), 1);
  assert.equal(callsOf('GetCrawlStats'), 1);
  assert.equal(callsOf('GetCrawlIssues'), 1);
  const crawlAll = await api('GET', `${base}/crawl`, { token: t.owner.token });
  assert.equal(crawlAll.body.timeSeries.dates.length, 2, 'no range: all crawl days, same cache');
  assert.equal(callsOf('GetCrawlStats'), 1);
});
