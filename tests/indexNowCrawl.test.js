/**
 * IndexNow x sitemap crawler, end to end (ints/SPEC.md decision 11b; group
 * BE-INDEXNOW). The REAL crawlSite runs twice on in-memory MongoDB with its
 * network faked through the crawler's seams; the second crawl finds one new
 * page and one page whose sitemap lastmod moved forward. With a verified
 * IndexNow key and autoSubmit.sitemap on, exactly those two URLs are POSTed
 * to the (faked) IndexNow endpoint, new first. The first crawl (no baseline)
 * sends nothing, and nothing is sent when the opt-in is off.
 *
 *   node --test tests/indexNowCrawl.test.js
 */
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');

process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Sitemap = require('../src/models/Sitemap');
const Site = require('../src/models/Site');
const IndexNowConfig = require('../src/models/IndexNowConfig');
const IndexNowSubmission = require('../src/models/IndexNowSubmission');
const { encrypt } = require('../src/models/GscConnection');
const crawler = require('../src/services/sitemapCrawlerService');
const indexNow = require('../src/services/indexNowService');

const oid = () => new mongoose.Types.ObjectId();
const PUBLIC = async () => [{ address: '93.184.216.34', family: 4 }];
const resp = (status, type, body) => ({ ok: status < 400, status, headers: { get: (h) => (String(h).toLowerCase() === 'content-type' ? type : null) }, text: async () => body });

function sitemapXml(entries) {
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${
    entries.map(([loc, lastmod]) => `<url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`).join('')
  }</urlset>`;
}

let variant = 1;
function fakeSite(url) {
  if (url.endsWith('/robots.txt')) return resp(200, 'text/plain', 'User-agent: *\nAllow: /\nSitemap: https://crawl.test/sitemap.xml');
  if (url.startsWith('https://crawl.test/sitemap.xml')) {
    const entries = variant === 1
      ? [['https://crawl.test/a', '2026-11-01'], ['https://crawl.test/b', '2026-11-01']]
      : [['https://crawl.test/a', '2026-12-01'], ['https://crawl.test/b', '2026-11-01'], ['https://crawl.test/c', '2026-12-01']];
    return resp(200, 'application/xml', sitemapXml(entries));
  }
  return resp(200, 'text/html', '<html><head><title>Page</title></head><body><p>Hello</p></body></html>');
}

const posts = [];
async function waitForPosts(count, ms = 3000) {
  const end = Date.now() + ms;
  while (posts.length < count && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
}

before(async () => { await connect(); await IndexNowSubmission.init(); }, { timeout: 120000 });
after(async () => { indexNow.__resetTestDeps(); crawler.__resetTestDeps(); await disconnect(); });
beforeEach(async () => {
  await clear();
  variant = 1;
  posts.length = 0;
  crawler.__resetTestDeps();
  crawler.__resetCaches();
  crawler.__setTestDeps({ resolver: PUBLIC, fetchImpl: async (url) => fakeSite(url), delayMs: 0, autoDrain: false, notify: async () => {} });
  indexNow.__resetTestDeps();
  indexNow.__setTestDeps({
    fetchImpl: async (url, opts) => {
      posts.push({ url, body: JSON.parse(opts.body) });
      return { status: 200, headers: { get: () => null } };
    },
  });
});
afterEach(() => { crawler.__resetTestDeps(); crawler.__resetCaches(); });

async function seed({ sitemapOn = true } = {}) {
  const organizationId = oid();
  const workspaceId = oid();
  const site = await Site.create({ organizationId, workspaceId, url: 'https://crawl.test/', gscPropertyId: 'https://crawl.test/' });
  const key = 'f'.repeat(32);
  await IndexNowConfig.create({
    siteId: site._id, organizationId, workspaceId, host: 'crawl.test',
    key: encrypt(key), keyLocation: `https://crawl.test/${key}.txt`,
    verifiedAt: new Date(), autoSubmit: { published: false, sitemap: sitemapOn },
  });
  const sm = await Sitemap.create({ organizationId, workspaceId, url: 'https://crawl.test' });
  return { site, sm, key };
}

test('a re-crawl sends its new page and its page with a newer lastmod, new first; the first crawl sends nothing', async () => {
  const { sm, key, site } = await seed();
  await crawler.crawlSite(sm._id, { maxPages: 50 });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(posts.length, 0, 'no baseline on the first crawl, so nothing is sent');

  variant = 2;
  await crawler.crawlSite(sm._id, { maxPages: 50 });
  await waitForPosts(1);
  const fresh = await Sitemap.findById(sm._id).lean();
  assert.equal(fresh.crawlStatus, 'completed', fresh.crawlError);
  assert.equal(posts.length, 1, JSON.stringify(posts));
  assert.deepEqual(posts[0].body, {
    host: 'crawl.test',
    key,
    keyLocation: `https://crawl.test/${key}.txt`,
    urlList: ['https://crawl.test/c', 'https://crawl.test/a'],
  });
  const row = await IndexNowSubmission.findOne({ siteId: site._id }).lean();
  assert.equal(row.trigger, 'sitemap');
  assert.equal(String(row.sitemapId), String(sm._id));
  assert.equal(row.status, 'ok');

  // The same crawl again: nothing new, nothing changed, nothing sent.
  await crawler.crawlSite(sm._id, { maxPages: 50 });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(posts.length, 1);
});

test('with autoSubmit.sitemap off, a re-crawl with changes sends nothing', async () => {
  const { sm } = await seed({ sitemapOn: false });
  await crawler.crawlSite(sm._id, { maxPages: 50 });
  variant = 2;
  await crawler.crawlSite(sm._id, { maxPages: 50 });
  await new Promise((r) => setTimeout(r, 200));
  const fresh = await Sitemap.findById(sm._id).lean();
  assert.equal(fresh.crawlStatus, 'completed', fresh.crawlError);
  assert.equal(fresh.crawlStats.newUrls, 1);
  assert.equal(posts.length, 0);
});
