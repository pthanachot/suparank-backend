const mongoose = require('mongoose');

/**
 * TrackerCostGuard: the one row (key 'tracker') that holds the AI Tracker cost
 * guard's last evaluation and the admin override (pricing launch, SPEC T5).
 * Written by services/trackerCostGuard.js once a day (03:00 UTC cron) and by
 * the admin Costs page (override). Read through trackerCostGuard.policy().
 */
const trackerCostGuardSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'tracker' },
    // 'normal' = scheduled scans run at each prompt's own cadence.
    // 'tripped' = the rolling p90 went over the trip price; in enforce mode
    // scheduled Daily prompts on API-path engines run weekly.
    state: { type: String, enum: ['normal', 'tripped'], default: 'normal' },
    // TRACKER_COST_GUARD at the last evaluation: 'off' | 'observe' | 'enforce'.
    mode: { type: String, default: 'observe' },
    // Admin override: 'auto' follows the state; 'force_slow' / 'force_normal'
    // pin it (audited, admin.tracker_cost_guard.override).
    override: { type: String, enum: ['auto', 'force_slow', 'force_normal'], default: 'auto' },
    overrideBy: { type: String, default: '' },
    overrideAt: { type: Date, default: null },
    p50Usd: { type: Number, default: null },
    p90Usd: { type: Number, default: null },
    refreshes: { type: Number, default: 0 },
    tripUsd: { type: Number, default: null },
    clearUsd: { type: Number, default: null },
    windowDays: { type: Number, default: null },
    minRefreshes: { type: Number, default: null },
    evaluatedAt: { type: Date, default: null },
    trippedAt: { type: Date, default: null },
    clearedAt: { type: Date, default: null },
    // 'tripped' | 'cleared' | 'held' | 'insufficient' | 'off' | 'error'
    reason: { type: String, default: '' },
    perPlatform: {
      type: [{ _id: false, platform: String, p90Usd: Number, refreshes: Number }],
      default: [],
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('TrackerCostGuard', trackerCostGuardSchema);
