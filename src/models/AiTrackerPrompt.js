const mongoose = require('mongoose');
const { PLATFORM_IDS } = require('../config/aiTrackerEngines');

const aiTrackerPromptSchema = new mongoose.Schema({
  trackerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'AiTracker',
    required: true,
  },
  prompt: { type: String, required: true, trim: true, maxlength: 500 },
  // Semantic: per-prompt platform restriction. The scan engine
  // (aiTrackerScanEngine.js, runScan inner loop) treats BOTH `[]` and the
  // full platform list as "no restriction — scan on every available platform."
  // A non-empty proper subset restricts the prompt to that subset. The default
  // here is the full list rather than `[]` for API-shape backward compatibility
  // — older frontend code reads `models` as a populated array.
  // Google surfaces: the full list is now the 6 engines of
  // config/aiTrackerEngines (ai_overview, ai_mode added). A prompt saved with
  // the old 4-engine list is a proper subset now, so it keeps its 4 engines
  // until the monitor turns a Google engine on (addEnginesToPrompts adds it).
  models: {
    type: [{ type: String, enum: [...PLATFORM_IDS] }],
    default: () => [...PLATFORM_IDS],
  },
  frequency: { type: String, enum: ['Daily', 'Weekly', 'Bi-weekly', 'Monthly'], default: 'Weekly' },
  active: { type: Boolean, default: true },
  lastScannedAt: { type: Date, default: null },
  // Tracker 2.0 (T4): per-engine schedule (services/aiTrackerCadence), keyed
  // by engine id. lastScannedAt = the engine's fixed-rate anchor;
  // lastAnsweredAt / lastScanId = its last delivered answer, which scheduled
  // scans carry forward on the days the engine is not asked
  // (services/aiTrackerCarry). Absent on prompts from before Tracker 2.0 (the
  // prompt's lastScannedAt then anchors every engine;
  // scripts/migrations/2026-12-tracker2-engine-state.js seeds it). The
  // prompt-level lastScannedAt above stays the prompt's own anchor.
  engineState: {
    type: Map,
    of: new mongoose.Schema({
      lastScannedAt: { type: Date, default: null },
      lastAnsweredAt: { type: Date, default: null },
      lastScanId: { type: mongoose.Schema.Types.ObjectId, default: null },
      // Failed asks in a row while due (retried daily, at most 3 times;
      // a delivery resets it).
      failedAsks: { type: Number, default: undefined },
    }, { _id: false }),
    default: undefined,
  },

  // Wave 1 (§4c-2): where the prompt text came from — 'suggested' when the
  // user accepted an AI-suggested prompt during setup, 'manual' otherwise.
  // Measures suggestion quality (accepted/offered lives client-side; this is
  // the durable per-prompt half). Frontend sends suggestedPrompts in Wave 3;
  // until then everything defaults 'manual'.
  source: { type: String, enum: ['manual', 'suggested'], default: 'manual' },

  // Downgrade locking
  locked: { type: Boolean, default: false },
  createdOnPlan: { type: String, enum: ['free', 'paid'], default: 'free' },

  // Active-prompt pool (px/SPEC.md T1, services/trackerPromptCapacity.js).
  // Who paused it: 'user' (a pause in the UI) or 'plan' (reconcile paused it
  // to fit the plan's active-prompt cap; it resumes on its own when room
  // frees up). null on an active prompt and on prompts paused before this.
  pausedBy: { type: String, enum: ['user', 'plan', null], default: null },
  pausedAt: { type: Date, default: null },
  // The cadence reconcile replaced on a weekly-only plan ('Daily'), so an
  // upgrade can restore it. Cleared when the user sets a cadence.
  cadenceBeforeClamp: { type: String, enum: ['Daily', null], default: null },

  // Test report v3 (UX #1, contract 1): the team's corrections of single
  // answers ("Wrong?" menu). Applied at READ time to that prompt + engine
  // result of that scan (services/aiTrackerPromptRules.applyPromptCorrections):
  // not_my_brand = the brand counts as not mentioned there; subject_only =
  // that answer names the brand only as the subject (not scored). One entry
  // per engine + scan (a new one replaces it); at most 200 kept.
  corrections: {
    type: [new mongoose.Schema({
      engine: { type: String, enum: [...PLATFORM_IDS], required: true },
      kind: { type: String, enum: ['not_my_brand', 'subject_only'], required: true },
      scanId: { type: mongoose.Schema.Types.ObjectId, ref: 'AiTrackerScan', required: true },
      createdAt: { type: Date, default: Date.now },
      by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    }, { _id: false })],
    default: undefined,
  },
}, { timestamps: true });

aiTrackerPromptSchema.index({ trackerId: 1 });
aiTrackerPromptSchema.index({ trackerId: 1, prompt: 1 }, { unique: true });
aiTrackerPromptSchema.index({ trackerId: 1, active: 1 });
// The pool count (trackerPromptCapacity.usageOf) and reconcile's scans.
aiTrackerPromptSchema.index({ trackerId: 1, active: 1, locked: 1 });

module.exports = mongoose.model('AiTrackerPrompt', aiTrackerPromptSchema);
