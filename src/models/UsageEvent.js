'use strict';

const mongoose = require('mongoose');

/**
 * UsageEvent: one thing that happened in the browser of a person who accepted
 * analytics cookies. Kept for 45 days, then only the totals stay (UsageDaily).
 *
 * Short field names, because this is the biggest collection of the tracking.
 * Nothing a person typed is ever in here: `n` is a name out of our own list or
 * "(own text)", `p` is a page pattern without ids. No address, no user agent.
 */
const RAW_DAYS = 45;

/** pv page opened, pe page left, ck click, rg rage click, fs/fo/fx form started, sent, failed, fd wrong field, ev named event. */
const KINDS = Object.freeze(['pv', 'pe', 'ck', 'rg', 'fs', 'fo', 'fx', 'fd', 'ev']);

const usageEventSchema = new mongoose.Schema(
  {
    t: { type: Date, required: true }, // our server's time
    k: { type: String, required: true, enum: KINDS },
    p: { type: String, required: true }, // page pattern
    n: { type: String, default: '' }, // name
    v: { type: String, required: true }, // visitor id (cookie _sr_analytics)
    s: { type: String }, // visit id (cookie _sr_session_id)
    i: { type: Number }, // page view number: joins a click with its page view
    u: { type: mongoose.Schema.Types.ObjectId }, // left out when signed out
    g: { type: String, default: 'anon' }, // anon, free, standard, professional, agency
    w: { type: String }, // d desktop, m phone, t tablet
    x: { type: Number }, // pe: active seconds
    y: { type: Number }, // pe: deepest scroll, 0 to 100
    q: { type: Number }, // ck: 1 something happened, 2 nothing happened
  },
  { versionKey: false }
);

usageEventSchema.index({ t: 1 }, { expireAfterSeconds: RAW_DAYS * 24 * 60 * 60, name: 't_ttl_45d' });
// The Buttons page: one page, one kind, a time range. It holds every field the page needs.
usageEventSchema.index({ p: 1, k: 1, t: 1, n: 1, v: 1, w: 1 });
usageEventSchema.index({ v: 1, t: 1 });
usageEventSchema.index({ u: 1, t: 1 }, { partialFilterExpression: { u: { $exists: true } } });

module.exports = mongoose.model('UsageEvent', usageEventSchema);
module.exports.RAW_DAYS = RAW_DAYS;
module.exports.KINDS = KINDS;
