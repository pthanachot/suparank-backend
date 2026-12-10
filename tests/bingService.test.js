/**
 * bingService units (ints/SPEC.md, group BE-BING): Microsoft JSON dates,
 * window cutting (daily and weekly data), crawl issue flags, error mapping,
 * the HTTP client's safety rules (no redirects, key never in errors or logs,
 * non-JSON bodies, timeouts of the seam), batch submission chunks and the
 * bounded cache. A fake Bing API on a local HTTP server; no network, no DB.
 *
 *   node --test tests/bingService.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.NODE_ENV = 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('hex');
const bing = require('../src/services/bingService');

const DAY = 86400000;
const KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
let handler = null;
const seen = [];
const srv = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: raw ? JSON.parse(raw) : null, headers: req.headers });
    handler(req, res, url, raw);
  });
});
const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

before(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  process.env.BING_WMT_API_BASE = `http://127.0.0.1:${srv.address().port}/json`;
});
after(() => srv.close());
beforeEach(() => { seen.length = 0; handler = (req, res) => json(res, 200, { d: [] }); });

// ─── dates ─────────────────────────────────────────────────────────────────

test('parseBingDate: Microsoft JSON dates (offset applied), ISO, junk', () => {
  assert.equal(bing.parseBingDate('/Date(1316156400000-0700)/'), '2011-09-16');
  assert.equal(bing.parseBingDate('/Date(1316156400000)/'), '2011-09-16');
  // 2024-01-01T23:30Z with +0200 is already Jan 2 locally.
  assert.equal(bing.parseBingDate(`/Date(${Date.parse('2024-01-01T23:30:00Z')}+0200)/`), '2024-01-02');
  assert.equal(bing.parseBingDate('/Date(-86400000)/'), '1969-12-31');
  assert.equal(bing.parseBingDate('2025-03-04T00:00:00'), '2025-03-04');
  assert.equal(bing.parseBingDate('2025-03-04'), '2025-03-04');
  for (const junk of [null, undefined, '', 'yesterday', '/Date(abc)/', {}, 12]) {
    assert.equal(bing.parseBingDate(junk), null, String(junk));
  }
});

// ─── windows ───────────────────────────────────────────────────────────────

const NOW = Date.parse('2026-12-10T05:00:00Z');
const iso = (n) => new Date(NOW - n * DAY).toISOString().slice(0, 10);
const msDate = (d) => `/Date(${Date.parse(`${d}T08:00:00Z`)}-0800)/`;

test('buildOverview: window ends at the latest recent data day, zero-filled, previous only when covered', () => {
  // Data for 20 days ending 3 days ago, with a gap 5 days ago.
  const raw = [];
  for (let i = 3; i < 23; i++) if (i !== 5) raw.push({ Date: msDate(iso(i)), Clicks: 2, Impressions: 20 });
  raw.push({ Date: msDate(iso(4)), Clicks: 1, Impressions: 0 }); // duplicate day row is summed
  const daily = bing.normalizeDaily(raw);
  const o = bing.buildOverview(daily, '7d', NOW);
  assert.deepEqual(o.range, { startDate: iso(9), endDate: iso(3) });
  assert.equal(o.timeSeries.dates.length, 7);
  assert.equal(o.timeSeries.clicks[o.timeSeries.dates.indexOf(iso(5))], 0, 'missing day is 0');
  assert.equal(o.timeSeries.clicks[o.timeSeries.dates.indexOf(iso(4))], 3);
  // Days 3..9 without day 5: five days of 2 clicks, plus day 4's extra row.
  assert.equal(o.totals.clicks, 2 * 5 + 3);
  assert.equal(o.totals.position, null);
  assert.equal(o.note, null);
  assert.ok(o.previousTotals, '7 days before are covered');
  assert.deepEqual(o.previousRange, { startDate: iso(16), endDate: iso(10) });
  assert.equal(o.previousTotals.clicks, 14);

  const o28 = bing.buildOverview(daily, '28d', NOW);
  assert.equal(o28.range.startDate, iso(22), 'starts at the earliest data day');
  assert.match(o28.note, /only has data from/);
  assert.equal(o28.previousTotals, null);
  assert.ok(!/[–—]/.test(o28.note));

  const empty = bing.buildOverview([], '28d', NOW);
  assert.deepEqual(empty.timeSeries.dates, []);
  assert.equal(empty.totals.clicks, 0);
  assert.match(empty.note, /no search data/);
  assert.equal(empty.range.endDate, iso(1));

  // Data that stopped long ago: the window is the recent one (empty), not the old one.
  const stale = bing.normalizeDaily([{ Date: msDate(iso(90)), Clicks: 9, Impressions: 9 }]);
  const os = bing.buildOverview(stale, '7d', NOW);
  assert.equal(os.range.endDate, iso(1));
  assert.equal(os.totals.clicks, 0);

  assert.equal(o.ai.available, false);
  assert.equal(o.includesCopilot, true);
});

test('buildTopRows: weekly rows summed per key, weighted position, -1 position ignored, truncation', () => {
  const rows = [];
  for (let w = 0; w < 8; w++) {
    rows.push({ Query: 'a', Date: msDate(iso(2 + 7 * w)), Clicks: 5, Impressions: 50, AvgImpressionPosition: w % 2 ? 3 : 1 });
  }
  rows.push({ Query: 'b', Date: msDate(iso(2)), Clicks: 5, Impressions: 500, AvgImpressionPosition: -1 });
  rows.push({ Query: '  ', Date: msDate(iso(2)), Clicks: 99, Impressions: 99 });
  rows.push({ Query: 'c', Date: 'bad', Clicks: 99, Impressions: 99 });
  const r = bing.buildTopRows(rows, '28d', 'query', NOW);
  assert.deepEqual(r.rows.map((x) => x.query), ['a', 'b']);
  assert.deepEqual(r.rows[0], { query: 'a', clicks: 20, impressions: 200, ctr: 10, position: 2 });
  assert.equal(r.rows[1].position, null);
  assert.equal(r.rows[1].ctr, 1);
  // Round 2: 4 whole weeks; the newest week (from iso(2)) is still running, so the end is yesterday.
  assert.equal(r.range.endDate, iso(1));
  assert.equal(r.range.startDate, iso(23));
  assert.equal(r.weeks, 4);
  assert.match(r.note, /by week/);

  const many = [];
  for (let i = 0; i < 250; i++) many.push({ Query: `q${i}`, Date: msDate(iso(2)), Clicks: i, Impressions: 10 * i + 1 });
  const t = bing.buildTopRows(many, '7d', 'page', NOW);
  assert.equal(t.rows.length, 200);
  assert.equal(t.truncated, true);
  assert.equal(t.rows[0].page, 'q249');

  const none = bing.buildTopRows(null, '7d', 'query', NOW);
  assert.deepEqual(none.rows, []);
  assert.equal(none.truncated, false);
});

test('buildCrawl + crawlIssueLabels', () => {
  assert.deepEqual(bing.crawlIssueLabels(0), []);
  assert.deepEqual(bing.crawlIssueLabels(4 | 8), ['Client error (4xx)', 'Server error (5xx)']);
  assert.deepEqual(bing.crawlIssueLabels(32 | 1024), ['Contains malware', 'Other']);
  const c = bing.buildCrawl(
    [{ Date: msDate(iso(3)), CrawledPages: 5, InIndex: 7 }, { Date: msDate(iso(40)), CrawledPages: 1, InIndex: 2 }],
    null,
    '28d'
  );
  assert.deepEqual(c.timeSeries.dates, [iso(3)], '28d keeps the last 28 days of crawl data');
  assert.equal(c.issues, null);
  const all = bing.buildCrawl([{ Date: msDate(iso(3)), CrawledPages: 5 }, { Date: msDate(iso(40)), CrawledPages: 1 }], []);
  assert.equal(all.timeSeries.dates.length, 2);
  assert.deepEqual(all.issues, []);
  assert.equal(bing.buildCrawl([], null).note, 'Bing has no crawl data for this site yet.');
});

// ─── errors ────────────────────────────────────────────────────────────────

test('classifyBingError: the decision-9 mapping', () => {
  const c = (bingErrorCode, httpStatus = 400, siteScoped = true) => bing.classifyBingError({ bingErrorCode, httpStatus, siteScoped }).code;
  assert.equal(c(3), 'BING_INVALID_KEY');
  assert.equal(c(10), 'BING_INVALID_KEY');
  assert.equal(c(6), 'BING_INVALID_KEY');
  assert.equal(c(4), 'BING_QUOTA');
  assert.equal(c(5), 'BING_QUOTA');
  assert.equal(c(14), 'BING_SITE_NOT_VERIFIED');
  assert.equal(c(11), 'BING_SITE_NOT_VERIFIED');
  assert.equal(c(14, 400, false), 'BING_UPSTREAM');
  assert.equal(c(1), 'BING_UPSTREAM');
  assert.equal(c(16), 'BING_UPSTREAM');
  assert.equal(c(null, 401), 'BING_INVALID_KEY');
  assert.equal(c(null, 429), 'BING_QUOTA');
  assert.equal(c(null, 503), 'BING_UPSTREAM');
  for (const code of Object.keys(bing.BING_ERROR_STATUS)) {
    assert.ok(!/[–—]/.test(bing.bingErrorMessage(code)));
  }
});

// ─── HTTP client ───────────────────────────────────────────────────────────

test('callApi: JSON endpoint shape, d unwrapped, key only in the query string', async () => {
  handler = (req, res) => json(res, 200, { d: [{ Url: 'https://a.test/', IsVerified: true }] });
  const d = await bing.callApi(KEY, 'GetUserSites');
  assert.deepEqual(d, [{ Url: 'https://a.test/', IsVerified: true }]);
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].path, '/json/GetUserSites');
  assert.equal(seen[0].query.apikey, KEY);

  handler = (req, res) => json(res, 200, { d: null });
  await bing.callApi(KEY, 'SubmitUrlBatch', { body: { siteUrl: 'https://a.test/', urlList: ['https://a.test/x'] } });
  assert.equal(seen[1].method, 'POST');
  assert.match(seen[1].headers['content-type'], /application\/json/);
  assert.deepEqual(seen[1].body, { siteUrl: 'https://a.test/', urlList: ['https://a.test/x'] });
});

test('callApi: redirects refused, non-JSON and 5xx are BING_UPSTREAM, the key never appears in errors or logs', async () => {
  const logs = [];
  const orig = { error: console.error, warn: console.warn };
  console.error = (...a) => logs.push(a.join(' '));
  console.warn = (...a) => logs.push(a.join(' '));
  try {
    handler = (req, res) => { res.writeHead(302, { Location: 'http://127.0.0.1:9/steal' }); res.end(); };
    await assert.rejects(bing.callApi(KEY, 'GetUserSites'), (e) => e.code === 'BING_UPSTREAM');
    assert.equal(seen.length, 1, 'redirect not followed');

    handler = (req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html>login</html>'); };
    await assert.rejects(bing.callApi(KEY, 'GetUserSites'), (e) => e.code === 'BING_UPSTREAM');

    handler = (req, res) => json(res, 400, { ErrorCode: 3, Message: `InvalidApiKey ${KEY}` });
    await assert.rejects(bing.callApi(KEY, 'GetUserSites'), (e) => {
      assert.equal(e.code, 'BING_INVALID_KEY');
      assert.equal(e.bingErrorCode, 3);
      assert.ok(!String(e.message).includes(KEY));
      return true;
    });

    handler = (req) => req.socket.destroy();
    await assert.rejects(bing.callApi(KEY, 'GetUserSites'), (e) => e.code === 'BING_UPSTREAM');

    await assert.rejects(bing.callApi('', 'GetUserSites'), (e) => e.code === 'BING_NOT_CONNECTED');
    await assert.rejects(bing.callApi(KEY, '../evil'), /bad Bing method/);
  } finally {
    console.error = orig.error;
    console.warn = orig.warn;
  }
  assert.ok(logs.length > 0);
  for (const line of logs) assert.ok(!line.includes(KEY), `log leaked the key: ${line}`);
});

test('apiBase: the seam is read per call, trailing slashes dropped, default is the JSON endpoint', () => {
  const saved = process.env.BING_WMT_API_BASE;
  try {
    delete process.env.BING_WMT_API_BASE;
    assert.equal(bing.apiBase(), 'https://ssl.bing.com/webmaster/api.svc/json');
    process.env.BING_WMT_API_BASE = 'http://127.0.0.1:1/x///';
    assert.equal(bing.apiBase(), 'http://127.0.0.1:1/x');
  } finally {
    process.env.BING_WMT_API_BASE = saved;
  }
});

test('hostKey / sameBingSiteUrl / matchSites', () => {
  assert.equal(bing.hostKey('https://WWW.Example.com/blog/'), 'example.com');
  assert.equal(bing.hostKey('http://example.com:8080'), 'example.com');
  assert.equal(bing.hostKey('sc-domain:example.com'), 'example.com');
  assert.equal(bing.hostKey('example.com'), 'example.com');
  assert.equal(bing.hostKey(''), '');
  assert.equal(bing.hostKey({}), '');
  assert.ok(bing.sameBingSiteUrl('https://www.a.test/', 'HTTPS://WWW.A.TEST'));
  assert.ok(!bing.sameBingSiteUrl('https://www.a.test/', 'http://www.a.test/'));
  assert.ok(!bing.sameBingSiteUrl('https://a.test/blog/', 'https://a.test/'));
  const m = bing.matchSites([
    { siteUrl: 'http://a.test/', isVerified: false },
    { siteUrl: 'https://www.a.test/', isVerified: true },
    { siteUrl: 'https://b.test/', isVerified: true },
  ], 'https://a.test/');
  assert.deepEqual(m.map((s) => s.siteUrl), ['https://www.a.test/', 'http://a.test/']);
});

// ─── cache + batch submit (with a stubbed connection) ──────────────────────

test('submitUrlBatch: chunks of 500, stops on the first refused batch', async () => {
  const BingConnection = require('../src/models/BingConnection');
  const { encrypt } = require('../src/models/GscConnection');
  const origFind = BingConnection.findOne;
  const enc = encrypt(KEY);
  BingConnection.findOne = () => ({ lean: async () => ({ apiKey: enc, needsReconnect: false }) });
  try {
    handler = (req, res) => json(res, 200, { d: null });
    const urls = Array.from({ length: 1201 }, (_, i) => `https://a.test/p${i}`);
    const r = await bing.submitUrlBatch('org1', 'https://a.test/', urls);
    assert.deepEqual(r, { submitted: 1201, batches: 3 });
    assert.deepEqual(seen.map((s) => s.body.urlList.length), [500, 500, 201]);
    assert.ok(seen.every((s) => s.query.apikey === KEY && s.body.siteUrl === 'https://a.test/'));

    seen.length = 0;
    let n = 0;
    handler = (req, res) => (n++ === 0 ? json(res, 200, { d: null }) : json(res, 400, { ErrorCode: 4, Message: 'ThrottleUser' }));
    await assert.rejects(bing.submitUrlBatch('org1', 'https://a.test/', urls), (e) => e.code === 'BING_QUOTA' && e.submitted === 500 && e.retryAfter === 60);
    assert.deepEqual(await bing.submitUrlBatch('org1', 'https://a.test/', []), { submitted: 0, batches: 0 });
  } finally {
    BingConnection.findOne = origFind;
  }
});

test('cache: answers cached per org, parallel calls share one request, invalidateOrgCache drops them', async () => {
  const BingConnection = require('../src/models/BingConnection');
  const { encrypt } = require('../src/models/GscConnection');
  const origFind = BingConnection.findOne;
  const enc = encrypt(KEY);
  BingConnection.findOne = () => ({ lean: async () => ({ apiKey: enc, needsReconnect: false }) });
  bing._cache.clear();
  try {
    handler = (req, res) => setTimeout(() => json(res, 200, { d: { DailyQuota: 10, MonthlyQuota: 100 } }), 30);
    const [a, b] = await Promise.all([
      bing.getUrlSubmissionQuota('orgX', 'https://a.test/'),
      bing.getUrlSubmissionQuota('orgX', 'https://a.test/'),
    ]);
    assert.deepEqual(a, { dailyQuota: 10, monthlyQuota: 100 });
    assert.deepEqual(b, a);
    assert.equal(seen.length, 1, 'one request for two parallel callers');
    await bing.getUrlSubmissionQuota('orgX', 'https://a.test/');
    assert.equal(seen.length, 1, 'cached');
    bing.invalidateOrgCache('orgX');
    await bing.getUrlSubmissionQuota('orgX', 'https://a.test/');
    assert.equal(seen.length, 2);

    // Bounded: never more than 500 entries.
    handler = (req, res) => json(res, 200, { d: { DailyQuota: 1, MonthlyQuota: 1 } });
    for (let i = 0; i < 520; i++) await bing.getUrlSubmissionQuota('orgY', `https://s${i}.test/`);
    assert.ok(bing._cache.size <= 500, `cache size ${bing._cache.size}`);
  } finally {
    BingConnection.findOne = origFind;
    bing._cache.clear();
  }
});
