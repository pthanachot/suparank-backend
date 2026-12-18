/**
 * Models lane 2026-12-18 (SPEC M3, M7).
 *
 *  - scripts/checkModelCatalog.js: the free catalogue check, pure parts only
 *    (no network: the catalogue is a trimmed fixture of the public
 *    GET https://openrouter.ai/api/v1/models taken on 2026-12-18, and main()
 *    gets a stub fetch).
 *  - services/auditModels.js: the nested reasoning-off field and the
 *    OpenRouter usage.cost reader shared by the audit and the analyzer.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const cc = require('../scripts/checkModelCatalog');
const { MODELS } = require('../src/config/modelRegistry');
const { auditReasoning, reasoningIsMandatory, openRouterUsageCost, AUDIT_DEFAULT_MODELS } = require('../src/services/auditModels');

const FIXTURE = path.join(__dirname, 'fixtures', 'modelCatalog', 'openrouter-models-2026-12-18.json');
const fixtureBody = () => JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const NOW = new Date('2026-12-18T00:00:00Z');

function stubFetch(body, { ok = true, status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return { ok, status, json: async () => body };
  };
  return { fetchImpl, calls };
}

// ─── checkModelCatalog: pure parts ─────────────────────────────────────

test('registryIds: live OpenRouter ids only (retired and direct-provider ids skipped)', () => {
  const ids = cc.registryIds({
    'google/gemini-3.5-flash-lite': { provider: 'openrouter', in: 0.3, out: 2.5 },
    'google/gemini-2.5-flash': { provider: 'openrouter', in: 0.3, out: 2.5, retired: true },
    'gpt-6-luna': { provider: 'openai', in: 0.1, out: 0.5 },
    'dataforseo/ai_mode': { provider: 'dataforseo', in: 0, out: 0 },
  }).map((e) => e.id);
  assert.deepEqual(ids, ['google/gemini-3.5-flash-lite']);
});

test('modelsJsonIds: roles, preset roles and both sides of modelFallbacks; not modelPricing or $comment', () => {
  const ids = cc.modelsJsonIds({
    models: { writer: { model: 'a/writer' }, image: { model: 'a/image' }, broken: null },
    presets: { budget: { $comment: 'not a model', writer: 'a/budget-writer' } },
    modelPricing: { 'a/priced-only': { priceInputPerM: 1, priceOutputPerM: 1 } },
    modelFallbacks: { 'a/writer': ['a/fallback'] },
  }).map((e) => e.id).sort();
  assert.deepEqual(ids, ['a/budget-writer', 'a/fallback', 'a/image', 'a/writer']);
});

test('mergeIds: dedupes and keeps every source', () => {
  const merged = cc.mergeIds(
    [{ id: 'x/b', sources: ['modelRegistry'] }, { id: 'x/a', sources: ['modelRegistry'] }],
    [{ id: 'x/b', sources: ['writing-engine/models.json'] }],
  );
  assert.deepEqual(merged, [
    { id: 'x/a', sources: ['modelRegistry'] },
    { id: 'x/b', sources: ['modelRegistry', 'writing-engine/models.json'] },
  ]);
});

test('indexCatalog rejects a body without data[]', () => {
  assert.throws(() => cc.indexCatalog({}), /data\[\]/);
  assert.equal(cc.indexCatalog({ data: [{ id: 'a/b' }, null, { name: 'no id' }] }).size, 1);
});

test('daysUntil: date-only and ISO strings, null for missing or junk', () => {
  assert.equal(cc.daysUntil('2026-12-28', NOW), 10);
  assert.equal(cc.daysUntil('2026-12-17', NOW), -1);
  assert.equal(cc.daysUntil('2027-02-16T00:00:00Z', NOW), 60);
  assert.equal(cc.daysUntil(null, NOW), null);
  assert.equal(cc.daysUntil('soon', NOW), null);
});

test('checkIds: missing, expiring inside the window (boundary included), expired, ok', () => {
  const catalog = cc.indexCatalog({ data: [
    { id: 'a/live', expiration_date: null },
    { id: 'a/far', expiration_date: '2027-03-15' }, // 87 days
    { id: 'a/edge', expiration_date: '2027-02-16' }, // exactly 60 days
    { id: 'a/soon', expiration_date: '2026-12-28' },
    { id: 'a/past', expiration_date: '2026-12-01' },
  ] });
  const ids = ['a/live', 'a/far', 'a/edge', 'a/soon', 'a/past', 'a/gone'].map((id) => ({ id, sources: ['t'] }));
  const r = cc.checkIds(ids, catalog, { now: NOW, days: 60 });
  assert.deepEqual(r.missing.map((m) => m.id), ['a/gone']);
  assert.deepEqual(r.expiring.map((m) => [m.id, m.daysLeft]), [['a/edge', 60], ['a/soon', 10], ['a/past', -17]]);
  assert.deepEqual(r.ok.map((m) => m.id), ['a/live', 'a/far']);
  assert.equal(cc.exitCodeFor(r), 1);
  assert.equal(cc.exitCodeFor({ missing: [], expiring: [], ok: r.ok }), 0);
  const report = cc.formatReport(r, { days: 60 });
  assert.match(report, /MISSING {3}a\/gone/);
  assert.match(report, /EXPIRING {2}a\/soon {2}2026-12-28, expires in 10 day\(s\)/);
  assert.match(report, /expired 17 day\(s\) ago/);
  assert.match(report, /^FAIL: 4 id\(s\) need a successor\.$/m);
});

test('parseArgs: positional or --models-json path, --days, --json; bad input throws', () => {
  assert.deepEqual(cc.parseArgs([]), { modelsJson: null, days: 60, json: false, url: cc.CATALOG_URL });
  assert.equal(cc.parseArgs(['../we/models.json']).modelsJson, '../we/models.json');
  const o = cc.parseArgs(['--models-json', 'm.json', '--days', '45', '--json']);
  assert.equal(o.modelsJson, 'm.json');
  assert.equal(o.days, 45);
  assert.equal(o.json, true);
  assert.throws(() => cc.parseArgs(['--days', 'x']), /--days/);
  assert.throws(() => cc.parseArgs(['--nope']), /unknown argument/);
  assert.throws(() => cc.parseArgs(['--models-json']), /needs a path/);
});

// ─── checkModelCatalog: main() against the 2026-12-18 fixture ──────────

test('main: the shipped registry and writing-engine models.json pass against the 2026-12-18 catalogue', async (t) => {
  const we = path.join(__dirname, '..', '..', 'writing-engine', 'models.json');
  const args = fs.existsSync(we) ? ['--models-json', we] : [];
  if (!args.length) t.diagnostic('writing-engine checkout not present: registry only');
  const { fetchImpl, calls } = stubFetch(fixtureBody());
  const out = [];
  const code = await cc.main(args, { fetchImpl, now: NOW, log: (l) => out.push(l) });
  assert.equal(code, 0, out.join('\n'));
  assert.deepEqual(calls, [cc.CATALOG_URL]);
  assert.match(out.join('\n'), /PASS: every id is served\./);
  // gemini-2.5-flash-image is served but retires 2027-03-15 (M8: on the
  // calendar); 87 days out, so not yet inside the 60-day window.
  assert.match(out.join('\n'), /ok {8}google\/gemini-2\.5-flash-image {2}\(expiration_date 2027-03-15\)/);
});

test('main: the retired ids would have been caught (exit 1, MISSING)', async () => {
  const models = {
    'google/gemini-2.5-flash': { provider: 'openrouter', in: 0.3, out: 2.5 }, // as before the swap
    'moonshotai/kimi-k2-0905': { provider: 'openrouter', in: 0.6, out: 2.5 },
    'google/gemini-3.5-flash-lite': { provider: 'openrouter', in: 0.3, out: 2.5 },
  };
  const { fetchImpl } = stubFetch(fixtureBody());
  const out = [];
  const code = await cc.main(['--json'], { fetchImpl, now: NOW, log: (l) => out.push(l), models });
  assert.equal(code, 1);
  const r = JSON.parse(out[0]);
  assert.deepEqual(r.missing.map((m) => m.id), ['google/gemini-2.5-flash', 'moonshotai/kimi-k2-0905']);
  assert.deepEqual(r.ok.map((m) => m.id), ['google/gemini-3.5-flash-lite']);
});

test('main: an id expiring within the window fails; a wider window catches the image model', async () => {
  const models = { 'google/gemini-3.1-flash-lite-preview': { provider: 'openrouter', in: 0.25, out: 1.5 } };
  const { fetchImpl } = stubFetch(fixtureBody());
  const out = [];
  assert.equal(await cc.main([], { fetchImpl, now: NOW, log: (l) => out.push(l), models }), 1);
  assert.match(out.join('\n'), /EXPIRING {2}google\/gemini-3\.1-flash-lite-preview {2}2026-12-28/);

  const image = { 'google/gemini-2.5-flash-image': { provider: 'openrouter', in: 0.3, out: 2.5, flat: 0.039 } };
  assert.equal(await cc.main(['--days', '90'], { fetchImpl, now: NOW, log: () => {}, models: image }), 1);
  assert.equal(await cc.main(['--days', '60'], { fetchImpl, now: NOW, log: () => {}, models: image }), 0);
});

test('main: a catalogue error or bad arguments exit 2, never a false pass', async () => {
  const out = [];
  const down = stubFetch({}, { ok: false, status: 503 });
  assert.equal(await cc.main([], { fetchImpl: down.fetchImpl, now: NOW, log: (l) => out.push(l) }), 2);
  assert.match(out.pop(), /answered 503/);
  const junk = stubFetch({ nope: true });
  assert.equal(await cc.main([], { fetchImpl: junk.fetchImpl, now: NOW, log: (l) => out.push(l) }), 2);
  const boom = async () => { throw new Error('getaddrinfo ENOTFOUND'); };
  assert.equal(await cc.main([], { fetchImpl: boom, now: NOW, log: (l) => out.push(l) }), 2);
  assert.equal(await cc.main(['--days', '-1'], { fetchImpl: boom, now: NOW, log: () => {} }), 2);
  assert.equal(await cc.main(['--models-json', '/no/such/models.json'], { fetchImpl: junk.fetchImpl, now: NOW, log: () => {} }), 2);
});

// Models review 2026-12-18: `npm run check:models` must also work in a
// backend-only checkout (CI), where ../writing-engine does not exist.
test('main: --models-json-optional warns and checks the registry only when the file is missing', async () => {
  const opts = cc.parseArgs(['--models-json-optional', 'x.json']);
  assert.equal(opts.modelsJson, 'x.json');
  assert.equal(opts.modelsJsonOptional, true);
  assert.throws(() => cc.parseArgs(['--models-json-optional']), /needs a path/);

  const { fetchImpl, calls } = stubFetch(fixtureBody());
  const out = [];
  const warnings = [];
  const code = await cc.main(['--models-json-optional', '/no/such/models.json'], {
    fetchImpl, now: NOW, log: (l) => out.push(l), warn: (l) => warnings.push(l),
  });
  assert.equal(code, 0, out.join('\n'));
  assert.deepEqual(calls, [cc.CATALOG_URL], 'the registry half still ran');
  assert.match(out.join('\n'), /PASS: every id is served\./);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /WARNING .*no\/such\/models\.json not found; writing-engine models are NOT checked/);

  // --json output stays parseable (the warning goes to warn, not log).
  const jsonOut = [];
  assert.equal(await cc.main(['--models-json-optional', '/no/such/models.json', '--json'], {
    fetchImpl, now: NOW, log: (l) => jsonOut.push(l), warn: () => {},
  }), 0);
  assert.equal(jsonOut.length, 1);
  assert.ok(Array.isArray(JSON.parse(jsonOut[0]).ok));
});

test('main: --models-json-optional still checks the file when it exists', async () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mcat-'));
  const file = path.join(dir, 'models.json');
  fs.writeFileSync(file, JSON.stringify({ models: { writer: { model: 'google/gemini-2.5-flash' } } }));
  try {
    const { fetchImpl } = stubFetch(fixtureBody());
    const out = [];
    const warnings = [];
    const code = await cc.main(['--models-json-optional', file, '--json'], {
      fetchImpl, now: NOW, log: (l) => out.push(l), warn: (l) => warnings.push(l), models: {},
    });
    assert.equal(code, 1, 'a retired id in an existing models.json still fails');
    assert.deepEqual(JSON.parse(out[0]).missing.map((m) => m.id), ['google/gemini-2.5-flash']);
    assert.deepEqual(warnings, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('package.json check:models uses the optional models.json flag', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.match(pkg.scripts['check:models'], /--models-json-optional \.\.\/writing-engine\/models\.json/);
});

// Registry list prices agree with the catalogue snapshot for every live
// OpenRouter id (a drift here under-reports COGS when usage.cost is absent).
test('registry prices match the 2026-12-18 OpenRouter catalogue for every live id', () => {
  const catalog = cc.indexCatalog(fixtureBody());
  for (const { id } of cc.registryIds(MODELS)) {
    const m = catalog.get(id);
    assert.ok(m, `${id} is in the registry but not served`);
    const inPerM = Number(m.pricing.prompt) * 1e6;
    const outPerM = Number(m.pricing.completion) * 1e6;
    assert.ok(Math.abs(MODELS[id].in - inPerM) < 1e-6, `${id} input: registry ${MODELS[id].in}, catalogue ${inPerM}`);
    assert.ok(Math.abs(MODELS[id].out - outPerM) < 1e-6, `${id} output: registry ${MODELS[id].out}, catalogue ${outPerM}`);
  }
});

// ─── auditModels: reasoning off + usage.cost ────────────────────────────

test('auditReasoning: nested {enabled:false} for the Kimi/DeepSeek list (SPEC M3)', () => {
  assert.deepEqual(auditReasoning(AUDIT_DEFAULT_MODELS), { reasoning: { enabled: false } });
  assert.deepEqual(AUDIT_DEFAULT_MODELS, ['moonshotai/kimi-k2.5', 'moonshotai/kimi-k2.6', 'deepseek/deepseek-v4-flash']);
  const body = { model: 'moonshotai/kimi-k2.5', ...auditReasoning(['moonshotai/kimi-k2.5']) };
  assert.equal(body.reasoning_effort, undefined, 'never the flat field (K2.5 drops it)');
});

test('auditReasoning: left out when an AUDIT_MODELS override names a mandatory-reasoning model', () => {
  assert.deepEqual(auditReasoning(['moonshotai/kimi-k2.5', 'google/gemini-3.5-flash-lite']), {});
  for (const m of ['google/gemini-3.5-flash-lite', 'google/gemini-3.8-flash', 'google/gemini-3.1-pro-preview',
    'anthropic/claude-sonnet-5.5', 'anthropic/claude-opus-5.5', 'google/gemini-4.0-flash']) {
    assert.equal(reasoningIsMandatory(m), true, m);
  }
  for (const m of ['moonshotai/kimi-k2.5', 'google/gemini-3.1-flash-lite', 'google/gemini-3-flash-preview',
    'google/gemini-2.5-flash-lite', 'anthropic/claude-haiku-5.5', 'deepseek/deepseek-v4-flash', '', undefined]) {
    assert.equal(reasoningIsMandatory(m), false, String(m));
  }
});

test('openRouterUsageCost: a positive finite usage.cost, else undefined', () => {
  assert.equal(openRouterUsageCost({ prompt_tokens: 1, completion_tokens: 1, cost: 0.0042 }), 0.0042);
  for (const u of [null, undefined, {}, { cost: 0 }, { cost: -1 }, { cost: '0.1' }, { cost: Infinity }, { cost: NaN }]) {
    assert.equal(openRouterUsageCost(u), undefined, JSON.stringify(u));
  }
});

// ─── writing-engine usage.cost through the SSE tap (SPEC M7) ────────────

function tapOf(lines) {
  const aiController = require('../src/controllers/aiController');
  const tap = aiController.makeUsageTap();
  tap.addChunk(Buffer.from(lines.map((l) => `data: ${JSON.stringify(l)}\n\n`).join(''), 'utf8'));
  tap.flush();
  return tap.snapshot();
}

test('usage tap: OpenRouter cost is summed when every turn reports it', () => {
  const snap = tapOf([
    { type: 'usage', usage: { input_tokens: 1000, output_tokens: 100, cost: 0.00055 }, model: 'google/gemini-3.5-flash-lite' },
    { type: 'usage', usage: { input_tokens: 2000, output_tokens: 50, cost: 0.000725 }, model: 'google/gemini-3.5-flash-lite' },
  ]);
  assert.equal(snap.inputTokens, 3000);
  assert.ok(Math.abs(snap.usageCostUsd - 0.001275) < 1e-12, `usageCostUsd ${snap.usageCostUsd}`);
  assert.equal(snap.model, 'google/gemini-3.5-flash-lite');
});

test('usage tap: a turn without a cost (older engine) leaves the run on list price', () => {
  const snap = tapOf([
    { type: 'usage', usage: { input_tokens: 1000, output_tokens: 100, cost: 0.00055 } },
    { type: 'usage', usage: { input_tokens: 2000, output_tokens: 50 } },
  ]);
  assert.equal(snap.usageCostUsd, undefined);
  assert.equal(tapOf([]).usageCostUsd, undefined);
  // Junk costs are ignored, never summed.
  assert.equal(tapOf([{ type: 'usage', usage: { input_tokens: 1, output_tokens: 1, cost: 1e999 } }]).usageCostUsd, undefined);
  assert.equal(tapOf([{ type: 'usage', usage: { input_tokens: 1, output_tokens: 1, cost: -2 } }]).usageCostUsd, undefined);
});

// Models review 2026-12-18: a whole-article Auto-write emits the loop turns'
// usage events AND one per finish-pass call (SEO finish, answer-first, fact
// pass, voice pass, voice repair: recordVoiceUsage in the writing engine).
// Those passes now forward usage.cost, so the run keeps OpenRouter's charge.
test('usage tap: loop turns plus voice/SEO-finish pass events, all with cost, keep usageCostUsd', () => {
  const model = 'google/gemini-3.5-flash-lite';
  const snap = tapOf([
    { type: 'usage', usage: { input_tokens: 3000, output_tokens: 900, cost: 0.00315 }, model }, // loop turn
    { type: 'usage', usage: { input_tokens: 4200, output_tokens: 1200, cost: 0.00426 }, model }, // loop turn
    { type: 'usage', usage: { input_tokens: 2100, output_tokens: 400, cost: 0.00163 }, model }, // SEO finish
    { type: 'usage', usage: { input_tokens: 120, output_tokens: 30, cost: 0.0000425 }, model }, // voice pass
  ]);
  assert.equal(snap.inputTokens, 9420);
  assert.ok(Math.abs(snap.usageCostUsd - (0.00315 + 0.00426 + 0.00163 + 0.0000425)) < 1e-12, `usageCostUsd ${snap.usageCostUsd}`);
  // The pre-fix shape (the pass's event without cost) drops the whole run
  // back to list price: why the engine passes must forward it.
  const before = tapOf([
    { type: 'usage', usage: { input_tokens: 3000, output_tokens: 900, cost: 0.00315 }, model },
    { type: 'usage', usage: { input_tokens: 120, output_tokens: 30 }, model },
  ]);
  assert.equal(before.usageCostUsd, undefined);
});
