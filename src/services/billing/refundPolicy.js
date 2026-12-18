/**
 * Refund by usage (px/SPEC.md P12).
 *
 *   usage  = max(article share, subscription-credit share) of the CURRENT
 *            billing period (articles counted / article allowance; subscription
 *            credits spent / credits granted for the month);
 *   refund = the whole last paid invoice when usage < 20%,
 *            else amount x (1 - usage), never below 0;
 *   window = 30 days from the FIRST paid invoice.
 *
 * The owner sees a preview (GET /billing/refund-preview); a platform admin
 * executes (POST /api/admin/subscriptions/:subId/refund).
 */

const { REFUND_FULL_BELOW, REFUND_WINDOW_DAYS } = require('../../config/billingPolicy');

const DAY = 24 * 60 * 60 * 1000;

function round2(n) {
  return Math.round(n * 100) / 100;
}

function share(used, allowance) {
  if (!(allowance > 0)) return 0;
  return Math.max(0, Math.min(1, used / allowance));
}

/**
 * Pure: the refund for given inputs. Exported for tests.
 * @returns {{ refundAmount: number, fullRefund: boolean, usage: number }}
 */
function refundAmountFor({ invoiceAmount, articleShare = 0, creditShare = 0 }) {
  const usage = Math.max(0, Math.min(1, Math.max(articleShare, creditShare)));
  const amount = Math.max(0, Number(invoiceAmount) || 0);
  if (usage < REFUND_FULL_BELOW) return { refundAmount: round2(amount), fullRefund: true, usage };
  return { refundAmount: round2(Math.max(0, amount * (1 - usage))), fullRefund: false, usage };
}

function paidInvoices(sub) {
  return (sub?.paymentHistory || [])
    .filter((p) => p.status === 'paid' && Number(p.amount) > 0 && p.date)
    .sort((a, b) => new Date(a.date) - new Date(b.date));
}

/**
 * Compute the refund an org could get now. Read-only.
 *
 * @returns {Promise<object>} { eligible, reason, windowEndsAt, invoice, usage, refundAmount, fullRefund, currency }
 */
async function computeRefund(orgId, { now = new Date(), sub = null } = {}) {
  const Subscription = require('../../models/Subscription');
  const subscription = sub || await Subscription.findOne({ organizationId: orgId }).lean();
  const base = {
    eligible: false,
    reason: null,
    windowEndsAt: null,
    invoice: null,
    usage: null,
    refundAmount: 0,
    fullRefund: false,
    currency: 'USD',
    policy: { fullBelow: REFUND_FULL_BELOW, windowDays: REFUND_WINDOW_DAYS },
  };
  if (!subscription?.stripeSubscriptionId) return { ...base, reason: 'NO_SUBSCRIPTION' };

  const paid = paidInvoices(subscription);
  if (paid.length === 0) return { ...base, reason: 'NO_PAID_INVOICE' };
  const windowEndsAt = new Date(new Date(paid[0].date).getTime() + REFUND_WINDOW_DAYS * DAY);
  const already = (subscription.refunds || []).some((r) => r && r.reason === 'usage_policy');
  const last = paid[paid.length - 1];
  const invoice = {
    invoiceId: last.invoiceId,
    amount: Number(last.amount) || 0,
    currency: last.currency || 'USD',
    date: last.date,
    paymentIntentId: last.paymentIntentId || null,
  };
  if (now.getTime() > windowEndsAt.getTime()) return { ...base, reason: 'WINDOW_PASSED', windowEndsAt, invoice };
  if (already) return { ...base, reason: 'ALREADY_REFUNDED', windowEndsAt, invoice };

  // Usage in the current billing period.
  const periodStart = subscription.currentPeriodStart ? new Date(subscription.currentPeriodStart) : new Date(last.date);
  const tierService = require('../tierService');
  const { config } = await tierService.getOrgTierConfig(orgId);
  const articleAllowance = Number(config?.maxArticlesPerMonth) || 0;
  const creditAllowance = Number(config?.creditsPerMonth) || 0;

  const Workspace = require('../../models/Workspace');
  const Content = require('../../models/Content');
  const CreditTransaction = require('../../models/CreditTransaction');
  const wsIds = (await Workspace.find({ organizationId: orgId }).select('_id').lean()).map((w) => w._id);
  const articlesUsed = wsIds.length
    ? await Content.countDocuments({ workspaceId: { $in: wsIds }, articleCountedAt: { $gte: periodStart } })
    : 0;
  const rows = await CreditTransaction.aggregate([
    {
      $match: {
        organizationId: subscription.organizationId,
        pool: 'subscription',
        type: { $in: ['deduction', 'refund'] },
        createdAt: { $gte: periodStart },
      },
    },
    { $group: { _id: null, net: { $sum: '$amount' } } },
  ]);
  const creditsSpent = Math.max(0, -(rows[0]?.net || 0));

  const articleShare = share(articlesUsed, articleAllowance);
  const creditShare = share(creditsSpent, creditAllowance);
  const { refundAmount, fullRefund, usage } = refundAmountFor({ invoiceAmount: invoice.amount, articleShare, creditShare });

  return {
    ...base,
    eligible: refundAmount > 0,
    reason: refundAmount > 0 ? null : 'FULLY_USED',
    windowEndsAt,
    invoice,
    usage: {
      share: usage,
      periodStart,
      articles: { used: articlesUsed, allowance: articleAllowance, share: articleShare },
      credits: { used: creditsSpent, allowance: creditAllowance, share: creditShare },
    },
    refundAmount,
    fullRefund,
    currency: invoice.currency,
  };
}

module.exports = {
  computeRefund,
  refundAmountFor,
  share,
};
