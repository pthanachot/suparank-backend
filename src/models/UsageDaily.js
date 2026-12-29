'use strict';

const mongoose = require('mongoose');

/**
 * UsageDaily: totals of one day. No person in here and no end date.
 *
 * Made from UsageEvent by services/insights/rollupService. A day is counted
 * again from zero and written with $set, so a second run changes nothing.
 */
const usageDailySchema = new mongoose.Schema(
  {
    d: { type: String, required: true }, // 'YYYY-MM-DD', UTC
    k: { type: String, required: true },
    p: { type: String, required: true },
    n: { type: String, default: '' },
    g: { type: String, default: 'anon' },
    w: { type: String, default: 'd' },
    c: { type: Number, default: 0 }, // how often
    pp: { type: Number, default: 0 }, // different visitors that day
    vw: { type: Number }, // ck: page views with at least one
    q: { type: Number }, // ck: clicks that were checked
    dd: { type: Number }, // ck: checked clicks after which nothing happened
    sa: { type: Number }, // pv: active seconds
    ss: { type: Number }, // pv: sum of the deepest scroll
    sn: { type: Number }, // pv: page views that told us how they ended
    cl: { type: Number }, // pv: clicks on the page, so that the list of pages does not read every button
  },
  { versionKey: false }
);

usageDailySchema.index({ d: 1, k: 1, p: 1, n: 1, g: 1, w: 1 }, { unique: true, name: 'usage_daily_identity' });
usageDailySchema.index({ p: 1, d: 1 });

module.exports = mongoose.model('UsageDaily', usageDailySchema);
