'use strict';
/**
 * v3 QA (changes lane, H3): "What changed" counted engines added since the
 * previous scan as an improvement. AceQuiz: the first scan asked ChatGPT,
 * Gemini, Perplexity and AI Overviews; then Claude and AI Mode were turned
 * on. All engines read "AceQuiz mentions: 21 → 34 (13 more)"; over the 4
 * shared engines it is 21 → 20 (1 fewer).
 * One definition for every item: only the engines both scans share with the
 * same method, the scan-wide totals included (they were dropped when the
 * engine set changed, while the page compared all-engine rows). Pure checks
 * with lean scan objects; fake ids only.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const { __test } = require('../../src/controllers/aiTrackerController');
const { aggregateCompetitors } = require('../../src/services/aiTrackerScanEngine');
const view = require('../../src/services/aiTrackerView');

const { computeChanges, trendPointChanges, currentStateChanges } = __test;

const P1 = '300000000000000000000001';
const P2 = '300000000000000000000002';
const P3 = '300000000000000000000003';
const active = new Set([P1, P2, P3]);
const SHARED = ['ai_overview', 'chatgpt', 'gemini', 'perplexity'];
const SOURCE = { chatgpt: 'app', gemini: 'app', perplexity: 'api', ai_overview: 'app', claude: 'api', ai_mode: 'app' };

// One answer: AceQuiz named `own` times (0 = not mentioned), Quizlet `rival` times.
const answer = (platformId, own, rival = 1) => ({
  platformId,
  source: SOURCE[platformId],
  error: false,
  mentioned: own > 0,
  cited: false,
  citedUrls: [],
  position: own > 0 ? 1 : null,
  rank: own > 0 ? 1 : null,
  rankTotal: own > 0 ? 2 : 1,
  rankMethod: 'text-order',
  brandRanking: [
    ...(own > 0 ? [{ brandName: 'AceQuiz', isTargetBrand: true, mentionCount: own, rank: 1 }] : []),
    { brandName: 'Quizlet', isTargetBrand: false, mentionCount: rival, rank: own > 0 ? 2 : 1 },
  ],
});
const PROMPTS = { [P1]: 'best ai study apps', [P2]: 'what is acequiz', [P3]: 'ai quiz maker from notes' };
const result = (promptId, plats) => ({ promptId, prompt: PROMPTS[promptId], platforms: plats });
const scan = (id, at, results) => {
  const engines = view.deriveEngineSet(results);
  // The stored totals, as the scan engine writes them at scan time.
  return {
    _id: id, completedAt: new Date(at), trigger: 'refresh_all', status: 'ready', engines, results,
    competitorResults: aggregateCompetitors(results, 'acequiz').competitorResults,
  };
};

// First scan (4 engines): AceQuiz 7 + 8 + 6 = 21 mentions, Quizlet 12.
const first = scan('400000000000000000000001', '2026-12-19T08:10:00Z', [
  result(P1, [answer('chatgpt', 2), answer('gemini', 2), answer('perplexity', 2), answer('ai_overview', 1)]),
  result(P2, [answer('chatgpt', 2), answer('gemini', 2), answer('perplexity', 2), answer('ai_overview', 2)]),
  result(P3, [answer('chatgpt', 2), answer('gemini', 2), answer('perplexity', 1), answer('ai_overview', 1)]),
]);
// Second scan, the 4 shared engines: AceQuiz 7 + 8 + 5 = 20 (Perplexity lost
// it on P3), Quizlet 13 (named twice in one ChatGPT answer).
const sharedAnswers = {
  [P1]: [answer('chatgpt', 2, 2), answer('gemini', 2), answer('perplexity', 2), answer('ai_overview', 1)],
  [P2]: [answer('chatgpt', 2), answer('gemini', 2), answer('perplexity', 2), answer('ai_overview', 2)],
  [P3]: [answer('chatgpt', 2), answer('gemini', 2), answer('perplexity', 0), answer('ai_overview', 1)],
};
// Claude and AI Mode, turned on before the second scan: 14 more mentions.
const addedAnswers = {
  [P1]: [answer('claude', 3), answer('ai_mode', 2)],
  [P2]: [answer('claude', 3), answer('ai_mode', 2)],
  [P3]: [answer('claude', 2), answer('ai_mode', 2)],
};
const second = scan('400000000000000000000002', '2026-12-19T08:30:00Z',
  [P1, P2, P3].map((p) => result(p, [...sharedAnswers[p], ...addedAnswers[p]])));
// The same second scan as if only the 4 shared engines had been asked: what
// a filter to exactly the shared engines shows.
const secondShared = scan('400000000000000000000002', '2026-12-19T08:30:00Z',
  [P1, P2, P3].map((p) => result(p, sharedAnswers[p])));

const opts = { activeIds: active, ownBrand: 'acequiz', brandName: 'AceQuiz', domain: 'acequiz.ai' };
const ownTotal = (list) => list.find((c) => c.isOwn).mentions;
const details = (items) => items.map((c) => c.detail);

describe('v3 H3: the AceQuiz case (4 shared engines, Claude and AI Mode added)', () => {
  it('the fixture matches the report: 21 → 34 over all engines, 21 → 20 over the shared ones', () => {
    assert.equal(ownTotal(first.competitorResults), 21);
    assert.equal(ownTotal(second.competitorResults), 34);
    assert.equal(ownTotal(secondShared.competitorResults), 20);
    const cmp = view.compareEngineSets(second, first);
    assert.deepEqual(cmp.engines, SHARED);
    assert.deepEqual(cmp.excluded.map((x) => `${x.id}:${x.reason}`).sort(), ['ai_mode:added', 'claude:added']);
    assert.equal(cmp.newBaseline, false);
  });

  it('the brand total reads 21 → 20 (1 fewer), never 21 → 34', () => {
    const items = computeChanges(second, first, [second, first], opts);
    const own = items.find((c) => c.kind === 'mentions_down' || c.kind === 'mentions_up');
    assert.ok(own, `no own total in ${JSON.stringify(details(items))}`);
    assert.equal(own.detail, 'AceQuiz mentions: 21 → 20 (1 fewer)');
    assert.equal(own.type, 'lost');
    assert.equal(own.fromCount, 21);
    assert.equal(own.toCount, 20);
    assert.ok(!details(items).some((d) => /34/.test(d)), 'an all-engine total leaked');
    // Competitor totals on the same engines: Quizlet 12 → 13, not 12 → 19.
    assert.ok(details(items).includes('Quizlet mentions: 12 → 13 (1 more)'));
    assert.ok(!details(items).some((d) => /12 → 19/.test(d)));
  });

  it('no item comes from an added engine (Claude, AI Mode are not "newly tracked" gains)', () => {
    const items = computeChanges(second, first, [second, first], opts);
    for (const c of items) {
      if (c.platformId) assert.ok(SHARED.includes(c.platformId), `item from ${c.platformId}: ${c.detail}`);
    }
    assert.ok(!details(items).some((d) => /Claude|AI Mode|newly tracked/.test(d)));
    // The real change on a shared engine is still listed.
    assert.ok(items.some((c) => c.type === 'lost' && c.platformId === 'perplexity' && c.promptId === P3));
  });

  it('"All engines" equals a filter to exactly the shared engines: same items, same counts', () => {
    const all = computeChanges(second, first, [second, first], opts);
    const shared = computeChanges(secondShared, first, [secondShared, first], opts);
    assert.deepEqual(details(all), details(shared));
    assert.deepEqual(all.map((c) => `${c.type}:${c.kind || ''}`), shared.map((c) => `${c.type}:${c.kind || ''}`));
    assert.equal(all.length, shared.length);
  });

  it('the dashboard list, Scan history (trend point) and the range list agree', () => {
    const dashboard = currentStateChanges(second, first, [second, first], null, opts);
    const history = trendPointChanges([second, first], 0, [second, first], opts);
    assert.deepEqual(details(dashboard), details(history));
    // The range endpoint (scan pair) lists the per-answer items only (the
    // page adds the totals from its rows, over the same shared engines).
    const range = computeChanges(
      { results: second.results, completedAt: second.completedAt },
      { results: first.results, completedAt: first.completedAt },
      null,
      { ...opts, totals: false, comparison: view.compareEngineSets(second, first) },
    );
    const perAnswer = dashboard.filter((c) => c.promptId);
    assert.deepEqual(details(range), details(perAnswer));
  });

  it('a removed engine gets the same treatment (reverse pair)', () => {
    // Back to the 4 engines after a 6-engine scan: Claude and AI Mode are
    // "removed", their 14 mentions are no loss.
    const third = scan('400000000000000000000003', '2026-12-19T09:00:00Z',
      [P1, P2, P3].map((p) => result(p, sharedAnswers[p])));
    const cmp = view.compareEngineSets(third, second);
    assert.deepEqual(cmp.excluded.map((x) => `${x.id}:${x.reason}`).sort(), ['ai_mode:removed', 'claude:removed']);
    const items = computeChanges(third, second, [third, second], opts);
    assert.ok(!details(items).some((d) => /34 → 20|fewer/.test(d)), JSON.stringify(details(items)));
    for (const c of items) if (c.platformId) assert.ok(SHARED.includes(c.platformId));
  });

  it('no engine shared (a new baseline): no items at all', () => {
    const only = scan('400000000000000000000004', '2026-12-19T09:30:00Z',
      [P1, P2, P3].map((p) => result(p, addedAnswers[p])));
    assert.deepEqual(computeChanges(only, first, [only, first], opts), []);
  });

  it('unchanged engine sets keep the stored totals path (no regression)', () => {
    const items = computeChanges(secondShared, first, [secondShared, first], opts);
    assert.ok(details(items).includes('AceQuiz mentions: 21 → 20 (1 fewer)'));
  });
});
