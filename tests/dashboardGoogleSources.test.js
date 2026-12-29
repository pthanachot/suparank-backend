'use strict';
/**
 * Client Dashboard: Search Console, Analytics and Bing. A small made-up site
 * answers like the providers do (hidden queries, two pages for one search,
 * users that cannot be added), so every number can be checked by hand.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || 'ab'.repeat(32);

const gscService = require('../src/services/gscService');
const ga4Service = require('../src/services/ga4Service');
const bingService = require('../src/services/bingService');
const cache = require('../src/services/dashboardData/cache');
const { runDashboardQuery, connectionStates } = require('../src/services/dashboardData');
const { listDays, addDays, parseRange } = require('../src/services/dashboardData/range');
const Models = Object.fromEntries(['Site', 'GscConnection', 'Ga4Connection', 'Ga4SiteLink', 'BingConnection', 'BingSiteLink', 'Workspace']
  .map((n) => [n, require(`../src/models/${n}`)]));

// The other sources have tests of their own and need a database.
for (const name of ['ai', 'aiv', 'content', 'health', 'pages', 'changes']) {
  const id = require.resolve('../src/services/dashboardData').replace(/index\.js$/, `sources/${name}.js`);
  require.cache[id] = { id, filename: id, loaded: true, exports: { run: async () => ({}), state: async () => ({ status: 'not_linked' }) } };
}

const NOW = new Date('2026-12-29T10:00:00Z');
const GSC_LAST = '2026-12-26';
const GA_LAST = '2026-12-28';
const ORG = 'a'.repeat(24);
const WS = 'b'.repeat(24);
const SITE = 'c'.repeat(24);
const CTX = { orgId: ORG, workspaceId: WS, siteId: SITE, audience: 'agency' };

// ─── the made-up rows ───────────────────────────────────────────

const lean = (value) => {
  const q = { select: () => q, lean: async () => (value ? structuredClone(value) : null) };
  return q;
};
const db = {};
function resetDb() {
  Object.assign(db, {
    Site: { _id: SITE, organizationId: ORG, workspaceId: WS, url: 'https://shop.example/', gscPropertyId: 'sc-domain:shop.example', gscPropertyType: 'DOMAIN' },
    GscConnection: { refreshToken: 'x', connectedAt: new Date('2026-01-01') },
    Ga4Connection: { refreshToken: 'x', connectedAt: new Date('2026-01-01') },
    Ga4SiteLink: { siteId: SITE, organizationId: ORG, propertyId: 'properties/1', displayName: 'Shop' },
    BingConnection: { authType: 'apikey', apiKey: 'x', connectedAt: new Date('2026-01-01') },
    BingSiteLink: { siteId: SITE, organizationId: ORG, bingSiteUrl: 'https://shop.example/' },
    Workspace: { _id: WS, workspaceNumber: 42 },
  });
}
for (const [name, Model] of Object.entries(Models)) {
  Model.findById = () => lean(db[name]);
  Model.findOne = () => lean(db[name]);
}

/** Search Console: the rows of a day before Google hides anything. */
const gscDay = (day) => {
  const i = Math.round((Date.parse(day) - Date.parse('2025-01-01')) / 864e5);
  if (day < world.gscFirst || day > world.gscLast) return [];
  return [
    { query: 'shop shoes', page: 'https://shop.example/shoes', country: 'usa', device: 'DESKTOP', clicks: 10 + (i % 7), impressions: 100, position: 3 },
    { query: 'red shoes', page: 'https://shop.example/red', country: 'deu', device: 'MOBILE', clicks: 2, impressions: 60 + (i % 3), position: 8 },
    { query: 'help shoes', page: 'https://help.shop.example/size%20guide', country: 'usa', device: 'MOBILE', clicks: 1, impressions: 40, position: 15 },
    { query: null, page: 'https://shop.example/red', country: 'zzz', device: 'TABLET', clicks: 5, impressions: 50, position: 20 },
  ];
};
const AI_START = '2026-05-18';
const calls = { gsc: [], ga4: [], bing: 0 };
const world = {};
function resetWorld() {
  Object.assign(world, { gscFirst: '2025-01-01', gscLast: '2099-01-01', gscError: null, aiError: null, gaFirst: '2024-01-01', revenue: 7, gaMeta: {}, timeZone: 'America/New_York', bingFirst: '2026-07-01', bingLast: '2026-12-26', gaError: null });
  calls.gsc = []; calls.ga4 = []; calls.bing = 0;
  resetDb();
  cache.clear();
  gscService._clearQuotaPause();
}
test.beforeEach(resetWorld);

const real = { query: gscService.querySearchAnalytics };
gscService.getAuthContext = async () => ({ orgId: ORG });
ga4Service.getAuthContext = async () => ({ orgId: ORG });

gscService.querySearchAnalytics = async (orgId, property, p) => {
  calls.gsc.push(p);
  if (world.gscError) throw world.gscError;
  if (p.scope && world.aiError) throw world.aiError;
  const groups = new Map();
  for (const day of listDays(p.startDate, p.endDate)) {
    if (p.scope && day < AI_START) continue;
    for (const r of gscDay(day)) {
      const wants = (p.dimensionFilterGroups?.[0]?.filters || []).every((f) => String(r[f.dimension]).toLowerCase() === f.expression.toLowerCase());
      if (!wants) continue;
      if (p.dimensions.includes('query') && !r.query) continue; // hidden
      const keys = p.dimensions.map((d) => (d === 'date' ? day : r[d]));
      const id = keys.join('\n');
      const g = groups.get(id) || { keys, clicks: 0, impressions: 0, w: 0 };
      const share = p.scope ? 0.1 : 1;
      g.clicks += r.clicks * share;
      g.impressions += r.impressions * share;
      g.w += r.position * r.impressions * share;
      groups.set(id, g);
    }
  }
  const rows = [...groups.values()].map(({ w, ...g }) => ({ ...g, ctr: g.clicks / g.impressions, position: w / g.impressions }))
    .sort((a, b) => b.clicks - a.clicks).slice(0, p.rowLimit);
  return { rows };
};

/** Analytics: visits per day by channel, source, page, device and country. */
const gaDay = (day) => (day < world.gaFirst ? [] : [
  { sessionDefaultChannelGroup: 'Organic Search', sessionSource: 'google', landingPage: '/shoes', deviceCategory: 'desktop', countryId: 'US', sessions: 50, engagedSessions: 30, keyEvents: 2, totalRevenue: world.revenue, visitors: ['a', 'b', 'c'] },
  { sessionDefaultChannelGroup: 'Direct', sessionSource: '(direct)', landingPage: '(not set)', deviceCategory: 'mobile', countryId: '(not set)', sessions: 30, engagedSessions: 10, keyEvents: 1, totalRevenue: 0, visitors: ['a', 'd'] },
  { sessionDefaultChannelGroup: 'AI Assistant', sessionSource: 'chatgpt.com', landingPage: '/shoes', deviceCategory: 'desktop', countryId: 'DE', sessions: 4, engagedSessions: 4, keyEvents: 1, totalRevenue: 0, visitors: ['e'] },
  { sessionDefaultChannelGroup: 'Referral', sessionSource: 'www.perplexity.ai', landingPage: '/red', deviceCategory: 'desktop', countryId: 'DE', sessions: 2, engagedSessions: 1, keyEvents: 0, totalRevenue: 0, visitors: ['f'] },
]);
function gaMatches(expr, r) {
  if (!expr) return true;
  if (expr.andGroup) return expr.andGroup.expressions.every((e) => gaMatches(e, r));
  if (expr.orGroup) return expr.orGroup.expressions.some((e) => gaMatches(e, r));
  const { fieldName, stringFilter } = expr.filter;
  const v = String(r[fieldName] ?? '');
  if (stringFilter.matchType === 'EXACT') return v.toLowerCase() === stringFilter.value.toLowerCase();
  return new RegExp(stringFilter.value, 'i').test(v);
}
ga4Service.runReport = async (ctx, property, body) => {
  calls.ga4.push(body);
  if (world.gaError) throw world.gaError;
  const dims = (body.dimensions || []).map((d) => d.name);
  const mets = body.metrics.map((m) => m.name);
  const two = body.dateRanges.length > 1;
  const rows = [];
  for (const range of body.dateRanges) {
    if (range.startDate === 'yesterday') continue;
    const groups = new Map();
    for (const day of listDays(range.startDate, range.endDate)) {
      for (const r of gaDay(day)) {
        if (!gaMatches(body.dimensionFilter, r)) continue;
        const keys = dims.map((d) => (d === 'date' ? day.replace(/-/g, '') : r[d]));
        const g = groups.get(keys.join('|')) || { keys, sum: { sessions: 0, engagedSessions: 0, keyEvents: 0, totalRevenue: 0 }, people: new Set() };
        for (const k of Object.keys(g.sum)) g.sum[k] += r[k];
        r.visitors.forEach((v) => g.people.add(v));
        groups.set(keys.join('|'), g);
      }
    }
    for (const g of groups.values()) {
      rows.push({
        dimensionValues: [...g.keys, ...(two ? [range.name] : [])].map((value) => ({ value })),
        metricValues: mets.map((m) => ({ value: String(m === 'totalUsers' ? g.people.size : g.sum[m]) })),
      });
    }
  }
  return {
    dimensionHeaders: [...dims, ...(two ? ['dateRange'] : [])].map((name) => ({ name })), metricHeaders: mets.map((name) => ({ name })),
    rows, metadata: { currencyCode: 'EUR', timeZone: world.timeZone, ...world.gaMeta },
  };
};
bingService.getDaily = async () => {
  calls.bing += 1;
  return listDays(world.bingFirst, world.bingLast).map((date) => ({ date, clicks: 3, impressions: 30 }));
};

const ask = async (queries, over = {}) => (await runDashboardQuery({ ctx: CTX, range: { preset: '7d' }, compare: 'previous', queries, now: NOW, ...over })).results;
const one = async (q, over) => (await ask([{ id: 'q', ...q }], over)).q;
const fail = (code, status) => Object.assign(new Error(code), { code, ...(status ? { cause: { response: { status } } } : {}) });
const near = (a, b, d = 0.011) => assert.ok(Math.abs(a - b) <= d, `${a} is not ${b}`);
const sum = (list) => list.reduce((a, b) => a + b, 0);

// ─── Search Console ─────────────────────────────────────────────

test('Search Console: seven full days, weighted rates, and all ranges from one call', async () => {
  const metrics = ['gsc.clicks', 'gsc.impressions', 'gsc.ctr', 'gsc.position'];
  const r = await ask([{ id: 'kpi', metrics }, { id: 'line', metrics, dimension: 'date' }]);
  const { kpi, line } = r;
  assert.equal(kpi.status, 'ok');
  assert.deepEqual(kpi.range, { start: '2026-12-20', end: GSC_LAST });
  assert.deepEqual(kpi.previousRange, { start: '2026-12-13', end: '2026-12-19' });
  assert.deepEqual([kpi.dataThrough, kpi.settlingFrom, kpi.stale], [GSC_LAST, null, false]);
  const rows = listDays('2026-12-20', GSC_LAST).flatMap(gscDay);
  const clicks = sum(rows.map((x) => x.clicks));
  const impressions = sum(rows.map((x) => x.impressions));
  assert.equal(kpi.totals['gsc.clicks'].value, clicks);
  near(kpi.totals['gsc.ctr'].value, (clicks / impressions) * 100);
  near(kpi.totals['gsc.position'].value, sum(rows.map((x) => x.position * x.impressions)) / impressions, 0.05);
  assert.equal(kpi.totals['gsc.ctr'].changePct, null);
  assert.equal(line.series.dates.length, 7);
  assert.equal(sum(line.series.values['gsc.clicks']), clicks, 'the line adds up to the total');
  assert.equal(sum(line.series.previous['gsc.clicks']), line.totals['gsc.clicks'].previous);
  assert.equal(calls.gsc.length, 1);
  for (const preset of ['28d', '90d', '6m', 'last_month', 'this_month']) await ask([{ id: 'a', metrics, dimension: 'date' }], { range: { preset } });
  await ask([{ id: 'a', metrics }], { compare: 'year' });
  assert.equal(calls.gsc.length, 1, 'changing the range asks Google nothing');
});

test('Search Console: days that Google has not sent yet are no zeros', async () => {
  const usual = await one({ metrics: ['gsc.clicks'] });
  world.gscLast = '2026-12-24';
  cache.clear();
  const r = await ask([
    { id: 'kpi', metrics: ['gsc.clicks', 'gsc.aiClicks'] }, { id: 'line', metrics: ['gsc.clicks'], dimension: 'date' },
    { id: 'rows', metrics: ['gsc.clicks'], dimension: 'gsc.page' }, { id: 'phone', metrics: ['gsc.clicks'], filters: { device: 'mobile' } },
  ]);
  for (const x of Object.values(r)) {
    assert.deepEqual([x.range, x.previousRange], [{ start: '2026-12-18', end: '2026-12-24' }, { start: '2026-12-11', end: '2026-12-17' }]);
    assert.deepEqual([x.dataThrough, x.notes.includes('gsc_late')], ['2026-12-24', true]);
  }
  assert.equal(r.kpi.totals['gsc.clicks'].change, usual.totals['gsc.clicks'].change, 'the same site: no fall because Google is late');
  assert.ok(r.line.series.values['gsc.clicks'].every((v) => v > 0));
  assert.ok(!usual.notes.includes('gsc_late'));
  // More than three days without a row is the site, not Google.
  world.gscLast = '2026-12-21';
  cache.clear();
  const quiet = await one({ metrics: ['gsc.clicks'] });
  assert.deepEqual([quiet.dataThrough, quiet.notes], [GSC_LAST, []]);
});

test('Search Console: the average position is not the average of days, and a day without impressions has none', async () => {
  const day = gscService.querySearchAnalytics;
  gscService.querySearchAnalytics = async () => ({ rows: [
    { keys: ['2025-09-03'], clicks: 0, impressions: 1, position: 1 },
    { keys: ['2026-12-24'], clicks: 1, impressions: 1000, position: 10 }, { keys: ['2026-12-26'], clicks: 9, impressions: 10, position: 1 },
  ] });
  try {
    const r = await one({ metrics: ['gsc.position', 'gsc.ctr', 'gsc.clicks'], dimension: 'date' });
    near(r.totals['gsc.position'].value, 9.9);
    near(r.totals['gsc.ctr'].value, 0.99);
    const at = r.series.dates.indexOf('2026-12-25');
    assert.deepEqual([r.series.values['gsc.clicks'][at], r.series.values['gsc.position'][at], r.series.values['gsc.ctr'][at]], [0, null, null]);
    assert.deepEqual([r.totals['gsc.position'].previous, r.totals['gsc.clicks'].previous], [null, 0], 'nobody searched: no place, and a real 0');
  } finally {
    gscService.querySearchAnalytics = day;
  }
});

test('Search Console: hidden queries are the rest, never part of the rows, never lost', async () => {
  const metrics = ['gsc.clicks', 'gsc.impressions', 'gsc.ctr', 'gsc.position'];
  const r = await one({ metrics, dimension: 'gsc.query', limit: 2 });
  assert.deepEqual(r.rows.map((x) => x.label), ['shop shoes', 'red shoes']);
  assert.equal(r.truncated, true);
  for (const m of ['gsc.clicks', 'gsc.impressions']) assert.equal(sum(r.rows.map((x) => x.values[m])) + r.rest.values[m], r.totals[m].value, m);
  near(r.rest.values['gsc.ctr'], (r.rest.values['gsc.clicks'] / r.rest.values['gsc.impressions']) * 100);
  assert.equal(r.rest.values['gsc.position'], null);
  assert.ok(r.notes.includes('gsc_hidden_queries'));
  assert.equal(r.rows[0].previous['gsc.impressions'], 700);
  const only = await one({ metrics: ['gsc.ctr'], dimension: 'gsc.query', limit: 3 });
  assert.equal(only.rest, undefined, 'a rate alone has no rest');
});

test('Search Console: page rows are not added up, other hosts say so, the name can be read', async () => {
  const r = await one({ metrics: ['gsc.clicks'], dimension: 'gsc.page' });
  assert.equal(r.rest, undefined);
  assert.deepEqual(r.rows.map((x) => x.label), ['/shoes', '/red', 'help.shop.example/size guide']);
  assert.equal(r.rows[2].meta.url, 'https://help.shop.example/size%20guide');
  assert.equal(r.totals['gsc.clicks'].value, sum(listDays('2026-12-20', GSC_LAST).flatMap(gscDay).map((x) => x.clicks)));
});

test('Search Console: countries and devices have names and agree with the total', async () => {
  const r = await ask([{ id: 'c', metrics: ['gsc.clicks'], dimension: 'gsc.country' }, { id: 'd', metrics: ['gsc.clicks', 'gsc.position'], dimension: 'gsc.device' }]);
  assert.deepEqual(r.c.rows.map((x) => [x.key, x.label]), [['usa', 'United States'], ['zzz', 'Not known'], ['deu', 'Germany']]);
  assert.equal(sum(r.c.rows.map((x) => x.values['gsc.clicks'])), r.c.totals['gsc.clicks'].value);
  assert.deepEqual(new Set(r.d.rows.map((x) => x.label)), new Set(['Computer', 'Phone', 'Tablet']));
  assert.equal(r.d.rest, undefined);
});

test('Search Console: a page that is new has 0 before, a query that is new is not known', async () => {
  const before = gscService.querySearchAnalytics;
  gscService.querySearchAnalytics = async (o, s, p) => {
    if (p.dimensions[0] === 'date') return before(o, s, p);
    const key = p.dimensions[0] === 'page' ? 'https://shop.example/new' : 'new words';
    return { rows: p.startDate === '2026-12-20' ? [{ keys: [key], clicks: 9, impressions: 90, position: 4 }] : [] };
  };
  try {
    const m = ['gsc.clicks', 'gsc.position'];
    const r = await ask([{ id: 'p', metrics: m, dimension: 'gsc.page' }, { id: 'q', metrics: m, dimension: 'gsc.query' }]);
    assert.deepEqual(r.p.rows[0].previous, { 'gsc.clicks': 0, 'gsc.position': null });
    assert.equal(r.q.rows[0].previous, null);
  } finally {
    gscService.querySearchAnalytics = before;
  }
});

test('Search Console: searches close to the top, those that could bring the most first', async () => {
  const r = await one({ metrics: ['gsc.impressions', 'gsc.position', 'gsc.clicks'], dimension: 'gsc.nearPageOne' }, { range: { preset: '28d' } });
  assert.deepEqual(r.rows.map((x) => x.label), ['red shoes', 'help shoes'], 'place 3 is not on the list, hidden searches neither');
  assert.equal(r.rows[1].meta.potential, Math.round(28 * 40 * 0.05) - 28);
  assert.ok(r.rows[0].meta.potential >= r.rows[1].meta.potential);
  assert.equal(r.rows[1].sub, 'help.shop.example/size guide');
  assert.equal(r.rows[0].previous['gsc.clicks'], 56);
});

test('Search Console: a filter changes numbers and rows together', async () => {
  const filters = { device: 'mobile', country: 'usa' };
  const r = await ask([{ id: 'k', metrics: ['gsc.clicks'] }, { id: 'q', metrics: ['gsc.clicks'], dimension: 'gsc.query' }], { filters });
  assert.equal(r.k.totals['gsc.clicks'].value, 7);
  assert.deepEqual(r.q.rows.map((x) => x.label), ['help shoes']);
  assert.equal(r.q.rest, undefined);
  const none = await one({ metrics: ['gsc.clicks'] }, { filters: { country: 'fra' } });
  assert.deepEqual([none.status, none.totals['gsc.clicks'].value], ['ok', 0], 'nobody from France is a real 0');
  const engine = await one({ metrics: ['gsc.clicks'] }, { filters: { engine: 'chatgpt' } });
  assert.ok(engine.notes.includes('filter_not_used'));
});

test('Google AI: part of all clicks, from its first day, never a made-up zero before it', async () => {
  const m = ['gsc.clicks', 'gsc.aiClicks', 'gsc.aiImpressions'];
  const r = await one({ metrics: m, dimension: 'date' }, { range: { start: '2026-05-10', end: '2026-05-25' } });
  assert.equal(r.series.values['gsc.aiClicks'][0], null);
  assert.ok(r.series.values['gsc.aiClicks'][8] > 0);
  assert.equal(r.totals['gsc.aiClicks'].previous, null);
  assert.ok(r.totals['gsc.clicks'].previous > 0, 'the other numbers keep their comparison');
  assert.ok(r.notes.includes('range_cut') && r.notes.includes('previous_incomplete'));
  assert.ok(calls.gsc.filter((c) => c.scope).every((c) => c.scope === 'generativeAi' && c.type === 'web' && c.startDate >= AI_START));
  const total = await one({ metrics: ['gsc.clicks', 'gsc.aiClicks'] });
  assert.equal(total.totals['gsc.clicks'].value, sum(listDays('2026-12-20', GSC_LAST).flatMap(gscDay).map((x) => x.clicks)), 'AI clicks are not added to all clicks');
  const pages = await one({ metrics: ['gsc.aiImpressions'], dimension: 'gsc.aiPage' });
  assert.equal(pages.rows[0].label, '/red');
});

test('Google AI: a property without it is unavailable, and only its own numbers are missing', async () => {
  world.aiError = fail('GSC_UPSTREAM', 400);
  const r = await ask([
    { id: 'ai', metrics: ['gsc.aiClicks'] }, { id: 'both', metrics: ['gsc.clicks', 'gsc.aiClicks'] }, { id: 'pages', metrics: ['gsc.aiClicks'], dimension: 'gsc.aiPage' },
  ]);
  assert.equal(r.ai.status, 'unavailable');
  assert.equal(r.pages.status, 'unavailable');
  assert.equal(r.both.status, 'ok');
  assert.equal(r.both.totals['gsc.aiClicks'].value, null);
  const before = calls.gsc.length;
  await ask([{ id: 'ai', metrics: ['gsc.aiClicks'] }]);
  assert.equal(calls.gsc.length, before, 'not asked again and again');
  cache.clear();
  world.aiError = fail('GSC_UPSTREAM', 500);
  assert.equal((await one({ metrics: ['gsc.aiClicks'] })).status, 'error', 'a failure is not "unavailable"');
});

test('Search Console: a young property has no comparison and no zeros before its first day', async () => {
  world.gscFirst = '2026-12-01';
  const r = await one({ metrics: ['gsc.clicks'], dimension: 'date' }, { range: { preset: '28d' } });
  assert.equal(r.totals['gsc.clicks'].previous, null);
  assert.equal(r.previousRange, null);
  assert.ok(r.notes.includes('previous_incomplete'));
  world.gscFirst = '2026-12-15';
  cache.clear();
  const young = await one({ metrics: ['gsc.clicks'], dimension: 'date' }, { range: { preset: '28d' } });
  assert.equal(young.series.values['gsc.clicks'][0], null);
  assert.ok(young.notes.includes('range_cut'));
});

test('Search Console: twelve months have no comparison (Google keeps 16), and nothing older is asked', async () => {
  for (const compare of ['previous', 'year']) {
    const r = await one({ metrics: ['gsc.clicks'], dimension: 'date' }, { range: { preset: '12m' }, compare });
    assert.equal(r.totals['gsc.clicks'].previous, null, compare);
    assert.equal(r.series.previous, undefined);
    assert.equal(r.series.bucket, 'week');
    assert.ok(r.notes.includes('previous_incomplete'));
  }
  assert.ok(calls.gsc.every((c) => c.startDate >= '2025-09-02'));
  cache.clear();
  const early = await one({ metrics: ['gsc.clicks'] }, { range: { preset: 'this_month' }, now: new Date('2026-12-02T12:00:00Z') });
  assert.deepEqual([early.status, early.notes], ['empty', ['range_too_new']]);
});

// ─── states and failures ────────────────────────────────────────

test('a disconnect, a lock, a removed site or link counts at once, whatever is kept', async () => {
  const q = [{ id: 's', metrics: ['gsc.clicks'] }, { id: 'g', metrics: ['ga4.sessions'] }, { id: 'b', metrics: ['bing.clicks'] }];
  const states = async (over) => { const r = await ask(q, over); return [r.s.status, r.g.status, r.b.status]; };
  assert.deepEqual(await states(), ['ok', 'ok', 'ok']);
  const n = calls.gsc.length;
  db.Site.locked = true;
  assert.deepEqual(await states(), ['locked', 'locked', 'locked']);
  resetDb();
  db.GscConnection = null;
  db.Ga4SiteLink = null;
  db.BingConnection.needsReconnect = true;
  const r = await ask(q);
  assert.deepEqual([r.s.status, r.g.status, r.b.status], ['not_connected', 'not_linked', 'needs_reconnect']);
  assert.deepEqual(r.s.totals, {}, 'no number');
  resetDb();
  db.Site.workspaceId = 'd'.repeat(24);
  assert.deepEqual(await states(), ['not_linked', 'not_linked', 'not_linked'], 'a site of another workspace');
  resetDb();
  db.Ga4SiteLink.organizationId = 'd'.repeat(24);
  assert.equal((await ask(q)).g.status, 'not_linked', 'a link made before the workspace moved');
  resetDb();
  assert.deepEqual(await states({ ctx: { ...CTX, siteId: null } }), ['not_linked', 'not_linked', 'not_linked']);
  assert.equal(calls.gsc.length, n, 'and no call was made for any of it');
});

test('another Google account never sees the numbers of the one before', async () => {
  await one({ metrics: ['gsc.clicks'] });
  db.GscConnection.connectedAt = new Date('2026-12-29');
  await one({ metrics: ['gsc.clicks'] });
  assert.equal(calls.gsc.length, 2);
});

test('provider errors become a status of their own queries', async () => {
  const cases = [
    ['GSC_REVOKED', 'needs_reconnect', []], ['GSC_PROPERTY_FORBIDDEN', 'needs_reconnect', ['property_forbidden']],
    ['GSC_QUOTA', 'quota', []], ['GSC_UPSTREAM', 'error', []], ['DASH_BUSY', 'busy', []], ['DASH_TIMEOUT', 'error', []],
  ];
  for (const [code, status, notes] of cases) {
    cache.clear();
    world.gscError = fail(code);
    const r = await ask([{ id: 's', metrics: ['gsc.clicks'] }, { id: 'g', metrics: ['ga4.sessions'] }]);
    assert.deepEqual([r.s.status, r.s.notes, r.g.status], [status, notes, 'ok'], code);
    assert.deepEqual(r.s.range, { start: '2026-12-23', end: '2026-12-29' });
  }
});

test('storage switched off: nothing is stored for Google and Bing', async () => {
  db.GscConnection.persistData = false;
  const { cached } = cache;
  const seen = [];
  cache.cached = (o, load) => { seen.push(o); return cached(o, load); };
  try {
    await ask([{ id: 's', metrics: ['gsc.clicks'] }, { id: 'g', metrics: ['ga4.sessions'] }, { id: 'b', metrics: ['bing.clicks'] }]);
  } finally {
    cache.cached = cached;
  }
  assert.ok(seen.length >= 4);
  assert.ok(seen.every((o) => o.store === false && o.keep === cache.NO_STORE_MS && (typeof o.fresh === 'function' ? o.fresh({}) : o.fresh) <= cache.NO_STORE_MS));
});

test('connection states: names and links for the agency, only the status for the client', async () => {
  db.Site.locked = true;
  const agency = await connectionStates(CTX);
  assert.deepEqual(agency.gsc, { status: 'locked', name: 'shop.example', href: '/workspace/42/sites' });
  assert.equal(agency.ga4.name, 'Shop');
  const client = await connectionStates({ ...CTX, audience: 'client' });
  assert.deepEqual(client.gsc, { status: 'locked', name: null, href: null });
  assert.doesNotMatch(JSON.stringify(client), /shop|properties|workspace/i);
});

// ─── Analytics ──────────────────────────────────────────────────

test('Analytics: users are asked for, never added; days end yesterday in the time of the property', async () => {
  const r = await one({ metrics: ['ga4.users', 'ga4.sessions', 'ga4.engagementRate'], dimension: 'date' });
  assert.deepEqual(r.range, { start: '2026-12-22', end: GA_LAST });
  assert.equal(r.totals['ga4.users'].value, 6, 'six people in the week');
  assert.equal(sum(r.series.values['ga4.users']), 42, 'they came every day');
  assert.equal(r.totals['ga4.sessions'].value, 7 * 86);
  near(r.totals['ga4.engagementRate'].value, (45 / 86) * 100);
  assert.equal(r.settlingFrom, '2026-12-27');
  world.timeZone = 'Pacific/Kiritimati'; // already the 30th there
  cache.clear();
  assert.equal((await one({ metrics: ['ga4.sessions'] })).range.end, '2026-12-29');
  const old = await one({ metrics: ['ga4.sessions'] }, { range: { month: '2026-10' } });
  assert.equal(old.settlingFrom, null);
});

test('Analytics: a chart of users keeps its days, one of sessions becomes weeks', async () => {
  const r = await ask([{ id: 'u', metrics: ['ga4.users', 'ga4.sessions'], dimension: 'date' }, { id: 's', metrics: ['ga4.sessions'], dimension: 'date' }], { range: { preset: '6m' } });
  assert.deepEqual([r.u.series.bucket, r.u.series.dates.length], ['day', 180]);
  assert.deepEqual([r.s.series.bucket, r.s.series.dates.length], ['week', 25]);
  assert.equal(r.s.series.values['ga4.sessions'][0], 7 * 86);
  const year = await one({ metrics: ['ga4.sessions'], dimension: 'date' }, { range: { start: '2025-10-01', end: '2026-12-10' }, compare: 'year' });
  assert.equal(year.series.bucket, 'month');
  assert.equal(year.series.values['ga4.sessions'][0], 31 * 86);
  assert.equal(year.series.previous['ga4.sessions'].at(-1), 10 * 86, 'ten days of December against ten');
});

test('Analytics: organic and AI are parts of the whole, and AI says that it is a lower bound', async () => {
  const r = await one({ metrics: ['ga4.sessions', 'ga4.organicSessions', 'ga4.aiSessions', 'ga4.aiKeyEvents'] });
  assert.deepEqual(Object.values(r.totals).map((t) => t.value), [602, 350, 42, 7], 'ChatGPT by channel and Perplexity by source, once each');
  assert.ok(r.notes.includes('ga4_ai_lower_bound'));
  assert.ok(!(await one({ metrics: ['ga4.sessions'] })).notes.includes('ga4_ai_lower_bound'));
  const a = await one({ metrics: ['ga4.aiSessions'], dimension: 'ga4.assistant' });
  assert.deepEqual(a.rows.map((x) => [x.key, x.label, x.values['ga4.aiSessions']]), [['chatgpt', 'ChatGPT', 28], ['perplexity', 'Perplexity', 14]]);
});

test('Analytics: money has a currency, and a site without it has none', async () => {
  const m = ['ga4.revenue', 'ga4.organicRevenue', 'ga4.aiRevenue'];
  const r = await one({ metrics: m });
  assert.deepEqual([r.currency, ...m.map((k) => r.totals[k].value)], ['EUR', 49, 49, 0], 'AI brought a real 0');
  assert.equal((await one({ metrics: ['ga4.sessions'] })).currency, null);
  world.revenue = 0;
  cache.clear();
  const none = await one({ metrics: ['ga4.revenue'] });
  assert.equal(none.totals['ga4.revenue'].value, null);
  assert.ok(none.notes.includes('ga4_no_revenue'));
});

test('Analytics: splits, their rest and names; users of a rest are not known', async () => {
  const r = await ask([
    { id: 'ch', metrics: ['ga4.sessions', 'ga4.users', 'ga4.engagementRate'], dimension: 'ga4.channel', limit: 2 },
    { id: 'lp', metrics: ['ga4.sessions', 'ga4.organicSessions', 'ga4.aiSessions'], dimension: 'ga4.landingPage' },
    { id: 'co', metrics: ['ga4.sessions'], dimension: 'ga4.country' }, { id: 'so', metrics: ['ga4.sessions'], dimension: 'ga4.source' },
  ]);
  assert.deepEqual(r.ch.rows.map((x) => x.label), ['Organic Search', 'Direct']);
  assert.equal(r.ch.truncated, true);
  assert.deepEqual(r.ch.rest.values, { 'ga4.sessions': 42, 'ga4.users': null, 'ga4.engagementRate': 83.33 });
  assert.deepEqual(r.lp.rows.map((x) => [x.label, ...Object.values(x.values)]), [['/shoes', 378, 350, 28], ['Not known', 210, 0, 0], ['/red', 14, 0, 14]]);
  assert.equal(r.lp.rest, undefined);
  assert.deepEqual(r.co.rows.map((x) => x.key), ['usa', '(not set)', 'deu'], 'the same codes as in Search Console');
  assert.deepEqual(r.so.rows.map((x) => x.label), ['google', 'Direct', 'chatgpt.com', 'www.perplexity.ai']);
  assert.equal(r.ch.rows[0].previous['ga4.sessions'], 350);
});

test('Analytics: visits from AI have one count, and the one of Google is named', async () => {
  const r = await ask([{ id: 'ch', metrics: ['ga4.sessions'], dimension: 'ga4.channel' }, { id: 'ai', metrics: ['ga4.aiSessions'] }]);
  assert.equal(r.ch.rows.find((x) => x.key === 'AI Assistant').label, "AI (Google's count)");
  const plan = { request: parseRange({ preset: '7d' }, NOW), compare: 'previous', now: NOW, queries: [] };
  const got = await require('../src/services/dashboardData/sources/ga4').lists(CTX, plan, 'ga4.channel');
  assert.ok(!got.current.some((x) => x.key === 'AI Assistant'));
  assert.deepEqual(got.current.filter((x) => x.key === 'ai').map((x) => [x.label, x.sessions]), [['AI assistants', r.ai.totals['ga4.aiSessions'].value]]);
});

test('Analytics: filters by device and country reach GA4 in its own form', async () => {
  const r = await one({ metrics: ['ga4.sessions', 'ga4.aiSessions'] }, { filters: { country: 'deu', device: 'desktop' } });
  assert.deepEqual(Object.values(r.totals).map((t) => t.value), [42, 42]);
  assert.ok(calls.ga4.some((b) => JSON.stringify(b.dimensionFilter || '').includes('"countryId","stringFilter":{"matchType":"EXACT","value":"DE"')));
});

test('Analytics: what GA4 says about its answer becomes notes', async () => {
  world.gaMeta = { subjectToThresholding: true, samplingMetadatas: [{ samplesReadCount: '1' }], dataLossFromOtherRow: true };
  const r = await one({ metrics: ['ga4.sessions'], dimension: 'ga4.source' });
  for (const n of ['ga4_threshold', 'ga4_sampled', 'ga4_other_row']) assert.ok(r.notes.includes(n), n);
});

test('Analytics: a property that started inside the period before has no comparison', async () => {
  world.gaFirst = '2026-12-18';
  const r = await one({ metrics: ['ga4.sessions'], dimension: 'date' }, { range: { preset: '7d' } });
  assert.equal(r.totals['ga4.sessions'].previous, 4 * 86, 'three days without data can be quiet days');
  world.gaFirst = '2026-12-10';
  cache.clear();
  const young = await one({ metrics: ['ga4.sessions', 'ga4.organicSessions'], dimension: 'date' }, { range: { preset: '28d' } });
  assert.deepEqual([young.totals['ga4.sessions'].previous, young.previousRange], [null, null]);
  assert.equal(young.series.values['ga4.organicSessions'][0], null);
  assert.equal(young.series.values['ga4.organicSessions'].at(-1), 50);
  assert.ok(young.notes.includes('range_cut') && young.notes.includes('previous_incomplete'));
  world.gaFirst = '2027-01-01';
  cache.clear();
  const r2 = await one({ metrics: ['ga4.sessions'] });
  assert.deepEqual([r2.status, r2.totals['ga4.sessions'].value], ['empty', null]);
});

test('Analytics: a whole page of tiles costs a few reports, and the next one none', async () => {
  const q = [
    { id: '1', metrics: ['ga4.sessions'] }, { id: '2', metrics: ['ga4.users'], dimension: 'date' }, { id: '3', metrics: ['ga4.organicSessions'], dimension: 'date' },
    { id: '4', metrics: ['ga4.keyEvents', 'ga4.sessions'], dimension: 'ga4.channel' }, { id: '5', metrics: ['ga4.sessions'], dimension: 'ga4.channel', limit: 3 },
  ];
  await ask(q);
  assert.equal(calls.ga4.length, 7, 'time zone, 2 for the site, 2 for organic, 2 for the channels');
  await ask(q);
  assert.equal(calls.ga4.length, 7);
});

// ─── Bing ───────────────────────────────────────────────────────

test('Bing: full days up to its last one; a late site gets no comparison', async () => {
  const r = await one({ metrics: ['bing.clicks', 'bing.impressions'], dimension: 'date' }, { filters: { device: 'mobile' } });
  assert.deepEqual([r.range.end, r.totals['bing.clicks'].value, r.totals['bing.clicks'].previous], ['2026-12-26', 21, 21]);
  assert.ok(r.notes.includes('filter_not_used'));
  const long = await one({ metrics: ['bing.clicks'] }, { range: { preset: '12m' } });
  assert.deepEqual([long.range.start, long.totals['bing.clicks'].previous], ['2026-07-01', null]);
  assert.ok(long.notes.includes('range_cut') && long.notes.includes('previous_incomplete'));
  assert.equal(calls.bing, 1);
  world.bingLast = '2026-12-10';
  cache.clear();
  const late = await one({ metrics: ['bing.clicks'], dimension: 'date' }, { range: { preset: '28d' } });
  assert.equal(late.totals['bing.clicks'].previous, null);
  assert.ok(late.notes.includes('bing_late'));
  assert.equal(late.series.values['bing.clicks'].at(-1), null, 'a day that is not there yet is not a 0');
  world.bingLast = '2026-12-01';
  cache.clear();
  assert.equal((await one({ metrics: ['bing.clicks'] })).status, 'empty');
});

// ─── the edit in gscService ─────────────────────────────────────

test('a Search Console load limit pauses the dashboards for that property only', async () => {
  const sent = [];
  let limit = true;
  const client = (fn) => ({ orgId: ORG, searchconsole: { searchanalytics: { query: fn } } });
  const auth = client(async (params, options) => {
    sent.push([params, options]);
    if (limit) throw Object.assign(new Error('Quota exceeded'), { response: { status: 429, data: { error: { status: 'RESOURCE_EXHAUSTED' } } } });
    return { data: { rows: [] } };
  });
  const p = { startDate: '2026-12-01', endDate: '2026-12-02', dimensions: ['date'], scope: 'generativeAi', type: 'web' };
  const opts = { timeout: 12000, pause: true };
  await assert.rejects(real.query(ORG, 'sc-domain:a.example', p, auth, opts), (e) => e.code === 'GSC_QUOTA' && e.retryAfter === 900);
  assert.deepEqual([sent[0][0].requestBody.scope, sent[0][0].requestBody.type, sent[0][1]], ['generativeAi', 'web', { timeout: 12000 }]);
  limit = false;
  await assert.rejects(real.query(ORG, 'sc-domain:a.example', p, auth, opts), (e) => e.code === 'GSC_QUOTA' && e.retryAfter > 890);
  assert.equal(sent.length, 1, 'Google was not asked');
  await real.query(ORG, 'sc-domain:b.example', p, auth, opts);
  await real.query(ORG, 'sc-domain:a.example', { startDate: '2026-12-01', endDate: '2026-12-02' }, auth);
  assert.equal(sent.length, 3, 'the Sites page may still ask');
  assert.deepEqual(Object.keys(sent[2][0].requestBody), ['startDate', 'endDate', 'dimensions', 'rowLimit', 'startRow'], 'its request is as it was');
  assert.equal(sent[2][1], undefined);
});

test('the made-up site is what the tests above think it is', () => {
  assert.equal(addDays(GSC_LAST, 1), '2026-12-27');
  assert.equal(gscService.latestFinalDay(NOW).toISOString().slice(0, 10), GSC_LAST);
});

// ─── What changed, limits of a link, and one slow question ──────

test('Analytics: a list compares only when the property counted in the whole time before', async () => {
  const { lists } = require('../src/services/dashboardData/sources/ga4');
  const plan = () => ({ range: { start: '2026-12-22', end: '2026-12-28' }, compare: 'previous', request: { preset: '28d' }, now: NOW });
  const old = await lists({ ...CTX }, plan(), 'ga4.channel');
  assert.deepEqual(old.previous.map((r) => r.key).sort(), ['Direct', 'Organic Search', 'Referral', 'ai']);
  // It started in the middle of the time before: the totals show no change, and so does the list.
  world.gaFirst = '2026-11-20';
  cache.clear();
  const young = await lists({ ...CTX }, plan(), 'ga4.channel');
  assert.deepEqual([young.previous, young.previousRange, young.previousComplete, young.current.length], [null, null, false, 4]);
  assert.equal((await one({ metrics: ['ga4.sessions'] }, { range: { preset: '28d' } })).totals['ga4.sessions'].previous, null);
});

test('Analytics: a week with days that are still counted says so', async () => {
  assert.ok((await one({ metrics: ['ga4.sessions'] })).notes.includes('ga4_settling'));
  assert.ok(!(await one({ metrics: ['ga4.sessions'] }, { range: { preset: '28d' } })).notes.includes('ga4_settling'));
});

test('a limit says when to ask again: ours in seconds, the provider\'s as it says', async () => {
  world.gscError = Object.assign(fail('GSC_QUOTA'), { retryAfter: 900 });
  world.gaError = fail('DASH_BUSY');
  const r = await ask([{ id: 's', metrics: ['gsc.clicks'] }, { id: 'g', metrics: ['ga4.sessions'] }]);
  assert.deepEqual([r.s.status, r.s.retryAfter, r.g.status, r.g.retryAfter], ['quota', 900, 'busy', 5]);
});

test('a client link may ask a number of new filtered questions; the owner\'s own view is always free', async () => {
  let left = 2;
  let counted = 0;
  const gate = { key: 'link', ask: async () => { counted += 1; left -= 1; return left >= 0 ? true : 40; } };
  const link = { ctx: { ...CTX, audience: 'client', gate } };
  const country = (c) => one({ metrics: ['gsc.clicks'], filters: { country: c } }, link);
  assert.equal((await one({ metrics: ['gsc.clicks'] }, link)).status, 'ok');
  assert.equal(counted, 0);
  assert.deepEqual([(await country('usa')).status, (await country('deu')).status, counted], ['ok', 'ok', 2]);
  const asked = calls.gsc.length;
  const no = await country('fra');
  assert.deepEqual([no.status, no.retryAfter, no.totals], ['busy', 40, {}]);
  assert.equal(calls.gsc.length, asked, 'nothing went to Google');
  assert.equal((await country('usa')).status, 'ok', 'what is kept is shown');
  assert.equal(counted, 3);
  assert.equal((await one({ metrics: ['gsc.clicks'], filters: { country: 'fra' } })).status, 'ok', 'the agency asks the same and is not held back');
});

test('one slow question: the others are answered, and the slow one is there the next time', async () => {
  const real = ga4Service.runReport;
  let go;
  const wait = new Promise((resolve) => { go = resolve; });
  ga4Service.runReport = async (c, p, body) => {
    if ((body.dimensions || [])[0]?.name === 'sessionDefaultChannelGroup') await wait;
    return real(c, p, body);
  };
  const alive = setInterval(() => {}, 1000);
  try {
    const queries = [{ id: 'k', metrics: ['ga4.sessions'] }, { id: 'c', metrics: ['ga4.sessions'], dimension: 'ga4.channel' }];
    const first = await ask(queries, { giveUpMs: 80 });
    assert.equal(first.k.status, 'ok');
    assert.deepEqual([first.c.status, first.c.notes, first.c.retryAfter], ['busy', ['slow_source'], 5]);
    go();
    await new Promise((r) => { setTimeout(r, 20); });
    const asked = calls.ga4.length;
    assert.equal((await ask(queries)).c.rows.length, 4);
    assert.equal(calls.ga4.length, asked, 'the slow answer was kept');
  } finally {
    clearInterval(alive);
    ga4Service.runReport = real;
  }
});
