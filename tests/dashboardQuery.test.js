'use strict';
/**
 * Client Dashboard: the one door to all numbers. Fake sources stand in for the
 * real files, so this is about sharing out queries, putting answers together and
 * keeping a broken source to itself.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const indexFile = require.resolve('../src/services/dashboardData');
const { runDashboardQuery, connectionStates } = require(indexFile);
const Workspace = require('../src/models/Workspace');

const NOW = new Date('2026-12-29T10:00:00Z');
const CTX = { orgId: 'a'.repeat(24), workspaceId: 'b'.repeat(24), siteId: 'c'.repeat(24) };
Workspace.findById = () => ({ select: () => ({ lean: async () => ({ workspaceNumber: 7 }) }) });

const plans = {};
function source(name, exports) {
  const id = indexFile.replace(/index\.js$/, `sources/${name}.js`);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
const result = (over = {}) => ({
  status: 'ok', range: { start: '2026-12-01', end: '2026-12-02' }, previousRange: null, dataThrough: null, settlingFrom: null, currency: null,
  totals: {}, notes: [], asOf: '2026-12-29T09:00:00.000Z', stale: false, ...over,
});
function fake(name, answer) {
  source(name, {
    run: async (ctx, plan) => {
      plans[name] = { ctx, plan };
      return Object.fromEntries(plan.queries.map((q) => [q.id, answer(q)]));
    },
    state: async () => ({ status: 'ok', name: `${name}-secret` }),
  });
}
test.beforeEach(() => {
  for (const k of Object.keys(plans)) delete plans[k];
  for (const n of ['gsc', 'ga4', 'bing', 'ai', 'aiv', 'content', 'health', 'pages', 'changes']) {
    fake(n, (q) => result({ totals: Object.fromEntries(q.metrics.map((m) => [m, { value: 1, previous: null, change: null, changePct: null }])) }));
  }
});
const ask = (queries, over = {}) => runDashboardQuery({ ctx: CTX, range: { preset: '7d' }, queries, now: NOW, ...over });

test('every source gets its own queries in one plan, with dates, comparison and filters', async () => {
  const { results, generatedAt } = await ask([
    { id: 'a', metrics: ['gsc.clicks'] }, { id: 'b', metrics: ['gsc.clicks'], dimension: 'gsc.query', limit: 5, filters: { country: 'usa' } },
    { id: 'c', metrics: ['ai.visibility'], dimension: 'date' }, { id: 'd', metrics: ['gsc.clicks'], dimension: 'pages.joined' }, { id: 'e', dimension: 'changes' },
  ], { filters: { device: 'mobile' }, compare: 'year' });
  assert.deepEqual(Object.keys(results).sort(), ['a', 'b', 'c', 'd', 'e']);
  assert.ok(Date.parse(generatedAt));
  assert.deepEqual(Object.keys(plans).sort(), ['ai', 'changes', 'gsc', 'pages']);
  assert.deepEqual(plans.gsc.plan.queries, [
    { id: 'a', metrics: ['gsc.clicks'], dimension: null, limit: 10, filters: { device: 'mobile' } },
    { id: 'b', metrics: ['gsc.clicks'], dimension: 'gsc.query', limit: 5, filters: { device: 'mobile', country: 'usa' } },
  ]);
  const { queries, ready, ...plan } = plans.ai.plan;
  assert.equal(typeof ready, 'function');
  assert.equal(queries.length, 1);
  assert.deepEqual(plan, {
    range: { start: '2026-12-23', end: '2026-12-29' }, previousRange: { start: '2025-12-23', end: '2025-12-29' }, compare: 'year', request: { preset: '7d' }, now: NOW,
  });
  assert.equal(plans.gsc.ctx, plans.ai.ctx, 'one context per request');
  assert.notEqual(plans.gsc.ctx, CTX);
  assert.equal(plans.gsc.ctx.audience, 'agency');
});

test('a named range of our own numbers ends yesterday, and today only when something of today counts', async () => {
  const days = async (countsToday, over) => {
    fake('ai', () => result());
    require.cache[indexFile.replace(/index\.js$/, 'sources/ai.js')].exports.countsToday = async (ctx, today) => (today === (over?.now || NOW).toISOString().slice(0, 10)) && countsToday;
    await ask([{ id: 'a', metrics: ['ai.visibility'] }], over);
    const { range, previousRange } = plans.ai.plan;
    return [range.start, range.end, previousRange?.start, previousRange?.end].map((d) => d?.slice(5));
  };
  assert.deepEqual(await days(false), ['12-22', '12-28', '12-15', '12-21']);
  assert.deepEqual(await days(true), ['12-23', '12-29', '12-16', '12-22'], 'a scan of this morning shows at once');
  assert.deepEqual(await days(false, { range: { start: '2026-12-20', end: '2026-12-29' } }), ['12-20', '12-29', '12-10', '12-19'], 'own days stay');
  assert.deepEqual(await days(false, { range: { month: '2026-11' } }), ['11-01', '11-30', '10-01', '10-31']);
  assert.deepEqual((await days(false, { range: { preset: 'this_month' }, now: new Date('2026-12-01T10:00:00Z') })).slice(0, 2), ['12-01', '12-01'], 'the first of a month has no yesterday');
});

test('a source that throws, hangs, is missing or forgets a query costs only its own tiles', async () => {
  source('ai', { run: () => { throw new Error('at once'); } });
  source('aiv', { run: async () => { throw new Error('later'); } });
  source('content', { run: () => new Promise(() => {}) });
  source('health', {});
  source('bing', { run: async () => ({ other: result() }) });
  const alive = setInterval(() => {}, 1000);
  const { results } = await ask([
    { id: 'gsc', metrics: ['gsc.clicks'] }, { id: 'ai', metrics: ['ai.visibility'] }, { id: 'aiv', metrics: ['aiv.crawlerHits'] },
    { id: 'content', metrics: ['content.published'] }, { id: 'health', metrics: ['health.pages'] }, { id: 'bing', metrics: ['bing.clicks'] },
  ], { giveUpMs: 30 });
  clearInterval(alive);
  assert.equal(results.gsc.status, 'ok');
  for (const id of ['ai', 'aiv', 'content', 'health', 'bing']) {
    assert.equal(results[id].status, id === 'content' ? 'busy' : 'error', id);
    assert.deepEqual(results[id].totals, {});
    assert.deepEqual(results[id].range, { start: '2026-12-23', end: '2026-12-29' });
  }
  assert.deepEqual([results.content.notes, results.content.retryAfter], [['slow_source'], 5]);
});

test('a wrong query fails alone; a wrong request fails whole', async () => {
  const { results } = await ask([
    { id: 'ok', metrics: ['gsc.clicks'] }, { id: 'bad', metrics: ['gsc.secret'] }, { id: 'wrong', metrics: ['gsc.clicks'], dimension: 'ga4.channel' },
    { id: 'ok', metrics: ['ga4.sessions'] }, null, { metrics: ['gsc.clicks'] },
  ]);
  assert.deepEqual(Object.keys(results).sort(), ['bad', 'ok', 'wrong']);
  assert.equal(results.ok.totals['gsc.clicks'].value, 1, 'the first one with an id wins');
  assert.deepEqual([results.bad.status, results.bad.notes], ['error', ['bad_query']]);
  const many = Array.from({ length: 61 }, (_, i) => ({ id: `q${i}`, metrics: ['gsc.clicks'] }));
  await assert.rejects(ask(many), { code: 'DASH_BAD_QUERY', status: 400 });
  await assert.rejects(ask([], { range: { preset: 'x' } }), { code: 'DASH_BAD_RANGE', status: 400 });
  await assert.rejects(ask([], { compare: 'x' }), { code: 'DASH_BAD_RANGE' });
  await assert.rejects(ask([], { filters: { country: 'x' } }), { code: 'DASH_BAD_QUERY' });
  await assert.rejects(ask([], { ctx: { siteId: 'x' } }), { code: 'DASH_BAD_CONTEXT' });
  assert.deepEqual((await ask([])).results, {});
});

test('numbers of two sources in one query are asked apart and put together by date', async () => {
  const line = (key, dates, values, over) => result({
    totals: { [key]: { value: 9, previous: null, change: null, changePct: null } }, series: { dates, bucket: 'day', values: { [key]: values }, previous: { [key]: values } }, ...over,
  });
  fake('gsc', () => line('gsc.clicks', ['2026-12-01', '2026-12-02'], [1, 2], { notes: ['range_cut'], stale: true, asOf: '2026-12-28T00:00:00.000Z' }));
  fake('ga4', () => line('ga4.revenue', ['2026-12-02', '2026-12-03'], [5, 6], { currency: 'EUR' }));
  const { results: { q } } = await ask([{ id: 'q', metrics: ['ga4.revenue', 'gsc.clicks'], dimension: 'date' }]);
  assert.deepEqual(plans.gsc.plan.queries[0].metrics, ['gsc.clicks']);
  assert.deepEqual(q.series.dates, ['2026-12-01', '2026-12-02', '2026-12-03']);
  assert.deepEqual(q.series.values, { 'ga4.revenue': [null, 5, 6], 'gsc.clicks': [1, 2, null] }, 'a day a source does not have is not a 0');
  assert.deepEqual(Object.keys(q.totals), ['ga4.revenue', 'gsc.clicks']);
  assert.deepEqual([q.currency, q.stale, q.asOf], ['EUR', true, '2026-12-28T00:00:00.000Z']);
  assert.deepEqual(q.notes, ['mixed_sources', 'range_cut']);

  fake('ga4', () => result({ status: 'not_linked' }));
  const { results: half } = await ask([{ id: 'q', metrics: ['ga4.sessions', 'gsc.clicks'], dimension: 'date' }]);
  assert.equal(half.q.status, 'ok', 'what works is shown');
  assert.deepEqual(half.q.series.values, { 'gsc.clicks': [1, 2] });
  fake('gsc', () => result({ status: 'error' }));
  assert.equal((await ask([{ id: 'q', metrics: ['ga4.sessions', 'gsc.clicks'] }])).results.q.status, 'error');
});

test('weeks that end on different days are not put on one axis', async () => {
  const weeks = (key, dates) => result({ series: { dates, bucket: 'week', values: { [key]: dates.map(() => 1) } } });
  fake('gsc', () => weeks('gsc.clicks', ['2026-12-01', '2026-12-08']));
  fake('ga4', () => weeks('ga4.sessions', ['2026-12-03', '2026-12-10']));
  const { results: { q } } = await ask([{ id: 'q', metrics: ['gsc.clicks', 'ga4.sessions'], dimension: 'date' }]);
  assert.deepEqual(q.series.dates, ['2026-12-01', '2026-12-08']);
  assert.deepEqual(Object.keys(q.series.values), ['gsc.clicks']);
});

test('connection states: a broken source is an error of its own, a client sees no names', async () => {
  source('ai', { state: async () => { throw new Error('x'); } });
  source('content', { state: async () => ({ status: 'ok', name: 'n', href: '/workspace/7/content' }) });
  const agency = await connectionStates(CTX);
  assert.deepEqual(agency.gsc, { status: 'ok', name: 'gsc-secret', href: '/workspace/7/sites' });
  assert.deepEqual(agency.ai, { status: 'error', name: null, href: null });
  assert.equal(agency.content.href, '/workspace/7/content');
  assert.equal(agency.aiv.href, null);
  const client = await connectionStates({ ...CTX, audience: 'client' });
  assert.doesNotMatch(JSON.stringify(client), /secret|workspace/);
});
