'use strict';

/**
 * What a subscription row says about paying. Pure functions, no database.
 * Only real money counts: a payment made with a Stripe test key never does.
 */
const { countTestPayments } = require('./settings');

const NEVER_STARTED = ['incomplete', 'incomplete_expired'];
const PAID_ROWS = ['paid', 'refunded'];

/** A real subscription: live mode and past its first step. */
function isReal(sub) {
  return Boolean(sub) && (sub.livemode === true || countTestPayments()) && !NEVER_STARTED.includes(sub.status);
}

const time = (d) => (d ? new Date(d).getTime() : 0);

/** The first payment for a plan, or null. A trial, a coupon of 100% and a credit pack are not one. */
function firstPayment(sub) {
  if (!isReal(sub)) return null;
  let first = 0;
  for (const p of sub.paymentHistory || []) {
    const forPlan = !p.billingReason || String(p.billingReason).startsWith('subscription');
    const at = time(p.date);
    if (forPlan && p.amount > 0 && PAID_ROWS.includes(p.status) && at && (!first || at < first)) first = at;
  }
  return first ? new Date(first) : null;
}

/**
 * When paying ended, or null while it goes on. `past_due` still counts as
 * paying: Stripe is trying the card again.
 *
 * `canceledAt` alone is not the end. A person who cancels keeps the plan until
 * the end of the period, and the webhook writes canceledAt at the click.
 */
function endOfPaying(sub, now = new Date()) {
  const canceled = time(sub.canceledAt);
  const periodEnd = time(sub.currentPeriodEnd);
  const ranOut = sub.cancelAtPeriodEnd && periodEnd && periodEnd <= now.getTime();
  if (sub.status === 'canceled') {
    if (ranOut && periodEnd > canceled) return new Date(periodEnd);
    return new Date(canceled || periodEnd || now);
  }
  if (sub.status === 'unpaid' || sub.status === 'paused') return new Date(time(sub.pastDueSince) || time(sub.currentPeriodStart) || now);
  return ranOut ? new Date(periodEnd) : null;
}

/** End of the trial, also when it is over. A trial that was canceled ended at that moment. */
function endOfTrial(sub) {
  if (!isReal(sub) || !sub.trialEndsAt) return null;
  const end = time(sub.trialEndsAt);
  const stopped = sub.status === 'canceled' ? time(sub.canceledAt) : 0;
  return new Date(stopped && stopped < end ? stopped : end);
}

module.exports = { isReal, firstPayment, endOfPaying, endOfTrial };
