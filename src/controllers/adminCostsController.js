/**
 * adminCostsController: the platform admin's cost views (pricing launch, SPEC T5).
 *
 *   GET /api/admin/costs/tracker?days=7&orgId=&trackerId=&trigger=all|scheduled|manual
 *       Cost per AI Tracker refresh from the ledger: p50/p90 per full refresh
 *       and per engine, scheduled vs manual, the launch gate verdict
 *       (PASS / FAIL / INSUFFICIENT vs $0.035) and the cost guard state.
 *   GET /api/admin/costs/summary?days=30&groupBy=action|provider|model|tier
 *       COGS by one field with the token / fee split and the estimated share.
 *   GET /api/admin/costs/guard
 *   PUT /api/admin/costs/guard { override: 'auto' | 'force_slow' | 'force_normal' }
 *       The guard's settings, last evaluation and live policy; the override is
 *       audit-logged (admin.tracker_cost_guard.override). Overrides act in
 *       enforce mode only; force_slow outside enforce is a 400.
 *
 * Behind the existing platform-admin gate (adminRoutes adminMiddleware). Reads
 * are not audit-logged (reading a cost total changes nothing), like
 * getImageSpend.
 */

const mongoose = require('mongoose');
const trackerCostReport = require('../services/trackerCostReport');
const trackerCostGuard = require('../services/trackerCostGuard');

const TRIGGERS = ['all', 'scheduled', 'manual', 'cron', 'single', 'refresh_all'];
const GROUP_BY = ['action', 'provider', 'model', 'tier'];

function clampDays(raw, def, max = 90) {
  return Math.max(1, Math.min(max, parseInt(raw, 10) || def));
}

/** '' → null; a valid ObjectId string → it; anything else → false (bad input). */
function optionalId(raw) {
  if (raw == null || raw === '') return null;
  const s = String(raw).trim();
  return mongoose.Types.ObjectId.isValid(s) && /^[a-f0-9]{24}$/i.test(s) ? s : false;
}

const getTrackerCosts = async (req, res) => {
  try {
    const days = clampDays(req.query.days, 7);
    const orgId = optionalId(req.query.orgId);
    const trackerId = optionalId(req.query.trackerId);
    if (orgId === false) return res.status(400).json({ error: 'orgId is not a valid id' });
    if (trackerId === false) return res.status(400).json({ error: 'trackerId is not a valid id' });
    const trigger = TRIGGERS.includes(req.query.trigger) ? req.query.trigger : 'all';
    const threshold = Number(req.query.threshold);
    const gate = Number.isFinite(threshold) && threshold > 0 && threshold < 10 ? { thresholdUsd: threshold } : null;
    const summary = await trackerCostReport.buildReport({ days, orgId, trackerId, trigger, gate });
    const guard = await trackerCostGuard.status();
    res.json({ days, filters: { orgId, trackerId, trigger }, ...summary, guard });
  } catch (err) {
    console.error('[admin] tracker costs query failed:', err.message);
    res.status(500).json({ error: 'Failed to load tracker costs' });
  }
};

const getCostSummary = async (req, res) => {
  try {
    const days = clampDays(req.query.days, 30);
    const groupBy = GROUP_BY.includes(req.query.groupBy) ? req.query.groupBy : 'action';
    const AiCostLedger = require('../models/AiCostLedger');
    const rows = await AiCostLedger.cogsBy(groupBy, { sinceMs: days * 24 * 60 * 60 * 1000 });
    const totals = rows.reduce((t, r) => ({
      costUsd: t.costUsd + (r.costUsd || 0),
      feeUsd: t.feeUsd + (r.feeUsd || 0),
      tokenCostUsd: t.tokenCostUsd + (r.tokenCostUsd || 0),
      estimatedUsd: t.estimatedUsd + (r.estimatedUsd || 0),
      calls: t.calls + (r.calls || 0),
    }), { costUsd: 0, feeUsd: 0, tokenCostUsd: 0, estimatedUsd: 0, calls: 0 });
    res.json({
      days,
      groupBy,
      rows: rows.map((r) => ({ key: r._id == null ? '' : String(r._id), ...r, _id: undefined })),
      totals,
      note: 'Fees are recorded since the pricing launch deploy. Older rows count tokens only, so a window that spans it under-states fees.',
    });
  } catch (err) {
    console.error('[admin] cost summary query failed:', err.message);
    res.status(500).json({ error: 'Failed to load the cost summary' });
  }
};

const getCostGuard = async (req, res) => {
  try {
    res.json(await trackerCostGuard.status());
  } catch (err) {
    console.error('[admin] cost guard read failed:', err.message);
    res.status(500).json({ error: 'Failed to load the cost guard' });
  }
};

const updateCostGuard = async (req, res) => {
  const override = req.body && req.body.override;
  if (!trackerCostGuard.OVERRIDES.includes(override)) {
    return res.status(400).json({ error: `override must be one of: ${trackerCostGuard.OVERRIDES.join(', ')}` });
  }
  try {
    const { before, after } = await trackerCostGuard.setOverride(override, { actorEmail: req.user?.email || '' });
    const adminAudit = require('../services/adminAuditService');
    adminAudit.fromReq(req, {
      action: adminAudit.ACTIONS.TRACKER_COST_GUARD_OVERRIDE,
      targetType: 'system',
      targetId: trackerCostGuard.KEY,
      ...adminAudit.withDiff({ override: before }, { override: after }),
    });
    res.json(await trackerCostGuard.status());
  } catch (err) {
    console.error('[admin] cost guard update failed:', err.message);
    res.status(err.status || 500).json({ error: err.status === 400 ? err.message : 'Failed to update the cost guard' });
  }
};

module.exports = { getTrackerCosts, getCostSummary, getCostGuard, updateCostGuard };
