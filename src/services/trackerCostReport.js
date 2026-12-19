/**
 * trackerCostReport: what one AI Tracker refresh really costs, from the ledger.
 *
 * Pricing launch (SPEC T5). The launch gate reads this: "run 50 real prompts
 * for 7 days on the new stack; publish the new limits only if a full refresh
 * costs $0.035 or less at p90". The cost guard (trackerCostGuard.js) reads it
 * too, over a 3-day window of scheduled refreshes.
 *
 * Units:
 *  - refresh unit = one (runId, promptId): every ledger row of that prompt in
 *    that scan (each engine's searches, retries and fallbacks, and the
 *    analyzer passes). runId is the AiTrackerScan id (recordTrackerCost).
 *  - engine unit = (runId, promptId, platform).
 *  - full refresh = a refresh unit where every engine the prompt was asked on
 *    produced at least one search row (metadata.platformCount engines: the
 *    monitor's engines that have a key and are switched on, narrowed by the
 *    prompt's own engine list).
 *  - carried unit (Tracker 2.0, T4): the run asked fewer engines than the
 *    prompt runs on (metadata.askedCount < platformCount: Claude/Perplexity
 *    carried between their weekly asks). Never 'full', so the gate keeps
 *    measuring one refresh on every engine; its per-run cost is reported on
 *    its own (refreshes.scheduledCarried).
 *  - scheduled = trigger 'cron'. Manual = everything else (manual, single,
 *    refresh_all). The gate counts scheduled full refreshes only.
 *
 * runScan gives every (prompt, engine) call its own ctx with the promptId,
 * the answer engine and the engines that prompt is really asked on
 * (metadata.platformCount). Rows with no promptId (a scan-level row from any
 * other caller) are split evenly across the scan's prompts
 * (metadata.promptCount); such units are marked `split` and the coverage
 * block counts them. An even split flattens the spread between prompts, so
 * the gate and the cost guard leave split units out (measuredUnits).
 *
 * Rows without a runId (written before this deploy, public tools, erased
 * tenants) are not refresh units and are left out.
 *
 * Pure parts (percentile, foldUnits, summarize, gateVerdict) are exported for
 * tests; loadRows is the one aggregation.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function envNum(name, def, { min = 0 } = {}) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : def;
}

/** Gate settings (SPEC T5 defaults; env overrides for a re-run without a deploy). */
function gateConfig() {
  return {
    thresholdUsd: envNum('TRACKER_COST_GATE_P90_USD', 0.035),
    minRefreshes: Math.round(envNum('TRACKER_COST_GATE_MIN_REFRESHES', 50, { min: 1 })),
    minDays: Math.round(envNum('TRACKER_COST_GATE_MIN_DAYS', 7, { min: 1 })),
  };
}

/** Nearest-rank percentile (p in 0..100) of a list of numbers. null when empty. */
function percentile(values, p) {
  const xs = (values || []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!xs.length) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * xs.length));
  return xs[Math.min(rank, xs.length) - 1];
}

/** { n, p50, p90, p99, mean, max, totalUsd } of a list of USD values. */
function stats(values) {
  const xs = (values || []).filter((v) => Number.isFinite(v));
  const total = xs.reduce((s, v) => s + v, 0);
  return {
    n: xs.length,
    p50: percentile(xs, 50),
    p90: percentile(xs, 90),
    p99: percentile(xs, 99),
    mean: xs.length ? total / xs.length : null,
    max: xs.length ? Math.max(...xs) : null,
    totalUsd: total,
  };
}

/** The answer engine of a grouped row: its platform, else the search engine, else 'analyzer'. */
function platformOf(row) {
  if (row.platform) return String(row.platform);
  if (row.step === 'search' && row.engine) return String(row.engine);
  return 'analyzer';
}

function isScheduled(trigger) {
  return trigger === 'cron';
}

/**
 * Load the grouped ledger rows for a window. One aggregation, served by the
 * { action, createdAt } index. Returns plain rows:
 *   { runId, promptId, platform, engine, step, costUsd, feeUsd, tokenCostUsd,
 *     estimatedUsd, rows, trackerId, trigger, promptCount, platformCount, at, models }
 */
async function loadRows({ since, until = new Date(), orgId = null, trackerId = null, triggers = null, action = 'tracker_scan', model = null } = {}) {
  const AiCostLedger = model || require('../models/AiCostLedger');
  const mongoose = require('mongoose');
  const match = {
    action,
    createdAt: { $gte: since, $lt: until },
    runId: { $type: 'string' },
  };
  if (orgId) match.organizationId = new mongoose.Types.ObjectId(String(orgId));
  if (trackerId) match['metadata.trackerId'] = String(trackerId);
  if (Array.isArray(triggers) && triggers.length) match['metadata.trigger'] = { $in: triggers };
  const out = await AiCostLedger.aggregate([
    { $match: match },
    {
      $group: {
        _id: {
          runId: '$runId',
          promptId: { $ifNull: ['$promptId', null] },
          platform: { $ifNull: ['$metadata.platform', null] },
          engine: { $ifNull: ['$metadata.engine', null] },
          step: { $ifNull: ['$metadata.step', null] },
        },
        costUsd: { $sum: '$costUsd' },
        feeUsd: { $sum: { $ifNull: ['$feeUsd', 0] } },
        tokenCostUsd: { $sum: { $ifNull: ['$tokenCostUsd', 0] } },
        // Assumed fees: the fee part of rows priced 'estimate' only (their
        // token cost is measured).
        estimatedUsd: { $sum: { $cond: [{ $eq: ['$pricing', 'estimate'] }, { $ifNull: ['$feeUsd', 0] }, 0] } },
        rows: { $sum: 1 },
        trackerId: { $first: '$metadata.trackerId' },
        trigger: { $first: '$metadata.trigger' },
        promptCount: { $max: '$metadata.promptCount' },
        platformCount: { $max: '$metadata.platformCount' },
        askedCount: { $max: '$metadata.askedCount' },
        at: { $min: '$createdAt' },
        models: { $addToSet: '$model' },
      },
    },
  ]);
  return (out || []).map((r) => ({ ...r._id, ...r, _id: undefined }));
}

function emptyUnit(runId, promptId, base, split) {
  return {
    runId,
    promptId,
    trackerId: base.trackerId || null,
    trigger: base.trigger || null,
    at: base.at || null,
    platformCount: base.platformCount || 0,
    askedCount: Number.isFinite(base.askedCount) ? base.askedCount : null,
    costUsd: 0,
    feeUsd: 0,
    tokenCostUsd: 0,
    estimatedUsd: 0,
    split,
    platforms: {},
    searchPlatforms: new Set(),
  };
}

function addTo(unit, row, share) {
  const c = (Number(row.costUsd) || 0) * share;
  unit.costUsd += c;
  unit.feeUsd += (Number(row.feeUsd) || 0) * share;
  unit.tokenCostUsd += (Number(row.tokenCostUsd) || 0) * share;
  unit.estimatedUsd += (Number(row.estimatedUsd) || 0) * share;
  const pid = platformOf(row);
  const p = unit.platforms[pid] || (unit.platforms[pid] = { costUsd: 0, feeUsd: 0, searchUsd: 0, analyzeUsd: 0, models: new Set() });
  p.costUsd += c;
  p.feeUsd += (Number(row.feeUsd) || 0) * share;
  if (row.step === 'search') p.searchUsd += c;
  else p.analyzeUsd += c;
  for (const m of row.models || []) p.models.add(m);
  if (row.step === 'search' && pid !== 'analyzer') unit.searchPlatforms.add(pid);
  if (row.at && (!unit.at || new Date(row.at) < new Date(unit.at))) unit.at = row.at;
  if (!unit.trigger && row.trigger) unit.trigger = row.trigger;
  if (!unit.trackerId && row.trackerId) unit.trackerId = row.trackerId;
  if ((row.platformCount || 0) > unit.platformCount) unit.platformCount = row.platformCount;
  if (Number.isFinite(row.askedCount) && (unit.askedCount == null || row.askedCount > unit.askedCount)) unit.askedCount = row.askedCount;
}

/**
 * Turn grouped rows into refresh units. Scan-level rows (no promptId) are
 * split evenly across the scan's prompts: the units that already have a
 * promptId when there are some, else `promptCount` synthetic units.
 */
function foldUnits(rows) {
  const byRun = new Map();
  for (const r of rows || []) {
    if (!r || !r.runId) continue;
    if (!byRun.has(r.runId)) byRun.set(r.runId, []);
    byRun.get(r.runId).push(r);
  }
  const units = [];
  for (const [runId, list] of byRun) {
    const withPrompt = list.filter((r) => r.promptId);
    const scanLevel = list.filter((r) => !r.promptId);
    const base = list[0];
    const runUnits = new Map();
    for (const r of withPrompt) {
      if (!runUnits.has(r.promptId)) runUnits.set(r.promptId, emptyUnit(runId, r.promptId, r, false));
      addTo(runUnits.get(r.promptId), r, 1);
    }
    if (scanLevel.length) {
      let targets = [...runUnits.values()];
      if (!targets.length) {
        const n = Math.max(1, Math.round(Math.max(...list.map((r) => Number(r.promptCount) || 0), 1)));
        targets = Array.from({ length: n }, (_, i) => emptyUnit(runId, null, base, true));
        targets.forEach((u, i) => { u.promptId = `${runId}#${i + 1}`; runUnits.set(u.promptId, u); });
      } else {
        targets.forEach((u) => { u.split = true; });
      }
      const share = 1 / targets.length;
      for (const r of scanLevel) for (const u of targets) addTo(u, r, share);
    }
    for (const u of runUnits.values()) units.push(u);
  }
  for (const u of units) {
    // Tracker 2.0 (T4): a run that carried some engines is not a full refresh.
    u.carried = Number.isFinite(u.askedCount) && u.askedCount < u.platformCount;
    u.full = !u.carried && u.platformCount > 0 && u.searchPlatforms.size >= u.platformCount;
    u.searchPlatformCount = u.searchPlatforms.size;
    delete u.searchPlatforms;
    for (const p of Object.values(u.platforms)) p.models = [...p.models];
  }
  return units;
}

/** Per-engine stats over a list of units: one value per (unit, engine). */
function perEngine(units) {
  const acc = {};
  for (const u of units) {
    for (const [pid, p] of Object.entries(u.platforms)) {
      const a = acc[pid] || (acc[pid] = { values: [], cost: 0, fee: 0, search: 0, models: new Set() });
      a.values.push(p.costUsd);
      a.cost += p.costUsd;
      a.fee += p.feeUsd;
      a.search += p.searchUsd;
      for (const m of p.models) a.models.add(m);
    }
  }
  const out = {};
  for (const [pid, a] of Object.entries(acc)) {
    const s = stats(a.values);
    out[pid] = {
      n: s.n, p50: s.p50, p90: s.p90, mean: s.mean, totalUsd: s.totalUsd,
      feeShare: a.cost > 0 ? a.fee / a.cost : 0,
      searchShare: a.cost > 0 ? a.search / a.cost : 0,
      models: [...a.models].sort(),
    };
  }
  return out;
}

function utcDay(at) {
  const d = at ? new Date(at) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null;
}

/**
 * The units a p90 may be taken over: measured per-prompt refreshes only.
 * A split unit is a scan total divided evenly across the scan's prompts: every
 * split unit of a scan holds the scan mean, so their p90 equals their p50, and
 * one 50-prompt scan alone would make 50 "refreshes". The gate and the cost
 * guard leave them out. (runScan gives every prompt its own ctx with a
 * promptId, so new scans write no split units; this covers rows from any
 * caller that still books scan-level rows.)
 */
function measuredUnits(units) {
  return (units || []).filter((u) => u && !u.split);
}

/**
 * The launch gate on scheduled full refreshes: PASS when p90 <= threshold with
 * at least `minRefreshes` measured units spread over at least `minDays`
 * distinct UTC days; FAIL when the sample is enough and p90 is over;
 * INSUFFICIENT otherwise. Split units never count (measuredUnits).
 */
function gateVerdict(units, { thresholdUsd, minRefreshes, minDays } = gateConfig()) {
  const measured = measuredUnits(units);
  const splitExcluded = (units || []).length - measured.length;
  const values = measured.map((u) => u.costUsd);
  const n = values.length;
  const days = new Set(measured.map((u) => utcDay(u.at)).filter(Boolean)).size;
  const p90 = percentile(values, 90);
  const reasons = [];
  if (n < minRefreshes) reasons.push(`${n} measured scheduled full refreshes, the gate needs ${minRefreshes}.`);
  if (days < minDays) reasons.push(`${days} days of measured scheduled refreshes, the gate needs ${minDays}.`);
  if (splitExcluded && reasons.length) reasons.push(`${splitExcluded} more were left out: their cost is a scan total split evenly across its prompts, not a measured refresh.`);
  let verdict;
  if (n === 0 || reasons.length) verdict = 'INSUFFICIENT';
  else verdict = p90 <= thresholdUsd ? 'PASS' : 'FAIL';
  return { verdict, p90Usd: p90, n, days, splitExcluded, thresholdUsd, minRefreshes, minDays, overThreshold: p90 != null && p90 > thresholdUsd, reasons };
}

/**
 * Everything the CLI and the admin view print, from folded units.
 * `opts`: { since, until, gate } (gate defaults to gateConfig()).
 */
function summarize(units, { since = null, until = null, gate = gateConfig() } = {}) {
  const scheduled = units.filter((u) => isScheduled(u.trigger));
  const manual = units.filter((u) => !isScheduled(u.trigger));
  const scheduledFull = scheduled.filter((u) => u.full);
  const total = units.reduce((s, u) => s + u.costUsd, 0);
  const estimated = units.reduce((s, u) => s + u.estimatedUsd, 0);
  const fees = units.reduce((s, u) => s + u.feeUsd, 0);
  const warnings = [];
  const splitUnits = units.filter((u) => u.split).length;
  if (splitUnits) warnings.push(`${splitUnits} of ${units.length} refreshes were split evenly from scan totals (no per-prompt ledger rows), so their spread is flattened. The gate and the cost guard leave them out.`);
  // Why the gate can stay INSUFFICIENT on a busy monitor: a refresh is full
  // only when every engine it was asked on booked a search row.
  const carriedScheduled = scheduled.filter((u) => u.carried);
  if (carriedScheduled.length) warnings.push(`${carriedScheduled.length} of ${scheduled.length} scheduled refreshes asked only some engines (per-engine cadence: the others were carried). The gate counts refreshes on every engine only; their per-run cost is under refreshes.scheduledCarried.`);
  const partialScheduled = scheduled.length - scheduledFull.length - carriedScheduled.length;
  if (partialScheduled) warnings.push(`${partialScheduled} of ${scheduled.length} scheduled refreshes are partial: an engine it was asked on booked no answer (the call failed). The gate counts full refreshes only.`);
  if (total > 0 && estimated / total > 0.05) warnings.push(`Assumed vendor fees are ${Math.round((estimated / total) * 100)}% of this cost.`);
  return {
    window: {
      since: since ? new Date(since).toISOString() : null,
      until: until ? new Date(until).toISOString() : null,
    },
    refreshes: {
      all: stats(units.map((u) => u.costUsd)),
      full: stats(units.filter((u) => u.full).map((u) => u.costUsd)),
      scheduled: stats(scheduled.map((u) => u.costUsd)),
      scheduledFull: stats(scheduledFull.map((u) => u.costUsd)),
      scheduledCarried: stats(carriedScheduled.map((u) => u.costUsd)),
      manual: stats(manual.map((u) => u.costUsd)),
      manualFull: stats(manual.filter((u) => u.full).map((u) => u.costUsd)),
    },
    perEngine: {
      all: perEngine(units),
      scheduled: perEngine(scheduled),
      manual: perEngine(manual),
    },
    gate: gateVerdict(scheduledFull, gate),
    coverage: {
      refreshes: units.length,
      scans: new Set(units.map((u) => u.runId)).size,
      splitUnits,
      totalUsd: total,
      feeUsd: fees,
      feeShare: total > 0 ? fees / total : 0,
      estimatedUsd: estimated,
      estimatedShare: total > 0 ? estimated / total : 0,
    },
    warnings,
  };
}

/**
 * Load, fold and summarize a window. `deps.loadRows` is injectable (tests, CLI).
 * Filters: days (1..90, default 7) or since/until; orgId; trackerId; trigger
 * ('all' | 'scheduled' | 'manual' | a raw trigger value).
 */
async function buildReport({ days = 7, since = null, until = null, orgId = null, trackerId = null, trigger = 'all', gate = null } = {}, deps = {}) {
  const end = until ? new Date(until) : new Date();
  const start = since ? new Date(since) : new Date(end.getTime() - Math.max(1, Math.min(90, Number(days) || 7)) * DAY_MS);
  let triggers = null;
  if (trigger === 'scheduled' || trigger === 'cron') triggers = ['cron'];
  else if (trigger === 'manual') triggers = ['manual', 'single', 'refresh_all'];
  else if (trigger && trigger !== 'all') triggers = [trigger];
  const rows = await (deps.loadRows || loadRows)({ since: start, until: end, orgId, trackerId, triggers });
  const units = foldUnits(rows);
  return summarize(units, { since: start, until: end, gate: { ...gateConfig(), ...(gate || {}) } });
}

module.exports = {
  DAY_MS,
  gateConfig,
  percentile,
  stats,
  platformOf,
  loadRows,
  foldUnits,
  measuredUnits,
  perEngine,
  gateVerdict,
  summarize,
  buildReport,
};
