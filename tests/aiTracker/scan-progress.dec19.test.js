'use strict';

/**
 * QA 19 Dec 2026 (M5, UX #1): scan progress by engine x prompt checks, one
 * server-side time left that only goes down, and each check's state.
 * No database; the runScan block mocks DataForSEO and the analyzer.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const vendorMock = require('./helpers/vendorMock');
const engine = require('../../src/services/aiTrackerScanEngine');
const AiTracker = require('../../src/models/AiTracker');
const sp = require('../../src/services/aiTrackerScanProgress');
const ctl = require('../../src/controllers/aiTrackerController').__test;

const SIX = ['chatgpt', 'perplexity', 'gemini', 'claude', 'ai_overview', 'ai_mode'];
const ids = (n) => Array.from({ length: n }, () => new mongoose.Types.ObjectId());

describe('estimateScanSeconds: engines run side by side', () => {
  it('5 prompts on 6 engines is about 6.5 min, not 13 to 17', () => {
    const s = sp.estimateScanSeconds(SIX, 5);
    assert.ok(s >= 360 && s <= 420, `got ${s}`);
  });
  it('adding fast engines does not add time; the slowest engine decides', () => {
    assert.equal(sp.estimateScanSeconds(['chatgpt', 'perplexity'], 5), sp.estimateScanSeconds(SIX, 5));
    assert.ok(sp.estimateScanSeconds(['perplexity'], 5) < sp.estimateScanSeconds(['chatgpt'], 5));
  });
  it('nothing to scan: 0', () => {
    assert.equal(sp.estimateScanSeconds([], 5), 0);
    assert.equal(sp.estimateScanSeconds(SIX, 0), 0);
  });
});

describe('secondsLeft / nextEtaAt', () => {
  const now = Date.parse('2026-12-19T04:35:00Z');
  it('uses each engine\'s observed pace, and the slowest engine', () => {
    const statuses = [
      // 4 of 5 done at 10 s each: 1 left, about 10 s.
      { platformId: 'perplexity', status: 'scanning', cells: 'ddddq', busyMs: 40_000 },
      // 2 of 5 done at 60 s each: 3 left, about 3 min.
      { platformId: 'chatgpt', status: 'scanning', cells: 'ddqqq', busyMs: 120_000 },
    ];
    const left = sp.secondsLeft(statuses, 5, now);
    // pace (120 + 75) / 3 = 65 s x 3 + tail
    assert.equal(left, Math.round(3 * 65 + sp.TAIL_SECONDS));
  });
  it('a running check counts what it already used', () => {
    const base = { platformId: 'chatgpt', status: 'scanning', cells: 'rqqqq', busyMs: 0 };
    const fresh = sp.secondsLeft([{ ...base, runningSince: new Date(now) }], 5, now);
    const later = sp.secondsLeft([{ ...base, runningSince: new Date(now - 30_000) }], 5, now);
    assert.equal(fresh - later, 30);
  });
  it('the expected end never moves later during a run', () => {
    const slow = [{ platformId: 'chatgpt', status: 'scanning', cells: 'dqqqq', busyMs: 300_000 }];
    const fast = [{ platformId: 'chatgpt', status: 'scanning', cells: 'dqqqq', busyMs: 10_000 }];
    const first = sp.nextEtaAt(fast, 5, now, null);
    const second = sp.nextEtaAt(slow, 5, now + 5_000, first);
    assert.equal(second, first);
    const third = sp.nextEtaAt(fast, 5, now + 10_000, second);
    assert.ok(third <= second);
  });
  it('all checks finished: only the tail is left', () => {
    assert.equal(sp.secondsLeft([{ platformId: 'claude', status: 'completed', cells: 'ddfnd' }], 5, now), sp.TAIL_SECONDS);
  });
});

describe('checksProgressOf: the served { checksDone, checksTotal, etaSeconds, cells }', () => {
  const now = Date.parse('2026-12-19T04:35:00Z');
  const promptIds = ids(5);
  it('null when no scan runs', () => {
    assert.equal(sp.checksProgressOf({ scanStatus: 'ready', scanPromptIds: promptIds }, now), null);
  });
  it('a queued run: 6 x 5 = 30 checks, all queued, the estimate from the engines', () => {
    const p = sp.checksProgressOf({ scanStatus: 'pending', scanPromptIds: promptIds, platformStatuses: [], defaultModels: SIX }, now);
    assert.equal(p.checksTotal, 30);
    assert.equal(p.checksDone, 0);
    assert.equal(p.cells.length, 30);
    assert.ok(p.cells.every((c) => c.state === 'queued'));
    assert.equal(p.etaSeconds, sp.estimateScanSeconds(SIX, 5));
  });
  it('a running scan: done, failed and no answer count as finished; skipped checks are left out', () => {
    const doc = {
      scanStatus: 'scanning',
      scanPromptIds: promptIds,
      scanEtaAt: new Date(now + 125_000),
      platformStatuses: [
        { platformId: 'chatgpt', status: 'scanning', cells: 'ddrqq' },
        { platformId: 'ai_overview', status: 'scanning', cells: 'dnfqs' },
      ],
    };
    const p = sp.checksProgressOf(doc, now);
    assert.equal(p.checksTotal, 9);
    assert.equal(p.checksDone, 5);
    assert.equal(p.etaSeconds, 125);
    const st = (engineId, i) => p.cells.find((c) => c.engine === engineId && c.promptId === String(promptIds[i])).state;
    assert.equal(st('chatgpt', 2), 'running');
    assert.equal(st('ai_overview', 1), 'no_answer');
    assert.equal(st('ai_overview', 2), 'failed');
    assert.equal(st('ai_overview', 4), 'skipped');
    // Between two writes an engine at work shows its next check as running.
    assert.equal(st('ai_overview', 3), 'running');
  });
  it('the served time left counts down with the clock and never below 0', () => {
    const doc = { scanStatus: 'scanning', scanPromptIds: promptIds, scanEtaAt: new Date(now + 60_000), platformStatuses: [{ platformId: 'claude', status: 'scanning', cells: 'dqqqq' }] };
    assert.equal(sp.checksProgressOf(doc, now).etaSeconds, 60);
    assert.equal(sp.checksProgressOf(doc, now + 20_000).etaSeconds, 40);
    assert.equal(sp.checksProgressOf(doc, now + 90_000).etaSeconds, 0);
  });
  it('an engine row without cells (older run) is read from its count', () => {
    const p = sp.checksProgressOf({ scanStatus: 'scanning', scanPromptIds: promptIds, platformStatuses: [{ platformId: 'gemini', status: 'scanning', completed: 2 }] }, now);
    assert.deepEqual(p.cells.map((c) => c.state), ['done', 'done', 'running', 'queued', 'queued']);
    assert.equal(p.checksDone, 2);
  });
});

describe('model and status body carry the checks', () => {
  it('the platform status schema keeps cells, busyMs and runningSince (strict mode)', () => {
    const doc = new AiTracker({ workspaceId: new mongoose.Types.ObjectId(), domain: 'x.com', platformStatuses: [{ platformId: 'claude', status: 'scanning', completed: 1, cells: 'dr', busyMs: 5, runningSince: new Date() }] });
    const s = doc.platformStatuses[0];
    assert.equal(s.cells, 'dr');
    assert.equal(s.busyMs, 5);
    assert.ok(s.runningSince instanceof Date);
    assert.ok(AiTracker.schema.path('scanEtaAt'), 'scanEtaAt is in the schema');
    assert.equal(doc.scanEtaAt, undefined, 'no default: $min must see a missing field');
  });
  it('scanStatusBody serves `checks` next to the percent; null when idle', () => {
    const promptIds = ids(2);
    const running = new AiTracker({ workspaceId: new mongoose.Types.ObjectId(), domain: 'x.com', scanStatus: 'scanning', scanPromptIds: promptIds, platformStatuses: [{ platformId: 'claude', status: 'scanning', completed: 1, cells: 'dq' }] });
    const body = ctl.scanStatusBody(running);
    assert.equal(body.checks.checksTotal, 2);
    assert.equal(body.checks.checksDone, 1);
    const idle = new AiTracker({ workspaceId: new mongoose.Types.ObjectId(), domain: 'x.com', scanStatus: 'ready' });
    const idleBody = ctl.scanStatusBody(idle);
    assert.equal(idleBody.checks, null);
    assert.equal(AiTracker.scanProgressFields(running).scanChecks.checksTotal, 2);
  });
});

describe('runScan writes each check as it goes (mocked vendors)', () => {
  const ENV_KEYS = ['DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'TRACKER_GOOGLE_ENGINES', 'CHATGPT_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'PERPLEXITY_API_KEY', 'OPENROUTER_API_KEY'];
  const saved = {};
  const calls = [];
  const A = { _id: new mongoose.Types.ObjectId(), prompt: 'best crm for sales', models: [], active: true };
  const B = { _id: new mongoose.Types.ObjectId(), prompt: 'cheap crm', models: ['ai_overview'], active: true };
  const NO_RESULTS = { status_code: 20000, status_message: 'Ok.', cost: 0.0006, tasks: [{ status_code: 40102, status_message: 'No Search Results.' }] };
  const KIMI = { model: 'moonshotai/kimi-k2-0905', choices: [{ message: { content: JSON.stringify({ brands: [], citationUrls: [], sentiment: { label: 'neutral', score: 50 } }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
  let origLog;
  let origWarn;
  before(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.DATAFORSEO_LOGIN = 'l';
    process.env.DATAFORSEO_PASSWORD = 'p';
    delete process.env.TRACKER_GOOGLE_ENGINES;
    for (const k of ['CHATGPT_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'PERPLEXITY_API_KEY']) process.env[k] = '';
    process.env.OPENROUTER_API_KEY = 'test';
    origLog = console.log;
    origWarn = console.warn;
    console.log = () => {};
    console.warn = () => {};
    vendorMock.install();
    vendorMock.script({ dataforseo: [{ ...vendorMock.jsonReply(NO_RESULTS), repeat: true }], kimi: [{ ...vendorMock.jsonReply(KIMI), repeat: true }] });
    try {
      await engine.runScan(
        { domain: 'pipedrive.com', defaultModels: ['ai_overview', 'ai_mode'] },
        [A, B], [], async (pct, statuses) => { calls.push({ pct, statuses: JSON.parse(JSON.stringify(statuses)) }); }, undefined,
      );
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      vendorMock.uninstall();
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });
  after(() => {});
  it('starts with every asked check queued and the prompt off on an engine skipped', () => {
    const first = calls[0];
    assert.equal(first.pct, 0);
    const mode = first.statuses.find((s) => s.platformId === 'ai_mode');
    assert.equal(mode.cells, 'qs');
  });
  it('ends at 100% with each asked check finished and timed', () => {
    const last = calls[calls.length - 1];
    assert.equal(last.pct, 100);
    for (const s of last.statuses) {
      assert.match(s.cells, /^[dfn][dfns]$/);
      assert.equal(s.runningSince, null);
      assert.ok(Number.isFinite(s.busyMs));
    }
    const p = sp.checksProgressOf({ scanStatus: 'scanning', scanPromptIds: [A._id, B._id], platformStatuses: last.statuses }, Date.now());
    assert.equal(p.checksTotal, 3, '2 prompts x 2 engines, less the one skipped');
    assert.equal(p.checksDone, 3);
  });
});
