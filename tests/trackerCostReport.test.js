/**
 * Pricing launch (SPEC T5): cost per AI Tracker refresh. The pure parts
 * (percentile, foldUnits, perEngine, gateVerdict, summarize) on synthetic
 * grouped rows, buildReport with an injected loader, and the shape of the one
 * aggregation (captured, no DB).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const r = require('../src/services/trackerCostReport');

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, msg || `${a} != ${b}`);

/** Grouped rows for one prompt refresh: one search row per engine + analyzer rows. */
function refreshRows({ runId, promptId, trigger = 'cron', at = '2026-12-10T03:00:00Z', engines = { chatgpt: 0.012, gemini: 0.036, claude: 0.012, perplexity: 0.006 }, analyzer = 0.002, platformCount = 4, estimated = 0 }) {
  const out = [];
  for (const [engine, cost] of Object.entries(engines)) {
    out.push({ runId, promptId, platform: engine, engine, step: 'search', costUsd: cost, feeUsd: cost / 2, tokenCostUsd: cost / 2, estimatedUsd: estimated ? cost : 0, rows: 1, trackerId: 't1', trigger, promptCount: 1, platformCount, at: new Date(at), models: [`${engine}-model`] });
  }
  if (analyzer) {
    out.push({ runId, promptId, platform: null, engine: 'kimi', step: 'analyze', costUsd: analyzer, feeUsd: 0, tokenCostUsd: analyzer, estimatedUsd: 0, rows: Object.keys(engines).length, trackerId: 't1', trigger, promptCount: 1, platformCount, at: new Date(at), models: ['moonshotai/kimi-k2.6'] });
  }
  return out;
}

test('percentile: nearest rank, n = 1, 10, 50, empty', () => {
  assert.equal(r.percentile([], 90), null);
  assert.equal(r.percentile([5], 90), 5);
  const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(r.percentile(ten, 50), 5);
  assert.equal(r.percentile(ten, 90), 9);
  assert.equal(r.percentile(ten, 100), 10);
  const fifty = Array.from({ length: 50 }, (_, i) => i + 1).reverse();
  assert.equal(r.percentile(fifty, 90), 45);
  assert.equal(r.percentile(fifty, 50), 25);
  assert.equal(r.percentile([3, NaN, 1, 2], 50), 2, 'non-numbers are dropped');
});

test('foldUnits: one unit per (scan, prompt); full when every engine searched', () => {
  const rows = [
    ...refreshRows({ runId: 's1', promptId: 'p1' }),
    ...refreshRows({ runId: 's1', promptId: 'p2', engines: { chatgpt: 0.012, gemini: 0.036 } }),
  ];
  const units = r.foldUnits(rows);
  assert.equal(units.length, 2);
  const p1 = units.find((u) => u.promptId === 'p1');
  const p2 = units.find((u) => u.promptId === 'p2');
  near(p1.costUsd, 0.012 + 0.036 + 0.012 + 0.006 + 0.002);
  assert.equal(p1.full, true);
  assert.equal(p2.full, false, 'two of four engines is a partial refresh');
  assert.equal(p1.split, false);
  near(p1.platforms.gemini.searchUsd, 0.036);
  near(p1.platforms.analyzer.analyzeUsd, 0.002);
  assert.deepEqual(p1.platforms.analyzer.models, ['moonshotai/kimi-k2.6']);
});

test('foldUnits: scan-level rows (no promptId) split evenly across promptCount', () => {
  const rows = refreshRows({ runId: 's2', promptId: null }).map((row) => ({ ...row, promptCount: 4 }));
  const units = r.foldUnits(rows);
  assert.equal(units.length, 4);
  for (const u of units) {
    assert.equal(u.split, true);
    near(u.costUsd, 0.068 / 4);
    assert.equal(u.full, true);
  }
  // Mixed: rows with a promptId get the scan-level share added.
  const mixed = r.foldUnits([
    ...refreshRows({ runId: 's3', promptId: 'a', engines: { chatgpt: 0.01 }, analyzer: 0, platformCount: 1 }),
    { runId: 's3', promptId: null, platform: null, engine: 'kimi', step: 'analyze', costUsd: 0.004, rows: 1, trigger: 'cron', promptCount: 2, platformCount: 1 },
    ...refreshRows({ runId: 's3', promptId: 'b', engines: { chatgpt: 0.02 }, analyzer: 0, platformCount: 1 }),
  ]);
  assert.equal(mixed.length, 2);
  near(mixed.find((u) => u.promptId === 'a').costUsd, 0.012);
  near(mixed.find((u) => u.promptId === 'b').costUsd, 0.022);
  assert.ok(mixed.every((u) => u.split));
  assert.deepEqual(r.foldUnits([{ promptId: 'x', costUsd: 1 }]), [], 'rows without a runId are not units');
});

test('perEngine: one value per (refresh, engine) with fee and search shares', () => {
  const units = r.foldUnits([
    ...refreshRows({ runId: 's1', promptId: 'p1' }),
    ...refreshRows({ runId: 's2', promptId: 'p1', engines: { chatgpt: 0.02, gemini: 0.04, claude: 0.012, perplexity: 0.006 } }),
  ]);
  const pe = r.perEngine(units);
  assert.equal(pe.chatgpt.n, 2);
  near(pe.chatgpt.p90, 0.02);
  near(pe.chatgpt.p50, 0.012);
  near(pe.gemini.feeShare, 0.5);
  near(pe.gemini.searchShare, 1);
  near(pe.analyzer.searchShare, 0);
  assert.deepEqual(pe.gemini.models, ['gemini-model']);
});

function scheduledUnits(n, costOf, days = 7) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const day = String(10 + (i % days)).padStart(2, '0');
    rows.push(...refreshRows({ runId: `s${i}`, promptId: 'p', at: `2026-12-${day}T03:00:00Z`, engines: { chatgpt: costOf(i) }, analyzer: 0, platformCount: 1 }));
  }
  return r.foldUnits(rows);
}

test('gateVerdict: PASS, FAIL and INSUFFICIENT (count, days)', () => {
  const gate = { thresholdUsd: 0.035, minRefreshes: 50, minDays: 7 };
  const pass = r.gateVerdict(scheduledUnits(60, (i) => (i < 55 ? 0.03 : 0.08)), gate);
  assert.equal(pass.verdict, 'PASS', JSON.stringify(pass));
  near(pass.p90Usd, 0.03);
  assert.equal(pass.days, 7);

  const fail = r.gateVerdict(scheduledUnits(60, (i) => (i < 50 ? 0.03 : 0.04)), gate);
  assert.equal(fail.verdict, 'FAIL');
  assert.equal(fail.overThreshold, true);

  const few = r.gateVerdict(scheduledUnits(20, () => 0.01), gate);
  assert.equal(few.verdict, 'INSUFFICIENT');
  assert.match(few.reasons[0], /20 measured scheduled full refreshes/);

  const shortWindow = r.gateVerdict(scheduledUnits(60, () => 0.01, 3), gate);
  assert.equal(shortWindow.verdict, 'INSUFFICIENT');
  assert.match(shortWindow.reasons.join(' '), /3 days/);

  assert.equal(r.gateVerdict([], gate).verdict, 'INSUFFICIENT');
});

/**
 * Review finding (high): one Daily monitor with 50 prompts, 7 cron scans. 44
 * prompts cost $0.02 per refresh and 6 cost $0.10 (12%), so the true p90 is
 * $0.10, while the even split gives every unit the scan mean $0.0296 (PASS).
 */
function fiftyPromptWeek({ perPrompt }) {
  const rows = [];
  for (let d = 0; d < 7; d++) {
    const runId = `scan${d}`;
    const at = `2026-12-${String(10 + d).padStart(2, '0')}T03:00:00Z`;
    if (perPrompt) {
      for (let i = 0; i < 50; i++) {
        rows.push(...refreshRows({ runId, promptId: `p${i}`, at, engines: { chatgpt: i < 44 ? 0.02 : 0.10 }, analyzer: 0, platformCount: 1 }));
      }
    } else {
      // Rows with no promptId: one grouped row per scan holds the scan total.
      rows.push({ runId, promptId: null, platform: 'chatgpt', engine: 'chatgpt', step: 'search', costUsd: 44 * 0.02 + 6 * 0.10, feeUsd: 0, tokenCostUsd: 0, estimatedUsd: 0, rows: 50, trackerId: 't1', trigger: 'cron', promptCount: 50, platformCount: 1, at: new Date(at), models: ['m'] });
    }
  }
  return r.foldUnits(rows);
}

test('gateVerdict: a split-only sample can never PASS (review: 50 prompts x 7 scans read p90 $0.0296)', () => {
  const gate = { thresholdUsd: 0.035, minRefreshes: 50, minDays: 7 };
  const split = fiftyPromptWeek({ perPrompt: false });
  assert.equal(split.length, 350);
  assert.ok(split.every((u) => u.split));
  const v = r.gateVerdict(split, gate);
  assert.equal(v.verdict, 'INSUFFICIENT', JSON.stringify(v));
  assert.equal(v.n, 0, 'split units are not measured refreshes');
  assert.equal(v.splitExcluded, 350);
  assert.equal(v.p90Usd, null);
  assert.match(v.reasons.join(' '), /350 more were left out/);
  // The same week measured per prompt: the true p90 shows and the gate fails.
  const measured = r.gateVerdict(fiftyPromptWeek({ perPrompt: true }), gate);
  assert.equal(measured.verdict, 'FAIL');
  near(measured.p90Usd, 0.10);
  assert.equal(measured.n, 350);
  assert.equal(measured.splitExcluded, 0);
  // And summarize, as the CLI and the admin view call it.
  const s = r.summarize(fiftyPromptWeek({ perPrompt: false }), { gate });
  assert.equal(s.gate.verdict, 'INSUFFICIENT');
  assert.match(s.warnings.join(' '), /leave them out/);
});

test('gateVerdict: split units are left out of a sample that is otherwise enough', () => {
  const gate = { thresholdUsd: 0.035, minRefreshes: 50, minDays: 7 };
  const units = [...scheduledUnits(60, () => 0.03), ...fiftyPromptWeek({ perPrompt: false }).map((u) => ({ ...u, costUsd: 0.001 }))];
  const v = r.gateVerdict(units, gate);
  assert.equal(v.verdict, 'PASS');
  assert.equal(v.n, 60);
  assert.equal(v.splitExcluded, 350);
  near(v.p90Usd, 0.03, 'the cheap split units do not pull the p90 down');
  assert.deepEqual(v.reasons, [], 'no reason line when the measured sample is enough');
});

test('summarize: the gate counts scheduled FULL refreshes only; manual are reported apart', () => {
  const rows = [];
  for (let i = 0; i < 56; i++) {
    const day = String(10 + (i % 7)).padStart(2, '0');
    rows.push(...refreshRows({ runId: `c${i}`, promptId: 'p', at: `2026-12-${day}T03:00:00Z` }));
  }
  // Expensive manual refreshes and cheap partial scheduled ones do not move the gate.
  for (let i = 0; i < 10; i++) rows.push(...refreshRows({ runId: `m${i}`, promptId: 'p', trigger: 'single', engines: { chatgpt: 1, gemini: 1, claude: 1, perplexity: 1 } }));
  for (let i = 0; i < 10; i++) rows.push(...refreshRows({ runId: `x${i}`, promptId: 'p', engines: { chatgpt: 0.001 } }));
  const s = r.summarize(r.foldUnits(rows), { gate: { thresholdUsd: 0.07, minRefreshes: 50, minDays: 7 } });
  assert.equal(s.refreshes.scheduledFull.n, 56);
  assert.equal(s.refreshes.manual.n, 10);
  assert.equal(s.refreshes.scheduled.n, 66);
  near(s.refreshes.scheduledFull.p90, 0.068);
  assert.equal(s.gate.verdict, 'PASS');
  assert.ok(s.perEngine.manual.chatgpt.p90 >= 1);
  assert.equal(s.coverage.refreshes, 76);
  // Review (low): why the gate may stay short on a busy monitor.
  assert.equal(s.warnings.length, 1);
  assert.match(s.warnings[0], /^10 of 66 scheduled refreshes are partial/);
  assert.equal(/\u2014/.test(s.warnings[0]), false);
});

test('summarize: warns on split units and on a large share of assumed fees', () => {
  const rows = refreshRows({ runId: 's', promptId: null, estimated: 1 }).map((x) => ({ ...x, promptCount: 2 }));
  const s = r.summarize(r.foldUnits(rows));
  assert.equal(s.coverage.splitUnits, 2);
  assert.ok(s.coverage.estimatedShare > 0.5);
  assert.equal(s.warnings.length, 2);
  assert.match(s.warnings[1], /^Assumed vendor fees are \d+% of this cost\.$/);
});

test('buildReport: maps the trigger filter and the window onto the loader', async () => {
  const calls = [];
  const loadRows = async (q) => { calls.push(q); return refreshRows({ runId: 's1', promptId: 'p1' }); };
  const until = new Date('2026-12-18T00:00:00Z');
  const out = await r.buildReport({ days: 3, until, trigger: 'scheduled' }, { loadRows });
  assert.deepEqual(calls[0].triggers, ['cron']);
  assert.equal(calls[0].since.toISOString(), '2026-12-15T00:00:00.000Z');
  assert.equal(out.refreshes.all.n, 1);
  await r.buildReport({ trigger: 'manual', until }, { loadRows });
  assert.deepEqual(calls[1].triggers, ['manual', 'single', 'refresh_all']);
  await r.buildReport({ trigger: 'all', days: 500, until }, { loadRows });
  assert.equal(calls[2].triggers, null);
  assert.equal(calls[2].since.toISOString(), '2026-09-19T00:00:00.000Z', 'days clamp at 90');
  const g = await r.buildReport({ until, gate: { thresholdUsd: 0.5 } }, { loadRows });
  assert.equal(g.gate.thresholdUsd, 0.5);
});

test('loadRows: matches tracker rows with a run id in the window and groups per (run, prompt, engine, step)', async () => {
  let pipeline = null;
  const model = { aggregate: async (p) => { pipeline = p; return [{ _id: { runId: 's', promptId: 'p', platform: 'gemini', engine: 'gemini', step: 'search' }, costUsd: 0.04, rows: 1 }]; } };
  const since = new Date('2026-12-01');
  const until = new Date('2026-12-08');
  const out = await r.loadRows({ since, until, orgId: '64b000000000000000000001', trackerId: 't1', triggers: ['cron'], model });
  const match = pipeline[0].$match;
  assert.equal(match.action, 'tracker_scan');
  assert.deepEqual(match.runId, { $type: 'string' });
  assert.equal(match.createdAt.$gte, since);
  assert.equal(match.createdAt.$lt, until);
  assert.equal(String(match.organizationId), '64b000000000000000000001');
  assert.equal(match['metadata.trackerId'], 't1');
  assert.deepEqual(match['metadata.trigger'], { $in: ['cron'] });
  assert.ok(pipeline[1].$group._id.promptId);
  // Review (low): assumed fees are the FEE part of estimate rows, not their whole cost.
  assert.deepEqual(pipeline[1].$group.estimatedUsd, { $sum: { $cond: [{ $eq: ['$pricing', 'estimate'] }, { $ifNull: ['$feeUsd', 0] }, 0] } });
  assert.equal(out[0].runId, 's');
  assert.equal(out[0].platform, 'gemini');
  near(out[0].costUsd, 0.04);
});

test('Tracker 2.0 (T4): a run that carried engines (askedCount < platformCount) is never a full refresh', () => {
  const carriedRun = (runId, promptId) => refreshRows({ runId, promptId, engines: { chatgpt: 0.012, gemini: 0.036 }, platformCount: 4 })
    .map((row) => ({ ...row, askedCount: 2 }));
  const fullRun = (runId, promptId) => refreshRows({ runId, promptId, platformCount: 4 }).map((row) => ({ ...row, askedCount: 4 }));
  const units = r.foldUnits([...carriedRun('c1', 'p1'), ...fullRun('f1', 'p1'), ...refreshRows({ runId: 'old', promptId: 'p1' })]);
  const byRun = (id) => units.find((u) => u.runId === id);
  assert.equal(byRun('c1').carried, true);
  assert.equal(byRun('c1').full, false, 'both asked engines searched, but two were carried');
  assert.equal(byRun('f1').carried, false);
  assert.equal(byRun('f1').full, true);
  assert.equal(byRun('old').carried, false, 'rows from before askedCount read as before');
  assert.equal(byRun('old').full, true);
  const sum = r.summarize(units);
  assert.equal(sum.refreshes.scheduledFull.n, 2);
  assert.equal(sum.refreshes.scheduledCarried.n, 1);
  near(sum.refreshes.scheduledCarried.p50, 0.012 + 0.036 + 0.002);
  assert.ok(sum.warnings.some((w) => /asked only some engines/.test(w)));
  assert.equal(sum.warnings.some((w) => /are partial/.test(w)), false, 'a carried run is not a failed (partial) refresh');
});
