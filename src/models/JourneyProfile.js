'use strict';

const mongoose = require('mongoose');

/**
 * JourneyProfile: one row per visitor or account with the first time of every
 * step of the funnel. The funnel reads only this.
 *
 *   k 'v'  a visitor who accepted analytics cookies. Goes away 13 months after
 *          the last visit (ex)
 *   k 'a'  an account that counts in the funnel (owns at least one organization)
 *   k 'm'  a member of somebody else's organization. Shown as a number only
 *
 * Steps are written with $min, so order and repeats do not matter.
 */
const VISITOR_MONTHS = 13;
const step = { type: Date };

const journeyProfileSchema = new mongoose.Schema(
  {
    k: { type: String, required: true, enum: ['v', 'a', 'm'] },
    v: { type: String }, // visitor id, only on a 'v' row
    u: { type: mongoose.Schema.Types.ObjectId }, // the user. On a 'v' row: the account it became
    o: { type: [mongoose.Schema.Types.ObjectId], default: undefined }, // organizations of an 'a' row

    s1: step, s2: step, s3: step, s4: step, s5: step, s6: step, s7: step,
    s8: step, s9: step, s10: step, s11: step, s12: step, s13: step,

    // First touch: channel, utm values, host of the referrer, landing page, device.
    ch: String, us: String, um: String, uc: String, rh: String, lp: String, dv: String,
    ft: String, // first free tool
    ff: String, // feature that gave the first value

    pl: String, // plan now
    mo: Number, // money per month now, USD
    te: Date, // end of the trial
    en: Date, // end of paying

    // Answers of the welcome questions: business, team size, role, how they heard of us.
    ob: { type: new mongoose.Schema({ bt: String, ts: String, rl: String, rs: { type: [String], default: undefined } }, { _id: false }), default: undefined },

    x: { type: String, enum: ['returning', 'device', 'staff', 'client'] }, // why it does not count
    la: String, // last active day, 'YYYY-MM-DD'
    ex: Date, // only 'v': the day this row goes away
  },
  { versionKey: false }
);

journeyProfileSchema.index({ v: 1 }, { unique: true, partialFilterExpression: { k: 'v' }, name: 'journey_visitor' });
// 'a' and 'm' are the letters before 'v'. $in in a partial index needs MongoDB 6.
journeyProfileSchema.index({ u: 1 }, { unique: true, partialFilterExpression: { k: { $lt: 'v' } }, name: 'journey_account' });
journeyProfileSchema.index({ o: 1 }, { partialFilterExpression: { k: 'a' }, name: 'journey_org' });
journeyProfileSchema.index({ u: 1, k: 1 });
journeyProfileSchema.index({ k: 1, s1: 1 });
journeyProfileSchema.index({ k: 1, s4: 1 });
// Few rows: who has paid, and who does not count. Without them these questions read every visitor.
journeyProfileSchema.index({ k: 1, s12: 1 }, { partialFilterExpression: { s12: { $exists: true } }, name: 'journey_paid' });
journeyProfileSchema.index({ k: 1, x: 1 }, { partialFilterExpression: { x: { $exists: true } }, name: 'journey_left_out' });
journeyProfileSchema.index({ ex: 1 }, { expireAfterSeconds: 0, name: 'journey_end' });

module.exports = mongoose.model('JourneyProfile', journeyProfileSchema);
module.exports.VISITOR_MONTHS = VISITOR_MONTHS;
