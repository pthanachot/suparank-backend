const mongoose = require('mongoose');
const { PLATFORM_IDS, GOOGLE_PLATFORM_IDS } = require('../config/aiTrackerEngines');
const { checksProgressOf } = require('../services/aiTrackerScanProgress');

// The four chat engines: the fallback engine list of a monitor document that
// has none stored (see defaultModels below).
const LEGACY_DEFAULT_MODELS = Object.freeze(PLATFORM_IDS.filter((id) => !GOOGLE_PLATFORM_IDS.includes(id)));

const platformStatusSchema = new mongoose.Schema({
  platformId: { type: String, required: true },
  status: { type: String, enum: ['completed', 'scanning', 'queued'], default: 'queued' },
  // UX audit H6: prompts this engine has answered so far in the running
  // scan (in the run's prompt order). Must be in the schema: strict mode
  // drops unknown subdocument keys silently.
  completed: { type: Number, min: 0 },
  // QA 19 Dec (M5, UX #1): one letter per prompt (services/aiTrackerScanProgress),
  // the time its finished checks took, and when its current check started.
  cells: { type: String },
  busyMs: { type: Number, min: 0 },
  runningSince: { type: Date },
  // Checks this engine has on its way at the same time; only in a scan that
  // asks several prompts at once (services/aiTrackerScanSlots).
  atOnce: { type: Number, min: 1 },
}, { _id: false });

const aiTrackerSchema = new mongoose.Schema({
  workspaceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Workspace',
    required: true,
  },
  name: { type: String, trim: true, default: null, maxlength: 253 },
  domain: { type: String, required: true, trim: true },
  // Only a fallback: setup, createMonitor and track-keyword always write the
  // picked engines. Port decision (gsport, T3 "existing monitors opt in"): a
  // stored monitor WITHOUT the field (Mongoose fills the default on read)
  // keeps the four chat engines, so it never starts the billed Google engines
  // on its own; the user turns them on in the monitor's engine settings. A
  // function so every document gets its own copy of the frozen list.
  defaultModels: { type: [String], default: () => [...LEGACY_DEFAULT_MODELS] },
  // Google surfaces (D9): the country the Google engines are asked in (a key
  // of config/locales COUNTRY_LOCALES, e.g. 'DE'), chosen when the monitor is
  // created and fixed afterwards so its history compares like with like.
  // null = the server default market (config/aiTrackerEngines.googleMarket).
  googleCountry: { type: String, default: null },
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
  // UX audit H6: the prompts of the running scan, in the order the engines
  // ask them, so each row can say Queued / Scanning / Scanned. Set when a
  // scan is queued (manual) or when its prompts are known (scheduled).
  scanPromptIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
  // QA 19 Dec (M5): when the running scan is expected to end. Only ever moved
  // earlier during a run ($min), so the time left never goes up. Unset when
  // a run starts (no default: $min sets a missing field, never a null one).
  scanEtaAt: { type: Date },
  // Prompts each engine is asked at once in the queued or running scan, for
  // the time a queued scan takes. Set when a person starts a scan; a
  // scheduled one asks one after another (1, or not set).
  scanAtOnce: { type: Number, min: 1 },
  dismissedCompetitors: { type: [String], default: [] },
  // v3 (UX #2 "Confirm your brand", "This is my site"): the brand profile
  // (services/aiTrackerBrandProfile). Other names of the brand, its other
  // domains (the main `domain` is implicit), and look-alike names and domains
  // that are never the brand, a competitor or "cited your page". Normalised
  // and capped by readBrandProfileBody (10 each, names up to 60 characters).
  brandAliases: { type: [String], default: [] },
  ownDomains: { type: [String], default: [] },
  ignoreNames: { type: [String], default: [] },
  ignoreDomains: { type: [String], default: [] },
}, { timestamps: true });

/**
 * UX audit H6: each prompt's place in the running scan. Every engine asks the
 * run's prompts in the same order (aiTrackerScanEngine.runScan), and
 * `platformStatuses[].completed` says how many each engine has answered. A
 * prompt every engine has answered is 'done'; one that at least one engine
 * is on (or has passed) is 'scanning'; the rest are 'queued'. Before any
 * engine reports (pending, or a server without `completed`), every prompt is
 * 'queued'. Null when the run's prompts are unknown.
 * Examples (5 prompts): [0,0] → scanning, queued ×4; [2,2] → done ×2,
 * scanning, queued ×2; [5,3] → done ×3, scanning ×2; [5,5] → done ×5.
 * A scan that asks several prompts at once (rows with `atOnce`) can finish
 * the second before the first: there each prompt's own checks are read.
 */
function promptStatesOf(promptIds, platformStatuses, scanStatus) {
  if (!Array.isArray(promptIds) || promptIds.length === 0) return null;
  const counts = (Array.isArray(platformStatuses) ? platformStatuses : [])
    .map((s) => (s && Number.isFinite(s.completed) ? s.completed : null))
    .filter((n) => n != null);
  const ids = promptIds.map((id) => String(id));
  if (scanStatus === 'pending' || counts.length === 0) return ids.map((promptId) => ({ promptId, state: 'queued' }));
  const letters = sideBySideCells(platformStatuses);
  if (letters) return ids.map((promptId, i) => ({ promptId, state: promptStateOfCells(letters, i) }));
  const lo = Math.min(...counts);
  const hi = Math.max(...counts);
  return ids.map((promptId, i) => ({ promptId, state: i < lo ? 'done' : i <= hi ? 'scanning' : 'queued' }));
}

/** The engines' cells of a scan that asks several prompts at once, else null. */
function sideBySideCells(platformStatuses) {
  const rows = (Array.isArray(platformStatuses) ? platformStatuses : []).filter(Boolean);
  return rows.some((s) => s.atOnce > 0) && rows.every((s) => typeof s.cells === 'string' && s.cells.length > 0)
    ? rows.map((s) => s.cells) : null;
}

/** Prompt `i` from the engines' cells: 'done' when no check of it is left,
 *  'scanning' once one has started, else 'queued' (as the website reads them). */
function promptStateOfCells(letters, i) {
  const own = letters.map((cells) => cells[i] || 'q').filter((c) => c !== 's');
  if (own.every((c) => c !== 'q' && c !== 'r')) return 'done';
  return own.some((c) => c !== 'q') ? 'scanning' : 'queued';
}

/**
 * UX audit H6: prompts every engine has answered (the slowest engine's
 * count), clamped to the run's total; null when no engine reports a count.
 * "2 of 5 prompts" then equals the rows marked Scanned.
 */
function promptsDoneOfStatuses(platformStatuses, total) {
  const counts = (Array.isArray(platformStatuses) ? platformStatuses : [])
    .map((s) => (s && Number.isFinite(s.completed) ? s.completed : null))
    .filter((n) => n != null);
  if (counts.length === 0) return null;
  const letters = sideBySideCells(platformStatuses);
  if (letters) {
    const n = Number.isFinite(total) && total >= 0 ? total : letters[0].length;
    let done = 0;
    for (let i = 0; i < n; i += 1) if (promptStateOfCells(letters, i) === 'done') done += 1;
    return done;
  }
  const min = Math.max(0, Math.min(...counts));
  return Number.isFinite(total) && total >= 0 ? Math.min(total, min) : min;
}

/** The running scan's progress fields, or nulls when no scan runs. */
function scanProgressFields(doc) {
  const running = doc.scanStatus === 'scanning' || doc.scanStatus === 'pending';
  return {
    scanPromptsDone: running && Number.isFinite(doc.scanPromptsDone) ? doc.scanPromptsDone : null,
    scanPromptsTotal: running && Number.isFinite(doc.scanPromptsTotal) ? doc.scanPromptsTotal : null,
    scanStartedAt: running && doc.scanStartedAt ? new Date(doc.scanStartedAt).toISOString() : null,
    // UX audit H6: per-prompt states of the running scan (null when idle).
    scanPromptStates: running ? promptStatesOf(doc.scanPromptIds, doc.platformStatuses, doc.scanStatus) : null,
    // QA 19 Dec (M5, UX #1): engine x prompt checks, the server's time left
    // and each check's state; every page reads these, so they agree.
    scanChecks: running ? checksProgressOf(doc, Date.now()) : null,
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

// QA retest 4 (R2): `scheduled: false` (a Free or org-less monitor, which the
// scheduler never runs) serves scanCadence 'manual'; the stored value stays.
aiTrackerSchema.methods.toTrackerState = function ({ scheduled = true } = {}) {
  return {
    id: this._id.toString(),
    name: this.name || this.domain,
    domain: this.domain,
    createdAt: this.createdAt.toISOString(),
    scanCadence: scheduled ? this.scanCadence : 'manual',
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
    // Google surfaces (D9): null = the server default market.
    googleCountry: this.googleCountry || null,
    // v3 contract 5: brandAliases, ownDomains (main domain first), ignoreNames, ignoreDomains.
    ...require('../services/aiTrackerBrandProfile').servedProfile(this),
    ...scanProgressFields(this),
    // Retest 4 (S9): when the monitor last changed. Every scan writes the
    // monitor as it starts, runs and ends, so a tab compares this with the
    // scan-status poll's copy to see that a scan ran elsewhere, including one
    // that started and finished between two checks.
    updatedAt: this.updatedAt ? new Date(this.updatedAt).toISOString() : null,
  };
};

const AiTracker = mongoose.model('AiTracker', aiTrackerSchema);
AiTracker.scanProgressFields = scanProgressFields;
AiTracker.promptStatesOf = promptStatesOf;
AiTracker.promptsDoneOfStatuses = promptsDoneOfStatuses;
module.exports = AiTracker;
