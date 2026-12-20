const mongoose = require('mongoose');

/**
 * One AI Search Clusters run (kc/SPEC.md D2-D4): a topic and a market in, a
 * content plan of AI-citable pages out. The run is an async job:
 *
 *   status  queued -> running -> done | failed
 *   stage   queued -> gather -> group -> enrich -> check -> done | failed
 *           (v2 runs: discover -> evidence -> demand)
 *
 * `active` is true while the run is queued or running. The partial unique
 * index on { workspaceId } where active is the cross-replica guard for "one
 * active run per workspace": a second create answers E11000, which the
 * controller maps to 409 RUN_IN_PROGRESS.
 *
 * `runToken` fences a claimed run: every runner write (progress, heartbeat,
 * the final write) filters on it and on status 'running', so a run the sweep
 * already failed is never written again. `heartbeatAt` is set at create and
 * touched every 15 s by the runner; the sweep fails queued/running runs whose
 * heartbeat is older than 2 minutes (INTERRUPTED) and refunds their hold.
 *
 * The cluster sub-schemas mirror the frontend contract (ai-search-clusters/
 * lib/types.ts Cluster, minus the derived `opportunity`). Values the model
 * normalizer already bounded are stored as plain strings, not enums, so one
 * odd value can never fail the final write of a paid run.
 */
const { Schema } = mongoose;

const STATUSES = ['queued', 'running', 'done', 'failed'];
// v3 stages (kc/SPEC-v3.md): gather -> group -> enrich -> check. The v2
// values (discover, evidence, demand) stay so older runs still load.
const MODES = ['new', 'more', 'drill'];
const STAGES = ['queued', 'gather', 'group', 'enrich', 'check', 'discover', 'evidence', 'demand', 'done', 'failed'];

const citationSchema = new Schema(
  {
    url: { type: String, default: '' },
    domain: { type: String, default: '' },
    // v4: the page title when the engine gave one.
    title: { type: String, default: null },
  },
  { _id: false, id: false }
);

const evidenceSchema = new Schema(
  {
    status: { type: String, default: 'skipped' }, // ok | failed | skipped
    reason: { type: String, default: null },
    source: { type: String, default: null }, // check | tracker | null (v2 runs)
    engine: { type: String, default: null },
    prompt: { type: String, default: '' },
    citations: { type: [citationSchema], default: [] },
    brandCited: { type: Boolean, default: false },
    brandMentioned: { type: Boolean, default: false },
    aiSearches: { type: [String], default: [] },
    checkedAt: { type: Date, default: null },
  },
  { _id: false, id: false }
);

const fanoutSchema = new Schema(
  {
    query: { type: String, default: '' },
    volume: { type: Number, default: null },
  },
  { _id: false, id: false }
);

const keywordSchema = new Schema(
  {
    keyword: { type: String, default: '' },
    volume: { type: Number, default: null },
    difficulty: { type: Number, default: null },
    intent: { type: String, default: null },
    cpc: { type: Number, default: null },
    source: { type: String, default: 'google' }, // google | question | ai
  },
  { _id: false, id: false }
);

const trackedSchema = new Schema(
  {
    promptId: { type: String, default: '' },
    trackerId: { type: String, default: '' },
    prompt: { type: String, default: '' },
    engine: { type: String, default: null },
    cited: { type: Boolean, default: null },
    mentioned: { type: Boolean, default: null },
    answeredAt: { type: Date, default: null },
  },
  { _id: false, id: false }
);

const intentMixSchema = new Schema(
  {
    informational: { type: Number, default: 0 },
    commercial: { type: Number, default: 0 },
    transactional: { type: Number, default: 0 },
    navigational: { type: Number, default: 0 },
  },
  { _id: false, id: false }
);

const pageSchema = new Schema(
  {
    format: { type: String, default: 'guide' },
    title: { type: String, default: '' },
    mustCover: { type: [String], default: [] },
  },
  { _id: false, id: false }
);

const clusterSchema = new Schema(
  {
    id: { type: String, default: '' }, // "c1", "c2", ... stable within a run
    name: { type: String, default: '' },
    summary: { type: String, default: '' },
    keyword: { type: String, default: '' },
    keywordVolume: { type: Number, default: null },
    difficulty: { type: Number, default: null },
    intent: { type: String, default: 'informational' },
    intentMix: { type: intentMixSchema, default: null },
    stage: { type: String, default: 'learn' }, // the buyer journey stage
    isPillar: { type: Boolean, default: false },
    keywords: { type: [keywordSchema], default: [] },
    prompts: { type: [String], default: [] },
    tracked: { type: [trackedSchema], default: [] },
    fanout: { type: [fanoutSchema], default: [] },
    page: { type: pageSchema, default: () => ({}) },
    evidence: { type: evidenceSchema, default: null },
    // v4: every answer of this page (tracker first, then the live checks in
    // CHECK_ENGINES order). `evidence` stays the first ok one.
    answers: { type: [evidenceSchema], default: [] },
    // v4 mode "more": true when the page was copied from the parent run.
    kept: { type: Boolean, default: false },
    demand: { type: Number, default: null },
  },
  { _id: false, id: false }
);

const aiSearchClusterRunSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },
    // Served by the { workspaceId, createdAt } index below (a prefix), so no
    // single-field index: a plain { workspaceId: 1 } would share its key
    // pattern with the partial unique index.
    workspaceId: { type: Schema.Types.ObjectId, ref: 'Workspace', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    // Input. The controller enforces the real limits in code points (topic
    // 2..120, prompts 3..200). Mongoose maxlength counts UTF-16 units, where
    // an emoji or a rare CJK character counts 2, so these bounds sit well
    // above twice those limits: a valid input can never fail the save
    // (review be-security F6).
    topic: { type: String, required: true, trim: true, maxlength: 600 },
    countryCode: { type: String, required: true }, // KR history style: US, UK, TH, ...
    countryName: { type: String, required: true }, // United Kingdom
    languageName: { type: String, default: 'English' },
    brandDomain: { type: String, default: null },
    userPrompts: { type: [{ type: String, maxlength: 1000 }], default: [] },
    // The optional live ChatGPT check (+aiCheckCredits), asked for at create.
    // Compat: v4 runs set it when checkEngines is non-empty.
    aiCheck: { type: Boolean, default: false },
    // v4 (kc/SPEC-v4.md): how the run was started. new: a topic; more: keep
    // some pages of a parent run and find more; drill: clusters inside one
    // page of a parent run.
    mode: { type: String, enum: MODES, default: 'new' },
    parentRunId: { type: Schema.Types.ObjectId, ref: 'AiSearchClusterRun', default: null },
    parentClusterId: { type: String, default: null },
    keepClusterIds: { type: [String], default: [] },
    moreCount: { type: Number, default: null },
    // The engines asked live (CHECK_ENGINES ids, in that order).
    checkEngines: { type: [String], default: [] },
    // The gathered pool (Google keyword rows max 150, questions max 10), so a
    // "more" run can group again without a vendor gather.
    pool: {
      keywords: { type: [keywordSchema], default: [] },
      questions: { type: [String], default: [] },
    },
    // What the gather stage found (types.ts RunInputs).
    inputs: {
      keywordSource: { type: String, default: 'none' }, // kr_history | cache | fresh | none
      keywordsFetchedAt: { type: Date, default: null },
      googleKeywords: { type: Number, default: 0 },
      questions: { type: Number, default: 0 },
      trackedPrompts: { type: Number, default: 0 },
    },
    // The org's tier at create, for the vendor cost ledger rows.
    tier: { type: String, default: '' },
    // Job state.
    status: { type: String, enum: STATUSES, default: 'queued' },
    stage: { type: String, enum: STAGES, default: 'queued' },
    active: { type: Boolean, default: true },
    runToken: { type: String, default: null },
    heartbeatAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    progress: {
      stage: { type: String, enum: STAGES, default: 'queued' },
      done: { type: Number, default: 0 },
      total: { type: Number, default: 0 },
    },
    // Result.
    engine: { type: String, default: null },
    clusters: { type: [clusterSchema], default: [] },
    error: {
      type: new Schema({ code: { type: String, default: 'INTERNAL' }, message: { type: String, default: '' } }, { _id: false, id: false }),
      default: null,
    },
    // Billing: the hold made at create (creditService.preDeduct), settled on
    // done and refunded on failure. creditAmount is the amount held.
    creditTxId: { type: String, default: null },
    creditAmount: { type: Number, default: 0 },
    // What the done run is settled at (written with status done, before the
    // settle): the base price, plus the check price only when a live check
    // came back. The credit orphan sweep settles a delivered hold at this.
    settleAmount: { type: Number, default: null },
    credits: {
      charged: { type: Number, default: 0 },
      refunded: { type: Number, default: 0 },
    },
  },
  { timestamps: true, minimize: false }
);

// The runs list (newest first) and every workspace-scoped read.
aiSearchClusterRunSchema.index({ workspaceId: 1, createdAt: -1 });
// v4: a run's children (more / drill runs started from it).
aiSearchClusterRunSchema.index({ workspaceId: 1, parentRunId: 1, createdAt: -1 });
// One active run per workspace (kc/SPEC.md D3).
aiSearchClusterRunSchema.index(
  { workspaceId: 1 },
  { unique: true, partialFilterExpression: { active: true }, name: 'one_active_run_per_workspace' }
);
// The per-minute stale-run sweep reads only active rows by heartbeat.
aiSearchClusterRunSchema.index(
  { heartbeatAt: 1 },
  { partialFilterExpression: { active: true }, name: 'active_runs_by_heartbeat' }
);

aiSearchClusterRunSchema.statics.STATUSES = STATUSES;
aiSearchClusterRunSchema.statics.STAGES = STAGES;
aiSearchClusterRunSchema.statics.MODES = MODES;

module.exports = mongoose.models.AiSearchClusterRun
  || mongoose.model('AiSearchClusterRun', aiSearchClusterRunSchema);
