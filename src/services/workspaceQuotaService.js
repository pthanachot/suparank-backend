/**
 * Workspace-level quota resolution (Phase 17 — ships DARK behind saasMode).
 *
 * A client-billed workspace (one with an active/trialing/past_due
 * ClientSubscription to an AgencyPlan) is subject to a SECOND ceiling on top of
 * its org's wholesale tier: the per-workspace limits the agency sold to that
 * client. This resolves "for this workspace, what AgencyPlan.limits apply right
 * now" — or null when there is no client billing in play.
 *
 * GATED: returns null unless the saasMode launch flag is live. With the flag
 * dark (prod today) this ALWAYS returns null, so requireQuota's second-ceiling
 * branch never engages and the org-scoped path is byte-identical to pre-P17.
 * The presence of an active ClientSubscription is the per-workspace signal that
 * a workspace is client-billed; the flag is the global launch switch.
 */

const flagService = require('./flagService');
const ClientSubscription = require('../models/ClientSubscription');
const AgencyPlan = require('../models/AgencyPlan');
const WorkspaceUsageTracker = require('../models/WorkspaceUsageTracker');
const Workspace = require('../models/Workspace');

// A client subscription caps its workspace while it grants access — mirrors
// clientBilling.ACCESS_STATUSES (active + grace). past_due is still billing
// (Stripe mid-retry), so the plan's ceiling still applies. 'detached' rows
// (billing link ended) never cap.
const BILLED_STATUSES = ['active', 'trialing', 'past_due'];

// Workspace counter → the AgencyPlan limit that caps it.
const LIMIT_FOR_COUNTER = {
  articlesCreated: 'maxArticlesPerMonth',
  keywordSearches: 'maxKeywordLookupsPerMonth',
  auditsRun: 'maxAuditsPerMonth',
  aiTrackerPromptsCreated: 'maxAiTrackerPromptsPerMonth',
  creditsUsed: 'creditsPerMonth',
};

/**
 * Resolve the AgencyPlan limits that cap a client-billed workspace, or null.
 * @param {ObjectId|string} workspaceId
 * @param {{ organizationId?: ObjectId|string }} [opts] the workspace's
 *   CURRENT org when the caller knows it. Without it the org is read from the
 *   Workspace. Either way only that org's billing counts (WSP-5, a moved
 *   workspace is never capped by its old org's plan).
 * @returns {Promise<object|null>} the AgencyPlan.limits sub-doc, or null when
 *   the workspace isn't client-billed or saasMode is dark.
 */
async function resolveWorkspacePlanLimits(workspaceId, { organizationId } = {}) {
  if (!workspaceId) return null;
  // Launch gate — dark ⇒ no workspace ceiling anywhere.
  if (!(await flagService.isFlagLive('saasMode'))) return null;

  // "One active sub per workspace" is an app invariant, not a DB constraint —
  // defensively take the most-recent if more than one somehow exists.
  const filter = { workspaceId, status: { $in: BILLED_STATUSES } };
  if (organizationId) filter.organizationId = organizationId;
  const findSub = (f) => ClientSubscription.findOne(f)
    .sort({ currentPeriodEnd: -1, updatedAt: -1 })
    .select('agencyPlanId organizationId')
    .lean();
  let sub = await findSub(filter);
  if (!sub) return null; // genuinely not client-billed

  // WSP-5: only subs of the workspace's CURRENT org count. Callers that do not
  // pass the org (requireQuota, creditGate, creditService, the AI Tracker)
  // get it looked up here, and only once a billed sub exists, so the common
  // not-client-billed path costs no extra query.
  if (!organizationId && sub.organizationId) {
    const ws = await Workspace.findById(workspaceId).select('organizationId').lean();
    if (!ws?.organizationId) return null; // deleted (or org-less): nothing to cap
    if (String(ws.organizationId) !== String(sub.organizationId)) {
      sub = await findSub({ ...filter, organizationId: ws.organizationId });
      if (!sub) return null; // billed only by the org it moved away from
    }
  }

  // The workspace IS client-billed but the plan is unresolvable (missing
  // agencyPlanId, the AgencyPlan doc is gone, or it belongs to another org).
  // FAIL SAFE: return an empty-but-non-null limits object. Every consumer then
  // still treats the workspace as client-billed — excludes the member's
  // personal user_free credits (preDeduct B1), keeps the per-workspace counter
  // honest — just WITHOUT enforceable caps, rather than reverting to normal
  // billing and letting the client drain a team member's personal credits or
  // bypass the per-workspace usage tracking entirely.
  if (!sub.agencyPlanId) return {};

  const plan = await AgencyPlan.findById(sub.agencyPlanId).select('limits organizationId').lean();
  // ISO-4: a plan of ANOTHER org never caps this workspace.
  if (plan?.organizationId && sub.organizationId && String(plan.organizationId) !== String(sub.organizationId)) {
    return {};
  }
  return plan?.limits || {};
}

/**
 * SAAS-11: the per-workspace room for one counter, for callers that must
 * RE-CHECK the workspace cap at claim time (articleQuotaService.checkRoom,
 * aiController.checkArticleAllowance). Returns null when nothing caps it
 * (dark, not client-billed, or no limit for this counter), else
 * { limit, used, hasRoom }.
 */
async function workspaceRoom(workspaceId, counterKey, period, { organizationId } = {}) {
  const limitKey = LIMIT_FOR_COUNTER[counterKey];
  if (!limitKey || !period) return null;
  const limits = await resolveWorkspacePlanLimits(workspaceId, { organizationId });
  const limit = limits?.[limitKey];
  if (limit == null) return null;
  const used = await WorkspaceUsageTracker.getCount(workspaceId, counterKey, period);
  return { limit, used, hasRoom: used < limit };
}

/**
 * SAAS-11: reserve one workspace count ATOMICALLY, only while it is below
 * `limit` (concurrent requests at 49/50 can no longer all pass). Creates the
 * counter document when missing. Resolves true when reserved, false at the
 * limit. A null/undefined limit reserves unconditionally.
 */
async function reserveWorkspaceCount(workspaceId, counterKey, period, limit) {
  if (!workspaceId || !counterKey || !period) return true;
  if (limit == null) {
    await WorkspaceUsageTracker.increment(workspaceId, counterKey, period);
    return true;
  }
  if (!(limit > 0)) return false;
  const filter = { workspaceId, period };
  for (let attempt = 0; attempt < 5; attempt++) {
    const bumped = await WorkspaceUsageTracker.findOneAndUpdate(
      { ...filter, [counterKey]: { $lt: limit } },
      { $inc: { [counterKey]: 1 } },
      { new: true }
    ).lean();
    if (bumped) return true;
    const doc = await WorkspaceUsageTracker.findOne(filter).select(counterKey).lean();
    if (!doc) {
      try {
        await WorkspaceUsageTracker.create({ ...filter, [counterKey]: 1 });
        return true;
      } catch (err) {
        if (err?.code !== 11000) throw err;
        continue;
      }
    }
    if (doc[counterKey] == null) {
      // Document without this counter: $lt never matches a missing field.
      const set = await WorkspaceUsageTracker.findOneAndUpdate(
        { ...filter, [counterKey]: { $exists: false } },
        { $set: { [counterKey]: 1 } },
        { new: true }
      ).lean();
      if (set) return true;
      continue;
    }
    if (doc[counterKey] >= limit) return false;
  }
  return false;
}

/** Give back one reserved workspace count (never below 0). */
async function releaseWorkspaceCount(workspaceId, counterKey, period) {
  if (!workspaceId || !counterKey || !period) return;
  await WorkspaceUsageTracker.updateOne(
    { workspaceId, period, [counterKey]: { $gt: 0 } },
    { $inc: { [counterKey]: -1 } }
  );
}

module.exports = {
  resolveWorkspacePlanLimits,
  workspaceRoom,
  reserveWorkspaceCount,
  releaseWorkspaceCount,
  BILLED_STATUSES,
  LIMIT_FOR_COUNTER,
};
