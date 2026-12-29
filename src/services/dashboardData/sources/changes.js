'use strict';

/**
 * "What changed": the biggest gains and drops since the time before, over
 * Google searches, pages, channels and the questions of the AI Tracker. At
 * most 5 up and 5 down.
 *
 * 40 more clicks on a page with 60 is news, on a page with 9,000 it is not: a
 * move inside the usual swing (the square root of the counts) is left out, and
 * that swing also decides between clicks, visits and AI answers. The biggest
 * move of each kind is always in, so one busy source never fills the list.
 *
 * The rows come kind by kind, the biggest number first inside a kind: 97 visits
 * and 97 clicks are not the same, so they are never in one order.
 *
 * A source that did not count yet in the time before is left out. When that is
 * every source, the answer is empty with the note `previous_incomplete` (or
 * `tracker_new_baseline`), which is not the same as "nothing changed".
 *
 * A row: label, meta.kind ('query' | 'page' | 'channel' | 'prompt'),
 * meta.metric, one value and the one before. A search that Google listed on
 * one side only is null on the other (it hides rare searches), with meta.flag
 * 'new' or 'gone'.
 */

const { baseResult, answerEach, dayAfter, rowKey } = require('../localResult');
const { connections, stateStamp } = require('../connections');
const { hostOf, pageKey, pagePath } = require('../pageKey');
const reader = require('../aiReader');
const { isMeasured } = require('../../aiTrackerVisibility');

const FRESH_MS = 5 * 60 * 1000;
const SIDE = 5;
// Counts swing by about their square root: under twice that it can be chance.
const MIN_SCORE = 2;
const MIN_CHANGE = 5;
const KINDS = { channel: 'ga4.sessions', page: 'gsc.clicks', query: 'gsc.clicks', prompt: 'ai.mentions' };
const ORDER = Object.keys(KINDS);

/** What a kind says when it has no time before: { note }. Otherwise a kind is its rows. */
const noBefore = (note = 'previous_incomplete') => ({ note });

const score = (now, before) => (now + before > 0 ? (now - before) / Math.sqrt(now + before) : 0);

/** Rows of two lists by key that moved more than their usual swing. */
function moves(kind, metric, current, previous, { value, name, url = null, hidden = false }) {
  const map = new Map();
  for (const [side, list] of [['now', current], ['before', previous]]) {
    for (const r of list) {
      const { key, label } = name(r);
      if (!key) continue;
      const row = map.get(key) || { key, label, now: null, before: null, url: url ? url(r) : null };
      row[side] = (row[side] || 0) + (value(r) || 0);
      map.set(key, row);
    }
  }
  return [...map.values()].map((r) => {
    const s = score(r.now || 0, r.before || 0);
    return {
      kind, metric, score: s, key: `${kind}:${r.key}`, label: r.label, url: r.url,
      now: r.now ?? (hidden ? null : 0), before: r.before ?? (hidden ? null : 0),
      flag: r.before === null ? 'new' : r.now === null ? 'gone' : null,
    };
  }).filter((r) => Math.abs(r.score) >= MIN_SCORE && Math.abs((r.now || 0) - (r.before || 0)) >= MIN_CHANGE);
}

async function googleMoves(ctx, plan, kind) {
  const [got, conns] = await Promise.all([
    require('./gsc').lists(ctx, plan, kind === 'query' ? 'gsc.query' : 'gsc.page'), connections(ctx),
  ]);
  if (!got) return null;
  if (!got.previous) return noBefore();
  const home = hostOf(conns.site?.url);
  return moves(kind, 'gsc.clicks', got.current, got.previous, {
    value: (r) => r.clicks,
    // A page that a cut list does not hold is as unknown as a hidden search.
    hidden: kind === 'query' || !got.complete || !got.previousComplete,
    name: kind === 'query' ? (r) => ({ key: r.key, label: r.key }) : (r) => ({ key: pageKey(r.key, home), label: pagePath(r.key, home) }),
    url: kind === 'page' ? (r) => r.key : null,
  });
}

async function channelMoves(ctx, plan, metric) {
  const got = await require('./ga4').lists(ctx, plan, 'ga4.channel');
  if (!got) return null;
  if (!got.previous) return noBefore();
  return moves('channel', metric, got.current, got.previous, {
    value: (r) => (metric === 'ga4.keyEvents' ? r.keyEvents : r.sessions),
    name: (r) => ({ key: r.key, label: r.label }),
  });
}

/**
 * Questions where more (or fewer) AI engines name the client. Only answers that
 * exist both times count (aiReader.fairPair). One engine more is too little
 * when there are several.
 */
async function promptMoves(ctx, plan) {
  const tracker = await reader.findMonitor(ctx);
  if (!tracker) return null;
  return reader.inScope(tracker, async () => {
    const [now, then] = await Promise.all([
      reader.loadState(tracker, dayAfter(plan.range.end)), reader.loadState(tracker, dayAfter(plan.previousRange.end)),
    ]);
    if (!now) return null;
    if (!then) return noBefore();
    if (+new Date(now.at) === +new Date(then.at)) return [];
    const pair = reader.fairPair(now, then, tracker, { since: plan.previousRange.start });
    if (!pair.now || !pair.then) return noBefore(pair.old ? 'tracker_old_scan' : 'tracker_new_baseline');
    const count = (r) => {
      const answers = (r.platforms || []).filter(isMeasured);
      return { asked: answers.length, named: answers.filter((p) => p.mentioned).length };
    };
    const old = new Map(pair.then.results.map((r) => [String(r.promptId), count(r)]));
    return pair.now.results.flatMap((r) => {
      const b = old.get(String(r.promptId));
      const a = count(r);
      if (!b || a.asked === 0 || b.asked === 0) return [];
      const change = a.named - b.named;
      if (Math.abs(change) < Math.min(2, a.asked)) return [];
      return [{
        kind: 'prompt', metric: 'ai.mentions', key: `prompt:${rowKey(r.promptId)}`, label: r.prompt || '',
        now: a.named, before: b.named, url: null, flag: null,
        // Of 4 engines, all 4 changed: as big as a clear move of clicks.
        score: (change / Math.max(a.asked, b.asked)) * 2 * MIN_SCORE, of: a.asked,
      }];
    });
  });
}

const amount = (r) => Math.abs((r.now || 0) - (r.before || 0));

/** The biggest of each kind, then the clearest of all, up to SIDE; kind by kind, biggest first. */
function choose(list) {
  const clearest = [...list].sort((a, b) => Math.abs(b.score) - Math.abs(a.score) || a.label.localeCompare(b.label));
  const biggest = [...clearest].sort((a, b) => amount(b) - amount(a)); // keeps the clearer one first
  const first = ORDER.map((k) => biggest.find((r) => r.kind === k)).filter(Boolean);
  const chosen = new Set([...first, ...clearest.filter((r) => !first.includes(r))].slice(0, SIDE));
  return ORDER.flatMap((k) => biggest.filter((r) => r.kind === k && chosen.has(r)));
}

function kindsFor(metrics) {
  if (metrics.length === 0) return KINDS;
  const out = {};
  if (metrics.includes('gsc.clicks')) { out.query = 'gsc.clicks'; out.page = 'gsc.clicks'; }
  if (metrics.includes('ga4.keyEvents')) out.channel = 'ga4.keyEvents';
  if (metrics.includes('ga4.sessions')) out.channel = 'ga4.sessions';
  if (metrics.includes('ai.mentions')) out.prompt = 'ai.mentions';
  return out;
}

async function answerOne(q, ctx, plan) {
  const notes = Object.keys(q.filters || {}).length > 0 ? ['filter_not_used'] : [];
  if (!plan.previousRange) return baseResult(plan, { status: 'empty', rows: [], notes: [...notes, 'no_comparison'] });
  const kinds = kindsFor(q.metrics);
  const jobs = {
    query: () => googleMoves(ctx, plan, 'query'),
    page: () => googleMoves(ctx, plan, 'page'),
    channel: () => channelMoves(ctx, plan, kinds.channel),
    prompt: () => promptMoves(ctx, plan),
  };
  let failed = 0;
  const lists = await Promise.all(Object.keys(kinds).map(async (kind) => {
    try {
      return await jobs[kind]();
    } catch (err) {
      failed += 1;
      console.warn(`[dashboard] changes: ${kind} left out: ${err.code || err.message}`);
      return null;
    }
  }));
  if (failed === lists.length) throw new Error('no source answered');
  if (failed > 0) notes.push('source_missing');
  const all = lists.filter(Array.isArray).flat();
  // Nothing had a time before: that is not "nothing changed".
  const without = lists.flatMap((l) => (l?.note ? [l.note] : []));
  if (without.length > 0 && !lists.some(Array.isArray)) {
    return baseResult(plan, { status: 'empty', previousRange: null, rows: [], notes: [...new Set([...notes, ...without])] });
  }
  const rows = [...choose(all.filter((r) => r.score > 0)), ...choose(all.filter((r) => r.score < 0))];
  return baseResult(plan, {
    status: rows.length > 0 ? 'ok' : 'empty', notes,
    rows: rows.map((r) => ({
      key: r.key, label: r.label,
      values: { [r.metric]: r.now }, previous: { [r.metric]: r.before },
      meta: { kind: r.kind, metric: r.metric, direction: r.score > 0 ? 'up' : 'down', ...(r.url ? { url: r.url } : {}), ...(r.flag ? { flag: r.flag } : {}), ...(r.of ? { of: r.of } : {}) },
    })),
  });
}

async function run(ctx, plan) {
  // What is connected is part of the question: after a disconnect no process
  // shows the numbers that it kept.
  const connected = await stateStamp(ctx);
  return answerEach(plan, (q) => answerOne(q, ctx, plan), {
    source: 'changes', ctx, stamp: [ctx.siteId, ctx.monitorId, connected].join('|'), fresh: connected ? FRESH_MS : 0,
  });
}

async function state() {
  return { status: 'ok', name: null };
}

module.exports = { run, state, countsToday: (ctx, today) => require('./ai').countsToday(ctx, today), _internals: { choose, moves, score } };
