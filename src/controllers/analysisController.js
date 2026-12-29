const crypto = require('crypto');
const Content = require('../models/Content');
const Workspace = require('../models/Workspace');
const Site = require('../models/Site');
const tierService = require('../services/tierService');
const costLedger = require('../services/costLedgerService');
const creditService = require('../services/creditService');
const { resolveCredits } = require('../config/creditRules');
const { resolveOrgId } = require('../middleware/creditGate');
const { tierToPreset } = require('../config/modelPreset');
const { engineFetch } = require('../services/analysisEngine');
const { resolveLocale } = require('../config/locales');
const { normalizeUrl } = require('../services/urlNormalize');
const { recordObservation } = require('./observeController');
const notificationService = require('../services/notificationService');
const {
  ANALYSIS_ERROR_CODES, IN_PROGRESS, classifyAnalysisFailure, failureFields, presentAnalysisError,
  analysisInputsOf, sameAnalysisInputs, retryFreeAvailable,
  freeRetriesUsedUp, freeRetryCapFilter, freeRetryLogPush,
  freeRetryLifetimeInc, firstAttemptsUsedUp, firstAttemptCapFilter, FIRST_ATTEMPTS_USED_UP_MESSAGE,
} = require('../services/analysisErrors');
// Pricing launch A2/A4: what a re-score or a free retry may reuse.
const analysisDelta = require('../services/analysisDelta');
// Pricing launch A6: engine vendor fees on discover answers.
const engineDataCosts = require('../services/engineDataCosts');
// QA R9 item 2: the free re-score of legacy rows' stored AI answers.
const aiSearchRescore = require('../services/aiSearchRescore');
const { claimArticleSlot } = require('../services/articleQuotaService');
const {
  servedBenchmark, servedContentBrief, servedCompetitorPages, targetKeywordList,
  aiSearchView, aiSearchReason, analysedInputsMatch, cleanEngineStatuses,
} = require('../services/termPhraseGate');

// Workspace resolved by permissions middleware (req.workspace).
// This helper finds the content within that workspace.
async function resolveContent(req, res) {
  const { contentNumber } = req.params;
  const content = await Content.findByNumber(req.workspace._id, contentNumber, undefined, { versions: false });
  if (!content) {
    res.status(404).json({ error: 'Content not found' });
    return null;
  }
  // B4: locked content must not accept analysis/scoring ops or leak its data to
  // the engine/LLM. Same gate as contentController.getContent — closes the
  // analysis-route bypass (analyze/reanalyze/score-terms/import-url/etc.).
  if (content.locked) {
    res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });
    return null;
  }
  return content;
}

// A finite, non-negative engine statistic, else 0.
function statNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Curate benchmark: map engine content_brief to scorer-compatible format
function curateBenchmark(brief) {
  if (!brief) return null;

  const stats = brief.competitor_stats || {};
  const terms = brief.terms || [];
  const clusters = brief.clusters || [];
  const structure = brief.structure || [];

  // Estimate page count from max doc_freq across terms
  const pageCount = terms.reduce((max, t) => Math.max(max, t.doc_freq || 0), 0) || 10;

  return {
    keywords: brief.keyword ? [brief.keyword] : [],
    pageCount,
    avgWordCount: stats.avg_word_count || 0,
    minWordCount: Math.round((stats.avg_word_count || 0) * 0.7),
    maxWordCount: Math.round((stats.avg_word_count || 0) * 1.3),
    avgH1Count: 1,
    avgH2Count: stats.avg_sections || 0,
    avgH3Count: stats.avg_h3_count || 0,
    avgInternalLinks: stats.avg_internal_links || 0,
    avgExternalLinks: stats.avg_external_links || 0,
    // QA R6 N2: the engine counted main-content links only (absent on older
    // engines, which counted navigation and footer links too).
    ...(stats.links_in_body === true ? { linksInBody: true } : {}),
    avgImages: stats.avg_images || 0,
    // QA B41: the engine now reports these (optional; absent on older builds
    // and on cached analyses → 0, the previous hard-coded value).
    avgTitleLength: statNumber(stats.avg_title_length),
    avgDescLength: statNumber(stats.avg_desc_length),
    avgKeywordDensity: stats.avg_keyword_density || 0,
    keywordInH2Rate: stats.keyword_in_h2_rate || 0,
    keywordInFirst100Rate: stats.keyword_in_first100_rate || 0,
    avgListCount: stats.avg_lists || 0,
    avgTableCount: stats.avg_tables || 0,
    avgFaqCount: stats.avg_faqs || 0,
    avgParagraphs: stats.avg_paragraphs || 0,
    avgSentenceLength: statNumber(stats.avg_sentence_length),
    avgReadingLevel: stats.avg_reading_level || 0,
    topNlpTerms: terms.map((t) => ({
      term: t.term,
      count: t.freq || t.doc_freq || 1,
      tfidf: 0,
      bm25: t.bm25 || 0,
      docFrequency: t.doc_freq || 0,
      prominence: t.section ? 'heading' : t.layer === 'awareness' ? 'first_paragraph' : '',
      usageRange: Array.isArray(t.uses) ? { min: Math.max(t.uses[0], 1), recommended: Math.max(Math.round((t.uses[0] + t.uses[1]) / 2), 2), max: Math.max(t.uses[1], t.uses[0] + 2, 3) } : null,
      category: t.section ? 'headings' : 'nlp',
    })),
    topicClusters: clusters.map((c) => ({
      topic: c.label,
      terms: c.terms || [],
      importance: 0,
      docFrequency: 0,
    })),
    subtopics: structure.map((s) => {
      const parts = (s.prevalence || '0/0').split('/').map(Number);
      return {
        label: (s.name || '').replace(/_/g, ' '),
        stemmedForm: '',
        variants: [],
        docFrequency: parts[0] || 0,
        docPercent: parts[1] > 0 ? parts[0] / parts[1] : 0,
      };
    }),
  };
}

// Curate competitors from discover candidates
function curateCompetitors(candidates) {
  if (!Array.isArray(candidates)) return [];
  return candidates.map((c) => ({
    url: c.url,
    title: c.title,
    position: c.best_position || 0,
    wordCount: 0,
    qualityScore: 0,
    keywords: c.keywords || [],
    selected: c.selected || false,
  }));
}

// Curate full content brief for frontend (snake_case → camelCase)
function curateContentBrief(brief) {
  if (!brief) return null;
  return {
    briefId: brief.brief_id || '',
    keyword: brief.keyword || '',
    createdAt: brief.created_at || null,
    archetype: brief.archetype || '',
    sophistication: brief.sophistication || '',
    audiences: brief.audiences || [],
    structure: (brief.structure || []).map((s) => ({
      id: s.id,
      name: s.name,
      priority: s.priority,
      words: s.words || [],
      prevalence: s.prevalence || '',
      paaMapped: s.paa_mapped || false,
      snippetTarget: s.snippet_target || false,
      source: s.source || '',
    })),
    serpAnalysis: brief.serp_analysis ? {
      featuredSnippet: brief.serp_analysis.featured_snippet || null,
      peopleAlsoAsk: brief.serp_analysis.people_also_ask || [],
    } : null,
    competitorStats: brief.competitor_stats || {},
    layerTargets: brief.layer_targets || {},
    gaps: brief.gaps ? {
      conceptGaps: (brief.gaps.concept_gaps || []).map((g) => ({
        id: g.id, concept: g.concept, coverage: g.coverage,
        score: g.score, terms: g.terms || [], angle: g.angle || '',
      })),
      layerGaps: (brief.gaps.layer_gaps || []).map((g) => ({
        id: g.id, layer: g.layer, current: g.current, target: g.target,
        score: g.score, terms: g.terms || [], angle: g.angle || '',
      })),
      paaGaps: (brief.gaps.paa_gaps || []).map((g) => ({
        id: g.id, question: g.question,
        answeredWellByCompetitors: g.answered_well_by_competitors,
        score: g.score, terms: g.terms || [], angle: g.angle || '',
      })),
    } : null,
    terms: (brief.terms || []).map((t) => ({
      term: t.term, score: t.score, centrality: t.centrality,
      type: t.type, layer: t.layer, section: t.section,
      uses: t.uses || [], cluster: t.cluster || '',
      source: t.source || '', gapRef: t.gap_ref || '',
      guidance: t.guidance || '', bm25: t.bm25 || 0,
      docFreq: t.doc_freq || 0, freq: t.freq || 0,
      volatile: t.volatile || false,
      // D3 (Phase C1): the engine has always emitted these, but the mapper
      // dropped them, so `volatile` was the only evidence signal the UI could
      // see — a term backed by real search volume or SERP evidence looked
      // identical to one backed by nothing. All optional: older engines and
      // terms without the signal omit them, hence the zero/false defaults.
      searchVolume: t.search_volume || 0,
      difficulty: t.difficulty || 0,
      serpEvidence: t.serp_evidence || false,
      matchType: t.match_type || '',
    })),
    clusters: (brief.clusters || []).map((c) => ({
      id: c.id, label: c.label, terms: c.terms || [],
    })),
    competitorWeaknesses: brief.competitor_weaknesses || [],
    // AI Search re-trace B13: no pipelineCost. The engine's cost estimate is
    // internal COGS (the cost ledger records it, D9), and a stored copy was
    // served by every content route that returns the document.
    // Type-aware benchmark fields (engine Phases 2-3). contentType is the
    // declared page type whose lens shaped this brief; serpFormats is the
    // format census of the ranking pages; formatSignal is the strategic
    // advisory ("2 of 14 ranking pages are product pages — these are the
    // slots you compete for"). All optional — absent for briefs analyzed
    // without a declared type or by older engines.
    contentType: brief.content_type || '',
    serpFormats: brief.serp_formats ? {
      total: brief.serp_formats.total || 0,
      counts: brief.serp_formats.counts || {},
      declaredType: brief.serp_formats.declared_type || '',
      matchedLabels: brief.serp_formats.matched_labels || [],
      matchedCount: brief.serp_formats.matched_count || 0,
    } : null,
    formatSignal: brief.format_signal ? {
      kind: brief.format_signal.kind || '',
      message: brief.format_signal.message || '',
      matchedPages: (brief.format_signal.matched_pages || []).map((p) => ({
        url: p.url, title: p.title, position: p.position,
        format: p.format, wordCount: p.word_count,
      })),
    } : null,
    // Engine Phase 5: type-aware DESCRIPTIVE word-count band with provenance.
    // Replaces the pooled avg×0.7/×1.3 as the display truth when present
    // (commercial types' comparable pages run 4-6x shorter than the pooled
    // SERP average). Descriptive only — the score does not read it.
    wordCountBand: brief.word_count_band ? {
      min: brief.word_count_band.min || 0,
      max: brief.word_count_band.max || 0,
      source: brief.word_count_band.source || '',
      basis: brief.word_count_band.basis || '',
    } : null,
    // Engine Phase 6: structural averages over type-matched ranking pages —
    // calibration evidence alongside (never replacing) the pooled stats.
    matchedStats: brief.matched_stats ? {
      sampleSize: brief.matched_stats.sample_size || 0,
      lowSample: brief.matched_stats.low_sample || false,
      avgWordCount: brief.matched_stats.avg_word_count || 0,
      avgH2Count: brief.matched_stats.avg_h2_count || 0,
      avgH3Count: brief.matched_stats.avg_h3_count || 0,
      avgImages: brief.matched_stats.avg_images || 0,
      avgLists: brief.matched_stats.avg_lists || 0,
      avgTables: brief.matched_stats.avg_tables || 0,
      avgFAQs: brief.matched_stats.avg_faqs || 0,
      avgParagraphs: brief.matched_stats.avg_paragraphs || 0,
    } : null,
    // P0.2: the intent-mismatch advisory (declared type vs SERP intent) —
    // structured, user-appropriate wording from the engine.
    intentMismatch: brief.intent_mismatch || '',
    // P0.2: the engine grades which brief components shipped fully vs
    // degraded (an LLM step failing non-fatally leaves its component empty).
    // Never curated before — the editor could not distinguish a complete
    // brief from a silently thin one.
    completeness: brief.completeness ? {
      score: brief.completeness.score || 0,
      isComplete: brief.completeness.is_complete || false,
      degraded: brief.completeness.degraded || [],
    } : null,
  };
}

// Curate AI format recommend data
function curateAiFormatData(raw) {
  if (!raw) return null;
  return {
    keyword: raw.keyword || '',
    recommendedFormat: raw.recommended_format || 'guide',
    formatConfidence: raw.format_confidence || 0,
    formatDistribution: raw.format_distribution || {},
    recommendedStructure: raw.recommended_structure ? {
      targetWordCount: raw.recommended_structure.target_word_count || null,
      targetSections: raw.recommended_structure.target_sections || null,
      targetSectionLength: raw.recommended_structure.target_section_length || null,
      suggestedHeadings: raw.recommended_structure.suggested_headings || [],
      mustIncludeElements: raw.recommended_structure.must_include_elements || [],
      frontLoadingGuidance: raw.recommended_structure.front_loading_guidance || '',
    } : null,
    nlpTerms: (raw.nlp_terms || []).map((t) => ({
      term: t.term,
      group: t.group || 'mention',
      benchmarkCount: t.benchmark_count || 0,
      position: t.position || 'any',
      proximityPartners: t.proximity_partners || [],
      volatile: t.volatile || false,
    })),
  };
}

// Map engine ai_analysis.citation_formats (snake_case) → camelCase (engine
// Phase 4). NOTE: these fields ride the ANALYZE response's ai_analysis — the
// /api/ai-format-recommend response never carries them, so they are attached
// to aiFormatData separately (same pattern as citationAppearance), NOT read
// inside curateAiFormatData.
function curateCitationFormats(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((c) => ({
    engine: c.engine || '',
    citedTotal: c.cited_total || 0,
    classified: c.classified || 0,
    counts: c.counts || {},
    matchedCount: c.matched_count || 0,
  }));
}

// Map engine citation_appearance (snake_case) → camelCase for the frontend.
function curateCitationAppearance(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((c) => ({
    domain: c.domain || '',
    appearances: c.appearances || 0,
    samples: c.samples || 0,
    rate: c.rate || 0,
    exampleUrls: c.example_urls || [],
  }));
}

// Curate recommended outline from engine
function curateRecommendedOutline(raw) {
  if (!raw) return null;
  return {
    h1: raw.h1 || '',
    sections: (raw.sections || []).map((s) => ({
      h2: s.h2 || '',
      rationale: s.rationale || '',
      children: (s.children || []).map((c) => ({
        h3: c.h3 || '',
        rationale: c.rationale || '',
      })),
    })),
  };
}

// Convert curated camelCase structure back to snake_case for engine
function structureToSnakeCase(structure) {
  if (!Array.isArray(structure)) return [];
  return structure.map((s) => ({
    id: s.id,
    name: s.name,
    priority: s.priority,
    words: s.words || [],
    prevalence: s.prevalence || '',
    paa_mapped: s.paaMapped || false,
    snippet_target: s.snippetTarget || false,
    source: s.source || '',
  }));
}

// Convert curated camelCase terms back to snake_case for engine
function termsToSnakeCase(terms) {
  if (!Array.isArray(terms)) return [];
  return terms.map((t) => ({
    term: t.term,
    score: t.score,
    centrality: t.centrality,
    type: t.type,
    layer: t.layer,
    section: t.section,
    uses: t.uses || [],
    cluster: t.cluster || '',
    source: t.source || '',
    gap_ref: t.gapRef || '',
    guidance: t.guidance || '',
    bm25: t.bm25 || 0,
    doc_freq: t.docFreq || 0,
    freq: t.freq || 0,
    volatile: t.volatile || false,
  }));
}

// ─── ASYNC ANALYZE CLIENT (Phase E) ────────────────────────────

// analyzeViaEngine submits an async analyze job and polls for the result,
// falling back to the synchronous /api/analyze when the engine predates
// /api/analyze/jobs (404/405 — safe in either deploy order). The async path
// frees the held connection during the ~3-4 min pipeline: a job queued behind
// the engine's concurrency cap waits in the engine's memory instead of
// burning a connection deadline (the burn-test 502 failure mode).
//
// Returns a fetch-Response-shaped object ({ ok, status, json, text }) so the
// call site's handling is identical for both paths.
// Asked once a second: a finished analysis waits half a second for us, not 2.5.
// The answer is a short row from the engine's memory.
const JOB_POLL_MS = Number(process.env.ENGINE_JOB_POLL_MS) || 1000;
// Sized WITH the engine's queue bound: ENGINE_MAX_QUEUED_ANALYZE (12) ÷ 4
// concurrent × 5-min worst-case run = 15 min worst-case tail wait. Raise the
// two together or tail jobs will outlive their poller.
const JOB_POLL_BUDGET_MS = 15 * 60 * 1000;

// AI Search audit D2: a whole run (every analyze attempt plus the steps after
// it) must end within 24 minutes, so a re-analysis credit reservation is
// always settled or refunded before the 30-minute orphan sweep could refund
// it on its own. RUN_TAIL_MS is kept back for the format/outline calls (95 s
// at most, in parallel) and the final writes.
const RUN_BUDGET_MS = 24 * 60 * 1000;
const RUN_TAIL_MS = 2 * 60 * 1000;
// D2: a retry that cannot get at least this much time is not started.
const MIN_ATTEMPT_MS = 5 * 60 * 1000;

// An engine call timeout that never runs past `until` (a ms timestamp).
function boundedTimeout(ms, until) {
  if (!until) return ms;
  return Math.max(1000, Math.min(ms, until - Date.now()));
}

// AI Search re-trace N-A7: an engine call made for a run ends at its timeout
// or as soon as the run loses its row (`runSignal` aborts), whichever is first.
// engineFetch uses a caller signal instead of its own timeout, so both go in.
function engineCallOpts(timeoutMs, runSignal) {
  return runSignal
    ? { timeoutMs, signal: AbortSignal.any([runSignal, AbortSignal.timeout(timeoutMs)]) }
    : { timeoutMs };
}

// N-A7: a wait that ends early when the run loses its row.
function sleepUnlessAborted(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

const RUN_LOST_RESPONSE = { ok: false, status: 499, text: async () => 'analysis run lost its row (swept or superseded)' };

// `deadline` (ms timestamp, optional): D2, the poll loop never outlives the
// run budget. The result carries `deduped` (A15): the submit joined a job
// another request had already started, whose cost that request records.
// `signal` (optional, N-A7): the run lost its row, so polling stops.
async function analyzeViaEngine(analyzeBody, preset, { deadline, signal } = {}) {
  if (signal && signal.aborted) return RUN_LOST_RESPONSE;
  const submitRes = await engineFetch('/api/analyze/jobs', {
    body: analyzeBody,
    preset,
    ...engineCallOpts(boundedTimeout(30000, deadline), signal),
  });
  if (submitRes.status === 404 || submitRes.status === 405) {
    // Old engine without the jobs API — synchronous fallback.
    return engineFetch('/api/analyze', { body: analyzeBody, preset, ...engineCallOpts(boundedTimeout(330000, deadline), signal) });
  }
  if (!submitRes.ok) {
    return submitRes; // shed (503 queue full) etc. — caller reads status/text
  }
  const submit = await submitRes.json();
  const jobId = submit.job_id;
  if (!jobId) {
    return { ok: false, status: 502, text: async () => 'engine job submit returned no job_id' };
  }
  const deduped = submit.deduped === true;

  const pollUntil = Math.min(Date.now() + JOB_POLL_BUDGET_MS, deadline || Infinity);
  // A submit that is already done (engine cache hit) resolves on the first
  // poll; skip the initial sleep for it.
  let sleepFirst = submit.status !== 'done';
  while (Date.now() < pollUntil) {
    if (sleepFirst) {
      await sleepUnlessAborted(Math.min(JOB_POLL_MS, pollUntil - Date.now()), signal);
    }
    sleepFirst = true;
    // AI Search re-trace N-A7: the run lost its row (swept or superseded).
    // Nothing it gets from here on can be written, so stop polling now.
    if (signal && signal.aborted) return RUN_LOST_RESPONSE;
    let pollRes;
    try {
      pollRes = await engineFetch(`/api/analyze/jobs/${jobId}`, { method: 'GET', ...engineCallOpts(boundedTimeout(30000, pollUntil), signal) });
    } catch {
      continue; // transient network blip — keep polling until the budget ends
    }
    if (pollRes.status === 404) {
      // Job lost to an engine restart — surface as a failed analysis (the
      // user-facing retry path resubmits from scratch).
      return { ok: false, status: 502, text: async () => 'engine analyze job lost (engine restarted); retry the analysis' };
    }
    if (!pollRes.ok) continue;
    const job = await pollRes.json();
    if (job.status === 'done') {
      return { ok: true, status: 200, json: async () => job.result, deduped };
    }
    if (job.status === 'failed') {
      return { ok: false, status: 502, text: async () => job.error || 'analyze job failed' };
    }
    // queued/running — keep polling
  }
  return { ok: false, status: 504, text: async () => 'engine analyze job did not finish within the polling budget' };
}

// ─── TRANSIENT-FAILURE RETRY (Phase 1: writing never waits on infra) ──
// The real production analysis failures are transient: engine LLM-step timeouts
// (502 "context deadline exceeded"), fetch/abort timeouts, and connection blips
// ("fetch failed"). Retry those a couple of times INSIDE the single runAnalysis
// attempt (which is paid for only on success — see the settle below), so a hiccup
// doesn't surface to the writer as a hard "failed".
//
// Two predicates, deliberately different:
//  - isRetryableEngineError → drives the AUTO-retry loop. Narrow: only failures
//    a fresh resubmit is likely to clear. NOT engine 502 broadly (the engine
//    also 502s on "could not crawl", a content problem a retry can't fix).
//  - isTransientEngineError → drives the `transient:` marker (→ free manual
//    retry). Broader: adds the "we already waited / engine bounced" cases
//    (job lost, polling budget) that shouldn't auto-retry but aren't the user's
//    fault either.
function isRetryableEngineError(message) {
  if (!message) return false;
  const m = String(message).toLowerCase();
  return (
    m.includes('context deadline exceeded') ||
    m.includes('aborted due to timeout') ||
    m.includes('timeouterror') || m.includes('aborterror') ||
    m.includes('fetch failed') ||
    m.includes('econnrefused') || m.includes('econnreset') || m.includes('etimedout') ||
    m.includes('socket hang up')
  );
}

// QA B40: "transient" (free manual retry) now means SERVER-SIDE, not just
// "timed out". Provider auth/credential failures (an OpenRouter 401), rate
// limits and any engine/provider 5xx are our problem, not the customer's —
// they used to fall through to the paid /reanalyze. The classification lives
// in services/analysisErrors so the stored code, the copy and this predicate
// can never disagree.
function isTransientEngineError(message) {
  if (!message) return false;
  return ANALYSIS_ERROR_CODES[classifyAnalysisFailure(message)].retryFree;
}

const ANALYZE_MAX_RETRIES = 2;
// Read per-call (not at module load) so tests can zero the backoff.
function analyzeRetryBackoffMs(attempt) {
  const override = process.env.ANALYZE_RETRY_BACKOFF_MS;
  if (override != null && override !== '') return Number(override);
  return [5000, 15000][attempt] ?? 15000;
}

// Wraps analyzeViaEngine with transient-failure retries. Returns a successful
// (ok) engine response, or throws the last error for the caller's failed-state
// handler. Never double-bills: runAnalysis settles its one reservation only
// after a complete success (AI Search audit D2).
async function analyzeWithRetry(analyzeBody, preset, meta = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= ANALYZE_MAX_RETRIES; attempt++) {
    try {
      const res = await analyzeViaEngine(analyzeBody, preset, { deadline: meta.deadline, signal: meta.signal });
      if (res.ok) {
        // Phase 7.3 metric: a transient failure that a retry rescued (attempt>0
        // means at least one prior try failed). Fire-and-forget, never blocks.
        if (attempt > 0) recordObservation('analysis_recovered', { attempts: attempt, workspaceNumber: meta.workspaceNumber, contentNumber: meta.contentNumber }, meta.userId);
        return res;
      }
      const body = await res.text();
      lastErr = new Error(`Engine returned ${res.status}: ${body}`);
    } catch (e) {
      lastErr = e;
    }
    // AI Search re-trace N-A7: a run that lost its row never retries.
    if (meta.signal && meta.signal.aborted) break;
    if (attempt < ANALYZE_MAX_RETRIES && isRetryableEngineError(lastErr.message)) {
      const wait = analyzeRetryBackoffMs(attempt);
      // AI Search audit D2: never start an attempt the run budget cannot fit.
      if (meta.deadline && meta.deadline - Date.now() - wait < MIN_ATTEMPT_MS) {
        console.warn(`[analysis] not retrying analyze attempt ${attempt + 1}: the run budget is nearly used`);
        break;
      }
      console.warn(`[analysis] analyze attempt ${attempt + 1}/${ANALYZE_MAX_RETRIES + 1} failed: ${String(lastErr.message).slice(0, 140)} — retrying in ${wait}ms`);
      if (wait > 0) await sleepUnlessAborted(wait, meta.signal);
      if (meta.signal && meta.signal.aborted) break;
      continue;
    }
    break;
  }
  throw lastErr;
}

/**
 * Email the "analysis ready" notice. Best-effort; never throws.
 *
 * Sent at most ONCE per piece, on its first successful analysis. That is
 * enforced here, by an atomic claim on content.analysisReadyEmailedAt, rather
 * than by trusting the caller — the previous design keyed off a `firstRun` flag
 * threaded from whichever route started the run, so the wizard's step-1 fallback
 * (POST /analyze, which passes no opts) produced a genuine first analysis with
 * no email and no log line to explain it.
 *
 * Gates, in the order every other transactional email applies them:
 *   1. the system-wide kill switch (admin Settings),
 *   2. an address to send to,
 *   3. the recipient's own emailNotifications preference,
 *   4. a template that actually rendered,
 *   5. the exactly-once claim.
 * Every one of them logs a reason code; none returns silently.
 *
 * `orgId` drives the Phase 11 sender identity and the Invariant I1 base URL, so
 * a white-label agency's client gets their branding and their domain, not ours.
 */
async function emailAnalysisReady(content, userId, link, ws) {
  // Every gate below used to `return` silently, so "no email and no log" was
  // indistinguishable from "never called" — the exact ambiguity that made a
  // missing email un-diagnosable from the logs. Reason codes only: the
  // recipient address is deliberately absent from these lines.
  const skip = (reason) =>
    console.log(`[analysis] analysis_ready skipped (${reason}) for ${content._id}`);

  try {
    const { getSettings } = require('../services/systemSettingsService');
    if (getSettings().emailNotificationsEnabled === false) return skip('system kill switch');

    const User = require('../models/User');
    const recipient = await User.findById(userId).select('email profile preferences').lean();
    if (!recipient?.email) return skip('recipient has no address');
    if (recipient.preferences?.emailNotifications === false) return skip('user preference off');

    const orgId = ws?.organizationId || null;

    // Invariant I1: tenant-facing links use the org's custom domain when active.
    const baseUrl = await require('../services/domainService').resolveBaseUrl(orgId);

    const { htmlEscape, subjectSafe } = require('../utils/htmlEscape');
    const { applyCustomTemplate } = require('./emailPortalController');
    const { sendEmail } = require('../utils/emailService');

    // content.title and the workspace name are user-authored free text
    // substituted into an admin- or tenant-editable template. Escape at the
    // call site, as every other sender does — see utils/htmlEscape.
    const emailOptions = {
      to: recipient.email,
      orgId,
      data: {
        userName: htmlEscape(recipient.profile?.name || 'there'),
        contentTitle: htmlEscape(content.title || 'Untitled'),
        workspaceName: htmlEscape(ws?.name || 'your workspace'),
        editorUrl: htmlEscape(`${baseUrl}${link}`),
      },
    };
    await applyCustomTemplate('analysis_ready', emailOptions, orgId);
    // The subject embeds the escaped title; a Subject is plain text and must
    // read "“Alex's post” is ready", not "“Alex&#39;s post”".
    if (emailOptions.subject) emailOptions.subject = subjectSafe(emailOptions.subject);
    if (!emailOptions.subject || !emailOptions.html) return skip('template resolved empty');

    // Exactly-once, claimed ATOMICALLY and BEFORE the send. Two runs can be in
    // flight for one piece (POST /analyze 409s only on 'analyzing', so it will
    // happily start a second run over a 'pending' one), and both would see the
    // same never-analyzed state. Whoever wins this findOneAndUpdate sends; the
    // loser matches no document and stops here.
    const claimed = await Content.findOneAndUpdate(
      { _id: content._id, analysisReadyEmailedAt: null },
      { $set: { analysisReadyEmailedAt: new Date() } }
    );
    if (!claimed) return skip('already emailed');

    try {
      await sendEmail(emailOptions);
    } catch (sendErr) {
      // Release the claim: the send is best-effort, but a transport blip must
      // not permanently bar the author from ever being told.
      await Content.updateOne(
        { _id: content._id },
        { $set: { analysisReadyEmailedAt: null } }
      );
      throw sendErr;
    }
    console.log(`[analysis] analysis_ready email sent to ${recipient.email} for ${content._id}`);
  } catch (err) {
    console.error('[analysis] analysis_ready email failed (non-fatal):', err.message);
  }
}

// Best-effort in-app notification for an analysis outcome. NEVER throws — a
// notification hiccup must never affect the analysis (mirrors the outcome-
// snapshot block below). Recipient = the actor who triggered it (only the
// reScore path threads one via opts.bill.userId), falling back to the content
// creator. That fallback is exact for the initial auto-analysis (creator IS
// the triggerer); on a teammate's retry it notifies the creator, which is
// acceptable for v1 (see NOTIFICATION-SYSTEM-PLAN.md).
async function notifyAnalysisOutcome(content, opts, ready, wasNeverAnalyzed = false) {
  try {
    if (!content) return; // outer catch may fire before content is loaded
    const userId = opts?.bill?.userId || content.userId;
    if (!userId) return;
    // `name` and `organizationId` are here for the email path only — one lookup
    // rather than a second identical round-trip inside emailAnalysisReady.
    const ws = await Workspace.findById(content.workspaceId)
      .select('workspaceNumber name organizationId')
      .lean();
    if (!ws?.workspaceNumber) return;
    const link = `/workspace/${ws.workspaceNumber}/drafts/${content.contentNumber}`;
    const title = content.title || 'Untitled';
    if (ready) {
      await notificationService.emit({
        userId,
        type: 'analysis.ready',
        title: 'Your content editor is ready',
        body: `Analysis finished for “${title}”. Open it to start optimizing.`,
        link,
      });
      // Second channel, deliberately NOT inside notificationService.emit() —
      // the notification plan is explicit that email must not be bolted onto
      // the in-app write path. This is the same shape as every other
      // transactional email (webhook, credits, scan): same source event, its
      // own delivery, its own gates.
      //
      // ONLY a piece's first successful analysis emails. Re-analysing must stay
      // silent: an active writer re-scoring all day would otherwise collect
      // several messages a day, the fastest way to get the sending domain
      // filtered, which would take password resets down with it.
      //
      // "First" is decided from CONTENT STATE (`wasNeverAnalyzed`, captured
      // before this run wrote analyzedAt), not from which route started the run.
      // Two earlier attempts keyed off the caller and both leaked: `!opts.bill`
      // treated "don't charge" as "user didn't ask", and the `firstRun` flag was
      // only threaded by the two creation paths — so the wizard's step-1
      // fallback (POST /analyze, no opts) ran a genuine first analysis and
      // silently sent nothing. Anything that starts a first run now emails,
      // including routes nobody has written yet.
      //
      // emailAnalysisReady enforces at-most-once itself, so a double start
      // cannot double-send.
      if (wasNeverAnalyzed) await emailAnalysisReady(content, userId, link, ws);
    } else {
      await notificationService.emit({
        userId,
        type: 'analysis.failed',
        title: 'Analysis didn’t finish',
        body: `We couldn’t finish analyzing “${title}”. Open it to retry.`,
        link,
      });
    }
  } catch (err) {
    console.error('[analysis] notify failed (non-fatal):', err.message);
  }
}

// ─── RUN ANALYSIS (background) ─────────────────────────────────

// AI Search audit A5: a live run touches analysisHeartbeatAt every 30 s. The
// runtime sweeper (sweepStrandedAnalyses) fails a pending/analyzing row whose
// heartbeat is older than 3 minutes.
// (ANALYSIS_HEARTBEAT_MS is read at module load so the run tests can pin the
// N-A7 lost-row stop without waiting 30 s.)
const HEARTBEAT_MS = Number(process.env.ANALYSIS_HEARTBEAT_MS) || 30 * 1000;
const STALE_RUN_MS = 3 * 60 * 1000;

// AI Search audit A2: the filter that names one run. A row never claimed (or
// claimed before run ids existed) reads '' or has no field at all.
function runIdFilter(runId) {
  return runId ? { analysisRunId: runId } : { analysisRunId: { $in: [null, ''] } };
}

const isInProgress = (content) => !!content && IN_PROGRESS.includes(content.analysisStatus);
// C4 firstAnalysisFree / D1: an article that never reached `ready`.
const hasBeenAnalysed = (content) => !!content && (!!content.analyzedAt || content.analysisStatus === 'ready');
const hasKeywords = (content) => Array.isArray(content.targetKeywords)
  && content.targetKeywords.some((k) => String(k || '').trim() !== '');

/**
 * AI Search audit A2/C3: the ONE way an analysis run starts (POST analyze,
 * reanalyze, retry-analysis, the free fallthrough, and contentController's
 * creation-time start). Atomically moves a row that is not pending/analyzing,
 * and is still in the run state the caller read (same analysisRunId), to
 * `pending` under a new run id. Returns the run id, or null when another run
 * got there first or the route conditions no longer hold.
 */
async function claimAnalysisRun(content, { conditions = {}, creditTxId = '', auditQuota = null, freeRetryAt = null } = {}) {
  const runId = crypto.randomUUID();
  const now = new Date();
  // Pricing launch A4 (D8): a claim that requires a never-analysed row is a
  // free first attempt (POST /analyze, the free fallthrough, and
  // contentController's creation-time starts). It is counted in the same
  // write and refused once 3 were used.
  const firstAttempt = !freeRetryAt && Object.prototype.hasOwnProperty.call(conditions, 'analyzedAt') && conditions.analyzedAt === null;
  const inc = {
    ...(freeRetryAt ? freeRetryLifetimeInc() : {}), // A4 (D7): lifetime free retries
    ...(firstAttempt ? { analysisFirstAttempts: 1 } : {}),
  };
  const claimed = await Content.findOneAndUpdate(
    {
      _id: content._id, analysisStatus: { $nin: [...IN_PROGRESS] }, ...runIdFilter(content.analysisRunId), ...conditions,
      ...(firstAttempt ? firstAttemptCapFilter() : {}),
    },
    {
      // QA R9 item 2 (G7): a free retry records its start, in the same write.
      ...(freeRetryAt ? { $push: freeRetryLogPush(freeRetryAt) } : {}),
      ...(Object.keys(inc).length > 0 ? { $inc: inc } : {}),
      $set: {
        analysisStatus: 'pending',
        analysisRunId: runId,
        analysisStartedAt: now,
        analysisHeartbeatAt: now,
        analysisInputs: analysisInputsOf(content),
        analysisError: '',
        analysisErrorCode: '',
        analysisCreditTxId: creditTxId || '',
        // AI Search re-trace A3: the audit a paid run counted at this claim,
        // so the stranded-run sweep can give it back too.
        analysisAuditQuota: storedAuditQuota(auditQuota),
      },
    },
  );
  return claimed ? runId : null;
}

// AI Search re-trace A3: the requireQuota counter fields decrementQuota needs
// (ids as strings), or null.
function storedAuditQuota(q) {
  if (!q || !q.counterKey) return null;
  const id = (v) => (v == null || v === '' ? null : String(v));
  return {
    counterKey: q.counterKey,
    orgId: id(q.orgId),
    userId: id(q.userId),
    period: q.period || null,
    isUserLevel: !!q.isUserLevel,
    workspaceId: id(q.workspaceId),
    workspacePeriod: q.workspacePeriod || null,
  };
}

/**
 * AI Search re-trace A3: count a paid re-analysis's audit as its run is
 * claimed (it used to be counted at completion, so N parallel paid runs all
 * passed a one-left allowance). `quota` is req.tierQuota from the rq gate,
 * which stays as the fast pre-check. Never throws. Returns the quota it
 * counted (stored on the claim, given back when the run does not deliver), or
 * null when nothing was counted.
 */
async function countAudit(quota) {
  if (!quota || !quota.counterKey) return null;
  try {
    await tierService.incrementQuota(quota);
    return quota;
  } catch (e) {
    console.error('[analysis] audit count failed (non-fatal):', e && e.message);
    return null;
  }
}

/** A3: give back an audit countAudit counted. Never throws. */
async function giveBackAudit(quota, why, contentId) {
  if (!quota || !quota.counterKey) return false;
  try {
    await tierService.decrementQuota(quota);
    console.log(`[analysis] re-analysis audit given back (${why}) for ${contentId}`);
    return true;
  } catch (e) {
    console.error(`[analysis] audit give-back failed (${why}) for ${contentId}:`, e && e.message);
    return false;
  }
}

/**
 * AI Search re-trace N-A5: a free RETRY claims only the inputs it read
 * (D4), so a keyword or settings PUT that lands between the route's read and
 * the claim cannot buy a free analysis of a different topic. A field the row
 * predates reads as its schema default, so a missing field matches that too.
 */
function claimedInputsFilter(content) {
  const orDefault = (v, def) => {
    const s = v == null ? '' : String(v);
    if (s !== '' && s !== def) return s;
    return { $in: def === '' ? [null, ''] : [null, '', def] };
  };
  return {
    targetKeywords: Array.from(content.targetKeywords || []).map((k) => String(k)),
    country: orDefault(content.country, ''),
    language: orDefault(content.language, 'en'),
    contentType: orDefault(content.contentType, ''),
  };
}

// AI Search re-trace N-A3: a settle or refund that fails is tried twice more
// (after about 2 s, then 10 s) before it is logged and left to the credit
// orphan sweep, which runs only at boot and at 3 AM (so a blip used to hold
// a writer's credits for up to a day, or refund a delivered run). Read per
// call so tests can zero the backoff.
function creditRetryBackoffMs(attempt) {
  const override = process.env.CREDIT_RETRY_BACKOFF_MS;
  if (override != null && override !== '') return Number(override);
  return [2000, 10000][attempt] ?? 10000;
}
const CREDIT_ATTEMPTS = 3;

/** N-A3: run a credit-store call with retries. Never throws; true when it went through. */
async function withCreditRetry(label, fn) {
  for (let attempt = 0; attempt < CREDIT_ATTEMPTS; attempt++) {
    try {
      await fn();
      return true;
    } catch (e) {
      const last = attempt === CREDIT_ATTEMPTS - 1;
      if (last) {
        console.error(`[analysis] ${label} failed (attempt ${attempt + 1}/${CREDIT_ATTEMPTS}); the credit orphan sweep releases it:`, e && e.message);
        return false;
      }
      console.warn(`[analysis] ${label} failed (attempt ${attempt + 1}/${CREDIT_ATTEMPTS}), retrying:`, e && e.message);
      const wait = creditRetryBackoffMs(attempt);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
  }
  return false;
}

/**
 * N-A3: refund a reservation off the request path (retried in the
 * background, never awaited by a route handler). Returns the promise for
 * background callers that want to wait.
 */
function refundInBackground(txId, label) {
  if (!txId) return Promise.resolve(false);
  return withCreditRetry(label, () => creditService.refund(txId));
}

// AI Search audit A9: the org a workspace bills to, resolved exactly as the
// credit and quota gates do (a legacy workspace without organizationId falls
// back to its owner's personal org). Shared with creditGate.
async function orgIdForWorkspace(ws) {
  if (!ws) return null;
  if (ws.organizationId) return ws.organizationId;
  if (!ws.userId) return null; // no owner to fall back to
  return resolveOrgId(ws);
}

// AI Search audit A1/D3: did the AI search part fail on our or a provider's
// side? `no_conversations` with every engine `empty` is a real result (no
// engine had an answer), not a failure.
const AI_SEARCH_FAILED = ['failed', 'timeout', 'engines_unavailable'];
// The format part produced no data (no cited, crawlable sources): a result,
// not a failure, so it neither degrades the run nor keeps an older format.
const NO_FORMAT_DATA = Object.freeze({ noFormatData: true });
// Pricing launch A2: the format part was not asked for (the run reuses the
// stored AI answers and their format data).
const REUSED_FORMAT = Object.freeze({ reused: true });

// Pricing launch A6: discover's billed vendor calls (Serper searches, the
// DataForSEO volume task) as ledger rows (services/engineDataCosts, shared
// with the drift sweep). Best effort, never throws. An older engine sends no
// data_costs and records nothing.
function recordDiscoverDataCosts(discoverData, { orgId, tier, content }) {
  return engineDataCosts.recordDiscoverDataCosts(discoverData, {
    action: 'analyze', orgId, workspaceId: content.workspaceId, tier,
    metadata: { contentId: content._id?.toString() },
  });
}
const ENGINE_FAILED = ['error', 'rate_limited', 'timeout'];
const AI_SEARCH_STATUSES = ['ok', 'no_conversations', 'engines_unavailable', 'failed', 'timeout'];
const CONVERSATION_SURFACES = ['ai_mode', 'ai_overview'];

// C1 rows only (known engine names and statuses), as the editor expects.
const engineStatuses = (data) => cleanEngineStatuses(data.ai_engine_status);

function aiSearchDegraded(data) {
  if (AI_SEARCH_FAILED.includes(data.ai_answer_analysis_status)) return true;
  // An `ok` run with one engine down still has real phrases: it is stored and
  // billed as usual, and the editor names the engine that did not answer.
  // Treating it as failed threw the new data away on a first analysis and
  // made every re-analysis free while any one provider was down (re-trace
  // N-E1). Only an EMPTY result that an engine failure may explain degrades.
  if (data.ai_answer_analysis_status !== 'no_conversations') return false;
  return (Array.isArray(data.ai_engine_status) ? data.ai_engine_status : [])
    .some((e) => e && ENGINE_FAILED.includes(e.status));
}

// C2 aiSearchState / B6: what the engine said about the AI search part, with
// backend-owned copy. An engine older than the status field gets the status
// derived from the data, as the read path always did.
function aiSearchStateOf(data, aiConversations, aiAnswerAnalysis, at) {
  let status = data.ai_answer_analysis_status;
  if (!AI_SEARCH_STATUSES.includes(status)) {
    const groups = aiAnswerAnalysis && Array.isArray(aiAnswerAnalysis.query_groups) ? aiAnswerAnalysis.query_groups : [];
    if (groups.length > 0) status = 'ok';
    else status = aiConversations.length > 0 ? 'failed' : 'no_conversations';
  }
  return { status, reason: aiSearchReason(status), engines: engineStatuses(data), at };
}

// D3: does the last ready run analyse the same inputs as this run, so that a
// failed part may keep its earlier value? Legacy rows compare the keyword.
function previousRunMatches(content, inputs) {
  if (!hasBeenAnalysed(content)) return false;
  if (content.analyzedInputs) return sameAnalysisInputs(inputs, content.analyzedInputs);
  return analysedInputsMatch(content);
}

// D2/A8: finalise a re-analysis reservation. AI Search re-trace N-A3: tried
// three times with a short backoff. A settle that still fails is logged and
// never touches the delivered analysis.
async function settleReservation(bill, contentId) {
  const ok = await withCreditRetry(`re-score settle for ${contentId}`, () => creditService.settle(bill.txId, bill.amount));
  if (ok) console.log(`[analysis] re-score settled ${bill.amount} for ${contentId}`);
  return ok;
}

async function runAnalysis(contentId, opts = {}) {
  // Hoisted so the outer catch can address a failure notification. `const`
  // inside the try would be out of scope there.
  let content = null;
  let inputs = null;
  let runId = opts.runId || '';
  let heartbeat = null;
  // AI Search audit D2: the paid run's reservation (reanalyze made it before
  // claiming the run). Settled on a complete result; refunded on failure, a
  // degraded result, supersession or deletion. Exactly one of the two.
  const bill = opts.bill || null;
  let reservationOpen = !!(bill && bill.txId);
  const releaseReservation = async (why) => {
    if (!reservationOpen) return;
    reservationOpen = false;
    // AI Search re-trace N-A3: retried with a short backoff before logging.
    if (await refundInBackground(bill.txId, `re-score refund (${why}) for ${contentId}`)) {
      console.log(`[analysis] re-score reservation refunded (${why}) for ${contentId}`);
    }
  };
  // AI Search re-trace A3: the audit a paid run counted at its claim
  // (opts.quota, also stored on the row as analysisAuditQuota). Kept on a
  // complete result; given back exactly once on every other end.
  const auditQuota = opts.quota && opts.quota.counterKey ? opts.quota : null;
  let auditOpen = !!auditQuota;
  // This run's own terminal write matched (it cleared analysisAuditQuota in
  // the same write), or the row is gone: the audit is this run's to return.
  const giveBackOwnAudit = async (why) => {
    if (!auditOpen) return;
    auditOpen = false;
    await giveBackAudit(auditQuota, why, contentId);
  };
  // The run lost the row (swept, superseded, deleted). The stranded-run sweep
  // gives the audit back itself when it wins the row and clears the field,
  // so the run returns it only when the row still holds this run's audit
  // (cleared here atomically) or no longer exists.
  const giveBackLostAudit = async (why) => {
    if (!auditOpen) return;
    auditOpen = false;
    try {
      const held = await Content.findOneAndUpdate(
        { _id: contentId, ...runIdFilter(runId), analysisAuditQuota: { $ne: null } },
        { $set: { analysisAuditQuota: null } },
      );
      if (!held && (await Content.exists({ _id: contentId }))) return; // the sweep returned it
    } catch (e) {
      console.error(`[analysis] audit release check failed (${why}) for ${contentId}:`, e && e.message);
      return; // unknown: leave it to the sweep rather than risk a second give-back
    }
    await giveBackAudit(auditQuota, why, contentId);
  };
  // A run that ends without a complete result: refund and give the audit back.
  const releaseRun = async (why, ownWrite) => {
    await releaseReservation(why);
    if (ownWrite) await giveBackOwnAudit(why);
    else await giveBackLostAudit(why);
  };
  // AI Search audit A2: every write this run makes names the run and needs
  // the row to be still in progress, so a superseded, swept or deleted run
  // writes nothing (and a delivered `ready` can never be flipped, A8).
  const runFilter = () => ({ _id: contentId, ...runIdFilter(runId), analysisStatus: { $in: [...IN_PROGRESS] } });
  const writeRun = (set) => Content.findOneAndUpdate(runFilter(), { $set: set }, { new: true });
  // AI Search re-trace N-A7: aborted when a heartbeat finds the row no longer
  // this run's (swept or superseded). It stops the engine polling, the retry
  // waits and the tail calls, and the run then releases what it holds.
  const lost = new AbortController();
  let rowSettled = false; // a terminal write of this run matched: stop watching
  const stopHeartbeat = () => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
  };
  // Every terminal write goes through here, so the heartbeat stops with it.
  const endRun = async (set) => {
    const wrote = await writeRun(set);
    if (wrote) {
      rowSettled = true;
      stopHeartbeat();
    }
    return wrote;
  };
  const stopIfLost = async (where) => {
    if (!lost.signal.aborted) return false;
    console.warn(`[analysis] run for ${contentId} lost its row (${where}); stopped without writing`);
    await releaseRun('lost the row', false);
    return true;
  };
  try {
    content = await Content.findById(contentId);
    if (!content) {
      await releaseReservation('content deleted');
      await giveBackOwnAudit('content deleted'); // no row, so no sweep can return it
      return;
    }
    // A run started without a claim (an older caller) adopts the row's id.
    if (!opts.runId) runId = content.analysisRunId || '';

    // Read BEFORE this run writes analyzedAt further down — by the time the
    // outcome is notified, every run looks like it has been analyzed. This is
    // what makes "first analysis" a property of the piece rather than of the
    // route that happened to start it. A failed first attempt leaves analyzedAt
    // unset, so the retry that finally succeeds still counts as the first.
    const wasNeverAnalyzed = !content.analyzedAt;
    // D4: what this run analyses (stored as analysisInputs / analyzedInputs).
    inputs = analysisInputsOf(content);

    // D2: the whole run, counted from its claim, ends within RUN_BUDGET_MS.
    const claimedAt = content.analysisStartedAt ? new Date(content.analysisStartedAt).getTime() : NaN;
    const runDeadline = (Number.isFinite(claimedAt) ? Math.min(claimedAt, Date.now()) : Date.now()) + RUN_BUDGET_MS;

    // A5: prove the run is alive until it ends (cleared in finally). Does not
    // move updatedAt: the article list sorts by it as "last edited".
    heartbeat = setInterval(() => {
      Content.updateOne(runFilter(), { $set: { analysisHeartbeatAt: new Date() } }, { timestamps: false })
        .then((r) => {
          // AI Search re-trace N-A7: the heartbeat matched nothing, so the
          // sweep failed this run or a newer run owns the row. Stop the run.
          if (!rowSettled && !lost.signal.aborted && r && r.matchedCount === 0) {
            console.warn(`[analysis] heartbeat for ${contentId} matched nothing: the run lost its row; stopping it`);
            stopHeartbeat();
            lost.abort();
          }
        })
        .catch((e) => console.warn(`[analysis] heartbeat failed for ${contentId}:`, e && e.message));
    }, HEARTBEAT_MS);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();

    const keywords = content.targetKeywords;
    if (!keywords || keywords.length === 0) {
      // Not a failure — there's simply nothing to analyze yet. Leave it idle so
      // the editor shows "not analyzed" instead of a scary error. The trigger /
      // reanalyze routes 400 before this; this is the defensive fallback.
      const wrote = await endRun({ analysisStatus: 'idle', analysisError: '', analysisErrorCode: '', analysisCreditTxId: '', analysisAuditQuota: null });
      await releaseRun('no keyword', !!wrote);
      return;
    }

    const started = await writeRun({
      analysisStatus: 'analyzing',
      analysisError: '',
      analysisErrorCode: '',
      analysisHeartbeatAt: new Date(),
      analysisInputs: inputs,
    });
    if (!started) {
      console.log(`[analysis] run for ${contentId} was superseded before it started`);
      await releaseRun('superseded', false);
      return;
    }

    // Phase 4: resolve the org tier once → model preset for the engine pipeline
    // (Free → "budget" = flash-lite everywhere; paid → base). Reused below for
    // the analyze/outline/format preset and for tagging the cost-ledger rows.
    // AI Search audit A9: with the personal-org fallback the gates use, so a
    // legacy workspace is not given the paid preset or untagged ledger rows.
    let orgId = null;
    let tier = '';
    let workspaceNumber; // AI Search re-trace N-A9: for the analysis_recovered telemetry
    try {
      const ws = await Workspace.findById(content.workspaceId).select('organizationId userId workspaceNumber').lean();
      workspaceNumber = ws?.workspaceNumber;
      orgId = await orgIdForWorkspace(ws);
      if (orgId) {
        const resolved = await tierService.getOrgTierConfig(orgId);
        tier = resolved?.tier || '';
      }
    } catch { /* best-effort — model selection falls back to base */ }
    const preset = tierToPreset(tier);

    // Issue 2 (A4): resolve the content's market + language into provider locale
    // params (gl/hl for Serper, location_code/language_code for DataForSEO) and
    // forward them on every engine call below: /api/discover, /api/analyze,
    // /api/recommend-outline (A12) and, when the engine did not send ai_format,
    // /api/ai-format-recommend (AI Search audit E7). Empty country/language
    // falls back to US/English — byte-identical to pre-locale behavior.
    const locale = resolveLocale(content.country, content.language);
    const localeBody = {
      gl: locale.gl,
      hl: locale.hl,
      location_code: locale.locationCode,
      language_code: locale.languageCode,
    };

    // Pricing launch A2/A4: what this run reuses from the last one (a delta
    // re-score or a partial free retry). null = a full run.
    const reuse = opts.reuse && (opts.reuse.ai || opts.reuse.volumes) ? opts.reuse : null;
    if (reuse) console.log(`[analysis] ${contentId}: reusing ${[reuse.ai && 'AI answers', reuse.volumes && 'volumes'].filter(Boolean).join(' and ')} from the last analysis`);

    // Step 1: Discover (SERP data, related searches, PAA, volumes)
    let discoverData = {};
    let discoverOk = false; // AI Search audit D3: the `discover` part
    // A2 review: the stored volumes are dated no later than this ask.
    const discoverAskedAt = new Date();
    try {
      const discoverRes = await engineFetch('/api/discover', {
        // A2: skip_volumes when the stored volumes are reused.
        body: { keywords, ...localeBody, ...analysisDelta.deltaDiscoverFields(reuse) },
        ...engineCallOpts(60000, lost.signal),
      });
      if (discoverRes.ok) {
        discoverData = (await discoverRes.json()) || {};
        discoverOk = true;
        recordDiscoverDataCosts(discoverData, { orgId, tier, content });
        // A2: the stored keyword and related-search volumes stand in for the
        // volume task discover skipped.
        if (reuse && reuse.volumes) discoverData = analysisDelta.withStoredVolumes(discoverData, content);
      } else {
        console.error(`[analysis] discover returned ${discoverRes.status}`);
        // A6 review: the searches billed before the failure are on the error body.
        recordDiscoverDataCosts(await engineDataCosts.errorBodyOf(discoverRes), { orgId, tier, content });
      }
    } catch (err) {
      console.error('[analysis] discover failed:', err.message);
    }
    // AI Search re-trace N-A7: no analyze for a run that lost its row.
    if (await stopIfLost('after discover')) return;

    // Extract selected URLs from discover candidates to feed into analyze (cap at 5)
    const candidates = Array.isArray(discoverData.candidates) ? discoverData.candidates : [];
    const selectedUrls = candidates.filter((c) => c.selected).map((c) => c.url).slice(0, 5);

    // Step 2: Analyze (full pipeline)
    let contentBrief = {};
    let competitorPages = [];
    let analyzeData = {};
    try {
      // A2: ai_search "skip", known_volumes and volume_mode "cache_only" on a
      // delta run (an older engine ignores them and runs in full).
      const analyzeBody = { keywords, ...localeBody, ...analysisDelta.deltaAnalyzeFields(reuse, content) };
      if (selectedUrls.length > 0) {
        analyzeBody.selected_urls = selectedUrls;
      }
      // Declared page type (wizard "Content Type" step) → engine lens on the
      // structure + guidance prompts. Absent/serp-based = engine default; the
      // engine normalizes and warns on unknown values, so forward verbatim.
      if (content.contentType) {
        analyzeBody.content_type = content.contentType;
      }
      // Explicit re-analysis must produce FRESH data: refresh bypasses the
      // engine's analyze-cache read (the run still updates the cache).
      if (opts.refresh) {
        analyzeBody.refresh = true;
      }
      // preset (if any) is merged into the body by engineFetch — the engine
      // reads the body `preset` field, not the X-Model-Preset header.
      // Phase E: async submit + poll, with sync fallback for old engines.
      // Phase 1: retry transient failures (timeout / blip / 502 deadline) inside
      // this single attempt before ever surfacing a "failed" state.
      // D2: the attempts share the run budget, minus the tail kept for the
      // format/outline calls and the writes.
      const analyzeRes = await analyzeWithRetry(analyzeBody, preset, {
        userId: content.userId,
        workspaceNumber,
        contentNumber: content.contentNumber,
        deadline: runDeadline - RUN_TAIL_MS,
        signal: lost.signal, // N-A7
      });
      if (analyzeRes.ok) {
        analyzeData = (await analyzeRes.json()) || {};
        contentBrief = analyzeData.content_brief || {};
        competitorPages = Array.isArray(analyzeData.competitor_pages) ? analyzeData.competitor_pages : [];

        // AI cost ledger (Phase 1): the Go engine returns a per-LLM-call
        // breakdown as pipeline_steps (step, model, prompt/completion tokens).
        // Record one row per call with the real model id + tokens. The engine
        // sends NO per-call cost (it has no pricing table), so each row is
        // priced from the backend model registry — a backend-ESTIMATED COGS,
        // not the engine's actual OpenRouter-billed amount. The `s.cost > 0`
        // override below is honored only if a future engine build starts
        // sending a cost. Fallback: pipeline_cost is a dormant aggregate path
        // for a hypothetical build that emits a lump cost but no steps; the
        // current engine emits neither, so that branch stays inert.
        try {
          // Engine cache hit (Phase D): the payload's pipeline_steps are the
          // ORIGINAL run's — that cost was recorded when the cache filled.
          // AI Search audit A15: same for a job this submit was deduplicated
          // onto (`deduped: true`): the request that started it records it.
          // Re-recording either would double-count COGS in the ledger.
          const reused = analyzeData.cache_hit === true || analyzeRes.deduped === true;
          const steps = reused
            ? []
            : (Array.isArray(analyzeData.pipeline_steps) ? analyzeData.pipeline_steps : []);
          const pipelineCost = reused ? 0 : (Number(contentBrief.pipeline_cost) || 0);
          if (steps.length > 0 || pipelineCost > 0) {
            // orgId + tier resolved once at the top of runAnalysis (Phase 4).
            const base = {
              action: 'analyze',
              organizationId: orgId,
              workspaceId: content.workspaceId,
              tier,
            };
            if (steps.length > 0) {
              for (const s of steps) {
                // Trust the engine's cost only when it actually priced the call
                // (its own table can miss a model → cost 0). Otherwise leave the
                // override off so registry token pricing + unknownModel apply.
                // LEDGER-FEES: steps named "data:<vendor>" (data:serper,
                // data:dataforseo_volume, data:scrappey; pricing launch A6) and
                // the LLM Scraper's "ai_search:gemini" rows with model
                // dataforseo/llm_scraper/gemini are vendor fees, booked here
                // through costUsdOverride. Convert to `fees: [{ vendor, kind,
                // units, unitUsd, usd }]` (contract K7) at integration.
                const engineCost = Number(s.cost);
                costLedger.record({
                  ...base,
                  model: s.model,
                  tokensIn: s.prompt_tokens || 0,
                  tokensOut: s.completion_tokens || 0,
                  ...(Number.isFinite(engineCost) && engineCost > 0 && { costUsdOverride: engineCost }),
                  metadata: { contentId: content._id?.toString(), step: s.step },
                });
              }
            } else {
              costLedger.record({
                ...base,
                model: 'engine-pipeline',
                costUsdOverride: pipelineCost,
                metadata: { contentId: content._id?.toString(), keywords: keywords?.length || 0, aggregate: true },
              });
            }
          }
        } catch (e) {
          console.warn('[costLedger] analyze skipped:', e.message);
        }
      } else {
        const errBody = await analyzeRes.text();
        throw new Error(`Engine returned ${analyzeRes.status}: ${errBody}`);
      }
    } catch (err) {
      // AI Search re-trace N-A7: the analyze stopped because the run lost its
      // row. That is not a failure of this article: nothing is written.
      if (await stopIfLost('during analyze')) return;
      // QA B09: the raw engine error is for the logs only. The row stores a
      // stable code + friendly copy ('transient: ' prefixed when the retry is
      // free — see services/analysisErrors for the format).
      const failure = failureFields(err && err.message);
      console.error(`[analysis] analyze failed (${failure.analysisErrorCode}) for ${contentId}:`, err && err.message);
      // AI Search audit D4: a failure on our side gets a free retry, bound to
      // the inputs of this run. A customer-caused failure gets none.
      const retryFree = ANALYSIS_ERROR_CODES[failure.analysisErrorCode].retryFree;
      const wrote = await endRun({ ...failure, analysisCreditTxId: '', analysisAuditQuota: null, analysisRetryFreeInputs: retryFree ? inputs : null });
      await releaseRun('analysis failed', !!wrote);
      if (wrote) await notifyAnalysisOutcome(content, opts, false);
      return;
    }
    // N-A7: no tail calls for a run that lost its row.
    if (await stopIfLost('after analyze')) return;

    // AI conversations come from the analyze response (bare keyword + targeted prompts)
    const aiConversations = (Array.isArray(analyzeData.conversations) ? analyzeData.conversations : []).map((c) => ({
      engine: c.engine || '',
      prompt: c.prompt || '',
      answer: c.answer || '',
      citations: c.citations || [],
      // AI Search audit C1: which Google surface produced a google_aio row.
      ...(CONVERSATION_SURFACES.includes(c.surface) ? { surface: c.surface } : {}),
      // Per-fanout citations are intentionally not persisted here: the Rec 3
      // appearance-rate signal already aggregates them engine-side and is
      // delivered via aiFormatData.citationAppearance. Add `citations: f.citations`
      // here if a future feature needs per-fanout sources round-tripped.
      fanout_queries: (c.fanout_queries || []).map((f) => ({
        query: f.query || '',
        answer: f.answer || '',
        engine: f.engine || '',
      })),
    }));
    if (aiConversations.length > 0) {
      console.log(`[analysis] received ${aiConversations.length} AI conversations`);
    }

    // AI Answer Analysis (v2 citability) — pass through from engine
    const aiAnswerAnalysis = analyzeData.ai_answer_analysis || null;
    // Pricing launch A2: the engine ran no AI search because this run reuses
    // the stored answers. Only when the engine says so ("skipped"): an older
    // engine that ignored ai_search sent fresh answers, which are used.
    const aiReused = !!(reuse && reuse.ai) && analyzeData.ai_answer_analysis_status === 'skipped';
    if (aiAnswerAnalysis) {
      console.log(`[analysis] received AI answer analysis with ${(aiAnswerAnalysis.query_groups || []).length} query groups`);
    }
    // QA B84: the engine says why the analysis is missing. Logged here; the
    // status itself is stored as aiSearchState (AI Search audit B6).
    if (analyzeData.ai_answer_analysis_status && analyzeData.ai_answer_analysis_status !== 'ok' && !aiReused) {
      console.warn(`[analysis] AI answer analysis ${analyzeData.ai_answer_analysis_status}: ${analyzeData.ai_answer_analysis_reason || ''}`);
    }
    if (Array.isArray(analyzeData.warnings) && analyzeData.warnings.length > 0) {
      console.warn(`[analysis] engine warnings: ${analyzeData.warnings.join(' | ')}`);
    }

    // Per-URL crawl failures (SSRF block, timeout, 4xx, empty body). The engine
    // surfaces these so an operator can see WHY a requested competitor page is
    // missing from the benchmark (AI Search audit A13: the engine now sends
    // them). Shaped and capped, since it is engine text kept on the row.
    const crawlErrors = (Array.isArray(analyzeData.crawl_errors) ? analyzeData.crawl_errors : [])
      .map((e) => ({ url: String(e?.url || '').slice(0, 2048), reason: String(e?.reason || '').slice(0, 300) }))
      .filter((e) => e.url || e.reason)
      .slice(0, 50);
    if (crawlErrors.length > 0) {
      console.warn(
        `[analysis] ${crawlErrors.length} crawl error(s): ` +
          crawlErrors.map((e) => `${e.url} → ${e.reason}`).join('; ')
      );
    }

    // Steps 3+4: AI format + Recommend Outline in PARALLEL.
    // AI Search audit E7 (backend half), A6, B3: the analyze response carries
    // `ai_format`, the exact /api/ai-format-recommend object built from THIS
    // run's localized AI pass. Only an engine that did not send it gets the
    // separate call, now with the run's locale and preset and a timeout above
    // the engine's own 90 s budget.
    const engineAiFormat = analyzeData.ai_format && typeof analyzeData.ai_format === 'object' ? analyzeData.ai_format : null;
    // A current engine (it reports ai_engine_status) omits ai_format only when
    // this run's AI pass found no cited, crawlable sources. That is a result,
    // not a failure, and a second AI pass would find the same, so the
    // separate call is made only for an older engine.
    const engineIsCurrent = Array.isArray(analyzeData.ai_engine_status);
    // D2: the tail calls never run past the run budget.
    const tailTimeout = (ms) => Math.max(5000, Math.min(ms, runDeadline - Date.now() - 15000));
    const [formatResult, outlineResult] = await Promise.allSettled([
      // Step 3: AI Format Recommend (A2: kept as stored when the AI answers are reused)
      aiReused ? Promise.resolve(REUSED_FORMAT) : engineAiFormat ? Promise.resolve(engineAiFormat) : engineIsCurrent ? Promise.resolve(NO_FORMAT_DATA) : engineFetch('/api/ai-format-recommend', {
        preset,
        body: { keywords, ...localeBody },
        ...engineCallOpts(tailTimeout(95000), lost.signal), // N-A7
      }).then(async (res) => {
        if (res.ok) {
          const data = await res.json();
          console.log(`[analysis] ai-format-recommend returned ${(data?.nlp_terms || []).length} NLP terms`);
          return data || null;
        }
        console.error(`[analysis] ai-format-recommend returned ${res.status}`);
        // The engine answers 502 when its AI pass found no citations or
        // crawlable sources: no format data, not a failure.
        return res.status === 502 ? NO_FORMAT_DATA : null;
      }),
      // Step 4: Recommend Outline
      engineFetch('/api/recommend-outline', {
        preset,
        body: {
          keyword: keywords[0],
          keywords, // QA R5 B128: the heading cleanup reads every target keyword
          competitor_pages: competitorPages,
          people_also_ask: discoverData.people_also_ask || [],
          related_searches: discoverData.related_searches || [],
          structure: contentBrief.structure || [],
          terms: (contentBrief.terms || []).slice(0, 15),
          // A2: the reused answers when this run asked no AI engine.
          ai_conversations: aiReused ? analysisDelta.storedConversations(content) : aiConversations,
          language_code: locale.languageCode, // A12: localize headings/rationale
        },
        ...engineCallOpts(tailTimeout(60000), lost.signal), // N-A7
      }).then(async (res) => {
        if (res.ok) {
          const data = await res.json();
          console.log(`[analysis] recommend-outline returned H1 + ${(data?.sections || []).length} sections`);
          return data || null;
        }
        console.error(`[analysis] recommend-outline returned ${res.status}`);
        return null;
      }),
    ]);
    // AI Search re-trace N-A7: the row was lost during the tail calls.
    if (await stopIfLost('after the format and outline calls')) return;

    const formatValue = formatResult.status === 'fulfilled' ? formatResult.value : null;
    const formatRaw = formatValue && formatValue !== NO_FORMAT_DATA && formatValue !== REUSED_FORMAT ? formatValue : null;
    // No format because the AI pass had nothing to build one from. When the AI
    // search itself failed, the missing format is part of that failure.
    const formatNoData = formatValue === NO_FORMAT_DATA && !aiSearchDegraded(analyzeData);
    if (formatResult.status === 'rejected') {
      console.error('[analysis] ai-format-recommend failed (non-fatal):', formatResult.reason?.message);
    }
    const outlineRaw = outlineResult.status === 'fulfilled' ? outlineResult.value : null;
    if (outlineResult.status === 'rejected') {
      console.error('[analysis] recommend-outline failed (non-fatal):', outlineResult.reason?.message);
    }

    // Rec 3 / engine Phase 4: the citation appearance rates, the per-engine
    // citation-format census and its advisory ride the analyze response's
    // `ai_analysis` (the ANALYSIS ENGINE samples real AI answers and
    // aggregates how consistently each domain is cited). They resolve to []
    // when AI engines are unconfigured or the branch failed: degrade by
    // omission, never synthesize rows from empty data.
    // AI Search audit C4: kept even when the format part is missing, as a
    // partial aiFormatData ({ partial: true, ...citation data }).
    const citationAppearance = curateCitationAppearance(analyzeData.ai_analysis?.citation_appearance);
    const citationFormats = curateCitationFormats(analyzeData.ai_analysis?.citation_formats);
    const citationData = {
      ...(citationAppearance.length > 0 ? { citationAppearance } : {}),
      ...(citationFormats.length > 0
        ? { citationFormats, citationFormatSignal: analyzeData.ai_analysis?.citation_format_signal || '' }
        : {}),
    };
    const curatedAiFormat = formatRaw ? { ...curateAiFormatData(formatRaw), ...citationData } : null;
    const partialAiFormat = Object.keys(citationData).length > 0 ? { partial: true, ...citationData } : null;

    // AI Search audit A1/D3: the parts that failed on our or a provider's side.
    const degradedParts = [];
    // A2: reused AI answers and format data are complete by definition (they
    // were "ok" and recent when this run started).
    if (!aiReused && aiSearchDegraded(analyzeData)) degradedParts.push('ai_search');
    if (!discoverOk) degradedParts.push('discover');
    if (!aiReused && !formatRaw && !formatNoData) degradedParts.push('format');
    if (!outlineRaw) degradedParts.push('outline');
    // D3: a failed part keeps its earlier value while this run analyses the
    // inputs of the last ready run, and is cleared when they changed.
    const keepPrevious = previousRunMatches(content, inputs);
    const now = new Date();

    // Step 5: Save curated results to DB
    const updates = {
      analysisStatus: 'ready',
      analysisError: '',
      analysisErrorCode: '',
      analyzedAt: new Date(),
      driftDetected: null, // Rec 10: a fresh analysis clears any drift flag
      benchmark: curateBenchmark(contentBrief),
      intent: contentBrief.intent || null,
      // A15: stamp the language onto the persisted brief — it is the scoring lens
      // of record (Phase B reads it to pick the stemmer for score/re-analyze).
      contentBrief: { ...(curateContentBrief(contentBrief) || {}), language: locale.languageCode },
      competitorPages: competitorPages.map((p) => ({
        url: p.url || '',
        title: p.title || '',
        position: p.position || 0,
        wordCount: p.word_count || 0,
        h1s: p.h1s || [],
        h2s: p.h2s || [],
        h3s: p.h3s || [],
        h4s: p.h4s || [],
        // QA R5 B128: the engine dropped thin pages over the whole crawl
        // before choosing these, so the read-time repair does not re-screen.
        ...(p.thin_screened === true ? { thinScreened: true } : {}),
      })),
      crawlErrors,
      // AI Search audit C2/D3/D4: what this run analysed, which parts failed,
      // the free retry a degraded run earns, and the AI search state.
      analyzedInputs: inputs,
      analysisDegraded: degradedParts.length > 0 ? { parts: degradedParts, at: now } : null,
      analysisRetryFreeInputs: degradedParts.length > 0 ? inputs : null,
      analysisCreditTxId: '',
      analysisAuditQuota: null, // A3: kept (complete) or given back (degraded) below
      // A2: reused answers keep their state (and its `at`, the date they
      // were collected) plus reusedAt.
      aiSearchState: aiReused ? analysisDelta.reusedAiSearchState(content, now) : aiSearchStateOf(analyzeData, aiConversations, aiAnswerAnalysis, now),
    };
    // Each part: [fields when it succeeded, fields when it failed and the
    // inputs changed]. A failed part with unchanged inputs is not $set at all.
    const partFields = {
      ai_search: [{ aiConversations, aiAnswerAnalysis }, { aiConversations: [], aiAnswerAnalysis: null }],
      discover: [
        {
          competitors: curateCompetitors(candidates),
          relatedSearches: discoverData.related_searches || [],
          peopleAlsoAsk: discoverData.people_also_ask || [],
          keywordVolumes: discoverData.keyword_volumes || [],
          // A2 review: when these volumes were fetched; a reuse carries the
          // date forward (analysisDelta.volumesFetchedAtOf).
          volumesFetchedAt: analysisDelta.volumesFetchedAtOf({ reuse, discoverData, askedAt: discoverAskedAt }),
        },
        { competitors: [], relatedSearches: [], peopleAlsoAsk: [], keywordVolumes: [], volumesFetchedAt: null },
      ],
      format: [{ aiFormatData: curatedAiFormat || partialAiFormat }, { aiFormatData: partialAiFormat }],
      outline: [{ recommendedOutline: curateRecommendedOutline(outlineRaw) }, { recommendedOutline: null }],
    };
    // A2: reused AI parts are not written at all (the stored ones stay).
    if (aiReused) {
      delete partFields.ai_search;
      delete partFields.format;
    }
    for (const [part, [ok, cleared]] of Object.entries(partFields)) {
      if (!degradedParts.includes(part)) Object.assign(updates, ok);
      else if (!keepPrevious) Object.assign(updates, cleared);
    }

    // AI Search audit A2/A14: the success write names this run. No match means
    // a newer run (or the stranded-run sweep) owns the row, or it was deleted:
    // nothing is charged and the audit is given back.
    const saved = await endRun(updates);
    if (!saved) {
      console.log(`[analysis] run for ${contentId} finished but no longer owns the row (superseded or deleted)`);
      await releaseRun('superseded or deleted', false);
      return;
    }
    console.log(`[analysis] completed for content ${contentId}${degradedParts.length ? ` (degraded: ${degradedParts.join(', ')})` : ''}`);
    // QA R9 item 2: AI Search failing on 3 analyses in a row alerts the team
    // (services/opsAlert, seo-engine.ai-search); an ok one closes the alert.
    // A2: a run that reused stored answers asked no engine, so it says
    // nothing about the AI search's health.
    if (!aiReused) {
      try { void require('../services/opsAlert').noteAiSearchOutcome(updates.aiSearchState && updates.aiSearchState.status); } catch { /* alerts are best effort */ }
    }

    // AI Search audit D1-D3: only a COMPLETE re-analysis is paid for. A first
    // analysis or a free retry carries no bill and no audit; a degraded run is
    // refunded and its audit given back (its parts get the free retry instead).
    if (degradedParts.length === 0) {
      if (bill && reservationOpen) {
        reservationOpen = false;
        await settleReservation(bill, contentId);
      }
      // AI Search re-trace A3: the audit counted at the claim stays counted.
      auditOpen = false;
    } else {
      await releaseRun(`degraded: ${degradedParts.join(', ')}`, true);
    }

    // Rec 14: snapshot the outcome baseline at every successful (re)analysis —
    // the first analysis captures "before", each reanalysis an "after" point.
    // Best-effort: an outcome hiccup must never fail the analysis itself.
    try {
      const outcomeService = require('../services/outcomeService');
      // trackedTrackerId: outcomeService reads the article's linked monitor.
      const snapDoc = await Content.findById(contentId)
        .select('score targetKeywords trackedPrompts trackedTrackerId workspaceId publishedUrl').lean();
      if (snapDoc) await outcomeService.snapshotContent(snapDoc, { source: 'reanalyze' });
    } catch (e) {
      console.error('[analysis] outcome snapshot failed (non-fatal):', e.message);
    }

    // Phase 2 / Task #100: push the freshly-computed brief into any
    // engine session currently open for this content. Lazy-require avoids
    // a controller-controller import cycle at module load.
    try {
      const { resyncBriefIfActive } = require('./aiController');
      const synced = await resyncBriefIfActive(contentId);
      if (synced) {
        console.log(`[analysis] resynced brief to active engine session for ${contentId}`);
      }
    } catch (resyncErr) {
      console.error('[analysis] brief resync failed (non-fatal):', resyncErr.message);
    }

    // "Your content editor is ready" — emitted LAST, so it fires only on a
    // delivered run. Nothing after the ready write can flip the row to failed
    // (every run write needs the row to be in progress), so exactly one
    // outcome notification is sent per run, matching the stored status.
    await notifyAnalysisOutcome(content, opts, true, wasNeverAnalyzed);
  } catch (err) {
    // Do NOT read err.message blindly: a thrown non-Error (string, plain object)
    // would make this line throw from inside the catch, rejecting the promise of
    // a function every caller invokes fire-and-forget. On Node >=15 that is an
    // unhandled rejection — the process exits and strands every OTHER in-flight
    // analysis at 'analyzing' too.
    const msg = (err && err.message) || String(err);
    console.error('[analysis] unexpected error:', msg);
    // An exception escaping the pipeline is a bug on our side, whatever its
    // text says: always a free retry, never the raw message (QA B09/B40).
    // A2: filtered on this run. If the write itself fails the row stays in
    // progress and the stranded-run sweep fails it (and notifies) later.
    const wrote = await endRun({
      ...failureFields(msg, 'server_error'),
      analysisCreditTxId: '',
      analysisAuditQuota: null,
      analysisRetryFreeInputs: inputs,
    }).catch(() => null);
    // A3: after a delivered result (the write above cannot match then) both
    // flags are already closed, so this releases nothing.
    await releaseRun('unexpected error', !!wrote);
    // `content` may be null here (if the initial findById threw);
    // notifyAnalysisOutcome guards for that and no-ops. Only one failed path
    // ever runs per analysis — the inner analyze catch returns, so it and this
    // outer catch never both fire for the same run (no double notification).
    if (wrote) await notifyAnalysisOutcome(content, opts, false);
  } finally {
    stopHeartbeat();
  }
}

// Every caller invokes runAnalysis fire-and-forget. This is the boundary that
// guarantees it can never reject: an unhandled rejection exits the process on
// Node >=15, which would strand every OTHER in-flight analysis at 'analyzing'
// — the exact failure the stranded-run sweep below exists to clean up.
// Callers use this, never runAnalysis directly.
const startAnalysis = (contentId, opts) =>
  runAnalysis(contentId, opts).catch((err) => {
    console.error('[analysis] runAnalysis rejected:', (err && err.message) || String(err));
  });

// ─── STRANDED-RUN RECOVERY (boot + every minute) ───────────────
// runAnalysis is an in-process fire-and-forget async function: no queue and
// no job row. Every start route refuses while a row reads pending/analyzing,
// so a run that died with its process (deploy, crash, OOM) would leave the
// article permanently un-analyzable.
//
// AI Search audit A5/A16: a live run writes analysisHeartbeatAt every 30 s.
// A pending/analyzing row whose heartbeat (or, with none, its start time, or,
// for a row from before both existed, updatedAt) is older than 3 minutes is
// dead: it is failed with the free `server_restart` code (bound to the run's
// inputs, D4), its credit reservation is refunded, and the writer gets the
// analysis.failed notification. Because staleness, not "every row", decides,
// this is safe with two instances running (an overlapping deploy): a boot
// never fails the other instance's live runs. index.js runs it at boot
// (recoverInterruptedAnalyses) and every 60 s.
const STRANDED_SWEEP_LIMIT = 500;
// AI Search re-trace N-A6: a row started by the code from before run ids and
// heartbeats (no analysisRunId, or no analysisHeartbeatAt) may still be live
// on an old instance during an overlapping deploy, and that code writes
// without a run filter. It is swept only once no run of that code can still
// be going (its worst case was well under 50 minutes).
const LEGACY_STALE_RUN_MS = 50 * 60 * 1000;

// The sweep's find and its CAS. Served by the { analysisStatus,
// analysisHeartbeatAt } index (N-A2) together with the status filter.
function staleRunFilter(cutoff, legacyCutoff = cutoff) {
  return {
    $or: [
      // A run this code claimed (run id + heartbeat): 3 minutes of silence.
      { analysisRunId: { $nin: [null, ''] }, analysisHeartbeatAt: { $lt: cutoff } },
      // N-A6: rows started by the older code.
      { analysisRunId: { $in: [null, ''] }, analysisHeartbeatAt: { $lt: legacyCutoff } },
      { analysisHeartbeatAt: null, analysisStartedAt: { $lt: legacyCutoff } },
      { analysisHeartbeatAt: null, analysisStartedAt: null, updatedAt: { $lt: legacyCutoff } },
    ],
  };
}

async function sweepStrandedAnalyses({ staleMs = STALE_RUN_MS, legacyStaleMs = LEGACY_STALE_RUN_MS } = {}) {
  const now = Date.now();
  const cutoff = new Date(now - staleMs);
  const legacyCutoff = new Date(now - Math.max(staleMs, legacyStaleMs));
  const stale = staleRunFilter(cutoff, legacyCutoff);
  const rows = await Content.find(
    { analysisStatus: { $in: [...IN_PROGRESS] }, ...stale },
    '_id userId workspaceId contentNumber title targetKeywords country language contentType analysisRunId analysisInputs analysisCreditTxId analysisAuditQuota',
    { lean: true, limit: STRANDED_SWEEP_LIMIT },
  );
  let recovered = 0;
  for (const row of rows || []) {
    try {
      const inputs = row.analysisInputs && Array.isArray(row.analysisInputs.keywords)
        ? row.analysisInputs
        : analysisInputsOf(row);
      // Same staleness test again in the write: a heartbeat that landed since
      // the read means the run is alive, and it is left alone.
      const swept = await Content.findOneAndUpdate(
        { _id: row._id, analysisStatus: { $in: [...IN_PROGRESS] }, ...runIdFilter(row.analysisRunId), ...stale },
        {
          $set: {
            ...failureFields('Analysis interrupted by server restart', 'server_restart'),
            analysisRetryFreeInputs: inputs,
            analysisCreditTxId: '',
            analysisAuditQuota: null,
          },
        },
      );
      if (!swept) continue;
      recovered += 1;
      // AI Search re-trace N-A3: the refund is retried in the background
      // (2 s, then 10 s) so one credit-store blip neither holds the credits
      // until the daily orphan sweep nor stalls this sweep's other rows.
      if (row.analysisCreditTxId) void refundInBackground(row.analysisCreditTxId, `refund of stranded run ${row._id}`);
      // AI Search re-trace A3: this sweep won the row (and cleared the field),
      // so it gives back the audit the paid run counted at its claim.
      if (row.analysisAuditQuota) await giveBackAudit(row.analysisAuditQuota, 'swept', row._id);
      await notifyAnalysisOutcome(row, null, false);
    } catch (e) {
      console.error(`[analysis] stranded-run sweep failed for ${row && row._id}:`, e && e.message);
    }
  }
  return recovered;
}

// Boot: the same sweep (kept under its old name for index.js and the tests).
const recoverInterruptedAnalyses = () => sweepStrandedAnalyses();

// ─── START ROUTES (AI Search audit C3) ─────────────────────────
// Responses carry a stable `code`; the editor relies on it.
const IN_PROGRESS_BODY = { code: 'ANALYSIS_IN_PROGRESS', error: 'An analysis is already running for this article.' };
const ALREADY_ANALYZED_BODY = { code: 'ALREADY_ANALYZED', error: 'This article has already been analyzed. Use Re-analyze to run it again.' };
const NOTHING_TO_RETRY_BODY = { code: 'NOTHING_TO_RETRY', error: 'Nothing to retry for free. Run a fresh analysis instead.' };
const NO_KEYWORD_BODY = { code: 'NO_KEYWORD', error: 'Add a target keyword to run the research.' };
// Pricing launch A4 (D8).
const FIRST_ATTEMPTS_USED_UP_BODY = { code: 'FREE_ATTEMPTS_USED_UP', error: FIRST_ATTEMPTS_USED_UP_MESSAGE };

// A4 (D8): the next analysis of this article is a free first analysis.
const firstAnalysisFree = (content) => !hasBeenAnalysed(content) && !firstAttemptsUsedUp(content);

/**
 * AI Search audit D1/D3/D4: start a FREE run. Free means a first analysis
 * (the article never reached ready) or a free retry (a failure on our side or
 * a degraded run, with unchanged inputs). No credits are reserved and no audit
 * is counted. `mode`:
 *   analyze    POST /analyze: first analysis only, else 409 ALREADY_ANALYZED
 *   retry      POST /retry-analysis: free retry only, else 409 NOTHING_TO_RETRY
 *   reanalyze  POST /reanalyze routed here by the fallthrough (either kind)
 */
async function startFreeAnalysis(req, res, mode, preloaded = null) {
  const content = preloaded || await resolveContent(req, res);
  if (!content) return;
  if (isInProgress(content)) return res.status(409).json({ ...IN_PROGRESS_BODY });

  const firstAnalysis = !hasBeenAnalysed(content);
  // Pricing launch A4 (D8): the 3 free first attempts are used up. The paid
  // re-analysis is the route (refunded when it does not complete).
  if (firstAnalysis && firstAttemptsUsedUp(content)) return res.status(409).json({ ...FIRST_ATTEMPTS_USED_UP_BODY });
  const freeRetry = retryFreeAvailable(content);
  if (mode === 'analyze' && !firstAnalysis) return res.status(409).json({ ...ALREADY_ANALYZED_BODY });
  if (mode === 'retry' && !freeRetry) return res.status(409).json({ ...NOTHING_TO_RETRY_BODY });
  if (!firstAnalysis && !freeRetry) return res.status(409).json({ ...NOTHING_TO_RETRY_BODY });

  // Phase 1: no keyword = nothing to research. Reject up front instead of
  // letting it become a scary "failed" analysis.
  if (!hasKeywords(content)) return res.status(400).json({ ...NO_KEYWORD_BODY });

  // QA B24: starting an analysis is what counts a not-yet-counted article
  // (exactly once; a no-op for counted and pre-change documents).
  const slot = await claimArticleSlot(content);
  if (!slot.ok) return res.status(429).json(slot.payload);

  // A first analysis claims only a row that still never reached ready (free
  // whatever its topic, D1). AI Search re-trace N-A5: a free retry claims
  // only the inputs it was judged on, so a keyword PUT between this read and
  // the claim cannot get a free run of a new topic (D4).
  // QA R9 item 2: a free retry also claims only while the G7 cap (3 per
  // 24 h) holds, and records itself. A legacy row's retry claims only a row
  // that is still legacy (no aiSearchState).
  const now = Date.now();
  const conditions = firstAnalysis
    ? { analyzedAt: null }
    : {
      ...claimedInputsFilter(content),
      ...freeRetryCapFilter(now),
      ...(aiSearchRescore.legacyAiSearchMissing(content) ? { aiSearchState: null } : {}),
    };
  const runId = await claimAnalysisRun(content, { conditions, freeRetryAt: firstAnalysis ? null : now });
  if (!runId) return res.status(409).json({ ...IN_PROGRESS_BODY });

  // Fire-and-forget. No bill and no quota: nothing is charged or counted.
  // A retry bypasses the engine's analyze cache, like a re-analysis.
  // Pricing launch A4 (D7): a free retry is partial. The parts of the last
  // run that succeeded and are recent (AI answers, volumes) are reused, so
  // a retry after a discover or outline failure no longer pays for every
  // AI engine again (services/analysisDelta).
  const reuse = !firstAnalysis && freeRetry ? analysisDelta.deltaReuseOf(content) : null;
  startAnalysis(content._id, { runId, refresh: freeRetry, ...(reuse && (reuse.ai || reuse.volumes) ? { reuse } : {}) });

  const message = mode === 'retry' || (mode === 'reanalyze' && freeRetry) ? 'Retrying analysis' : 'Analysis started';
  return res.json({ analysisStatus: 'pending', runId, free: true, message });
}

/**
 * AI Search audit D2/A3: reserve the re-analysis price before the run is
 * claimed. The org is resolved like the credit gate does (A9). Returns
 * { orgId, txId, amount } (txId null when nothing is charged: no org, the
 * deduction is off for the tier, or the price is 0), or { status, body } to
 * answer the request with.
 */
async function reserveReScore(req, content) {
  let orgId = null;
  let tier = '';
  let amount = 0;
  try {
    orgId = await orgIdForWorkspace(req.workspace);
    if (!orgId) return { orgId: null, txId: null, amount: 0 };
    const resolved = await tierService.getOrgTierConfig(orgId);
    tier = resolved?.tier || '';
    if (!resolved?.config || !creditService.isFeatureEnabled(resolved.config, 'reScore')) {
      return { orgId, txId: null, amount: 0 };
    }
    amount = resolveCredits('reScore', { tier });
  } catch (e) {
    // Same fail-open policy as the credit gate: a lookup blip never blocks.
    console.error('[analysis] re-score price lookup failed (not charged):', e && e.message);
    return { orgId, txId: null, amount: 0 };
  }
  if (!amount || amount <= 0) return { orgId, txId: null, amount: 0 };

  try {
    const { transactionId } = await creditService.preDeduct(orgId, req.user?.userId, amount, 'reScore', {
      feature: 'reScore',
      workspaceId: req.workspace?._id,
      contentId: String(content._id),
      reScore: true,
    });
    return { orgId, txId: transactionId || null, amount };
  } catch (e) {
    if (creditService.isInsufficientCreditsError(e)) {
      let balance = 0;
      try {
        balance = (await creditService.getBalance(orgId, req.user?.userId)).total || 0;
      } catch { /* the 402 still answers */ }
      // Same shape as the requireCredits gate's 402.
      return {
        status: 402,
        body: {
          error: `Insufficient credits. You have ${balance} but need ${amount}.`,
          code: 'INSUFFICIENT_CREDITS',
          balance,
          required: amount,
          tier,
          upgradeHint: tier !== 'agency' ? 'Upgrade your plan for more credits.' : null,
        },
      };
    }
    console.error(`[analysis] re-score reservation failed: ${creditService.describeReserveError(e)}`);
    return { status: 503, body: { code: 'CREDITS_BUSY', error: creditService.CREDITS_BUSY_MESSAGE } };
  }
}

// ─── POST /:contentNumber/analyze — first analysis (free) ──────
// AI Search audit A4/A11/D1: allowed only for an article that never reached
// ready, and free like every first analysis (no audit gate on the route).
const triggerAnalysis = async (req, res) => {
  try {
    return await startFreeAnalysis(req, res, 'analyze');
  } catch (err) {
    console.error('triggerAnalysis error:', err.message);
    res.status(500).json({ error: 'Failed to trigger analysis' });
  }
};

// ─── GET /:contentNumber/benchmark — return saved analysis ─────

// AI Search audit B14/C4: the benchmark poll (every 2 s while a run is
// active) reads a lean projection, never the body, versions, comments or
// audit history.
const BENCHMARK_PROJECTION = '-blocks -versions -comments -audits -writingQualityAudits -favoritedBy -internalLinkSuggestions -reviewList -approvedOutline -articleQuotaCtx';

// C4/C5: tracking (absent when the article tracks nothing) and the tracking
// eligibility (always present), from trackerSeriesService (lazy namespace
// require, so tests can stub its functions). Both run in parallel and are
// cheap; a failure degrades, never breaks the benchmark.
async function benchmarkTracking(req, content) {
  const trackerSeries = require('../services/trackerSeriesService');
  const [t, e] = await Promise.allSettled([
    trackerSeries.trackingForContent(req.workspace, content),
    trackerSeries.trackingEligibility(req.workspace, req.workspaceRole),
  ]);
  let tracking;
  if (t.status === 'fulfilled') {
    tracking = t.value || undefined;
  } else if (Array.isArray(content.trackedPrompts) && content.trackedPrompts.length > 0) {
    console.error('getBenchmark tracking failed:', t.reason && t.reason.message);
    tracking = {
      enabled: true, prompts: content.trackedPrompts, lastScanAt: null, series: [],
      // AI Search re-trace N-B3: lockedPrompts is part of the C5 shape.
      state: 'active', missingPrompts: [], lockedPrompts: [], frequency: 'Weekly', scheduledScansFree: true,
    };
  }
  let trackingEligibility = { allowed: false, code: 'feature_unavailable' };
  if (e.status === 'fulfilled' && e.value && typeof e.value.allowed === 'boolean') {
    trackingEligibility = { allowed: e.value.allowed, code: e.value.code == null ? null : e.value.code };
  } else if (e.status === 'rejected') {
    console.error('getBenchmark tracking eligibility failed:', e.reason && e.reason.message);
  }
  return { tracking, trackingEligibility };
}

/**
 * Speed: a poll that says which answer it holds (?have=<tag>) gets a short
 * "unchanged" when this one is the same, byte for byte. The answer is always
 * read and built first, so a poll is as fresh as before. Without `have` (the
 * first load, and tabs from before this) it is the plain answer.
 */
function sendBenchmark(req, res, answer) {
  const have = req.query?.have;
  if (typeof have !== 'string') return res.json(answer);
  const tag = crypto.createHash('sha256').update(JSON.stringify(answer)).digest('base64url').slice(0, 22);
  return res.json(have === tag ? { unchanged: true, tag } : { ...answer, tag });
}

const getBenchmark = async (req, res) => {
  try {
    const content = await Content.findByNumber(req.workspace._id, req.params.contentNumber, BENCHMARK_PROJECTION);
    if (!content) return res.status(404).json({ error: 'Content not found' });
    // B4: same lock gate as resolveContent.
    if (content.locked) {
      return res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });
    }

    const { tracking, trackingEligibility } = await benchmarkTracking(req, content);
    // C4/B5: the AI Search state, and whether the stored AI answers belong to
    // the article's current keyword, country and language.
    const view = aiSearchView(content);
    // QA R9 item 2: a legacy row's stored answers are re-scored for free on
    // load (services/aiSearchRescore). While that runs the status reads
    // 'running' and the editor polls. retryFree: the card may offer a free
    // retry. analysisFreeRetriesUsedUp: G7, today's free retries are used up.
    const rescore = await aiSearchRescore.maybeStartRescore(content, { workspace: req.workspace });
    // QA R9 item 2 (review): a running re-score is the free path for this
    // legacy row. `content` was read before the claim, so a re-score that
    // failed over 24 h ago and was claimed again just now still reads failed
    // there, which would offer the full free retry beside the re-score.
    const retryFree = !rescore.running && retryFreeAvailable(content);
    const aiStatus = rescore.running && view.status.status !== 'running'
      ? { ...view.status, status: 'running', reason: aiSearchRescore.RESCORE_RUNNING_REASON }
      : view.status;

    sendBenchmark(req, res, {
      analysisStatus: content.analysisStatus || 'idle',
      // QA B09: analysisError (legacy 'transient: ' + copy), analysisErrorCode,
      // analysisErrorMessage and analysisRetryFree. Never the raw engine text,
      // including for rows stored before this change.
      ...presentAnalysisError(content),
      // AI Search audit D3/D4: also true after a degraded run, and only while
      // the inputs are those of the failed or degraded run.
      analysisRetryFree: retryFree,
      analysisFreeRetriesUsedUp: !rescore.running && freeRetriesUsedUp(content),
      // D1: the next analysis of an article that never reached ready is free.
      // Pricing launch A4 (D8): not after the 3 free first attempts.
      firstAnalysisFree: firstAnalysisFree(content),
      analysisRunId: content.analysisRunId || '',
      analysisDegraded: content.analysisDegraded && Array.isArray(content.analysisDegraded.parts) && content.analysisDegraded.parts.length > 0
        ? { parts: content.analysisDegraded.parts, at: content.analysisDegraded.at || null }
        : null,
      analyzedAt: content.analyzedAt || null,
      // Whether this draft was started from an existing page (URL import /
      // striking-distance "optimize"). The setup wizard reads it to hide the
      // "generate from scratch" writing mode — that mode would overwrite the
      // page the editor auto-imports.
      targetPageUrl: content.targetPageUrl || '',
      // W8/B6: the scoring lens of record (ISO 639-1) so the editor's live score
      // and citability stem in the same language as the engine's /api/score. Prefer
      // the brief's stamped language (A15), fall back to the resolved locale.
      language: (content.contentBrief && content.contentBrief.language) ||
        resolveLocale(content.country, content.language).languageCode,
      // QA B41/B77/B21: stored analyses are repaired on read (fragment terms
      // removed, topic-phrase ceiling, heading targets). Nothing is written.
      benchmark: servedBenchmark(content),
      intent: content.intent || null,
      competitors: content.competitors || [],
      // D9: without pipelineCost.
      contentBrief: servedContentBrief(content),
      relatedSearches: content.relatedSearches || [],
      peopleAlsoAsk: content.peopleAlsoAsk || [],
      keywordVolumes: content.keywordVolumes || [],
      // C4: may be partial ({ partial: true, citation data }).
      // AI Search re-trace B5: it comes from the same AI search sample as the
      // answers below (cited sources, citation formats), so it is withheld
      // with them (outdated, or a run for changed inputs in progress).
      aiFormatData: view.serveAiData ? (content.aiFormatData || null) : null,
      // QA R5 B128: stored outlines are cleaned on read (chrome headings,
      // site-name titles, thin pages), like the engine now does at crawl time.
      competitorPages: servedCompetitorPages(content),
      recommendedOutline: content.recommendedOutline || null,
      // B5/C4: withheld when they belong to other inputs (outdated, or a run
      // for a changed keyword in progress).
      aiConversations: view.serveAiData ? (content.aiConversations || []) : [],
      aiAnswerAnalysis: view.serveAiData ? (content.aiAnswerAnalysis || null) : null,
      aiSearchStatus: {
        ...aiStatus,
        retryFree: aiSearchRescore.aiSearchRetryFree(content, aiStatus.status, { retryFree, running: rescore.running }),
        // Pricing launch A2: when the last re-score kept older AI answers,
        // the date they were collected (answersAt) and of the re-score that
        // kept them (reusedAt). Absent otherwise.
        ...(content.aiSearchState && content.aiSearchState.reusedAt && view.serveAiData
          ? { answersAt: content.aiSearchState.at || null, reusedAt: content.aiSearchState.reusedAt }
          : {}),
      },
      driftDetected: content.driftDetected || null, // Rec 10
      ...(tracking ? { tracking } : {}), // Rec 11 / C5 (absent when not tracking)
      trackingEligibility,
    });
  } catch (err) {
    console.error('getBenchmark error:', err.message);
    res.status(500).json({ error: 'Failed to fetch benchmark' });
  }
};

/**
 * QA B40 / AI Search audit C3: middleware placed AHEAD of the audit-quota and
 * credit gates on POST /reanalyze. The server chooses the route, so no button
 * can pick the paid one by mistake. Served FREE (no audit, no credits, no
 * 402/429 for a writer who is out of either) when:
 *   - the article never reached ready (D1: the first analysis is free), or
 *   - a free retry is available with unchanged inputs (D3/D4).
 * A run in progress is answered here too (409), never by a 429 from the gates.
 * Anything else, and any error here, continues to the paid path.
 */
const reanalyzeFreeFallthrough = async (req, res, next) => {
  let free = false;
  try {
    const content = await Content.findByNumber(req.workspace._id, req.params.contentNumber, undefined, { versions: false });
    free = !!content && (isInProgress(content) || firstAnalysisFree(content) || retryFreeAvailable(content));
  } catch {
    free = false;
  }
  if (!free) return next();
  try {
    return await startFreeAnalysis(req, res, 'reanalyze');
  } catch (err) {
    console.error('reanalyze (free) error:', err.message);
    return res.status(500).json({ error: 'Failed to trigger re-analysis' });
  }
};

// ─── POST /:contentNumber/reanalyze — paid re-analysis ─────────
// AI Search audit D2/A3: the reScore price is RESERVED here, before the run is
// claimed, and settled only when the run delivers a complete result (refunded
// on failure, a degraded result, supersession or deletion). AI Search
// re-trace A3: the audit is counted here too, as the run is claimed, and
// given back on those same paths. The rq/rc gates on the route stay as the
// fast 429/402 pre-checks.
const reanalyze = async (req, res) => {
  let txId = null;
  let auditQuota = null;
  let started = false;
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    if (isInProgress(content)) return res.status(409).json({ ...IN_PROGRESS_BODY });

    // D1/D3: a first analysis or an available free retry is never charged,
    // whatever route order brought the request here. Pricing launch A4: a
    // never-ready article past its 3 free attempts is charged (D8).
    if (firstAnalysisFree(content) || retryFreeAvailable(content)) {
      return await startFreeAnalysis(req, res, 'reanalyze', content);
    }

    // Phase 1: reject a zero-keyword re-analysis up front (never a "failed" state).
    if (!hasKeywords(content)) return res.status(400).json({ ...NO_KEYWORD_BODY });

    // QA B24: starting an analysis is what counts a not-yet-counted article
    // (exactly once; a no-op for counted and pre-change documents).
    const slot = await claimArticleSlot(content);
    if (!slot.ok) return res.status(429).json(slot.payload);

    const reservation = await reserveReScore(req, content);
    if (reservation.status) {
      // AI Search re-trace N-A4: two tabs with credit for one run. The tab
      // whose reservation failed lost a race to a run that is now starting,
      // so it is told a run is in progress (and polls), not "out of credits".
      if (reservation.status === 402) {
        let now = null;
        try {
          now = await Content.findByNumber(req.workspace._id, req.params.contentNumber, 'analysisStatus');
        } catch { /* the 402 still answers */ }
        if (isInProgress(now)) return res.status(409).json({ ...IN_PROGRESS_BODY });
      }
      return res.status(reservation.status).json(reservation.body);
    }
    txId = reservation.txId;

    // AI Search re-trace A3: the audit is counted as the paid run is claimed
    // (stored on the claim), so parallel paid runs cannot all pass a
    // one-left allowance while the first is still running.
    auditQuota = await countAudit(req.tierQuota);
    const runId = await claimAnalysisRun(content, { creditTxId: txId || '', auditQuota });
    if (!runId) {
      // Another run won the claim: give the reservation and the audit back.
      // N-A3: the refund retries in the background, off the request path.
      void refundInBackground(txId, 'refund after a lost claim');
      await giveBackAudit(auditQuota, 'lost claim', content._id);
      txId = null;
      auditQuota = null;
      return res.status(409).json({ ...IN_PROGRESS_BODY });
    }

    // refresh: an explicit re-analysis must bypass the engine's analyze-cache
    // read — the user is paying for fresh data, not a cached replay.
    // Pricing launch A2: a delta run. The SERP, crawl and brief are fresh;
    // AI answers up to 14 days old and the stored volumes are reused (same
    // 10 credits). Answers older than that, or changed inputs, make it a
    // full run at the same price (D6).
    const reuse = analysisDelta.deltaReuseOf(content);
    started = true;
    startAnalysis(content._id, {
      runId,
      refresh: true,
      ...(reuse.ai || reuse.volumes ? { reuse } : {}),
      quota: auditQuota,
      bill: { action: 'reScore', userId: req.user?.userId, orgId: reservation.orgId, txId, amount: reservation.amount },
    });

    res.json({ analysisStatus: 'pending', runId, free: false, message: 'Re-analysis started' });
  } catch (err) {
    console.error('reanalyze error:', err.message);
    if (!started) {
      void refundInBackground(txId, 'refund after a failed start'); // N-A3
      await giveBackAudit(auditQuota, 'failed start', req.params.contentNumber);
    }
    res.status(500).json({ error: 'Failed to trigger re-analysis' });
  }
};

// ─── POST /:contentNumber/retry-analysis — free retry ──────────
// Our engine or a provider failed, or the run was degraded. Retrying that is
// on us: no credits and no audit. AI Search audit D3/D4: only while the
// inputs are those of the failed or degraded run, else 409 NOTHING_TO_RETRY.
// The route carries NO rq/rc billing middleware.
const retryAnalysis = async (req, res) => {
  try {
    return await startFreeAnalysis(req, res, 'retry');
  } catch (err) {
    console.error('retryAnalysis error:', err.message);
    res.status(500).json({ error: 'Failed to retry analysis' });
  }
};

// ─── POST /:contentNumber/score — compute score from saved benchmark ───

// Rec 13 Phase B: fetch engine-canonical NLP term counts for scoring. The
// engine counts with the exact tokenizer/stemmer that built the benchmark
// usage ranges (the JS stemmer diverges on inflections and CJK boundaries —
// see tests/fixtures/scoring/DIVERGENCE.md). Returns a lowercased-term →
// count map, or null on ANY failure so callers fall back to the unchanged
// internal counting.
// ─── POST /:contentNumber/score-terms — engine-canonical term counting ───
// Proxies to the Go engine's /api/score so term counts use the exact
// tokenizer/stemmer that built the benchmark usage ranges. The editor's
// local regex counting misses inflected forms ("credit card" vs "credit
// cards") and over-matches short terms inside longer words ("ai" in
// "maintain"); the engine is the single source of truth for counts.

const scoreTerms = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    const { content: draftText, terms } = req.body;
    if (!draftText || typeof draftText !== 'string') {
      return res.status(400).json({ error: 'content (draft text) is required' });
    }
    if (!Array.isArray(terms) || terms.length === 0) {
      return res.status(400).json({ error: 'terms are required' });
    }
    if (terms.length > 500) {
      return res.status(400).json({ error: 'maximum 500 terms' });
    }

    // B2: the scoring lens of record — the language the brief's terms were stemmed
    // in (A15 stamp), so the engine counts with the SAME stemmer that built the ranges.
    const scoreLang = (content.contentBrief && content.contentBrief.language) ||
      resolveLocale(content.country, content.language).languageCode;
    const engineRes = await engineFetch('/api/score', {
      body: {
        keyword: (content.targetKeywords && content.targetKeywords[0]) || '',
        content: draftText,
        terms,
        language_code: scoreLang,
      },
      timeoutMs: 15000, // scoring is sub-second; don't hang on a stuck engine
    });
    if (!engineRes.ok) {
      const text = await engineRes.text();
      console.error('scoreTerms engine error:', engineRes.status, text.slice(0, 200));
      return res.status(503).json({ error: 'Engine scoring unavailable' });
    }
    res.json(await engineRes.json());
  } catch (err) {
    // Distinguish infrastructure failures from controller bugs so callers
    // and logs can tell a stuck/down engine apart from a 500.
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      console.error('scoreTerms: engine timed out');
      return res.status(503).json({ error: 'Engine scoring timed out' });
    }
    if (err instanceof TypeError) {
      console.error('scoreTerms: engine unreachable:', err.message);
      return res.status(503).json({ error: 'Engine scoring unavailable' });
    }
    console.error('scoreTerms error:', err.message);
    res.status(500).json({ error: 'Failed to score terms' });
  }
};

// ─── POST /:contentNumber/import-url — fetch a page for content import ───
// Proxies to the Go engine's /api/fetch-page, which fetches the URL
// directly and falls back to the external fetch service (Scrappey) when the
// page blocks plain HTTP. Returns the main content area as HTML; the editor
// converts it to blocks client-side (htmlToBlocks).

const importUrl = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    const { url } = req.body;
    if (!url || typeof url !== 'string' || !url.trim()) {
      return res.status(400).json({ error: 'url is required' });
    }

    const engineRes = await engineFetch('/api/fetch-page', {
      body: { url: url.trim() },
      // Scrappey fallback for protected pages can take a while.
      timeoutMs: 95000,
    });
    const body = await engineRes.text();
    if (!engineRes.ok) {
      let message = 'Failed to fetch page';
      try { message = JSON.parse(body).error || message; } catch { /* non-JSON upstream body */ }
      console.error('importUrl engine error:', engineRes.status, body.slice(0, 200));
      return res.status(engineRes.status === 400 ? 400 : 503).json({ error: message });
    }
    // Parse BEFORE charging so a non-JSON 2xx body throws (→ 500) without billing
    // (review MINOR). Phase 6: charge import (5, Scrappey infra) on success only.
    const parsed = JSON.parse(body);
    await creditService.deductForRequest(req, { metadata: { contentId: content._id.toString() } });
    // Wave 1 (§4b): authoritative import record — the credit row above is
    // suppressed for zero-cost/free-tier orgs, so it cannot be the source.
    recordObservation('import_url_succeeded', {
      workspaceNumber: req.workspace?.workspaceNumber,
      contentNumber: content.contentNumber,
    }, req.user?.userId, req.user?.impersonatedBy);
    // Wave 1 (§4c-5): import is a separate POST onto existing content, so
    // 'url' origin is stamped here — only when the origin is still 'blank'
    // (a keyword-created article that later imports stays 'keyword').
    Content.updateOne(
      { _id: content._id, $or: [{ createdVia: 'blank' }, { createdVia: null }] },
      { $set: { createdVia: 'url' } },
    ).catch(() => {});
    res.json(parsed);
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      console.error('importUrl: engine timed out');
      return res.status(503).json({ error: 'Page fetch timed out' });
    }
    if (err instanceof TypeError) {
      console.error('importUrl: engine unreachable:', err.message);
      return res.status(503).json({ error: 'Fetch service unavailable' });
    }
    console.error('importUrl error:', err.message);
    res.status(500).json({ error: 'Failed to import page' });
  }
};

// ─── POST /:contentNumber/internal-links — suggest internal links ───
// Assembles the internal-link inventory from the sitemap crawl
// (buildAvailableLinks) server-side, then asks the Go engine to find where
// each page's topic appears in the draft and propose an anchor + placement.
// The draft sections come from the request (unsaved editor state).

// QA R5 integration (F2): pages the article already links are not link
// opportunities. The editor sends the hrefs in its draft as `linked`; with
// the article's own published URL they are taken out of the candidates
// before the engine runs, so a Refresh that finds only them again finds
// nothing new and is not charged (B102: charge only for results). An editor
// that sends no list (an older build) gets every candidate but the article's
// own page. Compared with normalizeUrl (scheme and host case, trailing slash,
// fragment), as the editor's "Inserted" mark compares them.
const MAX_LINKED_URLS = 500;
function alreadyLinkedUrls(linked, publishedUrl) {
  const out = new Set();
  const add = (u) => {
    const n = typeof u === 'string' && u.length <= 2048 ? normalizeUrl(u) : '';
    if (n) out.add(n);
  };
  if (Array.isArray(linked)) linked.slice(0, MAX_LINKED_URLS).forEach(add);
  add(publishedUrl);
  return out;
}

// QA R5 last round (Y3): the editor's test for "this suggestion's phrase is
// still in the draft" (InternalLinksPanel anchorInSections), on the same
// text: the sections the search ran on. Any case, white space read as one
// space, whole words only (the editor's Insert matches the same way).
const LINK_WORD_CHAR = /[\p{L}\p{N}_]/u;
function anchorInSections(sections, anchor) {
  const needle = typeof anchor === 'string' ? anchor.replace(/\s+/g, ' ').trim().toLowerCase() : '';
  if (!needle || !Array.isArray(sections)) return false;
  return sections.some((s) => {
    const text = s && typeof s.text === 'string' ? s.text.replace(/\s+/g, ' ').toLowerCase() : '';
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
      if (!LINK_WORD_CHAR.test(text.charAt(at - 1)) && !LINK_WORD_CHAR.test(text.charAt(at + needle.length))) return true;
    }
    return false;
  });
}

// QA R5 follow-up (N6): a search that ran on this draft and found nothing new
// leaves the kept results current for it. The editor stops saying "Your draft
// changed since these were found" after such a search; the kept signature
// moves with it, so a reload does not bring the line back. Best-effort.
// QA R5 last round (Y3): only while every kept suggestion still fits this
// draft: the draft links its page (`linked`, the editor's list, as its
// "Inserted" mark reads it) or its phrase is still in `sections`. A rewrite
// that took a suggested phrase out also finds nothing new (that page is
// searched again and its phrase is gone), and the line is then the only sign
// that the suggestion is out of date. The editor keeps the line by the same rule.
async function markKeptResultsCurrent(content, draftSig, { sections, linked } = {}) {
  if (typeof draftSig !== 'string' || !/^[a-z0-9]{1,32}$/.test(draftSig)) return;
  const kept = content.internalLinkSuggestions;
  if (!kept || !Array.isArray(kept.suggestions) || kept.suggestions.length === 0 || kept.draftSig === draftSig) return;
  const inserted = alreadyLinkedUrls(linked);
  const fits = (s) => !!s && (inserted.has(normalizeUrl(s.url)) || anchorInSections(sections, s.anchor));
  if (!kept.suggestions.every(fits)) return;
  try {
    await Content.updateOne({ _id: content._id }, { $set: { 'internalLinkSuggestions.draftSig': draftSig } });
  } catch (e) {
    console.error('internalLinks: updating the kept draft signature failed (non-fatal):', e.message);
  }
}

// QA B102: the suggestions kept on the article. They come from the engine, so
// they are reshaped and capped before they are stored (a Mixed field takes
// anything). draftSig is the editor's opaque fingerprint of the draft the
// search ran on; it lets a reload say "your draft changed since".
const MAX_KEPT_SUGGESTIONS = 50;
function keptString(v, max) {
  return typeof v === 'string' ? v.slice(0, max) : '';
}
function storedLinkSuggestions(suggestions, draftSig, now = new Date()) {
  const kept = [];
  for (const s of Array.isArray(suggestions) ? suggestions : []) {
    if (!s || typeof s !== 'object' || typeof s.url !== 'string' || !s.url) continue;
    kept.push({
      url: keptString(s.url, 2048),
      title: keptString(s.title, 300),
      anchor: keptString(s.anchor, 300),
      section: keptString(s.section, 300),
      snippet: keptString(s.snippet, 600),
      relevance: ['high', 'medium', 'low'].includes(s.relevance) ? s.relevance : 'low',
      score: Number.isFinite(Number(s.score)) ? Number(s.score) : 0,
    });
    if (kept.length >= MAX_KEPT_SUGGESTIONS) break;
  }
  return {
    suggestions: kept,
    foundAt: now,
    draftSig: typeof draftSig === 'string' && /^[a-z0-9]{1,32}$/.test(draftSig) ? draftSig : null,
  };
}

// ─── GET /:contentNumber/internal-links — the kept suggestions ───
// QA B102: a reload used to lose the suggestions a search had just been
// charged for. Free and read-only: it returns what the last paid search found.
const getInternalLinks = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    const kept = content.internalLinkSuggestions;
    if (!kept || !Array.isArray(kept.suggestions) || kept.suggestions.length === 0) {
      return res.json({ suggestions: [], count: 0, foundAt: null, draftSig: null });
    }
    res.json({
      suggestions: kept.suggestions,
      count: kept.suggestions.length,
      foundAt: kept.foundAt || null,
      draftSig: kept.draftSig || null,
    });
  } catch (err) {
    console.error('getInternalLinks error:', err.message);
    res.status(500).json({ error: 'Failed to load link suggestions' });
  }
};

const internalLinks = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    const { sections, max_suggestions } = req.body;
    if (!Array.isArray(sections) || sections.length === 0) {
      return res.status(400).json({ error: 'sections are required' });
    }

    const { benchmarkToContentBrief, buildAvailableLinks } = require('../services/benchmarkToContentBrief');
    const brief = benchmarkToContentBrief(content);
    const workspaceId = content.workspaceId || req.workspace._id;
    const links = await buildAvailableLinks(workspaceId, brief.targetKeyword, brief.secondaryKeywords);
    // No completed sitemap crawl → no inventory → nothing to suggest.
    if (!links.length) {
      return res.json({ suggestions: [], count: 0, reason: 'no_sitemap', charged: false });
    }
    // F2: every candidate the article already links (or is): nothing new to
    // find, no engine run, no charge. Follow-up N5: they are left out before
    // the top-30 cut, so the next-ranked pages take their place.
    const skip = alreadyLinkedUrls(req.body.linked, content.publishedUrl);
    const candidates = skip.size
      ? await buildAvailableLinks(workspaceId, brief.targetKeyword, brief.secondaryKeywords, {
        exclude: (url) => skip.has(normalizeUrl(url)),
      })
      : links;
    if (!candidates.length) {
      await markKeptResultsCurrent(content, req.body.draftSig, { sections, linked: req.body.linked });
      return res.json({ suggestions: [], count: 0, charged: false });
    }

    const engineRes = await engineFetch('/api/internal-links', {
      body: {
        sections,
        links: candidates.map((l) => ({ url: l.url, title: l.title, relevance: l.relevance })),
        max_suggestions: max_suggestions || undefined,
        language_code: (content.contentBrief && content.contentBrief.language) ||
          resolveLocale(content.country, content.language).languageCode, // B2: stem anchors in the brief's language
      },
      timeoutMs: 20000,
    });
    const body = await engineRes.text();
    if (!engineRes.ok) {
      let message = 'Failed to suggest internal links';
      try { message = JSON.parse(body).error || message; } catch { /* non-JSON */ }
      console.error('internalLinks engine error:', engineRes.status, body.slice(0, 200));
      return res.status(engineRes.status === 400 ? 400 : 503).json({ error: message });
    }
    // Parse BEFORE charging so a non-JSON 2xx body throws (→ 500) without billing
    // (review MINOR). Phase 6: charge the internal-link run (10, infra) only when
    // the engine actually ran — the no-sitemap early return above bills nothing.
    const parsed = JSON.parse(body);
    // QA B102: and only when it found something. A search that finds no link
    // opportunity delivered nothing, so it costs nothing (it used to cost 10).
    const found = Array.isArray(parsed && parsed.suggestions) ? parsed.suggestions : [];
    if (found.length === 0) {
      await markKeptResultsCurrent(content, req.body.draftSig, { sections, linked: req.body.linked });
      return res.json({ ...parsed, charged: false });
    }
    await creditService.deductForRequest(req, { metadata: { contentId: content._id.toString() } });
    // QA B102: keep the results on the article, so a reload shows them for
    // free instead of a second paid search. Best-effort: the writer still gets
    // the results if this write fails.
    const kept = storedLinkSuggestions(found, req.body.draftSig);
    try {
      await Content.updateOne({ _id: content._id }, { $set: { internalLinkSuggestions: kept } });
    } catch (e) {
      console.error('internalLinks: keeping the suggestions failed (non-fatal):', e.message);
    }
    res.json({ ...parsed, charged: true, foundAt: kept.foundAt });
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return res.status(503).json({ error: 'Internal-link suggestion timed out' });
    }
    if (err instanceof TypeError) {
      return res.status(503).json({ error: 'Engine unavailable' });
    }
    console.error('internalLinks error:', err.message);
    res.status(500).json({ error: 'Failed to suggest internal links' });
  }
};

// ─── POST /:contentNumber/readability-check — run AI readability check ───

const readabilityCheck = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    const { keyword, contentText, headings, aiAnswers, intent, archetype } = req.body;
    if (!keyword || !contentText) {
      return res.status(400).json({ error: 'keyword and contentText are required' });
    }

    const engineRes = await engineFetch('/api/readability-check', {
      body: {
        keyword,
        content: contentText,
        headings: headings || [],
        ai_answers: aiAnswers || [],
        intent: intent || '',
        archetype: archetype || '',
      },
      timeoutMs: 60000,
    });

    if (!engineRes.ok) {
      const errBody = await engineRes.text();
      console.error(`[readability-check] engine returned ${engineRes.status}: ${errBody}`);
      return res.status(engineRes.status).json({ error: 'Readability check failed' });
    }

    const result = await engineRes.json();
    // Wave 1 (§4b): this route has no quota counter and no credit row — the
    // check was completely invisible server-side.
    recordObservation('readability_check_run', {
      workspaceNumber: req.workspace?.workspaceNumber,
      contentNumber: content.contentNumber,
    }, req.user?.userId, req.user?.impersonatedBy);
    res.json(result);
  } catch (err) {
    console.error('readabilityCheck error:', err.message);
    res.status(500).json({ error: 'Failed to run readability check' });
  }
};

// ─── POST /:contentNumber/regenerate-outline — re-run outline only (~5s) ───

const regenerateOutline = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    if (!content.benchmark) {
      return res.status(400).json({ error: 'No analysis data. Run analysis first.' });
    }

    const keyword = (content.benchmark.keywords && content.benchmark.keywords[0]) || '';
    // QA R5 B128: the pages as served (chrome headings and site names
    // removed for the target keywords, thin pages out), as the brief uses.
    const competitorPages = servedCompetitorPages(content).map((p) => ({
      url: p.url || '',
      title: p.title || '',
      position: p.position || 0,
      word_count: p.wordCount || 0,
      h1s: p.h1s || [],
      h2s: p.h2s || [],
      h3s: p.h3s || [],
      h4s: p.h4s || [],
    }));

    // Phase 4: Free tier → budget model for the regenerated outline too (parity
    // with runAnalysis; otherwise this live Free path leaks base-model COGS).
    let preset = '';
    try {
      const wsTier = await Workspace.findById(content.workspaceId).select('organizationId').lean();
      if (wsTier?.organizationId) {
        const tier = (await tierService.getOrgTierConfig(wsTier.organizationId))?.tier || '';
        preset = tierToPreset(tier);
      }
    } catch { /* best-effort — falls back to base */ }

    const outlineLocale = resolveLocale(content.country, content.language);
    const outlineRes = await engineFetch('/api/recommend-outline', {
      preset,
      body: {
        keyword,
        keywords: targetKeywordList(content),
        competitor_pages: competitorPages,
        people_also_ask: (content.peopleAlsoAsk || []).slice(0, 5),
        related_searches: (content.relatedSearches || []).slice(0, 5),
        structure: structureToSnakeCase((content.contentBrief && content.contentBrief.structure) || []),
        terms: termsToSnakeCase(((content.contentBrief && content.contentBrief.terms) || []).slice(0, 15)),
        ai_conversations: (content.aiConversations || []).slice(0, 3),
        language_code: outlineLocale.languageCode, // A12: localize headings/rationale
      },
      timeoutMs: 30000,
    });

    if (!outlineRes.ok) {
      const errBody = await outlineRes.text();
      console.error(`[regenerate-outline] engine returned ${outlineRes.status}: ${errBody}`);
      return res.status(outlineRes.status).json({ error: 'Outline generation failed' });
    }

    const raw = await outlineRes.json();
    const curated = curateRecommendedOutline(raw);

    // Phase 6: charge brief/outline (20) only on a successful regeneration. The
    // mandatory initial /analyze is NOT charged (product decision) — this
    // discretionary re-run is. Free draws from the 200 sample pool.
    await creditService.deductForRequest(req, { metadata: { contentId: content._id.toString() } });

    // Persist to DB
    await Content.findByIdAndUpdate(content._id, { $set: { recommendedOutline: curated } });

    console.log(`[regenerate-outline] new outline: H1 + ${(curated?.sections || []).length} sections`);
    res.json(curated);
  } catch (err) {
    console.error('regenerateOutline error:', err.message);
    res.status(500).json({ error: 'Failed to regenerate outline' });
  }
};

// ─── GET /:workspaceNumber/site/bot-access — AI crawler access audit (Rec 7) ───
// Deterministic robots.txt + CDN dual-UA check via the engine. The report is
// cached on the Site for 7 days; ?refresh=1 forces a live re-check.
const BOT_ACCESS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Curate the engine's snake_case bot-access report into the camelCase shape
// the rest of the API returns. Presentation-only: the raw engine report is what
// we persist on the Site (storage stays engine-native), so this runs at the
// output boundary for BOTH the fresh and cached paths — no migration of
// previously cached reports is needed.
function curateBotAccess(report) {
  if (!report) return null;
  return {
    robotsUrl: report.robots_url,
    robotsStatus: report.robots_status,
    verdicts: (report.verdicts || []).map((v) => ({
      bot: v.bot,
      allowed: v.allowed,
      source: v.source,
    })),
    ...(report.cdn_block && {
      cdnBlock: {
        normalStatus: report.cdn_block.normal_status,
        botUaStatus: report.cdn_block.bot_ua_status,
        blocked: report.cdn_block.blocked,
      },
    }),
    guidance: report.guidance || [],
  };
}

const getBotAccess = async (req, res) => {
  try {
    // Sites fix W1: the oldest UNLOCKED site with a fixed sort (not index
    // order), else the oldest locked one (the robots check needs only its
    // address). A full document: the report is saved back on it.
    const { SITE_SORT, siteHomeUrl } = require('../services/gscSiteResolver');
    const siteFilter = { workspaceId: req.workspace._id, url: { $nin: [null, ''] } };
    const site = (await Site.findOne({ ...siteFilter, locked: { $ne: true } }, null, { sort: SITE_SORT }))
      || (await Site.findOne(siteFilter, null, { sort: SITE_SORT }));
    if (!site) return res.status(404).json({ error: 'No site configured for this workspace' });

    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    if (!refresh && site.botAccess && site.botAccessCheckedAt
        && (Date.now() - new Date(site.botAccessCheckedAt).getTime()) < BOT_ACCESS_TTL_MS) {
      return res.json({ botAccess: curateBotAccess(site.botAccess), checkedAt: site.botAccessCheckedAt, cached: true });
    }

    const engineRes = await engineFetch('/api/bot-access', {
      body: { url: siteHomeUrl(site) || site.url },
      timeoutMs: 25000, // engine worst case ≈20s (robots 10s + parallel probes 10s) + headroom
    });
    if (!engineRes.ok) {
      const text = await engineRes.text();
      console.error('getBotAccess engine error:', engineRes.status, text.slice(0, 200));
      return res.status(engineRes.status === 400 ? 400 : 503).json({ error: 'Bot access check unavailable' });
    }
    const report = await engineRes.json();

    site.botAccess = report;
    site.botAccessCheckedAt = new Date();
    site.markModified('botAccess'); // Mixed path — be explicit
    await site.save();

    res.json({ botAccess: curateBotAccess(report), checkedAt: site.botAccessCheckedAt, cached: false });
  } catch (err) {
    // Same infrastructure/bug split as scoreTerms: stuck engine → 504,
    // unreachable engine → 502, anything else → 500.
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      console.error('getBotAccess: engine timed out');
      return res.status(503).json({ error: 'Bot access check timed out' });
    }
    if (err instanceof TypeError) {
      console.error('getBotAccess: engine unreachable:', err.message);
      return res.status(503).json({ error: 'Bot access check unavailable' });
    }
    console.error('getBotAccess error:', err.message);
    res.status(500).json({ error: 'Failed to check bot access' });
  }
};

// ─── GET /:workspaceNumber/content/:contentNumber/outcomes (Rec 14) ─────────
// Time-ordered outcome snapshots + first-vs-latest deltas for the editor's
// Results panel. Read-only Mongo query — no engine/GSC calls at request time.
const getOutcomes = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    const outcomeService = require('../services/outcomeService');
    const series = await outcomeService.getOutcomeSeries(content._id, 180);
    const delta = outcomeService.computeDelta(series);
    // S10: Search Console numbers need sites:read (the client role has
    // analysis:read but not sites:read). The route stays open; only the GSC
    // fields are stripped, so the score and AI visibility still show.
    const { roleHasPermission } = require('../middleware/orgWideManage');
    const canReadSites = await roleHasPermission(req.workspaceRole, 'sites', 'read').catch(() => false);
    if (!canReadSites) {
      const GSC_SERIES = ['gscPosition', 'gscClicks', 'gscImpressions'];
      const GSC_DELTA = ['positionDelta', 'positionFirst', 'positionLast', 'clicksDelta'];
      const stripped = (series || []).map((row) => {
        const out = { ...row };
        for (const k of GSC_SERIES) out[k] = null;
        return out;
      });
      const outDelta = { ...delta };
      for (const k of GSC_DELTA) outDelta[k] = null;
      return res.json({ series: stripped, delta: outDelta, gscHidden: true });
    }
    res.json({ series, delta });
  } catch (err) {
    console.error('getOutcomes error:', err.message);
    res.status(500).json({ error: 'Failed to fetch outcomes' });
  }
};

module.exports = {
  triggerAnalysis, getBenchmark, reanalyze, retryAnalysis, runAnalysis, startAnalysis,
  // AI Search audit A2/A5: the one run claim (contentController uses it too)
  // and the stranded-run sweep (index.js: boot + every minute).
  claimAnalysisRun, sweepStrandedAnalyses, STALE_RUN_MS, LEGACY_STALE_RUN_MS,
  // AI Search re-trace A3: the audit counted at a paid claim and its give-back.
  countAudit, giveBackAudit,
  recoverInterruptedAnalyses, scoreTerms, importUrl, reanalyzeFreeFallthrough,
  internalLinks, getInternalLinks, storedLinkSuggestions, anchorInSections, readabilityCheck, regenerateOutline, curateCitationAppearance,
  getBotAccess, getOutcomes,
  // Exported for tests/notificationEvents.test.js — pins the recipient fallback
  // (actor → creator) and the guards, which are the parts easy to get wrong.
  notifyAnalysisOutcome,
  // Exported for the camelCase-boundary invariant test (tests/curationCamelCase.test.js).
  // These map engine snake_case → the API's camelCase contract; a forgotten
  // remap is exactly the bot-access leak the test guards against.
  _curators: {
    curateBenchmark, curateCompetitors, curateContentBrief, curateAiFormatData,
    curateCitationAppearance, curateCitationFormats, curateRecommendedOutline, curateBotAccess,
  },
};
