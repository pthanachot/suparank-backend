/**
 * Client Dashboard: the document cleaner (services/dashboards/doc.js) and the
 * rule tile -> queries -> Result (services/dashboards/tileQueries.js). Pure.
 *   node --test tests/dashboardDoc.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const docs = require('../src/services/dashboards/doc');
const tiles = require('../src/services/dashboards/tileQueries');
const catalog = require('../src/config/dashboardCatalog.json');
const { cleanQuery } = require('../src/services/dashboardData/catalog');

const kpi = (extra = {}) => ({ id: 'aaaaaaaaaaaa', type: 'kpi', x: 0, y: 0, w: 3, h: 3, metrics: ['gsc.clicks'], ...extra });
const docWith = (...list) => ({ v: 1, tabs: [{ id: 'tab1', name: 'Overview', tiles: list }] });
const refused = (raw, path) => assert.throws(() => docs.cleanDoc(raw), (err) => {
  assert.equal(err.status, 400);
  assert.equal(err.code, 'DASH_INVALID');
  if (path !== undefined) assert.equal(err.path, path);
  assert.doesNotMatch(err.message, /[—!]/);
  return true;
});

test('a clean document keeps its values, gets the defaults and drops unknown properties', () => {
  const doc = docs.cleanDoc(docWith(kpi({ title: '  Clicks \n now ', note: 'Why it matters', evil: '<script>', look: { spark: false, nope: 1 } })));
  assert.deepEqual(doc, {
    v: 1,
    tabs: [{ id: 'tab1', name: 'Overview', tiles: [{ id: 'aaaaaaaaaaaa', type: 'kpi', x: 0, y: 0, w: 3, h: 3, title: 'Clicks now', note: 'Why it matters', metrics: ['gsc.clicks'], look: { spark: false } }] }],
    theme: { accent: null, logo: 'agency', header: 'plain' },
    defaults: { range: '28d', compare: 'previous' },
    viewer: { dates: true, compare: true, filters: true },
    marks: [],
    autoMarks: { published: true },
  });
  assert.ok(docs.sameDoc(docs.cleanDoc(doc), doc), 'cleaning twice changes nothing');
  assert.ok(docs.sameDoc(docs.readDoc(doc), doc));
});

test('refused: unknown types, metrics and dimensions, prototype names included', () => {
  refused(docWith(kpi({ type: 'gauge' })), 'tabs.0.tiles.0.type');
  refused(docWith(kpi({ metrics: ['gsc.clicks', 'gsc.secret'] })), 'tabs.0.tiles.0.metrics.1');
  refused(docWith(kpi({ metrics: ['constructor'] })), 'tabs.0.tiles.0.metrics.0');
  refused(docWith(kpi({ type: 'table', dimension: '__proto__' })), 'tabs.0.tiles.0.dimension');
  refused(docWith(kpi({ range: 'toString' })), 'tabs.0.tiles.0.range');
  refused(docWith(kpi({ metrics: 'gsc.clicks' })), 'tabs.0.tiles.0.metrics');
  refused(docWith(kpi({ metrics: Object.keys(catalog.metrics).slice(0, 7) })), 'tabs.0.tiles.0.metrics');
  refused(null);
  refused([]);
  refused({ v: 2, tabs: [] }, 'v');
});

test('refused: grid values that cannot be on the page', () => {
  for (const bad of [{ x: -1 }, { x: 12 }, { x: 1.5 }, { x: '0' }, { w: 0 }, { w: 13 }, { h: 0 }, { h: 61 }, { y: -1 }, { y: 2001 }, { y: null }]) {
    refused(docWith(kpi(bad)), `tabs.0.tiles.0.${Object.keys(bad)[0]}`);
  }
  refused(docWith(kpi({ x: 10, w: 3 })), 'tabs.0.tiles.0.w');
  assert.equal(docs.cleanDoc(docWith(kpi({ x: 9, w: 3 }))).tabs[0].tiles[0].x, 9);
});

test('refused: two parts with one id, and ids that are not ids', () => {
  refused(docWith(kpi(), kpi({ x: 3 })), 'tabs.0.tiles.1.id');
  refused({ tabs: [{ id: 'a', tiles: [kpi()] }, { id: 'b', tiles: [kpi()] }] }, 'tabs.1.tiles.0.id');
  refused(docWith(kpi({ id: '__proto__' })), 'tabs.0.tiles.0.id');
  refused(docWith(kpi({ id: 'a b' })), 'tabs.0.tiles.0.id');
  refused(docWith(kpi({ id: 7 })), 'tabs.0.tiles.0.id');
});

test('links: http, https and mailto only', () => {
  const mark = (link) => ({ ...docWith(), marks: [{ id: 'm1', date: '2026-11-03', text: 'New page', link }] });
  for (const ok of ['https://example.com/a?b=1', 'http://example.com', 'mailto:team@example.com']) {
    assert.equal(docs.cleanDoc(mark(ok)).marks[0].link, ok);
  }
  for (const bad of ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'data:text/html,x', '//example.com', 'example.com', 'https://good.example@bad.example/', 'java\nscript:alert(1)', 'mailto:', 'ftp://example.com', { a: 1 }]) {
    refused(mark(bad), 'marks.0.link');
  }
  refused(docWith({ id: 't1', type: 'text', x: 0, y: 0, w: 4, h: 2, text: 'See [this](javascript:alert(1))' }), 'tabs.0.tiles.0.text');
  refused(docWith({ id: 't1', type: 'text', x: 0, y: 0, w: 4, h: 2, text: 'See [this]( data:text/html,x)' }), 'tabs.0.tiles.0.text');
  const text = 'See [this](https://example.com) or **write** to [us](mailto:team@example.com)';
  assert.equal(docs.cleanDoc(docWith({ id: 't1', type: 'text', x: 0, y: 0, w: 4, h: 2, text })).tabs[0].tiles[0].text, text);
});

test('marks: a real day, unique ids, an unfinished one is kept but never public', () => {
  const at = (marks, ...list) => ({ ...docWith(...list), marks });
  refused(at([{ id: 'm1', date: '2026-02-30', text: 'x' }]), 'marks.0.date');
  refused(at([{ id: 'm1', date: '2026-02-01', text: 'x' }, { id: 'm1', date: '2026-02-02', text: 'y' }]), 'marks.1.id');
  refused(at(Array.from({ length: 101 }, (_, i) => ({ id: `m${i}`, date: '2026-02-01', text: 'x' }))), 'marks');
  const trend = { id: 'tr1', type: 'trend', x: 0, y: 0, w: 6, h: 5, metrics: ['gsc.clicks'] };
  const doc = docs.cleanDoc(at([{ id: 'm1', date: '2026-02-01', text: '' }, { id: 'm2', date: '2026-02-02', text: 'Launch' }], trend));
  assert.equal(doc.marks.length, 2);
  assert.deepEqual(docs.publicDoc(doc).marks.map((m) => m.id), ['m2']);
  assert.deepEqual(docs.publicDoc({ ...doc, tabs: [{ id: 'tab1', name: 'x', tiles: [kpi()] }] }).marks, [], 'no chart shows them: they stay home');
});

test('limits: 8 pages, 40 tiles on a page, 200 in all, 200,000 characters', () => {
  const many = (count, prefix) => Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i}`, type: 'divider', x: 0, y: i, w: 12, h: 1 }));
  const pages = (count, per) => ({ tabs: Array.from({ length: count }, (_, i) => ({ id: `tab${i}`, name: 'P', tiles: many(per, `t${i}x`) })) });
  assert.equal(docs.cleanDoc(pages(8, 25)).tabs.length, 8);
  refused(pages(9, 1), 'tabs');
  refused(pages(1, 41), 'tabs.0.tiles');
  refused(pages(6, 40), 'tabs.5.tiles.0');
  const heavy = { tabs: [{ id: 'a', name: 'P', tiles: Array.from({ length: 40 }, (_, i) => ({ id: `t${i}`, type: 'text', x: 0, y: i, w: 6, h: 1, text: 'x'.repeat(5000), note: 'n'.repeat(600) })) }] };
  refused(heavy, '');
});

test('text is cut without breaking a character, controls and direction marks go', () => {
  const doc = docs.cleanDoc(docWith(kpi({ title: `${'a'.repeat(79)}😀tail`, note: 'one\r\ntwo\u0000\u202Ethree' })));
  assert.equal(doc.tabs[0].tiles[0].title, 'a'.repeat(79));
  assert.equal(doc.tabs[0].tiles[0].note, 'one\ntwothree');
});

test('images come from our library only', () => {
  const id = 'A'.repeat(32);
  const image = (assetId) => docWith({ id: 'i1', type: 'image', x: 0, y: 0, w: 3, h: 3, assetId });
  assert.equal(docs.cleanDoc(image(id)).tabs[0].tiles[0].assetId, id);
  assert.equal(docs.cleanDoc(image(`/api/public/report-assets/${id}`)).tabs[0].tiles[0].assetId, id);
  refused(image('https://example.com/x.png'), 'tabs.0.tiles.0.assetId');
  refused({ ...docWith(), theme: { clientLogo: '../../etc' } }, 'theme.clientLogo');
  refused({ ...docWith(), theme: { accent: 'red' } }, 'theme.accent');
  assert.deepEqual([...docs.assetIds(docs.cleanDoc({ ...image(id), theme: { logo: 'client', clientLogo: 'B'.repeat(32) } }))], [id, 'B'.repeat(32)]);
});

test('reading never throws: what this version does not know is left out', () => {
  const doc = docs.readDoc({
    v: 1,
    tabs: [{ id: 'a', name: 'A', tiles: [kpi({ metrics: ['gsc.clicks', 'old.metric'] }), kpi({ id: 'x1', type: 'hologram' }), kpi({ id: 'x2', w: 99 })] }, 'nonsense'],
    theme: { accent: 'red' },
    defaults: { range: 'forever' },
    marks: [{ id: 'm', date: 'soon' }],
  });
  assert.equal(doc.tabs.length, 1);
  assert.deepEqual(doc.tabs[0].tiles.map((t) => t.metrics), [['gsc.clicks']]);
  assert.equal(doc.theme.accent, null);
  assert.equal(doc.defaults.range, '28d');
  assert.deepEqual(doc.marks, []);
  for (const junk of [undefined, null, 'x', 5, [], { tabs: 5 }]) assert.equal(docs.readDoc(junk).tabs.length, 1);
});

// ─── tile -> queries ────────────────────────────────────────────

const q = (tile) => tiles.queriesForTile(docs.cleanTile({ id: 't1', x: 0, y: 0, w: 4, h: 4, ...tile }));

test('each kind of tile asks for its own numbers', () => {
  assert.deepEqual(q({ type: 'kpi', metrics: ['gsc.clicks', 'content.total'] }), [
    { part: 'main', metrics: ['gsc.clicks', 'content.total'], dimension: null },
    { part: 'line', metrics: ['gsc.clicks'], dimension: 'date' },
  ]);
  assert.deepEqual(q({ type: 'kpi', metrics: ['gsc.clicks'], look: { spark: false } }).map((x) => x.part), ['main']);
  assert.deepEqual(q({ type: 'goal', metrics: ['ga4.keyEvents', 'gsc.clicks'], goal: { value: 10 } }).map((x) => x.metrics), [['ga4.keyEvents'], ['ga4.keyEvents']]);
  assert.deepEqual(q({ type: 'trend', metrics: ['gsc.clicks'] }), [{ part: 'main', metrics: ['gsc.clicks'], dimension: 'date' }]);
  assert.deepEqual(q({ type: 'bars', metrics: ['gsc.clicks', 'ga4.sessions'], dimension: 'gsc.page' }), [{ part: 'main', metrics: ['gsc.clicks'], dimension: 'gsc.page', limit: 8 }]);
  assert.equal(q({ type: 'stacked', metrics: ['gsc.clicks'] })[0].dimension, 'date');
  assert.equal(q({ type: 'matrix' })[0].dimension, 'ai.prompt');
  assert.deepEqual([q({ type: 'answers' })[0].limit, q({ type: 'answers', limit: 3 })[0].limit], [6, 3]);
  assert.equal(q({ type: 'changes' })[0].dimension, 'changes');
  assert.equal(q({ type: 'marks' })[0].dimension, 'content.article');
  assert.deepEqual(q({ type: 'summary' }).map((x) => x.part), ['gsc', 'gscAi', 'ga4', 'ai', 'aiv', 'content', 'changes']);
  assert.deepEqual(q({ type: 'summary', metrics: ['ga4.revenue', 'gsc.aiClicks', 'gsc.clicks'] }).map((x) => x.part), ['ga4', 'gscAi', 'gsc']);
  for (const type of ['heading', 'text', 'image', 'divider']) assert.deepEqual(q({ type }), []);
  for (const unfinished of [{ type: 'kpi' }, { type: 'trend' }, { type: 'table' }, { type: 'donut', metrics: ['gsc.clicks'] }, { type: 'table', metrics: ['ga4.sessions'], dimension: 'gsc.query' }]) {
    assert.deepEqual(q(unfinished), [], JSON.stringify(unfinished));
  }
});

test('every query of every tile is one the data service accepts', () => {
  const list = [];
  for (const type of ['kpi', 'trend', 'bars', 'stacked', 'donut', 'table', 'matrix', 'answers', 'changes', 'summary', 'goal', 'marks']) {
    for (const metric of [null, ...Object.keys(catalog.metrics)]) {
      for (const dimension of [null, ...Object.keys(catalog.dimensions)]) {
        list.push(...q({ type, ...(metric ? { metrics: [metric] } : {}), ...(dimension ? { dimension } : {}) }));
      }
    }
  }
  assert.ok(list.length > 1000);
  list.forEach(({ part, ...query }, i) => assert.doesNotThrow(() => cleanQuery({ id: `q${i}`, ...query }), JSON.stringify(query)));
});

test('money is asked for only where somebody chose it', () => {
  const asked = ['summary', 'changes', 'matrix', 'answers', 'marks'].flatMap((type) => q({ type })).flatMap((x) => x.metrics);
  assert.ok(asked.every((k) => !catalog.metrics[k].sensitive), asked.join());
});

const plan = (list, extra = {}) => tiles.planTiles({ tiles: docs.cleanTiles(list), range: { preset: '28d' }, ...extra });

test('a page asks equal queries once, own dates get their own group, a group is never too large', () => {
  const same = plan([kpi({ id: 'a' }), kpi({ id: 'b' }), kpi({ id: 'c', range: '7d' })]);
  assert.deepEqual(same.groups.map((g) => [g.range.preset, g.queries.length]), [['28d', 2], ['7d', 2]]);
  assert.deepEqual(same.places.a, same.places.b);

  const metricKeys = Object.keys(catalog.metrics).filter((k) => catalog.metrics[k].dimensions.includes('date'));
  const many = plan(Array.from({ length: 40 }, (_, i) => kpi({
    id: `t${i}`,
    metrics: [metricKeys[i % metricKeys.length]],
    filters: i < metricKeys.length ? null : { device: 'mobile' },
  })));
  assert.deepEqual(many.groups.map((g) => g.queries.length), [60, 20]);
  for (const places of Object.values(many.places)) for (const p of places) assert.ok(many.groups[p.group].queries.some((x) => x.id === p.id));
});

test('filters: what the owner set on a tile wins over the viewer', () => {
  const p = plan([kpi({ id: 'a', filters: { device: 'mobile' } }), kpi({ id: 'b' })], { filters: { device: 'desktop', country: 'tha' } });
  const filtersOf = (id) => p.groups[0].queries.find((x) => x.id === p.places[id][0].id).filters;
  assert.deepEqual(filtersOf('a'), { device: 'mobile', country: 'tha' });
  assert.deepEqual(filtersOf('b'), { device: 'desktop', country: 'tha' });
});

const ok = (extra = {}) => ({ status: 'ok', range: { start: '2026-11-01', end: '2026-11-28' }, previousRange: null, dataThrough: '2026-11-28', settlingFrom: null, currency: null, totals: {}, notes: [], asOf: '2026-11-30T00:00:00.000Z', stale: false, ...extra });

test('results: a number gets its line, a broken group touches only its own tiles', () => {
  const p = plan([kpi({ id: 'a' }), kpi({ id: 'b', range: '7d' }), { id: 'c', type: 'trend', x: 0, y: 4, w: 6, h: 4 }, { id: 'h', type: 'heading', x: 0, y: 9, w: 6, h: 1, text: 'Hi' }]);
  const [main, line] = p.places.a;
  const answers = [{ results: { [main.id]: ok({ totals: { 'gsc.clicks': { value: 5 } }, notes: ['x'] }), [line.id]: ok({ series: { dates: ['2026-11-01'], values: { 'gsc.clicks': [5] } }, notes: ['x', 'y'] }) } }, null];
  const r = tiles.resultsForTiles(p, answers);
  assert.equal(r.a.totals['gsc.clicks'].value, 5);
  assert.deepEqual(r.a.series.values['gsc.clicks'], [5]);
  assert.deepEqual(r.a.notes, ['x', 'y']);
  assert.equal(r.b.status, 'error');
  assert.equal(r.c.status, 'empty');
  assert.deepEqual(r.c.notes, ['tile_not_ready']);
  assert.equal(r.h, undefined);
});

test('results: a summary joins its sources and says which one is missing', () => {
  const p = plan([{ id: 's', type: 'summary', x: 0, y: 0, w: 6, h: 4 }]);
  const answer = { results: {} };
  for (const place of p.places.s) {
    answer.results[place.id] = place.part === 'ga4'
      ? ok({ status: 'not_connected', dataThrough: null })
      : ok({ totals: { [`${place.part}.x`]: { value: 1 } }, dataThrough: place.part === 'gsc' ? '2026-11-26' : '2026-11-28', stale: place.part === 'ai' });
  }
  const r = tiles.resultsForTiles(p, [answer]).s;
  assert.equal(r.status, 'ok');
  assert.equal(r.parts.ga4.status, 'not_connected');
  assert.equal(r.dataThrough, '2026-11-26', 'the oldest day all of them have');
  assert.equal(r.stale, true);
  assert.equal(r.totals['ai.x'].value, 1);
  const none = Object.fromEntries(Object.keys(answer.results).map((id) => [id, ok({ status: 'not_connected' })]));
  assert.equal(tiles.resultsForTiles(p, [{ results: none }]).s.status, 'not_connected');
});

test('published articles become marks only when a time chart is on the page', () => {
  const withChart = plan([{ id: 'a', type: 'trend', x: 0, y: 0, w: 6, h: 4, metrics: ['gsc.clicks'] }], { published: true });
  assert.ok(withChart.publishedAt);
  assert.equal(plan([kpi()], { published: true }).publishedAt, null);
  assert.equal(plan([{ id: 'a', type: 'trend', x: 0, y: 0, w: 6, h: 4, metrics: ['gsc.clicks'] }]).publishedAt, null);
  const answer = { results: { [withChart.publishedAt.id]: ok({ rows: [{ key: '1', label: 'How to choose', values: {}, meta: { date: '2026-11-09T10:00:00Z', url: 'https://example.com/a' } }, { key: '2', label: 'No day', values: {} }] }) } };
  assert.deepEqual(tiles.publishedMarks(withChart, [answer]), [{ date: '2026-11-09', text: 'How to choose', link: 'https://example.com/a' }]);
  assert.deepEqual(tiles.publishedMarks(withChart, [null]), []);
});
