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
const { costFor, resolveKey, MODELS } = require('../src/config/modelRegistry');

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
  // Models lane 2026-12-18 (SPEC M1-M6): successors of the retired ids, the
  // fallbacks, the native-provider defaults and the tracker2 models. The
  // retired ids above stay: historical ledger rows must keep their price.
  'google/gemini-3.5-flash-lite', 'google/gemini-3.1-flash-lite', 'google/gemini-3.8-flash',
  'moonshotai/kimi-k2.5', 'deepseek/deepseek-v4-flash', 'moonshotai/Kimi-K2.6', 'deepseek-flash',
  'claude-haiku-5-5', 'gpt-6-luna', 'gpt-5.6-luna',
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
  assert.ok(Math.abs(created[0].costUsd - 0.039) < 1e-9, `costUsd was ${created[0].costUsd}`);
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

// ─── Models lane 2026-12-18 ─────────────────────────────────────────────

test('successor prices match the OpenRouter / vendor list prices (SPEC M1-M6)', () => {
  const want = {
    'google/gemini-3.5-flash-lite': [0.30, 2.50], // same as the retired gemini-2.5-flash
    'google/gemini-3.1-flash-lite': [0.25, 1.50],
    'google/gemini-3.8-flash': [0.825, 4.125],
    'moonshotai/kimi-k2.5': [0.50, 2.50],
    'deepseek/deepseek-v4-flash': [0.09, 0.18],
    'moonshotai/Kimi-K2.6': [0.75, 3.50], // DeepInfra
    'deepseek-flash': [0.30, 1.20], // DeepSeek-direct, booked at peak
    'claude-haiku-5-5': [0.10, 0.50],
    'gpt-6-luna': [0.10, 0.50],
    'gpt-5.6-luna': [0.20, 1.20],
  };
  for (const [id, [i, o]] of Object.entries(want)) {
    const r = costFor(id, 1_000_000, 1_000_000);
    assert.ok(r.known, `${id} not in the registry`);
    assert.ok(Math.abs(r.costUsd - (i + o)) < 1e-9, `${id}: $${r.costUsd}, want $${i + o}`);
  }
  assert.equal(costFor('claude-haiku-5-5', 1, 1).provider, 'anthropic');
  assert.equal(costFor('gpt-6-luna', 1, 1).provider, 'openai');
});

test('dataforseo/* entries are known at $0 (the per-request cost comes from the response)', () => {
  for (const id of ['dataforseo/ai_overview', 'dataforseo/ai_mode', 'dataforseo/llm_scraper',
    'dataforseo/llm_scraper/chat_gpt', 'dataforseo/llm_scraper/gemini']) {
    const r = costFor(id, 5000, 5000);
    assert.ok(r.known, `${id} not in the registry`);
    assert.equal(r.costUsd, 0);
    assert.equal(r.provider, 'dataforseo');
  }
});

test('resolveKey prices dated canonical slugs as the undated id', () => {
  assert.equal(resolveKey('google/gemini-3.5-flash-lite-20260721'), 'google/gemini-3.5-flash-lite');
  assert.equal(resolveKey('moonshotai/kimi-k2.5-0127'), 'moonshotai/kimi-k2.5');
  assert.equal(resolveKey('openai/gpt-5.4-nano-20260317'), 'openai/gpt-5.4-nano');
  assert.equal(resolveKey('gpt-4.1-mini-2025-04-14'), 'gpt-4.1-mini');
  // A registered dated id still matches itself, not a stripped form.
  assert.equal(resolveKey('claude-haiku-4-5-20251001'), 'claude-haiku-4-5-20251001');
  assert.equal(resolveKey('moonshotai/kimi-k2-0905'), 'moonshotai/kimi-k2-0905');
  // Nothing to strip, nothing registered: still unknown.
  assert.equal(resolveKey('vendor/unknown-20260101'), null);
  assert.equal(resolveKey('no/such-model'), null);
});

test('the audit/analyzer model list is priced and names no retired id', () => {
  const { AUDIT_DEFAULT_MODELS } = require('../src/services/auditModels');
  const retired = ['moonshotai/kimi-k2-0905', 'google/gemini-2.5-flash', 'google/gemini-2.5-pro', 'xiaomi/mimo-v2.5'];
  for (const id of AUDIT_DEFAULT_MODELS) {
    assert.ok(!retired.includes(id), `audit list names retired ${id}`);
    const r = costFor(id, 1000, 1000);
    assert.ok(r.known && r.costUsd > 0, `audit model ${id} is not priced`);
  }
});

// The SEO engine's model constants (OpenRouter, DeepInfra and the native
// DeepSeek names such as deepseek-v4-pro) must all be priced here too (its
// zero-cost steps fall back to registry pricing). Reads the sibling engine
// checkout when present.
test('registry covers every model id constant in the SEO engine client', (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const file = path.join(__dirname, '..', '..', 'engine', 'internal', 'openrouter', 'client.go');
  if (!fs.existsSync(file)) { t.skip('engine checkout not present'); return; }
  const src = fs.readFileSync(file, 'utf8');
  const ids = [...src.matchAll(/^\s*Model\w+\s*=\s*"([^"]+)"/gm)].map((m) => m[1]);
  assert.ok(ids.length >= 14, `parsed only ${ids.length} engine model ids`);
  // Models review 2026-12-18: the native DeepSeek constants (no '/') were
  // skipped by the old regex, so deepseek-v4-pro was never checked.
  for (const native of ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-chat']) {
    assert.ok(ids.includes(native), `engine constant ${native} not parsed`);
  }
  for (const id of ids) {
    assert.ok(costFor(id, 1000, 1000).known, `engine model ${id} is not in the backend registry`);
  }
});

// Every row of the engine's price table (cost.go) must carry the same list
// price as the registry, so a price fixed on one side is fixed on the other.
test('engine price table and backend registry agree on every engine model', (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = path.join(__dirname, '..', '..', 'engine', 'internal', 'openrouter');
  if (!fs.existsSync(path.join(dir, 'cost.go'))) { t.skip('engine checkout not present'); return; }
  const client = fs.readFileSync(path.join(dir, 'client.go'), 'utf8');
  const cost = fs.readFileSync(path.join(dir, 'cost.go'), 'utf8');
  const consts = Object.fromEntries(
    [...client.matchAll(/^\s*(Model\w+)\s*=\s*"([^"]+)"/gm)].map((m) => [m[1], m[2]]));
  const rows = [...cost.matchAll(
    /^\s*(Model\w+|"[^"]+")\s*:\s*\{InputPerM:\s*([\d.]+),\s*OutputPerM:\s*([\d.]+)\}/gm)];
  assert.ok(rows.length >= 15, `parsed only ${rows.length} engine price rows`);
  for (const [, key, inPerM, outPerM] of rows) {
    const id = key.startsWith('"') ? key.slice(1, -1) : consts[key];
    assert.ok(id, `engine price key ${key} has no model constant`);
    const k = resolveKey(id);
    assert.ok(k, `engine model ${id} is not in the backend registry`);
    assert.equal(MODELS[k].in, Number(inPerM), `${id} input price: registry ${MODELS[k].in}, engine ${inPerM}`);
    assert.equal(MODELS[k].out, Number(outPerM), `${id} output price: registry ${MODELS[k].out}, engine ${outPerM}`);
  }
  assert.deepEqual(
    { in: MODELS['deepseek-v4-pro'].in, out: MODELS['deepseek-v4-pro'].out },
    { in: 1.32, out: 3.96 },
    'deepseek-v4-pro is booked at the DeepSeek peak rate');
});

test('every registry entry has a provider and non-negative prices', () => {
  for (const [id, m] of Object.entries(MODELS)) {
    assert.ok(m.provider, `${id} has no provider`);
    assert.ok(m.in >= 0 && m.out >= 0, `${id} has a negative price`);
  }
});
