const mongoose = require('mongoose');

/**
 * One durable publish job (pub/SPEC.md D14, section 3).
 *
 * States: queued -> running -> succeeded | failed | canceled. runAt drives
 * scheduled go-live and retry back-off; runId fences a claimed job;
 * heartbeatAt lets boot recovery find stale running jobs.
 *
 * Two partial unique indexes keep the queue safe across replicas:
 *   { contentId, connectionId } where active  -> one queued|running job per article and site
 *   { connectionId }            where running -> one running job per site
 * partialFilterExpression cannot use $in, so `active` (queued|running) and
 * `running` (running) are stored booleans. They are kept in step with
 * `state` by the hooks below on save() and on query updates that set
 * `state` (findOneAndUpdate, updateOne, updateMany). A caller that writes
 * through the raw driver must set them itself (stateFlags()).
 */
const { Schema } = mongoose;

const STATES = ['queued', 'running', 'succeeded', 'failed', 'canceled'];
const MAX_STEPS = 40;

/** { active, running } for a state. */
function stateFlags(state) {
  return { active: state === 'queued' || state === 'running', running: state === 'running' };
}

function capSteps(v) {
  return Array.isArray(v) && v.length > MAX_STEPS ? v.slice(-MAX_STEPS) : v;
}

const stepSchema = new Schema(
  {
    at: { type: Date, default: Date.now },
    step: { type: String, required: true },
    ok: { type: Boolean, default: true },
    ms: { type: Number, default: null },
    note: { type: String, default: null, maxlength: 300 },
  },
  { _id: false }
);

const publishJobSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    workspaceId: { type: Schema.Types.ObjectId, ref: 'Workspace', required: true, index: true },
    contentId: { type: Schema.Types.ObjectId, ref: 'Content', required: true },
    contentNumber: { type: Number, default: null },
    connectionId: { type: Schema.Types.ObjectId, ref: 'PublishConnection', required: true },
    recordId: { type: Schema.Types.ObjectId, ref: 'PublishRecord', default: null },
    provider: { type: String, required: true },
    action: { type: String, enum: ['publish', 'go_live', 'refresh'], default: 'publish' },
    mode: { type: String, enum: ['draft', 'publish', 'schedule'], default: 'draft' },
    // The job options of SPEC section 5, plus what the runs keep for a retry
    // (D14): liveAllowed, retryOf, lookupFirst, firstAttemptAt, wroteUntil
    // (when the last attempt that wrote ended), sentSlug and sentTitle (what
    // the last create sent).
    options: { type: Schema.Types.Mixed, default: () => ({}) },
    state: { type: String, enum: STATES, default: 'queued' },
    active: { type: Boolean, default: true },
    running: { type: Boolean, default: false },
    phase: { type: String, default: null },
    runAt: { type: Date, default: Date.now },
    scheduledAt: { type: Date, default: null },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 3 },
    runId: { type: String, default: null },
    claimedAt: { type: Date, default: null },
    heartbeatAt: { type: Date, default: null },
    remoteWriteStarted: { type: Boolean, default: false },
    previousContentStatus: { type: String, default: null },
    result: {
      remoteId: { type: String, default: null },
      url: { type: String, default: null },
      editUrl: { type: String, default: null },
      remoteStatus: { type: String, default: null },
      warnings: { type: [String], default: undefined },
    },
    error: {
      code: { type: String, default: null },
      message: { type: String, default: null },
      retryable: { type: Boolean, default: null },
      providerStatus: { type: Number, default: null },
    },
    steps: { type: [stepSchema], default: [], set: capSteps },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    interactive: { type: Boolean, default: false },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true, minimize: false }
);

publishJobSchema.index({ state: 1, runAt: 1 });
publishJobSchema.index(
  { contentId: 1, connectionId: 1 },
  { unique: true, partialFilterExpression: { active: true }, name: 'one_active_job_per_content_connection' }
);
publishJobSchema.index(
  { connectionId: 1 },
  { unique: true, partialFilterExpression: { running: true }, name: 'one_running_job_per_connection' }
);

publishJobSchema.pre('validate', function syncFlagsOnSave(next) {
  const flags = stateFlags(this.state);
  this.active = flags.active;
  this.running = flags.running;
  next();
});

// Query updates that change `state` also set the two flags.
function syncFlagsOnUpdate(next) {
  const update = this.getUpdate();
  if (!update || Array.isArray(update)) return next(); // pipelines: caller's job
  const set = update.$set || {};
  const state = set.state !== undefined ? set.state : update.state;
  if (typeof state === 'string') {
    const flags = stateFlags(state);
    if (update.$set || update.state === undefined) {
      update.$set = { ...set, ...flags };
    } else {
      update.active = flags.active;
      update.running = flags.running;
    }
    this.setUpdate(update);
  }
  return next();
}

publishJobSchema.pre('findOneAndUpdate', syncFlagsOnUpdate);
publishJobSchema.pre('updateOne', syncFlagsOnUpdate);
publishJobSchema.pre('updateMany', syncFlagsOnUpdate);

module.exports = mongoose.models.PublishJob || mongoose.model('PublishJob', publishJobSchema);
module.exports.STATES = STATES;
module.exports.MAX_STEPS = MAX_STEPS;
module.exports.stateFlags = stateFlags;
