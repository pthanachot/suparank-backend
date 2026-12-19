'use strict';

// Dec 19 (QA UX #5): the Manage prompts schedule line reads nextCheckAt /
// nextCheckEngines from the dashboard, built from the per-engine schedule.

const test = require('node:test');
const assert = require('node:assert/strict');
const { nextChecksByPrompt, addNextChecks } = require('../../src/services/aiTrackerNextCheck');

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-12-19T05:00:00Z');
const ago = (days) => new Date(now.getTime() - days * DAY);

const weekly = (id, state, extra = {}) => ({ _id: id, frequency: 'Weekly', active: true, models: [], engineState: state, ...extra });

test('a Weekly prompt asked 3 days ago on every engine: next check in 4 days, all engines', () => {
  const p = weekly('p1', { chatgpt: { lastScannedAt: ago(3) }, perplexity: { lastScannedAt: ago(3) } });
  const n = nextChecksByPrompt([p], ['chatgpt', 'perplexity'], { now }).get('p1');
  assert.equal(n.nextCheckAt, new Date(ago(3).getTime() + 7 * DAY).toISOString());
  assert.deepEqual(n.nextCheckEngines, ['chatgpt', 'perplexity']);
});

test('no nextScanAt known: engines turned on later (no anchor) are due now; the others wait their week', () => {
  const p = weekly('p1', { chatgpt: { lastScannedAt: ago(3) }, perplexity: { lastScannedAt: ago(3) } });
  const n = nextChecksByPrompt([p], ['chatgpt', 'perplexity', 'gemini', 'ai_mode'], { now }).get('p1');
  assert.equal(n.nextCheckAt, now.toISOString());
  assert.deepEqual(n.nextCheckEngines, ['gemini', 'ai_mode']);
});

test('review fix: engines turned on since the last run wait for the monitor\'s next scheduled run (nextScanAt)', () => {
  // The QA flow: Gemini, Claude, AI Overviews and AI Mode turned on mid-week.
  // updateTracker does not pull nextScanAt forward, so the cron asks them at
  // the next scheduled run, together with the engines already on.
  const p = weekly('p1', { chatgpt: { lastScannedAt: ago(3) }, perplexity: { lastScannedAt: ago(3) } });
  const runAt = new Date(ago(3).getTime() + 7 * DAY);
  const n = nextChecksByPrompt([p], ['chatgpt', 'perplexity', 'gemini', 'ai_mode'], { now, nextScanAt: runAt }).get('p1');
  assert.equal(n.nextCheckAt, runAt.toISOString());
  assert.deepEqual(n.nextCheckEngines, ['chatgpt', 'perplexity', 'gemini', 'ai_mode']);
  // An overdue run (nextScanAt in the past) is the next cron tick: now.
  const late = nextChecksByPrompt([p], ['gemini'], { now, nextScanAt: ago(1).toISOString() }).get('p1');
  assert.equal(late.nextCheckAt, now.toISOString());
  // A pair due after the run keeps its own time.
  const own = nextChecksByPrompt([p], ['chatgpt'], { now, nextScanAt: new Date(now.getTime() + DAY) }).get('p1');
  assert.equal(own.nextCheckAt, runAt.toISOString());
});

test('a Daily prompt checks ChatGPT tomorrow while Claude keeps its weekly floor', () => {
  const p = { _id: 'p2', frequency: 'Daily', active: true, models: ['chatgpt', 'claude'], engineState: { chatgpt: { lastScannedAt: ago(0.1) }, claude: { lastScannedAt: ago(2) } } };
  const n = nextChecksByPrompt([p], ['chatgpt', 'claude'], { now }).get('p2');
  assert.equal(n.nextCheckAt, new Date(ago(0.1).getTime() + DAY).toISOString());
  assert.deepEqual(n.nextCheckEngines, ['chatgpt']);
});

test('nothing for paused or locked prompts, Free plans, or prompts no engine can run', () => {
  const st = { chatgpt: { lastScannedAt: ago(1) } };
  const prompts = [
    weekly('paused', st, { active: false }),
    weekly('locked', st, { locked: true }),
    weekly('other', st, { models: ['claude'] }),
  ];
  assert.equal(nextChecksByPrompt(prompts, ['chatgpt'], { now }).size, 0);
  assert.equal(nextChecksByPrompt([weekly('p', st)], ['chatgpt'], { now, scheduled: false }).size, 0);
});

test('addNextChecks writes the fields onto the formatted prompts by id', () => {
  const formatted = [{ id: 'p1', prompt: 'best crm' }, { id: 'p9', prompt: 'gone' }];
  addNextChecks(formatted, [weekly('p1', { chatgpt: { lastScannedAt: ago(1) } })], ['chatgpt'], { now });
  assert.equal(typeof formatted[0].nextCheckAt, 'string');
  assert.deepEqual(formatted[0].nextCheckEngines, ['chatgpt']);
  assert.equal(formatted[1].nextCheckAt, undefined);
});
