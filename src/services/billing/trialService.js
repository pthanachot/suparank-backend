/**
 * Platform trial rules (px/SPEC.md P11).
 *
 * 14 days, card required, Pro (monthly or yearly) and Agency (monthly). One
 * trial per owner (User.trialUsedAt), per org (Organization.trialUsedAt) and
 * per card fingerprint (TrialFingerprint). An org that already had a paid
 * subscription gets no trial. Caps while trialing live in the entitlement
 * overlay (tierService.buildEffectiveConfig).
 */

const { TRIAL_TIERS, TRIAL_DAYS, stripeLive } = require('../../config/billingPolicy');

// Deploy review: production ran a TEST Stripe key before the live cutover.
// Trials started there are test-mode trials: on a live key they never refuse
// a real trial (markers and prior subscriptions count only when live), and the
// card guard runs in live mode only (test card 4242 has one fingerprint, so it
// ended every test trial after the first). TRIAL_CARD_GUARD_TEST=on runs it
// in test mode too.
function cardGuardOn(env = process.env) {
  return stripeLive(env) || String(env.TRIAL_CARD_GUARD_TEST || '').trim().toLowerCase() === 'on';
}

/**
 * Whether this owner + org may start a trial of `tier` on `interval`.
 * @returns {Promise<{ eligible: boolean, reason: string|null }>}
 */
async function trialEligibility({ orgId, userId, tier, interval = 'month' }) {
  if (!TRIAL_TIERS.includes(tier)) return { eligible: false, reason: 'TRIAL_TIER' };
  if (tier === 'agency' && interval !== 'month') return { eligible: false, reason: 'TRIAL_TIER' };
  const tierService = require('../tierService');
  const cfg = await tierService.getTierConfig(tier).catch(() => null);
  if (cfg && cfg.custom && cfg.custom.trialEligible === false) return { eligible: false, reason: 'TRIAL_TIER' };

  const User = require('../../models/User');
  const Organization = require('../../models/Organization');
  const Subscription = require('../../models/Subscription');
  const live = stripeLive();
  const [user, org, prior] = await Promise.all([
    userId ? User.findById(userId).select('trialUsedAt trialUsedLive').lean() : null,
    orgId ? Organization.findById(orgId).select('trialUsedAt trialUsedLive').lean() : null,
    orgId ? Subscription.findOne({
      organizationId: orgId, stripeSubscriptionId: { $ne: null }, ...(live ? { livemode: true } : {}),
    }).select('_id').lean() : null,
  ]);
  // On a live key only live markers count (a test-mode trial is not a trial).
  const counts = (doc) => Boolean(doc?.trialUsedAt) && (!live || doc.trialUsedLive === true);
  if (counts(user)) return { eligible: false, reason: 'OWNER_TRIAL_USED' };
  if (counts(org)) return { eligible: false, reason: 'ORG_TRIAL_USED' };
  if (prior) return { eligible: false, reason: 'PREVIOUS_SUBSCRIPTION' };
  return { eligible: true, reason: null };
}

/**
 * Stamp the one-trial-per-owner and per-org markers (idempotent). The owner
 * marker is CLAIMED atomically (security review: two trial checkouts for two
 * orgs, completed before either webhook, both passed trialEligibility). On a
 * live key a test-mode marker is overwritten.
 *
 * @returns {Promise<{ ownerDuplicate: boolean, ownerTrialOrgId: string|null }>}
 *   ownerDuplicate: this owner's trial already belongs to ANOTHER org.
 */
async function markTrialUsed({ orgId, userId, at = new Date() }) {
  const User = require('../../models/User');
  const Organization = require('../../models/Organization');
  const live = stripeLive();
  const free = live ? { $or: [{ trialUsedAt: null }, { trialUsedLive: { $ne: true } }] } : { trialUsedAt: null };
  const [userRes] = await Promise.all([
    userId ? User.updateOne({ _id: userId, ...free }, { $set: { trialUsedAt: at, trialUsedLive: live, trialOrgId: orgId || null } }) : null,
    orgId ? Organization.updateOne({ _id: orgId, ...free }, { $set: { trialUsedAt: at, trialUsedLive: live } }) : null,
  ]);
  if (!userId || !userRes || userRes.modifiedCount > 0 || userRes.upsertedCount > 0) {
    return { ownerDuplicate: false, ownerTrialOrgId: orgId ? String(orgId) : null };
  }
  const owner = await User.findById(userId).select('trialOrgId').lean();
  const prior = owner?.trialOrgId ? String(owner.trialOrgId) : null;
  return { ownerDuplicate: Boolean(prior && orgId && prior !== String(orgId)), ownerTrialOrgId: prior };
}

function cardFingerprintOf(paymentMethod) {
  return paymentMethod && typeof paymentMethod === 'object' ? paymentMethod.card?.fingerprint || null : null;
}

/**
 * Card abuse guard: record the trial card's fingerprint. A fingerprint that
 * already started a trial for ANOTHER org or subscription ends this trial now
 * (Stripe charges the card at once). Never throws.
 *
 * @returns {Promise<{ fingerprint: string|null, duplicate: boolean, ended: boolean }>}
 */
async function guardTrialCard({ stripe, stripeSub, organizationId, userId = null }) {
  try {
    if (!cardGuardOn()) return { fingerprint: null, duplicate: false, ended: false, skipped: 'test_mode' };
    const live = stripeLive();
    let pm = stripeSub?.default_payment_method || null;
    if (typeof pm === 'string') pm = await stripe.paymentMethods.retrieve(pm);
    const fingerprint = cardFingerprintOf(pm);
    if (!fingerprint) return { fingerprint: null, duplicate: false, ended: false };

    const TrialFingerprint = require('../../models/TrialFingerprint');
    let duplicate = false;
    try {
      await TrialFingerprint.create({
        fingerprint, organizationId, userId, stripeSubscriptionId: stripeSub.id, livemode: live,
      });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      const prior = await TrialFingerprint.findOne({ fingerprint }).lean();
      // Only a trial of the same Stripe mode counts.
      duplicate = Boolean(prior && prior.stripeSubscriptionId !== stripeSub.id && (prior.livemode === true) === live);
    }
    if (!duplicate) return { fingerprint, duplicate: false, ended: false };

    await stripe.subscriptions.update(stripeSub.id, { trial_end: 'now', proration_behavior: 'none' });
    return { fingerprint, duplicate: true, ended: true };
  } catch (err) {
    console.error(`[trial] card guard failed for sub=${stripeSub?.id}:`, err.message);
    return { fingerprint: null, duplicate: false, ended: false };
  }
}

module.exports = {
  TRIAL_DAYS,
  trialEligibility,
  markTrialUsed,
  guardTrialCard,
  cardFingerprintOf,
  cardGuardOn,
};
