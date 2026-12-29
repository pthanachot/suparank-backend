'use strict';

/**
 * How many prompts one engine is asked at the same time in a scan that a
 * person started (Dec 2026, speed). The scheduled scans never use this: they
 * all start at the same moment, and more at once would multiply that load.
 *
 *   TRACKER_USER_SCAN_AT_ONCE   prompts per engine at once in one scan
 *                               (default 2, at most 4; 1 = one after another,
 *                               as before)
 *
 * Every scan always has one question per engine on its way, as before, so no
 * scan waits for another one. Only the questions beside it are shared out: at
 * most EXTRA_PER_ENGINE per engine in this process, over all scans together,
 * so an engine never gets more than that on top of what it got before.
 */

const DEFAULT_AT_ONCE = 2;
const MAX_AT_ONCE = 4;
const EXTRA_PER_ENGINE = 3;

const taken = new Map(); // engine id -> extra places in use

/** The setting: a whole number from 1 to 4; anything unreadable is the default. */
function userScanAtOnce() {
  const raw = process.env.TRACKER_USER_SCAN_AT_ONCE;
  if (raw == null || String(raw).trim() === '') return DEFAULT_AT_ONCE;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return DEFAULT_AT_ONCE;
  return Math.max(1, Math.min(MAX_AT_ONCE, n));
}

/** Takes one extra place on `engine`; false when all are in use (never waits). */
function takeExtra(engine) {
  const n = taken.get(engine) || 0;
  if (n >= EXTRA_PER_ENGINE) return false;
  taken.set(engine, n + 1);
  return true;
}

/** Gives one extra place back. */
function giveBackExtra(engine) {
  const n = taken.get(engine) || 0;
  if (n <= 1) taken.delete(engine);
  else taken.set(engine, n - 1);
}

/** Extra places of `engine` in use now (tests). */
function extrasInUse(engine) {
  return taken.get(engine) || 0;
}

module.exports = { userScanAtOnce, takeExtra, giveBackExtra, extrasInUse, EXTRA_PER_ENGINE, DEFAULT_AT_ONCE, MAX_AT_ONCE };
