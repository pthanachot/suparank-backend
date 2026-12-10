/**
 * Retest of the Sitemap Crawler report (7 Dec 2026), High and Medium items,
 * against mock copies of the sites the tester used.
 *
 * Every test goes through the REAL stack: the sitemap router with its
 * middleware (auth, workspace role, feature flag, permissions, body
 * validation), the controller, the crawler and an in-memory MongoDB. The
 * crawler fetches over real HTTP from tests/helpers/mockInternet.js, which
 * plays backlinko.com, theverge.com, target.com, a Cloudflare-protected and a
 * DataDome-protected site and the link-only sites (see helpers/mockSites.js).
 * The plan is the seeded Free tier: 2 sitemaps, 100 pages per crawl.
 *
 *   node --test tests/sitemapRetestMock.test.js
 */

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const { seedHttpTenant } = require('./keywords/helpers/httpWorld');
const { createMockInternet, htmlPage, xmlDoc, textDoc, redirectTo, notFoundPage } = require('./helpers/mockInternet');
const mockSites = require('./helpers/mockSites');
const Permission = require('../src/models/Permission');
const FeatureFlag = require('../src/models/FeatureFlag');
const TierConfig = require('../src/models/TierConfig');
const Sitemap = require('../src/models/Sitemap');
const CrawlPage = require('../src/models/CrawlPage');
const Notification = require('../src/models/Notification');
const permissions = require('../src/middleware/permissions');
const tierService = require('../src/services/tierService');
const crawler = require('../src/services/sitemapCrawlerService');

const net = createMockInternet();
const site = {};
let server;
let tagN = 0;

// ─── Harness ─────────────────────────────────────────────────────────────────

function api(method, path, { token, body } = {}) {
  const addr = server.address();
  const payload = body === undefined ? null : JSON.stringify(body);
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(payload); }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: addr.address, port: addr.port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { /* xml / csv */ }
        resolve({ status: res.statusCode, body: json, raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function seedPlatform() {
  const grid = [];
  for (const role of ['owner', 'admin', 'editor', 'viewer', 'client']) {
    for (const action of ['read', 'use', 'manage']) {
      grid.push({ role, resource: 'sitemap', action, allowed: role === 'owner' || role === 'admin' || (role === 'editor' && action !== 'manage') || action === 'read' });
    }
  }
  await Permission.insertMany(grid);
  await FeatureFlag.create({ key: 'sitemap', displayName: 'Sitemap', enabled: true, implemented: true });
  await TierConfig.create({ tier: 'free', displayName: 'Free', maxSitemaps: 2, maxCrawlPages: 100 });
  permissions.clearPermissionCache();
  tierService.clearTierCache();
}

/** A fresh owner + workspace on the Free plan. */
async function tenant() {
  const t = await seedHttpTenant(`Sm${tagN++}`);
  return { token: t.token, wn: t.ws.workspaceNumber, ws: t.ws, orgId: t.orgId, userId: t.userId };
}

const base = (t) => `/api/workspace/${t.wn}/sitemaps`;
const add = (t, url, extra = {}) => api('POST', base(t), { token: t.token, body: { url, ...extra } });
const get = (t, id) => api('GET', `${base(t)}/${id}`, { token: t.token });
const list = (t) => api('GET', base(t), { token: t.token });
const pages = (t, id, q = '') => api('GET', `${base(t)}/${id}/pages?limit=500${q}`, { token: t.token });
const crawl = (t, id) => api('POST', `${base(t)}/${id}/crawl`, { token: t.token });
const exportFile = (t, id, q = '') => api('GET', `${base(t)}/${id}/export${q}`, { token: t.token });

async function waitIdle(t, id, { timeoutMs = 90000 } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const r = await get(t, id);
    const s = r.body && r.body.sitemap;
    if (!s) throw new Error(`sitemap ${id}: HTTP ${r.status}`);
    if (!['crawling', 'queued'].includes(s.crawlStatus)) return s;
    if (Date.now() > end) throw new Error(`crawl of ${s.url} still ${s.crawlStatus}`);
    await new Promise((res) => setTimeout(res, 40));
  }
}

/** No crawl may still run when the test ends (the next test clears the DB). */
async function settle() {
  const end = Date.now() + 90000;
  while (await Sitemap.exists({ crawlStatus: { $in: ['crawling', 'queued'] } })) {
    if (Date.now() > end) throw new Error('a crawl never finished');
    await new Promise((res) => setTimeout(res, 40));
  }
}

async function addAndCrawl(t, url, extra) {
  const r = await add(t, url, extra);
  assert.equal(r.status, 201, `add ${url}: ${r.status} ${r.raw.slice(0, 300)}`);
  const s = await waitIdle(t, r.body.sitemap._id);
  const p = await pages(t, s._id);
  assert.equal(p.status, 200);
  return { s, rows: p.body.pages, counts: p.body.counts, id: s._id };
}

const pathOf = (u) => { const x = new URL(u); return `${x.pathname}${x.search}`; };

// ─── Lifecycle ───────────────────────────────────────────────────────────────

before(async () => {
  await connect();
  await require('../src/services/orgLock').OrgLock.init(); // the unique index the locks rely on
  Object.assign(site, {
    backlinko: mockSites.backlinko(),
    suparank: mockSites.suparank(),
    verge: mockSites.theverge(),
    target: mockSites.target(),
    bkk: mockSites.bangkokbiznews(),
    g2: mockSites.g2(),
    pg: mockSites.paulgraham(),
    danluu: mockSites.danluu(),
    cern: mockSites.cern(),
    example: mockSites.example(),
    httpbin: mockSites.httpbin(),
    shop: mockSites.shop(),
    mixed: (() => { const m = mockSites.bangkokbiznews({ homepageOpen: true }); return m; })(),
  });
  for (const key of Object.keys(site)) {
    if (key === 'mixed') continue;
    for (const h of site[key].hosts) net.site(h, site[key].handler);
  }
  // The mixed Cloudflare case (home page open, articles challenged) on its own hosts.
  for (const [h, real] of [['www.bkk-mixed.co.th', 'www.bangkokbiznews.com'], ['image.bkk-mixed.co.th', 'image.bangkokbiznews.com']]) {
    net.site(h, async (req) => {
      const out = await site.mixed.handler({ ...req, host: real });
      if (out && typeof out.body === 'string') out.body = out.body.replace(/bangkokbiznews\.com/g, 'bkk-mixed.co.th');
      if (out && out.headers && out.headers.location) out.headers.location = out.headers.location.replace(/bangkokbiznews\.com/g, 'bkk-mixed.co.th');
      return out;
    });
  }
  for (const h of ['a-site.test', 'b-site.test', 'c-site.test', 'd-site.test', 'fail.test']) {
    net.site(h, mockSites.simpleSite(h, { pages: 6 }).handler);
  }
  // Slow sites: each crawl takes about a second, so a second request finds
  // the first crawl still running (as on the real sites).
  for (const h of ['queue-one.test', 'queue-two.test', 'queue-three.test', 'sched-one.test', 'sched-two.test']) {
    net.site(h, mockSites.simpleSite(h, { pages: 12, pageDelayMs: 300 }).handler);
  }
  net.site('down.test', () => ({ status: 500, headers: { 'content-type': 'text/html' }, body: '<title>Error</title>' }));

  // Other bot-protection vendors, answering on the home page as they do.
  const vendorPage = (h, out) => net.site(h, ({ path }) => (path === '/robots.txt' ? textDoc('User-agent: *\nAllow: /\n') : out()));
  vendorPage('akamai.test', () => ({ status: 403, headers: { 'content-type': 'text/html', server: 'AkamaiGHost', 'mime-version': '1.0' }, body: '<HTML><HEAD>\n<TITLE>Access Denied</TITLE>\n</HEAD><BODY>\n<H1>Access Denied</H1>\n \nYou don\'t have permission to access "http&#58;&#47;&#47;akamai&#46;test&#47;" on this server.<P>\nReference&#32;&#35;18&#46;2f3c1002&#46;1733650000&#46;5a1b2c\n<P>https&#58;&#47;&#47;errors&#46;edgesuite&#46;net&#47;18&#46;2f3c1002</P>\n</BODY>\n</HTML>' }));
  vendorPage('px.test', () => ({ status: 403, headers: { 'content-type': 'text/html' }, body: '<!DOCTYPE html><html lang="en"><head><title>Access to this page has been denied.</title></head><body><div id="px-captcha"></div><p>Press &amp; Hold to confirm you are a human (and not a bot).</p><script>window._pxAppId = \'PXu6b0qd2S\';</script></body></html>' }));
  vendorPage('imperva.test', () => ({ status: 200, headers: { 'content-type': 'text/html', 'x-iinfo': '9-12345678-0 0NNN RT(1733650000 0) q(0 -1 -1 -1) r(0 -1)' }, body: '<html style="height:100%"><head><META NAME="ROBOTS" CONTENT="NOINDEX, NOFOLLOW"></head><body style="margin:0px;height:100%"><iframe id="main-iframe" src="/_Incapsula_Resource?CWUDNSAI=24" frameborder=0 width="100%" height="100%">Request unsuccessful. Incapsula incident ID: 1234000560012345678-123456789012345678</iframe></body></html>' }));
  vendorPage('awswaf.test', () => ({ status: 202, headers: { 'content-type': 'text/html', 'x-amzn-waf-action': 'challenge' }, body: '<!DOCTYPE html><html lang="en"><head><title></title><script src="https://abc.token.awswaf.com/abc/challenge.js"></script></head><body><div id="challenge-container"></div><noscript>JavaScript is disabled</noscript></body></html>' }));
  vendorPage('cfblock.test', () => ({ status: 403, headers: { 'content-type': 'text/html; charset=UTF-8', server: 'cloudflare', 'cf-ray': '8f1b2c3d4e5f6a7b-SIN' }, body: '<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body><h1 data-translate="block_headline">Sorry, you have been blocked</h1><h2>You are unable to access cfblock.test</h2><div class="cf-error-footer">Cloudflare Ray ID: <strong>8f1b2c3d4e5f6a7b</strong></div></body></html>' }));
  vendorPage('cf503.test', () => ({ ...mockSites.cloudflareChallenge(), status: 503 }));
  vendorPage('ratelimit.test', () => ({ status: 429, headers: { 'content-type': 'text/html', 'retry-after': '60' }, body: '<title>Too Many Requests</title>' }));
  // Sucuri: its JavaScript check answers 200; its block page answers 403; an
  // ordinary page behind Sucuri carries its headers too and is NOT blocked.
  const sucuriHeaders = { 'content-type': 'text/html; charset=UTF-8', server: 'Sucuri/Cloudproxy', 'x-sucuri-id': '15016' };
  vendorPage('sucuri.test', () => ({ status: 200, headers: sucuriHeaders, body: "<html><title>You are being redirected...</title>\n<noscript>Javascript is required. Please enable javascript before you are allowed to see this page.</noscript>\n<script>var s={},u,c,U,r,i,l=0,a,e=eval,w=String.fromCharCode,sucuri_cloudproxy_js='',S='Yz0nMicuc3Vic3RyKDAsMSkgKyAnNHNlYycuc3Vic3RyKDAsMSk7';L=S.length;U=0;r='';var A='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';for(u=0;u<64;u++){s[A.charAt(u)]=u;}for(i=0;i<L;i++){c=s[S.charAt(i)];U=(U<<6)+c;l+=6;while(l>=8){((a=(U>>>(l-=8))&0xff)||(i<(L-2)))&&(r+=w(a));}}e(r);</script></html>" }));
  vendorPage('sucuriblock.test', () => ({ status: 403, headers: { ...sucuriHeaders, 'x-sucuri-id': '18013', 'x-sucuri-block': 'BNP005' }, body: '<!DOCTYPE html><html><head><title>Sucuri WebSite Firewall - Access Denied</title></head><body><h2>Access Denied - Sucuri Website Firewall</h2><p>Block reason: Access from your Country was disabled by the administrator.</p></body></html>' }));
  net.site('sucuriok.test', ({ scheme, path }) => {
    if (scheme === 'http') return redirectTo(`https://sucuriok.test${path}`);
    if (path === '/robots.txt') return textDoc('User-agent: *\nAllow: /\n');
    if (path === '/' || path === '/about' || path === '/pricing') {
      const r = htmlPage(mockSites.page({ title: `Sucuri-hosted ${path}`, links: ['/about', '/pricing'], canonical: `https://sucuriok.test${path}` }));
      return { ...r, headers: { ...r.headers, 'x-sucuri-id': '15016', 'x-sucuri-cache': 'HIT', server: 'Sucuri/Cloudproxy' } };
    }
    return notFoundPage();
  });

  // robots.txt variations (S15): a dead Sitemap line next to a working index,
  // and a relative Sitemap line.
  const tinySite = (h, robots, files) => net.site(h, ({ scheme, path }) => {
    const b = `https://${h}`;
    if (scheme === 'http') return redirectTo(`${b}${path}`);
    if (path === '/robots.txt') return textDoc(robots);
    if (files[path]) return xmlDoc(files[path]);
    if (path === '/' || /^\/p\d+$/.test(path)) return htmlPage(mockSites.page({ title: `${h} ${path}`, canonical: `${b}${path}` }));
    return notFoundPage();
  });
  const urls = (h, n) => mockSites.plainUrlset(Array.from({ length: n }, (_, i) => ({ loc: `https://${h}/p${i + 1}`, lastmod: '2026-12-01' })));
  tinySite('deadline.test', 'User-agent: *\nAllow: /\nSitemap: https://deadline.test/sitemap-old.xml\n', { '/sitemap_index.xml': mockSites.plainIndex(['https://deadline.test/posts.xml']), '/posts.xml': urls('deadline.test', 7) });
  tinySite('relative.test', 'User-agent: *\nAllow: /\nSitemap: /sitemap.xml\n', { '/sitemap.xml': urls('relative.test', 5) });

  // A site whose behaviour changes between crawls (S5 / S14 / S3 together).
  site.toggle = { mode: 'ok' };
  net.site('toggle.test', ({ scheme, path }) => {
    const b = 'https://toggle.test';
    if (scheme === 'http') return redirectTo(`${b}${path}`);
    if (path === '/robots.txt') return textDoc(`User-agent: *\nAllow: /\nSitemap: ${b}/sitemap.xml\n`);
    if (site.toggle.mode === 'down') return { status: 502, headers: { 'content-type': 'text/html' }, body: '<title>Bad gateway</title>' };
    if (site.toggle.mode === 'cloudflare' && path !== '/sitemap.xml') return mockSites.cloudflareChallenge();
    if (path === '/sitemap.xml') {
      if (site.toggle.mode === 'sitemap503') return { status: 503, headers: { 'content-type': 'text/html', 'retry-after': '120' }, body: '<title>Service Unavailable</title>' };
      return xmlDoc(mockSites.plainUrlset(Array.from({ length: 12 }, (_, i) => ({ loc: `${b}/doc-${i + 1}`, lastmod: '2026-12-02' }))));
    }
    if (path === '/' || /^\/doc-\d+$/.test(path)) return htmlPage(mockSites.page({ title: `Toggle ${path}`, canonical: `${b}${path}`, links: ['/'] }));
    return notFoundPage();
  });

  // S34: a CDN that serves a 25-hour-old copy of the news sitemap whatever the
  // request headers say (seen live on The Verge: Age 89520), and a fresh one
  // to a URL it has not cached. strictcdn.test refuses unknown query strings.
  const newsSite = (h, { strict = false } = {}) => net.site(h, ({ scheme, path, query }) => {
    const b = `https://${h}`;
    if (scheme === 'http') return redirectTo(`${b}${path}`);
    if (path === '/robots.txt') return textDoc(`User-agent: *\nAllow: /\nSitemap: ${b}/news-sitemap\n`);
    if (path === '/news-sitemap') {
      if (query.has('_sr')) {
        if (strict) return { status: 403, headers: { 'content-type': 'text/html' }, body: '<title>Forbidden</title>' };
        return xmlDoc(mockSites.plainUrlset(Array.from({ length: 6 }, (_, i) => ({ loc: `${b}/story-${6 - i}` }))), { age: '0', 'x-cache': 'MISS' });
      }
      return xmlDoc(mockSites.plainUrlset(Array.from({ length: 4 }, (_, i) => ({ loc: `${b}/story-${4 - i}` }))), { age: '89520', 'x-cache': 'HIT', 'cache-control': 'no-cache, no-store, private, max-age=0' });
    }
    if (path === '/' || /^\/story-\d+$/.test(path)) return htmlPage(mockSites.page({ title: `${h} ${path}`, canonical: `${b}${path}` }));
    return notFoundPage();
  });
  newsSite('cdn.test');
  newsSite('strictcdn.test', { strict: true });
  // Review of the S34 fix. flaky.test: the first `staleHits` plain requests
  // get the 25-hour-old copy, any later plain request a 503; the cache-busted
  // one a fresh copy, or a 503 too when `bustedFails`. ignoreqs.test: a CDN whose
  // cache key ignores the query string, so ?_sr= gets the same old object.
  const flaky = { plainHits: 0, staleHits: 1, bustedFails: false };
  site.flaky = flaky;
  const flakySet = (h, n) => mockSites.plainUrlset(Array.from({ length: n }, (_, i) => ({ loc: `https://${h}/story-${i + 1}` })));
  net.site('flaky.test', ({ path, query }) => {
    if (path === '/robots.txt') return textDoc('User-agent: *\nAllow: /\n');
    if (path === '/news.xml') {
      const unavailable = { status: 503, headers: { 'content-type': 'text/html', 'retry-after': '30' }, body: '<title>Service Unavailable</title>' };
      if (query.has('_sr')) return flaky.bustedFails ? unavailable : xmlDoc(flakySet('flaky.test', 6), { age: '0' });
      flaky.plainHits++;
      return flaky.plainHits <= flaky.staleHits ? xmlDoc(flakySet('flaky.test', 4), { age: '89520' }) : unavailable;
    }
    if (/^\/story-\d+$/.test(path)) return htmlPage(mockSites.page({ title: `flaky ${path}`, canonical: `https://flaky.test${path}` }));
    return notFoundPage();
  });
  net.site('ignoreqs.test', ({ scheme, path }) => {
    if (scheme === 'http') return redirectTo(`https://ignoreqs.test${path}`);
    if (path === '/robots.txt') return textDoc('User-agent: *\nAllow: /\nSitemap: https://ignoreqs.test/sitemap.xml\n');
    if (path === '/sitemap.xml') return xmlDoc(flakySet('ignoreqs.test', 3), { age: '89520', 'x-cache': 'Hit from cloudfront' });
    if (path === '/' || /^\/story-\d+$/.test(path)) return htmlPage(mockSites.page({ title: `ignoreqs ${path}`, canonical: `https://ignoreqs.test${path}` }));
    return notFoundPage();
  });
  // S33: an IDN host, as the crawler sees it after the URL parser (punycode).
  net.site('xn--r8jz45g.jp', ({ path }) => {
    if (path === '/robots.txt') return textDoc('User-agent: *\nAllow: /\n');
    if (path === '/') return htmlPage(mockSites.page({ title: '例え', links: ['/about'] }));
    if (path === '/about') return htmlPage(mockSites.page({ title: '例え about' }));
    return notFoundPage();
  });

  // X-Robots-Tag noindex (S12), an old sitemap of http:// URLs on an https
  // site (S8), and a page that drops the connection (S4).
  net.site('headers.test', ({ scheme, path }) => {
    const b = 'https://headers.test';
    if (scheme === 'http') return redirectTo(`${b}${path}`);
    if (path === '/robots.txt') return textDoc(`User-agent: *\nAllow: /\nSitemap: ${b}/sitemap.xml\n`);
    if (path === '/sitemap.xml') return xmlDoc(mockSites.plainUrlset([
      { loc: 'http://headers.test/old-a', lastmod: '2019-05-01' },
      { loc: 'http://headers.test/old-b', lastmod: '2019-05-02' },
      { loc: `${b}/pdf-page` },
      { loc: `${b}/googlebot-noindex` },
      { loc: `${b}/reset` },
    ]));
    if (path === '/reset') return { destroy: true };
    if (path === '/pdf-page') return htmlPage(mockSites.page({ title: 'PDF landing' }), 200, { 'x-robots-tag': 'noindex, nofollow' });
    if (path === '/googlebot-noindex') return htmlPage(mockSites.page({ title: 'GB', extraHead: '<meta name="googlebot" content="noindex">' }));
    if (path === '/' || path === '/old-a' || path === '/old-b') return htmlPage(mockSites.page({ title: `Headers ${path}`, canonical: `${b}${path}` }));
    return notFoundPage();
  });

  await net.start();
  const app = express();
  app.use(express.json());
  app.use('/api/workspace', require('../src/routes/sitemapRoutes'));
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
}, { timeout: 120000 });

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  await net.stop();
  crawler.__resetTestDeps();
  await disconnect();
});

beforeEach(async () => {
  await clear();
  crawler.__resetTestDeps();
  crawler.__resetCaches();
  crawler.__setTestDeps({ fetchImpl: net.fetchImpl, resolver: net.resolver, delayMs: 0, onMetric: () => {} });
  site.suparank.state.variant = 1;
  site.verge.state.newsCount = 30;
  if (site.toggle) site.toggle.mode = 'ok';
  net.clearLog();
  await seedPlatform();
});

afterEach(async () => {
  await settle();
});

// ─── S1: the sitemap the user entered is the one crawled ────────────────────

test('S1 retest: backlinko.com/page-sitemap.xml checks exactly its 21 URLs and nothing from post-sitemap.xml', async () => {
  const t = await tenant();
  const { s, rows } = await addAndCrawl(t, 'https://backlinko.com/page-sitemap.xml');
  assert.equal(s.crawlStatus, 'completed', s.crawlError);
  assert.equal(s.sourceType, 'sitemap');
  assert.equal(s.crawlStats.mode, 'sitemap');
  const listed = site.backlinko.files['page-sitemap.xml'];
  assert.equal(rows.length, 21, rows.map((r) => r.url).join(' '));
  for (const p of ['/about-backlinko', '/contact', '/hub']) {
    assert.ok(rows.some((r) => pathOf(r.url) === `${p}/`), `${p} is listed`);
  }
  assert.ok(rows.every((r) => r.inSitemap === true));
  assert.ok(rows.every((r) => !/blog-post-/.test(r.url)), 'no post-sitemap URL');
  assert.equal(net.requests({ host: 'backlinko.com', path: '/post-sitemap.xml' }).length, 0, 'post-sitemap.xml never fetched');
  assert.equal(rows.filter((r) => r.fetchStatus === 'ok').length, listed.length);
});

test('S1 retest: a crafted sitemap at a URL with no .xml, served as text/html, is read as a sitemap', async () => {
  const t = await tenant();
  const { s, rows } = await addAndCrawl(t, site.httpbin.crafted);
  assert.equal(s.crawlStatus, 'completed', s.crawlError);
  assert.equal(s.crawlStats.mode, 'sitemap');
  assert.deepEqual(rows.map((r) => pathOf(r.url)).sort(), ['/forms/post', '/html', '/links/3/0']);
  assert.ok(!/Cannot reach|no HTML content/i.test(String(s.crawlError || '')));
  assert.equal(rows.find((r) => pathOf(r.url) === '/html').lastmod, '2026-12-01');
});

// ─── S2: the sitemap's own metadata is kept and exported unchanged ──────────

test('S2 retest: suparank.ai keeps no lastmod, yearly/0.2 and monthly/0.8; Export XML writes only those values', async () => {
  const t = await tenant();
  const { s, rows, id } = await addAndCrawl(t, 'suparank.ai');
  assert.equal(s.crawlStatus, 'completed', s.crawlError);
  const by = Object.fromEntries(rows.map((r) => [pathOf(r.url), r]));
  assert.equal(by['/privacy'].changefreq, 'yearly');
  assert.equal(by['/privacy'].priority, 0.2);
  assert.equal(by['/privacy'].lastmod, null, 'no lastmod in the sitemap: none invented');
  for (const p of ['/alternatives/surfer', '/alternatives/clearscope', '/alternatives/frase', '/alternatives/marketmuse']) {
    assert.equal(by[p].changefreq, 'monthly', p);
    assert.equal(by[p].priority, 0.8, p);
  }
  assert.ok(rows.every((r) => r.lastmod == null), 'no row gets the crawl date as lastmod');
  const x = await exportFile(t, id);
  assert.equal(x.status, 200, x.raw.slice(0, 200));
  assert.equal((x.raw.match(/<lastmod>/g) || []).length, 0, 'no invented lastmod in the export');
  assert.ok(!/<changefreq>weekly<\/changefreq>\s*<priority>0\.5<\/priority>/.test(x.raw), 'no invented weekly / 0.5');
  assert.match(x.raw, /<loc>https:\/\/suparank\.ai\/privacy<\/loc>\s*<changefreq>yearly<\/changefreq>\s*<priority>0\.2<\/priority>/);
});

test('S2 retest: backlinko post dates are stored and exported as the sitemap wrote them', async () => {
  const t = await tenant();
  const { rows, id } = await addAndCrawl(t, 'https://backlinko.com/post-sitemap.xml');
  const ok = rows.filter((r) => r.fetchStatus === 'ok');
  assert.ok(ok.length >= 90, `ok rows ${ok.length}`);
  assert.ok(ok.every((r) => /^20(16|17)-\d\d-\d\dT00:00:00\+00:00$/.test(r.lastmod)), `lastmods: ${ok.slice(0, 3).map((r) => r.lastmod)}`);
  assert.equal(ok.find((r) => pathOf(r.url) === '/blog-post-1/').lastmod, '2016-09-06T00:00:00+00:00', 'exactly the date the sitemap gives');
  assert.ok(ok.every((r) => r.changefreq == null && r.priority == null), 'Yoast writes no changefreq / priority: none invented');
  const x = await exportFile(t, id);
  assert.ok(x.raw.includes('<lastmod>2016-09-'), 'the 2016 dates reach the export');
  assert.ok(!x.raw.includes(`<lastmod>${new Date().toISOString().slice(0, 10)}`), 'no crawl-date lastmod');
  // <image:loc> entries are images of a page, never pages of their own.
  assert.ok(rows.every((r) => !r.url.includes('/wp-content/uploads/')), 'no image URL became a row');
  assert.ok(!x.raw.includes('/wp-content/uploads/'));
});

// ─── S3: truncation is shown and the cap is spread across child sitemaps ────

test('S3 retest: backlinko.com on Free checks 100 of 530, samples every child sitemap, and Export says it is partial', async () => {
  const t = await tenant();
  const { s, rows, id } = await addAndCrawl(t, 'backlinko.com');
  assert.equal(s.crawlStatus, 'completed', s.crawlError);
  const st = s.crawlStats;
  assert.equal(st.maxPages, 100);
  assert.equal(st.checked, 100);
  assert.equal(st.truncated, true);
  assert.equal(st.sitemapUrlCount, 530);
  assert.ok(st.totalDiscovered >= 530, `totalDiscovered ${st.totalDiscovered}`);
  assert.ok(st.discoveredButSkipped >= 430, `skipped ${st.discoveredButSkipped}`);
  // Every child sitemap contributes rows (the old crawler took only post-sitemap.xml).
  for (const [file, paths] of Object.entries(site.backlinko.files)) {
    const keys = new Set(paths.map((p) => (p === '/' ? '/' : `${p}/`)));
    assert.ok(rows.some((r) => keys.has(pathOf(r.url))), `${file} sampled`);
  }
  for (const p of ['/about-backlinko/', '/contact/', '/hub/']) assert.ok(rows.some((r) => pathOf(r.url) === p), `${p} sampled`);
  const x = await exportFile(t, id);
  assert.equal(x.headers['x-export-partial'], '1');
  // 530 listed in the sitemaps, plus what links point to (?p= shortlinks
  // here) that was not checked: "at least" N, never less than the 530.
  // RBR-14: the note is vendor neutral (agencies hand this file to clients).
  const m = x.raw.match(/Partial sitemap: the crawl checked 100 of (at least )?(\d+) URLs \(plan limit of 100 per crawl\)/);
  assert.ok(m, x.raw.slice(0, 300));
  assert.ok(!/SupaRank/i.test(x.raw), 'no vendor name in the exported XML');
  assert.ok(Number(m[2]) >= 530, `of ${m[2]}`);
  assert.equal(Number(x.headers['x-export-count']) + Number(x.headers['x-export-excluded']), rows.filter((r) => r.diffStatus !== 'removed').length);
});

// ─── S4: every error and redirect is a listed row ───────────────────────────

test('S4 retest: the four /introducing-*-hub posts are redirect rows with their /hub/* targets, listed under Errors', async () => {
  const t = await tenant();
  const { rows, counts, id } = await addAndCrawl(t, 'https://backlinko.com/post-sitemap.xml');
  for (const p of site.backlinko.introducing) {
    const r = rows.find((x) => pathOf(x.url) === `${p}/`);
    assert.ok(r, `${p} has a row`);
    assert.equal(r.fetchStatus, 'redirect', p);
    assert.equal(r.statusCode, 301, p);
    assert.match(r.redirectTo, /^https:\/\/backlinko\.com\/hub\/[\w-]+\/$/, p);
    assert.ok(r.errorReason, `${p} has a reason`);
  }
  const e = await pages(t, id, '&filter=errors');
  assert.ok(e.body.pages.length >= 4);
  assert.ok(site.backlinko.introducing.every((p) => e.body.pages.some((r) => pathOf(r.url) === `${p}/`)));
  assert.equal(counts.errors, e.body.total);
});

test('S4 retest: info.cern.ch lists its 22 dead links as 404 rows with the page that links to them', async () => {
  const t = await tenant();
  const { s, rows, counts, id } = await addAndCrawl(t, 'http://info.cern.ch');
  assert.equal(s.crawlStatus, 'completed', s.crawlError);
  const dead = rows.filter((r) => r.fetchStatus === 'error');
  assert.equal(dead.length, 22, dead.map((r) => r.url).join(' '));
  for (const r of dead) {
    assert.equal(r.statusCode, 404, r.url);
    assert.equal(r.errorReason, 'Not found (404)', r.url);
    assert.equal(r.discoveredFrom, 'http://info.cern.ch/hypertext/WWW/TheProject.html', r.url);
  }
  for (const p of ['/WWW/disclaimer.html', '/Help/Webmaster']) assert.ok(dead.some((r) => pathOf(r.url) === p), p);
  assert.equal(counts.errors, 22);
  assert.equal(s.crawlStats.errors, 22);
  const e = await pages(t, id, '&filter=errors');
  assert.equal(e.body.total, 22);
});

// ─── S5: bot protection is reported as Blocked ──────────────────────────────

test('S5 retest: a Cloudflare-challenged site (bangkokbiznews) is Blocked by Cloudflare, never Completed with "Just a moment..."', async () => {
  const t = await tenant();
  const { s, rows } = await addAndCrawl(t, 'bangkokbiznews.com');
  assert.equal(s.crawlStatus, 'blocked', `status ${s.crawlStatus}: ${s.crawlError}`);
  assert.equal(s.blockedBy, 'Cloudflare');
  assert.ok(!rows.some((r) => r.fetchStatus === 'ok' && /Just a moment/i.test(r.title || '')), 'the challenge page is not a page');
  assert.ok(rows.every((r) => r.fetchStatus !== 'ok'));
  assert.ok(/Cloudflare/.test(s.crawlError || ''), s.crawlError);
  assert.ok(/suparank\.ai\/bot|allow/i.test(s.crawlError || ''), `tells how to allow us: ${s.crawlError}`);
  assert.ok(!/JavaScript/i.test(s.crawlError || ''));
});

test('S5 retest: home page open but articles challenged (99 of 100 failing) ends Blocked, not Completed', async () => {
  const t = await tenant();
  const { s, rows } = await addAndCrawl(t, 'https://www.bkk-mixed.co.th');
  assert.equal(s.crawlStatus, 'blocked', `status ${s.crawlStatus}: ${s.crawlError}`);
  assert.equal(s.blockedBy, 'Cloudflare');
  const blocked = rows.filter((r) => r.fetchStatus === 'blocked');
  assert.ok(blocked.length >= 9, `blocked rows ${blocked.length}`);
  assert.ok(s.crawlStats.blocked >= 9);
  assert.ok(rows.length < 100, `stopped early: ${rows.length} rows`);
});

test('S5 retest: g2.com behind DataDome is Blocked by DataDome, not "JavaScript-rendered"', async () => {
  const t = await tenant();
  const { s, rows } = await addAndCrawl(t, 'g2.com');
  assert.equal(s.crawlStatus, 'blocked', `status ${s.crawlStatus}: ${s.crawlError}`);
  assert.equal(s.blockedBy, 'DataDome');
  assert.ok(!/JavaScript-rendered|No internal links/i.test(s.crawlError || ''), s.crawlError);
  assert.ok(/DataDome/.test(s.crawlError || '') && /suparank\.ai\/bot|allow/i.test(s.crawlError || ''), s.crawlError);
  assert.ok(rows.every((r) => r.fetchStatus !== 'ok'), 'the block page is not stored as a page');
  // The block keeps being reported on a re-crawl, and the export is refused or marked partial.
  const x = await exportFile(t, s._id);
  assert.ok(x.status === 400 || x.headers['x-export-partial'] === '1', `export ${x.status}`);
});

test('S11 retest: a start URL that answers 200 with JSON fails with a plain reason, not "Cannot reach"', async () => {
  const t = await tenant();
  const r = await add(t, site.httpbin.json);
  assert.equal(r.status, 201);
  const s = await waitIdle(t, r.body.sitemap._id);
  assert.equal(s.crawlStatus, 'error');
  assert.ok(!/Cannot reach|SSRF|no HTML content/i.test(s.crawlError || ''), s.crawlError);
  assert.match(s.crawlError, /httpbin\.org/);
  assert.match(s.crawlError, /Not an HTML page \(application\/json\)|not a web page/i);
});

// ─── S6: concurrent crawls queue, never drop ────────────────────────────────

function watchOrg(orgId) {
  const seen = { overlap: false, queued: false, idle: false };
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const docs = await Sitemap.find({ organizationId: orgId }).select('crawlStatus').lean();
      if (docs.filter((d) => d.crawlStatus === 'crawling').length > 1) seen.overlap = true;
      if (docs.some((d) => d.crawlStatus === 'queued')) seen.queued = true;
      if (docs.some((d) => d.crawlStatus === 'idle')) seen.idle = true;
    } catch { /* db cleared at the end */ } finally { busy = false; }
  }, 5);
  if (timer.unref) timer.unref();
  return { seen, stop: () => clearInterval(timer) };
}

// What the sites saw: the time window in which each host was being crawled.
// Two windows of one org must never overlap (the real proof of "one crawl at
// a time", whatever the database said meanwhile).
function crawlWindows(hosts, sinceMs) {
  const w = {};
  for (const e of net.log) {
    if (e.at < sinceMs || !hosts.includes(e.host)) continue;
    w[e.host] = w[e.host] || { from: e.at, to: e.at, n: 0 };
    w[e.host].from = Math.min(w[e.host].from, e.at);
    w[e.host].to = Math.max(w[e.host].to, e.at);
    w[e.host].n++;
  }
  return w;
}

function assertNoOverlap(windows) {
  const list = Object.entries(windows).sort((a, b) => a[1].from - b[1].from);
  for (let i = 1; i < list.length; i++) {
    assert.ok(list[i][1].from > list[i - 1][1].to, `${list[i - 1][0]} and ${list[i][0]} were crawled at the same time: ${JSON.stringify(windows)}`);
  }
}

test('S6 retest: two Crawl clicks at once: never "started" twice, the other shows Queued, both finish, never two running', async () => {
  const t = await tenant();
  const one = await addAndCrawl(t, 'https://queue-one.test');
  const two = await addAndCrawl(t, 'https://queue-two.test');
  const before1 = new Date(one.s.lastCrawlAt).getTime();
  const before2 = new Date(two.s.lastCrawlAt).getTime();
  const w = watchOrg(t.orgId);
  const since = Date.now();
  const [r1, r2] = await Promise.all([crawl(t, one.id), crawl(t, two.id)]);
  const started = [r1, r2].filter((r) => r.status === 200 && r.body.status === 'crawling' && r.body.message === 'Crawl started');
  const queued = [r1, r2].filter((r) => r.status === 202 && r.body.status === 'queued' && r.body.message === 'Crawl queued');
  assert.equal(started.length + queued.length, 2, JSON.stringify([r1.body, r2.body]));
  assert.ok(started.length <= 1, 'never two "Crawl started" for one org');
  assert.ok(queued.length >= 1, 'the other one is answered "Crawl queued"');
  // Right after the clicks the list shows one Crawling and one Queued, no Idle.
  const l = await list(t);
  const shown = l.body.sitemaps.map((s) => s.crawlStatus).sort();
  assert.ok(shown.includes('queued') && shown.every((s) => s === 'crawling' || s === 'queued'), `list shows ${shown}`);
  const [a, b] = await Promise.all([waitIdle(t, one.id), waitIdle(t, two.id)]);
  w.stop();
  assert.equal(a.crawlStatus, 'completed');
  assert.equal(b.crawlStatus, 'completed');
  assert.ok(new Date(a.lastCrawlAt).getTime() > before1, 'first re-crawled');
  assert.ok(new Date(b.lastCrawlAt).getTime() > before2, 'second re-crawled (not dropped)');
  assert.equal(w.seen.overlap, false, 'never two crawls of one org at once');
  assert.equal(w.seen.idle, false, 'never Idle while waiting');
  assertNoOverlap(crawlWindows(['queue-one.test', 'queue-two.test'], since));
  // A third click on a queued crawl is refused plainly, not double-queued.
  const again = await Promise.all([crawl(t, one.id), crawl(t, two.id), crawl(t, two.id)]);
  assert.ok(again.some((r) => r.status === 409 && /already (queued|in progress)/i.test(r.body.error)), JSON.stringify(again.map((r) => r.body)));
  await Promise.all([waitIdle(t, one.id), waitIdle(t, two.id)]);
});

test('S6/S7 retest: four adds at once (4-slot plan) all get crawled in turn; none is left "Never crawled"', async () => {
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxSitemaps: 4 } });
  tierService.clearTierCache();
  const t = await tenant();
  const w = watchOrg(t.orgId);
  const since = Date.now();
  const hosts = ['queue-one.test', 'queue-two.test', 'queue-three.test', 'sched-one.test'];
  const res = await Promise.all(hosts.map((h) => add(t, `https://${h}`)));
  assert.deepEqual(res.map((r) => r.status), [201, 201, 201, 201], JSON.stringify(res.map((r) => r.body)));
  const first = res.map((r) => r.body.sitemap.crawlStatus);
  assert.ok(first.every((s) => s === 'crawling' || s === 'queued' || s === 'completed'), `answered ${first}`);
  assert.ok(first.filter((s) => s === 'crawling').length <= 1, `answered ${first}`);
  const done = await Promise.all(res.map((r) => waitIdle(t, r.body.sitemap._id)));
  w.stop();
  assert.ok(done.every((s) => s.crawlStatus === 'completed' && s.lastCrawlAt), JSON.stringify(done.map((s) => [s.url, s.crawlStatus, s.lastCrawlAt])));
  assert.equal(w.seen.overlap, false);
  assert.equal(w.seen.queued, true, 'the waiting ones showed Queued');
  assert.equal(w.seen.idle, false, 'none sat Idle ("Never crawled")');
  // Page fetches only. The add itself fetches "/" once per URL (in parallel)
  // to resolve redirects: that first hit is not part of the crawl.
  const pagesOnly = {};
  for (const h of hosts) {
    const hits = net.log.filter((e) => e.at >= since && e.host === h && /^\/(page-\d+)?$/.test(e.path)).map((e) => e.at).sort((a, b) => a - b);
    pagesOnly[h] = { from: hits[1], to: hits[hits.length - 1], n: hits.length - 1 };
  }
  assertNoOverlap(pagesOnly);
});

test('S6 retest: two weekly crawls due at the same 03:00 run both crawl, one after the other', async () => {
  const t = await tenant();
  const one = await addAndCrawl(t, 'https://sched-one.test');
  const two = await addAndCrawl(t, 'https://sched-two.test');
  const due = new Date(Date.now() - 60000);
  await Sitemap.updateMany({ organizationId: t.orgId }, { $set: { nextCrawlAt: due } });
  const firstAt = [new Date(one.s.lastCrawlAt).getTime(), new Date(two.s.lastCrawlAt).getTime()];
  // The cron reads the due list and starts each one (here: at the same moment).
  await Promise.all([one.id, two.id].map((id) => crawler.crawlSite(id, { maxPages: 100, trigger: 'schedule', dueOnly: true })));
  const [a, b] = await Promise.all([waitIdle(t, one.id), waitIdle(t, two.id)]);
  assert.equal(a.crawlStatus, 'completed');
  assert.equal(b.crawlStatus, 'completed');
  assert.ok(new Date(a.lastCrawlAt).getTime() > firstAt[0], 'first scheduled crawl ran');
  assert.ok(new Date(b.lastCrawlAt).getTime() > firstAt[1], 'second scheduled crawl ran (queued, not dropped)');
  assert.ok(new Date(a.nextCrawlAt).getTime() > Date.now() && new Date(b.nextCrawlAt).getTime() > Date.now(), 'both rescheduled');
});

test('S6 review: oldest first: a Crawl Now while an older crawl waits (nothing running) is queued behind it, and a queued manual crawl stays manual when the scheduler reaches it', async () => {
  const t = await tenant();
  const older = await addAndCrawl(t, 'https://queue-one.test');
  const newer = await addAndCrawl(t, 'https://queue-two.test');
  // The moment between a crawl's end and its drain: one sitemap waits, none runs.
  await Sitemap.updateOne({ _id: older.id }, { $set: { crawlStatus: 'queued', queuedAt: new Date(Date.now() - 5000), queuedTrigger: 'manual' } });
  const since = Date.now();
  const r = await crawl(t, newer.id);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(r.body.status, 'queued');
  await Promise.all([waitIdle(t, older.id), waitIdle(t, newer.id)]);
  const w = crawlWindows(['queue-one.test', 'queue-two.test'], since);
  assert.ok(w['queue-one.test'] && w['queue-two.test'], JSON.stringify(w));
  assert.ok(w['queue-one.test'].to < w['queue-two.test'].from, `the older one ran first: ${JSON.stringify(w)}`);
  // A manual crawl queued behind a running one keeps its trigger when the
  // 03:00 scheduler reaches the same sitemap.
  await Sitemap.updateOne({ _id: newer.id }, { $set: { crawlStatus: 'crawling', crawlHeartbeatAt: new Date(), crawlRunId: 'held-by-test' } });
  await Sitemap.updateOne({ _id: older.id }, { $set: { crawlStatus: 'queued', queuedAt: new Date(), queuedTrigger: 'manual', nextCrawlAt: new Date(Date.now() - 1000) } });
  const out = await crawler.crawlSite(older.id, { maxPages: 100, trigger: 'schedule', dueOnly: true });
  assert.equal(out, null, 'it waits');
  const q = await Sitemap.findById(older.id).lean();
  assert.equal(q.crawlStatus, 'queued');
  assert.equal(q.queuedTrigger, 'manual', 'still a manual crawl: no scheduled-crawl emails');
  await Sitemap.updateOne({ _id: newer.id }, { $set: { crawlStatus: 'completed', crawlRunId: null } });
  await crawler.drainOrgQueue(t.orgId);
  const done = await waitIdle(t, older.id);
  assert.equal(done.crawlStatus, 'completed');
});

// ─── S7: the plan limit holds under parallel adds ───────────────────────────

test('S7 retest: four simultaneous adds on the 2-sitemap Free plan create exactly 2', async () => {
  const t = await tenant();
  const res = await Promise.all(['a-site.test', 'b-site.test', 'c-site.test', 'd-site.test'].map((h) => add(t, `https://${h}`)));
  const codes = res.map((r) => r.status).sort();
  assert.deepEqual(codes, [201, 201, 429, 429], JSON.stringify(res.map((r) => r.body)));
  const refused = res.filter((r) => r.status === 429);
  for (const r of refused) {
    assert.equal(r.body.code, 'QUOTA_EXCEEDED');
    assert.match(r.body.error, /Sitemap limit reached \(2\)\. Upgrade your plan to add more\./);
  }
  const l = await list(t);
  assert.equal(l.body.sitemaps.length, 2);
  assert.equal(await Sitemap.countDocuments({ organizationId: t.orgId }), 2);
});

// ─── S8: redirects are followed and recorded ────────────────────────────────

test('S8 retest: http://www.backlinko.com follows both hops, reads robots.txt and the sitemap there, stores final URLs', async () => {
  const t = await tenant();
  const { s, rows } = await addAndCrawl(t, 'http://www.backlinko.com');
  assert.equal(s.crawlStatus, 'completed', s.crawlError);
  assert.equal(s.crawlStats.sitemapUrlCount, 530, 'the Yoast index behind the redirected robots.txt was used');
  assert.ok(s.crawlStats.diag.seededCount > 0);
  const ok = rows.filter((r) => r.fetchStatus === 'ok');
  assert.ok(ok.length >= 80, `ok rows ${ok.length}`);
  assert.ok(ok.every((r) => r.url.startsWith('https://backlinko.com/')), ok.map((r) => r.url).filter((u) => !u.startsWith('https://backlinko.com/')).join(' '));
  assert.ok(ok.every((r) => r.statusCode === 200));
  // Only the typed start URL may sit on http://www (as a redirect row).
  for (const r of rows.filter((x) => !x.url.startsWith('https://backlinko.com/'))) {
    assert.equal(r.fetchStatus, 'redirect', r.url);
    assert.equal(r.statusCode, 301, r.url);
  }
  assert.ok(net.requests({ host: 'backlinko.com', path: '/robots.txt' }).length >= 1, 'robots.txt read on the final host');
  assert.equal(s.resolvedUrl ? new URL(s.resolvedUrl).host : 'backlinko.com', 'backlinko.com');
});

test('S8/S23 retest: WordPress ?p= shortlinks are redirect rows, never extra pages sharing a title', async () => {
  const t = await tenant();
  const { rows } = await addAndCrawl(t, 'https://backlinko.com/page-sitemap.xml');
  // Sitemap mode follows no links; crawl the site and look at what links found.
  const t2 = await tenant();
  const site2 = await addAndCrawl(t2, 'backlinko.com');
  const all = [...rows, ...site2.rows];
  for (const r of all.filter((x) => /[?&]p=\d+/.test(x.url))) {
    assert.equal(r.fetchStatus, 'redirect', r.url);
    assert.ok(r.redirectTo && !/[?&]p=/.test(r.redirectTo), r.url);
  }
  const titles = new Map();
  for (const r of site2.rows.filter((x) => x.fetchStatus === 'ok')) {
    titles.set(r.title, (titles.get(r.title) || 0) + 1);
  }
  const dupTitles = [...titles].filter(([, n]) => n > 1);
  assert.deepEqual(dupTitles, [], 'no two live pages share a title');
});

// ─── S9 / S11: input rules with plain messages (through the real routes) ────

test('S9/S11 retest: bad addresses are refused at add time with plain messages; good ones are normalized', async () => {
  const t = await tenant();
  const cases = [
    ['ftp://example.com', 400, 'UNSUPPORTED_SCHEME', 'Only http and https addresses can be crawled.'],
    ['mailto:test@example.com', 400, 'UNSUPPORTED_SCHEME', 'Only http and https addresses can be crawled.'],
    ['example', 400, 'INVALID_URL', 'Enter a full domain name, such as example.com.'],
    ['http://127.0.0.1', 400, 'PRIVATE_ADDRESS', 'This address points to a private network, so it cannot be crawled.'],
    ['http://localhost:3000', 400, 'PRIVATE_ADDRESS', 'This address points to a private network, so it cannot be crawled.'],
    ['https://intranet.test', 400, 'PRIVATE_ADDRESS', 'This address points to a private network, so it cannot be crawled.'],
    ['https://no-such-host.test', 400, 'DOMAIN_NOT_FOUND', 'We could not find no-such-host.test. Check the address.'],
  ];
  for (const [url, status, code, msg] of cases) {
    const r = await add(t, url);
    assert.equal(r.status, status, `${url}: ${r.raw}`);
    assert.equal(r.body.code, code, url);
    assert.equal(r.body.error, msg, url);
    assert.ok(!/SSRF|Path `|validation failed|Cannot reach/i.test(r.raw), `${url}: ${r.raw}`);
  }
  // Long label and long URL: the route's validator answers; the field message is plain.
  for (const [body, msg] of [
    [{ url: 'example.com', label: 'x'.repeat(113) }, 'Label must be 100 characters or fewer.'],
    [{ url: 'example.com', label: 'x'.repeat(2000) }, 'Label must be 100 characters or fewer.'],
    [{ url: `https://example.com/${'a'.repeat(2100)}` }, 'The URL must be 2,048 characters or fewer.'],
  ]) {
    const r = await api('POST', base(t), { token: t.token, body });
    assert.equal(r.status, 400);
    const shown = (r.body.issues && r.body.issues[0] && r.body.issues[0].message) || r.body.error;
    assert.equal(shown, msg, JSON.stringify(r.body));
  }
  const ws = await add(t, '   ', {});
  assert.equal(ws.status, 400);
  // Fragment dropped, scheme and host lowercased, whitespace-only label = default label.
  const ok = await add(t, 'HTTPS://Example.COM/#top', { label: '    ' });
  assert.equal(ok.status, 201, ok.raw);
  assert.equal(ok.body.sitemap.url, 'https://example.com');
  assert.equal(ok.body.sitemap.label, 'example.com');
});

// ─── S10: duplicates by normalized and resolved URL ─────────────────────────

test('S10 retest: www, upper-case and http variants of a tracked site are refused as duplicates', async () => {
  const t = await tenant();
  const first = await add(t, 'https://backlinko.com/');
  assert.equal(first.status, 201);
  await waitIdle(t, first.body.sitemap._id);
  for (const v of ['https://www.backlinko.com', 'HTTPS://BACKLINKO.COM', 'http://www.backlinko.com', 'backlinko.com/', 'http://backlinko.com/#x']) {
    const r = await add(t, v);
    assert.equal(r.status, 409, `${v}: ${r.raw}`);
    assert.equal(r.body.code, 'DUPLICATE', v);
    assert.match(r.body.error, /already tracked as "backlinko\.com"/, v);
  }
  assert.equal(await Sitemap.countDocuments({ organizationId: t.orgId }), 1);
});

// ─── S12: noindex shown, filtered and left out of the export ────────────────

test('S12/S3 retest: target.com samples all six indexes; /s/ pages are flagged noindex and left out of Export XML', async () => {
  const t = await tenant();
  const { s, rows, counts, id } = await addAndCrawl(t, 'target.com');
  assert.equal(s.crawlStatus, 'completed', s.crawlError);
  assert.equal(s.crawlStats.checked, 100);
  assert.equal(s.crawlStats.truncated, true);
  const byKind = {};
  for (const r of rows) { const k = pathOf(r.url).split('/')[1]; byKind[k] = (byKind[k] || 0) + 1; }
  for (const k of site.target.kinds) assert.ok(byKind[k] >= 5, `/${k}/ sampled: ${JSON.stringify(byKind)}`);
  assert.ok((byKind.s || 0) <= 25, `not mostly /s/ pages: ${JSON.stringify(byKind)}`);
  const s404 = rows.filter((r) => pathOf(r.url).startsWith('/s/'));
  assert.ok(s404.every((r) => r.noindex === true), 'every /s/ row is noindex');
  assert.ok(rows.filter((r) => !pathOf(r.url).startsWith('/s/') && r.fetchStatus === 'ok').every((r) => r.noindex === false));
  assert.equal(counts.noindex, s404.length);
  const n = await pages(t, id, '&filter=noindex');
  assert.equal(n.body.total, s404.length);
  const x = await exportFile(t, id);
  assert.equal(x.status, 200);
  assert.ok(!x.raw.includes('/s/search-term-'), 'noindex pages are not exported');
  assert.equal(Number(x.headers['x-export-excluded']), s404.length);
  // The real-gzip and gzip-encoded children were read too.
  assert.ok(byKind.p >= 5 && byKind.c >= 5);
});

// ─── S13: in-sitemap vs found by links; CSV ─────────────────────────────────

test('S13 retest: /login and /register are marked "found by links"; scope=sitemap leaves them out; CSV has every row', async () => {
  const t = await tenant();
  const { rows, id } = await addAndCrawl(t, 'suparank.ai');
  const login = rows.find((r) => pathOf(r.url) === '/login');
  const reg = rows.find((r) => pathOf(r.url) === '/register');
  assert.ok(login && reg, 'link-found pages are listed');
  assert.equal(login.inSitemap, false);
  assert.equal(reg.inSitemap, false);
  assert.equal(login.discoveredFrom, 'https://suparank.ai/');
  assert.equal(rows.filter((r) => r.inSitemap).length, 13);
  const links = await pages(t, id, '&source=links');
  assert.deepEqual(links.body.pages.map((r) => pathOf(r.url)).sort(), ['/login', '/register']);
  const all = await exportFile(t, id);
  const sm = await exportFile(t, id, '?scope=sitemap');
  assert.ok(all.raw.includes('https://suparank.ai/login'));
  assert.ok(!sm.raw.includes('https://suparank.ai/login') && !sm.raw.includes('/register'));
  assert.equal((sm.raw.match(/<loc>/g) || []).length, 13);
  const csv = await exportFile(t, id, '?format=csv');
  assert.equal(csv.status, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  const lines = csv.raw.replace(/^﻿/, '').trim().split(/\r\n/);
  assert.equal(lines.length, rows.length + 1, 'header + one line per row');
  for (const col of ['URL', 'Status', 'In sitemap', 'Noindex', 'Canonical', 'Lastmod']) {
    assert.ok(new RegExp(col, 'i').test(lines[0]), `CSV column ${col}: ${lines[0]}`);
  }
});

// ─── S14: change alerts ─────────────────────────────────────────────────────

test('S14 retest: a scheduled re-crawl with a new, a removed and a broken URL alerts in the app and by email', async (t) => {
  const emails = [];
  const emailService = require('../src/utils/emailService');
  t.mock.method(emailService, 'sendEmail', async (opts) => { emails.push(opts); return { ok: true }; });
  const tn = await tenant();
  const { id } = await addAndCrawl(tn, 'suparank.ai');
  assert.equal(await Notification.countDocuments({}), 0, 'the first crawl is the baseline: no alert');
  site.suparank.state.variant = 2;
  await Sitemap.updateOne({ _id: id }, { $set: { nextCrawlAt: new Date(Date.now() - 1000) } });
  await crawler.crawlSite(id, { maxPages: 100, trigger: 'schedule', dueOnly: true });
  const s = await waitIdle(tn, id);
  assert.equal(s.crawlStatus, 'completed', s.crawlError);
  const p = await pages(tn, id);
  const by = Object.fromEntries(p.body.pages.map((r) => [pathOf(r.url), r]));
  assert.equal(by['/alternatives/jasper'].diffStatus, 'new');
  assert.equal(by['/about'].diffStatus, 'removed');
  assert.equal(by['/features'].fetchStatus, 'error');
  const notes = await Notification.find({}).lean();
  assert.equal(notes.length, 1, JSON.stringify(notes));
  assert.equal(notes[0].type, 'sitemap.changes');
  assert.match(notes[0].body, /1 new URL, 1 removed URL, 1 broken URL/);
  assert.equal(notes[0].link, `/workspace/${tn.wn}/sitemap/${id}`);
  // Up to 5 s: the recipient lookup (owner + workspace roles, CRT-1) runs a
  // few DB reads before the send, which a loaded machine can stretch past 1 s.
  for (let i = 0; i < 250 && emails.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(emails.length, 1, 'one email for the scheduled crawl');
  assert.match(emails[0].subject, /suparank\.ai/);
  assert.ok(emails[0].html && emails[0].html.includes('https://suparank.ai/alternatives/jasper'), 'the new URL is in the email');
  assert.ok(emails[0].html.includes('https://suparank.ai/about'), 'the removed URL is in the email');
  // A manual crawl with nothing new: no alert at all.
  await crawl(tn, id);
  await waitIdle(tn, id);
  assert.equal(await Notification.countDocuments({}), 1);
});

// ─── S15: a broken robots.txt Sitemap line does not stop discovery ──────────

test('S15 retest: danluu.com: the template Sitemap line is reported and /sitemap.xml (154 URLs) is used', async () => {
  const t = await tenant();
  const { s, rows } = await addAndCrawl(t, 'danluu.com');
  assert.equal(s.crawlStatus, 'completed', s.crawlError);
  assert.equal(s.crawlStats.sitemapUrlCount, 154);
  assert.ok(s.crawlStats.diag.seededCount > 0);
  assert.ok(s.crawlStats.findings.some((f) => f.includes('{{ site.url }}/sitemap.xml')), JSON.stringify(s.crawlStats.findings));
  assert.equal(s.crawlStats.checked, 100);
  const ok = rows.filter((r) => r.fetchStatus === 'ok');
  assert.ok(ok.length >= 99, `ok rows ${ok.length}; ${rows.filter((r) => r.fetchStatus !== 'ok').map((r) => `${r.url} ${r.fetchStatus} ${r.statusCode}`).slice(0, 5)}`);
  assert.ok(ok.filter((r) => r.url !== 'https://danluu.com/').every((r) => r.url.endsWith('/')), 'trailing-slash URLs kept as listed');
  assert.ok(ok.every((r) => r.inSitemap && r.lastmod), 'lastmod kept');
});

// ─── S17: status and counters stay true ─────────────────────────────────────

test('S17 retest: a failed crawl shows Error with a plain reason and the attempt time; delete frees the slot', async () => {
  const t = await tenant();
  const r = await add(t, 'https://down.test');
  assert.equal(r.status, 201);
  const s = await waitIdle(t, r.body.sitemap._id);
  assert.equal(s.crawlStatus, 'error');
  assert.ok(s.lastAttemptAt, 'last attempt time is shown');
  assert.equal(s.lastCrawlAt, null, 'no successful crawl yet');
  assert.ok(s.crawlError && !/SSRF|TypeError|ECONN|undefined/.test(s.crawlError), s.crawlError);
  const g2 = await add(t, 'g2.com');
  const b = await waitIdle(t, g2.body.sitemap._id);
  assert.equal(b.crawlStatus, 'blocked', 'blocked is its own status, not error');
  const full = await add(t, 'example.com');
  assert.equal(full.status, 429);
  const del = await api('DELETE', `${base(t)}/${s._id}`, { token: t.token });
  assert.equal(del.status, 200);
  assert.equal((await list(t)).body.sitemaps.length, 1);
  const again = await add(t, 'example.com');
  assert.equal(again.status, 201, 'the deleted sitemap no longer counts against the limit');
});

// ─── S19: the table's data ──────────────────────────────────────────────────

test('S19 retest: rows carry H1, meta description, canonical, linked-from and lastmod, and sort by lastmod', async () => {
  const t = await tenant();
  const { rows } = await addAndCrawl(t, 'suparank.ai');
  const pricing = rows.find((r) => pathOf(r.url) === '/pricing');
  assert.equal(pricing.h1, 'SupaRank pricing');
  assert.equal(pricing.title, 'SupaRank pricing');
  assert.equal(pricing.metaDescription, 'SupaRank pricing page.');
  assert.equal(pricing.canonicalUrl, 'https://suparank.ai/pricing');
  assert.equal(pricing.canonicalized, false);
  const t3 = await tenant();
  const b = await addAndCrawl(t3, 'https://backlinko.com/post-sitemap.xml');
  const desc = await pages(t3, b.id, '&sort=lastmod&dir=desc&filter=all');
  const lm = desc.body.pages.map((r) => r.lastmod).filter(Boolean);
  assert.ok(lm.length > 10);
  assert.deepEqual(lm, [...lm].sort().reverse(), 'sorted by lastmod, newest first');
});

// ─── S20: settings ──────────────────────────────────────────────────────────

test('S20 retest: PATCH renames, changes the frequency and the URL; a manual crawl keeps the next scheduled crawl', async () => {
  const t = await tenant();
  const { id, s } = await addAndCrawl(t, 'suparank.ai');
  assert.ok(s.nextCrawlAt, 'weekly by default, next crawl shown');
  const patch = (body) => api('PATCH', `${base(t)}/${id}`, { token: t.token, body });
  const rn = await patch({ label: 'SupaRank marketing site' });
  assert.equal(rn.status, 200, rn.raw);
  assert.equal(rn.body.sitemap.label, 'SupaRank marketing site');
  const daily = await patch({ schedule: 'daily' });
  assert.equal(daily.status, 200);
  const next = new Date(daily.body.sitemap.nextCrawlAt);
  assert.equal(next.getHours(), 3, 'the 03:00 scheduler run');
  assert.ok(next.getTime() - Date.now() <= 36 * 3600 * 1000, 'within a day');
  const bad = await patch({ schedule: 'hourly' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.issues[0].message, 'Choose daily, weekly, monthly or manual crawls.');
  const keep = new Date(daily.body.sitemap.nextCrawlAt).getTime();
  await crawl(t, id);
  const after = await waitIdle(t, id);
  assert.equal(new Date(after.nextCrawlAt).getTime(), keep, 'a manual crawl does not move the schedule');
  const manual = await patch({ schedule: 'manual' });
  assert.equal(manual.body.sitemap.nextCrawlAt, null);
  const moved = await patch({ url: 'https://backlinko.com/page-sitemap.xml' });
  assert.equal(moved.status, 200, moved.raw);
  const done = await waitIdle(t, id);
  assert.equal(done.crawlStatus, 'completed');
  assert.equal(done.label, 'SupaRank marketing site', 'a custom label is kept');
  const p = await pages(t, id);
  assert.equal(p.body.total, 21, 'the new URL was crawled; old rows are gone');
});

// ─── S23: duplicates from link discovery ────────────────────────────────────

test('S23 retest: paulgraham.com lists / once (not also /index.html) and finds essays through the image map', async () => {
  const t = await tenant();
  const { s, rows } = await addAndCrawl(t, 'paulgraham.com');
  assert.equal(s.crawlStatus, 'completed', s.crawlError);
  const paths = rows.map((r) => pathOf(r.url));
  assert.ok(paths.includes('/'), paths.join(' '));
  assert.ok(!paths.includes('/index.html'), 'index.html is the home page, not a second page');
  assert.ok(paths.includes('/articles.html'), 'image-map link followed');
  assert.ok(site.pg.essays.every((e) => paths.includes(`/${e}`)), 'all essays found');
  const titles = rows.filter((r) => r.fetchStatus === 'ok').map((r) => r.title);
  assert.equal(titles.filter((x) => x === 'Paul Graham').length, 1);
});

// ─── S34 (Low, cheap to prove here): fresh sitemap reads ────────────────────

test('S34 retest: The Verge re-crawl finds articles added to the news sitemap; every sitemap read asks for no-cache', async () => {
  const t = await tenant();
  const first = await addAndCrawl(t, 'theverge.com');
  assert.equal(first.s.crawlStatus, 'completed', first.s.crawlError);
  site.verge.state.newsCount = 32; // two new stories published
  const r = await crawl(t, first.id);
  assert.equal(r.status, 200);
  const s = await waitIdle(t, first.id);
  const p = await pages(t, first.id, '&filter=new');
  const fresh = p.body.pages.map((x) => pathOf(x.url));
  assert.ok(fresh.includes(site.verge.article(30)) && fresh.includes(site.verge.article(31)), `new: ${fresh.join(' ')} (${s.crawlStats.newUrls})`);
  // The two new stories pushed two old ones past the 100-page cap: those are
  // still listed, so they are not "removed".
  assert.equal(s.crawlStats.removedUrls, 0, 'nothing still listed is called removed');
  const reads = net.requests({ host: 'www.theverge.com', path: '/sitemaps/google_news' });
  assert.ok(reads.length >= 2);
  assert.ok(reads.every((e) => e.headers['cache-control'] === 'no-cache' && e.headers.pragma === 'no-cache'));
  assert.ok(reads.every((e) => /SupaRankBot\/1\.0; \+https:\/\/suparank\.ai\/bot/.test(e.headers['user-agent'])));
  // News / video extensions: only <loc> makes a row; publication_date is not a lastmod.
  const all = (await pages(t, first.id)).body.pages;
  assert.ok(all.every((r) => !/\/embed\/|vox-cdn/.test(r.url)), 'no video player / content URL became a row');
  const news = all.find((r) => pathOf(r.url) === site.verge.article(31));
  assert.equal(news.lastmod, null, 'news:publication_date is not invented into lastmod');
  assert.ok(all.some((r) => r.lastmod && r.lastmod.startsWith('2026-12-15')), 'monthly sitemap lastmod kept');
  assert.ok(all.every((r) => !pathOf(r.url).startsWith('/search')), 'robots.txt Disallow respected');
});

// ─── Harder variations of the High items ────────────────────────────────────

test('S5 retest: Akamai, PerimeterX, Imperva (200), AWS WAF (202), a Cloudflare block page, a Cloudflare 503 and a 429 are each Blocked with the right name', async () => {
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxSitemaps: 10 } });
  tierService.clearTierCache();
  const t = await tenant();
  const want = {
    'akamai.test': 'Akamai', 'px.test': 'PerimeterX', 'imperva.test': 'Imperva', 'awswaf.test': 'AWS WAF',
    'cfblock.test': 'Cloudflare', 'cf503.test': 'Cloudflare', 'ratelimit.test': 'rate limiting',
  };
  for (const [h, vendor] of Object.entries(want)) {
    const { s, rows } = await addAndCrawl(t, h);
    assert.equal(s.crawlStatus, 'blocked', `${h}: ${s.crawlStatus} ${s.crawlError}`);
    assert.equal(s.blockedBy, vendor, h);
    assert.ok(rows.every((r) => r.fetchStatus !== 'ok'), `${h}: the block page is not a page`);
    assert.ok(s.crawlError && !/JavaScript-rendered|SSRF|undefined|null/.test(s.crawlError), `${h}: ${s.crawlError}`);
  }
});

test('S1 retest: a sitemap index, a real .xml.gz file and an extension-less sitemap URL are each read as that sitemap only', async () => {
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxSitemaps: 10 } });
  tierService.clearTierCache();
  const t = await tenant();
  const idx = await addAndCrawl(t, 'https://backlinko.com/sitemap_index.xml');
  assert.equal(idx.s.crawlStatus, 'completed', idx.s.crawlError);
  assert.equal(idx.s.crawlStats.mode, 'sitemap');
  assert.equal(idx.s.crawlStats.sitemapUrlCount, 530);
  assert.equal(idx.s.crawlStats.checked, 100);
  assert.equal(idx.s.crawlStats.truncated, true);
  assert.ok(idx.rows.every((r) => r.inSitemap), 'sitemap mode follows no links');
  for (const [file, paths] of Object.entries(site.backlinko.files)) {
    const keys = new Set(paths.map((p) => (p === '/' ? '/' : `${p}/`)));
    assert.ok(idx.rows.some((r) => keys.has(pathOf(r.url))), `${file} sampled`);
  }
  const gz = await addAndCrawl(t, 'https://www.target.com/p/sitemap_p_1.xml.gz');
  assert.equal(gz.s.crawlStatus, 'completed', gz.s.crawlError);
  assert.equal(gz.s.crawlStats.mode, 'sitemap');
  assert.equal(gz.rows.length, 100);
  assert.ok(gz.rows.every((r) => pathOf(r.url).startsWith('/p/')));
  assert.equal(gz.s.crawlStats.truncated, true);
  const news = await addAndCrawl(t, 'https://www.theverge.com/sitemaps/google_news');
  assert.equal(news.s.crawlStatus, 'completed', news.s.crawlError);
  assert.equal(news.s.crawlStats.mode, 'sitemap');
  assert.equal(news.rows.length, 30);
  assert.ok(news.rows.every((r) => /^\/(gadgets|tech|news|policy)\/\d+\/story-\d+$/.test(pathOf(r.url))));
});

test('S15 retest: a dead robots.txt Sitemap line falls back to /sitemap_index.xml and says so; a relative Sitemap line still works', async () => {
  const t = await tenant();
  const dead = await addAndCrawl(t, 'deadline.test');
  assert.equal(dead.s.crawlStatus, 'completed', dead.s.crawlError);
  assert.equal(dead.s.crawlStats.sitemapUrlCount, 7);
  const f = dead.s.crawlStats.findings;
  assert.ok(f.some((x) => /sitemap-old\.xml/.test(x) && /404/.test(x)), JSON.stringify(f));
  assert.ok(f.some((x) => /sitemap_index\.xml/.test(x)), JSON.stringify(f));
  assert.equal(dead.rows.filter((r) => r.inSitemap && r.lastmod === '2026-12-01').length, 7);
  const rel = await addAndCrawl(t, 'relative.test');
  assert.equal(rel.s.crawlStatus, 'completed', rel.s.crawlError);
  assert.equal(rel.s.crawlStats.sitemapUrlCount, 5);
  assert.equal(rel.rows.filter((r) => r.inSitemap).length, 5);
});

test('S12/S8/S4 retest: header and googlebot noindex are flagged; http:// sitemap URLs land on their https pages with their lastmod; a dropped connection is a plain error row', async () => {
  const t = await tenant();
  const { s, rows, id } = await addAndCrawl(t, 'headers.test');
  assert.equal(s.crawlStatus, 'completed', s.crawlError);
  const by = Object.fromEntries(rows.map((r) => [r.url, r]));
  assert.equal(by['https://headers.test/pdf-page'].noindex, true, 'X-Robots-Tag: noindex');
  assert.equal(by['https://headers.test/googlebot-noindex'].noindex, true, 'meta googlebot noindex');
  const reset = by['https://headers.test/reset'];
  assert.equal(reset.fetchStatus, 'error');
  assert.match(reset.errorReason, /closed the connection|Could not connect/);
  for (const [p, lm] of [['/old-a', '2019-05-01'], ['/old-b', '2019-05-02']]) {
    const ok = rows.find((r) => r.url === `https://headers.test${p}` && r.fetchStatus === 'ok');
    assert.ok(ok, `${p}: ${rows.map((r) => `${r.url} ${r.fetchStatus}`).join(' | ')}`);
    assert.equal(ok.inSitemap, true, p);
    assert.equal(ok.lastmod, lm, p);
    const hop = rows.find((r) => r.url === `http://headers.test${p}`);
    if (hop) {
      assert.equal(hop.fetchStatus, 'redirect');
      assert.equal(hop.redirectTo, `https://headers.test${p}`);
    }
  }
  const x = await exportFile(t, id);
  assert.ok(!x.raw.includes('pdf-page') && !x.raw.includes('googlebot-noindex') && !x.raw.includes('/reset'));
  assert.ok(!x.raw.includes('http://headers.test/'), 'the export lists the https URLs');
  assert.ok(x.raw.includes('<loc>https://headers.test/old-a</loc>'));
});

// ─── Re-crawls that go wrong must not cry "removed" ─────────────────────────

test('S5/S14 retest: a site that turns on Cloudflare after a good crawl is Blocked, keeps its results and sends no change alert', async (t) => {
  const emails = [];
  const emailService = require('../src/utils/emailService');
  t.mock.method(emailService, 'sendEmail', async (opts) => { emails.push(opts); return { ok: true }; });
  const tn = await tenant();
  const first = await addAndCrawl(tn, 'toggle.test');
  assert.equal(first.s.crawlStatus, 'completed', first.s.crawlError);
  assert.equal(first.rows.length, 13);
  site.toggle.mode = 'cloudflare';
  await Sitemap.updateOne({ _id: first.id }, { $set: { nextCrawlAt: new Date(Date.now() - 1000) } });
  await crawler.crawlSite(first.id, { maxPages: 100, trigger: 'schedule', dueOnly: true });
  const s = await waitIdle(tn, first.id);
  assert.equal(s.crawlStatus, 'blocked');
  assert.equal(s.blockedBy, 'Cloudflare');
  const p = await pages(tn, first.id);
  assert.equal(p.body.counts.removed, 0, 'nothing called removed');
  assert.ok(p.body.pages.filter((r) => r.fetchStatus === 'ok').length >= 12, 'earlier results kept');
  const notes = await Notification.find({}).lean();
  assert.ok(notes.every((n) => n.type !== 'sitemap.changes'), JSON.stringify(notes.map((n) => [n.type, n.body])));
  assert.ok(notes.some((n) => n.type === 'sitemap.crawl_failed' && /Cloudflare/.test(`${n.title} ${n.body}`)), 'the scheduled block is reported in the app');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(emails.length, 0, 'no change email');
});

test('S14/S3 retest: a sitemap that answers 503 on a scheduled re-crawl removes nothing and alerts nothing; a scheduled crawl of a dead site alerts once', async (t) => {
  const emails = [];
  const emailService = require('../src/utils/emailService');
  t.mock.method(emailService, 'sendEmail', async (opts) => { emails.push(opts); return { ok: true }; });
  const tn = await tenant();
  const first = await addAndCrawl(tn, 'toggle.test');
  site.toggle.mode = 'sitemap503';
  await Sitemap.updateOne({ _id: first.id }, { $set: { nextCrawlAt: new Date(Date.now() - 1000) } });
  await crawler.crawlSite(first.id, { maxPages: 100, trigger: 'schedule', dueOnly: true });
  const s = await waitIdle(tn, first.id);
  const p = await pages(tn, first.id);
  assert.equal(p.body.counts.removed, 0, `removed: ${p.body.pages.filter((r) => r.diffStatus === 'removed').map((r) => r.url)}`);
  assert.ok(s.crawlStats.findings.some((f) => /503|could not read/i.test(f)), JSON.stringify(s.crawlStats.findings));
  assert.equal(await Notification.countDocuments({ type: 'sitemap.changes' }), 0);
  site.toggle.mode = 'down';
  await Sitemap.updateOne({ _id: first.id }, { $set: { nextCrawlAt: new Date(Date.now() - 1000) } });
  await crawler.crawlSite(first.id, { maxPages: 100, trigger: 'schedule', dueOnly: true });
  const d = await waitIdle(tn, first.id);
  assert.equal(d.crawlStatus, 'error');
  assert.ok(new Date(d.nextCrawlAt).getTime() > Date.now(), 'a retry is scheduled');
  assert.equal(await Notification.countDocuments({ type: 'sitemap.crawl_failed' }), 1);
  const kept = await pages(tn, first.id);
  assert.equal(kept.body.counts.removed, 0, 'a failed crawl removes nothing');
  assert.ok(kept.body.total >= 13, 'the last good results are still shown');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(emails.length, 0);
  // A queued crawl cannot have its URL changed under it, and the answer is plain.
  site.toggle.mode = 'ok';
  await Sitemap.updateOne({ _id: first.id }, { $set: { crawlStatus: 'queued', queuedAt: new Date() } });
  const patch = await api('PATCH', `${base(tn)}/${first.id}`, { token: tn.token, body: { url: 'https://example.com' } });
  assert.equal(patch.status, 409);
  assert.equal(patch.body.error, 'Wait for the current crawl to finish before changing the URL.');
  await Sitemap.updateOne({ _id: first.id }, { $set: { crawlStatus: 'completed', queuedAt: null } });
});

// ─── S23 / S12: rel=canonical and URL twins ─────────────────────────────────

test('S23 retest: a ?color= twin is flagged as canonicalized and left out of the export; /shoes/ and /index.php are not extra pages', async () => {
  const t = await tenant();
  const { s, rows, id } = await addAndCrawl(t, 'shop.test');
  assert.equal(s.crawlStatus, 'completed', s.crawlError);
  const paths = rows.map((r) => pathOf(r.url)).sort();
  assert.deepEqual(paths, ['/', '/hats', '/shoes', '/shoes?color=red'], paths.join(' '));
  const twin = rows.find((r) => pathOf(r.url) === '/shoes?color=red');
  assert.equal(twin.canonicalized, true);
  assert.equal(twin.canonicalUrl, 'https://shop.test/shoes');
  assert.equal(s.crawlStats.canonicalized, 1);
  const x = await exportFile(t, id);
  assert.ok(!x.raw.includes('color=red'));
  assert.equal(x.headers['x-export-count'], '3');
  assert.equal(x.headers['x-export-excluded'], '1');
});

// ─── Not tested by the tester: paging past 100 rows, other workspaces ──────

test('retest: a 356-row crawl pages cleanly in 100s (no row twice, none missing, a page past the end shows the last)', async () => {
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxCrawlPages: 1000 } });
  tierService.clearTierCache();
  const t = await tenant();
  const { s, id } = await addAndCrawl(t, 'https://backlinko.com/post-sitemap.xml');
  assert.equal(s.crawlStats.truncated, false);
  const seen = new Set();
  let total = 0;
  for (let pg = 1; pg <= 4; pg++) {
    const r = await api('GET', `${base(t)}/${id}/pages?limit=100&page=${pg}`, { token: t.token });
    total = r.body.total;
    assert.equal(r.body.page, pg);
    for (const p of r.body.pages) {
      assert.ok(!seen.has(p.url), `${p.url} twice`);
      seen.add(p.url);
    }
  }
  assert.equal(total, 356, '352 listed + the 4 /hub/ pages the redirects lead to');
  assert.equal(seen.size, total);
  const past = await api('GET', `${base(t)}/${id}/pages?limit=100&page=99`, { token: t.token });
  assert.equal(past.body.page, 4);
  assert.equal(past.body.pages.length, 56);
});

test('retest: another workspace cannot read, crawl, edit, export or delete a sitemap', async () => {
  const a = await tenant();
  const b = await tenant();
  const { id } = await addAndCrawl(a, 'example.com');
  const tries = [
    ['GET', `/api/workspace/${a.wn}/sitemaps/${id}`],
    ['GET', `/api/workspace/${a.wn}/sitemaps`],
    ['GET', `/api/workspace/${b.wn}/sitemaps/${id}`],
    ['GET', `/api/workspace/${b.wn}/sitemaps/${id}/pages`],
    ['GET', `/api/workspace/${b.wn}/sitemaps/${id}/export?format=csv`],
    ['POST', `/api/workspace/${b.wn}/sitemaps/${id}/crawl`],
    ['PATCH', `/api/workspace/${b.wn}/sitemaps/${id}`, { label: 'hijacked' }],
    ['DELETE', `/api/workspace/${b.wn}/sitemaps/${id}`],
  ];
  for (const [method, path, body] of tries) {
    const r = await api(method, path, { token: b.token, body });
    assert.ok(r.status === 403 || r.status === 404, `${method} ${path}: ${r.status} ${r.raw.slice(0, 120)}`);
    assert.ok(!r.raw.includes('example.com'), `${method} ${path} leaks the sitemap`);
  }
  const still = await get(a, id);
  assert.equal(still.body.sitemap.label, 'example.com');
  assert.equal(still.body.sitemap.crawlStatus, 'completed');
  assert.equal((await list(b)).body.sitemaps.length, 0);
});

// ═══ Low items (S24-S34), backend side ══════════════════════════════════════

test('S34 low: a CDN copy 25 hours old is replaced by a fresh one, and the note says the CDN served an old copy', async () => {
  const t = await tenant();
  const { s, rows } = await addAndCrawl(t, 'cdn.test');
  assert.equal(s.crawlStatus, 'completed', s.crawlError);
  const stories = rows.filter((r) => /\/story-\d+$/.test(r.url)).map((r) => pathOf(r.url)).sort();
  assert.deepEqual(stories, ['/story-1', '/story-2', '/story-3', '/story-4', '/story-5', '/story-6'], 'the 2 stories only the fresh copy lists are there');
  assert.ok(s.crawlStats.findings.some((f) => /CDN in front of cdn\.test served a copy of https:\/\/cdn\.test\/news-sitemap that was 25 hours old, so we fetched a fresh copy/.test(f)), JSON.stringify(s.crawlStats.findings));
  const busted = net.requests({ host: 'cdn.test', path: '/news-sitemap' }).filter((e) => /[?&]_sr=\d+/.test(e.search));
  assert.equal(busted.length, 1, 'one extra request, with a cache-busting query string');
  assert.ok(s.crawlStats.sitemapsUsed.every((u) => !u.includes('_sr=')), 'the sitemap is listed by its own address');
  assert.ok(rows.every((r) => !r.url.includes('_sr=')));
});

test('S34 low: entered as a sitemap file, a stale CDN copy is refreshed too; a CDN that refuses the fresh request keeps the old copy and says so', async () => {
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxSitemaps: 10 } });
  tierService.clearTierCache();
  const t = await tenant();
  const direct = await addAndCrawl(t, 'https://cdn.test/news-sitemap');
  assert.equal(direct.s.crawlStats.mode, 'sitemap');
  assert.equal(direct.rows.length, 6, direct.rows.map((r) => r.url).join(' '));
  const strict = await addAndCrawl(t, 'strictcdn.test');
  assert.equal(strict.s.crawlStatus, 'completed', strict.s.crawlError);
  assert.equal(strict.rows.filter((r) => /\/story-\d+$/.test(r.url)).length, 4, 'the old copy is still used');
  assert.ok(strict.s.crawlStats.findings.some((f) => /25 hours old, and we could not get a fresher one/.test(f)), JSON.stringify(strict.s.crawlStats.findings));
  // A copy only a few seconds old is used as is: no extra request.
  net.clearLog();
  const fresh = await addAndCrawl(t, 'suparank.ai');
  assert.equal(fresh.s.crawlStatus, 'completed');
  assert.equal(net.log.filter((e) => /_sr=/.test(e.search)).length, 0);
});

test('S29 low: any two runs can be compared: added, removed and changed status, in either order', async () => {
  const t = await tenant();
  const { id } = await addAndCrawl(t, 'suparank.ai');
  site.suparank.state.variant = 2; // /about removed, /alternatives/jasper added, /features answers 500
  await crawl(t, id);
  const s = await waitIdle(t, id);
  const [newer, older] = s.crawlHistory;
  assert.equal(newer.hasSnapshot, true);
  assert.equal(older.hasSnapshot, true);
  const cmp = (from, to, q = '') => api('GET', `${base(t)}/${id}/compare?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${q}`, { token: t.token });
  const r = await cmp(older.crawledAt, newer.crawledAt);
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.body.from, new Date(older.crawledAt).toISOString());
  assert.equal(r.body.to, new Date(newer.crawledAt).toISOString());
  assert.deepEqual(r.body.added, { total: 1, urls: ['https://suparank.ai/alternatives/jasper'] });
  assert.deepEqual(r.body.removed, { total: 1, urls: ['https://suparank.ai/about'] });
  assert.equal(r.body.changed.total, 1);
  assert.deepEqual(r.body.changed.items[0], { url: 'https://suparank.ai/features', before: { fetchStatus: 'ok', statusCode: 200 }, after: { fetchStatus: 'error', statusCode: 500 } });
  const reversed = await cmp(newer.crawledAt, older.crawledAt);
  assert.deepEqual(reversed.body, r.body, 'order does not matter');
  const capped = await cmp(older.crawledAt, newer.crawledAt, '&limit=1');
  assert.equal(capped.body.limit, 1);
  // Plain refusals.
  assert.equal((await cmp(newer.crawledAt, newer.crawledAt)).body.code, 'BAD_RANGE');
  assert.equal((await cmp('2020-01-01T00:00:00.000Z', newer.crawledAt)).body.code, 'BAD_RANGE');
  assert.equal((await api('GET', `${base(t)}/${id}/compare?from[$gt]=x&to=y`, { token: t.token })).status, 400);
  await Sitemap.updateOne({ _id: id }, { $unset: { 'crawlHistory.1.hasSnapshot': 1 } });
  const legacy = await cmp(older.crawledAt, newer.crawledAt);
  assert.equal(legacy.status, 409);
  assert.equal(legacy.body.code, 'NO_SNAPSHOT');
  assert.equal(legacy.body.error, "This crawl ran before run comparison was added, so it can't be compared.");
  // Another workspace cannot compare it.
  const other = await tenant();
  const foreign = await api('GET', `/api/workspace/${other.wn}/sitemaps/${id}/compare?from=${encodeURIComponent(older.crawledAt)}&to=${encodeURIComponent(newer.crawledAt)}`, { token: other.token });
  assert.equal(foreign.status, 404);
});

test('S29 low: snapshots follow the history: a URL change and a delete remove them', async () => {
  const SitemapRunSnapshot = require('../src/models/SitemapRunSnapshot');
  const t = await tenant();
  const { id } = await addAndCrawl(t, 'example.com');
  await crawl(t, id);
  await waitIdle(t, id);
  assert.equal(await SitemapRunSnapshot.countDocuments({ sitemapId: id }), 2);
  const moved = await api('PATCH', `${base(t)}/${id}`, { token: t.token, body: { url: 'https://httpbin.org/html' } });
  assert.equal(moved.status, 200, moved.raw);
  await waitIdle(t, id);
  assert.equal(await SitemapRunSnapshot.countDocuments({ sitemapId: id }), 1, 'only the run of the new URL');
  await api('DELETE', `${base(t)}/${id}`, { token: t.token });
  assert.equal(await SitemapRunSnapshot.countDocuments({ sitemapId: id }), 0);
});

test('scheduler low: the 03:00 run queues every due sitemap in MongoDB, runs one per organization at a time, and skips manual and not-due ones', async () => {
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxSitemaps: 10 } });
  tierService.clearTierCache();
  const a = await tenant();
  const b = await tenant();
  const a1 = await addAndCrawl(a, 'https://queue-one.test');
  const a2 = await addAndCrawl(a, 'https://queue-two.test');
  const b1 = await addAndCrawl(b, 'https://queue-three.test');
  const b2 = await addAndCrawl(b, 'https://sched-one.test');
  const manual = await addAndCrawl(a, 'example.com');
  const later = await addAndCrawl(b, 'suparank.ai');
  const due = new Date(Date.now() - 60000);
  await Sitemap.updateMany({ _id: { $in: [a1.id, a2.id, b1.id, b2.id] } }, { $set: { nextCrawlAt: due } });
  await Sitemap.updateOne({ _id: manual.id }, { $set: { schedule: 'manual', nextCrawlAt: due } });
  await Sitemap.updateOne({ _id: later.id }, { $set: { nextCrawlAt: new Date(Date.now() + 3600000) } });
  const before = Object.fromEntries((await Sitemap.find({}).lean()).map((s) => [String(s._id), new Date(s.lastCrawlAt).getTime()]));
  const wa = watchOrg(a.orgId);
  const wb = watchOrg(b.orgId);
  const out = await crawler.runScheduledCrawls();
  assert.equal(out.queued, 4);
  assert.equal(out.orgs, 2);
  const states = (await Sitemap.find({ _id: { $in: [a1.id, a2.id, b1.id, b2.id] } }).lean()).map((s) => s.crawlStatus).sort();
  assert.deepEqual(states, ['crawling', 'crawling', 'queued', 'queued'], 'one running per organization, the rest stored as queued');
  const done = await Promise.all([[a, a1], [a, a2], [b, b1], [b, b2]].map(([t, x]) => waitIdle(t, x.id)));
  wa.stop();
  wb.stop();
  assert.ok(done.every((s) => s.crawlStatus === 'completed' && new Date(s.lastCrawlAt).getTime() > before[String(s._id)]));
  assert.ok(done.every((s) => new Date(s.nextCrawlAt).getTime() > Date.now()), 'rescheduled');
  assert.equal(wa.seen.overlap || wb.seen.overlap, false);
  const m = await Sitemap.findById(manual.id).lean();
  const l = await Sitemap.findById(later.id).lean();
  assert.equal(new Date(m.lastCrawlAt).getTime(), before[String(manual.id)], 'manual-only: not crawled');
  assert.equal(new Date(l.lastCrawlAt).getTime(), before[String(later.id)], 'not due yet: not crawled');
});

test('scheduler low: a restart in the middle of the 03:00 run loses nothing: the boot sweep resumes the queue', async () => {
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxSitemaps: 10 } });
  tierService.clearTierCache();
  const t = await tenant();
  const x = await addAndCrawl(t, 'https://queue-one.test');
  const y = await addAndCrawl(t, 'https://queue-two.test');
  const z = await addAndCrawl(t, 'https://queue-three.test');
  const first = Object.fromEntries([x, y, z].map((v) => [String(v.id), new Date(v.s.lastCrawlAt).getTime()]));
  // What a process killed mid-run leaves behind: one crawl that stopped
  // beating (the old code never beat at all) and two scheduled crawls queued.
  await Sitemap.updateOne({ _id: x.id }, { $set: { crawlStatus: 'crawling', crawlHeartbeatAt: null, crawlRunId: 'dead-run' } });
  await Sitemap.updateMany({ _id: { $in: [y.id, z.id] } }, { $set: { crawlStatus: 'queued', queuedAt: new Date(), queuedTrigger: 'schedule', queuedPriority: 1, nextCrawlAt: new Date(Date.now() - 60000) } });
  await crawler.sweepStaleCrawls({ legacyDead: true }); // what src/index.js runs at boot
  const [ys, zs] = await Promise.all([waitIdle(t, y.id), waitIdle(t, z.id)]);
  assert.equal(ys.crawlStatus, 'completed');
  assert.equal(zs.crawlStatus, 'completed');
  assert.ok(new Date(ys.lastCrawlAt).getTime() > first[String(y.id)] && new Date(zs.lastCrawlAt).getTime() > first[String(z.id)]);
  const xs = await Sitemap.findById(x.id).lean();
  assert.equal(xs.crawlStatus, 'error', 'the crawl that died is marked, with a retry scheduled');
  assert.ok(new Date(xs.nextCrawlAt).getTime() > Date.now());
});

test('S32 / S33 / S25 low: a one-page site completes with 1 page; an IDN site keeps a Unicode label; a blank label means the domain', async () => {
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxSitemaps: 10 } });
  tierService.clearTierCache();
  const t = await tenant();
  const one = await addAndCrawl(t, 'example.com');
  assert.equal(one.s.crawlStatus, 'completed', one.s.crawlError);
  assert.equal(one.rows.filter((r) => r.fetchStatus === 'ok').length, 1);
  assert.ok(one.s.crawlStats.findings.some((f) => /We found only the home page/.test(f)));
  const idn = await addAndCrawl(t, 'https://例え.jp', { label: '' });
  assert.equal(idn.s.url, 'https://xn--r8jz45g.jp', 'stored in the form browsers send');
  assert.equal(idn.s.label, '例え.jp', 'the label is the Unicode name');
  assert.equal(idn.s.crawlStatus, 'completed', idn.s.crawlError);
  const blank = await api('PATCH', `${base(t)}/${one.id}`, { token: t.token, body: { label: '   ' } });
  assert.equal(blank.status, 200);
  assert.equal(blank.body.sitemap.label, 'example.com', 'a whitespace-only label falls back to the domain');
  const long = await api('PATCH', `${base(t)}/${one.id}`, { token: t.token, body: { label: 'x'.repeat(101) } });
  assert.equal(long.status, 400);
  assert.equal(long.body.issues[0].message, 'Label must be 100 characters or fewer.');
});

test('S5 low: Sucuri is named: its JavaScript check (200) and its block page (403) are Blocked; an ordinary page behind Sucuri is not', async () => {
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxSitemaps: 10 } });
  tierService.clearTierCache();
  const t = await tenant();
  for (const h of ['sucuri.test', 'sucuriblock.test']) {
    const { s, rows } = await addAndCrawl(t, h);
    assert.equal(s.crawlStatus, 'blocked', `${h}: ${s.crawlStatus} ${s.crawlError}`);
    assert.equal(s.blockedBy, 'Sucuri', h);
    assert.ok(rows.every((r) => r.fetchStatus !== 'ok'), `${h}: the challenge page is not a page`);
    assert.ok(!rows.some((r) => /being redirected/i.test(r.title || '')), 'the challenge title is never stored as a page title');
  }
  const ok = await addAndCrawl(t, 'sucuriok.test');
  assert.equal(ok.s.crawlStatus, 'completed', ok.s.crawlError);
  assert.equal(ok.s.blockedBy, null);
  assert.equal(ok.rows.filter((r) => r.fetchStatus === 'ok').length, 3);
});

test('queue low: a drain that finds the crawl lock jammed by a dead holder tries again, so the new sitemap starts without the per-minute sweep', async () => {
  const { OrgLock } = require('../src/services/orgLock');
  const t = await tenant();
  crawler.__setTestDeps({ crawlLock: { ttlMs: 30000, waitMs: 300 }, drainRetryMs: 400 });
  try {
    // A holder that died while deciding: its lock frees itself in 1.2 s.
    await OrgLock.create({ key: `sitemap-crawl:${t.orgId}`, owner: 'dead-holder', expiresAt: new Date(Date.now() + 1200) });
    const r = await add(t, 'example.com');
    assert.equal(r.status, 201, r.raw);
    assert.equal(r.body.sitemap.crawlStatus, 'queued', 'the first drain could not decide, so it waits in the queue');
    const s = await waitIdle(t, r.body.sitemap._id, { timeoutMs: 15000 });
    assert.equal(s.crawlStatus, 'completed', 'a retry started it (no sweep runs in this test)');
    assert.equal(await OrgLock.countDocuments({ key: `sitemap-crawl:${t.orgId}`, owner: 'dead-holder' }), 0, 'the dead holder\'s lock was taken over');
  } finally {
    crawler.__setTestDeps({ crawlLock: { ttlMs: 30000, waitMs: 20000 }, drainRetryMs: 10000 });
  }
});

// ═══ Review of the Low pass: the 5 findings, as regression tests ═════════════

test('review M1: erasing a workspace or an organization also erases the run snapshots (every URL of the client site)', async () => {
  const SitemapRunSnapshot = require('../src/models/SitemapRunSnapshot');
  const deletion = require('../src/services/deletionService');
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxSitemaps: 10 } });
  tierService.clearTierCache();
  const a = await tenant();
  const one = await addAndCrawl(a, 'example.com');
  const snap = await SitemapRunSnapshot.findOne({ sitemapId: one.id }).lean();
  assert.equal(String(snap.workspaceId), String(a.ws._id), 'the snapshot names its workspace');
  assert.equal(String(snap.organizationId), String(a.orgId), 'and its organization');
  const counts = await deletion.deleteWorkspaceData(a.ws._id);
  assert.equal(counts.sitemapRunSnapshots, 1, JSON.stringify(counts));
  assert.equal(await SitemapRunSnapshot.countDocuments({ sitemapId: one.id }), 0);
  const b = await tenant();
  const two = await addAndCrawl(b, 'suparank.ai');
  await deletion.deleteOrgData(b.orgId);
  assert.equal(await SitemapRunSnapshot.countDocuments({ sitemapId: two.id }), 0);
});

test('review L2: a scheduled crawl that stops being due while it waits (manual-only, or rescheduled) leaves the queue with its old status and message, and is not crawled', async () => {
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxSitemaps: 10 } });
  tierService.clearTierCache();
  const t = await tenant();
  const made = [];
  for (const h of ['https://queue-one.test', 'https://queue-two.test', 'https://queue-three.test']) made.push(await addAndCrawl(t, h));
  const before = {
    [made[0].id]: { crawlStatus: 'blocked', crawlError: 'Cloudflare blocked our crawler on queue-one.test, so these results are incomplete.', blockedBy: 'Cloudflare', crawlProgress: 100 },
    [made[1].id]: { crawlStatus: 'error', crawlError: 'We could not reach queue-two.test. The server took too long to answer.', blockedBy: null, crawlProgress: 0 },
    [made[2].id]: { crawlStatus: 'completed', crawlError: null, blockedBy: null, crawlProgress: 100 },
  };
  for (const [id, set] of Object.entries(before)) await Sitemap.updateOne({ _id: id }, { $set: { ...set, nextCrawlAt: new Date(Date.now() - 60000) } });
  const attempts = Object.fromEntries((await Sitemap.find({}).lean()).map((s) => [String(s._id), new Date(s.lastAttemptAt).getTime()]));
  await crawler.runScheduledCrawls();
  const queued = (await Sitemap.find({ crawlStatus: 'queued' }).lean()).map((s) => String(s._id));
  assert.equal(queued.length, 2, 'one runs, two wait');
  // While they wait: one is made manual-only, the other moved to monthly.
  const toManual = await api('PATCH', `${base(t)}/${queued[0]}`, { token: t.token, body: { schedule: 'manual' } });
  assert.equal(toManual.status, 200, toManual.raw);
  const toMonthly = await api('PATCH', `${base(t)}/${queued[1]}`, { token: t.token, body: { schedule: 'monthly' } });
  assert.equal(toMonthly.status, 200, toMonthly.raw);
  assert.ok(new Date(toMonthly.body.sitemap.nextCrawlAt).getTime() > Date.now(), 'monthly: no longer due');
  await settle();
  for (const id of queued) {
    const s = (await get(t, id)).body.sitemap;
    assert.equal(new Date(s.lastAttemptAt).getTime(), attempts[id], `${s.url}: not crawled`);
    assert.equal(s.crawlStatus, before[id].crawlStatus, `${s.url}: its status is back`);
    assert.equal(s.crawlError, before[id].crawlError, `${s.url}: and its message`);
    assert.equal(s.blockedBy, before[id].blockedBy);
    assert.equal(s.crawlProgress, before[id].crawlProgress);
    assert.equal(s.queuedAt, null);
    assert.equal('queuedFrom' in s, false, 'queue bookkeeping is not sent to the browser');
  }
  const ran = made.map((m) => String(m.id)).find((id) => !queued.includes(id));
  const r = (await get(t, ran)).body.sitemap;
  assert.equal(r.crawlStatus, 'completed');
  assert.ok(new Date(r.lastAttemptAt).getTime() > attempts[ran], 'the one still due ran');
});

test('review L3: a Crawl Now during the 03:00 batch runs right after the crawl that is running, ahead of the rest of the batch', async () => {
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxSitemaps: 10 } });
  tierService.clearTierCache();
  const t = await tenant();
  const batch = [];
  for (const h of ['https://sched-one.test', 'https://sched-two.test', 'https://queue-one.test', 'https://queue-two.test']) batch.push(await addAndCrawl(t, h));
  const click = await addAndCrawl(t, 'https://queue-three.test');
  await Sitemap.updateMany({ _id: { $in: batch.map((b) => b.id) } }, { $set: { nextCrawlAt: new Date(Date.now() - 60000) } });
  const w = watchOrg(t.orgId);
  await crawler.runScheduledCrawls();
  const r = await crawl(t, click.id);
  assert.equal(r.status, 202, r.raw);
  await settle();
  w.stop();
  const order = (await Sitemap.find({ organizationId: t.orgId }).lean())
    .sort((x, y) => new Date(x.lastAttemptAt) - new Date(y.lastAttemptAt))
    .map((s) => String(s._id));
  assert.equal(order[1], String(click.id), 'second: right after the crawl that was running');
  assert.equal(w.seen.overlap, false);
});

test('review L4: a stale sitemap file entered directly is refreshed with one cache-busted request; the copy in hand is kept if that fails', async () => {
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxSitemaps: 10 } });
  tierService.clearTierCache();
  const t = await tenant();
  // Adding the sitemap probes its address once (duplicate check), then the
  // crawl fetches it: both get the old copy. Any third plain request fails.
  Object.assign(site.flaky, { plainHits: 0, staleHits: 2, bustedFails: false });
  const ok = await addAndCrawl(t, 'https://flaky.test/news.xml');
  assert.equal(ok.s.crawlStatus, 'completed', ok.s.crawlError);
  assert.equal(ok.rows.length, 6, 'the fresh copy');
  const plain = net.requests({ host: 'flaky.test', path: '/news.xml' }).filter((e) => !/_sr=/.test(e.search));
  assert.equal(plain.length, 2, 'the probe and the start fetch only: the stale copy is not downloaded again');
  assert.ok(ok.s.crawlStats.findings.some((f) => /25 hours old, so we fetched a fresh copy/.test(f)));
  // Both later requests fail: the 4 stories already in hand are still used.
  Object.assign(site.flaky, { plainHits: 0, staleHits: 1, bustedFails: true });
  net.clearLog();
  await crawl(t, ok.id);
  const kept = await waitIdle(t, ok.id);
  assert.equal(kept.crawlStatus, 'completed', kept.crawlError);
  assert.equal((await pages(t, ok.id)).body.pages.filter((p) => p.diffStatus !== 'removed').length, 4);
  assert.equal(net.requests({ host: 'flaky.test', path: '/news.xml' }).filter((e) => !/_sr=/.test(e.search)).length, 1);
  assert.ok(kept.crawlStats.findings.some((f) => /25 hours old, and we could not get a fresher one/.test(f)), JSON.stringify(kept.crawlStats.findings));
});

test('review L5: a CDN that ignores the query string answers the same old copy: the note never claims a fresh copy', async () => {
  const t = await tenant();
  const { s, rows } = await addAndCrawl(t, 'ignoreqs.test');
  assert.equal(s.crawlStatus, 'completed', s.crawlError);
  assert.equal(rows.filter((r) => /\/story-\d+$/.test(r.url)).length, 3);
  assert.equal(net.requests({ host: 'ignoreqs.test', path: '/sitemap.xml' }).length, 2, 'one plain request, one cache-busted');
  assert.ok(s.crawlStats.findings.some((f) => /25 hours old, and we could not get a fresher one\. New URLs may be missing/.test(f)), JSON.stringify(s.crawlStats.findings));
  assert.ok(!s.crawlStats.findings.some((f) => /fetched a fresh copy/.test(f)));
});
