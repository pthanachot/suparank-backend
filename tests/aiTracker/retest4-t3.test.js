'use strict';

/**
 * QA retest 4 (T3, regressed): integration partners counted as competitors
 * again. ChatGPT's "what is Pipedrive" answer said "Sync your CRM with over
 * 500 app integrations, including Gmail, Zoom, Zapier": the comma before
 * "including" fell outside every integration cue, so all three were stored
 * as competitors and the answer read "1st of 4".
 *  - scan time: rankByAnswerText drops them and records the reason;
 *  - read time: a stored scan with them in its list is cleaned, the
 *    competitor table rebuilt without them, and the place recounted
 *    ("1st of 1"), while the scaled position (the score) stays as recorded;
 *  - real competitors in the same grammar stay competitors.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { __test: eng } = require('../../src/services/aiTrackerScanEngine');
const { normalizeScansInPlace, buildEffectiveScan } = require('../../src/services/aiTrackerView');

const { rankByAnswerText, nonCompetitorReason, answerProse } = eng;

// The shape of the answer the tester quoted (scan 2, 8 Dec).
const WHAT_IS = [
  'Pipedrive is a **cloud-based customer relationship management (CRM) platform focused on sales**.',
  '',
  '### Key features',
  '',
  '- **Pipeline management:** Visual pipelines for every deal stage.',
  '- **Integrations:** Sync your CRM with over 500 app integrations, including Gmail, Zoom, Zapier.',
  '- **Automation:** Automate repetitive tasks.',
].join('\n');

const reason = (name, text) => nonCompetitorReason(name, answerProse(text), 'pipedrive');

describe('T3 (retest 4): integration lists with a comma or a count', () => {
  const integrationCases = [
    ['the tester\'s sentence', WHAT_IS],
    ['plain prose', 'Sync your CRM with over 500 app integrations, including Gmail, Zoom, Zapier, and more.'],
    ['a dash before "including"', 'It has 400+ native integrations – including Gmail, Zoom and Zapier.'],
    ['a marketplace count', 'Its Marketplace has 500+ apps, including Gmail, Zoom and Zapier.'],
    ['a possessive object', 'You can sync your calendar with Gmail, Zoom and Zapier.'],
    ['the 7 Dec wording still', 'It offers integrations with applications like Gmail, Zoom, and Zapier.'],
    ['"has 1,000+ integrations, like"', 'Pipedrive has 1,000+ integrations, like Gmail, Zoom and Zapier.'],
  ];
  for (const [label, text] of integrationCases) {
    it(`drops Gmail, Zoom and Zapier: ${label}`, () => {
      for (const name of ['Gmail', 'Zoom', 'Zapier']) assert.equal(reason(name, text), 'integration', name);
    });
  }

  const rivalCases = [
    ['the main verb follows the cue', 'The best CRMs that integrate with Gmail are HubSpot, Streak and Copper.', ['HubSpot', 'Streak', 'Copper']],
    ['"strong integrations, like" names options', 'Top CRMs with strong integrations, like HubSpot and Salesforce, are worth a look.', ['HubSpot', 'Salesforce']],
    ['a count of tools with no integration word', 'Compare 5 tools such as HubSpot, Salesforce and Zoho before you buy.', ['HubSpot', 'Salesforce', 'Zoho']],
    ['a new subject after the list', 'Unlike HubSpot, which connects to 1,000+ apps like Slack, Zoho is cheaper.', ['HubSpot', 'Zoho']],
    ['a clause after "works with"', 'Pipedrive works with your existing tools, and HubSpot is a strong alternative.', ['HubSpot']],
    // Review round: a first draft of the comma cues dropped these.
    ['a count of integrations, like', 'Look for CRMs with 500+ integrations, like HubSpot and Salesforce.', ['HubSpot', 'Salesforce']],
    ['"native integrations, such as" names options', 'Choose a CRM with native integrations, such as Zoho CRM or Freshsales.', ['Zoho CRM', 'Freshsales']],
    ['"many integrations, such as"', 'Pick a tool with many integrations, such as Freshsales.', ['Freshsales']],
    ['"integrated" is not an integration cue', 'If you want an integrated platform, consider 3 tools such as HubSpot, Zoho CRM and Freshsales.', ['HubSpot', 'Zoho CRM', 'Freshsales']],
    ['"connect your sales team to" names an option', 'Connect your sales team to Salesforce for enterprise needs.', ['Salesforce']],
    ['"integrating their data into" names an option', 'Teams integrating their marketing data into HubSpot get more value.', ['HubSpot']],
    ['"CRMs with hundreds of integrations, including" names options', 'Best CRMs with hundreds of integrations, including Monday.com, Pipedrive and HubSpot.', ['Monday.com', 'HubSpot']],
  ];
  for (const [label, text, names] of rivalCases) {
    it(`keeps real competitors: ${label}`, () => {
      for (const name of names) assert.equal(reason(name, text), null, name);
    });
  }
});

describe('T3 (retest 4): scan time', () => {
  it('rankByAnswerText leaves Pipedrive alone and records the three drops', () => {
    const list = [
      { brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 3 },
      { brandName: 'Gmail', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'Zoom', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'Zapier', isTargetBrand: false, mentionCount: 1 },
    ];
    const excluded = [];
    const ranked = rankByAnswerText(list, WHAT_IS, 'pipedrive', { excluded });
    assert.deepEqual(ranked.map((b) => b.brandName), ['Pipedrive']);
    assert.deepEqual(excluded.map((e) => `${e.name}:${e.reason}`).sort(), ['Gmail:integration', 'Zapier:integration', 'Zoom:integration']);
  });
});

describe('T3 (retest 4): a stored scan is cleaned on read', () => {
  const storedScan = () => ({
    _id: 'scan2',
    completedAt: new Date('2026-12-08T01:58:55Z'),
    results: [{
      promptId: 'p-what-is',
      prompt: 'what is Pipedrive',
      platforms: [{
        platformId: 'chatgpt',
        mentioned: true,
        position: 1,
        rank: 1,
        rankTotal: 4,
        rankMethod: 'text-order',
        excludedBrands: [],
        aiResponse: WHAT_IS,
        brandRanking: [
          { brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 3 },
          { brandName: 'Gmail', isTargetBrand: false, mentionCount: 1 },
          { brandName: 'Zoom', isTargetBrand: false, mentionCount: 1 },
          { brandName: 'Zapier', isTargetBrand: false, mentionCount: 1 },
        ],
      }],
    }],
  });

  it('drops the integration partners and recounts "1st of 4" as "1st of 1"; the score input stays', () => {
    const scan = storedScan();
    normalizeScansInPlace([scan], 'pipedrive');
    const p = scan.results[0].platforms[0];
    assert.deepEqual(p.brandRanking.map((b) => b.brandName), ['Pipedrive']);
    assert.equal(p.rank, 1);
    assert.equal(p.rankTotal, 1);
    assert.equal(p.position, 1, 'the scaled position is the recorded score input');
  });

  it('is idempotent', () => {
    const scan = storedScan();
    normalizeScansInPlace([scan], 'pipedrive');
    const once = JSON.stringify(scan);
    normalizeScansInPlace([scan], 'pipedrive');
    assert.equal(JSON.stringify(scan), once);
  });

  it('the competitor table built from it has no Gmail, Zoom or Zapier', () => {
    const scan = storedScan();
    normalizeScansInPlace([scan], 'pipedrive');
    const view = buildEffectiveScan([scan], new Set(['p-what-is']), 'pipedrive', []);
    const names = view.competitorResults.filter((c) => !c.isOwn).map((c) => c.name);
    assert.deepEqual(names, []);
  });

  it('a stored place that is still right is left as is (3rd of 3 stays)', () => {
    const scan = storedScan();
    const p = scan.results[0].platforms[0];
    p.aiResponse = 'HubSpot and Zoho lead the market. Pipedrive is a sales-first CRM.';
    p.brandRanking = [
      { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'Zoho', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 1 },
    ];
    p.rank = 3;
    p.rankTotal = 3;
    normalizeScansInPlace([scan], 'pipedrive');
    assert.equal(p.rank, 3);
    assert.equal(p.rankTotal, 3);
  });

  it('an unmentioned answer keeps no place', () => {
    const scan = storedScan();
    const p = scan.results[0].platforms[0];
    p.mentioned = false;
    p.rank = null;
    p.rankTotal = null;
    normalizeScansInPlace([scan], 'pipedrive');
    assert.equal(p.rank, null);
    assert.equal(p.rankTotal, null);
  });
});
