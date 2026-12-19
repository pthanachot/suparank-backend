/**
 * Phase 2 — fixed-rate scheduler property tests (fast-check) + tables.
 *
 * Targets the pure seams extracted from executeScan:
 *   freqMsOf / cronToleranceMs / isPromptDue / advanceLastScannedAt
 * (aiTrackerController.__test). These encode the CURRENT, post-dossier
 * semantics: F4-27 is fixed (future-dated lastScannedAt normalizes to now),
 * single-prompt refresh anchors to now, catch-up jumps whole intervals.
 *
 * Pure math — no DB, no network. Run: node --test tests/aiTracker/unit-scheduler.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');

const { __test } = require('../../src/controllers/aiTrackerController');
const { FREQ_DAYS, freqMsOf, cronToleranceMs, isPromptDue, advanceLastScannedAt } = __test;

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const BASE = Date.UTC(2026, 0, 1); // fixed anchor — properties never read the clock

// Time scales chosen so freqMs stays an integer (86_400_000 divides cleanly),
// keeping grid assertions float-noise-free. These mirror real dev usage.
const timeScaleArb = fc.constantFrom(1, 24, 200, 10000);
const freqArb = fc.constantFrom('Daily', 'Weekly', 'Bi-weekly', 'Monthly', 'Bogus');

const RUNS = { numRuns: 10000 };

describe('freqMsOf', () => {
  it('unknown frequency falls back to Weekly', () => {
    assert.equal(freqMsOf('Bogus', 1), freqMsOf('Weekly', 1));
    assert.equal(freqMsOf(undefined, 1), 7 * DAY);
  });
  it('table: all four frequencies at scale 1', () => {
    assert.equal(freqMsOf('Daily', 1), 1 * DAY);
    assert.equal(freqMsOf('Weekly', 1), 7 * DAY);
    assert.equal(freqMsOf('Bi-weekly', 1), 14 * DAY);
    assert.equal(freqMsOf('Monthly', 1), 30 * DAY);
  });
  it('property: scaled interval equals days/scale days within 1 ms', () => {
    // Discovered by this property (twice): IEEE-754 makes the exact value
    // depend on multiplication order — the implementation's chained
    // `x * 24 * 60 * 60 * 1000` rounds differently from `x * 86_400_000`,
    // and 7/10000-style divisions aren't binary-exact to begin with. The
    // CONTRACT is "days/scale days, sub-ms noise irrelevant to scheduling",
    // so assert with a 1 ms tolerance; a wrong fallback or unit bug would be
    // off by orders of magnitude and still fail loudly.
    fc.assert(
      fc.property(freqArb, timeScaleArb, (freq, scale) => {
        const days = FREQ_DAYS[freq] || 7;
        return Math.abs(freqMsOf(freq, scale) - (days * DAY) / scale) <= 1;
      }),
      RUNS,
    );
  });
});

describe('advanceLastScannedAt — fixed-rate grid properties', () => {
  it('property: past-dated history lands ON the grid (old + k·freq, integer k ≥ 1)', () => {
    fc.assert(
      fc.property(
        freqArb,
        timeScaleArb,
        fc.integer({ min: 0, max: 400 * DAY }), // elapsed since lastScannedAt
        fc.integer({ min: 0, max: 60_000 }), // now = scanStart + small delta
        (freq, scale, elapsed, nowDelta) => {
          const lastScannedAt = new Date(BASE);
          const scanStart = new Date(BASE + elapsed);
          const now = new Date(BASE + elapsed + nowDelta);
          const advanced = advanceLastScannedAt(
            { frequency: freq, lastScannedAt },
            { scanStart, now, timeScale: scale, singlePrompt: false },
          );
          const freqMs = freqMsOf(freq, scale);
          // Discovered by this property: at dev time scales (1/200, 7/10000…)
          // freqMs carries sub-ms IEEE-754 noise, and the Date constructor
          // truncates it — so grid points are integer-ms approximations of
          // k·freqMs. Assert "on the grid" with a ≤1 ms truncation tolerance;
          // sub-ms drift is invisible to scheduling (cron granularity is 1 min).
          const delta = advanced.getTime() - lastScannedAt.getTime();
          const k = Math.round(delta / freqMs);
          return k >= 1 && Math.abs(delta - k * freqMs) <= 1;
        },
      ),
      RUNS,
    );
  });

  it('property: drift is bounded by one interval — advanced ∈ (scanStart − freq, scanStart + freq]', () => {
    fc.assert(
      fc.property(
        freqArb,
        timeScaleArb,
        fc.integer({ min: 0, max: 400 * DAY }),
        (freq, scale, elapsed) => {
          const lastScannedAt = new Date(BASE);
          const scanStart = new Date(BASE + elapsed);
          const advanced = advanceLastScannedAt(
            { frequency: freq, lastScannedAt },
            { scanStart, now: scanStart, timeScale: scale, singlePrompt: false },
          );
          const freqMs = freqMsOf(freq, scale);
          // ±1 ms tolerance: at fractional dev-scale intervals, Date truncation
          // can land the boundary 1 ms outside the exact float bound (caught by
          // fast-check at ~1-in-40k draws — Weekly@10000× with elapsed on a
          // deep grid multiple). Sub-ms is meaningless at cron granularity.
          return (
            advanced.getTime() > scanStart.getTime() - freqMs - 1 &&
            advanced.getTime() <= scanStart.getTime() + freqMs + 1
          );
        },
      ),
      RUNS,
    );
  });

  it('property: next due (advanced + freq) is always after scanStart — no double-charge in the same instant', () => {
    fc.assert(
      fc.property(
        freqArb,
        timeScaleArb,
        fc.integer({ min: 0, max: 400 * DAY }),
        (freq, scale, elapsed) => {
          const lastScannedAt = new Date(BASE);
          const scanStart = new Date(BASE + elapsed);
          const advanced = advanceLastScannedAt(
            { frequency: freq, lastScannedAt },
            { scanStart, now: scanStart, timeScale: scale, singlePrompt: false },
          );
          // Same ±1 ms Date-truncation tolerance as the drift bound above.
          return advanced.getTime() + freqMsOf(freq, scale) > scanStart.getTime() - 1;
        },
      ),
      RUNS,
    );
  });

  it('property (F4-27 semantics): FUTURE-dated lastScannedAt normalizes to now — never pushed further out', () => {
    fc.assert(
      fc.property(
        freqArb,
        timeScaleArb,
        fc.integer({ min: 1, max: 40 * DAY }), // lastScannedAt AHEAD of scanStart
        (freq, scale, ahead) => {
          const scanStart = new Date(BASE);
          const now = new Date(BASE + 5_000);
          const advanced = advanceLastScannedAt(
            { frequency: freq, lastScannedAt: new Date(BASE + ahead) },
            { scanStart, now, timeScale: scale, singlePrompt: false },
          );
          return advanced.getTime() === now.getTime();
        },
      ),
      RUNS,
    );
  });

  it('property: single-prompt refresh ALWAYS anchors to now (past, future, or missing history)', () => {
    fc.assert(
      fc.property(
        freqArb,
        timeScaleArb,
        fc.option(fc.integer({ min: -400 * DAY, max: 40 * DAY }), { nil: undefined }),
        (freq, scale, offset) => {
          const scanStart = new Date(BASE);
          const now = new Date(BASE + 3_000);
          const p = {
            frequency: freq,
            lastScannedAt: offset === undefined ? undefined : new Date(BASE + offset),
          };
          const advanced = advanceLastScannedAt(p, { scanStart, now, timeScale: scale, singlePrompt: true });
          return advanced.getTime() === now.getTime();
        },
      ),
      RUNS,
    );
  });

  it('table: the dossier worked example — Weekly prompt scanned 15.58 days late jumps 2 intervals', () => {
    // lastScannedAt = Mar 1 00:00 UTC; server down; scan runs Mar 16 14:00 UTC.
    const last = new Date(Date.UTC(2026, 2, 1, 0, 0));
    const scanStart = new Date(Date.UTC(2026, 2, 16, 14, 0));
    const advanced = advanceLastScannedAt(
      { frequency: 'Weekly', lastScannedAt: last },
      { scanStart, now: scanStart, timeScale: 1, singlePrompt: false },
    );
    assert.equal(advanced.getTime(), Date.UTC(2026, 2, 15, 0, 0), 'jumps to Mar 15 (2 whole intervals)');
    assert.equal(advanced.getTime() + freqMsOf('Weekly', 1), Date.UTC(2026, 2, 22, 0, 0), 'next due Mar 22');
  });

  it('table: no history → now', () => {
    const scanStart = new Date(BASE);
    const now = new Date(BASE + 1000);
    const advanced = advanceLastScannedAt(
      { frequency: 'Daily' },
      { scanStart, now, timeScale: 1, singlePrompt: false },
    );
    assert.equal(advanced.getTime(), now.getTime());
  });
});

describe('isPromptDue', () => {
  it('property: never-scanned prompts are ALWAYS due', () => {
    fc.assert(
      fc.property(freqArb, timeScaleArb, fc.integer({ min: 0, max: 400 * DAY }), (freq, scale, t) => {
        return isPromptDue({ frequency: freq }, new Date(BASE + t), scale, 0) === true;
      }),
      RUNS,
    );
  });

  it('property: due-ness is monotone in time — once due, stays due', () => {
    fc.assert(
      fc.property(
        freqArb,
        timeScaleArb,
        fc.integer({ min: 0, max: 60 * DAY }),
        fc.integer({ min: 0, max: 60 * DAY }),
        fc.integer({ min: 0, max: 120_000 }),
        (freq, scale, t1, later, tol) => {
          const p = { frequency: freq, lastScannedAt: new Date(BASE) };
          const dueAtT1 = isPromptDue(p, new Date(BASE + t1), scale, tol);
          const dueLater = isPromptDue(p, new Date(BASE + t1 + later), scale, tol);
          return !dueAtT1 || dueLater;
        },
      ),
      RUNS,
    );
  });

  it('table: due exactly at the boundary, and within tolerance before it', () => {
    const p = { frequency: 'Daily', lastScannedAt: new Date(BASE) };
    const tol = 120_000;
    assert.equal(isPromptDue(p, new Date(BASE + DAY), 1, tol), true, 'exactly at boundary');
    assert.equal(isPromptDue(p, new Date(BASE + DAY - tol), 1, tol), true, 'tolerance early — inclusive');
    assert.equal(isPromptDue(p, new Date(BASE + DAY - tol - 1), 1, tol), false, '1ms before tolerance window');
  });
});

describe('cronToleranceMs', () => {
  it('property: 0 ≤ tolerance ≤ min(2 min, 10% of the shortest interval)', () => {
    fc.assert(
      fc.property(
        fc.array(freqArb, { minLength: 1, maxLength: 10 }),
        timeScaleArb,
        (freqs, scale) => {
          const prompts = freqs.map((f) => ({ frequency: f }));
          const tol = cronToleranceMs(prompts, scale);
          const shortest = Math.min(...prompts.map((p) => freqMsOf(p.frequency, scale)));
          return tol >= 0 && tol <= 120_000 && tol <= shortest * 0.1;
        },
      ),
      RUNS,
    );
  });

  it('table: high dev time scale shrinks tolerance below the 2-min cap (the 10000× Daily case)', () => {
    // Daily at 10000× = 8640 ms interval → tolerance must be 864 ms, not 2 min.
    assert.equal(cronToleranceMs([{ frequency: 'Daily' }], 10000), 864);
  });

  it('table: at real time the 2-min cap wins', () => {
    assert.equal(cronToleranceMs([{ frequency: 'Daily' }, { frequency: 'Weekly' }], 1), 120_000);
  });

  it('table: empty prompt list degrades to the 2-min cap (Infinity shortest)', () => {
    assert.equal(cronToleranceMs([], 1), 120_000);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Tracker 2.0 (T4, tracker2-cadence lane): per-engine cadence
// (services/aiTrackerCadence). Pure: prompts are plain objects, engine state
// a plain object (the lean shape) or a Map (the hydrated shape).
// ═══════════════════════════════════════════════════════════════════════════
const cadence = require('../../src/services/aiTrackerCadence');
const engines = require('../../src/config/aiTrackerEngines');
const { Types: { ObjectId } } = require('mongoose');

const SIX = ['chatgpt', 'gemini', 'claude', 'perplexity', 'ai_overview', 'ai_mode'];

function withFloorEnv(value, fn) {
  const saved = process.env.TRACKER_ENGINE_FLOOR_DAYS;
  if (value === undefined) delete process.env.TRACKER_ENGINE_FLOOR_DAYS;
  else process.env.TRACKER_ENGINE_FLOOR_DAYS = value;
  try { return fn(); } finally {
    if (saved === undefined) delete process.env.TRACKER_ENGINE_FLOOR_DAYS;
    else process.env.TRACKER_ENGINE_FLOOR_DAYS = saved;
  }
}

/**
 * Drive a prompt through `days` daily cron ticks (03:00 UTC), with every
 * asked engine answering, the way executeScan does: plan, then the state
 * writes applied to the prompt. Returns how many times each engine was asked.
 */
function simulateTicks(prompt, days, { start = BASE + 3 * 3600 * 1000, engineList = SIX } = {}) {
  const asked = Object.fromEntries(engineList.map((e) => [e, 0]));
  for (let d = 0; d < days; d++) {
    const scanStart = new Date(start + d * DAY);
    const now = new Date(scanStart.getTime() + 60_000);
    const plan = cadence.planPromptEngines(prompt, engineList, { scanStart, timeScale: 1, toleranceMs: 120_000 });
    if (plan.ask.length === 0) continue;
    for (const e of plan.ask) asked[e]++;
    const result = { promptId: prompt._id, platforms: plan.ask.map((e) => ({ platformId: e, error: false })) };
    const set = cadence.engineStateWrites(prompt, result, plan, { scanId: `scan-${d}`, scanStart, now, timeScale: 1 });
    prompt.engineState = prompt.engineState || {};
    for (const [path, value] of Object.entries(set)) {
      const [, engine, field] = path.split('.');
      prompt.engineState[engine] = { ...(prompt.engineState[engine] || {}), [field]: value };
    }
  }
  return asked;
}

describe('Tracker 2.0: engine floors (config)', () => {
  it('defaults: ChatGPT, Gemini, AI Overviews, AI Mode follow the prompt (1); Claude and Perplexity weekly (7)', () => {
    withFloorEnv(undefined, () => {
      assert.deepEqual({ ...engines.engineFloorDaysMap() }, { chatgpt: 1, gemini: 1, claude: 7, perplexity: 7, ai_overview: 1, ai_mode: 1 });
      assert.equal(engines.engineFloorDays('unknown-engine'), 1);
    });
  });

  it('TRACKER_ENGINE_FLOOR_DAYS overrides per engine; bad values and bad JSON keep the defaults', () => {
    withFloorEnv('{"claude":1,"perplexity":14,"gemini":0,"nope":3}', () => {
      assert.equal(engines.engineFloorDays('claude'), 1);
      assert.equal(engines.engineFloorDays('perplexity'), 14);
      assert.equal(engines.engineFloorDays('gemini'), 1, 'below 1 ignored');
    });
    withFloorEnv('not json', () => assert.equal(engines.engineFloorDays('claude'), 7));
    withFloorEnv('[1,2]', () => assert.equal(engines.engineFloorDays('claude'), 7));
  });

  it('the cadence FREQ_DAYS table is the controller one', () => {
    assert.deepEqual({ ...cadence.FREQ_DAYS }, { ...FREQ_DAYS });
  });
});

describe('Tracker 2.0: effective interval = max(prompt cadence, engine floor)', () => {
  it('table', () => {
    const daily = { frequency: 'Daily' };
    const weekly = { frequency: 'Weekly' };
    const monthly = { frequency: 'Monthly' };
    assert.equal(cadence.engineIntervalDays(daily, 'chatgpt'), 1);
    assert.equal(cadence.engineIntervalDays(daily, 'ai_mode'), 1);
    assert.equal(cadence.engineIntervalDays(daily, 'claude'), 7);
    assert.equal(cadence.engineIntervalDays(daily, 'perplexity'), 7);
    assert.equal(cadence.engineIntervalDays(weekly, 'chatgpt'), 7);
    assert.equal(cadence.engineIntervalDays(weekly, 'claude'), 7);
    assert.equal(cadence.engineIntervalDays(monthly, 'claude'), 30);
    assert.equal(cadence.engineIntervalMs(daily, 'claude', 1), 7 * DAY);
    assert.equal(cadence.engineIntervalMs(daily, 'claude', 24), (7 * DAY) / 24, 'dev time scale');
  });

  it('the cost guard floor (engineMinFrequency) is a third floor', () => {
    assert.equal(cadence.engineIntervalDays({ frequency: 'Daily' }, 'chatgpt', { minFrequency: 'Weekly' }), 7);
    assert.equal(cadence.engineIntervalDays({ frequency: 'Daily' }, 'chatgpt', { minFrequency: 'Bogus' }), 1, 'unknown guard frequency ignored');
  });

  it('property: never shorter than the prompt cadence nor the engine floor', () => {
    fc.assert(
      fc.property(freqArb, fc.constantFrom(...SIX), (freq, e) => {
        const days = cadence.engineIntervalDays({ frequency: freq }, e);
        return days >= (FREQ_DAYS[freq] || 7) && days >= engines.engineFloorDays(e);
      }),
      { numRuns: 500 },
    );
  });
});

describe('Tracker 2.0: due-ness per (prompt, engine)', () => {
  it('a Daily prompt asks ChatGPT every day and Claude / Perplexity once a week (simulated 28 ticks)', () => {
    const prompt = { _id: new ObjectId(), frequency: 'Daily', lastScannedAt: null };
    const asked = simulateTicks(prompt, 28);
    assert.equal(asked.chatgpt, 28);
    assert.equal(asked.gemini, 28);
    assert.equal(asked.ai_overview, 28);
    assert.equal(asked.ai_mode, 28);
    // Day 0 (never asked: due now), then once per 7 days (staggered first gap).
    assert.ok(asked.claude >= 4 && asked.claude <= 5, `claude asked ${asked.claude} times in 28 days`);
    assert.ok(asked.perplexity >= 4 && asked.perplexity <= 5, `perplexity asked ${asked.perplexity}`);
  });

  it('a Weekly prompt asks every engine weekly, all on the same day (no stagger when the floor equals the cadence)', () => {
    const prompt = { _id: new ObjectId(), frequency: 'Weekly', lastScannedAt: null };
    const asked = simulateTicks(prompt, 28);
    for (const e of SIX) assert.equal(asked[e], 4, `${e} asked weekly`);
  });

  it('a prompt with state for some engines: an engine with no state is due now', () => {
    const at = new Date(BASE);
    const prompt = {
      _id: new ObjectId(), frequency: 'Daily', lastScannedAt: at,
      engineState: { chatgpt: { lastScannedAt: at }, claude: { lastScannedAt: at } },
    };
    const scanStart = new Date(BASE + 3600 * 1000);
    assert.equal(cadence.isEngineDue(prompt, 'ai_mode', scanStart, 1, 0), true, 'ai_mode has no state: due');
    assert.equal(cadence.isEngineDue(prompt, 'chatgpt', scanStart, 1, 0), false);
    assert.equal(cadence.isEngineDue(prompt, 'claude', scanStart, 1, 0), false);
    // The hydrated Map shape reads the same.
    const hydrated = { ...prompt, engineState: new Map(Object.entries(prompt.engineState)) };
    assert.equal(cadence.isEngineDue(hydrated, 'ai_mode', scanStart, 1, 0), true);
    assert.equal(cadence.isEngineDue(hydrated, 'claude', scanStart, 1, 0), false);
  });

  it('a prompt from before Tracker 2.0 (no engine state) anchors every engine on its lastScannedAt; a slow engine staggered back', () => {
    const last = new Date(BASE);
    const prompt = { _id: new ObjectId(), frequency: 'Daily', lastScannedAt: last };
    assert.equal(cadence.engineAnchor(prompt, 'chatgpt').getTime(), last.getTime());
    const k = cadence.staggerDays(prompt._id, 'claude', 7);
    assert.equal(cadence.engineAnchor(prompt, 'claude').getTime(), last.getTime() - k * DAY);
    assert.equal(cadence.engineDueAt(prompt, 'claude').getTime(), last.getTime() + (7 - k) * DAY);
    // Never scanned at all: due now.
    assert.equal(cadence.engineAnchor({ _id: prompt._id, frequency: 'Daily' }, 'claude'), null);
  });

  it('D8 stagger: deterministic, in 0..6, and spread across prompts', () => {
    const seen = new Set();
    for (let i = 0; i < 300; i++) {
      const id = new ObjectId();
      const k = cadence.staggerDays(id, 'claude', 7);
      assert.equal(k, cadence.staggerDays(String(id), 'claude', 7), 'same id, same day');
      assert.ok(Number.isInteger(k) && k >= 0 && k < 7);
      seen.add(k);
    }
    assert.equal(seen.size, 7, 'every weekday used');
    // Only an engine slower than its prompt is staggered.
    const id = new ObjectId();
    assert.equal(cadence.staggerMs({ _id: id, frequency: 'Weekly' }, 'claude'), 0);
    assert.equal(cadence.staggerMs({ _id: id, frequency: 'Daily' }, 'chatgpt'), 0);
    // A scheduler view that slowed the prompt keeps the stored cadence's stagger.
    assert.equal(
      cadence.staggerMs({ _id: id, frequency: 'Weekly', baseFrequency: 'Daily' }, 'claude'),
      cadence.staggerMs({ _id: id, frequency: 'Daily' }, 'claude'),
    );
  });

  it('first answers of a Daily prompt: the weekly engines of 50 prompts land on different days', () => {
    const scanStart = new Date(BASE);
    const days = new Set();
    for (let i = 0; i < 50; i++) {
      const p = { _id: new ObjectId(), frequency: 'Daily' };
      const next = cadence.advanceEngineScannedAt(p, 'claude', { scanStart, now: scanStart, timeScale: 1 });
      const due = next.getTime() + 7 * DAY;
      // Review fix: staggered FORWARD, so the second ask is never sooner than
      // the weekly floor (SPEC T4 "at most weekly"), and comes before the
      // 14-day carry max age.
      assert.ok(due >= scanStart.getTime() + 7 * DAY && due < scanStart.getTime() + 14 * DAY, 'next ask after 7 to 13 days');
      days.add(Math.round((due - scanStart.getTime()) / DAY));
    }
    assert.ok(days.size >= 5, `spread over ${days.size} days`);
  });
});

describe('Tracker 2.0: run plans', () => {
  const at = new Date(BASE);
  const scanStart = new Date(BASE + 2 * DAY);
  const now = new Date(scanStart.getTime() + 5000);
  const promptOf = () => ({
    _id: new ObjectId(), frequency: 'Daily', lastScannedAt: at,
    engineState: {
      chatgpt: { lastScannedAt: at }, gemini: { lastScannedAt: at },
      claude: { lastScannedAt: new Date(BASE - DAY) }, perplexity: { lastScannedAt: new Date(BASE - DAY) },
    },
  });
  const ENG = ['chatgpt', 'gemini', 'claude', 'perplexity'];

  it('scheduled: only the due engines are asked; the others are carried', () => {
    const plan = cadence.planPromptEngines(promptOf(), ENG, { scanStart, timeScale: 1 });
    assert.deepEqual(plan.ask, ['chatgpt', 'gemini']);
    assert.deepEqual(plan.due, ['chatgpt', 'gemini']);
    assert.deepEqual(plan.carry, ['claude', 'perplexity']);
  });

  it('refresh all (force): every engine asked, only the due engines reset', () => {
    const p = promptOf();
    const plan = cadence.planPromptEngines(p, ENG, { scanStart, timeScale: 1, force: true });
    assert.deepEqual(plan.ask, ENG);
    assert.deepEqual(plan.due, ['chatgpt', 'gemini']);
    assert.deepEqual(plan.carry, []);
    const result = { platforms: ENG.map((e) => ({ platformId: e })) };
    const set = cadence.engineStateWrites(p, result, plan, { scanId: 'S', scanStart, now, timeScale: 1 });
    assert.equal(set['engineState.chatgpt.lastScannedAt'].getTime(), BASE + 2 * DAY, 'fixed-rate advance');
    assert.equal(set['engineState.claude.lastScannedAt'], undefined, 'claude was not due: timer kept');
    assert.equal(set['engineState.claude.lastScanId'], 'S', 'but its fresh answer is the new carry source');
    assert.equal(set['engineState.claude.lastAnsweredAt'].getTime(), now.getTime());
  });

  it('single refresh: every engine asked and every engine reset to now', () => {
    const p = promptOf();
    const plan = cadence.planPromptEngines(p, ENG, { scanStart, timeScale: 1, singlePrompt: true });
    assert.deepEqual(plan.ask, ENG);
    assert.deepEqual(plan.due, ENG);
    const result = { platforms: ENG.map((e) => ({ platformId: e })) };
    const set = cadence.engineStateWrites(p, result, plan, { scanId: 'S', scanStart, now, timeScale: 1, singlePrompt: true });
    for (const e of ENG) assert.equal(set[`engineState.${e}.lastScannedAt`].getTime(), now.getTime(), e);
  });

  it('a failed engine keeps its pointer and stays due (counted); a carried engine is never written as answered', () => {
    const p = promptOf();
    p.engineState.claude.lastScanId = 'OLD';
    const plan = cadence.planPromptEngines(p, ENG, { scanStart, timeScale: 1 });
    const result = { platforms: [
      { platformId: 'chatgpt', error: true },
      { platformId: 'gemini' },
      { platformId: 'claude', carried: true, carriedFrom: { scanId: 'OLD', answeredAt: at } },
    ] };
    const set = cadence.engineStateWrites(p, result, plan, { scanId: 'S', scanStart, now, timeScale: 1 });
    assert.equal(set['engineState.chatgpt.lastScanId'], undefined, 'failed: no new pointer');
    assert.equal(set['engineState.chatgpt.lastAnsweredAt'], undefined);
    assert.equal(set['engineState.chatgpt.lastScannedAt'], undefined, 'stays due: the next daily tick retries it');
    assert.equal(set['engineState.chatgpt.failedAsks'], 1);
    assert.ok(set['engineState.gemini.lastScannedAt']);
    assert.equal(Object.keys(set).some((k) => k.startsWith('engineState.claude.')), false, 'carried with a pointer: untouched');
  });

  it('review fix: a failed weekly engine is retried at the next ticks, at most 3 times; a no-retry error waits the interval', () => {
    // Weekly prompt: every engine weekly. Perplexity due at scanStart (anchor 7 days back).
    const anchor = new Date(BASE - 5 * DAY);
    const weekly = (st = {}) => ({
      _id: new ObjectId(), frequency: 'Weekly', lastScannedAt: anchor,
      engineState: { chatgpt: { lastScannedAt: new Date(BASE + DAY) }, perplexity: { lastScannedAt: anchor, lastScanId: 'OLD', ...st } },
    });
    const run = (p, platforms, opts = {}) => {
      const plan = cadence.planPromptEngines(p, ['chatgpt', 'perplexity'], { scanStart, timeScale: 1, ...opts });
      return { plan, set: cadence.engineStateWrites(p, { platforms }, plan, { scanId: 'S', scanStart, now, timeScale: 1, ...opts }) };
    };
    const failed = [{ platformId: 'perplexity', error: true }, { platformId: 'chatgpt', carried: true, carriedFrom: { scanId: 'C', answeredAt: at } }];
    const { plan, set } = run(weekly(), failed);
    assert.deepEqual(plan.ask, ['perplexity']);
    assert.equal(set['engineState.perplexity.lastScannedAt'], undefined, 'first failure: stays due (next tick)');
    assert.equal(set['engineState.perplexity.failedAsks'], 1);
    assert.equal(set['engineState.perplexity.lastScanId'], undefined, 'the carry pointer stays on the last answer');
    assert.equal(run(weekly({ failedAsks: 1 }), failed).set['engineState.perplexity.failedAsks'], 2);
    // The third failed ask in a row waits the full interval (and resets the count).
    const third = run(weekly({ failedAsks: 2 }), failed).set;
    assert.equal(third['engineState.perplexity.lastScannedAt'].getTime(), anchor.getTime() + 7 * DAY, 'full interval');
    assert.equal(third['engineState.perplexity.failedAsks'], 0);
    // A no-retry error (refusal, 401/403) waits the full interval at once.
    const refused = run(weekly(), [{ platformId: 'perplexity', error: true, errorNoRetry: true }]).set;
    assert.equal(refused['engineState.perplexity.lastScannedAt'].getTime(), anchor.getTime() + 7 * DAY);
    // A delivery resets the count.
    const ok = run(weekly({ failedAsks: 2 }), [{ platformId: 'perplexity' }]).set;
    assert.equal(ok['engineState.perplexity.failedAsks'], 0);
    assert.equal(ok['engineState.perplexity.lastScanId'], 'S');
    // A one-prompt refresh that fails leaves the engine as it was.
    const single = run(weekly(), [{ platformId: 'perplexity', error: true }, { platformId: 'chatgpt' }], { singlePrompt: true }).set;
    assert.equal(Object.keys(single).some((k) => k.startsWith('engineState.perplexity.')), false);
    // Never asked (no anchor) and refused: first-answer rule, a week (+ stagger) out.
    const fresh = { _id: new ObjectId(), frequency: 'Daily', engineState: { chatgpt: { lastScannedAt: at } } };
    const p2 = cadence.planPromptEngines(fresh, ['claude'], { scanStart, timeScale: 1 });
    const s2 = cadence.engineStateWrites(fresh, { platforms: [{ platformId: 'claude', error: true, errorNoRetry: true }] }, p2, { scanId: 'S', scanStart, now, timeScale: 1 });
    assert.ok(s2['engineState.claude.lastScannedAt'].getTime() >= now.getTime());
  });

  it('tracker review (D8): a Weekly prompt whose Claude kept a Daily-era stagger is realigned to the ChatGPT day on its next answer', () => {
    // Legacy Daily prompt changed to Weekly: ChatGPT next due BASE+2d, Claude due BASE (staggered phase).
    const chatAnchor = new Date(BASE - 5 * DAY);
    const claudeAnchor = new Date(BASE - 7 * DAY);
    const p = {
      _id: new ObjectId(), frequency: 'Weekly', lastScannedAt: chatAnchor,
      engineState: { chatgpt: { lastScannedAt: chatAnchor }, claude: { lastScannedAt: claudeAnchor } },
    };
    const start = new Date(BASE + HOUR);
    const plan = cadence.planPromptEngines(p, ['chatgpt', 'claude'], { scanStart: start, timeScale: 1 });
    assert.deepEqual(plan.ask, ['claude']);
    const set = cadence.engineStateWrites(p, { platforms: [{ platformId: 'claude' }, { platformId: 'chatgpt', carried: true }] }, plan, { scanId: 'S', scanStart: start, now: start, timeScale: 1 });
    assert.equal(set['engineState.claude.lastScannedAt'].getTime(), chatAnchor.getTime(), 'Claude now shares the ChatGPT anchor');
    const after = { ...p, engineState: { ...p.engineState, claude: { lastScannedAt: set['engineState.claude.lastScannedAt'] } } };
    assert.equal(cadence.engineDueAt(after, 'claude').getTime(), cadence.engineDueAt(after, 'chatgpt').getTime(), 'one scan day a week');
    // A Daily prompt keeps its stagger (Claude is slower than the prompt there).
    const daily = { ...p, frequency: 'Daily' };
    const dPlan = cadence.planPromptEngines(daily, ['chatgpt', 'claude'], { scanStart: start, timeScale: 1 });
    const dSet = cadence.engineStateWrites(daily, { platforms: [{ platformId: 'claude' }, { platformId: 'chatgpt' }] }, dPlan, { scanId: 'S', scanStart: start, now: start, timeScale: 1 });
    assert.equal(dSet['engineState.claude.lastScannedAt'].getTime(), claudeAnchor.getTime() + 7 * DAY, 'fixed-rate advance, no realign');
    // A fast engine that is overdue (failing for days) does not drag Claude into daily asks.
    const stale = { ...p, engineState: { chatgpt: { lastScannedAt: new Date(BASE - 20 * DAY) }, claude: { lastScannedAt: claudeAnchor } } };
    const sPlan = cadence.planPromptEngines(stale, ['chatgpt', 'claude'], { scanStart: start, timeScale: 1 });
    const sSet = cadence.engineStateWrites(stale, { platforms: [{ platformId: 'claude' }, { platformId: 'chatgpt', error: true, errorTransient: true }] }, sPlan, { scanId: 'S', scanStart: start, now: start, timeScale: 1 });
    assert.equal(sSet['engineState.claude.lastScannedAt'].getTime(), claudeAnchor.getTime() + 7 * DAY);
  });

  it('tracker review: a capped or account failure is transient: the pair stays due with no strike, asked again next tick', () => {
    const anchor = new Date(BASE - 5 * DAY);
    const weekly = (st = {}) => ({
      _id: new ObjectId(), frequency: 'Weekly', lastScannedAt: anchor,
      engineState: { chatgpt: { lastScannedAt: anchor, lastScanId: 'OLD', ...st } },
    });
    const plan = cadence.planPromptEngines(weekly(), ['chatgpt'], { scanStart, timeScale: 1 });
    assert.deepEqual(plan.due, ['chatgpt']);
    const capped = cadence.engineStateWrites(weekly({ failedAsks: 2 }), { platforms: [{ platformId: 'chatgpt', error: true, errorTransient: true }] }, plan, { scanId: 'S', scanStart, now, timeScale: 1 });
    assert.equal(capped['engineState.chatgpt.lastScannedAt'], undefined, 'not pushed a week out');
    assert.equal(capped['engineState.chatgpt.failedAsks'], undefined, 'no strike (not even the third)');
    // The next day it is still due, so the daily tick asks it again.
    const nextDay = cadence.planPromptEngines(weekly({ failedAsks: 2 }), ['chatgpt'], { scanStart: new Date(scanStart.getTime() + DAY), timeScale: 1 });
    assert.deepEqual(nextDay.due, ['chatgpt']);

    // The scan engine stores the flag from the error.
    const { failureFlags } = require('../../src/services/aiTrackerScanEngine');
    assert.deepEqual(failureFlags(Object.assign(new Error('cap'), { noRetry: true, fallbackCapped: true })), { errorTransient: true });
    assert.deepEqual(failureFlags(Object.assign(new Error('funds'), { noRetry: true, account: true })), { errorTransient: true });
    assert.deepEqual(failureFlags(Object.assign(new Error('refusal'), { noRetry: true })), { errorNoRetry: true });
    assert.deepEqual(failureFlags(new Error('timeout')), {});
  });

  it('review fix: the carry max age never ends before the pair\'s next planned ask', () => {
    const daily = { _id: new ObjectId(), frequency: 'Daily' };
    assert.equal(cadence.carryMaxAgeDaysFor(daily, 'claude'), 14, 'weekly engine: the 14-day default');
    assert.equal(cadence.carryMaxAgeDaysFor(daily, 'chatgpt'), 14);
    assert.equal(cadence.carryMaxAgeDaysFor(daily, 'claude', { minFrequency: 'Monthly' }), 37, 'cost guard Monthly: interval + the longest stagger');
    const prev = process.env.TRACKER_ENGINE_FLOOR_DAYS;
    process.env.TRACKER_ENGINE_FLOOR_DAYS = '{"claude":30,"perplexity":7.5}';
    try {
      assert.equal(cadence.engineIntervalDays(daily, 'claude'), 30);
      assert.equal(cadence.engineIntervalDays(daily, 'perplexity'), 7, 'a fractional floor is ignored (default kept)');
      assert.equal(cadence.carryMaxAgeDaysFor(daily, 'claude'), 37);
      assert.ok(cadence.staggerDays(daily._id, 'claude', 30) >= 0);
      assert.ok(cadence.staggerMs(daily, 'claude') < 7 * DAY, 'stagger spread over a week at most');
    } finally {
      if (prev === undefined) delete process.env.TRACKER_ENGINE_FLOOR_DAYS;
      else process.env.TRACKER_ENGINE_FLOOR_DAYS = prev;
    }
  });

  it('nextScanAt: the earliest due (prompt, engine) pair', () => {
    const p = promptOf();
    // chatgpt/gemini due BASE + 1d; claude/perplexity BASE + 6d.
    assert.equal(cadence.nextPromptDueAt(p, ENG, { scanStart }).getTime(), BASE + DAY);
    assert.equal(cadence.nextPromptDueAt(p, ['claude', 'perplexity'], { scanStart }).getTime(), BASE + 6 * DAY);
    assert.equal(cadence.nextPromptDueAt(p, ['ai_mode'], { scanStart }).getTime(), scanStart.getTime(), 'never asked: due now');
    assert.equal(cadence.nextPromptDueAt(p, [], { scanStart }), null);
  });

  it('a legacy prompt pins every engine anchor at its first per-engine run (so a slow engine stops sliding)', () => {
    const p = { _id: new ObjectId(), frequency: 'Daily', lastScannedAt: new Date(BASE + DAY) };
    const plan = cadence.planPromptEngines(p, ENG, { scanStart, timeScale: 1 });
    const result = { platforms: plan.ask.map((e) => ({ platformId: e })) };
    const set = cadence.engineStateWrites(p, result, plan, { scanId: 'S', scanStart, now, timeScale: 1 });
    for (const e of ENG) assert.ok(set[`engineState.${e}.lastScannedAt`] instanceof Date, `${e} anchored`);
    for (const e of plan.carry) {
      assert.equal(set[`engineState.${e}.lastScannedAt`].getTime(), cadence.engineAnchor(p, e).getTime(), `${e} keeps its legacy anchor`);
    }
  });

  it('property: an engine is never asked twice within its interval on scheduled ticks', () => {
    fc.assert(
      fc.property(freqArb, fc.integer({ min: 1, max: 40 }), (freq, days) => {
        const prompt = { _id: new ObjectId(), frequency: freq };
        const asked = simulateTicks(prompt, days);
        return SIX.every((e) => {
          const interval = cadence.engineIntervalDays(prompt, e);
          return asked[e] <= Math.ceil(days / interval) + 1;
        });
      }),
      { numRuns: 200 },
    );
  });
});
