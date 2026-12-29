const mongoose = require('mongoose');
const Counter = require('./Counter');
const { SUPPORTED_LANGUAGE_CODES } = require('../config/locales');

/* ───────────── sub-schemas (match frontend editor types)  ───────────── */

const faqItemSchema = new mongoose.Schema(
  { question: String, answer: String },
  { _id: false }
);

const ctaDataSchema = new mongoose.Schema(
  { buttonText: String, url: String, style: { type: String, enum: ['primary', 'outline'] }, description: String },
  { _id: false }
);

const codeDataSchema = new mongoose.Schema(
  { language: String, code: String },
  { _id: false }
);

const toggleDataSchema = new mongoose.Schema(
  { summary: String, content: String },
  { _id: false }
);

const embedDataSchema = new mongoose.Schema(
  {
    url: String,
    embedType: { type: String, enum: ['youtube', 'twitter', 'generic'] },
    embedUrl: String,
  },
  { _id: false }
);

const tableDataSchema = new mongoose.Schema(
  {
    headers: [String],
    rows: [[String]],
    caption: String,
    columnAligns: [{ type: String, enum: ['left', 'center', 'right'] }],
    showHeader: Boolean,
    stripedRows: Boolean,
  },
  { _id: false }
);

const blockSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    type: {
      type: String,
      required: true,
      enum: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'ol', 'quote', 'img', 'toc', 'faq', 'cta', 'table', 'code', 'divider', 'toggle', 'embed'],
    },
    text: { type: String, default: '' },
    src: String,
    alt: String,
    // caption/indent/toggleData/embedData were missing here — Mongoose strict
    // mode silently stripped them on every save, so toggle/embed blocks and
    // image captions never survived a reload even when the editor sent them.
    caption: String,
    width: Number,
    align: { type: String, enum: ['left', 'center', 'right', 'justify'] },
    indent: Number,
    // Measured pixel size of an image's source. Drives the width/height
    // attributes in the export (reserved layout box → no CLS) and the
    // low-resolution warning in the editor.
    intrinsicWidth: Number,
    intrinsicHeight: Number,
    // Transient: marks an imported/pasted image whose shape-based sizing is
    // still pending its first load. Persisted so an autosave that lands before
    // the image loads does not strand it un-sized (which is exactly what
    // strict mode did to caption/indent/toggleData above).
    autoSize: Boolean,
    // QA B26: checklist item. Only on `li` blocks; a boolean makes the bullet
    // a checkbox (absent = ordinary bullet). Without it here, strict mode
    // stripped the field on save and every checklist came back as bullets.
    checked: Boolean,
    // QA B72: `default: undefined`, not Mongoose's implicit []. The implicit
    // default made the server return every block with `faqItems: []`, a key the
    // editor's own blocks do not carry, so identical content compared as
    // different and raised a false "Unsaved changes" banner.
    faqItems: { type: [faqItemSchema], default: undefined },
    ctaData: ctaDataSchema,
    tableData: tableDataSchema,
    codeData: codeDataSchema,
    toggleData: toggleDataSchema,
    embedData: embedDataSchema,
  },
  { _id: false }
);

const versionSnapshotSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    // QA B62: stable number assigned by the server when the snapshot is made
    // (Content.versionSeq). Absent on snapshots stored before it existed.
    seq: Number,
    // 'auto' = a safety copy the editor made ("Before AI edit", ...);
    // 'manual' = the writer clicked Save version. Absent on older snapshots
    // (contentVersionController.kindOf classifies those by label).
    kind: { type: String, enum: ['manual', 'auto'] },
    // QA R10 N3: a KEPT automatic copy (the pre-AI original, the two conflict
    // copies, "Before bulk delete", "Before large deletion"). Never removed to
    // make room at the cap and never expired by the plan's window. At most 3
    // per article (contentVersionController.MAX_PROTECTED); the oldest kept
    // copy turns into an ordinary automatic one when a 4th arrives.
    protected: Boolean,
    label: String,
    timestamp: { type: Number, required: true },
    blocks: [blockSchema],
  },
  { _id: false }
);

// QA R5: authorId (the writer's user id) decides who may edit or delete a
// comment (contentController.mayManageComment). Absent on comments written
// before it existed; those are matched on authorEmail.
const commentReplySchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    text: { type: String, required: true },
    authorId: String,
    authorEmail: { type: String, required: true },
    authorName: String,
    createdAt: { type: Number, required: true },
  },
  { _id: false }
);

const commentSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    blockId: { type: String, required: true },
    selectedText: String,
    text: { type: String, required: true },
    authorId: String,
    authorEmail: { type: String, required: true },
    authorName: String,
    createdAt: { type: Number, required: true },
    resolvedAt: Number,
    replies: { type: [commentReplySchema], default: [] },
  },
  { _id: false }
);

const auditCriterionSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    score: { type: Number, required: true, min: 1, max: 10 },
    status: { type: String, enum: ['good', 'warning', 'fail'], required: true },
    feedback: { type: String, required: true },
  },
  { _id: false }
);

const auditResultSchema = new mongoose.Schema(
  {
    overallScore: { type: Number, required: true, min: 0, max: 100 },
    summary: { type: String, required: true },
    criteria: { type: [auditCriterionSchema], required: true },
    contentHash: { type: String, required: true },
    createdAt: { type: Number, required: true },
    model: { type: String, default: 'moonshotai/kimi-k2.5' }, // label only; the audit stores the model that answered
  },
  { _id: false }
);

// AI Search audit C2/D4: the inputs that decide what an analysis is about.
// keywords are trimmed and lowercased (services/analysisErrors.analysisInputsOf).
const analysisInputsSchema = new mongoose.Schema(
  {
    keywords: { type: [String], default: undefined },
    country: String,
    language: String,
    contentType: String,
  },
  { _id: false }
);

/* ───────────── main content schema ───────────── */

const contentSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
      index: true,
    },
    contentNumber: { type: Number, required: true, unique: true },

    // Core content
    title: { type: String, default: 'Untitled' },
    // QA R12: the SEO meta title (<title> in exports). Empty means "use the
    // article title", so articles saved before this field behave as before.
    metaTitle: { type: String, default: '' },
    slug: { type: String, default: '' },
    description: { type: String, default: '' },
    blocks: [blockSchema],

    // SEO & metrics
    targetKeywords: {
      type: [String],
      default: [],
      validate: [arr => arr.length <= 5, 'Maximum 5 keywords allowed'],
    },
    // The existing page being optimized, when this content was started from a
    // GSC striking-distance opportunity ("improve /blog/x that ranks #12").
    // Lets the editor show/import the target page so the user improves it
    // rather than creating a second page that competes with their own.
    targetPageUrl: { type: String, default: '' },
    // Position snapshot when this draft was started from a GSC
    // striking-distance opportunity — lets us show how far the page moved.
    strikingSnapshot: {
      positionAtStart: { type: Number, default: null },
      siteId: { type: mongoose.Schema.Types.ObjectId, ref: 'Site', default: null },
      dateRange: { type: String, default: '' },
      snapshotAt: { type: Date, default: null },
      // Sites fix W9: the query and page the start position belongs to, so
      // the movement check never compares two different keywords.
      keyword: { type: String, default: '' },
      page: { type: String, default: '' },
      // Sites fix L10: the property, so a removed and re-added site (new
      // _id) still resolves.
      gscPropertyId: { type: String, default: '' },
      // Sites fix D14: positionAtStart is read by the SERVER at snapshot
      // time over the same 7-day window the movement check uses (dateRange
      // '7d'); these are that window's dates (YYYY-MM-DD). Empty on legacy
      // snapshots, whose start was a client-sent average over dateRange.
      windowStart: { type: String, default: '' },
      windowEnd: { type: String, default: '' },
      // Why positionAtStart is null ('' when it is set): 'storage_off',
      // 'no_site', 'not_connected', 'needs_reconnect', 'not_ranking',
      // 'no_keyword', 'timeout' or a decision-8 GSC code.
      positionReason: { type: String, default: '' },
    },
    // The live URL where this content is published (set at export or in content
    // settings). Enables GSC "decay" opportunities (Rec 15): declining Search
    // Console pages are matched to content by normalized publishedUrl.
    publishedUrl: { type: String, default: '' },
    // GSC striking-distance queries the user chose to optimize for via the
    // Opportunities "Apply" action. Merged (deduped, capped) into the writing
    // brief's secondaryKeywords so the whole scoring loop targets them.
    appliedGscQueries: { type: [String], default: [] },
    country: { type: String, default: '' },
    device: { type: String, enum: ['desktop', 'mobile', ''], default: '' },
    // Content/analysis language (ISO 639-1). Drives locale-aware SERP/volume
    // fetch, prompts, and scoring (Issue 2 Phase A+). Defaults to English so
    // pre-existing content and non-localized create paths are unaffected.
    language: { type: String, enum: SUPPORTED_LANGUAGE_CODES, default: 'en' },
    score: { type: Number, default: 0, min: 0, max: 100 },
    wordCount: { type: Number, default: 0 },

    // Organization
    status: {
      type: String,
      enum: ['draft', 'optimizing', 'done', 'published', 'scheduled'],
      default: 'draft',
    },
    folder: { type: String, default: '' },
    platform: { type: String, default: '' },

    // Wizard selections (from article creation flow)
    contentType: {
      type: String,
      enum: ['serp-based', 'blog-post', 'landing-page', 'comparison', 'listicle',
             'product-page', 'category-page', 'service-page', 'llm-optimized',
             'homepage', 'glossary', 'documentation', 'faq', ''],
      default: '',
    },
    contentContext: { type: String, default: '' },
    targetWordCount: { type: Number, default: 0 },
    // writingMode removed: the wizard step that set it asked the user to commit
    // to "write it yourself" vs "generate", but nothing ever read the field —
    // both paths stayed fully available in the editor either way. Its only real
    // effect was a ?reviewOutline query param, now rehomed as an editor action.
    // Optional writing-style reference — the contentNumber of another draft in
    // the SAME workspace whose markdown will be appended to the engine brief's
    // authorContext with a "STYLE ONLY" instruction. Lets users keep the voice
    // consistent across articles without copying any facts or topics.
    styleReferenceContentNumber: { type: Number, default: null },

    // Version history
    versions: {
      type: [versionSnapshotSchema],
      default: [],
      validate: [arr => arr.length <= 10, 'Maximum 10 version snapshots allowed'],
    },
    // Per-document counter behind versions[].seq. Only ever grows, so a number
    // is never reused after a delete. No default: a missing counter tells
    // contentVersionController to start above the document's existing rows.
    versionSeq: { type: Number, min: 0 },

    // Comments
    comments: { type: [commentSchema], default: [] },

    // Content audit results
    audits: { type: [auditResultSchema], default: [] },

    // Writing quality audit results
    writingQualityAudits: { type: [auditResultSchema], default: [] },

    // Engine analysis results (persisted from Go engine)
    analysisStatus: {
      type: String,
      enum: ['idle', 'pending', 'analyzing', 'ready', 'failed'],
      default: 'idle',
    },
    analysisError: { type: String, default: '' },
    // QA B09/B40: stable machine code for a failed analysis (see
    // services/analysisErrors). analysisError holds FRIENDLY copy only, with
    // the legacy 'transient: ' prefix when the retry is free. '' when not failed
    // and on rows written before this field existed.
    analysisErrorCode: { type: String, default: '' },

    // AI Search audit C2/A2: the analysis run that owns this row. Every route
    // claims a run atomically (analysisController.claimAnalysisRun) with a new
    // id, and every write the run makes is filtered on it, so a superseded or
    // swept run can never overwrite a newer one. '' = no run ever claimed.
    analysisRunId: { type: String, default: '' },
    analysisStartedAt: { type: Date, default: null },
    // A5/A16: the run touches this every 30 s. The runtime sweeper fails a
    // pending/analyzing row whose heartbeat is older than 3 minutes.
    analysisHeartbeatAt: { type: Date, default: null },
    // D4: inputs of the in-flight or most recent run, and of the last run that
    // reached `ready`. keywords are trimmed and lowercased.
    analysisInputs: { type: analysisInputsSchema, default: null },
    analyzedInputs: { type: analysisInputsSchema, default: null },
    // D2: the credit reservation (creditService.preDeduct) of the in-flight
    // paid run. Settled on a complete result, refunded otherwise.
    analysisCreditTxId: { type: String, default: '' },
    // AI Search re-trace A3: the audit the in-flight paid run counted when it
    // was claimed (the requireQuota counter fields tierService.decrementQuota
    // needs). Whoever ends the run without a complete result gives it back:
    // the run itself, or the stranded-run sweep that wins the row. Cleared by
    // every terminal write. null = no audit held. Never served.
    analysisAuditQuota: {
      type: new mongoose.Schema({
        counterKey: String,
        orgId: String,
        userId: String,
        period: String,
        isUserLevel: Boolean,
        workspaceId: String,
        workspacePeriod: String,
      }, { _id: false }),
      default: null,
    },
    // D3: the parts of the last ready run that failed on our or a provider's
    // side. null = complete.
    analysisDegraded: {
      type: new mongoose.Schema({
        parts: { type: [{ type: String, enum: ['ai_search', 'discover', 'format', 'outline'] }], default: [] },
        at: Date,
      }, { _id: false }),
      default: null,
    },
    // D3/D4: set when a run ends transient-failed or degraded. The free retry
    // is allowed only while the current inputs equal these.
    analysisRetryFreeInputs: { type: analysisInputsSchema, default: null },
    // C2/B6: what the engine said about the AI search part of the last run that
    // reached it (status, user-safe reason, per-engine status).
    aiSearchState: {
      type: new mongoose.Schema({
        status: String,
        reason: String,
        engines: { type: [new mongoose.Schema({ engine: String, status: String, answers: Number }, { _id: false })], default: [] },
        at: Date,
        // Pricing launch A2: set when a later run (delta re-score or partial
        // free retry) kept these AI answers instead of asking the engines
        // again. `at` stays the date the answers were collected.
        reusedAt: Date,
      }, { _id: false }),
      default: null,
    },
    // QA R9 item 2: the free re-score of a legacy row's stored AI answers
    // (services/aiSearchRescore). At most one start per 24 h. null = never.
    aiSearchRescore: {
      type: new mongoose.Schema({
        status: String, // running | done | failed
        runId: String,
        startedAt: Date,
        finishedAt: Date,
        reason: String, // the engine's status when it failed
      }, { _id: false }),
      default: null,
    },
    // QA R9 item 2 (G7): when the last free analysis retries started (the
    // last 3 kept). At most 3 per article per 24 h.
    analysisFreeRetryLog: { type: [Date], default: undefined },
    // Pricing launch A4 (D7): free analysis retries ever started on this
    // article. At most FREE_RETRY_LIFETIME_CAP (6), on top of 3 per 24 h.
    analysisFreeRetryTotal: { type: Number, default: undefined },
    // Pricing launch A4 (D8): free first-analysis attempts started on this
    // article while it never reached ready. After FIRST_ATTEMPT_CAP (3) the
    // next run is the paid re-analysis (refunded if it does not complete).
    analysisFirstAttempts: { type: Number, default: undefined },
    // Pricing launch A2 (review): when the stored keyword, related-search and
    // term volumes were fetched from DataForSEO (the engine's date, a cache
    // hit's included). A delta run that reuses them carries it forward; it is
    // never reset to the run's own date, so reuse stops 30 days after the
    // real fetch. Absent on rows analysed before the field (analyzedAt then).
    volumesFetchedAt: { type: Date, default: undefined },

    // Per-URL competitor-crawl failures surfaced by the engine's /analyze
    // (SSRF rejection, timeout, 4xx, empty body) — these explain WHY a
    // requested competitor page is absent from the benchmark.
    crawlErrors: {
      type: [{ url: { type: String, default: '' }, reason: { type: String, default: '' }, _id: false }],
      default: [],
    },
    analyzedAt: Date,

    // Exactly-once marker for the "analysis ready" email. Claimed atomically
    // BEFORE the send (analysisController.emailAnalysisReady) so two concurrent
    // runs on the same piece cannot both mail the author. (Starts are atomic
    // since AI Search audit A2; the claim stays as defence in depth.)
    // `default: null` matters: the claim filters on `analysisReadyEmailedAt: null`,
    // which in Mongo also matches documents predating this field.
    analysisReadyEmailedAt: { type: Date, default: null },

    benchmark: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    // Rec 10: weekly drift-sweep flag — set when the SERP for this content's
    // keywords has shifted materially since analysis ({ at, overlap,
    // newCompetitors }). Cleared by runAnalysis on successful re-analysis.
    driftDetected: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    // Rec 11: prompts this content opted into tracking via "Track this
    // keyword" (primary keyword + up to 2 fanout queries). Non-empty =
    // tracking enabled; the prompts live on the workspace's AiTracker and are
    // scanned by the existing scheduler — this array only links content →
    // prompts for the editor's trend display.
    trackedPrompts: { type: [String], default: [] },
    // AI Search audit C2: the AiTracker monitor the tracked prompts live on
    // (written by aiTrackerController's track-keyword). null = not linked.
    trackedTrackerId: { type: mongoose.Schema.Types.ObjectId, ref: 'AiTracker', default: null },
    intent: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    competitors: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },
    relatedSearches: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },
    peopleAlsoAsk: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },
    keywordVolumes: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },
    aiFormatData: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    contentBrief: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    competitorPages: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },
    recommendedOutline: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    aiConversations: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },
    aiAnswerAnalysis: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    // Wave 5 Phase 6 (§9): the outline the human actually approved, and how far
    // it moved from what the engine proposed.
    //
    // Kept separately from recommendedOutline because that field is overwritten
    // by every re-analysis and every regenerate — before this, the user's edit
    // was flattened into a prompt string and then discarded outright, so "how
    // much do people correct our outlines" was unanswerable and the human's
    // version of their own article structure was lost.
    //
    // outlineEdit.depth is classified AT APPROVE TIME against the outline that
    // was on screen; diffing later against recommendedOutline could compare the
    // approval to an outline the user never saw.
    approvedOutline: { type: mongoose.Schema.Types.Mixed, default: null },
    outlineEdit: {
      depth: { type: String, enum: ['unedited', 'renamed', 'sections-changed', 'heavy'], default: null },
      sectionsBefore: { type: Number, default: null },
      sectionsAfter: { type: Number, default: null },
      headingsRenamed: { type: Number, default: null },
      at: { type: Date, default: null },
    },

    // Wave 5 Phase 6 (§9): how many of the engine's AEO phrases the finished
    // article actually uses. The editor already computes this on every render
    // and threw it away; persisting it at done-mark turns "did the suggestion
    // get adopted" from unanswerable into a number.
    // QA R9 item 2 (owner decision, reverses D8): this is now the CURRENT AI
    // Search score, written by the editor like `score`. The done-time copy
    // the adoption report reads moved to citabilityAtDone.
    citabilitySnapshot: {
      score: { type: Number, default: null, min: 0, max: 100 },
      covered: { type: Number, default: null, min: 0 },
      total: { type: Number, default: null, min: 0 },
      at: { type: Date, default: null },
    },
    // QA R9 item 2: the AI Search score when the article was marked done (a
    // real draft to done transition), cleared on reopen. getAdoption reads it.
    citabilityAtDone: {
      score: { type: Number, default: null, min: 0, max: 100 },
      covered: { type: Number, default: null, min: 0 },
      total: { type: Number, default: null, min: 0 },
      at: { type: Date, default: null },
    },

    // "Review before publishing": the latest article run's checklist from the
    // writing engine ({ total, items[{kind,severity,text,heading,message}],
    // runId, at }), shaped by services/reviewList and written at stream end by
    // aiController.persistReviewList. Each new list replaces the previous one.
    // No default: rows written before this read as "no list".
    reviewList: { type: mongoose.Schema.Types.Mixed, default: undefined },

    // QA B102: the last internal-link suggestions a paid search found
    // ({ suggestions[{url,title,anchor,section,snippet,relevance,score}],
    // foundAt, draftSig }), kept so a reload shows them again for free.
    // Written by analysisController.internalLinks (shaped and capped there);
    // the next paid search replaces it. No default: older rows read as none.
    internalLinkSuggestions: { type: mongoose.Schema.Types.Mixed, default: undefined },

    // Scheduling
    publishedAt: Date,
    scheduledAt: Date,

    // Downgrade locking — locked resources are read-only until the org upgrades
    locked: { type: Boolean, default: false },

    // Per-user favorites (the content-editors star). Never returned to the
    // client: listContents collapses it to a per-caller `favorite` boolean and
    // getContent/updateContent strip it. Deliberately NOT `select: false` —
    // nothing else in the codebase uses that flag, and four call sites load a
    // full doc and call content.save(), which is exactly where an unselected
    // path is easy to get wrong.
    favoritedBy: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
      default: [],
    },

    // Tracks whether this resource was created on a free or paid plan.
    // On downgrade to free, paid-created resources are locked.
    createdOnPlan: { type: String, enum: ['free', 'paid'], default: 'free' },

    // Wave 1 (§4c-5): which entry path created this content. 'keyword' =
    // keyword-research handoff, 'template' = wizard template, 'url' = set by
    // the import-url success path when still 'blank' (import is a separate
    // POST onto existing content, not a create-time fact). Client-supplied
    // values are enum-validated in the controller; default 'blank'.
    // 'ai_tracker': AI Tracker Action Items "Write this page" (UX audit H7).
    createdVia: { type: String, enum: ['blank', 'url', 'keyword', 'template', 'ai_tracker'], default: 'blank' },

    // Plan mode (v4 spec). mode is the persistent source of truth — frontend
    // reads it on load and disables incompatible UI. Per-request mode is NOT
    // threaded through; conflicts are surfaced as 409 at the application layer.
    // activePlanId points at the currently-approved Plan (if any). Reconciled
    // by Plan.js status-change hook when the active plan transitions away.
    mode: {
      type: String,
      enum: ['chat', 'plan', 'execute'],
      default: 'chat',
    },
    activePlanId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Plan',
      default: null,
    },

    // Phase 6 (article count-gate): set on the first successful full-article
    // generation on this doc. The FIRST generation doesn't decrement the article
    // allowance (content creation already counted it); every RE-generation after
    // this is set consumes a slot — see aiController article-gate.
    articleGeneratedAt: { type: Date, default: null },
    // Which approved plan produced the current article (null for Auto-write
    // outside plan mode). Each approved plan buys ONE article generation:
    // execute-mode runs under a plan whose id differs from this stamp classify
    // as the plan's article write (agentBilling.isPlanArticleWrite).
    articleGeneratedPlanId: { type: mongoose.Schema.Types.ObjectId, ref: 'Plan', default: null },
    // QA B39: true while the last article generation was cut short by a system
    // limit or an error, so the next slot-gated generation is still covered by
    // the slot this article already holds. Absent or false = delivered.
    // articleGenCoveredCount counts the covered generations used (capped in
    // aiController: MAX_COVERED_REGENERATIONS). No defaults, so existing rows
    // are not rewritten and read as "delivered, none used".
    articleGenIncomplete: { type: Boolean },
    articleGenCoveredCount: { type: Number },

    // QA B24: the article allowance is CHECKED at create but COUNTED once, when
    // the article is first put to work (analysis started, or its first AI
    // generation) — so an abandoned setup wizard no longer burns a lifetime
    // slot. See services/articleQuotaService.
    //   'pending' → created under a quota, not counted yet
    //   'counted' → counted (articleCountedAt says when)
    //   'exempt'  → created with no quota context (nothing to count)
    //   absent    → created BEFORE this change: already counted at create,
    //               so it must never be counted again. Deliberately NO
    //               default: a default would hydrate legacy rows as 'pending'
    //               and count them a second time.
    articleQuotaState: { type: String, enum: ['pending', 'counted', 'exempt'] },
    // The requireQuota context captured at create (org/user, user-level vs
    // org-level, quotaSource, client-billed workspace), replayed at count time.
    articleQuotaCtx: { type: mongoose.Schema.Types.Mixed, default: undefined },
    articleCountedAt: { type: Date, default: undefined },

    // QA B03: optimistic-concurrency revision of the document body. Bumped on
    // every PUT /content/:n that carries a content field (title, slug,
    // description, blocks); other writes leave it alone (QA B32). A save that
    // carries a stale baseRevision gets 409 revision_conflict instead of
    // silently overwriting a collaborator. Existing rows read as 0.
    revision: { type: Number, default: 0, min: 0 },
    // Who made the last revision-bumping write: the client's editor-session id
    // and its per-PUT counter (services/contentRevision parseWriter). Lets one
    // tab's overlapping saves supersede each other without a false 409.
    lastWriter: {
      type: new mongoose.Schema({ id: String, seq: Number }, { _id: false }),
      default: undefined,
    },
    // QA B86: the AI run currently editing this document (services/aiRunLock).
    // While it is active, body-changing saves from any other writer are
    // refused. Absent when no run holds the document.
    aiRun: {
      type: new mongoose.Schema({
        runId: String, writerId: String, userId: String,
        startedAt: Date, expiresAt: Date, ended: Boolean,
      }, { _id: false }),
      default: undefined,
    },
    // QA R9 item 6: who made the last body write (every revision bump), so an
    // open tab that syncs (GET /content/:n/sync) can say "updated in another
    // tab (AI edit)". 'ai' when the writer held the AI run lock. Absent on rows
    // not saved since this field was added (the sync then answers lastEdit: null).
    lastBodyEdit: {
      type: new mongoose.Schema({
        source: { type: String, enum: ['ai', 'person'] }, userId: String, at: Date,
      }, { _id: false }),
      default: undefined,
    },
    // Brand Voice round 3 (UX 7.2): the voice and writer THIS article's AI runs
    // use, chosen in the editor and shared by everyone who opens the article
    // (services/contentVoice). voice: 'workspace' follows the workspace's
    // voice in use, 'none' runs with no brand voice, a BrandVoice id of the
    // same workspace, or 'pro:<slug>' (config/proVoices). avatarChosen: the
    // article has its own writer choice (avatarId null = no writer); until then
    // a run's own avatarId is used, as before. Not part of the article body:
    // never bumps `revision`.
    voiceChoice: {
      type: new mongoose.Schema({
        voice: { type: String, default: 'workspace' },
        avatarId: { type: mongoose.Schema.Types.ObjectId, default: null },
        avatarChosen: { type: Boolean, default: false },
        at: Date,
        by: String,
      }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true }
);

// Cascade: when a Content is removed, archive its Plans (do NOT delete — audit
// trail). Mongoose has two delete paths (document.deleteOne vs Model.deleteOne)
// — register on both. Plan model is required lazily to avoid a require-cycle
// since Plan refs Content.
async function archivePlansForContent(contentId) {
  if (!contentId) return;
  const Plan = require('./Plan');
  await Plan.updateMany(
    { contentId, status: { $nin: ['archived'] } },
    { $set: { status: 'archived' } }
  );
}

// Threads P5: a deleted content's conversations are unreachable (every thread
// route resolves through the content) — DELETE them children-first rather
// than archive (deviation from the plan's early wording: contents don't
// undelete, and 90 days of unreachable rows serves nobody). Lazy requires
// avoid cycles; deleteMany on messages first mirrors deletionService.
async function deleteThreadsForContent(contentId) {
  if (!contentId) return;
  const AiThread = require('./AiThread');
  const AiThreadMessage = require('./AiThreadMessage');
  const threads = await AiThread.find({ contentId }).select('_id').lean();
  if (!threads.length) return;
  const ids = threads.map((t) => t._id);
  await AiThreadMessage.deleteMany({ threadId: { $in: ids } });
  await AiThread.deleteMany({ _id: { $in: ids } });
}

async function cascadeContentDelete(contentId) {
  await archivePlansForContent(contentId);
  await deleteThreadsForContent(contentId);
}

// Batch variant for deleteMany (P5 review): the per-content loop was 2+
// queries × N contents inside a user-facing workspace/admin delete, and a
// mid-loop failure left contents 1..k-1 stripped of conversations while the
// delete itself aborted. Four bulk statements shrink that window to a
// single all-or-nothing step per collection. Fail-closed like the rest of
// the hooks: a throw here blocks the content delete (orphaned-but-live
// threads would be unreachable, which is worse).
async function cascadeContentDeleteBulk(contentIds) {
  if (!contentIds.length) return;
  const Plan = require('./Plan');
  const AiThread = require('./AiThread');
  const AiThreadMessage = require('./AiThreadMessage');
  await Plan.updateMany(
    { contentId: { $in: contentIds }, status: { $nin: ['archived'] } },
    { $set: { status: 'archived' } }
  );
  const threads = await AiThread.find({ contentId: { $in: contentIds } }).select('_id').lean();
  if (!threads.length) return;
  const ids = threads.map((t) => t._id);
  await AiThreadMessage.deleteMany({ threadId: { $in: ids } });
  await AiThread.deleteMany({ _id: { $in: ids } });
}

contentSchema.pre('deleteOne', { document: true, query: false }, async function () {
  await cascadeContentDelete(this._id);
});

contentSchema.pre('deleteOne', { document: false, query: true }, async function () {
  const doc = await this.model.findOne(this.getFilter()).select('_id');
  if (doc) await cascadeContentDelete(doc._id);
});

contentSchema.pre('deleteMany', { document: false, query: true }, async function () {
  const docs = await this.model.find(this.getFilter()).select('_id');
  await cascadeContentDeleteBulk(docs.map((d) => d._id));
});

contentSchema.pre('findOneAndDelete', async function () {
  const doc = await this.model.findOne(this.getFilter()).select('_id');
  if (doc) await cascadeContentDelete(doc._id);
});

// Test-only handles (P5 review: hook *registration* is provable from outside,
// hook *behavior* is not — a vacuous presence-assert passed with the thread
// cascade deleted). Not part of the model's public API.
contentSchema.statics._cascadeContentDelete = cascadeContentDelete;
contentSchema.statics._cascadeContentDeleteBulk = cascadeContentDeleteBulk;
 
// Compound indexes
contentSchema.index({ workspaceId: 1, contentNumber: 1 });
contentSchema.index({ workspaceId: 1, status: 1 });
contentSchema.index({ workspaceId: 1, folder: 1 });
contentSchema.index({ workspaceId: 1, updatedAt: -1 });
// AI Search re-trace N-A2: the stranded-run sweep (analysisController
// sweepStrandedAnalyses, every minute on every instance) filters on
// analysisStatus in pending/analyzing plus the heartbeat age. Without this it
// scanned the whole collection each minute.
contentSchema.index({ analysisStatus: 1, analysisHeartbeatAt: 1 });

// Generate random 8-digit content number (10000000–99999999)
contentSchema.statics.getNextContentNumber = async function () {
  for (let i = 0; i < 10; i++) {
    const num = Math.floor(10000000 + Math.random() * 90000000);
    const exists = await this.findOne({ contentNumber: num });
    if (!exists) return num;
  }
  // Extremely unlikely fallback: use counter
  const counter = await Counter.findByIdAndUpdate(
    'contentNumber',
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return counter.seq + 10000000;
};

// Find by workspace and contentNumber. AI Search audit B14: an optional
// projection makes it a lean, projected read (getBenchmark polls every 4 s and
// must not hydrate blocks, versions, comments or audits).
// { versions: false }: the full document as always, only without its version
// copies. Each is a whole article, up to ten of them, and most callers never
// look at them.
contentSchema.statics.findByNumber = function (workspaceId, contentNumber, projection, { versions = true } = {}) {
  const filter = { workspaceId, contentNumber: Number(contentNumber) };
  if (projection) return this.findOne(filter, projection, { lean: true });
  return versions ? this.findOne(filter) : this.findOne(filter, { versions: 0 });
};

// List contents for a workspace (used by workspace dashboard)
contentSchema.statics.findByWorkspace = function (workspaceId, { status, folder } = {}) {
  const query = { workspaceId };
  if (status) query.status = status;
  if (folder) query.folder = folder;
  return this.find(query).sort({ updatedAt: -1 });
};

// Summary projection (for listing, excludes heavy blocks/versions)
contentSchema.statics.findSummariesByWorkspace = function (workspaceId, { status, folder } = {}) {
  const query = { workspaceId };
  if (status) query.status = status;
  if (folder) query.folder = folder;
  // articleQuotaState (QA R5 B89): the list's delete confirm says a lifetime
  // article is not given back only for an article that used one.
  return this.find(query)
    .select('contentNumber title slug description targetKeywords country device score wordCount status folder platform contentType analysisStatus analyzedAt publishedAt scheduledAt locked createdOnPlan articleQuotaState favoritedBy createdAt updatedAt')
    .sort({ updatedAt: -1 });
};

module.exports = mongoose.model('Content', contentSchema);
