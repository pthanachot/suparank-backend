'use strict';
/**
 * What a client link carries of a month's detail (data.deep) and of its money:
 * only what the report on that link shows.
 *  - NO DRIFT: every report from before the full reports has, byte for byte,
 *    the payload it had, with or without `deep` in the snapshot;
 *  - each widget and each sentence opens its own parts and nothing else;
 *  - revenue and typed numbers cross only where they are printed;
 *  - the topic list equals the frontend's (findings.ts), when that is here.
 * Pure.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const svc = require('../src/services/reportService');
const { sanitizeDoc, publicSignature } = require('../src/services/reportDesignService');
const { docReads, pickDeep } = require('../src/services/reportReads');
const { FINDING_READS, METRIC_READS, DATASET_READS, TABLE_METRICS } = require('../src/config/reportFindings');
const SPEC = require('../src/config/reportWidgetSpec.json');
const { PERIOD, SECRET, snapshot, deepBlock } = require('./helpers/deepSnapshot');

const block = (type, props = {}, extra = {}) => ({ id: `b${Math.random().toString(36).slice(2, 8)}`, type, x: 48, y: 48, props, ...extra });
const docOf = (blocks, extra = {}) => sanitizeDoc({ format: 'a4-portrait', pages: [{ id: 'p1', blocks }], ...extra });
/** The payload of a link that renders these blocks. */
const linkOf = (blocks, { note = '', extra, deep } = {}) => svc._publicReportBody(snapshot({ deep }), note, blocks && docOf(blocks, extra));
const deepOf = (...blocks) => linkOf(blocks).deep;
const text = (v) => JSON.stringify(v) ?? '';
const secretsIn = (v) => Object.entries(SECRET).filter(([, n]) => text(v).includes(String(n))).map(([k]) => k);
const table = (dataset, props = {}) => block('detailTable', { dataset, ...props });

const parity = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'reportDesignParity.json'), 'utf8')).cases
  .filter((c) => !c.name.startsWith('Schema 6:'));

// ─── Older reports ───────────────────────────────────────────────

describe('older reports: the same payload as before', () => {
  const docs = [null, ...parity().map((c) => sanitizeDoc(c.input))];
  const hashOf = (deep) => crypto.createHash('sha1').update(docs.flatMap((doc) => [
    JSON.stringify(svc._publicReportBody(snapshot({ deep }), undefined, doc)),
    JSON.stringify(svc._publicReportBody(snapshot({ deep }), 'Hi {{contact}}', doc)),
    [...svc._docMetricKeys(doc)].join(','),
  ]).join('\n')).digest('hex');

  it('144 reports and the classic layout, with and without the new block in the snapshot', () => {
    assert.equal(docs.length, 145);
    // Computed by the report service from before the full reports, over the same docs.
    const BEFORE = '28944dd5b1c212d2789bd082824c79d217d08705';
    assert.equal(hashOf(false), BEFORE, 'a snapshot of an older month');
    assert.equal(hashOf(true), BEFORE, 'a refreshed month: nothing new crosses');
  });

  it('a snapshot without the block reads as before in a full report too', () => {
    const full = linkOf([block('statStrip', { metrics: ['gsc.clicks', 'ga4.sessions'] }), table('gsc.pages')], { deep: false });
    assert.ok(!('deep' in full));
    assert.equal(full.gsc.clicks, 2300);
    assert.equal(full.ga4.sessions, 5012);
    for (const deep of [null, 'x', [], 3]) assert.equal(pickDeep(deep, new Set(['deep.gsc.months']), PERIOD), undefined);
  });

  it('the signature of a report does not depend on the month', () => {
    const doc = docOf([block('heading', { text: '{{headline_search}}' })]);
    assert.equal(publicSignature(doc), publicSignature(JSON.parse(JSON.stringify(doc))));
  });

  it('old widgets never open the new block, whatever metric they show', () => {
    for (const metric of ['gsc.clicks', 'ga4.revenue', 'ai.visibility', 'manual.leads']) {
      assert.equal(deepOf(block('kpi', { metric }), block('scorecard', { metrics: [metric] })), undefined, metric);
    }
    assert.equal(deepOf(block('lineChart', { dataset: 'gsc.clicksHistory' }), block('table', {}), block('nextSteps', {})), undefined);
  });
});

// ─── One widget, its own parts ───────────────────────────────────

describe('full report widgets: only the parts they draw', () => {
  it('numbers and lines', () => {
    // The days too: a client with one or two months sees them in place of the months.
    assert.deepEqual(deepOf(block('trend', { metric: 'gsc.clicks', markPublished: false })), { v: 1, gsc: { months: deepBlock().gsc.months, daily: deepBlock().gsc.daily } });
    assert.deepEqual(Object.keys(deepOf(block('trend', { metric: 'ga4.sessions', markPublished: false }))), ['v', 'ga4']);
    assert.deepEqual(Object.keys(deepOf(block('trend', { metric: 'gsc.clicks', span: 'month' })).gsc), ['months', 'daily']);
    assert.deepEqual(deepOf(block('trend', { metric: 'gsc.clicks', markPublished: true })).work, { published: deepBlock().work.published });
    assert.deepEqual(Object.keys(deepOf(block('trend', { metric: 'ai.mentionRate' }))), ['v', 'ai']);
    assert.deepEqual(deepOf(block('statStrip', { metrics: ['gsc.aiImpressions'] })).gsc.ai, { clicks: 41, impressions: 5200, previous: { clicks: 30, impressions: 4100 } });
  });

  it('a number without its line carries three months, a drawn one all of them', () => {
    const months = (props) => deepOf(block('statStrip', { metrics: ['ga4.sessions'], ...props })).ga4.months;
    assert.deepEqual(months({ spark: false }), [
      { period: '2025-11', sessions: 5000 }, { period: '2026-10', sessions: 5011 }, { period: '2026-11', sessions: 5012 },
    ]);
    assert.equal(months({ spark: true }).length, 13);
    assert.equal(deepOf(block('trend', { metric: 'ga4.sessions' })).ga4.months.length, 13);
  });

  it('charts: one number of each row', () => {
    const bars = deepOf(block('compareBars', { dataset: 'ga4.channels', metric: 'keyEvents' }));
    assert.deepEqual(bars.ga4.channels[0], { channel: 'Organic Search', keyEvents: 62, previous: { keyEvents: 55 } });
    assert.deepEqual(bars.ga4.channels[1], { channel: 'Direct', keyEvents: 30, previous: null });
    assert.deepEqual(Object.keys(bars.ga4), ['channels', 'months']);
    assert.deepEqual(Object.keys(deepOf(block('movers', { dataset: 'gsc.queries' })).gsc).sort(), ['counts', 'months', 'queries']);
    // A number the rows do not have falls back to visits, as the chart does.
    assert.deepEqual(deepOf(block('compareBars', { dataset: 'ga4.assistants', metric: 'revenue' })).ga4.assistants, [{ id: 'chatgpt', sessions: 45, previous: { sessions: 30 }, label: 'ChatGPT' }]);
    assert.deepEqual(deepOf(block('waterfall', { dataset: 'ga4.channels', metric: 'sessions' })).ga4.channels[1], { channel: 'Direct', sessions: 1500, previous: null });
    // Its main number is revenue when it is counted, else key events, else visits: it can draw each of them.
    assert.deepEqual(deepOf(block('waterfall', { dataset: 'ga4.channels', metric: 'auto' })).ga4.channels[1], { channel: 'Direct', sessions: 1500, keyEvents: 30, revenue: 0, previous: null });
    assert.equal(deepOf(block('compareBars', { dataset: 'ai.rivals' })), undefined, 'the tracker part of every report has them');
  });

  it('tables, work and sources', () => {
    assert.deepEqual(deepOf(table('gsc.nearPageOne')), { v: 1, opportunities: deepBlock().opportunities, opportunityTotals: { pageTwo: 31, gaps: 0 } });
    assert.deepEqual(Object.keys(deepOf(table('work.results')).work), ['results']);
    assert.deepEqual(deepOf(block('actions', { dataset: 'done' })), { v: 1, gsc: { pages: deepBlock().gsc.pages }, work: deepBlock().work });
    assert.equal(deepOf(block('actions', { dataset: 'next', rows: [{ what: 'Write' }] })), undefined, 'typed rows stand alone');
    assert.ok(deepOf(block('actions', { dataset: 'next', rows: [{ what: 'Write' }], addData: true })).opportunities);
    assert.ok(deepOf(block('actions', { dataset: 'next', rows: [{ what: '  ' }] })).opportunities, 'an empty row is no row');
    // The plan of a report about AI answers names no page that fell. As three months it ends with numbers to look at again, never with money.
    assert.deepEqual(Object.keys(deepOf(block('actions', { dataset: 'nextAi' }))), ['v', 'opportunities']);
    const months = linkOf([block('actions', { dataset: 'next', form: 'columns' })]);
    assert.deepEqual([months.ga4.keyEvents, secretsIn(months)], [snapshot().data.ga4.keyEvents, ['leads']]);
    assert.equal(linkOf([block('actions', { dataset: 'next' })]).ga4?.keyEvents, undefined);
    assert.deepEqual(deepOf(block('sources', { include: ['content'] })), { v: 1, work: { published: deepBlock().work.published, updated: 2 } });
    assert.deepEqual(deepOf(block('sources', { include: ['google'] })), { v: 1, gsc: {} }, 'only of how many websites the lists are, when not all were read');
    assert.equal(deepOf(block('matrix', {})), undefined);
  });

  it('a source list tells how far a source counts, without its numbers', () => {
    const link = linkOf([block('sources', {})]);
    assert.deepEqual(link.ga4, { status: 'ok', dataThrough: '2026-11-30', propertyName: null, previous: null });
    assert.deepEqual(link.bing, { status: 'ok', dataThrough: '2026-11-28', previous: null });
    assert.ok(!('manual' in link));
    assert.deepEqual(secretsIn(link), []);
  });

  it('a hidden block opens nothing', () => {
    const hidden = linkOf([block('trend', { metric: 'ga4.revenue' }, { hidden: true }), block('text', { text: '{{headline_leads}}' }, { hidden: true })]);
    assert.ok(!('deep' in hidden) && !('ga4' in hidden) && !('manual' in hidden));
  });

  it('the table of numbers opens what the editor picks for it', () => {
    // The same list stands in the frontend's tests (fullReportRules.test.tsx).
    assert.deepEqual(TABLE_METRICS, ['gsc.clicks', 'gsc.impressions', 'gsc.position', 'ga4.organicSessions', 'ga4.keyEvents', 'ga4.revenue', 'ai.mentionRate']);
  });

  it('every metric and dataset of the widget spec is known here', () => {
    const w = SPEC.widgets;
    const datasets = new Set(['compareBars', 'beforeAfter', 'movers', 'waterfall', 'detailTable'].flatMap((t) => w[t].props.dataset.values));
    // These read parts that every link already carries.
    const open = ['ai.rivals', 'ai.sources', 'aiv.companies'];
    assert.deepEqual([...datasets].filter((d) => !DATASET_READS[d] && !open.includes(d)), []);
    const metrics = [...(SPEC.metrics || []), ...w.trend.props.metric.values];
    assert.ok(metrics.length > 30);
    // Parts of the snapshot that cross with every link, or per metric (bing, manual).
    const known = (m) => METRIC_READS[m] || /^(aiv|bing|manual)\./.test(m) || ['content.total', 'content.created', 'content.avgScore', 'ai.prompts', 'ai.mentions', 'ai.citations'].includes(m);
    assert.deepEqual(metrics.filter((m) => !known(m)), []);
  });
});

// ─── Money ───────────────────────────────────────────────────────

describe('money crosses only where it is printed', () => {
  const NO_MONEY = {
    strip: block('statStrip', { metrics: ['ga4.sessions', 'ga4.keyEvents', 'ga4.organicSessions', 'ga4.organicKeyEvents', 'ga4.aiKeyEvents'], spark: true }),
    trend: block('trend', { metric: 'ga4.keyEvents' }),
    bars: block('compareBars', { dataset: 'ga4.channels', metric: 'sessions' }),
    movers: block('movers', { dataset: 'ga4.landingPages', metric: 'keyEvents' }),
    channels: table('ga4.channels', { columns: ['sessions', 'keyEvents', 'change'] }),
    pages: table('ga4.landingPages', { columns: ['clicks', 'sessions'] }),
    joined: table('pages.joined'),
    months: table('months'),
    periods: table('periods', { metrics: ['ga4.sessions', 'gsc.clicks'] }),
    done: block('actions', { dataset: 'done' }),
    sources: block('sources', {}),
  };
  it('no widget that prints none carries any, alone or together', () => {
    for (const [name, b] of Object.entries(NO_MONEY)) {
      const link = linkOf([b]);
      assert.deepEqual(secretsIn(link), [], name);
      assert.ok(!text(link).includes('EUR'), `${name}: no currency without money`);
    }
    assert.deepEqual(secretsIn(linkOf(Object.values(NO_MONEY))), []);
  });

  it('a revenue column, chart or number carries that revenue only, with its currency', () => {
    const bars = linkOf([block('compareBars', { dataset: 'ga4.channels', metric: 'revenue' })]);
    assert.equal(bars.deep.ga4.channels[0].revenue, SECRET.channelRevenue);
    assert.equal(bars.deep.ga4.currency, 'EUR');
    assert.deepEqual(secretsIn(bars), ['channelRevenue', 'monthRevenue'], 'and the total of the months it compares');
    assert.deepEqual(bars.deep.ga4.months.map((m) => m.revenue > 0), [true, true, true]);

    const organic = linkOf([block('statStrip', { metrics: ['ga4.organicRevenue'] })]);
    assert.equal(organic.deep.ga4.organic.revenue, SECRET.organicRevenue);
    assert.ok(!('orders' in organic.deep.ga4.organic));
    assert.ok(!secretsIn(organic).includes('revenue') && !secretsIn(organic).includes('leads'));

    assert.equal(linkOf([table('ga4.channels')]).deep.ga4.channels[0].revenue, SECRET.channelRevenue, 'the own columns of the table have revenue');
    assert.deepEqual(secretsIn(linkOf([block('statStrip', { metrics: ['manual.leads'] })])), ['leads']);
  });

  it('a goal opens its own number where the goals are shown', () => {
    const extra = (metric) => ({ params: { client: 'Example', preparedFor: '', goals: [{ metric, target: 100 }], fields: [] } });
    const goals = (metric, blocks) => linkOf(blocks, { extra: extra(metric) });
    assert.equal(goals('ga4.revenue', [block('goalTable')]).ga4.revenue, SECRET.revenue);
    assert.equal(goals('manual.leads', [block('text', { text: '{{headline_goals}}' })]).manual.leads, SECRET.leads);
    assert.deepEqual(secretsIn(goals('ga4.revenue', [block('heading', { text: 'Hello' })])), []);
    assert.deepEqual(secretsIn(goals('ga4.sessions', [block('goalTable')])), []);
  });
});

// ─── Comparisons switched off ────────────────────────────────────

describe('a full report that hides its comparisons keeps the earlier values here', () => {
  const BLOCKS = [
    block('statStrip', { metrics: ['gsc.clicks', 'ga4.revenue', 'manual.revenue', 'bing.clicks'], compare: 'both' }),
    block('text', { text: '{{headline_search}} {{reading_channels}} {{headline_work}} {{headline_engines}} {{headline_google_ai}}' }),
    ...['gsc.queries', 'gsc.pages', 'gsc.devices', 'gsc.brand', 'ga4.channels', 'ga4.landingPages', 'ga4.assistants', 'ai.engines', 'work.results'].map((d) => table(d)),
  ];
  const TRACKER = { baseline: { scannedAt: '2026-10-30T05:00:00.000Z' }, latest: snapshot().data.tracker.latest };
  const DELTAS = {
    gsc: { clicks: { current: 2300, previous: 2200, delta: 100 } },
    gscComparison: { mode: 'same_days', note: 'Both months over the same days.' },
    trackerComparison: { mode: 'shared_engines', note: 'Over shared engines.', visibility: { current: 40, previous: 38, delta: 2 } },
  };
  const link = (off, extra = []) => svc._publicReportBody(snapshot({ deltas: DELTAS, tracker: TRACKER }), '', docOf([...BLOCKS, ...extra], off ? { showComparisons: false } : {}));

  it('no value of the month or the year before crosses; what the page draws does', () => {
    assert.ok(text(link(false)).includes('"previous":{'), 'with comparisons they cross');
    const off = link(true);
    for (const key of ['previous', 'lastYear', 'manualPrevious', 'delta', 'grew', 'fell', 'positionBefore', 'clicksBefore', 'totals']) assert.ok(!text(off).includes(`"${key}"`), key);
    assert.ok(!secretsIn(off).includes('revenueBefore'));
    assert.deepEqual([off.ga4.revenue, off.bing.clicks, off.manual.revenue], [SECRET.revenue, 130, SECRET.manualRevenue]);
    assert.deepEqual(off.deep.gsc.months, deepBlock().gsc.months);
    assert.deepEqual(off.deep.work.results, [{ title: 'Red shoes guide', url: 'https://shop.example/red', positionAfter: 4.4, clicksAfter: 320 }]);
    assert.deepEqual(off.deltas, { gscComparison: DELTAS.gscComparison, trackerComparison: { mode: 'shared_engines', note: 'Over shared engines.' } });
  });

  it('a text that names a change itself still gets it', () => {
    assert.deepEqual(link(true, [block('text', { text: 'Clicks: {{ Clicks_Change }}' })]).deltas, DELTAS);
    assert.ok(!text(link(true, [block('text', { text: '{{clicks_change}}' }, { hidden: true })]).deltas).includes('delta'));
  });
});

// ─── Sentences ───────────────────────────────────────────────────

describe('sentences ({{headline_x}}, {{reading_x}}) open what they read', () => {
  const TOPICS = Object.keys(FINDING_READS);
  const link = (topic) => linkOf([block('text', { text: `Now: {{headline_${topic}}}` })]);

  it('in a text, a heading, a chart title, a note under a chart, a typed row and a table cell', () => {
    const token = '{{ Headline_Brand }}';
    const places = {
      text: block('text', { text: token }),
      heading: block('heading', { text: token }),
      title: block('statStrip', { metrics: ['gsc.clicks'], title: token }),
      chartNote: block('trend', { metric: 'gsc.clicks', note: '{{reading_brand}}' }),
      typedRow: block('actions', { rows: [{ what: 'Write', why: token }] }),
      mark: block('trend', { metric: 'gsc.clicks', marks: [{ period: '2026-10', text: token }] }),
      callout: block('text', { text: `First line\n\n- ${token}` }),
    };
    for (const [name, b] of Object.entries(places)) assert.equal(linkOf([b]).deep?.gsc?.brand?.shownShare, 0.65, name);
    for (const text of ['{{headline_nothing}}', '{{headline}}', 'headline_brand', '{{headline_brand', '{{x_headline_brand}}', '{{headline_constructor}}']) {
      assert.equal(deepOf(block('text', { text })), undefined, text);
    }
  });

  it('in the month\'s note, only while the note is on the page', () => {
    const note = 'Hello. {{reading_leads}}';
    const with_ = (blocks) => linkOf(blocks, { note });
    assert.equal(with_([block('commentary')]).ga4.revenue, SECRET.revenue);
    assert.deepEqual(secretsIn(with_([block('heading', { text: 'Hi' })])), []);
    assert.deepEqual(secretsIn(with_([block('commentary', {}, { hidden: true })])), []);
    assert.equal(with_(null).manual.leads, SECRET.leads, 'the classic layout prints the note');
    assert.deepEqual(secretsIn(linkOf(null, { note: 'Hello {{clicks}}' })), []);
  });

  it('only a topic that says revenue opens it; a topic opens its own parts of the block', () => {
    for (const topic of TOPICS) {
      const found = secretsIn(link(topic));
      // A month whose revenue fell is never told without it: the summary and what to watch read it too.
      if (['leads', 'focus', 'summary', 'brief', 'watch'].includes(topic)) assert.deepEqual(found.sort(), ['leads', 'manualRevenue', 'revenue', 'revenueBefore'], topic);
      // Leads are a count, and this sentence may name them.
      else assert.deepEqual(found, topic === 'wins' ? ['leads'] : [], topic);
    }
    assert.deepEqual(Object.keys(link('google_ai').deep.gsc), ['ai']);
    assert.deepEqual(Object.keys(link('work').deep), ['v', 'work']);
    assert.deepEqual(link('ai_visits').deep.ga4.ai, { keyEvents: 6, previous: { keyEvents: 5 } });
    assert.equal(link('questions').deep, undefined);
  });

  it('every path of the lists exists in a month, so no name is wrong', () => {
    const month = { ...snapshot().data };
    const has = (value, [head, ...rest]) => {
      if (head === undefined) return true;
      if (Array.isArray(value)) return value.some((v) => has(v, [head, ...rest]));
      return !!value && typeof value === 'object' && head in value && (rest.length === 0 || has(value[head], rest));
    };
    const paths = new Set([...Object.values(FINDING_READS), ...Object.values(METRIC_READS), ...Object.values(DATASET_READS)].flat()
      .filter((p) => p.startsWith('deep.')).map((p) => p.replace('<field>', 'sessions').split('#')[0]));
    // The made-up shop has no visits from the year before.
    assert.deepEqual([...paths].filter((p) => !p.includes('.lastYear.') && !has(month, p.split('.'))), []);
  });

  it('the list is the frontend\'s list', (t) => {
    const file = path.join(process.env.FE_DIR || path.join(__dirname, '../../suparank'), 'components/report-builder/findings.ts');
    if (!fs.existsSync(file)) return t.skip('the frontend is not next to the backend');
    const source = fs.readFileSync(file, 'utf8');
    const from = source.indexOf('const GSC_TOTALS');
    const start = source.indexOf('export const FINDING_READS');
    assert.ok(from > 0 && start > from, 'the lists moved: change this test');
    const code = source.slice(from, source.indexOf('\n};', start) + 3).replace(/export const FINDING_READS[^=]*=/, 'result =');
    const theirs = vm.runInNewContext(`let result;\n${code}\nJSON.stringify(result)`);
    const sorted = (lists) => Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, [...new Set(v)].sort()]));
    assert.deepEqual(sorted(FINDING_READS), sorted(JSON.parse(theirs)));
  });
});

describe('docReads', () => {
  it('never throws and reads nothing from what is no report', () => {
    for (const bad of [null, undefined, 4, 'x', {}, { pages: 'x' }, { pages: [null, {}, { blocks: [null, {}, 3, { type: 'trend' }, { type: 'detailTable', props: null }] }] }]) {
      const r = docReads(bad);
      assert.equal(r.metrics.size + r.sources.size + r.deep.size, 0, text(bad));
    }
    assert.equal(docReads({ pages: [{ blocks: [{ type: 'detailTable', props: { dataset: 'constructor' } }, { type: 'statStrip', props: { metrics: [7, null, 'toString', '__proto__.x'] } }] }] }).deep.size, 0);
  });
});
