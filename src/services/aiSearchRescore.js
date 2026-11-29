'use strict';

/**
 * QA R9 item 2: AI Search for articles analysed before the phrase step worked.
 *
 * Until the SEO engine fix of 2026-11-24 (QA B84) the AI answer phrase step
 * ran only when the direct ChatGPT client existed and was otherwise skipped
 * with no status. Those rows (legacy: no aiSearchState, which every run has
 * written since 2026-11-28) kept their AI answers but no phrases, so the
 * editor could never score AI Search and nothing on the page could fix it
 * without a paid re-analysis.
 *
 *   L1, stored answers, no phrases: GET benchmark starts a FREE re-score of
 *       the stored answers (SEO engine POST /api/ai-answer-analysis, the
 *       phrase step only). It writes aiAnswerAnalysis and aiSearchState and
 *       never SEO data, so a done article's benchmark, terms and outline stay
 *       as they are. At most one start per article per 24 h. While it runs
 *       the benchmark says aiSearchStatus 'running' and the editor polls.
 *   L1 whose re-score failed, and L2 (no stored answers): the free FULL
 *       retry (analysisErrors.retryFreeDue), bound to the primary keyword
 *       and under the G7 cap of 3 free retries per 24 h.
 */

const crypto = require('crypto');
const Content = require('../models/Content');
const { analysedPrimaryKeyword } = require('./termPhraseGate');

const RESCORE_WINDOW_MS = 24 * 60 * 60 * 1000;
// The engine call is bounded at about 150 s, so a 'running' marker older than
// this belongs to a process that died: the row may be claimed again.
const RESCORE_STALE_MS = 5 * 60 * 1000;
const RESCORE_TIMEOUT_MS = 160 * 1000;

// Backend-owned reason for aiSearchStatus 'running' during a re-score.
const RESCORE_RUNNING_REASON = 'The AI answers are being scored. This takes about a minute.';

/** At least one query group with at least one phrase (engine HasValidPhrases). */
function hasUsablePhrases(analysis) {
  const groups = analysis && Array.isArray(analysis.query_groups) ? analysis.query_groups : [];
  return groups.some((g) => g && Array.isArray(g.nlp_phrases) && g.nlp_phrases.length > 0);
}

function conversationsOf(content) {
  return Array.isArray(content && content.aiConversations) ? content.aiConversations : [];
}

/** A ready row analysed before aiSearchState, with no usable AI phrases, for the current primary keyword. */
function isLegacyWithoutPhrases(content) {
  if (!content || content.analysisStatus !== 'ready' || content.aiSearchState) return false;
  if (hasUsablePhrases(content.aiAnswerAnalysis)) return false;
  // The primary keyword only (QA R9 critique): benchmark.keywords holds the
  // primary keyword alone, so a full-list compare refused every article that
  // has secondary keywords. Unlike the read-time check, a row that stored no
  // analysed keyword at all is not taken as a match: free work needs
  // evidence that the stored analysis is about the current keyword (D4).
  const analysed = analysedPrimaryKeyword(content);
  const current = String((Array.isArray(content.targetKeywords) && content.targetKeywords[0]) || '').trim().toLowerCase();
  return !!analysed && analysed === current;
}

const ms = (d) => {
  const t = d ? new Date(d).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
};

/** A re-score is running now (claimed and not stale). */
function rescoreRunning(content, now = Date.now()) {
  const r = content && content.aiSearchRescore;
  if (!r || r.status !== 'running') return false;
  const started = ms(r.startedAt);
  return started !== null && started > now - RESCORE_STALE_MS;
}

/** May a re-score be claimed now? Never started, last start over 24 h ago, or a dead 'running' marker. */
function rescoreClaimable(content, now = Date.now()) {
  const r = content && content.aiSearchRescore;
  if (!r) return true;
  const started = ms(r.startedAt);
  if (started === null || started <= now - RESCORE_WINDOW_MS) return true;
  return r.status === 'running' && started <= now - RESCORE_STALE_MS;
}

/** L1: the free re-score of the stored answers applies. */
function rescoreEligible(content, now = Date.now()) {
  return isLegacyWithoutPhrases(content) && conversationsOf(content).length > 0 && rescoreClaimable(content, now);
}

/**
 * The legacy half of retryFreeDue (analysisErrors): the AI phrases are
 * missing on our side and the full free retry applies. L2 always, L1 only
 * once its re-score has failed (the re-score is tried first, it is cheaper
 * and leaves the SEO data alone).
 */
function legacyAiSearchMissing(content) {
  if (!isLegacyWithoutPhrases(content)) return false;
  if (conversationsOf(content).length === 0) return true;
  const r = content.aiSearchRescore;
  return !!(r && r.status === 'failed');
}

/** The claim filter: still the same legacy row, and still claimable. */
function claimFilter(content, now) {
  return {
    _id: content._id,
    analysisStatus: 'ready',
    analyzedAt: content.analyzedAt,
    aiSearchState: null,
    $or: [
      { aiSearchRescore: null },
      { 'aiSearchRescore.startedAt': null },
      { 'aiSearchRescore.startedAt': { $lte: new Date(now - RESCORE_WINDOW_MS) } },
      { 'aiSearchRescore.status': 'running', 'aiSearchRescore.startedAt': { $lte: new Date(now - RESCORE_STALE_MS) } },
    ],
  };
}

// The model preset of the workspace's tier (Free gets the budget models),
// resolved as runAnalysis does. Any failure falls back to the base preset.
async function presetFor(workspace) {
  try {
    if (!workspace) return '';
    let orgId = workspace.organizationId || null;
    if (!orgId && workspace.userId) orgId = await require('../middleware/creditGate').resolveOrgId(workspace);
    if (!orgId) return '';
    const resolved = await require('./tierService').getOrgTierConfig(orgId);
    return require('../config/modelPreset').tierToPreset((resolved && resolved.tier) || '');
  } catch {
    return '';
  }
}

/** The stored answers as the engine reads them (C1 AIConversation). */
function engineConversations(content) {
  return conversationsOf(content).map((c) => ({
    engine: (c && c.engine) || '',
    prompt: (c && c.prompt) || '',
    answer: (c && c.answer) || '',
    // QA R9 item 2 (review): the engine decodes citations as []string, so one
    // non-string entry in an older row would refuse the whole request (400).
    citations: Array.isArray(c && c.citations) ? c.citations.filter((u) => typeof u === 'string') : [],
    ...(c && c.surface ? { surface: c.surface } : {}),
    fanout_queries: (Array.isArray(c && c.fanout_queries) ? c.fanout_queries : []).map((f) => ({
      query: (f && f.query) || '', answer: (f && f.answer) || '', engine: (f && f.engine) || '',
    })),
  }));
}

function recordCost(steps, content, orgId) {
  try {
    const costLedger = require('./costLedgerService');
    for (const s of Array.isArray(steps) ? steps : []) {
      const engineCost = Number(s && s.cost);
      costLedger.record({
        action: 'ai_search_rescore',
        organizationId: orgId || null,
        workspaceId: content.workspaceId,
        model: (s && s.model) || 'engine-answer-analysis',
        tokensIn: (s && s.prompt_tokens) || 0,
        tokensOut: (s && s.completion_tokens) || 0,
        ...(Number.isFinite(engineCost) && engineCost > 0 ? { costUsdOverride: engineCost } : {}),
        metadata: { contentId: String(content._id), step: (s && s.step) || '' },
      });
    }
  } catch (e) {
    console.warn('[ai-search-rescore] cost ledger skipped:', e && e.message);
  }
}

/**
 * Run one claimed re-score. Never throws. Every write names the run and needs
 * the row to still be the analysed, legacy row it read, so a full analysis
 * started meanwhile wins. Writes do not move updatedAt (not an edit).
 * `deps` is for tests: { engineFetch, now }.
 */
async function runRescore(content, runId, { workspace, engineFetch, now = () => Date.now() } = {}) {
  const fetchEngine = engineFetch || require('./analysisEngine').engineFetch;
  const finish = async (status, reason, extra = {}) => {
    const at = new Date(now());
    const wrote = await Content.findOneAndUpdate(
      {
        _id: content._id,
        'aiSearchRescore.runId': runId,
        ...(status === 'done' ? { analysisStatus: 'ready', analyzedAt: content.analyzedAt, aiSearchState: null } : {}),
      },
      { $set: { ...extra, 'aiSearchRescore.status': status, 'aiSearchRescore.finishedAt': at, 'aiSearchRescore.reason': reason } },
      { timestamps: false, projection: { _id: 1 } },
    ).catch((e) => {
      console.error(`[ai-search-rescore] write failed for ${content._id}:`, e && e.message);
      return null;
    });
    return !!wrote;
  };
  try {
    const { resolveLocale } = require('../config/locales');
    const locale = resolveLocale(content.country, content.language);
    const keyword = String((content.targetKeywords && content.targetKeywords[0]) || '').trim();
    const preset = await presetFor(workspace);
    const res = await fetchEngine('/api/ai-answer-analysis', {
      body: {
        keyword,
        conversations: engineConversations(content),
        gl: locale.gl, hl: locale.hl, location_code: locale.locationCode, language_code: locale.languageCode,
      },
      preset,
      timeoutMs: RESCORE_TIMEOUT_MS,
    });
    if (res && (res.status === 404 || res.status === 405)) {
      // An SEO engine older than this route (it deploys first, but a backend
      // that got ahead of it must not use up the row's 24 h): clear the
      // marker, so a later load tries again once the engine has the route.
      console.warn(`[ai-search-rescore] the SEO engine has no /api/ai-answer-analysis yet (${res.status}) for ${content._id}`);
      await Content.updateOne({ _id: content._id, 'aiSearchRescore.runId': runId }, { $set: { aiSearchRescore: null } }, { timestamps: false })
        .catch((e) => console.error(`[ai-search-rescore] reset failed for ${content._id}:`, e && e.message));
      return 'unsupported';
    }
    if (!res || !res.ok) {
      console.warn(`[ai-search-rescore] engine answered ${res && res.status} for ${content._id}`);
      await finish('failed', `engine_${(res && res.status) || 'error'}`);
      return 'failed';
    }
    const data = (await res.json().catch(() => null)) || {};
    recordCost(data.pipeline_steps, content, workspace && workspace.organizationId);
    const status = typeof data.ai_answer_analysis_status === 'string' ? data.ai_answer_analysis_status : 'failed';
    const analysis = data.ai_answer_analysis;
    const ops = require('./opsAlert');
    if (status === 'ok' && hasUsablePhrases(analysis)) {
      const at = new Date(now());
      const wrote = await finish('done', '', {
        aiAnswerAnalysis: analysis,
        aiSearchState: { status: 'ok', reason: '', engines: [], at },
      });
      console.log(`[ai-search-rescore] ${wrote ? 'scored' : 'dropped (the row changed)'} ${content._id}: ${(analysis.query_groups || []).length} query groups`);
      void ops.noteAiSearchOutcome('ok');
      // A newer analysis owns the AI data now: end the marker so nothing
      // reads this re-score as running.
      if (!wrote) await finish('failed', 'row_changed');
      return wrote ? 'done' : 'dropped';
    }
    console.warn(`[ai-search-rescore] no phrases for ${content._id}: ${status} ${data.ai_answer_analysis_reason || ''}`);
    await finish('failed', status);
    void ops.noteAiSearchOutcome(status === 'ok' ? 'failed' : status);
    return 'failed';
  } catch (e) {
    console.error(`[ai-search-rescore] failed for ${content._id}:`, e && e.message);
    await finish('failed', 'error');
    return 'failed';
  }
}

/**
 * GET benchmark's hook. When the row is an L1 legacy row with a claimable
 * re-score, claims it atomically (two tabs, two replicas: one wins) and
 * starts it in the background. Resolves { running } for the response: true
 * when a re-score is in flight, this request's or another's. Never throws.
 */
async function maybeStartRescore(content, { workspace, now = Date.now(), start = runRescore } = {}) {
  try {
    // Only while the row is still the legacy one the re-score is for.
    if (rescoreRunning(content, now)) return { running: isLegacyWithoutPhrases(content) };
    if (!rescoreEligible(content, now)) return { running: false };
    const runId = crypto.randomUUID();
    const claimed = await Content.findOneAndUpdate(
      claimFilter(content, now),
      { $set: { aiSearchRescore: { status: 'running', runId, startedAt: new Date(now), finishedAt: null, reason: '' } } },
      { timestamps: false, projection: { _id: 1 } },
    );
    if (!claimed) return { running: false };
    console.log(`[ai-search-rescore] started for ${content._id}`);
    // Fire and forget: runRescore never rejects.
    void start(content, runId, { workspace });
    return { running: true };
  } catch (e) {
    console.error('[ai-search-rescore] claim failed (non-fatal):', e && e.message);
    return { running: false };
  }
}

const AI_PART_MISSING = ['failed', 'engines_unavailable', 'timeout', 'stale', 'no_conversations'];

/**
 * C4 aiSearchStatus.retryFree: the card may offer "Try again (free)". A free
 * retry is available (the G7 cap included), the AI Search part is missing on
 * our side, and there is no score to show.
 */
function aiSearchRetryFree(content, status, { retryFree, running }) {
  if (running || !retryFree) return false;
  if (hasUsablePhrases(content && content.aiAnswerAnalysis)) return false;
  return AI_PART_MISSING.includes(status);
}

module.exports = {
  RESCORE_WINDOW_MS,
  RESCORE_STALE_MS,
  RESCORE_RUNNING_REASON,
  hasUsablePhrases,
  legacyAiSearchMissing,
  rescoreEligible,
  rescoreRunning,
  maybeStartRescore,
  runRescore,
  aiSearchRetryFree,
};
