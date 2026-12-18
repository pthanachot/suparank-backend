/**
 * Pricing launch (SPEC T5, K7): the vendor fee table and its pure extractors.
 * No DB, no network: every extractor reads a fixture-shaped response.
 */

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const vf = require('../src/config/vendorFees');

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-12, msg || `${a} != ${b}`);
const total = (x) => x.fees.reduce((s, f) => s + f.usd, 0);

const ENV_KEYS = Object.values(vf.FEES).map((f) => f.env);
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

test('defaults match the SPEC T5 prices', () => {
  for (const k of ENV_KEYS) delete process.env[k];
  near(vf.fee('openaiWebSearchPerCall'), 0.010);
  assert.equal(vf.fee('openaiSearchBlockTokens'), 8000);
  near(vf.fee('geminiGroundingPerPrompt'), 0.035);
  near(vf.fee('claudeWebSearchPerCall'), 0.010);
  near(vf.fee('perplexityRequest'), 0.005);
  near(vf.fee('serperPerCredit'), 0.001);
  near(vf.fee('openrouterFeeMultiplier'), 1.055);
});

test('AI_COST_* env overrides win; junk, negative and a multiplier below 1 are ignored', () => {
  process.env.AI_COST_GEMINI_PER_CALL = '0.02';
  near(vf.fee('geminiGroundingPerPrompt'), 0.02);
  process.env.AI_COST_GEMINI_PER_CALL = 'abc';
  near(vf.fee('geminiGroundingPerPrompt'), 0.035);
  process.env.AI_COST_GEMINI_PER_CALL = '-1';
  near(vf.fee('geminiGroundingPerPrompt'), 0.035);
  process.env.AI_COST_GEMINI_PER_CALL = '0';
  near(vf.fee('geminiGroundingPerPrompt'), 0, 'zero is a valid price (free quota)');
  process.env.AI_COST_OPENROUTER_FEE_MULTIPLIER = '0.5';
  near(vf.fee('openrouterFeeMultiplier'), 1.055);
  process.env.AI_COST_OPENROUTER_FEE_MULTIPLIER = '1';
  near(vf.fee('openrouterFeeMultiplier'), 1);
  assert.throws(() => vf.fee('nope'), /unknown fee/);
});

test('OpenAI web_search: one fee per web_search_call item, 8k block only on 4o-mini / 4.1-mini', () => {
  const none = vf.openAiWebSearchFees({ output: [{ type: 'message' }] }, 'gpt-4o-mini');
  assert.deepEqual(none.fees, []);
  assert.equal(none.estimated, false);

  const one = vf.openAiWebSearchFees({ output: [{ type: 'web_search_call', status: 'completed' }, { type: 'message' }] }, 'gpt-4o-mini');
  assert.equal(one.fees.length, 2);
  assert.equal(one.fees[0].kind, 'web_search');
  assert.equal(one.fees[0].units, 1);
  assert.equal(one.fees[1].kind, 'web_search_tokens');
  assert.equal(one.fees[1].units, 8000);
  // 0.010 + 8000 x $0.15/M
  near(total(one), 0.010 + 8000 * 0.15 / 1e6);

  const two = vf.openAiWebSearchFees({ output: [{ type: 'web_search_call' }, { type: 'web_search_call' }, { type: 'web_search_call', status: 'failed' }] }, 'gpt-4.1-mini');
  assert.equal(two.fees[0].units, 2, 'a failed call is not billed');
  near(total(two), 2 * 0.010 + 16000 * 0.40 / 1e6);

  const other = vf.openAiWebSearchFees({ output: [{ type: 'web_search_call' }] }, 'gpt-6-luna');
  assert.equal(other.fees.length, 1, 'no token block on other models');

  const missing = vf.openAiWebSearchFees(null, 'gpt-4o-mini');
  assert.equal(missing.estimated, true);
  assert.equal(missing.fees[0].units, 1, 'tool sent, output missing: one call assumed');
  assert.deepEqual(vf.openAiWebSearchFees(null, 'gpt-4o-mini', { toolSent: false }).fees, []);
});

test('Gemini grounding: one list-price fee per grounded prompt, none without grounding', () => {
  const grounded = vf.geminiGroundingFees({ candidates: [{ groundingMetadata: { groundingChunks: [{ web: { uri: 'x' } }] } }] });
  assert.equal(grounded.fees.length, 1);
  near(grounded.fees[0].usd, 0.035);
  assert.equal(grounded.freeQuotaEligible, true);
  const queriesOnly = vf.geminiGroundingFees({ candidates: [{ groundingMetadata: { webSearchQueries: ['q'] } }] });
  assert.equal(queriesOnly.fees.length, 1);
  assert.deepEqual(vf.geminiGroundingFees({ candidates: [{ content: {} }] }).fees, []);
  assert.deepEqual(vf.geminiGroundingFees({ candidates: [{ groundingMetadata: { groundingChunks: [] } }] }).fees, []);
  assert.deepEqual(vf.geminiGroundingFees(null).fees, []);
});

test('Claude web search: usage.server_tool_use first, then the block count minus errors', () => {
  const reported = vf.claudeWebSearchFees({ usage: { server_tool_use: { web_search_requests: 2 } } });
  near(total(reported), 0.02);
  assert.equal(reported.estimated, false);
  const zero = vf.claudeWebSearchFees({ usage: { server_tool_use: { web_search_requests: 0 } } });
  assert.deepEqual(zero.fees, []);
  const blocks = vf.claudeWebSearchFees({
    usage: { input_tokens: 10 },
    content: [
      { type: 'server_tool_use', name: 'web_search' },
      { type: 'web_search_tool_result', content: [] },
      { type: 'server_tool_use', name: 'web_search' },
      { type: 'web_search_tool_result', content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } },
      { type: 'text', text: 'x' },
    ],
  });
  assert.equal(blocks.fees[0].units, 1, 'the failed search is not billed');
});

test('Perplexity: usage.cost object or number wins; absent means the request fee, estimated', () => {
  const obj = vf.perplexityFees({ usage: { cost: { total_cost: 0.0061 } } });
  near(obj.reportedUsd, 0.0061);
  assert.deepEqual(obj.fees, []);
  near(vf.perplexityFees({ usage: { cost: 0.007 } }).reportedUsd, 0.007);
  const absent = vf.perplexityFees({ usage: { prompt_tokens: 5 } });
  assert.equal(absent.reportedUsd, null);
  assert.equal(absent.estimated, true);
  near(total(absent), 0.005);
  assert.equal(vf.perplexityFees({ usage: { cost: 'NaN' } }).reportedUsd, null);
});

test('OpenRouter: usage.cost is booked as reported (no card fee); the card fee helper applies to list prices', () => {
  near(vf.openRouterReportedCost({ usage: { cost: 0.0042 } }).reportedUsd, 0.0042);
  assert.equal(vf.openRouterReportedCost({ usage: {} }).reportedUsd, null);
  const card = vf.openRouterCardFee(0.01);
  assert.equal(card.length, 1);
  near(card[0].usd, 0.01 * 0.055);
  assert.deepEqual(vf.openRouterCardFee(0), []);
  process.env.AI_COST_OPENROUTER_FEE_MULTIPLIER = '1';
  assert.deepEqual(vf.openRouterCardFee(0.01), [], 'multiplier 1 turns the fee off');
});

test('DataForSEO: the response cost wins; without it the Labs list price, estimated', () => {
  const r = vf.dataForSeoFees({ cost: 0.0132, tasks: [] });
  near(r.reportedUsd, 0.0132);
  assert.equal(r.estimated, false);
  near(vf.dataForSeoFees({ cost: 0 }).reportedUsd, 0, 'a zero cost is a real (unbilled) answer');
  const fb = vf.dataForSeoFees({}, { items: 100 });
  assert.equal(fb.estimated, true);
  near(total(fb), 0.012 + 100 * 0.00012);
});

test('Serper: one credit for num <= 10, two above, a credits field wins', () => {
  near(total(vf.serperFees({}, { num: 10 })), 0.001);
  near(total(vf.serperFees({}, { num: 20 })), 0.002);
  near(total(vf.serperFees({ credits: 3 })), 0.003);
  near(total(vf.scrappeyFees(2)), 0.0022);
});

test('defaultSearchFees: the list fees one tracker search is assumed to incur', () => {
  const g = vf.defaultSearchFees('gemini', 'gemini-2.5-flash-lite');
  near(total(g), 0.035);
  assert.equal(g.estimated, true);
  near(total(vf.defaultSearchFees('claude', 'claude-haiku-4-5-20251001')), 0.010);
  near(total(vf.defaultSearchFees('perplexity', 'sonar')), 0.005);
  near(total(vf.defaultSearchFees('chatgpt', 'gpt-4o-mini')), 0.010 + 8000 * 0.15 / 1e6);
  assert.deepEqual(vf.defaultSearchFees('ai_overview', 'dataforseo/serp').fees, [], 'Google surfaces report their own cost');
});

test('normalizeFees clamps junk, recomputes usd and accepts the qty draft shape', () => {
  const out = vf.normalizeFees([
    { vendor: 'openai', kind: 'web_search', units: 2, unitUsd: 0.01 },
    { vendor: 'x', kind: 'y', units: -5, unitUsd: 0.01, usd: -3 },
    { kind: 'z', qty: 3, unitUsd: 0.002 },
    { vendor: 'n', kind: 'nan', units: NaN, unitUsd: Infinity },
    null,
    'junk',
  ]);
  assert.equal(out.length, 4);
  near(out[0].usd, 0.02);
  near(out[1].usd, 0, 'negative units and a negative usd are clamped');
  near(out[2].usd, 0.006);
  near(out[3].usd, 0);
  assert.deepEqual(vf.normalizeFees('x'), []);
  near(vf.sumFees([{ usd: 0.01 }, { units: 1, unitUsd: 0.02 }]), 0.03);
});

test('normalizeFees: usd null, empty or blank is "not given" and is recomputed (review fix); a given 0 stays 0', () => {
  const out = vf.normalizeFees([
    { vendor: 'a', kind: 'k', units: 3, unitUsd: 0.01, usd: null },
    { vendor: 'b', kind: 'k', units: 3, unitUsd: 0.01, usd: '' },
    { vendor: 'c', kind: 'k', units: 3, unitUsd: 0.01, usd: '  ' },
    { vendor: 'd', kind: 'k', units: 3, unitUsd: 0.01, usd: undefined },
    { vendor: 'e', kind: 'k', units: 3, unitUsd: 0.01, usd: 0 },
    { vendor: 'f', kind: 'k', units: 3, unitUsd: 0.01, usd: '0.05' },
  ]);
  near(out[0].usd, 0.03);
  near(out[1].usd, 0.03);
  near(out[2].usd, 0.03);
  near(out[3].usd, 0.03);
  near(out[4].usd, 0, 'an explicit 0 (e.g. a free-quota call) is kept');
  near(out[5].usd, 0.05, 'a numeric string is still read');
  near(vf.sumFees([{ units: 2, unitUsd: 0.035, usd: null }]), 0.07);
});

test('fee env names match the SEO engine (when its checkout is next to this repo)', (t) => {
  const file = path.join(__dirname, '..', '..', 'engine', 'internal', 'aisearch', 'runstate.go');
  if (!fs.existsSync(file)) { t.skip('engine checkout not present'); return; }
  const go = fs.readFileSync(file, 'utf8');
  for (const name of ['AI_COST_CHATGPT_SEARCH_PER_CALL', 'AI_COST_GEMINI_PER_CALL', 'AI_COST_PERPLEXITY_PER_CALL']) {
    assert.ok(go.includes(name), `engine does not read ${name}`);
  }
});
