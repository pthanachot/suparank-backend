'use strict';

/**
 * Search Clusters, stage "enrich" (kc/SPEC-v3.md 3). Optional and fail-soft:
 * ONE DataForSEO Labs keyword_overview call gives { volume, difficulty,
 * intent, cpc } for every main keyword, fan-out search and keyword that has
 * no metrics yet (the Google keywords gather reused already carry theirs).
 * No credentials, an HTTP or task error, or a timeout leave the unknown
 * figures null; nothing here ever throws to the runner. Then per cluster:
 * keywords[] (main first, then volume desc, max 50), keywordVolume,
 * difficulty, intentMix, intent and demand.
 */

const keywordService = require('../keywordService');
const vendorCostLedger = require('../vendorCostLedger');

const KEYWORD_OVERVIEW_URL = 'https://api.dataforseo.com/v3/dataforseo_labs/google/keyword_overview/live';
const TIMEOUT_MS = 30000;
const MAX_KEYWORD_LENGTH = 80;
const MAX_KEYWORDS = 200;
const LEDGER_ACTION = 'ai_search_clusters';

const LOG = '[ai-search-clusters]';

/** The canonical form of a query ('' for a non-string). */
function keyOf(query) {
  return typeof query === 'string' ? keywordService.canonicalKeyword(query) : '';
}

/** Canonical, non-empty, at most 80 characters, deduped, at most 200. */
function canonicalList(keywords) {
  const out = [];
  const seen = new Set();
  for (const k of Array.isArray(keywords) ? keywords : []) {
    const key = keyOf(k);
    if (!key || key.length > MAX_KEYWORD_LENGTH || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= MAX_KEYWORDS) break;
  }
  return out;
}

const INTENTS = Object.freeze(['informational', 'commercial', 'transactional', 'navigational']);
const MAX_CLUSTER_KEYWORDS = 50;
const KEYWORD_SOURCES = new Set(['google', 'question', 'ai']);

const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const volumeOf = (v) => { const n = finite(v); return n != null && n >= 0 ? n : null; };
const intentOf = (v) => (typeof v === 'string' && INTENTS.includes(v.trim().toLowerCase()) ? v.trim().toLowerCase() : null);

/** A cluster keyword row, cleaned ({ keyword, volume, difficulty, intent, cpc, source }) or null. */
function keywordRow(k, fallbackSource = 'google') {
  if (!k || typeof k !== 'object' || typeof k.keyword !== 'string' || !k.keyword.trim()) return null;
  const difficulty = finite(k.difficulty);
  return {
    keyword: k.keyword.trim().slice(0, 120),
    volume: volumeOf(k.volume),
    difficulty: difficulty != null && difficulty > 0 ? Math.min(100, Math.round(difficulty)) : null,
    intent: intentOf(k.intent),
    cpc: finite(k.cpc) != null && k.cpc > 0 ? k.cpc : null,
    source: KEYWORD_SOURCES.has(k.source) ? k.source : fallbackSource,
  };
}

/**
 * The queries to measure, in cluster order: the main keyword when it has no
 * volume yet, the fan-out searches, and every cluster keyword without a
 * volume. Canonical, deduped, at most 80 characters each, at most 200. Pure.
 *
 * @param {object[]} clusters
 * @returns {string[]}
 */
function enrichKeywords(clusters) {
  const list = Array.isArray(clusters) ? clusters : [];
  const measured = new Set();
  for (const c of list) {
    for (const k of Array.isArray(c && c.keywords) ? c.keywords : []) {
      if (k && volumeOf(k.volume) != null) measured.add(keyOf(k.keyword));
    }
  }
  const all = [];
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    if (!measured.has(keyOf(c.keyword))) all.push(c.keyword);
    for (const f of Array.isArray(c.fanout) ? c.fanout : []) {
      const q = typeof f === 'string' ? f : f && f.query;
      if (!measured.has(keyOf(q))) all.push(q);
    }
    for (const k of Array.isArray(c.keywords) ? c.keywords : []) {
      if (k && volumeOf(k.volume) == null) all.push(k.keyword);
    }
  }
  return canonicalList(all);
}

// v2 name, kept for callers that only need the list.
const demandKeywords = enrichKeywords;

/**
 * Google metrics for `keywords` in the market of `countryName`. Never throws:
 * an empty Map when DataForSEO is not configured, on any error or after 30 s.
 * The call is booked with vendorCostLedger.recordDataForSeo (before the
 * status check: a failed task that carries a cost is billed).
 *
 * @param {{ keywords: string[], countryName: string, ctx?: object|null }} args
 * @returns {Promise<Map<string, { volume: number|null, difficulty: number|null, intent: string|null, cpc: number|null }>>}
 */
async function fetchMetrics({ keywords, countryName, ctx = null } = {}) {
  const metrics = new Map();
  const login = process.env.DATAFORSEO_LOGIN;
  const password = process.env.DATAFORSEO_PASSWORD;
  if (!login || !password) return metrics;

  const list = canonicalList(keywords);
  if (list.length === 0) return metrics;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, TIMEOUT_MS);
  try {
    const locale = keywordService.labsLocale(keywordService.resolveCountry(countryName));
    const res = await fetch(KEYWORD_OVERVIEW_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([{ keywords: list, ...locale }]),
      signal: controller.signal,
    });
    if (!res.ok) {
      try { await res.text(); } catch { /* drain only */ }
      console.warn(`${LOG} enrich: http ${res.status}`);
      return metrics;
    }
    const data = await res.json();
    try {
      vendorCostLedger.recordDataForSeo(ctx || null, { endpoint: 'labs/keyword_overview', data, action: LEDGER_ACTION });
    } catch { /* the ledger never blocks a run */ }
    if (!data || data.status_code !== 20000) {
      console.warn(`${LOG} enrich: status ${data && data.status_code}`);
      return metrics;
    }
    const task = Array.isArray(data.tasks) ? data.tasks[0] : null;
    if (!task || task.status_code !== 20000) {
      console.warn(`${LOG} enrich: task status ${task && task.status_code}`);
      return metrics;
    }
    const result = Array.isArray(task.result) ? task.result[0] : null;
    const items = result && Array.isArray(result.items) ? result.items : [];
    for (const item of items) {
      const kd = item && item.keyword_data ? item.keyword_data : item;
      if (!kd || typeof kd.keyword !== 'string' || !kd.keyword.trim()) continue;
      const row = keywordService.mapDataForSEOKeyword(kd);
      const key = keyOf(row.keyword);
      if (!key) continue;
      const kdv = finite(row.keywordDifficulty);
      metrics.set(key, {
        volume: volumeOf(row.searchVolume),
        difficulty: kdv != null && kdv > 0 ? Math.min(100, Math.round(kdv)) : null,
        intent: intentOf(row.searchIntent),
        cpc: finite(row.cpc) != null && row.cpc > 0 ? row.cpc : null,
      });
    }
    return metrics;
  } catch (err) {
    console.warn(`${LOG} enrich: ${timedOut ? 'timeout' : `request failed (${(err && err.name) || 'Error'})`}`);
    return metrics;
  } finally {
    clearTimeout(timer);
  }
}

/** Metrics from a Map or a plain object by canonical key; a bare number is a volume. null when unknown. */
function lookup(metricMap, query) {
  const key = keyOf(query);
  if (!key || !metricMap) return null;
  let v;
  if (metricMap instanceof Map) v = metricMap.get(key);
  else if (typeof metricMap === 'object' && Object.prototype.hasOwnProperty.call(metricMap, key)) v = metricMap[key];
  if (typeof v === 'number') return volumeOf(v) == null ? null : { volume: volumeOf(v), difficulty: null, intent: null, cpc: null };
  if (!v || typeof v !== 'object') return null;
  return { volume: volumeOf(v.volume), difficulty: finite(v.difficulty), intent: intentOf(v.intent), cpc: finite(v.cpc) };
}

/** Fill a row's missing figures from the metrics map (known figures are kept as they are). */
function fillRow(row, metricMap) {
  const m = lookup(metricMap, row.keyword);
  if (!m) return row;
  return {
    ...row,
    volume: row.volume != null ? row.volume : m.volume,
    difficulty: row.difficulty != null ? row.difficulty : m.difficulty,
    intent: row.intent || m.intent,
    cpc: row.cpc != null ? row.cpc : m.cpc,
  };
}

/** Share of the known volume per intent (0..1, rounded to 3 places), or null when no volume has an intent. */
function intentMixOf(rows) {
  const sums = { informational: 0, commercial: 0, transactional: 0, navigational: 0 };
  let total = 0;
  for (const r of rows) {
    if (r.volume == null || r.volume <= 0 || !r.intent) continue;
    sums[r.intent] += r.volume;
    total += r.volume;
  }
  if (total <= 0) return null;
  const mix = {};
  for (const i of INTENTS) mix[i] = Math.round((sums[i] / total) * 1000) / 1000;
  return mix;
}

/**
 * The clusters with metrics applied. Pure (new objects; inputs untouched).
 *  - keywords: deduped by canonical keyword, figures filled from the map,
 *    main keyword first (added as source 'ai' when the model invented it),
 *    then volume high to low (unknown last), max 50.
 *  - keywordVolume / difficulty: the main keyword's.
 *  - intentMix: share of known volume per intent (null when none).
 *  - intent: the largest share, else the model's call.
 *  - fanout[i].volume: from the cluster keywords, else the map.
 *  - demand: sum of the known keyword volumes (canonical, once each) plus
 *    fan-out volumes for queries not already among the keywords; null when
 *    nothing is known.
 *
 * @param {object[]} clusters
 * @param {Map<string, object|number>|Record<string, object|number>} metricMap
 * @returns {object[]}
 */
function applyEnrich(clusters, metricMap) {
  return (Array.isArray(clusters) ? clusters : []).map((c) => {
    if (!c || typeof c !== 'object') return c;
    const rows = [];
    const byKey = new Map();
    for (const k of Array.isArray(c.keywords) ? c.keywords : []) {
      const row = keywordRow(k);
      const key = row && keyOf(row.keyword);
      if (!key || byKey.has(key)) continue;
      const filled = fillRow(row, metricMap);
      byKey.set(key, filled);
      rows.push(filled);
    }
    const mainKey = keyOf(c.keyword);
    let main = mainKey ? byKey.get(mainKey) : null;
    if (!main && mainKey) {
      main = fillRow(keywordRow({ keyword: c.keyword, source: 'ai' }, 'ai'), metricMap);
      byKey.set(mainKey, main);
      rows.push(main);
    }
    const rest = rows.filter((r) => r !== main).sort((a, b) => {
      if (a.volume === b.volume) return 0;
      if (a.volume == null) return 1;
      if (b.volume == null) return -1;
      return b.volume - a.volume;
    });
    const keywords = (main ? [main, ...rest] : rest).slice(0, MAX_CLUSTER_KEYWORDS);

    const fanout = (Array.isArray(c.fanout) ? c.fanout : []).map((f) => {
      const query = typeof f === 'string' ? f : f && f.query;
      const inKeywords = byKey.get(keyOf(query));
      const known = f && typeof f === 'object' ? volumeOf(f.volume) : null;
      const m = lookup(metricMap, query);
      const volume = known != null ? known : (inKeywords && inKeywords.volume != null ? inKeywords.volume : (m ? m.volume : null));
      return { ...(f && typeof f === 'object' ? f : {}), query, volume };
    });

    const counted = new Set();
    let sum = 0;
    let known = 0;
    const add = (query, volume) => {
      const key = keyOf(query);
      if (!key || counted.has(key)) return;
      counted.add(key);
      if (volume == null) return;
      sum += volume;
      known++;
    };
    for (const r of byKey.values()) add(r.keyword, r.volume);
    fanout.forEach((f) => add(f.query, f.volume));

    const intentMix = intentMixOf([...byKey.values()]);
    let intent = intentOf(c.intent) || 'informational';
    if (intentMix) {
      intent = INTENTS.reduce((best, i) => (intentMix[i] > intentMix[best] ? i : best), INTENTS[0]);
    }
    return {
      ...c,
      keywords,
      keywordVolume: main ? main.volume : null,
      difficulty: main ? main.difficulty : null,
      intentMix,
      intent,
      fanout,
      demand: known > 0 ? sum : null,
    };
  });
}

/**
 * The enrich stage: one keyword_overview call for what has no metrics, then
 * applyEnrich. Never throws (a failed call applies with what is known).
 *
 * @param {{ clusters: object[], countryName: string, ctx?: object|null }} args
 * @returns {Promise<{ clusters: object[], measured: number }>}
 */
async function enrichClusters({ clusters, countryName, ctx = null } = {}) {
  let metrics = new Map();
  const keywords = enrichKeywords(clusters);
  if (keywords.length > 0) {
    try {
      metrics = await fetchMetrics({ keywords, countryName, ctx });
    } catch {
      metrics = new Map();
    }
  }
  return { clusters: applyEnrich(clusters, metrics), measured: metrics.size };
}

module.exports = {
  enrichClusters,
  enrichKeywords,
  fetchMetrics,
  applyEnrich,
  demandKeywords,
  intentMixOf,
  KEYWORD_OVERVIEW_URL,
  LEDGER_ACTION,
  MAX_CLUSTER_KEYWORDS,
};
