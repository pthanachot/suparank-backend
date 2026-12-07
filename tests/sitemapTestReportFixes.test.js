/**
 * Sitemap Crawler test report (2026-12-07): S1-S23 regressions. Drives the
 * REAL crawlSite / controller code on in-memory MongoDB, with the network
 * replaced through the crawler's fetch seam (no live sites, no servers).
 *
 *   node --test tests/sitemapTestReportFixes.test.js
 */

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Sitemap = require('../src/models/Sitemap');
const CrawlPage = require('../src/models/CrawlPage');
const crawler = require('../src/services/sitemapCrawlerService');
const tierService = require('../src/services/tierService');
const controller = require('../src/controllers/sitemapController');

const { crawlSite, __setTestDeps, __resetTestDeps, __resetCaches } = crawler;
const oid = () => new mongoose.Types.ObjectId();
const PUBLIC = async () => [{ address: '93.184.216.34', family: 4 }];

function headers(map) {
  const lower = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (n) => lower[String(n).toLowerCase()] ?? null };
}
const html = (body, status = 200, extra = {}) => ({ ok: status >= 200 && status < 300, status, headers: headers({ 'content-type': 'text/html', ...extra }), text: async () => body });
const xml = (body) => ({ ok: true, status: 200, headers: headers({ 'content-type': 'application/xml' }), text: async () => body });
const redirect = (to, status = 301) => ({ ok: false, status, headers: headers({ location: to }), text: async () => '' });
const notFound = () => ({ ok: false, status: 404, headers: headers({ 'content-type': 'text/html' }), text: async () => '<title>404</title>' });
const urlset = (entries) => `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries.map((e) => `<url><loc>${e.loc}</loc>${e.lastmod ? `<lastmod>${e.lastmod}</lastmod>` : ''}${e.changefreq ? `<changefreq>${e.changefreq}</changefreq>` : ''}${e.priority != null ? `<priority>${e.priority}</priority>` : ''}</url>`).join('')}</urlset>`;
const index = (locs) => `<?xml version="1.0"?><sitemapindex>${locs.map((l) => `<sitemap><loc>${l}</loc></sitemap>`).join('')}</sitemapindex>`;

before(async () => { await connect(); }, { timeout: 120000 });
after(async () => { await disconnect(); });
beforeEach(async () => { await clear(); __resetTestDeps(); __resetCaches(); __setTestDeps({ resolver: PUBLIC, delayMs: 0, autoDrain: false, notify: async () => {} }); });
afterEach(() => { __resetTestDeps(); __resetCaches(); });

const rows = (id) => CrawlPage.find({ sitemapId: id }).lean();

// ─── S1: a sitemap file URL is crawled as that sitemap ──────────────────────

test('S1: a sitemap file URL checks only the URLs it lists (not robots.txt sitemaps)', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://blog.test/page-sitemap.xml' });
  const calls = [];
  __setTestDeps({
    fetchImpl: async (url) => {
      calls.push(url);
      if (url === 'https://blog.test/page-sitemap.xml') return xml(urlset([{ loc: 'https://blog.test/about' }, { loc: 'https://blog.test/contact' }]));
      if (url === 'https://blog.test/robots.txt') return html('User-agent: *\nAllow: /\nSitemap: https://blog.test/post-sitemap.xml');
      if (url === 'https://blog.test/post-sitemap.xml') return xml(urlset([{ loc: 'https://blog.test/post-1' }]));
      return html(`<title>${url}</title><a href="/linked">x</a>`);
    },
  });
  await crawlSite(sm._id, { maxPages: 50 });
  const r = await rows(sm._id);
  assert.deepEqual(r.map((p) => p.url).sort(), ['https://blog.test/about', 'https://blog.test/contact']);
  assert.ok(!calls.includes('https://blog.test/post-sitemap.xml'), 'the robots.txt sitemap is not read');
  assert.ok(!calls.includes('https://blog.test/linked'), 'links are not followed in sitemap mode');
  const s = await Sitemap.findById(sm._id).lean();
  assert.equal(s.sourceType, 'sitemap');
  assert.equal(s.crawlStats.mode, 'sitemap');
  assert.equal(s.crawlStatus, 'completed');
});

// ─── S2: source metadata kept, never invented ───────────────────────────────

test('S2: lastmod / changefreq / priority come from the sitemap, null when absent; export writes only those', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://meta.test' });
  __setTestDeps({
    fetchImpl: async (url) => {
      if (url.endsWith('/robots.txt')) return html('User-agent: *\nAllow: /\nSitemap: https://meta.test/sitemap.xml');
      if (url === 'https://meta.test/sitemap.xml') return xml(urlset([
        { loc: 'https://meta.test/privacy', changefreq: 'yearly', priority: 0.2 },
        { loc: 'https://meta.test/post', lastmod: '2016-09-02' },
      ]));
      return html('<title>t</title>');
    },
  });
  await crawlSite(sm._id, { maxPages: 50 });
  const byUrl = Object.fromEntries((await rows(sm._id)).map((p) => [p.url, p]));
  assert.equal(byUrl['https://meta.test/privacy'].changefreq, 'yearly');
  assert.equal(byUrl['https://meta.test/privacy'].priority, 0.2);
  assert.equal(byUrl['https://meta.test/privacy'].lastmod, null, 'no lastmod in the source: none stored');
  assert.equal(byUrl['https://meta.test/post'].lastmod, '2016-09-02');
  assert.equal(byUrl['https://meta.test/'].lastmod, null, 'a page not in the sitemap gets no invented lastmod');
  assert.equal(byUrl['https://meta.test/'].priority, null);
  const out = crawler.generateSitemapXml(Object.values(byUrl));
  assert.ok(!/<lastmod>20\d\d-\d\d-\d\d<\/lastmod>[\s\S]*privacy/.test(out.split('privacy')[0].slice(-200)));
  assert.equal((out.match(/<lastmod>/g) || []).length, 1, 'only the one real lastmod is written');
  assert.ok(!out.includes('<changefreq>weekly'), 'no invented weekly');
});

// ─── S3: truncation counted, cap spread across child sitemaps ───────────────

test('S3: the cap samples every child sitemap and the stats say "N of M"', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://big.test' });
  const posts = Array.from({ length: 40 }, (_, i) => ({ loc: `https://big.test/post-${i}` }));
  const pages = [{ loc: 'https://big.test/about' }, { loc: 'https://big.test/contact' }, { loc: 'https://big.test/hub' }];
  __setTestDeps({
    fetchImpl: async (url) => {
      if (url.endsWith('/robots.txt')) return html('User-agent: *\nAllow: /\nSitemap: https://big.test/sitemap_index.xml');
      if (url === 'https://big.test/sitemap_index.xml') return xml(index(['https://big.test/post-sitemap.xml', 'https://big.test/page-sitemap.xml']));
      if (url === 'https://big.test/post-sitemap.xml') return xml(urlset(posts));
      if (url === 'https://big.test/page-sitemap.xml') return xml(urlset(pages));
      return html('<title>p</title>');
    },
  });
  await crawlSite(sm._id, { maxPages: 10 });
  const urls = (await rows(sm._id)).map((p) => p.url);
  for (const u of ['https://big.test/about', 'https://big.test/contact', 'https://big.test/hub']) assert.ok(urls.includes(u), `${u} sampled`);
  const s = (await Sitemap.findById(sm._id).lean()).crawlStats;
  assert.equal(s.truncated, true);
  assert.equal(s.checked, 10);
  assert.equal(s.sitemapUrlCount, 43);
  assert.ok(s.totalDiscovered >= 43, `totalDiscovered ${s.totalDiscovered}`);
  assert.equal(s.maxPages, 10);
});

// ─── S4 / S8: errors and redirects are rows with reasons ────────────────────

test('S4/S8: 404s and redirects are stored as rows with code, reason, target and source page', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://err.test' });
  __setTestDeps({
    fetchImpl: async (url) => {
      if (url.endsWith('/robots.txt')) return html('User-agent: *\nAllow: /');
      if (url.endsWith('.xml')) return notFound();
      if (url === 'https://err.test/') return html('<title>Home</title><a href="/gone">g</a><a href="/old">o</a>');
      if (url === 'https://err.test/gone') return notFound();
      if (url === 'https://err.test/old') return redirect('https://err.test/new');
      if (url === 'https://err.test/new') return html('<title>New</title>');
      return notFound();
    },
  });
  await crawlSite(sm._id, { maxPages: 20 });
  const byUrl = Object.fromEntries((await rows(sm._id)).map((p) => [p.url, p]));
  assert.equal(byUrl['https://err.test/gone'].fetchStatus, 'error');
  assert.equal(byUrl['https://err.test/gone'].statusCode, 404);
  assert.equal(byUrl['https://err.test/gone'].errorReason, 'Not found (404)');
  assert.equal(byUrl['https://err.test/gone'].discoveredFrom, 'https://err.test/');
  assert.equal(byUrl['https://err.test/old'].fetchStatus, 'redirect');
  assert.equal(byUrl['https://err.test/old'].statusCode, 301, 'the URL keeps its own 301, not the 200 it lands on');
  assert.equal(byUrl['https://err.test/old'].redirectTo, 'https://err.test/new');
  assert.equal(byUrl['https://err.test/new'].fetchStatus, 'ok');
  assert.equal(byUrl['https://err.test/new'].discoveredFrom, 'https://err.test/old');
  const s = (await Sitemap.findById(sm._id).lean()).crawlStats;
  assert.equal(s.errors, 1);
  assert.equal(s.redirects, 1);
  assert.equal(s.totalFound, 2);

  const res = mockRes();
  await controller.getSitemapPages(reqFor(sm, { filter: 'errors' }), res);
  assert.deepEqual(res.body.pages.map((p) => p.url).sort(), ['https://err.test/gone', 'https://err.test/old']);
  assert.equal(res.body.counts.errors, 2);
});

test('S8: the entered URL is followed to its final host, and robots.txt is read there', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'http://www.wp.test' });
  const calls = [];
  __setTestDeps({
    fetchImpl: async (url) => {
      calls.push(url);
      if (url === 'http://www.wp.test/') return redirect('https://www.wp.test/');
      if (url === 'https://www.wp.test/') return redirect('https://wp.test/');
      if (url === 'https://wp.test/robots.txt') return html('User-agent: *\nAllow: /\nSitemap: https://wp.test/sitemap_index.xml');
      if (url === 'https://wp.test/sitemap_index.xml') return xml(index(['https://wp.test/post-sitemap.xml']));
      if (url === 'https://wp.test/post-sitemap.xml') return xml(urlset([{ loc: 'https://wp.test/a' }]));
      if (url === 'https://wp.test/') return html('<title>Home</title><a href="https://wp.test/?p=12">s</a>');
      if (url === 'https://wp.test/?p=12') return redirect('https://wp.test/a');
      return html('<title>A</title>');
    },
  });
  await crawlSite(sm._id, { maxPages: 20 });
  const s = await Sitemap.findById(sm._id).lean();
  assert.equal(s.resolvedUrl, 'https://wp.test/');
  assert.equal(s.crawlStats.sitemapUrlCount, 1, 'the sitemap on the final host was used (seededCount 0 before)');
  const byUrl = Object.fromEntries((await rows(sm._id)).map((p) => [p.url, p]));
  assert.ok(!Object.keys(byUrl).some((u) => u.startsWith('http://www.')), 'nothing stored on the entered host');
  assert.equal(byUrl['https://wp.test/?p=12'].fetchStatus, 'redirect', 'the ?p= shortlink is a redirect, not a duplicate page');
  assert.equal(Object.values(byUrl).filter((p) => p.title === 'Home').length, 1, 'one row with the homepage title');
});

// ─── S5: bot protection ─────────────────────────────────────────────────────

test('S5: a Cloudflare challenge on the homepage marks the crawl blocked, not completed', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://cf.test' });
  let pageFetches = 0;
  __setTestDeps({
    fetchImpl: async (url) => {
      if (url.endsWith('/robots.txt')) return html('User-agent: *\nAllow: /\nSitemap: https://cf.test/sitemap.xml');
      if (url === 'https://cf.test/sitemap.xml') return xml(urlset(Array.from({ length: 30 }, (_, i) => ({ loc: `https://cf.test/n/${i}` }))));
      pageFetches++;
      return html('<html><head><title>Just a moment...</title></head></html>', 403, { 'cf-mitigated': 'challenge' });
    },
  });
  await crawlSite(sm._id, { maxPages: 100 });
  const s = await Sitemap.findById(sm._id).lean();
  assert.equal(s.crawlStatus, 'blocked');
  assert.equal(s.blockedBy, 'Cloudflare');
  assert.match(s.crawlError, /Cloudflare blocked our crawler/);
  assert.equal(pageFetches, 1, 'stops after the blocked homepage instead of hitting 30 more URLs');
});

test('S5: a DataDome 403 on the homepage is "blocked", not "JavaScript-rendered"', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://dd.test' });
  __setTestDeps({
    fetchImpl: async (url) => {
      if (url.endsWith('/robots.txt')) return html('', 403);
      if (url.endsWith('.xml')) return html('', 403);
      return html('<html><script src="https://ct.captcha-delivery.com/c.js"></script></html>', 403);
    },
  });
  await crawlSite(sm._id, { maxPages: 100 });
  const s = await Sitemap.findById(sm._id).lean();
  assert.equal(s.crawlStatus, 'blocked');
  assert.equal(s.blockedBy, 'DataDome');
  assert.doesNotMatch(s.crawlError, /JavaScript/);
});

// ─── S15: broken robots.txt Sitemap line ────────────────────────────────────

test('S15: a template Sitemap line in robots.txt is reported and /sitemap.xml is used', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://dl.test' });
  __setTestDeps({
    fetchImpl: async (url) => {
      if (url.endsWith('/robots.txt')) return html('User-agent: *\nAllow: /\nSitemap: {{ site.url }}/sitemap.xml');
      if (url === 'https://dl.test/sitemap.xml') return xml(urlset([{ loc: 'https://dl.test/essay', lastmod: '2024-01-01' }]));
      return html('<title>x</title>');
    },
  });
  await crawlSite(sm._id, { maxPages: 20 });
  const s = await Sitemap.findById(sm._id).lean();
  assert.equal(s.crawlStats.sitemapUrlCount, 1);
  assert.ok(s.crawlStats.findings.some((f) => f.includes('{{ site.url }}/sitemap.xml')), JSON.stringify(s.crawlStats.findings));
  assert.ok(s.crawlStats.findings.some((f) => f.includes('https://dl.test/sitemap.xml')));
});

// ─── S12 / S13 / S23: export, noindex, canonical ────────────────────────────

test('S12/S13/S23: XML export leaves out noindex, canonicalized, redirect and error rows; scope=sitemap keeps only sitemap URLs; CSV has every row', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://ex.test' });
  __setTestDeps({
    fetchImpl: async (url) => {
      if (url.endsWith('/robots.txt')) return html('User-agent: *\nAllow: /\nSitemap: https://ex.test/sitemap.xml');
      if (url === 'https://ex.test/sitemap.xml') return xml(urlset([{ loc: 'https://ex.test/keep' }, { loc: 'https://ex.test/hidden' }]));
      if (url === 'https://ex.test/') return html('<title>Home</title><a href="/login">l</a><a href="/index.html">i</a><a href="/dup">d</a>');
      if (url === 'https://ex.test/hidden') return html('<meta name="robots" content="noindex, follow"><title>h</title>');
      if (url === 'https://ex.test/dup') return html('<link rel="canonical" href="https://ex.test/keep"><title>d</title>');
      if (url === 'https://ex.test/index.html') throw new Error('index.html must be collapsed to /');
      return html('<title>p</title>');
    },
  });
  await crawlSite(sm._id, { maxPages: 20 });
  const byUrl = Object.fromEntries((await rows(sm._id)).map((p) => [p.url, p]));
  assert.equal(byUrl['https://ex.test/hidden'].noindex, true);
  assert.equal(byUrl['https://ex.test/dup'].canonicalized, true);
  assert.equal(byUrl['https://ex.test/dup'].canonicalUrl, 'https://ex.test/keep');
  assert.equal(byUrl['https://ex.test/login'].inSitemap, false);
  assert.equal(byUrl['https://ex.test/keep'].inSitemap, true);

  let res = mockRes();
  await controller.exportXml(reqFor(sm, { format: 'xml', scope: 'all' }), res);
  assert.ok(res.text.includes('<loc>https://ex.test/keep</loc>'));
  assert.ok(!res.text.includes('/hidden<'), 'noindex left out');
  assert.ok(!res.text.includes('/dup<'), 'canonicalized left out');
  assert.ok(res.text.includes('/login<'), 'scope=all keeps pages found by links');

  res = mockRes();
  await controller.exportXml(reqFor(sm, { format: 'xml', scope: 'sitemap' }), res);
  assert.ok(!res.text.includes('/login<'), 'scope=sitemap drops pages that are not in the sitemap');

  res = mockRes();
  await controller.exportXml(reqFor(sm, { format: 'csv' }), res);
  assert.equal(res.headers['Content-Type'], 'text/csv; charset=utf-8');
  assert.ok(res.text.includes('https://ex.test/hidden'), 'CSV has every row');
  assert.ok(res.text.split('\r\n')[0].includes('Meta description'));
});

// ─── S7 / S9 / S10 / S11: add flow ──────────────────────────────────────────

test('S7: four parallel adds on a 2-sitemap plan create exactly 2', async (t) => {
  t.mock.method(tierService, 'getOrgTierConfig', async () => ({ config: { maxSitemaps: 2, maxCrawlPages: 10 } }));
  __setTestDeps({ fetchImpl: async () => html('<title>x</title>') });
  const orgId = oid();
  const ws = { _id: oid(), organizationId: orgId };
  const results = await Promise.all(['a.test', 'b.test', 'c.test', 'd.test'].map(async (host) => {
    const res = mockRes();
    await controller.createSitemap({ body: { url: `https://${host}` }, workspace: ws, params: {} }, res);
    return res.statusCode;
  }));
  assert.equal(await Sitemap.countDocuments({ organizationId: orgId }), 2, `statuses ${results}`);
  assert.equal(results.filter((c) => c === 201).length, 2);
  assert.equal(results.filter((c) => c === 429).length, 2);
});

test('S10/S9/S11: www, case and redirect variants are duplicates; bad input gets a plain message', async (t) => {
  t.mock.method(tierService, 'getOrgTierConfig', async () => ({ config: { maxSitemaps: 10, maxCrawlPages: 10 } }));
  __setTestDeps({
    fetchImpl: async (url) => (url.startsWith('https://www.back.test') ? redirect('https://back.test/') : html('<title>x</title>')),
  });
  const ws = { _id: oid(), organizationId: oid() };
  const add = async (url, label) => { const res = mockRes(); await controller.createSitemap({ body: { url, label }, workspace: ws, params: {} }, res); return res; };
  assert.equal((await add('https://back.test/')).statusCode, 201);
  for (const v of ['https://www.back.test', 'HTTPS://BACK.TEST', 'http://back.test']) {
    const r = await add(v);
    assert.equal(r.statusCode, 409, v);
    assert.equal(r.body.code, 'DUPLICATE');
  }
  const ftp = await add('ftp://example.com');
  assert.equal(ftp.statusCode, 400);
  assert.equal(ftp.body.error, 'Only http and https addresses can be crawled.');
  const local = await add('http://127.0.0.1');
  assert.equal(local.body.code, 'PRIVATE_ADDRESS');
  const bare = await add('example');
  assert.equal(bare.body.code, 'INVALID_URL');
  const longLabel = await add('https://label.test', 'x'.repeat(101));
  assert.equal(longLabel.body.error, 'Label must be 100 characters or fewer.');
  assert.ok(![ftp, local, bare, longLabel].some((r) => /SSRF|Path `|validation failed/i.test(r.body.error)));
});

// ─── S20: schedule ──────────────────────────────────────────────────────────

test('S20: a manual crawl keeps the scheduled next crawl; a manual-only schedule has none', async () => {
  const now = 1_800_000_000_000;
  const scheduled = new Date(now + 3 * 24 * 3600 * 1000);
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://sched.test', nextCrawlAt: scheduled });
  __setTestDeps({ now: () => now, fetchImpl: async (url) => (url.endsWith('.xml') || url.endsWith('.txt') ? notFound() : html('<title>h</title><a href="/a">a</a>')) });
  await crawlSite(sm._id, { maxPages: 5, trigger: 'manual' });
  assert.equal(new Date((await Sitemap.findById(sm._id).lean()).nextCrawlAt).getTime(), scheduled.getTime());
  await crawlSite(sm._id, { maxPages: 5, trigger: 'schedule' });
  assert.equal(new Date((await Sitemap.findById(sm._id).lean()).nextCrawlAt).getTime(), crawler.scheduledAfter(now, 7 * 24 * 3600 * 1000).getTime());
  await Sitemap.updateOne({ _id: sm._id }, { $set: { schedule: 'manual' } });
  await crawlSite(sm._id, { maxPages: 5, trigger: 'schedule' });
  assert.equal((await Sitemap.findById(sm._id).lean()).nextCrawlAt, null);
});

// ─── Trace round fixes ──────────────────────────────────────────────────────

test('trace T1/T2/T3 D1: a site that serves /about/ (and 301s /about to it) keeps every page', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://wpslash.test' });
  __setTestDeps({
    fetchImpl: async (url) => {
      const u = new URL(url);
      if (u.pathname === '/robots.txt') return html('User-agent: *\nAllow: /\nSitemap: https://wpslash.test/sitemap.xml');
      if (u.pathname === '/sitemap.xml') return xml(urlset([{ loc: 'https://wpslash.test/about/', lastmod: '2024-02-02' }, { loc: 'https://wpslash.test/blog/' }]));
      if (u.pathname !== '/' && !u.pathname.endsWith('/')) return redirect(`${url}/`);
      if (u.pathname === '/blog/') return html('<title>Blog</title><a href="post-1/">p</a>');
      return html(`<title>${u.pathname}</title>`);
    },
  });
  await crawlSite(sm._id, { maxPages: 20 });
  const byUrl = Object.fromEntries((await rows(sm._id)).map((p) => [p.url, p]));
  assert.equal(byUrl['https://wpslash.test/about/'].fetchStatus, 'ok');
  assert.equal(byUrl['https://wpslash.test/about/'].lastmod, '2024-02-02');
  assert.equal(byUrl['https://wpslash.test/blog/post-1/'].fetchStatus, 'ok', 'relative links resolve against /blog/');
  assert.ok(!Object.values(byUrl).some((p) => p.fetchStatus === 'redirect'), 'no redirect-to-itself rows');
});

test('trace T1 D2: an unreadable sitemap file URL fails with a reason instead of crawling the site', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://typo.test/page-sitmap.xml' });
  const calls = [];
  __setTestDeps({ fetchImpl: async (url) => { calls.push(url); return notFound(); } });
  await crawlSite(sm._id, { maxPages: 20 });
  const s = await Sitemap.findById(sm._id).lean();
  assert.equal(s.crawlStatus, 'error');
  assert.equal(s.sourceType, 'sitemap');
  assert.match(s.crawlError, /We could not read the sitemap file https:\/\/typo\.test\/page-sitmap\.xml\. Not found \(404\)\./);
  assert.ok(!calls.some((u) => u.endsWith('/robots.txt')), 'no whole-site crawl');
});

test('trace T3 D3: a start page disallowed by robots.txt is not crawled', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://private-site.test' });
  const calls = [];
  __setTestDeps({ fetchImpl: async (url) => { calls.push(url); return url.endsWith('/robots.txt') ? html('User-agent: *\nDisallow: /') : html('<title>x</title>'); } });
  await crawlSite(sm._id, { maxPages: 20 });
  const s = await Sitemap.findById(sm._id).lean();
  assert.equal(s.crawlStatus, 'error');
  assert.match(s.crawlError, /robots\.txt on private-site\.test asks crawlers not to visit/);
  assert.deepEqual(calls, ['https://private-site.test/robots.txt']);
});

test('trace T4 D1: the cron calling crawlSite on a sitemap that is already crawling does not run it twice', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://busy.test', crawlStatus: 'crawling' });
  let fetches = 0;
  __setTestDeps({ fetchImpl: async () => { fetches++; return html('<title>x</title>'); } });
  const r = await crawlSite(sm._id, { maxPages: 5, trigger: 'schedule' });
  assert.equal(r, null);
  assert.equal(fetches, 0);
  assert.equal((await Sitemap.findById(sm._id).lean()).crawlStatus, 'crawling');
});

test('trace T4 D2: a schedule changed while the crawl runs is kept', async () => {
  const now = 1_800_000_000_000;
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://sched2.test', schedule: 'manual', nextCrawlAt: null });
  __setTestDeps({
    now: () => now,
    fetchImpl: async (url) => {
      if (url === 'https://sched2.test/') {
        // The user switches Manual only → Daily in Settings mid-crawl.
        await Sitemap.updateOne({ _id: sm._id }, { $set: { schedule: 'daily', nextCrawlAt: new Date(now + 3600000) } });
        return html('<title>h</title><a href="/a">a</a>');
      }
      return url.endsWith('.xml') || url.endsWith('.txt') ? notFound() : html('<title>a</title>');
    },
  });
  await crawlSite(sm._id, { maxPages: 5, trigger: 'initial' });
  const s = await Sitemap.findById(sm._id).lean();
  assert.equal(s.schedule, 'daily');
  assert.equal(new Date(s.nextCrawlAt).getTime(), crawler.scheduledAfter(now, 24 * 3600 * 1000).getTime(), 'the next crawl follows the new daily schedule');
});

test('trace T6 D1 / T1 D3: sort=url&dir=desc sorts descending; legacy rows show no invented metadata', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://sort.test', crawlError: 'Cannot reach sort.test: SSRF: DNS resolution failed: sort.test' });
  await CrawlPage.insertMany([
    { sitemapId: sm._id, url: 'https://sort.test/a', statusCode: 200, diffStatus: 'new', lastmod: '2026-12-07', changefreq: 'weekly', priority: 0.5 },
    { sitemapId: sm._id, url: 'https://sort.test/b', statusCode: 200, diffStatus: 'new', lastmod: '2026-12-07', changefreq: 'weekly', priority: 0.5 },
  ]);
  let res = mockRes();
  await controller.getSitemapPages(reqFor(sm, { sort: 'url', dir: 'desc' }), res);
  assert.deepEqual(res.body.pages.map((p) => p.url), ['https://sort.test/b', 'https://sort.test/a']);
  assert.ok(res.body.pages.every((p) => p.lastmod === null && p.changefreq === null && p.priority === null));
  res = mockRes();
  await controller.getSitemapPages(reqFor(sm, { page: '9' }), res);
  assert.equal(res.body.page, 1, 'a page past the end shows the last page');
  assert.equal(res.body.pages.length, 2);
  res = mockRes();
  await controller.getSitemap(reqFor(sm), res);
  assert.equal(res.body.sitemap.crawlError, 'We could not find sort.test. Check the address.');
});

// ─── Round 2 fixes ──────────────────────────────────────────────────────────

test('R2-C D2: "User-agent: SupaRankBot / Disallow:" allows us even when "*" is disallowed', () => {
  const { parseRobotsTxt, isAllowedByRobots } = crawler._internals;
  const { rules } = parseRobotsTxt('User-agent: *\nDisallow: /\n\nUser-agent: SupaRankBot\nDisallow:\n');
  assert.equal(isAllowedByRobots('/', rules), true);
  const other = parseRobotsTxt('User-agent: *\nDisallow: /\n');
  assert.equal(isAllowedByRobots('/', other.rules), false);
});

test('R2-A D2: a fallback /sitemap.xml that 503s once does not mark its URLs removed or alert', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://fb.test' });
  let down = false;
  const notes = [];
  __setTestDeps({
    notify: async (n) => { notes.push(n.kind); },
    fetchImpl: async (url) => {
      if (url.endsWith('/robots.txt')) return html('User-agent: *\nAllow: /');
      if (url === 'https://fb.test/sitemap.xml') return down ? { ok: false, status: 503, headers: headers({}), text: async () => '' } : xml(urlset([{ loc: 'https://fb.test/a' }, { loc: 'https://fb.test/b' }]));
      if (url.endsWith('.xml')) return notFound();
      return html('<title>x</title><a href="/about">about</a>');
    },
  });
  await crawlSite(sm._id, { maxPages: 20, trigger: 'schedule' });
  await crawlSite(sm._id, { maxPages: 20, trigger: 'schedule' });
  down = true;
  await crawlSite(sm._id, { maxPages: 20, trigger: 'schedule' });
  const s = (await Sitemap.findById(sm._id).lean()).crawlStats;
  assert.equal(s.removedUrls, 0);
  assert.equal(s.partialRead, true);
  assert.ok(s.findings.some((f) => f.includes('URLs it listed before are kept')));
  assert.deepEqual(notes, [], 'no change alert after a partial read');
  const urls = (await rows(sm._id)).map((p) => p.url).sort();
  assert.ok(urls.includes('https://fb.test/a') && urls.includes('https://fb.test/b'));
});

test('R2: a link-less home page plus a sitemap outage keeps the previous results', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://spa.test' });
  let down = false;
  __setTestDeps({
    fetchImpl: async (url) => {
      if (url.endsWith('/robots.txt')) return html('User-agent: *\nAllow: /');
      if (url === 'https://spa.test/sitemap.xml') return down ? { ok: false, status: 503, headers: headers({}), text: async () => '' } : xml(urlset([{ loc: 'https://spa.test/a' }]));
      if (url.endsWith('.xml')) return notFound();
      return html('<title>app</title>');
    },
  });
  await crawlSite(sm._id, { maxPages: 20 });
  down = true;
  await crawlSite(sm._id, { maxPages: 20 });
  const s = await Sitemap.findById(sm._id).lean();
  assert.equal(s.crawlStatus, 'error');
  assert.match(s.crawlError, /Your previous results are kept/);
  assert.ok((await rows(sm._id)).some((p) => p.url === 'https://spa.test/a'), 'rows kept');
});

test('R2-B D6: Crawl Now takes over a dead crawl (no heartbeat for 30 minutes)', async (t) => {
  t.mock.method(tierService, 'getOrgTierConfig', async () => ({ config: { maxSitemaps: 5, maxCrawlPages: 5 } }));
  __setTestDeps({ fetchImpl: async () => html('<title>x</title><a href="/a">a</a>') });
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://dead.test', crawlStatus: 'crawling', crawlHeartbeatAt: new Date(Date.now() - 31 * 60 * 1000) });
  const res = mockRes();
  await controller.triggerCrawl(reqFor(sm), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'crawling');
});

test('R2-B D1: a PATCH answer shows old error text in plain words', async (t) => {
  t.mock.method(tierService, 'getOrgTierConfig', async () => ({ config: { maxSitemaps: 5, maxCrawlPages: 5 } }));
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://ftp.test', crawlStatus: 'error', crawlError: 'Cannot reach ftp: SSRF: DNS resolution failed: ftp' });
  const res = mockRes();
  await controller.updateSitemap({ ...reqFor(sm), body: { label: 'Renamed' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.sitemap.label, 'Renamed');
  assert.equal(res.body.sitemap.crawlError, 'We could not find ftp. Check the address.');
});

// ─── Low items ──────────────────────────────────────────────────────────────

test('S32: a one-page site completes with its one page and a plain note', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://one.test' });
  __setTestDeps({
    fetchImpl: async (url) => {
      if (url.endsWith('/robots.txt')) return notFound();
      if (url.endsWith('.xml')) return notFound();
      return html('<title>Example Domain</title><p>Only page.</p><a href="https://www.iana.org/domains/example">More</a>');
    },
  });
  await crawlSite(sm._id, { maxPages: 20 });
  const s = await Sitemap.findById(sm._id).lean();
  assert.equal(s.crawlStatus, 'completed');
  assert.equal(s.crawlError, null);
  assert.equal(s.crawlStats.totalFound, 1);
  assert.ok(s.crawlStats.findings.some((f) => f.startsWith('We found only the home page.')));
  const r = await rows(sm._id);
  assert.deepEqual(r.map((p) => p.fetchStatus), ['ok']);
});

test('S29: each history entry keeps samples of what that run found', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://hist.test' });
  let list = ['a', 'b', 'c'];
  __setTestDeps({
    fetchImpl: async (url) => {
      if (url.endsWith('/robots.txt')) return html('User-agent: *\nAllow: /');
      if (url === 'https://hist.test/sitemap.xml') return xml(urlset(list.map((x) => ({ loc: `https://hist.test/${x}` }))));
      if (url.endsWith('.xml')) return notFound();
      if (url === 'https://hist.test/broken') return notFound();
      return html('<title>x</title>');
    },
  });
  await crawlSite(sm._id, { maxPages: 20 });
  list = ['a', 'b', 'd', 'broken'];
  await crawlSite(sm._id, { maxPages: 20 });
  const h = (await Sitemap.findById(sm._id).lean()).crawlHistory[0];
  assert.deepEqual(h.newSample.sort(), ['https://hist.test/broken', 'https://hist.test/d']);
  assert.deepEqual(h.removedSample, ['https://hist.test/c']);
  assert.deepEqual(h.errorSample, ['https://hist.test/broken']);
});

test('S33: a punycode label saved by the old code shows in Unicode', () => {
  const { presentSitemap, presentLabel } = controller._internals;
  assert.equal(presentSitemap({ label: 'xn--r8jz45g.jp' }).label, '例え.jp');
  assert.equal(presentLabel('My xn-- notes'), 'My xn-- notes');
  assert.equal(presentLabel('The Verge (news)'), 'The Verge (news)');
});

test('S34: sitemap files are requested with no-cache headers', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://news.test' });
  const seen = [];
  __setTestDeps({
    fetchImpl: async (url, opts = {}) => {
      if (url.endsWith('.xml')) seen.push(opts.headers || {});
      if (url.endsWith('/robots.txt')) return html('User-agent: *\nAllow: /');
      if (url === 'https://news.test/sitemap.xml') return xml(urlset([{ loc: 'https://news.test/a' }]));
      if (url.endsWith('.xml')) return notFound();
      return html('<title>x</title>');
    },
  });
  await crawlSite(sm._id, { maxPages: 5 });
  assert.ok(seen.length > 0);
  for (const h of seen) {
    assert.equal(h['Cache-Control'], 'no-cache');
    assert.equal(h.Pragma, 'no-cache');
  }
});

// ─── Independent review fixes ───────────────────────────────────────────────

test('review: "daily" runs every day at the 03:00 scheduler run, not every other day', () => {
  const day = 24 * 3600 * 1000;
  const at3 = new Date(2026, 11, 8, 3, 0, 0, 0).getTime();
  // A cron-started crawl at 03:00:12 (or late in a long cron loop, 05:40)
  // is next due at 03:00 tomorrow, which the next tick picks up.
  for (const start of [at3 + 12 * 1000, at3 + 160 * 60 * 1000]) {
    const next = crawler.scheduledAfter(start, day).getTime();
    assert.equal(next, at3 + day);
    assert.ok(next <= at3 + day, 'the next 03:00 tick is not missed');
  }
  // Weekly: 7 days later at 03:00.
  assert.equal(crawler.scheduledAfter(at3 + 5000, 7 * day).getTime(), at3 + 7 * day);
  // A first crawl at 14:00 runs at the 03:00 nearest to 14:00 tomorrow.
  assert.equal(crawler.scheduledAfter(at3 + 11 * 3600 * 1000, day).getTime(), at3 + day);
  // The time shown to the user is the run time.
  assert.equal(new Date(crawler.scheduledAfter(at3, day)).getHours(), 3);
});

test('review: a crawl that stopped beating is recovered and its org queue advances', async (t) => {
  t.mock.method(tierService, 'getOrgTierConfig', async () => ({ config: { maxSitemaps: 5, maxCrawlPages: 5 } }));
  const org = oid();
  __setTestDeps({ fetchImpl: async () => html('<title>x</title><a href="/a">a</a>') });
  const dead = await Sitemap.create({ organizationId: org, workspaceId: oid(), url: 'https://dead2.test', crawlStatus: 'crawling', crawlRunId: 'r-dead', crawlHeartbeatAt: new Date(Date.now() - 6 * 60 * 1000) });
  const waiting = await Sitemap.create({ organizationId: org, workspaceId: oid(), url: 'https://wait.test', crawlStatus: 'queued', queuedAt: new Date(), queuedTrigger: 'manual' });
  const live = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://live.test', crawlStatus: 'crawling', crawlRunId: 'r-live', crawlHeartbeatAt: new Date() });
  const n = await crawler.sweepStaleCrawls();
  assert.equal(n, 1);
  const d = await Sitemap.findById(dead._id).lean();
  assert.equal(d.crawlStatus, 'error');
  assert.equal(d.crawlRunId, null);
  assert.match(d.crawlError, /stopped before it finished/);
  assert.equal((await Sitemap.findById(live._id).lean()).crawlStatus, 'crawling', 'a live crawl is left alone');
  await waitFor(async () => ['crawling', 'completed'].includes((await Sitemap.findById(waiting._id).lean()).crawlStatus));
});

test('review: startup recovers crawls claimed by the old code but not live ones', async () => {
  const legacy = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://legacy.test', crawlStatus: 'crawling' });
  const live = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://live2.test', crawlStatus: 'crawling', crawlRunId: 'r1', crawlHeartbeatAt: new Date() });
  await crawler.sweepStaleCrawls({ legacyDead: true });
  assert.equal((await Sitemap.findById(legacy._id).lean()).crawlStatus, 'error');
  assert.equal((await Sitemap.findById(live._id).lean()).crawlStatus, 'crawling');
});

test('review: a run that lost its claim cannot overwrite the newer run', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://fence.test' });
  let release;
  const gate = new Promise((r) => { release = r; });
  __setTestDeps({
    fetchImpl: async (url) => {
      if (url.endsWith('/robots.txt')) return html('User-agent: *\nAllow: /');
      if (url.endsWith('.xml')) return notFound();
      if (url === 'https://fence.test/') { await gate; return html('<title>home</title><a href="/a">a</a>'); }
      return html('<title>x</title>');
    },
  });
  const runA = crawlSite(sm._id, { maxPages: 5, trigger: 'manual' });
  await waitFor(async () => (await Sitemap.findById(sm._id).lean()).crawlStatus === 'crawling');
  // The sweep declared run A dead and a new run took the sitemap.
  await Sitemap.updateOne({ _id: sm._id }, { $set: { crawlRunId: 'run-b', crawlStatus: 'crawling', crawlHeartbeatAt: new Date() } });
  release();
  assert.equal(await runA, null);
  const s = await Sitemap.findById(sm._id).lean();
  assert.equal(s.crawlStatus, 'crawling', 'run B still owns it');
  assert.equal(s.crawlRunId, 'run-b');
  assert.equal(await CrawlPage.countDocuments({ sitemapId: sm._id }), 0, 'run A wrote no rows');
});

test('review: the cron skips a sitemap switched to manual or crawled by hand after it read the due list', async () => {
  const past = new Date(Date.now() - 60 * 1000);
  const manual = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://m.test', schedule: 'manual', nextCrawlAt: null });
  const recrawled = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://r.test', schedule: 'weekly', nextCrawlAt: new Date(Date.now() + 86400000) });
  const due = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://d.test', schedule: 'weekly', nextCrawlAt: past });
  __setTestDeps({ fetchImpl: async (url) => (url.endsWith('.xml') || url.endsWith('.txt') ? notFound() : html('<title>x</title><a href="/a">a</a>')) });
  assert.equal(await crawlSite(manual._id, { maxPages: 5, trigger: 'schedule', dueOnly: true }), null);
  assert.equal(await crawlSite(recrawled._id, { maxPages: 5, trigger: 'schedule', dueOnly: true }), null);
  assert.notEqual(await crawlSite(due._id, { maxPages: 5, trigger: 'schedule', dueOnly: true }), null);
});

test('review: a failed hand-started crawl keeps the scheduled time; a deleted sitemap gets no failure notice', async () => {
  const future = new Date(Date.now() + 3 * 86400000);
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://keep.test', schedule: 'weekly', nextCrawlAt: future });
  __setTestDeps({ fetchImpl: async (url) => (url.endsWith('/robots.txt') ? html('User-agent: *\nDisallow: /') : html('<title>x</title>')) });
  await crawlSite(sm._id, { maxPages: 5, trigger: 'manual' });
  const s = await Sitemap.findById(sm._id).lean();
  assert.equal(s.crawlStatus, 'error');
  assert.equal(new Date(s.nextCrawlAt).getTime(), future.getTime());

  const gone = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://gone.test' });
  const notes = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  __setTestDeps({
    notify: async (n) => { notes.push(n.kind); },
    fetchImpl: async (url) => { if (url.endsWith('/robots.txt')) { await gate; return html('User-agent: *\nDisallow: /'); } return html('<title>x</title>'); },
  });
  const run = crawlSite(gone._id, { maxPages: 5, trigger: 'schedule' });
  await waitFor(async () => (await Sitemap.findById(gone._id).lean())?.crawlStatus === 'crawling');
  await Sitemap.deleteOne({ _id: gone._id });
  release();
  await run;
  assert.deepEqual(notes, []);
});

test('review: create keeps the redirect target, so adding the site it redirects to is a duplicate at once', async (t) => {
  t.mock.method(tierService, 'getOrgTierConfig', async () => ({ config: { maxSitemaps: 5, maxCrawlPages: 5 } }));
  __setTestDeps({
    autoDrain: false,
    fetchImpl: async (url, opts = {}) => {
      if (url.startsWith('https://old.test')) return { ok: false, status: 301, headers: headers({ location: 'https://new.test/' }), text: async () => '' };
      return html('<title>x</title>');
    },
  });
  const ws = { _id: oid(), organizationId: oid() };
  const res1 = mockRes();
  await controller.createSitemap({ params: {}, body: { url: 'old.test' }, query: {}, workspace: ws, user: { userId: oid() } }, res1);
  assert.equal(res1.statusCode, 201);
  assert.equal(res1.body.sitemap.resolvedUrl, 'https://new.test/');
  const res2 = mockRes();
  await controller.createSitemap({ params: {}, body: { url: 'new.test' }, query: {}, workspace: ws, user: { userId: oid() } }, res2);
  assert.equal(res2.statusCode, 409);
  assert.equal(res2.body.code, 'DUPLICATE');
});

test('review: ?search= sent as an array or object is ignored, not a 500', async () => {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://s.test' });
  for (const search of [['a', 'b'], { $ne: 'x' }]) {
    const res = mockRes();
    await controller.getSitemapPages({ ...reqFor(sm), query: { search } }, res);
    assert.equal(res.statusCode, 200);
  }
});

// ─── helpers ────────────────────────────────────────────────────────────────

async function waitFor(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitFor: condition not met');
}

function reqFor(sm, query = {}) {
  return { params: { sitemapId: String(sm._id) }, query, workspace: { _id: sm.workspaceId, organizationId: sm.organizationId }, body: {} };
}

function mockRes() {
  const res = { statusCode: 200, headers: {}, body: null, text: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.send = (t) => { res.text = t; return res; };
  return res;
}
