/**
 * AI Tracker audit (2026-12-05): the dashboard's carry-forward view, the
 * refresh-all cooldown, bulk pause/resume, hide/show competitors, the free
 * first scan, and "no charge when every engine failed".
 *
 * Real Mongo (helpers/db), vendors mocked at fetch (helpers/vendorMock).
 * Run: node --test tests/aiTracker/dashboard-effective.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const db = require('./helpers/db');
const vendorMock = require('./helpers/vendorMock');
const ledger = require('./helpers/ledger');

const chatgptFixture = require('./fixtures/chatgpt-responses-clean.json');
const kimiFixture = require('./fixtures/kimi-analyzer-clean.json');
const perplexityFixture = require('./fixtures/perplexity-clean.json');

process.env.NODE_ENV = 'test'; // the refresh-all cooldown is skipped in development
process.env.CHATGPT_API_KEY = 'test-key';
process.env.OPENROUTER_API_KEY = 'test-key';
process.env.PERPLEXITY_API_KEY = 'test-key';
delete process.env.GEMINI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;

const Workspace = require('../../src/models/Workspace');
const AiTracker = require('../../src/models/AiTracker');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const AiTrackerCompetitor = require('../../src/models/AiTrackerCompetitor');
const TierConfig = require('../../src/models/TierConfig');
const Subscription = require('../../src/models/Subscription');
const creditService = require('../../src/services/creditService');
const tierService = require('../../src/services/tierService');
const aiTrackerController = require('../../src/controllers/aiTrackerController');

const { refreshAllCooldownUntil } = aiTrackerController.__test;

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
let wsCounter = 995000;

function makeRes() {
  const res = { statusCode: 200, body: undefined };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

async function call(handler, req) {
  const res = makeRes();
  await handler(req, res);
  return res;
}

async function seedWorkspace({ paid = false } = {}) {
  const orgId = new mongoose.Types.ObjectId();
  if (paid) {
    await Subscription.create({
      organizationId: orgId, planId: 'standard-monthly', status: 'active', stripeSubscriptionId: `sub_audit_${orgId}`,
    });
  }
  const ws = await Workspace.create({
    workspaceNumber: wsCounter++,
    userId: new mongoose.Types.ObjectId(),
    organizationId: orgId,
    name: `Audit WS ${wsCounter}`,
  });
  return { orgId: orgId.toString(), ws };
}

async function seedTracker(ws, extra = {}) {
  return AiTracker.create({
    workspaceId: ws._id,
    domain: 'suparank.com',
    name: `Audit Monitor ${wsCounter}-${Math.random().toString(36).slice(2, 7)}`,
    defaultModels: ['chatgpt'],
    scanStatus: 'ready',
    ...extra,
  });
}

// One chatgpt platform row.
function row({ mentioned = false, cited = false, position = null, brands = [], answer = '', urls = [], error = false } = {}) {
  return {
    platformId: 'chatgpt',
    mentioned,
    cited,
    position,
    citationCount: urls.length,
    citedUrls: urls,
    brandRanking: brands.map(([brandName, mentionCount = 1, isTargetBrand = false]) => ({ brandName, mentionCount, isTargetBrand })),
    aiResponse: answer,
    error,
  };
}

function happyVendors() {
  vendorMock.script({
    chatgpt: [{ ...vendorMock.jsonReply(chatgptFixture), repeat: true }],
    perplexity: [{ ...vendorMock.jsonReply(perplexityFixture), repeat: true }],
    kimi: [{ ...vendorMock.jsonReply(kimiFixture), repeat: true }],
  });
}

async function waitForScanToSettle(trackerId, timeoutMs = 45_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const t = await AiTracker.findById(trackerId).lean();
    if (t && !['pending', 'scanning'].includes(t.scanStatus)) return t;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('scan did not settle in time');
}

before(async () => {
  await db.connect();
  await db.clear();
  vendorMock.install();
}, { timeout: 300_000 });

after(async () => {
  vendorMock.uninstall();
  await db.disconnect();
});

beforeEach(async () => {
  vendorMock.script({});
  await TierConfig.deleteMany({});
  tierService.clearTierCache();
});

describe('dashboard carry-forward view (problem 7 + one-prompt refresh)', () => {
  it('aggregates each ACTIVE prompt\'s latest result; deleted / paused prompts drop out; hidden brands leave the table', { timeout: 60_000 }, async () => {
    const { ws } = await seedWorkspace();
    const tracker = await seedTracker(ws, { dismissedCompetitors: ['Noisebrand'] });
    const now = Date.now();
    const mk = (prompt, extra = {}) => AiTrackerPrompt.create({ trackerId: tracker._id, prompt, lastScannedAt: new Date(now - 2 * DAY), ...extra });
    const p1 = await mk('prompt one', { lastScannedAt: new Date(now - HOUR) });
    const p2 = await mk('prompt two');
    const p3 = await mk('prompt three');
    const p4 = await mk('prompt four (paused)', { active: false });
    const p5 = await mk('prompt five (deleted)');
    await AiTrackerPrompt.deleteOne({ _id: p5._id });

    // Scan A: a full scan two days ago, all five prompts.
    await AiTrackerScan.create({
      trackerId: tracker._id, status: 'ready', trigger: 'cron',
      startedAt: new Date(now - 2 * DAY - MIN), completedAt: new Date(now - 2 * DAY),
      results: [
        { promptId: p1._id, prompt: p1.prompt, platforms: [row({ brands: [['Ahrefs', 2]], answer: 'A-p1' })] },
        { promptId: p2._id, prompt: p2.prompt, platforms: [row({ brands: [['Semrush'], ['Noisebrand', 3]], answer: 'A-p2', urls: ['https://semrush.com/x'] })] },
        { promptId: p3._id, prompt: p3.prompt, platforms: [row({ mentioned: true, position: 1, brands: [['Suparank', 1, true], ['Moz']], answer: 'A-p3' })] },
        { promptId: p4._id, prompt: p4.prompt, platforms: [row({ mentioned: true, position: 1, brands: [['Suparank', 1, true]], answer: 'A-p4' })] },
        { promptId: p5._id, prompt: p5.prompt, platforms: [row({ mentioned: true, position: 1, brands: [['Suparank', 1, true]], answer: 'A-p5' })] },
      ],
      competitorResults: [],
    });
    // Scan B: a one-prompt refresh an hour ago (prompt one only).
    await AiTrackerScan.create({
      trackerId: tracker._id, status: 'ready', trigger: 'single',
      startedAt: new Date(now - HOUR - MIN), completedAt: new Date(now - HOUR),
      results: [
        { promptId: p1._id, prompt: p1.prompt, platforms: [row({ mentioned: true, position: 2, brands: [['Suparank', 1, true], ['Ahrefs']], answer: 'B-p1' })] },
      ],
      competitorResults: [],
    });

    const res = await call(aiTrackerController.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    assert.equal(res.statusCode, 200);
    const body = res.body;

    // Headline metrics over p1 (scan B), p2, p3 (scan A) only: 2 of 3 mentioned.
    // Before: the paused and deleted prompts' results counted too (4 of 5).
    assert.equal(body.activePromptCount, 3);
    assert.equal(body.metrics.mentionRate, 67);
    // Share of voice: own 2 mentions vs Ahrefs 1 + Semrush 1 + Moz 1 (Noisebrand hidden).
    assert.equal(body.metrics.shareOfVoice, 40);

    // Competitors span all three active prompts, not just scan B's one.
    const names = body.competitors.filter((c) => !c.isOwn).map((c) => c.name).sort();
    assert.deepEqual(names, ['Ahrefs', 'Moz', 'Semrush']);
    assert.deepEqual(body.hiddenCompetitors, ['Noisebrand']);
    const semrush = body.competitors.find((c) => c.name === 'Semrush');
    assert.equal(semrush.citations, 1, 'citation matched by URL brand');

    // Platform breakdown counts the three active prompts.
    const chatgpt = body.platformStats.find((p) => p.platformId === 'chatgpt');
    assert.equal(chatgpt.mentionCount, 2);

    // Rows for the four existing prompts; answers read back for each latest result.
    assert.equal(body.trackedPrompts.length, 4);
    const answer = (p) => body.trackedPrompts.find((t) => t.id === p._id.toString()).platforms[0].aiResponse;
    assert.equal(answer(p1), 'B-p1');
    assert.equal(answer(p2), 'A-p2');
    assert.equal(answer(p4), 'A-p4', 'a paused prompt still shows its last answer');

    // The chart's latest point is the headline visibility.
    assert.equal(body.trendData[body.trendData.length - 1].value, body.metrics.visibility);

    // No phantom competitor changes from comparing a 1-prompt scan with a 5-prompt one.
    assert.equal(body.changes.filter((c) => c.type === 'competitor').length, 0);
    // The prompt-level change for prompt one is still reported.
    assert.ok(body.changes.some((c) => c.type === 'gained' && c.prompt === p1.prompt));

    assert.equal(body.tracker.scanError, null);
    assert.equal(body.refreshAllAvailableAt, null);
  });

  it('after a normal weekly scan, deltas and trends compare with the previous scan (not "everything new")', { timeout: 30_000 }, async () => {
    // Fixed-rate timers put lastScannedAt on the latest boundary, after the
    // previous scan: the carry window alone held only the newest scan.
    const { ws } = await seedWorkspace();
    const now = Date.now();
    const tracker = await seedTracker(ws, { lastScanAt: new Date(now - HOUR) });
    const boundary = new Date(now - DAY - 5 * HOUR);
    const a = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'weekly one', lastScannedAt: boundary });
    const b = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'weekly two', lastScannedAt: boundary });
    const results = [
      { promptId: a._id, prompt: a.prompt, platforms: [row({ mentioned: true, position: 1, brands: [['Ahrefs', 2], ['Suparank', 1, true]], answer: 'x' })] },
      { promptId: b._id, prompt: b.prompt, platforms: [row({ brands: [['Semrush']], answer: 'y' })] },
    ];
    await AiTrackerScan.create({ trackerId: tracker._id, status: 'ready', trigger: 'cron', completedAt: new Date(now - 8 * DAY), results });
    await AiTrackerScan.create({ trackerId: tracker._id, status: 'ready', trigger: 'cron', completedAt: new Date(now - HOUR), results });

    const res = await call(aiTrackerController.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    for (const c of res.body.competitors) assert.equal(c.visibilityDelta, 0, `${c.name} unchanged`);
    // UX audit (D1): the average of the prompt scores, 70 and 0 (the pooled
    // method gave 50).
    assert.deepEqual(res.body.trendData.map((t) => t.value), [35, 35]);
    assert.ok(res.body.trackedPrompts.every((p) => p.trend === 'stable'));
    assert.equal(res.body.changes.length, 0);
  });

  it('a tracked competitor merges with the detected brand of the same name family', { timeout: 30_000 }, async () => {
    const { ws } = await seedWorkspace();
    const tracker = await seedTracker(ws);
    const p = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'merge prompt', lastScannedAt: new Date() });
    await AiTrackerScan.create({
      trackerId: tracker._id, status: 'ready', trigger: 'cron', completedAt: new Date(),
      results: [{ promptId: p._id, prompt: p.prompt, platforms: [row({ brands: [['Ahrefs Site Explorer', 2]], answer: 'x' })] }],
    });
    await AiTrackerCompetitor.create({ trackerId: tracker._id, name: 'Ahrefs' });
    const res = await call(aiTrackerController.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    const rows = res.body.competitors.filter((c) => !c.isOwn);
    assert.equal(rows.length, 1, 'one row, not a tracked duplicate');
    assert.equal(rows[0].isTracked, true);
    assert.equal(rows[0].mentions, 2);
  });
});

describe('refresh-all cooldown (problem 6)', () => {
  it('only a delivered refresh-all in the last hour starts the clock', { timeout: 30_000 }, async () => {
    const { ws } = await seedWorkspace();
    const tracker = await seedTracker(ws, { lastScanAt: new Date(Date.now() - 2 * MIN) });
    // A delivered answer, as a real Refresh all stores. Gate A1: a Refresh all
    // where no engine ran (no results) must not start the clock.
    const delivered = [{ promptId: new mongoose.Types.ObjectId(), prompt: 'p', platforms: [row({ mentioned: true })] }];
    const scan = (trigger, status, agoMs, results = delivered) => AiTrackerScan.create({
      trackerId: tracker._id, trigger, status, results, startedAt: new Date(Date.now() - agoMs - MIN), completedAt: new Date(Date.now() - agoMs),
    });
    await scan('single', 'ready', 10 * MIN);
    await scan('manual', 'ready', 5 * MIN);
    await scan('cron', 'ready', 2 * MIN);
    await scan('refresh_all', 'failed', 3 * MIN);
    await scan('refresh_all', 'ready', 2 * HOUR);
    await scan('refresh_all', 'ready', 4 * MIN, []);
    assert.equal(await refreshAllCooldownUntil(tracker._id), null, 'single / first / cron scans, a failed refresh-all and one where no engine ran do not block');

    await scan('refresh_all', 'ready', 20 * MIN);
    const until = await refreshAllCooldownUntil(tracker._id);
    assert.ok(until instanceof Date);
    assert.ok(Math.abs(until.getTime() - (Date.now() + 40 * MIN)) < 5000);

    const res = await call(aiTrackerController.triggerMonitorScan, {
      workspace: ws, params: { monitorId: tracker._id.toString() }, user: {}, creditContext: { deductionEnabled: false },
    });
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.code, 'REFRESH_ALL_COOLDOWN');
    assert.match(res.body.error, /in 40 minutes/);
    const fresh = await AiTracker.findById(tracker._id).lean();
    assert.equal(fresh.scanStatus, 'ready', 'a refused trigger leaves the monitor untouched');

    const dash = await call(aiTrackerController.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    assert.equal(dash.body.refreshAllAvailableAt, until.toISOString());
  });
});

describe('bulk pause / resume (problem 3)', () => {
  it('pauses many in one write, holds resume to the per-monitor cap, schedules resumed prompts', { timeout: 30_000 }, async () => {
    await TierConfig.create({ tier: 'standard', displayName: 'Standard', maxAiTrackerPromptsPerMonitor: 3 });
    const { ws } = await seedWorkspace({ paid: true });
    const later = new Date(Date.now() + 7 * DAY);
    const tracker = await seedTracker(ws, { nextScanAt: later });
    const ps = [];
    for (let i = 0; i < 3; i++) ps.push(await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: `bulk ${i}` }));
    const locked = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'bulk locked', locked: true });
    const req = (body) => ({ workspace: ws, params: { monitorId: tracker._id.toString() }, body });

    let res = await call(aiTrackerController.bulkUpdatePrompts, req({ ids: [ps[0]._id.toString(), ps[1]._id.toString(), locked._id.toString()], active: false }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.updated, 2, 'the locked prompt is never changed');
    assert.equal((await AiTrackerPrompt.findById(locked._id).lean()).active, true);

    // Add a fourth active prompt behind the cap check's back, then resume both: 2 + 2 > 3.
    await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'bulk extra' });
    res = await call(aiTrackerController.bulkUpdatePrompts, req({ ids: [ps[0]._id.toString(), ps[1]._id.toString()], active: true }));
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.code, 'PROMPT_CAP_REACHED');

    res = await call(aiTrackerController.bulkUpdatePrompts, req({ ids: [ps[0]._id.toString()], active: true }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.updated, 1);
    const t = await AiTracker.findById(tracker._id).lean();
    assert.ok(t.nextScanAt.getTime() <= Date.now(), 'resumed prompt is scanned with the next daily tick');

    res = await call(aiTrackerController.bulkUpdatePrompts, req({ ids: ['nope'], active: false }));
    assert.equal(res.statusCode, 400);
    res = await call(aiTrackerController.bulkUpdatePrompts, req({ ids: [ps[0]._id.toString()], active: 'no' }));
    assert.equal(res.statusCode, 400);
  });

  it('adding a prompt on a paid plan pulls the next scheduled scan forward', { timeout: 30_000 }, async () => {
    await TierConfig.create({ tier: 'standard', displayName: 'Standard' });
    const { ws } = await seedWorkspace({ paid: true });
    const tracker = await seedTracker(ws, { nextScanAt: new Date(Date.now() + 5 * DAY) });
    const res = await call(aiTrackerController.addMonitorPrompt, {
      workspace: ws, params: { monitorId: tracker._id.toString() }, body: { prompt: 'a brand new prompt' }, user: {},
    });
    assert.equal(res.statusCode, 201);
    const t = await AiTracker.findById(tracker._id).lean();
    assert.ok(t.nextScanAt.getTime() <= Date.now());
  });
});

describe('hide / show competitors (problem 2)', () => {
  it('dismiss is bounded and idempotent; undismiss and tracking show it again', { timeout: 30_000 }, async () => {
    const { ws } = await seedWorkspace();
    const tracker = await seedTracker(ws);
    const req = (body, params = {}) => ({ workspace: ws, params: { monitorId: tracker._id.toString(), ...params }, body });

    assert.equal((await call(aiTrackerController.dismissMonitorSuggestedCompetitor, req({ name: 'Noisebrand' }))).statusCode, 200);
    assert.equal((await call(aiTrackerController.dismissMonitorSuggestedCompetitor, req({ name: 'noisebrand' }))).statusCode, 200);
    assert.deepEqual((await AiTracker.findById(tracker._id).lean()).dismissedCompetitors, ['Noisebrand']);
    assert.equal((await call(aiTrackerController.dismissMonitorSuggestedCompetitor, req({ name: 'x'.repeat(101) }))).statusCode, 400);

    const restored = await call(aiTrackerController.restoreSuggestedCompetitor, req({ name: 'NOISEBRAND' }));
    assert.equal(restored.statusCode, 200);
    assert.equal(restored.body.restored, 1);
    assert.deepEqual((await AiTracker.findById(tracker._id).lean()).dismissedCompetitors, []);

    await call(aiTrackerController.dismissMonitorSuggestedCompetitor, req({ name: 'Ahrefs' }));
    const added = await call(aiTrackerController.addMonitorCompetitor, req({ name: 'Ahrefs' }));
    assert.equal(added.statusCode, 201);
    assert.deepEqual((await AiTracker.findById(tracker._id).lean()).dismissedCompetitors, [], 'tracking a hidden brand shows it again');
    assert.equal((await call(aiTrackerController.addMonitorCompetitor, req({ name: 'Ahrefs' }))).statusCode, 409);

    const removed = await call(aiTrackerController.removeMonitorCompetitor, req({}, { competitorId: added.body.id }));
    assert.equal(removed.statusCode, 200);
  });
});

describe('billing (problem 1 + charge without delivery)', () => {
  it('the first scan after setup is free and runs to completion', { timeout: 90_000 }, async () => {
    const { orgId, ws } = await seedWorkspace();
    await creditService.grantGeneralCredits(orgId, 100, 'audit seed');
    happyVendors();
    const before = await ledger.snapshot(orgId);

    const res = await call(aiTrackerController.setup, {
      workspace: ws, user: { userId: new mongoose.Types.ObjectId().toString() },
      body: { domain: 'suparank.com', prompts: ['first prompt', 'second prompt'], platforms: ['chatgpt'] },
    });
    assert.equal(res.statusCode, 201);
    const settled = await waitForScanToSettle(res.body.trackerId);
    assert.equal(settled.scanStatus, 'ready');
    assert.equal(settled.scanError, null);
    await ledger.assertConservation(before, orgId, { settled: 0, label: 'first scan' });
    await ledger.assertNoPendingTx({}, 'first scan');
    const scan = await AiTrackerScan.findOne({ trackerId: res.body.trackerId }).lean();
    assert.equal(scan.trigger, 'manual');
    assert.equal(scan.results.length, 2);
  });

  it('re-running a first scan that never finished is free, even with no credits (gate estimate 0)', { timeout: 90_000 }, async () => {
    const { orgId, ws } = await seedWorkspace();
    const tracker = await seedTracker(ws, { scanStatus: 'failed', scanError: 'Scan interrupted by server restart', lastScanAt: null });
    await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'retry prompt', models: ['chatgpt'] });
    happyVendors();
    const before = await ledger.snapshot(orgId);

    const { __test: routeTest } = require('../../src/routes/aiTrackerRoutes');
    assert.equal(await routeTest.estimateScanCredits({ params: { workspaceNumber: String(ws.workspaceNumber), monitorId: tracker._id.toString() }, workspace: ws }), 0);

    const res = await call(aiTrackerController.triggerMonitorScan, {
      workspace: ws, params: { monitorId: tracker._id.toString() }, user: {},
      creditContext: { deductionEnabled: true, orgId },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.firstScan, true);
    const settled = await waitForScanToSettle(tracker._id);
    assert.equal(settled.scanStatus, 'ready');
    assert.equal(settled.scanError, null);
    assert.ok(settled.lastScanAt, 'the first scan now finished');
    await ledger.assertConservation(before, orgId, { settled: 0, label: 'first-scan retry' });
    const scan = await AiTrackerScan.findOne({ trackerId: tracker._id }).lean();
    assert.equal(scan.trigger, 'manual', 'does not start the refresh-all cooldown');
  });

  it('a refresh where every engine failed charges nothing, is recorded as failed, and stays due', { timeout: 90_000 }, async () => {
    await TierConfig.create({ tier: 'standard', displayName: 'Standard' });
    const { orgId, ws } = await seedWorkspace({ paid: true });
    await creditService.grantGeneralCredits(orgId, 100, 'audit seed');
    const lastGood = new Date(Date.now() - 3 * DAY);
    const tracker = await seedTracker(ws, { scanStatus: 'pending', defaultModels: ['chatgpt'], lastScanAt: lastGood });
    const p = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'outage prompt', models: ['chatgpt'] });
    vendorMock.script({ chatgpt: [{ status: 500, text: 'boom', repeat: true }] });
    const before = await ledger.snapshot(orgId);

    await aiTrackerController.executeScan(tracker._id, null, { force: true, costAction: 'trackerRefreshAll', bill: true, trigger: 'refresh_all' });

    await ledger.assertConservation(before, orgId, { settled: 0, label: 'all engines failed' });
    await ledger.assertNoPendingTx({}, 'all engines failed');
    assert.equal((await AiTrackerPrompt.findById(p._id).lean()).lastScannedAt, null, 'prompt stays due');
    const t = await AiTracker.findById(tracker._id).lean();
    assert.equal(t.scanStatus, 'failed');
    assert.match(t.scanError, /No AI engine returned an answer/);
    assert.equal(t.lastScanAt.getTime(), lastGood.getTime(), 'lastScanAt does not move');
    assert.ok(t.nextScanAt.getTime() <= Date.now(), 'retried at the next daily tick (paid plan)');
    const scan = await AiTrackerScan.findOne({ trackerId: tracker._id }).lean();
    assert.equal(scan.status, 'failed', 'never becomes a ready scan (no cooldown, not anyone\'s latest result)');
    assert.equal(await refreshAllCooldownUntil(tracker._id), null);
  });
});

// Tracker 2.0 (T4, tracker2-cadence lane): a scheduled scan carries the
// weekly engines (Claude, Perplexity) it did not ask. The dashboard must read
// that day exactly like a day where the engine answered again the same way.
describe('Tracker 2.0: carried answers on the dashboard', () => {
  const carry = require('../../src/services/aiTrackerCarry');

  function engineRow(platformId, { mentioned, answer, brands, urls = [] }) {
    return { ...row({ mentioned, position: mentioned ? 2 : null, brands, answer, urls, cited: urls.length > 0 }), platformId };
  }

  async function twin(ws, variant) {
    const now = Date.now();
    const tracker = await seedTracker(ws, { defaultModels: ['chatgpt', 'perplexity'] });
    const p = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'weekly engine prompt', models: ['chatgpt', 'perplexity'], frequency: 'Daily' });
    const pplx = engineRow('perplexity', { mentioned: true, answer: 'Suparank and Ahrefs, says Perplexity.', brands: [['Suparank', 1, true], ['Ahrefs']], urls: ['https://suparank.com/a'] });
    const day1 = await AiTrackerScan.create({
      trackerId: tracker._id, status: 'ready', trigger: 'cron',
      startedAt: new Date(now - 2 * DAY - MIN), completedAt: new Date(now - 2 * DAY),
      results: [{ promptId: p._id, prompt: p.prompt, platforms: [engineRow('chatgpt', { mentioned: false, answer: 'Ahrefs and Moz.', brands: [['Ahrefs'], ['Moz']] }), pplx] }],
      competitorResults: [],
    });
    const day1Lean = await AiTrackerScan.findById(day1._id).lean();
    const pplx2 = variant === 'carried' ? carry.composeCarriedEntry(day1Lean.results[0].platforms[1], day1Lean) : pplx;
    await AiTrackerScan.create({
      trackerId: tracker._id, status: 'ready', trigger: 'cron',
      startedAt: new Date(now - DAY - MIN), completedAt: new Date(now - DAY),
      results: [{ promptId: p._id, prompt: p.prompt, platforms: [engineRow('chatgpt', { mentioned: true, answer: 'Suparank leads, then Ahrefs.', brands: [['Suparank', 1, true], ['Ahrefs']] }), pplx2] }],
      competitorResults: [],
    });
    const res = await call(aiTrackerController.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    assert.equal(res.statusCode, 200);
    // The answer view's history (one entry per scan, newest first).
    const hist = await call(aiTrackerController.getPromptHistory, { workspace: ws, params: { monitorId: tracker._id.toString(), promptId: p._id.toString() }, query: {} });
    assert.equal(hist.statusCode, 200);
    return { ...res.body, history: hist.body };
  }

  const strip = (x) => JSON.parse(JSON.stringify(x, (k, v) => (['carried', 'carriedFrom', 'id', 'scanId', 'promptId', 'lastChecked', 'lastCheckedAt', 'createdAt'].includes(k) ? undefined : v)));

  it('headline, competitors, engine stats and the prompt row are the same; the carried cell keeps its text and says so', { timeout: 60_000 }, async () => {
    const { ws } = await seedWorkspace({ paid: true });
    const fresh = await twin(ws, 'fresh');
    const carried = await twin(ws, 'carried');
    assert.deepEqual(strip(carried.metrics), strip(fresh.metrics));
    assert.deepEqual(strip(carried.competitors), strip(fresh.competitors));
    assert.deepEqual(strip(carried.platformStats), strip(fresh.platformStats));
    assert.deepEqual(strip(carried.trackedPrompts[0].platforms), strip(fresh.trackedPrompts[0].platforms));
    assert.deepEqual(carried.trackedPrompts[0].trendHistory, fresh.trackedPrompts[0].trendHistory);
    const cell = carried.trackedPrompts[0].platforms.find((pl) => pl.platformId === 'perplexity');
    assert.equal(cell.carried, true);
    assert.ok(cell.carriedFrom.answeredAt, 'answered time served for "Checked Dec 14 (weekly)"');
    assert.equal(cell.aiResponse, 'Suparank and Ahrefs, says Perplexity.', 'text read back from the source scan');
    // No "Lost/Now mentioned on Perplexity" for the carried day.
    const changes = (carried.changes || []).filter((c) => c.platformId === 'perplexity');
    assert.deepEqual(changes, []);
    // Prompt history: the carried day's Perplexity entry has the source text and says it is carried.
    assert.deepEqual(strip(carried.history.entries.map((e) => e.platforms)), strip(fresh.history.entries.map((e) => e.platforms)));
    const histCell = carried.history.entries[0].platforms.find((pl) => pl.platformId === 'perplexity');
    assert.equal(histCell.carried, true);
    assert.equal(histCell.aiResponse, 'Suparank and Ahrefs, says Perplexity.');
  });
});
