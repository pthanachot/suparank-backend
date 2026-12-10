/**
 * GA4 round 2 (group BE-GA4): V-GA4-BE-1..8 and SEC-4.
 *
 * No database and no network: the Mongoose model statics the GA4 paths use
 * are stubbed per test, googleapis is faked at call time (SPEC test seams).
 *
 *   node --test tests/ga4R2.test.js
 */
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'r2-client-id';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'r2-client-secret';
process.env.NODE_ENV = 'test';

const { google } = require('googleapis');

class FakeOAuth2 {
  constructor() { this.credentials = {}; }
  setCredentials(c) { this.credentials = c; }
  on() {}
  async refreshAccessToken() { return { credentials: {} }; }
}
google.auth.OAuth2 = FakeOAuth2;

const fake = { dataLog: [], adminLog: [], dataHandler: null, props: [] };
google.analyticsdata = () => ({
  properties: { runReport: async ({ property, requestBody }) => {
    fake.dataLog.push({ property, body: requestBody });
    return { data: await fake.dataHandler(property, requestBody) };
  } },
});
google.analyticsadmin = () => ({
  accountSummaries: { list: async () => {
    fake.adminLog.push('accountSummaries.list');
    await new Promise((r) => setTimeout(r, 5));
    return { data: { accountSummaries: [{ account: 'accounts/1', displayName: 'Acc', propertySummaries: fake.props }] } };
  } },
  properties: { dataStreams: { list: async () => { fake.adminLog.push('dataStreams.list'); return { data: { dataStreams: [] } }; } } },
});

const Site = require('../src/models/Site');
const Ga4Connection = require('../src/models/Ga4Connection');
const Ga4SiteLink = require('../src/models/Ga4SiteLink');
const GscConnection = require('../src/models/GscConnection');
const gscService = require('../src/services/gscService');
const ga4Service = require('../src/services/ga4Service');
const aiReferrers = require('../src/services/aiReferrers');
const ga4Controller = require('../src/controllers/ga4Controller');

const ORG = '64b000000000000000000001';
const SITE_ID = '64b000000000000000000002';
const WS_ID = '64b000000000000000000003';

/** A Mongoose query stand-in: .select() chains, .lean() resolves. */
const chain = (value) => ({ select() { return this; }, lean: async () => value });

const restore = [];
function stub(obj, key, value) {
  const prev = obj[key];
  restore.push(() => { obj[key] = prev; });
  obj[key] = value;
}

function stubConnected({ gsc = true } = {}) {
  const conn = { organizationId: ORG, refreshToken: Ga4Connection.encrypt('rt-r2'), accessToken: null, needsReconnect: false };
  stub(Ga4Connection, 'findOne', () => chain(conn));
  stub(GscConnection, 'findOne', () => chain(gsc ? { refreshToken: 'enc', needsReconnect: false } : null));
}

function report(body, rows, extra = {}) {
  const dims = (body.dimensions || []).map((x) => x.name);
  const mets = (body.metrics || []).map((x) => x.name);
  const multi = (body.dateRanges || []).length > 1;
  return {
    dimensionHeaders: [...dims, ...(multi ? ['dateRange'] : [])].map((name) => ({ name })),
    metricHeaders: mets.map((name) => ({ name })),
    rows: rows.map(([dv, mv]) => ({
      dimensionValues: dv.map((value) => ({ value })),
      metricValues: mets.map((x) => ({ value: String(mv[x] ?? 0) })),
    })),
    rowCount: rows.length,
    metadata: { currencyCode: 'USD', timeZone: 'America/Los_Angeles' },
    ...extra,
  };
}

function mockRes() {
  return {
    statusCode: 200, headers: {}, body: null, headersSent: false,
    status(c) { this.statusCode = c; return this; },
    set(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    json(b) { this.body = b; this.headersSent = true; return this; },
  };
}

beforeEach(() => {
  ga4Service._clearCache();
  Object.assign(fake, { dataLog: [], adminLog: [], dataHandler: (p, body) => report(body, []), props: [] });
});
afterEach(() => {
  while (restore.length) restore.pop()();
});

// ─── V-GA4-BE-1: QuotaStatus read as documented ────────────────────────────

test('V-GA4-BE-1: low quota is judged against the bucket limit, not consumed + remaining', () => {
  // The verifier's probe values: consumed is this request's cost.
  assert.deepEqual(ga4Service.lowQuotaBuckets({ tokensPerProjectPerHour: { consumed: 12, remaining: 280 } }).length, 1, '2% of 14,000 left');
  assert.deepEqual(ga4Service.lowQuotaBuckets({ tokensPerHour: { consumed: 10, remaining: 400 } }).length, 1, '1% of 40,000 left');
  assert.deepEqual(ga4Service.lowQuotaBuckets({ tokensPerDay: { consumed: 10, remaining: 20000 } }).length, 1, '10% of 200,000 left');
  // Healthy buckets stay silent.
  assert.deepEqual(ga4Service.lowQuotaBuckets({
    tokensPerProjectPerHour: { consumed: 12, remaining: 13000 },
    tokensPerHour: { consumed: 12, remaining: 39000 },
    tokensPerDay: { consumed: 12, remaining: 190000 },
  }), []);
  // A 360 property (more left than the standard limit) uses the 360 limit.
  assert.deepEqual(ga4Service.lowQuotaBuckets({ tokensPerHour: { consumed: 10, remaining: 300000 } }), []);
  // Exactly at the line: 15% of 14,000 is 2,100.
  assert.equal(ga4Service.lowQuotaBuckets({ tokensPerProjectPerHour: { consumed: 1, remaining: 2099 } }).length, 1);
  assert.equal(ga4Service.lowQuotaBuckets({ tokensPerProjectPerHour: { consumed: 1, remaining: 2100 } }).length, 0);
  // Buckets that are not token buckets, or have no remaining, are ignored.
  assert.deepEqual(ga4Service.lowQuotaBuckets({ concurrentRequests: { consumed: 0, remaining: 1 }, tokensPerHour: { consumed: 3 } }), []);
  assert.deepEqual(ga4Service.lowQuotaBuckets(null), []);

  const now = Date.now();
  assert.equal(ga4Service.logLowQuota('properties/r2q', { tokensPerHour: { consumed: 10, remaining: 400 } }, now), true);
  assert.equal(ga4Service.logLowQuota('properties/r2q', { tokensPerHour: { consumed: 10, remaining: 390 } }, now + 1000), false, 'rate limited');
});

// ─── V-GA4-BE-3 / V-GA4-BE-7: one-to-one join, null when unknown ───────────

const gsc = (byPath, extra = {}) => ({ range: { startDate: '2026-11-10', endDate: '2026-12-07' }, byPath, truncated: false, ...extra });
const g = (clicks, impressions = clicks * 10, position = 3) => ({ clicks, impressions, posWeight: position * impressions });
const row = (page, sessions) => ({ page, sessions, engagementRate: 50, keyEvents: 0, revenue: 0 });
const pick = (rows) => rows.map((r) => [r.page, r.gscClicks, r.gscImpressions, r.gscPosition]);

test('V-GA4-BE-3: one GSC page is never shown on two GA4 rows', () => {
  // The verifier's case: '/blog/a' and '/Blog/A/' both folded to one GSC page.
  let out = ga4Service.joinGscRows([row('/blog/a', 20), row('/Blog/A/', 10)], gsc({ '/blog/a': g(7) }));
  assert.deepEqual(pick(out), [['/blog/a', 7, 70, 3], ['/Blog/A/', null, null, null]]);
  assert.equal(out.reduce((s, r) => s + (r.gscClicks || 0), 0), 7, 'the column adds up to the GSC clicks');

  // Exact wins over a higher-sessions row that only differs by case.
  out = ga4Service.joinGscRows([row('/Blog/A', 50), row('/blog/a/', 10)], gsc({ '/blog/a': g(7) }));
  assert.deepEqual(pick(out), [['/Blog/A', null, null, null], ['/blog/a/', 7, 70, 3]]);

  // Case only: the first (most sessions) GA4 row gets it.
  out = ga4Service.joinGscRows([row('/BLOG/A', 50), row('/Blog/a', 10)], gsc({ '/blog/a': g(7) }));
  assert.deepEqual(pick(out), [['/BLOG/A', 7, 70, 3], ['/Blog/a', null, null, null]]);

  // Two GSC pages that differ by case stay two pages (case-sensitive servers).
  out = ga4Service.joinGscRows([row('/Blog/A', 50), row('/blog/a', 10)], gsc({ '/blog/a': g(7), '/Blog/A': g(3) }));
  assert.deepEqual(pick(out), [['/Blog/A', 3, 30, 3], ['/blog/a', 7, 70, 3]]);

  // Trailing slash duplicates in GA4: the first row only.
  out = ga4Service.joinGscRows([row('/x/', 9), row('/x', 4)], gsc({ '/x': g(2) }));
  assert.deepEqual(pick(out), [['/x/', 2, 20, 3], ['/x', null, null, null]]);
});

test('V-GA4-BE-7: (not set) and pages beyond a truncated GSC list are null, a page missing from a complete list is 0', () => {
  let out = ga4Service.joinGscRows([row('(not set)', 5), row('/missing', 4), row('/hit', 3)], gsc({ '/hit': g(1) }));
  assert.deepEqual(pick(out), [['(not set)', null, null, null], ['/missing', 0, 0, null], ['/hit', 1, 10, 3]]);
  out = ga4Service.joinGscRows([row('/missing', 4), row('/hit', 3)], gsc({ '/hit': g(1) }, { truncated: true }));
  assert.deepEqual(pick(out), [['/missing', null, null, null], ['/hit', 1, 10, 3]]);
  out = ga4Service.joinGscRows([row('/a', 1)], null);
  assert.deepEqual(pick(out), [['/a', null, null, null]]);
  assert.equal(ga4Service.pathKey('/Blog/A/'), '/Blog/A');
  assert.equal(ga4Service.pathKey('(not set)'), null);
  assert.equal(ga4Service.normalizePath('/Blog/A/'), '/blog/a');
});

// ─── V-GA4-BE-2 / V-GA4-BE-7 end to end through getLandingPages ────────────

test('V-GA4-BE-2: landing pages return both windows, the lag, and gsc.truncated', async () => {
  stubConnected();
  let gscRows = [
    { keys: ['https://alpha.test/blog/a'], clicks: 7, impressions: 70, position: 3 },
  ];
  stub(gscService, 'querySearchAnalytics', async () => ({ rows: gscRows }));
  fake.dataHandler = (p, body) => report(body, [
    [['/blog/a'], { sessions: 20 }],
    [['/Blog/A/'], { sessions: 10 }],
    [['(not set)'], { sessions: 3 }],
    [['/elsewhere'], { sessions: 2 }],
  ]);
  const now = new Date('2026-12-10T05:00:00Z');
  const site = { _id: SITE_ID, url: 'https://alpha.test/', gscPropertyId: 'https://alpha.test/' };
  let r = await ga4Service.getLandingPages(ORG, 'properties/1', '7d', 'all', { site, now });
  assert.deepEqual(r.gsc.ga4Range, r.range);
  const gscWindow = gscService.parseDateRange('7d', now);
  assert.deepEqual(r.gsc.range, { startDate: gscWindow.startDate, endDate: gscWindow.endDate });
  assert.equal(r.gsc.sameWindow, false);
  assert.deepEqual(r.range, ga4Service.windowsFor('7d', 'America/Los_Angeles', now).current);
  assert.equal(r.gsc.lagDays, Math.round((Date.parse(r.range.endDate) - Date.parse(r.gsc.range.endDate)) / 864e5));
  assert.ok(r.gsc.lagDays >= 1, 'GSC ends earlier than GA4');
  assert.equal(r.gsc.truncated, false);
  assert.deepEqual(pick(r.rows), [['/blog/a', 7, 70, 3], ['/Blog/A/', null, null, null], ['(not set)', null, null, null], ['/elsewhere', 0, 0, null]]);

  // A GSC list at the row cap is truncated: a missing page is unknown, not 0.
  ga4Service._clearCache();
  gscRows = Array.from({ length: 5000 }, (_, i) => ({ keys: [`https://alpha.test/p${i}`], clicks: 1, impressions: 1, position: 1 }));
  r = await ga4Service.getLandingPages(ORG, 'properties/1', '7d', 'all', { site, now });
  assert.equal(r.gsc.truncated, true);
  assert.equal(r.rows.find((x) => x.page === '/elsewhere').gscClicks, null);

  // No GSC: windows still labelled, columns null.
  r = await ga4Service.getLandingPages(ORG, 'properties/1', '7d', 'all', { now });
  assert.deepEqual(r.gsc, { available: false, range: null, ga4Range: r.range, sameWindow: null, lagDays: null, truncated: false });
});

// ─── V-GA4-BE-4: cache bounded by size ─────────────────────────────────────

test('V-GA4-BE-4: the cache is bounded by approximate size as well as by count', () => {
  const saved = ga4Service._cacheLimits();
  try {
    ga4Service._setCacheLimits({ maxBytes: 20000, maxEntryBytes: 8000 });
    const blob = (n) => ({ s: 'x'.repeat(n) });
    for (let i = 0; i < 10; i++) ga4Service._cacheSet(`k${i}`, blob(2000), ORG);
    assert.ok(ga4Service._cacheBytes() <= 20000, `bytes ${ga4Service._cacheBytes()}`);
    assert.ok(ga4Service._cacheSize() < 10, 'older entries were evicted by size');
    assert.equal(ga4Service._cacheHas('k9'), true, 'the newest stays');
    assert.equal(ga4Service._cacheHas('k0'), false, 'the oldest went first');
    assert.equal(ga4Service._cacheSet('huge', blob(10000), ORG), false, 'an entry over the per-entry cap is not cached');
    assert.equal(ga4Service._cacheHas('huge'), false);
    // Replacing and invalidating keep the byte count right.
    const before = ga4Service._cacheBytes();
    ga4Service._cacheSet('k9', blob(2000), ORG);
    assert.equal(ga4Service._cacheBytes(), before);
    ga4Service.invalidateOrgCache(ORG);
    assert.equal(ga4Service._cacheBytes(), 0);
    assert.equal(ga4Service._cacheSize(), 0);
  } finally {
    ga4Service._setCacheLimits(saved);
  }
  // A 5,000-path Search Console map is counted as hundreds of kilobytes.
  const byPath = {};
  for (let i = 0; i < 5000; i++) byPath[`/blog/some-article-slug-${i}`] = { clicks: 1, impressions: 10, posWeight: 30 };
  ga4Service._cacheSet('gscpages:big', { range: {}, byPath, truncated: true }, ORG);
  assert.ok(ga4Service._cacheBytes() > 400000, `counted ${ga4Service._cacheBytes()}`);
});

// ─── V-GA4-BE-5: AI landing pages truncation ──────────────────────────────

test('V-GA4-BE-5: the AI landingPage x source report reads up to 10,000 rows and says when it was cut', async () => {
  stubConnected();
  fake.dataHandler = (p, body) => {
    const dims = (body.dimensions || []).map((x) => x.name).join(',');
    if (dims === 'landingPage,sessionSource') {
      return report(body, [[['/a', 'chatgpt.com'], { sessions: 5 }]], { rowCount: 25000 });
    }
    if (dims === 'sessionSource') return report(body, [[['chatgpt.com', 'current'], { sessions: 5 }]]);
    return report(body, []);
  };
  let r = await ga4Service.getAiTraffic(ORG, 'properties/1', '28d');
  const pagesCall = fake.dataLog.find((c) => (c.body.dimensions || []).length === 2);
  assert.equal(pagesCall.body.limit, 10000);
  assert.equal(r.landingPagesTruncated, true);
  assert.equal(r.sourcesTruncated, false);

  ga4Service._clearCache();
  fake.dataHandler = (p, body) => report(body, (body.dimensions || []).length === 2 ? [[['/a', 'chatgpt.com'], { sessions: 5 }]] : []);
  r = await ga4Service.getAiTraffic(ORG, 'properties/1', '28d');
  assert.equal(r.landingPagesTruncated, false);
});

// ─── V-GA4-BE-6: filter and matchSource agree ──────────────────────────────

test('V-GA4-BE-6: the GA4 filter pattern and matchSource agree, including URL-shaped sources', () => {
  const re = new RegExp(aiReferrers.sourceFilterPattern(), 'i');
  const yes = {
    'https://chatgpt.com/': 'chatgpt', 'chatgpt.com/': 'chatgpt', 'https://chatgpt.com/c/123?x=1': 'chatgpt',
    'HTTPS://ChatGPT.com': 'chatgpt', 'chatgpt.com:443': 'chatgpt', 'chatgpt.com.': 'chatgpt', ' chatgpt.com ': 'chatgpt',
    'm.perplexity.ai': 'perplexity', 'https://www.perplexity.ai/search?q=x': 'perplexity', 'perplexity.ai': 'perplexity',
    'android-app://chat.deepseek.com/': 'deepseek', 'gemini.google.com#x': 'gemini', 'www.meta.ai': 'metaai',
  };
  for (const [src, id] of Object.entries(yes)) {
    assert.equal(aiReferrers.matchSource(src)?.id, id, `matchSource ${src}`);
    assert.ok(re.test(src), `filter matches ${src}`);
  }
  const no = [
    'notchatgpt.com', 'chatgpt.com.evil.test', 'https://notchatgpt.com/', 'evil.test/chatgpt.com', 'perplexity',
    'perplexity.ai.evil.test', 'user@chatgpt.com', 'google', 'openai.com', '', 'https://evil.test/?r=https://chatgpt.com',
  ];
  for (const src of no) {
    assert.equal(aiReferrers.matchSource(src), null, `matchSource ${src}`);
    assert.equal(re.test(src), false, `filter rejects ${src}`);
  }
  // Binding research update: anchored PARTIAL_REGEXP on sessionSource and sessionManualSource.
  const exprs = aiReferrers.ga4AiFilterExpression().orGroup.expressions.map((e) => e.filter);
  for (const f of exprs.slice(0, 2)) {
    assert.equal(f.stringFilter.matchType, 'PARTIAL_REGEXP');
    assert.equal(f.stringFilter.value, aiReferrers.sourceFilterPattern());
    assert.match(f.stringFilter.value, /^\^.*\$$/, 'anchored');
  }
  assert.deepEqual(exprs.map((f) => f.fieldName), ['sessionSource', 'sessionManualSource', 'sessionDefaultChannelGroup', 'sessionMedium']);
});

// ─── V-GA4-BE-8: GA4_QUOTA says when to retry ──────────────────────────────

test('V-GA4-BE-8: GA4_QUOTA sends retryAfter and Retry-After, and reloads skip Google until then', async () => {
  stubConnected();
  stub(Site, 'findOne', () => chain({ _id: SITE_ID, url: 'https://alpha.test/', workspaceId: WS_ID }));
  stub(Ga4SiteLink, 'findOne', () => chain({ siteId: SITE_ID, propertyId: 'properties/7', displayName: 'P' }));
  fake.dataHandler = () => {
    throw Object.assign(new Error('Exhausted property tokens per hour'), {
      response: { status: 429, data: { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Exhausted property tokens per hour' } } },
    });
  };
  const req = () => ({
    query: { dateRange: '28d' }, params: { siteId: SITE_ID, workspaceNumber: '1' },
    workspace: { _id: WS_ID, organizationId: ORG }, user: { userId: 'u1' },
  });
  let res = mockRes();
  await ga4Controller.getOverview(req(), res);
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, 'GA4_QUOTA');
  assert.equal(res.body.retryAfter, 600);
  assert.equal(res.headers['retry-after'], '600');
  const calls = fake.dataLog.length;
  assert.ok(calls >= 1);

  // A reload (another endpoint, same property) answers from the block.
  res = mockRes();
  await ga4Controller.getAiTraffic(req(), res);
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, 'GA4_QUOTA');
  assert.ok(res.body.retryAfter > 0 && res.body.retryAfter <= 600);
  assert.equal(res.headers['retry-after'], String(res.body.retryAfter));
  assert.equal(fake.dataLog.length, calls, 'no new Google call while blocked');

  // retryAfter rules: Google's header wins; a daily bucket waits an hour.
  assert.equal(ga4Service.quotaRetryAfter({ response: { headers: { 'retry-after': '42' } } }), 42);
  assert.equal(ga4Service.quotaRetryAfter({ message: 'Exhausted property tokens per day' }), 3600);
  assert.equal(ga4Service.quotaRetryAfter({}), 600);

  // Other GA4 errors carry no retryAfter.
  const other = mockRes();
  stub(Ga4SiteLink, 'findOne', () => chain(null));
  await ga4Controller.getOverview(req(), other);
  assert.equal(other.statusCode, 409);
  assert.equal(other.body.retryAfter, undefined);
  assert.equal(other.headers['retry-after'], undefined);
});

// ─── SEC-4: fresh property listings are throttled per org ─────────────────

test('SEC-4: at most one fresh property listing per org per minute; fresh callers share one in flight', async () => {
  stubConnected();
  fake.props = [{ property: 'properties/1', displayName: 'One' }];
  const summaries = () => fake.adminLog.filter((c) => c === 'accountSummaries.list').length;

  await ga4Service.listProperties(ORG, { fresh: true });
  assert.equal(summaries(), 1);
  // Repeated ?fresh=1 inside the minute: served from the cache.
  for (let i = 0; i < 5; i++) await ga4Service.listProperties(ORG, { fresh: true });
  assert.equal(summaries(), 1);
  // findProperty with a made-up id right after a listing: no fresh refetch.
  assert.equal(await ga4Service.findProperty(ORG, 'properties/424242'), null);
  assert.equal(summaries(), 1);

  // After the minute a fresh listing runs again, once, shared by parallel callers.
  const later = Date.now() + ga4Service.FRESH_LISTING_INTERVAL_MS + 1000;
  fake.props = [{ property: 'properties/1', displayName: 'One' }, { property: 'properties/2', displayName: 'Two' }];
  const lists = await Promise.all([1, 2, 3].map(() => ga4Service.listProperties(ORG, { fresh: true, now: later })));
  assert.equal(summaries(), 2);
  assert.ok(lists.every((l) => l.length === 2));
  // Another org is not throttled by this one.
  await ga4Service.listProperties('64b0000000000000000000ff', { fresh: true });
  assert.equal(summaries(), 3);
});

test('SEC-4: the controller passes ?fresh=1 through the same throttle', async () => {
  stubConnected();
  fake.props = [{ property: 'properties/1', displayName: 'One' }];
  stub(Site, 'find', () => chain([]));
  const req = { query: { fresh: '1' }, params: { workspaceNumber: '1' }, workspace: { _id: WS_ID, organizationId: ORG }, user: { userId: 'u1' } };
  for (let i = 0; i < 4; i++) {
    const res = mockRes();
    await ga4Controller.listProperties(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.properties.length, 1);
  }
  assert.equal(fake.adminLog.filter((c) => c === 'accountSummaries.list').length, 1);
});

// ─── R3: links only count for the site's current org; short quota cooldown ──

/** A findOne stand-in that honours the filter's organizationId like Mongo would. */
function linkStore(stored) {
  return (filter) => chain(
    stored && (!('organizationId' in filter) || String(filter.organizationId) === String(stored.organizationId)) ? stored : null
  );
}

test('R3: a GA4 link saved under another org reads as not linked (site link, data, list)', async () => {
  const OTHER_ORG = '64b0000000000000000000ff';
  stubConnected();
  stub(Site, 'findOne', () => chain({ _id: SITE_ID, url: 'https://alpha.test/', workspaceId: WS_ID, organizationId: ORG }));
  // canManageConnection: an org with no owner match (no DB in this file).
  const Organization = require('../src/models/Organization');
  stub(Organization, 'findById', () => chain(null));
  const stale = { siteId: SITE_ID, organizationId: OTHER_ORG, propertyId: 'properties/9', displayName: 'Old org' };
  stub(Ga4SiteLink, 'findOne', linkStore(stale));
  const req = (query = {}) => ({
    query: { dateRange: '28d', ...query }, params: { siteId: SITE_ID, workspaceNumber: '1' },
    workspace: { _id: WS_ID, organizationId: ORG }, user: { userId: 'u1' },
  });

  let res = mockRes();
  await ga4Controller.getSiteLink(req({ suggest: 'false' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.linked, false, 'another org\'s link is not this site\'s link');
  assert.equal(res.body.propertyId, null);

  res = mockRes();
  await ga4Controller.getOverview(req(), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'GA4_NOT_LINKED');
  assert.equal(fake.dataLog.length, 0, 'no Google call on another org\'s property');

  // Same org: linked as before.
  stub(Ga4SiteLink, 'findOne', linkStore({ ...stale, organizationId: ORG }));
  res = mockRes();
  await ga4Controller.getSiteLink(req({ suggest: 'false' }), res);
  assert.equal(res.body.linked, true);

  // The properties list only reports this org's links as linked.
  let listFilter = null;
  stub(Site, 'find', () => chain([{ _id: SITE_ID, url: 'https://alpha.test/' }]));
  stub(Ga4SiteLink, 'find', (f) => { listFilter = f; return chain([]); });
  fake.props = [{ property: 'properties/9', displayName: 'P9' }];
  res = mockRes();
  await ga4Controller.listProperties({ query: {}, params: { workspaceNumber: '1' }, workspace: { _id: WS_ID, organizationId: ORG }, user: { userId: 'u1' } }, res);
  assert.equal(String(listFilter.organizationId), ORG);
});

test('R3: linking overwrites a link left by another org (filter is the site only)', async () => {
  stubConnected();
  stub(Site, 'findOne', () => chain({ _id: SITE_ID, url: 'https://alpha.test/', workspaceId: WS_ID, organizationId: ORG }));
  stub(ga4Service, 'findProperty', async () => ({ propertyId: 'properties/7', displayName: 'P7', accountName: 'accounts/1', accountDisplayName: 'Acc' }));
  let seen = null;
  stub(Ga4SiteLink, 'findOneAndUpdate', (filter, update) => {
    seen = { filter, update };
    return { lean: async () => ({ siteId: SITE_ID, ...update.$set }) };
  });
  const res = mockRes();
  await ga4Controller.linkSite({
    body: { propertyId: 'properties/7' }, query: {}, params: { siteId: SITE_ID, workspaceNumber: '1' },
    workspace: { _id: WS_ID, organizationId: ORG }, user: { userId: 'u1' },
  }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(Object.keys(seen.filter), ['siteId'], 'matches any org\'s link for the site');
  assert.equal(seen.update.$set.organizationId, ORG, 'and rewrites it to this org');
});

test('R3: concurrent and per-project quota 429s block the property briefly; property hourly and daily stay long', () => {
  const short = ga4Service.quotaRetryAfter({ response: { data: { error: { message: 'Exhausted concurrent requests quota.' } } } });
  assert.ok(short >= 30 && short <= 60, `concurrent: ${short}s`);
  const project = ga4Service.quotaRetryAfter({ message: 'Exhausted tokens per project per property per hour quota.' });
  assert.ok(project >= 30 && project <= 60, `per project per hour: ${project}s`);
  assert.equal(ga4Service.quotaRetryAfter({ message: 'Exhausted property tokens per hour quota.' }), 600);
  assert.equal(ga4Service.quotaRetryAfter({ message: 'Exhausted property tokens per day quota.' }), 3600);
  // Google's Retry-After still wins.
  assert.equal(ga4Service.quotaRetryAfter({ message: 'Exhausted concurrent requests quota.', response: { headers: { 'retry-after': '120' } } }), 120);
});
