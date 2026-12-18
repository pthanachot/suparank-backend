'use strict';
/**
 * Google AI Overviews + AI Mode port (gsport, SPEC T3): the "no AI answer"
 * state at the sites that exist on main only (score v2 helpers, action items,
 * prompt rules, citations, recorded metrics, monitor cards, trend gap flags,
 * report builder v2 baselines, report engine lists), the two performance traps
 * (legacySubjectOnlyScanIds re-reads, crossesRuleChange), availability
 * (PLATFORM_UNAVAILABLE, the default pick), the smoke probe kill switch and the
 * invariant "a noAnswer result never lowers any metric".
 * Pure: lean objects through the real functions, no DB, no vendor call.
 */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const vis = require('../../src/services/aiTrackerVisibility');
const engines = require('../../src/config/aiTrackerEngines');
const actionItems = require('../../src/services/aiTrackerActionItems');
const promptRules = require('../../src/services/aiTrackerPromptRules');
const { ownCitationTotals } = require('../../src/services/aiTrackerCitations');
const view = require('../../src/services/aiTrackerView');
const scanEngine = require('../../src/services/aiTrackerScanEngine');
const report = require('../../src/services/reportService');
const scanRows = require('../../src/utils/scanEmailRows');
const { __test: ctl } = require('../../src/controllers/aiTrackerController');
const { PROBES, probeSkipReason } = require('../../scripts/smokeVendors');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');

const plat = (platformId, over = {}) => ({
  platformId, mentioned: false, cited: false, error: false, position: null, citedUrls: [], brandRanking: [], ...over,
});
const named = (platformId, over = {}) => plat(platformId, {
  mentioned: true, position: 1, rank: 1, rankTotal: 2, rankMethod: 'text-order',
  brandRanking: [{ brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 1 }, { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 1 }],
  ...over,
});
const missed = (platformId, over = {}) => plat(platformId, {
  rankMethod: 'text-order', ownSubjectOnly: false,
  brandRanking: [{ brandName: 'HubSpot', isTargetBrand: false, mentionCount: 2 }],
  ...over,
});
// What runScan writes for "Google showed no AI answer" (port: the measured
// fields as "measured, nothing found").
const noAns = (platformId = 'ai_overview') => plat(platformId, {
  noAnswer: true, ownSubjectOnly: false, rank: null, rankTotal: null, excludedBrands: [], aiResponse: '',
  modelVariant: platformId === 'ai_mode' ? 'dataforseo-ai-mode' : 'dataforseo-ai-overview',
});

const P1 = 'eeeeeeeeeeeeeeeeeeeeeee1';
const P2 = 'eeeeeeeeeeeeeeeeeeeeeee2';
const P3 = 'eeeeeeeeeeeeeeeeeeeeeee3';
const DOMAIN = 'pipedrive.com';

function fixtureResults() {
  return [
    { promptId: P1, prompt: 'what is the best crm', platforms: [named('chatgpt', { cited: true, citedUrls: ['https://pipedrive.com/en/crm'] }), missed('perplexity')] },
    { promptId: P2, prompt: 'crm for sales teams', platforms: [named('chatgpt'), named('perplexity', { cited: true, citedUrls: ['https://www.pipedrive.com/'] })] },
    { promptId: P3, prompt: 'crm for small business', platforms: [missed('chatgpt'), missed('perplexity')] },
  ];
}
const withNoAnswer = (results) => results.map((r) => ({ ...r, platforms: [...r.platforms, noAns('ai_overview'), noAns('ai_mode')] }));

// ─── Engine list (K9) ───────────────────────────────────────────────────

describe('config/aiTrackerEngines (K9)', () => {
  afterEach(() => {
    delete process.env.TRACKER_GOOGLE_LOCATION_CODE;
    delete process.env.TRACKER_GOOGLE_LANGUAGE_CODE;
    delete process.env.TRACKER_GOOGLE_ENGINES;
  });

  it('six ids in the contract order, Google ids, names and full names', () => {
    assert.deepEqual([...engines.PLATFORM_IDS], ['chatgpt', 'gemini', 'claude', 'perplexity', 'ai_overview', 'ai_mode']);
    assert.deepEqual([...engines.GOOGLE_PLATFORM_IDS], ['ai_overview', 'ai_mode']);
    assert.equal(engines.platformName('ai_overview'), 'AI Overviews');
    assert.equal(engines.platformFullName('ai_mode'), 'Google AI Mode');
    assert.equal(engines.platformFullName('chatgpt'), 'ChatGPT');
    assert.equal(engines.platformName('grok'), 'grok');
  });

  it('googleMarket: US English by default, env override, a bad code falls back', () => {
    assert.deepEqual(engines.googleMarket(), { locationCode: 2840, languageCode: 'en', label: 'United States, English', country: 'US' });
    process.env.TRACKER_GOOGLE_LOCATION_CODE = '2826';
    process.env.TRACKER_GOOGLE_LANGUAGE_CODE = 'en';
    // Review fix: a known country reads by name ("Germany, German" style).
    assert.equal(engines.googleMarket().label, 'United Kingdom, English');
    process.env.TRACKER_GOOGLE_LOCATION_CODE = '2276';
    process.env.TRACKER_GOOGLE_LANGUAGE_CODE = 'de';
    assert.deepEqual(engines.googleMarket(), { locationCode: 2276, languageCode: 'de', label: 'Germany, German', country: 'DE' });
    // A language outside the list keeps its code; a location outside the
    // country list keeps the raw codes.
    process.env.TRACKER_GOOGLE_LANGUAGE_CODE = 'xx';
    assert.equal(engines.googleMarket().label, 'Germany, xx');
    process.env.TRACKER_GOOGLE_LOCATION_CODE = '9999999';
    process.env.TRACKER_GOOGLE_LANGUAGE_CODE = 'en';
    assert.deepEqual(engines.googleMarket(), { locationCode: 9999999, languageCode: 'en', label: 'location 9999999, en', country: null });
    process.env.TRACKER_GOOGLE_LOCATION_CODE = '-5';
    assert.equal(engines.googleMarket().locationCode, 2840);
    // The scan engine re-exports the same function.
    assert.equal(scanEngine.googleMarket, engines.googleMarket);
  });

  it('googleMarket(tracker): the monitor country (D9) wins over the env default', () => {
    process.env.TRACKER_GOOGLE_LOCATION_CODE = '2826';
    assert.deepEqual(engines.googleMarket({ googleCountry: 'de' }), { locationCode: 2276, languageCode: 'de', label: 'Germany, German', country: 'DE' });
    assert.equal(engines.googleMarket({ googleCountry: 'TH' }).label, 'Thailand, Thai');
    // Unknown or absent: the server default.
    assert.equal(engines.googleMarket({ googleCountry: 'XX' }).locationCode, 2826);
    assert.equal(engines.googleMarket({ googleCountry: null }).locationCode, 2826);
    assert.equal(engines.googleCountryOf(' gb '), 'GB');
    assert.equal(engines.googleCountryOf('Germany'), '');
  });

  it('the kill switch reads off / false / 0, nothing else', () => {
    for (const v of ['off', 'OFF', 'false', '0', ' off ']) {
      process.env.TRACKER_GOOGLE_ENGINES = v;
      assert.equal(engines.googleEnginesSwitchedOff(), true, v);
    }
    for (const v of ['', 'on', '1', 'true']) {
      process.env.TRACKER_GOOGLE_ENGINES = v;
      assert.equal(engines.googleEnginesSwitchedOff(), false, v);
    }
  });

  it('the prompt schema accepts the Google ids and defaults to all six', () => {
    const doc = new AiTrackerPrompt({ trackerId: '64b000000000000000000001', prompt: 'x', models: ['ai_overview', 'ai_mode'] });
    assert.equal(doc.validateSync(), undefined);
    assert.deepEqual([...new AiTrackerPrompt({ trackerId: '64b000000000000000000001', prompt: 'y' }).models], [...engines.PLATFORM_IDS]);
  });

  it('the recorded block keeps the no-answer reason', () => {
    const scan = new AiTrackerScan({
      trackerId: '64b000000000000000000001', status: 'ready',
      recorded: { visibility: null, notScoredReason: 'no_answer', noAnswerPromptCount: 2, scoreVersion: 2 },
    });
    assert.equal(scan.recorded.notScoredReason, 'no_answer');
    assert.equal(scan.recorded.noAnswerPromptCount, 2);
  });
});

// ─── Score v2 helpers ───────────────────────────────────────────────────

describe('score v2 helpers: noAnswer is its own reason', () => {
  it('isMeasured / isScorableAnswer leave a noAnswer out', () => {
    assert.equal(vis.isMeasured(noAns()), false);
    assert.equal(vis.isMeasured(plat('chatgpt', { error: true })), false);
    assert.equal(vis.isMeasured(plat('chatgpt')), true);
    assert.equal(vis.isMeasured(null), false);
    assert.equal(vis.isScorableAnswer(noAns()), false);
  });

  it('a noAnswer-only prompt is "No AI answer", never "Not scored (subject)"', () => {
    const platforms = [noAns('ai_overview'), noAns('ai_mode')];
    assert.equal(vis.promptVisibility(platforms), null);
    assert.equal(vis.allAnswersSubjectOnly(platforms), false);
    assert.equal(vis.allAnswersNoAnswer(platforms), true);
    assert.equal(vis.promptNullReason(platforms), 'no_answer');
    // noAnswer plus an error is still "No AI answer".
    assert.equal(vis.promptNullReason([noAns(), plat('chatgpt', { error: true })]), 'no_answer');
    // Every engine errored: no reason (nothing was delivered).
    assert.equal(vis.promptNullReason([plat('chatgpt', { error: true })]), null);
  });

  it('a subject-only answer next to a noAnswer stays "Not scored"', () => {
    const platforms = [plat('chatgpt', { ownSubjectOnly: true }), noAns()];
    assert.equal(vis.allAnswersSubjectOnly(platforms), true);
    assert.equal(vis.promptNullReason(platforms), 'subject');
  });

  it('averagePromptVisibility counts noAnswer apart and leaves it out of the score', () => {
    const results = [
      { platforms: [named('chatgpt', { cited: true }), noAns()] },
      { platforms: [noAns(), noAns('ai_mode')] },
      { platforms: [plat('chatgpt', { ownSubjectOnly: true })] },
    ];
    const avg = vis.averagePromptVisibility(results);
    assert.equal(avg.scored, 1);
    assert.equal(avg.notScored, 1);
    assert.equal(avg.noAnswer, 1);
    assert.equal(avg.score, vis.promptVisibility([named('chatgpt', { cited: true })]));
    assert.equal(vis.scoreNullReason(avg), null);
    assert.equal(vis.scoreNullReason(vis.averagePromptVisibility([{ platforms: [noAns()] }])), 'no_answer');
  });

  it('trendPointScore: a point with only noAnswer prompts is a gap (null)', () => {
    assert.equal(vis.trendPointScore(null, [{ platforms: [noAns()] }]), null);
    // An older-method recorded number is not used in its place.
    assert.equal(vis.trendPointScore({ visibility: 40 }, [{ platforms: [noAns()] }]), null);
  });

  it('averageAnswerVisibility (engine cards) over noAnswer answers only: no score, reason no_answer', () => {
    const avg = vis.averageAnswerVisibility([noAns(), noAns()]);
    assert.equal(avg.score, null);
    assert.equal(avg.noAnswer, 2);
    assert.equal(vis.scoreNullReason(avg), 'no_answer');
  });
});

// ─── Controller metrics ─────────────────────────────────────────────────

describe('controller: headline, engine cards, notices', () => {
  it('computeMetrics: nothing measured reads "No data", reason no_answer', () => {
    const m = ctl.computeMetrics({ results: [{ promptId: P1, platforms: [noAns(), noAns('ai_mode')] }], competitorResults: [] }, 1, null, DOMAIN);
    assert.equal(m.visibility, 0);
    assert.equal(m.visibilityScored, false);
    assert.equal(m.notScoredReason, 'no_answer');
    assert.equal(m.measured, false);
    assert.equal(m.measuredAnswers, 0);
    assert.equal(m.noAnswerPromptCount, 1);
    assert.equal(m.notScoredPromptCount, 0);
    assert.equal(m.answersMeasured, 0);
  });

  it('computeMetrics: the subject-only reason is kept apart', () => {
    const m = ctl.computeMetrics({ results: [{ promptId: P1, platforms: [plat('chatgpt', { ownSubjectOnly: true })] }], competitorResults: [] }, 1, null, DOMAIN);
    assert.equal(m.visibilityScored, false);
    assert.equal(m.notScoredReason, 'subject');
  });

  it('computePlatformStats: coverage counts and the engine card reason', () => {
    const stats = ctl.computePlatformStats({ results: [
      { promptId: P1, platforms: [named('chatgpt'), noAns('ai_overview')] },
      { promptId: P2, platforms: [named('chatgpt'), noAns('ai_overview')] },
    ] }, DOMAIN);
    assert.equal(stats.length, 6);
    const aio = stats.find((s) => s.platformId === 'ai_overview');
    assert.equal(aio.noAnswerCount, 2);
    assert.equal(aio.answeredCount, 0);
    assert.equal(aio.errorCount, 0);
    assert.equal(aio.visibilityScored, false);
    assert.equal(aio.notScoredReason, 'no_answer');
    const gpt = stats.find((s) => s.platformId === 'chatgpt');
    assert.equal(gpt.answeredCount, 2);
    assert.equal(gpt.visibilityScored, undefined);
    assert.equal(ctl.PLATFORM_DISPLAY.find((d) => d.platformId === 'ai_mode').name, 'AI Mode');
  });

  it('singleRefreshNotice: Google showed no AI answer, not "Not scored: subject"', () => {
    const n = ctl.singleRefreshNotice('Pipedrive', { prompt: 'best crm', platforms: [noAns(), noAns('ai_mode')] });
    assert.match(n.body, /Google showed no AI answer for this prompt\./);
    assert.doesNotMatch(n.body, /subject/);
    const mixed = ctl.singleRefreshNotice('Pipedrive', { prompt: 'best crm', platforms: [named('chatgpt'), noAns()] });
    assert.match(mixed.body, /Score \d+\/100 on 1 of 2 engines\./);
  });

  it('scanEmailNumbers: "No AI answer" for the no_answer reason, "Not scored" for subject', () => {
    assert.equal(ctl.scanEmailNumbers(null, { recorded: { visibility: null, notScoredReason: 'no_answer' } }).visibility, 'No AI answer');
    assert.equal(ctl.scanEmailNumbers(null, { recorded: { visibility: null, notScoredReason: 'subject' } }).visibility, 'Not scored');
    assert.equal(ctl.scanEmailNumbers({ visibility: 0, visibilityScored: false, notScoredReason: 'no_answer' }, null).visibility, 'No AI answer');
  });

  it('scanReadyBody: says how many prompts had no Google AI answer', () => {
    const body = ctl.scanReadyBody('Pipedrive', 3, 3, { recorded: { visibility: 50, noAnswerPromptCount: 1 }, previousVisibility: null });
    assert.match(body, /3 of 3 prompts answered\. 1 had no Google AI answer\. Visibility 50\/100\./);
    const none = ctl.scanReadyBody('Pipedrive', 1, 1, { recorded: { visibility: null, notScoredReason: 'no_answer', noAnswerPromptCount: 1 } });
    assert.match(none, /No score: Google showed no AI answer to measure\./);
    assert.doesNotMatch(none, /—/);
  });

  it('generatePromptSuggestions: nothing measured gives the generic list', () => {
    const generic = ctl.generatePromptSuggestions(null, null);
    assert.deepEqual(ctl.generatePromptSuggestions({ platforms: [noAns()] }, null), generic);
    // A Google engine that showed no AI answer this time is no "lost mention".
    const s = ctl.generatePromptSuggestions(
      { platforms: [named('chatgpt'), noAns('ai_overview')] },
      { platforms: [named('chatgpt'), named('ai_overview')] },
    );
    assert.ok(!s.some((x) => /Lost mentions/.test(x)), s.join(' | '));
  });

  it('formatTrackedPrompts: the row shows the noAnswer, the trend skips it (D6)', () => {
    const prompts = [{ _id: P1, prompt: 'what is the best crm', models: [], frequency: 'Weekly', active: true }];
    const older = { _id: 'aaaaaaaaaaaaaaaaaaaaaaa1', completedAt: new Date('2026-12-01T10:00:00Z'), results: [{ promptId: P1, prompt: 'what is the best crm', platforms: [named('ai_overview')] }] };
    const newer = { _id: 'aaaaaaaaaaaaaaaaaaaaaaa2', completedAt: new Date('2026-12-08T10:00:00Z'), results: [{ promptId: P1, prompt: 'what is the best crm', platforms: [noAns('ai_overview')] }] };
    const effective = { results: newer.results, competitorResults: [] };
    const [row] = ctl.formatTrackedPrompts(prompts, effective, older, [newer, older], DOMAIN);
    assert.equal(row.platforms[0].noAnswer, true);
    assert.equal(row.notScoredReason, 'no_answer');
    // The history carries the last measured value across the no-answer scan.
    assert.equal(row.trendHistory.length, 2);
    assert.equal(row.trendHistory[1], row.trendHistory[0]);
    assert.ok(row.trendHistory[0] > 0);
    assert.equal(row.mentionRateHistory[1], 100);
  });
});

// ─── Trend and changes ──────────────────────────────────────────────────

describe('trend points and changes', () => {
  const at = (id, iso, results, over = {}) => ({ _id: id, completedAt: new Date(iso), results, competitorResults: [], ...over });

  it('computeTrendData: a no-answer-only point is a gap with noAnswerOnly (D5)', () => {
    const s1 = at('aaaaaaaaaaaaaaaaaaaaaab1', '2026-12-01T10:00:00Z', [{ promptId: P1, platforms: [named('ai_overview')] }]);
    const s2 = at('aaaaaaaaaaaaaaaaaaaaaab2', '2026-12-08T10:00:00Z', [{ promptId: P1, platforms: [noAns('ai_overview')] }]);
    const ids = new Set([P1]);
    const points = ctl.computeTrendData([s2, s1], [s2, s1], ids, [], DOMAIN, { recordedIds: ids });
    assert.equal(points.length, 2);
    const last = points[1];
    assert.equal(last.noAnswerOnly, true);
    assert.equal(last.notScored, true);
    assert.equal(last.valueNotScored, true);
    assert.equal(points[0].noAnswerOnly, undefined);
    const card = ctl.computeTrendData([s2, s1], [s2, s1], ids, [], DOMAIN, { recordedIds: ids, scoresOnly: true });
    assert.equal(card[1].noAnswerOnly, true);
  });

  it('computeChanges: no "lost mention" because an AI Overview did not show, platformId on items', () => {
    const prev = at('aaaaaaaaaaaaaaaaaaaaaac1', '2026-12-01T10:00:00Z', [{ promptId: P1, prompt: 'q', platforms: [named('ai_overview'), named('chatgpt')] }]);
    const cur = at('aaaaaaaaaaaaaaaaaaaaaac2', '2026-12-08T10:00:00Z', [{ promptId: P1, prompt: 'q', platforms: [noAns('ai_overview'), missed('chatgpt')] }]);
    const changes = ctl.computeChanges(cur, prev, [cur, prev], { ownBrand: 'pipedrive', domain: DOMAIN });
    assert.ok(!changes.some((c) => c.platformId === 'ai_overview'), JSON.stringify(changes));
    const lost = changes.find((c) => c.type === 'lost' && c.platformId === 'chatgpt');
    assert.ok(lost, 'the ChatGPT loss is still reported, with its engine id');
  });

  it('deliveredAnswerKey and measuredAlike leave noAnswer out (D12)', () => {
    const a = { results: [{ promptId: P1, platforms: [named('chatgpt'), noAns('ai_overview')] }] };
    const b = { results: [{ promptId: P1, platforms: [named('chatgpt'), named('ai_overview')] }] };
    assert.equal(ctl.deliveredAnswerKey(a), `${P1}:chatgpt`);
    const b2 = { results: [{ promptId: P1, platforms: [named('chatgpt'), named('ai_overview', { rankMethod: null })] }] };
    assert.equal(ctl.measuredAlike(a, b2), true, 'the noAnswer side is not compared for its method');
    assert.equal(ctl.measuredAlike(b, b2), false);
  });

  it('crossesRuleChange skips noAnswer on both sides (performance trap)', () => {
    const measured = { platforms: [named('ai_overview', { rankMethod: 'text-order' })] };
    const none = { platforms: [noAns('ai_overview')] };
    assert.equal(ctl.crossesRuleChange(none, measured), false);
    assert.equal(ctl.crossesRuleChange(measured, none), false);
    assert.equal(ctl.crossesRuleChange(measured, { platforms: [named('ai_overview', { rankMethod: null })] }), true);
  });

  it('isUnrankedScan: a scan of only noAnswer results is not "unranked"', () => {
    assert.equal(ctl.isUnrankedScan({ results: [{ platforms: [noAns(), noAns('ai_mode')] }] }), false);
  });
});

// ─── Performance trap 1: legacySubjectOnlyScanIds ──────────────────────

describe('legacySubjectOnlyScanIds ignores noAnswer results', () => {
  it('a branded prompt with a noAnswer result does not trigger an answer re-read', () => {
    const scan = { _id: 'aaaaaaaaaaaaaaaaaaaaaad1', results: [{ prompt: 'best Pipedrive alternatives', platforms: [noAns()] }] };
    assert.equal(view.legacySubjectOnlyScanIds([scan], 'pipedrive').size, 0);
    // Even a stored noAnswer without the ownSubjectOnly write (defensive).
    const raw = { _id: 'aaaaaaaaaaaaaaaaaaaaaad2', results: [{ prompt: 'best Pipedrive alternatives', platforms: [{ platformId: 'ai_mode', noAnswer: true, mentioned: false, ownSubjectOnly: null }] }] };
    assert.equal(view.legacySubjectOnlyScanIds([raw], 'pipedrive').size, 0);
    // A real legacy answer still does.
    const legacy = { _id: 'aaaaaaaaaaaaaaaaaaaaaad3', results: [{ prompt: 'best Pipedrive alternatives', platforms: [{ platformId: 'chatgpt', mentioned: false }] }] };
    assert.equal(view.legacySubjectOnlyScanIds([legacy], 'pipedrive').size, 1);
  });

  it('runScan writes ownSubjectOnly false, rank and rankTotal null, excludedBrands [] on a noAnswer', async () => {
    const saved = { ...process.env };
    process.env.DATAFORSEO_LOGIN = 'l';
    process.env.DATAFORSEO_PASSWORD = 'p';
    delete process.env.TRACKER_GOOGLE_ENGINES;
    const realFetch = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ status_code: 20000, cost: 0.002, tasks: [{ status_code: 40102 }] }) });
    try {
      const out = await scanEngine.runScan(
        { domain: DOMAIN, defaultModels: ['ai_overview'] },
        [{ _id: P1, prompt: 'best Pipedrive alternatives', models: [] }],
        [], async () => {}, null,
      );
      const p = out.results[0].platforms[0];
      assert.equal(p.noAnswer, true);
      assert.equal(p.error, false);
      assert.equal(p.ownSubjectOnly, false);
      assert.equal(p.rank, null);
      assert.equal(p.rankTotal, null);
      assert.deepEqual(p.excludedBrands, []);
      assert.equal(out.telemetry.noAnswerCount, 1);
      assert.equal(out.telemetry.analyzerCalls, 0);
    } finally {
      global.fetch = realFetch;
      process.env = saved;
    }
  });
});

// ─── TRACE leftover 7: a Sources-only answer is no answer ──────────────

describe('a normalised Google answer that is only source links is noAnswer', () => {
  const { googleAnswerHasProse } = scanEngine.__test;

  it('googleAnswerHasProse', () => {
    assert.equal(googleAnswerHasProse('Sources: [a.com](https://a.com/x) [b.com](https://b.com/)'), false);
    assert.equal(googleAnswerHasProse('[a.com](https://a.com/x) [b.com](https://b.com/)'), false);
    assert.equal(googleAnswerHasProse(''), false);
    assert.equal(googleAnswerHasProse('Pipedrive is a CRM. [pipedrive.com](https://pipedrive.com/)'), true);
    assert.equal(googleAnswerHasProse('[Pipedrive pricing](https://pipedrive.com/pricing)'), true);
  });

  it('searchGoogleAiOverview: an AI block of markers and references only returns noAnswer, and books the cost', async () => {
    const saved = { ...process.env };
    process.env.DATAFORSEO_LOGIN = 'l';
    process.env.DATAFORSEO_PASSWORD = 'p';
    const realFetch = global.fetch;
    global.fetch = async () => ({
      ok: true, status: 200,
      json: async () => ({
        status_code: 20000, cost: 0.002,
        tasks: [{ status_code: 20000, result: [{ items: [{ type: 'ai_overview', markdown: '[[1]](https://a.com/x)', references: [{ url: 'https://b.com/y' }] }] }] }],
      }),
    });
    try {
      const r = await scanEngine.searchGoogleAiOverview('what is a crm', null);
      assert.equal(r.noAnswer, true);
      assert.equal(r.costUsd, 0.002);
    } finally {
      global.fetch = realFetch;
      process.env = saved;
    }
  });
});

// ─── Action items, prompt rules, citations ─────────────────────────────

describe('action items with the Google engines', () => {
  it('ENGINE_ORDER and ACTION_KEY_RE know the six engines', () => {
    assert.deepEqual(actionItems.ENGINE_ORDER, [...engines.PLATFORM_IDS]);
    assert.ok(actionItems.ACTION_KEY_RE.test('engine:ai_overview'));
    assert.ok(actionItems.ACTION_KEY_RE.test('engine:ai_mode'));
    assert.ok(actionItems.ACTION_KEY_RE.test(`mention:${P1}`));
    assert.ok(!actionItems.ACTION_KEY_RE.test('engine:grok'));
  });

  it('applyActionStates keeps a stored "engine:ai_mode" state', () => {
    const { view: v, dismissed } = actionItems.applyActionStates(
      [{ key: 'engine:ai_mode', title: 'Close the gap on AI Mode', engines: ['ai_mode'], scoreUplift: { low: 1, high: 2 } }],
      [{ key: 'engine:ai_mode', status: 'dismissed', updatedAt: new Date() }],
      { engineIds: new Set(['ai_mode']), results: [] },
    );
    assert.equal(v.get('engine:ai_mode')?.hide, true);
    assert.equal(dismissed.length, 1);
  });

  it('a noAnswer is not a missed mention, a citation gap or an engine gap', () => {
    const results = [
      { promptId: P1, prompt: 'crm for sales teams', platforms: [named('chatgpt'), noAns('ai_overview')] },
      { promptId: P2, prompt: 'crm for small business', platforms: [named('chatgpt'), noAns('ai_overview')] },
    ];
    const items = actionItems.generateActionItems({ results }, { domain: DOMAIN, limit: Infinity });
    for (const i of items) assert.ok(!(i.engines || []).includes('ai_overview'), JSON.stringify(i));
  });

  it('the Google engine-gap text says "where Google showed an AI answer"', () => {
    const results = [
      { promptId: P1, prompt: 'crm for sales teams', platforms: [missed('ai_overview')] },
      { promptId: P2, prompt: 'crm for small business', platforms: [noAns('ai_overview')] },
      { promptId: P3, prompt: 'crm pricing', platforms: [missed('ai_overview')] },
    ];
    const items = actionItems.generateActionItems({ results }, { domain: DOMAIN, limit: Infinity });
    const gap = items.find((i) => i.key === 'engine:ai_overview');
    assert.ok(gap, 'an engine gap item');
    assert.match(gap.description, /names Pipedrive in 0 of 2 prompts where Google showed an AI answer\./);
  });

  it('gapClosed: a noAnswer proves nothing for a prompt key, and is in neither count for an engine key', () => {
    const byPrompt = new Map([[P1, [noAns('ai_overview')]]]);
    assert.equal(actionItems.gapClosed(`mention:${P1}`, { resultsByPrompt: byPrompt, stateEngines: ['ai_overview'] }), false);
    // No stored engines: a Google engine with no AI answer is no target, so
    // the measured engine's proof closes the gap.
    const mixed = new Map([[P1, [named('chatgpt'), noAns('ai_overview')]]]);
    assert.equal(actionItems.gapClosed(`mention:${P1}`, { resultsByPrompt: mixed }), true);
    // Engine key: 1 named of 1 measured answer (2 noAnswers left out) is closed;
    // counted as misses, 1 of 3 would not be.
    const results = [
      { promptId: P1, platforms: [named('ai_overview')] },
      { promptId: P2, platforms: [noAns('ai_overview')] },
      { promptId: P3, platforms: [noAns('ai_overview')] },
    ];
    assert.equal(actionItems.gapClosed('engine:ai_overview', { results }), true);
    // Only noAnswers: no proof.
    assert.equal(actionItems.gapClosed('engine:ai_overview', { results: results.slice(1) }), false);
  });
});

describe('prompt rules and citations', () => {
  it('trackedEnginesError guards a Google-only monitor', () => {
    const err = promptRules.trackedEnginesError(['chatgpt'], ['ai_overview', 'ai_mode']);
    assert.equal(err?.code, 'NO_TRACKED_ENGINES');
    assert.equal(promptRules.trackedEnginesError(['ai_mode'], ['ai_overview', 'ai_mode']), null);
  });

  it('ownCitationTotals: a noAnswer is not a measured answer', () => {
    const t = ownCitationTotals([named('chatgpt', { citedUrls: ['https://pipedrive.com/a'] }), noAns(), noAns('ai_mode')], DOMAIN);
    assert.deepEqual(t, { ownPagesCited: 1, answersCitingYou: 1, answersMeasured: 1 });
  });
});

// ─── Availability ───────────────────────────────────────────────────────

describe('availability: PLATFORM_UNAVAILABLE and the default pick', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  it('checkChosenPlatforms refuses a pick where no engine can run, keeps a mixed pick', () => {
    process.env.CHATGPT_API_KEY = 'x';
    delete process.env.DATAFORSEO_LOGIN;
    delete process.env.DATAFORSEO_PASSWORD;
    const all = [...engines.PLATFORM_IDS];
    const off = ctl.checkChosenPlatforms(['ai_overview', 'ai_mode'], all);
    assert.equal(off.error.code, 'PLATFORM_UNAVAILABLE');
    assert.equal(off.error.error, 'AI Overviews and AI Mode are turned off right now. Pick another engine.');
    assert.deepEqual(ctl.checkChosenPlatforms(['chatgpt', 'ai_overview', 'chatgpt'], all), { selected: ['chatgpt', 'ai_overview'] });
    assert.equal(ctl.checkChosenPlatforms(['grok'], all).error.error, 'At least one valid platform must be selected');
  });

  it('the kill switch turns both Google engines off for the server list', () => {
    process.env.DATAFORSEO_LOGIN = 'l';
    process.env.DATAFORSEO_PASSWORD = 'p';
    assert.ok(scanEngine.getAvailablePlatformIdsSilent().includes('ai_mode'));
    process.env.TRACKER_GOOGLE_ENGINES = 'off';
    assert.ok(!scanEngine.getAvailablePlatformIdsSilent().includes('ai_mode'));
    assert.ok(!scanEngine.getAvailablePlatformIdsSilent().includes('ai_overview'));
    assert.match(scanEngine.__test.platformUnavailableReason('ai_overview'), /TRACKER_GOOGLE_ENGINES is off/);
  });

  it('defaultPlatformPick: runnable engines first, Free (2) stays ChatGPT + Gemini (D13)', () => {
    process.env.CHATGPT_API_KEY = 'x';
    process.env.GEMINI_API_KEY = 'x';
    process.env.DATAFORSEO_LOGIN = 'l';
    process.env.DATAFORSEO_PASSWORD = 'p';
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.PERPLEXITY_API_KEY;
    const all = [...engines.PLATFORM_IDS];
    assert.deepEqual(ctl.defaultPlatformPick(all, 2), ['chatgpt', 'gemini']);
    assert.deepEqual(ctl.defaultPlatformPick(all, 6), ['chatgpt', 'gemini', 'ai_overview', 'ai_mode']);
  });

  it('trackerStateOf adds the market and passes the scheduled option through', () => {
    let seen = null;
    const doc = { toTrackerState: (opts) => { seen = opts; return { id: 'x' }; } };
    const state = ctl.trackerStateOf(doc, { scheduled: false });
    assert.deepEqual(seen, { scheduled: false });
    assert.equal(state.googleMarket.label, 'United States, English');
  });

  it('computeAvailablePlatformIds: an existing 4-engine monitor does not get the Google engines (opt in)', () => {
    process.env.CHATGPT_API_KEY = 'x';
    process.env.DATAFORSEO_LOGIN = 'l';
    process.env.DATAFORSEO_PASSWORD = 'p';
    const ids = ctl.computeAvailablePlatformIds({ defaultModels: ['chatgpt', 'gemini', 'claude', 'perplexity'] });
    assert.ok(!ids.includes('ai_overview'));
  });
});

describe('per-monitor Google market (D9)', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  it('readGoogleCountry: absent = default, a known country, else a 400 body', () => {
    assert.deepEqual(ctl.readGoogleCountry(undefined), { country: null });
    assert.deepEqual(ctl.readGoogleCountry(''), { country: null });
    assert.deepEqual(ctl.readGoogleCountry('fr'), { country: 'FR' });
    assert.equal(ctl.readGoogleCountry('Atlantis').error.code, 'INVALID_GOOGLE_COUNTRY');
    assert.equal(ctl.readGoogleCountry(42).error.code, 'INVALID_GOOGLE_COUNTRY');
  });

  it('the tracker state carries the monitor market', () => {
    const doc = { googleCountry: 'DE', toTrackerState: () => ({ id: 'x', googleCountry: 'DE' }) };
    assert.equal(ctl.trackerStateOf(doc).googleMarket.label, 'Germany, German');
  });

  it('runScan asks DataForSEO in the monitor market', async () => {
    process.env.DATAFORSEO_LOGIN = 'l';
    process.env.DATAFORSEO_PASSWORD = 'p';
    delete process.env.TRACKER_GOOGLE_ENGINES;
    const realFetch = global.fetch;
    const bodies = [];
    global.fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body)[0]);
      return { ok: true, status: 200, json: async () => ({ status_code: 20000, cost: 0.002, tasks: [{ status_code: 40102 }] }) };
    };
    try {
      await scanEngine.runScan(
        { domain: DOMAIN, defaultModels: ['ai_mode'], googleCountry: 'DE' },
        [{ _id: P1, prompt: 'bestes crm', models: [] }],
        [], async () => {}, null,
      );
      assert.equal(bodies[0].location_code, 2276);
      assert.equal(bodies[0].language_code, 'de');
      bodies.length = 0;
      await scanEngine.runScan(
        { domain: DOMAIN, defaultModels: ['ai_mode'] },
        [{ _id: P1, prompt: 'best crm', models: [] }],
        [], async () => {}, null,
      );
      assert.equal(bodies[0].location_code, 2840);
    } finally {
      global.fetch = realFetch;
    }
  });

  it('the AiTracker model keeps the country and serves it in the state', () => {
    const AiTracker = require('../../src/models/AiTracker');
    const createdAt = new Date('2026-12-01T00:00:00Z');
    const t = new AiTracker({ domain: 'a.com', workspaceId: '64b000000000000000000001', googleCountry: 'DE', createdAt });
    assert.equal(t.toTrackerState().googleCountry, 'DE');
    assert.equal(new AiTracker({ domain: 'b.com', workspaceId: '64b000000000000000000001', createdAt }).toTrackerState().googleCountry, null);
  });
});

describe('smoke probes skip the Google engines when the flag is off', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  it('probeSkipReason', () => {
    process.env.DATAFORSEO_LOGIN = 'l';
    process.env.DATAFORSEO_PASSWORD = 'p';
    const aio = PROBES.find((p) => p.id === 'ai_overview');
    const aim = PROBES.find((p) => p.id === 'ai_mode');
    delete process.env.TRACKER_GOOGLE_ENGINES;
    assert.equal(probeSkipReason(aio), '');
    process.env.TRACKER_GOOGLE_ENGINES = 'off';
    assert.equal(probeSkipReason(aio), 'TRACKER_GOOGLE_ENGINES is off');
    assert.equal(probeSkipReason(aim), 'TRACKER_GOOGLE_ENGINES is off');
    // Other DataForSEO probes (keywords) still run: the flag is the tracker's.
    const kw = PROBES.find((p) => p.id !== 'ai_overview' && p.id !== 'ai_mode' && Array.isArray(p.key) && p.key.includes('DATAFORSEO_LOGIN'));
    if (kw) assert.equal(probeSkipReason(kw), '');
    delete process.env.DATAFORSEO_PASSWORD;
    assert.equal(probeSkipReason(aio), 'DATAFORSEO_PASSWORD not set');
  });
});

// ─── Client report and report builder ──────────────────────────────────

describe('report service: engine lists, baselines, enrichment', () => {
  it('ENGINE_ORDER and labels: six engines, full Google names in client sentences', () => {
    assert.deepEqual(report.ENGINE_ORDER, [...engines.PLATFORM_IDS]);
    assert.equal(report._platformLabel('ai_overview'), 'Google AI Overviews');
    assert.equal(report._platformLabel('ai_mode'), 'Google AI Mode');
    assert.equal(report._platformLabel('chatgpt'), 'ChatGPT');
  });

  it('projections read noAnswer', () => {
    assert.match(report.SCAN_METRICS_PROJECTION, /results\.platforms\.noAnswer/);
    assert.match(report.VIEW_BASELINE_PROJECTION, /results\.platforms\.noAnswer/);
  });

  it('_baselineEngines and _engineQuestions leave noAnswer out', () => {
    const rows = report._baselineEngines({ results: [{ platforms: [named('chatgpt'), noAns('ai_overview')] }] });
    assert.deepEqual(rows.map((r) => r.platformId), ['chatgpt']);
    const q = report._engineQuestions([{ results: [{ promptId: P1, platforms: [named('chatgpt'), noAns('ai_overview')] }] }]);
    assert.deepEqual([...q.keys()], ['chatgpt']);
  });

  it('an AI Overview that showed at the baseline and not now drops that engine row (same questions rule)', () => {
    const now = [{ results: [{ promptId: P1, platforms: [named('chatgpt'), noAns('ai_overview')] }] }];
    const then = [{ results: [{ promptId: P1, platforms: [named('chatgpt'), named('ai_overview')] }] }];
    const rows = report._comparableBaselineEngines(now, then);
    assert.deepEqual(rows.map((r) => r.platformId), ['chatgpt']);
  });

  it('_computeScanMetrics and _hasMeasured: nothing measured is flagged noData', () => {
    const m = report._computeScanMetrics({ results: [{ platforms: [noAns()] }], competitorResults: [] });
    assert.equal(m.noData, true);
    assert.equal(report._hasMeasured([{ platforms: [noAns()] }]), false);
    assert.equal(report._hasMeasured([{ platforms: [noAns(), named('chatgpt')] }]), true);
  });

  it('_scanTrendPoint: no point for a scan with only noAnswer results', () => {
    const pt = report._scanTrendPoint({ completedAt: new Date('2026-12-08T10:00:00Z'), results: [{ promptId: P1, platforms: [noAns()] }], competitorResults: [] });
    assert.equal(pt, null);
  });

  it('_trackerEnrichment: per-engine noAnswer counts, and engines with no AI answer listed apart', () => {
    const perMonitor = [{
      tracker: { name: 'Pipedrive', domain: DOMAIN }, brandName: 'Pipedrive', isHidden: null,
      view: { results: [
        { promptId: P1, prompt: 'crm for sales teams', platforms: [named('chatgpt'), named('ai_overview'), noAns('ai_mode')] },
        { promptId: P2, prompt: 'crm for small business', platforms: [missed('chatgpt'), noAns('ai_overview'), noAns('ai_mode')] },
      ], competitorResults: [] },
    }];
    const e = report._trackerEnrichment(perMonitor);
    const aio = e.engines.find((x) => x.platformId === 'ai_overview');
    assert.equal(aio.prompts, 1);
    assert.equal(aio.noAnswer, 1);
    assert.ok(!e.engines.some((x) => x.platformId === 'ai_mode'));
    assert.deepEqual(e.noAnswerEngines, [{ platformId: 'ai_mode', noAnswer: 2 }]);
    assert.equal(e.engines.find((x) => x.platformId === 'chatgpt').noAnswer, undefined);
  });

  // Review fix: a Google-only monitor where Google showed no AI answer used
  // to get null here, so the report had no engine section at all.
  it('_trackerEnrichment: an all-no-answer monitor still lists its engines with no AI answer', () => {
    const perMonitor = [{
      tracker: { name: 'Pipedrive', domain: DOMAIN }, brandName: 'Pipedrive', isHidden: null,
      view: { results: [
        { promptId: P1, prompt: 'crm for sales teams', platforms: [noAns('ai_mode'), noAns('ai_overview')] },
        { promptId: P2, prompt: 'crm for small business', platforms: [noAns('ai_overview'), { platformId: 'ai_mode', error: 'timeout' }] },
      ], competitorResults: [] },
    }];
    const e = report._trackerEnrichment(perMonitor);
    assert.deepEqual(e, {
      engines: [],
      noAnswerEngines: [{ platformId: 'ai_overview', noAnswer: 2 }, { platformId: 'ai_mode', noAnswer: 1 }],
    });
    // Nothing measured and no Google no-answer (every check failed): still null.
    const failed = [{ ...perMonitor[0], view: { results: [{ promptId: P1, prompt: 'x', platforms: [{ platformId: 'chatgpt', error: 'boom' }] }], competitorResults: [] } }];
    assert.equal(report._trackerEnrichment(failed), null);
  });
});

// ─── Invariant: a noAnswer result never lowers any metric ───────────────

describe('invariant: adding a noAnswer ai_overview / ai_mode to every prompt changes no number', () => {
  const base = fixtureResults();
  const extra = withNoAnswer(fixtureResults());
  const scanOf = (results, id, iso) => ({ _id: id, completedAt: new Date(iso), results, competitorResults: [] });

  it('headline metrics', () => {
    const a = ctl.computeMetrics({ results: base, competitorResults: [] }, 3, null, DOMAIN);
    const b = ctl.computeMetrics({ results: extra, competitorResults: [] }, 3, null, DOMAIN);
    assert.ok(a.visibility > 0 && a.mentionRate > 0, 'real numbers to compare');
    for (const k of ['visibility', 'mentionRate', 'citationRate', 'shareOfVoice', 'averagePosition', 'avgSentiment',
      'totalCitationCount', 'ownPagesCited', 'answersCitingYou', 'answersMeasured', 'scoredPromptCount', 'notScoredPromptCount',
      'visibilityScored', 'measuredAnswers']) {
      assert.deepEqual(b[k], a[k], k);
    }
  });

  it('engine cards of the measured engines', () => {
    const a = ctl.computePlatformStats({ results: base }, DOMAIN);
    const b = ctl.computePlatformStats({ results: extra }, DOMAIN);
    for (const id of ['chatgpt', 'perplexity']) {
      const x = a.find((s) => s.platformId === id);
      const y = b.find((s) => s.platformId === id);
      for (const k of ['visibility', 'mentionCount', 'citationCount', 'errorCount', 'answeredCount']) assert.equal(y[k], x[k], `${id}.${k}`);
    }
  });

  it('trend points, change count and the changes list', () => {
    const prevA = scanOf(fixtureResults(), 'aaaaaaaaaaaaaaaaaaaaaae1', '2026-12-01T10:00:00Z');
    const curA = scanOf(base, 'aaaaaaaaaaaaaaaaaaaaaae2', '2026-12-08T10:00:00Z');
    const prevB = scanOf(withNoAnswer(fixtureResults()), 'aaaaaaaaaaaaaaaaaaaaaae1', '2026-12-01T10:00:00Z');
    const curB = scanOf(extra, 'aaaaaaaaaaaaaaaaaaaaaae2', '2026-12-08T10:00:00Z');
    const ids = new Set([P1, P2, P3]);
    const ta = ctl.computeTrendData([curA, prevA], [curA, prevA], ids, [], DOMAIN, { recordedIds: ids });
    const tb = ctl.computeTrendData([curB, prevB], [curB, prevB], ids, [], DOMAIN, { recordedIds: ids });
    assert.equal(ta.length, 2);
    assert.equal(tb.length, 2);
    assert.ok(ta[1].value > 0, 'a real score to compare');
    for (let i = 0; i < ta.length; i++) {
      for (const k of ['value', 'recordedValue', 'mentionRate', 'citationRate', 'shareOfVoice', 'averagePosition', 'changeCount', 'answersMeasured']) {
        assert.deepEqual(tb[i][k], ta[i][k], `point ${i} ${k}`);
      }
    }
    // A Google engine that showed an answer before and none now adds no item.
    const prevC = scanOf(fixtureResults().map((r) => ({ ...r, platforms: [...r.platforms, named('ai_overview')] })), 'aaaaaaaaaaaaaaaaaaaaaae1', '2026-12-01T10:00:00Z');
    const ca = ctl.computeChanges(curA, prevA, [curA, prevA], { ownBrand: 'pipedrive', domain: DOMAIN });
    const cc = ctl.computeChanges(curB, prevC, [curB, prevC], { ownBrand: 'pipedrive', domain: DOMAIN });
    assert.equal(cc.length, ca.length);
    // A real change on a measured engine is still listed next to it.
    const curD = scanOf(withNoAnswer(fixtureResults()).map((r) => (r.promptId === P3 ? { ...r, platforms: [named('chatgpt'), ...r.platforms.slice(1)] } : r)), 'aaaaaaaaaaaaaaaaaaaaaae3', '2026-12-09T10:00:00Z');
    const cd = ctl.computeChanges(curD, prevC, [curD, prevC], { ownBrand: 'pipedrive', domain: DOMAIN });
    assert.ok(cd.some((c) => c.type === 'gained' && c.platformId === 'chatgpt'), JSON.stringify(cd.map((c) => [c.type, c.platformId])));
    assert.ok(!cd.some((c) => c.platformId === 'ai_overview'));
  });

  it('action items', () => {
    const a = actionItems.generateActionItems({ results: base }, { domain: DOMAIN, limit: Infinity });
    const b = actionItems.generateActionItems({ results: extra }, { domain: DOMAIN, limit: Infinity });
    assert.ok(a.length > 0, 'the fixture has items');
    assert.deepEqual(b.map((i) => [i.key, i.engines, i.scoreUplift, i.description]), a.map((i) => [i.key, i.engines, i.scoreUplift, i.description]));
  });

  it('competitor aggregation and the client report enrichment', () => {
    const a = scanEngine.aggregateCompetitors(base, 'pipedrive');
    const b = scanEngine.aggregateCompetitors(extra, 'pipedrive');
    assert.deepEqual(b.competitorResults, a.competitorResults);
    const monitor = (results) => [{ tracker: { name: 'Pipedrive', domain: DOMAIN }, brandName: 'Pipedrive', isHidden: null, view: { results, competitorResults: a.competitorResults } }];
    const ea = report._trackerEnrichment(monitor(base));
    const eb = report._trackerEnrichment(monitor(extra));
    assert.deepEqual(eb.funnel, ea.funnel);
    assert.deepEqual(eb.engines.map(({ noAnswer, ...r }) => r), ea.engines);
    assert.deepEqual(eb.promptsDetail, ea.promptsDetail);
    assert.deepEqual(report._computeScanMetrics({ results: extra, competitorResults: [] }), report._computeScanMetrics({ results: base, competitorResults: [] }));
  });

  it('email rows', () => {
    const rowsA = scanRows.buildPromptRows(base.map((r) => ({ ...r, _isCarryForward: false })));
    const rowsB = scanRows.buildPromptRows(extra.map((r) => ({ ...r, _isCarryForward: false })));
    assert.equal(rowsB, rowsA);
  });

  it('own citation totals and the trend score helper', () => {
    const flat = (rs) => rs.flatMap((r) => r.platforms);
    assert.deepEqual(ownCitationTotals(flat(extra), DOMAIN), ownCitationTotals(flat(base), DOMAIN));
    assert.equal(vis.trendPointScore(null, extra), vis.trendPointScore(null, base));
  });
});
