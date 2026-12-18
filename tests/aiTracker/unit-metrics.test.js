/**
 * Phase 2 — metrics + position-formula unit tests.
 *
 * Targets:
 *   - computePosition (engine export): the 1-10 rank mapping table from the
 *     F03 dossier §2 Phase E, plus range/monotonicity properties.
 *   - computeWeightedVisibility (controller.__test): S71 error exclusion,
 *     empty/all-errored inputs, the null-position 50-default.
 *   - computeMetrics (controller.__test): carry-forward precedence,
 *     share-of-voice bounds (F6-01), sentiment filtering, hostname-exact
 *     citation counting (F6-02).
 *
 * Pure math — no DB, no network. Run: node --test tests/aiTracker/unit-metrics.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');

const { computePosition } = require('../../src/services/aiTrackerScanEngine');
const { __test, generatePromptSuggestions } = require('../../src/controllers/aiTrackerController');
const { computeWeightedVisibility, computeMetrics } = __test;

// ─── generatePromptSuggestions runtime export ──────────────────────────────
// The dashboard's per-prompt suggestions. (The client report's "What's next"
// no longer uses it: QA retest 2, N7 gave the report its own AI-visibility
// actions, reportService._aiVisibilityActions.) Kept a runtime export.
describe('generatePromptSuggestions export', () => {
  it('is a runtime export returning the 6 generic suggestions for a never-scanned prompt', () => {
    assert.equal(typeof generatePromptSuggestions, 'function');
    const generic = generatePromptSuggestions(null, null);
    assert.equal(generic.length, 6);
    assert.ok(generic.every((s) => typeof s === 'string' && s.length > 0));
  });
});

describe('computePosition (F03 §2 Phase E table)', () => {
  it('table: dossier scenarios', () => {
    assert.equal(computePosition(1, 1), 1, 'only brand → perfect');
    assert.equal(computePosition(1, 2), 1);
    assert.equal(computePosition(2, 2), 10);
    assert.equal(computePosition(3, 5), 6, 'round(5.5) rounds away from zero in JS');
    assert.equal(computePosition(5, 10), 5);
    assert.equal(computePosition(5, 20), 3, 'top 25% of a crowded field');
    assert.equal(computePosition(10, 100), 2, 'top 10% of a very crowded field');
    assert.equal(computePosition(50, 100), 5);
  });

  it('property: result is always in [1, 10] for any valid rank/total', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 0, max: 499 }),
        (total, rankOffset) => {
          const rank = Math.min(1 + rankOffset, total);
          const pos = computePosition(rank, total);
          return pos >= 1 && pos <= 10;
        },
      ),
      { numRuns: 10000 },
    );
  });

  it('property: monotone in rank — a worse rank never yields a better position', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 500 }),
        fc.integer({ min: 1, max: 499 }),
        (total, r) => {
          const rank = Math.min(r, total - 1);
          return computePosition(rank, total) <= computePosition(rank + 1, total);
        },
      ),
      { numRuns: 10000 },
    );
  });
});

// ── computeWeightedVisibility ───────────────────────────────────────────────

function pr(over = {}) {
  return { mentioned: false, cited: false, position: null, error: false, ...over };
}

describe('computeWeightedVisibility (0.4·mention + 0.3·position + 0.3·citation)', () => {
  it('empty / null input → 0', () => {
    assert.equal(computeWeightedVisibility([]), 0);
    assert.equal(computeWeightedVisibility(null), 0);
  });

  it('all-errored input → 0 (never counts as "not mentioned")', () => {
    assert.equal(computeWeightedVisibility([pr({ error: true }), pr({ error: true })]), 0);
  });

  it('perfect single platform: mentioned + position 1 + cited → 100', () => {
    assert.equal(computeWeightedVisibility([pr({ mentioned: true, cited: true, position: 1 })]), 100);
  });

  it('not mentioned anywhere → 0', () => {
    assert.equal(computeWeightedVisibility([pr(), pr()]), 0);
  });

  it('QA H7: no measured rank → the position weight is spread over mention and citation', () => {
    // Was: an unknown rank counted as 50 (55 here), 15 points never measured.
    // Now: (mentionRate 100·0.4 + citationRate 0·0.3) / 0.7 = 57
    assert.equal(computeWeightedVisibility([pr({ mentioned: true })]), 57);
    // mentioned + cited, no rank: (40 + 30) / 0.7 = 100
    assert.equal(computeWeightedVisibility([pr({ mentioned: true, cited: true })]), 100);
  });

  it('QA H7: unranked mentions are left out of the position average, and the position weight follows the ranked share', () => {
    // One ranked #1 answer (position score 100) and one unranked mention:
    // position score 100 (not (100 + 50) / 2), weight 0.3 × 1/2 = 0.15:
    // (100·0.4 + 100·0.15 + 0·0.3) / 0.85 = 65
    assert.equal(
      computeWeightedVisibility([pr({ mentioned: true, position: 1 }), pr({ mentioned: true })]),
      65,
    );
    // Everything ranked: the classic weights (100·0.4 + 0·0.3 + 0·0.3 = 40).
    assert.equal(computeWeightedVisibility([pr({ mentioned: true, position: 10 })]), 40);
  });

  it('gate A2: a citation without a mention cannot push the score past 100', () => {
    // 1 mentioned + cited, 2 cited without a mention, 1 neither. The rate is of
    // the answers that mention you: 1 of 1 = 100 (it read 3 of 1 = 300).
    // (25·0.4 + 100·0.3) / 0.7 = 57
    const score = computeWeightedVisibility([
      pr({ mentioned: true, cited: true }), pr({ cited: true }), pr({ cited: true }), pr(),
    ]);
    assert.equal(score, 57);
    assert.ok(score <= 100);
  });

  it('S71: an errored platform is excluded — rates computed over valid platforms only', () => {
    const clean = pr({ mentioned: true, cited: true, position: 1 });
    assert.equal(
      computeWeightedVisibility([clean, pr({ error: true })]),
      computeWeightedVisibility([clean]),
      'adding an errored platform must not change the score',
    );
  });

  it('position 10 scores 0 on the position component', () => {
    // mention 100·0.4 + position 0·0.3 + citation 0·0.3 = 40
    assert.equal(computeWeightedVisibility([pr({ mentioned: true, position: 10 })]), 40);
  });

  it('citation rate is relative to MENTIONED platforms, not all platforms', () => {
    // 2 valid: one mentioned+cited (pos 1), one unmentioned.
    // mentionRate 50·0.4 + positionScore 100·0.3 + citationRate 100·0.3 = 80
    assert.equal(
      computeWeightedVisibility([pr({ mentioned: true, cited: true, position: 1 }), pr()]),
      80,
    );
  });
});

// ── computeMetrics ──────────────────────────────────────────────────────────

function scanWith(results, competitorResults = []) {
  return { results, competitorResults };
}

function resultFor(promptId, platforms) {
  return { promptId, platforms };
}

describe('computeMetrics', () => {
  it('null scan → null', () => {
    assert.equal(computeMetrics(null, 0, null, 'suparank.com'), null);
  });

  it('S71: errored platforms are excluded from mention/citation totals', () => {
    const scan = scanWith([
      resultFor('p1', [
        pr({ mentioned: true, cited: true, position: 1 }),
        pr({ error: true, mentioned: true, cited: true }), // must be ignored
      ]),
    ]);
    const m = computeMetrics(scan, 1, null, 'suparank.com');
    assert.equal(m.mentionRate, 100, 'errored platform not in the denominator');
    assert.equal(m.citationRate, 100);
  });

  it('empty results → zero rates, null averages', () => {
    const m = computeMetrics(scanWith([]), 0, null, 'suparank.com');
    assert.equal(m.mentionRate, 0);
    assert.equal(m.citationRate, 0);
    assert.equal(m.visibility, 0);
    assert.equal(m.avgSentiment, null);
    assert.equal(m.averagePosition, null);
  });

  it('carry-forward: FIRST scan in carryScans wins per prompt (callers pass newest first)', () => {
    const newest = scanWith([resultFor('p1', [pr({ mentioned: true, position: 1 })])]);
    const older = scanWith([resultFor('p1', [pr({ mentioned: false })])]);
    const m = computeMetrics(newest, 1, [newest, older], 'suparank.com');
    assert.equal(m.mentionRate, 100, 'newest-first result must win the carry-forward merge');
  });

  it('F6-01: share of voice is bounded ≤ 100 even when no isOwn competitor entry exists', () => {
    const scan = scanWith(
      [resultFor('p1', [pr({ mentioned: true, position: 1 })])],
      [{ name: 'Rival', isOwn: false, mentions: 1 }], // legacy: no own entry
    );
    const m = computeMetrics(scan, 1, null, 'suparank.com');
    assert.ok(m.shareOfVoice >= 0 && m.shareOfVoice <= 100);
    // own(1) / (comp 1 + own 1) = 50
    assert.equal(m.shareOfVoice, 50);
  });

  it('share of voice uses the isOwn entry when present', () => {
    const scan = scanWith(
      [resultFor('p1', [pr({ mentioned: true })])],
      [
        { name: 'suparank', isOwn: true, mentions: 3 },
        { name: 'Rival', isOwn: false, mentions: 1 },
      ],
    );
    const m = computeMetrics(scan, 1, null, 'suparank.com');
    assert.equal(m.shareOfVoice, 75, '3 of 4 total mentions');
  });

  it('avgSentiment averages only mentioned, non-errored platforms with a score', () => {
    const scan = scanWith([
      resultFor('p1', [
        pr({ mentioned: true, sentimentScore: 80 }),
        pr({ mentioned: true, sentimentScore: 40, error: true }), // excluded
        pr({ mentioned: false, sentimentScore: 0 }), // excluded (not mentioned)
        pr({ mentioned: true, sentimentScore: null }), // excluded (no score)
      ]),
    ]);
    assert.equal(computeMetrics(scan, 1, null, 'suparank.com').avgSentiment, 80);
  });

  it('F6-02: totalCitationCount counts hostname-exact matches only (no substring lookalikes)', () => {
    const scan = scanWith([
      resultFor('p1', [
        pr({
          mentioned: true,
          cited: true,
          citedUrls: [
            'https://suparank.com/a',
            'https://www.suparank.com/b',
            'https://realsuparank.com/lookalike', // must NOT count
            'https://suparank.com.evil.com/x', // must NOT count
          ],
        }),
      ]),
    ]);
    assert.equal(computeMetrics(scan, 1, null, 'suparank.com').totalCitationCount, 2);
  });

  it('returns the full metric shape', () => {
    const m = computeMetrics(scanWith([]), 5, null, 'suparank.com');
    assert.deepEqual(
      Object.keys(m).sort(),
      // UX audit (D1): + the scored / not-scored prompt counts and the score version;
      // review fix (D2): + visibilityScored. UX audit M5: ownPagesCited,
      // answersCitingYou and answersMeasured added (totalCitationCount kept for older clients).
      // Google surfaces: measured, measuredAnswers, noAnswerPromptCount and
      // notScoredReason ('subject' | 'no_answer' | null).
      ['answersCitingYou', 'answersMeasured', 'averagePosition', 'avgSentiment', 'citationRate', 'measured', 'measuredAnswers', 'mentionRate', 'noAnswerPromptCount', 'notScoredPromptCount', 'notScoredReason', 'ownPagesCited', 'promptCount', 'scoreVersion', 'scoredPromptCount', 'shareOfVoice', 'totalCitationCount', 'visibility', 'visibilityScored'],
    );
    assert.equal(m.promptCount, 5);
    assert.equal(m.measured, false, 'nothing measured yet');
    assert.equal(m.measuredAnswers, 0);
  });
});

// ── Google surfaces: the noAnswer result (SPEC section 3) ───────────────────
// A noAnswer result (Google showed no AI Overview / AI Mode answer) is left
// out of every metric like an errored one, but is not an error.

function g(platformId, over = {}) {
  return { platformId, mentioned: false, cited: false, position: null, error: false, citedUrls: [], brandRanking: [], ...over };
}
const noAns = (platformId) => g(platformId, { noAnswer: true, aiResponse: '' });
// Port onto main: the real rank (averageRealRank) reads the brand list, so a
// measured hit names the brand first in its list.
const OWN_FIRST = [{ brandName: 'Suparank', isTargetBrand: true, mentionCount: 1 }, { brandName: 'Rival', isTargetBrand: false, mentionCount: 1 }];

describe('Google surfaces: noAnswer is left out of the metrics', () => {
  const {
    computeChanges, computePlatformStats, generateActionItems, formatTrackedPrompts, isUnrankedScan, PLATFORM_DISPLAY,
  } = __test;

  it('PLATFORM_DISPLAY lists the 6 engines in order, Google ones with letter G', () => {
    assert.deepEqual(PLATFORM_DISPLAY.map((p) => p.platformId), ['chatgpt', 'gemini', 'claude', 'perplexity', 'ai_overview', 'ai_mode']);
    assert.equal(PLATFORM_DISPLAY[4].letter, 'G');
    assert.equal(PLATFORM_DISPLAY[5].letter, 'G');
  });

  it('computeMetrics: a noAnswer result does not lower the mention rate or visibility', () => {
    const hit = () => g('chatgpt', { mentioned: true, cited: true, position: 1, sentimentScore: 80, brandRanking: OWN_FIRST });
    const scan = scanWith([resultFor('p1', [hit(), noAns('ai_overview')])]);
    const m = computeMetrics(scan, 1, null, 'suparank.com');
    assert.equal(m.mentionRate, 100);
    assert.equal(m.citationRate, 100);
    assert.equal(m.visibility, 100);
    assert.equal(m.avgSentiment, 80);
    assert.equal(m.averagePosition, 1);
    // Port onto main: every number equals the view without the noAnswer.
    const without = computeMetrics(scanWith([resultFor('p1', [hit()])]), 1, null, 'suparank.com');
    for (const k of Object.keys(without)) assert.deepEqual(m[k], without[k], k);
  });

  it('computeChanges: no lost or gained mention when either side is noAnswer', () => {
    const at = (d) => new Date(`2026-12-0${d}T00:00:00Z`);
    const prev = { completedAt: at(1), results: [{ promptId: 'p1', prompt: 'q', platforms: [g('ai_overview', { mentioned: true, cited: true }), g('chatgpt', { mentioned: true })] }] };
    const curr = { completedAt: at(2), results: [{ promptId: 'p1', prompt: 'q', platforms: [noAns('ai_overview'), g('chatgpt', { mentioned: false })] }] };
    const changes = computeChanges(curr, prev, null);
    assert.ok(!changes.some((c) => c.platform === 'AI Overviews'), 'no AI Overviews change when the overview did not show');
    assert.ok(changes.some((c) => c.type === 'lost' && c.platform === 'ChatGPT'), 'a real change is still reported');
    // And back: noAnswer before, mentioned now → no "Now mentioned".
    const back = computeChanges({ ...prev, completedAt: at(3) }, curr, null);
    assert.ok(!back.some((c) => c.platform === 'AI Overviews'));
  });

  it('computePlatformStats: answeredCount / noAnswerCount, rates over measured results only', () => {
    const scan = scanWith([
      resultFor('p1', [g('ai_overview', { mentioned: true, cited: true })]),
      resultFor('p2', [noAns('ai_overview')]),
      resultFor('p3', [g('ai_overview', { error: true })]),
    ]);
    const stats = computePlatformStats(scan, 'suparank.com');
    assert.equal(stats.length, 6);
    const aio = stats.find((s) => s.platformId === 'ai_overview');
    assert.equal(aio.answeredCount, 1);
    assert.equal(aio.noAnswerCount, 1);
    assert.equal(aio.errorCount, 1);
    assert.equal(aio.mentionCount, 1);
    assert.equal(aio.citationCount, 1);
    assert.equal(aio.visibility, 100, 'noAnswer and error are not "not mentioned"');
    const chatgpt = stats.find((s) => s.platformId === 'chatgpt');
    assert.equal(chatgpt.answeredCount, 0);
    assert.equal(chatgpt.noAnswerCount, 0);
  });

  it('generateActionItems: a prompt where Google showed no AI answer is never a gap or "not mentioned"', () => {
    const scan = scanWith([
      resultFor('p1', [g('chatgpt', { mentioned: true }), noAns('ai_overview')]),
      resultFor('p2', [g('chatgpt', { mentioned: true }), noAns('ai_overview')]),
      resultFor('p3', [noAns('ai_mode')]),
    ]);
    // Port onto main: the action items service (keys, per-engine lists).
    const items = generateActionItems(scan, { limit: Infinity });
    assert.ok(!items.some((i) => i.key === 'mention:p3' || i.promptId === 'p3'), 'p3 had no answer to be missing from');
    assert.ok(!items.some((i) => (i.platformGap || []).some((e) => e === 'ai_overview' || e === 'ai_mode')), 'no gap from no-answer results');
    assert.ok(!items.some((i) => i.type === 'content'), 'no "get mentioned" item: every measured answer names the brand');
  });

  it('isUnrankedScan: a scan of only noAnswer results is not "unranked"', () => {
    assert.equal(isUnrankedScan(scanWith([resultFor('p1', [noAns('ai_overview'), noAns('ai_mode')])])), false);
  });

  it('generatePromptSuggestions: no "Lost mentions on AI Overviews" when the overview did not show', () => {
    const prev = { platforms: [g('ai_overview', { mentioned: true }), g('chatgpt', { mentioned: true })] };
    const curr = { platforms: [noAns('ai_overview'), g('chatgpt', { mentioned: true })] };
    const s = generatePromptSuggestions(curr, prev);
    assert.ok(!s.some((x) => x.includes('AI Overviews')), s.join(' | '));
  });

  it('formatTrackedPrompts: sends noAnswer, and a no-answer-only result is skipped by the trend like an errored one', () => {
    const at = (d) => new Date(`2026-12-0${d}T00:00:00Z`);
    const pid = { toString: () => 'p1' };
    const older = { completedAt: at(1), results: [{ promptId: pid, prompt: 'q', platforms: [g('ai_overview', { mentioned: true, cited: true, position: 1 })] }] };
    const rowAfter = (second) => {
      const newer = { completedAt: at(2), results: [{ promptId: pid, prompt: 'q', platforms: [second] }] };
      return formatTrackedPrompts([{ _id: pid, prompt: 'q', models: ['ai_overview'] }], newer, older, [newer, older], 'suparank.com')[0];
    };
    const row = rowAfter(noAns('ai_overview'));
    const errored = rowAfter(g('ai_overview', { error: true }));
    assert.equal(row.platforms[0].noAnswer, true, 'the row still shows "No AI Overview"');
    assert.equal(row.platforms[0].error, false);
    // Port onto main: one measured result, so the trend is 'new' with no
    // move (main's rule), exactly as across an errored result.
    assert.equal(row.trend, 'new');
    assert.equal(row.trend, errored.trend);
    assert.equal(row.trendDelta, errored.trendDelta);
    assert.deepEqual(row.trendHistory, [100, 100]);
    assert.deepEqual(row.mentionRateHistory, [100, 100]);
    assert.equal(row.notScoredReason, 'no_answer');
  });

  it('formatTrackedPrompts: a no-answer-only point carries the last measured value in the history arrays', () => {
    const at = (d) => new Date(`2026-12-0${d}T00:00:00Z`);
    const pid = { toString: () => 'p1' };
    const hit = () => g('ai_overview', { mentioned: true, cited: true, position: 1, brandRanking: OWN_FIRST });
    const s1 = { completedAt: at(1), results: [{ promptId: pid, prompt: 'q', platforms: [hit()] }] };
    const s2 = { completedAt: at(2), results: [{ promptId: pid, prompt: 'q', platforms: [noAns('ai_overview')] }] };
    const s3 = { completedAt: at(3), results: [{ promptId: pid, prompt: 'q', platforms: [hit()] }] };
    const [row] = formatTrackedPrompts([{ _id: pid, prompt: 'q', models: ['ai_overview'] }], s3, s2, [s3, s2, s1], 'suparank.com');
    assert.deepEqual(row.trendHistory, [100, 100, 100]);
    assert.deepEqual(row.mentionRateHistory, [100, 100, 100]);
    assert.deepEqual(row.citationHistory, [100, 100, 100]);
    assert.deepEqual(row.positionHistory, [1, 1, 1]);
    assert.equal(row.trendDates.length, 3);
  });

  it('formatTrackedPrompts: a real change across a no-answer-only scan reads as a change, like across an errored one', () => {
    const at = (d) => new Date(`2026-12-0${d}T00:00:00Z`);
    const pid = { toString: () => 'p1' };
    const rowWith = (middle) => {
      const s1 = { completedAt: at(1), results: [{ promptId: pid, prompt: 'q', platforms: [g('ai_overview', { mentioned: true, cited: true, position: 1 })] }] };
      const s2 = { completedAt: at(2), results: [{ promptId: pid, prompt: 'q', platforms: [middle] }] };
      const s3 = { completedAt: at(3), results: [{ promptId: pid, prompt: 'q', platforms: [g('ai_overview')] }] };
      return formatTrackedPrompts([{ _id: pid, prompt: 'q', models: ['ai_overview'] }], s3, s2, [s3, s2, s1], 'suparank.com')[0];
    };
    const row = rowWith(noAns('ai_overview'));
    assert.equal(row.trend, 'down');
    assert.equal(row.trendDelta, -100);
    assert.deepEqual(row.trendHistory, [100, 100, 0]);
    assert.deepEqual(row.mentionRateHistory, [100, 100, 0]);
    // Main (Retest 3 T16): a citation rate of nothing (no mention) is null.
    assert.deepEqual(row.citationHistory, [100, 100, null]);
    const errored = rowWith(g('ai_overview', { error: true }));
    for (const k of ['trend', 'trendDelta', 'trendHistory', 'mentionRateHistory', 'citationHistory']) {
      assert.deepEqual(row[k], errored[k], k);
    }
  });

  it('computeTrendData: a moment with no measured answer is a gap point, never a 0 (an errored one carries forward)', () => {
    const { computeTrendData } = __test;
    const at = (d) => new Date(`2026-12-0${d}T00:00:00Z`);
    const day = (d, platforms) => ({ completedAt: at(d), results: [{ promptId: 'p1', prompt: 'q', platforms }] });
    const hit = () => g('ai_overview', { mentioned: true, cited: true, position: 1 });
    const d1 = day(1, [hit()]);
    const d3 = day(3, [hit()]);
    const scans = [d3, day(2, [noAns('ai_overview')]), d1];
    const pts = computeTrendData(scans, scans, new Set(['p1']), [], 'suparank.com');
    // Port onto main (D5): main's gap flags instead of dropping the point.
    assert.equal(pts.length, 3);
    assert.deepEqual(pts.map((p) => !!p.noAnswerOnly), [false, true, false]);
    assert.deepEqual(pts.map((p) => !!p.valueNotScored), [false, true, false]);
    assert.deepEqual(pts.map((p) => !!p.notScored), [false, true, false]);
    assert.deepEqual([pts[0].value, pts[2].value], [100, 100]);
    assert.deepEqual([pts[0].mentionRate, pts[2].mentionRate], [100, 100]);

    // The newest scan showed no AI answer: the newest point is a gap.
    const s1 = day(1, [hit()]);
    const s2 = day(2, [noAns('ai_overview')]);
    const two = computeTrendData([s2, s1], [s2, s1]);
    assert.equal(two.length, 2);
    assert.equal(two[0].value, 100);
    assert.equal(two[1].noAnswerOnly, true);

    // An all-errored day 2 is not delivered: the earlier answer carries, 3 points.
    const errScans = [d3, day(2, [g('ai_overview', { error: true })]), d1];
    const errPts = computeTrendData(errScans, errScans, new Set(['p1']), [], 'suparank.com');
    assert.deepEqual(errPts.map((p) => p.value), [100, 100, 100]);
  });

  it('computeMetrics: flags a view with no measured answer as "no data" (measured false), not a measured 0', () => {
    const none = computeMetrics(scanWith([resultFor('p1', [noAns('ai_overview'), noAns('ai_mode')])]), 1, null, 'suparank.com');
    assert.equal(none.measured, false);
    assert.equal(none.measuredAnswers, 0);
    const some = computeMetrics(scanWith([resultFor('p1', [g('chatgpt', { mentioned: true }), noAns('ai_overview')])]), 1, null, 'suparank.com');
    assert.equal(some.measured, true);
    assert.equal(some.measuredAnswers, 1);
  });

  it('generatePromptSuggestions: a Google noAnswer->mentioned flip does not hide a lost ChatGPT mention', () => {
    const prev = { platforms: [g('chatgpt', { mentioned: true }), noAns('ai_overview')] };
    const curr = { platforms: [g('chatgpt'), g('ai_overview', { mentioned: true })] };
    const s = generatePromptSuggestions(curr, prev);
    assert.ok(s.some((x) => x.includes('Lost mentions on ChatGPT')), s.join(' | '));
  });
});
