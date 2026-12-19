/**
 * Refund by usage (px/SPEC.md P12).
 *
 *   usage  = max(article share, subscription-credit share, tracker share)
 *            of the CURRENT billing period, measured against ONE MONTH's
 *            allowance (articles counted / maxArticlesPerMonth; subscription
 *            credits spent / creditsPerMonth; money review: scheduled AI
 *            Tracker prompt scans delivered / (maxAiTrackerDailyPrompts x 30),
 *            a month of daily scans for the plan's prompt pool. Scheduled
 *            scans cost 0 credits, so without it a full month of tracking on
 *            6 engines still got a full refund);
 *   paid   = every paid invoice of the current period: the plan invoice plus
 *            the prorations of that period (extra seats, extra clients, an
 *            in-app upgrade). Review fix: it used to be the newest invoice of
 *            any kind, so a $12 proration after a $299 plan payment was all
 *            the owner could get back;
 *   refund = all of it when usage < 20%,
 *            else paid - kept, never below 0, where
 *            kept = paid x usage on a monthly plan, and on a yearly plan
 *            kept = usage x max(paid / 12, the plan's MONTHLY list price)
 *            (money review: a yearly owner who used all of month one pays the
 *            monthly price for it, $129 on Pro, not 1/12 of the yearly price,
 *            $107.50, which undercut the monthly plan);
 *   window = 30 days from the FIRST paid invoice.
 *
 * The owner sees a preview (GET /billing/refund-preview); a platform admin
 * executes (POST /api/admin/subscriptions/:subId/refund), one Stripe refund
 * per invoice of the period (`invoices[].refundAmount`).
 */

const { REFUND_FULL_BELOW, REFUND_WINDOW_DAYS } = require('../../config/billingPolicy');

const DAY = 24 * 60 * 60 * 1000;
// An invoice stamped a little before the period start (Stripe drafts the
// renewal at the boundary) still belongs to the period.
const PERIOD_SLACK_MS = 60 * 60 * 1000;
// Invoices that pay for the plan period itself (the rest are prorations).
const PLAN_INVOICE_REASONS = ['subscription_create', 'subscription_cycle'];

function round2(n) {
  return Math.round(n * 100) / 100;
}

function share(used, allowance) {
  if (!(allowance > 0)) return 0;
  return Math.max(0, Math.min(1, used / allowance));
}

/** 12 for a yearly plan, else 1 (the allowances are monthly). */
function periodMonthsOf(sub) {
  return String(sub?.planId || '').endsWith('-yearly') ? 12 : 1;
}

/**
 * Pure: the refund for given inputs. Exported for tests.
 * `usage` is the share of one month's allowance; `periodShare` the share of
 * the paid period kept. On a yearly plan one used month is kept at the plan's
 * monthly list price (`monthlyListPrice`) when that is more than 1/12 of what
 * was paid.
 * @returns {{ refundAmount: number, fullRefund: boolean, usage: number, periodShare: number, kept: number }}
 */
function refundAmountFor({ invoiceAmount, articleShare = 0, creditShare = 0, trackerShare = 0, periodMonths = 1, monthlyListPrice = 0 }) {
  const usage = Math.max(0, Math.min(1, Math.max(articleShare, creditShare, trackerShare)));
  const months = Math.max(1, Math.floor(Number(periodMonths) || 1));
  const amount = Math.max(0, Number(invoiceAmount) || 0);
  if (usage < REFUND_FULL_BELOW) {
    return { refundAmount: round2(amount), fullRefund: true, usage, periodShare: usage / months, kept: 0 };
  }
  const monthValue = months > 1
    ? Math.max(amount / months, Math.max(0, Number(monthlyListPrice) || 0))
    : amount;
  const kept = Math.min(amount, monthValue * usage);
  const periodShare = amount > 0 ? kept / amount : 0;
  return { refundAmount: round2(Math.max(0, amount - kept)), fullRefund: false, usage, periodShare, kept: round2(kept) };
}

/**
 * Scheduled AI Tracker prompt scans delivered since `since` for the org's
 * monitors: one per prompt per scheduled scan with at least one fresh answer
 * (carried-forward and failed engine answers do not count). Manual refreshes
 * are paid in credits and counted by the credit share.
 */
async function trackerScansSince(wsIds, since) {
  if (!wsIds.length) return 0;
  const AiTracker = require('../../models/AiTracker');
  const AiTrackerScan = require('../../models/AiTrackerScan');
  const trackerIds = (await AiTracker.find({ workspaceId: { $in: wsIds } }).select('_id').lean()).map((t) => t._id);
  if (!trackerIds.length) return 0;
  const rows = await AiTrackerScan.aggregate([
    { $match: { trackerId: { $in: trackerIds }, status: 'ready', trigger: 'cron', completedAt: { $gte: since } } },
    {
      $project: {
        n: {
          $size: {
            $filter: {
              input: { $ifNull: ['$results', []] },
              as: 'r',
              cond: {
                $gt: [{
                  $size: {
                    $filter: {
                      input: { $ifNull: ['$$r.platforms', []] },
                      as: 'p',
                      cond: { $and: [{ $ne: ['$$p.carried', true] }, { $ne: ['$$p.error', true] }] },
                    },
                  },
                }, 0],
              },
            },
          },
        },
      },
    },
    { $group: { _id: null, n: { $sum: '$n' } } },
  ]);
  return rows[0]?.n || 0;
}

// Days in the month the tracker allowance is measured over.
const TRACKER_MONTH_DAYS = 30;

/**
 * Pure: split a refund over the period's invoices in proportion to what each
 * paid (a full refund gives each invoice back in full). The cents add up.
 */
function allocateRefund(invoices, refundAmount) {
  const total = invoices.reduce((s, i) => s + (Number(i.amount) || 0), 0);
  const out = invoices.map((i) => ({
    ...i,
    refundAmount: total > 0 ? round2((Number(i.amount) || 0) * (refundAmount / total)) : 0,
  }));
  const drift = round2(refundAmount - out.reduce((s, i) => s + i.refundAmount, 0));
  if (drift !== 0 && out.length) {
    const biggest = out.reduce((a, b) => ((Number(b.amount) || 0) > (Number(a.amount) || 0) ? b : a));
    biggest.refundAmount = round2(Math.min(Number(biggest.amount) || 0, Math.max(0, biggest.refundAmount + drift)));
  }
  return out;
}

function paidInvoices(sub) {
  return (sub?.paymentHistory || [])
    .filter((p) => p.status === 'paid' && Number(p.amount) > 0 && p.date)
    .sort((a, b) => new Date(a.date) - new Date(b.date));
}

function invoiceView(p) {
  return {
    invoiceId: p.invoiceId,
    amount: Number(p.amount) || 0,
    currency: p.currency || 'USD',
    date: p.date,
    paymentIntentId: p.paymentIntentId || null,
    billingReason: p.billingReason || null,
  };
}

/**
 * The paid invoices of the current period (plan + prorations), oldest first.
 * Without a period start: the newest plan invoice, else the newest invoice.
 */
function currentPeriodInvoices(paid, periodStart) {
  if (periodStart && !Number.isNaN(periodStart.getTime())) {
    const from = periodStart.getTime() - PERIOD_SLACK_MS;
    const inPeriod = paid.filter((p) => new Date(p.date).getTime() >= from);
    if (inPeriod.length) return inPeriod;
  }
  const plan = paid.filter((p) => PLAN_INVOICE_REASONS.includes(p.billingReason));
  return [(plan.length ? plan : paid)[(plan.length ? plan : paid).length - 1]];
}

/**
 * Compute the refund an org could get now. Read-only.
 *
 * @returns {Promise<object>} { eligible, reason, windowEndsAt, invoice, invoices, paidThisPeriod,
 *   usage, refundAmount, fullRefund, currency, policy }
 */
async function computeRefund(orgId, { now = new Date(), sub = null } = {}) {
  const Subscription = require('../../models/Subscription');
  const subscription = sub || await Subscription.findOne({ organizationId: orgId }).lean();
  const base = {
    eligible: false,
    reason: null,
    windowEndsAt: null,
    invoice: null,
    invoices: [],
    paidThisPeriod: 0,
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

  const periodStart = subscription.currentPeriodStart ? new Date(subscription.currentPeriodStart) : null;
  const period = currentPeriodInvoices(paid, periodStart).map(invoiceView);
  const planRows = period.filter((p) => PLAN_INVOICE_REASONS.includes(p.billingReason));
  // `invoice`: the plan invoice of the period (else its biggest payment).
  const invoice = planRows.length
    ? planRows[planRows.length - 1]
    : period.reduce((a, b) => (b.amount > a.amount ? b : a));
  const paidThisPeriod = round2(period.reduce((s, p) => s + p.amount, 0));

  if (now.getTime() > windowEndsAt.getTime()) {
    return { ...base, reason: 'WINDOW_PASSED', windowEndsAt, invoice, invoices: period, paidThisPeriod };
  }
  if (already) return { ...base, reason: 'ALREADY_REFUNDED', windowEndsAt, invoice, invoices: period, paidThisPeriod };

  // Usage in the current billing period, against one month's allowance.
  const usageStart = periodStart || new Date(invoice.date);
  const tierService = require('../tierService');
  const { config } = await tierService.getOrgTierConfig(orgId);
  const articleAllowance = Number(config?.maxArticlesPerMonth) || 0;
  const creditAllowance = Number(config?.creditsPerMonth) || 0;
  const trackerAllowance = (Number(config?.maxAiTrackerDailyPrompts) || 0) * TRACKER_MONTH_DAYS;
  const periodMonths = periodMonthsOf(subscription);
  // Yearly plans keep a used month at the plan's monthly list price.
  let monthlyListPrice = 0;
  if (periodMonths > 1) {
    const rawTier = String(subscription.planId || '').split('-')[0];
    const raw = await tierService.getTierConfig(rawTier === 'pro' ? 'professional' : rawTier).catch(() => null);
    monthlyListPrice = Number(raw?.monthlyPrice) || 0;
  }

  const Workspace = require('../../models/Workspace');
  const Content = require('../../models/Content');
  const CreditTransaction = require('../../models/CreditTransaction');
  const wsIds = (await Workspace.find({ organizationId: orgId }).select('_id').lean()).map((w) => w._id);
  const articlesUsed = wsIds.length
    ? await Content.countDocuments({ workspaceId: { $in: wsIds }, articleCountedAt: { $gte: usageStart } })
    : 0;
  const rows = await CreditTransaction.aggregate([
    {
      $match: {
        organizationId: subscription.organizationId,
        pool: 'subscription',
        type: { $in: ['deduction', 'refund'] },
        createdAt: { $gte: usageStart },
      },
    },
    { $group: { _id: null, net: { $sum: '$amount' } } },
  ]);
  const creditsSpent = Math.max(0, -(rows[0]?.net || 0));

  const trackerScans = await trackerScansSince(wsIds, usageStart);

  const articleShare = share(articlesUsed, articleAllowance);
  const creditShare = share(creditsSpent, creditAllowance);
  const trackerShare = share(trackerScans, trackerAllowance);
  const { refundAmount, fullRefund, usage, periodShare } = refundAmountFor({
    invoiceAmount: paidThisPeriod, articleShare, creditShare, trackerShare, periodMonths, monthlyListPrice,
  });

  return {
    ...base,
    eligible: refundAmount > 0,
    reason: refundAmount > 0 ? null : 'FULLY_USED',
    windowEndsAt,
    invoice,
    invoices: allocateRefund(period, refundAmount),
    paidThisPeriod,
    usage: {
      share: usage,
      periodShare,
      periodMonths,
      periodStart: usageStart,
      articles: { used: articlesUsed, allowance: articleAllowance, share: articleShare },
      credits: { used: creditsSpent, allowance: creditAllowance, share: creditShare },
      tracker: { used: trackerScans, allowance: trackerAllowance, share: trackerShare },
      ...(periodMonths > 1 ? { monthlyListPrice } : {}),
    },
    refundAmount,
    fullRefund,
    currency: invoice.currency,
  };
}

module.exports = {
  computeRefund,
  refundAmountFor,
  allocateRefund,
  currentPeriodInvoices,
  periodMonthsOf,
  share,
  trackerScansSince,
  PLAN_INVOICE_REASONS,
};
