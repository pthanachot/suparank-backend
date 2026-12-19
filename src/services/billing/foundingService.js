/**
 * Founding offer (px/SPEC.md P13): the first 50 Agency subscriptions lock
 * $299 + $19 per extra client for 24 months. A DB lock plus a 50-slot counter;
 * the Stripe prices are the same list prices. The lock is a promise to leave
 * these subscriptions out of any future price migration until lockedUntil.
 */

const { FOUNDING_SLOTS, FOUNDING_LOCK_MONTHS, stripeLive } = require('../../config/billingPolicy');

// Deploy review: claims made on the pre-cutover TEST key never use up the
// live 50. Rows carry livemode; null rows are test-mode.
function modeFilter(live = stripeLive()) {
  return live ? { livemode: true } : { livemode: { $ne: true } };
}

function addMonths(date, months) {
  const d = new Date(date);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

/** Slots still open (never below 0). */
async function foundingRemaining() {
  const FoundingSlot = require('../../models/FoundingSlot');
  const taken = await FoundingSlot.countDocuments({ overflow: { $ne: true }, ...modeFilter() });
  return Math.max(0, FOUNDING_SLOTS - taken);
}

/**
 * Claim the next slot for an org (idempotent per org). When the 50 are gone
 * at webhook time (a checkout race) the claim is honoured as an overflow slot
 * and `overflow: true` is returned so the caller raises an alert.
 *
 * @returns {Promise<{ slot: number, lockedUntil: Date, overflow: boolean, created: boolean }>}
 */
async function claimFoundingSlot({ organizationId, stripeSubscriptionId = null, caseStudyAgreed = false, now = new Date() }) {
  const FoundingSlot = require('../../models/FoundingSlot');
  const live = stripeLive();
  const existing = await FoundingSlot.findOne({ organizationId }).lean();
  if (existing && live && existing.livemode !== true) {
    // A test-mode claim of this org (pre-cutover): the live claim replaces it.
    await FoundingSlot.deleteOne({ _id: existing._id });
  } else if (existing) {
    return { slot: existing.slot, lockedUntil: existing.lockedUntil, overflow: Boolean(existing.overflow), created: false };
  }

  const lockedUntil = addMonths(now, FOUNDING_LOCK_MONTHS);
  for (let attempt = 0; attempt < 20; attempt++) {
    // The slot number is a unique id across modes; the 50 are counted per mode.
    const top = await FoundingSlot.findOne({}).sort({ slot: -1 }).select('slot').lean();
    const slot = (top?.slot || 0) + 1;
    const taken = await FoundingSlot.countDocuments({ overflow: { $ne: true }, ...modeFilter(live) });
    const overflow = taken >= FOUNDING_SLOTS;
    try {
      await FoundingSlot.create({
        slot, organizationId, stripeSubscriptionId, claimedAt: now, lockedUntil, caseStudyAgreed: Boolean(caseStudyAgreed), overflow, livemode: live,
      });
      return { slot, lockedUntil, overflow, created: true };
    } catch (err) {
      if (err?.code !== 11000) throw err;
      const mine = await FoundingSlot.findOne({ organizationId }).lean();
      if (mine) return { slot: mine.slot, lockedUntil: mine.lockedUntil, overflow: Boolean(mine.overflow), created: false };
      // Another org took this slot number: try the next one.
    }
  }
  throw new Error('founding slot claim did not converge');
}

/** true while a subscription's founding lock is in force. */
function foundingLockActive(sub, now = new Date()) {
  const until = sub?.foundingLock?.lockedUntil;
  return Boolean(until && new Date(until).getTime() > now.getTime());
}

module.exports = {
  foundingRemaining,
  claimFoundingSlot,
  foundingLockActive,
  addMonths,
};
