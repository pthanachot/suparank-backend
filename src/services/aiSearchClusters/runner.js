'use strict';

/**
 * AI Search Clusters: the async run (kc/SPEC.md D2/D3).
 *
 * The controller creates the run (status queued, active, heartbeatAt now),
 * holds its credits (creditService.preDeduct) and calls startRun(id). The
 * runner then:
 *
 *   1. claims the run: a CAS queued -> running that stamps a fresh runToken.
 *      Every later write filters on { _id, runToken, status: 'running' }, so
 *      a run the stale sweep already failed is never written again.
 *   2. beats a heartbeat every 15 s (fenced, unref'd). The beat stops once
 *      the run is older than MAX_RUN_MS, so a hung stage is swept too.
 *   3. runs gather -> group -> enrich -> check (kc/SPEC-v3.md), writing
 *      { stage, done, total } progress (fenced). gather, enrich and check are
 *      fail-soft: a stage that throws leaves its data empty and the run still
 *      ends done (and billed). group failing fails the run (refunded).
 *      Evidence comes from the AI Tracker first ($0); the live check (LLM
 *      Scraper only) runs only when run.aiCheck, only for clusters without a
 *      tracked answer.
 *   4. on success writes the clusters with status done (and settleAmount:
 *      the base price, plus the check price only when >= 1 live check came
 *      back ok), then settles the hold at settleAmount (retried; settle()
 *      releases the rest of the hold) and records credits.charged. The write comes first on
 *      purpose (customer first): a crash between the two never charges for a
 *      run that has no result. The cost is a narrow window (review F2) where
 *      a delivered run's hold stays pending: settle failed 3 times, or the
 *      process died between the write and the settle. The retry path is
 *      creditService.sweepOrphanedPendingCredits: for a clusteringRun hold
 *      whose run is done it SETTLES the hold (credits.charged 0 marks it as
 *      not yet settled) instead of refunding it.
 *   5. on failure refunds the hold FIRST (retried; creditService.refund only
 *      claims a pending hold, so it refunds once whoever calls it), then
 *      writes status failed with a plain error (never vendor text) and
 *      credits.refunded in the same fenced update (review F4). A client poll
 *      that sees 'failed' therefore also sees the refund, and the balance it
 *      reloads is already restored.
 *
 * sweepStaleAiSearchClusterRuns() fails queued/running runs whose heartbeat
 * is older than 2 minutes as INTERRUPTED and refunds them, in the same order:
 * claim (a new runToken fences the old runner out), refund, then the failed
 * write with credits.refunded. index.js runs it at boot and every minute.
 *
 * abortInFlight() does the same for the runs this process is running, at a
 * graceful shutdown (index.js cleanup), so a deploy never leaves a run
 * frozen until another instance's sweep (review F5).
 *
 * The stage modules (gather, group, demand, evidence, derive) are required
 * lazily through dep(), so tests can inject stubs with __test.setDeps().
 */

const crypto = require('node:crypto');
const mongoose = require('mongoose');
const AiSearchClusterRun = require('../../models/AiSearchClusterRun');
const creditService = require('../creditService');

const LOG = '[ai-search-clusters]';

const DEFAULT_TIMINGS = Object.freeze({
  heartbeatMs: 15 * 1000,
  staleMs: 2 * 60 * 1000,
  // A run that has not ended after this long stops beating (the sweep then
  // fails and refunds it) and is failed by the runner itself.
  maxRunMs: 10 * 60 * 1000,
});
let timings = { ...DEFAULT_TIMINGS };

const MAX_CLUSTERS = 10;
const MAX_KEYWORDS = 50;
const MAX_TRACKED = 30;
const CHECK_TIMEOUT_MS = 100 * 1000;
const MIN_CLUSTERS = 3;
const SWEEP_LIMIT = 500;

// ─── Dependencies (lazy, injectable) ──────────────────────────────────────
const DEP_PATHS = Object.freeze({
  gather: './gather',
  group: './group',
  discover: './discover',
  evidence: './evidence',
  demand: './demand',
  derive: './derive',
});
let overrides = {};

/** The stage module `name` (gather | group | evidence | demand | derive). */
function dep(name) {
  if (overrides[name]) return overrides[name];
  return require(DEP_PATHS[name]);
}

// ─── Errors (plain, safe copy: never vendor text) ─────────────────────────
const ERROR_COPY = Object.freeze({
  AI_UNAVAILABLE: 'AI research is not available right now. Try again later.',
  DISCOVERY_FAILED: 'We could not research this topic just now. Try again in a few minutes.',
  DISCOVERY_EMPTY: 'We could not find enough AI questions for this topic. Try a broader topic.',
  INTERRUPTED: 'The run stopped before it finished. Try again.',
  INTERNAL: 'Something went wrong during the run. Try again.',
});
const DISCOVER_CODES = new Set(['AI_UNAVAILABLE', 'DISCOVERY_FAILED', 'DISCOVERY_EMPTY']);

/** { code, message } for a run error code (unknown codes become INTERNAL). */
function runError(code) {
  const c = Object.prototype.hasOwnProperty.call(ERROR_COPY, code) ? code : 'INTERNAL';
  return { code: c, message: ERROR_COPY[c] };
}

function codedError(code, cause) {
  const e = new Error(code);
  e.code = code;
  if (cause) e.cause = cause;
  return e;
}

const RUN_LOST = 'RUN_LOST';
const isLostError = (e) => !!e && e.code === RUN_LOST;

// ─── Credit retries (the analysis runner's N-A3 pattern) ──────────────────
// Read per call so tests can zero the backoff (CREDIT_RETRY_BACKOFF_MS=0).
function creditRetryBackoffMs(attempt) {
  const override = process.env.CREDIT_RETRY_BACKOFF_MS;
  if (override != null && override !== '') return Number(override);
  return [2000, 10000][attempt] ?? 10000;
}
const CREDIT_ATTEMPTS = 3;

/** Run a credit-store call with retries. Never throws: { ok, value }. */
async function withCreditRetry(label, fn) {
  for (let attempt = 0; attempt < CREDIT_ATTEMPTS; attempt++) {
    try {
      const value = await fn();
      return { ok: true, value };
    } catch (e) {
      if (attempt === CREDIT_ATTEMPTS - 1) {
        console.error(`${LOG} ${label} failed (attempt ${attempt + 1}/${CREDIT_ATTEMPTS}); the credit orphan sweep releases it:`, e && e.message);
        return { ok: false, value: null };
      }
      console.warn(`${LOG} ${label} failed (attempt ${attempt + 1}/${CREDIT_ATTEMPTS}), retrying:`, e && e.message);
      const wait = creditRetryBackoffMs(attempt);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
  }
  return { ok: false, value: null };
}

/**
 * Refund a hold (retried; creditService.refund only claims a pending
 * transaction, so a second call refunds nothing). Never throws. Returns the
 * credits refunded.
 */
async function refundHold(txId, label) {
  if (!txId) return 0;
  const r = await withCreditRetry(label, () => creditService.refund(txId));
  return r.ok ? Math.max(0, Number(r.value && r.value.refunded) || 0) : 0;
}

/**
 * Refund a run's hold and record what came back on the run. Never throws.
 * Returns the credits refunded. Used after a failed write that was already
 * claimed (the done write itself threw), where the refund must come second.
 */
async function refundRun(runObjectId, txId, why) {
  if (!txId) return 0;
  const refunded = await refundHold(txId, `refund (${why}) for run ${runObjectId}`);
  if (refunded > 0) await recordRefund(runObjectId, refunded);
  return refunded;
}

/** credits.refunded on a run, unfenced ($max: a later 0 never hides it). Never throws. */
async function recordRefund(runObjectId, refunded) {
  try {
    await AiSearchClusterRun.updateOne({ _id: runObjectId }, { $max: { 'credits.refunded': refunded } });
  } catch (e) {
    console.error(`${LOG} could not record the refund of run ${runObjectId}:`, e && e.message);
  }
}

/**
 * The terminal failed write, with what was refunded in the same update
 * (review F4). `filter` fences it (runToken). When the fence misses, a
 * refund that did happen is still recorded on the run, unfenced. Returns
 * true when this write ended the run. Throws on a database error.
 */
async function writeFailure(filter, error, refunded, at = new Date()) {
  const update = {
    $set: {
      status: 'failed',
      stage: 'failed',
      active: false,
      finishedAt: at,
      heartbeatAt: at,
      error,
      'progress.stage': 'failed',
    },
  };
  if (refunded > 0) update.$max = { 'credits.refunded': refunded };
  const r = await AiSearchClusterRun.updateOne(filter, update);
  if (r && r.matchedCount) return true;
  if (refunded > 0) await recordRefund(filter._id, refunded);
  return false;
}

// ─── Cluster shape (what the model stores) ────────────────────────────────
const str = (v, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const strList = (v, max = 500) => (Array.isArray(v) ? v.map((x) => str(x, max)).filter(Boolean) : []);

function storedFanout(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const f of list) {
    if (typeof f === 'string') {
      const query = str(f, 200);
      if (query) out.push({ query, volume: null });
    } else if (f && typeof f === 'object') {
      const query = str(f.query, 200);
      if (query) out.push({ query, volume: numOrNull(f.volume) });
    }
  }
  return out;
}

function storedEvidence(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const status = ['ok', 'failed', 'skipped'].includes(ev.status) ? ev.status : 'failed';
  const citations = Array.isArray(ev.citations)
    ? ev.citations
      .filter((c) => c && typeof c === 'object' && typeof c.url === 'string' && /^https?:\/\//i.test(c.url))
      .map((c) => ({ url: c.url.slice(0, 2048), domain: str(c.domain, 253) }))
    : [];
  return {
    status,
    reason: typeof ev.reason === 'string' ? ev.reason.slice(0, 40) : null,
    source: ev.source === 'tracker' || ev.source === 'check' ? ev.source : null,
    engine: typeof ev.engine === 'string' ? ev.engine : null,
    prompt: str(ev.prompt, 300),
    citations,
    brandCited: ev.brandCited === true,
    brandMentioned: ev.brandMentioned === true,
    aiSearches: strList(ev.aiSearches, 200).slice(0, 8),
    checkedAt: ev.checkedAt ? new Date(ev.checkedAt) : null,
  };
}

const KEYWORD_SOURCES = new Set(['google', 'question', 'ai']);
const INTENTS = ['informational', 'commercial', 'transactional', 'navigational'];

function storedKeywords(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const k of list) {
    if (!k || typeof k !== 'object') continue;
    const keyword = str(k.keyword, 120);
    if (!keyword) continue;
    out.push({
      keyword,
      volume: numOrNull(k.volume),
      difficulty: numOrNull(k.difficulty),
      intent: INTENTS.includes(k.intent) ? k.intent : null,
      cpc: numOrNull(k.cpc),
      source: KEYWORD_SOURCES.has(k.source) ? k.source : 'google',
    });
    if (out.length >= MAX_KEYWORDS) break;
  }
  return out;
}

const boolOrNull = (v) => (typeof v === 'boolean' ? v : null);

function storedTracked(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const t of list) {
    if (!t || typeof t !== 'object') continue;
    const prompt = str(t.prompt, 300);
    if (!prompt) continue;
    const at = t.answeredAt ? new Date(t.answeredAt) : null;
    out.push({
      promptId: str(t.promptId != null ? String(t.promptId) : '', 40),
      trackerId: str(t.trackerId != null ? String(t.trackerId) : '', 40),
      prompt,
      engine: typeof t.engine === 'string' && t.engine ? t.engine : null,
      cited: boolOrNull(t.cited),
      mentioned: boolOrNull(t.mentioned),
      answeredAt: at && !Number.isNaN(at.getTime()) ? at : null,
    });
    if (out.length >= MAX_TRACKED) break;
  }
  return out;
}

function storedIntentMix(m) {
  if (!m || typeof m !== 'object') return null;
  const out = {};
  let any = false;
  for (const i of INTENTS) {
    const v = numOrNull(m[i]);
    out[i] = v != null && v >= 0 ? v : 0;
    if (out[i] > 0) any = true;
  }
  return any ? out : null;
}

/** run.inputs as the model stores it (types.ts RunInputs). */
function storedInputs(i) {
  const src = i && typeof i === 'object' ? i : {};
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
  const at = src.keywordsFetchedAt ? new Date(src.keywordsFetchedAt) : null;
  return {
    keywordSource: ['kr_history', 'cache', 'fresh', 'none'].includes(src.keywordSource) ? src.keywordSource : 'none',
    keywordsFetchedAt: at && !Number.isNaN(at.getTime()) ? at : null,
    googleKeywords: n(src.googleKeywords),
    questions: n(src.questions),
    trackedPrompts: n(src.trackedPrompts),
  };
}

/** Clusters as the model stores them, ids c1..cN kept unique. */
function storedClusters(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  return list
    .filter((c) => c && typeof c === 'object')
    .slice(0, MAX_CLUSTERS)
    .map((c, i) => {
      let id = str(c.id, 20);
      if (!id || seen.has(id)) id = `c${i + 1}`;
      while (seen.has(id)) id = `${id}x`;
      seen.add(id);
      const page = c.page && typeof c.page === 'object' ? c.page : {};
      return {
        id,
        name: str(c.name, 120),
        summary: str(c.summary, 400),
        keyword: str(c.keyword, 120),
        keywordVolume: numOrNull(c.keywordVolume),
        difficulty: numOrNull(c.difficulty),
        intent: str(c.intent, 20) || 'informational',
        intentMix: storedIntentMix(c.intentMix),
        stage: str(c.stage, 20) || 'learn',
        isPillar: c.isPillar === true,
        keywords: storedKeywords(c.keywords),
        prompts: strList(c.prompts, 300),
        tracked: storedTracked(c.tracked),
        fanout: storedFanout(c.fanout),
        page: {
          format: str(page.format, 20) || 'guide',
          title: str(page.title, 200),
          mustCover: strList(page.mustCover, 300),
        },
        evidence: storedEvidence(c.evidence),
        demand: numOrNull(c.demand),
      };
    });
}

/** Evidence for a cluster the check stage gave nothing for. */
function missingCheck(cluster) {
  return {
    status: 'failed',
    reason: 'error',
    source: 'check',
    engine: 'chatgpt',
    prompt: (cluster.prompts && cluster.prompts[0]) || '',
    citations: [],
    brandCited: false,
    brandMentioned: false,
    aiSearches: [],
    checkedAt: null,
  };
}

/** The first tracked prompt of a cluster with a measured answer, as Evidence (source 'tracker'), else null. */
function trackerEvidenceOf(tracked) {
  for (const t of Array.isArray(tracked) ? tracked : []) {
    const ev = t && t.evidence;
    if (ev && typeof ev === 'object' && ev.status === 'ok') return storedEvidence({ ...ev, source: 'tracker' });
  }
  return null;
}

// The AI Tracker market helpers take ISO codes (COUNTRY_LOCALES keys); runs
// store the KR history code, which says UK for GB.
const isoCountry = (code) => (String(code || '').toUpperCase() === 'UK' ? 'GB' : String(code || '').toUpperCase());

async function tierOf(run) {
  if (run.tier) return run.tier;
  if (!run.organizationId) return '';
  try {
    const { tier } = await require('../tierService').getOrgTierConfig(run.organizationId);
    return tier || '';
  } catch {
    return '';
  }
}

// ─── The pipeline ──────────────────────────────────────────────────────────

const EMPTY_GATHER = Object.freeze({ keywords: [], questions: [], tracked: [], inputs: null });

/**
 * gather -> group -> enrich -> check for a claimed run (kc/SPEC-v3.md).
 * Returns { clusters, engine, checksOk }. Throws a coded error when the run
 * fails, RUN_LOST when the run was taken from this runner.
 */
async function pipeline(run, io) {
  const ctx = {
    organizationId: run.organizationId || null,
    workspaceId: run.workspaceId,
    userId: run.userId || null,
    tier: await tierOf(run),
    ledgerAction: 'ai_search_clusters',
    runId: String(run._id),
  };

  // 1. gather (KR history / cache / fresh keywords, PAA questions, tracked
  // prompts). Fail-soft: never throws by contract; a throw counts as empty.
  let gathered = EMPTY_GATHER;
  try {
    const g = await dep('gather').gatherInputs({
      workspaceId: run.workspaceId,
      topic: run.topic,
      countryCode: run.countryCode,
      countryName: run.countryName,
      brandDomain: run.brandDomain || null,
      ctx,
    });
    if (g && typeof g === 'object') gathered = g;
  } catch (e) {
    if (isLostError(e)) throw e;
    console.warn(`${LOG} gather failed for run ${run._id} (run continues):`, e && e.message);
  }
  const keywords = Array.isArray(gathered.keywords) ? gathered.keywords : [];
  const questions = Array.isArray(gathered.questions) ? gathered.questions : [];
  const tracked = Array.isArray(gathered.tracked) ? gathered.tracked : [];
  const inputs = storedInputs(gathered.inputs || {
    keywordSource: keywords.length ? 'fresh' : 'none',
    googleKeywords: keywords.length,
    questions: questions.length,
    trackedPrompts: tracked.length,
  });
  io.assertAlive();

  // 2. group (one LLM call, one retry). Its failure fails the run.
  await io.write({ stage: 'group', inputs, progress: { stage: 'group', done: 0, total: 1 } });
  let found;
  try {
    found = await dep('group').groupClusters({
      topic: run.topic,
      countryName: run.countryName,
      languageName: run.languageName || 'English',
      userPrompts: Array.isArray(run.userPrompts) ? run.userPrompts : [],
      keywords,
      questions,
      tracked,
      ctx,
    });
  } catch (e) {
    if (isLostError(e)) throw e;
    const code = e && DISCOVER_CODES.has(e.code) ? e.code : 'DISCOVERY_FAILED';
    console.warn(`${LOG} group failed for run ${run._id}: ${code}`);
    throw codedError(code, e);
  }
  const grouped = Array.isArray(found && found.clusters) ? found.clusters.filter((c) => c && typeof c === 'object').slice(0, MAX_CLUSTERS) : [];
  if (grouped.length < MIN_CLUSTERS) throw codedError('DISCOVERY_EMPTY');
  // The tracker answers (with their evidence) stay beside the clusters: the
  // stored `tracked` rows drop the evidence.
  const trackedOf = grouped.map((c) => (Array.isArray(c.tracked) ? c.tracked : []));
  let clusters = storedClusters(grouped);
  io.assertAlive();

  // 3. enrich (one Labs keyword_overview call, fail-soft).
  await io.write({ stage: 'enrich', progress: { stage: 'enrich', done: 0, total: 1 } });
  const demand = dep('demand');
  try {
    const r = await demand.enrichClusters({ clusters, countryName: run.countryName, ctx });
    const applied = r && Array.isArray(r.clusters) ? r.clusters : null;
    if (applied && applied.length === clusters.length) clusters = applied;
  } catch (e) {
    if (isLostError(e)) throw e;
    console.warn(`${LOG} enrich stage failed for run ${run._id} (run continues):`, e && e.message);
    try {
      const applied = demand.applyEnrich(clusters, new Map());
      if (Array.isArray(applied) && applied.length === clusters.length) clusters = applied;
    } catch { /* keep the grouped clusters as they are */ }
  }
  io.assertAlive();

  // 4. evidence: the AI Tracker's answer first ($0), then the optional live
  // check for the clusters without one.
  clusters = clusters.map((c, i) => ({ ...c, evidence: trackerEvidenceOf(trackedOf[i]) }));
  let engine = null;
  let checksOk = 0;
  const toCheck = run.aiCheck === true ? clusters.map((c, i) => (c.evidence ? -1 : i)).filter((i) => i >= 0) : [];
  if (toCheck.length > 0) {
    const evidence = dep('evidence');
    engine = 'chatgpt';
    let market = null;
    try {
      market = evidence.marketFor(isoCountry(run.countryCode)) || null;
    } catch {
      market = null;
    }
    await io.write({ stage: 'check', engine, progress: { stage: 'check', done: 0, total: toCheck.length } });
    let checked = null;
    try {
      checked = await evidence.checkClusters({
        clusters: toCheck.map((i) => clusters[i]),
        brandDomain: run.brandDomain || null,
        market,
        ctx,
        timeoutMs: CHECK_TIMEOUT_MS,
        onProgress: (done, total) => io.progress('check', done, total),
      });
    } catch (e) {
      if (isLostError(e)) throw e;
      console.warn(`${LOG} check stage failed for run ${run._id} (run continues):`, e && e.message);
    }
    clusters = clusters.slice();
    toCheck.forEach((ci, k) => {
      const got = Array.isArray(checked) ? storedEvidence(checked[k]) : null;
      const ev = got ? { ...got, source: 'check' } : missingCheck(clusters[ci]);
      if (ev.status === 'ok') checksOk += 1;
      clusters[ci] = { ...clusters[ci], evidence: ev };
    });
    io.assertAlive();
  }

  return { clusters: storedClusters(clusters), engine, checksOk };
}

/**
 * What a done run is settled at (kc/SPEC-v3.md Pricing): the hold, less the
 * check price when the check was asked for and no live check came back ok.
 */
function settleAmountOf(run, checksOk) {
  const held = Math.max(0, Number(run.creditAmount) || 0);
  if (run.aiCheck !== true || checksOk > 0) return held;
  let extra = 0;
  try {
    extra = Math.max(0, Number(require('../../config/creditCosts').CREDIT_COSTS.clusteringRun.aiCheckCredits) || 0);
  } catch {
    extra = 0;
  }
  return Math.max(0, held - extra);
}

/**
 * Claim and run one queued run. Never throws. Resolves to
 * { outcome: 'done'|'failed'|'lost'|'not_claimed'|'error', ... } (the
 * outcome is for tests and logs; callers fire and forget).
 */
async function runPipeline(runId) {
  if (!runId || !mongoose.isValidObjectId(runId)) return { outcome: 'not_claimed' };
  const runToken = crypto.randomUUID();
  const startedAt = new Date();
  let run;
  try {
    run = await AiSearchClusterRun.findOneAndUpdate(
      { _id: runId, status: 'queued', active: true },
      {
        $set: {
          status: 'running',
          stage: 'gather',
          runToken,
          startedAt,
          heartbeatAt: startedAt,
          progress: { stage: 'gather', done: 0, total: 1 },
        },
      },
      { new: true, lean: true },
    );
  } catch (e) {
    console.error(`${LOG} claim failed for run ${runId}:`, e && e.message);
    return { outcome: 'error' };
  }
  if (!run) return { outcome: 'not_claimed' };

  const fence = { _id: run._id, runToken, status: 'running' };
  const liveKey = String(run._id);
  live.set(liveKey, { _id: run._id, runToken, creditTxId: run.creditTxId || null });
  let lost = false;
  const markLost = () => { lost = true; };
  const io = {
    assertAlive() {
      if (lost) throw codedError(RUN_LOST);
    },
    // A fenced $set (plus a heartbeat). Throws RUN_LOST when the run is no
    // longer this runner's.
    async write(set) {
      const r = await AiSearchClusterRun.updateOne(fence, { $set: { ...set, heartbeatAt: new Date() } });
      if (!r || !r.matchedCount) {
        markLost();
        throw codedError(RUN_LOST);
      }
    },
    // Fire-and-forget progress from a stage callback. $max keeps `done`
    // monotonic when parallel calls report out of order, and the stage in
    // the filter keeps a late write from rewinding a later stage's progress.
    // (Losing the run is noticed by the heartbeat and the fenced writes.)
    progress(stage, done, total) {
      const d = Number(done);
      const t = Number(total);
      if (!Number.isFinite(d) || !Number.isFinite(t)) return;
      AiSearchClusterRun.updateOne({ ...fence, stage }, {
        $set: { 'progress.stage': stage, 'progress.total': Math.max(0, t), heartbeatAt: new Date() },
        $max: { 'progress.done': Math.max(0, Math.min(d, t)) },
      }).catch(() => {});
    },
  };

  const heartbeat = setInterval(() => {
    // Past the run deadline the beat stops, so the sweep can take a hung run.
    if (Date.now() - startedAt.getTime() > timings.maxRunMs) {
      clearInterval(heartbeat);
      return;
    }
    AiSearchClusterRun.updateOne(fence, { $set: { heartbeatAt: new Date() } })
      .then((r) => { if (!r || !r.matchedCount) markLost(); })
      .catch(() => {});
  }, timings.heartbeatMs);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  let deadlineTimer = null;
  const deadline = new Promise((_, reject) => {
    deadlineTimer = setTimeout(() => reject(codedError('INTERRUPTED')), timings.maxRunMs);
    if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref();
  });

  // The run failed: refund FIRST, then the terminal write with the refund in
  // it (review F4). Never throws.
  const failRun = async (err) => {
    const error = runError(err && err.code);
    if (error.code === 'INTERNAL') console.error(`${LOG} run ${run._id} failed:`, err && err.message);
    const refunded = run.creditTxId ? await refundHold(run.creditTxId, `refund (${error.code}) for run ${run._id}`) : 0;
    try {
      const ended = await writeFailure(fence, error, refunded);
      // Lost: the sweep, a shutdown abort or a workspace delete took the run.
      // refund() claims a hold once, so nothing was refunded twice.
      if (!ended) return { outcome: 'lost', refunded };
    } catch (e) {
      // The heartbeat stops below, so the stale sweep fails the run.
      console.error(`${LOG} could not record the failure of run ${run._id}:`, e && e.message);
      if (refunded > 0) await recordRefund(run._id, refunded);
      return { outcome: 'error', refunded };
    }
    return { outcome: 'failed', code: error.code, refunded };
  };

  try {
    let result;
    try {
      result = await Promise.race([pipeline(run, io), deadline]);
    } catch (err) {
      if (isLostError(err)) return { outcome: 'lost' };
      return await failRun(err);
    }
    const { clusters, engine, checksOk } = result;
    const settleAmount = settleAmountOf(run, checksOk);
    const doneAt = new Date();
    const written = await AiSearchClusterRun.updateOne(fence, {
      $set: {
        status: 'done',
        stage: 'done',
        active: false,
        finishedAt: doneAt,
        heartbeatAt: doneAt,
        clusters,
        engine,
        error: null,
        settleAmount,
        progress: { stage: 'done', done: clusters.length, total: clusters.length },
      },
    });
    if (!written || !written.matchedCount) return { outcome: 'lost' };

    // F2: the result is delivered before the hold is settled (see the header).
    // If every settle attempt fails, the hold stays pending with
    // credits.charged 0, and the credit orphan sweep settles it later.
    // settle() releases whatever of the hold is above settleAmount (the
    // unused check price) back to the pools in the same call.
    let charged = 0;
    let released = 0;
    if (run.creditTxId) {
      const amount = settleAmount;
      const r = await withCreditRetry(`settle for run ${run._id}`, () => creditService.settle(run.creditTxId, amount));
      if (r.ok) {
        charged = amount;
        released = Math.max(0, Number(r.value && r.value.refunded) || 0);
      }
      if (charged > 0 || released > 0) {
        try {
          const set = { 'credits.charged': charged };
          if (released > 0) set['credits.refunded'] = released;
          await AiSearchClusterRun.updateOne({ _id: run._id }, { $set: set });
        } catch (e) {
          console.error(`${LOG} could not record the charge of run ${run._id}:`, e && e.message);
        }
      }
    }
    return { outcome: 'done', clusters: clusters.length, charged, released, checksOk };
  } catch (err) {
    // The done write itself threw. It may still have landed (a lost reply),
    // so the failed write comes FIRST here: it only matches a run that is
    // still running, and only then is the hold refunded. A done run is
    // never refunded.
    const error = runError(err && err.code);
    console.error(`${LOG} could not record the result of run ${run._id}:`, err && err.message);
    try {
      if (!(await writeFailure(fence, error, 0))) return { outcome: 'lost' };
    } catch (e) {
      // The heartbeat stops below, so the stale sweep fails and refunds it.
      console.error(`${LOG} could not record the failure of run ${run._id}:`, e && e.message);
      return { outcome: 'error' };
    }
    const refunded = await refundRun(run._id, run.creditTxId, error.code);
    return { outcome: 'failed', code: error.code, refunded };
  } finally {
    clearInterval(heartbeat);
    if (deadlineTimer) clearTimeout(deadlineTimer);
    live.delete(liveKey);
  }
}

// In-flight runs, so tests (and a graceful shutdown) can wait for them.
const inFlight = new Set();
// Runs this process has claimed and not ended: runId -> { _id, runToken,
// creditTxId }. abortInFlight() fails them at a graceful shutdown.
const live = new Map();

/**
 * Start a queued run off the request path. Never throws; the run's outcome
 * lands on its document.
 */
function startRun(runId) {
  try {
    setImmediate(() => {
      const p = runPipeline(String(runId))
        .catch((e) => {
          console.error(`${LOG} run ${runId} crashed:`, e && e.message);
          return { outcome: 'error' };
        })
        .finally(() => inFlight.delete(p));
      inFlight.add(p);
    });
  } catch (e) {
    console.error(`${LOG} could not start run ${runId}:`, e && e.message);
  }
}

// ─── Stale sweep ───────────────────────────────────────────────────────────

/**
 * Refund a claimed run's hold, then write it failed INTERRUPTED with the
 * refund in the same update, fenced on the claim token. Never throws.
 * Returns true when this call ended the run.
 */
async function interruptClaimed(claimed, claimToken, why, refund) {
  try {
    const refunded = claimed.creditTxId ? await refund(claimed.creditTxId, `refund (${why}) for run ${claimed._id}`) : 0;
    return await writeFailure({ _id: claimed._id, runToken: claimToken }, runError('INTERRUPTED'), refunded);
  } catch (e) {
    console.error(`${LOG} could not interrupt run ${claimed._id}:`, e && e.message);
    return false;
  }
}

/**
 * Fail queued/running runs whose heartbeat is older than `staleMs` as
 * INTERRUPTED and refund their holds. Returns the number of runs swept.
 * `workspaceId` narrows it to one workspace (the create route uses that
 * before answering 409).
 *
 * Order (review F4): a CAS claims the run first. It repeats the staleness
 * filter (a heartbeat that landed since the read means the run is alive),
 * moves a queued run to running (so a late start cannot claim it) and sets a
 * new runToken, which fences the old runner out of every write, the done
 * write and so the settle included. Its fresh heartbeat keeps a second
 * sweeper off it. Then the hold is refunded, and only then is the run
 * written failed, with credits.refunded in the same update. A client poll
 * that sees 'failed' therefore always sees the refund.
 */
async function sweepStaleAiSearchClusterRuns({ staleMs = timings.staleMs, workspaceId = null, limit = SWEEP_LIMIT } = {}) {
  const now = new Date();
  const cutoff = new Date(now.getTime() - staleMs);
  const stale = {
    active: true,
    status: { $in: ['queued', 'running'] },
    $or: [
      { heartbeatAt: { $lt: cutoff } },
      { heartbeatAt: null, createdAt: { $lt: cutoff } },
    ],
    ...(workspaceId ? { workspaceId } : {}),
  };
  const rows = await AiSearchClusterRun.find(stale).select('_id').limit(limit).lean();
  const claimed = [];
  for (const row of rows || []) {
    try {
      const claimToken = crypto.randomUUID();
      const hit = await AiSearchClusterRun.findOneAndUpdate(
        { _id: row._id, ...stale },
        { $set: { status: 'running', runToken: claimToken, heartbeatAt: new Date() } },
        { new: false, projection: { _id: 1, creditTxId: 1 } },
      );
      if (hit) claimed.push({ hit, claimToken });
    } catch (e) {
      console.error(`${LOG} stale sweep failed for run ${row && row._id}:`, e && e.message);
    }
  }
  const ended = await Promise.all(claimed.map(({ hit, claimToken }) => interruptClaimed(hit, claimToken, 'interrupted', refundHold)));
  return ended.filter(Boolean).length;
}

/**
 * Graceful shutdown (review F5): fail every run this process is running as
 * INTERRUPTED and refund it now, instead of leaving it frozen until another
 * instance's sweep (2 minutes after its last heartbeat). Same order as the
 * sweep: claim with a new runToken (the pipeline, still running here, can
 * then never write done or settle), refund once without the retry backoff,
 * then the failed write with credits.refunded. Bounded by `timeoutMs`:
 * whatever is not finished by then is left to the sweep. Never throws.
 * Returns the number of runs ended.
 */
async function abortInFlight({ timeoutMs = 5000 } = {}) {
  const entries = [...live.values()];
  if (entries.length === 0) return 0;
  const refundOnce = async (txId) => {
    try {
      const r = await creditService.refund(txId);
      return Math.max(0, Number(r && r.refunded) || 0);
    } catch (e) {
      console.error(`${LOG} shutdown refund failed (the sweep releases it):`, e && e.message);
      return 0;
    }
  };
  let ended = 0;
  const work = Promise.all(entries.map(async (entry) => {
    try {
      const claimToken = crypto.randomUUID();
      const r = await AiSearchClusterRun.updateOne(
        { _id: entry._id, runToken: entry.runToken, status: 'running' },
        { $set: { runToken: claimToken } },
      );
      if (!r || !r.matchedCount) return;
      if (await interruptClaimed(entry, claimToken, 'shutdown', refundOnce)) ended += 1;
    } catch (e) {
      console.error(`${LOG} shutdown abort failed for run ${entry._id}:`, e && e.message);
    }
  }));
  let timer;
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, Math.max(0, Number(timeoutMs) || 0));
    if (typeof timer.unref === 'function') timer.unref();
  });
  await Promise.race([work, limit]);
  clearTimeout(timer);
  if (ended > 0) console.log(`${LOG} shutdown: ${ended} run(s) failed as INTERRUPTED and refunded`);
  return ended;
}

/**
 * Delete runs with their data (workspace or org delete, review F1/F2), after
 * refunding the hold of any run still active. The rows go first: the runner
 * of a live run then loses its fenced writes and can never settle, and the
 * refund (which claims a pending hold once) gives the credits back. Throws
 * only when the delete itself fails.
 *
 * @param {object} filter e.g. { workspaceId } or { workspaceId: { $in } }
 * @returns {Promise<number>} runs deleted
 */
async function purgeRuns(filter) {
  const holding = await AiSearchClusterRun.find({ ...filter, active: true, creditTxId: { $ne: null } })
    .select('_id creditTxId')
    .lean();
  const { deletedCount } = await AiSearchClusterRun.deleteMany(filter);
  await Promise.all(holding.map((r) => refundHold(r.creditTxId, `refund (deleted) for run ${r._id}`)));
  return deletedCount || 0;
}

module.exports = {
  startRun,
  runPipeline,
  sweepStaleAiSearchClusterRuns,
  abortInFlight,
  purgeRuns,
  refundHold,
  runError,
  dep,
  ERROR_COPY,
  MAX_CLUSTERS,
  __test: {
    get timings() { return { ...timings }; },
    setTimings(next = {}) { timings = { ...timings, ...next }; },
    resetTimings() { timings = { ...DEFAULT_TIMINGS }; },
    setDeps(next = {}) { overrides = { ...overrides, ...next }; },
    resetDeps() { overrides = {}; },
    /** Resolves once every run started with startRun has ended. */
    async whenIdle() {
      // setImmediate starts the run on the next turn: let it register first.
      await new Promise((r) => setImmediate(r));
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
    storedClusters,
    storedInputs,
    settleAmountOf,
    trackerEvidenceOf,
    withCreditRetry,
  },
};
