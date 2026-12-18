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
}, { timestamps: true });

aiTrackerPromptSchema.index({ trackerId: 1 });
aiTrackerPromptSchema.index({ trackerId: 1, prompt: 1 }, { unique: true });
aiTrackerPromptSchema.index({ trackerId: 1, active: 1 });
// The pool count (trackerPromptCapacity.usageOf) and reconcile's scans.
aiTrackerPromptSchema.index({ trackerId: 1, active: 1, locked: 1 });

module.exports = mongoose.model('AiTrackerPrompt', aiTrackerPromptSchema);
