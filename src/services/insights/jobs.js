'use strict';

/**
 * When the tracking writes and counts (index.js calls start, hourly, nightly
 * and stop). Nothing in here throws into the caller, and USAGE_TRACKING=off
 * makes every part of it do nothing.
 */
const mongoose = require('mongoose');
const { trackingOn } = require('./settings');
const buffer = require('./usageBuffer');
const counters = require('./featureCounters');
const journey = require('./journeyService');
const rollup = require('./rollupService');
const { sweepDeleted } = require('./purge');

const FLUSH_MS = 15 * 1000;
const FIRST_JOB_MS = 90 * 1000;

let flushTimer = null;
let firstTimer = null;
let running = false; // one job at a time in this process

/** Writes both buffers. The browser rows first: they add "opened" counts to the counters. */
async function flush() {
  await buffer.flush();
  await counters.flush();
}

async function job(name, work) {
  if (running || !trackingOn() || mongoose.connection.readyState !== 1) return false;
  running = true;
  const started = Date.now();
  try {
    const said = await work();
    console.log(`[insights] ${name}: ${said}, ${((Date.now() - started) / 1000).toFixed(1)} s`);
    return true;
  } catch (err) {
    console.error(`[insights] ${name} failed:`, err.message);
    return false;
  } finally {
    running = false;
  }
}

async function hour() {
  const accounts = await journey.refreshRecent();
  const rows = await rollup.rollRecent();
  return `${accounts} accounts, ${rows} daily rows`;
}

/** Every hour. */
const hourly = () => job('hourly', hour);

/** Every night: all accounts, staff check, rows of deleted accounts. */
const nightly = () => job('nightly', async () => {
  const gone = await sweepDeleted();
  const accounts = await journey.refreshAll();
  return `${accounts} accounts, ${gone} deleted accounts swept`;
});

/** 90 seconds after the start: accounts without a row (the first time: all of them), then the hourly work. */
const first = () => job('first', async () => {
  const filled = await journey.fillMissing();
  return `${filled} new accounts, ${await hour()}`;
});

function start() {
  if (flushTimer || !trackingOn()) return;
  flushTimer = setInterval(flush, FLUSH_MS);
  flushTimer.unref();
  firstTimer = setTimeout(first, FIRST_JOB_MS);
  firstTimer.unref();
}

/**
 * Writes what is left before the database closes, at most `timeoutMs`. Never
 * throws. The shutdown calls it twice: at once, because the host may end us
 * before the other modules are done, and at the end for what came in until then.
 */
async function stop({ timeoutMs = 5000 } = {}) {
  clearInterval(flushTimer);
  clearTimeout(firstTimer);
  flushTimer = null;
  firstTimer = null;
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); });
  // Both at once, then the counters again: the browser rows add "opened" counts to them.
  await Promise.race([Promise.all([counters.drain(), buffer.drain()]).then(() => counters.drain()).catch(() => {}), late]);
  clearTimeout(timer);
}

module.exports = { start, stop, flush, first, hourly, nightly };
