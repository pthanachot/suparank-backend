/**
 * Search Clusters platform (kc/SPEC-v3.md): model + runner + controller
 * against a real Mongo replica set (creditService.preDeduct runs transactions).
 *
 * The stage modules (gather, group, demand, evidence, derive) are injected
 * through runner.__test.setDeps, so these tests pin the platform (claim,
 * fencing, heartbeat, sweep, hold -> settle | refund, validation, tenancy,
 * the four input scenarios, the aiCheck price and its partial settle) and not
 * the stages' internals. The last describe runs the REAL enrich, evidence and
 * derive modules once, with global fetch stubbed (no vendor is ever called).
 *
 * Ledger rule after every outcome: balance before - balance after === the
 * credits settled, and no credit transaction is left pending.
 *
 * Run: node --test tests/aiSearchClusters/platform-runner-controller.test.js
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

// Credit retries without the 2 s / 10 s backoff.
process.env.CREDIT_RETRY_BACKOFF_MS = '0';

const db = require('../aiTracker/helpers/db');
const ledger = require('../aiTracker/helpers/ledger');
const { seedWorld, seedTierConfigs, makeRes } = require('../keywords/helpers/world');

const AiSearchClusterRun = require('../../src/models/AiSearchClusterRun');
const CreditTransaction = require('../../src/models/CreditTransaction');
const Site = require('../../src/models/Site');
const KeywordResearchHistory = require('../../src/models/KeywordResearchHistory');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const tierService = require('../../src/services/tierService');
const creditService = require('../../src/services/creditService');
const { resolveCredits } = require('../../src/config/creditRules');
const runner = require('../../src/services/aiSearchClusters/runner');
const controller = require('../../src/controllers/aiSearchClusterController');
const AiTracker = require('../../src/models/AiTracker');
const Organization = require('../../src/models/Organization');
const Subscription = require('../../src/models/Subscription');
const orgTeardown = require('../../src/services/orgTeardown');
const auditService = require('../../src/services/auditService');

const PRICE = 15;
const CHECK_PRICE = 5;

// ─── Stub stages ────────────────────────────────────────────────────────────

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const trackedItem = (i, { cited = true, measured = true } = {}) => ({
  promptId: `p${i}`,
  trackerId: 't1',
  prompt: `tracked prompt ${i}`,
  engine: measured ? 'chatgpt' : null,
  cited: measured ? cited : null,
  mentioned: measured ? cited : null,
  answeredAt: measured ? '2026-12-18T10:00:00.000Z' : null,
  fanoutQueries: [],
  evidence: measured ? {
    status: 'ok',
    source: 'tracker',
    engine: 'chatgpt',
    prompt: `tracked prompt ${i}`,
    citations: [{ url: 'https://acme-test.com/a', domain: 'acme-test.com' }],
    brandCited: cited,
    brandMentioned: cited,
    aiSearches: ['tracked search'],
    checkedAt: '2026-12-18T10:00:00.000Z',
  } : null,
});

/**
 * Grouped clusters as group.js returns them: v2 fields plus keywords and
 * tracked. `tracked` maps a cluster index to its tracked items.
 */
function fixtureClusters(n = 5, { withKeywords = true, tracked = {} } = {}) {
  return Array.from({ length: n }, (_, i) => ({
    id: `c${i + 1}`,
    name: `Cluster ${i + 1}`,
    summary: `Who asks about part ${i + 1}.`,
    keyword: `crm part ${i + 1}`,
    keywordVolume: null,
    intent: i === 2 ? 'commercial' : 'informational',
    stage: i === 2 ? 'compare' : 'learn',
    isPillar: i === 0,
    prompts: [`what is crm part ${i + 1}`, `how does crm part ${i + 1} work`, `is crm part ${i + 1} worth it`],
    fanout: [{ query: `crm part ${i + 1} guide`, volume: null }, `crm part ${i + 1} cost`],
    page: { format: 'guide', title: `CRM part ${i + 1}: the guide`, mustCover: ['price', 'setup', 'limits'] },
    keywords: withKeywords
      ? [
        { keyword: `crm part ${i + 1}`, volume: 1000 - i * 100, difficulty: 30 + i, intent: 'informational', cpc: 1.5, source: 'google' },
        { keyword: `best crm part ${i + 1}`, volume: 200, difficulty: 40, intent: 'commercial', cpc: 3, source: 'google' },
        { keyword: `what is crm part ${i + 1}?`, volume: null, difficulty: null, intent: null, cpc: null, source: 'question' },
      ]
      : [],
    tracked: tracked[i] || [],
    evidence: null,
    demand: null,
  }));
}

const calls = { gather: [], group: [], enrich: [], check: [] };
let gatherImpl;
let groupImpl;
let enrichImpl;
let checkImpl;
let checkAvailable;
// v2 name some older tests still set; the v3 runner has no engine pick.
// eslint-disable-next-line no-unused-vars
let engineId;

/** Enrich stub: main keyword metrics from the keyword rows; fan-out unknown. */
function simpleEnrich(clusters) {
  return clusters.map((c) => {
    const main = (c.keywords || []).find((k) => k.keyword === c.keyword) || null;
    const known = (c.keywords || []).filter((k) => k.volume != null);
    return {
      ...c,
      keywordVolume: main ? main.volume : null,
      difficulty: main ? main.difficulty : null,
      intentMix: known.length ? { informational: 0.8, commercial: 0.2, transactional: 0, navigational: 0 } : null,
      demand: known.length ? known.reduce((s, k) => s + k.volume, 0) : null,
    };
  });
}

const stubs = {
  gather: {
    gatherInputs: (args) => {
      calls.gather.push(args);
      return gatherImpl(args);
    },
  },
  group: {
    groupClusters: (args) => {
      calls.group.push(args);
      return groupImpl(args);
    },
  },
  evidence: {
    aiCheckAvailable: () => checkAvailable,
    marketFor: (code) => ({ country: code }),
    checkClusters: (args) => {
      calls.check.push(args);
      return checkImpl(args);
    },
  },
  demand: {
    enrichClusters: (args) => {
      calls.enrich.push(args);
      return enrichImpl(args);
    },
    applyEnrich: (clusters) => clusters,
  },
  // A thin view: echoes what the controller handed it, so the tests can
  // check no private field (runToken, creditTxId) ever reaches the view.
  derive: {
    deriveRunView: (r) => ({
      id: String(r._id),
      status: r.status,
      stage: r.stage,
      topic: r.topic,
      countryCode: r.countryCode,
      countryName: r.countryName,
      brandDomain: r.brandDomain,
      userPrompts: r.userPrompts,
      aiCheck: r.aiCheck,
      credits: r.credits,
      error: r.error,
      clusters: r.clusters || [],
      _keys: Object.keys(r),
    }),
    summarizeRun: (r) => ({ id: String(r._id), status: r.status, topic: r.topic, _keys: Object.keys(r) }),
  },
};

function okCheck({ clusters, onProgress }) {
  const out = clusters.map((c, i) => ({
    status: 'ok',
    reason: null,
    source: 'check',
    engine: 'chatgpt',
    prompt: c.prompts[0],
    citations: [{ url: 'https://www.example.com/a', domain: 'example.com' }, { url: 'javascript:alert(1)', domain: 'x' }],
    brandCited: i === 0,
    brandMentioned: i === 0,
    aiSearches: ['crm guide'],
    checkedAt: new Date().toISOString(),
  }));
  onProgress(clusters.length, clusters.length);
  return Promise.resolve(out);
}

const inputsOf = (keywordSource, googleKeywords, questions, trackedPrompts) => ({
  keywordSource,
  keywordsFetchedAt: keywordSource === 'kr_history' || keywordSource === 'cache' ? '2026-12-15T08:00:00.000Z' : null,
  googleKeywords,
  questions,
  trackedPrompts,
});

function resetStubs() {
  calls.gather = [];
  calls.group = [];
  calls.enrich = [];
  calls.check = [];
  checkAvailable = true;
  engineId = 'chatgpt';
  gatherImpl = async () => ({
    keywords: [{ keyword: 'crm part 1', volume: 1000, difficulty: 30, intent: 'informational', cpc: 1.5, source: 'google' }],
    questions: ['what is crm part 1?'],
    tracked: [],
    inputs: inputsOf('kr_history', 120, 6, 0),
  });
  groupImpl = async () => ({ clusters: fixtureClusters(), model: 'test-model', api: 'chat' });
  enrichImpl = async ({ clusters }) => ({ clusters: simpleEnrich(clusters), measured: 3 });
  checkImpl = okCheck;
}

// ─── Request helpers (the gates' req as rwr + rc leave it) ─────────────────

async function clusterReq(world, { body = {}, params = {}, deductionEnabled = true } = {}) {
  const req = {
    workspace: world.ws,
    user: { userId: world.userId },
    body,
    query: {},
    params: { workspaceNumber: String(world.ws.workspaceNumber), ...params },
  };
  if (!world.orgId || !deductionEnabled) {
    req.creditContext = { deductionEnabled: false };
  } else {
    const { tier, config } = await tierService.getOrgTierConfig(world.orgId);
    req.creditContext = {
      orgId: world.orgId,
      userId: world.userId,
      workspaceId: world.ws._id,
      estimatedCredits: resolveCredits('clusteringRun', { tier, aiCheck: body && body.aiCheck === true }),
      featureKey: 'clusteringRun',
      deductionEnabled: true,
      config,
      tier,
    };
  }
  return req;
}

async function create(world, body, opts = {}) {
  const res = makeRes();
  await controller.createRun(await clusterReq(world, { body, ...opts }), res);
  return res;
}

const validBody = (extra = {}) => ({ topic: 'CRM for small business', countryCode: 'US', ...extra });

async function pendingTx(orgId) {
  return CreditTransaction.find({ organizationId: orgId, status: 'pending' }).lean();
}

/** Wait until a run reaches `stage` (its last runner write before a hung group stage), max ~2 s. */
async function waitForStage(id, stage = 'group') {
  for (let i = 0; i < 200; i++) {
    const r = await AiSearchClusterRun.findById(id).select('stage').lean();
    if (r && r.stage === stage) return;
    await new Promise((res) => setTimeout(res, 10));
  }
}

// ─── Lifecycle ──────────────────────────────────────────────────────────────

before(async () => {
  await db.connect();
  await db.clear();
  await AiSearchClusterRun.syncIndexes();
  await seedTierConfigs();
  runner.__test.setDeps(stubs);
}, { timeout: 300_000 });

after(async () => {
  runner.__test.resetDeps();
  runner.__test.resetTimings();
  await runner.__test.whenIdle();
  await db.disconnect();
});

beforeEach(async () => {
  resetStubs();
  runner.__test.resetTimings();
  await AiSearchClusterRun.deleteMany({});
});

afterEach(async () => {
  await runner.__test.whenIdle();
});

// ═══════════════════════════════════════════════════════════════════════════

describe('model', () => {
  it('has the list index and the one-active-run-per-workspace partial unique index', async () => {
    const indexes = await AiSearchClusterRun.collection.indexes();
    const byName = Object.fromEntries(indexes.map((i) => [i.name, i]));
    assert.ok(indexes.some((i) => JSON.stringify(i.key) === JSON.stringify({ workspaceId: 1, createdAt: -1 })), 'list index');
    const one = byName.one_active_run_per_workspace;
    assert.ok(one, 'partial unique index present');
    assert.equal(one.unique, true);
    assert.deepEqual(one.key, { workspaceId: 1 });
    assert.deepEqual(one.partialFilterExpression, { active: true });
  });

  it('a second active run in one workspace is refused by the index (E11000)', async () => {
    const workspaceId = new mongoose.Types.ObjectId();
    const base = { workspaceId, topic: 'a topic', countryCode: 'US', countryName: 'United States' };
    await AiSearchClusterRun.create({ ...base, active: true });
    await assert.rejects(AiSearchClusterRun.create({ ...base, active: true }), (e) => e.code === 11000);
    // Inactive runs are unlimited.
    await AiSearchClusterRun.create({ ...base, active: false, status: 'done' });
    await AiSearchClusterRun.create({ ...base, active: false, status: 'failed' });
  });

  it('old v2 stage values still load and save (enum keeps them)', async () => {
    const workspaceId = new mongoose.Types.ObjectId();
    for (const stage of ['discover', 'evidence', 'demand', 'gather', 'group', 'enrich', 'check']) {
      await AiSearchClusterRun.create({ workspaceId, topic: 't', countryCode: 'US', countryName: 'United States', active: false, status: 'done', stage, progress: { stage } });
    }
  });
});

describe('create -> run -> done (held, settled, conserved)', () => {
  it('202, the hold is taken, gather -> group -> enrich run, inputs stored, settles exactly 15', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    const gate = deferred();
    groupImpl = async () => {
      await gate.promise;
      return { clusters: fixtureClusters(), model: 'm', api: 'chat' };
    };

    const res = await create(world, validBody({ brandDomain: 'https://www.Acme-Test.com/pricing', prompts: ['  is a crm worth it  ', 'IS A CRM WORTH IT', 'best crm for a 5 person team'] }));
    assert.equal(res.statusCode, 202);
    const view = res.body.run;
    assert.ok(mongoose.isValidObjectId(view.id));
    assert.equal(view.status, 'queued');
    assert.equal(view.aiCheck, false);
    assert.equal(view.brandDomain, 'acme-test.com', 'scheme, www and path removed');
    assert.deepEqual(view.userPrompts, ['is a crm worth it', 'best crm for a 5 person team'], 'trimmed and deduped case-insensitively');
    for (const k of ['runToken', 'creditTxId', 'creditAmount', 'tier']) {
      assert.ok(!view._keys.includes(k), `${k} never reaches the view`);
    }

    // The hold: 15 out of the pools, pending, labelled for credit history.
    await new Promise((r) => setTimeout(r, 50));
    const held = await pendingTx(world.orgId);
    assert.equal(held.reduce((s, t) => s + Math.abs(t.amount), 0), PRICE);
    assert.equal(held[0].metadata.feature, 'clusteringRun');
    assert.equal(held[0].metadata.runId, view.id);
    assert.equal((await ledger.snapshot(world.orgId)).total, before.total - PRICE);
    const running = await AiSearchClusterRun.findById(view.id).lean();
    assert.equal(running.status, 'running');
    assert.equal(running.stage, 'group');
    assert.equal(running.inputs.keywordSource, 'kr_history', 'inputs written before grouping');
    assert.ok(running.runToken, 'claimed with a run token');
    assert.equal(running.creditAmount, PRICE);

    gate.resolve();
    await runner.__test.whenIdle();

    const done = await AiSearchClusterRun.findById(view.id).lean();
    assert.equal(done.status, 'done');
    assert.equal(done.stage, 'done');
    assert.equal(done.active, false);
    assert.ok(done.finishedAt);
    assert.equal(done.engine, null, 'no live check asked');
    assert.equal(done.error, null);
    assert.equal(done.settleAmount, PRICE);
    assert.deepEqual(done.credits, { charged: PRICE, refunded: 0 });
    assert.deepEqual(done.progress, { stage: 'done', done: 5, total: 5 });
    assert.deepEqual(
      { ...done.inputs, keywordsFetchedAt: done.inputs.keywordsFetchedAt && done.inputs.keywordsFetchedAt.toISOString() },
      inputsOf('kr_history', 120, 6, 0),
    );
    assert.equal(done.clusters.length, 5);
    const c1 = done.clusters[0];
    assert.equal(c1.id, 'c1');
    assert.equal(c1.isPillar, true);
    assert.deepEqual(c1.fanout, [{ query: 'crm part 1 guide', volume: null }, { query: 'crm part 1 cost', volume: null }], 'string fan-out stored as {query, volume}');
    assert.equal(c1.keywordVolume, 1000);
    assert.equal(c1.difficulty, 30);
    assert.equal(c1.demand, 1200);
    assert.deepEqual(c1.intentMix, { informational: 0.8, commercial: 0.2, transactional: 0, navigational: 0 });
    assert.deepEqual(c1.keywords.map((k) => [k.keyword, k.source]), [['crm part 1', 'google'], ['best crm part 1', 'google'], ['what is crm part 1?', 'question']]);
    assert.ok(done.clusters.every((c) => c.evidence === null), 'no tracker answer and no check: evidence null');
    assert.equal(calls.check.length, 0, 'no live check bought');

    // Stage inputs: market, brand, user prompts, gathered data, the vendor ctx.
    const g = calls.gather[0];
    assert.equal(g.topic, 'CRM for small business');
    assert.equal(g.countryCode, 'US');
    assert.equal(g.countryName, 'United States');
    assert.equal(g.brandDomain, 'acme-test.com');
    assert.equal(String(g.workspaceId), String(world.ws._id));
    const d = calls.group[0];
    assert.equal(d.topic, 'CRM for small business');
    assert.equal(d.countryName, 'United States');
    assert.equal(d.languageName, 'English');
    assert.deepEqual(d.userPrompts, ['is a crm worth it', 'best crm for a 5 person team']);
    assert.equal(d.keywords.length, 1);
    assert.deepEqual(d.questions, ['what is crm part 1?']);
    assert.deepEqual(d.tracked, []);
    assert.equal(d.ctx.ledgerAction, 'ai_search_clusters');
    assert.equal(d.ctx.runId, view.id);
    assert.equal(d.ctx.tier, 'standard');
    assert.equal(String(d.ctx.organizationId), world.orgId);
    assert.equal(String(d.ctx.workspaceId), String(world.ws._id));
    assert.equal(calls.enrich[0].countryName, 'United States');

    await ledger.assertConservation(before, world.orgId, { settled: PRICE, label: 'done' });
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'done');
    const settled = await CreditTransaction.find({ organizationId: world.orgId, 'metadata.runId': view.id }).lean();
    assert.ok(settled.length > 0 && settled.every((t) => t.status === 'settled'));
  });

  // The input scenarios with search data: same flat price, the run ends done.
  // Without Google keywords or questions the run fails NO_SEARCH_DATA
  // (kc/SPEC-ux.md 1, tested below).
  const SCENARIOS = [
    {
      name: 'KR data + tracker data',
      gather: () => ({ keywords: [{ keyword: 'crm part 1', volume: 1000, difficulty: 30, intent: 'informational', cpc: 1, source: 'google' }], questions: ['q1?'], tracked: [trackedItem(1), trackedItem(2, { cited: false })], inputs: inputsOf('kr_history', 80, 4, 2) }),
      group: () => fixtureClusters(5, { tracked: { 0: [trackedItem(1)], 3: [trackedItem(2, { cited: false })] } }),
      trackerEvidence: [0, 3],
    },
    {
      name: 'KR data only',
      gather: () => ({ keywords: [{ keyword: 'crm part 1', volume: 1000, difficulty: 30, intent: 'informational', cpc: 1, source: 'google' }], questions: [], tracked: [], inputs: inputsOf('cache', 90, 0, 0) }),
      group: () => fixtureClusters(5),
      trackerEvidence: [],
    },
    {
      name: 'questions + tracker data, no Google keywords',
      gather: () => ({ keywords: [], questions: ['q1?'], tracked: [trackedItem(1), trackedItem(2, { measured: false })], inputs: inputsOf('none', 0, 1, 2) }),
      group: () => fixtureClusters(5, { withKeywords: false, tracked: { 1: [trackedItem(2, { measured: false }), trackedItem(1)] } }),
      trackerEvidence: [1],
    },
  ];

  // UX audit issue 1 (kc/SPEC-ux.md 1): no Google keywords and no questions
  // means no search data. The run fails before the paid group call, the hold
  // is refunded in full, and tracker prompts alone never build a plan.
  // A gather that throws is an outage, not a topic without data (review D8):
  // it fails SEARCH_DATA_UNAVAILABLE, with the same full refund.
  const NO_DATA = [
    { name: 'tracker data only', code: 'NO_SEARCH_DATA', gather: async () => ({ keywords: [], questions: [], tracked: [trackedItem(1), trackedItem(2, { measured: false })], inputs: inputsOf('fresh', 0, 0, 2) }) },
    { name: 'neither (gather finds nothing)', code: 'NO_SEARCH_DATA', gather: async () => ({ keywords: [], questions: [], tracked: [], inputs: inputsOf('none', 0, 0, 0) }) },
    { name: 'gather throws', code: 'SEARCH_DATA_UNAVAILABLE', gather: async () => { throw new Error('mongo blip'); } },
  ];
  for (const sc of NO_DATA) {
    it(`no search data, "${sc.name}": failed ${sc.code} before group, refunded in full`, { timeout: 60_000 }, async () => {
      const world = await seedWorld({ credits: 200 });
      const before = await ledger.snapshot(world.orgId);
      gatherImpl = sc.gather;
      const res = await create(world, validBody({ brandDomain: 'acme-test.com' }));
      assert.equal(res.statusCode, 202);
      await runner.__test.whenIdle();
      const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
      assert.equal(run.status, 'failed');
      assert.deepEqual(run.error, { code: sc.code, message: runner.ERROR_COPY[sc.code] });
      assert.equal(calls.group.length, 0, 'no plan is built');
      assert.equal(calls.check.length, 0, 'no engine answers bought');
      assert.deepEqual(run.credits, { charged: 0, refunded: PRICE });
      await ledger.assertConservation(before, world.orgId, { settled: 0, label: sc.name });
      await ledger.assertNoPendingTx({ organizationId: world.orgId }, sc.name);
    });
  }
  for (const sc of SCENARIOS) {
    it(`scenario "${sc.name}": done, inputs stored, tracker evidence where measured, settled at 15`, { timeout: 60_000 }, async () => {
      const world = await seedWorld({ credits: 200 });
      const before = await ledger.snapshot(world.orgId);
      gatherImpl = async () => sc.gather();
      groupImpl = async () => ({ clusters: sc.group(), model: 'm', api: 'chat' });
      const res = await create(world, validBody({ brandDomain: 'acme-test.com' }));
      assert.equal(res.statusCode, 202);
      await runner.__test.whenIdle();
      const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
      assert.equal(run.status, 'done', JSON.stringify(run.error));
      assert.equal(run.inputs.keywordSource, sc.gather().inputs.keywordSource);
      assert.equal(run.inputs.trackedPrompts, sc.gather().inputs.trackedPrompts);
      run.clusters.forEach((c, i) => {
        if (sc.trackerEvidence.includes(i)) {
          assert.equal(c.evidence.status, 'ok', `c${i + 1} tracker evidence`);
          assert.equal(c.evidence.source, 'tracker');
          assert.equal(c.evidence.engine, 'chatgpt');
        } else {
          assert.equal(c.evidence, null, `c${i + 1} has no evidence`);
        }
      });
      const trackedCount = run.clusters.reduce((n, c) => n + c.tracked.length, 0);
      assert.equal(trackedCount, sc.group().reduce((n, c) => n + c.tracked.length, 0), 'tracked rows stored');
      assert.ok(run.clusters.every((c) => c.tracked.every((t) => t.evidence === undefined)), 'tracked rows store no evidence blob');
      assert.equal(calls.check.length, 0);
      assert.deepEqual(run.credits, { charged: PRICE, refunded: 0 });
      await ledger.assertConservation(before, world.orgId, { settled: PRICE, label: sc.name });
      await ledger.assertNoPendingTx({ organizationId: world.orgId }, sc.name);
    });
  }

  it('aiCheck: holds 20; checks only clusters without tracker evidence; >= 1 ok check settles 20', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    groupImpl = async () => ({ clusters: fixtureClusters(5, { tracked: { 0: [trackedItem(1)], 2: [trackedItem(3)] } }), model: 'm', api: 'chat' });
    const gate = deferred();
    const reported = deferred();
    checkImpl = async (args) => {
      args.onProgress(2, 3);
      args.onProgress(1, 3); // out of order
      setTimeout(() => reported.resolve(), 50);
      await gate.promise;
      return okCheck(args);
    };
    const res = await create(world, validBody({ aiCheck: true, brandDomain: 'example.com' }));
    assert.equal(res.statusCode, 202, JSON.stringify(res.body));
    assert.equal(res.body.run.aiCheck, true);
    await reported.promise;
    const held = await pendingTx(world.orgId);
    assert.equal(held.reduce((s, t) => s + Math.abs(t.amount), 0), PRICE + CHECK_PRICE);
    const mid = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.equal(mid.stage, 'check');
    assert.equal(mid.engine, 'chatgpt');
    assert.deepEqual(mid.progress, { stage: 'check', done: 2, total: 3 });
    gate.resolve();
    await runner.__test.whenIdle();

    assert.equal(calls.check.length, 1);
    assert.deepEqual(calls.check[0].clusters.map((c) => c.id), ['c2', 'c4', 'c5'], 'tracker evidence skips the check');
    assert.deepEqual(calls.check[0].market, { country: 'US' });
    assert.equal(calls.check[0].brandDomain, 'example.com');
    assert.equal(calls.check[0].timeoutMs, 100_000);
    const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.equal(run.status, 'done');
    assert.deepEqual(run.clusters.map((c) => c.evidence.source), ['tracker', 'check', 'tracker', 'check', 'check']);
    assert.deepEqual(run.clusters[1].evidence.citations.map((c) => c.url), ['https://www.example.com/a'], 'only http(s) citations stored');
    assert.equal(run.settleAmount, PRICE + CHECK_PRICE);
    assert.deepEqual(run.credits, { charged: PRICE + CHECK_PRICE, refunded: 0 });
    await ledger.assertConservation(before, world.orgId, { settled: PRICE + CHECK_PRICE, label: 'aiCheck ok' });
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'aiCheck ok');
  });

  it('aiCheck: the check runs beside enrich; the steps show in order, and pages get their numbers and answers', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    groupImpl = async () => ({ clusters: fixtureClusters(5, { tracked: { 0: [trackedItem(1)] } }), model: 'm', api: 'chat' });
    const checkStarted = deferred();
    const enrichGate = deferred();
    const checkGate = deferred();
    enrichImpl = async ({ clusters }) => {
      await checkStarted.promise; // would hang if the check waited for enrich
      await enrichGate.promise;
      return { clusters: simpleEnrich(clusters), measured: 3 };
    };
    checkImpl = async (args) => {
      args.onProgress(3, 4);
      checkStarted.resolve();
      await checkGate.promise;
      return okCheck(args);
    };
    const res = await create(world, validBody({ aiCheck: true, brandDomain: 'example.com' }));
    assert.equal(res.statusCode, 202, JSON.stringify(res.body));
    await checkStarted.promise;
    await new Promise((r) => setTimeout(r, 50));
    let mid = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.deepEqual(mid.progress, { stage: 'enrich', done: 0, total: 1 }, 'the page is still at enrich');
    enrichGate.resolve();
    await waitForStage(res.body.run.id, 'check');
    mid = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.deepEqual(mid.progress, { stage: 'check', done: 3, total: 4 }, 'with the answers that came meanwhile');
    checkGate.resolve();
    await runner.__test.whenIdle();
    const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.equal(run.status, 'done');
    assert.deepEqual(run.clusters.map((c) => c.evidence.source), ['tracker', 'check', 'check', 'check', 'check']);
    const expected = simpleEnrich(fixtureClusters(5)).map((c) => [c.keywordVolume, c.demand]);
    assert.ok(expected.some(([volume]) => volume > 0));
    assert.deepEqual(run.clusters.map((c) => [c.keywordVolume, c.demand]), expected, 'the numbers of enrich are on the pages');
  });

  it('aiCheck: enrich fails, the check still counts', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    enrichImpl = async () => { throw new Error('no volumes'); };
    const res = await create(world, validBody({ aiCheck: true }));
    await runner.__test.whenIdle();
    const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.equal(run.status, 'done');
    assert.ok(run.clusters.every((c) => c.evidence.source === 'check' && c.evidence.status === 'ok'));
    assert.deepEqual(run.credits, { charged: PRICE + CHECK_PRICE, refunded: 0 });
  });

  it('aiCheck: no check came back ok (failed, or the stage threw) settles 15 and releases the 5', { timeout: 60_000 }, async () => {
    for (const mode of ['failed', 'threw']) {
      const world = await seedWorld({ credits: 200 });
      const before = await ledger.snapshot(world.orgId);
      checkImpl = mode === 'failed'
        ? async ({ clusters }) => clusters.map((c) => ({ status: 'failed', reason: 'timeout', source: 'check', engine: 'chatgpt', prompt: c.prompts[0], citations: [], brandCited: false, brandMentioned: false, aiSearches: [], checkedAt: null }))
        : async () => { throw new Error('scraper exploded with a secret'); };
      const res = await create(world, validBody({ aiCheck: true }));
      assert.equal(res.statusCode, 202);
      await runner.__test.whenIdle();
      const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
      assert.equal(run.status, 'done', mode);
      assert.ok(run.clusters.every((c) => c.evidence.status === 'failed' && c.evidence.source === 'check'), mode);
      if (mode === 'threw') assert.ok(run.clusters.every((c) => c.evidence.reason === 'error'));
      assert.equal(run.creditAmount, PRICE + CHECK_PRICE, 'held 20');
      assert.equal(run.settleAmount, PRICE);
      assert.deepEqual(run.credits, { charged: PRICE, refunded: CHECK_PRICE }, mode);
      await ledger.assertConservation(before, world.orgId, { settled: PRICE, label: `aiCheck ${mode}` });
      await ledger.assertNoPendingTx({ organizationId: world.orgId }, `aiCheck ${mode}`);
    }
  });

  it('aiCheck with every cluster already answered by the tracker: no check bought, settles 15', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    groupImpl = async () => ({ clusters: fixtureClusters(3, { tracked: { 0: [trackedItem(1)], 1: [trackedItem(2)], 2: [trackedItem(3)] } }), model: 'm', api: 'chat' });
    const res = await create(world, validBody({ aiCheck: true }));
    await runner.__test.whenIdle();
    const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.equal(run.status, 'done');
    assert.equal(calls.check.length, 0);
    assert.equal(run.engine, null);
    assert.deepEqual(run.credits, { charged: PRICE, refunded: CHECK_PRICE });
    await ledger.assertConservation(before, world.orgId, { settled: PRICE, label: 'all tracked' });
  });

  it('aiCheck validation: unavailable -> 400 field aiCheck (nothing held); a non-boolean -> 400', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    checkAvailable = false;
    const off = await create(world, validBody({ aiCheck: true }));
    assert.equal(off.statusCode, 400);
    assert.deepEqual([off.body.code, off.body.field], ['VALIDATION', 'aiCheck']);
    checkAvailable = true;
    const bad = await create(world, validBody({ aiCheck: 'yes' }));
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.body.field, 'aiCheck');
    assert.equal(await AiSearchClusterRun.countDocuments({ workspaceId: world.ws._id }), 0);
    assert.equal((await ledger.snapshot(world.orgId)).total, before.total);
    // aiCheck false while unavailable is a plain run.
    checkAvailable = false;
    const plain = await create(world, validBody({ aiCheck: false }));
    assert.equal(plain.statusCode, 202);
  });

  it('UK and GB both resolve to the KR code UK; the check market goes as GB', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const a = await create(world, validBody({ countryCode: 'uk', aiCheck: true }));
    assert.equal(a.statusCode, 202);
    assert.equal(a.body.run.countryCode, 'UK');
    assert.equal(a.body.run.countryName, 'United Kingdom');
    await runner.__test.whenIdle();
    assert.deepEqual(calls.check[0].market, { country: 'GB' });
    assert.equal(calls.gather[0].countryCode, 'UK');
    const b = await create(world, validBody({ countryCode: 'GB' }));
    assert.equal(b.statusCode, 202);
    assert.equal(b.body.run.countryCode, 'UK');
    await runner.__test.whenIdle();
    const th = await create(world, validBody({ countryCode: 'TH' }));
    assert.equal(th.statusCode, 202);
    await runner.__test.whenIdle();
    assert.equal(calls.group[2].languageName, 'Thai');
  });

  it('enrich throwing still ends done and billed (gather throwing is NO_SEARCH_DATA, above)', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    gatherImpl = async () => ({ keywords: [], questions: ['what is crm part 1?'], tracked: [], inputs: null });
    enrichImpl = async () => { throw new Error('labs down'); };
    const res = await create(world, validBody());
    assert.equal(res.statusCode, 202);
    await runner.__test.whenIdle();
    const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.equal(run.status, 'done');
    assert.equal(run.inputs.keywordSource, 'none');
    assert.deepEqual(calls.group[0].keywords, []);
    assert.deepEqual(calls.group[0].questions, ['what is crm part 1?'], 'questions alone are search data');
    assert.ok(run.clusters.every((c) => c.keywordVolume === null && c.demand === null));
    assert.equal(run.credits.charged, PRICE);
    await ledger.assertConservation(before, world.orgId, { settled: PRICE, label: 'soft stages' });
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'soft stages');
  });

  it('deduction off for the tier: the run is free (no hold, charged 0)', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 0 });
    const res = await create(world, validBody(), { deductionEnabled: false });
    assert.equal(res.statusCode, 202);
    await runner.__test.whenIdle();
    const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.equal(run.status, 'done');
    assert.equal(run.creditTxId, null);
    assert.deepEqual(run.credits, { charged: 0, refunded: 0 });
    assert.equal(await CreditTransaction.countDocuments({ organizationId: world.orgId, type: 'deduction' }), 0);
  });
});

describe('failure -> refunded once', () => {
  it('discovery failure: failed, plain error copy, refunded exactly once, conserved', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    groupImpl = async () => {
      const e = new Error('OpenAI said: invalid key sk-live-SECRET');
      e.code = 'DISCOVERY_EMPTY';
      throw e;
    };
    const res = await create(world, validBody());
    assert.equal(res.statusCode, 202);
    await runner.__test.whenIdle();

    const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.equal(run.status, 'failed');
    assert.equal(run.stage, 'failed');
    assert.equal(run.active, false);
    assert.equal(run.error.code, 'DISCOVERY_EMPTY');
    assert.equal(run.error.message, runner.ERROR_COPY.DISCOVERY_EMPTY);
    assert.ok(!/SECRET|sk-|OpenAI/.test(run.error.message), 'never vendor text');
    assert.deepEqual(run.credits, { charged: 0, refunded: PRICE });
    assert.equal(run.progress.stage, 'failed');
    await ledger.assertConservation(before, world.orgId, { settled: 0, label: 'discover failed' });
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'discover failed');

    // A second refund attempt (the stale sweep, a retry) gives back nothing more.
    assert.equal(await runner.refundHold(run.creditTxId, 'test double refund'), 0);
    assert.equal(await runner.sweepStaleAiSearchClusterRuns({ staleMs: 0 }), 0, 'a failed run is never swept');
    await ledger.assertConservation(before, world.orgId, { settled: 0, label: 'after double refund' });
  });

  it('an unknown discover error is DISCOVERY_FAILED with safe copy; AI_UNAVAILABLE keeps its code', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    groupImpl = async () => { throw new Error('socket hang up at 10.0.0.3'); };
    const a = await create(world, validBody());
    await runner.__test.whenIdle();
    const runA = await AiSearchClusterRun.findById(a.body.run.id).lean();
    assert.equal(runA.error.code, 'DISCOVERY_FAILED');
    assert.equal(runA.error.message, runner.ERROR_COPY.DISCOVERY_FAILED);

    groupImpl = async () => { const e = new Error('no key'); e.code = 'AI_UNAVAILABLE'; throw e; };
    const b = await create(world, validBody());
    await runner.__test.whenIdle();
    const runB = await AiSearchClusterRun.findById(b.body.run.id).lean();
    assert.equal(runB.error.code, 'AI_UNAVAILABLE');
    assert.equal(runB.credits.refunded, PRICE);
  });

  it('fewer than 3 clusters from discover fails as DISCOVERY_EMPTY and refunds', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    groupImpl = async () => ({ clusters: fixtureClusters(2), model: 'm', api: 'chat' });
    const res = await create(world, validBody());
    await runner.__test.whenIdle();
    const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.equal(run.error.code, 'DISCOVERY_EMPTY');
    assert.equal(calls.check.length, 0, 'no engine answers bought for a failed discovery');
    await ledger.assertConservation(before, world.orgId, { settled: 0, label: 'too few' });
  });

  it('a run past the run deadline is failed INTERRUPTED and refunded', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    runner.__test.setTimings({ maxRunMs: 150, heartbeatMs: 40 });
    groupImpl = () => new Promise(() => {}); // hangs forever
    const res = await create(world, validBody());
    await runner.__test.whenIdle();
    const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.equal(run.status, 'failed');
    assert.equal(run.error.code, 'INTERRUPTED');
    assert.equal(run.credits.refunded, PRICE);
    await ledger.assertConservation(before, world.orgId, { settled: 0, label: 'deadline' });
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'deadline');
  });
});

describe('one active run per workspace', () => {
  it('a second create while one runs answers 409 RUN_IN_PROGRESS with the active run id, and holds nothing', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const gate = deferred();
    groupImpl = async () => { await gate.promise; return { clusters: fixtureClusters(), model: 'm', api: 'responses' }; };
    const first = await create(world, validBody());
    assert.equal(first.statusCode, 202);
    const before = await ledger.snapshot(world.orgId);

    const second = await create(world, validBody({ topic: 'Another topic' }));
    assert.equal(second.statusCode, 409);
    assert.equal(second.body.code, 'RUN_IN_PROGRESS');
    assert.equal(second.body.runId, first.body.run.id);
    assert.equal(typeof second.body.error, 'string');
    assert.equal(await AiSearchClusterRun.countDocuments({ workspaceId: world.ws._id }), 1);
    assert.equal((await ledger.snapshot(world.orgId)).total, before.total, 'the refused create held nothing');

    // Another workspace is not blocked.
    const other = await seedWorld({ credits: 200 });
    assert.equal((await create(other, validBody())).statusCode, 202);

    gate.resolve();
    await runner.__test.whenIdle();
    // Once it ends, the next run starts.
    assert.equal((await create(world, validBody())).statusCode, 202);
  });

  it('a stale active run (dead process) is swept by the create itself, then the new run starts', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    const gate = deferred();
    const hung = deferred();
    groupImpl = async () => { hung.resolve(); await gate.promise; return { clusters: fixtureClusters(), model: 'm', api: 'responses' }; };
    runner.__test.setTimings({ heartbeatMs: 60_000 });
    const first = await create(world, validBody());
    // Wait for the last runner write before the hung stage (the group stage
    // write also beats) and for the stage itself, then age the heartbeat.
    await hung.promise;
    for (let i = 0; i < 200; i++) {
      const r = await AiSearchClusterRun.findById(first.body.run.id).select('stage').lean();
      if (r && r.stage === 'group') break;
      await new Promise((res) => setTimeout(res, 10));
    }
    await AiSearchClusterRun.updateOne({ _id: first.body.run.id }, { $set: { heartbeatAt: new Date(Date.now() - 3 * 60 * 1000) } });

    groupImpl = async () => ({ clusters: fixtureClusters(), model: 'm', api: 'responses' });
    const second = await create(world, validBody());
    assert.equal(second.statusCode, 202);
    const stale = await AiSearchClusterRun.findById(first.body.run.id).lean();
    assert.equal(stale.status, 'failed');
    assert.equal(stale.error.code, 'INTERRUPTED');
    assert.equal(stale.credits.refunded, PRICE);

    gate.resolve(); // the dead run's stages "return": its writes are fenced off
    await runner.__test.whenIdle();
    const after1 = await AiSearchClusterRun.findById(first.body.run.id).lean();
    assert.equal(after1.status, 'failed', 'a swept run is never written done');
    assert.equal(after1.credits.charged, 0);
    await ledger.assertConservation(before, world.orgId, { settled: PRICE, label: 'swept + new' });
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'swept + new');
  });
});

describe('402 / 503 on the hold', () => {
  it('a short balance answers the rc-shaped 402 and leaves no run and no hold', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 10 });
    const before = await ledger.snapshot(world.orgId);
    const res = await create(world, validBody());
    assert.equal(res.statusCode, 402);
    assert.equal(res.body.code, 'INSUFFICIENT_CREDITS');
    assert.equal(res.body.balance, 10);
    assert.equal(res.body.required, PRICE);
    assert.equal(res.body.tier, 'standard');
    assert.equal(typeof res.body.error, 'string');
    assert.equal(await AiSearchClusterRun.countDocuments({ workspaceId: world.ws._id }), 0, 'the run doc is removed');
    await ledger.assertConservation(before, world.orgId, { settled: 0, label: '402' });
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, '402');
    assert.equal(calls.group.length, 0);
  });

  it('a busy credit store answers 503 CREDITS_BUSY and removes the run', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const original = creditService.preDeduct;
    creditService.preDeduct = async () => {
      const e = new Error(creditService.CREDITS_BUSY_MESSAGE);
      e.code = 'CREDITS_BUSY';
      throw e;
    };
    try {
      const res = await create(world, validBody());
      assert.equal(res.statusCode, 503);
      assert.equal(res.body.code, 'CREDITS_BUSY');
      assert.equal(await AiSearchClusterRun.countDocuments({ workspaceId: world.ws._id }), 0);
    } finally {
      creditService.preDeduct = original;
    }
  });
});

describe('stale sweep', () => {
  it('marks a stale running run INTERRUPTED, refunds it once, and leaves live runs alone', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const live = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    const gate = deferred();
    groupImpl = async () => { await gate.promise; return { clusters: fixtureClusters(), model: 'm', api: 'responses' }; };
    runner.__test.setTimings({ heartbeatMs: 60_000 });

    const stale = await create(world, validBody());
    const fresh = await create(live, validBody());
    await waitForStage(stale.body.run.id);
    await AiSearchClusterRun.updateOne({ _id: stale.body.run.id }, { $set: { heartbeatAt: new Date(Date.now() - 3 * 60 * 1000) } });

    assert.equal(await runner.sweepStaleAiSearchClusterRuns(), 1);
    assert.equal(await runner.sweepStaleAiSearchClusterRuns(), 0, 'a second sweep finds nothing');
    const swept = await AiSearchClusterRun.findById(stale.body.run.id).lean();
    assert.equal(swept.status, 'failed');
    assert.equal(swept.stage, 'failed');
    assert.equal(swept.active, false);
    assert.deepEqual(swept.error, { code: 'INTERRUPTED', message: runner.ERROR_COPY.INTERRUPTED });
    assert.equal(swept.credits.refunded, PRICE);
    assert.equal((await AiSearchClusterRun.findById(fresh.body.run.id).lean()).status, 'running', 'a live run is untouched');
    await ledger.assertConservation(before, world.orgId, { settled: 0, label: 'swept' });
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'swept');

    gate.resolve();
    await runner.__test.whenIdle();
    assert.equal((await AiSearchClusterRun.findById(stale.body.run.id).lean()).status, 'failed', 'the old runner cannot finish it');
    assert.equal((await AiSearchClusterRun.findById(fresh.body.run.id).lean()).status, 'done');
    await ledger.assertConservation(before, world.orgId, { settled: 0, label: 'swept, runner returned' });
  });

  it('sweeps a queued run that was never claimed (created, then the process died)', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    const run = await AiSearchClusterRun.create({
      organizationId: world.orgObjectId,
      workspaceId: world.ws._id,
      userId: world.userId,
      topic: 'queued forever',
      countryCode: 'US',
      countryName: 'United States',
      heartbeatAt: new Date(Date.now() - 5 * 60 * 1000),
    });
    const { transactionId } = await creditService.preDeduct(world.orgId, world.userId, PRICE, 'clusteringRun', { feature: 'clusteringRun', workspaceId: world.ws._id, runId: String(run._id) });
    await AiSearchClusterRun.updateOne({ _id: run._id }, { $set: { creditTxId: String(transactionId), creditAmount: PRICE } });

    assert.equal(await runner.sweepStaleAiSearchClusterRuns(), 1);
    const swept = await AiSearchClusterRun.findById(run._id).lean();
    assert.equal(swept.error.code, 'INTERRUPTED');
    assert.equal(swept.credits.refunded, PRICE);
    // A late start of the swept run claims nothing.
    assert.deepEqual(await runner.runPipeline(String(run._id)), { outcome: 'not_claimed' });
    await ledger.assertConservation(before, world.orgId, { settled: 0, label: 'queued swept' });
  });

  it('the heartbeat keeps a long run alive (beats are fenced on the run token)', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    runner.__test.setTimings({ heartbeatMs: 40 });
    const gate = deferred();
    groupImpl = async () => { await gate.promise; return { clusters: fixtureClusters(), model: 'm', api: 'responses' }; };
    const res = await create(world, validBody());
    await new Promise((r) => setTimeout(r, 30));
    const first = (await AiSearchClusterRun.findById(res.body.run.id).lean()).heartbeatAt;
    await new Promise((r) => setTimeout(r, 200));
    const later = (await AiSearchClusterRun.findById(res.body.run.id).lean()).heartbeatAt;
    assert.ok(later > first, 'heartbeat advanced');
    assert.equal(await runner.sweepStaleAiSearchClusterRuns({ staleMs: 1000 }), 0, 'a beating run is not stale');
    gate.resolve();
    await runner.__test.whenIdle();
  });
});

describe('reads and delete are scoped to the workspace', () => {
  it('getRun: own run 200, another workspace\'s run 404; listRuns newest first and scoped', { timeout: 60_000 }, async () => {
    const a = await seedWorld({ credits: 200 });
    const b = await seedWorld({ credits: 200 });
    const runA = await create(a, validBody({ topic: 'First topic' }));
    await runner.__test.whenIdle();
    const runA2 = await create(a, validBody({ topic: 'Second topic' }));
    await runner.__test.whenIdle();
    const runB = await create(b, validBody({ topic: 'B topic' }));
    await runner.__test.whenIdle();

    const own = makeRes();
    await controller.getRun(await clusterReq(a, { params: { runId: runA.body.run.id } }), own);
    assert.equal(own.statusCode, 200);
    assert.equal(own.body.run.id, runA.body.run.id);
    assert.equal(own.body.run.status, 'done');
    assert.ok(!own.body.run._keys.includes('runToken') && !own.body.run._keys.includes('creditTxId'));

    const cross = makeRes();
    await controller.getRun(await clusterReq(b, { params: { runId: runA.body.run.id } }), cross);
    assert.equal(cross.statusCode, 404);
    assert.equal(cross.body.code, 'NOT_FOUND');
    assert.equal(cross.body.run, undefined);

    const missing = makeRes();
    await controller.getRun(await clusterReq(a, { params: { runId: String(new mongoose.Types.ObjectId()) } }), missing);
    assert.equal(missing.statusCode, 404);

    const list = makeRes();
    await controller.listRuns(await clusterReq(a), list);
    assert.equal(list.statusCode, 200);
    assert.deepEqual(list.body.runs.map((r) => r.topic), ['Second topic', 'First topic']);
    assert.ok(list.body.runs.every((r) => !r._keys.includes('runToken')));
    const listB = makeRes();
    await controller.listRuns(await clusterReq(b), listB);
    assert.deepEqual(listB.body.runs.map((r) => r.id), [runB.body.run.id]);
  });

  it('delete: active run 409 RUN_ACTIVE, another workspace 404, own finished run deleted', { timeout: 60_000 }, async () => {
    const a = await seedWorld({ credits: 200 });
    const b = await seedWorld({ credits: 200 });
    const gate = deferred();
    groupImpl = async () => { await gate.promise; return { clusters: fixtureClusters(), model: 'm', api: 'responses' }; };
    const run = await create(a, validBody());
    const id = run.body.run.id;

    const active = makeRes();
    await controller.deleteRun(await clusterReq(a, { params: { runId: id } }), active);
    assert.equal(active.statusCode, 409);
    assert.equal(active.body.code, 'RUN_ACTIVE');

    gate.resolve();
    await runner.__test.whenIdle();

    const cross = makeRes();
    await controller.deleteRun(await clusterReq(b, { params: { runId: id } }), cross);
    assert.equal(cross.statusCode, 404);
    assert.equal(await AiSearchClusterRun.countDocuments({ _id: id }), 1, 'another workspace cannot delete it');

    const del = makeRes();
    await controller.deleteRun(await clusterReq(a, { params: { runId: id } }), del);
    assert.equal(del.statusCode, 200);
    assert.deepEqual(del.body, { ok: true });
    assert.equal(await AiSearchClusterRun.countDocuments({ _id: id }), 0);

    const again = makeRes();
    await controller.deleteRun(await clusterReq(a, { params: { runId: id } }), again);
    assert.equal(again.statusCode, 404);
  });
});

describe('getMeta', () => {
  it('price, check price and availability, tracked prompts, recent KR searches, the site domain and the active run', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const res = makeRes();
    await controller.getMeta(await clusterReq(world), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, {
      creditCost: PRICE, aiCheckCost: CHECK_PRICE, aiCheckAvailable: true, maxPrompts: 10, brandDomain: null, activeRunId: null, trackedPrompts: 0, recentSearches: [],
      // v4: the stub evidence has no engineOptions, so ChatGPT alone.
      engines: [{ id: 'chatgpt', label: 'ChatGPT', credits: 5, available: true }],
      moreCost: 10,
      drillCost: PRICE,
      moreCount: { min: 1, max: 8, default: 3 },
      maxPages: 18,
    });

    // Tracked prompts: active and unlocked only. Recent searches: unlocked, newest first, max 8, KR codes.
    const tracker = await AiTracker.create({ workspaceId: world.ws._id, organizationId: world.orgObjectId, name: 'T', domain: 'acme-tracked.com', brandName: 'Acme' }).catch(() => null);
    if (tracker) {
      await AiTrackerPrompt.create([
        { trackerId: tracker._id, prompt: 'best crm for a small team', active: true },
        { trackerId: tracker._id, prompt: 'cheap crm', active: false },
        { trackerId: tracker._id, prompt: 'crm with email', active: true, locked: true },
      ]);
    }
    const now = Date.now();
    await KeywordResearchHistory.create([
      ...Array.from({ length: 9 }, (_, i) => ({ workspaceId: world.ws._id, seedKeyword: `topic ${i}`, country: i === 0 ? 'UK' : 'US', searchedAt: new Date(now - i * 60_000) })),
      { workspaceId: world.ws._id, seedKeyword: 'locked topic', country: 'US', searchedAt: new Date(now + 60_000), locked: true },
    ]);
    const resT = makeRes();
    await controller.getMeta(await clusterReq(world), resT);
    if (tracker) assert.equal(resT.body.trackedPrompts, 1);
    assert.equal(resT.body.recentSearches.length, 8);
    assert.deepEqual(resT.body.recentSearches[0], { topic: 'topic 0', countryCode: 'UK', countryName: 'United Kingdom', searchedAt: new Date(now).toISOString() });
    assert.ok(resT.body.recentSearches.every((r) => r.topic !== 'locked topic'));
    checkAvailable = false;
    const resOff = makeRes();
    await controller.getMeta(await clusterReq(world), resOff);
    assert.equal(resOff.body.aiCheckAvailable, false);
    checkAvailable = true;
    // The tracker's domain would be the brand prefill below: remove it.
    await AiTracker.deleteMany({ workspaceId: world.ws._id });

    await Site.create({ organizationId: world.orgObjectId, workspaceId: world.ws._id, url: 'https://www.acme-site.com/' });
    const gate = deferred();
    groupImpl = async () => { await gate.promise; return { clusters: fixtureClusters(), model: 'm', api: 'responses' }; };
    const run = await create(world, validBody());
    try {
      const res2 = makeRes();
      await controller.getMeta(await clusterReq(world), res2);
      assert.equal(res2.body.brandDomain, 'acme-site.com');
      assert.equal(res2.body.activeRunId, run.body.run.id);
      assert.equal(res2.body.engine, undefined);
    } finally {
      gate.resolve();
    }
  });
});

describe('validation (400 VALIDATION with the field)', () => {
  const cases = [
    ['topic missing', { countryCode: 'US' }, 'topic'],
    ['topic too short', { topic: ' a ', countryCode: 'US' }, 'topic'],
    ['topic too long', { topic: 'x'.repeat(121), countryCode: 'US' }, 'topic'],
    ['topic punctuation only', { topic: '?!?!', countryCode: 'US' }, 'topic'],
    ['topic not a string', { topic: { $gt: '' }, countryCode: 'US' }, 'topic'],
    ['country missing', { topic: 'crm tools' }, 'countryCode'],
    ['country unknown', { topic: 'crm tools', countryCode: 'XX' }, 'countryCode'],
    ['country not served (China)', { topic: 'crm tools', countryCode: 'CN' }, 'countryCode'],
    ['brand domain not a host', { topic: 'crm tools', countryCode: 'US', brandDomain: 'not a domain' }, 'brandDomain'],
    ['brand domain with markup', { topic: 'crm tools', countryCode: 'US', brandDomain: 'evil.com/<script>' }, 'brandDomain'],
    ['brand domain not a string', { topic: 'crm tools', countryCode: 'US', brandDomain: 42 }, 'brandDomain'],
    // Review be-security F7: a bare public suffix would make every site under it "your site".
    ['brand domain a bare public suffix (co.uk)', { topic: 'crm tools', countryCode: 'UK', brandDomain: 'co.uk' }, 'brandDomain'],
    ['brand domain a bare public suffix (com.au)', { topic: 'crm tools', countryCode: 'US', brandDomain: 'https://www.com.au/' }, 'brandDomain'],
    ['brand domain a bare public suffix (co.th)', { topic: 'crm tools', countryCode: 'TH', brandDomain: 'CO.TH' }, 'brandDomain'],
    ['brand domain a bare public suffix (com.sg, from the crawler list)', { topic: 'crm tools', countryCode: 'US', brandDomain: 'com.sg' }, 'brandDomain'],
    // An international name with markup is refused, never cut down to a host.
    ['brand domain international with markup', { topic: 'crm tools', countryCode: 'US', brandDomain: 'bücher.de/<script>' }, 'brandDomain'],
    ['prompts not a list', { topic: 'crm tools', countryCode: 'US', prompts: 'one per line' }, 'prompts'],
    ['prompt too short', { topic: 'crm tools', countryCode: 'US', prompts: ['ok'] }, 'prompts'],
    ['prompt too long', { topic: 'crm tools', countryCode: 'US', prompts: ['x'.repeat(201)] }, 'prompts'],
    ['prompt not text', { topic: 'crm tools', countryCode: 'US', prompts: [12345] }, 'prompts'],
    ['more than 10 prompts', { topic: 'crm tools', countryCode: 'US', prompts: Array.from({ length: 11 }, (_, i) => `prompt number ${i}`) }, 'prompts'],
  ];
  for (const [label, body, field] of cases) {
    it(label, { timeout: 60_000 }, async () => {
      const world = await seedWorld({ credits: 200 });
      const before = await ledger.snapshot(world.orgId);
      const res = await create(world, body);
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.code, 'VALIDATION');
      assert.equal(res.body.field, field);
      assert.ok(typeof res.body.error === 'string' && !/[\u2013\u2014]/.test(res.body.error), 'plain copy, no dashes');
      assert.equal(await AiSearchClusterRun.countDocuments({ workspaceId: world.ws._id }), 0);
      await ledger.assertConservation(before, world.orgId, { settled: 0, label });
    });
  }

  it('accepts: no brand domain, empty prompts, 10 prompts with duplicates, a display-name market', { timeout: 60_000 }, async () => {
    const { readCreateBody } = controller.__test;
    const ok = readCreateBody({ topic: '  CRM   for  teams ', countryCode: 'United Kingdom', brandDomain: '', prompts: [] });
    assert.deepEqual(ok.value, { topic: 'CRM for teams', countryCode: 'UK', countryName: 'United Kingdom', languageName: 'English', brandDomain: null, prompts: [], aiCheck: false, checkEngines: [] });
    const many = readCreateBody({ topic: 'crm', countryCode: 'de', prompts: [...Array.from({ length: 10 }, (_, i) => `prompt ${i}`), 'PROMPT 0', ''] });
    assert.equal(many.value.prompts.length, 10);
    assert.equal(many.value.languageName, 'German');
    assert.equal(readCreateBody({ topic: 'crm', countryCode: 'TW' }).value.languageName, 'Traditional Chinese');
  });

  it('accepts international brand domains in their ASCII form, and real sites under a country suffix (review F5, F7)', () => {
    const { readCreateBody } = controller.__test;
    const brand = (brandDomain) => readCreateBody({ topic: 'crm', countryCode: 'DE', brandDomain });
    assert.equal(brand('bücher.de').value.brandDomain, 'xn--bcher-kva.de');
    assert.equal(brand('https://www.Bücher.de/angebote').value.brandDomain, 'xn--bcher-kva.de');
    assert.equal(brand('ร้านกาแฟ.com').value.brandDomain, 'xn--12c1ctan9ec9hrc.com');
    assert.equal(brand('xn--bcher-kva.de').value.brandDomain, 'xn--bcher-kva.de');
    assert.equal(brand('acme.co.uk').value.brandDomain, 'acme.co.uk');
    assert.equal(brand('shop.acme.com.au').value.brandDomain, 'shop.acme.com.au');
    assert.equal(brand('acme.de').value.brandDomain, 'acme.de');
    assert.equal(brand('acme.io').value.brandDomain, 'acme.io');
    const suffix = brand('co.uk');
    assert.equal(suffix.field, 'brandDomain');
    assert.ok(!/[\u2013\u2014]/.test(suffix.error) && !/SupaRank/.test(suffix.error));
  });

  it('a topic within 120 characters is saved even when emoji make it longer in UTF-16 (review F6)', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const topic = `best pizza places ${'🍕'.repeat(60)}`;
    assert.ok(Array.from(topic).length <= 120 && topic.length > 120);
    const prompt = `which pizza is best ${'🍕'.repeat(150)}`;
    assert.ok(Array.from(prompt).length <= 200 && prompt.length > 200);
    const res = await create(world, validBody({ topic, prompts: [prompt] }));
    assert.equal(res.statusCode, 202, JSON.stringify(res.body));
    await runner.__test.whenIdle();
    const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.equal(run.topic, topic);
    assert.deepEqual(run.userPrompts, [prompt]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Review fixes (kc/reports/review.md): money order, shutdown, cascades, prefill
// ═══════════════════════════════════════════════════════════════════════════

/** Wrap creditService.refund to record the run's state at the moment of each refund. */
function watchRefunds() {
  const original = creditService.refund;
  const seen = [];
  creditService.refund = async (txId) => {
    const run = await AiSearchClusterRun.findOne({ creditTxId: String(txId) }).select('status active credits').lean();
    seen.push(run ? { status: run.status, active: run.active, refunded: run.credits.refunded } : null);
    return original(txId);
  };
  return { seen, restore: () => { creditService.refund = original; } };
}

describe('failure: the refund lands before the failed status (review F4)', () => {
  it('runner path: refunded while the run still reads running; failed and credits.refunded land in one write', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    groupImpl = async () => { const e = new Error('x'); e.code = 'DISCOVERY_EMPTY'; throw e; };
    const watch = watchRefunds();
    // Every write of the run, to prove no write ever made it failed without the refund.
    const writes = [];
    const originalUpdateOne = AiSearchClusterRun.updateOne;
    AiSearchClusterRun.updateOne = function patched(filter, update, ...rest) {
      writes.push(update);
      return originalUpdateOne.call(this, filter, update, ...rest);
    };
    try {
      const res = await create(world, validBody());
      await runner.__test.whenIdle();
      const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
      assert.equal(run.status, 'failed');
      assert.equal(run.credits.refunded, PRICE);
      assert.deepEqual(watch.seen, [{ status: 'running', active: true, refunded: 0 }], 'the hold is refunded before the run reads failed');
      const failedWrites = writes.filter((u) => u && u.$set && u.$set.status === 'failed');
      assert.equal(failedWrites.length, 1);
      assert.deepEqual(failedWrites[0].$max, { 'credits.refunded': PRICE }, 'the refund is in the same update as the failed status');
      await ledger.assertConservation(before, world.orgId, { settled: 0, label: 'F4 runner' });
      await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'F4 runner');
    } finally {
      AiSearchClusterRun.updateOne = originalUpdateOne;
      watch.restore();
    }
  });

  it('sweep path: claimed (fenced) first, refunded, then failed with credits.refunded; the old runner can never finish it', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    const gate = deferred();
    groupImpl = async () => { await gate.promise; return { clusters: fixtureClusters(), model: 'm', api: 'responses' }; };
    runner.__test.setTimings({ heartbeatMs: 60_000 });
    const res = await create(world, validBody());
    const id = res.body.run.id;
    await waitForStage(id);
    const oldToken = (await AiSearchClusterRun.findById(id).lean()).runToken;
    await AiSearchClusterRun.updateOne({ _id: id }, { $set: { heartbeatAt: new Date(Date.now() - 3 * 60 * 1000) } });

    const watch = watchRefunds();
    try {
      assert.equal(await runner.sweepStaleAiSearchClusterRuns(), 1);
    } finally {
      watch.restore();
    }
    assert.deepEqual(watch.seen, [{ status: 'running', active: true, refunded: 0 }], 'refunded while still active, after the claim');
    const swept = await AiSearchClusterRun.findById(id).lean();
    assert.equal(swept.status, 'failed');
    assert.equal(swept.error.code, 'INTERRUPTED');
    assert.equal(swept.credits.refunded, PRICE);
    assert.notEqual(swept.runToken, oldToken, 'the claim fenced the old runner out');

    gate.resolve();
    await runner.__test.whenIdle();
    const after = await AiSearchClusterRun.findById(id).lean();
    assert.equal(after.status, 'failed');
    assert.equal(after.credits.charged, 0);
    await ledger.assertConservation(before, world.orgId, { settled: 0, label: 'F4 sweep' });
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'F4 sweep');
  });
});

describe('graceful shutdown: abortInFlight (review F5)', () => {
  it('fails the runs in flight as INTERRUPTED and refunds them now; the pipeline can no longer finish them', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    const gate = deferred();
    groupImpl = async () => { await gate.promise; return { clusters: fixtureClusters(), model: 'm', api: 'responses' }; };
    const res = await create(world, validBody());
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await AiSearchClusterRun.findById(res.body.run.id).lean()).status, 'running');

    assert.equal(await runner.abortInFlight({ timeoutMs: 5000 }), 1);
    const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.equal(run.status, 'failed');
    assert.equal(run.active, false);
    assert.deepEqual(run.error, { code: 'INTERRUPTED', message: runner.ERROR_COPY.INTERRUPTED });
    assert.equal(run.credits.refunded, PRICE);
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'F5');

    gate.resolve();
    await runner.__test.whenIdle();
    const after = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.equal(after.status, 'failed', 'the pipeline that kept running cannot write done');
    assert.equal(after.credits.charged, 0);
    await ledger.assertConservation(before, world.orgId, { settled: 0, label: 'F5' });
    assert.equal(await runner.abortInFlight(), 0, 'nothing left in flight');
  });

  it('is bounded by its timeout and never throws', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const gate = deferred();
    groupImpl = async () => { await gate.promise; return { clusters: fixtureClusters(), model: 'm', api: 'responses' }; };
    const res = await create(world, validBody());
    await new Promise((r) => setTimeout(r, 50));
    const original = creditService.refund;
    const slow = deferred();
    creditService.refund = async (txId) => { await slow.promise; return original(txId); };
    try {
      const t0 = Date.now();
      assert.equal(await runner.abortInFlight({ timeoutMs: 100 }), 0);
      assert.ok(Date.now() - t0 < 2000, 'returns at the timeout');
    } finally {
      slow.resolve();
      creditService.refund = original;
    }
    // The abort keeps going in the background once the refund answers.
    for (let i = 0; i < 100; i++) {
      const r = await AiSearchClusterRun.findById(res.body.run.id).select('status').lean();
      if (r.status === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    gate.resolve();
    await runner.__test.whenIdle();
    const run = await AiSearchClusterRun.findById(res.body.run.id).lean();
    assert.equal(run.status, 'failed', 'the late abort still ends the run');
    assert.equal(run.credits.refunded, PRICE);
  });

  it('index.js shutdown calls it before the database closes', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const src = fs.readFileSync(path.join(__dirname, '../../src/index.js'), 'utf8');
    const cleanup = src.slice(src.indexOf('const cleanup = async'));
    const abort = cleanup.indexOf("require('./services/aiSearchClusters/runner').abortInFlight(");
    const close = cleanup.indexOf('mongoose.connection.close()');
    assert.ok(abort > 0, 'abortInFlight is called in cleanup');
    assert.ok(close > abort, 'before mongoose closes');
  });
});

describe('a delivered run whose settle failed is settled later, not refunded (review F2)', () => {
  it('the credit orphan sweep settles the hold of a done run and records the charge', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    const original = creditService.settle;
    creditService.settle = async () => { throw new Error('write conflict'); };
    let id;
    try {
      const res = await create(world, validBody());
      id = res.body.run.id;
      await runner.__test.whenIdle();
    } finally {
      creditService.settle = original;
    }
    const run = await AiSearchClusterRun.findById(id).lean();
    assert.equal(run.status, 'done', 'the result is delivered first');
    assert.equal(run.credits.charged, 0, 'not settled yet');
    assert.equal((await pendingTx(world.orgId)).length > 0, true, 'the hold is still pending');

    const sweep = await creditService.sweepOrphanedPendingCredits({ olderThanMs: 0, logPrefix: '[test]' });
    assert.ok(sweep.settledDelivered >= 1);
    const after = await AiSearchClusterRun.findById(id).lean();
    assert.equal(after.credits.charged, PRICE);
    await ledger.assertConservation(before, world.orgId, { settled: PRICE, label: 'F2 settled' });
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'F2');
    const txs = await CreditTransaction.find({ organizationId: world.orgId, 'metadata.runId': id }).lean();
    assert.ok(txs.length > 0 && txs.every((t) => t.status === 'settled'));
  });

  it('a failed run\'s orphaned hold is still refunded', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    const run = await AiSearchClusterRun.create({
      organizationId: world.orgObjectId, workspaceId: world.ws._id, userId: world.userId,
      topic: 'failed long ago', countryCode: 'US', countryName: 'United States',
      status: 'failed', stage: 'failed', active: false,
    });
    await creditService.preDeduct(world.orgId, world.userId, PRICE, 'clusteringRun', { feature: 'clusteringRun', workspaceId: world.ws._id, runId: String(run._id) });
    await creditService.sweepOrphanedPendingCredits({ olderThanMs: 0, logPrefix: '[test]' });
    await ledger.assertConservation(before, world.orgId, { settled: 0, label: 'F2 failed' });
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'F2 failed');
  });
});

describe('create: a hold the link step never stored is refunded (review F3)', () => {
  it('the link write throws: 500, the run is removed, the 25 credits come back now', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    const original = AiSearchClusterRun.findOneAndUpdate;
    AiSearchClusterRun.findOneAndUpdate = function patched(filter, update, ...rest) {
      if (update && update.$set && 'creditTxId' in update.$set) return Promise.reject(new Error('not primary'));
      return original.call(this, filter, update, ...rest);
    };
    let res;
    try {
      res = await create(world, validBody());
    } finally {
      AiSearchClusterRun.findOneAndUpdate = original;
    }
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.code, 'INTERNAL');
    assert.equal(await AiSearchClusterRun.countDocuments({ workspaceId: world.ws._id }), 0);
    await ledger.assertConservation(before, world.orgId, { settled: 0, label: 'F3' });
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'F3');
    assert.equal(calls.group.length, 0);
  });
});

describe('deleting a workspace or an org deletes its runs (review be-money F1, be-security F1/F2)', () => {
  const restores = [];
  const stub = (obj, key, val) => { const prev = obj[key]; obj[key] = val; restores.push(() => { obj[key] = prev; }); };
  beforeEach(() => {
    stub(auditService, 'record', async () => {});
    stub(orgTeardown, 'teardownWorkspace', async () => ({ ok: true, steps: [] }));
    stub(orgTeardown, 'teardownOrganization', async () => ({ ok: true, steps: [] }));
  });
  afterEach(() => { while (restores.length) restores.pop()(); });

  async function ownedWorld() {
    const world = await seedWorld({ credits: 200 });
    await Organization.create({ _id: world.orgObjectId, name: 'Agency', slug: `agency-${world.orgId}`, ownerId: world.userId });
    return world;
  }

  async function finishedRun(world, topic) {
    const res = await create(world, validBody({ topic }));
    await runner.__test.whenIdle();
    return res.body.run.id;
  }

  it('workspace delete: finished and active runs go, the active hold is refunded, the runner cannot settle', { timeout: 60_000 }, async () => {
    const world = await ownedWorld();
    const other = await seedWorld({ credits: 200 });
    const kept = await finishedRun(other, 'Another workspace');
    await finishedRun(world, 'Old topic');
    const afterFirst = await ledger.snapshot(world.orgId);

    const gate = deferred();
    groupImpl = async () => { await gate.promise; return { clusters: fixtureClusters(), model: 'm', api: 'responses' }; };
    const active = await create(world, validBody({ topic: 'Live topic' }));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await AiSearchClusterRun.countDocuments({ workspaceId: world.ws._id }), 2);

    const res = makeRes();
    await require('../../src/controllers/workspaceController').deleteWorkspace(
      { params: { workspaceId: String(world.ws._id) }, user: { userId: world.userId } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(await AiSearchClusterRun.countDocuments({ workspaceId: world.ws._id }), 0, 'every run of the workspace is gone');
    assert.equal(await AiSearchClusterRun.countDocuments({ _id: kept }), 1, 'another workspace keeps its runs');
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'F1 delete');

    gate.resolve();
    await runner.__test.whenIdle();
    assert.equal(await AiSearchClusterRun.countDocuments({ _id: active.body.run.id }), 0, 'the runner does not bring it back');
    await ledger.assertConservation(afterFirst, world.orgId, { settled: 0, label: 'F1 active refunded' });
  });

  it('admin cascade: workspace runs go with the workspaces, and org runs by organizationId too', { timeout: 60_000 }, async () => {
    const admin = require('../../src/controllers/adminController');
    const world = await ownedWorld();
    await Subscription.deleteMany({ organizationId: world.orgObjectId }); // no Stripe call
    await finishedRun(world, 'Org topic');
    // A run whose workspace was already deleted elsewhere (no workspace left to scope by).
    await AiSearchClusterRun.create({
      organizationId: world.orgObjectId, workspaceId: new mongoose.Types.ObjectId(), userId: world.userId,
      topic: 'orphaned', countryCode: 'US', countryName: 'United States', status: 'done', stage: 'done', active: false,
    });
    const other = await seedWorld({ credits: 200 });
    const kept = await finishedRun(other, 'Kept topic');

    await admin.cascadeDeleteOrganization(world.orgObjectId);
    assert.equal(await AiSearchClusterRun.countDocuments({ organizationId: world.orgObjectId }), 0);
    assert.equal(await AiSearchClusterRun.countDocuments({ _id: kept }), 1, 'another org keeps its runs');

    // cascadeDeleteWorkspaces alone (the orphan-workspace path of a user delete).
    const loose = await seedWorld({ credits: 200 });
    await finishedRun(loose, 'Loose topic');
    await admin.cascadeDeleteWorkspaces([loose.ws._id]);
    assert.equal(await AiSearchClusterRun.countDocuments({ workspaceId: loose.ws._id }), 0);
  });
});

describe('getMeta brand prefill (SPEC A4; review F6, be-security F3, ASC-5, fe-flow F7)', () => {
  it('the AI Tracker monitor domain comes first, even with no site', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    await AiTracker.create({ workspaceId: world.ws._id, domain: 'https://www.Acme-Monitor.com/' });
    const res = makeRes();
    await controller.getMeta(await clusterReq(world), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.brandDomain, 'acme-monitor.com');
  });

  it('the monitor wins over the site; the oldest monitor is used', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    await Site.create({ organizationId: world.orgObjectId, workspaceId: world.ws._id, url: 'https://www.acme-site.com/' });
    await AiTracker.create({ workspaceId: world.ws._id, domain: 'first-monitor.com' });
    await new Promise((r) => setTimeout(r, 5));
    await AiTracker.create({ workspaceId: world.ws._id, domain: 'second-monitor.com' });
    const res = makeRes();
    await controller.getMeta(await clusterReq(world), res);
    assert.equal(res.body.brandDomain, 'first-monitor.com');
  });

  it('a URL-prefix site on a subdomain prefills its registrable domain', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    await Site.create({ organizationId: world.orgObjectId, workspaceId: world.ws._id, url: 'https://blog.acme-sub.com/' });
    const res = makeRes();
    await controller.getMeta(await clusterReq(world), res);
    assert.equal(res.body.brandDomain, 'acme-sub.com');

    const uk = await seedWorld({ credits: 200 });
    await Site.create({ organizationId: uk.orgObjectId, workspaceId: uk.ws._id, url: 'https://shop.acme.co.uk/' });
    const res2 = makeRes();
    await controller.getMeta(await clusterReq(uk), res2);
    assert.equal(res2.body.brandDomain, 'acme.co.uk', 'a two-level suffix keeps the brand label');
  });

  it('createRun never applies the prefill: no brandDomain on POST means no brand', { timeout: 60_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    await AiTracker.create({ workspaceId: world.ws._id, domain: 'acme-monitor.com' });
    const res = await create(world, validBody());
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.run.brandDomain, null);
    await runner.__test.whenIdle();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// The REAL enrich, evidence and derive modules, global fetch stubbed (no
// vendor is ever reached). gather and group (owned by their own tests) stay
// stubbed so this run is deterministic.
// ═══════════════════════════════════════════════════════════════════════════

describe('end to end with the real enrich + derive modules (fetch stubbed)', () => {
  const ENV_KEYS = ['DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'TRACKER_SCRAPER_ENGINES'];
  const savedEnv = {};
  let realFetch;
  const hosts = [];

  function reply(status, body) {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  before(() => {
    for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
    process.env.DATAFORSEO_LOGIN = 'test-login';
    process.env.DATAFORSEO_PASSWORD = 'test-password';
    process.env.TRACKER_SCRAPER_ENGINES = 'off';
    realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const u = new URL(String(url));
      hosts.push(`${u.host}${u.pathname}`);
      if (u.host === 'api.dataforseo.com' && u.pathname.endsWith('/keyword_overview/live')) {
        const asked = JSON.parse(init.body || '[]')[0].keywords;
        return reply(200, {
          status_code: 20000,
          cost: 0.01,
          tasks: [{
            status_code: 20000,
            result: [{
              items: asked.map((k, i) => ({
                keyword: k,
                keyword_info: { search_volume: 100 + i, cpc: 1.2 },
                keyword_properties: { keyword_difficulty: 20 + i },
                search_intent_info: { main_intent: 'commercial' },
              })),
            }],
          }],
        });
      }
      return reply(500, { error: 'unexpected host in test' });
    };
    runner.__test.resetDeps();
    runner.__test.setDeps({ gather: stubs.gather, group: stubs.group });
  });

  after(() => {
    globalThis.fetch = realFetch;
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    runner.__test.resetDeps();
    runner.__test.setDeps(stubs);
  });

  it('create -> gather -> group -> enrich (one Labs call) -> done, settled, RunDetail shape per types.ts', { timeout: 120_000 }, async () => {
    const world = await seedWorld({ credits: 200 });
    const before = await ledger.snapshot(world.orgId);
    groupImpl = async () => ({ clusters: fixtureClusters(5, { tracked: { 0: [trackedItem(1)] } }), model: 'm', api: 'chat' });
    const res = await create(world, validBody({ brandDomain: 'acme-test.com' }));
    assert.equal(res.statusCode, 202);
    const detailKeys = ['id', 'topic', 'countryCode', 'countryName', 'status', 'stage', 'createdAt', 'finishedAt', 'clusterCount', 'promptCount', 'keywordCount', 'mapKeywordCount',
      'brandCitedClusters', 'checkedClusters', 'brandDomain', 'userPrompts', 'aiCheck', 'engine', 'inputs', 'progress', 'error', 'credits', 'clusters', 'topDomains', 'summary',
      // v4
      'mode', 'parentRunId', 'parentClusterId', 'checkEngines', 'parent', 'children', 'moreCount'];
    assert.deepEqual(Object.keys(res.body.run).sort(), [...detailKeys].sort());
    assert.equal(res.body.run.mode, 'new');
    assert.equal(res.body.run.parent, null);
    assert.deepEqual(res.body.run.children, []);
    await runner.__test.whenIdle();

    const get = makeRes();
    await controller.getRun(await clusterReq(world, { params: { runId: res.body.run.id } }), get);
    const run = get.body.run;
    assert.equal(run.status, 'done', JSON.stringify(run.error));
    assert.deepEqual(Object.keys(run).sort(), [...detailKeys].sort());
    assert.equal(run.aiCheck, false);
    assert.equal(run.engine, null);
    assert.equal(run.inputs.keywordSource, 'kr_history');
    assert.equal(run.clusterCount, 5);
    assert.equal(run.clusters[0].isPillar, true, 'pillar first');
    const c = run.clusters[0];
    assert.deepEqual(Object.keys(c).sort(), ['id', 'name', 'summary', 'keyword', 'keywordVolume', 'difficulty', 'intent', 'intentMix', 'stage', 'isPillar',
      'keywords', 'prompts', 'tracked', 'fanout', 'page', 'evidence', 'demand', 'opportunity', 'answers', 'kept', 'drills'].sort());
    assert.equal(c.kept, false);
    assert.deepEqual(c.answers.map((a) => a.source), ['tracker'], 'the tracker answer is in answers');
    assert.equal(c.keywords[0].keyword, 'crm part 1', 'main keyword first');
    assert.equal(c.keywordVolume, 1000, 'KR volume kept as is');
    assert.equal(c.difficulty, 30, 'KR difficulty kept as is');
    assert.ok(c.keywords.find((k) => k.source === 'question').volume > 0, 'the question was measured');
    assert.ok(c.fanout.every((f) => typeof f.volume === 'number'), 'fan-out measured');
    assert.ok(c.intentMix && Math.abs(Object.values(c.intentMix).reduce((s, v) => s + v, 0) - 1) < 0.01);
    assert.deepEqual(Object.keys(c.tracked[0]).sort(), ['promptId', 'trackerId', 'prompt', 'engine', 'cited', 'mentioned', 'answeredAt'].sort());
    assert.equal(c.evidence.source, 'tracker');
    assert.equal(c.opportunity, 'covered');
    assert.ok(run.clusters.slice(1).every((x) => x.evidence === null && x.opportunity === 'unchecked'));
    assert.equal(run.brandCitedClusters, 1);
    assert.ok(run.topDomains.some((d) => d.domain === 'acme-test.com' && d.isBrand));
    assert.deepEqual(run.credits, { charged: PRICE, refunded: 0 });
    assert.equal(run.summary.clusters, 5);
    assert.equal(run.summary.tracked, 1);
    assert.equal(run.summary.keywords, 15);
    assert.equal(run.keywordCount, 15);
    assert.ok(run.summary.demand > 0);
    assert.deepEqual(hosts, ['api.dataforseo.com/v3/dataforseo_labs/google/keyword_overview/live'], 'exactly one Labs call, nothing else');

    const list = makeRes();
    await controller.listRuns(await clusterReq(world), list);
    assert.equal(list.body.runs[0].id, run.id);
    assert.equal(list.body.runs[0].clusterCount, 5);
    assert.equal(list.body.runs[0].keywordCount, 15);

    await ledger.assertConservation(before, world.orgId, { settled: PRICE, label: 'real modules' });
    await ledger.assertNoPendingTx({ organizationId: world.orgId }, 'real modules');
  });
});
