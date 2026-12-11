/**
 * wl-fix BE-SAAS integration round.
 *
 *   - SAAS-11: articleQuotaService re-checks and reserves the client plan's
 *     workspace article cap ONLY while saasMode is live and the workspace has
 *     a live ClientSubscription. Otherwise the claim is byte-identical to the
 *     pre-SAAS-11 path (pinned below: same incrementQuota argument, no
 *     workspace counter call, no billing lookup beyond the dark flag read).
 *   - WSP-5: resolveWorkspacePlanLimits counts only subs of the workspace's
 *     CURRENT org, also when the caller does not pass the org.
 *   - opsAlert copy for 'connect.client-billing'.
 *   - Agency overview carries the wind-down dates (LIFE-11).
 *   - C5 teardownOrg unlinks the Connect account once every sub ended.
 *
 * Models/services monkey-patched. No DB/network.
 */

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const articleQuota = require('../src/services/articleQuotaService');
const workspaceQuota = require('../src/services/workspaceQuotaService');
const opsAlert = require('../src/services/opsAlert');
const agencyConsoleService = require('../src/services/agencyConsoleService');
const clientBilling = require('../src/services/clientBilling');
const flagService = require('../src/services/flagService');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const Content = require('../src/models/Content');
const UsageTracker = require('../src/models/UsageTracker');
const UserUsageTracker = require('../src/models/UserUsageTracker');
const WorkspaceUsageTracker = require('../src/models/WorkspaceUsageTracker');
const ClientSubscription = require('../src/models/ClientSubscription');
const AgencyPlan = require('../src/models/AgencyPlan');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const ReportSnapshot = require('../src/models/ReportSnapshot');
const ReportShare = require('../src/models/ReportShare');

const saved = [];
function patch(obj, key, fn) {
  saved.push([obj, key, obj[key]]);
  obj[key] = fn;
}
after(() => { for (const [o, k, v] of saved.reverse()) o[k] = v; });

const q = (val) => ({
  select() { return this; },
  sort() { return this; },
  lean: async () => val,
  then(r, j) { return Promise.resolve(val).then(r, j); },
});

const PERIOD = tierService.getPeriod('monthly');

// ─── SAAS-11 harness ────────────────────────────────────────────

let flagLive, flagReads, billedSub, plan, wsOrg, wsCount, wsCalls, csCalls, claimState, increments, orgUsed;

beforeEach(() => {
  flagLive = false;
  flagReads = 0;
  billedSub = { agencyPlanId: 'plan1', organizationId: 'org1' };
  plan = { limits: { maxArticlesPerMonth: 5 }, organizationId: 'org1' };
  wsOrg = 'org1';
  wsCount = 0;
  wsCalls = [];
  csCalls = 0;
  claimState = 'pending';
  increments = [];
  orgUsed = 0;

  patch(flagService, 'isFlagLive', async (key) => { flagReads++; assert.equal(key, 'saasMode'); return flagLive; });
  patch(ClientSubscription, 'findOne', (f) => {
    csCalls++;
    const hit = billedSub && (!f.organizationId || String(f.organizationId) === String(billedSub.organizationId));
    return q(hit ? billedSub : null);
  });
  patch(AgencyPlan, 'findById', () => q(plan));
  patch(Workspace, 'findById', (id) => q(wsOrg ? { _id: id, organizationId: wsOrg } : null));
  patch(tierService, 'getOrgTierConfig', async () => ({ tier: 'agency', config: { maxArticlesPerMonth: 300, articleLimitType: 'monthly' } }));
  patch(UsageTracker, 'getCount', async () => orgUsed);
  patch(UserUsageTracker, 'getCount', async () => 0);
  patch(tierService, 'incrementQuota', async (qq) => { increments.push({ ...qq }); });
  patch(Content, 'findOneAndUpdate', async (filter, update) => {
    if (claimState !== 'pending') return null;
    claimState = update.$set.articleQuotaState;
    return { _id: filter._id };
  });
  patch(WorkspaceUsageTracker, 'getCount', async (...a) => { wsCalls.push(['getCount', ...a]); return wsCount; });
  patch(WorkspaceUsageTracker, 'increment', async (...a) => { wsCalls.push(['increment', ...a]); wsCount++; });
  patch(WorkspaceUsageTracker, 'findOneAndUpdate', (f, u) => {
    wsCalls.push(['findOneAndUpdate', f, u]);
    const key = Object.keys(u.$inc || u.$set)[0];
    const lt = f[key]?.$lt;
    if (lt != null && wsCount >= lt) return q(null);
    wsCount++;
    return q({ [key]: wsCount });
  });
  patch(WorkspaceUsageTracker, 'findOne', () => q({ articlesCreated: wsCount }));
  patch(WorkspaceUsageTracker, 'create', async () => { wsCount++; return {}; });
  patch(WorkspaceUsageTracker, 'updateOne', async (...a) => { wsCalls.push(['updateOne', ...a]); wsCount = Math.max(0, wsCount - 1); return {}; });
});

const CTX = { orgId: 'org1', userId: 'u1', isUserLevel: false, orgCounted: true, lifetime: false, quotaSource: null, workspaceId: null };
const doc = (over = {}) => ({ _id: 'c1', workspaceId: 'ws1', articleQuotaState: 'pending', articleQuotaCtx: { ...CTX }, ...over });

describe('SAAS-11: dark flag or not client-billed = the pre-SAAS-11 path', () => {
  it('dark: same incrementQuota argument, no workspace counter, no billing lookup', async () => {
    const d = doc({ articleQuotaCtx: { ...CTX, workspaceId: 'ws1' } });
    const expected = articleQuota.tierQuotaFromCtx(d.articleQuotaCtx);
    const r = await articleQuota.claimArticleSlot(d);
    assert.deepEqual(r, { ok: true, counted: true });
    assert.deepEqual(increments, [expected], 'byte-identical incrementQuota argument');
    assert.equal(increments[0].workspaceId, 'ws1', 'the stored workspace context still counts as before');
    assert.deepEqual(wsCalls, [], 'no WorkspaceUsageTracker call from this service');
    assert.equal(csCalls, 0, 'no ClientSubscription lookup while dark');
  });

  it('dark: a full workspace counter never refuses (no workspace cap)', async () => {
    wsCount = 99;
    const r = await articleQuota.claimArticleSlot(doc());
    assert.equal(r.ok, true);
    assert.deepEqual(increments, [articleQuota.tierQuotaFromCtx(CTX)]);
    const room = await articleQuota.checkPendingRoom(doc());
    assert.deepEqual(room, { ok: true });
  });

  it('live but no live client sub: unchanged', async () => {
    flagLive = true;
    billedSub = null;
    wsCount = 99;
    const r = await articleQuota.claimArticleSlot(doc());
    assert.deepEqual(r, { ok: true, counted: true });
    assert.deepEqual(increments, [articleQuota.tierQuotaFromCtx(CTX)]);
    assert.deepEqual(wsCalls, []);
  });

  it('legacy and counted docs are untouched (no flag read at all)', async () => {
    for (const state of [undefined, 'counted', 'exempt']) {
      assert.deepEqual(await articleQuota.claimArticleSlot(doc({ articleQuotaState: state })), { ok: true, counted: false });
    }
    assert.equal(flagReads, 0);
  });

  it('the org (tier) limit is still checked first', async () => {
    flagLive = true;
    patch(tierService, 'getOrgTierConfig', async () => ({ tier: 'pro', config: { maxArticlesPerMonth: 3, articleLimitType: 'monthly' } }));
    orgUsed = 3;
    const r = await articleQuota.claimArticleSlot(doc());
    assert.equal(r.ok, false);
    assert.equal(r.payload.quota.limitKey, 'maxArticlesPerMonth');
    assert.equal(r.payload.quota.scope, undefined, 'org refusal, not workspace');
    assert.equal(wsCount, 0, 'nothing reserved');
  });
});

describe('SAAS-11: client-billed workspace while saasMode is live', () => {
  beforeEach(() => { flagLive = true; });

  it('a draft made BEFORE the client subscribed is counted on the workspace (content.workspaceId)', async () => {
    const r = await articleQuota.claimArticleSlot(doc());
    assert.deepEqual(r, { ok: true, counted: true });
    assert.equal(wsCount, 1);
    const reserve = wsCalls.find((c) => c[0] === 'findOneAndUpdate');
    assert.deepEqual(reserve[1], { workspaceId: 'ws1', period: PERIOD, articlesCreated: { $lt: 5 } }, 'atomic $lt reservation');
    assert.equal(increments.length, 1);
    assert.equal(increments[0].workspaceId, undefined, 'the workspace is not counted twice');
  });

  it('a create-time workspace context is counted once (reservation, not incrementQuota)', async () => {
    await articleQuota.claimArticleSlot(doc({ articleQuotaCtx: { ...CTX, workspaceId: 'ws1' } }));
    assert.equal(wsCount, 1);
    assert.equal(increments[0].workspaceId, undefined);
    assert.equal(increments[0].workspacePeriod, undefined);
  });

  it('at the plan cap the claim is refused and the doc stays pending', async () => {
    wsCount = 5;
    const r = await articleQuota.claimArticleSlot(doc());
    assert.equal(r.ok, false);
    assert.equal(r.payload.code, 'ARTICLE_LIMIT_REACHED');
    assert.equal(r.payload.quota.scope, 'workspace');
    assert.equal(r.payload.quota.limit, 5);
    assert.doesNotMatch(r.payload.error, /[—;]|SupaRank/);
    assert.equal(claimState, 'pending');
    assert.equal(increments.length, 0, 'the org is not counted either');
  });

  it('concurrent starts at 4/5: exactly one passes', async () => {
    wsCount = 4;
    const docs = [doc({ _id: 'a' }), doc({ _id: 'b' }), doc({ _id: 'c' })];
    patch(Content, 'findOneAndUpdate', async (f) => ({ _id: f._id }));
    const out = await Promise.all(docs.map((d) => articleQuota.claimArticleSlot(d)));
    assert.equal(out.filter((o) => o.ok).length, 1);
    assert.equal(wsCount, 5);
  });

  it('a lost content claim gives the workspace count back', async () => {
    claimState = 'counted'; // another caller already counted this doc
    const r = await articleQuota.claimArticleSlot(doc());
    assert.deepEqual(r, { ok: true, counted: false });
    assert.equal(wsCount, 0);
    assert.ok(wsCalls.some((c) => c[0] === 'updateOne'), 'released');
  });

  it('enforce:false (post-run commit) counts without the cap', async () => {
    wsCount = 5;
    const r = await articleQuota.claimArticleSlot(doc(), { enforce: false });
    assert.deepEqual(r, { ok: true, counted: true });
    assert.equal(wsCount, 6);
  });

  it('a plan with no article cap still counts the workspace', async () => {
    plan = { limits: {}, organizationId: 'org1' };
    wsCount = 50;
    const r = await articleQuota.claimArticleSlot(doc());
    assert.equal(r.ok, true);
    assert.equal(wsCount, 51);
  });

  it('checkPendingRoom refuses a pending doc in a full client workspace', async () => {
    wsCount = 5;
    const room = await articleQuota.checkPendingRoom(doc());
    assert.equal(room.ok, false);
    assert.equal(room.payload.quota.scope, 'workspace');
  });

  it('a billing lookup error fails open to the old path', async () => {
    patch(ClientSubscription, 'findOne', () => ({ sort() { return this; }, select() { return this; }, lean: async () => { throw new Error('db down'); } }));
    const r = await articleQuota.claimArticleSlot(doc());
    assert.deepEqual(r, { ok: true, counted: true });
    assert.deepEqual(increments, [articleQuota.tierQuotaFromCtx(CTX)]);
  });

  it('a workspace that moved to another org is not capped by the old org (WSP-5)', async () => {
    wsOrg = 'org2';
    wsCount = 5;
    const r = await articleQuota.claimArticleSlot(doc());
    assert.equal(r.ok, true);
    assert.deepEqual(wsCalls, []);
  });
});

// ─── WSP-5: resolveWorkspacePlanLimits org scoping ──────────────

describe('resolveWorkspacePlanLimits counts only the current org (WSP-5)', () => {
  beforeEach(() => { flagLive = true; });

  it('looks the org up from the workspace when the caller does not pass it', async () => {
    assert.deepEqual(await workspaceQuota.resolveWorkspacePlanLimits('ws1'), { maxArticlesPerMonth: 5 });
    wsOrg = 'org2';
    assert.equal(await workspaceQuota.resolveWorkspacePlanLimits('ws1'), null, 'billed only by the old org');
  });

  it('a deleted workspace has no cap', async () => {
    wsOrg = null;
    assert.equal(await workspaceQuota.resolveWorkspacePlanLimits('ws1'), null);
  });

  it('no extra workspace read when nothing bills the workspace', async () => {
    billedSub = null;
    let wsReads = 0;
    patch(Workspace, 'findById', () => { wsReads++; return q(null); });
    assert.equal(await workspaceQuota.resolveWorkspacePlanLimits('ws1'), null);
    assert.equal(wsReads, 0);
  });

  it('a passed org is used as the filter', async () => {
    let wsReads = 0;
    patch(Workspace, 'findById', () => { wsReads++; return q(null); });
    assert.equal(await workspaceQuota.resolveWorkspacePlanLimits('ws1', { organizationId: 'org2' }), null);
    assert.deepEqual(await workspaceQuota.resolveWorkspacePlanLimits('ws1', { organizationId: 'org1' }), { maxArticlesPerMonth: 5 });
    assert.equal(wsReads, 0);
  });
});

// ─── opsAlert copy ──────────────────────────────────────────────

describe("opsAlert copy for 'connect.client-billing'", () => {
  const KEY = 'connect.client-billing';
  const causes = [
    'workspace_cancel_failed', 'org_teardown_cancel_failed', 'suspend_retry_exhausted', 'account_deauthorized',
    'event_account_mismatch', 'event_invalid', 'provision_invite_conflict', 'provision_invite_failed',
    'checkout_metadata_mismatch', 'checkout_unknown_intent', 'checkout_account_mismatch', 'checkout_session_mismatch',
    'checkout_account_unlinked', 'checkout_duplicate', 'checkout_org_inactive', 'checkout_plan_missing',
    'checkout_price_mismatch', 'checkout_workspace_gone', 'checkout_workspace_not_billable', 'something_new',
  ];

  it('the key is exported', () => {
    assert.equal(opsAlert.KEYS.CONNECT_CLIENT_BILLING, KEY);
  });

  it('every cause has its own plain copy (no generic fallback, no em dash, no semicolon)', () => {
    for (const cause of causes) {
      const c = opsAlert.alertCopy(KEY, cause, { count: 1 });
      assert.doesNotMatch(c.title, /connect\.client-billing is failing/, cause);
      for (const s of [c.title, c.subject, c.body, c.inAppBody, c.resolvedTitle, c.resolvedBody]) {
        assert.doesNotMatch(s, /[—;]/, `${cause}: ${s}`);
      }
      assert.match(c.subject, /^SupaRank alert: /);
      assert.match(c.body, new RegExp(`cause: ${cause}`));
    }
  });

  it('the body names the case ids from the detail', () => {
    const c = opsAlert.alertCopy(KEY, 'checkout_price_mismatch', { detail: 'sub=sub_1 acct=acct_9 canceled=canceled refunded=1.', count: 3 });
    assert.match(c.body, /Detail: sub=sub_1 acct=acct_9 canceled=canceled refunded=1\. \(cause/);
    assert.match(c.body, /3 failures so far/);
    assert.match(c.title, /refused/);
  });

  it('a metadata mismatch reads as a possible abuse attempt', () => {
    const c = opsAlert.alertCopy(KEY, 'checkout_metadata_mismatch', {});
    assert.match(c.title, /named another organization/);
  });

  it('a cause with words after it uses the code only', () => {
    const c = opsAlert.alertCopy(KEY, 'workspace_cancel_failed ws=1', {});
    assert.match(c.title, /was not canceled/);
  });
});

// ─── overview dates + teardown unlink ───────────────────────────

describe('agency overview wind-down dates (LIFE-11)', () => {
  it('returns suspendAt and purgeAt as ISO strings', async () => {
    const suspendAt = new Date('2027-01-10T00:00:00Z');
    patch(ClientSubscription, 'find', () => q([]));
    patch(Workspace, 'find', () => q([]));
    patch(AgencyPlan, 'find', () => q([]));
    patch(WorkspaceUsageTracker, 'find', () => q([]));
    patch(ReportSnapshot, 'aggregate', async () => []);
    patch(ReportShare, 'find', () => q([]));
    patch(creditService, 'getBalance', async () => null);
    patch(Organization, 'findById', () => q({ _id: 'org1', name: 'Agency', lifecycleStatus: 'winding_down', windDownStartedAt: new Date('2026-12-11T00:00:00Z'), suspendAt, purgeAt: null }));
    const o = await agencyConsoleService.getAgencyOverview('org1', '2026-12');
    assert.equal(o.organization.lifecycleStatus, 'winding_down');
    assert.equal(o.organization.suspendAt, suspendAt.toISOString());
    assert.equal(o.organization.windDownStartedAt, '2026-12-11T00:00:00.000Z');
    assert.equal(o.organization.purgeAt, null);
  });
});

describe('C5 teardownOrg unlinks the Connect account', () => {
  let orgUpdates;
  beforeEach(() => {
    orgUpdates = [];
    patch(Organization, 'findById', () => q({ _id: 'org1', stripeConnectAccountId: 'acct_1' }));
    patch(Organization, 'findByIdAndUpdate', async (id, u) => { orgUpdates.push(u); return {}; });
    patch(AgencyPlan, 'find', () => q([]));
    patch(AgencyPlan, 'updateMany', async () => ({}));
    // orgTeardown.orgScopedFilter (moved-away workspaces): none here.
    patch(ClientSubscription, 'distinct', async () => []);
  });

  it('unlinks once every sub ended', async () => {
    patch(ClientSubscription, 'find', () => q([]));
    await clientBilling.teardownOrg('org1');
    assert.equal(orgUpdates.length, 1);
    assert.equal(orgUpdates[0].stripeConnectAccountId, null);
    assert.equal(orgUpdates[0].connectChargesEnabled, false);
  });

  it('keeps the link while a cancel failed (a retry still finds the account)', async () => {
    patch(ClientSubscription, 'find', () => q([{ _id: 's1', organizationId: 'org1', status: 'active', stripeSubscriptionId: 'sub_1', connectedAccountId: null }]));
    patch(Organization, 'findById', () => q({ _id: 'org1', stripeConnectAccountId: null }));
    patch(opsAlert, 'raise', async () => null);
    await clientBilling.teardownOrg('org1');
    assert.equal(orgUpdates.length, 0);
  });
});
