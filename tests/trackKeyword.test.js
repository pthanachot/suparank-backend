/**
 * Rec 11 — "Track this keyword" + scan-series aggregation. Models
 * monkey-patched; no DB/network.
 */

const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');

const Content = require('../src/models/Content');
const Site = require('../src/models/Site');
const AiTracker = require('../src/models/AiTracker');
const AiTrackerPrompt = require('../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../src/models/AiTrackerScan');
const UsageTracker = require('../src/models/UsageTracker');
const WorkspaceUsageTracker = require('../src/models/WorkspaceUsageTracker');
const tierService = require('../src/services/tierService');
const flagService = require('../src/services/flagService');
const workspaceQuotaService = require('../src/services/workspaceQuotaService');
const trackerSeriesModule = require('../src/services/trackerSeriesService');
const { trackContentKeyword, untrackContentKeyword } = require('../src/controllers/aiTrackerController');
const { getScanSeriesForPrompts, trackingForContent, trackingEligibility } = trackerSeriesModule;

const originals = {
  cFindByNumber: Content.findByNumber,
  cUpdateOne: Content.updateOne,
  sFindOne: Site.findOne,
  tFindOne: AiTracker.findOne,
  tCreate: AiTracker.create,
  tUpdateOne: AiTracker.updateOne,
  tFind: AiTracker.find,
  tCount: AiTracker.countDocuments,
  tExists: AiTracker.exists,
  pFind: AiTrackerPrompt.find,
  pCreate: AiTrackerPrompt.create,
  pCount: AiTrackerPrompt.countDocuments,
  pUpdateMany: AiTrackerPrompt.updateMany,
  scanFind: AiTrackerScan.find,
  usageCount: UsageTracker.getCount,
  wsUsageCount: WorkspaceUsageTracker.getCount,
  tierCfg: tierService.getOrgTierConfig,
  incQuota: tierService.incrementQuota,
  flagLive: flagService.isFlagLive,
  wsLimits: workspaceQuotaService.resolveWorkspacePlanLimits,
  trackingForContent: trackerSeriesModule.trackingForContent,
};
after(() => {
  Content.findByNumber = originals.cFindByNumber;
  Content.updateOne = originals.cUpdateOne;
  Site.findOne = originals.sFindOne;
  AiTracker.findOne = originals.tFindOne;
  AiTracker.create = originals.tCreate;
  AiTracker.updateOne = originals.tUpdateOne;
  AiTracker.find = originals.tFind;
  AiTracker.countDocuments = originals.tCount;
  AiTracker.exists = originals.tExists;
  AiTrackerPrompt.find = originals.pFind;
  AiTrackerPrompt.create = originals.pCreate;
  AiTrackerPrompt.countDocuments = originals.pCount;
  AiTrackerPrompt.updateMany = originals.pUpdateMany;
  AiTrackerScan.find = originals.scanFind;
  UsageTracker.getCount = originals.usageCount;
  WorkspaceUsageTracker.getCount = originals.wsUsageCount;
  tierService.getOrgTierConfig = originals.tierCfg;
  tierService.incrementQuota = originals.incQuota;
  flagService.isFlagLive = originals.flagLive;
  workspaceQuotaService.resolveWorkspacePlanLimits = originals.wsLimits;
  trackerSeriesModule.trackingForContent = originals.trackingForContent;
});

function res() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

/** Mongoose-like query chain resolving to `value` (select/sort/lean). */
function q(value, onSelect) {
  return {
    select(p) { if (onSelect) onSelect(p); return this; },
    sort() { return this; },
    lean: async () => value,
  };
}

const PRO = { tier: 'professional', config: { maxAiTrackerPromptsPerMonitor: 100, maxAiTrackerPromptsPerMonth: 25, aiTrackerPromptLimitType: 'monthly', maxAiTrackerPlatforms: 4 } };

describe('trackContentKeyword', () => {
  let content; let createdPrompts; let trackerKick; let quotaBumps; let createdTrackers;
  let contentWrites; let reactivateCalls; let tracker; let usageCountCalls; let used;

  beforeEach(() => {
    createdPrompts = [];
    trackerKick = null;
    quotaBumps = [];
    createdTrackers = [];
    contentWrites = [];
    reactivateCalls = [];
    usageCountCalls = 0;
    used = 0;
    tracker = { _id: 't1', scanStatus: 'idle', nextScanAt: null };
    content = {
      _id: 'c1',
      workspaceId: 'ws1',
      targetKeywords: ['best crm software'],
      // AI Search re-trace N-B2: these conversations come from an analysis of
      // the current primary keyword (fanouts are used only then).
      analyzedInputs: { keywords: ['best crm software'] },
      aiConversations: [
        { fanout_queries: [{ query: 'crm pricing comparison' }, { query: 'BEST CRM SOFTWARE' }, { query: 'crm for small business' }, { query: 'fourth query' }] },
      ],
      trackedPrompts: [],
    };
    Content.findByNumber = () => q(content);
    Content.updateOne = async (filter, update) => { contentWrites.push({ filter, update }); return {}; };
    AiTracker.findOne = () => q(tracker);
    AiTracker.updateOne = async (filter, update) => { trackerKick = update.$set; return {}; };
    AiTracker.countDocuments = async () => 0;
    AiTrackerPrompt.find = () => q([]);
    AiTrackerPrompt.create = async (doc) => { createdPrompts.push(doc); return doc; };
    AiTrackerPrompt.countDocuments = async () => 0;
    AiTrackerPrompt.updateMany = async (filter, update) => {
      reactivateCalls.push({ filter, update });
      return { modifiedCount: filter._id.$in.length };
    };
    UsageTracker.getCount = async () => { usageCountCalls += 1; return used; };
    WorkspaceUsageTracker.getCount = async () => 0;
    workspaceQuotaService.resolveWorkspacePlanLimits = async () => null;
    tierService.getOrgTierConfig = async () => PRO;
    tierService.incrementQuota = async (tq) => { quotaBumps.push(tq); };
    trackerSeriesModule.trackingForContent = async (_ws, c) => ({
      stub: true, prompts: c.trackedPrompts, trackedTrackerId: c.trackedTrackerId,
    });
  });
  afterEach(() => { trackerSeriesModule.trackingForContent = originals.trackingForContent; });

  const req = (extra = {}) => ({
    workspace: { _id: 'ws1', organizationId: 'org1' },
    workspaceRole: 'editor',
    user: { userId: 'u1' },
    body: {},
    params: { contentNumber: '5' },
    ...extra,
  });

  it('creates capped prompt set (primary + 2 fanouts, deduped case-insensitively)', async () => {
    const r = res();
    await trackContentKeyword(req(), r);
    // 'BEST CRM SOFTWARE' dedups against primary; cap 3 → drops 'fourth query'.
    assert.deepEqual(r.body.prompts, ['best crm software', 'crm pricing comparison', 'crm for small business']);
    assert.equal(createdPrompts.length, 3);
    assert.equal(r.body.created, 3);
    assert.equal(r.body.reactivated, 0);
    assert.equal(quotaBumps.length, 3, 'one quota bump per created prompt');
    assert.equal(quotaBumps[0].counterKey, 'aiTrackerPromptsCreated');
    assert.equal(quotaBumps[0].orgId, 'org1');
    assert.equal(createdPrompts[0].createdOnPlan, 'paid');
    // AI Search audit B8: targeted updateOne of the link, never content.save().
    assert.equal(contentWrites.length, 1);
    assert.deepEqual(contentWrites[0].update.$set, { trackedPrompts: r.body.prompts, trackedTrackerId: 't1' });
    // AI Search audit B10 / D7: no per-scan credit estimate, scheduled scans are free.
    assert.ok(!('estimatedCreditsPerScan' in r.body));
    assert.equal(r.body.scheduledScansFree, true);
    assert.equal(r.body.tracking.stub, true);
    assert.equal(r.body.tracking.trackedTrackerId, 't1');
  });

  // Follow-ups can be the raw searches of an AI engine: what gets tracked is a
  // person's question first, whichever conversation it stands in.
  const FOLLOW_UP_CASES = [
    ['health: questions of a later conversation beat raw searches', 'plantar fasciitis',
      [['plantar fasciitis night splint evidence', 'plantar fasciitis recovery time weeks'], ['How long does plantar fasciitis last?', 'Can I run with plantar fasciitis?']],
      ['How long does plantar fasciitis last?', 'Can I run with plantar fasciitis?']],
    ['finance: a question mark beats a question word, which beats a raw search', 'home equity loan',
      [['home equity loan rates 2026', 'how much equity do you need', 'What credit score do I need?']],
      ['What credit score do I need?', 'how much equity do you need']],
    ['home services: one question, then the first raw search fills up', 'gutter cleaning',
      [['gutter cleaning cost per foot', 'gutter guard types'], ['Is gutter cleaning worth it?']],
      ['Is gutter cleaning worth it?', 'gutter cleaning cost per foot']],
    ['no question at all: raw searches in their order, as before', 'hiking boots',
      [['hiking boots waterproof test'], ['hiking boots wide fit', 'hiking boots weight']],
      ['hiking boots waterproof test', 'hiking boots wide fit']],
    ['German: the question word is enough', 'wärmepumpe',
      [['wärmepumpe stromverbrauch kwh', 'wie laut ist eine wärmepumpe'], ['Lohnt sich eine Wärmepumpe im Altbau?']],
      ['Lohnt sich eine Wärmepumpe im Altbau?', 'wie laut ist eine wärmepumpe']],
    ['Thai: question words stand inside the sentence', 'ปลูกมะม่วง',
      [['ปลูกมะม่วง ระยะห่าง เมตร', 'ปลูกมะม่วงกี่ปีถึงออกผล']],
      ['ปลูกมะม่วงกี่ปีถึงออกผล', 'ปลูกมะม่วง ระยะห่าง เมตร']],
    ['Japanese: the full-width question mark counts', '味噌汁',
      [['味噌汁 塩分 グラム', '味噌汁は毎日飲んでも大丈夫？']],
      ['味噌汁は毎日飲んでも大丈夫？', '味噌汁 塩分 グラム']],
    ['a question equal to the keyword is not tracked twice', 'is oat milk healthy?',
      [['oat milk sugar per cup', 'Is Oat Milk Healthy?', 'Does oat milk raise blood sugar?']],
      ['Does oat milk raise blood sugar?', 'oat milk sugar per cup']],
  ];
  for (const [name, keyword, conversations, want] of FOLLOW_UP_CASES) {
    it(`follow-ups, ${name}`, async () => {
      content.targetKeywords = [keyword];
      content.analyzedInputs = { keywords: [keyword] };
      content.aiConversations = conversations.map((c) => ({ fanout_queries: c.map((query) => ({ query })) }));
      const r = res();
      await trackContentKeyword(req(), r);
      assert.deepEqual(r.body.prompts, [keyword, ...want]);
      assert.equal(createdPrompts.length, 3, 'same number of prompts as before');
    });
  }

  it('follow-ups: broken rows and too long texts are passed over', async () => {
    content.aiConversations = [null, {}, { fanout_queries: [null, { query: '  ' }, { query: `${'x'.repeat(500)}?` }, { query: ' Which CRM is easiest? ' }] }];
    const r = res();
    await trackContentKeyword(req(), r);
    assert.deepEqual(r.body.prompts, ['best crm software', 'Which CRM is easiest?']);
  });

  it('kicks an idle tracker so the cron picks it up', async () => {
    await trackContentKeyword(req(), res());
    assert.ok(trackerKick.nextScanAt instanceof Date);
    assert.equal(trackerKick.scanStatus, 'ready');
  });

  it('does not touch scanStatus of a non-idle tracker', async () => {
    tracker = { _id: 't1', scanStatus: 'ready', nextScanAt: new Date() };
    await trackContentKeyword(req(), res());
    assert.ok(trackerKick.nextScanAt instanceof Date);
    assert.equal(trackerKick.scanStatus, undefined);
  });

  it('idempotent: a healthy link mutates nothing and bumps no quota', async () => {
    content.trackedPrompts = ['best crm software'];
    content.trackedTrackerId = 't1';
    tracker = { _id: 't1', scanStatus: 'ready', nextScanAt: new Date() };
    AiTrackerPrompt.find = () => q([{ _id: 'p1', prompt: 'best crm software', active: true }]);
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.body.alreadyTracking, true);
    assert.equal(r.body.created, 0);
    assert.equal(r.body.reactivated, 0);
    assert.equal(createdPrompts.length, 0);
    assert.equal(quotaBumps.length, 0);
    assert.equal(contentWrites.length, 0);
    assert.equal(trackerKick, null);
    assert.equal(usageCountCalls, 0, 'no quota lookup on a no-op');
  });

  it('B2: a deleted tracked prompt is re-created (same prompt set), not reported as already tracking', async () => {
    content.trackedPrompts = ['best crm software'];
    content.trackedTrackerId = 't1';
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.alreadyTracking, undefined);
    assert.deepEqual(r.body.prompts, ['best crm software'], 'keyword unchanged keeps the current set');
    assert.equal(r.body.created, 1);
    assert.equal(quotaBumps.length, 1);
    assert.equal(contentWrites.length, 1);
  });

  it('B2: a paused prompt is reactivated, no quota spent', async () => {
    content.trackedPrompts = ['best crm software'];
    content.trackedTrackerId = 't1';
    tracker = { _id: 't1', scanStatus: 'ready', nextScanAt: new Date() };
    AiTrackerPrompt.find = () => q([{ _id: 'p1', prompt: 'Best CRM Software', active: false }]);
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.body.reactivated, 1);
    assert.equal(r.body.created, 0);
    assert.equal(reactivateCalls.length, 1);
    assert.deepEqual(reactivateCalls[0].filter._id.$in, ['p1']);
    // px/SPEC.md T1: a reactivation also clears a plan pause.
    assert.deepEqual(reactivateCalls[0].update.$set, { active: true, pausedBy: null, pausedAt: null });
    assert.equal(quotaBumps.length, 0);
    assert.ok(trackerKick.nextScanAt instanceof Date, 'reactivation kicks the scheduler');
  });

  it('B2: a locked prompt is linked but reported, not reactivated', async () => {
    content.trackedPrompts = ['best crm software'];
    content.trackedTrackerId = 't1';
    tracker = { _id: 't1', scanStatus: 'ready', nextScanAt: new Date() };
    AiTrackerPrompt.find = () => q([{ _id: 'p1', prompt: 'best crm software', active: false, locked: true }]);
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body.lockedPrompts, ['best crm software']);
    assert.equal(r.body.reactivated, 0);
    assert.equal(reactivateCalls.length, 0);
    // AI Search re-trace N-B3: a locked-only problem is reported as it is,
    // without creating, relinking or kicking anything (no Track again loop).
    assert.equal(r.body.alreadyTracking, true);
    assert.equal(createdPrompts.length, 0);
    assert.equal(contentWrites.length, 0);
    assert.equal(trackerKick, null);
  });

  // AI Search re-trace N-B2: the stored fanouts belong to the old keyword.
  it('N-B2: a keyword changed since the analysis tracks the primary keyword only', async () => {
    content.analyzedInputs = { keywords: ['old keyword'] };
    content.trackedPrompts = ['old keyword'];
    content.trackedTrackerId = 't1';
    const r = res();
    await trackContentKeyword(req(), r);
    assert.deepEqual(r.body.prompts, ['best crm software']);
    assert.equal(createdPrompts.length, 1);
    assert.equal(quotaBumps.length, 1);
  });

  it('B2: per-monitor cap applies to reactivations too', async () => {
    content.trackedPrompts = ['best crm software'];
    content.trackedTrackerId = 't1';
    AiTrackerPrompt.find = () => q([{ _id: 'p1', prompt: 'best crm software', active: false }]);
    tierService.getOrgTierConfig = async () => ({ tier: 'standard', config: { maxAiTrackerPromptsPerMonitor: 5 } });
    AiTrackerPrompt.countDocuments = async () => 5;
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 429);
    assert.equal(r.body.code, 'PROMPT_CAP_REACHED');
    assert.equal(reactivateCalls.length, 0);
  });

  it('B2: a changed keyword rebuilds the prompt set from the new keyword', async () => {
    content.trackedPrompts = ['old keyword'];
    content.trackedTrackerId = 't1';
    const r = res();
    await trackContentKeyword(req(), r);
    assert.deepEqual(r.body.prompts, ['best crm software', 'crm pricing comparison', 'crm for small business']);
    assert.deepEqual(contentWrites[0].update.$set.trackedPrompts, r.body.prompts);
  });

  it('B2: a deleted linked monitor falls back to the workspace monitor and relinks', async () => {
    content.trackedPrompts = ['best crm software'];
    content.trackedTrackerId = 'tGone';
    AiTracker.findOne = (filter) => q(filter._id ? null : { _id: 't2', scanStatus: 'ready', nextScanAt: new Date() });
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 200);
    assert.equal(contentWrites[0].update.$set.trackedTrackerId, 't2');
    assert.equal(createdPrompts[0].trackerId, 't2');
  });

  it('set semantics: prompts already on the tracker are not recreated', async () => {
    AiTrackerPrompt.find = () => q([{ _id: 'p1', prompt: 'Best CRM Software', active: true }]);
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.body.created, 2, 'primary already exists on tracker');
    assert.deepEqual(createdPrompts.map((p) => p.prompt), ['crm pricing comparison', 'crm for small business']);
    // Content still links all 3 (including the pre-existing one).
    assert.equal(r.body.prompts.length, 3);
  });

  it('B7: at the monthly limit, a call that creates nothing still succeeds', async () => {
    used = 25; // limit 25
    content.targetKeywords = ['best crm software'];
    content.aiConversations = [];
    AiTrackerPrompt.find = () => q([{ _id: 'p1', prompt: 'best crm software', active: true }]);
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.created, 0);
    assert.equal(usageCountCalls, 0, 'quota not consulted when nothing is created');
    assert.equal(contentWrites.length, 1, 'link written');
  });

  it('monthly quota guard: batch would exceed limit → 429, nothing created', async () => {
    used = 23; // 23 + 3 > 25
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 429);
    assert.equal(r.body.code, 'QUOTA_EXCEEDED');
    assert.equal(r.body.quota.requested, 3);
    assert.equal(createdPrompts.length, 0);
    assert.equal(quotaBumps.length, 0);
    assert.equal(contentWrites.length, 0);
  });

  it('monthly quota guard: batch exactly reaches limit → allowed', async () => {
    used = 22;
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 200);
    assert.equal(createdPrompts.length, 3);
  });

  it('B7: Phase 17 workspace ceiling is checked for the whole batch', async () => {
    workspaceQuotaService.resolveWorkspacePlanLimits = async () => ({ maxAiTrackerPromptsPerMonth: 10 });
    WorkspaceUsageTracker.getCount = async () => 9; // 9 + 3 > 10
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 429);
    assert.equal(r.body.quota.scope, 'workspace');
    assert.equal(createdPrompts.length, 0);
  });

  it('B7: under the workspace ceiling, each bump also counts the workspace', async () => {
    workspaceQuotaService.resolveWorkspacePlanLimits = async () => ({ maxAiTrackerPromptsPerMonth: 10 });
    WorkspaceUsageTracker.getCount = async () => 2;
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 200);
    assert.equal(quotaBumps.length, 3);
    assert.equal(quotaBumps[0].workspaceId, 'ws1');
  });

  it('per-monitor cap → 429 PROMPT_CAP_REACHED, nothing created', async () => {
    tierService.getOrgTierConfig = async () => ({ tier: 'starter', config: { maxAiTrackerPromptsPerMonitor: 2 } });
    AiTrackerPrompt.countDocuments = async () => 1; // 1 active + 3 new > 2
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 429);
    assert.equal(r.body.code, 'PROMPT_CAP_REACHED');
    assert.equal(createdPrompts.length, 0);
    assert.equal(quotaBumps.length, 0);
  });

  it('B8: a duplicate-key create counts as already existing (no quota bump)', async () => {
    AiTrackerPrompt.create = async (doc) => {
      if (doc.prompt === 'crm pricing comparison') { const e = new Error('E11000 duplicate key'); e.code = 11000; throw e; }
      createdPrompts.push(doc); return doc;
    };
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.created, 2);
    assert.equal(quotaBumps.length, 2);
    assert.equal(r.body.prompts.length, 3, 'the concurrent prompt is still linked');
  });

  it('B8: any other create error → 500 and the link is not written', async () => {
    AiTrackerPrompt.create = async () => { throw new Error('validation failed'); };
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 500);
    assert.equal(contentWrites.length, 0);
  });

  it('D5: org-less workspace → 403 TRACKING_REQUIRES_PAID_PLAN before any write', async () => {
    const r = res();
    await trackContentKeyword(req({ workspace: { _id: 'ws1', organizationId: null } }), r);
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.code, 'TRACKING_REQUIRES_PAID_PLAN');
    assert.equal(createdPrompts.length, 0);
    assert.equal(contentWrites.length, 0);
  });

  it('D5: Free-tier org → 403 TRACKING_REQUIRES_PAID_PLAN, even when already tracked', async () => {
    tierService.getOrgTierConfig = async () => ({ tier: 'free', config: { maxAiTrackerPromptsPerMonth: 5 } });
    content.trackedPrompts = ['best crm software'];
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.code, 'TRACKING_REQUIRES_PAID_PLAN');
    assert.equal(createdPrompts.length, 0);
    assert.equal(trackerKick, null);
  });

  it('D6: no tracker + editor → 409 TRACKER_SETUP_REQUIRED needsAdmin, no monitor created', async () => {
    tracker = null;
    AiTracker.create = async (doc) => { createdTrackers.push(doc); return { _id: 'tNew', scanStatus: 'idle' }; };
    Site.findOne = () => q({ url: 'https://www.example.com/blog' });
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'TRACKER_SETUP_REQUIRED');
    assert.equal(r.body.needsAdmin, true);
    assert.equal(createdTrackers.length, 0);
    assert.equal(createdPrompts.length, 0);
  });

  it('no tracker + admin + site with URL → creates a monitor from the site domain', async () => {
    tracker = null;
    Site.findOne = () => q({ url: 'https://www.example.com/blog' });
    tierService.getOrgTierConfig = async () => ({ tier: 'standard', config: { ...PRO.config, maxAiTrackerPlatforms: 2, maxAiTrackerMonitors: 1 } });
    AiTracker.create = async (doc) => { createdTrackers.push(doc); return { _id: 'tNew', scanStatus: 'idle', nextScanAt: null }; };
    const r = res();
    await trackContentKeyword(req({ workspaceRole: 'admin' }), r);
    assert.equal(r.statusCode, 200);
    assert.equal(createdTrackers.length, 1);
    assert.equal(createdTrackers[0].domain, 'example.com', 'www stripped');
    assert.equal(createdTrackers[0].name, 'example.com');
    assert.deepEqual(createdTrackers[0].defaultModels, ['chatgpt', 'gemini'], 'engines clamped to the tier like setup');
    assert.equal(r.body.created, 3);
    assert.equal(contentWrites[0].update.$set.trackedTrackerId, 'tNew');
  });

  it('no tracker + admin + monitor cap reached → 429, nothing created', async () => {
    tracker = null;
    Site.findOne = () => q({ url: 'https://example.com' });
    tierService.getOrgTierConfig = async () => ({ tier: 'standard', config: { ...PRO.config, maxAiTrackerMonitors: 0 } });
    AiTracker.create = async (doc) => { createdTrackers.push(doc); return { _id: 'tNew' }; };
    const r = res();
    await trackContentKeyword(req({ workspaceRole: 'owner' }), r);
    assert.equal(r.statusCode, 429);
    assert.equal(createdTrackers.length, 0);
  });

  it('no tracker + admin + no site → 409 TRACKER_SETUP_REQUIRED (needsAdmin false)', async () => {
    tracker = null;
    Site.findOne = () => q(null);
    const r = res();
    await trackContentKeyword(req({ workspaceRole: 'admin' }), r);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'TRACKER_SETUP_REQUIRED');
    assert.equal(r.body.needsAdmin, false);
    assert.equal(createdPrompts.length, 0);
  });

  it('no tracker + admin + invalid site URL → 409, setup domain rule applies', async () => {
    tracker = null;
    Site.findOne = () => q({ url: 'http://localhost:3000' });
    const r = res();
    await trackContentKeyword(req({ workspaceRole: 'admin' }), r);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.needsAdmin, false);
  });

  it('no target keyword → 400 NO_KEYWORD', async () => {
    content.targetKeywords = [];
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 400);
    assert.equal(r.body.code, 'NO_KEYWORD');
  });

  it('content not found → 404', async () => {
    Content.findByNumber = () => q(null);
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 404);
  });

  it('locked content → 403', async () => {
    content.locked = true;
    const r = res();
    await trackContentKeyword(req(), r);
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.locked, true);
    assert.equal(contentWrites.length, 0);
  });
});

describe('untrackContentKeyword', () => {
  let content; let contentWrites;
  beforeEach(() => {
    contentWrites = [];
    content = { _id: 'c1', locked: false };
    Content.findByNumber = () => q(content);
    Content.updateOne = async (filter, update) => { contentWrites.push({ filter, update }); return {}; };
  });
  const req = () => ({ workspace: { _id: 'ws1', organizationId: null }, params: { contentNumber: '5' } });

  it('clears the link with one updateOne, even without a paid plan', async () => {
    const r = res();
    await untrackContentKeyword(req(), r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body, { enabled: false });
    assert.equal(contentWrites.length, 1);
    assert.deepEqual(contentWrites[0].filter, { _id: 'c1', workspaceId: 'ws1' });
    assert.deepEqual(contentWrites[0].update.$set, { trackedPrompts: [], trackedTrackerId: null });
  });

  it('locked content → 403, nothing written', async () => {
    content.locked = true;
    const r = res();
    await untrackContentKeyword(req(), r);
    assert.equal(r.statusCode, 403);
    assert.equal(contentWrites.length, 0);
  });

  it('content not found → 404', async () => {
    Content.findByNumber = () => q(null);
    const r = res();
    await untrackContentKeyword(req(), r);
    assert.equal(r.statusCode, 404);
  });
});

// AI Search audit C4/C5: getBenchmark spreads trackerSeriesService's
// trackingForContent and always carries trackingEligibility. The helpers are
// stubbed here (the real eligibility reads a feature flag, which waits on a DB).
describe('getBenchmark tracking key (additive)', () => {
  const { getBenchmark } = require('../src/controllers/analysisController');
  const trackerSeries = require('../src/services/trackerSeriesService');
  const real = { forContent: trackerSeries.trackingForContent, eligibility: trackerSeries.trackingEligibility };
  let seen;

  const baseContent = {
    _id: 'c1', workspaceId: 'ws1', targetKeywords: ['best crm'], trackedTrackerId: null,
    analysisStatus: 'ready', analysisError: '', analyzedAt: new Date(),
    benchmark: {}, competitors: [], relatedSearches: [], peopleAlsoAsk: [],
    keywordVolumes: [], competitorPages: [], aiConversations: [], analysisWarnings: [],
  };
  const TRACKING = {
    enabled: true, prompts: ['best crm'], lastScanAt: new Date('2026-07-01T12:00:00Z'),
    series: [{ date: '2026-07-01', mentioned: true, cited: false, position: 5 }],
    state: 'active', missingPrompts: [], frequency: 'Weekly', scheduledScansFree: true,
  };
  const call = async () => {
    const r = res();
    await getBenchmark({ workspace: { _id: 'ws1' }, workspaceRole: 'editor', params: { contentNumber: '5' } }, r);
    return r;
  };

  beforeEach(() => {
    seen = {};
    trackerSeries.trackingForContent = async (workspace, content) => {
      seen.forContent = { workspace, content };
      return Array.isArray(content.trackedPrompts) && content.trackedPrompts.length > 0 ? TRACKING : undefined;
    };
    trackerSeries.trackingEligibility = async (workspace, role) => {
      seen.eligibility = { workspace, role };
      return { allowed: false, code: 'paid_plan_required' };
    };
  });
  after(() => {
    trackerSeries.trackingForContent = real.forContent;
    trackerSeries.trackingEligibility = real.eligibility;
  });

  it('untracked content → NO tracking key, but trackingEligibility is always there', async () => {
    Content.findByNumber = async () => ({ ...baseContent, trackedPrompts: [] });
    const r = await call();
    assert.ok(!('tracking' in r.body), 'tracking key must be absent when not tracking');
    assert.deepEqual(r.body.trackingEligibility, { allowed: false, code: 'paid_plan_required' });
    assert.equal(seen.eligibility.role, 'editor');
    assert.equal(seen.eligibility.workspace._id, 'ws1');
  });

  it('tracked content → the C5 tracking object, built from the projected row', async () => {
    let projection;
    Content.findByNumber = async (_ws, _n, p) => { projection = p; return { ...baseContent, trackedPrompts: ['best crm'] }; };
    const r = await call();
    assert.deepEqual(r.body.tracking, TRACKING);
    assert.equal(seen.forContent.content._id, 'c1');
    // B14: a projected read that never loads the body or its history.
    for (const heavy of ['-blocks', '-versions', '-comments', '-audits']) assert.ok(projection.includes(heavy), heavy);
  });

  // AI Search re-trace B5: aiFormatData (cited sources, citation formats)
  // comes from the same AI search sample as the answers, so it is withheld
  // with them.
  it('B5: outdated, or a run for other inputs, withholds aiFormatData with the AI answers', async () => {
    const analysed = {
      ...baseContent, trackedPrompts: [],
      analyzedInputs: { keywords: ['best crm'], country: '', language: 'en', contentType: '' },
      aiConversations: [{ engine: 'chatgpt', prompt: 'q', answer: 'a' }],
      aiFormatData: { partial: true, citationAppearance: [{ domain: 'x.com' }] },
    };
    Content.findByNumber = async () => analysed;
    assert.deepEqual((await call()).body.aiFormatData, analysed.aiFormatData, 'same inputs: served');
    for (const row of [
      { ...analysed, targetKeywords: ['project tools'] },
      { ...analysed, targetKeywords: ['project tools'], analysisStatus: 'analyzing' },
    ]) {
      Content.findByNumber = async () => row;
      const r = await call();
      assert.equal(r.body.aiFormatData, null, row.analysisStatus);
      assert.deepEqual(r.body.aiConversations, []);
    }
  });

  it('helper failures degrade, never break the benchmark', async () => {
    Content.findByNumber = async () => ({ ...baseContent, trackedPrompts: ['best crm'] });
    trackerSeries.trackingForContent = async () => { throw new Error('scan db down'); };
    trackerSeries.trackingEligibility = async () => { throw new Error('flag db down'); };
    const r = await call();
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.tracking.enabled, true);
    assert.deepEqual(r.body.tracking.series, []);
    assert.deepEqual(r.body.trackingEligibility, { allowed: false, code: 'feature_unavailable' });
  });
});

describe('getScanSeriesForPrompts', () => {
  const day = (n) => new Date(Date.UTC(2026, 6, n, 12)); // July n, 2026
  let trackerFilter; let scanSelect;

  beforeEach(() => {
    trackerFilter = null;
    scanSelect = null;
    AiTracker.find = (filter) => { trackerFilter = filter; return q([{ _id: 't1' }]); };
  });

  function mockScans(scans) {
    AiTrackerScan.find = () => q(scans, (p) => { scanSelect = p; });
  }

  it('aggregates per day: any-mentioned, any-cited, min-position', async () => {
    mockScans([
      {
        completedAt: day(1),
        results: [
          { prompt: 'best crm software', platforms: [{ platform: 'chatgpt', mentioned: true, cited: false, position: 4 }] },
          { prompt: 'crm pricing', platforms: [{ platform: 'gemini', mentioned: false, cited: true, position: 2 }] },
          { prompt: 'unrelated prompt', platforms: [{ platform: 'chatgpt', mentioned: true, cited: true, position: 1 }] },
        ],
      },
      {
        completedAt: day(3),
        results: [
          { prompt: 'Best CRM Software', platforms: [{ platform: 'chatgpt', mentioned: false, cited: false, position: null }] },
        ],
      },
    ]);
    const { series, lastScanAt } = await getScanSeriesForPrompts('ws1', ['best crm software', 'crm pricing'], 30);
    assert.equal(series.length, 2);
    assert.deepEqual(series[0], { date: '2026-07-01', mentioned: true, cited: true, position: 2 });
    assert.deepEqual(series[1], { date: '2026-07-03', mentioned: false, cited: false, position: null });
    assert.equal(lastScanAt.getTime(), day(3).getTime());
  });

  it('two scans same day merge into one point', async () => {
    mockScans([
      { completedAt: day(2), results: [{ prompt: 'k', platforms: [{ mentioned: true, cited: false, position: 7 }] }] },
      { completedAt: new Date(Date.UTC(2026, 6, 2, 18)), results: [{ prompt: 'k', platforms: [{ mentioned: false, cited: true, position: 3 }] }] },
    ]);
    const { series } = await getScanSeriesForPrompts('ws1', ['k'], 30);
    assert.equal(series.length, 1);
    assert.deepEqual(series[0], { date: '2026-07-02', mentioned: true, cited: true, position: 3 });
  });

  it('empty scans → empty series; no trackers → empty series', async () => {
    mockScans([]);
    assert.deepEqual(await getScanSeriesForPrompts('ws1', ['k'], 30), { series: [], lastScanAt: null });
    AiTracker.find = () => q([]);
    assert.deepEqual(await getScanSeriesForPrompts('ws1', ['k'], 30), { series: [], lastScanAt: null });
    assert.deepEqual(await getScanSeriesForPrompts('ws1', [], 30), { series: [], lastScanAt: null });
  });

  it('B11: errored platforms are skipped; an all-error day is a gap, not "not visible"', async () => {
    mockScans([
      { completedAt: day(1), results: [{ prompt: 'k', platforms: [{ mentioned: true, cited: false, position: 5 }] }] },
      { completedAt: day(2), results: [{ prompt: 'k', platforms: [{ error: true, mentioned: false }, { error: true }] }] },
      { completedAt: day(3), results: [{ prompt: 'k', platforms: [{ error: true, position: 1 }, { mentioned: false, cited: true, position: 6 }] }] },
    ]);
    const { series, lastScanAt } = await getScanSeriesForPrompts('ws1', ['k'], 30);
    assert.deepEqual(series.map((s) => s.date), ['2026-07-01', '2026-07-03'], 'day 2 is a gap');
    assert.deepEqual(series[1], { date: '2026-07-03', mentioned: false, cited: true, position: 6 }, 'errored position ignored');
    assert.equal(lastScanAt.getTime(), day(3).getTime());
  });

  it('B4: projects only the series fields (never aiResponse)', async () => {
    mockScans([]);
    await getScanSeriesForPrompts('ws1', ['k'], 30);
    // results.platforms.noAnswer: Google surfaces (skipped like an error).
    // results.platforms.carried: Tracker 2.0 (a result with only carried answers is no delivery).
    assert.deepEqual(Object.keys(scanSelect).sort(), [
      'completedAt', 'results.platforms.carried', 'results.platforms.cited', 'results.platforms.error', 'results.platforms.mentioned',
      'results.platforms.noAnswer', 'results.platforms.position', 'results.prompt', 'trackerId',
    ]);
  });

  it('Google surfaces: a noAnswer result is skipped like an error; an all-noAnswer day is a gap', async () => {
    mockScans([
      { completedAt: day(1), results: [{ prompt: 'k', platforms: [{ platformId: 'ai_overview', noAnswer: true, mentioned: false }] }] },
      { completedAt: day(2), results: [{ prompt: 'k', platforms: [
        { platformId: 'ai_overview', noAnswer: true, mentioned: false, position: 1 },
        { platformId: 'chatgpt', mentioned: true, cited: false, position: 4 },
      ] }] },
    ]);
    const { series, lastScanAt } = await getScanSeriesForPrompts('ws1', ['k'], 30);
    assert.deepEqual(series, [{ date: '2026-07-02', mentioned: true, cited: false, position: 4 }]);
    assert.equal(lastScanAt.getTime(), day(2).getTime());
  });

  it('B11: a linked tracker reads only that monitor (workspace-scoped); legacy reads all', async () => {
    mockScans([]);
    await getScanSeriesForPrompts('ws1', ['k'], 30, { trackerId: 't9' });
    assert.deepEqual(trackerFilter, { _id: 't9', workspaceId: 'ws1' });
    await getScanSeriesForPrompts('ws1', ['k'], 30);
    assert.deepEqual(trackerFilter, { workspaceId: 'ws1' });
  });
});

describe('trackingForContent (C5)', () => {
  const day = (n) => new Date(Date.UTC(2026, 6, n, 12));
  let trackerFilter; let promptDocs; let scans;
  const ws = { _id: 'ws1', organizationId: 'org1' };
  const base = () => ({
    _id: 'c1', workspaceId: 'ws1', targetKeywords: ['best crm'], trackedPrompts: ['best crm', 'crm pricing'], trackedTrackerId: 't1',
  });

  beforeEach(() => {
    trackerFilter = null;
    promptDocs = [{ prompt: 'Best CRM', active: true }, { prompt: 'crm pricing', active: true }];
    scans = [{ completedAt: day(1), results: [{ prompt: 'best crm', platforms: [{ mentioned: true, cited: false, position: 3 }] }] }];
    tierService.getOrgTierConfig = async () => PRO;
    AiTracker.find = (filter) => { trackerFilter = filter; return q([{ _id: 't1' }]); };
    AiTrackerPrompt.find = () => q(promptDocs);
    AiTrackerScan.find = () => q(scans);
  });

  it('untracked content → undefined', async () => {
    assert.equal(await trackingForContent(ws, { ...base(), trackedPrompts: [] }), undefined);
  });

  it('healthy link with data → active, full C5 shape', async () => {
    const t = await trackingForContent(ws, base());
    assert.equal(t.enabled, true);
    assert.equal(t.state, 'active');
    assert.deepEqual(t.missingPrompts, []);
    assert.deepEqual(t.lockedPrompts, []); // C5 addition (N-B3)
    assert.equal(t.series.length, 1);
    assert.equal(t.lastScanAt.getTime(), day(1).getTime());
    assert.equal(t.frequency, 'Weekly');
    assert.equal(t.scheduledScansFree, true);
    assert.deepEqual(trackerFilter, { _id: 't1', workspaceId: 'ws1' }, 'linked monitor only');
  });

  it('no usable scan yet → awaiting_first_scan', async () => {
    scans = [];
    const t = await trackingForContent(ws, base());
    assert.equal(t.state, 'awaiting_first_scan');
  });

  it('no org or Free tier → paused_plan (history still served)', async () => {
    const t1 = await trackingForContent({ _id: 'ws1', organizationId: null }, base());
    assert.equal(t1.state, 'paused_plan');
    assert.equal(t1.series.length, 1);
    tierService.getOrgTierConfig = async () => ({ tier: 'free', config: {} });
    const t2 = await trackingForContent(ws, base());
    assert.equal(t2.state, 'paused_plan');
  });

  it('primary keyword changed → keyword_changed', async () => {
    const t = await trackingForContent(ws, { ...base(), targetKeywords: ['  Project Tools '] });
    assert.equal(t.state, 'keyword_changed');
  });

  it('deleted or paused prompts → prompts_missing with the list', async () => {
    promptDocs = [{ prompt: 'best crm', active: false }];
    const t = await trackingForContent(ws, base());
    assert.equal(t.state, 'prompts_missing');
    assert.deepEqual(t.missingPrompts, ['best crm', 'crm pricing']);
    assert.deepEqual(t.lockedPrompts, []);
  });

  // AI Search re-trace N-B3: a prompt locked by a downgrade is not "removed".
  it('locked prompts → prompts_locked with their own list, not in missingPrompts', async () => {
    promptDocs = [{ prompt: 'best crm', active: true }, { prompt: 'crm pricing', locked: true }];
    const t = await trackingForContent(ws, base());
    assert.equal(t.state, 'prompts_locked');
    assert.deepEqual(t.lockedPrompts, ['crm pricing']);
    assert.deepEqual(t.missingPrompts, []);
    // Precedence: prompts_locked before prompts_missing, after keyword_changed.
    promptDocs = [{ prompt: 'crm pricing', locked: true }];
    const t2 = await trackingForContent(ws, base());
    assert.equal(t2.state, 'prompts_locked');
    assert.deepEqual(t2.missingPrompts, ['best crm']);
    const t3 = await trackingForContent(ws, { ...base(), targetKeywords: ['other'] });
    assert.equal(t3.state, 'keyword_changed');
  });

  it('linked monitor deleted → every prompt missing, empty series', async () => {
    AiTracker.find = () => q([]);
    const t = await trackingForContent(ws, base());
    assert.equal(t.state, 'prompts_missing');
    assert.deepEqual(t.missingPrompts, ['best crm', 'crm pricing']);
    assert.deepEqual(t.series, []);
  });

  it('legacy row without trackedTrackerId reads every workspace monitor', async () => {
    await trackingForContent(ws, { ...base(), trackedTrackerId: undefined });
    assert.deepEqual(trackerFilter, { workspaceId: 'ws1' });
  });

  it('a lookup error degrades to an empty series instead of throwing', async () => {
    AiTracker.find = () => { throw new Error('db down'); };
    const t = await trackingForContent(ws, base());
    assert.equal(t.enabled, true);
    assert.deepEqual(t.series, []);
    assert.equal(t.lastScanAt, null);
  });
});

describe('trackingEligibility (C5)', () => {
  let hasTracker; let site;
  const ws = { _id: 'ws1', organizationId: 'org1' };
  beforeEach(() => {
    hasTracker = true;
    site = { url: 'https://www.example.com' };
    flagService.isFlagLive = async () => true;
    tierService.getOrgTierConfig = async () => PRO;
    AiTracker.exists = async () => (hasTracker ? { _id: 't1' } : null);
    Site.findOne = () => q(site);
  });

  it('flag off → feature_unavailable', async () => {
    flagService.isFlagLive = async () => false;
    assert.deepEqual(await trackingEligibility(ws, 'owner'), { allowed: false, code: 'feature_unavailable' });
  });

  it('no org or Free tier → paid_plan_required (D5)', async () => {
    assert.deepEqual(await trackingEligibility({ _id: 'ws1' }, 'owner'), { allowed: false, code: 'paid_plan_required' });
    tierService.getOrgTierConfig = async () => ({ tier: 'free', config: {} });
    assert.deepEqual(await trackingEligibility(ws, 'owner'), { allowed: false, code: 'paid_plan_required' });
  });

  it('editor with a monitor → allowed', async () => {
    assert.deepEqual(await trackingEligibility(ws, 'editor'), { allowed: true, code: null });
  });

  it('viewer → needs_admin (cannot manage prompts)', async () => {
    assert.deepEqual(await trackingEligibility(ws, 'viewer'), { allowed: false, code: 'needs_admin' });
  });

  it('no monitor: editor → needs_admin (D6); admin with a site → allowed; admin without → tracker_setup_required', async () => {
    hasTracker = false;
    assert.deepEqual(await trackingEligibility(ws, 'editor'), { allowed: false, code: 'needs_admin' });
    assert.deepEqual(await trackingEligibility(ws, 'admin'), { allowed: true, code: null });
    site = null;
    assert.deepEqual(await trackingEligibility(ws, 'admin'), { allowed: false, code: 'tracker_setup_required' });
  });
});
