'use strict';
/**
 * UX audit (Dec 2026), changes lane:
 *  H1  every scan-wide total reads "before → after (n more/fewer)", type,
 *      kind and the counts unchanged;
 *  H2  computeChanges({ totals: false }) leaves the totals out (the
 *      range-changes endpoint: the page derives totals from its table);
 *  M13 an item whose answer came from a single-prompt scan after the full
 *      scan carries `refreshedAt` (that scan's time) next to `fromRefresh`.
 * Fake ids only.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const { __test } = require('../../src/controllers/aiTrackerController');
const { normalizeScansInPlace } = require('../../src/services/aiTrackerView');

const { computeChanges, currentStateChanges, countChangeText, refreshedPromptTimes, buildEffectiveScan } = __test;

const OWN = 'pipedrive';
const P1 = '100000000000000000000021';
const P2 = '100000000000000000000022';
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
const LIST = ['Pipedrive*', 'HubSpot', 'Salesforce'];
const totals = (own, hub, sf, hubCit = 0) => [
  { name: 'pipedrive', isOwn: true, mentions: own, citations: 0 },
  { name: 'HubSpot', isOwn: false, mentions: hub, citations: hubCit },
  { name: 'Salesforce', isOwn: false, mentions: sf, citations: 0 },
];
function scan(id, at, { comp, trigger = 'refresh_all', lists = [LIST, LIST], prompts = [P1, P2] } = {}) {
  return {
    _id: id, trigger, completedAt: new Date(at),
    results: prompts.map((pid, i) => ({ promptId: pid, prompt: `prompt ${pid.slice(-2)}`, platforms: [answer('chatgpt', lists[i] || LIST)] })),
    competitorResults: comp,
  };
}

describe('H1: totals read before → after', () => {
  it('countChangeText', () => {
    assert.equal(countChangeText(29, 31), '29 → 31 (2 more)');
    assert.equal(countChangeText(9, 7), '9 → 7 (2 fewer)');
    assert.equal(countChangeText(3, 3), '3 → 3 (no change)');
  });

  it('competitor and own totals, up and down, keep type, kind and counts', () => {
    const before = scan('200000000000000000000031', '2026-12-08T01:00:00Z', { comp: totals(33, 29, 9, 0) });
    const after = scan('200000000000000000000032', '2026-12-08T02:00:00Z', { comp: totals(32, 31, 7, 1) });
    normalizeScansInPlace([after, before], OWN);
    const changes = computeChanges(after, before, [after, before], OPTS);
    const byDetail = Object.fromEntries(changes.map((c) => [c.detail, c]));
    const hub = byDetail['HubSpot mentions: 29 → 31 (2 more)'];
    assert.ok(hub, JSON.stringify(changes.map((c) => c.detail)));
    assert.equal(hub.type, 'competitor');
    assert.equal(hub.kind, 'mentions');
    assert.equal(hub.fromCount, 29);
    assert.equal(hub.toCount, 31);
    const sf = byDetail['Salesforce mentions: 9 → 7 (2 fewer)'];
    assert.ok(sf);
    assert.equal(sf.kind, 'mentions_down');
    const cit = byDetail['HubSpot, answers citing its site: 0 → 1 (1 more)'];
    assert.ok(cit);
    assert.equal(cit.kind, 'citations');
    const own = byDetail['Pipedrive mentions: 33 → 32 (1 fewer)'];
    assert.ok(own);
    assert.equal(own.type, 'lost');
    assert.equal(own.kind, 'mentions_down');
    assert.ok(!changes.some((c) => /gained \d+ new/.test(c.detail)));
  });
});

describe('H2: totals: false', () => {
  it('leaves every scan-wide total out and keeps the per-answer items', () => {
    const before = scan('200000000000000000000041', '2026-12-08T01:00:00Z', { comp: totals(4, 2, 2), lists: [['HubSpot', 'Salesforce'], LIST] });
    const after = scan('200000000000000000000042', '2026-12-08T02:00:00Z', { comp: totals(6, 4, 2) });
    normalizeScansInPlace([after, before], OWN);
    const withTotals = computeChanges(after, before, null, OPTS);
    const without = computeChanges(after, before, null, { ...OPTS, totals: false });
    assert.ok(withTotals.some((c) => !c.promptId), 'fixture has totals');
    assert.ok(without.length > 0);
    assert.ok(without.every((c) => !!c.promptId), JSON.stringify(without.map((c) => c.detail)));
    assert.ok(without.some((c) => c.type === 'gained' && c.platform === 'ChatGPT'));
  });
});

describe('M13: refreshedAt', () => {
  it('refreshedPromptTimes maps each refreshed prompt to its single-prompt scan time', () => {
    const full = scan('200000000000000000000051', '2026-12-08T02:00:00Z', { comp: totals(4, 4, 4) });
    const single = scan('200000000000000000000052', '2026-12-09T10:12:00Z', { trigger: 'single', prompts: [P1] });
    const m = refreshedPromptTimes([single, full], full, null);
    assert.ok(m instanceof Map);
    assert.equal(m.get(P1), '2026-12-09T10:12:00.000Z');
    assert.equal(m.has(P2), false);
  });

  it('currentStateChanges items of a refreshed prompt carry refreshedAt and fromRefresh', () => {
    const prev = scan('200000000000000000000061', '2026-12-08T01:00:00Z', { comp: totals(4, 4, 4), lists: [['HubSpot', 'Salesforce'], LIST] });
    const full = scan('200000000000000000000062', '2026-12-08T02:00:00Z', { comp: totals(4, 4, 4), lists: [['HubSpot', 'Salesforce'], LIST] });
    const single = scan('200000000000000000000063', '2026-12-09T10:12:00Z', { trigger: 'single', prompts: [P1], lists: [LIST] });
    const carry = [single, full, prev];
    normalizeScansInPlace(carry, OWN);
    const active = new Set([P1, P2]);
    const effective = buildEffectiveScan(carry, active, OWN, []);
    const changes = currentStateChanges(full, prev, carry, effective, { activeIds: active, ...OPTS });
    const p1 = changes.filter((c) => c.promptId === P1);
    assert.ok(p1.length > 0, JSON.stringify(changes));
    for (const c of p1) {
      assert.equal(c.fromRefresh, true);
      assert.equal(c.refreshedAt, '2026-12-09T10:12:00.000Z');
    }
    assert.ok(changes.filter((c) => c.promptId === P2).every((c) => c.refreshedAt === undefined));
  });
});

// Tracker 2.0 (T4, tracker2-cadence lane): a scheduled scan carries the
// engines it did not ask (Claude weekly on a Daily prompt). The carried copy
// is no change against the answer it copies (the change was listed on the day
// the engine answered); against an older answer (a range that contains the
// source day) it is compared like a fresh answer (review fix, tracker2.md
// 4.6.3); the day the engine is asked again, its fresh answer is compared
// with the carried copy.
describe('Tracker 2.0: carried answers are never changes', () => {
  const carry = require('../../src/services/aiTrackerCarry');
  it('no item for a carried engine; a re-asked engine compares with its carried copy', () => {
    const d1 = { _id: '200000000000000000000041', trigger: 'cron', completedAt: new Date('2026-12-08T03:00:00Z'),
      results: [{ promptId: P1, prompt: 'prompt 21', platforms: [answer('chatgpt', LIST), answer('claude', ['HubSpot', 'Salesforce'])] }], competitorResults: [] };
    const d2 = { _id: '200000000000000000000042', trigger: 'cron', completedAt: new Date('2026-12-09T03:00:00Z'),
      results: [{ promptId: P1, prompt: 'prompt 21', platforms: [answer('chatgpt', LIST), answer('claude', LIST)] }], competitorResults: [] };
    // Day 3: ChatGPT asked, Claude carried from day 2 (where it named Pipedrive).
    const d3 = { _id: '200000000000000000000043', trigger: 'cron', completedAt: new Date('2026-12-10T03:00:00Z'),
      results: [{ promptId: P1, prompt: 'prompt 21', platforms: [answer('chatgpt', LIST), { ...carry.composeCarriedEntry(d2.results[0].platforms[1], d2), aiResponse: d2.results[0].platforms[1].aiResponse }] }], competitorResults: [] };
    normalizeScansInPlace([d3, d2, d1], OWN);
    // Day to day (day 2 is the previous answer, the carried one's source): no Claude item.
    const vsDay2 = computeChanges(d3, d2, [d3, d2, d1], OPTS);
    assert.deepEqual(vsDay2.filter((c) => c.platformId === 'claude'), []);
    // Compared with day 1 (Claude did not name Pipedrive then; its day-2 answer
    // did, inside the range): the gain is listed.
    const vsDay1 = computeChanges(d3, d1, [d1], OPTS);
    assert.deepEqual(vsDay1.filter((c) => c.platformId === 'claude').map((c) => c.type), ['gained']);
    // Day 4: Claude asked again and drops Pipedrive: compared with the carried copy.
    const d4 = { _id: '200000000000000000000044', trigger: 'cron', completedAt: new Date('2026-12-11T03:00:00Z'),
      results: [{ promptId: P1, prompt: 'prompt 21', platforms: [answer('chatgpt', LIST), answer('claude', ['HubSpot', 'Salesforce'])] }], competitorResults: [] };
    normalizeScansInPlace([d4], OWN);
    const vsDay3 = computeChanges(d4, d3, [d4, d3, d2, d1], OPTS);
    assert.ok(vsDay3.some((c) => c.platformId === 'claude' && c.type === 'lost' && c.own), 'lost mention on Claude');
  });
});
