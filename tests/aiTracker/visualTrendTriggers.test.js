'use strict';
/**
 * UX audit (Dec 2026), visual lane, M12: the prompt page charts draw a
 * single-prompt scan of the prompt as a hollow point. formatTrackedPrompts
 * sends `trendTriggers` next to `trendDates`: one trigger per history point,
 * same length and order, 'single' for this prompt's own single-prompt scans.
 * Another prompt's single-prompt scan is still no point at all (T7).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const { __test } = require('../../src/controllers/aiTrackerController');

const { formatTrackedPrompts } = __test;

const brands = (...names) => names.map((n) => ({ brandName: n.replace('*', ''), isTargetBrand: n.endsWith('*'), mentionCount: 1 }));
const plat = (platformId, over) => ({ platformId, mentioned: false, cited: false, error: false, position: null, citedUrls: [], brandRanking: [], ...over });

const P_CRM = 'aaaaaaaaaaaaaaaaaaaaaaa1';
const P_ALT = 'aaaaaaaaaaaaaaaaaaaaaaa2';

function scans() {
  const crm = (first) => ({ promptId: P_CRM, prompt: 'best CRM software', platforms: [plat('chatgpt', { mentioned: true, brandRanking: first ? brands('Pipedrive*', 'HubSpot') : brands('HubSpot', 'Pipedrive*') })] });
  const alt = () => ({ promptId: P_ALT, prompt: 'best Pipedrive alternatives', platforms: [plat('chatgpt', { brandRanking: brands('HubSpot', 'Zoho') })] });
  const full1 = { _id: 'bbbbbbbbbbbbbbbbbbbbbbb1', trigger: 'refresh_all', completedAt: new Date('2026-12-06T15:19:00Z'), results: [crm(false), alt()], competitorResults: [] };
  const single = { _id: 'bbbbbbbbbbbbbbbbbbbbbbb2', trigger: 'single', completedAt: new Date('2026-12-06T15:24:00Z'), results: [crm(true)], competitorResults: [] };
  const cron = { _id: 'bbbbbbbbbbbbbbbbbbbbbbb3', trigger: 'cron', completedAt: new Date('2026-12-07T03:00:00Z'), results: [crm(true), alt()], competitorResults: [] };
  // A legacy scan without a trigger counts as a full scan.
  const legacy = { _id: 'bbbbbbbbbbbbbbbbbbbbbbb4', completedAt: new Date('2026-12-07T14:51:30Z'), results: [crm(false), alt()], competitorResults: [] };
  return { full1, single, cron, legacy, carry: [legacy, cron, single, full1] };
}

describe('M12: trendTriggers on the prompt history', () => {
  const prompts = [
    { _id: P_CRM, prompt: 'best CRM software', active: true },
    { _id: P_ALT, prompt: 'best Pipedrive alternatives', active: true },
  ];

  it('one trigger per point, aligned with trendDates; single-prompt scans say "single"', () => {
    const { carry, cron, legacy } = scans();
    const out = formatTrackedPrompts(prompts, { results: legacy.results, competitorResults: [] }, cron, carry, 'pipedrive.com');
    const crm = out.find((p) => p.id === P_CRM);
    assert.deepEqual(crm.trendDates, ['2026-12-06T15:19:00.000Z', '2026-12-06T15:24:00.000Z', '2026-12-07T03:00:00.000Z', '2026-12-07T14:51:30.000Z']);
    assert.deepEqual(crm.trendTriggers, ['refresh_all', 'single', 'cron', null]);
    assert.equal(crm.trendTriggers.length, crm.trendHistory.length);
  });

  it("another prompt's single-prompt scan adds no point and no trigger (T7 kept)", () => {
    const { carry, cron, legacy } = scans();
    const out = formatTrackedPrompts(prompts, { results: legacy.results, competitorResults: [] }, cron, carry, 'pipedrive.com');
    const alt = out.find((p) => p.id === P_ALT);
    assert.deepEqual(alt.trendDates, ['2026-12-06T15:19:00.000Z', '2026-12-07T03:00:00.000Z', '2026-12-07T14:51:30.000Z']);
    assert.deepEqual(alt.trendTriggers, ['refresh_all', 'cron', null]);
    assert.ok(!alt.trendTriggers.includes('single'));
  });

  it('existing fields keep their meaning (additive change only)', () => {
    const { carry, cron, legacy } = scans();
    const out = formatTrackedPrompts(prompts, { results: legacy.results, competitorResults: [] }, cron, carry, 'pipedrive.com');
    for (const p of out) {
      for (const k of ['trendHistory', 'citationHistory', 'mentionRateHistory', 'positionHistory', 'sentimentHistory', 'trendTriggers']) {
        assert.equal(p[k].length, p.trendDates.length, k);
      }
    }
  });
});
