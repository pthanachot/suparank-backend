const mongoose = require('mongoose');

const platformStatusSchema = new mongoose.Schema({
  platformId: { type: String, required: true },
  status: { type: String, enum: ['completed', 'scanning', 'queued'], default: 'queued' },
}, { _id: false });

const aiTrackerSchema = new mongoose.Schema({
  workspaceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Workspace',
    required: true,
  },
  name: { type: String, trim: true, default: null, maxlength: 253 },
  domain: { type: String, required: true, trim: true },
  defaultModels: { type: [String], default: ['chatgpt', 'gemini', 'claude', 'perplexity'] },
  scanCadence: { type: String, default: 'weekly' },
  scanStatus: {
    type: String,
    enum: ['idle', 'pending', 'scanning', 'ready', 'failed'],
    default: 'idle',
  },
  scanProgress: { type: Number, default: 0, min: 0, max: 100 },
  scanError: { type: String, default: null, maxlength: 500 },
  platformStatuses: { type: [platformStatusSchema], default: [] },
  lastScanAt: { type: Date, default: null },
  nextScanAt: { type: Date, default: null },
  currentScanId: { type: mongoose.Schema.Types.ObjectId, ref: 'AiTrackerScan', default: null },
  // What the pending/running scan covers (QA retest 2, N22): 'single' = a
  // one-prompt refresh (scanPromptId), so the UI keeps the dashboard instead
  // of switching the whole monitor to "Scanning". Reset to 'all' when a run ends.
  scanScope: { type: String, enum: ['all', 'single'], default: 'all' },
  scanPromptId: { type: mongoose.Schema.Types.ObjectId, default: null },
  // Retest 3 (UX5/R9): per-prompt progress of the running scan, for "2 of 5
  // prompts, about 6 min left". Written by executeScan as each prompt
  // finishes; served only while a scan is pending or running.
  scanPromptsDone: { type: Number, default: null, min: 0 },
  scanPromptsTotal: { type: Number, default: null, min: 0 },
  scanStartedAt: { type: Date, default: null },
  dismissedCompetitors: { type: [String], default: [] },
}, { timestamps: true });

/** The running scan's progress fields, or nulls when no scan runs. */
function scanProgressFields(doc) {
  const running = doc.scanStatus === 'scanning' || doc.scanStatus === 'pending';
  return {
    scanPromptsDone: running && Number.isFinite(doc.scanPromptsDone) ? doc.scanPromptsDone : null,
    scanPromptsTotal: running && Number.isFinite(doc.scanPromptsTotal) ? doc.scanPromptsTotal : null,
    scanStartedAt: running && doc.scanStartedAt ? new Date(doc.scanStartedAt).toISOString() : null,
  };
}

// Default name to domain if not set
aiTrackerSchema.pre('save', function (next) {
  if (!this.name) this.name = this.domain;
  next();
});

// Multi-monitor: allow multiple trackers per workspace, unique by name
aiTrackerSchema.index({ workspaceId: 1 });
aiTrackerSchema.index({ workspaceId: 1, name: 1 }, { unique: true });
aiTrackerSchema.index({ nextScanAt: 1, scanStatus: 1 });

aiTrackerSchema.methods.toTrackerState = function () {
  return {
    id: this._id.toString(),
    name: this.name || this.domain,
    domain: this.domain,
    createdAt: this.createdAt.toISOString(),
    scanCadence: this.scanCadence,
    lastScanAt: this.lastScanAt ? this.lastScanAt.toISOString() : null,
    nextScanAt: this.nextScanAt ? this.nextScanAt.toISOString() : null,
    scanStatus: this.scanStatus,
    scanProgress: this.scanProgress,
    scanScope: this.scanScope || 'all',
    scanPromptId: this.scanPromptId ? this.scanPromptId.toString() : null,
    // Why the last scan did not deliver (failed, or skipped: no credits, no
    // engines). The dashboard shows it next to the data it still has.
    scanError: this.scanError || null,
    defaultModels: this.defaultModels,
    ...scanProgressFields(this),
  };
};

const AiTracker = mongoose.model('AiTracker', aiTrackerSchema);
AiTracker.scanProgressFields = scanProgressFields;
module.exports = AiTracker;
