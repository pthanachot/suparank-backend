'use strict';
/**
 * Dec 19 QA (baseline lane): C2, H4, M6 and the Low "running scan not in
 * history" item.
 *  - C2: the Dec 19 scan (6 engines, ChatGPT from the app) was compared with
 *    the Dec 16 scan (ChatGPT and Perplexity from the API): "down 2 pts" and
 *    61 changes. Only engines both scans have with the same method compare.
 *  - H4: an engine turned on but not scanned showed "0/100 Low".
 *  - M6: the change list says which finished scan pair it is built on.
 *  - Low: the running full scan is served for the top of Scan History.
 * Pure checks with lean scan objects; fake ids only.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const { __test } = require('../../src/controllers/aiTrackerController');
const view = require('../../src/services/aiTrackerView');

const {
  computeChanges, computeTrendData, scanReadyBody, computePlatformStats,
  trendPointBaseline, changesComparisonOf, runningScanEntry,
} = __test;

const P1 = '100000000000000000000001';
const P2 = '100000000000000000000002';
const plat = (platformId, over = {}) => ({
  platformId, mentioned: false, cited: false, error: false, position: null, citedUrls: [], brandRanking: [], rankMethod: 'text-order', ...over,
});
const mentioned = (platformId, over = {}) => plat(platformId, {
  mentioned: true, position: 1, rank: 1, rankTotal: 1,
  brandRanking: [{ brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 1 }], ...over,
});
const scan = (id, at, results, over = {}) => ({
  _id: id, completedAt: new Date(at), trigger: 'refresh_all', status: 'ready', results, ...over,
});

// Dec 16: ChatGPT (API, older result without `source`) and Perplexity (API).
const dec16 = scan('200000000000000000000016', '2026-12-16T04:00:00Z', [
  { promptId: P1, prompt: 'best crm', platforms: [mentioned('chatgpt'), plat('perplexity', { source: 'api' })] },
  { promptId: P2, prompt: 'what is pipedrive', platforms: [mentioned('chatgpt'), mentioned('perplexity', { source: 'api' })] },
]);
// Dec 19: ChatGPT now from the app, Perplexity still API, 2 engines added.
const dec19 = scan('200000000000000000000019', '2026-12-19T04:37:00Z', [
  { promptId: P1, prompt: 'best crm', platforms: [plat('chatgpt', { source: 'app' }), mentioned('perplexity', { source: 'api' }), mentioned('gemini', { source: 'app' }), plat('claude', { source: 'api' })] },
  { promptId: P2, prompt: 'what is pipedrive', platforms: [plat('chatgpt', { source: 'app' }), mentioned('perplexity', { source: 'api' }), mentioned('gemini', { source: 'app' }), plat('claude', { source: 'api' })] },
]);
const active = new Set([P1, P2]);

describe('Dec 19 C2: engine sets', () => {
  it('derives the engine set and method from results (missing source = api)', () => {
    assert.deepEqual(view.deriveEngineSet(dec16.results), [
      { id: 'chatgpt', source: 'api' }, { id: 'perplexity', source: 'api' },
    ]);
    assert.deepEqual(view.scanEngineSet(dec19).map((e) => `${e.id}:${e.source}`), [
      'chatgpt:app', 'claude:api', 'gemini:app', 'perplexity:api',
    ]);
  });

  it('prefers the stored engine set', () => {
    const stored = { ...dec16, engines: [{ id: 'chatgpt', source: 'app' }] };
    assert.deepEqual(view.scanEngineSet(stored), [{ id: 'chatgpt', source: 'app' }]);
  });

  it('a delivered app answer wins over an errored API entry', () => {
    const set = view.deriveEngineSet([
      { platforms: [plat('chatgpt', { error: true }), plat('gemini', { source: 'app', error: true })] },
      { platforms: [plat('chatgpt', { source: 'app' })] },
    ]);
    assert.deepEqual(set, [{ id: 'chatgpt', source: 'app' }, { id: 'gemini', source: 'app' }]);
  });

  it('compares only shared engines with the same method', () => {
    const cmp = view.compareEngineSets(dec19, dec16);
    assert.deepEqual(cmp.engines, ['perplexity']);
    assert.deepEqual(cmp.excluded.map((x) => `${x.id}:${x.reason}`).sort(), [
      'chatgpt:method_changed', 'claude:added', 'gemini:added',
    ]);
    assert.equal(cmp.newBaseline, false);
    assert.equal(cmp.changed, true);
    assert.equal(cmp.baselineReason, 'method_changed');
  });

  it('a removed engine is excluded with reason removed', () => {
    const cmp = view.compareEngineSets(dec16, dec19);
    assert.ok(cmp.excluded.some((x) => x.id === 'gemini' && x.reason === 'removed'));
  });

  it('is null when either side has no engines', () => {
    assert.equal(view.compareEngineSets({ results: [] }, dec16), null);
  });
});

describe('Dec 19 C2: what changed', () => {
  it('lists only the engines both scans share with the same method', () => {
    const items = computeChanges(dec19, dec16, [dec19, dec16], { activeIds: active, ownBrand: 'pipedrive', domain: 'pipedrive.com' });
    assert.ok(items.length > 0);
    for (const c of items) assert.equal(c.platformId, 'perplexity', `unexpected item ${c.platform}: ${c.detail}`);
    // ChatGPT went from mentioned (API) to not mentioned (app): no false loss.
    assert.ok(!items.some((c) => /ChatGPT/.test(c.detail || '')));
    // Added engines are no "newly tracked" flood.
    assert.ok(!items.some((c) => /newly tracked/.test(c.detail || '')));
    assert.ok(items.some((c) => c.type === 'gained' && /Perplexity/.test(c.detail)));
  });

  it('a new baseline (no shared engine) has no changes', () => {
    const before = scan('200000000000000000000010', '2026-12-10T04:00:00Z', [
      { promptId: P1, prompt: 'best crm', platforms: [mentioned('chatgpt')] },
    ]);
    const after = scan('200000000000000000000011', '2026-12-11T04:00:00Z', [
      { promptId: P1, prompt: 'best crm', platforms: [plat('chatgpt', { source: 'app' })] },
    ]);
    assert.equal(view.compareEngineSets(after, before).newBaseline, true);
    assert.deepEqual(computeChanges(after, before, [after, before], { activeIds: active }), []);
  });

  it('an answer read another way than its previous one is not compared', () => {
    const before = scan('200000000000000000000012', '2026-12-12T04:00:00Z', [
      { promptId: P1, prompt: 'best crm', platforms: [mentioned('chatgpt', { source: 'app' })] },
      { promptId: P2, prompt: 'what is pipedrive', platforms: [mentioned('chatgpt', { source: 'app' })] },
    ]);
    const after = scan('200000000000000000000013', '2026-12-13T04:00:00Z', [
      { promptId: P1, prompt: 'best crm', platforms: [plat('chatgpt', { source: 'api', fallbackFrom: 'scraper' })] },
      { promptId: P2, prompt: 'what is pipedrive', platforms: [plat('chatgpt', { source: 'app' })] },
    ]);
    const items = computeChanges(after, before, [after, before], { activeIds: active });
    assert.deepEqual(items.filter((c) => c.type === 'lost').map((c) => c.promptId), [P2]);
  });

  it('unchanged engine sets compare as before', () => {
    const before = scan('200000000000000000000014', '2026-12-14T04:00:00Z', [
      { promptId: P1, prompt: 'best crm', platforms: [mentioned('chatgpt')] },
    ]);
    const after = scan('200000000000000000000015', '2026-12-15T04:00:00Z', [
      { promptId: P1, prompt: 'best crm', platforms: [plat('chatgpt')] },
    ]);
    const items = computeChanges(after, before, [after, before], { activeIds: active });
    assert.ok(items.some((c) => c.type === 'lost' && c.platformId === 'chatgpt'));
  });
});

describe('Dec 19 C2: trend points and score change', () => {
  it('marks the first point after the change as a new baseline with a shared-engine delta', () => {
    const points = computeTrendData([dec19, dec16], [dec19, dec16], active, [], 'pipedrive.com');
    const [older, newest] = points;
    assert.equal(older.newBaseline, undefined);
    assert.equal(newest.newBaseline, true);
    assert.equal(newest.baselineReason, 'method_changed');
    assert.deepEqual(newest.comparison.engines, ['perplexity']);
    assert.ok(Number.isFinite(newest.comparableDelta));
    // Perplexity: 1 of 2 prompts mentioned before, 2 of 2 now: the shared
    // score went up even though the 6-engine total may differ.
    assert.ok(newest.comparableDelta > 0);
    assert.deepEqual(newest.engines.map((e) => e.id), ['chatgpt', 'claude', 'gemini', 'perplexity']);
  });

  it('no marker and no comparableDelta when nothing changed', () => {
    const a = scan('200000000000000000000020', '2026-12-20T04:00:00Z', dec16.results);
    const out = trendPointBaseline(a, dec16, a.results, () => dec16.results);
    assert.equal(out.newBaseline, undefined);
    assert.equal(out.comparableDelta, undefined);
    assert.equal(out.comparison.newBaseline, false);
  });

  it('a removed engine alone is no new baseline', () => {
    const a = scan('200000000000000000000021', '2026-12-21T04:00:00Z', [
      { promptId: P1, prompt: 'best crm', platforms: [mentioned('chatgpt')] },
    ]);
    const out = trendPointBaseline(a, dec16, a.results, () => dec16.results);
    assert.equal(out.newBaseline, undefined);
    assert.equal(out.comparison.excluded[0].reason, 'removed');
  });

  it('dashboard comparison carries the shared engines and the shared delta', () => {
    const points = computeTrendData([dec19, dec16], [dec19, dec16], active, [], 'pipedrive.com');
    const { comparison, meta } = changesComparisonOf(dec19, dec16, points[points.length - 1], { scanStatus: 'ready' });
    assert.deepEqual(comparison.engines, ['perplexity']);
    assert.equal(comparison.scanId, String(dec19._id));
    assert.equal(comparison.previousScanId, String(dec16._id));
    assert.equal(comparison.visibilityDelta, points[points.length - 1].comparableDelta);
    assert.equal(meta.scanRunning, false);
    assert.equal(meta.basedOnScanId, String(dec19._id));
  });

  it('the scan notification uses the shared-engine change and says new baseline', () => {
    const body = scanReadyBody('Pipedrive', 5, 5, {
      recorded: { visibility: 69 }, previousVisibility: 71, scoreDelta: null,
      comparison: { newBaseline: true, baselineReason: 'method_changed' },
    });
    assert.match(body, /Visibility 69\/100\./);
    assert.doesNotMatch(body, /down 2/);
    assert.match(body, /New baseline/);
    const up = scanReadyBody('Pipedrive', 5, 5, { recorded: { visibility: 69 }, previousVisibility: 71, scoreDelta: 3 });
    assert.match(up, /up 3 pts/);
    // Without scoreDelta the old rule holds.
    const old = scanReadyBody('Pipedrive', 5, 5, { recorded: { visibility: 69 }, previousVisibility: 71 });
    assert.match(old, /down 2 pts/);
    assert.doesNotMatch(body, /\u2014/);
  });
});

describe('Dec 19 M6 and Low: running scan', () => {
  it('changesMeta says a scan is running and which finished scan the list is from', () => {
    const { meta } = changesComparisonOf(dec19, dec16, null, { scanStatus: 'scanning' });
    assert.equal(meta.scanRunning, true);
    assert.equal(meta.basedOnScanId, String(dec19._id));
    assert.equal(meta.previousScanId, String(dec16._id));
  });

  it('the running full scan is a Scan History entry; none for one prompt or when idle', () => {
    const entry = runningScanEntry({
      scanStatus: 'scanning', scanScope: 'all', currentScanId: '300000000000000000000001',
      scanStartedAt: new Date('2026-12-19T04:30:00Z'), scanPromptsDone: 1, scanPromptsTotal: 5,
    });
    assert.equal(entry.status, 'running');
    assert.equal(entry.scanId, '300000000000000000000001');
    assert.equal(entry.startedAt, '2026-12-19T04:30:00.000Z');
    assert.equal(entry.promptsDone, 1);
    assert.equal(entry.promptsTotal, 5);
    assert.equal(runningScanEntry({ scanStatus: 'scanning', scanScope: 'single' }), null);
    assert.equal(runningScanEntry({ scanStatus: 'ready' }), null);
    assert.equal(runningScanEntry({ scanStatus: 'pending', scanScope: 'all' }).queued, true);
  });
});

describe('Dec 19 review: no false baselines, no duplicate running row', () => {
  const { scanStillRunning, monitorScoreTrend, scoreHistoryPoints } = __test;

  it('an engine whose every answer failed has an unknown method, not api', () => {
    const outage = [
      { promptId: P1, platforms: [plat('chatgpt', { error: true }), mentioned('perplexity', { source: 'api' })] },
      { promptId: P2, platforms: [plat('chatgpt', { error: true }), mentioned('perplexity', { source: 'api' })] },
    ];
    assert.deepEqual(view.deriveEngineSet(outage), [{ id: 'chatgpt', source: null }, { id: 'perplexity', source: 'api' }]);
    const appDay = { results: [{ promptId: P1, platforms: [plat('chatgpt', { source: 'app' }), plat('perplexity', { source: 'api' })] }] };
    const outageDay = { results: outage };
    // Neither the outage day nor the day after is a method change.
    for (const [cur, prev] of [[outageDay, appDay], [appDay, outageDay]]) {
      const cmp = view.compareEngineSets(cur, prev);
      assert.equal(cmp.changed, false);
      assert.deepEqual(cmp.engines.sort(), ['chatgpt', 'perplexity']);
    }
    // A stored null stays unknown.
    assert.deepEqual(view.scanEngineSet({ engines: [{ id: 'chatgpt', source: null }] }), [{ id: 'chatgpt', source: null }]);
  });

  it('a Google surface without a stated source answered as the app', () => {
    assert.deepEqual(view.deriveEngineSet([{ platforms: [plat('ai_overview'), plat('ai_mode', { error: true })] }]), [
      { id: 'ai_mode', source: 'app' }, { id: 'ai_overview', source: 'app' },
    ]);
    assert.equal(view.sameAnswerSource(plat('ai_overview'), plat('ai_overview', { source: 'app' })), true);
  });

  it('a run whose results are already saved is no longer running', () => {
    const tracker = { scanStatus: 'scanning', scanScope: 'all', currentScanId: dec19._id };
    assert.equal(scanStillRunning(tracker, dec19), false);
    assert.equal(scanStillRunning(tracker, dec16), true);
    assert.equal(runningScanEntry(tracker, dec19), null);
    assert.equal(runningScanEntry(tracker, dec16).status, 'running');
    assert.equal(changesComparisonOf(dec19, dec16, null, tracker).meta.scanRunning, false);
    assert.equal(changesComparisonOf(dec16, null, null, tracker).meta.scanRunning, true);
    assert.equal(scanStillRunning({ scanStatus: 'pending', currentScanId: null }, dec19), true);
  });

  it('the monitor card shows no change across an engine or method change', () => {
    const pts = (...list) => list.map(([score, engineSet]) => ({ at: null, score, version: 2, ...(engineSet ? { engineSet } : {}) }));
    const two = [{ id: 'chatgpt', source: 'api' }, { id: 'perplexity', source: 'api' }];
    const six = [{ id: 'chatgpt', source: 'app' }, { id: 'perplexity', source: 'api' }, { id: 'gemini', source: 'app' }];
    const out = monitorScoreTrend(pts([71, two], [69, six]), 69);
    assert.equal(out.visibilityDelta, null);
    assert.equal(out.newBaseline, true);
    assert.equal(out.baselineReason, 'method_changed');
    assert.deepEqual(out.scoreHistory, [71, 69]);
    // Same engines: the change as before (and no extra keys).
    assert.deepEqual(monitorScoreTrend(pts([71, two], [69, two]), 69), { scoreHistory: [71, 69], visibilityDelta: -2 });
    // A removed engine alone is no new baseline.
    const removedOnly = monitorScoreTrend(pts([71, two], [69, [{ id: 'perplexity', source: 'api' }]]), 69);
    assert.equal(removedOnly.visibilityDelta, -2);
    assert.equal(removedOnly.newBaseline, undefined);
    // Points without engine sets (older readers): unchanged rule.
    assert.equal(monitorScoreTrend(pts([71], [69]), 69).visibilityDelta, -2);
  });

  it('score history points carry the scan engine set', () => {
    const rec = (v) => ({ visibility: v, scoreVersion: 2 });
    const points = scoreHistoryPoints([
      { ...dec19, recorded: rec(69) },
      { ...dec16, recorded: rec(71) },
    ], 2);
    assert.deepEqual(points.map((p) => p.score), [71, 69]);
    assert.deepEqual(points[1].engineSet.map((e) => e.id), ['chatgpt', 'claude', 'gemini', 'perplexity']);
    assert.equal(monitorScoreTrend(points, 69).newBaseline, true);
  });
});

describe('Dec 19 H4: engine never scanned', () => {
  it('has scanned: false and score: null, not 0', () => {
    const stats = computePlatformStats({ results: dec16.results }, 'pipedrive.com');
    const gemini = stats.find((s) => s.platformId === 'gemini');
    assert.equal(gemini.scanned, false);
    assert.equal(gemini.score, null);
    assert.equal(gemini.measured, 0);
    assert.equal(gemini.visibilityScored, false);
    assert.equal(gemini.notScoredReason, 'not_scanned');
    const chatgpt = stats.find((s) => s.platformId === 'chatgpt');
    assert.equal(chatgpt.scanned, true);
    assert.equal(chatgpt.measured, 2);
    assert.ok(Number.isFinite(chatgpt.score));
  });
});
