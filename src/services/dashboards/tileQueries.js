/**
 * Tile -> queries -> Result. Pure: no database, no network. The one place
 * that decides which numbers a tile asks for, so the browser never sends free
 * metrics (the client link only names a page of the published document).
 *
 *  queriesForTile(tile)         [{ part, metrics, dimension, limit }]
 *  planTiles({ tiles, ... })    groups of queries, one group per date range
 *  resultsForTiles(plan, got)   { [tileId]: Result }
 *
 * A tile that needs more than one query gets ONE Result:
 *  - kpi, goal   `totals` of the period and `series` for the small line;
 *  - summary     `totals` of every source together, and
 *                `parts: { gsc, gscAi, ga4, ai, aiv, content, changes }`, each
 *                a Result of its own (its status says if that source works);
 *  - marks       `rows` of published articles. The notes of the team are in
 *                the document.
 * heading, text, image and divider have no Result.
 */

const catalog = require('../../config/dashboardCatalog.json');
const { DATA_TYPES, isTimeTile, isMetric, isDimension } = require('./doc');

const MAX_METRICS = catalog.limits.metricsPerQuery;
const MAX_ROWS = catalog.limits.rows;
const MAX_QUERIES = catalog.limits.queries;

// Rows of a tile that does not say how many: the same numbers as `limit` in the
// frontend's components/dashboards/tiles/registry.ts, which the editor shows.
const DEFAULT_ROWS = { bars: 8, stacked: 8, donut: 25, table: 25, matrix: 24, answers: 6, changes: 10, marks: 20 };

// What the summary reads when the tile does not name its own numbers. No money
// here: revenue shows only where somebody chose it.
const SUMMARY_PARTS = [
  { part: 'gsc', metrics: ['gsc.clicks', 'gsc.impressions', 'gsc.position'] },
  { part: 'gscAi', metrics: ['gsc.aiClicks', 'gsc.aiImpressions'] },
  { part: 'ga4', metrics: ['ga4.sessions', 'ga4.organicSessions', 'ga4.keyEvents', 'ga4.aiSessions'] },
  { part: 'ai', metrics: ['ai.visibility', 'ai.mentionRate', 'ai.linkRate', 'ai.averageRank'] },
  { part: 'aiv', metrics: ['aiv.crawlerHits', 'aiv.referralVisits'] },
  { part: 'content', metrics: ['content.published'] },
];

// The numbers the sentences of the summary use (frontend: tiles/summary.ts).
const SUMMARY_METRICS = [
  'gsc.clicks', 'gsc.aiClicks', 'ai.mentionRate', 'ai.visibility', 'ga4.aiSessions', 'ga4.keyEvents', 'ga4.revenue',
  'ga4.sessions', 'aiv.crawlerHits', 'aiv.referralVisits', 'content.published',
];

const fits = (metric, dimension) => catalog.metrics[metric].dimensions.includes(dimension);
const metricsOf = (dimension) => Object.keys(catalog.metrics).filter((k) => fits(k, dimension)).slice(0, MAX_METRICS);

function partOf(metric) {
  if (metric === 'gsc.aiClicks' || metric === 'gsc.aiImpressions') return 'gscAi';
  return catalog.metrics[metric].source;
}

/** The queries of one tile. An empty list: nothing chosen yet, or a tile without data. */
function queriesForTile(tile) {
  if (!DATA_TYPES.has(tile.type)) return [];
  const chosen = (tile.metrics || []).filter(isMetric);
  const limit = Math.min(MAX_ROWS, tile.limit || DEFAULT_ROWS[tile.type] || 10);
  const rowsOf = (dimension) => {
    const fitting = chosen.filter((k) => fits(k, dimension));
    const metrics = fitting.length || chosen.length ? fitting : metricsOf(dimension);
    return metrics.length ? [{ part: 'main', metrics, dimension, limit }] : [];
  };
  const line = (metrics) => {
    const timed = metrics.filter((k) => fits(k, 'date'));
    return timed.length ? [{ part: 'line', metrics: timed, dimension: 'date' }] : [];
  };

  switch (tile.type) {
    case 'kpi':
    case 'goal': {
      const metrics = tile.type === 'goal' ? chosen.slice(0, 1) : chosen;
      if (!metrics.length) return [];
      const spark = tile.look && tile.look.spark === false ? [] : line(metrics);
      return [{ part: 'main', metrics, dimension: null }, ...spark];
    }
    case 'trend': {
      const metrics = chosen.filter((k) => fits(k, 'date'));
      return metrics.length ? [{ part: 'main', metrics, dimension: 'date' }] : [];
    }
    case 'stacked':
    case 'bars':
      if (isTimeTile(tile)) {
        const metrics = chosen.filter((k) => fits(k, 'date'));
        return metrics.length ? [{ part: 'main', metrics, dimension: 'date' }] : [];
      }
      return rowsOf(tile.dimension);
    case 'donut':
    case 'table':
      if (!isDimension(tile.dimension)) return [];
      if (tile.dimension === 'date') {
        const metrics = chosen.filter((k) => fits(k, 'date'));
        return metrics.length ? [{ part: 'main', metrics, dimension: 'date' }] : [];
      }
      return rowsOf(tile.dimension);
    case 'matrix':
      return rowsOf('ai.prompt');
    case 'answers':
      return rowsOf('ai.answer');
    case 'changes':
      return rowsOf('changes');
    case 'marks':
      return [{ part: 'main', metrics: ['content.published'], dimension: 'content.article', limit }];
    case 'summary': {
      const changes = { part: 'changes', metrics: metricsOf('changes'), dimension: 'changes', limit: 10 };
      if (!chosen.length) return [...SUMMARY_PARTS.map((p) => ({ ...p, dimension: null })), changes];
      const byPart = new Map();
      for (const k of chosen) {
        const part = partOf(k);
        if (!byPart.has(part)) byPart.set(part, []);
        byPart.get(part).push(k);
      }
      return [...byPart].map(([part, metrics]) => ({ part, metrics, dimension: null }));
    }
    default:
      return [];
  }
}

function mergeFilters(viewer, own) {
  const out = {};
  for (const key of ['engine', 'device', 'country']) {
    // What the owner set on the tile wins over what a viewer picked.
    const value = (own && own[key]) || (viewer && viewer[key]);
    if (value) out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * All queries of a page. Equal queries are asked once. A tile with its own
 * dates goes to its own group, and no group is larger than one call may be.
 *
 * `published` true adds the articles of the period for the marks on time
 * charts (only when the page has such a chart).
 */
function planTiles({ tiles, range, compare = 'previous', filters = null, published = false }) {
  const groups = [];
  const open = new Map(); // range key -> { group, byKey: Map(query key -> query id) }
  const places = {};      // tile id -> [{ part, group, id }]

  const ask = (tileRange, query) => {
    const rangeKey = JSON.stringify(tileRange);
    const key = JSON.stringify([query.metrics, query.dimension, query.limit || null, query.filters || null]);
    let state = open.get(rangeKey);
    const known = state && state.byKey.get(key);
    if (known) return known;
    if (!state || state.group.queries.length >= MAX_QUERIES) {
      const group = { range: tileRange, compare, queries: [] };
      groups.push(group);
      const byKey = state ? state.byKey : new Map();
      state = { group, index: groups.length - 1, byKey };
      open.set(rangeKey, state);
    }
    const id = `q${state.group.queries.length + 1}`;
    state.group.queries.push({ id, ...query });
    const place = { group: state.index, id };
    state.byKey.set(key, place);
    return place;
  };

  for (const tile of tiles) {
    if (!DATA_TYPES.has(tile.type)) continue;
    const tileRange = tile.range ? { preset: tile.range } : range;
    const merged = mergeFilters(filters, tile.filters);
    places[tile.id] = queriesForTile(tile).map(({ part, metrics, dimension, limit }) => ({
      part,
      ...ask(tileRange, { metrics, dimension: dimension || null, ...(limit ? { limit } : {}), ...(merged ? { filters: merged } : {}) }),
    }));
  }

  let publishedAt = null;
  if (published && tiles.some(isTimeTile)) {
    publishedAt = ask(range, { metrics: ['content.published'], dimension: 'content.article', limit: 50 });
  }
  return { groups, places, publishedAt };
}

/** A Result without numbers. */
function emptyResult(status, notes = [], base = null) {
  return {
    status,
    range: (base && base.range) || null,
    previousRange: (base && base.previousRange) || null,
    dataThrough: null,
    settlingFrom: null,
    currency: null,
    totals: {},
    notes,
    asOf: (base && base.asOf) || new Date().toISOString(),
    stale: false,
  };
}

const uniq = (list) => [...new Set(list)];

/** Lower is worse. A tile made of several sources is as good as its best one. */
const RANKING = ['ok', 'empty', 'busy', 'needs_reconnect', 'quota', 'unavailable', 'error', 'not_linked', 'locked', 'not_connected'];

function join(parts) {
  const entries = Object.entries(parts);
  const best = entries.map(([, r]) => r).sort((a, b) => RANKING.indexOf(a.status) - RANKING.indexOf(b.status))[0];
  const usable = entries.filter(([, r]) => r.status === 'ok').map(([, r]) => r);
  return {
    ...emptyResult(best.status, uniq(usable.flatMap((r) => r.notes || [])), best),
    // The oldest day that every working source has.
    dataThrough: usable.map((r) => r.dataThrough).filter(Boolean).sort()[0] || null,
    currency: (usable.find((r) => r.currency) || {}).currency || null,
    totals: Object.assign({}, ...usable.map((r) => r.totals || {})),
    asOf: usable.map((r) => r.asOf).filter(Boolean).sort()[0] || best.asOf,
    stale: usable.some((r) => r.stale),
    ...(best.retryAfter ? { retryAfter: best.retryAfter } : {}),
    parts,
  };
}

/**
 * `answers` holds one entry per group: { results } of runDashboardQuery, or
 * null when that call failed (its tiles say "error", the others are fine).
 */
function resultsForTiles(plan, answers) {
  const at = (place) => {
    const answer = answers[place.group];
    const found = answer && answer.results && answer.results[place.id];
    return found || emptyResult(answer ? 'empty' : 'error');
  };
  const results = {};
  for (const [tileId, places] of Object.entries(plan.places)) {
    if (places.length === 0) {
      results[tileId] = emptyResult('empty', ['tile_not_ready']);
      continue;
    }
    const got = Object.fromEntries(places.map((p) => [p.part, at(p)]));
    if (got.main) {
      const main = got.main;
      const line = got.line;
      results[tileId] = line && line.status === 'ok' && line.series
        ? { ...main, series: line.series, settlingFrom: main.settlingFrom || line.settlingFrom, notes: uniq([...(main.notes || []), ...(line.notes || [])]) }
        : main;
    } else {
      results[tileId] = join(got);
    }
  }
  return results;
}

/** Articles of the period for the marks on time charts: [{ date, text, link? }]. */
function publishedMarks(plan, answers) {
  if (!plan.publishedAt) return [];
  const answer = answers[plan.publishedAt.group];
  const result = answer && answer.results && answer.results[plan.publishedAt.id];
  if (!result || result.status !== 'ok') return [];
  return (result.rows || [])
    .filter((row) => row.meta && typeof row.meta.date === 'string')
    .map((row) => ({ date: row.meta.date.slice(0, 10), text: row.label, ...(row.meta.url ? { link: row.meta.url } : {}) }));
}

module.exports = { queriesForTile, planTiles, resultsForTiles, publishedMarks, emptyResult, SUMMARY_PARTS, SUMMARY_METRICS, MAX_QUERIES };
