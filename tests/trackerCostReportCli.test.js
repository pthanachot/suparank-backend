/**
 * Pricing launch (SPEC T5): scripts/trackerCostReport.js. Flag parsing, text
 * and JSON output, and exit codes with an injected report builder (no DB).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const cli = require('../scripts/trackerCostReport');

const ID = '64b000000000000000000001';

test('parseArgs: defaults and every flag, both --flag value and --flag=value', () => {
  assert.deepEqual(cli.parseArgs([]).opts, { days: 7, since: null, until: null, orgId: null, trackerId: null, trigger: 'all', gate: {}, json: false });
  const { opts } = cli.parseArgs(['--days', '14', '--org', ID, `--tracker=${ID}`, '--trigger', 'scheduled', '--gate', '0.03', '--min-refreshes=40', '--min-days', '5', '--json']);
  assert.equal(opts.days, 14);
  assert.equal(opts.orgId, ID);
  assert.equal(opts.trackerId, ID);
  assert.equal(opts.trigger, 'scheduled');
  assert.deepEqual(opts.gate, { thresholdUsd: 0.03, minRefreshes: 40, minDays: 5 });
  assert.equal(opts.json, true);
  const w = cli.parseArgs(['--since', '2026-12-01', '--until', '2026-12-08T00:00:00Z']).opts;
  assert.equal(w.since.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(cli.parseArgs(['--help']).help, true);
});

test('parseArgs: bad input is an error, never a silent default', () => {
  for (const argv of [
    ['--days', '0'], ['--days', '91'], ['--days', 'x'], ['--days'], ['--days', '--json'],
    ['--org', 'nope'], ['--trigger', 'weekly'], ['--gate', '-1'], ['--min-days', '0'],
    ['--since', 'yesterday-ish'], ['--since', '2026-12-08', '--until', '2026-12-01'], ['--wat'],
  ]) {
    assert.ok(cli.parseArgs(argv).error, `accepted ${argv.join(' ')}`);
  }
});

function fakeReport(verdict) {
  const s = { n: 1, p50: 0.01, p90: 0.02, p99: 0.02, mean: 0.015, max: 0.02, totalUsd: 0.015 };
  return {
    window: { since: '2026-12-11T00:00:00.000Z', until: '2026-12-18T00:00:00.000Z' },
    refreshes: { all: s, full: s, scheduled: s, scheduledFull: s, manual: { ...s, n: 0, p50: null, p90: null, p99: null, mean: null, max: null }, manualFull: s },
    perEngine: { all: { gemini: { n: 1, p50: 0.01, p90: 0.02, mean: 0.015, feeShare: 0.9, searchShare: 1, models: ['gemini-2.5-flash-lite'] } }, scheduled: {}, manual: {} },
    gate: { verdict, p90Usd: 0.02, n: 60, days: 7, thresholdUsd: 0.035, minRefreshes: 50, minDays: 7, reasons: verdict === 'INSUFFICIENT' ? ['3 scheduled full refreshes, the gate needs 50.'] : [] },
    coverage: { refreshes: 1, scans: 1, splitUnits: 0, totalUsd: 0.015, feeUsd: 0.01, feeShare: 0.66, estimatedUsd: 0, estimatedShare: 0 },
    warnings: [],
  };
}

function run(argv, { verdict = 'PASS', connectFails = false } = {}) {
  const out = [];
  const err = [];
  const calls = [];
  const deps = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    connect: async () => { if (connectFails) throw new Error('ECONNREFUSED'); },
    disconnect: async () => {},
    buildReport: async (q) => { calls.push(q); return fakeReport(verdict); },
  };
  return cli.main(argv, deps).then((code) => ({ code, out, err, calls }));
}

test('main: exit 0 on PASS with a readable report, 1 on FAIL, 2 on INSUFFICIENT', async () => {
  const pass = await run(['--days', '7', '--tracker', ID, '--trigger', 'scheduled']);
  assert.equal(pass.code, 0);
  assert.match(pass.out[0], /Gate: PASS/);
  assert.match(pass.out[0], /gemini/);
  assert.equal(pass.calls[0].trackerId, ID);
  assert.equal(pass.calls[0].trigger, 'scheduled');
  assert.equal((await run([], { verdict: 'FAIL' })).code, 1);
  const few = await run([], { verdict: 'INSUFFICIENT' });
  assert.equal(few.code, 2);
  assert.match(few.out[0], /gate needs 50/);
});

test('main: --json prints the report as JSON', async () => {
  const r = await run(['--json']);
  const parsed = JSON.parse(r.out[0]);
  assert.equal(parsed.gate.verdict, 'PASS');
});

test('main: exit 2 on bad flags (no DB touched), 3 when the database cannot be reached, 0 on --help', async () => {
  const bad = await run(['--days', 'zero']);
  assert.equal(bad.code, 2);
  assert.equal(bad.calls.length, 0);
  assert.match(bad.err[0], /--days/);
  const down = await run([], { connectFails: true });
  assert.equal(down.code, 3);
  assert.match(down.err[0], /connection failed/);
  const help = await run(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.out[0], /Usage/);
});
