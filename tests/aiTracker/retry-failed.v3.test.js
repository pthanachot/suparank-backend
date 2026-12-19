'use strict';
/**
 * Test report v3 (M6): failed checks at monitor level, and their FREE retry.
 *
 * The tester's AceQuiz first scan: AI Overviews failed on "best AI tools for
 * turning lecture slides..."; the engine breakdown said "shown for 5 of 5
 * prompts" (the monitor has 6), totals quietly used 23 of 24 answers, and
 * the only retry was a new full scan (90 credits).
 *  - pure: computePlatformStats failedCount / checkedCount, failedChecksOfScan,
 *    mergeRetriedResults, the retry grid rows, the queued grid;
 *  - real Mongo (helpers/db) + fake vendors (helpers/vendorMock): the
 *    dashboard's failedChecks, POST .../scan/retry-failed (202, 409, 400
 *    NOTHING_TO_RETRY / RETRIES_USED), the run (only the failed check is
 *    asked, merged into the same scan, no new history entry, nothing
 *    charged, vendor cost in the ledger, at most 2 retries), and the scan
 *    status grid while it runs.
 *
 * Run: node --test tests/aiTracker/retry-failed.v3.test.js
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.CHATGPT_API_KEY = 'test-key';
process.env.OPENROUTER_API_KEY = 'test-key';
process.env.PERPLEXITY_API_KEY = 'test-key';
delete process.env.GEMINI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;

const db = require('./helpers/db');
const vendorMock = require('./helpers/vendorMock');
const chatgptFixture = require('./fixtures/chatgpt-responses-clean.json');
const perplexityFixture = require('./fixtures/perplexity-clean.json');
const kimiFixture = require('./fixtures/kimi-analyzer-clean.json');

const Workspace = require('../../src/models/Workspace');
const AiTracker = require('../../src/models/AiTracker');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const AiCostLedger = require('../../src/models/AiCostLedger');
const creditService = require('../../src/services/creditService');
const controller = require('../../src/controllers/aiTrackerController');
const scanEngine = require('../../src/services/aiTrackerScanEngine');

const { computePlatformStats, failedChecksOfScan, failedChecksSummary, queuedRetryProgress, FAILED_RETRY_MAX } = controller.__test;
const { mergeRetriedResults, retryProgressRows, retryProgressPercent } = scanEngine;

// The tester's AceQuiz prompts (report-v3.md), verbatim where quoted.
const SLIDES = 'best AI tools for turning lecture slides into practice exams';
const THAI = 'แอป AI ที่ช่วยทำข้อสอบจากชีทเรียนที่ดีที่สุดคืออะไร';
const WHAT = 'What is AceQuiz?';

const plat = (platformId, over = {}) => ({
  platformId, mentioned: false, cited: false, error: false, position: null, citedUrls: [], citationCount: 0,
  brandRanking: [], aiResponse: `${platformId} answer`, ...over,
});

// ─── pure ──────────────────────────────────────────────────────────────────

describe('computePlatformStats: failed checks count in the coverage (M6)', () => {
  it('AI Overviews 5 answered + 1 failed of 6 prompts: failedCount 1, checkedCount 6', () => {
    const results = [];
    for (let i = 0; i < 6; i++) {
      results.push({ promptId: new mongoose.Types.ObjectId(), prompt: i === 5 ? SLIDES : `prompt ${i}`, platforms: [
        plat('ai_overview', i === 5 ? { error: true, aiResponse: '' } : {}),
        plat('chatgpt'),
      ] });
    }
    const stats = computePlatformStats({ results, competitorResults: [] }, 'acequiz.ai');
    const aio = stats.find((s) => s.platformId === 'ai_overview');
    assert.equal(aio.answeredCount, 5);
    assert.equal(aio.noAnswerCount, 0);
    assert.equal(aio.failedCount, 1);
    assert.equal(aio.errorCount, 1, 'the existing field is unchanged');
    assert.equal(aio.checkedCount, 6, 'the denominator includes the failure: "5 of 6 prompts (1 failed)"');
    const chat = stats.find((s) => s.platformId === 'chatgpt');
    assert.equal(chat.failedCount, 0);
    assert.equal(chat.checkedCount, 6);
  });

  it('no answer is not a failure; an engine with no result has 0 everywhere', () => {
    const results = [
      { promptId: new mongoose.Types.ObjectId(), prompt: 'a', platforms: [plat('ai_mode', { noAnswer: true, aiResponse: '' })] },
      { promptId: new mongoose.Types.ObjectId(), prompt: 'b', platforms: [plat('ai_mode', { error: true })] },
    ];
    const stats = computePlatformStats({ results, competitorResults: [] }, 'acequiz.ai');
    const mode = stats.find((s) => s.platformId === 'ai_mode');
    assert.deepEqual([mode.answeredCount, mode.noAnswerCount, mode.failedCount, mode.checkedCount], [0, 1, 1, 2]);
    const claude = stats.find((s) => s.platformId === 'claude');
    assert.deepEqual([claude.failedCount, claude.checkedCount], [0, 0]);
  });
});

describe('failedChecksOfScan (pure)', () => {
  const ids = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
  const at = new Date('2026-12-19T08:20:00Z');
  const scan = {
    _id: new mongoose.Types.ObjectId(), trigger: 'manual', completedAt: at,
    results: [
      { promptId: ids[0], prompt: SLIDES, platforms: [plat('ai_overview', { error: true }), plat('chatgpt')] },
      { promptId: ids[1], prompt: THAI, platforms: [plat('ai_overview', { noAnswer: true }), plat('chatgpt', { error: true, carried: true })] },
      { promptId: ids[2], prompt: WHAT, platforms: [plat('ai_overview'), plat('gemini', { error: true })] },
      { promptId: ids[3], prompt: 'paused prompt', platforms: [plat('ai_overview', { error: true })] },
    ],
  };
  const active = new Set(ids.slice(0, 3).map(String));

  it('lists the failed checks of active prompts on engines still on; never a carried entry or no answer', () => {
    const { items, checksTotal } = failedChecksOfScan(scan, [], { activeIds: active, engines: ['ai_overview', 'chatgpt'] });
    assert.deepEqual(items, [{ promptId: String(ids[0]), prompt: SLIDES, engine: 'ai_overview' }]);
    assert.equal(checksTotal, 6, 'every check of the active prompts');
  });

  it('with the engine on, the Gemini failure is listed too', () => {
    const { items } = failedChecksOfScan(scan, [], { activeIds: active, engines: ['ai_overview', 'chatgpt', 'gemini'] });
    assert.deepEqual(items.map((x) => x.engine), ['ai_overview', 'gemini']);
  });

  it('a prompt a newer run answered (a one-prompt refresh) is no failure any more', () => {
    const refresh = { _id: new mongoose.Types.ObjectId(), completedAt: new Date(at.getTime() + 60_000), results: [
      { promptId: ids[0], prompt: SLIDES, platforms: [plat('ai_overview'), plat('chatgpt')] },
    ] };
    const older = { _id: new mongoose.Types.ObjectId(), completedAt: new Date(at.getTime() - 60_000), results: [
      { promptId: ids[2], prompt: WHAT, platforms: [plat('gemini')] },
    ] };
    const { items } = failedChecksOfScan(scan, [refresh, older, scan], { activeIds: active, engines: ['ai_overview', 'gemini'] });
    assert.deepEqual(items.map((x) => `${x.prompt}|${x.engine}`), [`${WHAT}|gemini`], 'an OLDER run does not hide a failure');
  });

  it('summary: count, retries left, not retryable while a scan runs or once both retries are used', () => {
    const tracker = { defaultModels: ['ai_overview'], scanStatus: 'ready' };
    const s = failedChecksSummary(scan, [], { ...tracker, defaultModels: [] }, { activeIds: active });
    assert.equal(s, null, 'no engine on: nothing to retry');
    // computeAvailablePlatformIds needs the engine's key: chatgpt has one here.
    const chatScan = { ...scan, results: [{ promptId: ids[0], prompt: SLIDES, platforms: [plat('chatgpt', { error: true }), plat('perplexity')] }] };
    const ok = failedChecksSummary(chatScan, [], { defaultModels: ['chatgpt', 'perplexity'], scanStatus: 'ready' }, { activeIds: active });
    assert.equal(ok.count, 1);
    assert.equal(ok.checksTotal, 2);
    assert.equal(ok.retryable, true);
    assert.equal(ok.retriesLeft, FAILED_RETRY_MAX);
    assert.equal(FAILED_RETRY_MAX, 2);
    const running = failedChecksSummary(chatScan, [], { defaultModels: ['chatgpt'], scanStatus: 'scanning' }, { activeIds: active });
    assert.equal(running.retryable, false);
    const used = failedChecksSummary({ ...chatScan, failedRetries: 2 }, [], { defaultModels: ['chatgpt'], scanStatus: 'ready' }, { activeIds: active });
    assert.deepEqual([used.retryable, used.retriesLeft], [false, 0]);
    assert.equal(failedChecksSummary({ ...chatScan, trigger: 'single' }, [], { defaultModels: ['chatgpt'] }, { activeIds: active }), null, 'a one-prompt refresh is not a full scan');
  });
});

describe('mergeRetriedResults (pure)', () => {
  const a = new mongoose.Types.ObjectId();
  const b = new mongoose.Types.ObjectId();
  const prior = [
    { promptId: a, prompt: SLIDES, platforms: [plat('ai_overview', { error: true, aiResponse: '' }), plat('chatgpt', { aiResponse: 'kept' })] },
    { promptId: b, prompt: THAI, platforms: [plat('perplexity', { error: true, errorNoRetry: true })] },
  ];

  it('replaces only the failed checks, each by the fresh answer of the same prompt and engine', () => {
    const fresh = [
      { promptId: a, prompt: SLIDES, platforms: [plat('ai_overview', { aiResponse: 'AceQuiz (acequiz.ai) turns slides into quizzes.', mentioned: true }), plat('chatgpt', { aiResponse: 'NEW chatgpt' })] },
      { promptId: b, prompt: THAI, platforms: [plat('perplexity', { error: true })] },
    ];
    const out = mergeRetriedResults(prior, fresh);
    assert.equal(out.results[0].platforms[0].aiResponse, 'AceQuiz (acequiz.ai) turns slides into quizzes.');
    assert.equal(out.results[0].platforms[0].error, false);
    assert.equal(out.results[0].platforms[1].aiResponse, 'kept', 'a delivered answer is never overwritten');
    assert.equal(out.results[1].platforms[0].error, true, 'a check that fails again keeps failing');
    assert.equal(out.results[1].platforms[0].errorNoRetry, undefined, 'with its new flags');
    assert.equal(out.recovered, 1);
    assert.deepEqual(out.retried.map((x) => `${x.engine}:${x.ok}`), ['ai_overview:true', 'perplexity:false']);
    assert.equal(prior[0].platforms[0].error, true, 'the input is not mutated');
  });

  it('no fresh answer for a failed check leaves it as it was', () => {
    const out = mergeRetriedResults(prior, []);
    assert.equal(out.results[0], prior[0]);
    assert.equal(out.recovered, 0);
    assert.deepEqual(out.retried, []);
  });
});

describe('the retry grid (pure)', () => {
  const p = [{ _id: 'p1' }, { _id: 'p2' }, { _id: 'p3' }];
  const prior = new Map([['chatgpt|p1', 'd'], ['chatgpt|p2', 'd'], ['chatgpt|p3', 'n'], ['perplexity|p1', 'd'], ['perplexity|p2', 'f'], ['perplexity|p3', 'd']]);

  it('checks this run does not ask show their stored state; the retried one runs', () => {
    const rows = retryProgressRows([
      { platformId: 'chatgpt', status: 'completed', cells: 'sss' },
      { platformId: 'perplexity', status: 'scanning', cells: 'srs' },
    ], p, prior);
    assert.deepEqual(rows.map((r) => r.cells), ['ddn', 'drd']);
    assert.equal(retryProgressPercent(rows), 83, '5 of 6 checks finished');
    const done = retryProgressRows([{ platformId: 'perplexity', status: 'completed', cells: 'sds' }], p, prior);
    assert.equal(done[0].cells, 'ddd');
    assert.equal(retryProgressPercent([]), 100);
  });

  it('the queued grid: every row of the scan, the retried check queued, the rest as stored', () => {
    const scan = { results: [
      { promptId: 'p1', platforms: [plat('chatgpt'), plat('perplexity')] },
      { promptId: 'p2', platforms: [plat('chatgpt'), plat('perplexity', { error: true })] },
      { promptId: 'p3', platforms: [plat('chatgpt', { noAnswer: true })] },
      { promptId: 'gone', platforms: [plat('chatgpt', { error: true })] },
    ] };
    const q = queuedRetryProgress(scan, [{ promptId: 'p2', engine: 'perplexity' }], ['chatgpt', 'perplexity'], new Set(['p1', 'p2', 'p3']));
    assert.deepEqual(q.promptIds, ['p1', 'p2', 'p3']);
    assert.deepEqual(q.platformStatuses.map((s) => `${s.platformId}:${s.status}:${s.cells}`), ['chatgpt:completed:ddn', 'perplexity:queued:dqs']);
  });
});

// ─── real Mongo + fake vendors ─────────────────────────────────────────────

let wsCounter = 931000;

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitIdle(trackerId, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const t = await AiTracker.findById(trackerId).lean();
    if (t && t.scanStatus !== 'pending' && t.scanStatus !== 'scanning') return t;
    await sleep(50);
  }
  throw new Error('the retry did not finish');
}

/** The AceQuiz monitor after its first scan: Perplexity failed on SLIDES. */
async function seedAceQuiz({ failedRetries, scanStatus = 'ready' } = {}) {
  const orgId = new mongoose.Types.ObjectId();
  const ws = await Workspace.create({ workspaceNumber: wsCounter++, userId: new mongoose.Types.ObjectId(), organizationId: orgId, name: `AceQuiz ${wsCounter}` });
  const tracker = await AiTracker.create({
    workspaceId: ws._id, domain: 'acequiz.ai', name: `AceQuiz AI Visibility ${wsCounter}`,
    defaultModels: ['chatgpt', 'perplexity'], scanStatus, lastScanAt: new Date(Date.now() - 10 * 60_000),
  });
  const now = Date.now();
  const mk = (prompt) => AiTrackerPrompt.create({ trackerId: tracker._id, prompt, models: ['chatgpt', 'perplexity'], frequency: 'Weekly', lastScannedAt: new Date(now - 10 * 60_000) });
  const pSlides = await mk(SLIDES);
  const pThai = await mk(THAI);
  const pWhat = await mk(WHAT);
  const scan = await AiTrackerScan.create({
    trackerId: tracker._id, status: 'ready', trigger: 'manual',
    startedAt: new Date(now - 15 * 60_000), completedAt: new Date(now - 10 * 60_000),
    ...(failedRetries != null ? { failedRetries } : {}),
    results: [
      { promptId: pSlides._id, prompt: SLIDES, platforms: [
        plat('chatgpt', { aiResponse: 'Try **Quizlet**, **Knowt** and **AceQuiz**.', mentioned: true, brandRanking: [{ brandName: 'Quizlet', mentionCount: 1 }, { brandName: 'AceQuiz', isTargetBrand: true, mentionCount: 1 }] }),
        plat('perplexity', { error: true, aiResponse: '' }),
      ] },
      { promptId: pThai._id, prompt: THAI, platforms: [plat('chatgpt'), plat('perplexity')] },
      { promptId: pWhat._id, prompt: WHAT, platforms: [
        plat('chatgpt', { mentioned: true, aiResponse: 'AceQuiz is an AI-powered study and exam-prep platform.', brandRanking: [{ brandName: 'AceQuiz', isTargetBrand: true, mentionCount: 1 }] }),
        plat('perplexity', { mentioned: true, aiResponse: 'AceQuiz (acequiz.ai) is an AI study platform.', brandRanking: [{ brandName: 'AceQuiz', isTargetBrand: true, mentionCount: 1 }] }),
      ] },
    ],
    competitorResults: [{ competitorId: new mongoose.Types.ObjectId(), name: 'AceQuiz', isOwn: true, mentions: 3, citations: 0, visibility: 50 }],
  });
  return { orgId, ws, tracker, scan, pSlides, pThai, pWhat };
}

const monitorReq = (ws, tracker, extra = {}) => ({ workspace: ws, user: { userId: new mongoose.Types.ObjectId().toString() }, params: { monitorId: tracker._id.toString() }, body: {}, ...extra });

before(async () => {
  await db.connect();
  await db.clear();
  vendorMock.install();
}, { timeout: 300_000 });

after(async () => {
  vendorMock.uninstall();
  await db.disconnect();
});

beforeEach(() => vendorMock.script({}));

describe('dashboard: failed checks are shown at monitor level (M6)', () => {
  it('failedChecks lists the AceQuiz failure; the engine row counts it', { timeout: 60_000 }, async () => {
    const { ws, tracker, scan, pSlides } = await seedAceQuiz();
    const dash = await call(controller.getMonitor, monitorReq(ws, tracker));
    assert.equal(dash.statusCode, 200);
    const fc = dash.body.failedChecks;
    assert.ok(fc, 'failedChecks is served');
    assert.equal(fc.scanId, String(scan._id));
    assert.equal(fc.count, 1);
    assert.equal(fc.checksTotal, 6, 'totals use 5 of 6 checks');
    assert.equal(fc.retryable, true);
    assert.equal(fc.retriesLeft, 2);
    assert.deepEqual(fc.items, [{ promptId: String(pSlides._id), prompt: SLIDES, engine: 'perplexity' }]);
    const ppx = dash.body.platformStats.find((s) => s.platformId === 'perplexity');
    assert.deepEqual([ppx.answeredCount, ppx.failedCount, ppx.checkedCount], [2, 1, 3]);
  });
});

describe('POST .../scan/retry-failed (M6, contract 4)', () => {
  it('202, asks ONLY the failed check, merges it into the same scan, charges nothing, records the vendor cost', { timeout: 60_000 }, async () => {
    const { orgId, ws, tracker, scan, pSlides } = await seedAceQuiz();
    await creditService.grantGeneralCredits(orgId.toString(), 100, 'retry seed');
    const balanceBefore = await creditService.getBalance(orgId.toString()).catch(() => null);
    const scansBefore = await AiTrackerScan.countDocuments({ trackerId: tracker._id });
    vendorMock.script({
      perplexity: [{ ...vendorMock.jsonReply(perplexityFixture), repeat: true }],
      kimi: [{ ...vendorMock.jsonReply(kimiFixture), repeat: true }],
      chatgpt: [{ ...vendorMock.jsonReply(chatgptFixture), repeat: true }],
    });

    const res = await call(controller.retryFailedChecks, monitorReq(ws, tracker));
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.retrying, 1);
    assert.equal(res.body.retriesLeft, 1);

    const done = await waitIdle(tracker._id);
    assert.equal(done.scanStatus, 'ready');
    assert.equal(done.scanError, null);
    assert.equal(done.currentScanId, null);

    // Only the failed (prompt, engine) pair was asked: no ChatGPT call.
    assert.equal(vendorMock.calls.filter((c) => c.vendor === 'chatgpt').length, 0, 'no other engine asked');
    assert.equal(vendorMock.calls.filter((c) => c.vendor === 'perplexity').length, 1, 'one Perplexity check');

    // Merged into the SAME scan: no new history entry.
    assert.equal(await AiTrackerScan.countDocuments({ trackerId: tracker._id }), scansBefore);
    const after = await AiTrackerScan.findById(scan._id).lean();
    const slides = after.results.find((r) => String(r.promptId) === String(pSlides._id));
    const ppx = slides.platforms.find((p) => p.platformId === 'perplexity');
    assert.equal(ppx.error, false, 'the failed check now has an answer');
    assert.ok(ppx.aiResponse.length > 0);
    assert.equal(slides.platforms.find((p) => p.platformId === 'chatgpt').aiResponse, 'Try **Quizlet**, **Knowt** and **AceQuiz**.', 'the delivered answer is kept');
    assert.equal(after.failedRetries, 1);
    assert.deepEqual(after.lastRetry, { asked: 1, recovered: 1 });
    assert.ok(Array.isArray(after.engines) && after.engines.some((e) => e.id === 'perplexity'), 'engine set recomputed');
    assert.ok(after.recorded && after.recorded.answersMeasured === 6, 'headline numbers recorded over 6 answers');
    const promptAfter = await AiTrackerPrompt.findById(pSlides._id).lean();
    assert.equal(String(promptAfter.engineState?.perplexity?.lastScanId), String(scan._id), 'the scan is the carry source of the recovered check');
    assert.equal(String(new Date(promptAfter.lastScannedAt).getTime()), String(new Date(pSlides.lastScannedAt).getTime()), 'the prompt schedule is not moved');

    // Nothing charged; the vendor cost is in the ledger under the scan.
    const balanceAfter = await creditService.getBalance(orgId.toString()).catch(() => null);
    assert.ok(balanceBefore && balanceAfter, 'balances readable');
    assert.equal(balanceAfter.total, balanceBefore.total, 'no credits used');
    assert.equal(balanceBefore.total, 100);
    const rows = await AiCostLedger.find({ runId: String(scan._id) }).lean();
    assert.ok(rows.length > 0, 'vendor cost recorded against the scan');
    assert.ok(rows.every((r) => !r.metadata || r.metadata.trigger === 'retry_failed'));

    // The dashboard no longer lists it.
    const dash = await call(controller.getMonitor, monitorReq(ws, tracker));
    assert.equal(dash.body.failedChecks, null);
    const stats = dash.body.platformStats.find((s) => s.platformId === 'perplexity');
    assert.deepEqual([stats.answeredCount, stats.failedCount, stats.checkedCount], [3, 0, 3]);
  });

  it('a check that fails again stays listed, with one retry left; the third retry is refused', { timeout: 90_000 }, async () => {
    const { ws, tracker, scan } = await seedAceQuiz({ failedRetries: 1 });
    vendorMock.script({ perplexity: [{ status: 400, text: 'bad request', repeat: true }] });
    const res = await call(controller.retryFailedChecks, monitorReq(ws, tracker));
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.retriesLeft, 0);
    const done = await waitIdle(tracker._id, 60_000);
    assert.equal(done.scanStatus, 'ready', 'no failure banner: the scan itself is fine');
    const after = await AiTrackerScan.findById(scan._id).lean();
    assert.equal(after.failedRetries, 2);
    assert.deepEqual(after.lastRetry, { asked: 1, recovered: 0 });
    const dash = await call(controller.getMonitor, monitorReq(ws, tracker));
    assert.equal(dash.body.failedChecks.count, 1);
    assert.equal(dash.body.failedChecks.retriesLeft, 0);
    assert.equal(dash.body.failedChecks.retryable, false);
    const third = await call(controller.retryFailedChecks, monitorReq(ws, tracker));
    assert.equal(third.statusCode, 400);
    assert.equal(third.body.code, 'RETRIES_USED');
    assert.equal((await AiTracker.findById(tracker._id).lean()).scanStatus, 'ready', 'the lock is not taken');
  });

  it('409 while a scan runs (both route families), 400 when nothing failed', { timeout: 60_000 }, async () => {
    const busy = await seedAceQuiz({ scanStatus: 'scanning' });
    const r409 = await call(controller.retryFailedChecks, monitorReq(busy.ws, busy.tracker));
    assert.equal(r409.statusCode, 409);
    const legacy = await call(controller.retryFailedChecks, { workspace: busy.ws, user: { userId: 'u' }, params: {}, body: {} });
    assert.equal(legacy.statusCode, 409, 'the workspace-level route resolves the same monitor');

    const fine = await seedAceQuiz();
    await AiTrackerScan.updateOne({ _id: fine.scan._id }, { $set: { 'results.0.platforms.1.error': false, 'results.0.platforms.1.aiResponse': 'ok' } });
    const r400 = await call(controller.retryFailedChecks, monitorReq(fine.ws, fine.tracker));
    assert.equal(r400.statusCode, 400);
    assert.equal(r400.body.code, 'NOTHING_TO_RETRY');
    assert.equal(vendorMock.calls.length, 0, 'no vendor reached');
  });

  it('while it runs: the scan grid shows the retried check running and every other one done', { timeout: 60_000 }, async () => {
    const { ws, tracker, scan, pSlides } = await seedAceQuiz();
    vendorMock.script({
      perplexity: [{ ...vendorMock.jsonReply(perplexityFixture), delayMs: 600, repeat: true }],
      kimi: [{ ...vendorMock.jsonReply(kimiFixture), repeat: true }],
    });
    const res = await call(controller.retryFailedChecks, monitorReq(ws, tracker));
    assert.equal(res.statusCode, 202);
    let seen = null;
    const end = Date.now() + 5_000;
    while (Date.now() < end) {
      const st = await call(controller.getMonitorScanStatus, monitorReq(ws, tracker));
      if (st.body.status === 'scanning' && st.body.checks && st.body.checks.cells.some((c) => c.state === 'running')) { seen = st.body; break; }
      await sleep(40);
    }
    assert.ok(seen, 'a running state was served');
    assert.equal(seen.scanScope, 'all');
    assert.equal(seen.checks.checksTotal, 6);
    assert.equal(seen.checks.checksDone, 5);
    const running = seen.checks.cells.filter((c) => c.state === 'running');
    assert.deepEqual(running.map((c) => `${c.engine}|${c.promptId}`), [`perplexity|${String(pSlides._id)}`]);
    // Scan History shows no second, running scan: the run completes the latest one.
    const dash = await call(controller.getMonitor, monitorReq(ws, tracker));
    assert.equal(dash.body.runningScan, null);
    assert.equal(dash.body.failedChecks.retryable, false, 'no second retry while one runs');
    await waitIdle(tracker._id);
    assert.equal((await AiTrackerScan.findById(scan._id).lean()).lastRetry.recovered, 1);
  });
});

// ─── review fixes (independent review of lane F) ───────────────────────────

describe('review: failed checks follow the prompt as it is now (pure)', () => {
  const ids = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
  const scan = {
    _id: new mongoose.Types.ObjectId(), trigger: 'manual', completedAt: new Date('2026-12-19T08:20:00Z'),
    results: [
      { promptId: ids[0], prompt: SLIDES, platforms: [plat('perplexity', { error: true }), plat('chatgpt', { error: true })] },
      { promptId: ids[1], prompt: 'old text', platforms: [plat('perplexity', { error: true }), plat('chatgpt')] },
    ],
  };
  const active = new Set(ids.map(String));

  it('an engine turned off for one prompt is no failure to retry; the item names the prompt as it reads now', () => {
    const prompts = [
      { _id: ids[0], prompt: SLIDES, models: ['chatgpt'] }, // Perplexity turned off for this prompt
      { _id: ids[1], prompt: WHAT, models: [] }, // every engine; text edited since the scan
    ];
    const { items } = failedChecksOfScan(scan, [], { activeIds: active, prompts, engines: ['chatgpt', 'perplexity'] });
    assert.deepEqual(items, [
      { promptId: String(ids[0]), prompt: SLIDES, engine: 'chatgpt' },
      { promptId: String(ids[1]), prompt: WHAT, engine: 'perplexity' },
    ]);
    // Without the documents: as before (every failed check, the stored text).
    const plain = failedChecksOfScan(scan, [], { activeIds: active, engines: ['chatgpt', 'perplexity'] });
    assert.equal(plain.items.length, 3);
    assert.equal(plain.items[2].prompt, 'old text');
  });
});

describe('review: computePlatformStats counts a prompt that failed on every engine (pure)', () => {
  it('a first-scan prompt with no answer anywhere joins failedCount and checkedCount only', () => {
    const view = { results: [0, 1, 2, 3, 4].map((i) => ({ promptId: new mongoose.Types.ObjectId(), prompt: `p${i}`, platforms: [plat('ai_overview'), plat('chatgpt')] })), competitorResults: [] };
    const allFailed = { promptId: new mongoose.Types.ObjectId(), prompt: SLIDES, platforms: [plat('ai_overview', { error: true }), plat('chatgpt', { error: true }), plat('gemini', { error: true, carried: true })] };
    const before = computePlatformStats(view, 'acequiz.ai');
    const stats = computePlatformStats(view, 'acequiz.ai', { failedOnly: [allFailed] });
    const aio = stats.find((s) => s.platformId === 'ai_overview');
    assert.deepEqual([aio.answeredCount, aio.noAnswerCount, aio.failedCount, aio.checkedCount], [5, 0, 1, 6], '"AI Overview shown for 5 of 6 prompts (1 failed)", not "5 of 5"');
    assert.equal(aio.errorCount, 0, 'errorCount stays the view\'s');
    const aioBefore = before.find((s) => s.platformId === 'ai_overview');
    assert.equal(aio.score, aioBefore.score, 'the score is unchanged');
    assert.equal(aio.visibility, aioBefore.visibility);
    // An engine with no answer in the view stays "not scanned" (Dec 19 H4),
    // and a carried entry is never a failed check.
    const gem = stats.find((s) => s.platformId === 'gemini');
    assert.deepEqual([gem.scanned, gem.score, gem.failedCount, gem.checkedCount], [false, null, 0, 0]);
  });
});

describe('review: the free retry is given back only when it never started (M6)', () => {
  const pending = async (tracker, prompts) => AiTracker.updateOne({ _id: tracker._id }, { $set: { scanStatus: 'pending', scanPromptIds: prompts.map((p) => p._id) } });
  const pairOf = (p, engine) => [{ promptId: String(p._id), prompt: p.prompt, engine }];

  it('a run that throws after it started asking keeps the retry used; the monitor is ready again', { timeout: 60_000 }, async () => {
    const { tracker, scan, pSlides, pThai, pWhat } = await seedAceQuiz({ failedRetries: 1 });
    await pending(tracker, [pSlides, pThai, pWhat]);
    const real = scanEngine.runRetryChecks;
    let asked = null;
    scanEngine.runRetryChecks = async (_t, _prompts, pairs) => { asked = pairs; throw new Error('vendor blew up mid-run'); };
    try {
      await controller.executeRetryFailed(tracker._id, null, { scanId: scan._id, pairs: pairOf(pSlides, 'perplexity') });
    } finally {
      scanEngine.runRetryChecks = real;
    }
    assert.deepEqual(asked.map((x) => x.engine), ['perplexity'], 'the run started');
    const after = await AiTrackerScan.findById(scan._id).lean();
    assert.equal(after.failedRetries, 1, 'not given back: the checks were asked');
    assert.equal(after.results[0].platforms[1].error, true, 'nothing merged');
    const t = await AiTracker.findById(tracker._id).lean();
    assert.equal(t.scanStatus, 'ready');
    assert.equal(t.currentScanId, null);
  });

  it('a retry another run took first, or with nothing left to ask, is given back and asks no vendor', { timeout: 60_000 }, async () => {
    // Another run took the monitor (it is not pending any more).
    const a = await seedAceQuiz({ failedRetries: 1 });
    await controller.executeRetryFailed(a.tracker._id, null, { scanId: a.scan._id, pairs: pairOf(a.pSlides, 'perplexity') });
    assert.equal((await AiTrackerScan.findById(a.scan._id).lean()).failedRetries, 0);

    // Perplexity turned off for the prompt between the click and the run.
    const b = await seedAceQuiz({ failedRetries: 1 });
    await pending(b.tracker, [b.pSlides, b.pThai, b.pWhat]);
    await AiTrackerPrompt.updateOne({ _id: b.pSlides._id }, { $set: { models: ['chatgpt'] } });
    await controller.executeRetryFailed(b.tracker._id, null, { scanId: b.scan._id, pairs: pairOf(b.pSlides, 'perplexity') });
    assert.equal((await AiTrackerScan.findById(b.scan._id).lean()).failedRetries, 0, 'given back: nothing was asked');
    const t = await AiTracker.findById(b.tracker._id).lean();
    assert.equal(t.scanStatus, 'ready');
    assert.equal(t.currentScanId, null);
    assert.equal(vendorMock.calls.length, 0, 'no vendor reached');
  });

  it('an engine turned off for the failed prompt: nothing listed, 400 NOTHING_TO_RETRY, no retry used', { timeout: 60_000 }, async () => {
    const { ws, tracker, scan, pSlides } = await seedAceQuiz();
    await AiTrackerPrompt.updateOne({ _id: pSlides._id }, { $set: { models: ['chatgpt'] } });
    const dash = await call(controller.getMonitor, monitorReq(ws, tracker));
    assert.equal(dash.body.failedChecks, null);
    const res = await call(controller.retryFailedChecks, monitorReq(ws, tracker));
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'NOTHING_TO_RETRY');
    assert.equal((await AiTrackerScan.findById(scan._id).lean()).failedRetries, undefined);
    assert.equal((await AiTracker.findById(tracker._id).lean()).scanStatus, 'ready');
  });

  it('dashboard: a prompt that failed on every engine of the first scan counts as failed (5 of 6, not 5 of 5)', { timeout: 60_000 }, async () => {
    const { ws, tracker, scan, pThai } = await seedAceQuiz();
    await AiTrackerScan.updateOne({ _id: scan._id }, { $set: { 'results.1.platforms.0.error': true, 'results.1.platforms.1.error': true } });
    const dash = await call(controller.getMonitor, monitorReq(ws, tracker));
    const ppx = dash.body.platformStats.find((s) => s.platformId === 'perplexity');
    const chat = dash.body.platformStats.find((s) => s.platformId === 'chatgpt');
    assert.deepEqual([ppx.answeredCount, ppx.failedCount, ppx.checkedCount], [1, 2, 3]);
    assert.deepEqual([chat.answeredCount, chat.failedCount, chat.checkedCount], [2, 1, 3]);
    assert.equal(dash.body.failedChecks.count, 3);
    assert.ok(dash.body.failedChecks.items.some((x) => x.promptId === String(pThai._id) && x.engine === 'chatgpt'));
  });
});

describe('review: two retry clicks at the same moment (M6)', () => {
  it('only one passes (202), the other gets 409; one retry is used and one check asked', { timeout: 60_000 }, async () => {
    const { ws, tracker, scan } = await seedAceQuiz();
    vendorMock.script({
      perplexity: [{ ...vendorMock.jsonReply(perplexityFixture), repeat: true }],
      kimi: [{ ...vendorMock.jsonReply(kimiFixture), repeat: true }],
    });
    const [a, b] = await Promise.all([
      call(controller.retryFailedChecks, monitorReq(ws, tracker)),
      call(controller.retryFailedChecks, monitorReq(ws, tracker)),
    ]);
    assert.deepEqual([a.statusCode, b.statusCode].sort(), [202, 409]);
    await waitIdle(tracker._id);
    const after = await AiTrackerScan.findById(scan._id).lean();
    assert.equal(after.failedRetries, 1);
    assert.equal(vendorMock.calls.filter((c) => c.vendor === 'perplexity').length, 1);
  });
});

describe('lead: the per-tier engine cap applies to a retry as to a scan (M6)', () => {
  it('after a downgrade to 1 engine, a failed Perplexity check is not asked and the retry is given back', { timeout: 60_000 }, async () => {
    const tierService = require('../../src/services/tierService');
    const real = tierService.getOrgTierConfig;
    const { tracker, scan, pSlides, pThai, pWhat } = await seedAceQuiz({ failedRetries: 1 });
    await AiTracker.updateOne({ _id: tracker._id }, { $set: { scanStatus: 'pending', scanPromptIds: [pSlides._id, pThai._id, pWhat._id] } });
    tierService.getOrgTierConfig = async () => ({ tier: 'free', config: { maxAiTrackerPlatforms: 1 } });
    try {
      await controller.executeRetryFailed(tracker._id, null, { scanId: scan._id, pairs: [{ promptId: String(pSlides._id), prompt: SLIDES, engine: 'perplexity' }] });
    } finally {
      tierService.getOrgTierConfig = real;
    }
    assert.equal((await AiTrackerScan.findById(scan._id).lean()).failedRetries, 0, 'given back: nothing was asked');
    assert.equal(vendorMock.calls.length, 0, 'no vendor reached');
    const t = await AiTracker.findById(tracker._id).lean();
    assert.equal(t.scanStatus, 'ready');
    assert.equal(t.currentScanId, null);
  });
});
