/**
 * px/SPEC.md T1: the active-prompt pool through the real handlers. Every path
 * that can raise the org's count checks it under the pool lock:
 * setup, createMonitor (plus the per-monitor cap, G2), addPrompt,
 * addMonitorPrompt, updatePrompt / updateMonitorPrompt (resume, cadence
 * increase), bulkUpdatePrompts (resume) and trackContentKeyword (creates and
 * reactivations, G4). Pausing frees units; quotaSource 'free' is ignored on
 * paid plans (D10).
 *
 * Limits only through tierService.getOrgTierConfig (K2), stubbed per org.
 * Vendors are mocked (any real call throws) and no engine key is set.
 *   node --test tests/aiTracker/prompt-cap-handlers.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.EMAIL_HOST = process.env.EMAIL_HOST || '127.0.0.1';
process.env.EMAIL_PORT = process.env.EMAIL_PORT || '9';
delete process.env.CHATGPT_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.PERPLEXITY_API_KEY;

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const db = require('./helpers/db');
const vendorMock = require('./helpers/vendorMock');
const Workspace = require('../../src/models/Workspace');
const Content = require('../../src/models/Content');
const AiTracker = require('../../src/models/AiTracker');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const UsageTracker = require('../../src/models/UsageTracker');
const { OrgLock } = require('../../src/services/orgLock');
const tierService = require('../../src/services/tierService');
const promptCapacity = require('../../src/services/trackerPromptCapacity');
const ctl = require('../../src/controllers/aiTrackerController');
const { TIERS } = require('../../src/scripts/configTiers');

const { ObjectId } = mongoose.Types;
const tierOf = (t) => TIERS.find((x) => x.tier === t);

const orgTiers = new Map();
const realGetOrgTierConfig = tierService.getOrgTierConfig;
function setTier(orgId, tier, overrides = {}) {
  orgTiers.set(String(orgId), { tier, config: { ...tierOf(tier), ...overrides } });
}

let n = 862000;
function makeRes() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}
async function call(handler, req) {
  const res = makeRes();
  await handler({ user: {}, params: {}, body: {}, ...req }, res);
  return res;
}
async function seedOrg(tier, overrides) {
  const orgId = new ObjectId();
  setTier(orgId, tier, overrides);
  return orgId;
}
async function seedWs(orgId) {
  const num = n++;
  return Workspace.create({ workspaceNumber: num, userId: new ObjectId(), organizationId: orgId, name: `WS ${num}` });
}
async function seedTracker(ws) {
  return AiTracker.create({ workspaceId: ws._id, name: `T ${n++}`, domain: 'example.com', defaultModels: ['chatgpt'], scanStatus: 'ready' });
}
async function seedPrompts(tracker, k, extra = {}) {
  const docs = Array.from({ length: k }, () => ({ trackerId: tracker._id, prompt: `seed ${n++}`, frequency: 'Weekly', ...extra }));
  return AiTrackerPrompt.insertMany(docs);
}
const used = async (orgId) => (await promptCapacity.capacity(orgId)).usedUnits;

async function awaitQuiescent(timeoutMs = 20000) {
  const t0 = Date.now();
  for (;;) {
    const busy = await AiTracker.countDocuments({ scanStatus: { $in: ['pending', 'scanning'] } });
    if (busy === 0) return;
    if (Date.now() - t0 > timeoutMs) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

before(async () => {
  await db.connect();
  await db.clear();
  await Promise.all([OrgLock.init(), AiTrackerPrompt.init(), AiTracker.init()]);
  vendorMock.install();
}, { timeout: 300000 });
after(async () => {
  vendorMock.uninstall();
  await db.disconnect();
});
beforeEach(async () => {
  vendorMock.script({});
  orgTiers.clear();
  tierService.getOrgTierConfig = async (orgId) => orgTiers.get(String(orgId)) || { tier: 'free', config: tierOf('free') };
});
afterEach(async () => {
  await awaitQuiescent();
  tierService.getOrgTierConfig = realGetOrgTierConfig;
  await db.clear();
});

describe('setup / createMonitor', () => {
  it('setup over the pool: 429 QUOTA_EXCEEDED maxAiTrackerDailyPrompts, no monitor, monthly counter rolled back', async () => {
    const org = await seedOrg('standard');
    const other = await seedWs(org);
    await seedPrompts(await seedTracker(other), 24);
    const ws = await seedWs(org);
    const res = await call(ctl.setup, { workspace: ws, body: { domain: 'acme.com', prompts: ['a one', 'a two'] } });
    assert.equal(res.statusCode, 429, JSON.stringify(res.body));
    assert.equal(res.body.code, 'QUOTA_EXCEEDED');
    assert.equal(res.body.quota.limitKey, 'maxAiTrackerDailyPrompts');
    assert.equal(res.body.quota.requestedUnits, 2);
    assert.equal(await AiTracker.countDocuments({ workspaceId: ws._id }), 0);
    const counter = await UsageTracker.findOne({ organizationId: org, period: tierService.getPeriod('monthly') }).lean();
    assert.equal(counter?.aiTrackerPromptsCreated ?? 0, 0, 'churn-guard counter rolled back');
  });

  it('setup that fits: 201, prompts Weekly with createdOnPlan paid', async () => {
    const org = await seedOrg('standard');
    const ws = await seedWs(org);
    const res = await call(ctl.setup, { workspace: ws, body: { domain: 'acme.com', prompts: ['b one', 'b two'] } });
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    const prompts = await AiTrackerPrompt.find({}).lean();
    assert.equal(prompts.length, 2);
    assert.ok(prompts.every((p) => p.frequency === 'Weekly' && p.createdOnPlan === 'paid'));
    assert.equal(await used(org), 2);
  });

  it('setup checks the per-monitor cap (G2): 429 PROMPT_CAP_REACHED before any counter moves', async () => {
    const org = await seedOrg('professional', { maxAiTrackerPromptsPerMonitor: 3 });
    const ws = await seedWs(org);
    const res = await call(ctl.setup, { workspace: ws, body: { domain: 'acme.com', prompts: ['c1', 'c2', 'c3', 'c4'] } });
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.code, 'PROMPT_CAP_REACHED');
    assert.equal(res.body.quota.requested, 4);
    assert.equal(await UsageTracker.countDocuments({}), 0);
  });

  it('createMonitor over the pool: 429, no monitor; the per-monitor cap applies too', async () => {
    const org = await seedOrg('standard');
    const ws = await seedWs(org);
    await seedPrompts(await seedTracker(ws), 25);
    const res = await call(ctl.createMonitor, { workspace: ws, body: { domain: 'acme.com', name: 'Second', prompts: ['d1'] } });
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.quota.limitKey, 'maxAiTrackerDailyPrompts');
    assert.equal(await AiTracker.countDocuments({ workspaceId: ws._id }), 1);

    const org2 = await seedOrg('professional', { maxAiTrackerPromptsPerMonitor: 2 });
    const ws2 = await seedWs(org2);
    const res2 = await call(ctl.createMonitor, { workspace: ws2, body: { domain: 'acme.com', name: 'Big', prompts: ['e1', 'e2', 'e3'] } });
    assert.equal(res2.statusCode, 429);
    assert.equal(res2.body.code, 'PROMPT_CAP_REACHED');
  });
});

describe('addPrompt / addMonitorPrompt', () => {
  it('Daily with 4 units left: 429; Weekly with 1 unit left: 201', async () => {
    const org = await seedOrg('professional', { maxAiTrackerDailyPrompts: 2 }); // 10 units
    const ws = await seedWs(org);
    const t = await seedTracker(ws);
    await seedPrompts(t, 6);
    const deny = await call(ctl.addMonitorPrompt, { workspace: ws, params: { monitorId: String(t._id) }, body: { prompt: 'daily one', frequency: 'Daily' } });
    assert.equal(deny.statusCode, 429, JSON.stringify(deny.body));
    assert.equal(deny.body.quota.requestedUnits, 5);
    assert.equal(deny.body.quota.unit, 'daily');
    assert.equal(await AiTrackerPrompt.countDocuments({ prompt: 'daily one' }), 0);
    const ok = await call(ctl.addMonitorPrompt, { workspace: ws, params: { monitorId: String(t._id) }, body: { prompt: 'weekly one', frequency: 'Weekly' } });
    assert.equal(ok.statusCode, 201);
    assert.equal(await used(org), 7);
  });

  it('two parallel adds at limit - 1: one 201, one 429 (the UI fires one add per line)', async () => {
    const org = await seedOrg('standard');
    const ws = await seedWs(org);
    const t = await seedTracker(ws);
    await seedPrompts(t, 24);
    const [a, b] = await Promise.all([
      call(ctl.addPrompt, { workspace: ws, body: { prompt: 'race a' } }),
      call(ctl.addPrompt, { workspace: ws, body: { prompt: 'race b' } }),
    ]);
    assert.deepEqual([a.statusCode, b.statusCode].sort(), [201, 429]);
    assert.equal(await used(org), 25);
  });
});

describe('updatePrompt / updateMonitorPrompt', () => {
  it('Weekly to Daily when it does not fit: 429; Daily to Weekly always passes', async () => {
    const org = await seedOrg('professional', { maxAiTrackerDailyPrompts: 2 });
    const ws = await seedWs(org);
    const t = await seedTracker(ws);
    const [p] = await seedPrompts(t, 7);
    const deny = await call(ctl.updateMonitorPrompt, { workspace: ws, params: { monitorId: String(t._id), promptId: String(p._id) }, body: { frequency: 'Daily' } });
    assert.equal(deny.statusCode, 429);
    assert.equal(deny.body.quota.requestedUnits, 4);
    assert.equal((await AiTrackerPrompt.findById(p._id).lean()).frequency, 'Weekly');

    const [d] = await seedPrompts(t, 1, { frequency: 'Daily', active: false });
    const down = await call(ctl.updateMonitorPrompt, { workspace: ws, params: { monitorId: String(t._id), promptId: String(d._id) }, body: { frequency: 'Weekly' } });
    assert.equal(down.statusCode, 200);
  });

  it('resume at the cap: 429; a pause records pausedBy user and frees the units; then the resume passes', async () => {
    const org = await seedOrg('standard');
    const ws = await seedWs(org);
    const t = await seedTracker(ws);
    const active = await seedPrompts(t, 25);
    const [paused] = await seedPrompts(t, 1, { active: false, pausedBy: 'plan' });
    const deny = await call(ctl.updatePrompt, { workspace: ws, params: { promptId: String(paused._id) }, body: { active: true } });
    assert.equal(deny.statusCode, 429);
    assert.equal(deny.body.quota.unit, 'weekly');

    const pause = await call(ctl.updatePrompt, { workspace: ws, params: { promptId: String(active[0]._id) }, body: { active: false } });
    assert.equal(pause.statusCode, 200);
    assert.equal(pause.body.pausedBy, 'user');
    const pausedDoc = await AiTrackerPrompt.findById(active[0]._id).lean();
    assert.equal(pausedDoc.pausedBy, 'user');
    assert.ok(pausedDoc.pausedAt instanceof Date);
    assert.equal(await used(org), 24);

    const resume = await call(ctl.updatePrompt, { workspace: ws, params: { promptId: String(paused._id) }, body: { active: true } });
    assert.equal(resume.statusCode, 200, JSON.stringify(resume.body));
    const resumed = await AiTrackerPrompt.findById(paused._id).lean();
    assert.equal(resumed.active, true);
    assert.equal(resumed.pausedBy, null, 'a resume clears the plan pause');
  });

  it('resuming a Daily prompt on a weekly-only plan brings it back Weekly', async () => {
    const org = await seedOrg('standard');
    const ws = await seedWs(org);
    const t = await seedTracker(ws);
    const [d] = await seedPrompts(t, 1, { frequency: 'Daily', active: false });
    const res = await call(ctl.updateMonitorPrompt, { workspace: ws, params: { monitorId: String(t._id), promptId: String(d._id) }, body: { active: true } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.frequency, 'Weekly');
    const doc = await AiTrackerPrompt.findById(d._id).lean();
    assert.equal(doc.cadenceBeforeClamp, 'Daily');
    assert.equal(await used(org), 1);
  });

  // Review fix: a pause only frees units, so it never waits on the pool lock
  // (held by a cron reconcile or a workspace move).
  it('a pause (single and bulk) goes through at once while the pool lock is held', async () => {
    const org = await seedOrg('professional');
    const ws = await seedWs(org);
    const t = await seedTracker(ws);
    const active = await seedPrompts(t, 3);
    await OrgLock.create({ key: promptCapacity.lockKey(org), owner: 'reconcile', expiresAt: new Date(Date.now() + 60000) });
    const started = Date.now();
    const one = await call(ctl.updatePrompt, { workspace: ws, params: { promptId: String(active[0]._id) }, body: { active: false } });
    assert.equal(one.statusCode, 200, JSON.stringify(one.body));
    assert.equal(one.body.pausedBy, 'user');
    const bulk = await call(ctl.bulkUpdatePrompts, { workspace: ws, params: { monitorId: String(t._id) }, body: { ids: active.slice(1).map((p) => String(p._id)), active: false } });
    assert.equal(bulk.statusCode, 200, JSON.stringify(bulk.body));
    assert.equal(bulk.body.updated, 2);
    assert.ok(Date.now() - started < 5000, 'no wait on the lock');
    assert.equal(await AiTrackerPrompt.countDocuments({ pausedBy: 'user' }), 3);
    await OrgLock.deleteMany({});
  });

  it('a user-set cadence clears cadenceBeforeClamp', async () => {
    const org = await seedOrg('professional');
    const ws = await seedWs(org);
    const t = await seedTracker(ws);
    const [p] = await seedPrompts(t, 1, { cadenceBeforeClamp: 'Daily' });
    await call(ctl.updateMonitorPrompt, { workspace: ws, params: { monitorId: String(t._id), promptId: String(p._id) }, body: { frequency: 'Monthly' } });
    assert.equal((await AiTrackerPrompt.findById(p._id).lean()).cadenceBeforeClamp, null);
  });
});

describe('bulkUpdatePrompts', () => {
  it('a bulk resume that does not fit is refused whole; a bulk pause records pausedBy user', async () => {
    const org = await seedOrg('standard');
    const ws = await seedWs(org);
    const t = await seedTracker(ws);
    const active = await seedPrompts(t, 23);
    const paused = await seedPrompts(t, 3, { active: false });
    const deny = await call(ctl.bulkUpdatePrompts, { workspace: ws, params: { monitorId: String(t._id) }, body: { ids: paused.map((p) => String(p._id)), active: true } });
    assert.equal(deny.statusCode, 429);
    assert.equal(deny.body.quota.requestedUnits, 3);
    assert.equal(await AiTrackerPrompt.countDocuments({ active: false }), 3, 'nothing resumed');

    const pause = await call(ctl.bulkUpdatePrompts, { workspace: ws, params: { monitorId: String(t._id) }, body: { ids: active.slice(0, 2).map((p) => String(p._id)), active: false } });
    assert.equal(pause.body.updated, 2);
    assert.equal(await AiTrackerPrompt.countDocuments({ pausedBy: 'user' }), 2);

    const ok = await call(ctl.bulkUpdatePrompts, { workspace: ws, params: { monitorId: String(t._id) }, body: { ids: paused.map((p) => String(p._id)), active: true } });
    assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.updated, 3);
    assert.equal(await used(org), 24);
  });
});

describe('trackContentKeyword', () => {
  it('a reactivation is metered (G4): 429 at the cap, nothing reactivated', async () => {
    const org = await seedOrg('standard');
    const ws = await seedWs(org);
    const t = await seedTracker(ws);
    await seedPrompts(t, 25);
    const [kw] = await seedPrompts(t, 1, { active: false });
    await Content.collection.insertOne({
      workspaceId: ws._id, contentNumber: 7, targetKeywords: [kw.prompt], trackedPrompts: [kw.prompt], trackedTrackerId: t._id,
    });
    const res = await call(ctl.trackContentKeyword, { workspace: ws, workspaceRole: 'owner', params: { contentNumber: '7' } });
    assert.equal(res.statusCode, 429, JSON.stringify(res.body));
    assert.equal(res.body.quota.limitKey, 'maxAiTrackerDailyPrompts');
    assert.equal((await AiTrackerPrompt.findById(kw._id).lean()).active, false);
  });

  it('a full pool never auto-creates the monitor (read-only pre-check before the create)', async () => {
    const org = await seedOrg('standard');
    await seedPrompts(await seedTracker(await seedWs(org)), 25);
    const ws = await seedWs(org);
    await Content.collection.insertOne({ workspaceId: ws._id, contentNumber: 9, targetKeywords: ['crm tools'], trackedPrompts: [] });
    const trackerSeries = require('../../src/services/trackerSeriesService');
    const realResolve = trackerSeries.resolveSiteDomain;
    trackerSeries.resolveSiteDomain = async () => 'acme.com';
    try {
      const res = await call(ctl.trackContentKeyword, { workspace: ws, workspaceRole: 'owner', params: { contentNumber: '9' } });
      assert.equal(res.statusCode, 429, JSON.stringify(res.body));
      assert.equal(res.body.quota.limitKey, 'maxAiTrackerDailyPrompts');
      assert.equal(await AiTracker.countDocuments({ workspaceId: ws._id }), 0, 'no empty monitor left behind');
    } finally {
      trackerSeries.resolveSiteDomain = realResolve;
    }
  });

  it('a reactivation that fits clears pausedBy and counts its units', async () => {
    const org = await seedOrg('standard');
    const ws = await seedWs(org);
    const t = await seedTracker(ws);
    const [kw] = await seedPrompts(t, 1, { active: false, pausedBy: 'plan' });
    await Content.collection.insertOne({
      workspaceId: ws._id, contentNumber: 8, targetKeywords: [kw.prompt], trackedPrompts: [kw.prompt], trackedTrackerId: t._id,
    });
    const res = await call(ctl.trackContentKeyword, { workspace: ws, workspaceRole: 'owner', params: { contentNumber: '8' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.reactivated, 1);
    const doc = await AiTrackerPrompt.findById(kw._id).lean();
    assert.equal(doc.active, true);
    assert.equal(doc.pausedBy, null);
  });
});

describe('quotaSource on paid plans (D10)', () => {
  it('is dropped before requireQuota on a paid plan, kept on Free', async () => {
    const paid = await seedOrg('professional');
    const free = await seedOrg('free');
    const reqPaid = { workspace: { organizationId: paid }, body: { quotaSource: 'free', prompt: 'x' } };
    const reqFree = { workspace: { organizationId: free }, body: { quotaSource: 'free', prompt: 'x' } };
    await new Promise((r) => promptCapacity.ignoreFreeQuotaSourceOnPaid(reqPaid, {}, r));
    await new Promise((r) => promptCapacity.ignoreFreeQuotaSourceOnPaid(reqFree, {}, r));
    assert.equal(reqPaid.body.quotaSource, undefined);
    assert.equal(reqFree.body.quotaSource, 'free');
  });

  it('is wired before rq() on both add routes and on track-keyword', () => {
    const src = require('fs').readFileSync(require.resolve('../../src/routes/aiTrackerRoutes.js'), 'utf8');
    const lines = src.split('\n').filter((l) => /router\.post\('\/:workspaceNumber\/(ai-tracker\/(monitors\/:monitorId\/)?prompts'|content\/:contentNumber\/track-keyword')/.test(l));
    assert.equal(lines.length, 3);
    for (const l of lines) assert.match(l, /noFreeSlotsOnPaid/);
  });
});
