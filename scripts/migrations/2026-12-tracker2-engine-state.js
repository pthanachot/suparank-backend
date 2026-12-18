#!/usr/bin/env node
/**
 * Tracker 2.0 (SPEC T4, tracker2.md section 9): seed
 * AiTrackerPrompt.engineState from scan history.
 *
 *   node scripts/migrations/2026-12-tracker2-engine-state.js            # dry run (default)
 *   node scripts/migrations/2026-12-tracker2-engine-state.js --dry-run  # the same
 *   node scripts/migrations/2026-12-tracker2-engine-state.js --apply    # write
 *   options: --tracker <id> (one monitor), --json (machine-readable summary)
 * Connects with MONGODB_URI (+ DB_NAME, default 'suparank').
 *
 * For every prompt with NO engine state yet, for every engine it runs on
 * (the monitor's defaultModels narrowed by the prompt's own list):
 *  - lastScannedAt: the anchor the scheduler already uses for such a prompt
 *    (services/aiTrackerCadence engineAnchor): the prompt's lastScannedAt,
 *    moved back by hash(promptId + engine) % floor days for an engine slower
 *    than the prompt (Claude, Perplexity on a Daily prompt: D8 stagger). So
 *    the migration changes no due date; it pins the dates so a weekly
 *    engine's no longer slides with the prompt's daily anchor. A prompt
 *    never scanned gets no anchor (due now).
 *  - lastAnsweredAt / lastScanId: the engine's newest delivered answer
 *    (not errored) in the monitor's ready scans of the last 90 days; a
 *    carried entry points at its source. None found: left unset (the next
 *    scheduled scan reads its carry window instead).
 * Idempotent: a prompt that already has engine state (from a run or an
 * earlier migration) is skipped whole; only `$set` of engineState paths.
 * Exit 0 ok, 1 failed, 2 bad arguments.
 */

'use strict';

const path = require('path');
const mongoose = require('mongoose');

const { PLATFORM_IDS } = require('../../src/config/aiTrackerEngines');
const cadence = require('../../src/services/aiTrackerCadence');
const { answeredAtOf } = require('../../src/services/aiTrackerCarry');

const HISTORY_MS = 90 * 24 * 60 * 60 * 1000;
const HISTORY_SCANS_CAP = 500;
const HISTORY_PROJECTION = 'completedAt startedAt results.promptId results.platforms.platformId '
  + 'results.platforms.error results.platforms.carried results.platforms.carriedFrom results.platforms.answeredAt';

const USAGE = 'usage: 2026-12-tracker2-engine-state.js [--dry-run | --apply] [--tracker <id>] [--json]';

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

/** The newest delivered answer of (prompt, engine) in `scansDesc`, as a pointer. */
function newestAnswer(scansDesc, promptId, engineId) {
  for (const scan of scansDesc) {
    for (const r of scan.results || []) {
      if (!r || String(r.promptId) !== String(promptId)) continue;
      const p = (r.platforms || []).find((x) => x && x.platformId === engineId && !x.error);
      if (!p) continue;
      if (p.carried && p.carriedFrom && p.carriedFrom.scanId) {
        return { scanId: p.carriedFrom.scanId, answeredAt: p.carriedFrom.answeredAt ? new Date(p.carriedFrom.answeredAt) : null };
      }
      return { scanId: scan._id, answeredAt: answeredAtOf(p, scan) };
    }
  }
  return null;
}

/**
 * The `$set` for one prompt (empty when there is nothing to write).
 * Pure: `engines` are the prompt's engines, `scansDesc` the monitor's
 * history newest first.
 */
function seedFor(prompt, engines, scansDesc) {
  const set = {};
  for (const e of engines) {
    const anchor = cadence.engineAnchor(prompt, e);
    if (anchor) set[`engineState.${e}.lastScannedAt`] = anchor;
    const answer = newestAnswer(scansDesc, prompt._id, e);
    if (answer) {
      set[`engineState.${e}.lastScanId`] = answer.scanId;
      if (answer.answeredAt) set[`engineState.${e}.lastAnsweredAt`] = answer.answeredAt;
    }
  }
  return set;
}

/**
 * Run the migration on the current mongoose connection.
 * Returns { apply, trackers, prompts, skipped, seeded, engineStates, writes }.
 */
async function migrate({ apply = false, trackerId = null, now = new Date(), log = () => {} } = {}) {
  const AiTracker = require('../../src/models/AiTracker');
  const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
  const AiTrackerScan = require('../../src/models/AiTrackerScan');
  const summary = { apply, trackers: 0, prompts: 0, skipped: 0, seeded: 0, engineStates: 0, writes: 0 };
  const trackers = await AiTracker.find(trackerId ? { _id: trackerId } : {}).select('_id defaultModels').lean();
  for (const t of trackers) {
    summary.trackers++;
    const prompts = await AiTrackerPrompt.find({ trackerId: t._id })
      .select('_id frequency models lastScannedAt engineState').lean();
    const todo = prompts.filter((p) => !cadence.hasEngineState(p));
    summary.prompts += prompts.length;
    summary.skipped += prompts.length - todo.length;
    if (todo.length === 0) continue;
    // A stored monitor without the field runs the 4 chat engines (gsport).
    const monitorEngines = Array.isArray(t.defaultModels) && t.defaultModels.length > 0
      ? t.defaultModels.filter((id) => PLATFORM_IDS.includes(id))
      : ['chatgpt', 'gemini', 'claude', 'perplexity'];
    const scansDesc = await AiTrackerScan.find({
      trackerId: t._id, status: 'ready', completedAt: { $gte: new Date(now.getTime() - HISTORY_MS) },
    }).sort({ completedAt: -1 }).limit(HISTORY_SCANS_CAP).select(HISTORY_PROJECTION).lean();
    const ops = [];
    for (const p of todo) {
      const set = seedFor(p, cadence.promptEngines(p, monitorEngines), scansDesc);
      const engines = new Set(Object.keys(set).map((k) => k.split('.')[1]));
      if (engines.size === 0) continue;
      summary.seeded++;
      summary.engineStates += engines.size;
      log(`${apply ? 'seed' : 'would seed'} prompt ${p._id} (monitor ${t._id}): ${[...engines].join(', ')}`);
      // Guarded by "still no state", so a scan that wrote state meanwhile wins.
      ops.push({
        updateOne: {
          filter: { _id: p._id, $or: [{ engineState: { $exists: false } }, { engineState: null }, { engineState: {} }] },
          update: { $set: set },
        },
      });
    }
    if (apply && ops.length > 0) {
      const res = await AiTrackerPrompt.bulkWrite(ops, { ordered: false });
      summary.writes += res.modifiedCount || 0;
    }
  }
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
      console.log(`${args.apply ? 'Applied' : 'Dry run (nothing written; --apply to write)'}: ${summary.trackers} monitors, `
        + `${summary.prompts} prompts, ${summary.skipped} already had engine state, ${summary.seeded} seeded `
        + `(${summary.engineStates} engine states${args.apply ? `, ${summary.writes} written` : ''}).`);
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

module.exports = { migrate, main, parseArgs, seedFor, newestAnswer, USAGE };
