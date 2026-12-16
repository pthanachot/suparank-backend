'use strict';
/**
 * Retest 4, review round on the backend change:
 *  #1 scan-wide totals compared across an engine failure listed false
 *     "Pipedrive mentions: 4 → 2" and "2 fewer mentions" for every rival;
 *  #4 a place recounted from one side's answer text (T3) was compared with
 *     a stored place whose text was not loaded: a false "Rank improved".
 * Fake ids only.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const { __test } = require('../../src/controllers/aiTrackerController');
const { normalizeScansInPlace } = require('../../src/services/aiTrackerView');

const { computeChanges } = __test;

const OWN = 'pipedrive';
const P1 = '100000000000000000000011';
const P2 = '100000000000000000000012';
const OPTS = { ownBrand: OWN, brandName: 'Pipedrive', domain: 'pipedrive.com' };

const brands = (...names) => names.map((n) => ({ brandName: n.replace('*', ''), isTargetBrand: n.endsWith('*'), mentionCount: 1 }));
const answer = (platformId, list, over = {}) => {
  const target = list.findIndex((n) => n.endsWith('*'));
  return {
    platformId, error: false, cited: false, citedUrls: [], rankMethod: 'text-order', position: 1,
    mentioned: target >= 0, rank: target >= 0 ? target + 1 : null, rankTotal: target >= 0 ? list.length : null,
    aiResponse: list.map((n) => `**${n.replace('*', '')}** is a CRM.`).join(' '),
    brandRanking: brands(...list), ...over,
  };
};
const failed = (platformId) => ({ platformId, error: true, errorMessage: 'timeout', mentioned: false, cited: false, citedUrls: [], brandRanking: [] });
const LIST = ['Pipedrive*', 'HubSpot', 'Salesforce'];

function pair({ latestPerplexityFails }) {
  const totals = (own, hub, sf) => [
    { name: 'pipedrive', isOwn: true, mentions: own, citations: 0 },
    { name: 'HubSpot', isOwn: false, mentions: hub, citations: 0 },
    { name: 'Salesforce', isOwn: false, mentions: sf, citations: 0 },
  ];
  const before = {
    _id: '200000000000000000000011', trigger: 'refresh_all', completedAt: new Date('2026-12-08T01:00:00Z'),
    results: [P1, P2].map((pid) => ({ promptId: pid, prompt: pid, platforms: [answer('chatgpt', LIST), answer('perplexity', LIST)] })),
    competitorResults: totals(4, 4, 4),
  };
  const after = {
    _id: '200000000000000000000012', trigger: 'refresh_all', completedAt: new Date('2026-12-08T02:00:00Z'),
    results: [P1, P2].map((pid) => ({
      promptId: pid, prompt: pid,
      platforms: [answer('chatgpt', LIST), latestPerplexityFails ? failed('perplexity') : answer('perplexity', LIST)],
    })),
    // The totals leave the errored answers out: half of every count.
    competitorResults: latestPerplexityFails ? totals(2, 2, 2) : totals(4, 4, 4),
  };
  normalizeScansInPlace([after, before], OWN);
  return { before, after };
}

describe('Review #1: scan-wide totals across an engine failure', () => {
  it('lists no "fewer mentions" (own or rival) when an engine failed in the latest scan', () => {
    const { before, after } = pair({ latestPerplexityFails: true });
    const changes = computeChanges(after, before, [after, before], OPTS);
    assert.deepEqual(changes.filter((c) => /mentions_(down|up)|^mentions$/.test(c.kind || '')), []);
    assert.ok(!changes.some((c) => /fewer|more\)|gained \d+ new mention/.test(c.detail)), JSON.stringify(changes.map((c) => c.detail)));
  });

  it('lists no phantom gains when the engine is back (the earlier scan had the failure)', () => {
    const { before, after } = pair({ latestPerplexityFails: true });
    // Swap roles: the failed scan is now the earlier one.
    after.completedAt = new Date('2026-12-08T00:00:00Z');
    const changes = computeChanges(before, after, [before, after], OPTS);
    assert.ok(!changes.some((c) => /gained \d+ new mention|more\)/.test(c.detail)), JSON.stringify(changes.map((c) => c.detail)));
  });

  it('still compares totals when both scans delivered the same answers', () => {
    const { before, after } = pair({ latestPerplexityFails: false });
    after.competitorResults[1].mentions = 6; // HubSpot 4 → 6
    after.competitorResults[2].mentions = 3; // Salesforce 4 → 3
    const changes = computeChanges(after, before, [after, before], OPTS).map((c) => c.detail);
    assert.ok(changes.includes('HubSpot mentions: 4 → 6 (2 more)'), JSON.stringify(changes));
    assert.ok(changes.includes('Salesforce mentions: 4 → 3 (1 fewer)'), JSON.stringify(changes));
  });
});

describe('Review #4: a recounted place is not compared with an unloaded stored one', () => {
  // Stored lists hold an integration partner (Gmail) AHEAD of Pipedrive.
  const TEXT = 'If you sync your CRM with Gmail, Zoom and Zapier, Pipedrive is a good choice. HubSpot is an alternative.';
  const stored = () => answer('chatgpt', ['Gmail', 'Pipedrive*', 'HubSpot'], { aiResponse: TEXT });

  it('the side with text is recounted, the side without keeps its stored place: no rank item', () => {
    const prev = stored();
    delete prev.aiResponse; // text not loaded for the older trend point
    const curr = stored();
    const before = { _id: '200000000000000000000021', completedAt: new Date('2026-12-08T01:00:00Z'), results: [{ promptId: P1, prompt: 'p', platforms: [prev] }], competitorResults: [] };
    const after = { _id: '200000000000000000000022', completedAt: new Date('2026-12-08T02:00:00Z'), results: [{ promptId: P1, prompt: 'p', platforms: [curr] }], competitorResults: [] };
    normalizeScansInPlace([after, before], OWN);
    assert.equal(curr.rankTotal < 3, true, 'the loaded side was recounted');
    const changes = computeChanges(after, before, [after, before], OPTS);
    assert.ok(!changes.some((c) => /Rank (improved|dropped)/.test(c.detail)), JSON.stringify(changes.map((c) => c.detail)));
  });

  it('both sides loaded: both recounted alike, still no false rank item', () => {
    const prev = stored();
    const curr = stored();
    const before = { _id: '200000000000000000000031', completedAt: new Date('2026-12-08T01:00:00Z'), results: [{ promptId: P1, prompt: 'p', platforms: [prev] }], competitorResults: [] };
    const after = { _id: '200000000000000000000032', completedAt: new Date('2026-12-08T02:00:00Z'), results: [{ promptId: P1, prompt: 'p', platforms: [curr] }], competitorResults: [] };
    normalizeScansInPlace([after, before], OWN);
    assert.equal(prev.rank, curr.rank);
    const changes = computeChanges(after, before, [after, before], OPTS);
    assert.ok(!changes.some((c) => /Rank (improved|dropped)/.test(c.detail)));
  });

  it('a real rank move with both texts loaded is still reported', () => {
    const prev = answer('chatgpt', ['HubSpot', 'Salesforce', 'Pipedrive*']);
    const curr = answer('chatgpt', ['Pipedrive*', 'HubSpot', 'Salesforce']);
    const before = { _id: '200000000000000000000041', completedAt: new Date('2026-12-08T01:00:00Z'), results: [{ promptId: P1, prompt: 'p', platforms: [prev] }], competitorResults: [] };
    const after = { _id: '200000000000000000000042', completedAt: new Date('2026-12-08T02:00:00Z'), results: [{ promptId: P1, prompt: 'p', platforms: [curr] }], competitorResults: [] };
    normalizeScansInPlace([after, before], OWN);
    const changes = computeChanges(after, before, [after, before], OPTS).map((c) => c.detail);
    assert.ok(changes.some((d) => /Rank improved on ChatGPT: 3rd → 1st of 3/.test(d)), JSON.stringify(changes));
  });
});

// Trace round: the dashboard compares a MERGED view (a failed prompt shows
// its carried answer) with the latest full scan's stored totals. The totals
// gate must look at the full scan's own answers.
describe('Trace round: totals on the dashboard path (merged view)', () => {
  const { currentStateChanges } = __test;
  const { buildEffectiveScan } = require('../../src/services/aiTrackerView');
  const P3 = '100000000000000000000013';
  const ids = new Set([P1, P2, P3]);
  const totals = (own, sf) => [
    { name: 'pipedrive', isOwn: true, mentions: own, citations: 0 },
    { name: 'Salesforce', isOwn: false, mentions: sf, citations: 2 },
  ];
  const full = (id, at, perPrompt, comp) => ({
    _id: id, trigger: 'refresh_all', completedAt: new Date(at),
    results: [P1, P2, P3].map((pid) => ({ promptId: pid, prompt: pid, platforms: perPrompt(pid) })),
    competitorResults: comp,
  });
  const ok = () => [answer('chatgpt', LIST), answer('perplexity', LIST)];
  const run = (scansDesc) => {
    normalizeScansInPlace(scansDesc, OWN);
    const fulls = scansDesc.filter((s) => s.trigger !== 'single');
    const eff = buildEffectiveScan(scansDesc, ids, OWN, []);
    return currentStateChanges(fulls[0], fulls[1], scansDesc, eff, { activeIds: ids, ownBrand: OWN, brandName: 'Pipedrive', domain: 'pipedrive.com' });
  };

  it('a prompt that failed on every engine in the latest scan gives no false "fewer mentions"', () => {
    const prev = full('200000000000000000000051', '2026-12-08T01:00:00Z', ok, totals(32, 12));
    const latest = full('200000000000000000000052', '2026-12-08T02:00:00Z',
      (pid) => (pid === P3 ? [failed('chatgpt'), failed('perplexity')] : ok()), totals(28, 10));
    const details = run([latest, prev]).map((c) => c.detail);
    assert.ok(!details.some((d) => /fewer|→ 28/.test(d)), JSON.stringify(details));
  });

  it('an engine failed in the full scan, then a refresh fixed the prompt: still no false loss', () => {
    const prev = full('200000000000000000000061', '2026-12-08T01:00:00Z', ok, totals(32, 12));
    const latest = full('200000000000000000000062', '2026-12-08T02:00:00Z',
      (pid) => (pid === P3 ? [failed('chatgpt'), answer('perplexity', LIST)] : ok()), totals(30, 10));
    const refresh = {
      _id: '200000000000000000000063', trigger: 'single', completedAt: new Date('2026-12-08T02:30:00Z'),
      results: [{ promptId: P3, prompt: P3, platforms: ok() }], competitorResults: totals(4, 2),
    };
    const details = run([refresh, latest, prev]).map((c) => c.detail);
    assert.ok(!details.some((d) => /fewer|→ 30/.test(d)), JSON.stringify(details));
  });

  it('with every answer delivered, the same path still lists the losses', () => {
    const prev = full('200000000000000000000071', '2026-12-08T01:00:00Z', ok, totals(32, 12));
    const latest = full('200000000000000000000072', '2026-12-08T02:00:00Z', ok, totals(30, 10));
    const details = run([latest, prev]).map((c) => c.detail);
    assert.ok(details.includes('Pipedrive mentions: 32 → 30 (2 fewer)'), JSON.stringify(details));
    assert.ok(details.includes('Salesforce mentions: 12 → 10 (2 fewer)'), JSON.stringify(details));
  });
});
