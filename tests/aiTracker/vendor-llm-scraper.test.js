/**
 * Tracker 2.0 (SPEC T4, px/understand/tracker2.md plan steps 1, 2, 4):
 *  - the DataForSEO LLM Scraper client (services/llmScraper.js): request,
 *    keyword encoding, parser, cost, error mapping;
 *  - ChatGPT / Gemini app answers in the scan engine, the provider chain
 *    (scraper first, API fallback within the platform-wide daily cap), the
 *    source fields on every engine's stored result;
 *  - Claude on Haiku 5.5 (request body, refusal) and the OpenAI API path on
 *    gpt-6-luna (Responses search, backup analyzer, prompt suggestions);
 *  - ledger fee rows at every engine call site (K7).
 *
 * Hermetic: every vendor call goes through tests/aiTracker/helpers/vendorMock.
 * The two scraper fixtures are SYNTHETIC (shape from the public docs example,
 * values invented); see their `_fixture` notes.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const vendorMock = require('./helpers/vendorMock');
const chatgptLive = require('./fixtures/chatgpt-llm-scraper-live.json');
const geminiLive = require('./fixtures/gemini-llm-scraper-live.json');
const claudeClean = require('./fixtures/claude-messages-clean.json');
const claudeRefusal = require('./fixtures/claude-messages-refusal.json');
const chatgptResponses = require('./fixtures/chatgpt-responses-clean.json');
const perplexityClean = require('./fixtures/perplexity-clean.json');

const engine = require('../../src/services/aiTrackerScanEngine');
const llmScraper = require('../../src/services/llmScraper');
const fallbackBudget = require('../../src/services/trackerFallbackBudget');
const engines = require('../../src/config/aiTrackerEngines');
const trackerCostGuard = require('../../src/services/trackerCostGuard');
const AiCostLedger = require('../../src/models/AiCostLedger');
const AiTrackerScan = require('../../src/models/AiTrackerScan');

const { searchPlatform, copyAnswerSource, backupAnalyzerBody, platformUnavailableReason } = engine.__test;

const ENV_KEYS = [
  'DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'TRACKER_GOOGLE_ENGINES', 'TRACKER_GOOGLE_LOCATION_CODE', 'TRACKER_GOOGLE_LANGUAGE_CODE',
  'CHATGPT_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'PERPLEXITY_API_KEY', 'OPENROUTER_API_KEY',
  'TRACKER_SCRAPER_ENGINES', 'TRACKER_API_FALLBACK', 'TRACKER_API_FALLBACK_DAILY_CAP', 'TRACKER_CHATGPT_FORCE_WEB_SEARCH',
  'TRACKER_CLAUDE_MODEL', 'CHATGPT_MODEL', 'CHATGPT_FALLBACK_MODEL', 'TRACKER_OPENAI_UTILITY_MODEL', 'TRACKER_SCRAPER_TIMEOUT_MS',
  'TRACKER_SCRAPER_MODE_SCHEDULED', 'TRACKER_SCRAPER_POLL_MS', 'TRACKER_SCRAPER_PRIORITY_WAIT_MS',
];
let savedEnv = {};
const clone = (o) => JSON.parse(JSON.stringify(o));
const settle = () => new Promise((r) => setImmediate(r));
const MARKET = { locationCode: 2840, languageCode: 'en', label: 'United States, English' };
const scraperCalls = () => vendorMock.calls.filter((c) => c.vendor === 'dataforseoLlmScraper');
const openAiCalls = () => vendorMock.calls.filter((c) => c.vendor === 'chatgpt');

/**
 * Ops alert spy: the scan engine requires opsAlert at call time and calls
 * ops.raise / ops.resolve on its exports, so swapping them records alerts.
 */
const opsAlert = require('../../src/services/opsAlert');
function spyOps() {
  const realRaise = opsAlert.raise;
  const realResolve = opsAlert.resolve;
  const raised = [];
  opsAlert.raise = async (a) => { raised.push(a); return null; };
  opsAlert.resolve = async () => null;
  return { raised, restore() { opsAlert.raise = realRaise; opsAlert.resolve = realResolve; } };
}

/** A DataForSEO envelope with one task status. */
function envelope({ top = 20000, task = 20000, cost = 0.004, result = null, message = 'Error.' } = {}) {
  return {
    status_code: top, status_message: top === 20000 ? 'Ok.' : message, cost,
    tasks: top === 20000 ? [{ status_code: task, status_message: task === 20000 ? 'Ok.' : message, cost, result }] : [],
  };
}

let rows;
const realCreate = AiCostLedger.create;
const ctx = { organizationId: 'org1', workspaceId: 'ws1', userId: 'u1', tier: 'agency', trackerId: 't1', runId: 'scan1', promptId: 'p1' };

before(() => vendorMock.install());
after(() => vendorMock.uninstall());
beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.DATAFORSEO_LOGIN = 'dfs-login';
  process.env.DATAFORSEO_PASSWORD = 'dfs-password';
  vendorMock.script({});
  fallbackBudget.__test.resetMemory();
  rows = [];
  AiCostLedger.create = async (doc) => { rows.push(doc); return { ...doc, _id: 'x' }; };
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  AiCostLedger.create = realCreate;
});

// ─────────────────────────────────────────────────────────────────────────
describe('llmScraper: request', () => {
  it('encodes % and + in the keyword (the scraper decodes %## and reads + as a space)', () => {
    assert.equal(llmScraper.encodeKeyword('C++ IDE'), 'C%2B%2B IDE');
    assert.equal(llmScraper.encodeKeyword('20% off + free'), '20%25 off %2B free');
    assert.equal(llmScraper.encodeKeyword('%2B already'), '%252B already', '% first, so an existing escape is kept literal');
  });

  it('ChatGPT: live/advanced on chat_gpt, Basic auth, market, force_web_search false by default', async () => {
    vendorMock.script({ dataforseoLlmScraper: [vendorMock.jsonReply(chatgptLive)] });
    const { data, costUsd } = await llmScraper.liveAdvanced('chatgpt', 'best C++ IDE for 20% less', { market: MARKET });
    assert.equal(costUsd, 0.004);
    assert.equal(data.tasks[0].status_code, 20000);
    const call = scraperCalls()[0];
    assert.equal(call.url, 'https://api.dataforseo.com/v3/ai_optimization/chat_gpt/llm_scraper/live/advanced');
    assert.equal(call.method, 'POST');
    const body = JSON.parse(call.body);
    assert.equal(body.length, 1, 'one task per live call');
    assert.deepEqual(body[0], { keyword: 'best C%2B%2B IDE for 20%25 less', location_code: 2840, language_code: 'en', force_web_search: false });
  });

  it('ChatGPT: TRACKER_CHATGPT_FORCE_WEB_SEARCH=true; Gemini never sends the flag', async () => {
    process.env.TRACKER_CHATGPT_FORCE_WEB_SEARCH = 'true';
    vendorMock.script({ dataforseoLlmScraper: [vendorMock.jsonReply(chatgptLive), vendorMock.jsonReply(geminiLive)] });
    await llmScraper.liveAdvanced('chatgpt', 'q', { market: MARKET });
    await llmScraper.liveAdvanced('gemini', 'q', { market: { locationCode: 2276, languageCode: 'de' } });
    const [a, b] = scraperCalls().map((c) => ({ url: c.url, body: JSON.parse(c.body)[0] }));
    assert.equal(a.body.force_web_search, true);
    assert.match(b.url, /\/ai_optimization\/gemini\/llm_scraper\/live\/advanced$/);
    assert.equal('force_web_search' in b.body, false);
    assert.equal(b.body.location_code, 2276);
    assert.equal(b.body.language_code, 'de');
  });

  it('no credentials: a config error, no call', async () => {
    delete process.env.DATAFORSEO_PASSWORD;
    await assert.rejects(() => llmScraper.liveAdvanced('chatgpt', 'q', { market: MARKET }), (e) => e.noRetry === true && e.kind === 'config');
    assert.equal(vendorMock.calls.length, 0);
  });
});

describe('llmScraper: error mapping', () => {
  const cases = [
    ['HTTP 401', { status: 401, text: 'Unauthorized' }, { noRetry: true, account: true, accountCause: 'account', kind: 'account', costUsd: 0 }],
    ['HTTP 402', { status: 402, text: 'Payment Required' }, { noRetry: true, account: true, accountCause: 'funds', kind: 'account', costUsd: 0 }],
    ['HTTP 403', { status: 403, text: 'Forbidden' }, { noRetry: true, account: true, accountCause: 'account', kind: 'account', costUsd: 0 }],
    ['HTTP 500', { status: 500, text: 'boom' }, { noRetry: false, account: false, kind: 'http' }],
    ['HTTP 429', { status: 429, text: 'slow down', headers: { 'Retry-After': '7' } }, { noRetry: false, account: false, kind: 'http', retryAfterMs: 7000 }],
    ['top 40100 (auth)', vendorMock.jsonReply(envelope({ top: 40100, cost: 0 })), { noRetry: true, account: true, accountCause: 'account', kind: 'account' }],
    ['top 40200 (funds)', vendorMock.jsonReply(envelope({ top: 40200, cost: 0 })), { noRetry: true, account: true, accountCause: 'funds', kind: 'account' }],
    ['task 40102 no results: an error, not noAnswer', vendorMock.jsonReply(envelope({ task: 40102, cost: 0.004 })), { noRetry: true, account: false, kind: 'no_results', costUsd: 0.004 }],
    ['task 40204 (no subscription / access)', vendorMock.jsonReply(envelope({ task: 40204, cost: 0 })), { noRetry: true, account: true, accountCause: 'account', kind: 'account' }],
    ['task 40210 (insufficient funds)', vendorMock.jsonReply(envelope({ task: 40210, cost: 0 })), { noRetry: true, account: true, accountCause: 'funds', kind: 'account' }],
    // Review fix: the 401xx / 402xx families are not all account problems.
    ['task 40107 (model response timeout): retryable, not the account', vendorMock.jsonReply(envelope({ task: 40107, cost: 0 })), { noRetry: false, account: false, accountCause: null, kind: 'vendor' }],
    ['task 40101 (internal SE server error): retryable', vendorMock.jsonReply(envelope({ task: 40101, cost: 0 })), { noRetry: false, account: false, kind: 'vendor' }],
    ['task 40103 (resubmit): retryable', vendorMock.jsonReply(envelope({ task: 40103, cost: 0 })), { noRetry: false, account: false, kind: 'vendor' }],
    ['top 40202 (rate limit per minute): retryable after a pause, not funds', vendorMock.jsonReply(envelope({ top: 40202, cost: 0 })), { noRetry: false, account: false, accountCause: null, kind: 'rate_limit', retryAfterMs: 15000 }],
    ['top 40209 (too many simultaneous queries): Retry-After wins', vendorMock.jsonReply(envelope({ top: 40209, cost: 0 }), { headers: { 'retry-after': '3' } }), { noRetry: false, account: false, kind: 'rate_limit', retryAfterMs: 3000 }],
    ['task 40209 without Retry-After: the 5 s default', vendorMock.jsonReply(envelope({ task: 40209, cost: 0 })), { noRetry: false, account: false, kind: 'rate_limit', retryAfterMs: 5000 }],
    ['task 40205 (duplicate-task limit per hour): noRetry, not the account', vendorMock.jsonReply(envelope({ task: 40205, cost: 0 })), { noRetry: true, account: false, kind: 'task' }],
    ['task 40501 (invalid field)', vendorMock.jsonReply(envelope({ task: 40501, cost: 0 })), { noRetry: true, account: false, kind: 'task' }],
    ['task 50000 (vendor side)', vendorMock.jsonReply(envelope({ task: 50000, cost: 0 })), { noRetry: false, account: false, kind: 'task' }],
    ['body not JSON', { status: 200, text: '<html>' }, { noRetry: false, kind: 'parse' }],
    ['network error', { error: new Error('ECONNRESET') }, { noRetry: false, kind: 'network' }],
  ];
  for (const [name, step, want] of cases) {
    it(name, async () => {
      vendorMock.script({ dataforseoLlmScraper: [step] });
      await assert.rejects(() => llmScraper.liveAdvanced('chatgpt', 'q', { market: MARKET }), (e) => {
        assert.ok(e instanceof llmScraper.ScraperError, e.message);
        for (const [k, v] of Object.entries(want)) assert.equal(e[k], v, `${k}: ${e.message}`);
        return true;
      });
    });
  }

  it('classifyCode: every code of the errors appendix 401xx / 402xx families, one by one', () => {
    const want = {
      40100: 'account', 40101: 'retry', 40102: 'no_results', 40103: 'retry', 40104: 'account', 40105: 'reject', 40106: 'retry', 40107: 'retry',
      40200: 'funds', 40201: 'account', 40202: 'retry', 40203: 'funds', 40204: 'account', 40205: 'reject', 40206: 'reject',
      40207: 'account', 40208: 'account', 40209: 'retry', 40210: 'funds', 40501: 'reject', 50000: 'retry',
    };
    for (const [code, w] of Object.entries(want)) {
      const k = llmScraper.classifyCode(Number(code));
      const got = k.account ? k.accountCause : k.kind === 'no_results' ? 'no_results' : k.retryable ? 'retry' : 'reject';
      assert.equal(got, w, `code ${code}`);
      assert.equal(llmScraper.isAccountCode(Number(code)), w === 'account' || w === 'funds', `isAccountCode ${code}`);
    }
  });

  it('live timeout defaults to 150 s (past the vendor\'s 120 s limit); TRACKER_SCRAPER_TIMEOUT_MS overrides', () => {
    assert.equal(llmScraper.__test.timeoutMs(), 150000);
    process.env.TRACKER_SCRAPER_TIMEOUT_MS = '90000';
    assert.equal(llmScraper.__test.timeoutMs(), 90000);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('llmScraper: parser (synthetic fixtures from the docs example shape)', () => {
  it('ChatGPT: citations safe, without utm_source, deduped, block sources added; evidence fields', () => {
    const p = llmScraper.parseLlmScraperResult('chatgpt', clone(chatgptLive));
    assert.deepEqual(p.citations, [
      'https://www.hubspot.com/products/crm',
      'https://www.pipedrive.com/en/pricing',
      'https://www.example-reviews.com/zoho-crm-review',
      'https://www.capterra.com/customer-relationship-management-software/',
    ], 'top-level sources first, then the block-level one the top list missed; 127.0.0.1 dropped');
    assert.equal(p.sources.length, 4);
    assert.deepEqual(p.sources[0], {
      url: 'https://www.hubspot.com/products/crm', domain: 'hubspot.com', title: 'Free CRM Software | HubSpot',
      snippet: null, sourceName: 'HubSpot', publicationDate: new Date('2026-11-02T10:00:00Z'),
    });
    assert.equal(p.sources[1].snippet, 'Plans for every sales team.');
    assert.deepEqual(p.fanoutQueries, ['best crm for small teams 2026', 'hubspot vs pipedrive small business'], 'deduped');
    assert.equal(p.fanoutUnavailable, false);
    assert.deepEqual(p.brandEntities, [{ title: 'HubSpot', category: 'software' }, { title: 'Pipedrive', category: 'software' }]);
    assert.equal(p.searchResultsCount, 3);
    assert.equal(p.checkUrl, 'https://chatgpt.com/?q=best%20crm%20for%20small%20teams&hints=search');
    assert.equal(p.vendorModel, 'gpt-4o');
    assert.equal(p.modelVariant, 'chatgpt-app');
    assert.deepEqual(p.answeredAt, new Date('2026-12-18T02:26:26Z'));
    assert.deepEqual(p.market, { locationCode: 2840, languageCode: 'en' });
    assert.equal(p.costUsd, 0.004);
    assert.match(p.markdown, /^Here are strong CRM picks/);
  });

  it('Gemini: no fan-out (the app does not show its searches), no search results, no brand entities', () => {
    const p = llmScraper.parseLlmScraperResult('gemini', clone(geminiLive));
    assert.deepEqual(p.fanoutQueries, []);
    assert.equal(p.fanoutUnavailable, true);
    assert.equal(p.searchResultsCount, null);
    assert.deepEqual(p.brandEntities, []);
    assert.equal(p.checkUrl, null);
    assert.equal(p.vendorModel, 'Fast');
    assert.equal(p.modelVariant, 'gemini-app');
    assert.deepEqual(p.citations, ['https://www.freshworks.com/crm/sales/', 'https://www.zoho.com/crm/']);
  });

  it('no top-level markdown: the text and table items are joined in order', () => {
    const d = clone(chatgptLive);
    delete d.tasks[0].result[0].markdown;
    const p = llmScraper.parseLlmScraperResult('chatgpt', d);
    assert.equal(p.markdown, 'Here are strong CRM picks for small teams:\n\n| CRM | Best for |\n|---|---|\n| HubSpot | Free start |\n| Pipedrive | Pipeline view |');
  });

  it('sources: snippets clipped to 300 characters, at most 30 kept (citations keep every URL)', () => {
    const d = clone(geminiLive);
    d.tasks[0].result[0].sources = Array.from({ length: 40 }, (_, i) => ({ url: `https://site${i}.com/p`, domain: `site${i}.com`, title: 't', snippet: 'x'.repeat(500) }));
    d.tasks[0].result[0].items = [];
    const p = llmScraper.parseLlmScraperResult('gemini', d);
    assert.equal(p.sources.length, 30);
    assert.equal(p.sources[0].snippet.length, 300);
    assert.equal(p.citations.length, 40);
  });

  it('a failed task parses to an empty answer (the caller treats it as an error)', () => {
    const p = llmScraper.parseLlmScraperResult('chatgpt', envelope({ task: 40102 }));
    assert.equal(p.markdown, '');
    assert.deepEqual(p.citations, []);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('searchChatGPTScraper / searchGeminiScraper', () => {
  it('ChatGPT app answer: normalised links, unlinked sources appended, app source and evidence', async () => {
    vendorMock.script({ dataforseoLlmScraper: [vendorMock.jsonReply(chatgptLive)] });
    const r = await engine.searchChatGPTScraper('best crm for small teams', ctx, { market: MARKET });
    assert.match(r.answer, /\[hubspot\.com\]\(https:\/\/www\.hubspot\.com\/products\/crm\?utm_source=chatgpt\.com\)/, 'inline links kept as written');
    assert.match(r.answer, /\n\nSources: \[example-reviews\.com\]\(https:\/\/www\.example-reviews\.com\/zoho-crm-review\) \[capterra\.com\]/, 'cited sources the text does not link are appended');
    assert.doesNotMatch(r.answer, /127\.0\.0\.1/);
    assert.equal(r.source, 'app');
    assert.equal(r.provider, 'dataforseo_llm_scraper');
    assert.equal(r.modelVariant, 'chatgpt-app');
    assert.equal(r.citationsEmbedded, true);
    assert.equal(r.costUsd, 0.004);
    assert.equal(r.searchResultsCount, 3);
    assert.deepEqual(r.market, MARKET);
    assert.ok(r.answeredAt instanceof Date);
  });

  it('Gemini app answer: a numbered marker link reads as its domain; fanoutUnavailable', async () => {
    vendorMock.script({ dataforseoLlmScraper: [vendorMock.jsonReply(geminiLive)] });
    const r = await engine.searchGeminiScraper('best crm for small teams', ctx, { market: MARKET });
    assert.match(r.answer, /cheaper option \[freshworks\.com\]\(https:\/\/www\.freshworks\.com\/crm\/sales\/\)/);
    assert.match(r.answer, /Sources: \[zoho\.com\]\(https:\/\/www\.zoho\.com\/crm\/\)$/);
    assert.equal(r.fanoutUnavailable, true);
    assert.deepEqual(r.fanoutQueries, []);
    assert.equal(r.modelVariant, 'gemini-app');
  });

  it('image blocks are dropped from the answer (not prose; their URLs are not citations)', async () => {
    const { stripMarkdownImages } = engine.__test;
    assert.equal(
      stripMarkdownImages('![en.wikipedia.org/wiki/al...](https://upload.wikimedia.org/a_(b).jpg) Einstein was a physicist [w](https://en.wikipedia.org/wiki/A).\n\n\n![x](https://i.com/y.png)'),
      'Einstein was a physicist [w](https://en.wikipedia.org/wiki/A).',
    );
    assert.equal(stripMarkdownImages('a ![broken (no link) b'), 'a ![broken (no link) b');
    const d = clone(chatgptLive);
    d.tasks[0].result[0].markdown = '![hubspot.com/crm](https://cdn.hubspot.com/logo.png)\n\n' + d.tasks[0].result[0].markdown;
    vendorMock.script({ dataforseoLlmScraper: [vendorMock.jsonReply(d)] });
    const r = await engine.searchChatGPTScraper('q', ctx, { market: MARKET });
    assert.doesNotMatch(r.answer, /cdn\.hubspot\.com/);
    assert.match(r.answer, /^Here are strong CRM picks/);
  });

  it('empty markdown is an ERROR for the app engines (never noAnswer); the cost is still booked', async () => {
    const d = clone(chatgptLive);
    d.tasks[0].result[0].markdown = '';
    d.tasks[0].result[0].items = [];
    vendorMock.script({ dataforseoLlmScraper: [vendorMock.jsonReply(d)] });
    await assert.rejects(() => engine.searchChatGPTScraper('q', ctx, { market: MARKET }), (e) => e.kind === 'empty' && !e.noAnswer);
    await settle();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].costUsd, 0.004);
  });

  it('ledger: one row per call, the reported cost as a dataforseo fee line (K7)', async () => {
    vendorMock.script({ dataforseoLlmScraper: [vendorMock.jsonReply(chatgptLive), vendorMock.jsonReply(geminiLive)] });
    await engine.searchChatGPTScraper('q', ctx, { market: MARKET });
    await engine.searchGeminiScraper('q', ctx, { market: MARKET });
    await settle();
    assert.equal(rows.length, 2);
    const [a, b] = rows;
    assert.equal(a.model, 'dataforseo/llm_scraper/chat_gpt');
    assert.equal(a.provider, 'dataforseo');
    assert.equal(a.pricing, 'vendor_reported');
    assert.equal(a.costUsd, 0.004);
    assert.equal(a.unknownModel, false);
    assert.deepEqual(a.fees, [{ vendor: 'dataforseo', kind: 'llm_scraper_chat_gpt', units: 1, unitUsd: 0.004, usd: 0.004 }]);
    assert.equal(a.runId, 'scan1');
    assert.equal(a.promptId, 'p1');
    assert.equal(a.metadata.engine, 'chatgpt');
    assert.equal(a.metadata.platform, 'chatgpt');
    assert.equal(b.model, 'dataforseo/llm_scraper/gemini');
    assert.equal(b.fees[0].kind, 'llm_scraper_gemini');
  });

  it('ledger: a task error after HTTP 200 is booked (DataForSEO billed it); an HTTP error is not', async () => {
    vendorMock.script({ dataforseoLlmScraper: [
      vendorMock.jsonReply(envelope({ task: 40102, cost: 0.004 })),
      { status: 402, text: 'Payment Required' },
    ] });
    await assert.rejects(() => engine.searchChatGPTScraper('q', ctx, { market: MARKET }), (e) => e.kind === 'no_results');
    await assert.rejects(() => engine.searchChatGPTScraper('q', ctx, { market: MARKET }), (e) => e.account === true);
    await settle();
    assert.deepEqual(rows.map((r) => r.costUsd), [0.004]);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('provider chain (searchPlatform): scraper first, API fallback with a daily cap', () => {
  it('scraper on (default chatgpt,gemini): the app answers, the API is never called', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    vendorMock.script({ dataforseoLlmScraper: [vendorMock.jsonReply(chatgptLive)] });
    const r = await searchPlatform('chatgpt', 'q', ctx, { market: MARKET });
    assert.equal(r.source, 'app');
    assert.equal(openAiCalls().length, 0);
    assert.equal(scraperCalls().length, 1);
  });

  it('one retry on a 5xx (two scraper calls, never three), then the app answers', { timeout: 20_000 }, async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    vendorMock.script({ dataforseoLlmScraper: [{ status: 500, text: 'down' }, vendorMock.jsonReply(chatgptLive)] });
    const r = await searchPlatform('chatgpt', 'q', ctx, { market: MARKET });
    assert.equal(r.source, 'app');
    assert.equal(scraperCalls().length, 2);
    assert.equal(openAiCalls().length, 0);
  });

  it('scraper fails twice: the API answers once, labelled api with fallbackFrom scraper', { timeout: 20_000 }, async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    vendorMock.script({
      dataforseoLlmScraper: [{ status: 500, text: 'down' }, { status: 503, text: 'down' }],
      chatgpt: [vendorMock.jsonReply(chatgptResponses)],
    });
    const r = await searchPlatform('chatgpt', 'q', ctx, { market: MARKET });
    assert.equal(scraperCalls().length, 2);
    assert.equal(openAiCalls().length, 1);
    assert.equal(r.source, 'api');
    assert.equal(r.provider, 'openai_responses');
    assert.equal(r.fallbackFrom, 'scraper');
    assert.equal(r.modelVariant, 'gpt-6-luna-responses');
    assert.equal(await fallbackBudget.usedToday(), 1);
  });

  it('an account error (HTTP 402) is not retried on the scraper; straight to the API', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    vendorMock.script({
      dataforseoLlmScraper: [{ status: 402, text: 'Payment Required' }],
      chatgpt: [vendorMock.jsonReply(chatgptResponses)],
    });
    const r = await searchPlatform('chatgpt', 'q', ctx, { market: MARKET });
    assert.equal(scraperCalls().length, 1);
    assert.equal(r.fallbackFrom, 'scraper');
  });

  it('TRACKER_API_FALLBACK=off: the scraper error is the result; no API call', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    process.env.TRACKER_API_FALLBACK = 'off';
    vendorMock.script({ dataforseoLlmScraper: [vendorMock.jsonReply(envelope({ task: 40102 }))] });
    await assert.rejects(() => searchPlatform('chatgpt', 'q', ctx, { market: MARKET }), (e) => e.kind === 'no_results');
    assert.equal(openAiCalls().length, 0);
  });

  it('no API key: the scraper error is the result', async () => {
    vendorMock.script({ dataforseoLlmScraper: [vendorMock.jsonReply(envelope({ task: 40102 }))] });
    await assert.rejects(() => searchPlatform('gemini', 'q', ctx, { market: MARKET }), (e) => e.kind === 'no_results');
    assert.equal(vendorMock.calls.filter((c) => c.vendor === 'gemini').length, 0);
  });

  it('over the daily cap: the engine errors (noRetry, fallbackCapped), no API call', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    process.env.TRACKER_API_FALLBACK_DAILY_CAP = '1';
    vendorMock.script({
      dataforseoLlmScraper: [vendorMock.jsonReply(envelope({ task: 40102 })), vendorMock.jsonReply(envelope({ task: 40102 }))],
      chatgpt: [vendorMock.jsonReply(chatgptResponses)],
    });
    const first = await searchPlatform('chatgpt', 'q', ctx, { market: MARKET });
    assert.equal(first.fallbackFrom, 'scraper');
    await assert.rejects(() => searchPlatform('chatgpt', 'q2', ctx, { market: MARKET }), (e) => e.fallbackCapped === true && e.noRetry === true);
    assert.equal(openAiCalls().length, 1, 'the second prompt never reached the API');
  });

  it('cap 0 means no fallback at all: the scraper error is the result, no cap alert (review fix)', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    process.env.TRACKER_API_FALLBACK_DAILY_CAP = '0';
    const ops = spyOps();
    try {
      vendorMock.script({ dataforseoLlmScraper: [vendorMock.jsonReply(envelope({ task: 40102 }))] });
      await assert.rejects(() => searchPlatform('chatgpt', 'q', ctx, { market: MARKET }), (e) => e.kind === 'no_results' && !e.fallbackCapped);
      assert.equal(openAiCalls().length, 0);
      assert.deepEqual(ops.raised.map((a) => a.key), [], 'no tracker.api-fallback-cap alert');
    } finally {
      ops.restore();
    }
  });

  it('task 40107 (model response timeout): one scraper retry, then the app answers; no account alert (review fix)', { timeout: 20_000 }, async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    const ops = spyOps();
    try {
      vendorMock.script({ dataforseoLlmScraper: [vendorMock.jsonReply(envelope({ task: 40107, cost: 0 })), vendorMock.jsonReply(chatgptLive)] });
      const r = await searchPlatform('chatgpt', 'q', ctx, { market: MARKET });
      assert.equal(r.source, 'app');
      assert.equal(scraperCalls().length, 2);
      assert.equal(openAiCalls().length, 0, 'no paid API fallback');
      assert.deepEqual(ops.raised, []);
    } finally {
      ops.restore();
    }
  });

  it('top 40209 (too many simultaneous queries): retried after Retry-After, no alert; 40202 never reads as "no funds"', { timeout: 20_000 }, async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    const ops = spyOps();
    try {
      vendorMock.script({ dataforseoLlmScraper: [vendorMock.jsonReply(envelope({ top: 40209, cost: 0 }), { headers: { 'Retry-After': '1' } }), vendorMock.jsonReply(chatgptLive)] });
      const r = await searchPlatform('chatgpt', 'q', ctx, { market: MARKET });
      assert.equal(r.source, 'app');
      assert.equal(scraperCalls().length, 2);
      assert.deepEqual(ops.raised, []);
    } finally {
      ops.restore();
    }
  });

  it('withRetry waits a vendor\'s retryAfterMs when it is longer than the backoff (capped at 60 s)', { timeout: 20_000 }, async () => {
    let n = 0;
    const t0 = Date.now();
    const out = await engine.__test.withRetry(async () => {
      n++;
      if (n === 1) throw new llmScraper.ScraperError('rate limited', { kind: 'rate_limit', retryAfterMs: 1600 });
      return 'ok';
    }, 1);
    assert.equal(out, 'ok');
    assert.ok(Date.now() - t0 >= 1500, `waited ${Date.now() - t0} ms`);
  });

  it('alerts: 40210 opens tracker.llm-scraper as funds, 40100 as account; rate limits and 40107 open none', async () => {
    const ops = spyOps();
    try {
      vendorMock.script({ dataforseoLlmScraper: [
        vendorMock.jsonReply(envelope({ task: 40210, cost: 0 })),
        vendorMock.jsonReply(envelope({ top: 40100, cost: 0 })),
        vendorMock.jsonReply(envelope({ top: 40202, cost: 0 })),
        vendorMock.jsonReply(envelope({ task: 40107, cost: 0 })),
      ] });
      for (let i = 0; i < 4; i++) await assert.rejects(() => engine.searchChatGPTScraper('q', ctx, { market: MARKET }));
      assert.deepEqual(ops.raised.map((a) => [a.key, a.cause]), [['tracker.llm-scraper', 'funds'], ['tracker.llm-scraper', 'account']]);
    } finally {
      ops.restore();
    }
  });

  it('a client-side timeout books the list price as an estimate (the vendor most likely billed it)', async () => {
    // What fetch throws when our AbortController fires.
    const aborted = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    vendorMock.script({ dataforseoLlmScraper: [{ error: aborted }] });
    await assert.rejects(() => engine.searchChatGPTScraper('q', ctx, { market: MARKET }), (e) => e.kind === 'timeout' && e.noRetry === false);
    await settle();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].pricing, 'estimate');
    assert.deepEqual(rows[0].fees, [{ vendor: 'dataforseo', kind: 'llm_scraper_chat_gpt_timeout', units: 1, unitUsd: 0.004, usd: 0.004 }]);
  });

  it('TRACKER_SCRAPER_ENGINES=gemini: ChatGPT goes to its API directly (source api, no fallbackFrom)', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    process.env.TRACKER_SCRAPER_ENGINES = 'gemini';
    vendorMock.script({ chatgpt: [vendorMock.jsonReply(chatgptResponses)] });
    const r = await searchPlatform('chatgpt', 'q', ctx, { market: MARKET });
    assert.equal(r.source, 'api');
    assert.equal(r.fallbackFrom, undefined);
    assert.equal(scraperCalls().length, 0);
  });

  it('no DataForSEO credentials: ChatGPT is API only (today\'s path)', async () => {
    delete process.env.DATAFORSEO_LOGIN;
    process.env.CHATGPT_API_KEY = 'sk-test';
    vendorMock.script({ chatgpt: [vendorMock.jsonReply(chatgptResponses)] });
    const r = await searchPlatform('chatgpt', 'q', ctx, {});
    assert.equal(r.source, 'api');
    assert.equal(scraperCalls().length, 0);
  });
});

describe('engine availability and the cost guard path', () => {
  it('ChatGPT / Gemini run on the scraper alone (no API key needed)', () => {
    assert.equal(platformUnavailableReason('chatgpt'), '');
    assert.equal(platformUnavailableReason('gemini'), '');
    assert.deepEqual(engine.getAvailablePlatformIdsSilent().filter((id) => ['chatgpt', 'gemini'].includes(id)), ['chatgpt', 'gemini']);
  });

  it('scraper off and no key: unavailable, the reason names the key', () => {
    process.env.TRACKER_SCRAPER_ENGINES = 'off';
    assert.match(platformUnavailableReason('chatgpt'), /CHATGPT_API_KEY not set/);
    assert.deepEqual(engines.scraperEngines(), []);
  });

  it('TRACKER_SCRAPER_ENGINES parsing: default both, unknown ids ignored', () => {
    assert.deepEqual(engines.scraperEngines(), ['chatgpt', 'gemini']);
    process.env.TRACKER_SCRAPER_ENGINES = 'Gemini, claude';
    assert.deepEqual(engines.scraperEngines(), ['gemini']);
  });

  it('cost guard enginePath: scraper engines are vendor path; API engines stay api', () => {
    assert.equal(trackerCostGuard.enginePath('chatgpt'), 'vendor');
    assert.equal(trackerCostGuard.enginePath('claude'), 'api');
    process.env.TRACKER_SCRAPER_ENGINES = 'off';
    assert.equal(trackerCostGuard.enginePath('chatgpt'), 'api');
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('runScan with app answers', () => {
  const tracker = { domain: 'hubspot.com', defaultModels: ['chatgpt', 'gemini'] };
  const prompts = [{ _id: 'p1', prompt: 'best crm for small teams' }];

  it('stores source, provider, answeredAt, sources, searchResultsCount, market, modelVariant; Gemini answer not re-embedded', async () => {
    vendorMock.script({ dataforseoLlmScraper: [
      (url) => vendorMock.jsonReply(url.includes('/chat_gpt/') ? chatgptLive : geminiLive),
      (url) => vendorMock.jsonReply(url.includes('/chat_gpt/') ? chatgptLive : geminiLive),
    ] });
    const out = await engine.runScan(tracker, prompts, [], async () => {}, ctx);
    const byId = Object.fromEntries(out.results[0].platforms.map((p) => [p.platformId, p]));
    const c = byId.chatgpt;
    assert.equal(c.error, false);
    assert.equal(c.source, 'app');
    assert.equal(c.provider, 'dataforseo_llm_scraper');
    assert.equal(c.modelVariant, 'chatgpt-app');
    assert.equal(c.vendorModel, 'gpt-4o');
    assert.ok(c.answeredAt instanceof Date);
    assert.equal(c.searchResultsCount, 3);
    assert.equal(c.sources.length, 4);
    assert.equal(c.brandEntities.length, 2);
    assert.equal(c.market.locationCode, 2840);
    assert.deepEqual(c.fanoutQueries, ['best crm for small teams 2026', 'hubspot vs pipedrive small business']);
    assert.equal(c.mentioned, true, 'the analysis ran on the app answer');
    const g = byId.gemini;
    assert.equal(g.source, 'app');
    assert.equal(g.fanoutUnavailable, true);
    assert.equal((g.aiResponse.match(/Sources:/g) || []).length, 1, 'one Sources line: runScan did not embed again');
    // The schema keeps every new field (Mongoose strict mode drops unknown ones).
    const doc = new AiTrackerScan({ trackerId: '64b000000000000000000001', results: out.results }).toObject();
    const stored = doc.results[0].platforms.find((p) => p.platformId === 'chatgpt');
    for (const k of ['source', 'provider', 'answeredAt', 'sources', 'searchResultsCount', 'brandEntities', 'checkUrl', 'vendorModel', 'market']) {
      assert.ok(stored[k] !== undefined, `schema keeps ${k}`);
    }
    assert.equal(stored.sources[0].domain, 'hubspot.com');
  });

  it('a capped fallback is an error result for that engine (not billed)', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    process.env.TRACKER_API_FALLBACK_DAILY_CAP = '1';
    assert.equal((await fallbackBudget.take('chatgpt')).ok, true, 'today\'s one fallback call is used up front');
    const t = { domain: 'hubspot.com', defaultModels: ['chatgpt'] };
    vendorMock.script({ dataforseoLlmScraper: [vendorMock.jsonReply(envelope({ task: 40102 }))] });
    const out = await engine.runScan(t, prompts, [], async () => {}, ctx);
    assert.equal(out.results[0].platforms[0].error, true);
    assert.equal(openAiCalls().length, 0);
  });

  it('older results (no source fields) stay as they were: copyAnswerSource writes only what is present', () => {
    const pr = { platformId: 'perplexity' };
    copyAnswerSource(pr, { answer: 'x', citations: [] });
    assert.deepEqual(pr, { platformId: 'perplexity' });
    copyAnswerSource(pr, { answer: 'x', citations: ['https://a.com/x'], source: 'api', provider: 'perplexity', modelVariant: 'sonar' });
    assert.deepEqual(pr.sources, [{ url: 'https://a.com/x', domain: 'a.com' }]);
    assert.equal(pr.source, 'api');
  });

  it('tracker review: Claude sources are the URLs its answer cites, not every page its web search returned', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    vendorMock.script({
      claude: [vendorMock.jsonReply({
        content: [
          {
            type: 'web_search_tool_result',
            content: [
              { type: 'web_search_result', url: 'https://cited.com/a' },
              { type: 'web_search_result', url: 'https://yourpage.com/not-cited' },
            ],
          },
          { type: 'text', text: 'Cited leads this space.', citations: [{ type: 'web_search_result_location', url: 'https://cited.com/a' }] },
        ],
        usage: { input_tokens: 60, output_tokens: 25 },
      })],
    });
    const result = await searchPlatform('claude', 'best crm', ctx);
    assert.deepEqual(result.citedUrls, ['https://cited.com/a']);
    assert.ok(result.citations.includes('https://yourpage.com/not-cited'), 'citations keep every search result (embed path)');
    const pr = { platformId: 'claude' };
    copyAnswerSource(pr, result);
    assert.deepEqual(pr.sources.map((x) => x.url), ['https://cited.com/a']);
  });
});

describe('answerSourceFields (what the API serves)', () => {
  const { answerSourceFields } = require('../../src/services/aiTrackerAnswerSource');
  const stored = {
    platformId: 'chatgpt', source: 'app', provider: 'dataforseo_llm_scraper', answeredAt: new Date('2026-12-18T02:26:26Z'),
    market: { locationCode: 2840, languageCode: 'en', label: 'United States, English' },
    sources: [{ url: 'https://a.com/x', domain: 'a.com', title: 'A', snippet: null, sourceName: null, publicationDate: new Date('2026-11-02T10:00:00Z') }],
    searchResultsCount: 3, brandEntities: [{ title: 'HubSpot', category: 'software' }], checkUrl: 'https://chatgpt.com/?q=x', vendorModel: 'gpt-4o',
  };

  it('labels only by default; evidence on request', () => {
    assert.deepEqual(answerSourceFields(stored), {
      source: 'app', provider: 'dataforseo_llm_scraper', answeredAt: '2026-12-18T02:26:26.000Z',
      market: { locationCode: 2840, languageCode: 'en', label: 'United States, English' },
    });
    const ev = answerSourceFields(stored, { evidence: true });
    assert.equal(ev.sources[0].publicationDate, '2026-11-02T10:00:00.000Z');
    assert.equal(ev.searchResultsCount, 3);
    assert.equal(ev.checkUrl, 'https://chatgpt.com/?q=x');
    assert.equal(ev.vendorModel, 'gpt-4o');
  });

  it('an older result serves nothing extra; a fallback answer says so', () => {
    assert.deepEqual(answerSourceFields({ platformId: 'claude', aiResponse: 'x' }, { evidence: true }), {});
    assert.deepEqual(answerSourceFields({ source: 'api', provider: 'openai_responses', fallbackFrom: 'scraper' }), { source: 'api', provider: 'openai_responses', fallbackFrom: 'scraper' });
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('Claude on Haiku 5.5', () => {
  beforeEach(() => { process.env.ANTHROPIC_API_KEY = 'sk-ant-test'; });

  it('request body: claude-haiku-5-5, thinking disabled, no sampling params, web_search_20250305 max_uses 1', async () => {
    vendorMock.script({ claude: [vendorMock.jsonReply(claudeClean)] });
    const r = await engine.searchClaude('best seo tools', ctx);
    const body = JSON.parse(vendorMock.calls[0].body);
    assert.equal(body.model, 'claude-haiku-5-5');
    assert.deepEqual(body.thinking, { type: 'disabled' });
    for (const k of ['temperature', 'top_p', 'top_k']) assert.equal(k in body, false, `${k} not sent`);
    assert.equal(body.max_tokens, 4096, 'Haiku 5.5 counts about 30% more tokens: room for a full cited answer');
    assert.equal('output_config' in body, false, 'Haiku: no effort field');
    assert.deepEqual(body.tools, [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }]);
    assert.equal(vendorMock.calls[0].url, 'https://api.anthropic.com/v1/messages');
    // The clean fixture still parses (content blocks read by type).
    assert.match(r.answer, /SupaRank stands out/);
    assert.deepEqual(r.citations, ['https://suparank.com/features', 'https://ahrefs.com/blog/seo-tools']);
    assert.deepEqual(r.fanoutQueries, ['best seo tools 2026']);
    assert.equal(r.modelVariant, 'claude-haiku-5-5');
    assert.equal(r.source, 'api');
    assert.equal(r.provider, 'anthropic');
  });

  it('TRACKER_CLAUDE_MODEL overrides the model, request and ledger; Sonnet 5.5 gets effort low, never thinking disabled (a 400 there)', async () => {
    process.env.TRACKER_CLAUDE_MODEL = 'claude-sonnet-5-5';
    vendorMock.script({ claude: [vendorMock.jsonReply(claudeClean)] });
    await engine.searchClaude('q', ctx);
    await settle();
    const body = JSON.parse(vendorMock.calls[0].body);
    assert.equal(body.model, 'claude-sonnet-5-5');
    assert.equal('thinking' in body, false);
    assert.deepEqual(body.output_config, { effort: 'low' });
    assert.equal(rows[0].model, 'claude-sonnet-5-5');
  });

  it('thinking / effort fields per model (review fix: disabled only for the Haiku family)', () => {
    const f = engine.__test.claudeThinkingFields;
    const disabled = { thinking: { type: 'disabled' } };
    const low = { output_config: { effort: 'low' } };
    assert.deepEqual(f('claude-haiku-5-5'), disabled);
    assert.deepEqual(f('claude-haiku-4-5'), disabled);
    assert.deepEqual(f('claude-haiku-4-5-20251001'), disabled, 'the Haiku 4.5 rollback id');
    assert.deepEqual(f('claude-opus-5-5'), low);
    assert.deepEqual(f('claude-sonnet-5-5'), low);
    assert.deepEqual(f('claude-opus-5'), low);
    assert.deepEqual(f('claude-fable-5-2'), low);
    assert.deepEqual(f('claude-opus-4-6'), low);
    assert.deepEqual(f('claude-opus-4-5-20251101'), low, 'Opus 4.5 takes effort');
    assert.deepEqual(f('claude-sonnet-4-5'), {}, 'Sonnet 4.5 rejects effort');
    assert.deepEqual(f('claude-sonnet-4-20250514'), {}, 'a date suffix is not a minor version');
    assert.deepEqual(f('claude-3-5-haiku-latest'), {});
  });

  it('stop_reason max_tokens: the truncated answer is kept and flagged (logged, as Gemini MAX_TOKENS)', async () => {
    const d = clone(claudeClean);
    d.stop_reason = 'max_tokens';
    vendorMock.script({ claude: [vendorMock.jsonReply(d)] });
    const r = await engine.searchClaude('q', ctx);
    assert.equal(r.truncated, true);
    assert.match(r.answer, /SupaRank stands out/);
  });

  it('thinking blocks are skipped: only text blocks make the answer', async () => {
    const d = clone(claudeClean);
    d.content.unshift({ type: 'thinking', thinking: 'internal notes, not the answer' });
    vendorMock.script({ claude: [vendorMock.jsonReply(d)] });
    const r = await engine.searchClaude('q', ctx);
    assert.doesNotMatch(r.answer, /internal notes/);
  });

  it('stop_reason refusal is a noRetry error: one call only through searchPlatform; the call is still booked', async () => {
    vendorMock.script({ claude: [vendorMock.jsonReply(claudeRefusal), vendorMock.jsonReply(claudeRefusal), vendorMock.jsonReply(claudeRefusal)] });
    await assert.rejects(() => searchPlatform('claude', 'q', ctx, {}), (e) => e.noRetry === true && e.refusal === true);
    assert.equal(vendorMock.calls.filter((c) => c.vendor === 'claude').length, 1);
    await settle();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].model, 'claude-haiku-5-5');
    assert.deepEqual(rows[0].fees, [{ vendor: 'anthropic', kind: 'web_search', units: 1, unitUsd: 0.01, usd: 0.01 }]);
  });

  it('ledger: tokens at the Haiku 5.5 price plus $0.01 per web search (usage.server_tool_use)', async () => {
    const d = clone(claudeClean);
    d.usage = { input_tokens: 10000, output_tokens: 1000, server_tool_use: { web_search_requests: 1 } };
    vendorMock.script({ claude: [vendorMock.jsonReply(d)] });
    await engine.searchClaude('q', ctx);
    await settle();
    const row = rows[0];
    assert.equal(row.unknownModel, false);
    assert.equal(row.pricing, 'registry');
    assert.ok(Math.abs(row.tokenCostUsd - (10000 * 0.10 + 1000 * 0.50) / 1e6) < 1e-12);
    assert.ok(Math.abs(row.costUsd - (row.tokenCostUsd + 0.01)) < 1e-12);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('OpenAI API path on gpt-6-luna', () => {
  beforeEach(() => { process.env.CHATGPT_API_KEY = 'sk-test'; });

  it('ChatGPT Responses: gpt-6-luna, reasoning effort low, web_search, no temperature', async () => {
    vendorMock.script({ chatgpt: [vendorMock.jsonReply(chatgptResponses)] });
    const r = await engine.searchChatGPT('best seo tools', ctx);
    const body = JSON.parse(openAiCalls()[0].body);
    assert.equal(openAiCalls()[0].url, 'https://api.openai.com/v1/responses');
    assert.equal(body.model, 'gpt-6-luna');
    assert.deepEqual(body.reasoning, { effort: 'low' });
    assert.deepEqual(body.tools, [{ type: 'web_search', search_context_size: 'low' }]);
    assert.equal('temperature' in body, false);
    assert.equal(body.store, false);
    assert.equal(r.modelVariant, 'gpt-6-luna-responses');
    assert.equal(r.source, 'api');
  });

  it('a failed primary goes to gpt-5.6-luna (CHATGPT_FALLBACK_MODEL), variant -responses-fallback', async () => {
    vendorMock.script({ chatgpt: [{ status: 500, text: 'down' }, vendorMock.jsonReply(chatgptResponses)] });
    const r = await engine.searchChatGPT('q', ctx);
    assert.deepEqual(openAiCalls().map((c) => JSON.parse(c.body).model), ['gpt-6-luna', 'gpt-5.6-luna']);
    assert.deepEqual(JSON.parse(openAiCalls()[1].body).reasoning, { effort: 'low' });
    assert.equal(r.modelVariant, 'gpt-5.6-luna-responses-fallback');
  });

  it('CHATGPT_MODEL / CHATGPT_FALLBACK_MODEL override; a non-reasoning model gets no reasoning field', async () => {
    process.env.CHATGPT_MODEL = 'gpt-4o-mini';
    process.env.CHATGPT_FALLBACK_MODEL = 'gpt-5-mini';
    vendorMock.script({ chatgpt: [{ status: 500, text: 'down' }, vendorMock.jsonReply(chatgptResponses)] });
    await engine.searchChatGPT('q', ctx);
    const [a, b] = openAiCalls().map((c) => JSON.parse(c.body));
    assert.equal(a.model, 'gpt-4o-mini');
    assert.equal('reasoning' in a, false);
    assert.equal(b.model, 'gpt-5-mini');
    assert.deepEqual(b.reasoning, { effort: 'low' });
  });

  it('ledger: tokens plus $0.01 per web_search_call item', async () => {
    vendorMock.script({ chatgpt: [vendorMock.jsonReply(chatgptResponses)] });
    await engine.searchChatGPT('q', ctx);
    await settle();
    const row = rows[0];
    assert.equal(row.model, 'gpt-6-luna');
    assert.equal(row.unknownModel, false);
    assert.deepEqual(row.fees, [{ vendor: 'openai', kind: 'web_search', units: 1, unitUsd: 0.01, usd: 0.01 }]);
    assert.ok(Math.abs(row.tokenCostUsd - (142 * 0.10 + 96 * 0.50) / 1e6) < 1e-12);
  });

  it('backup analyzer body: gpt-6-luna, reasoning_effort none, max_completion_tokens, json_schema strict, no temperature', () => {
    const b = backupAnalyzerBody('prompt');
    assert.equal(b.model, 'gpt-6-luna');
    assert.equal(b.reasoning_effort, 'none');
    assert.equal(b.max_completion_tokens, 4096);
    assert.equal('max_tokens' in b, false);
    assert.equal('temperature' in b, false);
    assert.equal(b.response_format.type, 'json_schema');
    const s = b.response_format.json_schema;
    assert.equal(s.strict, true);
    assert.deepEqual(s.schema.required, ['brands', 'citationUrls', 'sentiment']);
    assert.equal(s.schema.additionalProperties, false);
    // A non-reasoning override keeps the old JSON-mode body.
    const old = backupAnalyzerBody('prompt', 'gpt-4o-mini');
    assert.deepEqual(old.response_format, { type: 'json_object' });
    assert.equal(old.temperature, 0);
  });

  it('reasoning effort per model family', () => {
    const e = engine.openAiReasoningEffort;
    assert.equal(e('gpt-6-luna', 'none'), 'none');
    assert.equal(e('gpt-5.6-luna', 'low'), 'low');
    assert.equal(e('openai/gpt-5.4-nano', 'none'), 'none');
    assert.equal(e('gpt-5-mini', 'none'), 'minimal');
    assert.equal(e('o4-mini', 'none'), 'low');
    assert.equal(e('gpt-4o-mini', 'low'), null);
    assert.equal(e('gpt-5-pro', 'low'), null);
  });
});

describe('prompt suggestions (aiTrackerController.suggestPrompts) on gpt-6-luna', () => {
  const creditService = require('../../src/services/creditService');
  const tierService = require('../../src/services/tierService');
  const controller = require('../../src/controllers/aiTrackerController');
  const realDeduct = creditService.deductForRequest;
  const realTier = tierService.getOrgTierConfig;
  let seq = 0;
  const res = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
  const req = () => ({
    workspace: { _id: `ws_llm_${++seq}` }, user: { userId: 'u1' }, body: { domain: 'example.com' },
    creditContext: { deductionEnabled: true, orgId: 'org1', userId: 'u1', workspaceId: 'ws1', estimatedCredits: 10, featureKey: 'promptResearch' },
  });
  const suggestions = { suggestions: [{ prompt: 'best crm software', category: 'industry', reason: 'r' }] };
  const responsesReply = { output: [{ type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'example.com' } }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(suggestions) }] }], usage: { input_tokens: 10, output_tokens: 10 } };
  const chatReply = { choices: [{ message: { content: JSON.stringify(suggestions) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } };

  beforeEach(() => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    creditService.deductForRequest = async () => ({ deducted: 10 });
    tierService.getOrgTierConfig = async () => ({ tier: 'pro', config: {} });
  });
  afterEach(() => {
    creditService.deductForRequest = realDeduct;
    tierService.getOrgTierConfig = realTier;
  });

  it('Responses with web search: gpt-6-luna, effort low, json_schema strict', async () => {
    vendorMock.script({ chatgpt: [vendorMock.jsonReply(responsesReply)] });
    const r = res();
    await controller.suggestPrompts(req(), r);
    assert.equal(r.body.suggestions[0].prompt, 'best crm software');
    const body = JSON.parse(openAiCalls()[0].body);
    assert.equal(body.model, 'gpt-6-luna');
    assert.deepEqual(body.reasoning, { effort: 'low' });
    assert.equal(body.text.format.type, 'json_schema');
    assert.equal(body.text.format.strict, true);
    assert.equal(body.text.format.name, 'prompt_suggestions');
    assert.equal('temperature' in body, false);
    await settle();
    assert.equal(rows[0].model, 'gpt-6-luna');
  });

  it('Chat Completions fallback: reasoning_effort none, max_completion_tokens, json_schema, no temperature', async () => {
    vendorMock.script({ chatgpt: [{ status: 500, text: 'down' }, vendorMock.jsonReply(chatReply)] });
    const r = res();
    await controller.suggestPrompts(req(), r);
    assert.equal(r.body.suggestions[0].prompt, 'best crm software');
    const body = JSON.parse(openAiCalls()[1].body);
    assert.match(openAiCalls()[1].url, /\/v1\/chat\/completions$/);
    assert.equal(body.model, 'gpt-6-luna');
    assert.equal(body.reasoning_effort, 'none');
    assert.equal(body.max_completion_tokens, 2048);
    assert.equal(body.response_format.type, 'json_schema');
    assert.equal('temperature' in body, false);
    assert.equal('max_tokens' in body, false);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('ledger fee rows at the other engine call sites (K7)', () => {
  it('Gemini API: the grounding fee when the answer is grounded; freeQuotaEligible', async () => {
    process.env.GEMINI_API_KEY = 'g-test';
    vendorMock.script({ gemini: [vendorMock.jsonReply({
      candidates: [{ content: { parts: [{ text: 'HubSpot leads.' }] }, groundingMetadata: { webSearchQueries: ['crm'], groundingChunks: [{ web: { uri: 'https://hubspot.com/x' } }] } }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
    })] });
    const r = await engine.searchGemini('q', ctx);
    assert.equal(r.source, 'api');
    assert.equal(r.provider, 'gemini_api');
    await settle();
    assert.deepEqual(rows[0].fees, [{ vendor: 'google', kind: 'grounding', units: 1, unitUsd: 0.035, usd: 0.035 }]);
    assert.equal(rows[0].metadata.freeQuotaEligible, true);
  });

  it('Gemini API: an ungrounded answer books no grounding fee', async () => {
    process.env.GEMINI_API_KEY = 'g-test';
    vendorMock.script({ gemini: [vendorMock.jsonReply({ candidates: [{ content: { parts: [{ text: 'x' }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } })] });
    await engine.searchGemini('q', ctx);
    await settle();
    assert.equal(rows[0].fees, undefined);
    assert.equal(rows[0].pricing, 'registry');
  });

  it('Perplexity: usage.cost booked as reported; without it the request fee as an estimate', async () => {
    process.env.PERPLEXITY_API_KEY = 'p-test';
    const withCost = clone(perplexityClean);
    withCost.usage = { prompt_tokens: 10, completion_tokens: 10, cost: { total_cost: 0.0062 } };
    vendorMock.script({ perplexity: [vendorMock.jsonReply(withCost), vendorMock.jsonReply(perplexityClean)] });
    const r = await engine.searchPerplexity('q', ctx);
    assert.equal(r.provider, 'perplexity');
    await engine.searchPerplexity('q', ctx);
    await settle();
    assert.equal(rows[0].costUsd, 0.0062);
    assert.equal(rows[0].pricing, 'vendor_reported');
    assert.equal(rows[1].pricing, 'estimate');
    assert.deepEqual(rows[1].fees, [{ vendor: 'perplexity', kind: 'request', units: 1, unitUsd: 0.005, usd: 0.005 }]);
  });

  it('Google AI Mode: the reported cost as a serp fee line', async () => {
    const live = require('./fixtures/dataforseo-ai-mode-live.json');
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(live)] });
    await engine.searchGoogleAiMode('q', ctx);
    await settle();
    assert.deepEqual(rows[0].fees, [{ vendor: 'dataforseo', kind: 'serp_ai_mode', units: 1, unitUsd: 0.004, usd: 0.004 }]);
    assert.equal(rows[0].costUsd, 0.004);
    assert.equal(rows[0].pricing, 'vendor_reported');
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('priority mode (optional, TRACKER_SCRAPER_MODE_SCHEDULED=priority; default live)', () => {
  /** A scripted DataForSEO LLM Scraper: task_post creates ids from the tags; task_get pending N times then ready. */
  function queueVendor({ pendingReads = 1, postCost = 0.0024, failTag = null, firstRead = null, taskCode = null } = {}) {
    const reads = new Map();
    const fn = (url, init) => {
      if (url.endsWith('/task_post')) {
        const body = JSON.parse(init.body);
        return vendorMock.jsonReply({
          status_code: 20000, cost: postCost * body.length,
          tasks: body.map((t, i) => (t.tag === failTag
            ? { id: `bad${i}`, status_code: 40501, status_message: 'Invalid Field', cost: 0, data: { tag: t.tag } }
            : { id: `task-${i}-${t.tag.split('|')[1]}`, status_code: 20100, status_message: 'Task Created.', cost: postCost, data: { tag: t.tag } })),
        });
      }
      const m = url.match(/task_get\/advanced\/(.+)$/);
      if (m) {
        const n = (reads.get(m[1]) || 0) + 1;
        reads.set(m[1], n);
        if (n === 1 && firstRead) return firstRead;
        if (n <= pendingReads) return vendorMock.jsonReply({ status_code: 20000, cost: 0, tasks: [{ id: m[1], status_code: 40602, status_message: 'Task In Queue.', result: null }] });
        if (taskCode) return vendorMock.jsonReply(envelope({ task: taskCode, cost: 0 }));
        return vendorMock.jsonReply(chatgptLive);
      }
      return vendorMock.jsonReply(chatgptLive); // live/advanced
    };
    fn.repeat = true;
    return fn;
  }
  const kinds = () => scraperCalls().map((c) => (c.url.endsWith('/task_post') ? 'post' : c.url.includes('/task_get/') ? 'get' : 'live'));
  const tracker = { domain: 'hubspot.com', defaultModels: ['chatgpt'] };
  const prompts = [{ _id: 'p1', prompt: 'best crm' }, { _id: 'p2', prompt: 'C++ crm 20%' }];
  const cronCtx = { ...ctx, trigger: 'cron', promptId: null };

  beforeEach(() => { process.env.TRACKER_SCRAPER_POLL_MS = '0'; });

  it('llmScraper.postTasks: 100 per POST, priority 2, tag, encoded keyword; ids matched by tag', async () => {
    vendorMock.script({ dataforseoLlmScraper: [queueVendor({ failTag: 'r|q7|chatgpt' })] });
    const items = Array.from({ length: 150 }, (_, i) => ({ prompt: i === 0 ? 'C++ 20%' : `q${i}`, tag: `r|q${i}|chatgpt` }));
    const out = await llmScraper.postTasks('chatgpt', items, { market: MARKET });
    const posts = scraperCalls();
    assert.equal(posts.length, 2);
    assert.match(posts[0].url, /\/ai_optimization\/chat_gpt\/llm_scraper\/task_post$/);
    const b0 = JSON.parse(posts[0].body);
    assert.equal(b0.length, 100);
    assert.equal(JSON.parse(posts[1].body).length, 50);
    assert.deepEqual(b0[0], { keyword: 'C%2B%2B 20%25', location_code: 2840, language_code: 'en', priority: 2, force_web_search: false, tag: 'r|q0|chatgpt' });
    assert.equal(out.length, 150);
    assert.equal(out[0].id, 'task-0-q0');
    assert.equal(out[0].costUsd, 0.0024);
    assert.equal(out[7].id, null);
    assert.match(out[7].error, /40501/);
  });

  it('llmScraper.postTasks: a failed POST gives every item of the batch an error', async () => {
    vendorMock.script({ dataforseoLlmScraper: [{ status: 500, text: 'down' }] });
    const out = await llmScraper.postTasks('gemini', [{ prompt: 'a', tag: 't1' }, { prompt: 'b', tag: 't2' }], { market: MARKET });
    assert.deepEqual(out.map((r) => r.id), [null, null]);
    assert.match(out[0].error, /500/);
  });

  it('llmScraper.getTaskAdvanced: pending (40602), ready, task error', async () => {
    vendorMock.script({ dataforseoLlmScraper: [
      vendorMock.jsonReply({ status_code: 20000, tasks: [{ status_code: 40602, status_message: 'Task In Queue.' }] }),
      vendorMock.jsonReply(chatgptLive),
      vendorMock.jsonReply(envelope({ task: 40102 })),
    ] });
    assert.deepEqual(await llmScraper.getTaskAdvanced('chatgpt', 'abc'), { status: 'pending' });
    const ready = await llmScraper.getTaskAdvanced('chatgpt', 'abc');
    assert.equal(ready.status, 'ready');
    await assert.rejects(() => llmScraper.getTaskAdvanced('chatgpt', 'abc'), (e) => e.kind === 'no_results');
    assert.match(scraperCalls()[0].url, /\/chat_gpt\/llm_scraper\/task_get\/advanced\/abc$/);
    assert.equal(scraperCalls()[0].method, 'GET');
  });

  it('llmScraper.getTaskAdvanced: noRetry = "reading again cannot help" (review fix)', async () => {
    vendorMock.script({ dataforseoLlmScraper: [
      { status: 503, text: 'down' },
      { error: new Error('ECONNRESET') },
      { status: 200, text: '<html>' },
      vendorMock.jsonReply(envelope({ top: 40209, cost: 0 })),
      { status: 404, text: 'nope' },
      vendorMock.jsonReply(envelope({ task: 40107, cost: 0 })),
      vendorMock.jsonReply(envelope({ top: 40210, cost: 0 })),
    ] });
    const want = [
      { noRetry: false, kind: 'http' },
      { noRetry: false, kind: 'network' },
      { noRetry: false, kind: 'parse' },
      { noRetry: false, kind: 'rate_limit', account: false },
      { noRetry: true, kind: 'http' },
      { noRetry: true, kind: 'vendor', account: false },
      { noRetry: true, kind: 'account', account: true, accountCause: 'funds' },
    ];
    for (const w of want) {
      await assert.rejects(() => llmScraper.getTaskAdvanced('chatgpt', 'abc'), (e) => {
        for (const [k, v] of Object.entries(w)) assert.equal(e[k], v, `${k}: ${e.message}`);
        return true;
      });
    }
  });

  it('a transient read error (HTTP 503) is polled again, not asked live (review fix)', async () => {
    process.env.TRACKER_SCRAPER_MODE_SCHEDULED = 'priority';
    vendorMock.script({ dataforseoLlmScraper: [queueVendor({ pendingReads: 0, firstRead: { status: 503, text: 'down' } })] });
    const out = await engine.runScan(tracker, prompts, [], async () => {}, cronCtx);
    assert.deepEqual(kinds(), ['post', 'get', 'get', 'get', 'get']);
    assert.ok(out.results.every((r) => r.platforms[0].error === false && r.platforms[0].source === 'app'));
  });

  it('a queued task with no results (40102) is not asked live (it would repeat and pay again); the API fallback answers', async () => {
    process.env.TRACKER_SCRAPER_MODE_SCHEDULED = 'priority';
    process.env.CHATGPT_API_KEY = 'sk-test';
    // Search answers from Responses; the backup analyzer (same host) is
    // refused, so the scan uses its regex analysis.
    const openAi = Object.assign((url) => (url.endsWith('/responses') ? vendorMock.jsonReply(chatgptResponses) : { status: 400, text: 'not scripted' }), { repeat: true });
    vendorMock.script({ dataforseoLlmScraper: [queueVendor({ pendingReads: 0, taskCode: 40102 })], chatgpt: [openAi] });
    const out = await engine.runScan(tracker, prompts, [], async () => {}, cronCtx);
    assert.deepEqual(kinds(), ['post', 'get', 'get']);
    assert.equal(openAiCalls().filter((c) => c.url.endsWith('/responses')).length, 2);
    assert.ok(out.results.every((r) => r.platforms[0].source === 'api' && r.platforms[0].fallbackFrom === 'scraper'));
  });

  it('a queued task that failed (40107) is asked live once', async () => {
    process.env.TRACKER_SCRAPER_MODE_SCHEDULED = 'priority';
    vendorMock.script({ dataforseoLlmScraper: [queueVendor({ pendingReads: 0, taskCode: 40107 })] });
    const out = await engine.runScan(tracker, prompts, [], async () => {}, cronCtx);
    assert.deepEqual(kinds(), ['post', 'get', 'live', 'get', 'live']);
    assert.ok(out.results.every((r) => r.platforms[0].error === false));
  });

  it('a scheduled scan queues every question once, reads them by id, and never calls live', async () => {
    process.env.TRACKER_SCRAPER_MODE_SCHEDULED = 'priority';
    vendorMock.script({ dataforseoLlmScraper: [queueVendor({ pendingReads: 1 })] });
    const out = await engine.runScan(tracker, prompts, [], async () => {}, cronCtx);
    assert.deepEqual(kinds().filter((k) => k === 'post'), ['post']);
    assert.equal(kinds().filter((k) => k === 'live').length, 0);
    assert.equal(kinds().filter((k) => k === 'get').length, 4, 'pending once, then ready, per prompt');
    for (const r of out.results) {
      assert.equal(r.platforms[0].error, false);
      assert.equal(r.platforms[0].source, 'app');
    }
    await settle();
    const search = rows.filter((r) => r.metadata.step === 'search');
    assert.deepEqual(search.map((r) => [r.promptId, r.costUsd, r.fees[0].kind]).sort(), [
      ['p1', 0.0024, 'llm_scraper_chat_gpt_priority'],
      ['p2', 0.0024, 'llm_scraper_chat_gpt_priority'],
    ]);
  });

  it('manual scans stay live even with priority mode on', async () => {
    process.env.TRACKER_SCRAPER_MODE_SCHEDULED = 'priority';
    vendorMock.script({ dataforseoLlmScraper: [queueVendor()] });
    await engine.runScan(tracker, prompts, [], async () => {}, { ...cronCtx, trigger: 'refresh_all' });
    assert.deepEqual(kinds(), ['live', 'live']);
  });

  it('default (live): a scheduled scan asks live', async () => {
    vendorMock.script({ dataforseoLlmScraper: [queueVendor()] });
    await engine.runScan(tracker, prompts, [], async () => {}, cronCtx);
    assert.deepEqual(kinds(), ['live', 'live']);
  });

  it('still pending at the deadline, or a task that was not created: that question is asked live', async () => {
    process.env.TRACKER_SCRAPER_MODE_SCHEDULED = 'priority';
    process.env.TRACKER_SCRAPER_PRIORITY_WAIT_MS = '0';
    vendorMock.script({ dataforseoLlmScraper: [queueVendor({ pendingReads: 99, failTag: 'scan1|p2|chatgpt' })] });
    const out = await engine.runScan(tracker, prompts, [], async () => {}, { ...cronCtx, runId: 'scan1' });
    assert.deepEqual(kinds(), ['post', 'get', 'live', 'live']);
    assert.ok(out.results.every((r) => r.platforms[0].error === false));
    await settle();
    const kindsBooked = rows.filter((r) => r.metadata.step === 'search').map((r) => r.fees[0].kind).sort();
    assert.deepEqual(kindsBooked, ['llm_scraper_chat_gpt', 'llm_scraper_chat_gpt', 'llm_scraper_chat_gpt_priority']);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('trackerFallbackBudget', () => {
  it('memory count per UTC day, cap from env (invalid falls back to the default)', async () => {
    process.env.TRACKER_API_FALLBACK_DAILY_CAP = '2';
    const day1 = new Date('2026-12-18T10:00:00Z');
    assert.equal((await fallbackBudget.take('chatgpt', { now: day1 })).ok, true);
    assert.equal((await fallbackBudget.take('gemini', { now: day1 })).ok, true);
    const third = await fallbackBudget.take('chatgpt', { now: day1 });
    assert.equal(third.ok, false);
    assert.equal(third.store, 'memory');
    assert.equal((await fallbackBudget.take('chatgpt', { now: new Date('2026-12-19T00:00:01Z') })).ok, true, 'a new UTC day');
    process.env.TRACKER_API_FALLBACK_DAILY_CAP = 'lots';
    assert.equal(fallbackBudget.dailyCap(), fallbackBudget.DEFAULT_CAP);
  });

  describe('Mongo count (memory server)', () => {
    const db = require('./helpers/db');
    before(async () => { await db.connect(); });
    after(async () => { await db.disconnect(); });

    it('counts in Mongo, atomically at the cap, per engine', async () => {
      process.env.TRACKER_API_FALLBACK_DAILY_CAP = '3';
      const now = new Date('2026-12-20T05:00:00Z');
      const results = await Promise.all(Array.from({ length: 5 }, (_, i) => fallbackBudget.take(i % 2 ? 'gemini' : 'chatgpt', { now })));
      assert.equal(results.filter((r) => r.ok).length, 3, 'never more than the cap, even when concurrent');
      assert.ok(results.every((r) => r.store === 'mongo'));
      assert.equal(await fallbackBudget.usedToday({ now }), 3);
      const mongoose = require('mongoose');
      const doc = await mongoose.connection.db.collection(fallbackBudget.COLLECTION).findOne({ _id: '2026-12-20' });
      // Which three of the five concurrent takes won is not fixed.
      assert.equal((doc.byEngine.chatgpt || 0) + (doc.byEngine.gemini || 0), 3);
    });
  });
});
