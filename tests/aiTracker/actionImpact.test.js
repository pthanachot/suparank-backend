'use strict';
/**
 * UX audit H7 (D28): the per-item score estimate, the priority that follows
 * from it, the uplift copy and the Content Editor brief.
 * Run: node --test tests/aiTracker/actionImpact.test.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  promptScoreRaw, scoreOfResults, scoreBase, estimateUplift, formatUpliftText, priorityFromUplift, buildBrief, cleanBrief, BRIEF_MAX,
} = require('../../src/services/aiTrackerActionImpact');
const { generateActionItems } = require('../../src/services/aiTrackerActionItems');
const { computeWeightedVisibility } = require('../../src/services/aiTrackerVisibility');

const plat = (platformId, over) => ({ platformId, mentioned: false, cited: false, error: false, position: null, citedUrls: [], brandRanking: [], ...over });

describe('promptScoreRaw / scoreOfResults (D1, D2)', () => {
  it('matches computeWeightedVisibility for one prompt (before rounding)', () => {
    const cases = [
      [plat('chatgpt', { mentioned: true, cited: true, position: 2 }), plat('perplexity', { mentioned: true, position: 5 })],
      [plat('chatgpt', { mentioned: true }), plat('gemini')],
      [plat('chatgpt'), plat('gemini', { error: true })],
      [plat('chatgpt', { mentioned: true, cited: true, position: 1 })],
    ];
    for (const platforms of cases) {
      assert.equal(Math.round(promptScoreRaw(platforms)), computeWeightedVisibility(platforms));
    }
  });

  it('leaves out subject-only and errored answers; a prompt with none scorable is not scored', () => {
    assert.equal(promptScoreRaw([plat('chatgpt', { ownSubjectOnly: true }), plat('gemini', { error: true })]), null);
    assert.equal(Math.round(promptScoreRaw([plat('chatgpt', { ownSubjectOnly: true }), plat('gemini', { mentioned: true, cited: true, position: 1 })])), 100);
  });

  it('is the average of the prompt scores, each prompt counting once', () => {
    const results = [
      { promptId: 'a', platforms: [plat('chatgpt', { mentioned: true, cited: true, position: 1 })] }, // 100
      { promptId: 'b', platforms: [plat('chatgpt'), plat('gemini'), plat('claude'), plat('perplexity')] }, // 0
      { promptId: 'c', platforms: [plat('chatgpt', { ownSubjectOnly: true })] }, // not scored
    ];
    assert.equal(scoreOfResults(results), 50);
    assert.equal(scoreOfResults([]), null);
  });
});

describe('estimateUplift', () => {
  const results = () => [
    { promptId: 'a', platforms: [plat('chatgpt', { mentioned: true, cited: true, position: 2 }), plat('perplexity', { mentioned: true, position: 4 })] },
    { promptId: 'b', platforms: [plat('chatgpt', { mentioned: true, cited: true, position: 1 }), plat('perplexity', { brandRanking: [{ brandName: 'HubSpot' }] })] },
    { promptId: 'c', platforms: [plat('chatgpt'), plat('perplexity')] },
  ];

  it('a citation item is exact: the full re-score with those answers linked', () => {
    const r = results();
    const target = r[0].platforms[1];
    const up = estimateUplift(r, new Set([target]), 'citation');
    const after = r.map((x) => ({ ...x, platforms: x.platforms.map((p) => (p === target ? { ...p, cited: true } : p)) }));
    const exact = Math.round(scoreOfResults(after) - scoreOfResults(r));
    assert.deepEqual(up, { low: exact, high: exact });
    assert.ok(exact > 0);
  });

  it('a mention item is a range: named last and unlinked up to named first and linked', () => {
    const r = results();
    const up = estimateUplift(r, new Set([r[1].platforms[1]]), 'mention');
    assert.ok(up.low <= up.high);
    // Named last and unlinked lowers this prompt's rank and citation averages.
    assert.ok(up.low <= 0, `low ${up.low}`);
    assert.ok(up.high > 0);
  });

  it('a prompt that had no scored answer joins the average when it gets one', () => {
    const r = [
      { promptId: 'a', platforms: [plat('chatgpt', { mentioned: true, cited: true, position: 1 })] },
      { promptId: 'b', platforms: [plat('chatgpt', { ownSubjectOnly: true }), plat('perplexity', { error: true })] },
    ];
    // Not a real gap (subject-only), but the maths must not divide by zero.
    assert.deepEqual(estimateUplift(r, new Set(), 'mention'), { low: 0, high: 0 });
    assert.deepEqual(estimateUplift(r, new Set([{}]), 'mention'), { low: 0, high: 0 });
  });

  it('several prompts at once (an engine gap) re-score each of them', () => {
    const r = results();
    const targets = new Set([r[1].platforms[1], r[2].platforms[1]]);
    const up = estimateUplift(r, targets, 'mention');
    const after = r.map((x) => ({ ...x, platforms: x.platforms.map((p) => (targets.has(p) ? { ...p, mentioned: true, cited: true, position: 1 } : p)) }));
    assert.equal(up.high, Math.round(scoreOfResults(after) - scoreOfResults(r)));
  });

  it('a shared scoreBase gives the same estimates', () => {
    const r = results();
    const base = scoreBase(r);
    for (const [targets, mode] of [
      [new Set([r[0].platforms[1]]), 'citation'],
      [new Set([r[1].platforms[1]]), 'mention'],
      [new Set([r[1].platforms[1], r[2].platforms[0], r[2].platforms[1]]), 'mention'],
    ]) {
      assert.deepEqual(estimateUplift(r, targets, mode, base), estimateUplift(r, targets, mode));
    }
  });

  it('review fix: one generation pass reads each prompt a bounded number of times (O(items + prompts), not O(items x prompts))', () => {
    const N = 200;
    let reads = 0;
    const results = Array.from({ length: N }, (_, n) => {
      const platforms = [plat('chatgpt', { mentioned: n % 2 === 0, position: 2 }), plat('perplexity')];
      const r = { promptId: n.toString(16).padStart(24, '0'), prompt: `question ${n}` };
      Object.defineProperty(r, 'platforms', { get() { reads += 1; return platforms; }, enumerable: true });
      return r;
    });
    const items = generateActionItems({ results }, { domain: 'pipedrive.com', limit: Infinity });
    assert.ok(items.length > N, `items ${items.length}`);
    // Re-scoring every prompt for every item would read N x items (> 40000) times.
    assert.ok(reads < 30 * N, `reads ${reads}`);
  });
});

describe('formatUpliftText and priorityFromUplift (D28)', () => {
  it('says the range honestly, with pt/pts', () => {
    assert.equal(formatUpliftText({ low: 9, high: 9 }), 'Score: +9 pts');
    assert.equal(formatUpliftText({ low: 1, high: 1 }), 'Score: +1 pt');
    assert.equal(formatUpliftText({ low: -3, high: 7 }), 'Score: up to +7 pts');
    assert.equal(formatUpliftText({ low: 0, high: 1 }), 'Score: up to +1 pt');
    assert.equal(formatUpliftText({ low: 2, high: 7 }), 'Score: +2 to +7 pts');
    assert.equal(formatUpliftText({ low: 0, high: 0 }), 'Score: under +1 pt');
    assert.equal(formatUpliftText(null), 'Score: under +1 pt');
  });

  it('high end >= 8 is high, 4-7 medium, under 4 low', () => {
    assert.equal(priorityFromUplift({ low: 0, high: 8 }), 'high');
    assert.equal(priorityFromUplift({ low: 7, high: 7 }), 'medium');
    assert.equal(priorityFromUplift({ low: 0, high: 4 }), 'medium');
    assert.equal(priorityFromUplift({ low: 3, high: 3 }), 'low');
    assert.equal(priorityFromUplift(undefined), 'low');
  });
});

describe('buildBrief', () => {
  it('names the goal, the rivals and the sources, one idea per sentence, no em dash', () => {
    const brief = buildBrief({ kind: 'mention', brand: 'Pipedrive', site: 'pipedrive.com', engines: 'Perplexity', prompt: 'best CRM, for startups', rivals: ['HubSpot', 'Attio'], sources: ['g2.com'] });
    assert.match(brief, /^Goal: get Pipedrive named in the Perplexity answer to "best CRM, for startups"\./);
    assert.match(brief, /Perplexity named HubSpot and Attio instead\./);
    assert.match(brief, /Compare Pipedrive with HubSpot and Attio, with facts for each\./);
    assert.match(brief, /Perplexity cited these sources: g2\.com\./);
    assert.ok(!/[—–]/.test(brief));
  });

  it('drops a sentence whose list is empty', () => {
    const brief = buildBrief({ kind: 'mention', brand: 'Pipedrive', site: 'pipedrive.com', engines: 'ChatGPT', prompt: 'q', rivals: [], sources: [] });
    assert.ok(!/instead|Compare|sources/.test(brief), brief);
    const cite = buildBrief({ kind: 'citation', brand: 'Pipedrive', site: 'pipedrive.com', engines: 'ChatGPT', prompt: 'q', sources: [] });
    assert.match(cite, /ChatGPT already names Pipedrive but does not link to pipedrive\.com\./);
    const two = buildBrief({ kind: 'citation', brand: 'Pipedrive', site: 'pipedrive.com', engines: 'ChatGPT and Gemini', engineCount: 2, prompt: 'q', sources: ['g2.com'] });
    assert.match(two, /ChatGPT and Gemini already name Pipedrive but link to g2\.com instead\./);
  });

  it('cleanBrief drops control characters and em dashes and caps the length', () => {
    assert.equal(cleanBrief('a\u0000b — c\n\nd'), 'a b - c\n\nd');
    assert.equal(cleanBrief('x'.repeat(5000)).length, BRIEF_MAX);
  });
});
