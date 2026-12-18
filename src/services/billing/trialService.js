/**
 * Platform trial rules (px/SPEC.md P11).
 *
 * 14 days, card required, Pro (monthly or yearly) and Agency (monthly). One
 * trial per owner (User.trialUsedAt), per org (Organization.trialUsedAt) and
 * per card fingerprint (TrialFingerprint). An org that already had a paid
 * subscription gets no trial. Caps while trialing live in the entitlement
 * overlay (tierService.buildEffectiveConfig).
 */

const { TRIAL_TIERS, TRIAL_DAYS } = require('../../config/billingPolicy');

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
  const [user, org, prior] = await Promise.all([
    userId ? User.findById(userId).select('trialUsedAt').lean() : null,
    orgId ? Organization.findById(orgId).select('trialUsedAt').lean() : null,
    orgId ? Subscription.findOne({ organizationId: orgId, stripeSubscriptionId: { $ne: null } }).select('_id').lean() : null,
  ]);
  if (user?.trialUsedAt) return { eligible: false, reason: 'OWNER_TRIAL_USED' };
  if (org?.trialUsedAt) return { eligible: false, reason: 'ORG_TRIAL_USED' };
  if (prior) return { eligible: false, reason: 'PREVIOUS_SUBSCRIPTION' };
  return { eligible: true, reason: null };
}

/** Stamp the one-trial-per-owner and per-org markers (idempotent). */
async function markTrialUsed({ orgId, userId, at = new Date() }) {
  const User = require('../../models/User');
  const Organization = require('../../models/Organization');
  await Promise.all([
    userId ? User.updateOne({ _id: userId, trialUsedAt: null }, { $set: { trialUsedAt: at } }) : null,
    orgId ? Organization.updateOne({ _id: orgId, trialUsedAt: null }, { $set: { trialUsedAt: at } }) : null,
  ]);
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
    let pm = stripeSub?.default_payment_method || null;
    if (typeof pm === 'string') pm = await stripe.paymentMethods.retrieve(pm);
    const fingerprint = cardFingerprintOf(pm);
    if (!fingerprint) return { fingerprint: null, duplicate: false, ended: false };

    const TrialFingerprint = require('../../models/TrialFingerprint');
    let duplicate = false;
    try {
      await TrialFingerprint.create({
        fingerprint, organizationId, userId, stripeSubscriptionId: stripeSub.id,
      });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      const prior = await TrialFingerprint.findOne({ fingerprint }).lean();
      duplicate = Boolean(prior && prior.stripeSubscriptionId !== stripeSub.id);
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
};
