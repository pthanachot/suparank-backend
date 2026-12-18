/**
 * Pricing launch (SPEC T5): ledger rows outside the tracker scan. Keyword
 * research (DataForSEO Labs `cost`, Serper credit) through the real
 * keywordService functions with a mocked fetch, prompt research rows, and
 * the writing engine's research_usage (Sonar) rows from the usage tap.
 * AiCostLedger.create is captured: no DB, no network.
 */

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const AiCostLedger = require('../src/models/AiCostLedger');
const tierService = require('../src/services/tierService');
const vcl = require('../src/services/vendorCostLedger');
const keywordService = require('../src/services/keywordService');
const { makeUsageTap } = require('../src/controllers/aiController');

const real = { create: AiCostLedger.create, fetch: global.fetch, tier: tierService.getOrgTierConfig, env: { ...process.env } };
let rows;
beforeEach(() => {
  rows = [];
  AiCostLedger.create = async (doc) => { rows.push(doc); return doc; };
  tierService.getOrgTierConfig = async () => ({ tier: 'pro', config: {} });
  process.env.DATAFORSEO_LOGIN = 'l';
  process.env.DATAFORSEO_PASSWORD = 'p';
  process.env.SERPER_API_KEY = 's';
});
afterEach(() => {
  AiCostLedger.create = real.create;
  global.fetch = real.fetch;
  tierService.getOrgTierConfig = real.tier;
  for (const k of ['DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'SERPER_API_KEY']) {
    if (real.env[k] === undefined) delete process.env[k];
    else process.env[k] = real.env[k];
  }
});

const settle = () => new Promise((r) => setTimeout(r, 10));
const CTX = { organizationId: 'org1', workspaceId: 'ws1', userId: 'u1', tier: 'pro' };
const json = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });

test('keyword research: each DataForSEO call books the response cost; no ctx books nothing', async () => {
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('related_keywords')) {
      return json({ status_code: 20000, cost: 0.0132, tasks: [{ status_code: 20000, result: [{ items_count: 10, items: [] }] }] });
    }
    if (u.includes('keyword_suggestions')) {
      return json({ status_code: 20000, cost: 0.0124, tasks: [{ status_code: 20000, result: [{ items: [] }] }] });
    }
    throw new Error(`unexpected ${u}`);
  };
  await keywordService.fetchRelatedKeywords('best crm', 'United States', CTX);
  await keywordService.fetchKeywordSuggestions('best crm', 'United States', CTX);
  await settle();
  assert.equal(rows.length, 2);
  const [rel, sug] = rows;
  assert.equal(rel.action, 'keyword');
  assert.equal(rel.model, 'dataforseo/labs/related_keywords');
  assert.equal(rel.provider, 'dataforseo');
  assert.equal(rel.costUsd, 0.0132);
  assert.equal(rel.pricing, 'vendor_reported');
  assert.equal(rel.organizationId, 'org1');
  assert.equal(rel.metadata.items, 10);
  assert.equal(sug.model, 'dataforseo/labs/keyword_suggestions');
  assert.equal(sug.costUsd, 0.0124);
  for (const r of rows) assert.equal(JSON.stringify(r.metadata).includes('crm'), false, 'no keyword text in the ledger');

  rows = [];
  await keywordService.fetchRelatedKeywords('best crm', 'United States');
  await settle();
  assert.equal(rows.length, 0, 'no ctx, no row (unit callers)');
});

test('keyword research: a DataForSEO error answer still books its (zero) cost; a missing cost is a list estimate', async () => {
  global.fetch = async () => json({ status_code: 40501, status_message: 'bad', cost: 0 });
  await assert.rejects(() => keywordService.fetchRelatedKeywords('x', 'United States', CTX));
  global.fetch = async () => json({ status_code: 20000, tasks: [{ status_code: 20000, result: [{ items_count: 50, items: [] }] }] });
  await keywordService.fetchRelatedKeywords('x', 'United States', CTX);
  await settle();
  assert.equal(rows[0].costUsd, 0);
  assert.equal(rows[1].pricing, 'estimate');
  assert.ok(Math.abs(rows[1].costUsd - (0.012 + 50 * 0.00012)) < 1e-12);
});

test('keyword SERP: one Serper credit per search', async () => {
  global.fetch = async () => json({ organic: [], peopleAlsoAsk: [] });
  await keywordService.fetchSerpResults('x', 'us', 'en', CTX);
  await settle();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].model, 'serper/search');
  assert.equal(rows[0].provider, 'serper');
  assert.equal(rows[0].costUsd, 0.001);
  assert.equal(rows[0].unknownModel, false);
});

test('prompt research: the Responses call books tokens + web search fees, the chat fallback tokens only', async () => {
  const req = { workspace: { _id: 'ws9', organizationId: 'orgW' }, user: { userId: 'u9' }, creditContext: { orgId: 'org9' } };
  vcl.recordPromptResearch(req, {
    api: 'responses', model: 'gpt-4o-mini',
    data: { output: [{ type: 'web_search_call' }, { type: 'message' }], usage: { input_tokens: 1000, output_tokens: 200 } },
  });
  vcl.recordPromptResearch(req, { api: 'chat', model: 'gpt-4o-mini', data: { usage: { prompt_tokens: 500, completion_tokens: 100 } } });
  await settle();
  assert.equal(rows.length, 2);
  const [resp, chat] = rows;
  assert.equal(resp.action, 'prompt_research');
  assert.equal(resp.organizationId, 'org9', 'the credit context org wins');
  assert.equal(resp.workspaceId, 'ws9');
  assert.equal(resp.userId, 'u9');
  assert.equal(resp.tokensIn, 1000);
  const tokens = 1000 * 0.15 / 1e6 + 200 * 0.6 / 1e6;
  const fees = 0.010 + 8000 * 0.15 / 1e6;
  assert.ok(Math.abs(resp.costUsd - (tokens + fees)) < 1e-12, `responses ${resp.costUsd}`);
  assert.equal(chat.fees, undefined);
  assert.equal(chat.tokensIn, 500);
  assert.equal(vcl.recordPromptResearch(null, { data: {} }), null);
});

test('research_usage: the tap collects the events, one row per call, cached skipped, reported cost kept', async () => {
  const tap = makeUsageTap();
  const ev = (o) => `data: ${JSON.stringify({ type: 'research_usage', fullText: JSON.stringify(o) })}\n\n`;
  tap.addChunk(Buffer.from(
    'data: {"type":"usage","usage":{"input_tokens":100,"output_tokens":10},"model":"google/gemini-2.5-flash"}\n\n'
    + ev({ call: 1, model: 'perplexity/sonar', input_tokens: 400, output_tokens: 300, cost_usd: 0.0062 })
    + ev({ call: 2, model: 'perplexity/sonar', input_tokens: 400, output_tokens: 300, cached: true })
    + ev({ call: 3, model: 'perplexity/sonar', input_tokens: 1000, output_tokens: 1000 })
    + 'data: {"type":"research_usage","fullText":"{not json"}\n\n',
  ));
  const snap = tap.snapshot();
  assert.equal(snap.research.length, 3);
  assert.equal(snap.inputTokens, 100, 'research tokens never join the run tokens');
  for (const r of snap.research) vcl.recordResearchUsage(CTX, r, { metadata: { runId: 'r1' } });
  await settle();
  assert.equal(rows.length, 2, 'the cached call costs nothing');
  const [reported, estimated] = rows;
  assert.equal(reported.action, 'research');
  assert.equal(reported.costUsd, 0.0062);
  assert.equal(reported.pricing, 'vendor_reported');
  assert.equal(reported.metadata.call, 1);
  assert.equal(estimated.pricing, 'estimate');
  // 1000/1e6*1 + 1000/1e6*1 = 0.002 tokens, x1.055 card fee on the list price, + $0.005 request
  assert.ok(Math.abs(estimated.costUsd - (0.002 * 1.055 + 0.005)) < 1e-12, `estimate ${estimated.costUsd}`);
});

test('ctxFromReq: org from the credit context, else the workspace', () => {
  assert.deepEqual(vcl.ctxFromReq({ workspace: { _id: 'w', organizationId: 'o' }, user: { userId: 'u' } }), { organizationId: 'o', workspaceId: 'w', userId: 'u' });
  assert.deepEqual(vcl.ctxFromReq({ creditContext: { orgId: 'c' } }, { _id: 'w2' }), { organizationId: 'c', workspaceId: 'w2', userId: null });
  assert.equal(vcl.ctxFromReq(null), null);
});

test('engine data costs: a priced entry is booked as the engine priced it, with the vendor inferred from the model', async () => {
  const n = vcl.recordEngineSteps(CTX, [
    { step: 'data:serper', model: 'serper/search', cost: 0.004 },
    { step: 'data:dataforseo_volume', model: 'dataforseo/google_ads_search_volume_live', cost: 0.09 },
    { step: 'outline', model: 'google/gemini-2.5-flash-lite', cost: 0, prompt_tokens: 1000, completion_tokens: 100 },
    { step: 'empty', model: 'serper/search', cost: 0 },
    null,
  ], { action: 'drift', metadata: { contentId: 'c1' } });
  await settle();
  assert.equal(n, 3);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].provider, 'serper');
  assert.equal(rows[0].costUsd, 0.004);
  assert.equal(rows[0].pricing, 'engine');
  assert.equal(rows[0].metadata.step, 'data:serper');
  assert.equal(rows[1].provider, 'dataforseo');
  assert.equal(rows[2].pricing, 'registry', 'an unpriced entry with tokens is priced from the registry');
  assert.equal(vcl.recordEngineSteps(CTX, undefined), 0, 'an older engine sends no data_costs');
  assert.equal(vcl.recordEngineSteps(null, [{ model: 'serper/search', cost: 1 }]), 0);
});

test('drift check books the discover data costs on the content workspace', async () => {
  const Workspace = require('../src/models/Workspace');
  const realFind = Workspace.findById;
  Workspace.findById = () => ({ select: () => ({ lean: async () => ({ organizationId: 'orgD' }) }) });
  global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ candidates: [{ url: 'https://a.com/x' }], data_costs: [{ step: 'data:serper', model: 'serper/search', cost: 0.002 }] }) });
  try {
    const drift = require('../src/services/driftService');
    await drift.checkContentDrift({ _id: 'c9', workspaceId: 'wsD', targetKeywords: ['k'], competitors: [{ url: 'https://a.com/x' }] });
    await settle();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, 'drift');
    assert.equal(rows[0].organizationId, 'orgD');
    assert.equal(rows[0].costUsd, 0.002);
  } finally {
    Workspace.findById = realFind;
  }
});
