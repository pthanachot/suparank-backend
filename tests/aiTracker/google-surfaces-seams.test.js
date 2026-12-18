/**
 * Google surfaces: the seams between the lanes, end to end, with no server,
 * no database and no vendor call (DataForSEO and the analyzer are mocked).
 *
 * One real runScan (be-engine) produces the results; the same objects are then
 * fed, unchanged, to every reader the other lanes changed:
 *   - models (AiTrackerScan / AiTrackerPrompt / AiTracker): noAnswer persists,
 *     the 6 ids pass the enums;
 *   - aiTrackerView (be-services): promptDelivered counts a noAnswer prompt as
 *     delivered (billing), brandDisplayName ignores it;
 *   - aiTrackerController (be-controller): computeMetrics, computePlatformStats
 *     (answeredCount / noAnswerCount), formatTrackedPrompts (noAnswer on the
 *     wire), generateActionItems (no "not mentioned" for a prompt Google did
 *     not answer), isUnrankedScan;
 *   - utils/scanEmailRows (be-services): one row per engine that ran, the
 *     answered denominator, a neutral (not red) no-answer note.
 *
 * Scenario: two prompts on a monitor that scans only the two Google engines.
 *   A "best ai visibility tool": AI Overviews answers and names SupaRank (cited);
 *                                AI Mode has no answer (task 40102).
 *   B "cheap seo audit":         AI Overviews page has no AI block (organic only);
 *                                AI Mode has no answer (task 40102).
 *
 * Run: node --test tests/aiTracker/google-surfaces-seams.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const vendorMock = require('./helpers/vendorMock');
const engine = require('../../src/services/aiTrackerScanEngine');
const { promptDelivered, brandDisplayName } = require('../../src/services/aiTrackerView');
const { isMeasured } = require('../../src/services/aiTrackerVisibility');
const scanRows = require('../../src/utils/scanEmailRows');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const AiTracker = require('../../src/models/AiTracker');
const ctl = require('../../src/controllers/aiTrackerController').__test;

const ENV_KEYS = [
  'DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'TRACKER_GOOGLE_ENGINES',
  'TRACKER_GOOGLE_LOCATION_CODE', 'TRACKER_GOOGLE_LANGUAGE_CODE',
  'CHATGPT_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'PERPLEXITY_API_KEY', 'OPENROUTER_API_KEY',
];

const PROMPT_A = { _id: new mongoose.Types.ObjectId(), prompt: 'best ai visibility tool', models: ['ai_overview', 'ai_mode'], frequency: 'Weekly', active: true };
const PROMPT_B = { _id: new mongoose.Types.ObjectId(), prompt: 'cheap seo audit', models: ['ai_overview', 'ai_mode'], frequency: 'Weekly', active: true };

const NO_RESULTS = { status_code: 20000, status_message: 'Ok.', cost: 0.0006, tasks: [{ status_code: 40102, status_message: 'No Search Results.' }] };
const serp = (items) => ({
  status_code: 20000, status_message: 'Ok.', cost: 0.002,
  tasks: [{ status_code: 20000, status_message: 'Ok.', result: [{ keyword: 'k', items }] }],
});
const AIO_ANSWER = serp([
  { type: 'organic', title: 'Some page', url: 'https://example.org/x', description: 'organic text never counts' },
  {
    type: 'ai_overview',
    markdown: 'SupaRank is a strong pick for AI visibility tracking.[](https://suparank.com/features) [[1]](https://g2.com/suparank)',
    references: [{ url: 'https://suparank.com/features' }, { url: 'https://g2.com/suparank' }],
  },
]);
const ORGANIC_ONLY = serp([{ type: 'organic', title: 'Audit', url: 'https://example.org/audit', description: 'no AI block on this page' }]);
const KIMI = {
  model: 'moonshotai/kimi-k2-0905',
  choices: [{
    message: { content: JSON.stringify({ brands: [{ name: 'SupaRank', mentions: 1 }], citationUrls: ['https://suparank.com/features'], sentiment: { label: 'positive', score: 80 } }) },
    finish_reason: 'stop',
  }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
};

let savedEnv = {};
let origLog;
let origWarn;
let out; // the runScan result every block reads
let latestScan;

before(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.DATAFORSEO_LOGIN = 'dfs-login';
  process.env.DATAFORSEO_PASSWORD = 'dfs-password';
  delete process.env.TRACKER_GOOGLE_ENGINES;
  delete process.env.TRACKER_GOOGLE_LOCATION_CODE;
  delete process.env.TRACKER_GOOGLE_LANGUAGE_CODE;
  process.env.CHATGPT_API_KEY = '';
  process.env.GEMINI_API_KEY = '';
  process.env.ANTHROPIC_API_KEY = '';
  process.env.PERPLEXITY_API_KEY = '';
  process.env.OPENROUTER_API_KEY = 'test';
  origLog = console.log;
  origWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};

  vendorMock.install();
  vendorMock.script({
    // One reply per (endpoint, keyword), whatever order the parallel engines call in.
    dataforseo: [Object.assign((url, init) => {
      const [{ keyword }] = JSON.parse(init.body);
      if (url.includes('/ai_mode/')) return vendorMock.jsonReply(NO_RESULTS);
      return vendorMock.jsonReply(keyword === PROMPT_A.prompt ? AIO_ANSWER : ORGANIC_ONLY);
    }, { repeat: true })],
    kimi: [{ ...vendorMock.jsonReply(KIMI), repeat: true }],
  });

  try {
    out = await engine.runScan(
      { domain: 'suparank.com', defaultModels: ['ai_overview', 'ai_mode'] },
      [PROMPT_A, PROMPT_B], [], async () => {}, undefined,
    );
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
  latestScan = { _id: new mongoose.Types.ObjectId(), completedAt: new Date(), results: out.results, competitorResults: out.competitorResults };
});

after(() => {
  vendorMock.uninstall();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const resultOf = (promptDoc) => out.results.find((r) => String(r.promptId) === String(promptDoc._id));
const platOf = (promptDoc, id) => resultOf(promptDoc).platforms.find((p) => p.platformId === id);

describe('be-engine: runScan output', () => {
  it('asks DataForSEO once per engine per prompt and the analyzer only for the one AI answer', () => {
    const dfs = vendorMock.calls.filter((c) => c.vendor === 'dataforseo');
    assert.equal(dfs.length, 4, '2 prompts x 2 Google engines, no retry on a no answer');
    assert.equal(dfs.filter((c) => c.url.includes('/serp/google/ai_mode/live/advanced')).length, 2);
    assert.equal(dfs.filter((c) => c.url.includes('/serp/google/organic/live/advanced')).length, 2);
    assert.equal(vendorMock.calls.filter((c) => c.vendor === 'kimi').length, 1);
    assert.deepEqual(out.availablePlatformIds, ['ai_overview', 'ai_mode']);
    assert.equal(out.telemetry.analyzerCalls, 1);
    assert.equal(out.telemetry.noAnswerCount, 3);
    assert.equal(out.telemetry.errorCount, 0);
  });

  it('A: AI Overviews answered (normalised links, mention, citation); AI Mode no answer', () => {
    const aio = platOf(PROMPT_A, 'ai_overview');
    assert.equal(aio.error, false);
    assert.ok(!aio.noAnswer);
    assert.equal(aio.mentioned, true);
    assert.equal(aio.cited, true);
    assert.equal(aio.modelVariant, 'dataforseo-ai-overview');
    assert.match(aio.aiResponse, /\[suparank\.com\]\(https:\/\/suparank\.com\/features\)/);
    assert.match(aio.aiResponse, /\[g2\.com\]\(https:\/\/g2\.com\/suparank\)/);
    assert.doesNotMatch(aio.aiResponse, /\[\]\(|\[\[1\]\]\(/, 'no empty or numbered label left');
    assert.doesNotMatch(aio.aiResponse, /organic text never counts/);
    const aim = platOf(PROMPT_A, 'ai_mode');
    assert.equal(aim.noAnswer, true);
    assert.equal(aim.error, false);
    assert.equal(aim.modelVariant, 'dataforseo-ai-mode');
    assert.equal(aim.aiResponse, '');
  });

  it('B: a page with no AI block and a 40102 task are both no answer, never an error', () => {
    for (const id of ['ai_overview', 'ai_mode']) {
      const p = platOf(PROMPT_B, id);
      assert.equal(p.noAnswer, true, id);
      assert.equal(p.error, false, id);
      assert.equal(p.mentioned, false, id);
      assert.equal(isMeasured(p), false, id);
    }
  });
});

describe('models: the scan persists noAnswer, the enums take the 6 ids', () => {
  it('AiTrackerScan keeps noAnswer per platform result (default false)', () => {
    const doc = new AiTrackerScan({ trackerId: new mongoose.Types.ObjectId(), status: 'ready', results: out.results });
    const err = doc.validateSync();
    assert.equal(err, undefined, err && err.message);
    const a = doc.results.find((r) => String(r.promptId) === String(PROMPT_A._id));
    assert.equal(a.platforms.find((p) => p.platformId === 'ai_mode').noAnswer, true);
    assert.equal(a.platforms.find((p) => p.platformId === 'ai_overview').noAnswer, false);
  });

  it('AiTrackerPrompt.models accepts ai_overview / ai_mode and rejects an unknown id', () => {
    const ok = new AiTrackerPrompt({ trackerId: new mongoose.Types.ObjectId(), prompt: 'x', models: ['ai_overview', 'ai_mode'] });
    assert.equal(ok.validateSync(), undefined);
    const bad = new AiTrackerPrompt({ trackerId: new mongoose.Types.ObjectId(), prompt: 'x', models: ['bing_copilot'] });
    assert.ok(bad.validateSync(), 'unknown engine id must fail the enum');
  });

  // Port decision (gsport, T3 "existing monitors opt in"): a monitor document
  // with no stored engine list keeps the four chat engines, so it never
  // starts the billed Google engines on its own.
  it('AiTracker.defaultModels falls back to the 4 chat engines (opt in), a fresh copy per document', () => {
    const a = new AiTracker({ domain: 'a.com', workspaceId: new mongoose.Types.ObjectId() });
    const b = new AiTracker({ domain: 'b.com', workspaceId: new mongoose.Types.ObjectId() });
    assert.deepEqual([...a.defaultModels], ['chatgpt', 'gemini', 'claude', 'perplexity']);
    a.defaultModels.push('x');
    assert.equal(b.defaultModels.length, 4);
  });
});

describe('be-services: aiTrackerView', () => {
  it('a prompt whose engines all showed no AI answer is still delivered (billed), not an error', () => {
    assert.equal(promptDelivered(resultOf(PROMPT_A)), true);
    assert.equal(promptDelivered(resultOf(PROMPT_B)), true);
  });

  it('brandDisplayName reads only answered results', () => {
    assert.equal(typeof brandDisplayName(out.results, 'suparank.com'), 'string');
  });
});

describe('be-controller: dashboard numbers from the same results', () => {
  it('computeMetrics: rates over the one measured answer, not over all four results', () => {
    const m = ctl.computeMetrics(latestScan, 2, undefined, 'suparank.com');
    assert.equal(m.mentionRate, 100);
    assert.equal(m.citationRate, 100);
    assert.equal(m.visibility, 100, 'no-answer results do not pull the score down');
  });

  it('computePlatformStats: coverage counts per Google engine, the other four empty', () => {
    const stats = ctl.computePlatformStats(latestScan, 'suparank.com');
    assert.deepEqual(stats.map((s) => s.platformId), ['chatgpt', 'gemini', 'claude', 'perplexity', 'ai_overview', 'ai_mode']);
    const byId = Object.fromEntries(stats.map((s) => [s.platformId, s]));
    assert.equal(byId.ai_overview.answeredCount, 1);
    assert.equal(byId.ai_overview.noAnswerCount, 1);
    assert.equal(byId.ai_overview.mentionCount, 1);
    assert.equal(byId.ai_overview.errorCount, 0);
    assert.equal(byId.ai_mode.answeredCount, 0);
    assert.equal(byId.ai_mode.noAnswerCount, 2);
    assert.equal(byId.ai_mode.mentionCount, 0);
    for (const id of ['chatgpt', 'gemini', 'claude', 'perplexity']) {
      assert.equal(byId[id].answeredCount + byId[id].noAnswerCount + byId[id].errorCount, 0, id);
    }
    const display = Object.fromEntries(ctl.PLATFORM_DISPLAY.map((d) => [d.platformId, d]));
    assert.equal(display.ai_overview.name, 'AI Overviews');
    assert.equal(display.ai_mode.name, 'AI Mode');
  });

  it('formatTrackedPrompts: every engine cell carries noAnswer to the client', () => {
    const rows = ctl.formatTrackedPrompts([PROMPT_A, PROMPT_B], latestScan, null, [latestScan], 'suparank.com');
    const rowA = rows.find((r) => r.id === String(PROMPT_A._id));
    const rowB = rows.find((r) => r.id === String(PROMPT_B._id));
    const cell = (row, id) => row.platforms.find((p) => p.platformId === id);
    assert.equal(cell(rowA, 'ai_overview').noAnswer, false);
    assert.equal(cell(rowA, 'ai_overview').mentioned, true);
    assert.equal(cell(rowA, 'ai_mode').noAnswer, true);
    assert.equal(cell(rowA, 'ai_mode').error, false);
    assert.equal(cell(rowB, 'ai_overview').noAnswer, true);
    assert.equal(cell(rowB, 'ai_mode').noAnswer, true);
    for (const row of rows) for (const p of row.platforms) assert.equal(typeof p.noAnswer, 'boolean');
  });

  it('generateActionItems: no "not mentioned" advice for a prompt Google never answered', () => {
    const items = ctl.generateActionItems(latestScan);
    const json = JSON.stringify(items);
    assert.ok(!json.includes(String(PROMPT_B._id)), 'prompt B has no measured answer, so it is in no action item');
  });

  it('isUnrankedScan: no-answer results are not "unranked" answers', () => {
    assert.equal(ctl.isUnrankedScan(latestScan), false);
  });
});

describe('be-services: the scan summary email rows from the controller stats', () => {
  it('one row per engine that ran, answered denominator, neutral no-answer note', () => {
    const platStats = ctl.computePlatformStats(latestScan, 'suparank.com');
    const html = scanRows.buildPlatformRows(platStats, out.results.length);
    assert.equal((html.match(/<tr /g) || []).length, 2, 'only AI Overviews and AI Mode ran');
    assert.doesNotMatch(html, />ChatGPT</);
    assert.match(html, />AI Overviews</);
    assert.match(html, />1 \/ 1</, 'AI Overviews: 1 mention of 1 answered prompt');
    assert.match(html, />0 \/ 0</, 'AI Mode: no answered prompt');
    assert.match(html, /1 with no AI Overview/);
    assert.match(html, /2 with no AI Mode answer/);
    assert.doesNotMatch(html, /#EF4444/, 'no answer is not styled as an error');
  });

  it('prompt rows count measured answers only', () => {
    const html = scanRows.buildPromptRows(out.results.map((r) => ({ ...r, _isCarryForward: false })));
    assert.match(html, />1\/1</, 'prompt A: 1 of 1 answered engines');
    // Port (TRACE leftover d): an all-noAnswer prompt reads "No AI answer",
    // not "0/0 0% 0%" and never 0 of 2.
    assert.match(html, />No AI answer</, 'prompt B: nothing to score, says so');
    assert.doesNotMatch(html, />0\/2</, 'prompt B: never 0 of 2');
    assert.doesNotMatch(html, />0\/0</, 'prompt B: no 0/0 row');
  });
});
