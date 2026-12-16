'use strict';
/**
 * QA Retest 4 LOW findings, lane L4: U15 (Scan History recounts past changes
 * without a paused prompt), N15 (notifications name no top change; a single
 * refresh is titled like a full scan), R2 (Free serves a 'weekly' cadence),
 * R4 (a stored target entry named "pipedrive").
 *
 * Real functions on lean scan objects shaped like the tester's monitor.
 * Fake ids only.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const { __test } = require('../../src/controllers/aiTrackerController');
const { normalizeScansInPlace, normalizePlatformBrands } = require('../../src/services/aiTrackerView');
const { rankByAnswerText } = require('../../src/services/aiTrackerScanEngine');
const AiTracker = require('../../src/models/AiTracker');

const {
  computeTrendData, trendPointChanges, currentStateChanges, recordedStateChanges, buildEffectiveScan,
  topScanChange, topOwnChange, scanReadyBody, singleRefreshNotice, scheduledScansAllowed,
} = __test;

const DOMAIN = 'pipedrive.com';
const OWN = 'pipedrive';
const P_CRM = '300000000000000000000001';
const P_VS = '300000000000000000000002';
const P_SMB = '300000000000000000000003';

const brands = (...names) => names.map((n) => ({ brandName: n.replace('*', ''), isTargetBrand: n.endsWith('*'), mentionCount: 1 }));
const prose = (list) => list.map((n) => `**${n.replace('*', '')}** is a CRM.`).join(' ');
const answer = (platformId, list, over = {}) => {
  const target = list.findIndex((n) => n.endsWith('*'));
  return {
    platformId, error: false, cited: false, citedUrls: [], position: target >= 0 ? target + 1 : null, rankMethod: 'text-order',
    mentioned: target >= 0, rank: target >= 0 ? target + 1 : null, rankTotal: target >= 0 ? list.length : null,
    aiResponse: prose(list), brandRanking: brands(...list), ...over,
  };
};

// Three full scans over three prompts. The "Pipedrive vs HubSpot" prompt
// (P_VS) moves every scan, so pausing it must not recount any row.
function history() {
  const at = (h) => new Date(`2026-12-07T${String(h).padStart(2, '0')}:00:00Z`);
  const scan = (id, h, vs, crm) => ({
    _id: id, trigger: 'refresh_all', status: 'ready', completedAt: at(h),
    results: [
      { promptId: P_CRM, prompt: 'best CRM software for sales teams', platforms: [answer('chatgpt', crm), answer('perplexity', crm)] },
      { promptId: P_VS, prompt: 'Pipedrive vs HubSpot', platforms: [answer('chatgpt', vs), answer('perplexity', vs)] },
      { promptId: P_SMB, prompt: 'CRM for small business', platforms: [answer('chatgpt', ['HubSpot', 'Zoho'])] },
    ],
    competitorResults: [],
  });
  const s0 = scan('400000000000000000000001', 10, ['Pipedrive*', 'HubSpot'], ['HubSpot', 'Pipedrive*', 'Salesforce']);
  const s1 = scan('400000000000000000000002', 12, ['HubSpot', 'Salesforce'], ['HubSpot', 'Pipedrive*', 'Salesforce', 'Zoho']);
  const s2 = scan('400000000000000000000003', 14, ['Pipedrive*', 'HubSpot', 'Copper'], ['Pipedrive*', 'HubSpot', 'Salesforce', 'Zoho']);
  const scans = [s2, s1, s0]; // newest first, as loadDashboardScans returns
  normalizeScansInPlace(scans, OWN);
  return scans;
}

const ALL = new Set([P_CRM, P_VS, P_SMB]);
const PAUSED_VS = new Set([P_CRM, P_SMB]);

describe('U15: Scan History counts changes as recorded, paused prompts included', () => {
  it('pausing a prompt leaves every row\'s count as it was (it recounted 7 → 4)', () => {
    const scans = history();
    const before = computeTrendData(scans, scans, ALL, [], DOMAIN, { recordedIds: ALL }).map((p) => p.changeCount);
    const paused = computeTrendData(scans, scans, PAUSED_VS, [], DOMAIN, { recordedIds: ALL }).map((p) => p.changeCount);
    assert.deepEqual(paused, before);
    // The paused prompt really had changes: counted over the active set alone
    // (the old rule) the rows would drop.
    const oldRule = computeTrendData(scans, scans, PAUSED_VS, [], DOMAIN).map((p) => p.changeCount);
    assert.ok(oldRule[1] < before[1], `old rule ${oldRule} vs recorded ${before}`);
  });

  it('a past row\'s count equals the list scan-details serves for it (same set)', () => {
    const scans = history();
    const trend = computeTrendData(scans, scans, PAUSED_VS, [], DOMAIN, { recordedIds: ALL });
    const middle = trend[1]; // oldest first: index 1 is scans[1]
    assert.equal(middle.scanId, String(scans[1]._id));
    const list = trendPointChanges(scans, 1, scans, { activeIds: ALL, ownBrand: OWN, domain: DOMAIN });
    assert.equal(middle.changeCount, list.length);
    assert.ok(list.some((c) => c.promptId === P_VS), 'the paused prompt\'s items are listed');
  });

  it('the newest row: recorded count is stable on pause; the active list leaves the paused prompt out', () => {
    const scans = history();
    const [latest, previous] = scans;
    const eff = (ids) => buildEffectiveScan(scans, ids, OWN, [], { legacyCompetitors: latest.competitorResults });
    const opts = { hiddenNames: [], ownBrand: OWN, domain: DOMAIN };
    const allActive = currentStateChanges(latest, previous, scans, eff(ALL), { activeIds: ALL, ...opts });
    const activeOnly = currentStateChanges(latest, previous, scans, eff(PAUSED_VS), { activeIds: PAUSED_VS, ...opts });
    const recorded = recordedStateChanges(latest, previous, scans, { activeChanges: activeOnly, pausedCount: 1, recordedIds: ALL, ...opts });
    assert.equal(recorded.length, allActive.length);
    assert.ok(activeOnly.length < allActive.length);
    assert.ok(!activeOnly.some((c) => c.promptId === P_VS));
    // With nothing paused the active list itself is reused.
    assert.equal(recordedStateChanges(latest, previous, scans, { activeChanges: allActive, pausedCount: 0, recordedIds: ALL, ...opts }), allActive);
  });
});

describe('N15: the notification names the top change; a refresh has its own words', () => {
  const competitorOnly = [
    { id: 'ch_0', type: 'competitor', kind: 'entered', prompt: 'best CRM software for sales teams', platform: 'ChatGPT', detail: 'New in the ChatGPT answer: Nutshell' },
    { id: 'ch_1', type: 'competitor', kind: 'mentions', prompt: 'HubSpot', fromCount: 20, toCount: 21, detail: 'HubSpot gained 1 new mention' },
    { id: 'ch_2', type: 'competitor', kind: 'mentions_down', prompt: 'Salesforce', fromCount: 12, toCount: 10, detail: 'Salesforce: 2 fewer mentions (12 → 10)' },
    { id: 'ch_3', type: 'competitor', kind: 'citations', prompt: 'Zoho', fromCount: 1, toCount: 3, detail: 'Zoho gained 2 new citations' },
  ];

  it('no own change: the biggest competitor total, mentions first on a tie', () => {
    assert.equal(topOwnChange(competitorOnly), null);
    const top = topScanChange(competitorOnly);
    assert.equal(top.prompt, 'Salesforce');
    const body = scanReadyBody('Pipedrive AI Visibility', 5, 5, { recorded: { visibility: 62 }, previousVisibility: 62, topChange: top });
    assert.equal(body, '“Pipedrive AI Visibility”: 5 of 5 prompts answered. Visibility 62/100, same as last scan. Top change: Salesforce lost 2 mentions (12 → 10).');
  });

  it('only answer moves: the competitor that entered, with its prompt', () => {
    const top = topScanChange([competitorOnly[0]]);
    const body = scanReadyBody('M', 5, 5, { recorded: { visibility: 62 }, previousVisibility: 60, topChange: top });
    assert.match(body, /Top change: Nutshell now in the ChatGPT answer for “best CRM software for sales teams”\.$/);
  });

  it('an own change still wins over any competitor item', () => {
    const own = { id: 'ch_9', type: 'declined', own: true, prompt: 'Pipedrive vs HubSpot', platform: 'Perplexity', fromRank: 1, toRank: 2 };
    assert.equal(topScanChange([...competitorOnly, own]), own);
  });

  it('a single refresh: titled with its prompt and given that prompt\'s score', () => {
    const result = {
      promptId: P_CRM, prompt: 'best CRM software for sales teams',
      platforms: [answer('chatgpt', ['HubSpot', 'Pipedrive*', 'Salesforce']), answer('perplexity', ['HubSpot', 'Zoho']), { platformId: 'gemini', error: 'timeout' }],
    };
    const n = singleRefreshNotice('Pipedrive AI Visibility', result);
    // UX audit M12: the verb is "Scan" (it was "Refresh finished: …").
    assert.equal(n.title, 'Scan finished: best CRM software for sales teams');
    assert.match(n.body, /^“Pipedrive AI Visibility”: “best CRM software for sales teams” was scanned again\. Score \d+\/100 on 2 of 3 engines\.$/);
    // Never the full scan's title: it names the prompt.
    assert.notEqual(n.title, 'AI Tracker scan finished');
    assert.ok(!/refresh/i.test(n.title + n.body));
    assert.ok(!n.body.includes('—'));
    const long = singleRefreshNotice('M', { prompt: 'which CRM software is best for a sales team of twenty people that sells B2B software subscriptions', platforms: [] });
    assert.ok(long.title.length <= 'Scan finished: '.length + 60, long.title);
    assert.ok(long.title.endsWith('…'));
  });
});

describe('R2: Free serves a manual cadence', () => {
  it('toTrackerState serves manual when not scheduled, the stored cadence otherwise', () => {
    const doc = new AiTracker({ workspaceId: '500000000000000000000001', domain: DOMAIN, createdAt: new Date('2026-12-01T00:00:00Z') });
    doc.createdAt = new Date('2026-12-01T00:00:00Z');
    assert.equal(doc.toTrackerState().scanCadence, 'weekly');
    assert.equal(doc.toTrackerState({ scheduled: false }).scanCadence, 'manual');
  });

  it('a workspace with no org gets no scheduled scans; no workspace keeps the old behaviour', async () => {
    assert.equal(await scheduledScansAllowed({ organizationId: null }), false);
    assert.equal(await scheduledScansAllowed(null), true);
  });
});

describe('R4: the target entry carries the brand\'s display name', () => {
  it('on read: a stored "pipedrive" target reads "Pipedrive"; "HubSpot"-style and dotted names stay', () => {
    const plat = { brandRanking: [{ brandName: 'pipedrive', isTargetBrand: true, mentionCount: 2 }, { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 1 }] };
    const out = normalizePlatformBrands(plat, OWN);
    assert.equal(out.find((b) => b.isTargetBrand).brandName, 'Pipedrive');
    const dotted = normalizePlatformBrands({ brandRanking: [{ brandName: 'monday.com', isTargetBrand: true, mentionCount: 1 }] }, 'monday');
    assert.equal(dotted[0].brandName, 'monday.com');
    const mixed = normalizePlatformBrands({ brandRanking: [{ brandName: 'HubSpot', isTargetBrand: true, mentionCount: 1 }] }, 'hubspot');
    assert.equal(mixed[0].brandName, 'HubSpot');
  });

  it('on store: the text writes the brand only in lower case, the entry is still "Pipedrive"', () => {
    const text = 'Comparing pipedrive and HubSpot: pipedrive is simpler, HubSpot has more tools.';
    const ranked = rankByAnswerText([{ brandName: 'pipedrive', isTargetBrand: true, mentionCount: 2 }, { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 2 }], text, OWN);
    const target = ranked.find((b) => b.isTargetBrand);
    assert.ok(target, 'the own brand is ranked');
    assert.equal(target.brandName, 'Pipedrive');
  });
});
