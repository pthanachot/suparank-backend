'use strict';
/**
 * AI Tracker UX audit (Dec 2026), scan lane: H6 (per-prompt scan progress),
 * M12 (the verb is "Scan" in server copy and credit history) and M17 (the
 * monitor list's freshness inputs and score trend). Pure seams only; the DB
 * paths are covered in retest3-dashboard-db.test.js.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const AiTracker = require('../../src/models/AiTracker');
const controller = require('../../src/controllers/aiTrackerController');
const creditController = require('../../src/controllers/creditController');

const { promptStatesOf, promptsDoneOfStatuses, scanProgressFields } = AiTracker;
const { monitorScoreTrend, scoreHistoryPoints, queuedScanProgress, scanStatusBody, singleRefreshNotice, scanReadyLink } = controller.__test;
const { labelFor } = creditController._history;

const ids = (n) => Array.from({ length: n }, () => new mongoose.Types.ObjectId());
const states = (out) => out.map((s) => s.state);
const engines = (...completed) => completed.map((c, i) => ({ platformId: `e${i}`, status: 'scanning', completed: c }));

describe('promptStatesOf (H6)', () => {
  const five = ids(5);
  it('no prompt ids: null', () => {
    assert.equal(promptStatesOf(null, engines(0), 'scanning'), null);
    assert.equal(promptStatesOf([], engines(0), 'scanning'), null);
  });
  it('pending: every prompt queued', () => {
    assert.deepEqual(states(promptStatesOf(five, engines(2, 2), 'pending')), ['queued', 'queued', 'queued', 'queued', 'queued']);
  });
  it('no engine counts yet (older engine): every prompt queued', () => {
    assert.deepEqual(states(promptStatesOf(five, [{ platformId: 'a', status: 'scanning' }], 'scanning')), Array(5).fill('queued'));
  });
  it('[0,0]: the first prompt is scanning from second 0', () => {
    assert.deepEqual(states(promptStatesOf(five, engines(0, 0), 'scanning')), ['scanning', 'queued', 'queued', 'queued', 'queued']);
  });
  it('[2,2]: 2 done, 1 scanning, 2 queued', () => {
    assert.deepEqual(states(promptStatesOf(five, engines(2, 2), 'scanning')), ['done', 'done', 'scanning', 'queued', 'queued']);
  });
  it('[5,3]: the slow engine decides what is done', () => {
    assert.deepEqual(states(promptStatesOf(five, engines(5, 3), 'scanning')), ['done', 'done', 'done', 'scanning', 'scanning']);
  });
  it('[5,5]: all done', () => {
    assert.deepEqual(states(promptStatesOf(five, engines(5, 5), 'scanning')), Array(5).fill('done'));
  });
  it('keeps the ids as strings, in order', () => {
    assert.deepEqual(promptStatesOf(five, engines(1), 'scanning').map((s) => s.promptId), five.map(String));
  });
});

describe('promptsDoneOfStatuses (H6): prompts every engine answered', () => {
  it('the minimum across engines, clamped to the total', () => {
    assert.equal(promptsDoneOfStatuses(engines(3, 1), 5), 1);
    assert.equal(promptsDoneOfStatuses(engines(7, 9), 5), 5);
    assert.equal(promptsDoneOfStatuses(engines(0, 4), 5), 0);
  });
  it('null when no engine reports a count (the percent fallback applies)', () => {
    assert.equal(promptsDoneOfStatuses([], 5), null);
    assert.equal(promptsDoneOfStatuses([{ platformId: 'a', status: 'queued' }], 5), null);
  });
});

describe('scanProgressFields / scanStatusBody (H6)', () => {
  const run = ids(3);
  const doc = (over) => ({
    scanStatus: 'scanning', scanProgress: 40, scanPromptsDone: 1, scanPromptsTotal: 3, scanStartedAt: new Date('2026-12-17T10:00:00Z'),
    scanPromptIds: run, platformStatuses: engines(2, 1), defaultModels: ['chatgpt'], scanScope: 'all', ...over,
  });
  it('carries per-prompt states only while a scan runs', () => {
    // [2,1]: both answered prompt 1; one engine is on prompt 3, the other on prompt 2.
    assert.deepEqual(states(scanProgressFields(doc()).scanPromptStates), ['done', 'scanning', 'scanning']);
    assert.deepEqual(states(scanProgressFields(doc({ platformStatuses: engines(1, 1) })).scanPromptStates), ['done', 'scanning', 'queued']);
    assert.equal(scanProgressFields(doc({ scanStatus: 'ready' })).scanPromptStates, null);
  });
  it('the status body adds promptStates (additive) next to the counts', () => {
    const body = scanStatusBody(doc());
    assert.deepEqual([body.promptsDone, body.promptsTotal], [1, 3]);
    assert.deepEqual(body.promptStates.map((s) => [s.promptId, s.state]), [[String(run[0]), 'done'], [String(run[1]), 'scanning'], [String(run[2]), 'scanning']]);
    assert.deepEqual(body.platformStatuses.map((p) => p.completed), [2, 1]);
    assert.equal(scanStatusBody(doc({ scanStatus: 'ready' })).promptStates, null);
  });
  it('a queued run starts at "0 of n" with every prompt queued, never "0%"', () => {
    const preset = queuedScanProgress(run);
    assert.deepEqual([preset.scanPromptsDone, preset.scanPromptsTotal, preset.platformStatuses], [0, 3, []]);
    assert.ok(preset.scanStartedAt instanceof Date);
    const body = scanStatusBody(doc({ scanStatus: 'pending', ...preset }));
    assert.deepEqual([body.promptsDone, body.promptsTotal], [0, 3]);
    assert.deepEqual(states(body.promptStates), ['queued', 'queued', 'queued']);
    assert.deepEqual(queuedScanProgress(null).scanPromptsTotal, 0);
  });
  it('the platform status schema keeps `completed` (strict mode would drop it)', () => {
    const t = new AiTracker({ workspaceId: new mongoose.Types.ObjectId(), domain: 'a.com', platformStatuses: [{ platformId: 'chatgpt', status: 'scanning', completed: 2 }], scanPromptIds: run });
    assert.equal(t.platformStatuses[0].completed, 2);
    assert.deepEqual(t.scanPromptIds.map(String), run.map(String));
  });
});

describe('monitorScoreTrend (M17)', () => {
  const pts = (...scores) => scores.map((score, i) => ({ at: `2026-12-0${i + 1}T00:00:00.000Z`, score }));
  it('no points or one: no change', () => {
    assert.deepEqual(monitorScoreTrend([]), { scoreHistory: [], visibilityDelta: null });
    assert.deepEqual(monitorScoreTrend(undefined), { scoreHistory: [], visibilityDelta: null });
    assert.deepEqual(monitorScoreTrend(pts(61)), { scoreHistory: [61], visibilityDelta: null });
  });
  it('latest minus previous, rounded like the card', () => {
    assert.deepEqual(monitorScoreTrend(pts(65, 61)), { scoreHistory: [65, 61], visibilityDelta: -4 });
    assert.deepEqual(monitorScoreTrend(pts(60.6, 61.4, 62.4)), { scoreHistory: [61, 61, 62], visibilityDelta: 1 });
    assert.equal(monitorScoreTrend(pts(50, 50)).visibilityDelta, 0);
  });
  // Review fix (D1): the sparkline's last point is the card's score.
  it('with the card score: served only when the history ends with it', () => {
    assert.deepEqual(monitorScoreTrend(pts(65, 61), 61), { scoreHistory: [65, 61], visibilityDelta: -4 });
    assert.deepEqual(monitorScoreTrend(pts(65, 61.4), 61), { scoreHistory: [65, 61], visibilityDelta: -4 });
    assert.deepEqual(monitorScoreTrend(pts(65, 62), 58), { scoreHistory: [], visibilityDelta: null });
    assert.deepEqual(monitorScoreTrend(pts(65, 62), null), { scoreHistory: [], visibilityDelta: null });
    assert.deepEqual(monitorScoreTrend([], 58), { scoreHistory: [], visibilityDelta: null });
  });
  it('no change across two score methods', () => {
    const mixed = [{ at: 'a', score: 62, version: 1 }, { at: 'b', score: 58, version: 2 }];
    assert.deepEqual(monitorScoreTrend(mixed), { scoreHistory: [62, 58], visibilityDelta: null });
  });
});

describe('scoreHistoryPoints (M17 + D1): one score method per trend', () => {
  const at = (h) => new Date(Date.UTC(2026, 11, 10, h));
  const scan = (h, recorded) => ({ completedAt: at(h), recorded });
  it('oldest first, current method only; absent version is 1', () => {
    const newestFirst = [scan(3, { visibility: 62 }), scan(2, { visibility: 61, scoreVersion: 1 }), scan(1, { visibility: 65 })];
    assert.deepEqual(scoreHistoryPoints(newestFirst, 1).map((p) => p.score), [65, 61, 62]);
  });
  it('stops at the first scan of an older method (never joins 58 to the old 62)', () => {
    const newestFirst = [scan(4, { visibility: 58, scoreVersion: 2 }), scan(3, { visibility: 62 }), scan(2, { visibility: 61 })];
    const pts = scoreHistoryPoints(newestFirst, 2);
    assert.deepEqual(pts.map((p) => [p.score, p.version]), [[58, 2]]);
    assert.deepEqual(monitorScoreTrend(pts, 58), { scoreHistory: [58], visibilityDelta: null });
  });
  it('newest scan of an older method: no trend (the card recomputes its score)', () => {
    assert.deepEqual(scoreHistoryPoints([scan(3, { visibility: 62 }), scan(2, { visibility: 61 })], 2), []);
  });
  it('newest scan without a score: no trend; an older one without a score is skipped', () => {
    assert.deepEqual(scoreHistoryPoints([scan(3, {}), scan(2, { visibility: 61 })], 1), []);
    assert.deepEqual(scoreHistoryPoints([scan(3, { visibility: null, scoreVersion: 2 }), scan(2, { visibility: 61, scoreVersion: 2 })], 2), []);
    assert.deepEqual(scoreHistoryPoints([scan(3, { visibility: 60 }), scan(2, undefined), scan(1, { visibility: 55 })], 1).map((p) => p.score), [55, 60]);
  });
  it('uses the shared SCORE_VERSION by default (1 until the score service defines it)', () => {
    const shared = require('../../src/services/aiTrackerVisibility').SCORE_VERSION;
    const current = Number.isFinite(shared) ? shared : 1;
    assert.deepEqual(scoreHistoryPoints([scan(2, { visibility: 61, scoreVersion: current })]).map((p) => p.score), [61]);
  });
});

describe('scanReadyLink (H6): where a scan notification goes', () => {
  const base = '/workspace/7/ai-tracker?monitor=m1';
  const link = (over) => scanReadyLink({ workspaceNumber: 7, trackerId: 'm1', trigger: 'refresh_all', nothingDelivered: false, singlePromptId: null, ...over });
  it('a full scan the user started opens its changes', () => {
    assert.equal(link(), `${base}#ait-changes`);
  });
  it('a first scan (setup or its re-run) has nothing to compare: the monitor', () => {
    assert.equal(link({ trigger: 'manual' }), base);
  });
  it('a one-prompt scan opens that prompt', () => {
    assert.equal(link({ trigger: 'single', singlePromptId: 'p9' }), `${base}&prompt=p9`);
  });
  it('a failed run opens the monitor; no workspace number, no link', () => {
    assert.equal(link({ nothingDelivered: true }), base);
    assert.equal(link({ nothingDelivered: true, trigger: 'single', singlePromptId: 'p9' }), base);
    assert.equal(link({ workspaceNumber: null }), '');
  });
});

describe('M12: server copy says "scan", never "refresh"', () => {
  it('a single-prompt scan notification', () => {
    const n = singleRefreshNotice('Pipedrive AI Visibility', { prompt: 'what is Pipedrive', platforms: [] });
    assert.equal(n.title, 'Scan finished: what is Pipedrive');
    assert.ok(!/refresh/i.test(`${n.title} ${n.body}`), n.body);
  });
  it('credit history labels', () => {
    const single = { type: 'deduction', deducted: 5, metadata: { feature: 'aiTrackerScan', estimatedTotal: 5, scope: 'single' } };
    assert.equal(labelFor(single, null), 'AI Tracker single-prompt scan');
    const legacyOne = { type: 'deduction', deducted: 5, metadata: { feature: 'aiTrackerScan', estimatedTotal: 5 } };
    assert.equal(labelFor(legacyOne, 'single'), 'AI Tracker single-prompt scan');
    assert.equal(labelFor(legacyOne, null), 'AI Tracker scan (1 prompt)');
    const full = { type: 'deduction', deducted: 25, metadata: { feature: 'aiTrackerScan', estimatedTotal: 25, scope: 'all', promptCount: 5 } };
    assert.equal(labelFor(full, 'refresh_all'), 'AI Tracker scan (5 prompts)');
  });
});
