/**
 * Lets a request through only when the workspace's organization has a paid
 * plan. Paid = the effective tier is not 'free' (tierService: a trial and the
 * grace days of a late payment count as paid). No organization counts as Free.
 *
 * Use it on the routes that create, change or read live data. Never on
 * "list", "delete" or "turn a link off": those must keep working after a
 * downgrade. That is also why the feature flag has no minimumPlan (it would
 * close every route of the feature).
 *
 * Must run after resolveWorkspaceWithRole (needs req.workspace).
 */
// Called through the module object so tests can stub it.
const tierService = require('../services/tierService');

const UPGRADE_BODY = Object.freeze({
  error: 'This comes with every paid plan.',
  code: 'UPGRADE_REQUIRED',
});

/** Rejects when the plan cannot be read. */
async function isPaidOrg(organizationId) {
  if (!organizationId) return false;
  const { tier } = (await tierService.getOrgTierConfig(organizationId)) || {};
  return Boolean(tier) && tier !== 'free';
}

async function requirePaidPlan(req, res, next) {
  try {
    if (await isPaidOrg(req.workspace && req.workspace.organizationId)) return next();
    return res.status(403).json({ ...UPGRADE_BODY });
  } catch (err) {
    // Not "upgrade": a paying customer must never read that because of a hiccup.
    console.error('[requirePaidPlan]', err.message);
    res.set('Retry-After', '10');
    return res.status(503).json({ error: 'We could not check your plan. Try again in a moment.', code: 'TRY_AGAIN' });
  }
}

module.exports = requirePaidPlan;
module.exports.isPaidOrg = isPaidOrg;
module.exports.UPGRADE_BODY = UPGRADE_BODY;
