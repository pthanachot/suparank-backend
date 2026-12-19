'use strict';
/**
 * QA Retest 3 (7 Dec 2026, "Pipedrive AI Visibility", pipedrive.com, ChatGPT +
 * Perplexity), lane B: the dashboard read side. Pure checks with lean scan
 * objects shaped like the report's data, run through the real functions (the
 * same read-time normalization the dashboard applies first).
 *  - T1: the change list after the 21:51 scan (the first full scan after the
 *    text-order counting rule) lists own-brand items first: the Perplexity
 *    rank drop on "best CRM software for sales teams" (1st → 2nd), one rule
 *    item per engine for "best Pipedrive alternatives", the competitors that
 *    entered the ChatGPT answer; never "HubSpot gained 8 new mentions" (T4).
 *  - T13: trend points carry the score as recorded; pausing a prompt no
 *    longer rewrites past points.
 *  - T15/T5: chips come from the prompt's own answers (every brand).
 *  - R1: average position and position history are real ranks.
 *  - R13, UX5: own-brand detection, progress and notification text.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const { __test } = require('../../src/controllers/aiTrackerController');
const { normalizeScansInPlace, brandNameResolver } = require('../../src/services/aiTrackerView');

const {
  computeChanges, computeTrendData, formatTrackedPrompts, pooledMetrics, realRankOf,
  isOwnBrandName, promptsDoneOf, scanReadyBody, topOwnChange, mergedCompetitorTotals, comparedAnswerScanIds,
} = __test;

const OWN = 'pipedrive';
const brands = (...names) => names.map((n) => ({ brandName: n.replace('*', ''), isTargetBrand: n.endsWith('*'), mentionCount: 1 }));
const plat = (platformId, over) => ({ platformId, mentioned: false, cited: false, error: false, position: null, citedUrls: [], brandRanking: [], ...over });

// ── The report's scans ─────────────────────────────────────────────────────
const P_CRM = 'aaaaaaaaaaaaaaaaaaaaaaa1';
const P_ALT = 'aaaaaaaaaaaaaaaaaaaaaaa2';
const P_WHAT = 'aaaaaaaaaaaaaaaaaaaaaaa3';

function reportScans() {
  // 6 Dec, 22:19: analyzer order (no rankMethod), split brand names.
  const before = {
    _id: 'bbbbbbbbbbbbbbbbbbbbbbb1',
    completedAt: new Date('2026-12-06T15:19:00Z'),
    trigger: 'manual',
    results: [
      { promptId: P_CRM, prompt: 'best CRM software for sales teams', platforms: [
        plat('chatgpt', {
          mentioned: true, position: 4,
          aiResponse: 'For most sales teams **HubSpot** is the easiest start. **Pipedrive** has the clearest pipeline. **Salesforce** fits large teams.',
          brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce'),
        }),
        plat('perplexity', {
          mentioned: true, position: 1,
          aiResponse: 'For sales teams, **Pipedrive** is the strongest pick. **HubSpot** offers a free CRM. **Salesforce** suits large enterprises. **Zoho CRM** is affordable. **Close** is built for calling. **Attio** is flexible. **Copper** works inside Google Workspace.',
          brandRanking: brands('Pipedrive*', 'HubSpot', 'Salesforce', 'Zoho CRM', 'Close', 'Attio', 'Copper'),
        }),
      ] },
      { promptId: P_ALT, prompt: 'best Pipedrive alternatives', platforms: [
        plat('chatgpt', {
          mentioned: true, position: 1,
          aiResponse: 'The best Pipedrive alternatives are **HubSpot**, **Zoho** and **Freshsales**.',
          brandRanking: brands('Pipedrive*', 'HubSpot', 'Zoho', 'Freshsales'),
        }),
        plat('perplexity', {
          mentioned: true, position: 1,
          aiResponse: 'Top alternatives to Pipedrive include **Salesforce**, **HubSpot** and **Close**.',
          brandRanking: brands('Pipedrive*', 'Salesforce', 'HubSpot', 'Close'),
        }),
      ] },
      { promptId: P_WHAT, prompt: 'what is Pipedrive', platforms: [
        plat('chatgpt', {
          mentioned: true, position: 1,
          aiResponse: 'Pipedrive is a sales CRM built around a visual pipeline.',
          brandRanking: brands('Pipedrive*'),
        }),
      ] },
    ],
    competitorResults: [
      { name: 'Pipedrive', isOwn: true, mentions: 10, citations: 2 },
      { name: 'HubSpot', isOwn: false, mentions: 19, citations: 1 },
      { name: 'HubSpot CRM', isOwn: false, mentions: 8, citations: 0 },
      { name: 'HubSpot Sales Hub', isOwn: false, mentions: 3, citations: 0 },
      { name: 'Zoho CRM', isOwn: false, mentions: 5, citations: 0 },
    ],
  };
  // 7 Dec, 21:51: text order, merged names.
  const after = {
    _id: 'bbbbbbbbbbbbbbbbbbbbbbb2',
    completedAt: new Date('2026-12-07T14:51:30Z'),
    trigger: 'manual',
    results: [
      { promptId: P_CRM, prompt: 'best CRM software for sales teams', platforms: [
        plat('chatgpt', {
          mentioned: true, position: 4, rank: 2, rankTotal: 3, rankMethod: 'text-order',
          aiResponse: 'For most sales teams **HubSpot** is the easiest start. **Pipedrive** has the clearest pipeline. **Salesforce** fits large teams.',
          brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce'),
        }),
        plat('perplexity', {
          mentioned: true, position: 3, rank: 2, rankTotal: 7, rankMethod: 'text-order',
          aiResponse: '**HubSpot** leads for sales teams. **Pipedrive** is the best pipeline tool. **Salesforce** suits large enterprises. **Zoho** is affordable. **Close** is built for calling. **Attio** is flexible. **Copper** works inside Google Workspace.',
          brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce', 'Zoho', 'Close', 'Attio', 'Copper'),
        }),
      ] },
      { promptId: P_ALT, prompt: 'best Pipedrive alternatives', platforms: [
        plat('chatgpt', {
          rankMethod: 'text-order',
          aiResponse: 'The best Pipedrive alternatives are **HubSpot**, **Zoho** and **Freshsales**.',
          brandRanking: brands('HubSpot', 'Zoho', 'Freshsales'),
        }),
        plat('perplexity', {
          rankMethod: 'text-order',
          aiResponse: 'Top alternatives to Pipedrive include **Salesforce**, **HubSpot** and **Close**.',
          brandRanking: brands('Salesforce', 'HubSpot', 'Close'),
        }),
      ] },
      { promptId: P_WHAT, prompt: 'what is Pipedrive', platforms: [
        plat('chatgpt', {
          mentioned: true, position: 1, rank: 1, rankTotal: 6, rankMethod: 'text-order',
          aiResponse: '**Pipedrive** is a sales CRM built around a visual pipeline. It competes with **HubSpot** and **Salesforce**. It offers integrations with applications like Gmail, Zoom, and Zapier.',
          // Stored before the T3 filter: the integration partners are in it.
          brandRanking: brands('Pipedrive*', 'HubSpot', 'Salesforce', 'Gmail', 'Zoom', 'Zapier'),
        }),
      ] },
    ],
    competitorResults: [
      { name: 'pipedrive', isOwn: true, mentions: 8, citations: 2 },
      { name: 'HubSpot', isOwn: false, mentions: 27, citations: 1 },
      { name: 'Zoho', isOwn: false, mentions: 7, citations: 0 },
      { name: 'Gmail', isOwn: false, mentions: 1, citations: 0 },
    ],
  };
  // The dashboard normalizes every scan it reads (loadDashboardScans).
  normalizeScansInPlace([after, before], OWN);
  return { before, after };
}

describe('T1: the change list after the first scan under the text-order rule', () => {
  it('lists the own-brand events first, re-measuring the previous answers like for like', () => {
    const { before, after } = reportScans();
    const activeIds = new Set([P_CRM, P_ALT, P_WHAT]);
    const changes = computeChanges(after, before, [after, before], { activeIds, ownBrand: OWN, brandName: 'Pipedrive' });
    const lines = changes.map((c) => `${c.own ? 'own' : '---'} ${c.type}${c.kind ? `/${c.kind}` : ''}: ${c.detail}`);
    // Test report v3 (H1): "best Pipedrive alternatives" names the brand only
    // as the subject on EVERY engine, in stored scans too, so the 6 Dec
    // answers no longer count it either: nothing is lost there (the two
    // "only the subject ... no longer counts" items encoded the old read).
    assert.deepEqual(lines, [
      'own declined: Rank dropped on Perplexity: 1st → 2nd of 7, now behind HubSpot',
      '--- competitor/entered: New in the ChatGPT answer: HubSpot and Salesforce',
      // Retest 4 (T1): a fall is listed like a gain. Across the rule change
      // the own total (10 → 8) is not: the rule items above say why.
      '--- competitor/mentions_down: HubSpot mentions: 30 → 27 (3 fewer)',
      '--- competitor/mentions: Zoho mentions: 5 → 7 (2 more)',
    ]);
    const rank = changes[0];
    assert.deepEqual([rank.fromRank, rank.toRank, rank.toRankTotal, rank.platform, rank.promptId], [1, 2, 7, 'Perplexity', P_CRM]);
    // T4: HubSpot went 30 → 27 once both scans' names are merged.
    assert.ok(!lines.some((l) => /HubSpot gained/.test(l)));
    // T3: integration partners never enter as competitors.
    assert.ok(!lines.some((l) => /Gmail|Zoom|Zapier/.test(l)));
    // No false "Lost mention" for the prompt that only names the brand as its subject.
    assert.ok(!lines.some((l) => /Lost mention/.test(l)));
    assert.deepEqual(changes.map((c) => c.id), changes.map((_, i) => `ch_${i}`));
  });

  it('the trend changeCount and the scan-details list come from the same function and agree', () => {
    const { before, after } = reportScans();
    const activeIds = new Set([P_CRM, P_ALT, P_WHAT]);
    const list = computeChanges(after, before, [after, before], { activeIds, ownBrand: OWN });
    const points = computeTrendData([after, before], [after, before], activeIds, [], 'pipedrive.com');
    assert.equal(points[points.length - 1].changeCount, list.length);
  });

  it('after the 21:57 single-prompt refresh, the refreshed prompt still compares with its 6 Dec answer', () => {
    const { before, after } = reportScans();
    const refreshAlt = {
      _id: 'bbbbbbbbbbbbbbbbbbbbbbb3', trigger: 'single', completedAt: new Date('2026-12-07T14:57:45Z'),
      results: [{ promptId: P_ALT, prompt: 'best Pipedrive alternatives', platforms: [
        plat('chatgpt', { rankMethod: 'text-order', aiResponse: 'Pipedrive alternatives worth a look: **HubSpot**, **Salesmate**, **Nutshell** and **Streak**.', brandRanking: brands('HubSpot', 'Salesmate', 'Nutshell', 'Streak') }),
      ] }],
      competitorResults: [],
    };
    normalizeScansInPlace([refreshAlt], OWN);
    const carry = [refreshAlt, after, before];
    // The dashboard's current view: each prompt's latest delivered answer.
    const currentView = { results: [after.results[0], refreshAlt.results[0], after.results[2]], completedAt: after.completedAt, competitorResults: after.competitorResults };
    const changes = computeChanges(currentView, before, carry, { refreshedIds: new Set([P_ALT]), ownBrand: OWN, brandName: 'Pipedrive' });
    const alt = changes.filter((c) => c.promptId === P_ALT);
    // Test report v3 (H1): no "lost/rule" item: the 6 Dec answer to this
    // alternatives prompt is read as "only the subject" too.
    assert.deepEqual(alt.map((c) => `${c.type}/${c.kind}/${!!c.fromRefresh}: ${c.detail}`), [
      'competitor/entered/true: New in the ChatGPT answer: Salesmate, Nutshell and Streak',
      'competitor/left/true: No longer in the ChatGPT answer: Zoho and Freshsales',
    ]);
    // Own items still lead the whole list.
    assert.equal(changes[0].detail, 'Rank dropped on Perplexity: 1st → 2nd of 7, now behind HubSpot');
    // And the dashboard loads the 6 Dec answers for it (both sides of the rule change).
    const ids = comparedAnswerScanIds([after, before], carry);
    assert.ok(ids.has(String(before._id)));
  });

  it('without the previous answer text, nothing is compared across the rule change (no false items)', () => {
    const { before, after } = reportScans();
    for (const r of before.results) for (const p of r.platforms) delete p.aiResponse;
    const changes = computeChanges(after, before, [after, before], { ownBrand: OWN });
    assert.ok(!changes.some((c) => c.type === 'lost' || c.type === 'declined' || c.kind === 'entered'));
  });

  it('same rule on both sides: the stored answers are compared as stored', () => {
    const a = { completedAt: new Date('2026-12-08T10:00:00Z'), results: [{ promptId: P_CRM, prompt: 'q', platforms: [plat('chatgpt', { mentioned: true, rankMethod: 'text-order', rank: 3, rankTotal: 5, brandRanking: brands('A', 'B', 'Pipedrive*', 'C', 'D') })] }], competitorResults: [] };
    const b = { completedAt: new Date('2026-12-07T10:00:00Z'), results: [{ promptId: P_CRM, prompt: 'q', platforms: [plat('chatgpt', { mentioned: false, rankMethod: 'text-order', brandRanking: brands('A', 'B') })] }], competitorResults: [] };
    const changes = computeChanges(a, null, [a, b], { ownBrand: OWN });
    assert.deepEqual(changes.map((c) => `${c.type}:${c.detail}`), [
      'gained:Now mentioned on ChatGPT',
      'competitor:New in the ChatGPT answer: C and D',
    ]);
    assert.equal(changes[0].own, true);
  });

  it('a lost own citation is its own kind, and comes before competitor moves', () => {
    const a = { completedAt: new Date('2026-12-08T10:00:00Z'), results: [{ promptId: P_CRM, prompt: 'q', platforms: [plat('chatgpt', { mentioned: true, cited: false, rankMethod: 'text-order', brandRanking: brands('Pipedrive*', 'X') })] }], competitorResults: [] };
    const b = { completedAt: new Date('2026-12-07T10:00:00Z'), results: [{ promptId: P_CRM, prompt: 'q', platforms: [plat('chatgpt', { mentioned: true, cited: true, rankMethod: 'text-order', brandRanking: brands('Pipedrive*') })] }], competitorResults: [] };
    const changes = computeChanges(a, null, [a, b], { ownBrand: OWN });
    assert.deepEqual(changes.map((c) => [c.type, c.kind || null, !!c.own]), [
      ['declined', 'citation_lost', true],
      ['competitor', 'entered', false],
    ]);
  });

  it('merges the stored competitor totals before comparing (T4)', () => {
    const { before } = reportScans();
    const merged = mergedCompetitorTotals(before);
    assert.equal(merged.find((c) => c.name === 'HubSpot').mentions, 30);
    assert.equal(merged.find((c) => c.name === 'Zoho').mentions, 5);
  });

  it('loads the answers each comparison needs: the newest point\'s previous answers and both sides of a rule change', () => {
    const older = { _id: 'old', completedAt: new Date('2026-12-05T10:00:00Z'), results: [{ promptId: P_CRM, platforms: [plat('chatgpt', { mentioned: true })] }] };
    const mid = { _id: 'mid', completedAt: new Date('2026-12-06T10:00:00Z'), results: [{ promptId: P_CRM, platforms: [plat('chatgpt', { mentioned: true })] }] };
    const latest = { _id: 'new', completedAt: new Date('2026-12-07T10:00:00Z'), results: [{ promptId: P_CRM, platforms: [plat('chatgpt', { mentioned: true, rankMethod: 'text-order' })] }] };
    const ids = comparedAnswerScanIds([latest, mid, older], [latest, mid, older]);
    // mid: the newest point's previous answer (and the old side of the rule
    // change); new: the new side. old ↔ mid are measured alike: not needed.
    assert.deepEqual([...ids].sort(), ['mid', 'new']);
  });
});

describe('T13: trend points keep the score as recorded', () => {
  const p1 = 'ccccccccccccccccccccccc1';
  const p2 = 'ccccccccccccccccccccccc2';
  const row = (mentioned) => plat('chatgpt', { mentioned, brandRanking: mentioned ? brands('Pipedrive*') : [] });
  const legacy = { _id: 's1', completedAt: new Date('2026-12-05T10:00:00Z'), results: [{ promptId: p1, platforms: [row(true)] }, { promptId: p2, platforms: [row(false)] }], competitorResults: [] };
  // UX audit (D1): a recorded score is trusted at the current score version
  // (test report v3: the version is read from the module; it was the literal
  // 2, which SCORE_VERSION 3 (H1) made an older method).
  const recorded = { _id: 's2', completedAt: new Date('2026-12-06T10:00:00Z'), recorded: { visibility: 61, scoreVersion: require('../../src/services/aiTrackerVisibility').SCORE_VERSION }, results: [{ promptId: p1, platforms: [row(true)] }, { promptId: p2, platforms: [row(false)] }], competitorResults: [] };

  it('pausing p2 changes the like-for-like value, never the recorded value', () => {
    const scans = [recorded, legacy];
    const activeOnly = new Set([p1]); // p2 paused
    const nonDeleted = new Set([p1, p2]);
    const points = computeTrendData(scans, scans, activeOnly, [], 'pipedrive.com', { recordedIds: nonDeleted });
    // value: only p1 (mentioned, 1st of 1) counts: 100 × 0.4 + 100 × 0.3 + 0 × 0.3.
    assert.deepEqual(points.map((p) => p.value), [70, 70]);
    // recorded: the stored score; the legacy scan over every non-deleted
    // prompt. UX audit (D1): the average of the prompt scores, p1 70 and
    // p2 0 = 35 (the pooled method gave 50).
    assert.deepEqual(points.map((p) => p.recordedValue), [35, 61]);
    const resumed = computeTrendData(scans, scans, nonDeleted, [], 'pipedrive.com', { recordedIds: nonDeleted });
    assert.deepEqual(resumed.map((p) => p.value), [35, 35]);
    assert.deepEqual(resumed.map((p) => p.recordedValue), [35, 61]);
  });
});

describe('T15/T5/R1: prompt rows', () => {
  const pid = 'ddddddddddddddddddddddd1';
  const pidNone = 'ddddddddddddddddddddddd2';
  const prompts = [
    { _id: pid, prompt: 'best CRM software for sales teams', active: true },
    { _id: pidNone, prompt: 'what is Pipedrive', active: true },
  ];
  const scan = {
    completedAt: new Date('2026-12-07T14:51:30Z'),
    results: [
      { promptId: pid, prompt: prompts[0].prompt, platforms: [
        plat('perplexity', {
          mentioned: true, position: 6, rankMethod: 'text-order',
          brandRanking: brands('HubSpot', 'Zoho CRM', 'Pipedrive*', 'Salesforce', 'Close', 'Attio', 'Copper', 'Microsoft Dynamics 365 Sales'),
        }),
        plat('chatgpt', { mentioned: false, cited: true, citedUrls: ['https://www.pipedrive.com/en'], brandRanking: brands('HubSpot', 'Noisebrand') }),
      ] },
      { promptId: pidNone, prompt: prompts[1].prompt, platforms: [plat('chatgpt', { mentioned: true, position: 1, brandRanking: brands('Pipedrive*') })] },
    ],
    // The monitor's table: Microsoft Dynamics fell under its cut.
    competitorResults: [
      { name: 'pipedrive', isOwn: true, mentions: 3 },
      { name: 'HubSpot', isOwn: false, mentions: 27 },
      { name: 'Zoho', isOwn: false, mentions: 7 },
      { name: 'Salesforce', isOwn: false, mentions: 6 },
    ],
  };
  const resolveName = brandNameResolver(['HubSpot', 'Zoho', 'Salesforce']);
  const [row, rowNone] = formatTrackedPrompts(prompts, scan, null, [scan], 'pipedrive.com', { resolveName, hiddenNames: ['Noisebrand'] });

  it('chips list every brand of the prompt\'s own answers, named like the table, hidden ones left out', () => {
    assert.deepEqual(row.competitors.map((c) => c.name), ['HubSpot', 'Zoho', 'Salesforce', 'Close', 'Attio', 'Copper', 'Microsoft Dynamics 365']);
    assert.equal(row.platforms[0].brandRanking[1].brandName, 'Zoho');
  });

  it('a prompt whose answers name no competitor has no chips (never the monitor list)', () => {
    assert.deepEqual(rowNone.competitors, []);
  });

  it('serves the real rank, never the scaled position', () => {
    assert.deepEqual([row.platforms[0].rank, row.platforms[0].rankTotal, row.platforms[0].position], [3, 8, 6]);
    assert.deepEqual(row.positionHistory, [3]);
    assert.equal(rowNone.positionHistory[0], 1);
  });

  it('citation history is null when no answer names the brand, and never counts a citation without a mention', () => {
    // Perplexity mentions without a citation; ChatGPT cites without a mention.
    assert.deepEqual(row.citationHistory, [0]);
    const onlyCited = { completedAt: scan.completedAt, results: [{ promptId: pid, platforms: [plat('chatgpt', { cited: true })] }], competitorResults: [] };
    const [r] = formatTrackedPrompts([prompts[0]], onlyCited, null, [onlyCited], 'pipedrive.com');
    assert.deepEqual(r.citationHistory, [null]);
  });

  it('average position is the average real rank', () => {
    const m = pooledMetrics(scan.results, scan.competitorResults, 'pipedrive.com');
    assert.equal(m.averagePosition, 2); // (3 + 1) / 2
    assert.deepEqual(realRankOf(plat('chatgpt', { mentioned: true, position: 6, rank: 3, rankTotal: 5 })), { rank: 3, rankTotal: 5 });
    assert.deepEqual(realRankOf(plat('chatgpt', { mentioned: false, rank: null })), { rank: null, rankTotal: null });
  });
});

describe('R13 / UX5 helpers', () => {
  it('knows the own brand and domain in every spelling', () => {
    for (const n of ['pipedrive', 'Pipedrive', 'PIPEDRIVE CRM', 'pipedrive.com', 'www.pipedrive.com', 'https://www.pipedrive.com/en/features']) {
      assert.equal(isOwnBrandName(n, 'pipedrive.com'), true, n);
    }
    for (const n of ['HubSpot', 'Salesflare', 'pipedrivers-club.org']) {
      assert.equal(isOwnBrandName(n, 'pipedrive.com'), false, n);
    }
    // A short label must match whole.
    assert.equal(isOwnBrandName('Go High Level', 'go.com'), false);
    assert.equal(isOwnBrandName('go.com', 'go.com'), true);
  });

  it('prompts done from the engine percent', () => {
    // 5 prompts × 2 engines = 10 steps.
    assert.deepEqual([0, 10, 20, 30, 40, 90, 100].map((p) => promptsDoneOf(p, 5)), [0, 0, 1, 1, 2, 4, 5]);
    // 7 prompts × 3 engines: 3 steps done = 1 prompt (14%).
    assert.equal(promptsDoneOf(14, 7), 1);
  });

  it('the notification gives the score, its move and the top own change', () => {
    const top = topOwnChange([
      { type: 'competitor', kind: 'entered', platform: 'ChatGPT', prompt: 'what is Pipedrive' },
      { type: 'lost', kind: 'rule', own: true, platform: 'ChatGPT', prompt: 'best Pipedrive alternatives' },
      { type: 'declined', own: true, platform: 'Perplexity', prompt: 'best CRM software for sales teams' },
    ]);
    const body = scanReadyBody('Pipedrive AI Visibility', 5, 5, { recorded: { visibility: 61 }, previousVisibility: 66, topChange: top });
    assert.equal(body, '“Pipedrive AI Visibility”: 5 of 5 prompts answered. Visibility 61/100, down 5 pts. Top change: rank dropped on Perplexity for “best CRM software for sales teams”.');
    assert.equal(scanReadyBody('M', 1, 1, null), '“M”: 1 of 1 prompt answered. Open it to see what changed.');
  });

  it('a rank re-counted by the new rule is a note, never the top change', () => {
    const top = topOwnChange([
      { type: 'declined', kind: 'rule', own: true, platform: 'Perplexity', prompt: 'best CRM software for sales teams' },
      { type: 'improved', own: true, platform: 'ChatGPT', prompt: 'what is Pipedrive' },
    ]);
    assert.equal(top.type, 'improved');
    assert.equal(topOwnChange([{ type: 'declined', kind: 'rule', own: true, platform: 'Perplexity' }]), null);
  });
});

// Lead (Retest 3, T1 follow-up): the same Perplexity answer, ranked 1st by the
// old analyzer order and 2nd by text order. The place did not move, yet the
// stored rank (and so the row's score) did: the list must say why.
describe('T1: a rank re-counted across the rule change', () => {
  it('emits one neutral rule note with the stored and current places', () => {
    const text = '**HubSpot** leads for sales teams. **Pipedrive** is the best pipeline tool. **Salesforce** suits large enterprises.';
    const before = {
      _id: 'cccccccccccccccccccccc01', completedAt: new Date('2026-12-06T15:19:00Z'), trigger: 'manual',
      results: [{ promptId: P_CRM, prompt: 'best CRM software for sales teams', platforms: [
        plat('perplexity', { mentioned: true, position: 1, aiResponse: text, brandRanking: brands('Pipedrive*', 'HubSpot', 'Salesforce') }),
      ] }],
    };
    const after = {
      _id: 'cccccccccccccccccccccc02', completedAt: new Date('2026-12-07T14:51:30Z'), trigger: 'manual',
      results: [{ promptId: P_CRM, prompt: 'best CRM software for sales teams', platforms: [
        plat('perplexity', { mentioned: true, position: 6, rank: 2, rankTotal: 3, rankMethod: 'text-order', aiResponse: text, brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce') }),
      ] }],
    };
    normalizeScansInPlace([after, before], OWN);
    const changes = computeChanges(after, before, [after, before], { ownBrand: OWN, brandName: 'Pipedrive' });
    assert.equal(changes.length, 1);
    const [note] = changes;
    assert.deepEqual([note.type, note.kind, note.own, note.fromRank, note.toRank, note.toRankTotal], ['declined', 'rule', true, 1, 2, 3]);
    assert.equal(note.detail, 'On Perplexity, Pipedrive is now counted 2nd of 3 by where it first appears in the answer. The old rule counted it 1st. The counting rule changed on 7 Dec.');
  });

  it('a real move under the new rule is reported as a move, with no extra note', () => {
    const { before, after } = reportScans();
    const changes = computeChanges(after, before, [after, before], { ownBrand: OWN, brandName: 'Pipedrive' });
    assert.ok(!changes.some((c) => c.kind === 'rule' && c.type === 'declined'));
  });
});

describe('Fix round (VERIFY-1 #1, #2, #6)', () => {
  const pid = 'eeeeeeeeeeeeeeeeeeeeeee1';
  const result = (platforms) => [{ promptId: pid, prompt: 'best CRM software for sales teams', platforms }];

  it('#1: stored totals leave out review sites and brands the cleaned lists dropped (no "TechRadar gained", no "Gmail gained")', () => {
    const list = brands('HubSpot', 'Pipedrive*', 'Zoho');
    const prev = {
      completedAt: new Date('2026-12-06T10:00:00Z'),
      results: result([plat('chatgpt', { mentioned: true, rankMethod: 'text-order', brandRanking: list })]),
      competitorResults: [
        { name: 'HubSpot', mentions: 5 }, { name: 'Zoho CRM', mentions: 2 },
        { name: 'TechRadar', mentions: 1 }, { name: 'Gmail', mentions: 1 },
      ],
    };
    const curr = {
      completedAt: new Date('2026-12-07T10:00:00Z'),
      results: result([plat('chatgpt', { mentioned: true, rankMethod: 'text-order', brandRanking: list })]),
      competitorResults: [
        { name: 'HubSpot', mentions: 5 }, { name: 'Zoho', mentions: 4 },
        { name: 'TechRadar', mentions: 3 }, { name: 'Gmail', mentions: 2 },
      ],
    };
    assert.deepEqual(mergedCompetitorTotals(curr, OWN).map((c) => c.name), ['HubSpot', 'Zoho']);
    const changes = computeChanges(curr, prev, [curr, prev], { ownBrand: OWN });
    assert.deepEqual(changes.map((c) => c.detail), ['Zoho mentions: 2 → 4 (2 more)']);
    // A scan without brand lists (legacy) keeps its names, review sites aside.
    const legacy = { results: result([plat('chatgpt', { mentioned: true })]), competitorResults: [{ name: 'Gmail', mentions: 1 }, { name: 'G2', mentions: 1 }] };
    assert.deepEqual(mergedCompetitorTotals(legacy, OWN).map((c) => c.name), ['Gmail']);
  });

  it('#2: a same-rule lost mention says when the brand is only the subject of the question', () => {
    const prev = { completedAt: new Date('2026-12-08T10:00:00Z'), results: result([plat('chatgpt', { mentioned: true, rankMethod: 'text-order', brandRanking: brands('Pipedrive*', 'HubSpot') })]), competitorResults: [] };
    const curr = { completedAt: new Date('2026-12-09T10:00:00Z'), results: result([plat('chatgpt', { mentioned: false, ownSubjectOnly: true, rankMethod: 'text-order', brandRanking: brands('HubSpot') })]), competitorResults: [] };
    const [lost] = computeChanges(curr, null, [curr, prev], { ownBrand: OWN, brandName: 'Pipedrive' });
    assert.deepEqual([lost.type, lost.kind, lost.own, lost.detail], ['lost', undefined, true, 'Lost mention on ChatGPT: Pipedrive only appears as the subject of this question.']);
  });

  it('#6: a previous answer stored before brand lists existed gives no competitor moves and no rank across the rule change', () => {
    const prev = { completedAt: new Date('2026-11-20T10:00:00Z'), results: result([plat('chatgpt', { mentioned: true, position: 5, aiResponse: '**HubSpot** and **Zoho** lead. **Pipedrive** follows.', brandRanking: [] })]), competitorResults: [] };
    const curr = {
      completedAt: new Date('2026-12-07T10:00:00Z'),
      results: result([plat('chatgpt', { mentioned: true, rank: 3, rankTotal: 3, rankMethod: 'text-order', aiResponse: '**HubSpot** and **Zoho** lead. **Pipedrive** follows.', brandRanking: brands('HubSpot', 'Zoho', 'Pipedrive*') })]),
      competitorResults: [],
    };
    normalizeScansInPlace([curr, prev], OWN);
    const changes = computeChanges(curr, null, [curr, prev], { ownBrand: OWN, brandName: 'Pipedrive' });
    assert.ok(!changes.some((c) => c.kind === 'entered' || c.kind === 'left'), JSON.stringify(changes));
    assert.ok(!changes.some((c) => c.type === 'improved' || c.type === 'declined'), JSON.stringify(changes));
  });
});
