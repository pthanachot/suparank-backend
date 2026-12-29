'use strict';

/**
 * Topical Map: GET /:workspaceNumber/search-clusters/:runId/map
 * (mvi/SPEC.md T6, T9). Real MongoDB, real router over a socket.
 *
 *  - each keyword status, and which article stands for a keyword;
 *  - keyword normalization;
 *  - another workspace's articles, Search Console rows and drill-downs never
 *    show up;
 *  - Search Console: what Google answers now, and when it does not answer the
 *    stored rows; not connected, storage off, another site, nothing stored, a
 *    failing read, stale rows. One request per site, shared and cached;
 *  - a failing article read;
 *  - drill-downs: finished ones only, at most 12, getRun's payload; a "more"
 *    run shows those of its kept topics, here and in getRun;
 *  - every role that opens a run opens its map; a client gets no Google data;
 *  - nothing is written, nothing else is fetched, no credits move.
 *
 * Run: node --test tests/aiSearchClusters/map.test.js
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const mongoose = require('mongoose');
const { google } = require('googleapis');

process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const db = require('../aiTracker/helpers/db');
const { seedHttpTenant, seedGrid, request } = require('../keywords/helpers/httpWorld');
const { seedTierConfigs } = require('../keywords/helpers/world');

const AiSearchClusterRun = require('../../src/models/AiSearchClusterRun');
const Content = require('../../src/models/Content');
const ContentOutcome = require('../../src/models/ContentOutcome');
const CreditTransaction = require('../../src/models/CreditTransaction');
const GscConnection = require('../../src/models/GscConnection');
const GscPeriodStat = require('../../src/models/GscPeriodStat');
const Opportunity = require('../../src/models/Opportunity');
const Site = require('../../src/models/Site');
const permissions = require('../../src/middleware/permissions');
const tierService = require('../../src/services/tierService');
const gscService = require('../../src/services/gscService');
const map = require('../../src/services/aiSearchClusters/map');

const M = map.__test;
const DAY = 24 * 60 * 60 * 1000;
const thisMonth = () => M.storedPeriods(new Date())[0];
const lastMonth = () => M.storedPeriods(new Date())[1];

// ═══ Pure parts ═══════════════════════════════════════════════════════════

describe('map: pure rules', () => {
  it('normalizes a keyword: trimmed, lower case, single spaces', () => {
    assert.equal(map.normalizeKeyword('  Best \t CRM\n Software '), 'best crm software');
    assert.equal(map.normalizeKeyword(null), '');
  });

  it('status: published or position 20 is covered, a draft is in progress, else by what there is to compare', () => {
    const at = (position) => ({ position });
    const published = { state: 'published' };
    const draft = { state: 'draft' };
    const rows = [
      [{ article: published, search: null, comparable: true }, 'covered'],
      [{ article: null, search: at(20), comparable: true }, 'covered'],
      [{ article: draft, search: at(3), comparable: true }, 'covered'],
      [{ article: null, search: at(20.1), comparable: true }, 'not_covered'],
      [{ article: draft, search: at(45), comparable: true }, 'in_progress'],
      [{ article: null, search: null, comparable: true }, 'not_covered'],
      [{ article: null, search: null, comparable: false }, 'not_checked'],
    ];
    for (const [input, want] of rows) assert.equal(M.statusOf(input), want, JSON.stringify(input));
  });

  it('keeps the best position with one decimal, so the number shown and the status agree', () => {
    const rows = new Map();
    M.keepBest(rows, 'CRM', { position: 24.26, impressions: 5, clicks: 0 });
    M.keepBest(rows, 'crm', { position: 20.04, impressions: 9, clicks: 1 });
    M.keepBest(rows, 'crm', { position: 31, impressions: 1, clicks: 0 });
    // A row without a rank: 0 is the schema default.
    for (const position of [0, null, undefined, NaN, -1, '3']) M.keepBest(rows, 'no rank', { position });
    assert.deepEqual([...rows], [['crm', { position: 20, impressions: 9, clicks: 1, url: null }]]);
    // The page shows 20, and its rule is "a top 20 position".
    assert.equal(M.statusOf({ article: null, search: rows.get('crm'), comparable: true }), 'covered');
    M.keepBest(rows, 'low', { position: 20.06 });
    assert.equal(rows.get('low').position, 20.1);
    assert.equal(M.statusOf({ article: null, search: rows.get('low'), comparable: true }), 'not_covered');
  });

  it('the article of a keyword: published before draft, then the main keyword, then the newest', () => {
    const index = M.indexArticles([
      { contentNumber: 1, status: 'draft', targetKeywords: ['crm'] },
      { contentNumber: 2, status: 'published', targetKeywords: ['other', 'crm'] },
      { contentNumber: 3, status: 'done', publishedUrl: 'https://a.com/x', targetKeywords: ['CRM'] },
      { contentNumber: 4, status: 'published', targetKeywords: ['crm'] },
      { contentNumber: 5, status: 'done', targetKeywords: ['done one'] },
    ]);
    assert.equal(index.get('crm').article.contentNumber, 3, 'a done article with a live URL is published');
    assert.equal(index.get('done one').published, false, 'done without a URL is still a draft');
  });

  it('the months a sync keeps fresh, also across a year', () => {
    assert.deepEqual(M.storedPeriods(new Date('2027-01-31T23:00:00Z')), ['2027-01', '2026-12']);
    assert.deepEqual(M.storedPeriods(new Date('2026-03-31T00:00:00Z')), ['2026-03', '2026-02']);
  });

  it('sites: the run\'s site and its subdomain properties, never another site; the first one without a run site', () => {
    const domain = { _id: 1, gscPropertyId: 'sc-domain:acme.com', gscPropertyType: 'DOMAIN', url: 'https://acme.com/' };
    const blog = { _id: 2, gscPropertyId: 'https://blog.acme.com/', gscPropertyType: 'URL_PREFIX', url: 'https://blog.acme.com/' };
    const other = { _id: 3, gscPropertyId: 'https://notacme.com/', gscPropertyType: 'URL_PREFIX', url: 'https://notacme.com/' };
    const ids = (brand, list) => M.sitesFor(list, brand).map((s) => s._id);
    assert.deepEqual(ids('acme.com', [other, domain, blog]), [1, 2]);
    assert.deepEqual(ids('shop.acme.com', [other, domain, blog]), [1], 'a domain property covers its subdomains');
    assert.deepEqual(ids('else.com', [other, domain]), []);
    assert.deepEqual(ids(null, [other, domain]), [3]);
    assert.deepEqual(ids(null, []), []);
  });
});

// ═══ Real HTTP ════════════════════════════════════════════════════════════

function startServer() {
  const app = express();
  app.use(express.json());
  app.use('/api/workspace', require('../../src/routes/aiSearchClusterRoutes'));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const kw = (keyword, volume = 100) => ({ keyword, volume, difficulty: 20, intent: 'informational', source: 'google' });

const cluster = (id, keyword, keywords, extra = {}) => ({
  id, name: `Topic ${id}`, keyword, isPillar: id === 'c1', intent: 'informational', stage: 'learn', prompts: ['a prompt'],
  keywords: keywords.map((k) => kw(k)), page: { format: 'guide', title: `Title ${id}`, mustCover: [] }, ...extra,
});

let contentNumber = 61000000;

// Google Search Console, faked at the client. `answer` gives the rows of one request; by default Google is down.
const googleDown = () => { throw Object.assign(new Error('quota'), { response: { status: 429 } }); };
let answer = googleDown;
let asked = [];
google.searchconsole = () => ({
  searchanalytics: {
    query: async ({ siteUrl, requestBody }) => {
      asked.push({ siteUrl, ...requestBody });
      const rows = await answer(siteUrl);
      return { data: { rows: rows.map(({ query, ...rest }) => ({ keys: [query], ...rest })) } };
    },
  },
});

describe('map: the endpoint', () => {
  let server;
  const realFetch = globalThis.fetch;
  const real = { contentFind: Content.find, periodFind: GscPeriodStat.find, runFind: AiSearchClusterRun.find };

  before(async () => {
    await db.connect();
    await db.clear();
    await Promise.all([AiSearchClusterRun, Content, ContentOutcome, GscPeriodStat, Opportunity, Site].map((m) => m.init()));
    await seedTierConfigs();
    await seedGrid();
    server = await startServer();
  }, { timeout: 300_000 });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    await db.disconnect();
  });

  beforeEach(() => {
    permissions.clearPermissionCache();
    tierService.clearTierCache();
    answer = googleDown;
    asked = [];
    globalThis.fetch = async (url) => { throw new Error(`the map must never fetch (${url})`); };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    Content.find = real.contentFind;
    GscPeriodStat.find = real.periodFind;
    AiSearchClusterRun.find = real.runFind;
  });

  const makeRun = (t, clusters, extra = {}) => AiSearchClusterRun.create({
    organizationId: t.orgId, workspaceId: t.ws._id, topic: 'CRM', countryCode: 'US', countryName: 'United States',
    status: 'done', stage: 'done', active: false, clusters, ...extra,
  });

  const makeArticle = (t, targetKeywords, extra = {}) => Content.create({
    userId: t.userId || new mongoose.Types.ObjectId(), workspaceId: t.ws._id, contentNumber: contentNumber++, title: `About ${targetKeywords[0]}`, targetKeywords, ...extra,
  });

  /** A connected workspace with one synced property. */
  async function connect(t, { domain = 'acme.com', conn = {}, topQueries = null } = {}) {
    await GscConnection.create({ organizationId: t.orgId, refreshToken: GscConnection.encrypt('rt'), ...conn });
    const site = await Site.create({
      organizationId: t.orgId, workspaceId: t.ws._id, url: `https://${domain}/`, gscPropertyId: `sc-domain:${domain}`, gscPropertyType: 'DOMAIN',
    });
    if (topQueries) await addMonth(t, site, thisMonth(), topQueries);
    return site;
  }

  const addMonth = (t, site, period, topQueries) => GscPeriodStat.create({
    siteId: site._id, workspaceId: t.ws._id, organizationId: t.orgId, period, topQueries,
  });

  const q = (query, position, impressions = 100, clicks = 5) => ({ query, position, impressions, clicks, ctr: 5 });

  const getMap = (t, run, as = t) => request(
    server, 'GET', `/api/workspace/${t.ws.workspaceNumber}/search-clusters/${run._id}/map`, { token: as.token },
  );

  async function okMap(t, run) {
    const res = await getMap(t, run);
    assert.equal(res.status, 200, res.raw);
    return res.body;
  }

  it('gives every keyword its status, with the article and the Google position', { timeout: 60_000 }, async () => {
    const t = await seedHttpTenant('MapAll', { role: 'owner' });
    const live = await makeArticle(t, ['Best CRM', 'crm list'], { status: 'published', title: 'The best CRM' });
    const draft = await makeArticle(t, ['CRM pricing'], { status: 'optimizing' });
    await connect(t);
    answer = () => [q('crm tools', 8.4, 900, 40), q('crm api', 35)];
    const run = await makeRun(t, [
      cluster('c1', 'best crm', ['best crm', 'crm list', 'crm tools']),
      cluster('c2', 'crm pricing', ['crm pricing', 'crm api', 'crm for schools']),
    ]);

    const body = await okMap(t, run);
    assert.deepEqual(Object.keys(body).sort(), ['checkedAt', 'children', 'keywords', 'site', 'sources']);
    assert.equal(body.site, 'acme.com');
    assert.equal(new Date(body.checkedAt).toISOString(), body.checkedAt);
    assert.deepEqual(body.sources, { articles: true, searchConsole: 'ok', aiAnswers: false });
    assert.deepEqual(body.children, []);
    const liveView = { contentNumber: live.contentNumber, title: 'The best CRM', state: 'published' };
    assert.deepEqual(body.keywords, {
      'best crm': { status: 'covered', article: liveView, search: null },
      'crm list': { status: 'covered', article: liveView, search: null },
      'crm tools': { status: 'covered', article: null, search: { position: 8.4, impressions: 900, clicks: 40, url: null } },
      'crm pricing': { status: 'in_progress', article: { contentNumber: draft.contentNumber, title: 'About CRM pricing', state: 'draft' }, search: null },
      'crm api': { status: 'not_covered', article: null, search: { position: 35, impressions: 100, clicks: 5, url: null } },
      'crm for schools': { status: 'not_covered', article: null, search: null },
    });
  });

  it('compares normalized keywords: case, spaces and Unicode form', { timeout: 60_000 }, async () => {
    const t = await seedHttpTenant('MapNorm', { role: 'owner' });
    await makeArticle(t, ['  BEST   crm '], { status: 'published' });
    await makeArticle(t, ['แนะน\u0e4d\u0e32'], { status: 'published' }); // SARA AM typed as two marks
    const run = await makeRun(t, [cluster('c1', 'Best  CRM', ['best crm', 'แนะน\u0e33'])]);
    const { keywords } = await okMap(t, run);
    assert.deepEqual(Object.keys(keywords).sort(), ['best crm', 'แนะน\u0e33'].sort(), 'one entry per normalized keyword');
    assert.ok(Object.values(keywords).every((k) => k.status === 'covered'));
  });

  it('odd keywords are plain keys, never object internals', { timeout: 60_000 }, async () => {
    const t = await seedHttpTenant('MapProto', { role: 'owner' });
    const run = await makeRun(t, [cluster('c1', '__proto__', ['constructor'])]);
    const { keywords } = await okMap(t, run);
    assert.deepEqual(Object.keys(keywords).sort(), ['__proto__', 'constructor']);
    assert.equal(Object.getOwnPropertyDescriptor(keywords, '__proto__').value.status, 'not_checked');
  });

  it('nothing to compare with: every keyword is not checked', { timeout: 60_000 }, async () => {
    const t = await seedHttpTenant('MapNone', { role: 'owner' });
    await makeArticle(t, [], { title: 'No keyword yet' });
    const run = await makeRun(t, [cluster('c1', 'crm', ['crm', 'crm tools'])]);
    const body = await okMap(t, run);
    assert.equal(body.site, null);
    assert.deepEqual(body.sources, { articles: true, searchConsole: 'not_connected', aiAnswers: false });
    assert.deepEqual(Object.values(body.keywords).map((k) => k.status), ['not_checked', 'not_checked']);
  });

  it('never uses another workspace\'s articles, Search Console rows or drill-downs, even in one organization', { timeout: 60_000 }, async () => {
    const t = await seedHttpTenant('MapMine', { role: 'owner' });
    const other = await seedHttpTenant('MapTheirs', { role: 'owner' });
    const Workspace = require('../../src/models/Workspace');
    const sister = { orgId: t.orgId, ws: await Workspace.create({ workspaceNumber: 989001, userId: t.userId, organizationId: t.orgId, name: 'Sister' }) };
    await makeArticle(t, ['my keyword'], {});
    await makeArticle(other, ['crm'], { status: 'published', title: 'Secret of theirs' });
    await makeArticle(sister, ['crm'], { status: 'published', title: 'Secret of the sister' });
    // The organization is connected, but the synced site is the sister's.
    const site = await connect(sister, { topQueries: [q('crm', 2)] });
    await Opportunity.create({ workspaceId: sister.ws._id, source: 'gsc_striking', query: 'crm', siteId: site._id, lastSeenAt: new Date(), metrics: { position: 12, impressions: 9, clicks: 1 } });
    const run = await makeRun(t, [cluster('c1', 'crm', ['crm'])]);
    await makeRun(sister, [cluster('c1', 'secret child', [])], { mode: 'drill', parentRunId: run._id, parentClusterId: 'c1' });

    const res = await getMap(t, run);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.keywords.crm, { status: 'not_covered', article: null, search: null });
    assert.equal(res.body.sources.searchConsole, 'not_connected');
    assert.deepEqual(res.body.children, []);
    assert.ok(!/secret/i.test(res.raw));

    // Another workspace's run is a 404, the same as getRun.
    assert.equal((await request(server, 'GET', `/api/workspace/${other.ws.workspaceNumber}/search-clusters/${run._id}/map`, { token: other.token })).status, 404);
    assert.ok([403, 404].includes((await getMap(t, run, other)).status));
  });

  describe('Search Console', () => {
    const clusters = [cluster('c1', 'crm', ['crm'])];

    it('no token, or another site: not connected, rows ignored, Google not asked', { timeout: 60_000 }, async () => {
      for (const [tag, conn, run] of [
        ['Gone', { refreshToken: null }, {}],
        ['Else', {}, { brandDomain: 'another-site.com' }],
      ]) {
        const t = await seedHttpTenant(`Gsc${tag}`, { role: 'owner' });
        await connect(t, { conn, topQueries: [q('crm', 2)] });
        const body = await okMap(t, await makeRun(t, clusters, run));
        assert.equal(body.sources.searchConsole, 'not_connected', tag);
        assert.deepEqual(body.keywords.crm, { status: 'not_checked', article: null, search: null }, tag);
        if (run.brandDomain) assert.equal(body.site, run.brandDomain);
      }
      assert.equal(asked.length, 0);
    });

    it('a page 1 keyword that no sync stored is covered: Google is asked once for the site', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('GscLive', { role: 'owner' });
      // The month holds the ten top queries, and "crm" left page 2 for page 1.
      const site = await connect(t, { topQueries: [q('brand name', 1), q('crm tools', 4)] });
      await Opportunity.create({ workspaceId: t.ws._id, source: 'gsc_striking', query: 'crm', siteId: site._id, status: 'expired', lastSeenAt: new Date(), metrics: { position: 12 } });
      answer = () => [q('crm', 3.04, 700, 60), q('แนะน\u0e4d\u0e32', 9), q('crm tools', 44), q('something else', 1)];
      const run = await makeRun(t, [cluster('c1', ' CRM', ['crm', 'แนะน\u0e33', 'crm tools', 'crm for vets'])]);
      const { keywords, sources } = await okMap(t, run);
      assert.equal(sources.searchConsole, 'ok');
      assert.deepEqual(keywords.crm, { status: 'covered', article: null, search: { position: 3, impressions: 700, clicks: 60, url: null } });
      assert.equal(keywords['แนะน\u0e33'].status, 'covered', 'the same key as for stored rows');
      assert.deepEqual([keywords['crm tools'].status, keywords['crm tools'].search.position], ['not_covered', 44], 'what Google says now, not the stored month');
      assert.deepEqual(keywords['crm for vets'], { status: 'not_covered', article: null, search: null });

      assert.equal(asked.length, 1);
      const { startDate, endDate, ...request_ } = asked[0];
      assert.deepEqual(request_, { siteUrl: 'sc-domain:acme.com', dimensions: ['query'], rowLimit: 25000, startRow: 0 });
      assert.equal((Date.parse(endDate) - Date.parse(startDate)) / DAY, 27, 'the last 28 days');
      await okMap(t, run);
      assert.equal(asked.length, 1, 'cached');
      gscService.invalidateOrgCache(t.orgId);
      await okMap(t, run);
      assert.equal(asked.length, 2, 'another connection starts new');
    });

    it('parallel loads share one request, and a property inside another one is not asked', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('GscShare', { role: 'owner' });
      await connect(t);
      await Site.create({ organizationId: t.orgId, workspaceId: t.ws._id, url: 'https://blog.acme.com/', gscPropertyId: 'https://blog.acme.com/', gscPropertyType: 'URL_PREFIX' });
      answer = async () => { await new Promise((r) => setTimeout(r, 300)); return [q('crm', 2)]; };
      const run = await makeRun(t, clusters, { brandDomain: 'acme.com' });
      const all = await Promise.all([okMap(t, run), okMap(t, run), okMap(t, run)]);
      assert.deepEqual(all.map((b) => b.keywords.crm.status), ['covered', 'covered', 'covered']);
      assert.deepEqual(asked.map((a) => a.siteUrl), ['sc-domain:acme.com']);
    });

    it('Google is slow: the map opens with the stored rows, and the next load has the answer', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('GscSlow', { role: 'owner' });
      await connect(t, { topQueries: [q('crm', 2)] });
      await makeArticle(t, ['crm list'], { status: 'optimizing' });
      const run = await makeRun(t, [cluster('c1', 'crm', ['crm', 'crm tools', 'crm list'])]);
      let release;
      answer = () => new Promise((r) => { release = () => r([q('crm tools', 5)]); });
      const started = Date.now();
      const slow = await okMap(t, run);
      assert.ok(Date.now() - started < map.LIMITS.liveMs + 2000);
      assert.equal(slow.sources.searchConsole, 'partial');
      assert.deepEqual(['crm', 'crm tools', 'crm list'].map((k) => slow.keywords[k].status), ['covered', 'not_checked', 'in_progress']);
      release();
      await new Promise((r) => setTimeout(r, 50));
      const next = await okMap(t, run);
      assert.equal(next.sources.searchConsole, 'ok');
      assert.deepEqual(['crm', 'crm tools', 'crm list'].map((k) => next.keywords[k].status), ['not_covered', 'covered', 'in_progress']);
      assert.equal(asked.length, 1);
    });

    it('access was taken away: Google is not asked, nothing is called not covered', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('GscRevoked', { role: 'owner' });
      await connect(t, { conn: { needsReconnect: true } });
      await makeArticle(t, ['crm list'], { status: 'published' });
      const body = await okMap(t, await makeRun(t, [cluster('c1', 'crm', ['crm', 'crm list'])]));
      assert.equal(body.sources.searchConsole, 'error');
      assert.deepEqual([body.keywords.crm.status, body.keywords['crm list'].status], ['not_checked', 'covered']);
      assert.equal(asked.length, 0);
    });

    it('a very big site fills one answer: the queries with the most clicks are in it, so it counts as checked', { timeout: 60_000 }, async () => {
      const big = await seedHttpTenant('GscBig', { role: 'owner' });
      await connect(big);
      answer = () => [q('crm', 2), ...Array.from({ length: 24999 }, (_, i) => q(`query ${i}`, 5))];
      const body = await okMap(big, await makeRun(big, [cluster('c1', 'crm', ['crm', 'crm tools'])]));
      assert.equal(body.sources.searchConsole, 'ok');
      assert.deepEqual([body.keywords.crm.status, body.keywords['crm tools'].status], ['covered', 'not_covered']);
    });

    it('one of two sites, or a part of the site: a missing keyword is not checked', { timeout: 60_000 }, async () => {
      const names = [cluster('c1', 'crm', ['crm', 'crm tools'])];
      const two = await seedHttpTenant('GscTwo', { role: 'owner' });
      await connect(two, { domain: 'www.acme.com' });
      await Site.create({ organizationId: two.orgId, workspaceId: two.ws._id, url: 'https://blog.acme.com/', gscPropertyId: 'https://blog.acme.com/', gscPropertyType: 'URL_PREFIX' });
      answer = (site) => (site.includes('blog') ? googleDown() : [q('crm', 7)]);
      const half = await okMap(two, await makeRun(two, names, { brandDomain: 'acme.com' }));
      assert.equal(half.sources.searchConsole, 'partial');
      assert.deepEqual([half.keywords.crm.status, half.keywords['crm tools'].status], ['covered', 'not_checked']);

      const part = await seedHttpTenant('GscPart', { role: 'owner' });
      await connect(part, { domain: 'blog.acme.com' });
      answer = () => [q('crm', 7)];
      const blog = await okMap(part, await makeRun(part, names, { brandDomain: 'acme.com' }));
      assert.equal(blog.sources.searchConsole, 'partial');
      assert.deepEqual([blog.keywords.crm.status, blog.keywords['crm tools'].status], ['covered', 'not_checked']);
    });

    it('a folder property of a run without a site is a part of the site too', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('GscFolder', { role: 'owner' });
      await GscConnection.create({ organizationId: t.orgId, refreshToken: GscConnection.encrypt('rt') });
      await Site.create({ organizationId: t.orgId, workspaceId: t.ws._id, url: 'https://acme.com/blog/', gscPropertyId: 'https://acme.com/blog/', gscPropertyType: 'URL_PREFIX' });
      answer = () => [q('crm', 7)];
      const body = await okMap(t, await makeRun(t, [cluster('c1', 'crm', ['crm', 'crm tools'])]));
      assert.equal(body.site, 'acme.com');
      assert.equal(body.sources.searchConsole, 'partial');
      assert.deepEqual([body.keywords.crm.status, body.keywords['crm tools'].status], ['covered', 'not_checked']);
    });

    it('one of two sites does not answer: its stored top 20 position is not hidden by a low one of the other', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('GscMixed', { role: 'owner' });
      const www = await connect(t, { domain: 'www.acme.com', topQueries: [q('crm', 8), q('crm tools', 30)] });
      const blog = await Site.create({ organizationId: t.orgId, workspaceId: t.ws._id, url: 'https://blog.acme.com/', gscPropertyId: 'https://blog.acme.com/', gscPropertyType: 'URL_PREFIX' });
      await addMonth(t, blog, thisMonth(), [q('crm list', 4)]);
      answer = (site) => (site === www.gscPropertyId ? googleDown() : [q('crm', 44), q('crm tools', 12), q('crm list', 50)]);
      const { keywords, sources } = await okMap(t, await makeRun(t, [cluster('c1', 'crm', ['crm', 'crm tools', 'crm list', 'crm api'])], { brandDomain: 'acme.com' }));
      assert.equal(sources.searchConsole, 'partial');
      assert.deepEqual([keywords.crm.status, keywords.crm.search.position], ['covered', 8]);
      assert.deepEqual([keywords['crm tools'].status, keywords['crm tools'].search.position], ['covered', 12]);
      assert.deepEqual([keywords['crm list'].status, keywords['crm list'].search.position], ['not_covered', 50], 'the site that answered: what Google says now');
      assert.equal(keywords['crm api'].status, 'not_checked');
    });

    it('storage turned off: Google is asked live, and stored rows stay out', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('GscOff', { role: 'owner' });
      await connect(t, { conn: { persistData: false }, topQueries: [q('crm tools', 2)] });
      const run = await makeRun(t, [cluster('c1', 'crm', ['crm', 'crm tools'])]);
      const down = await okMap(t, run);
      assert.equal(down.sources.searchConsole, 'error');
      assert.deepEqual(Object.values(down.keywords).map((k) => k.status), ['not_checked', 'not_checked']);
      answer = () => [q('crm', 6)];
      const up = await okMap(t, run);
      assert.equal(up.sources.searchConsole, 'ok');
      assert.deepEqual([up.keywords.crm.status, up.keywords['crm tools'].status], ['covered', 'not_covered']);
    });

    it('connected with nothing recent stored: error, not a false "not covered"', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('GscStale', { role: 'owner' });
      const site = await connect(t);
      await addMonth(t, site, '2020-01', [q('crm', 2)]);
      await Opportunity.create({ workspaceId: t.ws._id, source: 'gsc_striking', query: 'crm', siteId: site._id, lastSeenAt: new Date(Date.now() - 90 * DAY), metrics: { position: 12 } });
      const body = await okMap(t, await makeRun(t, clusters));
      assert.equal(body.sources.searchConsole, 'error');
      assert.deepEqual(body.keywords.crm, { status: 'not_checked', article: null, search: null });
    });

    it('a long page-2 list is read by keyword, never cut off by the alphabet', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('GscMany', { role: 'owner' });
      const site = await connect(t);
      const row = (query, position = 15) => ({ workspaceId: t.ws._id, source: 'gsc_striking', query, page: '', status: 'open', siteId: site._id, lastSeenAt: new Date(), metrics: { position, impressions: 9, clicks: 1 } });
      await Opportunity.collection.insertMany(Array.from({ length: 3200 }, (_, i) => row(`a query ${i}`)));
      await Opportunity.collection.insertMany([row('zoo tickets', 12), row('แนะน\u0e4d\u0e32', 13)]);
      const { keywords, sources } = await okMap(t, await makeRun(t, [cluster('c1', 'Zoo  Tickets', ['zoo tickets', 'แนะน\u0e33', 'zoo map'])]));
      assert.equal(keywords['zoo tickets'].search.position, 12);
      assert.equal(keywords['แนะน\u0e33'].search.position, 13, 'stored with SARA AM as two marks');
      assert.equal(keywords['zoo map'].status, 'not_checked', 'a missing stored row proves nothing');
      assert.equal(sources.searchConsole, 'partial');
      // Page-2 rows about other keywords still prove that a sync ran.
      const other = await okMap(t, await makeRun(t, [cluster('c1', 'zoo map', ['zoo map'])]));
      assert.equal(other.sources.searchConsole, 'partial');
      assert.equal(other.keywords['zoo map'].status, 'not_checked');
    });

    it('every article keeps its newest position, however many snapshots the others have', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('GscSnaps', { role: 'owner' });
      await connect(t, { topQueries: [] });
      const names = ['busy one', 'busy two', 'quiet one'];
      const articles = [];
      for (const n of names) articles.push(await makeArticle(t, [n], { status: 'published', publishedUrl: `https://acme.com/${n.replace(' ', '-')}` }));
      const today = Date.parse(new Date().toISOString().slice(0, 10));
      const snap = (a, daysAgo, gscPosition) => ({ contentId: a._id, workspaceId: t.ws._id, date: new Date(today - daysAgo * DAY), gscPosition, gscImpressions: 10, gscClicks: 1 });
      await ContentOutcome.collection.insertMany([
        ...Array.from({ length: 50 }, (_, d) => [snap(articles[0], d, d + 1), snap(articles[1], d, d + 2)]).flat(),
        snap(articles[2], 55, 7), snap(articles[2], 58, 3), snap(articles[2], 80, 1),
      ]);
      const { keywords } = await okMap(t, await makeRun(t, [cluster('c1', names[0], names)]));
      assert.deepEqual(names.map((n) => keywords[n].search.position), [1, 2, 7]);
      assert.equal(keywords['quiet one'].search.url, 'https://acme.com/quiet-one');
    });

    it('a site without any search yet: Google answered, so the keyword is not covered', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('GscEmpty', { role: 'owner' });
      await connect(t);
      answer = () => [];
      const body = await okMap(t, await makeRun(t, clusters));
      assert.equal(body.sources.searchConsole, 'ok');
      assert.equal(body.keywords.crm.status, 'not_covered');
    });

    it('a failing read: error, and the articles still answer', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('GscFail', { role: 'owner' });
      await connect(t, { topQueries: [q('crm', 2)] });
      await makeArticle(t, ['crm tools'], { status: 'published' });
      const run = await makeRun(t, [cluster('c1', 'crm', ['crm', 'crm tools'])]);
      GscPeriodStat.find = () => { throw new Error('mongodb://user:secret@host is down'); };
      const res = await getMap(t, run);
      assert.equal(res.status, 200);
      assert.equal(res.body.sources.searchConsole, 'error');
      assert.equal(res.body.keywords['crm tools'].status, 'covered');
      assert.equal(res.body.keywords.crm.status, 'not_checked');
      assert.ok(!/secret/.test(res.raw), 'the error text stays in the log');
    });

    it('the newest month wins; page-2 rows count, expired ones do not; the article row knows its page', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('GscRows', { role: 'owner' });
      const site = await connect(t, { topQueries: [q('dropped', 31)] });
      await addMonth(t, site, lastMonth(), [q('dropped', 4), q('last month only', 6)]);
      const opp = (query, extra) => Opportunity.create({
        workspaceId: t.ws._id, source: 'gsc_striking', query, siteId: site._id, lastSeenAt: new Date(), metrics: { position: 14.2, impressions: 300, clicks: 3 }, ...extra,
      });
      await opp('page two');
      await opp('dismissed one', { status: 'dismissed' });
      await opp('expired one', { status: 'expired' });
      const article = await makeArticle(t, ['page two', 'second keyword'], { status: 'done', publishedUrl: 'https://www.acme.com/page-two/' });
      const day = (n) => new Date(Date.now() - n * DAY);
      await ContentOutcome.create({ contentId: article._id, workspaceId: t.ws._id, date: day(9), gscPosition: 3, gscImpressions: 1, gscClicks: 1 });
      await ContentOutcome.create({ contentId: article._id, workspaceId: t.ws._id, date: day(2), gscPosition: 11, gscImpressions: 420, gscClicks: 12 });
      const names = ['dropped', 'last month only', 'page two', 'dismissed one', 'expired one', 'second keyword'];
      const { keywords } = await okMap(t, await makeRun(t, [cluster('c1', names[0], names)], { brandDomain: 'acme.com' }));

      assert.equal(keywords.dropped.search.position, 31);
      assert.equal(keywords.dropped.status, 'not_covered');
      assert.equal(keywords['last month only'].status, 'covered');
      assert.deepEqual(keywords['page two'].search, { position: 11, impressions: 420, clicks: 12, url: 'https://www.acme.com/page-two' }, 'the latest snapshot of the article\'s page');
      assert.equal(keywords['page two'].article.state, 'published');
      assert.equal(keywords['dismissed one'].status, 'covered');
      assert.deepEqual(keywords['expired one'], { status: 'not_checked', article: null, search: null }, 'it may be on page 1 now');
      assert.equal(keywords['second keyword'].search, null, 'a snapshot belongs to the main keyword only');
    });
  });

  it('a failing article read: reported, nothing is called not covered, and drill-downs still come', { timeout: 60_000 }, async () => {
    const t = await seedHttpTenant('ArtFail', { role: 'owner' });
    await connect(t, { topQueries: [q('crm', 2)] });
    const run = await makeRun(t, [cluster('c1', 'crm', ['crm', 'crm tools'])]);
    await makeRun(t, [cluster('c1', 'child', ['child'])], { mode: 'drill', parentRunId: run._id, parentClusterId: 'c1' });
    Content.find = () => { throw new Error('down'); };
    const body = await okMap(t, run);
    assert.equal(body.sources.articles, false);
    assert.equal(body.keywords.crm.status, 'covered');
    assert.equal(body.keywords['crm tools'].status, 'not_checked');
    assert.equal(body.children.length, 1);
  });

  it('AI answers: true once an answer was read for the run\'s site', { timeout: 60_000 }, async () => {
    const t = await seedHttpTenant('MapAi', { role: 'owner' });
    const evidence = { status: 'ok', source: 'check', engine: 'chatgpt', prompt: 'a prompt', citations: [{ url: 'https://x.com/a', domain: 'x.com' }] };
    const clusters = [cluster('c1', 'crm', ['crm'], { evidence, answers: [evidence] })];
    assert.equal((await okMap(t, await makeRun(t, clusters, { brandDomain: 'acme.com' }))).sources.aiAnswers, true);
    assert.equal((await okMap(t, await makeRun(t, clusters))).sources.aiAnswers, false, 'no site to look for');
  });

  describe('drill-downs', () => {
    it('finished ones only, with getRun\'s payload, and their keywords are on the map', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('Drill', { role: 'owner' });
      await makeArticle(t, ['crm api keys'], { status: 'published' });
      const run = await makeRun(t, [cluster('c1', 'crm', ['crm']), cluster('c2', 'crm api', ['crm api'])]);
      const from = (extra) => ({ topic: 'crm api', mode: 'drill', parentRunId: run._id, parentClusterId: 'c2', runToken: 'fence', creditTxId: 'tx', ...extra });
      const child = await makeRun(t, [cluster('c1', 'crm api keys', ['crm api keys', 'crm api limits'])], from());
      await makeRun(t, [cluster('c1', 'too deep', [])], { mode: 'drill', parentRunId: child._id, parentClusterId: 'c1' });
      await makeRun(t, [], from({ status: 'failed', stage: 'failed' }));
      await makeRun(t, [], from({ status: 'running', stage: 'group', active: true, heartbeatAt: new Date() }));
      await makeRun(t, [cluster('c1', 'more run', ['more run'])], { mode: 'more', parentRunId: run._id });

      const body = await okMap(t, run);
      assert.equal(body.children.length, 1);
      const [c] = body.children;
      assert.deepEqual(Object.keys(c).sort(), ['keyword', 'parentClusterId', 'run', 'runId', 'status']);
      assert.deepEqual([c.runId, c.parentClusterId, c.keyword, c.status], [String(child._id), 'c2', 'crm api', 'done']);
      const single = await request(server, 'GET', `/api/workspace/${t.ws.workspaceNumber}/search-clusters/${child._id}`, { token: t.token });
      assert.deepEqual(c.run, single.body.run, 'the same payload getRun returns');
      assert.equal(c.run.children.length, 1);
      assert.deepEqual(Object.keys(body.keywords).sort(), ['crm', 'crm api', 'crm api keys', 'crm api limits']);
      assert.equal(body.keywords['crm api keys'].status, 'covered');
    });

    it('a "more" run shows the finished drill-downs of its kept topics, over several steps', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('DrillMore', { role: 'owner' });
      const pages = (...ids) => ids.map(([id, kept]) => cluster(id, `crm ${id}`, [`crm ${id}`], { kept }));
      const drill = (parent, clusterId, extra = {}) => makeRun(t, [cluster('c1', `inside ${parent.topic} ${clusterId}`, [])], { mode: 'drill', topic: `crm ${clusterId}`, parentRunId: parent._id, parentClusterId: clusterId, ...extra });
      const first = await makeRun(t, pages(['c1', false], ['c2', false], ['c3', false]));
      const second = await makeRun(t, pages(['c1', true], ['c2', true], ['c4', false]), { mode: 'more', parentRunId: first._id });
      const third = await makeRun(t, pages(['c1', true], ['c4', true], ['c5', false]), { mode: 'more', parentRunId: second._id });
      const [onFirst, onSecond] = [await drill(first, 'c1'), await drill(second, 'c4')];
      await drill(first, 'c2'); // left out of the third map
      await drill(first, 'c4'); // no topic of the first map: ids are only followed while they were kept
      await drill(first, 'c1', { status: 'failed', stage: 'failed' });
      const other = await seedHttpTenant('DrillMoreOther', { role: 'owner' });
      await makeRun(other, [cluster('c1', 'secret child', [])], { mode: 'drill', parentRunId: first._id, parentClusterId: 'c1' });

      const wanted = [[String(onFirst._id), 'c1'], [String(onSecond._id), 'c4']];
      const body = await okMap(t, third);
      assert.deepEqual(body.children.map((c) => [c.runId, c.parentClusterId]).sort(), [...wanted].sort());
      assert.deepEqual(body.children.map((c) => c.run.parent.runId).sort(), [String(first._id), String(second._id)].sort());
      // The panel reads getRun: with a finished drill-down there is a map to open, not one to pay for.
      const single = await request(server, 'GET', `/api/workspace/${t.ws.workspaceNumber}/search-clusters/${third._id}`, { token: t.token });
      const drills = Object.fromEntries(single.body.run.clusters.map((c) => [c.id, c.drills.map((d) => [d.runId, d.status])]));
      assert.deepEqual(drills, { c1: [[String(onFirst._id), 'done']], c4: [[String(onSecond._id), 'done']], c5: [] });
      // The first map keeps its own, also when the map between them is gone.
      assert.equal((await okMap(t, first)).children.length, 3);
      await AiSearchClusterRun.deleteOne({ _id: second._id });
      assert.deepEqual((await okMap(t, third)).children.map((c) => c.runId), [String(onSecond._id)]);
    });

    it('at most 12, the newest', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('DrillCap', { role: 'owner' });
      const run = await makeRun(t, [cluster('c1', 'crm', ['crm'])]);
      for (let i = 0; i < 14; i++) {
        await makeRun(t, [cluster('c1', `child ${i}`, [])], { topic: `child ${i}`, mode: 'drill', parentRunId: run._id, parentClusterId: 'c1', createdAt: new Date(Date.now() - (14 - i) * 60_000) });
      }
      const { children } = await okMap(t, run);
      assert.deepEqual(children.map((c) => c.keyword), Array.from({ length: 12 }, (_, i) => `child ${13 - i}`));
    });

    it('a failing drill-down read leaves the map without them', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('DrillFail', { role: 'owner' });
      const run = await makeRun(t, [cluster('c1', 'crm', ['crm'])]);
      AiSearchClusterRun.find = () => { throw new Error('down'); };
      const body = await okMap(t, run);
      assert.deepEqual(body.children, []);
      assert.equal(body.keywords.crm.status, 'not_checked');
    });
  });

  it('a run with no topics yet has an empty map', { timeout: 60_000 }, async () => {
    const t = await seedHttpTenant('MapEmpty', { role: 'owner' });
    const body = await okMap(t, await makeRun(t, [], { status: 'failed', stage: 'failed' }));
    assert.deepEqual([body.keywords, body.children], [{}, []]);
  });

  describe('permissions', () => {
    for (const role of ['owner', 'admin', 'editor', 'viewer', 'client']) {
      it(`${role} opens the map exactly as they open the run; only a client gets no Google data`, { timeout: 60_000 }, async () => {
        const t = await seedHttpTenant(`Perm${role}`, { role });
        await makeArticle(t, ['crm'], { status: 'published' });
        await connect(t, { topQueries: [q('crm', 2), q('crm tools', 5)] });
        answer = () => [q('crm', 2), q('crm tools', 5)];
        const run = await makeRun(t, [cluster('c1', 'crm', ['crm', 'crm tools'])]);
        const single = await request(server, 'GET', `/api/workspace/${t.ws.workspaceNumber}/search-clusters/${run._id}`, { token: t.token });
        const res = await getMap(t, run);
        assert.deepEqual([single.status, res.status], [200, 200]);
        assert.equal(res.body.keywords.crm.article.state, 'published');
        if (role === 'client') {
          // configPermissions: a client has no sites.read.
          assert.equal(res.body.sources.searchConsole, 'not_connected');
          assert.ok(Object.values(res.body.keywords).every((k) => k.search === null));
          // Never "not covered": the site may rank, and the client does not read that it does.
          assert.equal(res.body.keywords['crm tools'].status, 'not_checked');
          assert.equal(asked.length, 0);
        } else {
          assert.equal(res.body.sources.searchConsole, 'ok');
          assert.equal(res.body.keywords['crm tools'].status, 'covered');
        }
      });
    }

    it('a role without keywords read is refused on both', { timeout: 60_000 }, async () => {
      const Permission = require('../../src/models/Permission');
      const t = await seedHttpTenant('PermNone', { role: 'viewer' });
      const run = await makeRun(t, [cluster('c1', 'crm', ['crm'])]);
      await Permission.updateOne({ role: 'viewer', resource: 'keywords', action: 'read' }, { $set: { allowed: false } });
      permissions.clearPermissionCache();
      try {
        const single = await request(server, 'GET', `/api/workspace/${t.ws.workspaceNumber}/search-clusters/${run._id}`, { token: t.token });
        assert.deepEqual([single.status, (await getMap(t, run)).status], [403, 403]);
      } finally {
        await Permission.updateOne({ role: 'viewer', resource: 'keywords', action: 'read' }, { $set: { allowed: true } });
      }
    });

    it('a malformed id is a 400 and an unknown one a 404', { timeout: 60_000 }, async () => {
      const t = await seedHttpTenant('PermId', { role: 'owner' });
      assert.equal((await getMap(t, { _id: 'not-an-id' })).status, 400);
      const gone = await getMap(t, { _id: new mongoose.Types.ObjectId() });
      assert.deepEqual([gone.status, gone.body], [404, { error: 'Topical map not found', code: 'NOT_FOUND' }]);
    });
  });

  it('is free and writes nothing', { timeout: 60_000 }, async () => {
    const t = await seedHttpTenant('MapFree', { role: 'owner' });
    await makeArticle(t, ['crm'], { status: 'published', publishedUrl: 'https://acme.com/crm' });
    await connect(t, { topQueries: [q('crm', 2)] });
    const run = await makeRun(t, [cluster('c1', 'crm', ['crm'])]);
    const snapshot = async () => JSON.stringify(await Promise.all([
      CreditTransaction.countDocuments({}), AiSearchClusterRun.findById(run._id).lean(), Content.find({ workspaceId: t.ws._id }).lean(),
      Site.find({ workspaceId: t.ws._id }).lean(), GscPeriodStat.find({ workspaceId: t.ws._id }).lean(), Opportunity.countDocuments({}), ContentOutcome.countDocuments({}),
    ]));
    const before = await snapshot();
    await okMap(t, run);
    assert.equal(await snapshot(), before);
  });
});
