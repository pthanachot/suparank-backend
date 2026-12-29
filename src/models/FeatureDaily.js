'use strict';

const mongoose = require('mongoose');

/**
 * FeatureDaily: how often an account used an action of a feature on one day.
 *
 * Written by middleware/featureUsage (counters in memory, one bulk write every
 * 15 seconds). It holds no address, no user agent and no visitor id. It goes
 * away with the account (services/insights/purge).
 */
const counter = { type: Number };

const featureDailySchema = new mongoose.Schema(
  {
    d: { type: String, required: true }, // 'YYYY-MM-DD', UTC
    o: { type: mongoose.Schema.Types.ObjectId, default: null }, // organization
    u: { type: mongoose.Schema.Types.ObjectId, default: null }, // null = signed out
    f: { type: String, required: true }, // feature key (config/featureCatalog)
    a: { type: String, required: true }, // action key. '*' = opened a page of the feature
    ok: counter,
    lim: counter,
    err: counter,
    pl: { type: String }, // plan at that time
    // Time taken: under 0.1, 0.3, 1, 3, 10, 30, 120 seconds, and more.
    h0: counter, h1: counter, h2: counter, h3: counter, h4: counter, h5: counter, h6: counter, h7: counter,
    ft: { type: Date }, // first time that day
    fl: { type: Date }, // first limit that day
  },
  { versionKey: false }
);

featureDailySchema.index({ d: 1, o: 1, u: 1, f: 1, a: 1 }, { unique: true, name: 'feature_daily_identity' });
featureDailySchema.index({ d: 1, f: 1 });
featureDailySchema.index({ u: 1, d: 1 });
featureDailySchema.index({ o: 1, d: 1 });
// Rows with a limit are rare. Without this the Features page reads every row of its days to find them.
featureDailySchema.index({ d: 1, f: 1, u: 1 }, { partialFilterExpression: { lim: { $gt: 0 } }, name: 'feature_daily_limits' });

module.exports = mongoose.model('FeatureDaily', featureDailySchema);
