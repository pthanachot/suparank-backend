/**
 * Speed (Dec 2026): a crawl keeps five requests on the way all the time. What
 * is recorded is still decided batch by batch, so the rows do not depend on
 * which page was faster, redirects and the page limit included, and a site
 * that blocks us is still left alone early.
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
const answer = (status, body, headers = {}) => ({ ok: status < 400, status, headers: { get: (n) => headers[n.toLowerCase()] ?? (n.toLowerCase() === 'content-type' ? 'text/html' : null) }, text: async () => body });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The same numbers on each run. */
const numbers = (seed) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

before(async () => { await connect(); }, { timeout: 120000 });
after(async () => { await disconnect(); });
beforeEach(async () => { await clear(); __resetTestDeps(); __resetCaches(); });
afterEach(() => { __resetTestDeps(); __resetCaches(); });

/**
 * Crawl `site` ({ '/path': { links, status, to, ms } }). Gives the rows in the
 * order they were stored, the pages asked for, and the most at one time.
 */
async function crawl(site, { maxPages = 100, onPage = null } = {}) {
  const sm = await Sitemap.create({ organizationId: oid(), workspaceId: oid(), url: 'https://order.test' });
  const asked = [];
  let now = 0;
  let most = 0;
  __setTestDeps({
    resolver: PUBLIC, delayMs: 0,
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      if (path === '/robots.txt') return answer(200, 'User-agent: *\nAllow: /', { 'content-type': 'text/plain' });
      if (/sitemap/.test(path)) return answer(404, '');
      asked.push(path);
      now += 1;
      most = Math.max(most, now);
      const page = site[path] || { links: [] };
      try {
        await sleep(page.ms || 0);
        if (onPage) await onPage(asked.length, sm);
        if (page.to) return answer(301, '', { location: new URL(page.to, url).href });
        const links = (page.links || []).map((l) => `<a href="${l}">x</a>`).join('');
        return answer(page.status || 200, `<title>Page ${path}</title>${links}`);
      } finally { now -= 1; }
    },
  });
  const t0 = Date.now();
  await crawlSite(sm._id, { maxPages });
  const ms = Date.now() - t0;
  const rows = await CrawlPage.find({ sitemapId: sm._id }).sort({ _id: 1 }).lean();
  return { sitemap: await Sitemap.findById(sm._id).lean(), rows, asked, most, ms };
}
const pathOf = (u) => (u ? new URL(u).pathname : null);
const short = (rows) => rows.map((r) => [pathOf(r.url), r.depth, pathOf(r.discoveredFrom), r.statusCode, r.fetchStatus, r.title]);

/** What the crawl stored before it asked early: batches of five from the
 *  queue, each batch recorded in order; a redirect's target is recorded with it
 *  unless it is known already or the limit is reached. */
function inBatches(site, maxPages) {
  const queue = [];
  const queued = new Set(['/']);
  const visited = new Set(['/']);
  const rows = [];
  const record = (path, depth, from) => {
    const page = site[path] || { links: [] };
    const status = page.status || 200;
    rows.push([path, depth, from, status, status < 400 ? 'ok' : 'error', status < 400 ? `Page ${path}` : '']);
    if (status < 400) for (const l of page.links || []) if (!visited.has(l) && !queued.has(l)) { queued.add(l); queue.push({ path: l, depth: depth + 1, from: path }); }
  };
  record('/', 0, null);
  while (queue.length && visited.size < maxPages) {
    const size = Math.min(5, maxPages - visited.size);
    const batch = [];
    while (batch.length < size && queue.length) {
      const item = queue.shift();
      if (!visited.has(item.path)) { visited.add(item.path); batch.push(item); }
    }
    for (const { path, depth, from } of batch) {
      const to = site[path] && site[path].to;
      if (!to) { record(path, depth, from); continue; }
      rows.push([path, depth, from, 301, 'redirect', '']);
      if (!visited.has(to) && visited.size < maxPages) { visited.add(to); queued.add(to); record(to, depth, path); }
    }
  }
  return rows;
}

test('the rows are those of a crawl in batches, whatever page is faster', { timeout: 60000 }, async () => {
  for (const [seed, redirects] of [[3, 0], [14, 0], [159, 0.2], [2653, 0.3], [58979, 0.15], [323, 0.4]]) {
    const r = numbers(seed);
    const site = {};
    const paths = ['/', ...Array.from({ length: 59 }, (_, i) => `/p${i}`)];
    for (const p of paths) {
      site[p] = {
        ms: Math.floor(r() * 12), status: p !== '/' && r() < 0.15 ? 404 : 200,
        links: Array.from({ length: p === '/' ? 8 : Math.floor(r() * 5) }, () => paths[Math.floor(r() * paths.length)]),
      };
    }
    // Redirects to pages that do not redirect themselves.
    for (const p of paths.slice(30)) if (r() < redirects) site[p] = { ms: site[p].ms, to: paths[1 + Math.floor(r() * 28)] };
    for (const maxPages of [100, 41, 23]) {
      await clear();
      const got = await crawl(site, { maxPages });
      assert.deepEqual(short(got.rows), inBatches(site, maxPages), `seed ${seed}, at most ${maxPages}`);
      assert.equal(got.most, 5);
      if (!redirects) assert.equal(new Set(got.asked).size, got.asked.length, 'no page is asked for twice');
      assert.equal(got.sitemap.crawlStats.checked, got.rows.length);
    }
  }
});

const slowFirst = (count, page) => {
  const site = { '/': { links: Array.from({ length: count }, (_, i) => `/p${i}`) } };
  for (let i = 0; i < count; i += 1) site[`/p${i}`] = i === 0 ? { ms: 400 } : page(i);
  return site;
};

test('a slow page does not hold up the pages beside it', async () => {
  const site = slowFirst(40, () => ({ ms: 5 }));
  let lastAsked = 0;
  const t0 = Date.now();
  const got = await crawl(site, { onPage: (n) => { if (n > 1) lastAsked = Date.now() - t0; } });
  assert.deepEqual(got.rows.map((r) => pathOf(r.url)), ['/', ...Array.from({ length: 40 }, (_, i) => `/p${i}`)]);
  assert.equal(got.most, 5);
  assert.ok(lastAsked >= 400, 'the slow page is the last to come back');
  assert.equal(got.asked[40], '/p39');
  assert.ok(got.ms < 1000, `${got.ms} ms`);
});

test('behind a slow page: not more than 100 pages, and no more after 5 refusals', async () => {
  let while1 = 0;
  const many = slowFirst(300, () => ({ ms: 0 }));
  const count = { onPage: null };
  let slowDone = false;
  const until = async (site) => {
    while1 = 0; slowDone = false;
    const real = site['/p0'];
    setTimeout(() => { slowDone = true; }, real.ms);
    count.onPage = (n) => { if (!slowDone) while1 = Math.max(while1, n); };
    return crawl(site, { maxPages: 400, onPage: count.onPage });
  };
  const got = await until(many);
  assert.equal(got.rows.length, 301);
  assert.ok(while1 <= 101, `${while1} pages asked for behind the slow one`);
  await clear();
  await until(slowFirst(80, () => ({ status: 403 })));
  assert.ok(while1 <= 12, `${while1} refusals behind the slow one`);
});

test('a site that blocks us: stopped after 10 blocked pages as before, with at most ten more asked for', async () => {
  const site = { '/': { links: Array.from({ length: 80 }, (_, i) => `/p${i}`) } };
  for (let i = 0; i < 80; i += 1) site[`/p${i}`] = { status: 403, ms: i % 3 };
  const got = await crawl(site);
  assert.equal(got.sitemap.crawlStatus, 'blocked');
  assert.equal(got.rows.length, 11, 'the home page and two batches');
  assert.ok(got.asked.length >= 11 && got.asked.length <= 21, `${got.asked.length} pages asked for`);
  const st = got.sitemap.crawlStats;
  assert.equal(st.checked + st.discoveredButSkipped, 81);
});

test('redirects: every page has one row, a target asked for early too', async () => {
  const site = {
    '/': { links: ['/old', '/new', '/old2', ...Array.from({ length: 12 }, (_, i) => `/p${i}`)] },
    '/old': { to: 'https://order.test/new', ms: 5 }, '/new': { ms: 20, links: ['/deep'] },
    '/old2': { to: 'https://order.test/new2', ms: 1 }, '/p11': { links: ['/new2'] },
  };
  const got = await crawl(site);
  const of = (p) => got.rows.filter((r) => pathOf(r.url) === p);
  for (const p of ['/', '/old', '/new', '/old2', '/new2', '/deep', '/p0', '/p11']) assert.equal(of(p).length, 1, p);
  assert.equal(of('/old')[0].fetchStatus, 'redirect');
  assert.equal(pathOf(of('/new')[0].discoveredFrom), '/');
  assert.equal(pathOf(of('/new2')[0].discoveredFrom), '/old2');
  assert.equal(pathOf(of('/deep')[0].discoveredFrom), '/new');
  assert.equal(got.rows.length, 18);
});

test('a run that no longer owns the sitemap asks for nothing more', async () => {
  const site = { '/': { links: Array.from({ length: 90 }, (_, i) => `/p${i}`) } };
  for (let i = 0; i < 90; i += 1) site[`/p${i}`] = { ms: 5 };
  let askedAtEnd = 0;
  let taken = false;
  const got = await crawl(site, {
    onPage: async (n, sm) => { if (n < 8 || taken) return; taken = true; await Sitemap.updateOne({ _id: sm._id }, { $set: { crawlRunId: 'another run' } }); },
  });
  askedAtEnd = got.asked.length;
  await sleep(50);
  assert.equal(got.asked.length, askedAtEnd);
  assert.ok(askedAtEnd < 40, `${askedAtEnd} pages asked for`);
  assert.equal(got.rows.length, 0);
});
