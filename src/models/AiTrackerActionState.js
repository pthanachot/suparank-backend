const mongoose = require('mongoose');

/**
 * What a team did with one AI Tracker action item (UX audit H7, D28):
 * marked it done, dismissed it, or started a draft for it. One row per
 * monitor and stable item key ("mention:<promptId>", "citation:<promptId>",
 * "engine:<engineId>"). Kept in its own collection, never on AiTracker: a
 * write there bumps AiTracker.updatedAt, which open tabs read as "a scan ran
 * elsewhere" (useAITracker changedSinceLoad).
 */
const aiTrackerActionStateSchema = new mongoose.Schema({
  trackerId: { type: mongoose.Schema.Types.ObjectId, ref: 'AiTracker', required: true },
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', default: null },
  key: { type: String, required: true, maxlength: 80 },
  status: { type: String, enum: ['done', 'dismissed', 'started'], required: true },
  // The prompt a prompt item is about (null for engine items), for the
  // cascade when the prompt is deleted.
  promptId: { type: mongoose.Schema.Types.ObjectId, default: null },
  // The item's title when it was marked, for the Done list after the item
  // stops being generated (its gap closed).
  title: { type: String, maxlength: 300, default: '' },
  // The draft a "Write this page" click started (status 'started').
  contentNumber: { type: Number, default: null },
  // The engines the item was about when it was marked (as the card showed
  // them). "Fixed" checks exactly these answers; empty = every engine that
  // answered the prompt (rows from before this field).
  engines: { type: [String], default: [] },
  by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  at: { type: Date, required: true },
}, { timestamps: true });

aiTrackerActionStateSchema.index({ trackerId: 1, key: 1 }, { unique: true });
aiTrackerActionStateSchema.index({ trackerId: 1, promptId: 1 });

module.exports = mongoose.model('AiTrackerActionState', aiTrackerActionStateSchema);
