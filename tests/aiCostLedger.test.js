/**
 * Phase 1 (v4.1 plan) — AI cost ledger core.
 *
 * Proves the reusable pieces that every LLM call site depends on:
 *  - modelRegistry prices every real model non-zero
 *  - costLedgerService.record() computes cost from tokens and writes one row
 *  - BYOK zeroes cost but keeps tokens
 *  - a pre-computed costUsdOverride (the Go engine's pipeline_cost) is used verbatim
 *  - unknown models record 0 and flag unknownModel for back-fill
 *
 * AiCostLedger.create is monkey-patched to capture rows — no DB/network, matching
 * the repo's unit-test convention (see creditGate.test.js).
 */

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const AiCostLedger = require('../src/models/AiCostLedger');
const costLedger = require('../src/services/costLedgerService');
const { costFor } = require('../src/config/modelRegistry');

// Capture create() calls instead of hitting Mongo.
let created = [];
AiCostLedger.create = async (doc) => { created.push(doc); return { ...doc, _id: 'test' }; };

beforeEach(() => { created = []; });

// Every model id actually used across the app (AI-MODELS.md) must be priced.
const REAL_MODELS = [
  'gpt-4o-mini', 'gpt-4o-mini-search-preview', 'gemini-2.5-flash-lite', 'sonar',
  'claude-haiku-4-5-20251001', 'google/gemini-2.5-flash', 'google/gemini-2.5-flash-lite',
  'anthropic/claude-sonnet-4', 'anthropic/claude-sonnet-4:thinking', 'moonshotai/kimi-k2-0905',
  'moonshotai/kimi-k2.6', 'xiaomi/mimo-v2-flash', 'google/gemini-3-flash-preview', 'google/gemini-2.5-pro',
  // Current Claude IDs (balanced/premium presets, engine fallbacks), and the
  // engine's classify model. Unpriced, every premium run booked $0 COGS.
  'anthropic/claude-sonnet-5.5', 'anthropic/claude-opus-5.5', 'anthropic/claude-haiku-5.5',
  'openai/gpt-5.4-nano', 'xiaomi/mimo-v2.5',
];

// Every model the writing engine can actually be configured with (base roles,
// every preset, and its reporting-only modelPricing map) must be in the
// registry, and at the same price, or the ledger books it as $0 or at a stale
// rate. Reads the sibling repo's models.json when it is checked out next to
// this one (skips otherwise, e.g. in a lone backend checkout).
test('registry covers and agrees with writing-engine models.json', (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const file = path.join(__dirname, '..', '..', 'writing-engine', 'models.json');
  if (!fs.existsSync(file)) { t.skip('writing-engine checkout not present'); return; }
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const prices = {};
  for (const role of Object.values(cfg.models || {})) {
    if (role && role.model && role.priceInputPerM != null) {
      prices[role.model] = { in: role.priceInputPerM, out: role.priceOutputPerM };
    }
  }
  for (const [id, p] of Object.entries(cfg.modelPricing || {})) {
    prices[id] = { in: p.priceInputPerM, out: p.priceOutputPerM };
  }
  const used = new Set(Object.keys(prices));
  for (const role of Object.values(cfg.models || {})) if (role && role.model) used.add(role.model);
  for (const preset of Object.values(cfg.presets || {})) {
    for (const [k, v] of Object.entries(preset)) if (!k.startsWith('$') && typeof v === 'string') used.add(v);
  }
  for (const id of used) {
    const r = costFor(id, 1_000_000, 1_000_000, id.includes('image') ? { images: 1 } : {});
    assert.ok(r.known, `writing-engine model ${id} is not in the backend registry`);
    const p = prices[id];
    if (p && !id.includes('image')) {
      const want = p.in + p.out;
      assert.ok(Math.abs(r.costUsd - want) < 1e-9, `${id}: registry prices 1M/1M at $${r.costUsd}, models.json at $${want}`);
    }
  }
});

test('registry prices every real model non-zero', () => {
  for (const m of REAL_MODELS) {
    const r = costFor(m, 1000, 500);
    assert.ok(r.known, `model not in registry: ${m}`);
    assert.ok(r.costUsd > 0, `cost not > 0 for ${m}`);
    assert.ok(r.provider, `no provider for ${m}`);
  }
});

test('record() computes cost from tokens and writes one row', async () => {
  await costLedger.record({ action: 'tracker_scan', model: 'gpt-4o-mini', tokensIn: 1000, tokensOut: 500, tier: 'standard' });
  assert.equal(created.length, 1);
  const row = created[0];
  assert.equal(row.action, 'tracker_scan');
  assert.equal(row.provider, 'openai');
  assert.equal(row.tier, 'standard');
  // 1000/1e6*0.15 + 500/1e6*0.60 = 0.00045
  assert.ok(Math.abs(row.costUsd - 0.00045) < 1e-9, `costUsd was ${row.costUsd}`);
  assert.equal(row.unknownModel, false);
});

test('image flat pricing (per image, no tokens)', async () => {
  await costLedger.record({ action: 'image', model: 'google/gemini-2.5-flash-image', images: 1 });
  assert.equal(created.length, 1);
  // Pricing launch (T5): an OpenRouter row priced from the list carries the
  // 5.5% card fee as a fee line: 0.039 x 1.055.
  assert.ok(Math.abs(created[0].costUsd - 0.039 * 1.055) < 1e-9, `costUsd was ${created[0].costUsd}`);
  assert.ok(Math.abs(created[0].tokenCostUsd - 0.039) < 1e-9);
  assert.equal(created[0].fees[0].kind, 'card_fee');
});

test('BYOK forces cost to 0 but keeps tokens', async () => {
  await costLedger.record({ action: 'chat', model: 'google/gemini-2.5-flash', tokensIn: 3000, tokensOut: 1000, byok: true });
  assert.equal(created[0].costUsd, 0);
  assert.equal(created[0].tokensIn, 3000);
  assert.equal(created[0].byok, true);
});

test('costUsdOverride (engine pipeline_cost) is used verbatim', async () => {
  await costLedger.record({ action: 'analyze', model: 'engine-pipeline', costUsdOverride: 0.1234 });
  assert.equal(created[0].costUsd, 0.1234);
  assert.equal(created[0].unknownModel, false); // override suppresses the unknown flag
});

test('unknown model without override records 0 and flags unknownModel', async () => {
  await costLedger.record({ action: 'x', model: 'no/such-model', tokensIn: 100, tokensOut: 100 });
  assert.equal(created[0].costUsd, 0);
  assert.equal(created[0].unknownModel, true);
});

test('missing action/model is skipped (no row)', async () => {
  const r = await costLedger.record({ model: 'gpt-4o-mini' });
  assert.equal(r, null);
  assert.equal(created.length, 0);
});

// ── Pricing launch (SPEC T5, contract K7): fee-aware record() ───────────────

test('record() with fees: costUsd = token cost + sum(fees.usd), split stored', async () => {
  await costLedger.record({
    action: 'tracker_scan', model: 'gpt-4o-mini', tokensIn: 1000, tokensOut: 500,
    fees: [{ vendor: 'openai', kind: 'web_search', units: 1, unitUsd: 0.01 }],
    runId: 'scan1', promptId: 'p1',
  });
  const row = created[0];
  assert.ok(Math.abs(row.tokenCostUsd - 0.00045) < 1e-12);
  assert.ok(Math.abs(row.feeUsd - 0.01) < 1e-12);
  assert.ok(Math.abs(row.costUsd - 0.01045) < 1e-12, `costUsd was ${row.costUsd}`);
  assert.deepEqual(row.fees, [{ vendor: 'openai', kind: 'web_search', units: 1, unitUsd: 0.01, usd: 0.01 }]);
  assert.equal(row.pricing, 'registry');
  assert.equal(row.runId, 'scan1');
  assert.equal(row.promptId, 'p1');
});

test('record() override wins over tokens + fees and is labelled', async () => {
  await costLedger.record({
    action: 'keyword', model: 'dataforseo/labs/related_keywords', provider: 'dataforseo',
    costUsdOverride: 0.0132, pricing: 'vendor_reported',
    fees: [{ vendor: 'dataforseo', kind: 'labs_task', units: 1, unitUsd: 0.012 }],
  });
  const row = created[0];
  assert.equal(row.costUsd, 0.0132);
  assert.equal(row.pricing, 'vendor_reported');
  assert.equal(row.provider, 'dataforseo', 'an explicit provider wins over the registry (which has none)');
  assert.equal(row.unknownModel, false);
  await costLedger.record({ action: 'analyze', model: 'engine-pipeline', costUsdOverride: 0.5 });
  assert.equal(created[1].pricing, 'override', 'an override without a label reads as override');
});

test('record() BYOK zeroes cost, token cost and fees', async () => {
  await costLedger.record({ action: 'tracker_scan', model: 'gpt-4o-mini', tokensIn: 1000, fees: [{ units: 1, unitUsd: 0.01 }], byok: true });
  const row = created[0];
  assert.equal(row.costUsd, 0);
  assert.equal(row.tokenCostUsd, 0);
  assert.equal(row.feeUsd, 0);
});

test('record() clamps negative and non-finite fees', async () => {
  await costLedger.record({
    action: 'tracker_scan', model: 'gpt-4o-mini',
    fees: [{ units: -1, unitUsd: 0.01 }, { units: 1, unitUsd: NaN }, { usd: Infinity, units: 2, unitUsd: 0.001 }],
  });
  const row = created[0];
  assert.ok(Math.abs(row.costUsd - 0.002) < 1e-12, `costUsd was ${row.costUsd}`);
  assert.ok(Number.isFinite(row.costUsd));
});

test('record() fee-only row (no tokens, model not in the registry) is not an unknown model', async () => {
  await costLedger.record({ action: 'keyword', model: 'serper/search', provider: 'serper', fees: [{ vendor: 'serper', kind: 'credit', units: 1, unitUsd: 0.001 }] });
  assert.equal(created[0].unknownModel, false);
  assert.equal(created[0].costUsd, 0.001);
});

test('record() OpenRouter card fee only on list-priced OpenRouter rows', async () => {
  await costLedger.record({ action: 'audit', model: 'moonshotai/kimi-k2.6', tokensIn: 1_000_000, tokensOut: 0 });
  assert.ok(Math.abs(created[0].costUsd - 0.65 * 1.055) < 1e-9, `kimi list ${created[0].costUsd}`);
  assert.equal(created[0].fees[0].vendor, 'openrouter');
  await costLedger.record({ action: 'research', model: 'perplexity/sonar', costUsdOverride: 0.006 });
  assert.equal(created[1].costUsd, 0.006, 'a reported cost carries no card fee');
  await costLedger.record({ action: 'tracker_scan', model: 'gpt-4o-mini', tokensIn: 1_000_000 });
  assert.ok(Math.abs(created[2].costUsd - 0.15) < 1e-9, 'a direct OpenAI row has no card fee');
  assert.equal(created[2].fees, undefined);
});

test('record() ignores an unknown pricing label and empty ids', async () => {
  await costLedger.record({ action: 'x', model: 'gpt-4o-mini', pricing: 'made_up', runId: '', promptId: null });
  assert.equal(created[0].pricing, 'registry');
  assert.equal('runId' in created[0], false);
  assert.equal('promptId' in created[0], false);
});

test('AiCostLedger schema carries the K7 fields and the run index', () => {
  const paths = AiCostLedger.schema.paths;
  for (const p of ['tokenCostUsd', 'feeUsd', 'fees', 'pricing', 'runId', 'promptId']) assert.ok(paths[p], `missing ${p}`);
  const idx = AiCostLedger.schema.indexes().map(([fields]) => Object.keys(fields).join(','));
  assert.ok(idx.includes('runId,promptId'));
});

test('record() split always sums to costUsd on pre-priced rows', async () => {
  await costLedger.record({ action: 'keyword', model: 'dataforseo/labs/related_keywords', costUsdOverride: 0.0132, pricing: 'vendor_reported' });
  await costLedger.record({ action: 'analyze', model: 'moonshotai/kimi-k2.6', tokensIn: 1000, tokensOut: 100, costUsdOverride: 0.002, pricing: 'engine' });
  await costLedger.record({ action: 'x', model: 'gpt-4o-mini', tokensIn: 10, costUsdOverride: 0.05, fees: [{ units: 1, unitUsd: 0.01 }] });
  const [dfs, eng, mixed] = created;
  assert.deepEqual([dfs.tokenCostUsd, dfs.feeUsd], [0, 0.0132], 'a data vendor cost is a fee');
  assert.equal(dfs.provider, 'dataforseo', 'inferred from the model prefix');
  assert.deepEqual([eng.tokenCostUsd, eng.feeUsd], [0.002, 0], 'an engine-priced LLM call is token cost');
  assert.ok(Math.abs(mixed.feeUsd - 0.01) < 1e-12);
  assert.ok(Math.abs(mixed.tokenCostUsd + mixed.feeUsd - mixed.costUsd) < 1e-12);
});
