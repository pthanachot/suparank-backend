#!/usr/bin/env node
/**
 * AI Tracker test report (19 Dec 2026): repair the stored answers of older
 * scans (C1, H2, H3, M1, M2, M3).
 *
 *   node scripts/migrations/2026-12-tracker-answer-repair.js            # dry run (default)
 *   node scripts/migrations/2026-12-tracker-answer-repair.js --dry-run  # the same
 *   node scripts/migrations/2026-12-tracker-answer-repair.js --apply    # write
 *   options: --tracker <id> (one monitor), --json (machine-readable summary)
 * Connects with MONGODB_URI (+ DB_NAME, default 'suparank').
 *
 * For every platform result of every scan (AiTrackerScan.results[].platforms[]):
 *  - C1: Google redirect links ("https://google.com/goto?url=<real>") in the
 *    answer text, `citedUrls` and `sources` become the real page (read from
 *    the query string, no network), safety-checked and deduped on it. A result
 *    whose cited URLs changed gets `cited` (urlMatchesDomain against the
 *    monitor's domain) and `citationCount` recomputed, so AI Overviews / AI
 *    Mode answers that cite your pages get the credit.
 *  - H2 / M2 / H3 (Google surfaces), M1 (Claude), M3 (ChatGPT / Gemini app):
 *    the answer text as services/aiTrackerAnswerRepair repairs it on read.
 *  - H3: where the text changed, the own brand's mention count is counted
 *    again from the repaired text (rankByAnswerText), so a doubled name no
 *    longer counts twice. The order of names does not change (the two copies
 *    sat side by side).
 * Bug report v3 (19 Dec 2026), same script, re-run it (dry run first):
 *  - C1: Google's /goto links carry the destination as a protobuf token; it
 *    is decoded offline. A redirect that cannot be read, and a Google search
 *    link, are never a citation of google.com: they leave `citedUrls` (and
 *    `sources`, unless the source's own domain is known), and `cited` /
 *    `citationCount` are recomputed against the monitor's domain.
 *  - C2: Google's source chips ("AceQuiz +3", "Scrap.io +2") leave the text.
 *    An AI Overviews / AI Mode result whose own-brand mentions were only
 *    chips (or doubled copies) becomes not mentioned with no rank
 *    (`mentioned`, `position`, `rank`, `rankTotal`, `brandRanking`); fewer
 *    mentions lower the own brand's count.
 *  - H2: names written twice ("PipedrivePipedrive", "X[X](url)") once.
 * Not recomputed: a scan's stored totals (`recorded`, `competitorResults`);
 * the dashboard recomputes its view from the results.
 * Idempotent (the repair is): a second run writes nothing. Only `$set` of
 * results.N.platforms.M paths. Exit 0 ok, 1 failed, 2 bad arguments.
 */

'use strict';

const path = require('path');
const mongoose = require('mongoose');

const AiTracker = require('../../src/models/AiTracker');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const engine = require('../../src/services/aiTrackerScanEngine');
const repair = require('../../src/services/aiTrackerAnswerRepair');

const USAGE = 'usage: 2026-12-tracker-answer-repair.js [--dry-run | --apply] [--tracker <id>] [--json]';
const FIELDS = ['aiResponse', 'citedUrls', 'citationCount', 'cited', 'sources', 'brandRanking', 'mentioned', 'position', 'rank', 'rankTotal'];

function parseArgs(argv) {
  const out = { apply: false, trackerId: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--dry-run') out.apply = false;
    else if (a === '--json') out.json = true;
    else if (a === '--tracker') {
      const v = argv[++i];
      if (!v || !mongoose.isValidObjectId(v)) throw new Error('--tracker needs a monitor id');
      out.trackerId = v;
    } else throw new Error(`unknown argument ${a}`);
  }
  if (argv.includes('--apply') && argv.includes('--dry-run')) throw new Error('--apply and --dry-run together');
  return out;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The repaired copy of one stored platform result and the fields that
 * changed (pure). `domain`: the monitor's site; `ownBrand`: its brand label.
 */
function repairResult(pl, { domain = null, ownBrand = null, brandAliases = [], ownDomains = [] } = {}) {
  const copy = JSON.parse(JSON.stringify(pl || {}));
  // v3: ownBrand (+ aliases) so a Google mention only a chip made goes (C2).
  repair.repairPlatformResult(copy, { domain, ownBrand, brandAliases, ownDomains });
  // H3: the own brand's count again from the repaired text.
  const textChanged = typeof pl?.aiResponse === 'string' && copy.aiResponse !== pl.aiResponse;
  if (textChanged && ownBrand && copy.rankMethod === 'text-order' && !copy.analysisDegraded
      && Array.isArray(copy.brandRanking) && copy.brandRanking.some((b) => b && b.isTargetBrand)) {
    const recounted = engine.__test.rankByAnswerText(copy.brandRanking, copy.aiResponse, ownBrand);
    const now = recounted.find((b) => b.isTargetBrand);
    const stored = copy.brandRanking.find((b) => b.isTargetBrand);
    if (now && stored && Number.isFinite(now.mentionCount) && now.mentionCount >= 1 && now.mentionCount < stored.mentionCount) {
      stored.mentionCount = now.mentionCount;
    }
  }
  const changed = FIELDS.filter((f) => !same(copy[f], pl?.[f]));
  return { copy, changed };
}

/** The `$set` for one scan (empty when nothing changes) and per-field counts. */
function scanSet(scan, opts) {
  const set = {};
  const counts = {};
  (scan.results || []).forEach((r, i) => {
    (r?.platforms || []).forEach((pl, j) => {
      const { copy, changed } = repairResult(pl, opts);
      for (const f of changed) {
        set[`results.${i}.platforms.${j}.${f}`] = copy[f];
        counts[f] = (counts[f] || 0) + 1;
      }
    });
  });
  return { set, counts };
}

// v3 review: writes go in batches (one bulkWrite per BATCH scans), each
// guarded on the scan not having started running again since it was read.
const BATCH = 100;

/** Run the migration on the current mongoose connection. */
async function migrate({ apply = false, trackerId = null, log = () => {}, model = AiTrackerScan, trackerModel = AiTracker } = {}) {
  const summary = { trackers: 0, scans: 0, scansChanged: 0, fields: {}, writes: 0 };
  const trackerQuery = trackerId ? { _id: trackerId } : {};
  const trackers = await trackerModel.find(trackerQuery).select('_id domain brandAliases ownDomains').lean();
  let ops = [];
  const flush = async () => {
    if (ops.length === 0) return;
    const batch = ops;
    ops = [];
    await model.bulkWrite(batch, { ordered: false });
    summary.writes += batch.length;
  };
  for (const t of trackers) {
    summary.trackers++;
    const domain = t.domain || null;
    const ownBrand = domain ? engine.extractBrand(domain) : null;
    // v3 contract 5 (lane G): optional brand aliases and extra own domains.
    const brandAliases = Array.isArray(t.brandAliases) ? t.brandAliases : [];
    const ownDomains = Array.isArray(t.ownDomains) ? t.ownDomains : [];
    // A running scan is left alone (its results are still being written,
    // already clean by the new parse-time rules).
    const cursor = model.find({ trackerId: t._id, status: { $ne: 'running' } }).select('results').lean().cursor();
    for await (const scan of cursor) {
      summary.scans++;
      const { set, counts } = scanSet(scan, { domain, ownBrand, brandAliases, ownDomains });
      if (Object.keys(set).length === 0) continue;
      summary.scansChanged++;
      for (const [f, n] of Object.entries(counts)) summary.fields[f] = (summary.fields[f] || 0) + n;
      log(`scan ${scan._id} (monitor ${t._id}): ${Object.entries(counts).map(([f, n]) => `${f} x${n}`).join(', ')}`);
      if (apply) {
        ops.push({ updateOne: { filter: { _id: scan._id, status: { $ne: 'running' } }, update: { $set: set } } });
        if (ops.length >= BATCH) await flush();
      }
    }
  }
  if (apply) await flush();
  return summary;
}

async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return 2;
  }
  try {
    require('dotenv').config({ path: path.join(__dirname, '../../.env') });
  } catch { /* dotenv is optional */ }
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI is not set');
    return 1;
  }
  try {
    await mongoose.connect(uri, { dbName: process.env.DB_NAME || 'suparank' });
    const summary = await migrate({ apply: args.apply, trackerId: args.trackerId, log: args.json ? () => {} : (l) => console.log(l) });
    if (args.json) console.log(JSON.stringify(summary));
    else {
      const fields = Object.entries(summary.fields).map(([f, n]) => `${f} ${n}`).join(', ') || 'none';
      console.log(`${args.apply ? 'Applied' : 'Dry run (nothing written; --apply to write)'}: ${summary.trackers} monitors, `
        + `${summary.scans} scans, ${summary.scansChanged} to repair (fields: ${fields})${args.apply ? `, ${summary.writes} written` : ''}.`);
    }
    return 0;
  } catch (err) {
    console.error('Migration failed:', err.message);
    return 1;
  } finally {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code));
}

module.exports = { migrate, main, parseArgs, repairResult, scanSet, USAGE };
