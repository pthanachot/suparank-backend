'use strict';

/**
 * AI Tracker numbers of the Client Dashboard. Reads stored scans only: no scan
 * is started and no credit is used (aiReader.js holds the reading rules).
 *
 * Every value is a state: what the AI answers said at the end of the range.
 * The comparison is the state at the end of the comparison range.
 *
 * A change is counted over what both sides have (aiReader.fairPair). When that
 * is all of it, a number and a row carry `previous`. When engines or questions
 * were added, the value covers more than the change: then `previous` is left
 * out and `change` is sent, in a row as { [metric]: n }.
 *
 * Notes: `tracker_new_baseline` (nothing compares with the time before, so no
 * change is shown), `tracker_shared_engines` and `tracker_shared_questions`
 * (the change counts only what both sides have), `tracker_old_scan` (the scan
 * before is from long before the comparison), `tracker_no_new_scan` (no scan
 * since the comparison), `tracker_gap` (scans too old to count again are a gap
 * in the line), `filter_not_used`.
 */

const { makeTotal, roundValue } = require('../catalog');
const { bucketSize, daysIn } = require('../range');
const { changeTest } = require('../changeTest');
const { baseResult, sameForAll, answerEach, dayAfter, dayStart, dayOf, rowKey, byMetric, pick, chartPoints } = require('../localResult');
const reader = require('../aiReader');
const { platformName, PLATFORM_IDS } = require('../../../config/aiTrackerEngines');
const { isSameBrand, extractBrand } = require('../../aiTrackerScanEngine');
const { isMeasured, promptVisibility } = require('../../aiTrackerVisibility');
const { brandDisplayName } = require('../../aiTrackerView');
const { citedSite } = require('../../siteIcons');
const { brandKey } = require('../../siteIcons/domains');

const FRESH_MS = 5 * 60 * 1000; // a new scan counts at once
const TEXT_MAX = 1200;
const EXCERPT_MAX = 280;
const TREND_METRICS = ['ai.visibility', 'ai.mentionRate', 'ai.shareOfVoice', 'ai.linkRate', 'ai.averageRank', 'ai.sentiment', 'ai.answers', 'ai.mentions', 'ai.links', 'ai.prompts'];
// The counts behind the two rates that the change test may judge.
const RATE_COUNT = { 'ai.mentionRate': 'ai.mentions', 'ai.linkRate': 'ai.links' };

const reports = () => require('../../reportService');

/* ── The state now and before ─────────────────────────────────────────────── */

/** Loads the two states, and what compares of them, once per plan and engine. */
function stateLoader(tracker, plan) {
  const memo = new Map();
  const once = (key, make) => {
    if (!memo.has(key)) memo.set(key, make());
    return memo.get(key);
  };
  const at = (day, engine) => once(`${day}|${engine || ''}`, () => reader.loadState(tracker, dayAfter(day), { engine }));
  const now = (engine) => at(plan.range.end, engine);
  const before = (engine) => (plan.previousRange ? at(plan.previousRange.end, engine) : Promise.resolve(null));
  return {
    now,
    before,
    pair: (engine) => once(`pair|${engine || ''}`, async () => pairOf(await now(engine), await before(engine), tracker, plan.previousRange?.start)),
  };
}

/** aiReader.fairPair with its notes; nothing to compare when no scan ran since. */
function pairOf(now, then, tracker, since) {
  if (now && then && +new Date(now.at) === +new Date(then.at)) return { now: null, then: null, notes: ['tracker_no_new_scan'] };
  const pair = reader.fairPair(now, then, tracker, { since });
  const notes = Object.entries({
    tracker_old_scan: pair.old, tracker_new_baseline: pair.newBaseline, tracker_shared_engines: pair.engines, tracker_shared_questions: pair.questions,
  }).flatMap(([note, on]) => (on ? [note] : []));
  return { ...pair, notes, partial: pair.engines || pair.questions };
}

/** Totals of the asked metrics, with the change over what compares. */
function totalsOf(metrics, now, pair, tracker) {
  const value = reader.metricsOf(now, tracker) || {};
  const totals = {};
  const a = pair.partial ? reader.metricsOf(pair.now, tracker) : value;
  const b = pair.then ? reader.metricsOf(pair.then, tracker) : null;
  for (const m of metrics) {
    const extra = {};
    if (RATE_COUNT[m] && value['ai.answers']) {
      extra.base = value['ai.answers'];
      extra.count = value[RATE_COUNT[m]]; // the rate is a whole number: with more than 100 answers the count cannot be read from it
      const test = a && b ? changeTest(b[RATE_COUNT[m]], b['ai.answers'], a[RATE_COUNT[m]], a['ai.answers']) : null;
      if (test) extra.verdict = test.verdict;
    }
    if (pair.partial && a && b) {
      const shared = makeTotal(m, a[m] ?? null, b[m] ?? null);
      totals[m] = { ...makeTotal(m, value[m] ?? null, null, extra), change: shared.change };
    } else {
      totals[m] = makeTotal(m, value[m] ?? null, b ? b[m] ?? null : null, extra);
    }
  }
  return totals;
}

/** { change } of a row from its values over what both sides have; {} when nothing is known on both. */
function changeOf(metrics, now, before) {
  const change = {};
  for (const m of metrics) {
    const [a, b] = [now?.[m], before?.[m]];
    if (typeof a === 'number' && typeof b === 'number') change[m] = roundValue(m, a - b);
  }
  return Object.keys(change).length > 0 ? { change } : {};
}

/* ── Over time ────────────────────────────────────────────────────────────── */

/**
 * Scans often run once a week: a daily chart would be mostly holes. The points
 * grow to weeks or months when that is how often the monitor scans.
 */
function pointSize(range, scans) {
  const size = bucketSize(range);
  const days = daysIn(range.start, range.end);
  if (scans.length < 3) return size === 'day' && days >= 60 ? 'week' : size;
  const times = scans.map((s) => +new Date(s.completedAt));
  const gaps = times.slice(1).map((t, i) => (t - times[i]) / 864e5).sort((x, y) => x - y);
  const usual = gaps[Math.floor(gaps.length / 2)];
  if (usual > 20 && days >= 84) return 'month';
  if (usual > 3 && days >= 21 && size === 'day') return 'week';
  return size;
}

/** The newest scan of each point, or null. */
const lastIn = (spans, scans) => spans.map((b) => {
  if (!b) return null;
  const inside = scans.filter((s) => { const d = dayOf(s.completedAt); return d >= b.start && d <= b.end; });
  return inside[inside.length - 1] || null;
});

async function seriesOf(q, plan, tracker, now, then) {
  const engine = q.filters?.engine || null;
  const inside = (r) => (r ? reader.listScans(tracker, dayStart(r.start), dayAfter(r.end)) : Promise.resolve([]));
  const [scans, older] = await Promise.all([inside(plan.range), inside(plan.previousRange)]);
  const { size, buckets, previous } = chartPoints(plan, pointSize(plan.range, scans));
  const picked = lastIn(buckets, scans);
  const pickedBefore = previous ? lastIn(previous, older) : [];
  const read = async (list) => {
    const { points, cut } = await reader.pointsOf(tracker, list.filter(Boolean), q.metrics, { engine });
    return { cut, by: new Map(points.map((p) => [String(p.scan._id), p])) };
  };
  const [cur, prev] = await Promise.all([read(picked), read(pickedBefore)]);
  const line = (list, by, m, state) => {
    const out = list.map((s) => (s ? by.get(String(s._id))?.metrics?.[m] ?? null : null));
    // The newest point is the state the headline shows (one question asked
    // again after the last full scan is part of both).
    const end = list.reduce((k, s, i) => (s ? i : k), -1);
    if (end >= 0 && state) out[end] = state[m] ?? null;
    return out;
  };
  const nowM = reader.metricsOf(now, tracker);
  const thenM = reader.metricsOf(then, tracker);
  const breaks = [];
  let last = null;
  picked.forEach((s, i) => {
    if (!s) return;
    if (cur.by.get(String(s._id))?.break || reader.otherQuestions(s, last)) breaks.push(buckets[i].date);
    last = s;
  });
  return {
    cut: cur.cut || prev.cut,
    series: {
      dates: buckets.map((b) => b.date),
      bucket: size,
      values: Object.fromEntries(q.metrics.map((m) => [m, line(picked, cur.by, m, nowM)])),
      ...(previous ? { previous: Object.fromEntries(q.metrics.map((m) => [m, line(pickedBefore, prev.by, m, thenM)])) } : {}),
      ...(breaks.length > 0 ? { breaks } : {}),
    },
  };
}

/* ── Rows ─────────────────────────────────────────────────────────────────── */

const engineValues = (e) => ({
  'ai.visibility': e.visibility,
  'ai.mentionRate': reader.share(e.named, e.answers),
  'ai.linkRate': reader.share(e.linked, e.answers),
  'ai.averageRank': e.rank,
  'ai.answers': e.answers,
  'ai.mentions': e.named,
  'ai.links': e.linked,
});

function engineRows(q, now, pair, tracker) {
  const metrics = q.metrics.length > 0 ? q.metrics : ['ai.mentionRate', 'ai.linkRate', 'ai.answers'];
  const byId = (state) => new Map(state ? reader.engineRows(state.results, tracker.domain).map((e) => [e.id, e]) : []);
  const [shared, before] = [byId(pair.now), byId(pair.then)];
  const rows = reader.engineRows(now.results, tracker.domain).map((e) => {
    const was = before.get(e.id) || null;
    // One engine is whole on both sides unless its questions changed.
    const is = pair.questions ? shared.get(e.id) : e;
    const test = was && is ? changeTest(was.named, was.answers, is.named, is.answers) : null;
    const links = was && is ? changeTest(was.linked, was.answers, is.linked, is.answers) : null;
    return {
      key: e.id,
      label: platformName(e.id),
      values: pick(engineValues(e), metrics),
      ...(!was || !is ? {} : pair.questions ? changeOf(metrics, engineValues(is), engineValues(was)) : { previous: pick(engineValues(was), metrics) }),
      meta: { engine: e.id, answers: e.answers, named: e.named, linked: e.linked, ...(test ? { verdict: test.verdict } : {}), ...(links ? { linkVerdict: links.verdict } : {}) },
    };
  });
  // An engine that was asked and showed no AI answer at all keeps its row.
  const seen = new Set(rows.map((r) => r.key));
  const silent = new Map();
  for (const r of now.results) {
    for (const p of r.platforms || []) if (p && !p.error && p.noAnswer && !seen.has(p.platformId)) silent.set(p.platformId, (silent.get(p.platformId) || 0) + 1);
  }
  const order = (r) => PLATFORM_IDS.indexOf(r.key);
  rows.sort(byMetric(metrics[0], (a, b) => order(a) - order(b)));
  for (const [id, n] of silent) rows.push({ key: id, label: platformName(id), values: pick({}, metrics), meta: { engine: id, noAnswer: n } });
  return rows;
}

/** Brands of a state: answers naming each, its share of all mentions, its average place. */
function brandsOf(state, tracker) {
  const answers = reader.measuredOf(state.results);
  const total = state.competitorResults.reduce((s, c) => s + (c.mentions || 0), 0);
  const rivals = state.competitorResults.filter((c) => !c.isOwn);
  const nameOf = new Map(); // a spelling in an answer -> the rival's row name
  const rowOf = (name) => {
    if (!nameOf.has(name)) nameOf.set(name, (rivals.find((c) => c.name === name) || rivals.find((c) => isSameBrand(c.name, name)))?.name || null);
    return nameOf.get(name);
  };
  const seen = new Map(rivals.map((c) => [c.name, { named: 0, places: [] }]));
  for (const p of answers) {
    const inAnswer = new Set();
    (p.brandRanking || []).forEach((b, i) => {
      const name = b && !b.isTargetBrand && typeof b.brandName === 'string' ? rowOf(b.brandName) : null;
      if (!name || inAnswer.has(name)) return;
      inAnswer.add(name);
      const s = seen.get(name);
      s.named += 1;
      if (!p.analysisDegraded) s.places.push(i + 1);
    });
  }
  const row = (name, mentions, named, rank, own) => ({
    name, own, named, mentions, answers: answers.length,
    values: {
      'ai.mentions': named,
      'ai.mentionRate': reader.share(named, answers.length),
      'ai.shareOfVoice': reader.share(mentions, total),
      'ai.averageRank': rank,
    },
  });
  const mean = (list) => (list.length > 0 ? Math.round((list.reduce((s, v) => s + v, 0) / list.length) * 10) / 10 : null);
  const all = reader.metricsOf(state, tracker);
  const own = state.competitorResults.find((c) => c.isOwn);
  return [
    row(null, own?.mentions || 0, all ? all['ai.mentions'] : 0, all ? all['ai.averageRank'] : null, true),
    ...rivals.map((c) => row(c.name, c.mentions || 0, seen.get(c.name).named, mean(seen.get(c.name).places), false)),
  ];
}

/** (name) => the website that the answers link to and that carries the brand's name, or null. */
function siteFinder(state, tracker) {
  const cited = (domainCounts(state, tracker)?.rows || []).filter((r) => !r.isOwn).map((r) => r.domain);
  return (name) => citedSite(brandKey(name), cited, null);
}

function brandRows(q, now, pair, tracker) {
  const metrics = q.metrics.length > 0 ? q.metrics : ['ai.mentionRate', 'ai.shareOfVoice'];
  const ownName = brandDisplayName(now.results, tracker.domain) || tracker.name || extractBrand(tracker.domain || '');
  const before = pair.then ? brandsOf(pair.then, tracker) : null;
  const shared = before && pair.partial ? brandsOf(pair.now, tracker) : null;
  // A brand that no answer named then: 0 answers, not "unknown".
  const none = { 'ai.mentions': 0, 'ai.mentionRate': 0, 'ai.shareOfVoice': 0 };
  const find = (list, b) => list.find((x) => (b.own ? x.own : !x.own && isSameBrand(x.name, b.name)));
  const valuesIn = (list, b) => find(list, b)?.values || none;
  // The same test as in the big number, so a row never calls a change good that the number calls chance.
  const verdictOf = (b) => {
    if (!before) return null;
    const is = shared ? find(shared, b) || { named: 0, answers: shared[0].answers } : b;
    return changeTest(find(before, b)?.named || 0, before[0].answers, is.named, is.answers)?.verdict || null;
  };
  const compared = (b) => {
    if (!before) return {};
    return shared ? changeOf(metrics, valuesIn(shared, b), valuesIn(before, b)) : { previous: pick(valuesIn(before, b), metrics) };
  };
  const current = brandsOf(now, tracker);
  // `site` is for the icon of the row only (siteIcons.withRowIcons takes it out).
  const siteOf = siteFinder(now, tracker);
  const mentions = new Map(current.map((b) => [b.own ? 'own' : rowKey(b.name.toLowerCase()), b.mentions]));
  const all = current
    .filter((b) => b.own || b.named > 0)
    .map((b) => {
      const verdict = verdictOf(b);
      const site = b.own ? tracker.domain : siteOf(b.name);
      return {
        key: b.own ? 'own' : rowKey(b.name.toLowerCase()),
        label: b.own ? ownName : b.name,
        values: pick(b.values, metrics),
        ...compared(b),
        ...(b.own || verdict || site ? { meta: { ...(b.own ? { own: true } : {}), ...(verdict ? { verdict } : {}), ...(site ? { site } : {}) } } : {}),
      };
    })
    .sort(byMetric(metrics[0], (a, b) => (b.meta?.own ? 1 : 0) - (a.meta?.own ? 1 : 0) || a.label.localeCompare(b.label)));
  const rows = all.slice(0, q.limit);
  // The client is always in its own table.
  if (!rows.some((r) => r.meta?.own)) rows.splice(-1, 1, all.find((r) => r.meta?.own));
  const cut = all.filter((r) => !rows.includes(r));
  // Shares add up; answers do not (one answer names several brands).
  const total = [...mentions.values()].reduce((s, n) => s + n, 0);
  const rest = cut.length > 0 && metrics.includes('ai.shareOfVoice')
    ? { values: { 'ai.shareOfVoice': reader.share(cut.reduce((s, r) => s + mentions.get(r.key), 0), total) } }
    : null;
  return { rows, ...(rest ? { rest } : {}), ...(cut.length > 0 ? { truncated: true } : {}) };
}

const answerState = (p, domain) => (!isMeasured(p) ? 'none' : reader.linksToSite(p, domain) ? 'linked' : p.mentioned ? 'named' : 'absent');

/** { engineId: state } of one question. */
const statesOf = (result, domain) => Object.fromEntries((result?.platforms || []).filter((p) => p && p.platformId).map((p) => [p.platformId, answerState(p, domain)]));

function promptValues(result, domain) {
  const answers = (result.platforms || []).filter(isMeasured);
  const ranks = answers.map((p) => reader.realRankOf(p).rank).filter((n) => n !== null);
  return {
    'ai.visibility': promptVisibility(result.platforms || []),
    'ai.averageRank': ranks.length > 0 ? Math.round((ranks.reduce((s, v) => s + v, 0) / ranks.length) * 10) / 10 : null,
    'ai.mentions': answers.length > 0 ? answers.filter((p) => p.mentioned).length : null,
    'ai.links': answers.length > 0 ? answers.filter((p) => reader.linksToSite(p, domain)).length : null,
  };
}

/** One question now and before, over the engines that answered both times. */
function comparedPrompt(whole, now, before, metrics, domain) {
  if (!now || !before) return {};
  const [a, b] = [now, before].map((r) => new Set((r.platforms || []).filter(isMeasured).map((p) => p.platformId)));
  const both = [...a].filter((id) => b.has(id));
  if (both.length === 0) return {};
  if (both.length === b.size && both.length === (whole.platforms || []).filter(isMeasured).length) return { previous: pick(promptValues(before, domain), metrics) };
  const only = (r) => promptValues({ ...r, platforms: r.platforms.filter((p) => p && both.includes(p.platformId)) }, domain);
  return changeOf(metrics, only(now), only(before));
}

function promptRows(q, now, pair, tracker) {
  const metrics = q.metrics.length > 0 ? q.metrics : ['ai.visibility'];
  const { domain } = tracker;
  const byId = (state) => new Map((state?.results || []).map((r) => [String(r.promptId), r]));
  const [shared, before] = [byId(pair.now), byId(pair.then)];
  const place = (id) => (PLATFORM_IDS.includes(id) ? PLATFORM_IDS.indexOf(id) : PLATFORM_IDS.length);
  const all = now.results.map((r) => {
    const old = before.get(String(r.promptId)) || null;
    const oldStates = old ? statesOf(old, domain) : {};
    return {
      key: rowKey(r.promptId),
      label: r.prompt || '',
      values: pick(promptValues(r, domain), metrics),
      ...comparedPrompt(r, shared.get(String(r.promptId)), old, metrics, domain),
      meta: {
        engines: (r.platforms || []).filter((p) => p && p.platformId)
          .sort((a, b) => place(a.platformId) - place(b.platformId))
          .map((p) => ({
            id: p.platformId, state: answerState(p, domain), rank: reader.realRankOf(p).rank,
            ...(oldStates[p.platformId] ? { before: oldStates[p.platformId] } : {}),
          })),
      },
    };
  }).sort(byMetric(metrics[0], (a, b) => a.label.localeCompare(b.label)));
  return { rows: all.slice(0, q.limit), ...(all.length > q.limit ? { truncated: true } : {}) };
}

/** Sites the answers link to, counted once per answer (reportService._trackerSources). */
function domainCounts(state, tracker) {
  const entries = state.results.map((r) => ({ domain: tracker.domain, platforms: (r.platforms || []).filter(isMeasured) }));
  return reports()._trackerSources(entries, { cap: 1000, ownExtra: 0 });
}

function domainRows(q, now, pair, tracker) {
  const found = domainCounts(now, tracker);
  if (!found) return { rows: [] };
  const linksOf = (state) => new Map((domainCounts(state, tracker)?.rows || []).map((r) => [r.domain, { 'ai.links': r.answers }]));
  const before = pair.then ? linksOf(pair.then) : null;
  const shared = before && pair.partial ? linksOf(pair.now) : null;
  const none = { 'ai.links': 0 };
  const compared = (domain) => {
    if (!before) return {};
    const was = before.get(domain) || none;
    return shared ? changeOf(['ai.links'], shared.get(domain) || none, was) : { previous: { ...was } };
  };
  const all = found.rows.map((r) => ({
    key: r.domain,
    label: r.domain,
    values: { 'ai.links': r.answers },
    ...compared(r.domain),
    meta: { ...(r.isOwn ? { own: true } : {}), questions: r.prompts, engines: r.engines.map((id) => ({ id, state: 'linked', rank: null })), share: reader.share(r.answers, found.totalAnswers) },
  }));
  const rows = all.slice(0, q.limit);
  if (!rows.some((r) => r.meta.own)) {
    const own = all.find((r) => r.meta.own);
    if (own) rows.splice(-1, 1, own);
  }
  return { rows, ...(all.length > rows.length ? { truncated: true } : {}) };
}

/**
 * The newest answers that name the brand. One answer of each question before a
 * second one of any, and the engine shown least so far first, so ten tiles
 * never show one question ten times.
 */
function answerRows(q, now, tracker) {
  const r = reports();
  const brand = brandDisplayName(now.results, tracker.domain);
  const byPrompt = new Map();
  for (const res of now.results) {
    for (const p of res.platforms || []) {
      if (!isMeasured(p) || !p.mentioned || typeof p.aiResponse !== 'string' || !p.aiResponse.trim()) continue;
      const list = byPrompt.get(String(res.promptId)) || byPrompt.set(String(res.promptId), []).get(String(res.promptId));
      list.push({ prompt: res.prompt || '', promptId: res.promptId, p, at: new Date(p.answeredAt || now.at), linked: reader.linksToSite(p, tracker.domain), rank: reader.realRankOf(p).rank });
    }
  }
  const newest = (a, b) => b.at - a.at || b.linked - a.linked || (a.rank ?? 99) - (b.rank ?? 99) || a.prompt.localeCompare(b.prompt);
  const lists = [...byPrompt.values()].map((l) => l.sort(newest)).sort((a, b) => newest(a[0], b[0]));
  const shown = new Map(); // engine -> how often it is in the list
  const rows = [];
  while (rows.length < q.limit && lists.some((l) => l.length > 0)) {
    for (const list of lists) {
      if (list.length === 0 || rows.length >= q.limit) continue;
      const best = Math.min(...list.map((a) => shown.get(a.p.platformId) || 0));
      const a = list.splice(list.findIndex((x) => (shown.get(x.p.platformId) || 0) === best), 1)[0];
      shown.set(a.p.platformId, (shown.get(a.p.platformId) || 0) + 1);
      const text = r._cleanAnswerText(a.p.aiResponse);
      const spelled = (a.p.brandRanking || []).find((b) => b && b.isTargetBrand)?.brandName;
      // The name as this answer writes it, so the screen can mark it.
      const named = [brand, spelled].find((name) => name && text.toLowerCase().includes(name.toLowerCase()));
      const part = r._excerptAround(a.p.aiResponse, brand, 120) || (spelled && r._excerptAround(a.p.aiResponse, spelled, 120)) || text;
      rows.push({
        key: rowKey(`${a.promptId}:${a.p.platformId}`),
        label: a.prompt,
        sub: r._quotePunctuation(r._truncate(part, EXCERPT_MAX)),
        values: pick({}, q.metrics),
        meta: { engine: a.p.platformId, date: a.at.toISOString(), linked: a.linked, rank: a.rank, text: r._truncate(text, TEXT_MAX), ...(named ? { brand: named } : {}) },
      });
    }
  }
  return { rows };
}

/* ── The source ───────────────────────────────────────────────────────────── */

const USED_FILTERS = new Set(['engine']);

async function answerOne(q, plan, tracker, load) {
  const engine = q.filters?.engine || null;
  const [now, then, pair] = await Promise.all([load.now(engine), load.before(engine), load.pair(engine)]);
  const notes = Object.keys(q.filters || {}).some((f) => !USED_FILTERS.has(f)) ? ['filter_not_used'] : [];
  if (!now || !reader.metricsOf(now, tracker)) return baseResult(plan, { status: 'empty', notes });
  const metrics = q.metrics.filter((m) => TREND_METRICS.includes(m));
  const result = baseResult(plan, { totals: totalsOf(metrics, now, pair, tracker), dataThrough: dayOf(now.at), notes: [...notes, ...pair.notes] });
  if (!q.dimension) return result;
  if (q.dimension === 'date') {
    const { series, cut } = await seriesOf({ ...q, metrics }, plan, tracker, now, then);
    if (cut) result.notes.push('tracker_gap');
    return { ...result, series };
  }
  const query = { ...q, metrics, limit: q.limit || 10 };
  if (q.dimension === 'ai.engine') return { ...result, rows: engineRows(query, now, pair, tracker).slice(0, query.limit) };
  if (q.dimension === 'ai.brand') return { ...result, ...brandRows(query, now, pair, tracker) };
  if (q.dimension === 'ai.prompt') return { ...result, ...promptRows(query, now, pair, tracker) };
  if (q.dimension === 'ai.domain') return { ...result, ...domainRows(query, now, pair, tracker) };
  if (q.dimension === 'ai.answer') return { ...result, ...answerRows(query, now, tracker) };
  return baseResult(plan, { status: 'unavailable', notes });
}

/** A scan of today is whole, so it counts at once. The monitor and its stamp stay in `seen` for run(). */
async function countsToday(ctx, today, seen) {
  const tracker = await reader.findMonitor(ctx);
  if (!tracker) return false;
  if (seen) {
    seen.tracker = tracker;
    seen.stamp = reader.stampOf(tracker);
    seen.stamp.catch(() => {}); // told to run(), which waits for it
  }
  return reader.scannedSince(tracker, dayStart(today));
}

async function run(ctx, plan) {
  const seen = plan.seen || {};
  const tracker = seen.tracker || await reader.findMonitor(ctx);
  if (!tracker) return sameForAll(plan, 'not_linked');
  const stamp = await (seen.stamp || reader.stampOf(tracker));
  return reader.inScope(tracker, () => {
    const load = stateLoader(tracker, plan);
    return answerEach(plan, (q) => answerOne(q, plan, tracker, load), { source: 'ai', ctx, stamp, fresh: FRESH_MS });
  });
}

/** { status, name }: is there a monitor for this dashboard. */
async function state(ctx) {
  const tracker = await reader.findMonitor(ctx);
  return tracker ? { status: 'ok', name: tracker.name || tracker.domain } : { status: 'not_linked', name: null };
}

module.exports = { run, state, countsToday, _internals: { totalsOf, pointSize, brandsOf, answerRows } };
