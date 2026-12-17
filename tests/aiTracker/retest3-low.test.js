'use strict';
/**
 * QA Retest 3, LOW items (backend), pure checks through the real functions:
 *  - T7: per-prompt history has no copied point for another prompt's
 *    single refresh.
 *  - T10/N16: trend points carry an ISO `date`; the server label `week` has a
 *    time when two points share a day; an older point's changeCount is
 *    trendPointChanges (the call scan-details makes).
 *  - L13: action items name the prompt and engine; prompts that name the
 *    brand ("best Pipedrive alternatives") and subject-only answers get no
 *    "get mentioned" advice; impact is a concrete rate move.
 *  - realRankOf: a stored rank without a stored total takes the list length.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const { __test } = require('../../src/controllers/aiTrackerController');

const { formatTrackedPrompts, computeTrendData, trendPointChanges, generateActionItems, realRankOf, computeChanges, comparedAnswerScanIds } = __test;

const brands = (...names) => names.map((n) => ({ brandName: n.replace('*', ''), isTargetBrand: n.endsWith('*'), mentionCount: 1 }));
const plat = (platformId, over) => ({ platformId, mentioned: false, cited: false, error: false, position: null, citedUrls: [], brandRanking: [], ...over });

const P_CRM = 'aaaaaaaaaaaaaaaaaaaaaaa1';
const P_ALT = 'aaaaaaaaaaaaaaaaaaaaaaa2';
const P_STARTUP = 'aaaaaaaaaaaaaaaaaaaaaaa3';

function scans() {
  const full1 = {
    _id: 'bbbbbbbbbbbbbbbbbbbbbbb1', trigger: 'refresh_all', completedAt: new Date('2026-12-06T15:19:00Z'),
    results: [
      { promptId: P_CRM, prompt: 'best CRM software for sales teams', platforms: [plat('chatgpt', { mentioned: true, brandRanking: brands('HubSpot', 'Pipedrive*') })] },
      { promptId: P_ALT, prompt: 'best Pipedrive alternatives', platforms: [plat('chatgpt', { mentioned: true, brandRanking: brands('Pipedrive*', 'HubSpot') })] },
    ],
    competitorResults: [],
  };
  const r1 = {
    _id: 'bbbbbbbbbbbbbbbbbbbbbbb2', trigger: 'single', completedAt: new Date('2026-12-06T15:24:00Z'),
    results: [{ promptId: P_CRM, prompt: 'best CRM software for sales teams', platforms: [plat('chatgpt', { mentioned: true, brandRanking: brands('Pipedrive*', 'HubSpot') })] }],
    competitorResults: [],
  };
  const r2 = {
    _id: 'bbbbbbbbbbbbbbbbbbbbbbb3', trigger: 'single', completedAt: new Date('2026-12-06T15:31:00Z'),
    results: [{ promptId: P_CRM, prompt: 'best CRM software for sales teams', platforms: [plat('chatgpt', { mentioned: true, brandRanking: brands('Pipedrive*', 'HubSpot') })] }],
    competitorResults: [],
  };
  const full2 = {
    _id: 'bbbbbbbbbbbbbbbbbbbbbbb4', trigger: 'refresh_all', completedAt: new Date('2026-12-07T14:51:30Z'),
    results: [
      { promptId: P_CRM, prompt: 'best CRM software for sales teams', platforms: [plat('chatgpt', { mentioned: true, brandRanking: brands('HubSpot', 'Pipedrive*') })] },
      { promptId: P_ALT, prompt: 'best Pipedrive alternatives', platforms: [plat('chatgpt', { ownSubjectOnly: true, brandRanking: brands('HubSpot', 'Zoho') })] },
    ],
    competitorResults: [],
  };
  const r3 = {
    _id: 'bbbbbbbbbbbbbbbbbbbbbbb5', trigger: 'single', completedAt: new Date('2026-12-07T14:57:45Z'),
    results: [{ promptId: P_ALT, prompt: 'best Pipedrive alternatives', platforms: [plat('chatgpt', { ownSubjectOnly: true, brandRanking: brands('HubSpot', 'Salesmate') })] }],
    competitorResults: [],
  };
  return { full1, r1, r2, full2, r3, carry: [r3, full2, r2, r1, full1] };
}

describe('T7: no copied history points for another prompt\'s refresh', () => {
  it('each prompt gets the full scans plus only its own refreshes', () => {
    const { carry, full2 } = scans();
    const prompts = [
      { _id: P_CRM, prompt: 'best CRM software for sales teams', active: true },
      { _id: P_ALT, prompt: 'best Pipedrive alternatives', active: true },
    ];
    const effective = { results: [carry[1].results[0], carry[0].results[0]], competitorResults: [] };
    const out = formatTrackedPrompts(prompts, effective, full2, carry, 'pipedrive.com');
    const crm = out.find((p) => p.id === P_CRM);
    const alt = out.find((p) => p.id === P_ALT);
    // "best CRM…": 22:19, its refreshes 22:24 and 22:31, 21:51. Not 21:57.
    assert.deepEqual(crm.trendDates, ['2026-12-06T15:19:00.000Z', '2026-12-06T15:24:00.000Z', '2026-12-06T15:31:00.000Z', '2026-12-07T14:51:30.000Z']);
    // "best Pipedrive alternatives": 22:19, 21:51 and its own 21:57 refresh.
    assert.deepEqual(alt.trendDates, ['2026-12-06T15:19:00.000Z', '2026-12-07T14:51:30.000Z', '2026-12-07T14:57:45.000Z']);
    for (const p of [crm, alt]) {
      for (const k of ['trendHistory', 'citationHistory', 'mentionRateHistory', 'positionHistory', 'sentimentHistory']) {
        assert.equal(p[k].length, p.trendDates.length, k);
      }
    }
    assert.deepEqual(alt.mentionRateHistory, [100, 0, 0]);
  });
});

describe('T10 / N16: trend points', () => {
  it('every point has an ISO date; points sharing a day get a time in `week`', () => {
    const { carry, full1, full2 } = scans();
    const sameDay = { ...full2, _id: 'bbbbbbbbbbbbbbbbbbbbbbb9', completedAt: new Date('2026-12-07T16:06:00Z') };
    const points = computeTrendData([sameDay, full2, full1], [sameDay, ...carry], null, [], 'pipedrive.com');
    for (const p of points) assert.match(p.date, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const dec7 = points.filter((p) => p.date.startsWith('2026-12-07'));
    assert.equal(dec7.length, 2);
    for (const p of dec7) assert.match(p.week, /^Dec 7 \d{1,2}:\d{2} (AM|PM)$/);
  });

  it('an older point counts exactly trendPointChanges on the same scans', () => {
    const { carry, full1, full2 } = scans();
    const recent = [full2, full1];
    const points = computeTrendData(recent, carry, null, [], 'pipedrive.com');
    assert.equal(points[0].changeCount, trendPointChanges(recent, 1, carry, { ownBrand: 'pipedrive' }).length);
    assert.equal(points[1].changeCount, trendPointChanges(recent, 0, carry, { ownBrand: 'pipedrive' }).length);
  });
});

describe('L13: specific, prompt-linked action items', () => {
  const effective = {
    results: [
      { promptId: P_CRM, prompt: 'best CRM software for sales teams', platforms: [
        plat('chatgpt', { mentioned: true, cited: true, citedUrls: ['https://www.pipedrive.com/en/crm'] }),
        plat('perplexity', { mentioned: true, citedUrls: ['https://www.g2.com/categories/crm', 'https://www.capterra.com/crm-software/'] }),
      ] },
      // Only the subject: never "get mentioned" advice.
      { promptId: P_ALT, prompt: 'best Pipedrive alternatives', platforms: [
        plat('chatgpt', { ownSubjectOnly: true, brandRanking: brands('HubSpot', 'Zoho', 'Freshsales') }),
        plat('perplexity', { ownSubjectOnly: true, brandRanking: brands('Salesforce', 'HubSpot', 'Close') }),
      ] },
      { promptId: P_STARTUP, prompt: 'best CRM for startups', platforms: [
        plat('chatgpt', { mentioned: true, cited: true, citedUrls: ['https://pipedrive.com/'] }),
        plat('perplexity', { brandRanking: brands('HubSpot', 'Attio', 'Folk', 'Close') }),
      ] },
    ],
  };
  const items = generateActionItems(effective, { domain: 'pipedrive.com', brandName: 'Pipedrive' });

  it('names the prompt and the engine, and skips the prompt where Pipedrive is the subject', () => {
    const content = items.filter((i) => i.type === 'content');
    assert.equal(content.length, 1);
    assert.equal(content[0].priority, 'high');
    assert.equal(content[0].title, 'Get Pipedrive into the Perplexity answer for "best CRM for startups"');
    assert.equal(content[0].description, 'Perplexity named HubSpot, Attio and Folk for this prompt, but not Pipedrive. Publish a page that answers this question and compares Pipedrive with them.');
    // UX audit H7 (D28): the impact is the outcome plus the item's own
    // score estimate (it used to be the pooled "Mention rate 50% → 67%").
    // The estimate is the move of the headline, rounded as the headline is
    // (the mean of the rounded prompt scores, then rounded). The headline is
    // the average of the 2 scored prompts (the subject-only one is left
    // out): (79 + 71) / 2 = 75. Named last and unlinked this prompt drops to
    // 64.7 → 65, the headline to 72 (-3); named first and linked it reaches
    // 100, the headline (79 + 100) / 2 = 89.5 → 90 (+15). (The old unrounded
    // estimate said +14: 89.3 - 75. The dashboard would show 90.)
    assert.equal(content[0].impact, '+1 answer names you. Score: up to +15 pts');
    assert.equal(content[0].key, `mention:${P_STARTUP}`);
    assert.equal(content[0].id, content[0].key);
    assert.deepEqual(content[0].engines, ['perplexity']);
    assert.equal(content[0].outcome, '+1 answer names you');
    assert.deepEqual(content[0].scoreUplift, { low: -3, high: 15 });
    assert.ok(content[0].scoreUplift.low <= content[0].scoreUplift.high);
    assert.equal(content[0].promptId, P_STARTUP);
    assert.equal(content[0].promptText, 'best CRM for startups');
    assert.equal(content[0].titleLead, 'Get Pipedrive into the Perplexity answer for');
    assert.deepEqual(content[0].competitors, ['HubSpot', 'Attio', 'Folk']);
    assert.deepEqual(content[0].linkedPrompts, [P_STARTUP]);
    assert.deepEqual(content[0].platformGap, ['perplexity']);
    assert.ok(!items.some((i) => i.linkedPrompts?.includes(P_ALT)));
  });

  it('the citation item names the prompt, the engine and the sources it cites instead', () => {
    const cite = items.find((i) => i.type === 'technical');
    assert.equal(cite.title, 'Get pipedrive.com cited on Perplexity for "best CRM software for sales teams"');
    assert.equal(cite.description, 'Perplexity mentions Pipedrive for this prompt but does not link to pipedrive.com. It cites g2.com and capterra.com instead. Give your page on this topic a direct answer near the top and FAQ schema.');
    // Exact: linking this answer takes the prompt from 78.6 → 79 to 100, the
    // headline from 75 to (100 + 71) / 2 = 85.5 → 86 (+11).
    assert.equal(cite.impact, '+1 answer cites your pages. Score: +11 pts');
    assert.equal(cite.key, `citation:${P_CRM}`);
    assert.deepEqual(cite.engines, ['perplexity']);
    assert.deepEqual(cite.scoreUplift, { low: 11, high: 11 });
    assert.equal(cite.priority, 'high');
    assert.deepEqual(cite.sources, ['g2.com', 'capterra.com']);
    assert.match(cite.brief, /^Goal: get pipedrive\.com cited by Perplexity for "best CRM software for sales teams"\./);
  });

  it('keeps the ActionItem shape, no generic "+N%" and no em dash', () => {
    for (const i of items) {
      for (const k of ['id', 'priority', 'title', 'description', 'impact', 'type']) assert.equal(typeof i[k], 'string', k);
      assert.ok(!/^\+\d+%/.test(i.impact));
      assert.ok(!/—/.test(`${i.title}${i.description}${i.impact}`));
    }
  });

  it('a branded comparison gets no "get mentioned" advice either', () => {
    const out = generateActionItems({ results: [
      { promptId: P_ALT, prompt: 'Pipedrive vs HubSpot', platforms: [plat('chatgpt', { brandRanking: brands('HubSpot') })] },
    ] }, { domain: 'pipedrive.com' });
    assert.deepEqual(out, []);
  });
});

describe('realRankOf: the total of a stored rank', () => {
  it('falls back to the brand list length ("3rd of 5"), never below the rank', () => {
    assert.deepEqual(realRankOf({ mentioned: true, rank: 3, rankTotal: null, brandRanking: brands('A', 'B', 'Pipedrive*', 'C', 'D') }), { rank: 3, rankTotal: 5 });
    assert.deepEqual(realRankOf({ mentioned: true, rank: 3, rankTotal: null, brandRanking: brands('A') }), { rank: 3, rankTotal: null });
    assert.deepEqual(realRankOf({ mentioned: true, rank: 2, rankTotal: 7, brandRanking: [] }), { rank: 2, rankTotal: 7 });
  });
});

describe('Review round #4: a degraded answer on one side is not compared', () => {
  const prev = {
    _id: 'ccccccccccccccccccccccc1', trigger: 'refresh_all', completedAt: new Date('2026-12-07T14:51:30Z'),
    results: [{ promptId: P_CRM, prompt: 'best CRM software for sales teams', platforms: [
      plat('chatgpt', { mentioned: true, rank: 2, rankTotal: 3, rankMethod: 'text-order', ownSubjectOnly: false, aiResponse: '**HubSpot** first. **Pipedrive** second. **Salesforce** third.', brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce') }),
    ] }],
    competitorResults: [],
  };
  const curr = {
    _id: 'ccccccccccccccccccccccc2', trigger: 'refresh_all', completedAt: new Date('2026-12-07T16:06:00Z'),
    results: [{ promptId: P_CRM, prompt: 'best CRM software for sales teams', platforms: [
      // The analyzer failed: the regex fallback read it (no rankMethod, no list).
      plat('chatgpt', { mentioned: false, cited: true, citedUrls: ['https://www.pipedrive.com/en'], analysisDegraded: true, aiResponse: 'HubSpot and Salesforce lead.' }),
    ] }],
    competitorResults: [],
  };

  it('gives no "Lost mention", rank or competitor item; a new citation still shows', () => {
    const changes = computeChanges(curr, prev, [curr, prev], { ownBrand: 'pipedrive', brandName: 'Pipedrive' });
    const lines = changes.map((c) => `${c.type}${c.kind ? `/${c.kind}` : ''}: ${c.detail}`);
    assert.deepEqual(lines, ['new_citation: New citation from https://www.pipedrive.com/en']);
  });

  it('the reverse (degraded before, normal now) gives no "Now mentioned" either', () => {
    const a = { ...prev, completedAt: new Date('2026-12-07T16:06:00Z') };
    const b = { ...curr, completedAt: new Date('2026-12-07T14:51:30Z'), results: [{ ...curr.results[0], platforms: [{ ...curr.results[0].platforms[0], cited: false }] }] };
    assert.deepEqual(computeChanges(a, b, [a, b], { ownBrand: 'pipedrive' }).map((c) => c.type), []);
  });

  it('is no rule-change pair, so neither answer is loaded for a re-measure', () => {
    // Newest N (text order), M (degraded, no rankMethod), oldest O (text order).
    const at = (iso) => new Date(iso);
    const N = { ...prev, _id: 'ccccccccccccccccccccccc5', completedAt: at('2026-12-07T18:00:00Z') };
    const M = { ...curr, _id: 'ccccccccccccccccccccccc4', completedAt: at('2026-12-07T16:06:00Z') };
    const O = { ...prev, _id: 'ccccccccccccccccccccccc3', completedAt: at('2026-12-07T14:51:30Z') };
    // M is the newest point's previous answer (always loaded); M against O is
    // no rule change, so O is not loaded.
    assert.deepEqual([...comparedAnswerScanIds([N, M, O], [N, M, O])], ['ccccccccccccccccccccccc4']);
  });
});
