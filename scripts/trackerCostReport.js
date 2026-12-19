#!/usr/bin/env node
/**
 * trackerCostReport: what one AI Tracker refresh really costs, from the cost
 * ledger, and the launch gate verdict (pricing launch, SPEC T5).
 *
 * Read-only. Connects with MONGODB_URI (+ DB_NAME, default 'suparank').
 *
 *   node scripts/trackerCostReport.js                     # last 7 days, all triggers
 *   node scripts/trackerCostReport.js --days 7 --tracker <id> --trigger scheduled
 *   node scripts/trackerCostReport.js --days 14 --json    # machine-readable
 *
 * Flags:
 *   --days N            window in days, 1..90 (default 7)
 *   --since ISO         window start (overrides --days)
 *   --until ISO         window end (default now)
 *   --org ID            one organization
 *   --tracker ID        one monitor
 *   --trigger T         all | scheduled | manual | cron | single | refresh_all (default all)
 *   --gate USD          p90 limit for a full scheduled refresh (default 0.035)
 *   --min-refreshes N   measured full scheduled refreshes the gate needs (default 50)
 *   --min-days N        distinct days the gate needs (default 7)
 *   --json              print the whole report as JSON
 *   --help
 *
 * Exit codes: 0 gate PASS, 1 gate FAIL, 2 not enough data or bad flags,
 * 3 database connection failure.
 *
 * Gate runbook: one monitor with 50 real prompts on every engine, Daily,
 * in an internal paid org; let 7 scheduled ticks run; then
 *   node scripts/trackerCostReport.js --days 7 --tracker <id> --trigger scheduled
 * PASS needs a full-refresh p90 at or under $0.035 with at least 50 measured
 * full refreshes (one per prompt per scan; 50 Daily prompts give 350 in 7
 * days) over at least 7 days. Split units (a scan total divided evenly across
 * its prompts, from rows with no promptId) never count: check "split from
 * scan totals 0" in the coverage line. Reconcile the ledger total with the
 * vendor consoles before trusting it.
 */

const path = require('path');

const TRIGGERS = ['all', 'scheduled', 'manual', 'cron', 'single', 'refresh_all'];
const ID_RE = /^[a-f0-9]{24}$/i;

const USAGE = 'Usage: node scripts/trackerCostReport.js [--days N] [--since ISO] [--until ISO] [--org ID] [--tracker ID] [--trigger all|scheduled|manual] [--gate USD] [--min-refreshes N] [--min-days N] [--json]';

/** Parse argv (without node and the script path). Returns { opts } or { error } or { help: true }. */
function parseArgs(argv) {
  const opts = { days: 7, since: null, until: null, orgId: null, trackerId: null, trigger: 'all', gate: {}, json: false };
  const args = Array.isArray(argv) ? argv.slice() : [];
  const takeValue = (flag, i) => {
    const v = args[i + 1];
    if (v == null || String(v).startsWith('--')) return { error: `${flag} needs a value` };
    return { value: String(v) };
  };
  for (let i = 0; i < args.length; i++) {
    let a = String(args[i]);
    let inline = null;
    if (a.startsWith('--') && a.includes('=')) {
      inline = a.slice(a.indexOf('=') + 1);
      a = a.slice(0, a.indexOf('='));
    }
    const read = () => {
      if (inline != null) return { value: inline };
      const r = takeValue(a, i);
      if (!r.error) i += 1;
      return r;
    };
    switch (a) {
      case '--help':
      case '-h':
        return { help: true };
      case '--json':
        opts.json = true;
        break;
      case '--days': {
        const r = read();
        if (r.error) return { error: r.error };
        const n = Number(r.value);
        if (!Number.isInteger(n) || n < 1 || n > 90) return { error: '--days must be a whole number from 1 to 90' };
        opts.days = n;
        break;
      }
      case '--since':
      case '--until': {
        const r = read();
        if (r.error) return { error: r.error };
        const d = new Date(r.value);
        if (Number.isNaN(d.getTime())) return { error: `${a} must be a date (ISO 8601)` };
        opts[a === '--since' ? 'since' : 'until'] = d;
        break;
      }
      case '--org':
      case '--tracker': {
        const r = read();
        if (r.error) return { error: r.error };
        if (!ID_RE.test(r.value)) return { error: `${a} must be a 24-character id` };
        opts[a === '--org' ? 'orgId' : 'trackerId'] = r.value;
        break;
      }
      case '--trigger': {
        const r = read();
        if (r.error) return { error: r.error };
        if (!TRIGGERS.includes(r.value)) return { error: `--trigger must be one of ${TRIGGERS.join(', ')}` };
        opts.trigger = r.value;
        break;
      }
      case '--gate': {
        const r = read();
        if (r.error) return { error: r.error };
        const n = Number(r.value);
        if (!Number.isFinite(n) || n <= 0) return { error: '--gate must be a positive USD amount' };
        opts.gate.thresholdUsd = n;
        break;
      }
      case '--min-refreshes':
      case '--min-days': {
        const r = read();
        if (r.error) return { error: r.error };
        const n = Number(r.value);
        if (!Number.isInteger(n) || n < 1) return { error: `${a} must be a whole number of at least 1` };
        opts.gate[a === '--min-refreshes' ? 'minRefreshes' : 'minDays'] = n;
        break;
      }
      default:
        return { error: `unknown flag ${a}` };
    }
  }
  if (opts.since && opts.until && opts.since >= opts.until) return { error: '--since must be before --until' };
  return { opts };
}

function usd(v) {
  return Number.isFinite(v) ? `$${v.toFixed(4)}` : '-';
}

function pct(v) {
  return Number.isFinite(v) ? `${Math.round(v * 100)}%` : '-';
}

function statLine(label, s) {
  return `  ${label.padEnd(18)} n=${String(s.n).padEnd(5)} p50=${usd(s.p50).padEnd(9)} p90=${usd(s.p90).padEnd(9)} p99=${usd(s.p99).padEnd(9)} mean=${usd(s.mean).padEnd(9)} max=${usd(s.max)}`;
}

/** The human-readable report. */
function formatReport(r, opts) {
  const lines = [];
  lines.push(`AI Tracker cost per refresh, ${r.window.since} to ${r.window.until}`);
  const f = [];
  if (opts.orgId) f.push(`org ${opts.orgId}`);
  if (opts.trackerId) f.push(`tracker ${opts.trackerId}`);
  f.push(`trigger ${opts.trigger}`);
  lines.push(`Filters: ${f.join(', ')}`);
  lines.push('');
  lines.push('Refreshes (one prompt on every engine it ran on in one scan):');
  lines.push(statLine('all', r.refreshes.all));
  lines.push(statLine('full', r.refreshes.full));
  lines.push(statLine('scheduled', r.refreshes.scheduled));
  lines.push(statLine('scheduled full', r.refreshes.scheduledFull));
  // Tracker 2.0 (T4): scheduled runs that carried some engines (per-run cost).
  if (r.refreshes.scheduledCarried) lines.push(statLine('scheduled carried', r.refreshes.scheduledCarried));
  lines.push(statLine('manual', r.refreshes.manual));
  lines.push(statLine('manual full', r.refreshes.manualFull));
  lines.push('');
  lines.push('Per engine (cost of one prompt on one engine; analyzer rows without an engine are "analyzer"):');
  const engines = Object.entries(r.perEngine.all).sort((a, b) => (b[1].p90 || 0) - (a[1].p90 || 0));
  if (!engines.length) lines.push('  (no rows)');
  for (const [id, e] of engines) {
    lines.push(`  ${id.padEnd(14)} n=${String(e.n).padEnd(5)} p50=${usd(e.p50).padEnd(9)} p90=${usd(e.p90).padEnd(9)} mean=${usd(e.mean).padEnd(9)} fees=${pct(e.feeShare).padEnd(5)} models=${e.models.join(',')}`);
  }
  lines.push('');
  const c = r.coverage;
  lines.push(`Coverage: ${c.refreshes} refreshes in ${c.scans} scans, total ${usd(c.totalUsd)}, fees ${pct(c.feeShare)}, assumed fees ${pct(c.estimatedShare)}, split from scan totals ${c.splitUnits}.`);
  for (const w of r.warnings || []) lines.push(`Warning: ${w}`);
  lines.push('');
  const g = r.gate;
  lines.push(`Gate: ${g.verdict}. Scheduled full refresh p90 ${usd(g.p90Usd)} vs ${usd(g.thresholdUsd)}, ${g.n} refreshes over ${g.days} days (needs ${g.minRefreshes} over ${g.minDays}).`);
  for (const reason of g.reasons || []) lines.push(`  ${reason}`);
  return lines.join('\n');
}

const EXIT = { PASS: 0, FAIL: 1, INSUFFICIENT: 2, BAD_FLAGS: 2, CONNECTION: 3 };

/**
 * Run the report. deps (all optional, for tests): buildReport, connect,
 * disconnect, out (stdout line), err (stderr line). Resolves to the exit code.
 */
async function main(argv = process.argv.slice(2), deps = {}) {
  const out = deps.out || ((s) => console.log(s));
  const err = deps.err || ((s) => console.error(s));
  const parsed = parseArgs(argv);
  if (parsed.help) {
    out(USAGE);
    return 0;
  }
  if (parsed.error) {
    err(`[tracker-cost] ${parsed.error}`);
    err(USAGE);
    return EXIT.BAD_FLAGS;
  }
  const { opts } = parsed;
  const connect = deps.connect || defaultConnect;
  const disconnect = deps.disconnect || defaultDisconnect;
  try {
    await connect();
  } catch (e) {
    err(`[tracker-cost] database connection failed: ${e && e.message}`);
    return EXIT.CONNECTION;
  }
  try {
    const buildReport = deps.buildReport || require('../src/services/trackerCostReport').buildReport;
    const report = await buildReport({
      days: opts.days, since: opts.since, until: opts.until,
      orgId: opts.orgId, trackerId: opts.trackerId, trigger: opts.trigger, gate: opts.gate,
    });
    out(opts.json ? JSON.stringify(report, null, 2) : formatReport(report, opts));
    return EXIT[report.gate.verdict] ?? EXIT.INSUFFICIENT;
  } finally {
    await disconnect().catch(() => {});
  }
}

async function defaultConnect() {
  try {
    require('dotenv').config({ path: path.join(__dirname, '../.env') });
  } catch { /* dotenv is optional */ }
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set');
  const mongoose = require('mongoose');
  await mongoose.connect(uri, { dbName: process.env.DB_NAME || 'suparank' });
}

async function defaultDisconnect() {
  const mongoose = require('mongoose');
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
}

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error('[tracker-cost] failed:', e && e.message);
    process.exit(2);
  });
}

module.exports = { main, parseArgs, formatReport, EXIT, USAGE };
