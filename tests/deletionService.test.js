/**
 * Phase 18C — data deletion service (deletionService).
 *
 * Verifies workspace + org hard-erasure coverage (every scoped collection is
 * hit, tracker/sitemap children deleted before parents), live-sub Stripe cancel
 * and domain rows left to the C3 teardown before record deletion, resilience (one failing
 * deleteMany doesn't abort the rest), and the retention purge (dark-gated,
 * client-workspace-only, marks purgedAt, idempotent).
 *
 * Models/services monkey-patched; no DB/network.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const deletion = require('../src/services/deletionService');
const flagService = require('../src/services/flagService');
const auditService = require('../src/services/auditService');
const stripeService = require('../src/services/stripeService');
const cloudflareService = require('../src/services/cloudflareService');
const gscPurge = require('../src/services/gscPurge');

const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const AiTracker = require('../src/models/AiTracker');
const Sitemap = require('../src/models/Sitemap');
const ClientSubscription = require('../src/models/ClientSubscription');
const Domain = require('../src/models/Domain');

// every collection the service issues deleteMany against
const DELETE_MODELS = {
  Content: require('../src/models/Content'),
  Plan: require('../src/models/Plan'),
  AgentUsageLog: require('../src/models/AgentUsageLog'),
  KeywordResearchHistory: require('../src/models/KeywordResearchHistory'),
  // AI Search Clusters (kc/SPEC.md D4): runs go with their workspace.
  AiSearchClusterRun: require('../src/models/AiSearchClusterRun'),
  ReportShare: require('../src/models/ReportShare'),
  ReportSnapshot: require('../src/models/ReportSnapshot'),
  ReportDesign: require('../src/models/ReportDesign'),
  // Client Dashboard: the pages and their client links
  ClientDashboard: require('../src/models/ClientDashboard'),
  DashboardShare: require('../src/models/DashboardShare'),
  DashboardSchedule: require('../src/models/DashboardSchedule'),
  DashboardMail: require('../src/models/DashboardMail'),
  DashboardDataCache: require('../src/models/DashboardDataCache'),
  // Client Reports v3: report images (uploads, Figma frames)
  ReportAsset: require('../src/models/ReportAsset'),
  // Dec 20: the report image library's folders
  ReportAssetFolder: require('../src/models/ReportAssetFolder'),
  // Report Builder v2 monthly email
  ReportSchedule: require('../src/models/ReportSchedule'),
  ReportDelivery: require('../src/models/ReportDelivery'),
  ReportEmailSuppression: require('../src/models/ReportEmailSuppression'),
  WorkspaceUsageTracker: require('../src/models/WorkspaceUsageTracker'),
  WorkspaceMember: require('../src/models/WorkspaceMember'),
  ClientSubscription,
  Site: require('../src/models/Site'),
  // Sites fix pass 2026-12-10 (decision 19): GSC-derived rows per workspace
  Opportunity: require('../src/models/Opportunity'),
  ContentOutcome: require('../src/models/ContentOutcome'),
  Sitemap,
  CrawlPage: require('../src/models/CrawlPage'),
  BrandVoice: require('../src/models/BrandVoice'),
  Avatar: require('../src/models/Avatar'),
  AiTracker,
  AiTrackerScan: require('../src/models/AiTrackerScan'),
  AiTrackerPrompt: require('../src/models/AiTrackerPrompt'),
  AiTrackerCompetitor: require('../src/models/AiTrackerCompetitor'),
  // AI Tracker UX review fix: Action Items' done / dismissed states
  AiTrackerActionState: require('../src/models/AiTrackerActionState'),
  // Threads P5
  AiThread: require('../src/models/AiThread'),
  AiThreadMessage: require('../src/models/AiThreadMessage'),
  Workspace,
  Organization,
  AgencyPlan: require('../src/models/AgencyPlan'),
  OrgReportTemplate: require('../src/models/OrgReportTemplate'), // Report Builder agency templates
  BrandConfig: require('../src/models/BrandConfig'),
  Credit: require('../src/models/Credit'),
  CreditTransaction: require('../src/models/CreditTransaction'),
  Domain,
  GscConnection: require('../src/models/GscConnection'),
  Invite: require('../src/models/Invite'),
  OrgMember: require('../src/models/OrgMember'),
  Subscription: require('../src/models/Subscription'),
  TriggerableEmailTemplate: require('../src/models/TriggerableEmailTemplate'),
  UsageTracker: require('../src/models/UsageTracker'),
  // wl-fix LIFE-16: generation telemetry (no TTL) goes with the workspace
  GenerationSnapshot: require('../src/models/GenerationSnapshot'),
  // Was unstubbed (a cast error was silently recorded); with LIFE-13 any
  // recorded error keeps the parent row, so the harness stubs it too.
  GscPeriodStat: require('../src/models/GscPeriodStat'),
  // AI Audits (aud/SPEC.md): org-scoped, no workspace.
  VisibilityAuditPage: require('../src/models/VisibilityAuditPage'),
  VisibilityAudit: require('../src/models/VisibilityAudit'),
  VisibilityAuditLead: require('../src/models/VisibilityAuditLead'),
  VisibilityAuditDelivery: require('../src/models/VisibilityAuditDelivery'),
  VisibilityAuditSuppression: require('../src/models/VisibilityAuditSuppression'),
};
// wl-fix D20/D21: erasure runs the shared teardown first (contract C6). It is
// tested in tests/orgTeardown.test.js; here it is stubbed and recorded.
const orgTeardown = require('../src/services/orgTeardown');
const reportAssetService = require('../src/services/reportAssetService');

function leanQuery(val) {
  return { select() { return this; }, sort() { return this; }, lean: async () => val };
}

let deletes;   // [{ model, filter }]
let calls;
const origs = {};

beforeEach(() => {
  deletes = [];
  calls = { stripeCancels: [], cfDeletes: [], audits: [], orgUpdates: [] };

  // patch deleteMany on every target model
  origs.deleteMany = {};
  for (const [name, Model] of Object.entries(DELETE_MODELS)) {
    origs.deleteMany[name] = Model.deleteMany;
    Model.deleteMany = async (filter) => { deletes.push({ name, filter }); return { deletedCount: 1 }; };
  }

  // finds used to enumerate children / targets — default empty
  const Subscription = DELETE_MODELS.Subscription;
  origs.finds = {
    AiTracker: AiTracker.find, Sitemap: Sitemap.find, Workspace: Workspace.find,
    Organization: Organization.find, ClientSubscription: ClientSubscription.find, Domain: Domain.find,
    Subscription: Subscription.find,
  };
  AiTracker.find = () => leanQuery([]);
  Sitemap.find = () => leanQuery([]);
  // Threads P5: thread-children enumeration + COGS scrub
  origs.aiThreadFind = DELETE_MODELS.AiThread.find;
  DELETE_MODELS.AiThread.find = () => leanQuery([]);
  const AiCostLedger = require('../src/models/AiCostLedger');
  origs.costLedgerUpdateMany = AiCostLedger.updateMany;
  AiCostLedger.updateMany = async (filter, update) => { calls.costScrubs = (calls.costScrubs || []); calls.costScrubs.push({ filter, update }); return { modifiedCount: 2 }; };
  Workspace.find = () => leanQuery([]);
  Organization.find = () => leanQuery([]);
  ClientSubscription.find = () => leanQuery([]);
  Domain.find = () => leanQuery([]);
  Subscription.find = () => leanQuery([]);

  origs.orgFindById = Organization.findById;
  Organization.findById = () => leanQuery({ stripeConnectAccountId: null });

  origs.orgUpdateMany = Organization.updateMany;
  Organization.updateMany = async (filter, update) => { calls.orgRollbacks = (calls.orgRollbacks || 0) + 1; return { modifiedCount: 0 }; };

  origs.orgFOU = Organization.findOneAndUpdate;
  Organization.findOneAndUpdate = async (filter, update) => {
    calls.orgUpdates.push({ filter, update });
    return { _id: filter._id, ...update.$set };
  };

  origs.flag = flagService.isFlagLive;
  origs.audit = auditService.record;
  origs.connOpts = stripeService.connectedAccountOptions;
  origs.stripe = stripeService.stripe;
  origs.cfConfigured = cloudflareService.isConfigured;
  origs.cfDelete = cloudflareService.deleteCustomHostname;

  flagService.isFlagLive = async () => true;
  auditService.record = (e) => { calls.audits.push(e); };
  stripeService.connectedAccountOptions = (acct) => ({ stripeAccount: acct });
  // record whether the cancel carried connected-account options (client sub) or
  // not (platform sub)
  stripeService.stripe = { subscriptions: { cancel: async (id, opts) => { calls.stripeCancels.push({ id, connected: !!opts }); } } };
  cloudflareService.isConfigured = () => true;
  cloudflareService.deleteCustomHostname = async (id) => { calls.cfDeletes.push(id); };

  // Google grant revoke (decision 19): recorded in the same order list as the deletes
  origs.revokeOrgGrant = gscPurge.revokeOrgGrant;
  gscPurge.revokeOrgGrant = async (orgId) => { deletes.push({ name: 'revokeOrgGrant', filter: orgId }); return true; };

  origs.teardownWorkspace = orgTeardown.teardownWorkspace;
  origs.teardownOrganization = orgTeardown.teardownOrganization;
  origs.orgScopedFilter = orgTeardown.orgScopedFilter;
  calls.teardowns = [];
  orgTeardown.teardownWorkspace = async (id) => { calls.teardowns.push(['workspace', id]); return { ok: true, steps: [] }; };
  orgTeardown.teardownOrganization = async (id) => { calls.teardowns.push(['org', id]); return { ok: true, steps: [] }; };
  orgTeardown.orgScopedFilter = async (orgId) => ({ organizationId: orgId });

  // Client Reports v3 wave 3: the report-image reference check (tested with a
  // real DB in reportV3Wave3.test.js); recorded here.
  origs.keepReferencedAssets = reportAssetService.keepReferencedAssets;
  calls.keepAssets = [];
  reportAssetService.keepReferencedAssets = async (id) => { calls.keepAssets.push(id); deletes.push({ name: 'keepReferencedAssets', filter: id }); return { kept: 0 }; };
});

afterEach(() => {
  for (const [name, Model] of Object.entries(DELETE_MODELS)) Model.deleteMany = origs.deleteMany[name];
  DELETE_MODELS.AiThread.find = origs.aiThreadFind;
  require('../src/models/AiCostLedger').updateMany = origs.costLedgerUpdateMany;
  AiTracker.find = origs.finds.AiTracker; Sitemap.find = origs.finds.Sitemap; Workspace.find = origs.finds.Workspace;
  Organization.find = origs.finds.Organization; ClientSubscription.find = origs.finds.ClientSubscription; Domain.find = origs.finds.Domain;
  DELETE_MODELS.Subscription.find = origs.finds.Subscription;
  Organization.findById = origs.orgFindById;
  Organization.updateMany = origs.orgUpdateMany;
  Organization.findOneAndUpdate = origs.orgFOU;
  flagService.isFlagLive = origs.flag; auditService.record = origs.audit;
  stripeService.connectedAccountOptions = origs.connOpts; stripeService.stripe = origs.stripe;
  cloudflareService.isConfigured = origs.cfConfigured; cloudflareService.deleteCustomHostname = origs.cfDelete;
  gscPurge.revokeOrgGrant = origs.revokeOrgGrant;
  orgTeardown.teardownWorkspace = origs.teardownWorkspace;
  orgTeardown.teardownOrganization = origs.teardownOrganization;
  orgTeardown.orgScopedFilter = origs.orgScopedFilter;
  reportAssetService.keepReferencedAssets = origs.keepReferencedAssets;
});

const deletedNames = () => deletes.map((d) => d.name);
const filterFor = (name) => deletes.find((d) => d.name === name)?.filter;

describe('deleteWorkspaceData', () => {
  it('deletes every workspace-scoped collection and the workspace itself', async () => {
    const counts = await deletion.deleteWorkspaceData('ws1');
    const n = deletedNames();
    for (const expected of [
      'Content', 'Plan', 'AgentUsageLog', 'KeywordResearchHistory', 'ReportShare', 'ReportSnapshot',
      'ReportDesign', // Report Builder layouts
      'WorkspaceUsageTracker', 'WorkspaceMember', 'ClientSubscription', 'Site', 'Sitemap',
      'BrandVoice', 'Avatar', 'AiTracker', 'Invite', 'Workspace',
      'AiThread', // Threads P5
      'Opportunity', 'ContentOutcome', // Sites fix 2026-12-10: GSC-derived rows
      'AiSearchClusterRun', // AI Search Clusters runs
    ]) {
      assert.ok(n.includes(expected), `expected ${expected} to be deleted`);
    }
    assert.deepEqual(filterFor('AiSearchClusterRun'), { workspaceId: 'ws1' });
    // Threads P5: the COGS ledger keeps its numbers but loses tenant linkage.
    assert.equal(calls.costScrubs?.length, 1, 'AiCostLedger scrubbed exactly once');
    assert.deepEqual(calls.costScrubs[0].update.$set, { workspaceId: null, organizationId: null, userId: null, metadata: {} });
    assert.ok(counts.aiCostLedgerScrubbed >= 1, 'scrub counted');
    assert.deepEqual(filterFor('Workspace'), { _id: 'ws1' });
    // brand assets are scoped by `workspace`, not `workspaceId`
    assert.deepEqual(filterFor('BrandVoice'), { workspace: 'ws1' });
    assert.deepEqual(filterFor('Content'), { workspaceId: 'ws1' });
    assert.deepEqual(filterFor('ReportDesign'), { workspaceId: 'ws1' });
    // Client Reports v3: the workspace's report images go too.
    assert.deepEqual(filterFor('ReportAsset'), { workspaceId: 'ws1' });
    // Wave 3 (CR3-4 / INT-3): images other reports use move to the org FIRST.
    assert.deepEqual(calls.keepAssets, ['ws1']);
    assert.ok(n.indexOf('keepReferencedAssets') < n.indexOf('ReportAsset'), 'kept before the delete');
    // Dec 20: the library's folders go with the workspace, after the images were kept.
    assert.deepEqual(filterFor('ReportAssetFolder'), { workspaceId: 'ws1' });
    assert.ok(n.indexOf('keepReferencedAssets') < n.indexOf('ReportAssetFolder'));
    // Report Builder v2 monthly email: contacts, sends and unsubscribes go too
    for (const name of ['ReportSchedule', 'ReportDelivery', 'ReportEmailSuppression']) {
      assert.deepEqual(filterFor(name), { workspaceId: 'ws1' }, `${name} erased with the workspace`);
    }
    // pending invites targeting this workspace (invitee email) are removed
    assert.deepEqual(filterFor('Invite'), { workspaceIds: 'ws1' });
    assert.equal(counts.workspace, 1);
    // agency templates belong to the org, not to one client workspace
    assert.ok(!n.includes('OrgReportTemplate'), 'a workspace erasure keeps the org templates');
  });

  it('wave 3: a failed report-image reference check deletes no image and keeps the workspace row', async () => {
    reportAssetService.keepReferencedAssets = async () => { throw new Error('db down'); };
    const counts = await deletion.deleteWorkspaceData('ws1');
    assert.ok(!deletedNames().includes('ReportAsset'), 'no image deleted');
    assert.ok(counts.errors && counts.errors.reportAssets, 'recorded as an error');
    assert.ok(!deletedNames().includes('Workspace'), 'the workspace row stays for a retry');
    assert.equal(counts.workspacesKept, 1);
  });

  it('wave 3: images moved to the org are counted', async () => {
    reportAssetService.keepReferencedAssets = async () => ({ kept: 3 });
    const counts = await deletion.deleteWorkspaceData('ws1');
    assert.equal(counts.reportAssetsKept, 3);
    assert.deepEqual(filterFor('ReportAsset'), { workspaceId: 'ws1' });
  });

  it('deletes AI-tracker children (by trackerId) BEFORE the trackers', async () => {
    AiTracker.find = () => leanQuery([{ _id: 't1' }, { _id: 't2' }]);
    await deletion.deleteWorkspaceData('ws1');
    const n = deletedNames();
    assert.ok(n.includes('AiTrackerScan') && n.includes('AiTrackerPrompt') && n.includes('AiTrackerCompetitor'));
    assert.deepEqual(filterFor('AiTrackerScan'), { trackerId: { $in: ['t1', 't2'] } });
    // ordering: scans deleted before the parent tracker
    assert.ok(n.indexOf('AiTrackerScan') < n.indexOf('AiTracker'));
    // AI Tracker UX review fix: Action Items' states (prompt text, brand
    // names, user ids) go with the monitor, before it.
    assert.deepEqual(filterFor('AiTrackerActionState'), { trackerId: { $in: ['t1', 't2'] } });
    assert.ok(n.indexOf('AiTrackerActionState') < n.indexOf('AiTracker'));
  });

  // Threads P5 review: with the default empty AiThread.find stub, the message
  // delete never fired in any test — pin the children-first order the same
  // way the tracker test below does.
  it('deletes AiThreadMessages (by threadId) BEFORE the threads', async () => {
    DELETE_MODELS.AiThread.find = () => leanQuery([{ _id: 'T1' }]);
    await deletion.deleteWorkspaceData('ws1');
    const n = deletedNames();
    assert.ok(n.includes('AiThreadMessage'), 'thread children enumerated and deleted');
    assert.deepEqual(filterFor('AiThreadMessage'), { threadId: { $in: ['T1'] } });
    assert.ok(n.indexOf('AiThreadMessage') < n.indexOf('AiThread'), 'children BEFORE parents');
  });

  it('deletes CrawlPages (by sitemapId) BEFORE the sitemaps', async () => {
    Sitemap.find = () => leanQuery([{ _id: 'sm1' }]);
    await deletion.deleteWorkspaceData('ws1');
    const n = deletedNames();
    assert.ok(n.includes('CrawlPage'));
    assert.deepEqual(filterFor('CrawlPage'), { sitemapId: { $in: ['sm1'] } });
    assert.ok(n.indexOf('CrawlPage') < n.indexOf('Sitemap'));
  });

  it('cancels a still-live client subscription on Stripe before deleting records', async () => {
    ClientSubscription.find = () => leanQuery([
      { stripeSubscriptionId: 'sub_live', connectedAccountId: 'acct_9' },
      { stripeSubscriptionId: null, connectedAccountId: 'acct_9' }, // no stripe id → skipped
    ]);
    await deletion.deleteWorkspaceData('ws1');
    assert.deepEqual(calls.stripeCancels, [{ id: 'sub_live', connected: true }]);
  });

  it('falls back to the org connected account when a live sub lacks connectedAccountId', async () => {
    ClientSubscription.find = () => leanQuery([
      { stripeSubscriptionId: 'sub_x', connectedAccountId: null, organizationId: 'org1' },
    ]);
    Organization.findById = () => leanQuery({ stripeConnectAccountId: 'acct_org' });
    await deletion.deleteWorkspaceData('ws1');
    assert.deepEqual(calls.stripeCancels, [{ id: 'sub_x', connected: true }]);
  });

  it('is resilient: one failing deleteMany does not abort the rest, and the workspace row is kept for the retry', async () => {
    DELETE_MODELS.Content.deleteMany = async () => { throw new Error('boom'); };
    const counts = await deletion.deleteWorkspaceData('ws1');
    // every other collection is still erased despite Content failing
    assert.ok(deletedNames().includes('Plan') && deletedNames().includes('Invite'));
    assert.equal(counts.errors.content, 'boom');
    // wl-fix LIFE-13 (changed on purpose): the Workspace row is KEPT while a
    // step failed, so "Retry to complete" can still resolve it.
    assert.ok(!deletedNames().includes('Workspace'));
    assert.equal(counts.workspacesKept, 1);
  });
});

describe('deleteOrgData', () => {
  it('erases each workspace then org-scoped collections and the org', async () => {
    Workspace.find = () => leanQuery([{ _id: 'ws1' }, { _id: 'ws2' }]);
    const counts = await deletion.deleteOrgData('org1');
    const n = deletedNames();
    for (const expected of [
      'AgencyPlan', 'BrandConfig', 'Credit', 'CreditTransaction', 'Domain', 'GscConnection',
      'Invite', 'OrgMember', 'Subscription', 'TriggerableEmailTemplate', 'UsageTracker', 'Organization',
    ]) {
      assert.ok(n.includes(expected), `expected ${expected} to be deleted`);
    }
    // two workspaces erased → Workspace.deleteMany called twice
    assert.equal(deletes.filter((d) => d.name === 'Workspace').length, 2);
    // Report Builder designs: per workspace, then the org-level remnant sweep
    assert.ok(deletes.some((d) => d.name === 'ReportDesign' && d.filter.organizationId === 'org1'),
      'org-level ReportDesign sweep');
    // Report Builder v2 monthly email: per workspace, then the org-level sweep
    for (const name of ['ReportSchedule', 'ReportDelivery', 'ReportEmailSuppression']) {
      assert.ok(deletes.some((d) => d.name === name && d.filter.organizationId === 'org1'), `org-level ${name} sweep`);
    }
    // Report Builder agency templates are org-scoped
    assert.deepEqual(filterFor('OrgReportTemplate'), { organizationId: 'org1' });
    assert.equal(counts.reportTemplates, 1);
    assert.deepEqual(filterFor('Organization'), { _id: 'org1' });
    assert.equal(counts.organization, 1);
    // Sites fix 2026-12-10 (L2): the Google grant is revoked BEFORE the token row goes
    assert.equal(filterFor('revokeOrgGrant'), 'org1');
    assert.ok(n.indexOf('revokeOrgGrant') < n.indexOf('GscConnection'), 'revoke before the token row is deleted');
    assert.equal(counts.gscGrantRevoked, true);
  });

  it('domains go through the C3 teardown; the sweep keeps rows left "removing" for the cron (BE-DOM)', async () => {
    Domain.find = () => leanQuery([{ cloudflareId: 'cf_1' }, { cloudflareId: 'cf_2' }]);
    await deletion.deleteOrgData('org1');
    assert.deepEqual(calls.teardowns[0], ['org', 'org1'], 'removeAllForOrg runs inside teardownOrganization');
    assert.deepEqual(calls.cfDeletes, [], 'no second local Cloudflare pass');
    assert.deepEqual(filterFor('Domain'), { organizationId: 'org1', status: { $ne: 'removing' } });
  });

  it('BE-SAAS: an unpaid client sub is still canceled before its row goes', async () => {
    let seen = null;
    ClientSubscription.find = (f) => { seen = f; return leanQuery([]); };
    await deletion.deleteWorkspaceData('ws1');
    assert.ok(seen.status.$in.includes('unpaid'));
  });

  it('cancels the agency platform subscription (no connected-account opts) before deleting', async () => {
    DELETE_MODELS.Subscription.find = () => leanQuery([{ stripeSubscriptionId: 'sub_platform' }]);
    await deletion.deleteOrgData('org1');
    assert.ok(calls.stripeCancels.some((c) => c.id === 'sub_platform' && c.connected === false),
      'platform sub canceled on the platform account, not a connected account');
    assert.ok(deletedNames().includes('Subscription'));
  });

  it('cancels an org-level remnant client sub before the org-level delete', async () => {
    // no workspaces → the only client-sub cancel path is the org-level sweep
    ClientSubscription.find = () => leanQuery([
      { stripeSubscriptionId: 'sub_remnant', connectedAccountId: 'acct_1', organizationId: 'org1' },
    ]);
    await deletion.deleteOrgData('org1');
    assert.ok(calls.stripeCancels.some((c) => c.id === 'sub_remnant' && c.connected === true));
  });

  // Threads P5 review BUG-1: the per-workspace scrub misses ledger rows whose
  // workspace was deleted via the NON-erasure cascades (which never scrub)
  // and org-only rows (schema allows workspaceId: null). Org erasure must
  // sweep the ledger by organizationId itself — belt-and-suspenders.
  it('scrubs AiCostLedger by organizationId even with zero workspaces left', async () => {
    // Workspace.find → [] (default): the workspace-loop scrub can't fire.
    const counts = await deletion.deleteOrgData('org1');
    const orgScrubs = (calls.costScrubs || []).filter((s) => s.filter.organizationId === 'org1');
    assert.equal(orgScrubs.length, 1, 'org-level ledger scrub ran');
    assert.deepEqual(orgScrubs[0].update.$set, { workspaceId: null, organizationId: null, userId: null, metadata: {} });
    assert.ok(counts.aiCostLedgerScrubbed >= 1, 'scrub counted toward the erasure report');
  });
});

describe('runDuePurges', () => {
  it('is a no-op when dark, and rolls back any org stranded in purging', async () => {
    flagService.isFlagLive = async () => false;
    const r = await deletion.runDuePurges(new Date('2026-07-06'));
    assert.deepEqual(r, { purged: 0, skipped: 'dark' });
    assert.equal(deletes.length, 0);
    assert.equal(calls.orgRollbacks, 1, 'purging→suspended rollback sweep ran');
  });

  it('requires BOTH dataErasure AND saasMode (destruction pauses with the lifecycle kill switch)', async () => {
    flagService.isFlagLive = async (key) => key === 'dataErasure'; // saasMode dark
    Organization.find = () => leanQuery([{ _id: 'org1' }]);
    const r = await deletion.runDuePurges(new Date('2026-07-06'));
    assert.equal(r.skipped, 'dark');
    assert.equal(deletes.length, 0, 'no deletion while saasMode is dark');
  });

  it('claims purging, purges CLIENT workspaces, then finalizes (purgeAt cleared, purgedAt set) + audits', async () => {
    Organization.find = () => leanQuery([{ _id: 'org1' }]);
    // only client-provisioned workspaces are purged
    Workspace.find = () => leanQuery([{ _id: 'cws1' }]);
    const now = new Date('2026-07-06');
    const r = await deletion.runDuePurges(now);

    assert.equal(r.purged, 1);
    assert.equal(r.due, 1);
    // the org itself is NOT deleted — only its client workspace data
    assert.ok(!deletedNames().includes('Organization'));
    assert.ok(deletedNames().includes('Workspace'));
    // TWO transitions: claim suspended→purging (before delete), then finalize
    assert.equal(calls.orgUpdates.length, 2);
    assert.equal(calls.orgUpdates[0].update.$set.lifecycleStatus, 'purging');
    assert.equal(calls.orgUpdates[1].update.$set.purgedAt, now);
    assert.equal(calls.orgUpdates[1].update.$set.purgeAt, null);
    assert.equal(calls.audits[0].action, 'lifecycle.purged');
  });

  it('does NOT delete when the purging claim is lost (e.g. a concurrent restore won) — no data loss, no audit', async () => {
    Organization.find = () => leanQuery([{ _id: 'org1' }]);
    Workspace.find = () => leanQuery([{ _id: 'cws1' }]);
    Organization.findOneAndUpdate = async () => null; // claim fails: org no longer 'suspended'
    const r = await deletion.runDuePurges(new Date('2026-07-06'));
    assert.equal(r.purged, 0);
    // critical: because the claim is BEFORE the delete, a restored org's data is untouched
    assert.equal(deletes.length, 0);
    assert.equal(calls.audits.length, 0);
  });
});
