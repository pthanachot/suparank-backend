/**
 * One teardown routine for workspaces and organizations (wl-fix SPEC D20, D21).
 *
 * CONTRACT C6:
 *   teardownWorkspace(workspaceId, { actorId, reason })
 *   teardownOrganization(orgId, { actorId, reason })
 *
 * Teardown stops everything that keeps working for outsiders after a
 * workspace or org is gone: public report links, scheduled report emails,
 * access grants, pending invites, client billing, custom domains, the sender
 * domain, tenant templates and the brand, and the agency's AI Audits (public
 * page, report links, leads). It does NOT erase content: callers
 * (deleteWorkspace, deleteOrganization, account deletion, admin delete,
 * erasure) delete their own data after calling it.
 *
 * Callers run it BEFORE they delete the Workspace / Organization rows, because
 * it finds the org's workspaces through Workspace.organizationId.
 *
 * Moved workspaces (LIFE-4): rows that carry a stale organizationId but belong
 * to a workspace that now lives in another org are never touched by the
 * org-level sweeps (see movedAwayWorkspaceIds).
 *
 * Never throws. Every step is isolated and reported:
 *   { ok: boolean, steps: [{ step, ok, count?, error? }] }
 * ok is false when any step failed, so callers can refuse to certify.
 */

const Workspace = require('../models/Workspace');
const WorkspaceMember = require('../models/WorkspaceMember');
const ReportShare = require('../models/ReportShare');
const DashboardShare = require('../models/DashboardShare');
const DashboardSchedule = require('../models/DashboardSchedule');
const DashboardMail = require('../models/DashboardMail');
const ReportSchedule = require('../models/ReportSchedule');
const ReportDelivery = require('../models/ReportDelivery');
const Invite = require('../models/Invite');
const BrandConfig = require('../models/BrandConfig');
const TriggerableEmailTemplate = require('../models/TriggerableEmailTemplate');
const ClientSubscription = require('../models/ClientSubscription');
// AI Audits (aud/SPEC.md): org-scoped, no workspace. Prospects' personal data.
const VisibilityAuditPage = require('../models/VisibilityAuditPage');
const VisibilityAudit = require('../models/VisibilityAudit');
const VisibilityAuditLead = require('../models/VisibilityAuditLead');
const VisibilityAuditDelivery = require('../models/VisibilityAuditDelivery');
const VisibilityAuditSuppression = require('../models/VisibilityAuditSuppression');
const auditService = require('./auditService');

// Lazy requires so tests can stub the module objects and to avoid load cycles
// (domainService and brandService pull in tier and flag services).
const clientBilling = () => require('./clientBilling');
const domainService = () => require('./domainService');
const emailIdentityService = () => require('./emailIdentityService');
const brandService = () => require('./brandService');

// Delivery states that are finished history. Everything else could still send.
const FINISHED_DELIVERY = ['sent', 'skipped', 'expired'];

async function _run(steps, step, fn) {
  try {
    const out = await fn();
    const entry = { step, ok: true };
    if (typeof out === 'number') entry.count = out;
    else if (out && typeof out === 'object' && out.ok === false) {
      entry.ok = false;
      if (out.error) entry.error = out.error;
    } else if (out && typeof out === 'object' && typeof out.count === 'number') entry.count = out.count;
    steps.push(entry);
  } catch (err) {
    console.error(`[teardown] ${step} failed:`, err.message);
    steps.push({ step, ok: false, error: err.message });
  }
}

const _deleted = (res) => (res && typeof res.deletedCount === 'number' ? res.deletedCount : 0);

/**
 * Ids of workspaces referenced by rows of `Model` that still carry
 * organizationId = orgId but whose workspace now belongs to ANOTHER org.
 * Org-level sweeps must exclude them (a moved workspace keeps its data).
 */
async function movedAwayWorkspaceIds(orgId, Model, field = 'workspaceId') {
  const ids = await Model.distinct(field, { organizationId: orgId });
  const present = ids.filter(Boolean);
  if (!present.length) return [];
  const moved = await Workspace.find({ _id: { $in: present }, organizationId: { $ne: orgId } }).select('_id').lean();
  return moved.map((w) => w._id);
}

/** An org-level filter that skips moved-away workspaces of this Model. */
async function orgScopedFilter(orgId, Model, field = 'workspaceId') {
  const moved = await movedAwayWorkspaceIds(orgId, Model, field);
  return moved.length ? { organizationId: orgId, [field]: { $nin: moved } } : { organizationId: orgId };
}

/**
 * D21: everything that must stop when a workspace is deleted. Data (content,
 * trackers, sites) is the caller's to delete.
 */
async function teardownWorkspace(workspaceId, { actorId = null, reason = 'workspace_deleted' } = {}) {
  const steps = [];
  if (!workspaceId) return { ok: false, steps: [{ step: 'input', ok: false, error: 'no workspaceId' }] };

  let organizationId = null;
  try {
    const ws = await Workspace.findById(workspaceId).select('organizationId').lean();
    organizationId = ws?.organizationId || null;
  } catch (err) {
    console.error('[teardown] workspace lookup failed:', err.message);
  }

  // Money first: a live client subscription must stop billing (contract C5).
  // A Stripe failure comes back in `errors` (the sub stays live): that is a
  // failed step, so callers refuse to delete and the retry cancels it.
  await _run(steps, 'client subscription', async () => {
    const out = (await clientBilling().cancelForWorkspace(workspaceId, { reason })) || {};
    const errors = Array.isArray(out.errors) ? out.errors : [];
    if (errors.length) return { ok: false, error: `${errors.length} client subscription(s) not canceled` };
    return { count: out.canceled ? 1 : 0 };
  });
  // Public report links stop resolving at once.
  await _run(steps, 'report shares', async () => _deleted(await ReportShare.deleteMany({ workspaceId })));
  await _run(steps, 'dashboard links', async () => _deleted(await DashboardShare.deleteMany({ workspaceId })));
  // No further dashboard emails. The schedule goes first: it is what opens new ones.
  await _run(steps, 'dashboard email schedules', async () => _deleted(await DashboardSchedule.deleteMany({ workspaceId })));
  await _run(steps, 'dashboard emails', async () => _deleted(await DashboardMail.deleteMany({ workspaceId })));
  // No further monthly report emails.
  await _run(steps, 'report schedule', async () => _deleted(await ReportSchedule.deleteMany({ workspaceId })));
  await _run(steps, 'pending report deliveries', async () =>
    _deleted(await ReportDelivery.deleteMany({ workspaceId, status: { $nin: FINISHED_DELIVERY } })));
  // Access grants.
  await _run(steps, 'workspace members', async () => _deleted(await WorkspaceMember.deleteMany({ workspaceId })));
  // Pending invites: drop this workspace. An assigned invite left with no
  // workspace grants nothing, so it goes.
  await _run(steps, 'pending invites', async () => {
    const ids = (await Invite.find({ workspaceIds: workspaceId }).select('_id').lean()).map((i) => i._id);
    if (!ids.length) return 0;
    await Invite.updateMany({ _id: { $in: ids } }, { $pull: { workspaceIds: workspaceId } });
    await Invite.deleteMany({ _id: { $in: ids }, accessScope: 'assigned', workspaceIds: { $size: 0 } });
    return ids.length; // invites touched
  });

  const ok = steps.every((s) => s.ok);
  try {
    auditService.record({
      organizationId,
      userId: actorId,
      action: 'workspace.teardown',
      resourceId: workspaceId,
      meta: { reason, ok, steps },
    });
  } catch (err) {
    console.error('[teardown] audit failed:', err.message);
  }
  return { ok, steps };
}

/**
 * D20: everything that must stop when an organization is deleted. Calls the
 * C3 (domains), C4 (sender domain) and C5 (client billing) teardowns.
 */
async function teardownOrganization(orgId, { actorId = null, reason = 'org_deleted' } = {}) {
  const steps = [];
  if (!orgId) return { ok: false, steps: [{ step: 'input', ok: false, error: 'no orgId' }] };

  // Every workspace that belongs to the org NOW (moved-in ones included,
  // moved-away ones excluded: Workspace.organizationId is authoritative).
  let workspaces = [];
  try {
    workspaces = await Workspace.find({ organizationId: orgId }).select('_id').lean();
  } catch (err) {
    steps.push({ step: 'list workspaces', ok: false, error: err.message });
  }
  for (const ws of workspaces) {
    const r = await teardownWorkspace(ws._id, { actorId, reason });
    if (!r.ok) {
      const failed = r.steps.filter((s) => !s.ok).map((s) => s.step);
      steps.push({ step: `workspace ${ws._id}`, ok: false, error: `failed: ${failed.join(', ')}` });
    }
  }
  steps.push({ step: 'workspaces', ok: true, count: workspaces.length });

  // C5: cancel every remaining client subscription and archive agency plans.
  // teardownOrg never throws: a sub it could not cancel stays live on its
  // row, so the step re-reads the rows and fails while any is still live.
  await _run(steps, 'client billing', async () => {
    const cb = clientBilling();
    await cb.teardownOrg(orgId, { reason });
    const live = Array.isArray(cb.LIVE_STATUSES) ? cb.LIVE_STATUSES : [];
    if (!live.length) return 0;
    // LIFE-4: a sub of a workspace that moved to another org is not this org's.
    const f = await orgScopedFilter(orgId, ClientSubscription);
    const left = await ClientSubscription.countDocuments({ ...f, status: { $in: live } });
    if (left > 0) return { ok: false, error: `${left} client subscription(s) still live` };
    return 0;
  });
  // C3: Cloudflare hostnames + Domain rows. Errors mean a hostname is still
  // live somewhere, so the step is reported as failed.
  await _run(steps, 'custom domains', async () => {
    const out = (await domainService().removeAllForOrg(orgId)) || {};
    const errors = Array.isArray(out.errors) ? out.errors : [];
    if (errors.length) return { ok: false, error: `${errors.length} domain(s) not removed` };
    return { count: out.removed || 0 };
  });
  // C4: the sender domain, BEFORE the BrandConfig row that records it goes.
  await _run(steps, 'sender domain', async () => {
    await emailIdentityService().removeEmailDomainForOrg(orgId);
  });
  await _run(steps, 'tenant email templates', async () =>
    _deleted(await TriggerableEmailTemplate.deleteMany({ organizationId: orgId })));
  // AI Audits. The public page first, so no visitor can add a row behind the
  // sweep; a running audit loses its fence with its row and stops by itself.
  await _run(steps, 'ai audit page', async () =>
    _deleted(await VisibilityAuditPage.deleteMany({ organizationId: orgId })));
  await _run(steps, 'ai audits', async () =>
    _deleted(await VisibilityAudit.deleteMany({ organizationId: orgId })));
  await _run(steps, 'ai audit leads', async () =>
    _deleted(await VisibilityAuditLead.deleteMany({ organizationId: orgId })));
  await _run(steps, 'ai audit webhook deliveries', async () =>
    _deleted(await VisibilityAuditDelivery.deleteMany({ organizationId: orgId })));
  await _run(steps, 'ai audit email stops', async () =>
    _deleted(await VisibilityAuditSuppression.deleteMany({ organizationId: orgId })));
  await _run(steps, 'invites', async () => _deleted(await Invite.deleteMany({ organizationId: orgId })));
  // Stragglers still marked with the org (a workspace deleted earlier without
  // a teardown), never those of a workspace that moved to another org.
  await _run(steps, 'org report shares', async () =>
    _deleted(await ReportShare.deleteMany(await orgScopedFilter(orgId, ReportShare))));
  await _run(steps, 'org dashboard links', async () =>
    _deleted(await DashboardShare.deleteMany(await orgScopedFilter(orgId, DashboardShare))));
  await _run(steps, 'org dashboard email schedules', async () =>
    _deleted(await DashboardSchedule.deleteMany(await orgScopedFilter(orgId, DashboardSchedule))));
  await _run(steps, 'org dashboard emails', async () =>
    _deleted(await DashboardMail.deleteMany(await orgScopedFilter(orgId, DashboardMail))));
  await _run(steps, 'org report schedules', async () =>
    _deleted(await ReportSchedule.deleteMany(await orgScopedFilter(orgId, ReportSchedule))));
  await _run(steps, 'org pending report deliveries', async () => {
    const f = await orgScopedFilter(orgId, ReportDelivery);
    return _deleted(await ReportDelivery.deleteMany({ ...f, status: { $nin: FINISHED_DELIVERY } }));
  });
  await _run(steps, 'brand', async () => _deleted(await BrandConfig.deleteMany({ organizationId: orgId })));
  await _run(steps, 'caches', async () => {
    domainService().clearDomainCache();
    brandService().clearBrandCache(orgId);
  });

  const ok = steps.every((s) => s.ok);
  try {
    auditService.record({
      organizationId: orgId,
      userId: actorId,
      action: 'org.teardown',
      resourceId: orgId,
      meta: { reason, ok, steps },
    });
  } catch (err) {
    console.error('[teardown] audit failed:', err.message);
  }
  return { ok, steps };
}

module.exports = {
  teardownWorkspace,
  teardownOrganization,
  movedAwayWorkspaceIds,
  orgScopedFilter,
  FINISHED_DELIVERY,
};
