'use strict';
/**
 * Client Dashboard: the sources that answer from our own database (AI Tracker,
 * AI Visits, articles, crawls) and the two that join sources (pages, what
 * changed). A small made-up shop with 12 questions and 2 AI engines, so every
 * number can be counted by hand. Real (in-memory) MongoDB; Google is a fake.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || 'ab'.repeat(32);

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const M = Object.fromEntries(['AiTracker', 'AiTrackerPrompt', 'AiTrackerScan', 'AiVisitSite', 'AiVisitDay', 'AiVisitPage', 'Content', 'ContentOutcome', 'Sitemap', 'Site']
  .map((n) => [n, require(`../src/models/${n}`)]));
const controller = require('../src/controllers/aiTrackerController');
const cache = require('../src/services/dashboardData/cache');
const { changeTest } = require('../src/services/dashboardData/changeTest');
const { pageKey, pagePath, hostOf } = require('../src/services/dashboardData/pageKey');
const reader = require('../src/services/dashboardData/aiReader');
const { getBeforeAfter } = require('../src/services/outcomeService');
const aivQuery = require('../src/services/aiVisits/query');
const S = Object.fromEntries(['ai', 'aiv', 'content', 'health', 'pages', 'changes', 'gsc', 'ga4'].map((n) => [n, require(`../src/services/dashboardData/sources/${n}`)]));

const { ObjectId } = mongoose.Types;
const ORG = new ObjectId();
const WS = new ObjectId();
const at = (day, hour = 6) => new Date(`${day}T${String(hour).padStart(2, '0')}:00:00Z`);
const NOW = at('2026-12-29', 10);
const DEC = { range: { start: '2026-12-01', end: '2026-12-28' }, previousRange: { start: '2026-11-03', end: '2026-11-30' } };

let ctx;
const plan = (q, over = {}) => ({ ...DEC, compare: 'previous', request: { preset: '28d' }, now: NOW, ...over, queries: [{ id: 'q', metrics: [], limit: 10, ...q }] });
const ask = async (source, q, over) => (await S[source].run(ctx, plan(q, over), { now: NOW })).q;

before(connect);
after(disconnect);
beforeEach(async () => {
  await clear();
  cache.clear();
  aivQuery._resetPathCache();
  S.gsc.lists = async () => null;
  S.ga4.lists = async () => null;
  ctx = { orgId: String(ORG), workspaceId: String(WS), siteId: null, monitorId: null, aiVisitSiteId: null, sitemapId: null, audience: 'agency' };
});

// ─── A monitor with 12 questions ─────────────────────────────────

const SHOP = 'acmeshoes.example';
/** An answer; `named`: it names the shop, `linked`: it links to its site. */
function answer(platformId, { named, linked, source = 'api', extra = '' }) {
  return {
    platformId, source, mentioned: named, cited: named && linked, error: false,
    position: named ? 1 : null, ...(named ? { rank: 1, rankTotal: 2 } : {}), rankMethod: 'text-order',
    aiResponse: named ? `**Acmeshoes** is a good pick. **Other Shoes** is second.${extra}` : `**Other Shoes** leads the list.${extra}`,
    brandRanking: [...(named ? [{ brandName: 'Acmeshoes', isTargetBrand: true, mentionCount: 1 }] : []), { brandName: 'Other Shoes', isTargetBrand: false, mentionCount: 1 }],
    citedUrls: linked ? [`https://www.${SHOP}/guide?utm_source=chatgpt`, 'https://reviews.example/top'] : ['https://reviews.example/top'],
    citationCount: linked ? 2 : 1, sentiment: named ? 'positive' : 'neutral',
  };
}

let prompts;
async function addMonitor(over = {}) {
  const tracker = await M.AiTracker.create({ workspaceId: WS, domain: SHOP, name: 'Acmeshoes', defaultModels: ['chatgpt', 'perplexity'], scanStatus: 'ready', ...over });
  prompts = await M.AiTrackerPrompt.create(Array.from({ length: 12 }, (_, i) => ({ trackerId: tracker._id, prompt: `Question ${String(i + 1).padStart(2, '0')}` })), { ordered: true });
  ctx.monitorId = String(tracker._id);
  return tracker;
}

/** A full scan: the shop is named in the first `named[engine]` questions and linked in the first `linked`. */
async function addScan(tracker, day, named, { linked = 0, record = true, source = {}, extra = '' } = {}) {
  const engines = Object.keys(named);
  const results = prompts.map((p, i) => ({
    promptId: p._id, prompt: p.prompt, platforms: engines.map((e) => answer(e, { named: i < named[e], linked: i < linked, source: source[e] || 'api', extra })),
  }));
  const own = engines.reduce((s, e) => s + named[e], 0);
  const scan = await M.AiTrackerScan.create({
    trackerId: tracker._id, status: 'ready', trigger: 'refresh_all', startedAt: at(day, 5), completedAt: at(day), results,
    engines: engines.map((id) => ({ id, source: source[id] || 'api' })),
    competitorResults: [
      { competitorId: new ObjectId(), name: 'Acmeshoes', isOwn: true, mentions: own, citations: 0, visibility: 0 },
      { competitorId: new ObjectId(), name: 'Other Shoes', isOwn: false, mentions: engines.length * 12, citations: 0, visibility: 100 },
    ],
  });
  if (record) await controller.__test.recordFullScanMetrics(tracker.toObject ? tracker.toObject() : tracker, scan._id, { summary: false });
  return scan;
}

describe('the change test', () => {
  it('gives the results of the blog post\'s calculator on the same cases', () => {
    // [named before, answers before, named now, answers now, points, margin, verdict] (change.test.ts)
    const cases = [
      [96, 400, 108, 400, 3, 6.04, 'chance'], [76, 400, 108, 400, 8, 5.81, 'real'], [76, 400, 96, 400, 5, null, 'chance'],
      [0, 100, 12, 100, 12, null, 'few'], [97, 100, 80, 100, -17, null, 'few'], [5, 100, 20, 100, 15, null, 'real'], [100, 1000, 100, 1000, 0, null, 'chance'],
    ];
    for (const [x1, n1, x2, n2, change, margin, verdict] of cases) {
      const r = changeTest(x1, n1, x2, n2);
      assert.equal(Math.round(r.change * 100) / 100, change);
      if (margin !== null) assert.equal(Math.round(r.margin * 100) / 100, margin);
      assert.equal(r.verdict, verdict, `${x1}/${n1} to ${x2}/${n2}`);
    }
    for (const bad of [[1, 0, 1, 1], [5, 4, 1, 1], [1.5, 4, 1, 4], [-1, 4, 1, 4], [null, 4, 1, 4]]) assert.equal(changeTest(...bad), null);
  });
});

describe('AI answers', () => {
  it('counts the newest answers, compares with the time before and judges the change', async () => {
    const t = await addMonitor();
    await addScan(t, '2026-11-20', { chatgpt: 4, perplexity: 3 }, { linked: 2 });
    await addScan(t, '2026-12-20', { chatgpt: 9, perplexity: 8 }, { linked: 6 });
    const r = await ask('ai', { metrics: ['ai.mentionRate', 'ai.linkRate', 'ai.answers', 'ai.mentions', 'ai.links', 'ai.prompts', 'ai.averageRank'] });
    assert.equal(r.status, 'ok');
    assert.deepEqual(r.totals['ai.mentionRate'], { value: 71, previous: 29, change: 42, changePct: null, verdict: 'real', base: 24, count: 17 });
    assert.deepEqual([r.totals['ai.linkRate'].value, r.totals['ai.linkRate'].previous, r.totals['ai.linkRate'].verdict], [50, 17, 'few']);
    assert.deepEqual(['ai.answers', 'ai.mentions', 'ai.links', 'ai.prompts', 'ai.averageRank'].map((m) => r.totals[m].value), [24, 17, 12, 12, 1]);
    assert.equal(r.totals['ai.mentions'].previous, 7);
    assert.equal(r.dataThrough, '2026-12-20');
    assert.deepEqual(r.notes, []);
  });

  it('shows no change when no scan ran since', async () => {
    const t = await addMonitor();
    await addScan(t, '2026-11-20', { chatgpt: 4, perplexity: 3 });
    const r = await ask('ai', { metrics: ['ai.mentionRate'] });
    assert.deepEqual([r.totals['ai.mentionRate'].value, r.totals['ai.mentionRate'].previous, r.totals['ai.mentionRate'].change], [29, null, null]);
    assert.deepEqual(r.notes, ['tracker_no_new_scan']);
  });

  it('a new engine is in the value, and never in the change', async () => {
    const t = await addMonitor();
    await addScan(t, '2026-11-20', { chatgpt: 6 });
    await addScan(t, '2026-12-20', { chatgpt: 6, gemini: 0 });
    const r = await ask('ai', { metrics: ['ai.mentionRate'] });
    assert.deepEqual([r.totals['ai.mentionRate'].value, r.totals['ai.mentionRate'].previous, r.totals['ai.mentionRate'].change], [25, null, 0]);
    assert.deepEqual(r.notes, ['tracker_shared_engines']);
    // Other engines only: nothing compares.
    await addScan(t, '2026-12-21', { perplexity: 6 });
    await M.AiTrackerScan.deleteOne({ completedAt: at('2026-12-20') });
    cache.clear();
    const other = await ask('ai', { metrics: ['ai.mentionRate'] });
    assert.deepEqual(other.notes, ['tracker_new_baseline']);
    assert.equal(other.totals['ai.mentionRate'].change, null);
  });

  it('added questions are in the value, and never a loss of the old ones', async () => {
    const t = await addMonitor();
    await addScan(t, '2026-11-20', { chatgpt: 6, perplexity: 6 });
    // Eight more questions, and no engine names the shop there.
    prompts.push(...await M.AiTrackerPrompt.create(Array.from({ length: 8 }, (_, i) => ({ trackerId: t._id, prompt: `New question ${i + 1}` })), { ordered: true }));
    await addScan(t, '2026-12-20', { chatgpt: 6, perplexity: 6 });
    const r = await ask('ai', { metrics: ['ai.mentionRate', 'ai.mentions', 'ai.visibility'] });
    assert.deepEqual([r.totals['ai.mentionRate'].value, r.totals['ai.mentionRate'].previous, r.totals['ai.mentionRate'].change], [30, null, 0]);
    assert.deepEqual([r.totals['ai.mentions'].change, r.totals['ai.visibility'].change], [0, 0]);
    assert.deepEqual(r.notes, ['tracker_shared_questions']);
    const engines = await ask('ai', { dimension: 'ai.engine', metrics: ['ai.mentionRate'] });
    assert.deepEqual(engines.rows.map((x) => [x.values['ai.mentionRate'], x.previous, x.change]), [[30, undefined, { 'ai.mentionRate': 0 }], [30, undefined, { 'ai.mentionRate': 0 }]]);
    const brands = await ask('ai', { dimension: 'ai.brand', metrics: ['ai.mentionRate'] });
    assert.deepEqual(brands.rows.map((x) => x.change), [{ 'ai.mentionRate': 0 }, { 'ai.mentionRate': 0 }]);
    const places = await ask('ai', { dimension: 'ai.domain', metrics: ['ai.links'] });
    assert.deepEqual(places.rows.map((x) => [x.key, x.values['ai.links'], x.change]), [['reviews.example', 40, { 'ai.links': 0 }]]);
    const line = await ask('ai', { metrics: ['ai.mentionRate'], dimension: 'date' }, { range: { start: '2026-11-01', end: '2026-12-28' }, previousRange: null });
    assert.equal(line.series.breaks.length, 1, 'the line starts again');
  });

  it('a scan from long before the comparison is no comparison', async () => {
    const t = await addMonitor();
    await addScan(t, '2026-08-01', { chatgpt: 2 });
    await addScan(t, '2026-12-20', { chatgpt: 9 });
    const r = await ask('ai', { metrics: ['ai.mentionRate'] });
    assert.deepEqual([r.totals['ai.mentionRate'].value, r.totals['ai.mentionRate'].change, r.notes], [75, null, ['tracker_old_scan']]);
    const rows = (await ask('ai', { dimension: 'ai.engine', metrics: ['ai.mentionRate'] })).rows;
    assert.ok(rows.every((x) => x.previous === undefined && x.change === undefined));
  });

  it('a trend has one point per scan, gaps between, a break where engines changed, and ends on the headline', async () => {
    const t = await addMonitor();
    await addScan(t, '2026-12-05', { chatgpt: 2, perplexity: 2 });
    await addScan(t, '2026-12-12', { chatgpt: 4, perplexity: 4 });
    await addScan(t, '2026-12-19', { chatgpt: 6, perplexity: 6, gemini: 12 });
    await addScan(t, '2026-12-26', { chatgpt: 9, perplexity: 9, gemini: 12 });
    const q = { metrics: ['ai.mentionRate'], dimension: 'date' };
    const r = await ask('ai', q);
    assert.equal(r.series.bucket, 'week');
    assert.deepEqual(r.series.values['ai.mentionRate'].filter((v) => v !== null), [17, 33, 67, 83]);
    assert.equal(r.series.breaks.length, 1);
    assert.equal(r.series.values['ai.mentionRate'][r.series.dates.indexOf(r.series.breaks[0])], 67);
    assert.equal(r.series.values['ai.mentionRate'].at(-1), r.totals['ai.mentionRate'].value);
    // Months without a scan are a gap, never a zero.
    const long = await ask('ai', q, { range: { start: '2026-01-01', end: '2026-12-28' }, previousRange: null });
    const known = long.series.values['ai.mentionRate'].filter((v) => v !== null);
    assert.ok(known.length > 0 && known.length <= 4 && !known.includes(0));
    assert.ok(long.series.values['ai.mentionRate'].slice(0, 5).every((v) => v === null));
  });

  it('a scan that recorded nothing is counted again to the same numbers', async () => {
    const t = await addMonitor();
    const scan = await addScan(t, '2026-12-05', { chatgpt: 5, perplexity: 7 }, { linked: 4 });
    const metrics = ['ai.visibility', 'ai.mentionRate', 'ai.shareOfVoice', 'ai.linkRate', 'ai.averageRank', 'ai.answers', 'ai.mentions', 'ai.links'];
    const points = async (engine) => {
      const scans = await reader.listScans(t.toObject(), at('2026-12-01'), at('2026-12-30'));
      return reader.inScope(t.toObject(), async () => (await reader.pointsOf(t.toObject(), scans, metrics, { engine })).points[0].metrics);
    };
    const some = (m) => Object.fromEntries(metrics.map((k) => [k, m[k] ?? null]));
    const saved = await M.AiTrackerScan.findById(scan._id).select('recorded').lean();
    assert.deepEqual(saved.recorded.byEngine.map(({ id, answers, named, linked, rank }) => ({ id, answers, named, linked, rank })), [
      { id: 'chatgpt', answers: 12, named: 5, linked: 4, rank: 1 }, { id: 'perplexity', answers: 12, named: 7, linked: 4, rank: 1 },
    ]);
    const recorded = [some(await points()), some(await points('perplexity'))];
    assert.equal(recorded[0]['ai.mentionRate'], 50);
    assert.equal(recorded[1]['ai.mentionRate'], 58);
    await M.AiTrackerScan.updateOne({ _id: scan._id }, { $unset: { recorded: 1 } });
    const again = [some(await points()), some(await points('perplexity'))];
    assert.deepEqual(again[0], recorded[0]);
    // The share of one engine is not recorded: only a new count knows it.
    delete again[1]['ai.shareOfVoice'];
    delete recorded[1]['ai.shareOfVoice'];
    assert.deepEqual(again[1], recorded[1]);
  });

  it('a scan of a few questions keeps the share of mentions of all of them', async () => {
    const t = await addMonitor();
    await addScan(t, '2026-12-05', { chatgpt: 6 }, { record: false });
    const part = await addScan(t, '2026-12-12', { chatgpt: 6 }, { record: false });
    // It asked 4 questions and stored no brand rows, as scans of the first version did.
    await M.AiTrackerScan.updateOne({ _id: part._id }, { $set: { results: part.toObject().results.slice(0, 4), competitorResults: [] } });
    await addScan(t, '2026-12-19', { chatgpt: 6 });
    const r = await ask('ai', { metrics: ['ai.shareOfVoice'], dimension: 'date' });
    assert.deepEqual(r.series.values['ai.shareOfVoice'].filter((v) => v !== null), [33, 33, 33]);
  });

  it('rows: engines with a verdict, the client always among the brands, states per question', async () => {
    const t = await addMonitor();
    await addScan(t, '2026-11-20', { chatgpt: 5, perplexity: 6 });
    await addScan(t, '2026-12-20', { chatgpt: 6, perplexity: 0 }, { linked: 1 });
    const engines = await ask('ai', { dimension: 'ai.engine', metrics: ['ai.mentionRate'] });
    assert.deepEqual(engines.rows.map((r) => [r.key, r.values['ai.mentionRate'], r.previous['ai.mentionRate'], r.meta.verdict]), [['chatgpt', 50, 42, 'chance'], ['perplexity', 0, 50, 'few']]);
    const brands = await ask('ai', { dimension: 'ai.brand', metrics: ['ai.mentionRate', 'ai.shareOfVoice'], limit: 1 });
    assert.equal(brands.rows.length, 1);
    assert.equal(brands.rows[0].key, 'own', 'the client is in its own table');
    // 11 of 24 answers before, 6 of 24 now: the big number calls it chance, so does the row.
    const big = await ask('ai', { metrics: ['ai.mentionRate'] });
    assert.deepEqual([brands.rows[0].meta.verdict, big.totals['ai.mentionRate'].verdict], ['chance', 'chance']);
    assert.equal(engines.rows[0].meta.linkVerdict, 'few');
    assert.deepEqual(brands.rest, { values: { 'ai.shareOfVoice': 80 } });
    const questions = await ask('ai', { dimension: 'ai.prompt', metrics: ['ai.visibility'], limit: 3 });
    assert.equal(questions.truncated, true);
    assert.deepEqual(questions.rows[0].meta.engines.map((e) => [e.id, e.state, e.before]), [['chatgpt', 'linked', 'named'], ['perplexity', 'linked', 'named']]);
    const places = await ask('ai', { dimension: 'ai.domain', metrics: ['ai.links'] });
    assert.deepEqual(places.rows.map((r) => [r.key, r.values['ai.links'], !!r.meta.own]), [['reviews.example', 24, false], [SHOP, 2, true]]);
    const ids = JSON.stringify([engines, brands, questions, places]);
    assert.ok(![t._id, ...prompts.map((p) => p._id)].some((id) => ids.includes(String(id))), 'no database id leaves');
  });

  it('answers: plain text up to 1,200 characters, a short part of it, and every question once first', async () => {
    const t = await addMonitor();
    await addScan(t, '2026-12-20', { chatgpt: 6, perplexity: 6 }, { extra: ` ${'It fits wide feet and holds up well. '.repeat(60)}` });
    const r = await ask('ai', { dimension: 'ai.answer', metrics: [], limit: 8 });
    assert.equal(r.rows.length, 8);
    assert.equal(new Set(r.rows.slice(0, 6).map((x) => x.label)).size, 6);
    assert.deepEqual([...new Set(r.rows.map((x) => x.meta.engine))].sort(), ['chatgpt', 'perplexity']);
    for (const row of r.rows) {
      assert.ok(row.meta.text.length <= 1201 && row.meta.text.startsWith('Acmeshoes is a good pick.'), row.meta.text.slice(0, 60));
      assert.ok(row.sub.includes('Acmeshoes') && row.sub.length <= 300);
      assert.ok(!/[*#]/.test(row.meta.text));
      assert.ok(row.meta.text.includes(row.meta.brand), 'the name to mark is written in the answer like this');
    }
  });

  it('starts no scan, reads one engine alone, and never another workspace', async () => {
    const t = await addMonitor();
    await addScan(t, '2026-12-20', { chatgpt: 9, perplexity: 3 });
    const one = await ask('ai', { metrics: ['ai.mentionRate'], filters: { engine: 'perplexity' } });
    assert.equal(one.totals['ai.mentionRate'].value, 25);
    assert.equal(await M.AiTrackerScan.countDocuments(), 1);
    assert.equal((await M.AiTracker.findById(t._id).lean()).scanStatus, 'ready');
    ctx = { ...ctx, workspaceId: String(new ObjectId()), monitorId: String(t._id) };
    assert.equal((await ask('ai', { metrics: ['ai.mentionRate'] })).status, 'not_linked');
    assert.equal((await S.ai.state(ctx)).status, 'not_linked');
  });

  it('a new scan counts at once, although answers are kept for minutes', async () => {
    const t = await addMonitor();
    await addScan(t, '2026-12-20', { chatgpt: 3 });
    assert.equal((await ask('ai', { metrics: ['ai.mentions'] })).totals['ai.mentions'].value, 3);
    await addScan(t, '2026-12-21', { chatgpt: 8 });
    assert.equal((await ask('ai', { metrics: ['ai.mentions'] })).totals['ai.mentions'].value, 8);
  });

  it('no monitor, or a monitor without a scan, says so', async () => {
    assert.equal((await ask('ai', { metrics: ['ai.answers'] })).status, 'not_linked');
    await addMonitor();
    assert.equal((await ask('ai', { metrics: ['ai.answers'] })).status, 'empty');
  });

  it('no monitor is chosen: never the numbers of another monitor of the workspace', async () => {
    const t = await addMonitor();
    await addScan(t, '2026-12-20', { chatgpt: 9 });
    ctx = { ...ctx, monitorId: null };
    assert.equal((await ask('ai', { metrics: ['ai.answers'] })).status, 'not_linked');
    assert.equal((await S.ai.state(ctx)).status, 'not_linked');
  });
});

// ─── AI Visits ───────────────────────────────────────────────────

async function addVisitSite({ tag = '2026-11-01', server = '2026-11-01' } = {}) {
  const site = await M.AiVisitSite.create({
    organizationId: ORG, workspaceId: WS, host: SHOP, publicKey: `aiv_pk_${'a'.repeat(24)}`, secretHash: 'h'.repeat(64), secretSealed: 'sealed',
    firstEventAt: at(tag && server ? [tag, server].sort()[0] : tag || server), lastEventAt: at('2026-12-28'),
    firstBySource: { ...(tag ? { tag: at(tag) } : {}), ...(server ? { wordpress: at(server) } : {}) },
    lastBySource: { ...(tag ? { tag: at('2026-12-28') } : {}), ...(server ? { wordpress: at('2026-12-28') } : {}) },
  });
  ctx.aiVisitSiteId = String(site._id);
  const day = (d, bots, assistants = {}) => ({
    siteId: site._id, workspaceId: WS, day: d, date: at(d, 0), hits: Object.values(bots).reduce((a, b) => a + b, 0), refs: Object.values(assistants).reduce((a, b) => a + b, 0),
    capped: 0, bots: Object.fromEntries(Object.entries(bots).map(([k, n]) => [k, { n, s2: n }])), assistants,
  });
  await M.AiVisitDay.collection.insertMany([
    day('2026-12-10', { gptbot: 10, 'chatgpt-user': 5 }, { chatgpt: 3 }), day('2026-12-20', { claudebot: 4, 'retired-bot': 1 }, { perplexity: 2 }),
    day('2026-11-15', { gptbot: 8 }, { chatgpt: 1 }),
  ]);
  const page = (d, path, n, b, rn) => ({ siteId: site._id, workspaceId: WS, day: d, date: at(d, 0), path, kind: 'page', n, b, rn, r: {}, e4: 0, e5: 0, last: at(d) });
  await M.AiVisitPage.collection.insertMany([
    page('2026-12-10', '/guide', 15, { gptbot: 10, 'chatgpt-user': 5 }, 3), page('2026-12-20', '/', 5, { claudebot: 4, 'retired-bot': 1 }, 2), page('2026-11-15', '/guide', 8, { gptbot: 8 }, 1),
  ]);
  return site;
}

describe('AI Visits', () => {
  it('counts what the AI Visits page counts, and compares it', async () => {
    const site = await addVisitSite();
    const metrics = ['aiv.crawlerHits', 'aiv.answerFetches', 'aiv.referralVisits', 'aiv.pagesRead'];
    const r = await ask('aiv', { metrics });
    assert.deepEqual(metrics.map((m) => [r.totals[m].value, r.totals[m].previous]), [[20, 8], [5, 0], [5, 1], [2, 1]]);
    const own = await aivQuery.overview(site.toObject(), { range: '28d', now: at('2026-12-28', 12) });
    assert.deepEqual([own.totals.hits, own.totals.live, own.totals.referrals, own.totals.pages], [20, 5, 5, 2]);
    const line = await ask('aiv', { metrics: ['aiv.crawlerHits', 'aiv.pagesRead'], dimension: 'date' });
    assert.equal(line.series.values['aiv.crawlerHits'].reduce((a, b) => a + b, 0), 20);
    assert.equal(line.series.previous['aiv.crawlerHits'].reduce((a, b) => a + b, 0), 8);
    const why = await ask('aiv', { metrics: ['aiv.crawlerHits'], dimension: 'aiv.purpose' });
    assert.equal(why.rows.reduce((s, x) => s + x.values['aiv.crawlerHits'], 0), 20, 'the parts add up to all');
    const pages = await ask('aiv', { metrics: ['aiv.crawlerHits', 'aiv.referralVisits'], dimension: 'aiv.page' });
    assert.deepEqual(pages.rows.map((x) => [x.label, x.values['aiv.crawlerHits'], x.previous['aiv.crawlerHits']]), [['/guide', 15, 8], ['/', 5, 0]]);
  });

  it('a day before an input reported is unknown, never 0', async () => {
    await addVisitSite({ tag: null, server: '2026-12-10' });
    const r = await ask('aiv', { metrics: ['aiv.crawlerHits', 'aiv.referralVisits'], dimension: 'date' });
    assert.deepEqual([r.totals['aiv.crawlerHits'].value, r.totals['aiv.crawlerHits'].previous, r.totals['aiv.referralVisits'].value], [20, null, null]);
    assert.deepEqual(r.notes.sort(), ['aiv_no_tag', 'aiv_started_in_range']);
    const i = r.series.dates.indexOf('2026-12-10');
    assert.ok(r.series.values['aiv.crawlerHits'].slice(0, i).every((v) => v === null));
    assert.equal(r.series.values['aiv.crawlerHits'][i + 1], 0, 'a quiet day after it is a real 0');
    assert.ok(r.series.values['aiv.referralVisits'].every((v) => v === null));
  });

  it('a day that still runs never makes a fall: windows end yesterday, and today alone is marked', async () => {
    const site = await addVisitSite();
    await M.AiVisitDay.collection.insertOne({ siteId: site._id, workspaceId: WS, day: '2026-12-29', date: at('2026-12-29', 0), hits: 1, refs: 0, capped: 0, bots: { gptbot: { n: 1, s2: 1 } }, assistants: {} });
    const q = { metrics: ['aiv.crawlerHits'], dimension: 'date' };
    const month = await ask('aiv', q, { range: { start: '2026-12-01', end: '2026-12-29' }, previousRange: { start: '2026-11-02', end: '2026-11-30' } });
    assert.deepEqual([month.range, month.previousRange], [{ start: '2026-12-01', end: '2026-12-28' }, { start: '2026-11-03', end: '2026-11-30' }]);
    assert.deepEqual([month.dataThrough, month.settlingFrom, month.series.dates.at(-1)], ['2026-12-28', null, '2026-12-28']);
    const today = await ask('aiv', q, { range: { start: '2026-12-29', end: '2026-12-29' }, previousRange: { start: '2026-12-28', end: '2026-12-28' }, request: { start: '2026-12-29', end: '2026-12-29' } });
    assert.deepEqual([today.totals['aiv.crawlerHits'].value, today.settlingFrom], [1, '2026-12-29']);
  });

  it('page lists end where the counters end (120 days)', async () => {
    await addVisitSite({ server: '2026-01-01', tag: '2026-01-01' });
    const r = await ask('aiv', { metrics: ['aiv.crawlerHits', 'aiv.pagesRead'], dimension: 'aiv.page' }, { range: { start: '2026-01-01', end: '2026-12-28' }, previousRange: null });
    assert.equal(r.range.start, '2026-09-01');
    assert.ok(r.notes.includes('range_cut') && r.notes.includes('pages_kept_120_days'));
    assert.equal(r.totals['aiv.pagesRead'].value, null);
  });

  it('own days: the same window gives the same numbers as the named range', () => {
    const named = aivQuery.rangeInfo('28d', at('2026-12-28', 12));
    const { range: _a, ...a } = named;
    const { range: _b, ...b } = aivQuery.rangeInfo({ start: named.start, end: named.end });
    assert.deepEqual(b, a);
    const own = aivQuery.rangeInfo({ start: '2026-12-10', end: '2026-12-12', prevStart: '2025-12-10', prevEnd: '2025-12-12' });
    assert.deepEqual([own.days, own.prevStart, own.prevEnd], [['2026-12-10', '2026-12-11', '2026-12-12'], '2025-12-10', '2025-12-12']);
    // A request can only name a range: an object from outside is refused before this.
    assert.throws(() => aivQuery.parseRange({ start: '2026-12-10', end: '2026-12-12' }), (e) => e.code === 'AIV_BAD_RANGE');
  });
});

// ─── Articles and crawls ─────────────────────────────────────────

let contentNumber = 81000;
const article = (title, over) => ({ _id: new ObjectId(), contentNumber: contentNumber++, workspaceId: WS, title, createdAt: at('2026-10-01'), updatedAt: at('2026-12-01'), status: 'draft', ...over });

describe('articles', () => {
  it('counts by the day an article went live', async () => {
    await M.Content.collection.insertMany([
      article('One', { publishedAt: at('2026-12-02'), publishedUrl: `https://${SHOP}/one`, score: 80 }), article('Two', { publishedAt: at('2026-12-28', 23), score: 60 }),
      article('Three', { publishedAt: at('2026-11-10') }), article('Draft', { createdAt: at('2026-12-03') }), article('Elsewhere', { workspaceId: new ObjectId(), publishedAt: at('2026-12-02') }),
    ]);
    const r = await ask('content', { metrics: ['content.published', 'content.created', 'content.total', 'content.avgScore'] });
    assert.deepEqual([r.totals['content.published'].value, r.totals['content.published'].previous], [2, 1]);
    assert.deepEqual([r.totals['content.created'].value, r.totals['content.total'].value, r.totals['content.total'].previous], [1, 4, 3]);
    assert.deepEqual([r.totals['content.avgScore'].value, r.totals['content.avgScore'].change], [70, null], 'the score has no history');
    const rows = (await ask('content', { metrics: ['content.published'], dimension: 'content.article' })).rows;
    assert.deepEqual(rows.map((x) => [x.label, x.meta.url]), [['Two', undefined], ['One', `https://${SHOP}/one`]]);
    const line = await ask('content', { metrics: ['content.published'], dimension: 'date' });
    assert.equal(line.series.values['content.published'].reduce((a, b) => a + b, 0), 2);
  });

  it('before and after: the first and the newest reading, 14 days apart or not at all', async () => {
    const [a, b, c] = [article('Guide', { publishedUrl: `https://${SHOP}/guide` }), article('Young'), article('Down')];
    await M.Content.collection.insertMany([a, b, c]);
    const reading = (x, day, gscPosition, gscClicks) => ({ contentId: x._id, workspaceId: WS, date: at(day, 0), gscPosition, gscClicks });
    await M.ContentOutcome.collection.insertMany([
      reading(a, '2026-10-05', 14.2, 20), reading(a, '2026-10-12', null, null), reading(a, '2026-12-14', 6.1, 90), reading(a, '2026-12-29', 1, 999),
      reading(b, '2026-12-14', 9, 5), reading(b, '2026-12-21', 8, 6), reading(c, '2026-10-05', 5, 50), reading(c, '2026-12-14', 9, 10),
    ]);
    const list = await getBeforeAfter(WS, { until: at('2026-12-29', 0) });
    assert.equal(list.length, 2, 'one week says nothing');
    assert.deepEqual(list.find((r) => r.title === 'Guide'), {
      contentId: String(a._id), title: 'Guide', url: `https://${SHOP}/guide`, from: '2026-10-05', to: '2026-12-14', positionBefore: 14.2, positionAfter: 6.1, clicksBefore: 20, clicksAfter: 90,
    });
    const r = await ask('content', { metrics: ['gsc.position', 'gsc.clicks'], dimension: 'content.result' });
    assert.deepEqual(r.rows.map((x) => [x.label, x.values['gsc.clicks'], x.previous['gsc.clicks']]), [['Guide', 90, 20], ['Down', 10, 50]]);
    assert.deepEqual([r.totals, r.notes], [{}, ['main_search_28_days']], 'never added up');
    assert.ok(!JSON.stringify(r).includes(String(a._id)));
  });
});

describe('site health', () => {
  it('is the newest crawl before the end of the range; the same crawl is no comparison', async () => {
    const stats = (totalFound, errors) => ({ totalFound, errors, redirects: 2, noindex: 1 });
    const map = await M.Sitemap.create({
      workspaceId: WS, organizationId: ORG, url: `https://${SHOP}/`, label: 'Shop', crawlStatus: 'completed', crawlStats: stats(100, 4), crawlCompletedAt: at('2026-12-27'),
      crawlHistory: [
        { crawledAt: at('2026-12-28'), stats: stats(3, 3), status: 'blocked' }, { crawledAt: at('2026-12-27'), stats: stats(100, 4), status: 'completed' }, { crawledAt: at('2026-11-25'), stats: stats(90, 7), status: 'completed' },
      ],
    });
    ctx.sitemapId = String(map._id);
    const metrics = ['health.pages', 'health.errors'];
    const r = await ask('health', { metrics });
    assert.deepEqual(metrics.map((m) => [r.totals[m].value, r.totals[m].previous]), [[100, 90], [4, 7]]);
    assert.deepEqual([r.dataThrough, r.notes], ['2026-12-27', ['as_of_crawl']]);
    const early = await ask('health', { metrics }, { range: { start: '2026-12-01', end: '2026-12-20' } });
    assert.deepEqual([early.totals['health.pages'].value, early.totals['health.pages'].change], [90, null]);
    assert.equal((await ask('health', { metrics }, { range: { start: '2026-10-01', end: '2026-10-20' }, previousRange: null })).status, 'empty');
    assert.deepEqual(await S.health.state(ctx), { status: 'ok', name: 'Shop' });
    ctx.sitemapId = String(new ObjectId());
    assert.equal((await ask('health', { metrics })).status, 'not_linked');
  });
});

describe('does today count already?', () => {
  it('only with a finished scan, an article or a crawl of today', async () => {
    const today = '2026-12-29';
    const all = async () => [await S.ai.countsToday(ctx, today), await S.content.countsToday(ctx, today), await S.health.countsToday(ctx, today)];
    assert.deepEqual(await all(), [false, false, false], 'nothing is set up');
    const tracker = await addMonitor();
    await addScan(tracker, '2026-12-28', { chatgpt: 4 });
    const crawl = { totalFound: 5, errors: 0, redirects: 0, noindex: 0 };
    const map = await M.Sitemap.create({ workspaceId: WS, organizationId: ORG, url: `https://${SHOP}/`, crawlStatus: 'completed', crawlStats: crawl, crawlCompletedAt: at('2026-12-28') });
    ctx.sitemapId = String(map._id);
    await M.Content.collection.insertMany([article('Old', { publishedAt: at('2026-12-28') }), article('Elsewhere', { workspaceId: new ObjectId(), publishedAt: at(today) })]);
    assert.deepEqual(await all(), [false, false, false]);
    await addScan(tracker, today, { chatgpt: 5 });
    await M.Content.collection.insertOne(article('New', { publishedAt: at(today) }));
    await M.Sitemap.updateOne({ _id: map._id }, { crawlCompletedAt: at(today) });
    assert.deepEqual(await all(), [true, true, true]);
  });
});

describe('what the check for today read is used again', () => {
  it('the same answer, with the monitor and its newest scan read once', async () => {
    const tracker = await addMonitor();
    await addScan(tracker, '2026-12-20', { chatgpt: 4 });
    await addScan(tracker, '2026-12-28', { chatgpt: 6 });
    const query = { metrics: ['ai.mentionRate', 'ai.mentions'], dimension: 'ai.engine' };
    const plain = await ask('ai', query);
    const seen = {};
    assert.equal(await S.ai.countsToday(ctx, '2026-12-29', seen), false);
    assert.equal(String(seen.tracker._id), String(tracker._id));
    const findOne = M.AiTracker.findOne;
    M.AiTracker.findOne = () => { throw new Error('read a second time'); };
    try {
      assert.deepEqual((await S.ai.run(ctx, { ...plan(query), seen })).q, plain);
    } finally { M.AiTracker.findOne = findOne; }
  });

  it('a stamp that cannot be read is an error of the numbers, as before', async () => {
    await addMonitor();
    const failing = Promise.reject(new Error('away'));
    failing.catch(() => {});
    const seen = {};
    await S.ai.countsToday(ctx, '2026-12-29', seen);
    await assert.rejects(S.ai.run(ctx, { ...plan({ metrics: ['ai.mentions'] }), seen: { ...seen, stamp: failing } }), /away/);
  });
});

// ─── Joined pages ────────────────────────────────────────────────

const google = (current, previous = null, over = {}) => ({ range: DEC.range, previousRange: DEC.previousRange, current, previous, count: current.length, complete: true, previousComplete: true, ...over });
const row = (key, clicks, impressions = clicks * 20, position = 5) => ({ key, clicks, impressions, ctr: 5, position });

describe('one row per page', () => {
  it('the same page meets in one row, whatever a source calls it', () => {
    const key = `${SHOP}/guide`;
    for (const v of [`https://www.${SHOP}/guide/`, `http://${SHOP}/Guide?x=1#top`, '/guide', '/guide/?utm_source=a']) assert.equal(pageKey(v, SHOP), key, v);
    assert.notEqual(pageKey(`https://docs.${SHOP}/guide`, SHOP), key);
    assert.equal(pageKey(`https://${SHOP}`, SHOP), pageKey('/', SHOP));
    for (const v of ['(not set)', '', null, 7, 'mailto:a@b.example', 'javascript:alert(1)']) assert.equal(pageKey(v, SHOP), null, String(v));
    assert.deepEqual([pagePath(`https://www.${SHOP}/a%20b`, SHOP), pagePath(`https://docs.${SHOP}/x`, SHOP), hostOf(`sc-domain:${SHOP}`)], ['/a b', `docs.${SHOP}/x`, SHOP]);
  });

  async function shop() {
    const site = await M.Site.collection.insertOne({ workspaceId: WS, organizationId: ORG, url: `https://www.${SHOP}/`, gscPropertyId: `sc-domain:${SHOP}` });
    ctx.siteId = String(site.insertedId);
    await addVisitSite();
    const t = await addMonitor();
    await addScan(t, '2026-12-20', { chatgpt: 6, perplexity: 6 }, { linked: 3 });
    S.gsc.lists = async (_c, _p, dim) => (dim === 'gsc.page' ? google([
      row(`https://www.${SHOP}/guide`, 100, 2000, 14), row(`https://www.${SHOP}/guide/`, 20, 400, 8), row(`https://www.${SHOP}/shoes`, 90, 3000, 3), row(`https://www.${SHOP}/thin`, 1, 12, 2),
    ]) : null);
    S.ga4.lists = async (_c, _p, dim, view) => (dim === 'ga4.landingPage' ? google([
      { key: '/guide', label: '/guide', sessions: view === 'ai' ? 7 : 150, keyEvents: 9 }, { key: '(not set)', label: '(not set)', sessions: 40, keyEvents: 2 },
    ]) : null);
  }

  it('joins Google, AI answers, AI Visits and Analytics, and flags what stands out', async () => {
    await shop();
    const r = await ask('pages', { dimension: 'pages.joined', metrics: ['gsc.clicks', 'ai.links', 'aiv.crawlerHits', 'aiv.referralVisits', 'ga4.keyEvents', 'ga4.aiSessions'] });
    assert.equal(r.status, 'ok');
    const by = Object.fromEntries(r.rows.map((x) => [x.label, x]));
    assert.deepEqual(by['/guide'].values, { 'gsc.clicks': 120, 'ai.links': 6, 'aiv.crawlerHits': 15, 'aiv.referralVisits': 3, 'ga4.keyEvents': 9, 'ga4.aiSessions': 7 });
    assert.equal(by['/guide'].meta.position, 13, 'weighted by impressions');
    assert.equal(by['/guide'].meta.flag, undefined, 'on the second page and linked');
    assert.deepEqual([by['/shoes'].values['ai.links'], by['/shoes'].meta.flag], [0, 'ranks_not_cited']);
    assert.equal(by['/thin'].meta.flag, undefined, 'twelve impressions say nothing');
    assert.ok(!('(not set)' in by));
    assert.deepEqual([r.rows[0].label, r.previousRange, r.notes], ['/guide', null, []]);
  });

  it('a source that fails or is missing is null in every row, the others stay', async () => {
    await shop();
    S.gsc.lists = async () => { throw Object.assign(new Error('quota'), { code: 'GSC_QUOTA' }); };
    S.ga4.lists = async () => null;
    const r = await ask('pages', { dimension: 'pages.joined', metrics: ['gsc.clicks', 'ga4.keyEvents', 'ai.links'] });
    assert.deepEqual(r.notes, ['source_missing', 'source_not_connected']);
    const guide = r.rows.find((x) => x.label === '/guide');
    assert.deepEqual(guide.values, { 'gsc.clicks': null, 'ga4.keyEvents': null, 'ai.links': 6 });
    assert.equal(guide.meta.flag, undefined, 'without Google nobody knows if it ranks');
  });

  it('a page that a cut list does not hold is unknown, not 0', async () => {
    await shop();
    S.gsc.lists = async () => google([row(`https://www.${SHOP}/shoes`, 90, 3000, 3)], null, { count: 5000, complete: false });
    const r = await ask('pages', { dimension: 'pages.joined', metrics: ['ai.links', 'gsc.clicks'] });
    const guide = r.rows.find((x) => x.label === '/guide');
    assert.deepEqual([guide.values['gsc.clicks'], guide.meta.flag], [null, undefined]);
    S.gsc.lists = async () => google([row(`https://www.${SHOP}/shoes`, 90, 3000, 3)]);
    cache.clear();
    const whole = (await ask('pages', { dimension: 'pages.joined', metrics: ['ai.links', 'gsc.clicks'] })).rows.find((x) => x.label === '/guide');
    assert.deepEqual([whole.values['gsc.clicks'], whole.meta.flag], [0, 'cited_not_ranking']);
  });

  it('nothing connected: says so', async () => {
    assert.equal((await ask('pages', { dimension: 'pages.joined', metrics: ['gsc.clicks'] })).status, 'not_connected');
  });
});

// ─── What changed ────────────────────────────────────────────────

describe('what changed', () => {
  const lists = (queries, pages = google([], [])) => { S.gsc.lists = async (_c, _p, dim) => (dim === 'gsc.query' ? queries : pages); };

  it('a clear move counts, the usual swing does not, and one source never fills the list', async () => {
    lists(google([row('big', 9040), row('small', 100), row('tiny', 6), row('new one', 60), ...Array.from({ length: 8 }, (_, i) => row(`more ${i}`, 200 - i))],
      [row('big', 9000), row('small', 60), row('tiny', 3), row('lost', 80), ...Array.from({ length: 8 }, (_, i) => row(`more ${i}`, 100))]),
    google([row(`https://${SHOP}/a`, 90)], [row(`https://${SHOP}/a`, 50)]));
    S.ga4.lists = async () => google([{ key: 'Direct', label: 'Direct', sessions: 400, keyEvents: 4 }], [{ key: 'Direct', label: 'Direct', sessions: 500, keyEvents: 9 }]);
    const r = await ask('changes', { dimension: 'changes' });
    const kinds = (dir) => r.rows.filter((x) => x.meta.direction === dir).map((x) => x.meta.kind);
    assert.deepEqual([kinds('up'), kinds('down')], [['page', 'query', 'query', 'query', 'query'], ['channel', 'query']], 'kind by kind');
    const gain = r.rows.filter((x) => x.meta.kind === 'query' && x.meta.direction === 'up').map((x) => (x.values['gsc.clicks'] || 0) - (x.previous['gsc.clicks'] || 0));
    assert.deepEqual(gain, [...gain].sort((a, b) => b - a), 'the biggest first');
    const up = r.rows.filter((x) => x.meta.direction === 'up');
    const down = r.rows.filter((x) => x.meta.direction === 'down');
    assert.equal(up.length, 5);
    assert.ok(up.some((x) => x.meta.kind === 'page'), 'the page is in although eight searches moved more');
    assert.deepEqual(down.map((x) => [x.label, x.meta.kind, x.meta.flag]), [['Direct', 'channel', undefined], ['lost', 'query', 'gone']]);
    const labels = r.rows.map((x) => x.label);
    assert.ok(!labels.includes('big') && !labels.includes('tiny'), '40 clicks on 9,000, and 3 clicks, are no news');
    const lost = down[1];
    assert.deepEqual([lost.values['gsc.clicks'], lost.previous['gsc.clicks']], [null, 80], 'Google hides rare searches: unknown, not 0');
  });

  it('questions: more engines name the client now; one engine alone is no news', async () => {
    const t = await addMonitor();
    await addScan(t, '2026-11-20', { chatgpt: 2, perplexity: 2, gemini: 2 });
    await addScan(t, '2026-12-20', { chatgpt: 4, perplexity: 4, gemini: 2 });
    await addScan(t, '2026-12-21', { chatgpt: 4, perplexity: 4, gemini: 2 });
    const r = await ask('changes', { dimension: 'changes', metrics: ['ai.mentions'] });
    assert.deepEqual(r.rows.map((x) => [x.label, x.values['ai.mentions'], x.previous['ai.mentions'], x.meta.of]), [['Question 03', 2, 0, 3], ['Question 04', 2, 0, 3]]);
    assert.equal(r.status, 'ok');
  });

  it('no source counted in the time before: that is not "nothing changed"', async () => {
    lists(google([row('a', 100)], null), google([row(`https://${SHOP}/a`, 90)], null));
    const r = await ask('changes', { dimension: 'changes' });
    assert.deepEqual([r.status, r.previousRange, r.notes, r.rows], ['empty', null, ['previous_incomplete'], []]);
    cache.clear();
    S.ga4.lists = async () => google([{ key: 'Direct', label: 'Direct', sessions: 400 }], [{ key: 'Direct', label: 'Direct', sessions: 400 }]);
    const quiet = await ask('changes', { dimension: 'changes' });
    assert.deepEqual([quiet.status, quiet.notes], ['empty', []], 'one source compared, and nothing moved');
  });

  it('added questions are no loss of answers', async () => {
    const t = await addMonitor();
    await addScan(t, '2026-11-20', { chatgpt: 6, perplexity: 6 });
    await addScan(t, '2026-12-20', { chatgpt: 6, perplexity: 6, gemini: 0 });
    assert.deepEqual((await ask('changes', { dimension: 'changes', metrics: ['ai.mentions'] })).rows, []);
  });

  it('no time before, a source that fails, and no source at all', async () => {
    assert.deepEqual((await ask('changes', { dimension: 'changes' }, { previousRange: null, compare: 'none' })).notes, ['no_comparison']);
    lists(google([row('a', 100)], [row('a', 20)]));
    S.ga4.lists = async () => { throw new Error('down'); };
    const some = await ask('changes', { dimension: 'changes' });
    assert.deepEqual([some.status, some.notes, some.rows.length], ['ok', ['source_missing'], 1]);
    cache.clear();
    S.gsc.lists = async () => { throw new Error('down'); };
    assert.equal((await ask('changes', { dimension: 'changes', metrics: ['gsc.clicks'] })).status, 'error');
    assert.equal((await ask('changes', { dimension: 'changes', metrics: ['ai.mentions'] })).status, 'empty');
  });
});
