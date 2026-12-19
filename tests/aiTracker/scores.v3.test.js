'use strict';

// Test report v3 (19 Dec 2026), lane E "scores": H1 (one subject-only rule,
// left out of the monitor average), UX #3 (branded view) and UX #1
// (corrections, read-time application). Pure: no database.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const rules = require('../../src/services/aiTrackerPromptRules');
const vis = require('../../src/services/aiTrackerVisibility');
const view = require('../../src/services/aiTrackerView');
const ctrl = require('../../src/controllers/aiTrackerController').__test;

const ENGINES = ['chatgpt', 'perplexity', 'gemini', 'claude', 'ai_overview', 'ai_mode'];
const PD = rules.brandSpellings('pipedrive.com', []);

function plat(platformId, extra = {}) {
  return { platformId, mentioned: false, cited: false, position: null, error: false, ownSubjectOnly: false, brandRanking: [], ...extra };
}
function ranked(platformId, rank, total, extra = {}) {
  const brandRanking = Array.from({ length: total }, (_, i) => ({ brandName: i === rank - 1 ? 'Pipedrive' : `Other${i}`, isTargetBrand: i === rank - 1 }));
  return plat(platformId, { mentioned: true, position: Math.min(10, rank), rank, rankTotal: total, brandRanking, ...extra });
}

// The tester's five Pipedrive prompts. Prompt scores 95, 67, 80, 17 are built
// from the formula (mention 0.4, rank 0.3, citation 0.3); the alternatives
// prompt is the live data: Perplexity subject-only, ChatGPT 7th ("what
// you're missing in Pipedrive"), AI Overviews 9th ("if you just liked
// Pipedrive's simplicity"), Gemini, Claude and AI Mode mentions.
function pipedriveMonitor() {
  return [
    { promptId: 'p1', prompt: 'best CRM software for sales teams', platforms: [
      plat('chatgpt', { mentioned: true, cited: true, position: 2 }),
      plat('gemini', { mentioned: true, cited: true, position: 3 }),
    ] },
    { promptId: 'p2', prompt: 'easiest CRM for small business', platforms: [
      plat('chatgpt', { mentioned: true, cited: true, position: 6 }),
      plat('gemini', { mentioned: true, cited: false, position: 7 }),
    ] },
    { promptId: 'p3', prompt: 'Pipedrive vs HubSpot', platforms: [
      plat('chatgpt', { mentioned: true, cited: true, position: 1 }),
      plat('gemini'),
    ] },
    { promptId: 'p4', prompt: 'best Pipedrive alternatives', platforms: [
      ranked('chatgpt', 7, 10),
      plat('perplexity', { ownSubjectOnly: true }),
      ranked('gemini', 3, 8),
      ranked('claude', 4, 9),
      ranked('ai_overview', 9, 10),
      ranked('ai_mode', 2, 7),
    ] },
    { promptId: 'p5', prompt: 'CRM with the best email automation', platforms: [
      plat('chatgpt', { mentioned: true, position: 7 }),
      plat('gemini'), plat('claude'), plat('perplexity'), plat('ai_overview'), plat('ai_mode'),
    ] },
  ];
}

describe('H1: one prompt-level subject-only rule', () => {
  test('the tester prompt and the alternatives-style forms are subject-only', () => {
    for (const text of [
      'best Pipedrive alternatives',
      'Best pipedrive alternative for startups',
      'alternatives to Pipedrive',
      'what are the top competitors of Pipedrive?',
      'Pipedrive competitors 2026',
      "Pipedrive's competitors",
      'CRM to use instead of Pipedrive',
      'a CRM like Pipedrive but cheaper',
      'CRMs other than Pipedrive',
      'switching from Pipedrive to a new CRM',
      'pipedrive.com alternatives',
      'โปรแกรม CRM ที่ใช้แทน Pipedrive',
      'โปรแกรม CRM ที่ใช้แทนPipedrive',
      'ทางเลือกอื่นของ Pipedrive ที่ดีที่สุด',
      'คู่แข่งของ Pipedrive มีอะไรบ้าง',
      'CRM อื่นนอกจาก Pipedrive',
    ]) {
      assert.equal(rules.isSubjectOnlyPromptFor(text, PD), true, text);
    }
  });

  test('comparisons, "what is" and category prompts are branded, not subject-only', () => {
    for (const text of [
      'Pipedrive vs HubSpot',
      'what is Pipedrive',
      'Pipedrive pricing plans',
      'top tools like Pipedrive',
      'is Pipedrive worth it',
      'Pipedrive vs HubSpot or other alternatives to Pipedrive',
      'best CRM software for sales teams',
      'แอป AI ที่ช่วยทำข้อสอบจากชีทเรียนที่ดีที่สุดคืออะไร',
    ]) {
      assert.equal(rules.isSubjectOnlyPromptFor(text, PD), false, text);
    }
  });

  test('brand aliases (contract 5) count as the brand, read defensively', () => {
    const names = rules.brandSpellings('acequiz.ai', ['Ace Quiz', '', null, 42]);
    assert.deepEqual(names, ['acequiz.ai', 'acequiz']);
    assert.equal(rules.isSubjectOnlyPromptFor('best alternatives to Ace Quiz', rules.brandSpellings('acequiz.ai', ['Ace Quiz'])), true);
    assert.equal(rules.isSubjectOnlyPromptFor('alternatives to AceQuiz', names), true);
    assert.equal(rules.isSubjectOnlyPromptFor('What is AceQuiz?', names), false);
    assert.deepEqual(rules.brandSpellings('pipedrive.com', undefined), ['pipedrive.com', 'pipedrive']);
  });

  test('the old suggestion rule is unchanged (parity with the answer-side rule)', () => {
    assert.equal(rules.isSubjectOnlyPrompt('best Pipedrive alternatives', 'pipedrive.com'), true);
    assert.equal(rules.isSubjectOnlyPrompt('top tools like Pipedrive', 'pipedrive.com'), false);
    assert.equal(rules.isSubjectOnlyPrompt('Pipedrive vs HubSpot', 'pipedrive.com'), false);
  });

  test('every engine of the alternatives prompt is "only as the subject"; labels, banner and score agree', () => {
    const results = pipedriveMonitor();
    // Before: the bug. The prompt is scored and counted in the monitor mean.
    const before = vis.averagePromptVisibility(results);
    assert.equal(before.scored, 5);
    assert.deepEqual(results.map((r) => vis.promptVisibility(r.platforms)).filter((v, i) => i !== 3), [95, 67, 80, 17]);

    const scan = { _id: 's1', results };
    rules.applySubjectOnlyPrompts([scan], PD);
    const alt = results[3];
    assert.equal(alt.subjectOnlyPrompt, true);
    for (const p of alt.platforms) {
      assert.equal(p.mentioned, false, p.platformId);
      assert.equal(p.ownSubjectOnly, true, p.platformId);
      assert.equal(p.rank, null);
      assert.equal(p.position, null);
      assert.equal(p.subjectRule, 'prompt');
      assert.equal(vis.isScorableAnswer(p), false);
    }
    // ChatGPT ("what you're missing in Pipedrive") and AI Overviews ("if you
    // just liked Pipedrive's simplicity") were named: kept as a fact, not a rank.
    assert.equal(alt.platforms.find((p) => p.platformId === 'chatgpt').mentionedAsSubject, true);
    assert.equal(alt.platforms.find((p) => p.platformId === 'ai_overview').mentionedAsSubject, true);
    assert.equal(ctrl.realRankOf(alt.platforms[0]).rank, null);
    assert.equal(vis.promptVisibility(alt.platforms), null);
    assert.equal(vis.promptNullReason(alt.platforms), 'subject');

    // The monitor score leaves the prompt out: (95 + 67 + 80 + 17) / 4 = 64.75.
    const after = vis.averagePromptVisibility(results);
    assert.equal(after.scored, 4);
    assert.equal(after.notScored, 1);
    assert.equal(after.score, 65);
    assert.equal(Math.round((95 + 67 + 80 + 17) / 4), 65);

    // The KPI builder (computeMetrics) and the prompt rows read the same flags.
    const m = ctrl.computeMetrics({ results, competitorResults: [] }, 5, null, 'pipedrive.com');
    assert.equal(m.visibility, 65);
    assert.equal(m.notScoredPromptCount, 1);
    assert.equal(m.scoreVersion, 3);

    // Engine breakdown: each engine averages its scorable answers only.
    const chatgpt = results.flatMap((r) => r.platforms.filter((p) => p.platformId === 'chatgpt'));
    assert.equal(vis.averageAnswerVisibility(chatgpt).notScored, 1);
    const aio = results.flatMap((r) => r.platforms.filter((p) => p.platformId === 'ai_overview'));
    assert.equal(vis.averageAnswerVisibility(aio).score, 0);

    // Idempotent.
    rules.applySubjectOnlyPrompts([scan], PD);
    assert.equal(vis.averagePromptVisibility(results).score, 65);
  });

  test('stored scans: the shared read-time normalizer applies it (dashboard, report, emails)', () => {
    const scans = [{ _id: 'a', results: pipedriveMonitor() }];
    view.normalizeScansInPlace(scans, 'pipedrive');
    assert.equal(scans[0].results[3].platforms.every((p) => p.ownSubjectOnly === true && p.mentioned === false), true);
    assert.equal(vis.averagePromptVisibility(scans[0].results).score, 65);
    // A recorded score of the old method (2) is recomputed: it counted the prompt.
    assert.equal(vis.trendPointScore({ visibility: 62, scoreVersion: 2 }, scans[0].results), 65);
  });

  test('errored and no-answer results stay as they are', () => {
    const r = { promptId: 'x', prompt: 'best Pipedrive alternatives', platforms: [
      plat('chatgpt', { error: true }), plat('ai_overview', { noAnswer: true }), ranked('gemini', 2, 5),
    ] };
    rules.applySubjectOnlyPrompts([{ _id: 'z', results: [r] }], PD);
    assert.equal(r.platforms[0].ownSubjectOnly, false);
    assert.equal(r.platforms[1].ownSubjectOnly, false);
    assert.equal(r.platforms[2].ownSubjectOnly, true);
    assert.equal(vis.promptNullReason(r.platforms), 'subject');
  });
});

describe('UX #1 contract 1: corrections', () => {
  test('nextCorrections sets, replaces and clears one entry per engine and scan', () => {
    const now = new Date('2026-12-19T09:00:00Z');
    let list = rules.nextCorrections([], { engine: 'chatgpt', kind: 'not_my_brand', scanId: 's1', now });
    assert.equal(list.length, 1);
    list = rules.nextCorrections(list, { engine: 'chatgpt', kind: 'subject_only', scanId: 's1', now });
    assert.deepEqual(list.map((c) => c.kind), ['subject_only']);
    list = rules.nextCorrections(list, { engine: 'gemini', kind: 'not_my_brand', scanId: 's1', now });
    assert.equal(list.length, 2);
    list = rules.nextCorrections(list, { engine: 'chatgpt', scanId: 's1', clear: true, now });
    assert.deepEqual(list.map((c) => c.engine), ['gemini']);
    assert.deepEqual(rules.serializeCorrections(list), [{ engine: 'gemini', kind: 'not_my_brand', scanId: 's1', createdAt: now.toISOString() }]);
  });

  test('applied at read time to that prompt + engine of that scan only', () => {
    const latest = { _id: 'scanB', recorded: { visibility: 70, scoreVersion: 3 }, results: [
      { promptId: 'q1', prompt: 'What is AceQuiz?', platforms: [ranked('chatgpt', 1, 3), ranked('ai_overview', 6, 10), ranked('gemini', 1, 2)] },
    ] };
    const older = { _id: 'scanA', results: [
      { promptId: 'q1', prompt: 'What is AceQuiz?', platforms: [ranked('ai_overview', 6, 10)] },
    ] };
    const prompts = [{ _id: 'q1', corrections: [
      { engine: 'ai_overview', kind: 'not_my_brand', scanId: 'scanB' },
      { engine: 'gemini', kind: 'subject_only', scanId: 'scanB' },
    ] }];
    assert.equal(rules.applyPromptCorrections([latest, older], prompts), 2);
    const [chatgpt, aio, gemini] = latest.results[0].platforms;
    assert.equal(chatgpt.correction, undefined);
    assert.equal(chatgpt.mentioned, true);
    assert.equal(aio.correction, 'not_my_brand');
    assert.equal(aio.mentioned, false);
    assert.equal(aio.rank, null);
    assert.equal(vis.isScorableAnswer(aio), true); // a real miss
    assert.equal(gemini.correction, 'subject_only');
    assert.equal(vis.isScorableAnswer(gemini), false);
    assert.equal(older.results[0].platforms[0].mentioned, true); // another scan: untouched
    // The recorded point is recomputed from the corrected answers.
    assert.notEqual(latest.recorded.scoreVersion, vis.SCORE_VERSION);
    // Prompt score over chatgpt (100-ish) and the miss.
    assert.equal(vis.promptVisibility(latest.results[0].platforms) < 100, true);
  });

  test('applyReadRules: corrections, then the subject-only rule with aliases', () => {
    const scan = { _id: 's9', results: [
      { promptId: 'a1', prompt: 'alternatives to Ace Quiz', platforms: [ranked('chatgpt', 2, 5)] },
    ] };
    rules.applyReadRules([scan], { tracker: { domain: 'acequiz.ai', brandAliases: ['Ace Quiz'] }, prompts: [] });
    assert.equal(scan.results[0].platforms[0].ownSubjectOnly, true);
    // No tracker: nothing happens, no throw.
    assert.doesNotThrow(() => rules.applyReadRules([scan], {}));
  });
});

describe('UX #3: branded prompts do not make a weak brand look strong', () => {
  // AceQuiz: "What is AceQuiz?" names the brand first on all 6 engines; the
  // other 5 prompts never name it.
  function aceQuiz() {
    const results = [
      { promptId: 'b1', prompt: 'What is AceQuiz?', platforms: ENGINES.map((e) => ranked(e, 1, 2, { cited: true })) },
    ];
    for (let i = 2; i <= 6; i++) results.push({ promptId: `u${i}`, prompt: `unbranded ${i}`, platforms: ENGINES.map((e) => plat(e)) });
    return results;
  }

  test('ranked in 1 of 6 prompts; AI does not recommend the brand for 5 of 6; branded lead', () => {
    const results = aceQuiz();
    const unbranded = { promptCount: 5, visibility: 0, mentionRate: 0 };
    const out = ctrl.brandedPromptView(results, new Set(['b1']), unbranded, 'acequiz.ai');
    assert.equal(out.rankedPromptCount, 1);
    assert.equal(out.mentionedPromptCount, 1);
    assert.equal(out.notRecommendedCount, 5);
    assert.equal(out.brandedLead, true);
    assert.equal(unbranded.averagePosition, null);
    assert.equal(unbranded.citationRate, 0);
    assert.equal(unbranded.bestEngine, null);
    assert.equal(unbranded.rankedPromptCount, 0);
  });

  test('no branded lead when most mentions answer unbranded prompts', () => {
    const results = aceQuiz();
    for (let i = 1; i <= 3; i++) results[i].platforms = ENGINES.map((e) => ranked(e, 2, 4));
    const unbranded = { promptCount: 5 };
    const out = ctrl.brandedPromptView(results, new Set(['b1']), unbranded, 'acequiz.ai');
    assert.equal(out.brandedLead, false);
    assert.equal(out.notRecommendedCount, 2);
    assert.equal(unbranded.averagePosition, 2);
    assert.equal(unbranded.rankedPromptCount, 3);
    assert.ok(unbranded.bestEngine && ENGINES.includes(unbranded.bestEngine.platformId));
  });

  test('no branded prompt: no unbranded figures, no lead', () => {
    const results = aceQuiz().slice(1);
    const out = ctrl.brandedPromptView(results, new Set(), null, 'acequiz.ai');
    assert.equal(out.brandedLead, false);
    assert.equal(out.notRecommendedCount, 5);
  });

  test('a subject-only prompt is never counted as "not recommended"', () => {
    const results = [{ promptId: 'p', prompt: 'best Pipedrive alternatives', platforms: [ranked('chatgpt', 3, 5)] }];
    rules.applySubjectOnlyPrompts([{ _id: 's', results }], PD);
    const out = ctrl.brandedPromptView(results, new Set(['p']), { promptCount: 0 }, 'pipedrive.com');
    assert.equal(out.notRecommendedCount, 0);
    assert.equal(out.mentionedPromptCount, 0);
  });
});

// Review of lane E (v3): confirmed problems fixed by the reviewer.
describe('review fixes (lane E)', () => {
  test('H1: "like <brand>, but ..." with a comma is subject-only, as without it', () => {
    assert.equal(rules.isSubjectOnlyPromptFor('apps like Pipedrive, but cheaper', PD), true);
    assert.equal(rules.isSubjectOnlyPromptFor('apps like Pipedrive but cheaper', PD), true);
    // Still not: "like <brand>" alone, another brand's alternatives, comparisons.
    assert.equal(rules.isSubjectOnlyPromptFor('best CRM like Pipedrive', PD), false);
    assert.equal(rules.isSubjectOnlyPromptFor('HubSpot alternatives', PD), false);
    assert.equal(rules.isSubjectOnlyPromptFor('alternatives to HubSpot like Pipedrive', PD), false);
    assert.equal(rules.isSubjectOnlyPromptFor('Pipedrive vs HubSpot', PD), false);
  });

  test('H1: "pipedrive.com alternatives" is subject-only from the label alone (report and email path), as on the dashboard', () => {
    assert.equal(rules.isSubjectOnlyPromptFor('pipedrive.com alternatives', ['pipedrive']), true);
    assert.equal(rules.isSubjectOnlyPromptFor('pipedrive.com alternatives', PD), true);
    assert.equal(rules.isSubjectOnlyPromptFor('alternatives to acequiz.ai', ['acequiz']), true);
    // A web address that is the option, not the reference, stays branded.
    assert.equal(rules.isSubjectOnlyPromptFor('is pipedrive.com good for small teams', ['pipedrive']), false);
    assert.equal(rules.isSubjectOnlyPromptFor('what is acequiz.ai', ['acequiz']), false);
    const scan = { _id: 's', results: [{ promptId: 'p', prompt: 'pipedrive.com alternatives', platforms: [ranked('chatgpt', 3, 5)] }] };
    view.normalizeScansInPlace([scan], 'pipedrive');
    assert.equal(scan.results[0].platforms[0].ownSubjectOnly, true);
    assert.equal(scan.results[0].subjectOnlyPrompt, true);
  });

  test('UX #1: a correction follows the answer into a later scan\'s carried copy (the copy the dashboard shows)', () => {
    const delivered = { _id: 'scanA', results: [
      { promptId: 'q1', prompt: 'best AI quiz maker', platforms: [ranked('claude', 2, 5)] },
    ] };
    const later = { _id: 'scanB', recorded: { visibility: 40, scoreVersion: vis.SCORE_VERSION }, results: [
      { promptId: 'q1', prompt: 'best AI quiz maker', platforms: [
        ranked('chatgpt', 1, 3),
        ranked('claude', 2, 5, { carried: true, carriedFrom: { scanId: 'scanA', answeredAt: new Date() } }),
      ] },
    ] };
    // Another scan's carried copy of ANOTHER answer stays as it is.
    const unrelated = { _id: 'scanC', results: [
      { promptId: 'q1', prompt: 'best AI quiz maker', platforms: [
        ranked('claude', 2, 5, { carried: true, carriedFrom: { scanId: 'scanZ' } }),
      ] },
    ] };
    const prompts = [{ _id: 'q1', corrections: [{ engine: 'claude', kind: 'not_my_brand', scanId: 'scanA' }] }];
    assert.equal(rules.applyPromptCorrections([later, delivered, unrelated], prompts), 2);
    const copy = later.results[0].platforms[1];
    assert.equal(copy.correction, 'not_my_brand');
    assert.equal(copy.mentioned, false);
    assert.equal(copy.rank, null);
    assert.equal(later.results[0].platforms[0].correction, undefined);
    assert.equal(delivered.results[0].platforms[0].correction, 'not_my_brand');
    assert.equal(unrelated.results[0].platforms[0].correction, undefined);
    assert.equal(unrelated.results[0].platforms[0].mentioned, true);
    // The later scan's recorded point counted the uncorrected copy: recomputed.
    assert.notEqual(later.recorded.scoreVersion, vis.SCORE_VERSION);
  });
});

describe('review fixes (lane E): "not mentioned" holds everywhere, evidence kept where it exists', () => {
  const { aggregateCompetitors } = require('../../src/services/aiTrackerScanEngine');
  const own = (list) => (list.find((c) => c.isOwn) || { mentions: 0 }).mentions;

  test('a subject-only answer keeps no own entry: the competitor table and share of voice no longer count it', () => {
    const results = pipedriveMonitor().slice(3, 4); // "best Pipedrive alternatives" only
    assert.ok(own(aggregateCompetitors(results, 'pipedrive').competitorResults) > 0, 'the bug: own mentions counted');
    rules.applySubjectOnlyPrompts([{ _id: 's', results }], PD);
    for (const p of results[0].platforms) {
      assert.equal((p.brandRanking || []).some((b) => b.isTargetBrand), false, p.platformId);
    }
    assert.equal(own(aggregateCompetitors(results, 'pipedrive').competitorResults), 0);
    // The rivals are still counted.
    assert.ok(aggregateCompetitors(results, 'pipedrive').competitorResults.some((c) => !c.isOwn && c.mentions > 0));
  });

  test('"Not my brand" drops the own entry too (no mention in the table either)', () => {
    const scan = { _id: 'sB', results: [{ promptId: 'q1', prompt: 'best AI quiz maker', platforms: [ranked('ai_overview', 6, 10)] }] };
    rules.applyPromptCorrections([scan], [{ _id: 'q1', corrections: [{ engine: 'ai_overview', kind: 'not_my_brand', scanId: 'sB' }] }]);
    assert.equal(own(aggregateCompetitors(scan.results, 'pipedrive').competitorResults), 0);
    assert.equal(scan.results[0].platforms[0].brandRanking.length, 9);
  });

  test('mentionedAsSubject: true where the engine named the brand (counted, or the answer-side flag), never set by a second pass', () => {
    const results = pipedriveMonitor();
    const scan = { _id: 's', results };
    rules.applySubjectOnlyPrompts([scan], PD);
    rules.applySubjectOnlyPrompts([scan], PD);
    const alt = results[3].platforms;
    // Perplexity was flagged by the answer-side rule: it names Pipedrive as the subject.
    assert.equal(alt.find((p) => p.platformId === 'perplexity').mentionedAsSubject, true);
    assert.equal(alt.find((p) => p.platformId === 'chatgpt').mentionedAsSubject, true);
    // An engine whose answer never names the brand stays without it.
    const quiet = { promptId: 'pq', prompt: 'best Pipedrive alternatives', platforms: [plat('gemini')] };
    const s2 = { _id: 's2', results: [quiet] };
    rules.applySubjectOnlyPrompts([s2], PD);
    rules.applySubjectOnlyPrompts([{ _id: 's3', results: [quiet] }], PD);
    assert.equal(quiet.platforms[0].ownSubjectOnly, true);
    assert.equal(quiet.platforms[0].mentionedAsSubject, undefined);
  });
});
