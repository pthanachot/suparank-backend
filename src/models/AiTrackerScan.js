const mongoose = require('mongoose');

const platformResultSchema = new mongoose.Schema({
  platformId: { type: String, required: true },
  mentioned: { type: Boolean, default: false },
  position: { type: Number, default: null },        // 1-10 scale (1=best), replaces normalizedPosition
  cited: { type: Boolean, default: false },
  citationCount: { type: Number, default: 0 },      // unique citation URL count
  citedUrls: { type: [String], default: [] },
  brandRanking: {
    type: [{
      brandName: { type: String, required: true },
      isTargetBrand: { type: Boolean, default: false },
      mentionCount: { type: Number, default: 1 },
    }],
    default: [],
  },
  aiResponse: { type: String, default: '' },
  sentiment: { type: String, enum: ['positive', 'neutral', 'negative', null], default: null },
  sentimentScore: { type: Number, default: null },
  error: { type: Boolean, default: false },
  // Google surfaces: the engine ran fine but Google showed no AI Overview / AI
  // Mode answer for this prompt (a measurement, not a failure). error stays
  // false (the prompt was delivered); every metric leaves the result out like
  // an errored one (aiTrackerVisibility.isMeasured). Default false so older
  // scans read as answered.
  noAnswer: { type: Boolean, default: false },
  fanoutQueries: { type: [String], default: [] },
  // F11-02: when ChatGPT's Responses API fails and we fall back to Chat
  // Completions (which doesn't expose web_search calls), fanoutQueries is
  // necessarily empty. This flag lets the UI distinguish "no fanout
  // captured because of fallback" from "no fanout because the LLM didn't
  // search". Default false so existing scans don't display the warning.
  fanoutUnavailable: { type: Boolean, default: false },
  // F2-10: ChatGPT can fall back from Responses API to Chat Completions,
  // which uses a different model. Tracking the variant lets the dashboard
  // disclose model heterogeneity for honest cross-call comparisons.
  modelVariant: { type: String, default: null },
  // The LLM analysis of this answer failed and the regex fallback was used:
  // mention and citation are detected, position, ranking and sentiment are
  // not. Default false so older scans show no warning.
  analysisDegraded: { type: Boolean, default: false },
  // How brandRanking's order was measured: 'text-order' = order of first
  // appearance in the answer's prose (QA retest 2, N1); null = the analyzer's
  // own "prominence" order (older scans). Ranks are compared only between
  // answers measured the same way.
  rankMethod: { type: String, default: null },
  // QA retest 3 (R1): the brand's real place in the answer's brandRanking
  // (1-based) and the list's length: "3rd of 5". Null when not mentioned or
  // not ranked. `position` above stays the scaled 1-10 value the score uses.
  // Older scans: derived on read from brandRanking (aiTrackerView).
  rank: { type: Number, default: null },
  rankTotal: { type: Number, default: null },
  // QA retest 3 (T6): the answer names the brand only as the subject of the
  // question ("alternatives to Pipedrive"), so it does not count as a
  // mention. Null on older scans (derived on read from the answer text).
  ownSubjectOnly: { type: Boolean, default: null },
  // QA retest 3 review round: the brands the analysis dropped as
  // non-competitors, and why ('integration', 'publisher', 'media'). Never
  // scored; kept so a wrong drop can be recovered from stored data. Absent on
  // scans analysed before the per-answer rule (readers use that to tell them
  // apart), [] when nothing was dropped.
  excludedBrands: {
    type: [{
      _id: false,
      name: { type: String, required: true },
      reason: { type: String, enum: ['integration', 'publisher', 'media'], required: true },
    }],
    default: undefined,
  },
  // ── Tracker 2.0 (T4, tracker2-engines lane): where the answer came from ──
  // All optional and absent on older scans (readers treat a missing `source`
  // as 'api': every older answer came from an API).
  // 'app' = what a person sees (ChatGPT / Gemini apps through the DataForSEO
  // LLM Scraper, Google AI Overviews / AI Mode); 'api' = the vendor API
  // (Claude, Perplexity, and any ChatGPT / Gemini API fallback answer).
  source: { type: String, enum: ['app', 'api', null], default: undefined },
  // dataforseo_llm_scraper | dataforseo_serp | openai_responses | gemini_api | anthropic | perplexity
  provider: { type: String, default: undefined },
  // When the vendor produced the answer (the scraper's datetime, else the
  // time the response came back).
  answeredAt: { type: Date, default: undefined },
  // 'scraper' when the app answer failed and the engine's API answered instead.
  fallbackFrom: { type: String, enum: ['scraper', null], default: undefined },
  // Compact evidence: the pages the answer cited (max 30, snippet max 300).
  sources: {
    type: [{
      _id: false,
      url: { type: String, required: true },
      domain: { type: String, default: null },
      title: { type: String, default: null },
      snippet: { type: String, default: null },
      sourceName: { type: String, default: null },
      publicationDate: { type: Date, default: null },
    }],
    default: undefined,
  },
  // ChatGPT app: how many pages it read (search_results), cited or not.
  searchResultsCount: { type: Number, default: undefined },
  // ChatGPT app: the brands the app itself marked (title, category).
  brandEntities: {
    type: [{ _id: false, title: { type: String, required: true }, category: { type: String, default: null } }],
    default: undefined,
  },
  checkUrl: { type: String, default: undefined },
  // The scraper's own model name ("gpt-4o", "Fast"); modelVariant stays ours.
  vendorModel: { type: String, default: undefined },
  // The DataForSEO market the answer was read in (app and Google answers).
  market: {
    type: new mongoose.Schema({
      locationCode: { type: Number },
      languageCode: { type: String },
      label: { type: String },
    }, { _id: false }),
    default: undefined,
  },
  // Tracker 2.0 (T4): this engine was not asked on this run (not due, e.g.
  // Claude on a Daily prompt between its weekly asks). The entry is a copy of
  // the engine's last delivered measurement (services/aiTrackerCarry), its
  // answer text left in the source scan (`aiResponse` ''). carriedFrom = that
  // scan and when the engine answered. Never billed, analysed or a change;
  // dropped after TRACKER_CARRY_MAX_AGE_DAYS. Absent on fresh answers.
  carried: { type: Boolean, default: undefined },
  carriedFrom: {
    type: new mongoose.Schema({
      scanId: { type: mongoose.Schema.Types.ObjectId, default: null },
      answeredAt: { type: Date, default: null },
    }, { _id: false }),
    default: undefined,
  },
  // Tracker 2.0 (T4, review fix): the failed ask will not change on a retry
  // (a refusal, 401/402/403, a rejected task: err.noRetry). The engine then
  // waits its full interval instead of a daily retry (aiTrackerCadence).
  errorNoRetry: { type: Boolean, default: undefined },
  // Tracker review: a failure from a platform-level condition that clears on
  // its own (the daily API fallback cap, a DataForSEO account/funds problem).
  // The pair stays due (aiTrackerCadence.engineStateWrites).
  errorTransient: { type: Boolean, default: undefined },
}, { _id: false });

const promptResultSchema = new mongoose.Schema({
  promptId: { type: mongoose.Schema.Types.ObjectId, required: true },
  prompt: { type: String, required: true },
  platforms: { type: [platformResultSchema], default: [] },
}, { _id: false });

const competitorResultSchema = new mongoose.Schema({
  competitorId: { type: mongoose.Schema.Types.ObjectId, required: true },
  name: { type: String, required: true },
  mentions: { type: Number, default: 0 },
  citations: { type: Number, default: 0 },
  visibility: { type: Number, default: 0 },
  // Phase 3 (client reports): the scan engine has ALWAYS set isOwn on the
  // own-brand row (runScan's ownBrandResult), but strict casting silently
  // stripped it here — every isOwn read on persisted scans was dead code
  // falling back to isSameBrand name matching. Declaring it makes new scans
  // persist the flag; readers must keep the name fallback for older scans.
  isOwn: { type: Boolean, default: false },
}, { _id: false });

const detectedBrandSchema = new mongoose.Schema({
  name: { type: String, required: true },
  mentionCount: { type: Number, default: 1 },
}, { _id: false });

// One engine of a full scan. `answers` are measured answers; `named` and
// `linked` count the answers that name the brand and that link to its site.
const recordedEngineSchema = new mongoose.Schema({
  id: { type: String, required: true },
  answers: { type: Number, default: 0 },
  named: { type: Number, default: 0 },
  linked: { type: Number, default: 0 },
  visibility: { type: Number, default: null },
  rank: { type: Number, default: null },
}, { _id: false });

// QA retest 3 (T13): the monitor's metrics as recorded when a full scan
// completed, over the prompts active at that moment. Charts and Scan History
// show these, so pausing a prompt later never rewrites a past point. Absent on
// older scans (the dashboard then falls back to every non-deleted prompt).
const recordedMetricsSchema = new mongoose.Schema({
  visibility: { type: Number, default: undefined },
  mentionRate: { type: Number, default: undefined },
  citationRate: { type: Number, default: undefined },
  shareOfVoice: { type: Number, default: undefined },
  averagePosition: { type: Number, default: undefined },
  avgSentiment: { type: Number, default: undefined },
  totalCitationCount: { type: Number, default: undefined },
  // UX audit M5: unique own pages cited, answers linking to your site, and
  // the answers measured (non-error). Absent on scans recorded before.
  ownPagesCited: { type: Number, default: undefined },
  answersCitingYou: { type: Number, default: undefined },
  answersMeasured: { type: Number, default: undefined },
  promptCount: { type: Number, default: undefined },
  pausedCount: { type: Number, default: undefined },
  // AI Tracker UX audit (D1): the score method this `visibility` was computed
  // with (services/aiTrackerVisibility SCORE_VERSION). Absent = version 1
  // (pooled), which readers recompute from the stored answers.
  scoreVersion: { type: Number, default: undefined },
  // Google surfaces: why `visibility` is null ('subject' = "Not scored", the
  // brand named only as the subject; 'no_answer' = Google showed no AI answer
  // for any prompt, nothing to score), and the prompts whose delivered
  // engines all showed no AI answer. Absent on scans recorded before.
  notScoredReason: { type: String, enum: ['subject', 'no_answer', null], default: undefined },
  noAnswerPromptCount: { type: Number, default: undefined },
  // Tracker 2.0 (T4): the measured answers THIS scan asked for (carried
  // answers left out), beside answersMeasured (the latest known answers,
  // carried included): "measured today" vs "latest known".
  answersFresh: { type: Number, default: undefined },
  // The same numbers per engine, so a trend of one engine never has to read
  // the answers of every past scan. Absent on scans recorded before.
  byEngine: { type: [recordedEngineSchema], default: undefined },
}, { _id: false });

const aiTrackerScanSchema = new mongoose.Schema({
  trackerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'AiTracker',
    required: true,
  },
  startedAt: { type: Date, default: Date.now },
  completedAt: { type: Date, default: null },
  // Wave 1 (§4c-1): how this scan was invoked. Previously only inferable from
  // credit rows — which the free tier never writes. Set explicitly by every
  // executeScan caller; null on rows written before the field existed.
  trigger: { type: String, enum: ['manual', 'refresh_all', 'cron', 'single'], default: null },
  triggeredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  status: {
    type: String,
    enum: ['running', 'ready', 'failed'],
    default: 'running',
  },
  results: { type: [promptResultSchema], default: [] },
  competitorResults: { type: [competitorResultSchema], default: [] },
  detectedBrands: { type: [detectedBrandSchema], default: [] },
  // QA retest 3 (T13): see recordedMetricsSchema. Optional: absent on older scans.
  recorded: { type: recordedMetricsSchema, default: undefined },
  // Dec 19 QA (C2): the engines this scan has answers from and how each
  // answered ('app' or 'api'), written with the results. Scores and changes
  // compare only the engines two scans share with the same source; a change
  // starts a new baseline. Absent on older scans: readers derive it from the
  // results (services/aiTrackerView scanEngineSet; a missing source is 'api').
  engines: {
    type: [{
      _id: false,
      id: { type: String, required: true },
      // null: every answer of the engine failed, so its method is unknown
      // (compares with either; review fix).
      source: { type: String, enum: ['app', 'api', null], default: 'api' },
    }],
    default: undefined,
  },
  // v3 (M6): free retries of this scan's failed checks started so far (at
  // most 2: aiTrackerController FAILED_RETRY_MAX). Absent: none.
  failedRetries: { type: Number, default: undefined },
  // v3 (M6): when the last retry of failed checks finished, and what it got.
  lastRetryAt: { type: Date, default: undefined },
  lastRetry: {
    type: new mongoose.Schema({
      asked: { type: Number, default: 0 },
      recovered: { type: Number, default: 0 },
    }, { _id: false }),
    default: undefined,
  },
}, { timestamps: true });

aiTrackerScanSchema.index({ trackerId: 1, completedAt: -1 });
aiTrackerScanSchema.index({ trackerId: 1, status: 1, completedAt: -1 });

module.exports = mongoose.model('AiTrackerScan', aiTrackerScanSchema);
