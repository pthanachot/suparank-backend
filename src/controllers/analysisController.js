const Content = require('../models/Content');
const Workspace = require('../models/Workspace');
const Site = require('../models/Site');
const tierService = require('../services/tierService');
const costLedger = require('../services/costLedgerService');
const creditService = require('../services/creditService');
const { tierToPreset } = require('../config/modelPreset');
const { engineFetch } = require('../services/analysisEngine');
const { resolveLocale } = require('../config/locales');
const { normalizeUrl } = require('../services/urlNormalize');
const { recordObservation } = require('./observeController');
const notificationService = require('../services/notificationService');
const {
  ANALYSIS_ERROR_CODES, classifyAnalysisFailure, failureFields, presentAnalysisError,
} = require('../services/analysisErrors');
const { claimArticleSlot } = require('../services/articleQuotaService');
const { servedBenchmark, servedContentBrief, servedCompetitorPages, targetKeywordList, aiSearchStatus } = require('../services/termPhraseGate');

// Workspace resolved by permissions middleware (req.workspace).
// This helper finds the content within that workspace.
async function resolveContent(req, res) {
  const { contentNumber } = req.params;
  const content = await Content.findByNumber(req.workspace._id, contentNumber);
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
    pipelineCost: brief.pipeline_cost || 0,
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
const JOB_POLL_MS = Number(process.env.ENGINE_JOB_POLL_MS) || 5000;
// Sized WITH the engine's queue bound: ENGINE_MAX_QUEUED_ANALYZE (12) ÷ 4
// concurrent × 5-min worst-case run = 15 min worst-case tail wait. Raise the
// two together or tail jobs will outlive their poller.
const JOB_POLL_BUDGET_MS = 15 * 60 * 1000;

async function analyzeViaEngine(analyzeBody, preset) {
  const submitRes = await engineFetch('/api/analyze/jobs', {
    body: analyzeBody,
    preset,
    timeoutMs: 30000,
  });
  if (submitRes.status === 404 || submitRes.status === 405) {
    // Old engine without the jobs API — synchronous fallback.
    return engineFetch('/api/analyze', { body: analyzeBody, preset, timeoutMs: 330000 });
  }
  if (!submitRes.ok) {
    return submitRes; // shed (503 queue full) etc. — caller reads status/text
  }
  const submit = await submitRes.json();
  const jobId = submit.job_id;
  if (!jobId) {
    return { ok: false, status: 502, text: async () => 'engine job submit returned no job_id' };
  }

  const deadline = Date.now() + JOB_POLL_BUDGET_MS;
  // A submit that is already done (engine cache hit) resolves on the first
  // poll; skip the initial sleep for it.
  let sleepFirst = submit.status !== 'done';
  while (Date.now() < deadline) {
    if (sleepFirst) {
      await new Promise((resolve) => setTimeout(resolve, JOB_POLL_MS));
    }
    sleepFirst = true;
    let pollRes;
    try {
      pollRes = await engineFetch(`/api/analyze/jobs/${jobId}`, { method: 'GET', timeoutMs: 30000 });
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
      return { ok: true, status: 200, json: async () => job.result };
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
// attempt (which bills only on success — see the charge hook below), so a hiccup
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
// handler. Never double-bills: runAnalysis charges only after a full success.
async function analyzeWithRetry(analyzeBody, preset, meta = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= ANALYZE_MAX_RETRIES; attempt++) {
    try {
      const res = await analyzeViaEngine(analyzeBody, preset);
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
    if (attempt < ANALYZE_MAX_RETRIES && isRetryableEngineError(lastErr.message)) {
      const wait = analyzeRetryBackoffMs(attempt);
      console.warn(`[analysis] analyze attempt ${attempt + 1}/${ANALYZE_MAX_RETRIES + 1} failed: ${String(lastErr.message).slice(0, 140)} — retrying in ${wait}ms`);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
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

async function runAnalysis(contentId, opts = {}) {
  // Hoisted so the outer catch can address a failure notification. `const`
  // inside the try would be out of scope there.
  let content = null;
  try {
    content = await Content.findById(contentId);
    if (!content) return;

    // Read BEFORE this run writes analyzedAt further down — by the time the
    // outcome is notified, every run looks like it has been analyzed. This is
    // what makes "first analysis" a property of the piece rather than of the
    // route that happened to start it. A failed first attempt leaves analyzedAt
    // unset, so the retry that finally succeeds still counts as the first.
    const wasNeverAnalyzed = !content.analyzedAt;

    const keywords = content.targetKeywords;
    if (!keywords || keywords.length === 0) {
      // Not a failure — there's simply nothing to analyze yet. Leave it idle so
      // the editor shows "not analyzed" instead of a scary error. The trigger /
      // reanalyze routes 400 before this; this is the defensive fallback.
      await Content.findByIdAndUpdate(contentId, {
        $set: { analysisStatus: 'idle', analysisError: '', analysisErrorCode: '' },
      });
      return;
    }

    await Content.findByIdAndUpdate(contentId, {
      $set: { analysisStatus: 'analyzing', analysisError: '', analysisErrorCode: '' },
    });

    // Phase 4: resolve the org tier once → model preset for the engine pipeline
    // (Free → "budget" = flash-lite everywhere; paid → base). Reused below for
    // the analyze/outline X-Model-Preset header and for tagging the cost-ledger rows.
    let orgId = null;
    let tier = '';
    try {
      const wsTier = await Workspace.findById(content.workspaceId).select('organizationId').lean();
      orgId = wsTier?.organizationId || null;
      if (orgId) {
        const resolved = await tierService.getOrgTierConfig(orgId);
        tier = resolved?.tier || '';
      }
    } catch { /* best-effort — model selection falls back to base */ }
    const preset = tierToPreset(tier);

    // Issue 2 (A4): resolve the content's market + language into provider locale
    // params (gl/hl for Serper, location_code/language_code for DataForSEO) and
    // forward them on the SEO-corpus calls below — /api/discover and /api/analyze,
    // plus /api/recommend-outline (A12: localizes the outline headings/rationale).
    // NOT forwarded to /api/ai-format-recommend (AEO branch, deferred). Empty
    // country/language falls back to US/English — byte-identical to pre-locale
    // behavior.
    const locale = resolveLocale(content.country, content.language);
    const localeBody = {
      gl: locale.gl,
      hl: locale.hl,
      location_code: locale.locationCode,
      language_code: locale.languageCode,
    };

    // Step 1: Discover (SERP data, related searches, PAA, volumes)
    let discoverData = {};
    try {
      const discoverRes = await engineFetch('/api/discover', {
        body: { keywords, ...localeBody },
        timeoutMs: 60000,
      });
      if (discoverRes.ok) {
        discoverData = await discoverRes.json();
      }
    } catch (err) {
      console.error('[analysis] discover failed:', err.message);
    }

    // Extract selected URLs from discover candidates to feed into analyze (cap at 5)
    const candidates = discoverData.candidates || [];
    const selectedUrls = candidates.filter((c) => c.selected).map((c) => c.url).slice(0, 5);

    // Step 2: Analyze (full pipeline — 5 min timeout to match engine)
    let contentBrief = {};
    let competitorPages = [];
    let analyzeData = {};
    try {
      const analyzeBody = { keywords, ...localeBody };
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
      const analyzeRes = await analyzeWithRetry(analyzeBody, preset, { userId: content.userId, contentNumber: content.contentNumber });
      if (analyzeRes.ok) {
        analyzeData = await analyzeRes.json();
        contentBrief = analyzeData.content_brief || {};
        competitorPages = analyzeData.competitor_pages || [];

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
          // Re-recording it here would double-count COGS in the ledger.
          const steps = analyzeData.cache_hit
            ? []
            : (Array.isArray(analyzeData.pipeline_steps) ? analyzeData.pipeline_steps : []);
          const pipelineCost = analyzeData.cache_hit ? 0 : (Number(contentBrief.pipeline_cost) || 0);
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
      // QA B09: the raw engine error is for the logs only. The row stores a
      // stable code + friendly copy ('transient: ' prefixed when the retry is
      // free — see services/analysisErrors for the format).
      const failure = failureFields(err && err.message);
      console.error(`[analysis] analyze failed (${failure.analysisErrorCode}) for ${contentId}:`, err && err.message);
      await Content.findByIdAndUpdate(contentId, { $set: failure });
      await notifyAnalysisOutcome(content, opts, false);
      return;
    }

    // AI conversations come from the analyze response (bare keyword + targeted prompts)
    const aiConversations = (analyzeData.conversations || []).map((c) => ({
      engine: c.engine || '',
      prompt: c.prompt || '',
      answer: c.answer || '',
      citations: c.citations || [],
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
    if (aiAnswerAnalysis) {
      console.log(`[analysis] received AI answer analysis with ${(aiAnswerAnalysis.query_groups || []).length} query groups`);
    }
    // QA B84: the engine now says why the analysis is missing. Log it (and the
    // warnings the backend used to drop) so an empty AI Search card is traceable.
    if (analyzeData.ai_answer_analysis_status && analyzeData.ai_answer_analysis_status !== 'ok') {
      console.warn(`[analysis] AI answer analysis ${analyzeData.ai_answer_analysis_status}: ${analyzeData.ai_answer_analysis_reason || ''}`);
    }
    if (Array.isArray(analyzeData.warnings) && analyzeData.warnings.length > 0) {
      console.warn(`[analysis] engine warnings: ${analyzeData.warnings.join(' | ')}`);
    }


    // Per-URL crawl failures (SSRF block, timeout, 4xx, empty body). The engine
    // surfaces these so an operator can see WHY a requested competitor page is
    // missing from the benchmark; previously they were silently dropped.
    const crawlErrors = (Array.isArray(analyzeData.crawl_errors) ? analyzeData.crawl_errors : [])
      .map((e) => ({ url: e?.url || '', reason: e?.reason || '' }))
      .filter((e) => e.url || e.reason);
    if (crawlErrors.length > 0) {
      console.warn(
        `[analysis] ${crawlErrors.length} crawl error(s): ` +
          crawlErrors.map((e) => `${e.url} → ${e.reason}`).join('; ')
      );
    }

    // Steps 3+4: Run AI Format Recommend + Recommend Outline in PARALLEL
    let aiFormatData = null;
    let recommendedOutline = null;

    const [formatResult, outlineResult] = await Promise.allSettled([
      // Step 3: AI Format Recommend
      engineFetch('/api/ai-format-recommend', {
        body: { keywords },
        timeoutMs: 60000,
      }).then(async (res) => {
        if (res.ok) {
          const data = await res.json();
          console.log(`[analysis] ai-format-recommend returned ${(data.nlp_terms || []).length} NLP terms`);
          return data;
        }
        return null;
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
          ai_conversations: aiConversations,
          language_code: locale.languageCode, // A12: localize headings/rationale
        },
        timeoutMs: 60000,
      }).then(async (res) => {
        if (res.ok) {
          const data = await res.json();
          console.log(`[analysis] recommend-outline returned H1 + ${(data.sections || []).length} sections`);
          return data;
        }
        return null;
      }),
    ]);

    if (formatResult.status === 'fulfilled') {
      aiFormatData = formatResult.value;
    } else {
      console.error('[analysis] ai-format-recommend failed (non-fatal):', formatResult.reason?.message);
    }

    if (outlineResult.status === 'fulfilled') {
      recommendedOutline = outlineResult.value;
    } else {
      console.error('[analysis] recommend-outline failed (non-fatal):', outlineResult.reason?.message);
    }

    // Rec 3: the citation appearance-rate signal rides the analyze response's
    // `ai_analysis.citation_appearance` — the ANALYSIS ENGINE samples real AI
    // answers (parent + fan-out queries, per-engine conversations) and
    // aggregates how consistently each domain is cited
    // (aisearch.ComputeCitationAppearance). Present whenever the run's AEO
    // branch succeeded; resolves to [] when AI engines are unconfigured or the
    // branch failed — degrade by omission, never synthesize appearance rows
    // from empty data. (P2.4: this comment previously described the
    // pre-AEO-branch engine and claimed ai_analysis is always absent.)
    const curatedAiFormat = aiFormatData ? curateAiFormatData(aiFormatData) : null;
    const citationAppearance = curateCitationAppearance(analyzeData.ai_analysis?.citation_appearance);
    // Attach only when the format payload exists — never persist a partial
    // aiFormatData missing its required-shape fields. If ai-format-recommend
    // failed (curatedAiFormat null), the AI section is degraded anyway and we
    // keep aiFormatData honestly null rather than a citationAppearance-only stub.
    if (curatedAiFormat && citationAppearance.length > 0) {
      curatedAiFormat.citationAppearance = citationAppearance;
    }
    // Engine Phase 4 (type-aware benchmarks): the per-engine citation-format
    // census + advisory ALSO ride the analyze response's ai_analysis (the
    // ai-format-recommend response never carries them). Attached with the
    // same guard as citationAppearance: only onto an existing format payload.
    const citationFormats = curateCitationFormats(analyzeData.ai_analysis?.citation_formats);
    if (curatedAiFormat && citationFormats.length > 0) {
      curatedAiFormat.citationFormats = citationFormats;
      curatedAiFormat.citationFormatSignal = analyzeData.ai_analysis?.citation_format_signal || '';
    }

    // Step 5: Save curated results to DB
    const updates = {
      analysisStatus: 'ready',
      analysisError: '',
      analysisErrorCode: '',
      analyzedAt: new Date(),
      driftDetected: null, // Rec 10: a fresh analysis clears any drift flag
      benchmark: curateBenchmark(contentBrief),
      intent: contentBrief.intent || null,
      competitors: curateCompetitors(candidates),
      // A15: stamp the language onto the persisted brief — it is the scoring lens
      // of record (Phase B reads it to pick the stemmer for score/re-analyze).
      contentBrief: { ...(curateContentBrief(contentBrief) || {}), language: locale.languageCode },
      relatedSearches: discoverData.related_searches || [],
      peopleAlsoAsk: discoverData.people_also_ask || [],
      keywordVolumes: discoverData.keyword_volumes || [],
      aiFormatData: curatedAiFormat,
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
      recommendedOutline: curateRecommendedOutline(recommendedOutline),
      aiConversations,
      aiAnswerAnalysis,
      crawlErrors,
    };

    await Content.findByIdAndUpdate(contentId, { $set: updates });
    console.log(`[analysis] completed for content ${contentId}`);

    // Rec 14: snapshot the outcome baseline at every successful (re)analysis —
    // the first analysis captures "before", each reanalysis an "after" point.
    // Best-effort: an outcome hiccup must never fail the analysis itself.
    try {
      const outcomeService = require('../services/outcomeService');
      const snapDoc = await Content.findById(contentId)
        .select('score targetKeywords trackedPrompts workspaceId publishedUrl').lean();
      if (snapDoc) await outcomeService.snapshotContent(snapDoc, { source: 'reanalyze' });
    } catch (e) {
      console.error('[analysis] outcome snapshot failed (non-fatal):', e.message);
    }

    // Phase 6: charge re-score (10) ONLY on a fully successful re-analysis. This
    // line is reached only when the whole pipeline succeeded — every failure path
    // (no keywords, engine unreachable, parse error) returns/throws early to
    // 'failed' above and never gets here, so an outage or a zero-keyword re-run
    // is NOT billed (review MAJOR: the prior charge-at-trigger billed those).
    // opts.bill is set only by reanalyze; the free initial /analyze passes nothing.
    // chargeAction re-resolves tier/flag + affordability and is orphan-sweep safe.
    if (opts.bill) {
      const charge = await creditService.chargeAction(opts.bill.action, {
        orgId,
        userId: opts.bill.userId,
        workspaceId: content.workspaceId,
        metadata: { contentId: contentId.toString(), reScore: true },
      });
      console.log(`[analysis] re-score charged ${charge.deducted} (${charge.reason}) for ${contentId}`);
    }
    // QA B04: count the audit now that the result is delivered. After the
    // charge, so a charge that throws does not also spend an audit.
    await countAuditOnSuccess(opts);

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

    // "Your content editor is ready" — emitted LAST, so it fires only on a fully
    // successful run and can never be contradicted by the outer catch. If a
    // post-status step throws (e.g. the re-score charge below is NOT wrapped),
    // control jumps to that catch, which flips the status to 'failed' and sends
    // the failed notification instead — exactly one outcome notification per
    // run, always matching the final persisted analysisStatus.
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
    await Content.findByIdAndUpdate(contentId, {
      $set: failureFields(msg, 'server_error'),
    }).catch(() => {});
    // `content` may be undefined here (if the initial findById threw);
    // notifyAnalysisOutcome guards for that and no-ops. Only one failed path
    // ever runs per analysis — the inner analyze catch returns, so it and this
    // outer catch never both fire for the same run (no double notification).
    await notifyAnalysisOutcome(content, opts, false);
  }
}

// Every caller invokes runAnalysis fire-and-forget. This is the boundary that
// guarantees it can never reject: an unhandled rejection exits the process on
// Node >=15, which would strand every OTHER in-flight analysis at 'analyzing'
// — the exact failure recoverInterruptedAnalyses below exists to clean up.
// Callers use this, never runAnalysis directly.
const startAnalysis = (contentId, opts) =>
  runAnalysis(contentId, opts).catch((err) => {
    console.error('[analysis] runAnalysis rejected:', (err && err.message) || String(err));
  });

// ─── STARTUP RECOVERY ──────────────────────────────────────────
// runAnalysis is an in-process fire-and-forget async function: no queue, no job
// row, no lease, no heartbeat. A document sits at 'analyzing' for the several
// minutes the engine pipeline takes, so ANY process death in that window
// (deploy, crash, OOM, nodemon reload on a file save) strands it there forever.
//
// That is not merely cosmetic. Every re-run route refuses to start while the
// status reads 'analyzing' — triggerAnalysis, reanalyze and retryAnalysis all
// 409 on it — because they treat the field as a liveness signal when it is only
// a flag. A stranded article is therefore permanently un-analyzable without a
// direct DB edit. This sweep is what makes the flag safe to trust.
//
// Mirrors the AiTracker scan and Sitemap crawl sweeps in index.js, and must run
// before the crons do. The 'transient: ' prefix is load-bearing: retryAnalysis
// only accepts a failure tagged transient, so a stranded article surfaces the
// FREE retry affordance instead of asking the user to pay for a fresh run —
// correct, because the interruption was our fault.
//
// Assumes a single backend instance, as the sibling sweeps already do. With two
// running, a boot of one would fail the other's genuinely in-flight analyses; a
// lease/heartbeat timestamp is the multi-instance-safe version.
//
// Deliberately NOT time-windowed, unlike the orphaned-credit sweep beside it in
// index.js. app.listen runs before this does, so an analysis started in the
// connect window can be swept mid-run — but that is self-healing (the live run's
// terminal write lands last, so the row ends at ready/failed correctly; the user
// may see a brief wrong status). Adding an `updatedAt` guard to close that would
// trade a cosmetic flash for a permanently stranded row whenever a crash lands
// just before a restart, and the sweep only runs at boot so nothing would ever
// revisit it. The race is the cheaper failure.
const recoverInterruptedAnalyses = async () => {
  const result = await Content.updateMany(
    { analysisStatus: { $in: ['pending', 'analyzing'] } },
    {
      $set: failureFields('Analysis interrupted by server restart', 'server_restart'),
    }
  );
  return (result && result.modifiedCount) || 0;
};

// ─── POST /:contentNumber/analyze — trigger analysis ───────────

const triggerAnalysis = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    if (content.analysisStatus === 'analyzing') {
      return res.status(409).json({ error: 'Analysis already in progress' });
    }

    // Phase 1: no keyword = nothing to research. Reject up front instead of
    // letting it become a scary "failed" analysis.
    if (!content.targetKeywords || content.targetKeywords.length === 0) {
      return res.status(400).json({ error: 'Add a target keyword to run the research.' });
    }

    // QA B24: starting an analysis is what counts a not-yet-counted article
    // (exactly once; a no-op for counted and pre-change documents).
    {
      const slot = await claimArticleSlot(content);
      if (!slot.ok) return res.status(429).json(slot.payload);
    }

    await Content.findByIdAndUpdate(content._id, {
      $set: { analysisStatus: 'pending' },
    });

    // QA B04 (review): the audit is counted when the analysis SUCCEEDS
    // (countAuditOnSuccess in the runner's success tail), the same as
    // /reanalyze. Counting it here spent one of the lifetime audits on an
    // analysis that then failed.
    // Fire-and-forget: run analysis in background
    startAnalysis(content._id, req.tierQuota ? { quota: req.tierQuota } : undefined);

    res.json({ analysisStatus: 'pending', message: 'Analysis started' });
  } catch (err) {
    console.error('triggerAnalysis error:', err.message);
    res.status(500).json({ error: 'Failed to trigger analysis' });
  }
};

// ─── GET /:contentNumber/benchmark — return saved analysis ─────

const getBenchmark = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    // Rec 11: keyword-tracking trend (additive — key absent when the content
    // isn't tracking, so untracked responses stay byte-identical). Series
    // failures degrade to an empty series, never break the benchmark.
    let tracking;
    if (Array.isArray(content.trackedPrompts) && content.trackedPrompts.length > 0) {
      try {
        const { getScanSeriesForPrompts } = require('../services/trackerSeriesService');
        const { series, lastScanAt } = await getScanSeriesForPrompts(req.workspace._id, content.trackedPrompts, 30);
        tracking = { enabled: true, prompts: content.trackedPrompts, lastScanAt, series };
      } catch (e) {
        console.error('getBenchmark tracking series failed:', e.message);
        tracking = { enabled: true, prompts: content.trackedPrompts, lastScanAt: null, series: [] };
      }
    }

    res.json({
      analysisStatus: content.analysisStatus,
      // QA B09: analysisError (legacy 'transient: ' + copy), analysisErrorCode,
      // analysisErrorMessage and analysisRetryFree. Never the raw engine text,
      // including for rows stored before this change.
      ...presentAnalysisError(content),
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
      contentBrief: servedContentBrief(content),
      relatedSearches: content.relatedSearches || [],
      peopleAlsoAsk: content.peopleAlsoAsk || [],
      keywordVolumes: content.keywordVolumes || [],
      aiFormatData: content.aiFormatData || null,
      // QA R5 B128: stored outlines are cleaned on read (chrome headings,
      // site-name titles, thin pages), like the engine now does at crawl time.
      competitorPages: servedCompetitorPages(content),
      recommendedOutline: content.recommendedOutline || null,
      aiConversations: content.aiConversations || [],
      aiAnswerAnalysis: content.aiAnswerAnalysis || null,
      // QA B84: explicit state for the AI Search card (optional for old clients).
      aiSearchStatus: aiSearchStatus(content),
      driftDetected: content.driftDetected || null, // Rec 10
      ...(tracking ? { tracking } : {}), // Rec 11 (additive)
    });
  } catch (err) {
    console.error('getBenchmark error:', err.message);
    res.status(500).json({ error: 'Failed to fetch benchmark' });
  }
};

/**
 * QA B04: count one audit for a paid re-analysis that succeeded. Never throws:
 * this runs in the success tail of runAnalysis, where a throw would flip a
 * finished analysis to "failed".
 */
async function countAuditOnSuccess(opts) {
  if (!opts || !opts.quota) return false;
  try {
    await tierService.incrementQuota(opts.quota);
    return true;
  } catch (e) {
    console.error('[analysis] audit count failed (non-fatal):', e && e.message);
    return false;
  }
}

/**
 * QA B40: middleware placed AHEAD of the audit-quota and credit gates on
 * POST /reanalyze. When the stored failure is one we retry for free (our
 * engine or provider failed, not the writer's input), the request is served by
 * the free retry instead: no audit, no credits, and no 402/429 for a writer who
 * is out of either. That makes the server choose the route, so no button can
 * pick the paid one by mistake (the setup wizard did). Anything else, and any
 * error here, continues to the paid path unchanged.
 */
const reanalyzeFreeFallthrough = async (req, res, next) => {
  let free = false;
  try {
    const content = await Content.findByNumber(req.workspace._id, req.params.contentNumber);
    free = !!content && content.analysisStatus === 'failed' && presentAnalysisError(content).analysisRetryFree === true;
  } catch {
    free = false;
  }
  if (!free) return next();
  return retryAnalysis(req, res);
};

// ─── POST /:contentNumber/reanalyze — force re-analysis ────────

const reanalyze = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    if (content.analysisStatus === 'analyzing') {
      return res.status(409).json({ error: 'Analysis already in progress' });
    }

    // Phase 1: reject a zero-keyword re-analysis up front (never a "failed" state).
    if (!content.targetKeywords || content.targetKeywords.length === 0) {
      return res.status(400).json({ error: 'Add a target keyword to run the research.' });
    }

    // QA B24: starting an analysis is what counts a not-yet-counted article
    // (exactly once; a no-op for counted and pre-change documents).
    {
      const slot = await claimArticleSlot(content);
      if (!slot.ok) return res.status(429).json(slot.payload);
    }

    await Content.findByIdAndUpdate(content._id, {
      $set: { analysisStatus: 'pending', analysisError: '', analysisErrorCode: '' },
    });

    // QA B04/B40: the audit is counted when the re-analysis SUCCEEDS (inside
    // runAnalysis, next to the credit charge), not here at the trigger. It
    // used to be counted here and never given back, so a re-analysis that
    // failed on our side cost 0 credits but one lifetime audit. The route's
    // quota gate still refuses a writer who is already at the limit; the
    // descriptor is request-scoped, so it is handed to the run.
    // Fire-and-forget. Phase 6: re-score (10) is charged INSIDE runAnalysis, on
    // success only (see its success hook) — NOT here at trigger — so an engine
    // outage or a zero-keyword content never bills. The rc('reScore') route gate
    // already ran the pre-flight 402, so the user had the credits when they asked.
    // refresh: an explicit re-analysis must bypass the engine's analyze-cache
    // read — the user is paying for fresh data, not a cached replay.
    startAnalysis(content._id, { bill: { action: 'reScore', userId: req.user?.userId }, quota: req.tierQuota || null, refresh: true });

    res.json({ analysisStatus: 'pending', message: 'Re-analysis started' });
  } catch (err) {
    console.error('reanalyze error:', err.message);
    res.status(500).json({ error: 'Failed to trigger re-analysis' });
  }
};

// ─── POST /:contentNumber/retry-analysis — free retry after a transient failure ──
// Our engine hiccupped (timeout / connection blip / restart). Retrying that is
// on us: no credit charge (no opts.bill) and no audit-quota hit. Server-gated to
// content actually in a transient-failed state, so it can't be abused as a free
// re-score. This route deliberately carries NO rq/rc billing middleware.
const retryAnalysis = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    if (content.analysisStatus === 'analyzing') {
      return res.status(409).json({ error: 'Analysis already in progress' });
    }
    // presentAnalysisError also classifies rows stored before the code field
    // existed, so an old provider-401 failure gets its free retry too.
    if (content.analysisStatus !== 'failed' || !presentAnalysisError(content).analysisRetryFree) {
      return res.status(409).json({ error: 'Nothing to retry for free. Run a fresh analysis instead.' });
    }

    // QA B24: starting an analysis is what counts a not-yet-counted article
    // (exactly once; a no-op for counted and pre-change documents).
    {
      const slot = await claimArticleSlot(content);
      if (!slot.ok) return res.status(429).json(slot.payload);
    }

    await Content.findByIdAndUpdate(content._id, {
      $set: { analysisStatus: 'pending', analysisError: '', analysisErrorCode: '' },
    });

    // No opts.bill → not charged on success; no incrementQuota → truly free.
    startAnalysis(content._id, { refresh: true });

    res.json({ analysisStatus: 'pending', message: 'Retrying analysis' });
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
    const site = await Site.findOne({ workspaceId: req.workspace._id, url: { $nin: [null, ''] } });
    if (!site) return res.status(404).json({ error: 'No site configured for this workspace' });

    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    if (!refresh && site.botAccess && site.botAccessCheckedAt
        && (Date.now() - new Date(site.botAccessCheckedAt).getTime()) < BOT_ACCESS_TTL_MS) {
      return res.json({ botAccess: curateBotAccess(site.botAccess), checkedAt: site.botAccessCheckedAt, cached: true });
    }

    const engineRes = await engineFetch('/api/bot-access', {
      body: { url: site.url },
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
    res.json({ series, delta: outcomeService.computeDelta(series) });
  } catch (err) {
    console.error('getOutcomes error:', err.message);
    res.status(500).json({ error: 'Failed to fetch outcomes' });
  }
};

module.exports = {
  triggerAnalysis, getBenchmark, reanalyze, retryAnalysis, runAnalysis, startAnalysis,
  recoverInterruptedAnalyses, scoreTerms, importUrl, reanalyzeFreeFallthrough, countAuditOnSuccess,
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
