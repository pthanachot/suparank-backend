'use strict';
/**
 * UX audit H7 (D28): the per-item score estimate, the priority that follows
 * from it, the uplift copy and the Content Editor brief.
 * Run: node --test tests/aiTracker/actionImpact.test.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');
const impact = require('../../src/services/aiTrackerActionImpact');
const {
  scoreBase, estimateUplift, formatUpliftText, priorityFromUplift, buildBrief, cleanBrief, BRIEF_MAX,
} = impact;
const { generateActionItems } = require('../../src/services/aiTrackerActionItems');
const vis = require('../../src/services/aiTrackerVisibility');

const { averagePromptVisibility, promptVisibility } = vis;

const plat = (platformId, over) => ({ platformId, mentioned: false, cited: false, error: false, position: null, citedUrls: [], brandRanking: [], ...over });
const brands = (...names) => names.map((n) => ({ brandName: n.replace('*', ''), isTargetBrand: n.endsWith('*'), mentionCount: 1 }));

/** The headline the dashboard shows (averagePromptVisibility; nothing scored = 0). */
const headline = (results) => averagePromptVisibility(results).score ?? 0;
/** The results with the target answers changed (what doing the item would give). */
const patched = (results, targets, patch) => results.map((r) => ({
  ...r, platforms: r.platforms.map((p) => (targets.has(p) ? { ...p, ...patch } : p)),
}));
// The answers an item fixes, as the estimate assumes them (module docblock).
const CITED = { cited: true };
const NAMED_LAST = { mentioned: true, cited: false, ownSubjectOnly: false, position: 10 };
const NAMED_FIRST = { mentioned: true, cited: true, ownSubjectOnly: false, position: 1 };
/** The uplift the headline would really show for an item. */
function headlineMove(results, targets, mode) {
  const before = headline(results);
  if (mode === 'citation') {
    const d = headline(patched(results, targets, CITED)) - before;
    return { low: d, high: d };
  }
  const low = headline(patched(results, targets, NAMED_LAST)) - before;
  const high = headline(patched(results, targets, NAMED_FIRST)) - before;
  return { low: Math.min(low, high), high: Math.max(low, high) };
}

describe('one score formula: the estimate uses the headline helpers only', () => {
  it('the action-impact module defines no weights and no scorable rule of its own', () => {
    const src = fs.readFileSync(require.resolve('../../src/services/aiTrackerActionImpact'), 'utf8');
    // Code only: the docblocks may describe the formula in words.
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(code, /\bW_(MENTION|POSITION|CITATION)\b/);
    assert.doesNotMatch(code, /(?<![\w$])\d*\.\d/, 'a decimal literal (a weight) in the code');
    assert.doesNotMatch(code, /positionScoreOf|isScorable|computeWeightedVisibility|promptScoreRaw/);
    // The scorable rule reads `error` and `ownSubjectOnly`; here
    // ownSubjectOnly only appears in the patches that make an answer name you.
    assert.doesNotMatch(code, /\.error\b|\.ownSubjectOnly\b/);
    for (const m of code.match(/ownSubjectOnly[^,}]*/g) || []) assert.equal(m, 'ownSubjectOnly: false');
    assert.match(code, /require\('\.\/aiTrackerVisibility'\)/);
    // The copy it used to keep is gone from the exports.
    assert.equal(impact.promptScoreRaw, undefined);
    assert.equal(impact.scoreOfResults, undefined);
  });

  it('every prompt score goes through the shared promptVisibility (a stub there moves the estimate)', () => {
    const visPath = require.resolve('../../src/services/aiTrackerVisibility');
    const impPath = require.resolve('../../src/services/aiTrackerActionImpact');
    const real = vis.promptVisibility;
    const saved = require.cache[impPath];
    let calls = 0;
    let fresh;
    try {
      // 10 points per linked answer: nothing like the real formula.
      require.cache[visPath].exports.promptVisibility = (ps) => { calls += 1; return 10 * ps.filter((p) => p.cited).length; };
      delete require.cache[impPath];
      fresh = require(impPath);
    } finally {
      require.cache[visPath].exports.promptVisibility = real;
      require.cache[impPath] = saved;
    }
    const r = [
      { promptId: 'a', platforms: [plat('chatgpt', { mentioned: true }), plat('gemini', { mentioned: true })] }, // stub 0
      { promptId: 'b', platforms: [plat('chatgpt', { mentioned: true, cited: true })] }, // stub 10
    ];
    // Linking both answers of a: stub 20, headline (20 + 10) / 2 = 15, from 5 → +10.
    assert.deepEqual(fresh.estimateUplift(r, new Set(r[0].platforms), 'citation'), { low: 10, high: 10 });
    assert.ok(calls >= 3, `calls ${calls}`);
    // Both modules are back as they were for the other tests.
    assert.equal(require(impPath), impact);
    assert.equal(require(visPath).promptVisibility, real);
  });

  it('scoreBase holds the rounded prompt scores the prompt table shows', () => {
    const r = [
      { promptId: 'a', platforms: [plat('chatgpt', { mentioned: true, cited: true, position: 2 }), plat('perplexity', { mentioned: true, position: 5 }), plat('gemini')] },
      { promptId: 'b', platforms: [plat('chatgpt', { ownSubjectOnly: true }), plat('perplexity', { error: true })] },
      { promptId: 'c', platforms: [plat('chatgpt')] },
    ];
    const base = scoreBase(r);
    assert.deepEqual(base.scores, r.map((x) => promptVisibility(x.platforms)));
    assert.deepEqual(base.scores, [63, null, 0]);
    assert.equal(base.sum, 63);
    assert.equal(base.n, 2);
  });
});

describe('estimateUplift = headline after minus headline before', () => {
  // Fixtures: mixed engines, subject-only prompts and answers, unranked
  // mentions, errored answers, a branded answer flagged subject-only that
  // still names the brand, and a list with no scored prompt at all.
  const fixtures = {
    'mixed engines': () => [
      { promptId: 'a', platforms: [plat('chatgpt', { mentioned: true, cited: true, position: 2 }), plat('gemini', { mentioned: true, position: 4 }), plat('claude'), plat('perplexity', { mentioned: true, position: 7 })] },
      { promptId: 'b', platforms: [plat('chatgpt', { mentioned: true, cited: true, position: 1 }), plat('gemini'), plat('claude', { mentioned: true, position: 3 }), plat('perplexity', { brandRanking: brands('HubSpot') })] },
      { promptId: 'c', platforms: [plat('chatgpt'), plat('gemini'), plat('claude'), plat('perplexity')] },
    ],
    'subject-only prompts and answers': () => [
      { promptId: 'a', platforms: [plat('chatgpt', { ownSubjectOnly: true }), plat('perplexity', { ownSubjectOnly: true })] },
      { promptId: 'b', platforms: [plat('chatgpt', { ownSubjectOnly: true }), plat('perplexity', { mentioned: true, position: 2 })] },
      { promptId: 'c', platforms: [plat('chatgpt', { mentioned: true, cited: true, position: 1 }), plat('perplexity')] },
    ],
    'unranked mentions': () => [
      { promptId: 'a', platforms: [plat('chatgpt', { mentioned: true, cited: true }), plat('perplexity', { mentioned: true })] },
      { promptId: 'b', platforms: [plat('chatgpt', { mentioned: true, cited: true }), plat('perplexity', { brandRanking: brands('HubSpot', 'Attio') })] },
      { promptId: 'c', platforms: [plat('chatgpt', { mentioned: true, brandRanking: brands('HubSpot', 'Pipedrive*', 'Attio') }), plat('perplexity', { mentioned: true, position: 6 })] },
    ],
    'errored answers': () => [
      { promptId: 'a', platforms: [plat('chatgpt', { error: true }), plat('perplexity', { error: true })] },
      { promptId: 'b', platforms: [plat('chatgpt', { error: true }), plat('perplexity', { mentioned: true, position: 3 })] },
      { promptId: 'c', platforms: [plat('chatgpt'), plat('perplexity', { error: true }), plat('gemini', { mentioned: true, cited: true, position: 5 })] },
      { promptId: 'd', platforms: [plat('chatgpt')] },
    ],
    'a subject-only flag on an answer that names you': () => [
      { promptId: 'a', platforms: [plat('chatgpt', { ownSubjectOnly: true, mentioned: true, position: 1 }), plat('perplexity')] },
      { promptId: 'b', platforms: [plat('chatgpt', { mentioned: true, position: 3 }), plat('perplexity', { mentioned: true, cited: true, position: 2 })] },
    ],
    'no scored prompt (headline counts as 0)': () => [
      { promptId: 'a', platforms: [plat('chatgpt', { ownSubjectOnly: true }), plat('perplexity', { error: true })] },
      { promptId: 'b', platforms: [plat('chatgpt', { error: true })] },
    ],
  };

  // Every target set an item can have: each answer alone, each prompt's
  // answers together, each engine's answers across prompts, and everything.
  const targetSets = (r) => {
    const all = r.flatMap((x) => x.platforms);
    const engines = [...new Set(all.map((p) => p.platformId))];
    return [
      ...all.map((p) => new Set([p])),
      ...r.map((x) => new Set(x.platforms)),
      ...engines.map((e) => new Set(all.filter((p) => p.platformId === e))),
      new Set(all),
    ];
  };

  for (const [name, make] of Object.entries(fixtures)) {
    it(`${name}: equals averagePromptVisibility(after).score - averagePromptVisibility(before).score`, () => {
      const r = make();
      const base = scoreBase(r);
      let checked = 0;
      for (const targets of targetSets(r)) {
        for (const mode of ['citation', 'mention']) {
          const want = headlineMove(r, targets, mode);
          assert.deepEqual(estimateUplift(r, targets, mode), want, `${mode} ${[...targets].map((p) => p.platformId).join(',')}`);
          assert.deepEqual(estimateUplift(r, targets, mode, base), want);
          checked += 1;
        }
      }
      assert.ok(checked >= 8);
    });
  }

  it('the items of a generation pass carry exactly the headline move', () => {
    for (const make of Object.values(fixtures)) {
      const r = make().map((x, i) => ({ ...x, promptId: `aaaaaaaaaaaaaaaaaaaaaaa${i}`, prompt: `question ${i}` }));
      const items = generateActionItems({ results: r }, { domain: 'pipedrive.com', limit: Infinity });
      for (const item of items) {
        const kind = item.key.split(':')[0];
        const targets = new Set(r.flatMap((x) => (kind === 'engine' || x.promptId === item.promptId ? x.platforms : []))
          .filter((p) => item.engines.includes(p.platformId) && !p.error
            && (kind === 'citation' ? p.mentioned && !p.cited : !p.mentioned && p.ownSubjectOnly !== true)));
        assert.deepEqual(item.scoreUplift, headlineMove(r, targets, kind === 'citation' ? 'citation' : 'mention'), item.key);
      }
    }
  });

  it('a seeded random sweep agrees too (legacy ranks, flags, failures)', () => {
    let seed = 20261217;
    const rand = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
    const pick = (list) => list[Math.floor(rand() * list.length)];
    const answer = (id) => {
      const roll = rand();
      if (roll < 0.1) return plat(id, { error: true });
      if (roll < 0.2) return plat(id, { ownSubjectOnly: true, mentioned: rand() < 0.2 });
      if (roll < 0.45) return plat(id, { brandRanking: brands('HubSpot') });
      const position = pick([null, null, 1, 2, 3, 5, 8, 10]);
      // An unscaled stored rank: the place in the brand list (legacy scans).
      const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].slice(0, Math.floor(rand() * 9));
      names.splice(Math.floor(rand() * (names.length + 1)), 0, 'Pipedrive*');
      const legacy = position == null && rand() < 0.6 ? brands(...names) : [];
      return plat(id, { mentioned: true, cited: rand() < 0.5, position, brandRanking: legacy });
    };
    for (let k = 0; k < 150; k++) {
      const engines = ['chatgpt', 'gemini', 'claude', 'perplexity'].slice(0, 1 + Math.floor(rand() * 4));
      const r = Array.from({ length: 1 + Math.floor(rand() * 7) }, (_, i) => ({ promptId: `p${i}`, platforms: engines.map(answer) }));
      const base = scoreBase(r);
      const all = r.flatMap((x) => x.platforms);
      for (let t = 0; t < 6; t++) {
        const targets = new Set(all.filter(() => rand() < 0.3));
        const mode = rand() < 0.5 ? 'citation' : 'mention';
        const want = targets.size === 0 ? { low: 0, high: 0 } : headlineMove(r, targets, mode);
        assert.deepEqual(estimateUplift(r, targets, mode, base), want, `case ${k}.${t}`);
      }
    }
  });
});

describe('estimateUplift', () => {
  // Prompt scores: a 78.3 → 78, b 80, c 0. Headline (78 + 80 + 0) / 3 = 52.7 → 53.
  const results = () => [
    { promptId: 'a', platforms: [plat('chatgpt', { mentioned: true, cited: true, position: 2 }), plat('perplexity', { mentioned: true, position: 4 })] },
    { promptId: 'b', platforms: [plat('chatgpt', { mentioned: true, cited: true, position: 1 }), plat('perplexity', { brandRanking: [{ brandName: 'HubSpot' }] })] },
    { promptId: 'c', platforms: [plat('chatgpt'), plat('perplexity')] },
  ];

  it('a citation item is exact: the full re-score with those answers linked', () => {
    const r = results();
    const target = r[0].platforms[1];
    const up = estimateUplift(r, new Set([target]), 'citation');
    const after = patched(r, new Set([target]), CITED);
    // a: 93.3 → 93; headline (93 + 80 + 0) / 3 = 57.7 → 58, from 53: +5.
    assert.equal(headline(r), 53);
    assert.equal(headline(after), 58);
    assert.deepEqual(up, { low: 5, high: 5 });
  });

  it('a mention item is a range: named last and unlinked up to named first and linked', () => {
    const r = results();
    const targets = new Set([r[1].platforms[1]]);
    const up = estimateUplift(r, targets, 'mention');
    // Named last and unlinked lowers this prompt's rank and citation
    // averages: b 70, headline (78 + 70 + 0) / 3 = 49.3 → 49 (-4). Named
    // first and linked: b 100, headline 59.3 → 59 (+6). The old unrounded
    // estimate said -3 to +7 (b moving 80 → 100 is 6.7 on the unrounded
    // average), but the headline only ever shows 53 → 59.
    assert.equal(headline(patched(r, targets, NAMED_LAST)), 49);
    assert.equal(headline(patched(r, targets, NAMED_FIRST)), 59);
    assert.deepEqual(up, { low: -4, high: 6 });
  });

  it('a mention on an answer flagged subject-only that already names you is scored like the headline scores it', () => {
    // The shared rule: a flag on an answer that names the brand does not drop
    // it. (The old copy dropped every flagged answer, so this read 0.)
    const r = [{ promptId: 'a', platforms: [plat('chatgpt', { ownSubjectOnly: true, mentioned: true, position: 1 }), plat('perplexity')] }];
    // 50 x 0.4 + 100 x 0.3 + 0 = 50; linked: 80. Headline 50 → 80.
    assert.equal(headline(r), 50);
    assert.deepEqual(estimateUplift(r, new Set([r[0].platforms[0]]), 'citation'), { low: 30, high: 30 });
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
    // Named first and linked: b 100, c 80. Headline (78 + 100 + 80) / 3 = 86, from 53.
    assert.equal(headline(patched(r, targets, NAMED_FIRST)), 86);
    assert.equal(up.high, 33);
    assert.deepEqual(up, headlineMove(r, targets, 'mention'));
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
