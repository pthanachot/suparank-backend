/**
 * QA B102 + R5 review (N7): a page marked noindex is recorded as such by the
 * REAL crawl (crawlSite end to end on in-memory MongoDB, network through the
 * crawler's test seams), from its meta robots tag or its X-Robots-Tag header,
 * the homepage included. The link inventory then leaves it out. Before the
 * review the homepage read only the meta tag.
 */
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Sitemap = require('../src/models/Sitemap');
const CrawlPage = require('../src/models/CrawlPage');
const { crawlSite, __setTestDeps, __resetTestDeps, __resetCaches } = require('../src/services/sitemapCrawlerService');

const oid = () => new mongoose.Types.ObjectId();
const PUBLIC = async () => [{ address: '93.184.216.34', family: 4 }];

function resp(body, { type = 'text/html', robots = null, status = 200 } = {}) {
  const headers = { 'content-type': type, 'x-robots-tag': robots };
  return { ok: status < 400, status, headers: { get: (name) => headers[String(name).toLowerCase()] ?? null }, text: async () => body };
}

before(async () => { await connect(); }, { timeout: 120000 });
after(async () => { await disconnect(); });
beforeEach(async () => { await clear(); __resetTestDeps(); __resetCaches(); __setTestDeps({ resolver: PUBLIC }); });
afterEach(() => { __resetTestDeps(); __resetCaches(); });

async function crawl(homeRobots) {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://site.test' });
  __setTestDeps({
    fetchImpl: async (url) => {
      if (url.endsWith('/robots.txt')) return resp('User-agent: *\nAllow: /', { type: 'text/plain' });
      if (url.endsWith('/sitemap.xml')) return resp('', { status: 404, type: null });
      if (url === 'https://site.test/') {
        return resp('<title>Home</title><a href="/guide">Guide</a><a href="/staging">Staging</a><a href="/hidden">Hidden</a>', { robots: homeRobots });
      }
      if (url === 'https://site.test/staging') return resp('<title>Staging</title>', { robots: 'noindex, nofollow' });
      if (url === 'https://site.test/hidden') return resp('<title>Hidden</title><meta name="robots" content="noindex">');
      return resp('<title>Guide</title>');
    },
  });
  await crawlSite(sm._id, { maxPages: 20 });
  const pages = await CrawlPage.find({ sitemapId: sm._id }).lean();
  return Object.fromEntries(pages.map((p) => [new URL(p.url).pathname, p.noindex]));
}

test('B102 review N7: a homepage marked noindex by its X-Robots-Tag header is recorded as noindex', async () => {
  const noindex = await crawl('noindex');
  assert.equal(noindex['/'], true, 'the homepage header counts, like every other page');
  assert.equal(noindex['/staging'], true, 'a page header');
  assert.equal(noindex['/hidden'], true, 'a page meta tag');
  assert.equal(noindex['/guide'], false, 'an indexable page stays a link target');
});

test('B102 review N7: an indexable homepage stays indexable (a header about images is not noindex)', async () => {
  const noindex = await crawl('max-image-preview: none');
  assert.equal(noindex['/'], false);
  assert.equal(noindex['/guide'], false);
});
