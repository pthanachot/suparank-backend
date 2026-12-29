/**
 * Data deletion service (Phase 18C) — hard-delete a workspace or an entire org,
 * and the automated retention purge that erases a suspended agency's client
 * workspaces once the 90-day window (Organization.purgeAt, set by
 * lifecycleService.suspend) has elapsed.
 *
 * Three entry points:
 *   deleteWorkspaceData(workspaceId)  — erase ONE workspace (client-erasure req).
 *   deleteOrgData(orgId)              — erase an ENTIRE org (agency account close).
 *   runDuePurges(now)                 — cron: purge suspended orgs past purgeAt.
 *
 * Coverage: every collection scoped by workspaceId / workspace / trackerId /
 * sitemapId (per workspace) and by organizationId (per org). The scoping map was
 * enumerated from the models; NEW scoped models MUST be added here or erasure
 * leaves orphans. AuditLog is DELIBERATELY excluded — it is the compliance trail
 * (and TTLs out on its own); deleting it would erase the proof of deletion.
 *
 * Before deleting records the service best-effort cancels any still-live client
 * subscription on Stripe (workspace), and the shared org teardown removes custom
 * hostnames from Cloudflare (C3 removeAllForOrg), so erasing an ACTIVE tenant
 * does not strand external state. suspend() keeps the hostnames (D5: the host
 * shows a neutral page). R2-11: the retention purge (runDuePurges) keeps them
 * too, on purpose. It erases client workspace data only, the agency org stays,
 * and restore re-activates the agency's own domains and brand after a purge
 * (restoreService, D5 "Config is kept"). Only deleteOrgData (full org
 * teardown) removes the Cloudflare hostnames and Domain rows. A purged org
 * that never returns keeps its 'suspended' Domain rows and Cloudflare
 * hostnames until an admin deletes the org. Another org can still claim the
 * hostname with its own TXT proof (domainService._claimHostname).
 *
 * wl-fix (D20/D21, LIFE-4, LIFE-13, LIFE-16):
 *  - Both entry points run the shared teardown first (orgTeardown, contract
 *    C6): report links, schedules, grants, invites, client billing, custom
 *    domains, sender domain, tenant templates, brand.
 *  - Org-level sweeps by organizationId skip rows of workspaces that moved to
 *    another org (orgTeardown.orgScopedFilter).
 *  - A Stripe cancel that fails (other than "already gone") is an error: the
 *    ClientSubscription / Subscription row is KEPT as the retry handle and the
 *    erasure is not certified.
 *  - When any step failed, the parent Workspace / Organization row is kept so
 *    "Retry to complete" (and the purge retry) can still reach the leftovers.
 *  - Manual erasure (opts.deleteFiles) also removes the workspace's stored
 *    files (images/<ws>/, brand-voice/<ws>/). The retention purge does not:
 *    published articles may still hotlink those images.
 *  - GenerationSnapshot rows (no TTL) go with the workspace.
 *
 * DARK: runDuePurges self-gates on the dataErasure flag, so it is a silent no-op
 * until Phase 18C launches. The manual entry points are only reachable through the
 * requireFeature('dataErasure')-gated routes, which 404 while that flag is dark.
 */

const Organization = require('../models/Organization');
const Workspace = require('../models/Workspace');

// per-workspace scoped models
const Content = require('../models/Content');
const Plan = require('../models/Plan');
const AgentUsageLog = require('../models/AgentUsageLog');
const KeywordResearchHistory = require('../models/KeywordResearchHistory');
const AiSearchClusterRun = require('../models/AiSearchClusterRun');
const ReportShare = require('../models/ReportShare');
const ReportSnapshot = require('../models/ReportSnapshot');
const ReportDesign = require('../models/ReportDesign');
const ReportAsset = require('../models/ReportAsset');
// Dec 20: report image library folders (workspace-scoped, no organizationId).
const ReportAssetFolder = require('../models/ReportAssetFolder');
// Client Dashboard: the live pages and their client links.
const ClientDashboard = require('../models/ClientDashboard');
const DashboardShare = require('../models/DashboardShare');
const DashboardDataCache = require('../models/DashboardDataCache');
// Its regular e-mail: when and to whom (addresses), and what was sent.
const DashboardSchedule = require('../models/DashboardSchedule');
const DashboardMail = require('../models/DashboardMail');
// Report Builder v2 monthly email: schedule (holds contact emails), the
// per-month deliveries (recipient emails), and unsubscribe suppressions.
const ReportSchedule = require('../models/ReportSchedule');
const ReportDelivery = require('../models/ReportDelivery');
const ReportEmailSuppression = require('../models/ReportEmailSuppression');
const WorkspaceUsageTracker = require('../models/WorkspaceUsageTracker');
const WorkspaceMember = require('../models/WorkspaceMember');
const ClientSubscription = require('../models/ClientSubscription');
const Site = require('../models/Site');
const GscPeriodStat = require('../models/GscPeriodStat');
const Opportunity = require('../models/Opportunity');
const ContentOutcome = require('../models/ContentOutcome');
const Sitemap = require('../models/Sitemap');
const CrawlPage = require('../models/CrawlPage');
const SitemapRunSnapshot = require('../models/SitemapRunSnapshot');
const BrandVoice = require('../models/BrandVoice');
const Avatar = require('../models/Avatar');
const AiTracker = require('../models/AiTracker');
const AiTrackerScan = require('../models/AiTrackerScan');
const AiTrackerPrompt = require('../models/AiTrackerPrompt');
const AiTrackerCompetitor = require('../models/AiTrackerCompetitor');
// Action Items' done / dismissed states (UX audit H7): prompt text, brand
// names and user ids, so they go with the monitor.
const AiTrackerActionState = require('../models/AiTrackerActionState');
const AiThread = require('../models/AiThread');
const AiThreadMessage = require('../models/AiThreadMessage');
const AiCostLedger = require('../models/AiCostLedger');
const GenerationSnapshot = require('../models/GenerationSnapshot');

// org-scoped models
const AgencyPlan = require('../models/AgencyPlan');
const OrgReportTemplate = require('../models/OrgReportTemplate'); // Report Builder agency templates
const BrandConfig = require('../models/BrandConfig');
const Credit = require('../models/Credit');
const CreditTransaction = require('../models/CreditTransaction');
const Domain = require('../models/Domain');
const GscConnection = require('../models/GscConnection');
const Invite = require('../models/Invite');
const OrgMember = require('../models/OrgMember');
const Subscription = require('../models/Subscription');
const TriggerableEmailTemplate = require('../models/TriggerableEmailTemplate');
const UsageTracker = require('../models/UsageTracker');
// AI Audits (aud/SPEC.md): prospects of the agency, no workspace of their own.
const VisibilityAuditPage = require('../models/VisibilityAuditPage');
const VisibilityAudit = require('../models/VisibilityAudit');
const VisibilityAuditLead = require('../models/VisibilityAuditLead');
const VisibilityAuditDelivery = require('../models/VisibilityAuditDelivery');
const VisibilityAuditSuppression = require('../models/VisibilityAuditSuppression');

const flagService = require('./flagService');
const auditService = require('./auditService');
const stripeService = require('./stripeService');
const gscPurge = require('./gscPurge');
const integrationsPurge = require('./integrationsPurge');
// Module object (not destructured) so tests can stub keepReferencedAssets.
const reportAssetService = require('./reportAssetService');
// Module object (not destructured) so tests can stub the teardown.
const orgTeardown = require('./orgTeardown');

// Same list as clientBilling.LIVE_STATUSES: Connect 'unpaid' is its own
// status now and a Stripe sub in it still exists (BE-SAAS).
const LIVE_SUB_STATUSES = ['active', 'trialing', 'past_due', 'incomplete', 'paused', 'unpaid'];
const MAX_PURGES_PER_RUN = 25; // bound one cron pass; overdue tail defers to following nights

// ─── helpers ────────────────────────────────────────────────────────

/** deleteMany that never throws: records the count (or the error) under `label`
 *  in the shared `counts` object so one failing collection cannot abort the
 *  whole erasure — a re-run completes the rest. */
async function _del(counts, label, Model, filter) {
  try {
    const res = await Model.deleteMany(filter);
    counts[label] = (counts[label] || 0) + (res?.deletedCount || 0);
    return true;
  } catch (err) {
    console.error(`[deletion] deleteMany ${label} failed:`, err.message);
    _err(counts, label, err.message);
    return false;
  }
}

/** Record a failure. `errorCount` counts every failure, so a caller can tell
 *  whether ITS step failed even when an earlier one used the same label. */
function _err(counts, label, message) {
  counts.errors = counts.errors || {};
  counts.errors[label] = message;
  counts.errorCount = (counts.errorCount || 0) + 1;
}

const _errorMark = (counts) => counts.errorCount || 0;

/** Resolve an org's connected-account id (memoised across one call). */
async function _orgConnectAcct(orgId, cache) {
  if (!orgId) return null;
  const key = String(orgId);
  if (cache.has(key)) return cache.get(key);
  let acct = null;
  try {
    const org = await Organization.findById(orgId).select('stripeConnectAccountId').lean();
    acct = org?.stripeConnectAccountId || null;
  } catch (err) {
    console.error('[deletion] resolving org connect account failed:', err.message);
  }
  cache.set(key, acct);
  return acct;
}

/** Cancel any still-live client subscription on Stripe before its record is
 *  deleted, so erasing an active workspace/org doesn't leave a billing sub
 *  running. Resolves the connected account from the sub, falling back to the
 *  org's (mirrors lifecycleService._cancelClientSubs) so an anomalous row with no
 *  denormalised connectedAccountId is still cancelled.
 *  LIFE-13: a failed cancel (anything but "already gone") is recorded in
 *  counts.errors and its id returned, so the caller KEEPS that row (the only
 *  local handle on a sub that may still bill). A sub with no connected account
 *  cannot be cancelled by us at all: it is counted for manual handling. */
async function _cancelLiveClientSubs(filter, counts = {}) {
  let subs = [];
  try {
    subs = await ClientSubscription.find({ ...filter, status: { $in: LIVE_SUB_STATUSES } }).lean();
  } catch (err) {
    console.error('[deletion] loading live client subs failed:', err.message);
    _err(counts, 'clientSubCancel', `could not load live client subscriptions: ${err.message}`);
    return { failedIds: [], loadFailed: true };
  }
  const acctCache = new Map();
  const failedIds = [];
  for (const cs of subs) {
    if (!cs.stripeSubscriptionId) continue;
    const acct = cs.connectedAccountId || (await _orgConnectAcct(cs.organizationId, acctCache));
    if (!acct) {
      console.error(`[deletion] no connected account to cancel client sub ${cs.stripeSubscriptionId}; record deleted without Stripe cancel`);
      counts.clientSubsNeedManualCancel = (counts.clientSubsNeedManualCancel || 0) + 1;
      continue;
    }
    try {
      await stripeService.stripe.subscriptions.cancel(
        cs.stripeSubscriptionId,
        stripeService.connectedAccountOptions(acct)
      );
    } catch (err) {
      if (err?.code !== 'resource_missing' && err?.statusCode !== 404) {
        console.error(`[deletion] Stripe cancel failed for sub ${cs.stripeSubscriptionId}:`, err.message);
        _err(counts, 'clientSubCancel', `Stripe cancel failed for ${cs.stripeSubscriptionId}: ${err.message}`);
        if (cs._id) failedIds.push(cs._id);
      }
    }
  }
  return { failedIds, loadFailed: false };
}

/** ClientSubscription delete filter that keeps rows whose cancel failed. */
function _keepFailed(filter, cancel) {
  if (cancel.loadFailed) return null; // unknown state: keep everything
  return cancel.failedIds.length ? { ...filter, _id: { $nin: cancel.failedIds } } : filter;
}

/** Cancel the AGENCY's own platform subscription (on the PLATFORM account, no
 *  connected-account option) when its org is erased, so account closure stops
 *  platform billing instead of stranding a live sub with no local record.
 *  LIFE-13: a failed cancel is an error and its row is kept. */
async function _cancelPlatformSubscription(orgId, counts = {}) {
  let subs = [];
  try {
    subs = await Subscription.find({
      organizationId: orgId,
      status: { $in: ['active', 'trialing', 'past_due', 'incomplete'] },
    }).lean();
  } catch (err) {
    console.error('[deletion] loading platform subscription failed:', err.message);
    _err(counts, 'platformSubCancel', `could not load the platform subscription: ${err.message}`);
    return { failedIds: [], loadFailed: true };
  }
  const failedIds = [];
  for (const s of subs) {
    if (!s.stripeSubscriptionId) continue;
    try {
      await stripeService.stripe.subscriptions.cancel(s.stripeSubscriptionId);
    } catch (err) {
      if (err?.code !== 'resource_missing' && err?.statusCode !== 404) {
        console.error(`[deletion] platform Stripe cancel failed for ${s.stripeSubscriptionId}:`, err.message);
        _err(counts, 'platformSubCancel', `Stripe cancel failed for ${s.stripeSubscriptionId}: ${err.message}`);
        if (s._id) failedIds.push(s._id);
      }
    }
  }
  return { failedIds, loadFailed: false };
}

/**
 * Domains are removed by the shared teardown (C3 domainService.removeAllForOrg:
 * Cloudflare hostname first, then the row). A hostname it could not delete
 * stays as a 'removing' row with its cloudflareId (the only cleanup handle),
 * the daily cron retries it, and the teardown step is reported as failed.
 * This sweep deletes any other row still marked with the org and NEVER the
 * 'removing' ones (BE-DOM: the old local Cloudflare pass is gone).
 */
const DOMAIN_SWEEP_FILTER = (orgId) => ({ organizationId: orgId, status: { $ne: 'removing' } });

/** Stored files of a workspace (manual erasure only). */
async function _deleteWorkspaceFiles(workspaceId, counts) {
  const imageStorage = require('./imageStorage');
  if (!imageStorage.isEnabled()) return;
  for (const prefix of [`images/${workspaceId}/`, `brand-voice/${workspaceId}/`]) {
    try {
      const n = await imageStorage.deleteAllWithPrefix(prefix);
      counts.storedFiles = (counts.storedFiles || 0) + (n || 0);
    } catch (err) {
      console.error(`[deletion] stored files under ${prefix} not deleted:`, err.message);
      _err(counts, 'storedFiles', err.message);
    }
  }
}

// ─── workspace erasure ──────────────────────────────────────────────

/**
 * Hard-delete every record scoped to one workspace, then the workspace itself.
 * Idempotent: re-running on an already-erased workspace deletes nothing more and
 * returns zero counts. `counts` is threaded so org erasure can accumulate totals.
 */
async function deleteWorkspaceData(workspaceId, counts = {}, opts = {}) {
  const mark = _errorMark(counts);

  // D21: the shared workspace teardown (links, schedules, grants, invites,
  // client billing). Skipped when the org teardown already ran it.
  if (!opts.skipTeardown) {
    const t = await orgTeardown.teardownWorkspace(workspaceId, {
      actorId: opts.actorId || null,
      reason: opts.reason || 'workspace_erased',
    });
    if (!t.ok) _err(counts, 'teardown', `failed: ${t.steps.filter((x) => !x.ok).map((x) => x.step).join(', ')}`);
  }

  // Stop external billing before dropping the sub records.
  const cancel = await _cancelLiveClientSubs({ workspaceId }, counts);

  // AI Tracker children (scoped by trackerId) BEFORE the trackers themselves.
  const trackerIds = (await AiTracker.find({ workspaceId }).select('_id').lean()).map((t) => t._id);
  if (trackerIds.length) {
    await _del(counts, 'aiTrackerScans', AiTrackerScan, { trackerId: { $in: trackerIds } });
    await _del(counts, 'aiTrackerPrompts', AiTrackerPrompt, { trackerId: { $in: trackerIds } });
    await _del(counts, 'aiTrackerCompetitors', AiTrackerCompetitor, { trackerId: { $in: trackerIds } });
    await _del(counts, 'aiTrackerActionStates', AiTrackerActionState, { trackerId: { $in: trackerIds } });
  }
  await _del(counts, 'aiTrackers', AiTracker, { workspaceId });

  // Sitemap children (CrawlPage and the run snapshots, scoped by sitemapId)
  // BEFORE the sitemaps.
  const sitemapIds = (await Sitemap.find({ workspaceId }).select('_id').lean()).map((s) => s._id);
  if (sitemapIds.length) {
    await _del(counts, 'crawlPages', CrawlPage, { sitemapId: { $in: sitemapIds } });
    await _del(counts, 'sitemapRunSnapshots', SitemapRunSnapshot, { sitemapId: { $in: sitemapIds } });
  }
  await _del(counts, 'sitemaps', Sitemap, { workspaceId });

  // Threads P5: conversation threads (children BEFORE parents — same
  // discipline as the tracker scans above; AiThreadMessage is keyed only by
  // threadId).
  const threadIds = (await AiThread.find({ workspaceId }).select('_id').lean()).map((t) => t._id);
  if (threadIds.length) {
    await _del(counts, 'aiThreadMessages', AiThreadMessage, { threadId: { $in: threadIds } });
  }
  await _del(counts, 'aiThreads', AiThread, { workspaceId });

  // Threads P5 (drive-by, twice review-flagged): AiCostLedger rows carried
  // dangling tenant linkage after erasure. COGS rows are OUR accounting —
  // aggregate margins must survive — so SCRUB the tenant fields rather than
  // delete: the numbers stay, the erased tenant's linkage (and contentId
  // metadata) goes.
  try {
    const scrub = await AiCostLedger.updateMany(
      { workspaceId },
      // Pricing launch (T5): the run/prompt ids link to the erased tenant's scans too.
      { $set: { workspaceId: null, organizationId: null, userId: null, metadata: {} }, $unset: { runId: '', promptId: '' } },
    );
    if (scrub.modifiedCount) counts.aiCostLedgerScrubbed = (counts.aiCostLedgerScrubbed || 0) + scrub.modifiedCount;
  } catch (err) {
    console.error('[deletion] AiCostLedger scrub failed (non-fatal):', err.message);
  }

  await _del(counts, 'content', Content, { workspaceId });
  await _del(counts, 'plans', Plan, { workspaceId });
  await _del(counts, 'agentUsageLogs', AgentUsageLog, { workspaceId });
  await _del(counts, 'keywordResearch', KeywordResearchHistory, { workspaceId });
  // AI Search Clusters (kc/SPEC.md D4): the workspace's runs (topics, prompts, brand domain).
  await _del(counts, 'aiSearchClusterRuns', AiSearchClusterRun, { workspaceId });
  await _del(counts, 'reportShares', ReportShare, { workspaceId });
  await _del(counts, 'reportSnapshots', ReportSnapshot, { workspaceId });
  await _del(counts, 'reportDesigns', ReportDesign, { workspaceId });
  await _del(counts, 'dashboardShares', DashboardShare, { workspaceId });
  await _del(counts, 'dashboardSchedules', DashboardSchedule, { workspaceId });
  await _del(counts, 'dashboardMails', DashboardMail, { workspaceId });
  await _del(counts, 'clientDashboards', ClientDashboard, { workspaceId });
  await _del(counts, 'dashboardAnswers', DashboardDataCache, { workspaceId });
  // Client Reports v3 wave 3 (CR3-4 / INT-3): images that another
  // workspace's reports or an agency template still use move to the org
  // first (deleteOrgData removes them); the rest go now. When the check
  // fails nothing is deleted (other reports could lose images): the error
  // keeps the workspace row, so a retry finishes it.
  try {
    const { kept } = await reportAssetService.keepReferencedAssets(workspaceId);
    if (kept) counts.reportAssetsKept = (counts.reportAssetsKept || 0) + kept;
    await _del(counts, 'reportAssets', ReportAsset, { workspaceId });
  } catch (err) {
    console.error('[deletion] report image reference check failed:', err.message);
    _err(counts, 'reportAssets', err.message);
  }
  // Dec 20: the library's folders (images kept for the org left them above).
  await _del(counts, 'reportAssetFolders', ReportAssetFolder, { workspaceId });
  await _del(counts, 'reportSchedules', ReportSchedule, { workspaceId });
  await _del(counts, 'reportDeliveries', ReportDelivery, { workspaceId });
  await _del(counts, 'reportEmailSuppressions', ReportEmailSuppression, { workspaceId });
  await _del(counts, 'workspaceUsage', WorkspaceUsageTracker, { workspaceId });
  await _del(counts, 'workspaceMembers', WorkspaceMember, { workspaceId });
  const csFilter = _keepFailed({ workspaceId }, cancel);
  if (csFilter) await _del(counts, 'clientSubscriptions', ClientSubscription, csFilter);
  // Telemetry with no TTL (LIFE-16).
  await _del(counts, 'generationSnapshots', GenerationSnapshot, { workspaceId });
  // GA4 / Bing links and IndexNow rows of the workspace's sites, before the
  // sites go (ints SPEC decision 12), and the workspace's Publish jobs,
  // records and connections (pub/SPEC.md). Never throws.
  await integrationsPurge.deleteWorkspaceIntegrations(workspaceId, counts);
  await _del(counts, 'sites', Site, { workspaceId });
  await _del(counts, 'gscPeriodStats', GscPeriodStat, { workspaceId });
  // GSC-derived rows (queries, positions, clicks) keyed by workspace.
  await _del(counts, 'opportunities', Opportunity, { workspaceId });
  await _del(counts, 'contentOutcomes', ContentOutcome, { workspaceId });
  // BrandVoice & Avatar are scoped by `workspace`, NOT `workspaceId`.
  await _del(counts, 'brandVoices', BrandVoice, { workspace: workspaceId });
  await _del(counts, 'avatars', Avatar, { workspace: workspaceId });
  // Pending invites reference workspaces via the `workspaceIds` array (holds the
  // invitee email — personal data). Delete any invite that targets this workspace
  // so a per-workspace erasure leaves none orphaned. (A rare multi-workspace
  // assigned invite is removed wholesale; the invitee is simply re-invitable.)
  await _del(counts, 'invites', Invite, { workspaceIds: workspaceId });

  if (opts.deleteFiles) await _deleteWorkspaceFiles(workspaceId, counts);

  // LIFE-13: keep the workspace row while anything failed, so a retry (the
  // erase route, or the next purge run) can still reach what is left.
  if (_errorMark(counts) > mark) {
    counts.workspacesKept = (counts.workspacesKept || 0) + 1;
    return counts;
  }
  await _del(counts, 'workspace', Workspace, { _id: workspaceId });
  return counts;
}

// ─── org erasure ────────────────────────────────────────────────────

/**
 * Hard-delete an entire org: every workspace's data, all org-scoped records, and
 * the Organization document. Does NOT delete the owner's User account (they may
 * own other orgs). Idempotent.
 */
async function deleteOrgData(orgId, counts = {}, opts = {}) {
  // D20: the shared org teardown (C3 domains, C4 sender domain, C5 client
  // billing, templates, invites, brand, every workspace's teardown).
  const t = await orgTeardown.teardownOrganization(orgId, {
    actorId: opts.actorId || null,
    reason: opts.reason || 'org_erased',
  });
  if (!t.ok) _err(counts, 'teardown', `failed: ${t.steps.filter((x) => !x.ok).map((x) => x.step).join(', ')}`);

  // Stop the agency's own platform billing before its records are gone.
  const platformCancel = await _cancelPlatformSubscription(orgId, counts);

  const workspaces = await Workspace.find({ organizationId: orgId }).select('_id').lean();
  for (const ws of workspaces) {
    await deleteWorkspaceData(ws._id, counts, { ...opts, skipTeardown: true });
  }

  // LIFE-4: org-level sweeps never touch rows of a workspace that moved to
  // another org (they still carry this organizationId).
  const scoped = async (Model, field) => {
    try {
      return await orgTeardown.orgScopedFilter(orgId, Model, field);
    } catch (err) {
      _err(counts, 'movedWorkspaceCheck', err.message);
      return null; // unknown: skip this sweep rather than risk another org's rows
    }
  };

  // Cancel any client sub that survived the per-workspace sweep (e.g. an orphaned
  // row whose workspaceId no longer maps to one of this org's workspaces) before
  // the org-level ClientSubscription delete below drops it uncancelled.
  const csOrgFilter = await scoped(ClientSubscription);
  const orgCancel = csOrgFilter ? await _cancelLiveClientSubs(csOrgFilter, counts) : null;

  await _del(counts, 'agencyPlans', AgencyPlan, { organizationId: orgId });
  await _del(counts, 'brandConfigs', BrandConfig, { organizationId: orgId });
  await _del(counts, 'reportTemplates', OrgReportTemplate, { organizationId: orgId });
  await _del(counts, 'credits', Credit, { organizationId: orgId });
  await _del(counts, 'creditTransactions', CreditTransaction, { organizationId: orgId });
  await _del(counts, 'domains', Domain, DOMAIN_SWEEP_FILTER(orgId));
  // Revoke the Google grant before the token row goes (decision 19; skipped at
  // Google when another org's connection shares the account). Never throws.
  counts.gscGrantRevoked = await gscPurge.revokeOrgGrant(orgId);
  await _del(counts, 'gscConnections', GscConnection, { organizationId: orgId });
  // GA4 (Google grant revoked first) and Bing connections, plus any link,
  // IndexNow or Publish row still marked with the org (ints SPEC decision 12,
  // pub/SPEC.md). Never throws.
  await integrationsPurge.deleteOrgIntegrations(orgId, counts);
  await _del(counts, 'invites', Invite, { organizationId: orgId });
  await _del(counts, 'orgMembers', OrgMember, { organizationId: orgId });
  {
    const subFilter = _keepFailed({ organizationId: orgId }, platformCancel);
    if (subFilter) await _del(counts, 'subscriptions', Subscription, subFilter);
  }
  await _del(counts, 'emailTemplates', TriggerableEmailTemplate, { organizationId: orgId });
  await _del(counts, 'usageTrackers', UsageTracker, { organizationId: orgId });
  // AI Audits: the teardown above already removed them. Repeated here so an
  // erasure is never certified on a teardown step that failed.
  await _del(counts, 'visibilityAuditPages', VisibilityAuditPage, { organizationId: orgId });
  await _del(counts, 'visibilityAudits', VisibilityAudit, { organizationId: orgId });
  await _del(counts, 'visibilityAuditLeads', VisibilityAuditLead, { organizationId: orgId });
  await _del(counts, 'visibilityAuditDeliveries', VisibilityAuditDelivery, { organizationId: orgId });
  await _del(counts, 'visibilityAuditSuppressions', VisibilityAuditSuppression, { organizationId: orgId });
  // Org-level remnants of models that ALSO carry organizationId (belt-and-suspenders
  // in case a record's workspaceId was ever unset).
  if (csOrgFilter && orgCancel) {
    const f = _keepFailed(csOrgFilter, orgCancel);
    if (f) await _del(counts, 'clientSubscriptions', ClientSubscription, f);
  }
  for (const [label, Model] of [
    ['reportSnapshots', ReportSnapshot],
    ['reportShares', ReportShare],
    ['reportDesigns', ReportDesign],
    ['dashboardShares', DashboardShare],
    ['dashboardSchedules', DashboardSchedule],
    ['dashboardMails', DashboardMail],
    ['clientDashboards', ClientDashboard],
    ['dashboardAnswers', DashboardDataCache],
    ['reportAssets', ReportAsset],
    ['reportSchedules', ReportSchedule],
    ['reportDeliveries', ReportDelivery],
    ['reportEmailSuppressions', ReportEmailSuppression],
    ['aiSearchClusterRuns', AiSearchClusterRun],
  ]) {
    const f = await scoped(Model);
    if (f) await _del(counts, label, Model, f);
  }
  // Sites and period rows still marked with this org: a workspace moved to
  // another org before the N2 fix keeps its rows (re-homed to that org).
  await gscPurge.deleteOrgSites(orgId, counts);
  // CrawlPage is scoped by sitemapId, so collect ids BEFORE the org-level Sitemap
  // sweep — any sitemap reached here (rather than by the per-workspace pass, e.g.
  // one whose workspaceId no longer maps to a live workspace) would otherwise
  // leave its crawl pages orphaned.
  const smFilter = await scoped(Sitemap);
  if (smFilter) {
    const orgSitemapIds = (await Sitemap.find(smFilter).select('_id').lean()).map((s) => s._id);
    if (orgSitemapIds.length) {
      await _del(counts, 'crawlPages', CrawlPage, { sitemapId: { $in: orgSitemapIds } });
      await _del(counts, 'sitemapRunSnapshots', SitemapRunSnapshot, { sitemapId: { $in: orgSitemapIds } });
    }
    await _del(counts, 'sitemaps', Sitemap, smFilter);
  }
  const wmFilter = await scoped(WorkspaceMember);
  if (wmFilter) await _del(counts, 'workspaceMembers', WorkspaceMember, wmFilter);
  const gsFilter = await scoped(GenerationSnapshot);
  if (gsFilter) await _del(counts, 'generationSnapshots', GenerationSnapshot, gsFilter);
  // Threads P5 review (BUG-1): the per-workspace ledger scrub misses rows
  // whose workspace was deleted via the NON-erasure paths (workspace/admin
  // cascade deletes never scrub) and org-only rows (schema allows null
  // workspaceId). An org erasure must not certify with live org linkage.
  try {
    const ledgerFilter = (await scoped(AiCostLedger)) || { organizationId: orgId, workspaceId: null };
    const scrub = await AiCostLedger.updateMany(
      ledgerFilter,
      // Pricing launch (T5): the run/prompt ids link to the erased tenant's scans too.
      { $set: { workspaceId: null, organizationId: null, userId: null, metadata: {} }, $unset: { runId: '', promptId: '' } },
    );
    if (scrub.modifiedCount) counts.aiCostLedgerScrubbed = (counts.aiCostLedgerScrubbed || 0) + scrub.modifiedCount;
  } catch (err) {
    console.error('[deletion] org-level AiCostLedger scrub failed (non-fatal):', err.message);
  }

  // LIFE-13: keep the Organization row while anything failed, so the owner's
  // "Retry to complete" can still resolve the org and finish the job.
  if (counts.errorCount) {
    counts.organizationKept = true;
    return counts;
  }
  await _del(counts, 'organization', Organization, { _id: orgId });
  return counts;
}

// ─── retention purge (cron) ─────────────────────────────────────────

/**
 * Purge the client-provisioned workspaces of every suspended org whose retention
 * window has elapsed. The AGENCY org itself is NOT deleted here — only its client
 * data — because the agency may still use SupaRank on a downgraded plan. After
 * purging, purgeAt is cleared and purgedAt stamped so the org is not re-picked.
 * Self-gates on the dataErasure flag (deletion is controlled separately from the
 * lifecycle state machine, so you can launch suspend without enabling purge); a
 * silent no-op while that flag is dark. Orgs only ever reach 'suspended' under
 * saasMode, so the due-set is empty anyway until the lifecycle is also live.
 */
async function runDuePurges(now = new Date()) {
  // Gate on BOTH flags: dataErasure (deletion switch) AND saasMode (the purge is
  // the destructive tail of the saas lifecycle — if ops darked saasMode in an
  // emergency, restores are the priority and destruction must pause with them;
  // retention is a minimum, not a deadline).
  const live = (await flagService.isFlagLive('dataErasure')) && (await flagService.isFlagLive('saasMode'));
  if (!live) {
    // Roll back any org stranded mid-purge back to the SAFE 'suspended' state so
    // it isn't frozen in 'purging' (invisible to restore) while the flags are
    // dark. purgeAt stays set, so the purge resumes when the flags return; being
    // 'suspended' makes restore possible meanwhile. No-op when dark-from-birth.
    try {
      await Organization.updateMany(
        { lifecycleStatus: 'purging' },
        { $set: { lifecycleStatus: 'suspended' } }
      );
    } catch (err) {
      console.error('[deletion] purging-rollback sweep failed:', err.message);
    }
    return { purged: 0, skipped: 'dark' };
  }

  const dueAll = await Organization.find({
    // 'purging' too: re-drive an org whose purge was interrupted by a crash.
    lifecycleStatus: { $in: ['suspended', 'purging'] },
    purgeAt: { $ne: null, $lte: now },
  }).select('_id').lean();

  // Cap each run: if dataErasure launches after months of saasMode, every
  // overdue org would otherwise purge in one thundering pass. Retention is a
  // minimum — deferring the tail to following nights is always safe.
  const due = dueAll.slice(0, MAX_PURGES_PER_RUN);
  if (dueAll.length > due.length) {
    console.log(`[deletion] purge run capped at ${MAX_PURGES_PER_RUN}; ${dueAll.length - due.length} overdue org(s) deferred to the next run`);
  }

  let purged = 0;
  for (const o of due) {
    try {
      // Atomically claim suspended→'purging' BEFORE deleting anything. This
      // serialises against restore: restore claims {suspended,restoring} and we
      // claim {suspended,purging}, so only one can win the 'suspended' transition.
      // If restore already flipped the org to 'restoring'/'active', this claim
      // finds no match and we skip WITHOUT deleting a live org's data. Re-claims a
      // crashed 'purging'.
      const claimed = await Organization.findOneAndUpdate(
        { _id: o._id, lifecycleStatus: { $in: ['suspended', 'purging'] }, purgeAt: { $ne: null, $lte: now } },
        { $set: { lifecycleStatus: 'purging' } },
        { new: true }
      );
      if (!claimed) continue; // restored / already purged / not due → skip

      const clientWorkspaces = await Workspace.find({
        organizationId: o._id,
        clientProvisionedSubId: { $type: 'string' },
      }).select('_id').lean();

      const counts = {};
      for (const ws of clientWorkspaces) {
        await deleteWorkspaceData(ws._id, counts, { reason: 'retention_purge' });
      }

      // LIFE-13: a partial purge is not a purge. Go back to 'suspended' with
      // purgeAt still set, so the next run retries the leftovers.
      if (counts.errorCount) {
        await Organization.findOneAndUpdate(
          { _id: o._id, lifecycleStatus: 'purging' },
          { $set: { lifecycleStatus: 'suspended' } },
          { new: true }
        );
        auditService.record({
          organizationId: o._id,
          action: 'lifecycle.purge_incomplete',
          resourceId: o._id,
          meta: { workspaces: clientWorkspaces.length, counts },
        });
        continue;
      }

      // Finalize purging→suspended: data gone, keep the org suspended, mark purged
      // (clear purgeAt) so it is not re-picked.
      const done = await Organization.findOneAndUpdate(
        { _id: o._id, lifecycleStatus: 'purging' },
        { $set: { lifecycleStatus: 'suspended', purgeAt: null, purgedAt: now } },
        { new: true }
      );
      if (!done) continue; // another worker finalized it → don't double-audit

      purged++;
      auditService.record({
        organizationId: o._id,
        action: 'lifecycle.purged',
        resourceId: o._id,
        meta: { workspacesPurged: clientWorkspaces.length, counts },
      });
    } catch (err) {
      console.error(`[deletion] purge failed for org ${o._id}:`, err.message);
    }
  }
  return { purged, due: due.length };
}

module.exports = {
  deleteWorkspaceData,
  _cancelLiveClientSubs,
  deleteOrgData,
  runDuePurges,
  LIVE_SUB_STATUSES,
};
