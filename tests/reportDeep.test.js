'use strict';
/**
 * services/reportDeep: the extra block of a monthly report snapshot. A made-up
 * shop answers like Search Console and Analytics do, so totals can be added up
 * by hand. Checked: the numbers and their agreement with the headline, what is
 * asked from Google and what is not, storage switched off, closed and failing
 * sources, the time limit, and the way into a snapshot. In-memory MongoDB.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || 'ab'.repeat(32);

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const M = Object.fromEntries(['Workspace', 'Site', 'GscConnection', 'GscPeriodStat', 'Ga4SiteLink', 'PublishJob', 'AiTracker', 'AiTrackerPrompt', 'AiTrackerScan', 'Content', 'Sitemap', 'Opportunity', 'ReportSnapshot']
  .map((n) => [n, require(`../src/models/${n}`)]));
const reports = require('../src/services/reportService');
const deepService = require('../src/services/reportDeep');
const cache = require('../src/services/dashboardData/cache');
const { listDays } = require('../src/services/dashboardData/range');

const { buildDeep, keepOlderParts, _deps: deps, _internals: int } = deepService;
const realDeps = { ...deps };
const realAnalytics = { ...reports._analyticsDeps };
const { ObjectId } = mongoose.Types;
const ORG = new ObjectId();
const WS = new ObjectId();
const HOST = 'acmeshoes.example';
const PROPERTY = `sc-domain:${HOST}`;
const NOW = new Date('2026-12-29T10:00:00Z');
const GSC_LAST = '2026-12-26'; // Search Console settles in about three days (Pacific time)
const at = (day) => new Date(`${day}T06:00:00Z`);

// ─── The made-up shop ────────────────────────────────────────────

const world = {};
const calls = { gsc: [], ga4: [] };

/** One day of Search Console, before Google hides rare searches. */
function gscDay(day, property) {
  if (day < world.gscFirst) return [];
  const grown = day >= '2026-11-01' ? 2 : 1;
  const base = property === PROPERTY ? `https://${HOST}` : 'https://second.example';
  return [
    { query: 'red shoes', page: `${base}/red`, country: 'usa', device: 'MOBILE', clicks: 4 * grown, impressions: 100, position: 4 },
    { query: 'acmeshoes login', page: `${base}/`, country: 'usa', device: 'DESKTOP', clicks: 6, impressions: 10, position: 1 },
    { query: 'blue shoes', page: `${base}/blue/`, country: 'deu', device: 'DESKTOP', clicks: 1, impressions: 200, position: 14 },
    { query: null, page: `${base}/red`, country: 'fra', device: 'TABLET', clicks: 2, impressions: 30, position: 9 },
  ];
}
function gscAnswer(property, p) {
  const groups = new Map();
  for (const day of listDays(p.startDate, p.endDate)) {
    for (const r of gscDay(day, property)) {
      if (p.dimensions.includes('query') && !r.query) continue;
      const keys = p.dimensions.map((d) => (d === 'date' ? day : r[d]));
      const g = groups.get(keys.join('\n')) || { keys, clicks: 0, impressions: 0, w: 0 };
      const part = p.scope ? 0.5 : 1;
      g.clicks += r.clicks * part;
      g.impressions += r.impressions * part;
      g.w += r.position * r.impressions * part;
      groups.set(keys.join('\n'), g);
    }
  }
  const rows = [...groups.values()].map(({ w, ...g }) => ({ ...g, ctr: g.clicks / g.impressions, position: w / g.impressions }));
  return { rows: rows.sort((a, b) => b.clicks - a.clicks).slice(0, p.rowLimit) };
}

const gaDay = () => [
  { sessionDefaultChannelGroup: 'Organic Search', sessionSource: 'google', landingPage: '/red', sessions: 20, totalUsers: 15, keyEvents: 2, totalRevenue: world.revenue, ecommercePurchases: 1 },
  { sessionDefaultChannelGroup: 'Organic Search', sessionSource: 'google', landingPage: '/blue', sessions: 5, totalUsers: 4, keyEvents: 0, totalRevenue: 0, ecommercePurchases: 0 },
  { sessionDefaultChannelGroup: 'AI Assistant', sessionSource: 'chatgpt.com', landingPage: '/red', sessions: 3, totalUsers: 3, keyEvents: 1, totalRevenue: 0, ecommercePurchases: 0 },
  { sessionDefaultChannelGroup: 'Direct', sessionSource: '(direct)', landingPage: '/', sessions: 10, totalUsers: 9, keyEvents: 1, totalRevenue: 0, ecommercePurchases: 0 },
];
function gaAnswer(body) {
  const dims = (body.dimensions || []).map((d) => d.name);
  const mets = body.metrics.map((m) => m.name);
  const two = body.dateRanges.length > 1;
  const text = JSON.stringify(body.dimensionFilter || {});
  const wanted = (r) => (!body.dimensionFilter ? true : text.includes('Organic Search') ? r.sessionDefaultChannelGroup === 'Organic Search' : r.sessionDefaultChannelGroup === 'AI Assistant');
  const rows = body.dateRanges.flatMap((range) => {
    const groups = new Map();
    for (const day of listDays(range.startDate, range.endDate).filter((d) => d >= world.gaFirst)) {
      for (const r of gaDay().filter(wanted)) {
        const keys = dims.map((d) => (d === 'yearMonth' ? day.slice(0, 7).replace('-', '') : d === 'date' ? day.replace(/-/g, '') : r[d]));
        const g = groups.get(keys.join('|')) || { keys, sum: Object.fromEntries(mets.map((m) => [m, 0])) };
        for (const m of mets) g.sum[m] += r[m];
        groups.set(keys.join('|'), g);
      }
    }
    return [...groups.values()].map((g) => ({
      dimensionValues: [...g.keys, ...(two ? [range.name] : [])].map((value) => ({ value })), metricValues: mets.map((m) => ({ value: String(g.sum[m]) })),
    }));
  });
  return { dimensionHeaders: [...dims, ...(two ? ['dateRange'] : [])].map((name) => ({ name })), metricHeaders: mets.map((name) => ({ name })), rows, metadata: { currencyCode: 'EUR' } };
}

const coded = (code, status) => Object.assign(new Error(code), { code, ...(status ? { cause: { response: { status } } } : {}) });

// ─── Seeds ───────────────────────────────────────────────────────

let numbers = 82000;
async function connectGoogle({ persistData = true, second = false, more = [], ga4 = true } = {}) {
  await M.GscConnection.collection.insertOne({ organizationId: ORG, refreshToken: 'x', accessToken: 'x', connectedAt: at('2026-01-01'), persistData, needsReconnect: false });
  const site = (host, clicks) => ({ _id: new ObjectId(), workspaceId: WS, organizationId: ORG, url: `https://${host}/`, gscPropertyId: `sc-domain:${host}`, gscPropertyType: 'DOMAIN', snapshotStats: { clicks } });
  const sites = [site(HOST, 100), ...(second ? [site('second.example', 5)] : []), ...more.map((host, i) => site(host, 50 - i))];
  await M.Site.collection.insertMany(sites);
  if (ga4) await M.Ga4SiteLink.collection.insertOne({ siteId: sites[0]._id, organizationId: ORG, workspaceId: WS, propertyId: 'properties/777', displayName: 'Shop property' });
  return sites;
}
const workspace = { _id: WS, organizationId: ORG, name: 'Acmeshoes' };
const build = (period, sources = {}, now = NOW) => buildDeep({ workspace, period, sources: { sites: [], gsc: null, tracker: null, ...sources }, now });
const headline = (over) => ({ clicks: 1, impressions: 1, avgPosition: 1, dataThrough: '2026-11-30', history: [], ...over });
const sum = (rows, k) => rows.reduce((s, r) => s + r[k], 0);

before(connect);
after(disconnect);
beforeEach(async () => {
  await clear();
  cache.clear();
  calls.gsc = [];
  calls.ga4 = [];
  Object.assign(world, { gscFirst: '2025-01-01', gaFirst: '2024-01-01', revenue: 7.5, gsc: null, ga4: null });
  Object.assign(deps, {
    limitMs: 15000,
    gscAuth: async () => ({ ok: true }),
    gscQuery: async (_org, property, params) => {
      calls.gsc.push({ property, ...params });
      const other = world.gsc && (await world.gsc(params, property));
      return other || gscAnswer(property, params);
    },
    ga4Auth: async () => ({ ok: true }),
    ga4Report: async (_auth, propertyId, body) => {
      calls.ga4.push({ propertyId, ...body });
      const other = world.ga4 && (await world.ga4(body));
      return other || gaAnswer(body);
    },
  });
  await M.Workspace.collection.insertOne({ ...workspace, workspaceNumber: numbers++ });
});
afterEach(() => {
  Object.assign(deps, realDeps);
  Object.assign(reports._analyticsDeps, realAnalytics);
});

// ─── A finished month ────────────────────────────────────────────

describe('a finished month', () => {
  it('Search Console: lists, months and shares add up to the month', async () => {
    const sites = await connectGoogle();
    const { deep, failed } = await build('2026-11', { sites, gsc: headline() });
    assert.deepEqual(failed, []);
    const g = deep.gsc;
    const clicks = 30 * (8 + 6 + 1 + 2);
    const last = g.months.at(-1);
    assert.deepEqual([last.period, last.clicks, last.impressions], ['2026-11', clicks, 30 * 340]);
    // Google keeps 16 months: seen from late December, October 2025 is the first whole one.
    assert.deepEqual([g.months.length, g.months[0].period], [14, '2025-10']);
    assert.deepEqual([g.daily.length, sum(g.daily, 'clicks')], [30, clicks]);
    assert.equal(sum(g.devices, 'clicks'), clicks);
    assert.equal(sum(g.countries, 'clicks'), clicks);
    assert.deepEqual(g.devices.map((d) => d.label), ['Phone', 'Computer', 'Tablet']);
    assert.deepEqual(g.queries[0], { query: 'red shoes', clicks: 240, impressions: 3000, ctr: 8, position: 4, previous: { clicks: 124, impressions: 3100, position: 4 }, brand: false });
    assert.deepEqual(g.pages.find((p) => p.path === '/red'), { path: '/red', url: `https://${HOST}/red`, clicks: 300, impressions: 3900, ctr: 7.69, position: 5.2, previous: { clicks: 186, impressions: 4030, position: 5.2 } });
    // Hidden searches are in no list: the share says how much is known.
    assert.deepEqual(g.brand, {
      branded: { clicks: 180, impressions: 300, previous: { clicks: 186, impressions: 310 } }, other: { clicks: 270, impressions: 9000, previous: { clicks: 155, impressions: 9300 } }, shownShare: 0.882,
    });
    assert.deepEqual([g.ai.clicks, g.ai.previous.clicks, g.ai.pages.length], [clicks / 2, 31 * 13 / 2, 3]);
    assert.ok(!('sites' in g));
  });

  it('one page is one row, whatever its addresses in Google', async () => {
    const sites = await connectGoogle();
    const row = (path, clicks, impressions, position, host = HOST) => ({ keys: [`https://${host}${path}`], clicks, impressions, position });
    world.gsc = (p) => (String(p.dimensions) !== 'page' ? null : p.startDate === '2026-11-01'
      ? { rows: [row('/boots', 2700, 9000, 3), row('/boots?srsltid=a1', 210, 900, 5), row('/boots/', 60, 100, 8), row('/boots#sizes', 30, 0, 0, `www.${HOST}`), row('/socks', 5, 50, 11)] }
      : { rows: [row('/boots', 2000, 8000, 4), row('/boots?srsltid=b2', 100, 2000, 9), row('/hats', 7, 70, 12)] });
    const { deep } = await build('2026-11', { sites, gsc: headline() });
    const { pages, counts, ai } = deep.gsc;
    assert.deepEqual(pages.map((p) => [p.path, p.clicks]), [['/boots', 3000], ['/socks', 5], ['/hats', 0]]);
    assert.deepEqual(pages[0], { path: '/boots', url: `https://${HOST}/boots`, clicks: 3000, impressions: 10000, ctr: 30, position: 3.2, previous: { clicks: 2100, impressions: 10000, position: 5 } });
    // A new page is no gain, a page that is gone is a loss.
    assert.deepEqual(counts.pages, { all: 2, grew: 1, fell: 1 });
    // What all pages won and lost: one page's part is a part of these.
    assert.deepEqual(deep.gsc.pageMoves, { gained: 905, lost: 7 });
    assert.deepEqual(counts.queries, { all: 3, grew: 1, fell: 2 });
    assert.deepEqual(ai.pages.map((p) => p.path), ['/boots', '/socks'], 'the pages of Google AI answers too');
    assert.deepEqual(deep.ga4.counts.landingPages, { all: 2, grew: 0, fell: 2 });
  });

  it('a list as long as one answer of Google has no known length', async () => {
    const sites = await connectGoogle();
    world.gsc = (p) => (String(p.dimensions) !== 'query' ? null : { rows: Array.from({ length: 5000 }, (_, i) => ({ keys: [`q${i}`], clicks: 5000 - i, impressions: 5000, position: 3 })) });
    const { deep } = await build('2026-11', { sites, gsc: headline() });
    assert.equal(deep.gsc.queries.length, 60);
    assert.equal(deep.gsc.counts.queries, null);
  });

  it('a page has the title of its article, whatever its address looks like', async () => {
    const sites = await connectGoogle();
    await M.Content.collection.insertOne({ workspaceId: WS, contentNumber: numbers++, title: 'Red Shoes: A Fit Guide', createdAt: at('2026-01-01'), publishedAt: at('2026-01-05'), publishedUrl: `https://www.${HOST}/red/?ref=x` });
    const { gsc } = (await build('2026-11', { sites, gsc: headline() })).deep;
    assert.deepEqual(gsc.pages.map((p) => [p.path, p.title]), [['/red', 'Red Shoes: A Fit Guide'], ['/', undefined], ['/blue', undefined]]);
    assert.equal(gsc.ai.pages.find((p) => p.path === '/red').title, 'Red Shoes: A Fit Guide');
  });

  it('the months count every website, the lists the three with most clicks', async () => {
    const sites = await connectGoogle({ more: ['b.example', 'c.example', 'd.example'] });
    const stored = [{ period: '2026-10', clicks: 4 * 403, impressions: 9, ctr: 5, position: 8 }, { period: '2026-11', clicks: 4 * 510, impressions: 9, ctr: 5, position: 8 }];
    const source = headline({ clicks: 4 * 510, history: stored });
    const { deep, failed } = await build('2026-11', { sites, gsc: source });
    const at2025 = (g) => g.months.find((m) => m.period === '2025-11')?.clicks;
    assert.deepEqual([at2025(deep.gsc), deep.gsc.sites, failed], [4 * 390, { counted: 3, of: 4 }, []], 'last year counts the same websites as this year');
    assert.equal(sum(deep.gsc.daily, 'clicks'), 4 * 510);
    assert.equal(sum(deep.gsc.devices, 'clicks'), 3 * 510);
    assert.equal(sum(deep.gsc.countries, 'clicks'), 3 * 510, 'the other countries are not the other website');
    // The fourth website does not answer: older months would be too small, so they are a gap.
    for (const broken of ['GSC_PROPERTY_FORBIDDEN', 'GSC_QUOTA']) {
      cache.clear();
      world.gsc = (_p, property) => { if (property === 'sc-domain:d.example') throw coded(broken); };
      const { months } = (await build('2026-11', { sites, gsc: source })).deep.gsc;
      assert.deepEqual(months.map((m) => m.period), ['2026-10', '2026-11'], broken);
    }
  });

  it('the month in which Analytics began to count is only a part', async () => {
    const sites = await connectGoogle();
    world.gaFirst = '2026-06-10';
    const months = (await build('2026-11', { sites, gsc: headline() })).deep.ga4.months;
    assert.deepEqual(months.map((m) => [m.period, m.partial]), [['2026-06', true], ...['07', '08', '09', '10', '11'].map((m) => [`2026-${m}`, undefined])]);
  });

  it('Analytics: months, channels, pages, assistants and the same month last year', async () => {
    const sites = await connectGoogle();
    const { ga4 } = (await build('2026-11', { sites, gsc: headline() })).deep;
    assert.equal(ga4.currency, 'EUR');
    assert.equal(ga4.months.length, 14);
    assert.deepEqual(ga4.months.at(-1), { period: '2026-11', sessions: 1140, users: 930, keyEvents: 120, revenue: 225, organicSessions: 750, organicKeyEvents: 60, organicRevenue: 225, aiSessions: 90 });
    assert.equal(sum(ga4.channels, 'sessions'), 1140);
    assert.deepEqual(ga4.organic, {
      sessions: 750, keyEvents: 60, revenue: 225, orders: 30, previous: { sessions: 775, keyEvents: 62, revenue: 232.5, orders: 31 }, lastYear: { sessions: 750, keyEvents: 60, revenue: 225, orders: 30 },
    });
    assert.deepEqual(ga4.ai, { sessions: 90, keyEvents: 30, revenue: 0, previous: { sessions: 93, keyEvents: 31, revenue: 0 } });
    assert.deepEqual(ga4.assistants, [{ id: 'chatgpt', label: 'ChatGPT', sessions: 90, keyEvents: 30, previous: { sessions: 93, keyEvents: 31 } }]);
    // Visits and clicks of one page meet, "/blue/" and "/blue" too.
    assert.deepEqual(ga4.landingPages.map((p) => [p.path, p.sessions, p.clicks]), [['/red', 600, 300], ['/blue', 150, 30]]);
  });

  it('a site without revenue has none: not 0, and no currency', async () => {
    world.revenue = 0;
    const { ga4 } = (await build('2026-11', { sites: await connectGoogle(), gsc: headline() })).deep;
    assert.deepEqual([ga4.currency, ga4.months.at(-1).revenue, ga4.organic.revenue, ga4.organic.orders, ga4.channels[0].revenue, ga4.ai.revenue], [null, null, null, null, null, null]);
  });

  it('chances: AI gaps first, then the searches of the month near page one', async () => {
    const sites = await connectGoogle();
    await M.Opportunity.collection.insertMany([
      { workspaceId: WS, status: 'open', source: 'ai_citation_gap', query: 'best shoes', page: '', metrics: { potentialClicks: 12 }, createdAt: at('2026-11-05'), lastSeenAt: at('2026-11-20') },
      { workspaceId: WS, status: 'open', source: 'gsc_striking', query: 'old chance', page: `https://${HOST}/old`, siteId: sites[0]._id, metrics: { potentialClicks: 99, position: 12, impressions: 5000 }, createdAt: at('2026-11-05'), lastSeenAt: at('2026-11-20') },
    ]);
    const { opportunities } = (await build('2026-11', { sites, gsc: headline() })).deep;
    assert.deepEqual(opportunities.map((o) => [o.source, o.query, o.position, o.impressions]), [['ai_citation_gap', 'best shoes', null, null], ['gsc_striking', 'blue shoes', 14, 6000]]);
    assert.ok(opportunities[1].potentialClicks > 0);
  });

  it('the list of chances is cut, and the totals say how many there are', async () => {
    const sites = await connectGoogle();
    await M.Opportunity.collection.insertMany(Array.from({ length: 6 }, (_, i) => ({
      workspaceId: WS, status: i === 5 ? 'dismissed' : 'open', source: 'ai_citation_gap', query: `question ${i}`, page: '', metrics: { potentialClicks: i }, createdAt: at('2026-11-05'), lastSeenAt: at('2026-11-20'),
    })));
    const { opportunities, opportunityTotals } = (await build('2026-11', { sites, gsc: headline() })).deep;
    assert.equal(opportunities.filter((o) => o.source === 'ai_citation_gap').length, 4);
    assert.deepEqual(opportunityTotals, { pageTwo: 1, gaps: 5 });
    // 40 searches on page two with enough views: 24 are kept, 40 are counted.
    const rows = Array.from({ length: 40 }, (_, i) => ({ keys: [`search ${i}`, `https://${HOST}/p`], clicks: 0, impressions: 100 + i, ctr: 0, position: 12 }));
    const near = int.packNear({ rows: [...rows, { keys: ['seen twice', `https://${HOST}/p`], clicks: 0, impressions: 2, ctr: 0, position: 12 }] });
    assert.deepEqual([near.rows.length, near.total, near.rows[0].keyword], [24, 40, 'search 39']);
  });

  it('results of many articles: the worst stay on the list, and the totals count all', () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ title: `Article ${i}`, positionBefore: 10, positionAfter: i < 24 ? 5 : i < 30 ? 10.2 : 14, clicksBefore: 100, clicksAfter: 130 - i }));
    const list = int.bestAndWorst(rows);
    assert.deepEqual([list.length, list[0].title, list[14].title, list[15].title, list[24].title], [25, 'Article 0', 'Article 14', 'Article 50', 'Article 59']);
    assert.deepEqual(int.workTotals(rows), { articles: 60, up: 24, down: 30, same: 6, clicksBefore: 6000, clicksAfter: 60 * 130 - 1770 });
    assert.equal(int.bestAndWorst(rows.slice(0, 25)).length, 25);
    assert.deepEqual(int.workTotals([{ positionBefore: null, positionAfter: 3, clicksBefore: 1, clicksAfter: null }]), { articles: 1, up: 0, down: 0, same: 0, clicksBefore: 0, clicksAfter: 0 });
  });

  it('a stored month wins, and a month that nobody knows is a gap', async () => {
    const sites = await connectGoogle();
    world.gscFirst = '2026-09-15';
    const stored = [{ period: '2026-05', clicks: 111, impressions: 2222, ctr: 5, position: 8 }, { period: '2026-10', clicks: 555, impressions: 6666, ctr: 5, position: 8 }];
    const { months } = (await build('2026-11', { sites, gsc: headline({ history: stored }) })).deep.gsc;
    assert.deepEqual(months.map((m) => [m.period, m.clicks, m.partial]), [
      ['2026-05', 111, undefined], ['2026-09', 16 * 13, true], ['2026-10', 555, undefined], ['2026-11', 510, undefined],
    ]);
  });

  it('nothing private leaves with the block', async () => {
    const sites = await connectGoogle();
    const text = JSON.stringify((await build('2026-11', { sites, gsc: headline() })).deep);
    for (const secret of ['properties/777', 'Shop property', PROPERTY, String(sites[0]._id), String(WS), String(ORG)]) assert.ok(!text.includes(secret), secret);
    assert.ok(text.length < 60000, `${text.length} characters`);
  });
});

// ─── A month that runs ───────────────────────────────────────────

describe('a month that is not over', () => {
  it('ends on the day of the headline and compares with the same first days', async () => {
    const sites = await connectGoogle();
    const { deep, failed } = await build('2026-12', { sites, gsc: headline({ dataThrough: '2026-12-20' }) });
    assert.deepEqual(failed, []);
    assert.equal(deep.gsc.daily.at(-1).date, '2026-12-20');
    assert.deepEqual([deep.gsc.months.at(-1).clicks, deep.gsc.months.at(-1).partial], [20 * 17, true]);
    assert.equal(deep.gsc.queries[0].previous.clicks, 160);
    assert.ok(calls.gsc.every((c) => c.endDate <= '2026-12-20'));
    // Two sources that end on other days: no clicks beside visits.
    assert.ok(deep.ga4.landingPages.every((p) => p.clicks === null));
  });

  it('without a headline it ends on the last settled day', async () => {
    const { deep } = await build('2026-12', { sites: await connectGoogle() });
    assert.equal(deep.gsc.daily.at(-1).date, GSC_LAST);
  });

  it('the estimate of a month is for a whole month, though only a part of it is over', () => {
    const near = [{ rows: [{ keyword: 'a', potentialClicks: 200, impressions: 5000 }], total: 1 }];
    assert.equal(int.mergeNear(near).rows[0].potentialClicks, 200);
    const part = int.mergeNear(near, 20 / 31).rows[0];
    assert.deepEqual([part.potentialClicks, part.impressions], [310, 5000]);
  });

  it('days to compare: February, leap years and whole months', () => {
    assert.deepEqual(int.comparedDays('2026-03', '2026-03-30'), { start: '2026-02-01', end: '2026-02-28', whole: false });
    assert.deepEqual(int.comparedDays('2026-03', '2026-03-31'), { start: '2026-02-01', end: '2026-02-28', whole: true });
    assert.deepEqual(int.comparedDays('2026-02', '2026-02-28'), { start: '2026-01-01', end: '2026-01-31', whole: true });
    assert.deepEqual(int.comparedDays('2026-01', '2026-01-10'), { start: '2025-12-01', end: '2025-12-10', whole: false });
    assert.deepEqual([int.shift('2026-01', -1), int.shift('2025-12', 1), int.monthsUntil('2026-02', 3)], ['2025-12', '2026-01', ['2025-12', '2026-01', '2026-02']]);
  });

  it('a month older than Google keeps: only what is stored', async () => {
    const sites = await connectGoogle();
    const { deep } = await build('2025-01', { sites, gsc: headline({ dataThrough: '2025-01-31', history: [{ period: '2025-01', clicks: 9, impressions: 90, ctr: 10, position: 3 }] }) });
    assert.deepEqual(deep.gsc.months, [{ period: '2025-01', clicks: 9, impressions: 90, ctr: 10, position: 3 }]);
    assert.deepEqual([calls.gsc.length, deep.gsc.queries, deep.gsc.daily], [0, null, []]);
  });
});

// ─── Nothing connected, storage off ──────────────────────────────

describe('what is not asked', () => {
  it('a workspace without connections: no question to Google, no failure, at once', async () => {
    const t0 = Date.now();
    const { deep, failed } = await build('2026-11');
    assert.deepEqual(deep, { v: 1, gsc: null, ga4: null, ai: null, work: null, opportunities: null, health: null });
    assert.deepEqual([failed, calls.gsc.length, calls.ga4.length], [[], 0, 0]);
    assert.ok(Date.now() - t0 < 1500);
  });

  it('storage switched off, or a connection to renew: Search Console stays out', async () => {
    const sites = await connectGoogle({ persistData: false });
    const off = await build('2026-11', { sites });
    assert.deepEqual([off.deep.gsc, off.failed, calls.gsc.length], [null, [], 0]);
    assert.ok(off.deep.ga4, 'Analytics has no such switch');
    await M.GscConnection.updateOne({ organizationId: ORG }, { $set: { persistData: true, needsReconnect: true } });
    assert.deepEqual([(await build('2026-11', { sites })).deep.gsc, calls.gsc.length], [null, 0]);
  });

  it('the same month again within minutes asks nothing', async () => {
    const sites = await connectGoogle();
    await build('2026-11', { sites, gsc: headline() });
    const n = [calls.gsc.length, calls.ga4.length];
    assert.ok(n[0] <= 14 && n[1] === 7, `${n}`);
    await build('2026-11', { sites, gsc: headline() });
    assert.deepEqual([calls.gsc.length, calls.ga4.length], n);
  });
});

// ─── Failures ────────────────────────────────────────────────────

describe('a part that does not come', () => {
  it('one list fails: that list is null and named, the rest stays', async () => {
    const sites = await connectGoogle();
    world.gsc = (p) => { if (p.dimensions[0] === 'country') throw coded('GSC_QUOTA'); };
    world.ga4 = (b) => { if (JSON.stringify(b.dimensions).includes('landingPage')) throw coded('GA4_QUOTA'); };
    const { deep, failed } = await build('2026-11', { sites, gsc: headline() });
    assert.equal(deep.gsc.countries, null);
    assert.equal(deep.gsc.queries.length, 3);
    assert.equal(deep.ga4.landingPages, null);
    assert.equal(deep.ga4.channels.length, 3);
    assert.deepEqual(failed.sort(), ['ga4:GA4_QUOTA', 'gsc:GSC_QUOTA']);
  });

  it('a whole source fails: null and named, the others stay', async () => {
    const sites = await connectGoogle();
    world.gsc = () => { throw coded('GSC_UPSTREAM'); };
    const { deep, failed } = await build('2026-11', { sites, gsc: headline() });
    assert.equal(deep.gsc, null);
    assert.ok(failed.includes('gsc'));
    assert.ok(deep.ga4.landingPages.every((p) => p.clicks === null));
  });

  it('no Google AI data for a property (400) is no failure', async () => {
    const sites = await connectGoogle();
    world.gsc = (p) => { if (p.scope) throw coded('GSC_UPSTREAM', 400); };
    const { deep, failed } = await build('2026-11', { sites, gsc: headline() });
    assert.deepEqual([deep.gsc.ai, failed], [null, []]);
  });

  it('one closed property costs only that site; access taken away is a state', async () => {
    const sites = await connectGoogle({ second: true });
    const both = (await build('2026-11', { sites, gsc: headline() })).deep.gsc;
    assert.equal(both.months.at(-1).clicks, 2 * 510);
    cache.clear();
    world.gsc = (_p, property) => { if (property !== PROPERTY) throw coded('GSC_PROPERTY_FORBIDDEN'); };
    const one = await build('2026-11', { sites, gsc: headline({ clicks: 510 }) });
    assert.deepEqual([one.deep.gsc.months.at(-1).clicks, one.deep.gsc.sites, one.failed], [510, { counted: 1, of: 2 }, []]);
    cache.clear();
    world.gsc = () => { throw coded('GSC_REVOKED'); };
    world.ga4 = () => { throw coded('GA4_REVOKED'); };
    const none = await build('2026-11', { sites, gsc: headline() });
    assert.deepEqual([none.deep.gsc, none.deep.ga4, none.failed], [null, null, []]);
  });

  it('a source that hangs is left out when the time is over, the others are in', async () => {
    const sites = await connectGoogle();
    deps.limitMs = 400;
    const hanging = [];
    world.gsc = () => new Promise((resolve) => { hanging.push(resolve); });
    const t0 = Date.now();
    const { deep, failed } = await build('2026-11', { sites, gsc: headline() });
    const ms = Date.now() - t0;
    assert.ok(ms < 1200, `${ms} ms`);
    assert.equal(deep.gsc, null);
    assert.ok(failed.includes('gsc'));
    assert.equal(deep.ga4.months.at(-1).sessions, 1140);
    assert.equal(realDeps.limitMs, 15000);
    // The questions that still waited for their turn are not sent any more.
    const sent = calls.gsc.length;
    world.gsc = null;
    hanging.forEach((resolve) => resolve(null));
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    assert.equal(calls.gsc.length, sent);
  });

  it('a refresh that failed keeps what the month had', () => {
    const fresh = { v: 1, gsc: { months: [1], countries: null, ai: null }, ga4: null, ai: null, work: null, opportunities: null, health: null };
    const stored = { v: 1, gsc: { months: [0], countries: ['old'], ai: { clicks: 1 } }, ga4: { months: ['old'] }, ai: { months: ['old'] }, work: null, opportunities: ['old'], health: null };
    const kept = keepOlderParts(structuredClone(fresh), ['gsc:GSC_QUOTA', 'ga4', 'opportunities'], stored);
    assert.deepEqual(kept.gsc, { months: [1], countries: ['old'], ai: { clicks: 1 } });
    assert.deepEqual([kept.ga4, kept.opportunities], [{ months: ['old'] }, ['old']]);
    assert.equal(kept.ai, null, 'a part that is simply gone stays gone');
    for (const other of [null, 'x', { v: 2, ga4: {} }]) assert.deepEqual(keepOlderParts(structuredClone(fresh), ['ga4'], other), fresh);
  });
});

// ─── Our own data ────────────────────────────────────────────────

describe('AI answers, work and site health', () => {
  async function monitor(name, domain, engines) {
    const t = await M.AiTracker.create({ workspaceId: WS, domain, name, defaultModels: engines, scanStatus: 'ready' });
    const prompts = await M.AiTrackerPrompt.create(Array.from({ length: 4 }, (_, i) => ({ trackerId: t._id, prompt: `${name} ${i}` })), { ordered: true });
    const brand = domain.split('.')[0].replace(/^./, (c) => c.toUpperCase());
    return async (day, named, asked = prompts.length) => {
      const results = prompts.slice(0, asked).map((p, i) => ({
        promptId: p._id, prompt: p.prompt, platforms: engines.map((e) => ({
          platformId: e, source: 'api', mentioned: i < named, cited: false, error: false, position: i < named ? 1 : null, rankMethod: 'text-order',
          aiResponse: i < named ? `**${brand}** is a good pick.` : 'Nobody stands out.', brandRanking: i < named ? [{ brandName: brand, isTargetBrand: true, mentionCount: 1 }] : [], citedUrls: i === 0 ? [`https://${domain}/a`] : [],
        })),
      }));
      await M.AiTrackerScan.create({
        trackerId: t._id, status: 'ready', trigger: 'refresh_all', startedAt: at(day), completedAt: at(day), results, engines: engines.map((id) => ({ id, source: 'api' })),
        competitorResults: [{ competitorId: new ObjectId(), name: brand, isOwn: true, mentions: named * engines.length, citations: 0, visibility: 0 }],
      });
    };
  }

  it('one line per month from its last scan; engines now and at the start of the month', async () => {
    const scan = await monitor('Acmeshoes', HOST, ['chatgpt', 'perplexity']);
    await scan('2026-09-10', 1);
    await scan('2026-11-05', 2);
    await scan('2026-11-25', 3);
    await scan('2026-12-10', 4);
    const { ai } = (await build('2026-11')).deep;
    assert.deepEqual(ai.months.map((m) => [m.period, m.mentionRate, m.linkRate, m.answers, m.scans]), [['2026-09', 25, 25, 8, 1], ['2026-11', 75, 25, 8, 2]], 'October has no scan: a gap');
    assert.deepEqual(ai.engines, ['chatgpt', 'perplexity'].map((platformId) => ({ platformId, answers: 4, named: 3, linked: 1, previous: { answers: 4, named: 1, linked: 1 } })));
  });

  it('added questions are no fall: a new line, and no time before next to the engines', async () => {
    const scan = await monitor('Acmeshoes', HOST, ['chatgpt']);
    await scan('2026-09-10', 2, 2);
    await scan('2026-10-10', 2, 2);
    await scan('2026-11-10', 2, 4);
    const { ai } = (await build('2026-11')).deep;
    assert.deepEqual(ai.months.map((m) => [m.period, m.mentionRate, m.break === true]), [['2026-09', 100, false], ['2026-10', 100, false], ['2026-11', 50, true]]);
    assert.deepEqual(ai.engines.map((e) => [e.answers, e.named, e.previous]), [[4, 2, null]]);
  });

  it('two monitors count together, and an engine only one had before has no comparison', async () => {
    const a = await monitor('One', HOST, ['chatgpt']);
    const b = await monitor('Two', 'other.example', ['chatgpt', 'gemini']);
    await a('2026-10-10', 2);
    await a('2026-11-10', 4);
    await b('2026-11-12', 0);
    const { ai } = (await build('2026-11')).deep;
    const last = ai.months.at(-1);
    assert.deepEqual([last.answers, last.mentionRate, last.break], [12, 33, true]);
    assert.deepEqual(ai.engines.map((e) => [e.platformId, e.answers, e.named, e.previous]), [['chatgpt', 8, 4, null], ['gemini', 4, 0, null]]);
  });

  it('articles that went live in the month, and the newest crawl of the site before its end', async () => {
    const [site] = await connectGoogle({ ga4: false });
    const article = (title, day) => ({ workspaceId: WS, contentNumber: numbers++, title, createdAt: at('2026-10-01'), publishedAt: at(day), publishedUrl: `https://${HOST}/${title.toLowerCase()}` });
    await M.Content.collection.insertMany([article('Second', '2026-11-20'), article('First', '2026-11-02'), article('Later', '2026-12-02')]);
    const map = (url, crawls) => ({ workspaceId: WS, organizationId: ORG, url, crawlStatus: 'completed', crawlHistory: crawls.map(([day, totalFound]) => ({ crawledAt: at(day), status: 'completed', stats: { totalFound, errors: 1, redirects: 2, noindex: 3 } })) });
    await M.Sitemap.collection.insertMany([map(`https://www.${HOST}/`, [['2026-12-20', 99], ['2026-11-21', 80]]), map('https://elsewhere.example/', [['2026-11-28', 5000]])]);
    const { work, health } = (await build('2026-11', { sites: [site], gsc: headline() })).deep;
    assert.deepEqual(work, { published: [{ title: 'First', url: `https://${HOST}/first`, date: '2026-11-02' }, { title: 'Second', url: `https://${HOST}/second`, date: '2026-11-20' }], updated: null, results: [] });
    // An older article that was sent to the site again is named, once, with its newest day.
    const old = { ...article('Older', '2026-08-02'), _id: new ObjectId() };
    await M.Content.collection.insertOne(old);
    const job = (day) => ({ workspaceId: WS, contentId: old._id, action: 'publish', state: 'succeeded', finishedAt: at(day), result: { remoteStatus: 'published' }, idempotencyKey: `k${day}` });
    await M.PublishJob.collection.insertMany([job('2026-11-09'), job('2026-11-15'), job('2026-12-03')]);
    const again = (await build('2026-11', { sites: [site], gsc: headline() })).deep.work;
    assert.deepEqual([again.updated, again.updatedArticles], [1, [{ title: 'Older', url: `https://${HOST}/older`, date: '2026-11-15' }]]);
    assert.deepEqual(health, { asOf: at('2026-11-21').toISOString(), pages: 80, errors: 1, redirects: 2, noindex: 3 });
  });
});

describe('searches that hold the client\'s name', () => {
  it('whole words, with or without a space, never inside another word', () => {
    const is = int.brandTest(['Acme Shoes', 'AS']);
    for (const q of ['acme shoes', 'acmeshoes login', 'the acme-shoes shop', 'ACME SHOES']) assert.equal(is(q), true, q);
    for (const q of ['shoes', 'acme', 'macmeshoesx', 'as good as new', '']) assert.equal(is(q), false, q);
    assert.equal(int.brandTest(['', null, 'AB']), null, 'no name known: no split');
    assert.equal(int.brandTest(['a.b(c'])('buy a.b(c now'), true);
  });
});

// ─── In the snapshot ─────────────────────────────────────────────

describe('the way into a snapshot', () => {
  beforeEach(() => {
    reports._analyticsDeps.now = () => NOW;
    reports._analyticsDeps.ga4Reports = async () => { throw coded('GA4_QUOTA'); };
  });
  const month = (over) => ({ workspaceId: WS, organizationId: ORG, siteId: null, period: '2026-11', clicks: 510, impressions: 10200, ctr: 5, position: 8, dataThrough: '2026-11-30', isPartial: false, ...over });

  it('a preview and a stored month carry the block; a failed refresh keeps the older parts', async () => {
    const [site] = await connectGoogle();
    await M.GscPeriodStat.collection.insertOne(month({ siteId: site._id }));
    const preview = await reports.previewSnapshotData(WS, '2026-11');
    assert.equal(preview.deep.v, 1);
    assert.equal(preview.deep.gsc.queries.length, 3);
    assert.equal(await M.ReportSnapshot.countDocuments(), 0, 'a preview stores nothing');

    await reports.generateSnapshot(WS, '2026-11');
    cache.clear();
    world.gsc = (p) => { if (p.dimensions[0] !== 'date') throw coded('GSC_QUOTA'); };
    world.ga4 = () => { throw coded('GA4_QUOTA'); };
    await reports.generateSnapshot(WS, '2026-11');
    const stored = await M.ReportSnapshot.findOne({ workspaceId: WS, period: '2026-11' }).lean();
    assert.equal(stored.data.deep.gsc.queries.length, 3);
    assert.equal(stored.data.deep.ga4.months.length, 14);
    const error = stored.data.sourceErrors.find((e) => e.source === 'deep');
    assert.ok(error && /ga4/.test(error.error));
    // The client link does not speak of it: the month has its numbers.
    const link = reports._publicReportBody(stored, '', null);
    assert.ok(!('deep' in link) && !(link.sourcesUnavailable || []).includes('deep'));
  });

  it('a report never fails because of the block', async () => {
    const [site] = await connectGoogle();
    await M.GscPeriodStat.collection.insertOne(month({ siteId: site._id }));
    deps.gscAuth = async () => { throw new Error('broken'); };
    deps.ga4Auth = () => { throw new Error('broken'); };
    const data = await reports.previewSnapshotData(WS, '2026-11');
    assert.deepEqual([data.deep.gsc, data.deep.ga4, data.gsc.clicks], [null, null, 510]);
  });
});
