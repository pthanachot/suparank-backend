'use strict';
/**
 * AI Tracker UX fix pass, review fixes, through the real handlers and a real
 * Mongo (helpers/db):
 *  - Monitor cards (M17, D1, D2) for scans recorded with the older score
 *    method (every scan before this release): the score, the change chip and
 *    the sparkline are computed from the stored answers, as the dashboard
 *    computes them; "Not scored" only for subject-only monitors; the work is
 *    memoized until something that moves the numbers changes.
 *  - The trend's older carry (D1 parity): a scan recomputed from its answers
 *    scores as the client report scores it, a slower prompt's earlier answer
 *    included.
 *  - The scan email's headline numbers (scanEmailNumbers).
 * Run: node --test tests/aiTracker/review-fixes-db.test.js
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const db = require('./helpers/db');
const Workspace = require('../../src/models/Workspace');
const AiTracker = require('../../src/models/AiTracker');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const controller = require('../../src/controllers/aiTrackerController');
const reportService = require('../../src/services/reportService');

const { scanEmailNumbers, clearMonitorCardMemo, monitorCardMemoSize } = controller.__test;

let wsCounter = 891000;
const DAY = 24 * 60 * 60 * 1000;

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

const brands = (...names) => names.map((n) => ({ brandName: n.replace('*', ''), isTargetBrand: n.endsWith('*'), mentionCount: 1 }));
const plat = (platformId, over) => ({ platformId, mentioned: false, cited: false, error: false, position: null, citedUrls: [], citationCount: 0, brandRanking: [], ...over });
// A first-place mention (score 70, or 100 when cited) and a miss (score 0).
const named = (over = {}) => plat('chatgpt', { mentioned: true, position: 1, rank: 1, rankTotal: 2, aiResponse: '**Pipedrive** leads, then **HubSpot**.', brandRanking: brands('Pipedrive*', 'HubSpot'), ...over });
const missed = () => plat('chatgpt', { aiResponse: '**HubSpot** is the pick.', brandRanking: brands('HubSpot') });
const subjectOnly = () => plat('chatgpt', { ownSubjectOnly: true, aiResponse: 'Alternatives: **HubSpot**.', brandRanking: brands('HubSpot') });

async function seedMonitor(name) {
  const ws = await Workspace.create({
    workspaceNumber: wsCounter++, userId: new mongoose.Types.ObjectId(),
    organizationId: new mongoose.Types.ObjectId(), name: `Review ${name} ${wsCounter}`,
  });
  const tracker = await AiTracker.create({
    workspaceId: ws._id, domain: 'pipedrive.com', name: `${name} ${wsCounter}`, defaultModels: ['chatgpt'], scanStatus: 'ready',
  });
  return { ws, tracker };
}
const scanAt = (tracker, daysAgo, results, extra = {}) => AiTrackerScan.create({
  trackerId: tracker._id, status: 'ready', trigger: 'cron',
  startedAt: new Date(Date.now() - daysAgo * DAY - 60_000), completedAt: new Date(Date.now() - daysAgo * DAY),
  // An older score method: no scoreVersion (every scan before this release).
  recorded: { visibility: 61 },
  results, competitorResults: [], ...extra,
});
const dashboardOf = (s) => call(controller.getMonitor, { workspace: s.ws, params: { monitorId: s.tracker._id.toString() } });
const cardOf = async (s) => (await call(controller.listMonitors, { workspace: s.ws })).body.monitors.find((m) => m.id === s.tracker._id.toString());

before(async () => {
  await db.connect();
  await db.clear();
  clearMonitorCardMemo();
}, { timeout: 300_000 });

after(async () => {
  await db.disconnect();
});

describe('monitor cards from the stored answers (M17, D1, D2)', () => {
  it('scans recorded with the older method: the card shows the dashboard\'s score, change and sparkline', { timeout: 60_000 }, async () => {
    const s = await seedMonitor('Legacy card');
    const p1 = await AiTrackerPrompt.create({ trackerId: s.tracker._id, prompt: 'best CRM software for sales teams', lastScannedAt: new Date() });
    const p2 = await AiTrackerPrompt.create({ trackerId: s.tracker._id, prompt: 'CRM for small business', lastScannedAt: new Date() });
    const r = (pid, prompt, platform) => ({ promptId: pid, prompt, platforms: [platform] });
    await scanAt(s.tracker, 3, [r(p1._id, p1.prompt, named()), r(p2._id, p2.prompt, missed())]);
    await scanAt(s.tracker, 2, [r(p1._id, p1.prompt, named({ cited: true, citedUrls: ['https://www.pipedrive.com/en'] })), r(p2._id, p2.prompt, missed())]);
    await scanAt(s.tracker, 1, [r(p1._id, p1.prompt, named()), r(p2._id, p2.prompt, missed())]);

    const dash = await dashboardOf(s);
    assert.equal(dash.statusCode, 200);
    const trend = dash.body.trendData.map((p) => p.recordedValue);
    assert.deepEqual(trend, [35, 50, 35], 'the dashboard recomputes every point from its answers');

    const card = await cardOf(s);
    assert.equal(card.visibility, dash.body.metrics.visibility);
    assert.equal(card.notScored, undefined);
    // Before the fix: [] and null until two new paid full scans came in.
    assert.deepEqual(card.scoreHistory, trend);
    assert.equal(card.visibilityDelta, -15);
  });

  it('a newest scan recorded with the current method keeps its number; the older points still join', { timeout: 60_000 }, async () => {
    const s = await seedMonitor('Mixed card');
    const p1 = await AiTrackerPrompt.create({ trackerId: s.tracker._id, prompt: 'best CRM software for sales teams', lastScannedAt: new Date() });
    const r = (platform) => [{ promptId: p1._id, prompt: p1.prompt, platforms: [platform] }];
    await scanAt(s.tracker, 2, r(named()));
    await scanAt(s.tracker, 1, r(named({ cited: true, citedUrls: ['https://www.pipedrive.com/en'] })), { recorded: { visibility: 100, scoreVersion: 2 } });
    const card = await cardOf(s);
    assert.equal(card.visibility, 100);
    assert.deepEqual([card.scoreHistory, card.visibilityDelta], [[70, 100], 30]);
  });

  it('memoized: a poll reuses the card until the newest run or the prompts change', { timeout: 60_000 }, async () => {
    const s = await seedMonitor('Memo card');
    const p1 = await AiTrackerPrompt.create({ trackerId: s.tracker._id, prompt: 'best CRM software for sales teams', lastScannedAt: new Date() });
    const p2 = await AiTrackerPrompt.create({ trackerId: s.tracker._id, prompt: 'CRM for small business', lastScannedAt: new Date() });
    const scan = await scanAt(s.tracker, 1, [
      { promptId: p1._id, prompt: p1.prompt, platforms: [named()] },
      { promptId: p2._id, prompt: p2.prompt, platforms: [missed()] },
    ]);
    const first = await cardOf(s);
    assert.equal(first.visibility, 35);
    const size = monitorCardMemoSize();
    assert.ok(size >= 1);

    // The stored answers change behind the memo's back (nothing a poll can
    // see): the poll serves the memoized card, no recompute.
    await AiTrackerScan.updateOne({ _id: scan._id }, { $set: { 'results.1.platforms.0': named() } });
    assert.equal((await cardOf(s)).visibility, 35);
    assert.equal(monitorCardMemoSize(), size);

    // A single-prompt scan is a new newest run: recomputed.
    await AiTrackerScan.create({
      trackerId: s.tracker._id, status: 'ready', trigger: 'single',
      startedAt: new Date(Date.now() - 60_000), completedAt: new Date(),
      results: [{ promptId: p2._id, prompt: p2.prompt, platforms: [named({ cited: true, citedUrls: ['https://www.pipedrive.com/en'] })] }],
      competitorResults: [],
    });
    const dash = await dashboardOf(s);
    const after = await cardOf(s);
    assert.equal(after.visibility, dash.body.metrics.visibility);
    assert.equal(after.visibility, 85);

    // Pausing a prompt changes the prompts that count: recomputed.
    await AiTrackerPrompt.updateOne({ _id: p2._id }, { $set: { active: false } });
    assert.equal((await cardOf(s)).visibility, 70);
  });

  it('D2: "Not scored" only when prompts are subject-only; a monitor with every prompt paused reads 0, like its dashboard', { timeout: 60_000 }, async () => {
    const subj = await seedMonitor('Subject card');
    const ps = await AiTrackerPrompt.create({ trackerId: subj.tracker._id, prompt: 'best Pipedrive alternatives', lastScannedAt: new Date() });
    await scanAt(subj.tracker, 1, [{ promptId: ps._id, prompt: ps.prompt, platforms: [subjectOnly()] }]);
    const subjCard = await cardOf(subj);
    assert.deepEqual([subjCard.visibility, subjCard.notScored], [null, true]);

    const paused = await seedMonitor('Paused card');
    const pp = await AiTrackerPrompt.create({ trackerId: paused.tracker._id, prompt: 'best CRM software for sales teams', lastScannedAt: new Date(), active: false });
    await scanAt(paused.tracker, 1, [{ promptId: pp._id, prompt: pp.prompt, platforms: [named()] }]);
    const dash = await dashboardOf(paused);
    const pausedCard = await cardOf(paused);
    assert.equal(pausedCard.notScored, undefined, 'paused is not "subject only"');
    assert.equal(pausedCard.visibility, dash.body.metrics.visibility);
    assert.equal(pausedCard.visibility, 0);
  });
});

describe('the trend\'s older carry (D1 parity with the client report)', () => {
  it('a recomputed point carries a slower prompt\'s answer from before the window, as the report does', { timeout: 90_000 }, async () => {
    const s = await seedMonitor('Mixed cadence');
    // P1 daily, always named first (70). P2 weekly, never named (0), answered
    // on day -14, -7 and 0. Twelve daily full scans, older score method.
    const p1 = await AiTrackerPrompt.create({ trackerId: s.tracker._id, prompt: 'best CRM software for sales teams', lastScannedAt: new Date(), frequency: 'Daily' });
    const p2 = await AiTrackerPrompt.create({ trackerId: s.tracker._id, prompt: 'CRM for small business', lastScannedAt: new Date(), frequency: 'Weekly' });
    const r1 = () => ({ promptId: p1._id, prompt: p1.prompt, platforms: [named()] });
    const r2 = () => ({ promptId: p2._id, prompt: p2.prompt, platforms: [missed()] });
    await scanAt(s.tracker, 14, [r2()], { recorded: { visibility: 50 } });
    for (let d = 11; d >= 0; d--) {
      await scanAt(s.tracker, d, d === 7 || d === 0 ? [r1(), r2()] : [r1()], { recorded: { visibility: 50 } });
    }

    const dash = await dashboardOf(s);
    assert.equal(dash.statusCode, 200);
    const points = dash.body.trendData;
    assert.equal(points.length, 12);
    // Days -11 to -8 carry P2's day -14 answer, which is before the
    // dashboard's window (they read 70, P1 alone, before the fix).
    assert.deepEqual(points.map((p) => p.recordedValue), Array(12).fill(35));

    // The client report scores the same scans the same way.
    const all = await AiTrackerScan.find({ trackerId: s.tracker._id, status: 'ready' }).sort({ completedAt: -1 }).lean();
    const ids = new Set([p1._id.toString(), p2._id.toString()]);
    for (const p of points) {
      const scan = all.find((x) => x._id.toString() === p.scanId);
      const reportPoint = reportService._scanTrendPoint(scan, { activeIds: ids, recordedIds: ids, carryDesc: all });
      assert.equal(reportPoint.visibility, p.recordedValue, `scan ${p.date}`);
    }

    // The monitor card agrees with the chart.
    const card = await cardOf(s);
    assert.deepEqual(card.scoreHistory, Array(8).fill(35));
    assert.equal(card.visibilityDelta, 0);
  });
});

describe('scan email numbers (D1/D2)', () => {
  const emailMetrics = { visibility: 40, visibilityScored: true, mentionRate: 33, shareOfVoice: 20, citationRate: 10, avgSentiment: 55 };

  it('a full scan uses what it recorded (the notification\'s and Scan History\'s numbers)', () => {
    const summary = { recorded: { visibility: 62, mentionRate: 50, shareOfVoice: 30, citationRate: 25, avgSentiment: 70, scoreVersion: 2 } };
    assert.deepEqual(scanEmailNumbers(emailMetrics, summary), { visibility: 62, mentionRate: 50, shareOfVoice: 30, citationRate: 25, avgSentiment: 70 });
  });

  it('a recorded "not scored" reads Not scored, never 0', () => {
    const summary = { recorded: { visibility: null, mentionRate: 100, shareOfVoice: 0, citationRate: 0, avgSentiment: null, scoreVersion: 2 } };
    assert.equal(scanEmailNumbers(emailMetrics, summary).visibility, 'Not scored');
  });

  it('other runs (single-prompt, nothing recorded) use the email\'s own read', () => {
    assert.deepEqual(scanEmailNumbers(emailMetrics, null), { visibility: 40, mentionRate: 33, shareOfVoice: 20, citationRate: 10, avgSentiment: 55 });
    assert.equal(scanEmailNumbers({ ...emailMetrics, visibility: 0, visibilityScored: false }, null).visibility, 'Not scored');
    assert.deepEqual(scanEmailNumbers(null, null), { visibility: 0, mentionRate: 0, shareOfVoice: 0, citationRate: 0, avgSentiment: null });
  });
});
