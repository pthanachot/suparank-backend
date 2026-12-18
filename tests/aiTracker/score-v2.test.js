'use strict';
/**
 * AI Tracker UX audit (17 Dec 2026), score lane: decisions D1 and D2.
 *  - D1: the Visibility score is the average of the prompt scores (each
 *    prompt counts once), everywhere: headline, Unbranded, platform cards,
 *    trend points, Scan History, monitor list, notifications, client report.
 *  - D2: an answer that names the brand only as the subject of the question
 *    is not scorable; a prompt with no scorable answer is "not scored" and
 *    left out of every average. Mention rate keeps counting every answer.
 * Pure: lean scan objects through the real functions, no DB.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const vis = require('../../src/services/aiTrackerVisibility');
const { __test } = require('../../src/controllers/aiTrackerController');
const report = require('../../src/services/reportService');

const {
  computeMetrics, computeTrendData, computePlatformStats, scanReadyBody, singleRefreshNotice,
  formatTrackedPrompts, legacySubjectOnlyScanIds,
} = __test;

const plat = (platformId, over) => ({ platformId, mentioned: false, cited: false, error: false, position: null, citedUrls: [], brandRanking: [], ...over });
const named = (platformId, over = {}) => plat(platformId, { mentioned: true, position: 1, ...over });
const subjectOnly = (platformId) => plat(platformId, { ownSubjectOnly: true });

const P1 = 'eeeeeeeeeeeeeeeeeeeeeee1';
const P2 = 'eeeeeeeeeeeeeeeeeeeeeee2';
const P3 = 'eeeeeeeeeeeeeeeeeeeeeee3';
const P4 = 'eeeeeeeeeeeeeeeeeeeeeee4';

// P1: named 1st and cited on both engines → 100.
// P2: named 1st on ChatGPT (not cited), missing on Perplexity →
//     50 × 0.4 + 100 × 0.3 + 0 × 0.3 = 50.
// P3: "best Pipedrive alternatives": both answers name the brand only as the
//     subject → not scored.
// P4: missing on both → 0.
// Average of the scored prompts: (100 + 50 + 0) / 3 = 50.
// The old pooled method over every answer gave 65 (subject-only as misses).
function fixtureResults() {
  return [
    { promptId: P1, prompt: 'what is Pipedrive', platforms: [named('chatgpt', { cited: true }), named('perplexity', { cited: true })] },
    { promptId: P2, prompt: 'best CRM software for sales teams', platforms: [named('chatgpt'), plat('perplexity')] },
    { promptId: P3, prompt: 'best Pipedrive alternatives', platforms: [subjectOnly('chatgpt'), subjectOnly('perplexity')] },
    { promptId: P4, prompt: 'CRM for small business in Thailand', platforms: [plat('chatgpt'), plat('perplexity')] },
  ];
}

describe('D2: which answers are scorable', () => {
  it('leaves out failed answers and subject-only answers', () => {
    assert.equal(vis.isScorableAnswer(plat('chatgpt')), true);
    assert.equal(vis.isScorableAnswer(plat('chatgpt', { error: true })), false);
    assert.equal(vis.isScorableAnswer(subjectOnly('chatgpt')), false);
    // A mention that counts wins over a stale subject-only flag.
    assert.equal(vis.isScorableAnswer(named('chatgpt', { ownSubjectOnly: true })), true);
  });

  it('a prompt with only subject-only answers is not scored (null), a partial one is scored on the others', () => {
    assert.equal(vis.promptVisibility([subjectOnly('chatgpt'), subjectOnly('perplexity')]), null);
    assert.equal(vis.allAnswersSubjectOnly([subjectOnly('chatgpt'), plat('perplexity', { error: true })]), true);
    // Named 1st, not cited, on the other engine: 100 × 0.4 + 100 × 0.3 = 70.
    assert.equal(vis.promptVisibility([subjectOnly('chatgpt'), named('perplexity')]), 70);
    // It was a 0 for the miss before: (50 × 0.4 + 100 × 0.3) = 50.
    assert.equal(vis.computeWeightedVisibility([plat('chatgpt'), named('perplexity')]), 50);
    // No answer at all is not "not scored" either: nothing to say.
    assert.equal(vis.promptVisibility([]), null);
    assert.equal(vis.allAnswersSubjectOnly([]), false);
  });
});

describe('one prompt score core (promptScoreRaw)', () => {
  it('is unrounded, null when no answer is scorable; the other helpers are its rounding', () => {
    const cases = [
      [named('chatgpt', { cited: true, position: 2 }), named('perplexity', { position: 5 })],
      [named('chatgpt', { position: null }), plat('gemini')],
      [plat('chatgpt'), plat('gemini', { error: true })],
      [named('chatgpt', { cited: true })],
      [subjectOnly('chatgpt'), named('perplexity')],
      [named('chatgpt', { ownSubjectOnly: true }), plat('perplexity')],
    ];
    for (const platforms of cases) {
      const raw = vis.promptScoreRaw(platforms);
      assert.equal(typeof raw, 'number');
      assert.equal(vis.computeWeightedVisibility(platforms), Math.round(raw));
      assert.equal(vis.promptVisibility(platforms), Math.round(raw));
    }
    // 2 of 3 named, ranks 2 and 5 (scaled 88.9 and 55.6), 1 of 2 linked:
    // 66.7 x 0.4 + 72.2 x 0.3 + 50 x 0.3 = 63.3, not a whole number.
    const raw = vis.promptScoreRaw([named('chatgpt', { cited: true, position: 2 }), named('perplexity', { position: 5 }), plat('gemini')]);
    assert.ok(Math.abs(raw - 63.333) < 0.001, String(raw));
    // 62.5 on paper: one unranked mention and one 2nd of 9 in a stored brand
    // list (87.5, weight 15%). The divisor 0.4 + 0.15 + 0.3 is a hair above
    // 0.85, so the score is 62.4999... → 62. The frontend mirror (utils.ts
    // weightedVisibility, scoreV2.test.tsx) adds it up in the same order.
    const list = (n, at) => Array.from({ length: n }, (_, i) => ({ brandName: i === at ? 'Pipedrive' : `Rival ${i}`, isTargetBrand: i === at }));
    const half = [named('chatgpt', { position: null }), named('perplexity', { position: null, brandRanking: list(9, 1) })];
    assert.ok(Math.abs(vis.promptScoreRaw(half) - 62.5) < 1e-9);
    assert.equal(vis.promptVisibility(half), 62);
    for (const none of [[], null, undefined, [subjectOnly('chatgpt'), plat('gemini', { error: true })]]) {
      assert.equal(vis.promptScoreRaw(none), null);
      assert.equal(vis.computeWeightedVisibility(none), 0);
      assert.equal(vis.promptVisibility(none), null);
    }
  });
});

// Google surfaces (gsport): + `noAnswer`, the prompts whose delivered engines
// all showed no AI answer (their own reason, 0 in these fixtures).
describe('D1: the score is the average of the prompt scores', () => {
  it('averages the rounded prompt scores and counts the not-scored prompts', () => {
    const avg = vis.averagePromptVisibility(fixtureResults());
    assert.deepEqual(avg, { score: 50, scored: 3, notScored: 1, noAnswer: 0 });
  });

  it('a prompt where every engine failed is neither scored nor "not scored"', () => {
    const avg = vis.averagePromptVisibility([...fixtureResults(), { promptId: 'x', platforms: [plat('chatgpt', { error: true })] }]);
    assert.deepEqual(avg, { score: 50, scored: 3, notScored: 1, noAnswer: 0 });
  });

  it('null when no prompt is scored', () => {
    assert.deepEqual(vis.averagePromptVisibility([fixtureResults()[2]]), { score: null, scored: 0, notScored: 1, noAnswer: 0 });
    assert.deepEqual(vis.averagePromptVisibility([]), { score: null, scored: 0, notScored: 0, noAnswer: 0 });
  });

  it('an engine score is the average of its answers, one per prompt', () => {
    // ChatGPT: P1 100, P2 70 (named 1st, not cited), P3 not scored, P4 0 → (100 + 70 + 0) / 3 = 56.7 → 57.
    const chatgpt = fixtureResults().map((r) => r.platforms.find((p) => p.platformId === 'chatgpt'));
    assert.deepEqual(vis.averageAnswerVisibility(chatgpt), { score: 57, scored: 3, notScored: 1, noAnswer: 0 });
  });

  it('computeMetrics: the headline equals the mean of the prompt scores; the rates stay pooled over every answer', () => {
    const m = computeMetrics({ results: fixtureResults(), competitorResults: [] }, 4, null, 'pipedrive.com');
    assert.equal(m.visibility, 50);
    assert.equal(m.scoredPromptCount, 3);
    assert.equal(m.notScoredPromptCount, 1);
    assert.equal(m.scoreVersion, vis.SCORE_VERSION);
    // 3 of 8 answers name you (the subject-only ones count as answers).
    assert.equal(m.mentionRate, 38);
  });

  it('computePlatformStats: per-engine cards use the same method', () => {
    const stats = computePlatformStats({ results: fixtureResults() }, 'pipedrive.com');
    const byId = Object.fromEntries(stats.map((s) => [s.platformId, s.visibility]));
    // Perplexity: P1 100, P2 0, P3 not scored, P4 0 → 33.
    assert.equal(byId.chatgpt, 57);
    assert.equal(byId.perplexity, 33);
  });
});

describe('D1: trend points and recorded scores', () => {
  const scanAt = (id, iso, over = {}) => ({ _id: id, completedAt: new Date(iso), results: fixtureResults(), competitorResults: [], ...over });

  it('recomputes a recorded score from an older method; trusts one recorded with the current version', () => {
    const old = scanAt('aaaaaaaaaaaaaaaaaaaaaaa1', '2026-12-06T10:00:00Z', { recorded: { visibility: 65 } });
    const v2 = scanAt('aaaaaaaaaaaaaaaaaaaaaaa2', '2026-12-07T10:00:00Z', { recorded: { visibility: 61, scoreVersion: vis.SCORE_VERSION } });
    const scans = [v2, old]; // newest first
    const ids = new Set([P1, P2, P3, P4]);
    const points = computeTrendData(scans, scans, ids, [], 'pipedrive.com', { recordedIds: ids });
    assert.deepEqual(points.map((p) => p.value), [50, 50]);
    // The v1 65 is recomputed (50); the v2 61 is the recorded number.
    assert.deepEqual(points.map((p) => p.recordedValue), [50, 61]);
  });

  // Review fix (D2): a point whose every prompt is subject-only is "not
  // scored" (0 for old clients + notScored), not the old pooled number. The
  // recorded number is the fallback only when no answer is left at all.
  it('falls back to the recorded number only when no stored answer is left', () => {
    const subj = { _id: 'aaaaaaaaaaaaaaaaaaaaaaa3', completedAt: new Date('2026-12-05T10:00:00Z'), recorded: { visibility: 44 }, results: [{ promptId: P3, platforms: [subjectOnly('chatgpt')] }], competitorResults: [] };
    const ids = new Set([P3]);
    const [point] = computeTrendData([subj], [subj], ids, [], 'pipedrive.com', { recordedIds: ids });
    assert.equal(point.recordedValue, 0);
    assert.equal(point.notScored, true);
    const none = { ...subj, results: [{ promptId: P3, platforms: [plat('chatgpt', { error: true })] }] };
    const [gone] = computeTrendData([none], [none], ids, [], 'pipedrive.com', { recordedIds: ids });
    assert.equal(gone.recordedValue, 44);
  });
});

describe('D2: prompt rows and history', () => {
  it('a subject-only prompt has a null trend point and a stable trend', () => {
    const scan = { _id: 'aaaaaaaaaaaaaaaaaaaaaab1', completedAt: new Date('2026-12-07T10:00:00Z'), results: fixtureResults(), competitorResults: [] };
    const prompts = [P1, P3].map((id) => ({ _id: id, prompt: id === P1 ? 'what is Pipedrive' : 'best Pipedrive alternatives', active: true }));
    const rows = formatTrackedPrompts(prompts, scan, null, [scan], 'pipedrive.com');
    const alt = rows.find((r) => r.id === P3);
    assert.deepEqual(alt.trendHistory, [null]);
    assert.equal(alt.trend, 'new');
    assert.ok(alt.platforms.every((p) => p.ownSubjectOnly === true));
    assert.deepEqual(rows.find((r) => r.id === P1).trendHistory, [100]);
  });
});

describe('notifications (D1, D6)', () => {
  it('scan summary: a score change is in points, pluralised', () => {
    assert.match(scanReadyBody('M', 5, 5, { recorded: { visibility: 62 }, previousVisibility: 61 }), /Visibility 62\/100, up 1 pt\./);
    assert.match(scanReadyBody('M', 5, 5, { recorded: { visibility: 59 }, previousVisibility: 61 }), /Visibility 59\/100, down 2 pts\./);
  });

  it('single-prompt scan of a subject-only prompt says it is not scored', () => {
    const { body } = singleRefreshNotice('M', { prompt: 'best Pipedrive alternatives', platforms: [subjectOnly('chatgpt'), subjectOnly('perplexity')] });
    assert.match(body, /Not scored: your brand is only the subject of this question\./);
    assert.doesNotMatch(body, /Score 0\/100/);
  });
});

describe('legacy answers without the subject-only flag (no backfill)', () => {
  it('reads back the text of scans holding an unflagged miss on a prompt that names the brand', () => {
    const legacy = { _id: 'l1', results: [{ prompt: 'best Pipedrive alternatives', platforms: [plat('chatgpt')] }] };
    const flagged = { _id: 'l2', results: [{ prompt: 'best Pipedrive alternatives', platforms: [plat('chatgpt', { ownSubjectOnly: false })] }] };
    const unbranded = { _id: 'l3', results: [{ prompt: 'best CRM', platforms: [plat('chatgpt')] }] };
    const ids = legacySubjectOnlyScanIds([legacy, flagged, unbranded], 'pipedrive');
    assert.deepEqual([...ids], ['l1']);
  });
});

describe('client report (reportService)', () => {
  it('trend points: recompute an old recorded score, keep a v2 one; projection selects the flag and version', () => {
    const base = { completedAt: new Date('2026-12-07T10:00:00Z'), results: fixtureResults(), competitorResults: [] };
    assert.equal(report._scanTrendPoint({ ...base, recorded: { visibility: 65 } }).visibility, 50);
    assert.equal(report._scanTrendPoint({ ...base, recorded: { visibility: 61, scoreVersion: vis.SCORE_VERSION } }).visibility, 61);
    assert.match(report.SCAN_METRICS_PROJECTION, /results\.platforms\.ownSubjectOnly/);
    assert.match(report.SCAN_METRICS_PROJECTION, /recorded\.scoreVersion/);
  });
});

// ─── Review fixes (score lane) ──────────────────────────────────────

describe('review fixes: one trend-point rule, "not scored" is not 0', () => {
  const allSubject = [
    { promptId: P3, prompt: 'best Pipedrive alternatives', platforms: [subjectOnly('chatgpt'), subjectOnly('perplexity')] },
  ];

  it('trendPointScore: v2 recorded wins (null = not scored); older ones are recomputed', () => {
    const results = fixtureResults();
    assert.equal(vis.trendPointScore({ visibility: 61, scoreVersion: vis.SCORE_VERSION }, results), 61);
    assert.equal(vis.trendPointScore({ visibility: null, scoreVersion: vis.SCORE_VERSION }, results), null);
    assert.equal(vis.trendPointScore({ visibility: 65 }, results), 50);
    // The newest point after a single refresh never trusts the record.
    assert.equal(vis.trendPointScore({ visibility: 61, scoreVersion: vis.SCORE_VERSION }, results, { useRecorded: false }), 50);
    // Every prompt subject-only: not scored, even with an old pooled 0.
    assert.equal(vis.trendPointScore({ visibility: 0 }, allSubject), null);
    // No answer left at all: the old recorded number is the fallback.
    assert.equal(vis.trendPointScore({ visibility: 40 }, []), 40);
    assert.equal(vis.trendPointScore(null, []), null);
  });

  it('computeMetrics flags a headline with no scored prompt; visibility stays 0 for old clients', () => {
    const m = computeMetrics({ results: allSubject, competitorResults: [] }, 1, null, 'pipedrive.com');
    assert.equal(m.visibility, 0);
    assert.equal(m.visibilityScored, false);
    const ok = computeMetrics({ results: fixtureResults(), competitorResults: [] }, 4, null, 'pipedrive.com');
    assert.equal(ok.visibilityScored, true);
  });

  it('a trend point with no scored prompt is flagged notScored (value kept at 0)', () => {
    const scan = { _id: 's1', completedAt: new Date('2026-12-07T10:00:00Z'), results: allSubject, competitorResults: [] };
    const [pt] = computeTrendData([scan], null, new Set([P3]));
    assert.equal(pt.recordedValue, 0);
    assert.equal(pt.notScored, true);
    assert.equal(pt.valueNotScored, true);
    const [rp] = [report._scanTrendPoint(scan, { activeIds: new Set([P3]) })];
    assert.equal(rp.visibility, 0);
    assert.equal(rp.notScored, true);
  });

  it('report and dashboard agree on a pre-flag scan once its text is read back', () => {
    const { normalizeScansInPlace } = require('../../src/services/aiTrackerView');
    const scan = {
      _id: 'old1',
      completedAt: new Date('2026-12-06T11:00:00Z'),
      recorded: { visibility: 61 },
      results: [
        { promptId: P1, prompt: 'best crm for startups', platforms: [named('chatgpt', { brandRanking: [{ brandName: 'Pipedrive', isTargetBrand: true }] })] },
        { promptId: P2, prompt: 'top sales crm', platforms: [named('chatgpt', { position: 3, brandRanking: [{ brandName: 'Pipedrive', isTargetBrand: true }] })] },
        {
          promptId: P3, prompt: 'best Pipedrive alternatives',
          platforms: [plat('chatgpt', { brandRanking: [{ brandName: 'HubSpot', isTargetBrand: false }], aiResponse: 'If you are looking for Pipedrive alternatives, HubSpot is a strong pick.' })],
        },
      ],
      competitorResults: [],
    };
    normalizeScansInPlace([scan], 'pipedrive');
    const ids = new Set([P1, P2, P3]);
    const [dash] = computeTrendData([scan], [scan], ids, [], 'pipedrive.com', { recordedIds: ids });
    const point = report._scanTrendPoint(scan, { activeIds: ids, recordedIds: ids, carryDesc: [scan] });
    assert.equal(point.visibility, dash.recordedValue);
    assert.equal(point.visibility, 67); // (70 + 63) / 2; the subject-only prompt left out
  });
});
