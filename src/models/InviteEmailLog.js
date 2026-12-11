const mongoose = require('mongoose');

/**
 * One row per invite email ATTEMPT (D17 throttles, wl-fix SPEC).
 *
 * Invite emails go to addresses the inviting org picks, through the shared
 * sender. Two rolling 24 h limits bound that:
 *   - per org: INVITE_EMAILS_PER_ORG_PER_DAY attempts,
 *   - per org + address: one first send plus MAX_RESENDS_PER_DAY resends.
 *
 * Rows are written before the send (insert-then-count, so concurrent requests
 * cannot both slip under a cap) and expire on their own after 24 h. A row is
 * kept even when the send fails: retrying a failing address must still count.
 */
const DAY_SECONDS = 24 * 60 * 60;

const inviteEmailLogSchema = new mongoose.Schema({
  organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
  email: { type: String, required: true, lowercase: true, trim: true },
  createdAt: { type: Date, default: Date.now },
});

inviteEmailLogSchema.index({ organizationId: 1, createdAt: -1 });
inviteEmailLogSchema.index({ organizationId: 1, email: 1, createdAt: -1 });
inviteEmailLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: DAY_SECONDS, name: 'createdAt_ttl_24h' });

module.exports = mongoose.models.InviteEmailLog || mongoose.model('InviteEmailLog', inviteEmailLogSchema);
