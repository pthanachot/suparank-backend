'use strict';
/**
 * QA retest 3 (AI Tracker, 7 Dec 2026), lane A: measurement.
 *  - T3: integration partners and review sites are not competitors.
 *  - T15: every competitor is kept (Microsoft Dynamics 365, cap 100).
 *  - T4: one name per brand on read (normalizePlatformBrands, brandNameResolver).
 *  - T6: ownSubjectOnly when the answer names the brand only as the subject.
 *  - R1: rank / rankTotal, the real place in the answer ("3rd of 5").
 * Pure functions on the report's own sentences; runScan with stubbed engines.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const engine = require('../../src/services/aiTrackerScanEngine');
const view = require('../../src/services/aiTrackerView');
const AiTrackerScan = require('../../src/models/AiTrackerScan');

const { isNonCompetitorBrand, ownMentionStats, rankByAnswerText, aggregateCompetitors, deduplicateBrands, canonicalBrandName } = engine;
const { parseAnalyzerOutput } = engine.__test;
const { normalizePlatformBrands, normalizeScansInPlace, remeasurePlatform, brandNameResolver, brandDisplayName } = view;

// The report's ChatGPT answer to "what is Pipedrive" (T3).
const CHATGPT_WHAT_IS = 'Pipedrive is a sales CRM built around a visual pipeline. '
  + 'It offers integrations with applications like Gmail, Zoom, and Zapier. '
  + 'It is often compared with HubSpot and Salesforce.';
// The report's Perplexity answer to "best CRM software for sales teams" (T15).
const PERPLEXITY_BEST_CRM = '| Best for | CRM |\n|---|---|\n| Small teams | HubSpot Sales Hub |\n| Pipeline-driven teams | Pipedrive |\n'
  + '| Enterprise | Salesforce Sales Cloud |\n\n'
  + '- **Best for Microsoft-centric organizations:** Microsoft Dynamics 365 Sales, which integrates natively with Outlook and Teams.\n'
  + '- **Best for Google Workspace users:** Copper, which syncs with Gmail and Google Calendar.';
// The report's "best Pipedrive alternatives" answer (T6).
const ALTERNATIVES = 'Looking for alternatives to Pipedrive? Here are the strongest options:\n\n'
  + '1. **HubSpot CRM**: free core CRM.\n2. **Zoho CRM**: affordable.\n3. **Salesforce**: enterprise standard.\n\n'
  + 'If you are switching from Pipedrive, HubSpot is the easiest move.';

const analyzerJson = (brands, sentiment = null) => JSON.stringify({ brands, citationUrls: [], sentiment });

describe('T3: integration partners and review sites are not competitors', () => {
  it('the report sentence: Gmail, Zoom and Zapier are integrations; HubSpot and Salesforce are options', () => {
    for (const n of ['Gmail', 'Zoom', 'Zapier']) assert.equal(isNonCompetitorBrand(n, CHATGPT_WHAT_IS), true, n);
    for (const n of ['HubSpot', 'Salesforce']) assert.equal(isNonCompetitorBrand(n, CHATGPT_WHAT_IS), false, n);
  });

  it('review aggregators always, with or without the answer text', () => {
    for (const n of ['G2', 'Capterra', 'GetApp', 'Software Advice', 'TrustRadius']) {
      assert.equal(isNonCompetitorBrand(n, null), true, n);
    }
    assert.equal(isNonCompetitorBrand('HubSpot', null), false);
    // A review-site monitor competes with review sites.
    assert.equal(isNonCompetitorBrand('Capterra', null, { ownBrand: 'g2' }), false);
  });

  it('press and media sites only where the answer names them as a source (review round #3)', () => {
    assert.equal(isNonCompetitorBrand('TechRadar', 'According to TechRadar, Pipedrive is easy to learn.'), true);
    assert.equal(isNonCompetitorBrand('Reddit', 'Many Reddit users recommend Attio.'), true);
    assert.equal(isNonCompetitorBrand('TechRadar', 'Pipedrive is a CRM.\n\nSources: TechRadar, G2.'), true);
    assert.equal(isNonCompetitorBrand('YouTube', 'It turns PDFs and YouTube videos into quizzes.'), true);
    assert.equal(isNonCompetitorBrand('Forbes Advisor', 'Pipedrive is a CRM.'), true, 'named only in a link: a citation');
    // Named as an option they stay: publisher, marketplace and media monitors keep their rivals.
    assert.equal(isNonCompetitorBrand('NerdWallet', 'For free credit scores, Credit Karma and NerdWallet are both popular.', { ownBrand: 'creditkarma' }), false);
    assert.equal(isNonCompetitorBrand('TechCrunch', 'For tech news, The Verge, TechCrunch and CNET lead.', { ownBrand: 'engadget' }), false);
    assert.equal(isNonCompetitorBrand('YouTube', 'For video hosting, YouTube is the default; Wistia suits marketing teams.', { ownBrand: 'vimeo' }), false);
    assert.equal(isNonCompetitorBrand('Medium', 'For writers, Medium and Ghost are popular alternatives to Substack.', { ownBrand: 'substack' }), false);
    assert.equal(isNonCompetitorBrand('YouTube', 'Best video hosts:\n1. **YouTube**: free, huge reach.\n2. **Vimeo**: no ads.'), false);
    // Without the text, press names are judged only for a list analysed before the per-answer rule.
    assert.equal(isNonCompetitorBrand('TechRadar', null), false);
    assert.equal(engine.isSourceSiteName('TechRadar'), true);
    assert.equal(engine.isSourceSiteName('YouTube'), false);
  });

  // Lead decision (review #6): the analyzer prompt stays exactly as in
  // production; a prompt change could not be checked against the live model.
  // Integration partners and review aggregators are dropped by the tested
  // post-filters on the answer text (rankByAnswerText), not by the prompt.
  it('the analyzer prompt is production\'s: brands discussed, sources only when only a source (review rounds #3, #6)', () => {
    const prompt = engine.__test.buildAnalyzerPrompt('x', 'best CRM', 'pipedrive', 'pipedrive.com');
    assert.match(prompt, /the response recommends, compares or discusses/);
    assert.match(prompt, /Include ONLY brands relevant to the topic/);
    assert.match(prompt, /directories or marketplaces that only appear as a source or citation/);
    assert.doesNotMatch(prompt, /SAME category/);
    assert.doesNotMatch(prompt, /ONLY as an integration/);
  });

  it('review round #1: only the integration cue\'s OBJECT LIST is integrations; a verb ends it', () => {
    const keep = [
      ['pipedrive', ['HubSpot', 'Streak', 'Copper'], 'The best CRMs that integrate with Gmail are HubSpot, Streak and Copper. Pipedrive also offers a Gmail add-on.'],
      ['asana', ['ClickUp', 'Notion', 'Monday.com', 'Trello'], 'Tools that integrate with Slack include ClickUp, Notion, Monday.com and Trello.'],
      ['semrush', ['Ahrefs', 'Moz Pro', 'SE Ranking'], 'Agencies that work with many clients usually pick Ahrefs, Moz Pro or SE Ranking.'],
      ['mailchimp', ['Klaviyo', 'Omnisend'], 'For email marketing that integrates with Shopify, consider Klaviyo or Omnisend.'],
      ['pipedrive', ['Microsoft Dynamics 365'], 'Larger teams that work with Microsoft tools often choose Microsoft Dynamics 365.'],
      ['pipedrive', ['Monday.com'], 'For teams that sync with Outlook, Monday.com and Zoho CRM are worth a look.'],
      ['zapier', ['IFTTT', 'Make'], 'Automation tools that connect to Gmail include IFTTT and Make.'],
    ];
    for (const [own, names, text] of keep) {
      for (const n of names) assert.equal(isNonCompetitorBrand(n, text, { ownBrand: own }), false, `${n} in "${text}"`);
    }
    // The cue's own object stays an integration.
    assert.equal(isNonCompetitorBrand('Gmail', keep[0][2], { ownBrand: 'pipedrive' }), true);
    assert.equal(isNonCompetitorBrand('Slack', keep[1][2], { ownBrand: 'asana' }), true);
    assert.equal(isNonCompetitorBrand('Shopify', keep[3][2], { ownBrand: 'mailchimp' }), true);
    // rankByAnswerText no longer leaves Pipedrive "1st of 1".
    const ranked = rankByAnswerText(['HubSpot', 'Streak', 'Copper', 'Pipedrive', 'Gmail'].map((n) => ({ brandName: n, isTargetBrand: n === 'Pipedrive', mentionCount: 1 })), keep[0][2], 'pipedrive');
    assert.deepEqual(ranked.map((b) => b.brandName), ['HubSpot', 'Streak', 'Copper', 'Pipedrive']);
  });

  it('review round #1: a new scan stores what it dropped and why (excludedBrands)', () => {
    const out = parseAnalyzerOutput(analyzerJson([
      { name: 'Pipedrive', mentions: 3 }, { name: 'Gmail', mentions: 1 }, { name: 'Zoom', mentions: 1 },
      { name: 'Zapier', mentions: 1 }, { name: 'HubSpot', mentions: 1 }, { name: 'G2', mentions: 1 },
    ]), 'pipedrive', 'pipedrive.com', CHATGPT_WHAT_IS);
    assert.deepEqual(out.excludedBrands, [
      { name: 'G2', reason: 'publisher' }, { name: 'Gmail', reason: 'integration' },
      { name: 'Zoom', reason: 'integration' }, { name: 'Zapier', reason: 'integration' },
    ]);
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      assert.deepEqual(engine._fallbackAnalysis(CHATGPT_WHAT_IS, 'pipedrive', 'pipedrive.com').excludedBrands, []);
    } finally {
      console.warn = origWarn;
    }
  });

  it('other answer shapes: an integrations heading, an integrations column, "X integrations"', () => {
    const heading = 'Pipedrive is a CRM.\n\n### Integrations\n- Gmail\n- Slack\n\n### Alternatives\n- HubSpot';
    assert.equal(isNonCompetitorBrand('Slack', heading), true);
    assert.equal(isNonCompetitorBrand('HubSpot', heading), false);
    const table = '| CRM | Best for | Key integrations |\n|---|---|---|\n| HubSpot | SMBs | Gmail, Outlook |\n| Pipedrive | Pipelines | Zapier |';
    assert.equal(isNonCompetitorBrand('Outlook', table), true);
    assert.equal(isNonCompetitorBrand('HubSpot', table), false);
    assert.equal(isNonCompetitorBrand('Outlook', 'Copper offers native Gmail and Outlook integrations.'), true);
  });

  it('keeps options that merely sit near integration words', () => {
    assert.equal(isNonCompetitorBrand('HubSpot', 'Pipedrive integrates with more apps than HubSpot.'), false);
    assert.equal(isNonCompetitorBrand('HubSpot', 'Popular CRM apps like HubSpot and Zoho lead the market.'), false);
    assert.equal(isNonCompetitorBrand('HubSpot', 'Best for integrated sales and marketing: HubSpot.'), false);
    assert.equal(isNonCompetitorBrand('HubSpot', '## CRMs that integrate with Gmail\n1. HubSpot\n2. Pipedrive'), false);
    assert.equal(isNonCompetitorBrand('HubSpot', 'Pipedrive syncs with Gmail, and HubSpot offers a free plan.'), false);
  });

  it('parseAnalyzerOutput drops them from a new scan (the analyzer listed all of them)', () => {
    const out = parseAnalyzerOutput(analyzerJson([
      { name: 'Pipedrive', mentions: 3 }, { name: 'Gmail', mentions: 1 }, { name: 'Zoom', mentions: 1 },
      { name: 'Zapier', mentions: 1 }, { name: 'HubSpot', mentions: 1 }, { name: 'Salesforce', mentions: 1 },
    ], { label: 'positive', score: 80 }), 'pipedrive', 'pipedrive.com', CHATGPT_WHAT_IS);
    assert.deepEqual(out.brandRanking.map((b) => b.brandName), ['Pipedrive', 'HubSpot', 'Salesforce']);
  });

  it('without answer text the review aggregators still go (name list)', () => {
    const out = parseAnalyzerOutput(analyzerJson(['HubSpot', 'G2', 'Pipedrive']), 'pipedrive', 'pipedrive.com');
    assert.deepEqual(out.brandRanking.map((b) => b.brandName), ['HubSpot', 'Pipedrive']);
  });
});

describe('T15: every competitor is kept', () => {
  it('Microsoft Dynamics 365 Sales survives the canonical name and the text placement', () => {
    assert.equal(canonicalBrandName('Microsoft Dynamics 365 Sales'), 'Microsoft Dynamics 365');
    const out = parseAnalyzerOutput(analyzerJson([
      { name: 'HubSpot Sales Hub', mentions: 1 }, { name: 'Pipedrive', mentions: 1 }, { name: 'Salesforce Sales Cloud', mentions: 1 },
      { name: 'Microsoft Dynamics 365 Sales', mentions: 1 }, { name: 'Outlook', mentions: 1 }, { name: 'Microsoft Teams', mentions: 1 },
      { name: 'Copper', mentions: 1 }, { name: 'Gmail', mentions: 1 }, { name: 'Google Calendar', mentions: 1 },
    ]), 'pipedrive', 'pipedrive.com', PERPLEXITY_BEST_CRM);
    assert.deepEqual(out.brandRanking.map((b) => b.brandName), ['HubSpot', 'Pipedrive', 'Salesforce', 'Microsoft Dynamics 365', 'Copper']);
  });

  it('aggregateCompetitors returns more than 20 competitors', () => {
    const ranking = [{ brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 1 }];
    for (let i = 0; i < 30; i++) ranking.push({ brandName: `Brand${String.fromCharCode(65 + (i % 26))}${i}`, isTargetBrand: false, mentionCount: 30 - i });
    const { competitorResults } = aggregateCompetitors([{ platforms: [{ platformId: 'chatgpt', brandRanking: ranking }] }], 'pipedrive');
    assert.equal(competitorResults.length, 31); // own row + 30
  });
});

describe('T4: one name per brand on read', () => {
  const stored = () => ({
    platformId: 'perplexity', mentioned: true, error: false, aiResponse: CHATGPT_WHAT_IS,
    brandRanking: [
      { brandName: 'HubSpot CRM', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 2 },
      { brandName: 'HubSpot Sales Hub', isTargetBrand: false, mentionCount: 2 },
      { brandName: 'TechRadar', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'Zapier', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'Salesforce Sales Cloud', isTargetBrand: false, mentionCount: 1 },
    ],
  });

  it('normalizePlatformBrands merges, canonicalises, drops non-competitors, keeps the target, mutates nothing', () => {
    const plat = stored();
    const snapshot = JSON.stringify(plat);
    const out = normalizePlatformBrands(plat, 'pipedrive');
    assert.deepEqual(out.map((b) => [b.brandName, b.isTargetBrand, b.mentionCount]), [
      ['HubSpot', false, 3], ['Pipedrive', true, 2], ['Salesforce', false, 1],
    ]);
    assert.equal(JSON.stringify(plat), snapshot);
  });

  it('brandNameResolver maps every spelling onto the table name', () => {
    const resolve = brandNameResolver(['HubSpot', 'Zoho', 'monday.com', 'Salesforce']);
    assert.deepEqual(
      ['HubSpot Sales Hub', 'Zoho CRM', 'monday', 'monday CRM', 'Salesforce Sales Cloud', 'Attio'].map(resolve),
      ['HubSpot', 'Zoho', 'monday.com', 'monday.com', 'Salesforce', 'Attio'],
    );
  });

  it('a capitalised spelling wins: aggregateCompetitors, deduplicateBrands, brandDisplayName', () => {
    const results = [
      { platforms: [{ platformId: 'chatgpt', brandRanking: [{ brandName: 'monday', isTargetBrand: false, mentionCount: 3 }] }] },
      { platforms: [{ platformId: 'perplexity', brandRanking: [{ brandName: 'Monday', isTargetBrand: false, mentionCount: 1 }] }] },
    ];
    assert.equal(aggregateCompetitors(results, 'pipedrive').competitorResults[1].name, 'Monday');
    assert.equal(deduplicateBrands([{ name: 'pipedrive', mentionCount: 5 }, { name: 'Pipedrive', mentionCount: 1 }])[0].name, 'Pipedrive');
    const own = (n) => ({ platforms: [{ platformId: 'chatgpt', brandRanking: [{ brandName: n, isTargetBrand: true, mentionCount: 1 }] }] });
    assert.equal(brandDisplayName([own('pipedrive'), own('Pipedrive')], 'pipedrive.com'), 'Pipedrive');
  });

  it('rankByAnswerText names the own brand with its capitalised spelling', () => {
    const out = rankByAnswerText([], 'See pipedrive.com for pricing. Pipedrive is a CRM.', 'pipedrive');
    assert.equal(out[0].brandName, 'Pipedrive');
  });
});

describe('T6: own brand only as the subject', () => {
  it('ownMentionStats counts prose occurrences and the ones that count', () => {
    assert.deepEqual(ownMentionStats(ALTERNATIVES, ['pipedrive']), { raw: 2, counted: 0 });
    assert.deepEqual(ownMentionStats(CHATGPT_WHAT_IS, 'pipedrive'), { raw: 1, counted: 1 });
  });

  it('a new scan stores ownSubjectOnly; a normal answer and the fallback do not', () => {
    const subject = parseAnalyzerOutput(analyzerJson([{ name: 'Pipedrive', mentions: 2 }, { name: 'HubSpot CRM', mentions: 2 }, { name: 'Zoho CRM', mentions: 1 }, { name: 'Salesforce', mentions: 1 }]), 'pipedrive', 'pipedrive.com', ALTERNATIVES);
    assert.equal(subject.mentioned, false);
    assert.equal(subject.ownSubjectOnly, true);
    const normal = parseAnalyzerOutput(analyzerJson(['Pipedrive', 'HubSpot']), 'pipedrive', 'pipedrive.com', CHATGPT_WHAT_IS);
    assert.equal(normal.ownSubjectOnly, false);
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      assert.equal(engine._fallbackAnalysis(ALTERNATIVES, 'pipedrive', 'pipedrive.com').ownSubjectOnly, false);
    } finally {
      console.warn = origWarn;
    }
  });

  it('normalizeScansInPlace derives it on a stored answer (older scan), once per scan object, idempotent', () => {
    const plat = { platformId: 'chatgpt', mentioned: false, error: false, aiResponse: ALTERNATIVES, brandRanking: [
      { brandName: 'HubSpot CRM', isTargetBrand: false, mentionCount: 2 }, { brandName: 'Zoho CRM', isTargetBrand: false, mentionCount: 1 },
    ] };
    const scan = { results: [{ promptId: 'p', platforms: [plat] }] };
    normalizeScansInPlace([scan, scan], 'pipedrive');
    assert.equal(plat.ownSubjectOnly, true);
    assert.equal(plat.rank, null);
    assert.deepEqual(plat.brandRanking.map((b) => b.brandName), ['HubSpot', 'Zoho']);
    const once = JSON.stringify(scan);
    normalizeScansInPlace([scan], 'pipedrive');
    assert.equal(JSON.stringify(scan), once);
  });

  it('remeasurePlatform: an older count of the subject-only brand is not a mention under the current rule', () => {
    const old = { platformId: 'chatgpt', mentioned: true, error: false, rankMethod: null, aiResponse: ALTERNATIVES, brandRanking: [
      { brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 2 }, { brandName: 'HubSpot CRM', isTargetBrand: false, mentionCount: 2 },
    ] };
    const r = remeasurePlatform(old, 'pipedrive');
    assert.equal(r.mentioned, false);
    assert.equal(r.rank, null);
    assert.deepEqual(r.brandRanking.map((b) => b.brandName), ['HubSpot']);
    assert.equal(old.brandRanking.length, 2, 'stored result untouched');
    assert.equal(remeasurePlatform({ ...old, aiResponse: '' }, 'pipedrive'), null);
    assert.equal(remeasurePlatform({ ...old, analysisDegraded: true }, 'pipedrive'), null);
  });
});

describe('R1: the real rank', () => {
  it('a new scan stores rank and rankTotal next to the scaled position', () => {
    const out = parseAnalyzerOutput(analyzerJson([
      { name: 'HubSpot Sales Hub', mentions: 1 }, { name: 'Pipedrive', mentions: 1 }, { name: 'Salesforce Sales Cloud', mentions: 1 },
      { name: 'Microsoft Dynamics 365 Sales', mentions: 1 }, { name: 'Copper', mentions: 1 },
    ]), 'pipedrive', 'pipedrive.com', PERPLEXITY_BEST_CRM);
    assert.equal(out.rank, 2);
    assert.equal(out.rankTotal, 5);
    assert.equal(out.position, 3); // computePosition(2, 5), unchanged
    const none = parseAnalyzerOutput(analyzerJson(['HubSpot']), 'pipedrive', 'pipedrive.com', 'HubSpot is a CRM.');
    assert.equal(none.rank, null);
    assert.equal(none.rankTotal, null);
  });

  it('an older stored result gets rank from its brandRanking; a stored rank is kept; degraded has none', () => {
    const old = { platformId: 'chatgpt', mentioned: true, error: false, position: 6, brandRanking: [
      { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 1 }, { brandName: 'Zoho', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 1 }, { brandName: 'Close', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'Attio', isTargetBrand: false, mentionCount: 1 },
    ] };
    const kept = { ...old, rank: 1, rankTotal: 4 };
    const degraded = { platformId: 'gemini', mentioned: true, error: false, analysisDegraded: true, brandRanking: [] };
    normalizeScansInPlace([{ results: [{ platforms: [old, kept, degraded] }] }], 'pipedrive');
    assert.deepEqual([old.rank, old.rankTotal], [3, 5]); // "3rd of 5", stored as position 6
    assert.deepEqual([kept.rank, kept.rankTotal], [1, 4]);
    assert.deepEqual([degraded.rank, degraded.rankTotal], [null, null]);
  });
});

describe('storage: runScan and the scan model', () => {
  it('runScan copies rank, rankTotal and ownSubjectOnly onto the platform result', async () => {
    const env = {};
    for (const k of ['CHATGPT_API_KEY', 'PERPLEXITY_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY']) env[k] = process.env[k];
    Object.assign(process.env, { CHATGPT_API_KEY: '', PERPLEXITY_API_KEY: '', ANTHROPIC_API_KEY: '', GEMINI_API_KEY: 'test', OPENROUTER_API_KEY: 'test' });
    const origFetch = global.fetch;
    const origWarn = console.warn;
    const origLog = console.log;
    console.warn = () => {};
    console.log = () => {};
    const jsonRes = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => '', headers: { get: () => null } });
    global.fetch = async (url) => {
      const u = String(url);
      if (u.includes('generativelanguage')) {
        return jsonRes({ candidates: [{ content: { parts: [{ text: PERPLEXITY_BEST_CRM }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } });
      }
      if (u.includes('openrouter.ai')) {
        return jsonRes({
          model: 'moonshotai/kimi-k2-0905',
          choices: [{ message: { content: analyzerJson([{ name: 'HubSpot Sales Hub', mentions: 1 }, { name: 'Pipedrive', mentions: 1 }, { name: 'Gmail', mentions: 1 }, { name: 'Microsoft Dynamics 365 Sales', mentions: 1 }], { label: 'positive', score: 80 }) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      }
      throw new Error(`unexpected fetch in test: ${u}`);
    };
    try {
      const out = await engine.runScan({ domain: 'pipedrive.com', defaultModels: ['gemini'] }, [{ _id: 'p1', prompt: 'best CRM software for sales teams' }], [], async () => {}, undefined);
      const pr = out.results[0].platforms[0];
      assert.deepEqual(pr.brandRanking.map((b) => b.brandName), ['HubSpot', 'Pipedrive', 'Microsoft Dynamics 365']);
      assert.deepEqual([pr.rank, pr.rankTotal, pr.ownSubjectOnly], [2, 3, false]);
      assert.deepEqual(out.competitorResults.map((c) => c.name), ['pipedrive', 'HubSpot', 'Microsoft Dynamics 365']);
    } finally {
      global.fetch = origFetch;
      console.warn = origWarn;
      console.log = origLog;
      for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  it('the scan model keeps rank, rankTotal, ownSubjectOnly and the recorded metrics', () => {
    const doc = new AiTrackerScan({
      trackerId: new mongoose.Types.ObjectId(),
      recorded: { visibility: 61, mentionRate: 80, averagePosition: 2.5, promptCount: 5, pausedCount: 0 },
      results: [{ promptId: new mongoose.Types.ObjectId(), prompt: 'q', platforms: [
        { platformId: 'perplexity', rank: 2, rankTotal: 8, ownSubjectOnly: false },
        { platformId: 'chatgpt', ownSubjectOnly: true },
      ] }],
    }).toObject();
    const [a, b] = doc.results[0].platforms;
    assert.deepEqual([a.rank, a.rankTotal, a.ownSubjectOnly], [2, 8, false]);
    assert.deepEqual([b.rank, b.rankTotal, b.ownSubjectOnly], [null, null, true]);
    assert.equal(doc.recorded.visibility, 61);
    assert.equal(doc.recorded.averagePosition, 2.5);
    const legacy = new AiTrackerScan({ trackerId: new mongoose.Types.ObjectId() }).toObject();
    assert.equal(legacy.recorded, undefined);
  });
});

describe('review round: read-time fixes', () => {
  it('#5 legacy stored totals lose review sites also when a competitor is hidden', () => {
    const scans = [{ completedAt: new Date('2026-12-05T10:00:00Z'), results: [{ promptId: 'p', platforms: [{ platformId: 'chatgpt', mentioned: true }] }] }];
    const legacy = [{ name: 'pipedrive', isOwn: true }, { name: 'TechRadar', isOwn: false }, { name: 'HubSpot', isOwn: false }, { name: 'Zoho', isOwn: false }];
    const out = view.buildEffectiveScan(scans, new Set(['p']), 'pipedrive', ['Zoho'], { legacyCompetitors: legacy });
    assert.deepEqual(out.competitorResults.map((c) => c.name), ['pipedrive', 'HubSpot']);
  });

  it('#11 a name seen only in lower case gets a capital first letter; a dotted one stays', () => {
    const plat = { platformId: 'chatgpt', mentioned: true, error: false, excludedBrands: [], brandRanking: [
      { brandName: 'zoho crm', isTargetBrand: false, mentionCount: 1 }, { brandName: 'monday.com', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'pipedrive', isTargetBrand: true, mentionCount: 1 },
    ] };
    // Retest 4 (R4): the target entry is display-cased too ("pipedrive" → "Pipedrive").
    assert.deepEqual(normalizePlatformBrands(plat, 'pipedrive').map((b) => b.brandName), ['Zoho', 'monday.com', 'Pipedrive']);
    assert.equal(brandNameResolver(['HubSpot'])('zoho crm'), 'Zoho');
  });

  it('a list analysed under the per-answer rule keeps a press rival without its text; an older list does not', () => {
    const list = () => [{ brandName: 'NerdWallet', isTargetBrand: false, mentionCount: 2 }, { brandName: 'Credit Karma', isTargetBrand: true, mentionCount: 1 }];
    assert.deepEqual(normalizePlatformBrands({ excludedBrands: [], brandRanking: list() }, 'creditkarma').map((b) => b.brandName), ['NerdWallet', 'Credit Karma']);
    assert.deepEqual(normalizePlatformBrands({ brandRanking: list() }, 'creditkarma').map((b) => b.brandName), ['Credit Karma']);
  });

  it('the scan model keeps excludedBrands; older documents have none', () => {
    const doc = new AiTrackerScan({
      trackerId: new mongoose.Types.ObjectId(),
      results: [{ promptId: new mongoose.Types.ObjectId(), prompt: 'q', platforms: [
        { platformId: 'chatgpt', excludedBrands: [{ name: 'Gmail', reason: 'integration' }] },
        { platformId: 'perplexity' },
      ] }],
    }).toObject();
    assert.deepEqual(doc.results[0].platforms[0].excludedBrands, [{ name: 'Gmail', reason: 'integration' }]);
    assert.equal(doc.results[0].platforms[1].excludedBrands, undefined);
  });
});
