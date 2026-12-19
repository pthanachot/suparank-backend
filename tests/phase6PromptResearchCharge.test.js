/**
 * Phase 6 — prompt-research (suggestPrompts) charges ONLY when real AI research
 * was delivered. The no-API-key path and the both-LLM-calls-failed path both
 * fall back to deterministic buildDefaultSuggestions (no model spend) and must
 * NOT bill the 10-credit prompt-research charge. A real suggestion set bills once.
 *
 * creditService.deductForRequest is patched to record calls; global.fetch is
 * stubbed. No DB/network.
 */

const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');

const aiTrackerController = require('../src/controllers/aiTrackerController');
const creditService = require('../src/services/creditService');
const AiCostLedger = require('../src/models/AiCostLedger');
const tierService = require('../src/services/tierService');

const realDeduct = creditService.deductForRequest;
// Pricing launch (T5): prompt research books ledger rows; capture them.
const realLedgerCreate = AiCostLedger.create;
const realTier = tierService.getOrgTierConfig;
let ledgerRows = [];
AiCostLedger.create = async (doc) => { ledgerRows.push(doc); return doc; };
tierService.getOrgTierConfig = async () => ({ tier: 'pro', config: {} });
const realFetch = global.fetch;
const realKey = process.env.CHATGPT_API_KEY;
after(() => {
  creditService.deductForRequest = realDeduct;
  AiCostLedger.create = realLedgerCreate;
  tierService.getOrgTierConfig = realTier;
  global.fetch = realFetch;
  if (realKey === undefined) delete process.env.CHATGPT_API_KEY;
  else process.env.CHATGPT_API_KEY = realKey;
});

let deductCalls;
function res() {
  return {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}
// Unique workspace id per test so the in-memory rate limiter never collides.
let wsSeq = 0;
const reqFor = () => ({
  workspace: { _id: `ws_${++wsSeq}` },
  user: { userId: 'u1' },
  body: { domain: 'example.com' },
  creditContext: { deductionEnabled: true, orgId: 'org1', userId: 'u1', workspaceId: 'ws1', estimatedCredits: 10, featureKey: 'promptResearch' },
});

beforeEach(() => {
  deductCalls = [];
  ledgerRows = [];
  creditService.deductForRequest = async (req, opts) => { deductCalls.push({ req, opts }); return { deducted: 10 }; };
});
afterEach(() => { global.fetch = realFetch; });

describe('suggestPrompts — prompt-research charge guard', () => {
  it('no CHATGPT_API_KEY → default suggestions, NO charge', async () => {
    delete process.env.CHATGPT_API_KEY;
    const r = res();
    await aiTrackerController.suggestPrompts(reqFor(), r);
    assert.ok(Array.isArray(r.body.suggestions) && r.body.suggestions.length > 0, 'still returns defaults');
    assert.equal(deductCalls.length, 0, 'deterministic fallback is never billed');
  });

  it('API key set but both LLM calls fail → default suggestions, NO charge', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    global.fetch = async () => ({ ok: false, status: 500, text: async () => 'err', json: async () => ({}) });
    const r = res();
    await aiTrackerController.suggestPrompts(reqFor(), r);
    assert.ok(r.body.suggestions.length > 0, 'falls back to defaults');
    assert.equal(deductCalls.length, 0, 'no AI value delivered → no charge');
  });

  it('API key set + valid AI suggestions → charged exactly once', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    const payload = JSON.stringify({
      suggestions: [{ prompt: 'best seo tools for small business', category: 'industry', reason: 'x' }],
    });
    global.fetch = async () => ({
      ok: true, status: 200,
      json: async () => ({ output: [{ type: 'message', content: [{ type: 'output_text', text: payload }] }] }),
      text: async () => payload,
    });
    const r = res();
    await aiTrackerController.suggestPrompts(reqFor(), r);
    assert.ok(r.body.suggestions.some((s) => s.prompt.includes('seo tools')), 'returns the AI suggestions');
    assert.equal(deductCalls.length, 1, 'billed once for real AI research');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(ledgerRows.length, 1, 'the Responses call is in the cost ledger');
    assert.equal(ledgerRows[0].action, 'prompt_research');
    assert.equal(ledgerRows[0].organizationId, 'org1');
    // The fixture's output has no web_search_call item: the model answered
    // without searching, so no search fee is booked.
    assert.equal(ledgerRows[0].pricing, 'registry');
    assert.equal(ledgerRows[0].fees, undefined);
  });

  it('both calls answer but neither parses: the vendor spend is still booked, twice', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ output: [], choices: [], usage: { input_tokens: 5, prompt_tokens: 5 } }), text: async () => '' });
    const r = res();
    await aiTrackerController.suggestPrompts(reqFor(), r);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(deductCalls.length, 0, 'no AI value delivered → no charge');
    assert.deepEqual(ledgerRows.map((x) => x.metadata.api), ['responses', 'chat']);
  });
});
