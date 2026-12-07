'use strict';
/**
 * QA (AI Tracker report, Dec 2026): pure-logic checks for the fixes verified
 * live against real engines (scratchpad live runs). No mocks: these call the
 * real functions with stored-result shaped data.
 *  - S1: the changes feed reports rank moves (#2 → #3, who passed whom) and
 *    competitors entering or leaving an answer, never from unranked answers.
 *  - H1: the analyzer output parser accepts the new {name, mentions} brand
 *    list (each brand once) and the older repeated-name list.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const { __test } = require('../../src/controllers/aiTrackerController');
const engine = require('../../src/services/aiTrackerScanEngine');

const { computeChanges } = __test;

function brands(...names) {
  return names.map((n) => ({ brandName: n.replace('*', ''), isTargetBrand: n.endsWith('*'), mentionCount: 1 }));
}

function scan(completedAt, platforms) {
  return {
    completedAt: new Date(completedAt),
    results: [{ promptId: 'p1', prompt: 'best CRM software for sales teams', platforms }],
    competitorResults: [],
  };
}

function plat(over) {
  return { platformId: 'chatgpt', mentioned: true, cited: false, error: false, position: null, brandRanking: [], ...over };
}

describe('S1: rank and competitor moves in the changes feed', () => {
  it('the tester\'s case: Pipedrive #2 → #3, Salesforce passes it, three rivals drop out, two appear', () => {
    const before = scan('2026-12-05T14:40:00Z', [plat({
      position: 2,
      brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce', 'Zoho', 'Close', 'Attio', 'Copper'),
    })]);
    const after = scan('2026-12-05T15:44:00Z', [plat({
      position: 4,
      brandRanking: brands('Salesforce', 'HubSpot', 'Pipedrive*', 'Zoho', 'Salesmate', 'NetHunt'),
    })]);
    const changes = computeChanges(after, null, [after, before]);
    const details = changes.map((c) => `${c.type}: ${c.detail}`);
    // Retest 3 (R1/T1): real places as "2nd → 3rd of 6"; own items first.
    assert.deepEqual(details, [
      'declined: Rank dropped on ChatGPT: 2nd → 3rd of 6, now behind Salesforce',
      'competitor: New in the ChatGPT answer: Salesmate and NetHunt',
      'competitor: No longer in the ChatGPT answer: Close, Attio and Copper',
    ]);
    assert.equal(changes[0].own, true);
    assert.deepEqual([changes[0].fromRank, changes[0].toRank, changes[0].toRankTotal], [2, 3, 6]);
    // Sent as the existing "competitor" type with a kind, so an older frontend
    // renders it instead of crashing (gate B H1).
    assert.deepEqual(changes.slice(1).map((c) => c.kind), ['entered', 'left']);
    assert.ok(changes.every((c) => c.prompt === 'best CRM software for sales teams'));
  });

  it('an improvement names the brands it overtook (still in the answer)', () => {
    const before = scan('2026-12-05T14:00:00Z', [plat({ brandRanking: brands('A', 'B', 'C', 'Me*') })]);
    const after = scan('2026-12-05T15:00:00Z', [plat({ brandRanking: brands('A', 'Me*', 'B', 'C') })]);
    const [rank] = computeChanges(after, null, [after, before]);
    assert.equal(rank.type, 'improved');
    assert.equal(rank.detail, 'Rank improved on ChatGPT: 4th → 2nd of 4, now ahead of B and C');
  });

  it('an unranked answer (regex fallback) on either side produces no rank or competitor items', () => {
    const ranked = plat({ position: 2, brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce') });
    const degraded = plat({ analysisDegraded: true, brandRanking: [], position: null });
    const a = scan('2026-12-05T14:00:00Z', [ranked]);
    const b = scan('2026-12-05T15:00:00Z', [degraded]);
    assert.deepEqual(computeChanges(b, null, [b, a]), []);
    assert.deepEqual(computeChanges(
      scan('2026-12-05T16:00:00Z', [ranked]), null, [scan('2026-12-05T16:00:00Z', [ranked]), b],
    ), []);
  });

  it('hidden competitors are left out of entered / left lists and of "now behind"', () => {
    const before = scan('2026-12-05T14:00:00Z', [plat({ brandRanking: brands('Me*', 'HubSpot') })]);
    const after = scan('2026-12-05T15:00:00Z', [plat({ brandRanking: brands('Google', 'Me*', 'HubSpot') })]);
    const changes = computeChanges(after, null, [after, before], { hiddenNames: ['Google'] });
    assert.deepEqual(changes.map((c) => c.detail), ['Rank dropped on ChatGPT: 1st → 2nd of 3']);
  });

  it('long lists are shortened to three names and a count', () => {
    const before = scan('2026-12-05T14:00:00Z', [plat({ brandRanking: brands('Me*') })]);
    const after = scan('2026-12-05T15:00:00Z', [plat({ brandRanking: brands('Me*', 'A', 'B', 'C', 'D', 'E') })]);
    const changes = computeChanges(after, null, [after, before]);
    assert.deepEqual(changes.map((c) => c.detail), ['New in the ChatGPT answer: A, B, C and 2 more']);
  });
});

describe('H1: analyzer output parsing', () => {
  const { parseAnalyzerOutput } = engine.__test;

  it('reads {name, mentions} entries: rank order, counts, position, sentiment', () => {
    const out = parseAnalyzerOutput(JSON.stringify({
      brands: [{ name: 'Salesforce', mentions: 3 }, { name: 'HubSpot', mentions: 2 }, { name: 'Pipedrive', mentions: 4 }],
      citationUrls: ['https://www.pipedrive.com/en/pricing', 'https://example.com/a'],
      sentiment: { label: 'positive', score: 80 },
    }), 'pipedrive', 'pipedrive.com');
    assert.deepEqual(out.brandRanking.map((b) => [b.brandName, b.isTargetBrand, b.mentionCount]), [
      ['Salesforce', false, 3], ['HubSpot', false, 2], ['Pipedrive', true, 4],
    ]);
    assert.equal(out.mentioned, true);
    assert.equal(out.position, 10); // rank 3 of 3 on the 1-10 scale
    assert.equal(out.cited, true);
    assert.equal(out.citationCount, 2);
    assert.equal(out.sentiment, 'positive');
  });

  it('still reads the older repeated-name list (repeats add to the count)', () => {
    const out = parseAnalyzerOutput('```json\n{"brands":["HubSpot","Pipedrive","HubSpot"],"citationUrls":[],"sentiment":null}\n```', 'pipedrive', 'pipedrive.com');
    assert.deepEqual(out.brandRanking.map((b) => [b.brandName, b.mentionCount]), [['HubSpot', 2], ['Pipedrive', 1]]);
    assert.equal(out.position, 10);
    assert.equal(out.sentiment, null);
  });

  it('cut-off JSON throws, so the next analyzer (or the regex fallback) takes over', () => {
    assert.throws(() => parseAnalyzerOutput('{"brands":[{"name":"Pipedrive","mentions":1},{"na', 'pipedrive', 'pipedrive.com'));
  });
});
