'use strict';
/**
 * QA Retest 4 (8 Dec 2026), T1 (Medium): "The change list hides losses."
 * After scan 1 the list showed Nutshell new and 8 "X gained N new mentions",
 * but not what fell: "Your pages cited" 5 → 4 (ChatGPT stopped citing
 * pipedrive.com/ for "what is Pipedrive" while still citing another
 * Pipedrive page), Pipedrive 32 → 30, Salesforce 12 → 10, Zoho 14 → 13,
 * Copper 3 → 2, Bitrix24 2 → 1. Scan 2 did not list Readyplanet R-CRM 4 → 3
 * or Wisible 4 → 3.
 *
 * Pure checks with lean scan objects shaped like the report's data, run
 * through the real functions (normalized like the dashboard reads them).
 * Fake ids only; the domain is the tester's monitored brand.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const { __test } = require('../../src/controllers/aiTrackerController');
const { normalizeScansInPlace } = require('../../src/services/aiTrackerView');

const {
  computeChanges, computeTrendData, pooledMetrics, topOwnChange, scanReadyBody, trendPointChanges, currentStateChanges,
} = __test;

const OWN = 'pipedrive';
const DOMAIN = 'pipedrive.com';
const P_WHAT = '100000000000000000000001';
const P_CRM = '100000000000000000000002';

const brands = (...names) => names.map((n) => ({ brandName: n.replace('*', ''), isTargetBrand: n.endsWith('*'), mentionCount: 1 }));
const plat = (platformId, over) => ({
  platformId, mentioned: false, cited: false, error: false, position: null, citedUrls: [], brandRanking: [], rankMethod: 'text-order', ...over,
});
const prose = (list) => list.map((n) => `**${n.replace('*', '')}** is a CRM.`).join(' ');
const answer = (platformId, list, over = {}) => {
  const target = list.findIndex((n) => n.endsWith('*'));
  return plat(platformId, {
    mentioned: target >= 0, rank: target >= 0 ? target + 1 : null, rankTotal: target >= 0 ? list.length : null,
    aiResponse: prose(list), brandRanking: brands(...list), ...over,
  });
};
const lines = (changes) => changes.map((c) => `${c.own ? 'own' : '---'} ${c.type}${c.kind ? `/${c.kind}` : ''}: ${c.detail}`);
const ownCitedTotal = (scan) => pooledMetrics(scan.results, scan.competitorResults, DOMAIN).totalCitationCount;

const CRM_LIST = ['HubSpot', 'Pipedrive*', 'Salesforce', 'Zoho', 'Copper', 'Bitrix24', 'Close'];

// ── Scan 1 of the report, against the scan before it ──────────────────────
function scanOne() {
  const before = {
    _id: '200000000000000000000001', trigger: 'refresh_all', completedAt: new Date('2026-12-08T02:00:00Z'),
    results: [
      { promptId: P_WHAT, prompt: 'what is Pipedrive', platforms: [
        answer('chatgpt', ['Pipedrive*', 'HubSpot', 'Salesforce'], {
          cited: true, citedUrls: ['https://www.pipedrive.com/', 'https://www.pipedrive.com/en/crm', 'https://www.g2.com/products/pipedrive'],
        }),
      ] },
      { promptId: P_CRM, prompt: 'best CRM software for sales teams', platforms: [
        answer('chatgpt', CRM_LIST, { cited: true, citedUrls: ['https://www.pipedrive.com/en/pricing'] }),
        answer('perplexity', CRM_LIST, { cited: true, citedUrls: ['https://www.pipedrive.com/en/crm', 'https://www.pipedrive.com/en/features'] }),
      ] },
    ],
    competitorResults: [
      { name: 'pipedrive', isOwn: true, mentions: 32, citations: 3 },
      { name: 'HubSpot', isOwn: false, mentions: 20, citations: 1 },
      { name: 'Zoho', isOwn: false, mentions: 14, citations: 0 },
      { name: 'Salesforce', isOwn: false, mentions: 12, citations: 2 },
      { name: 'Close', isOwn: false, mentions: 5, citations: 0 },
      { name: 'Copper', isOwn: false, mentions: 3, citations: 0 },
      { name: 'Bitrix24', isOwn: false, mentions: 2, citations: 0 },
    ],
  };
  const after = {
    _id: '200000000000000000000002', trigger: 'refresh_all', completedAt: new Date('2026-12-08T03:00:00Z'),
    results: [
      { promptId: P_WHAT, prompt: 'what is Pipedrive', platforms: [
        // pipedrive.com/ is no longer cited; /en/crm still is (2 → 1 pages).
        answer('chatgpt', ['Pipedrive*', 'HubSpot', 'Salesforce'], {
          cited: true, citedUrls: ['https://www.pipedrive.com/en/crm', 'https://www.g2.com/products/pipedrive'],
        }),
      ] },
      { promptId: P_CRM, prompt: 'best CRM software for sales teams', platforms: [
        answer('chatgpt', CRM_LIST, { cited: true, citedUrls: ['https://www.pipedrive.com/en/pricing'] }),
        answer('perplexity', [...CRM_LIST, 'Nutshell'], { cited: true, citedUrls: ['https://www.pipedrive.com/en/crm', 'https://www.pipedrive.com/en/features'] }),
      ] },
    ],
    competitorResults: [
      { name: 'pipedrive', isOwn: true, mentions: 30, citations: 3 },
      { name: 'HubSpot', isOwn: false, mentions: 25, citations: 1 },
      { name: 'Zoho', isOwn: false, mentions: 13, citations: 0 },
      { name: 'Salesforce', isOwn: false, mentions: 10, citations: 1 },
      { name: 'Close', isOwn: false, mentions: 3, citations: 0 },
      { name: 'Copper', isOwn: false, mentions: 2, citations: 0 },
      { name: 'Nutshell', isOwn: false, mentions: 2, citations: 0 },
      { name: 'Bitrix24', isOwn: false, mentions: 1, citations: 0 },
    ],
  };
  normalizeScansInPlace([after, before], OWN);
  return { before, after };
}

const OPTS = { ownBrand: OWN, brandName: 'Pipedrive', domain: DOMAIN, hiddenNames: ['Close'] };

describe('Retest 4 T1: scan 1, losses are listed alongside gains', () => {
  it('lists the lost own page, the own total and every competitor fall (hidden brands left out)', () => {
    const { before, after } = scanOne();
    const changes = computeChanges(after, before, [after, before], OPTS);
    assert.deepEqual(lines(changes), [
      'own declined/citation_lost: Your page pipedrive.com/ is no longer cited on ChatGPT',
      'own lost/mentions_down: Pipedrive mentions: 32 → 30 (2 fewer)',
      '--- competitor/entered: New in the Perplexity answer: Nutshell',
      '--- competitor/mentions: HubSpot mentions: 20 → 25 (5 more)',
      '--- competitor/mentions_down: Zoho mentions: 14 → 13 (1 fewer)',
      '--- competitor/mentions_down: Salesforce mentions: 12 → 10 (2 fewer)',
      '--- competitor/citations_down: Salesforce, answers citing its site: 2 → 1 (1 fewer)',
      '--- competitor/mentions_down: Copper mentions: 3 → 2 (1 fewer)',
      '--- competitor/mentions_down: Bitrix24 mentions: 2 → 1 (1 fewer)',
    ]);
    // Close is hidden: neither its fall nor its name is listed.
    assert.ok(!changes.some((c) => /Close/.test(c.detail)));
    // The lost page belongs to its prompt and engine (Open prompt works).
    const lost = changes[0];
    assert.deepEqual([lost.promptId, lost.prompt, lost.platform], [P_WHAT, 'what is Pipedrive', 'ChatGPT']);
    // Totals carry the numbers; the own total names no prompt.
    const own = changes[1];
    assert.deepEqual([own.fromCount, own.toCount, own.promptId, own.platform], [32, 30, undefined, undefined]);
    assert.deepEqual([changes[4].fromCount, changes[4].toCount], [14, 13]);
    assert.deepEqual(changes.map((c) => c.id), changes.map((_, i) => `ch_${i}`));
  });

  it('the citation items explain the "Your pages cited" card (5 → 4)', () => {
    const { before, after } = scanOne();
    const changes = computeChanges(after, before, [after, before], OPTS);
    const delta = ownCitedTotal(after) - ownCitedTotal(before);
    assert.deepEqual([ownCitedTotal(before), ownCitedTotal(after)], [5, 4]);
    const gained = changes.filter((c) => c.type === 'new_citation').length;
    const lostPages = changes.filter((c) => c.kind === 'citation_lost').length;
    assert.equal(gained - lostPages, delta);
  });

  it('Scan History keeps one count: the trend point counts exactly the list', () => {
    const { before, after } = scanOne();
    const list = computeChanges(after, before, [after, before], { ownBrand: OWN, domain: DOMAIN, hiddenNames: ['Close'] });
    const points = computeTrendData([after, before], [after, before], null, ['Close'], DOMAIN);
    assert.equal(points[points.length - 1].changeCount, list.length);
    assert.equal(list.length, 9);
    // The scan-details call for an older point gives the same list.
    assert.equal(trendPointChanges([after, before], 0, [after, before], { ownBrand: OWN, hiddenNames: ['Close'], domain: DOMAIN }).length, list.length);
    // And the dashboard's current-state list.
    const effective = { results: after.results, competitorResults: after.competitorResults };
    assert.equal(currentStateChanges(after, before, [after, before], effective, { ownBrand: OWN, hiddenNames: ['Close'], domain: DOMAIN }).length, list.length);
  });

  it('the notification leads with the lost page; the own total alone reads as a count', () => {
    const { before, after } = scanOne();
    const changes = computeChanges(after, before, [after, before], OPTS);
    assert.equal(topOwnChange(changes).kind, 'citation_lost');
    const totalOnly = changes.filter((c) => c.kind !== 'citation_lost');
    const top = topOwnChange(totalOnly);
    assert.equal(top.kind, 'mentions_down');
    const body = scanReadyBody('Pipedrive AI Visibility', 2, 2, { recorded: { visibility: 61 }, previousVisibility: 63, topChange: top });
    assert.equal(body, '“Pipedrive AI Visibility”: 2 of 2 prompts answered. Visibility 61/100, down 2 pts. Top change: 2 fewer mentions (32 → 30).');
    assert.ok(!/—/.test(body));
  });
});

// ── Scan 2 of the report ──────────────────────────────────────────────────
describe('Retest 4 T1: scan 2, a new own page and small competitor falls', () => {
  it('a newly cited page in an answer that was already cited is listed once; R-CRM and Wisible falls are listed', () => {
    const before = {
      _id: '200000000000000000000003', trigger: 'refresh_all', completedAt: new Date('2026-12-08T04:00:00Z'),
      results: [{ promptId: P_WHAT, prompt: 'what is Pipedrive', platforms: [
        answer('chatgpt', ['Pipedrive*', 'Readyplanet R-CRM', 'Wisible'], { cited: true, citedUrls: ['https://www.pipedrive.com/en/crm'] }),
      ] }],
      competitorResults: [
        { name: 'pipedrive', isOwn: true, mentions: 30, citations: 1 },
        { name: 'Readyplanet R-CRM', isOwn: false, mentions: 4, citations: 0 },
        { name: 'Wisible', isOwn: false, mentions: 4, citations: 0 },
      ],
    };
    const after = {
      _id: '200000000000000000000004', trigger: 'refresh_all', completedAt: new Date('2026-12-08T05:00:00Z'),
      results: [{ promptId: P_WHAT, prompt: 'what is Pipedrive', platforms: [
        answer('chatgpt', ['Pipedrive*', 'Readyplanet R-CRM', 'Wisible'], {
          cited: true,
          citedUrls: ['https://www.pipedrive.com/en/crm', 'https://www.pipedrive.com/en/crm/solutions/crm-tool?utm_source=openai'],
        }),
      ] }],
      competitorResults: [
        { name: 'pipedrive', isOwn: true, mentions: 30, citations: 1 },
        { name: 'Readyplanet R-CRM', isOwn: false, mentions: 3, citations: 0 },
        { name: 'Wisible', isOwn: false, mentions: 3, citations: 0 },
      ],
    };
    normalizeScansInPlace([after, before], OWN);
    const changes = computeChanges(after, before, [after, before], OPTS);
    assert.deepEqual(lines(changes), [
      'own new_citation: New citation from https://www.pipedrive.com/en/crm/solutions/crm-tool',
      '--- competitor/mentions_down: Readyplanet R-CRM mentions: 4 → 3 (1 fewer)',
      '--- competitor/mentions_down: Wisible mentions: 4 → 3 (1 fewer)',
    ]);
    // An unchanged own total is no item.
    assert.ok(!changes.some((c) => c.kind === 'mentions_up' || c.kind === 'mentions_down' && c.own));
  });
});

// ── Edge cases ────────────────────────────────────────────────────────────
function pair(prevPlat, currPlat, { prevTotals = [], currTotals = [] } = {}) {
  const before = {
    _id: '200000000000000000000005', trigger: 'refresh_all', completedAt: new Date('2026-12-08T06:00:00Z'),
    results: [{ promptId: P_WHAT, prompt: 'what is Pipedrive', platforms: [prevPlat] }], competitorResults: prevTotals,
  };
  const after = {
    _id: '200000000000000000000006', trigger: 'refresh_all', completedAt: new Date('2026-12-08T07:00:00Z'),
    results: [{ promptId: P_WHAT, prompt: 'what is Pipedrive', platforms: [currPlat] }], competitorResults: currTotals,
  };
  return { before, after };
}

describe('Retest 4 T1: edge cases', () => {
  it('the same page spelled another way (scheme, www, trailing slash, fragment, tracking) is no change', () => {
    const { before, after } = pair(
      answer('chatgpt', ['Pipedrive*'], { cited: true, citedUrls: ['http://pipedrive.com/en/crm/#pricing'] }),
      answer('chatgpt', ['Pipedrive*'], { cited: true, citedUrls: ['https://www.pipedrive.com/en/crm?utm_source=chatgpt.com'] }),
    );
    assert.deepEqual(computeChanges(after, before, [after, before], OPTS), []);
  });

  it('an answer that stops citing you entirely gives one item that names the page (no duplicate)', () => {
    const { before, after } = pair(
      answer('chatgpt', ['Pipedrive*'], { cited: true, citedUrls: ['https://pipedrive.com/pricing', 'https://www.g2.com/x'] }),
      answer('chatgpt', ['Pipedrive*'], { cited: false, citedUrls: ['https://www.g2.com/x', 'https://pipedrive.com.example.net/pricing'] }),
    );
    assert.deepEqual(lines(computeChanges(after, before, [after, before], OPTS)), [
      'own declined/citation_lost: Your page pipedrive.com/pricing is no longer cited on ChatGPT',
    ]);
  });

  it('a first citation names your page, not the first source the answer cites', () => {
    const { before, after } = pair(
      answer('chatgpt', ['Pipedrive*'], { cited: false, citedUrls: ['https://www.g2.com/x'] }),
      answer('chatgpt', ['Pipedrive*'], { cited: true, citedUrls: ['https://www.g2.com/x', 'https://www.pipedrive.com/en', 'https://www.pipedrive.com/en/crm'] }),
    );
    assert.deepEqual(lines(computeChanges(after, before, [after, before], OPTS)), [
      'own new_citation: New citations from https://www.pipedrive.com/en and 1 more page',
    ]);
  });

  it('without the domain only the cited flag flips compare (older callers)', () => {
    const { before, after } = scanOne();
    const changes = computeChanges(after, before, [after, before], { ownBrand: OWN, hiddenNames: ['Close'] });
    assert.ok(!changes.some((c) => c.kind === 'citation_lost'));
  });

  it('totals are compared like for like only: another prompt set gives no total item, gains or falls', () => {
    const { before, after } = scanOne();
    const partial = { ...after, results: after.results.slice(0, 1) };
    const changes = computeChanges(partial, before, [partial, before], OPTS);
    assert.ok(!changes.some((c) => ['mentions', 'citations', 'mentions_down', 'citations_down', 'mentions_up'].includes(c.kind)));
  });

  it('across the counting-rule change the own total is not compared (no false loss); competitor totals still are', () => {
    const { before, after } = scanOne();
    for (const r of before.results) for (const p of r.platforms) p.rankMethod = undefined;
    const changes = computeChanges(after, before, [after, before], OPTS);
    assert.ok(!changes.some((c) => c.kind === 'mentions_down' && c.own));
    assert.ok(changes.some((c) => c.detail === 'Salesforce mentions: 12 → 10 (2 fewer)'));
  });

  it('an own total that rose is an own "more mentions" item', () => {
    const { before, after } = pair(
      answer('chatgpt', ['Pipedrive*', 'HubSpot']),
      answer('chatgpt', ['Pipedrive*', 'HubSpot']),
      {
        prevTotals: [{ name: 'pipedrive', isOwn: true, mentions: 3, citations: 0 }, { name: 'HubSpot', isOwn: false, mentions: 2, citations: 0 }],
        currTotals: [{ name: 'pipedrive', isOwn: true, mentions: 4, citations: 0 }, { name: 'HubSpot', isOwn: false, mentions: 2, citations: 0 }],
      },
    );
    assert.deepEqual(lines(computeChanges(after, before, [after, before], OPTS)), ['own gained/mentions_up: Pipedrive mentions: 3 → 4 (1 more)']);
  });
});
