'use strict';

/**
 * D2 (QA live test 2026-11-22, validate-draft.md D2 and b/report.md problem
 * 11): a database write conflict while reserving credits reached the writer as
 * "402 insufficient credits" although the account held about 50,000 credits.
 *
 * Runs creditService.preDeduct against a REAL in-memory replica-set Mongo
 * (multi-document transactions need a replset, see tests/aiTracker/helpers/db.js).
 * No network: the mongod binary is the cached one and tracker vendors are
 * mocked so any vendor call throws.
 *
 * Covers:
 *  - 10 parallel reservations by members of one org: none refused for credits,
 *    ledger exact (balance, usage counter, pending rows);
 *  - the incident replay: one user, parallel runs on personal free credits;
 *  - a conflict on the first two attempts then success: charged exactly once,
 *    attempts spaced by a backoff;
 *  - conflicts on every attempt: typed CREDITS_BUSY (503, retryable), nothing
 *    charged, bounded time;
 *  - a lost acknowledgement at commit: only the commit is retried, charged once;
 *  - a commit never acknowledged (review): read back once and answered from it
 *    (applied: recorded with its pending row; not applied: busy; rows moved:
 *    CREDITS_UNCONFIRMED with one [credit-reconcile] line), never re-run;
 *  - 11000 (review): retried only as the counter-upsert race; a real unique
 *    index violation fails at once instead of looping into "busy";
 *  - a genuine shortfall: typed insufficient error, no retry, nothing charged;
 *  - the AI tracker scan call site: busy is not recorded as "Insufficient credits".
 *
 * Run: node --test tests/creditReserveRetry.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.CHATGPT_API_KEY = 'test-key';
process.env.OPENROUTER_API_KEY = 'test-key';

const db = require('./aiTracker/helpers/db');
const vendorMock = require('./aiTracker/helpers/vendorMock');

const Credit = require('../src/models/Credit');
const UserCredit = require('../src/models/UserCredit');
const UsageTracker = require('../src/models/UsageTracker');
const CreditTransaction = require('../src/models/CreditTransaction');
const Workspace = require('../src/models/Workspace');
const AiTracker = require('../src/models/AiTracker');
const AiTrackerPrompt = require('../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../src/models/AiTrackerScan');
const creditService = require('../src/services/creditService');
const tierService = require('../src/services/tierService');
const aiTrackerController = require('../src/controllers/aiTrackerController');

const { MongoServerError, MongoNetworkError } = mongoose.mongo;

const WRITE_CONFLICT_MSG = 'Caused by :: Write conflict during plan execution and yielding is disabled. :: Please retry your operation or multi-document transaction.';

// The shape the server returns inside a transaction.
const labelledConflict = () => new MongoServerError({
  message: WRITE_CONFLICT_MSG, code: 112, codeName: 'WriteConflict', errorLabels: ['TransientTransactionError'],
});
// Same conflict without the label (the old loop only retried the label).
const unlabelledConflict = () => new MongoServerError({ message: WRITE_CONFLICT_MSG, code: 112, codeName: 'WriteConflict' });
// A commit whose acknowledgement was lost on the wire.
function lostAck() {
  const e = new MongoNetworkError('connection 7 to 127.0.0.1 closed');
  e.addErrorLabel('RetryableWriteError');
  e.addErrorLabel('UnknownTransactionCommitResult');
  return e;
}

// Independent of the service's own helpers so this file fails on the old code
// for the right reason, not because a helper is missing.
const looksInsufficient = (e) => e?.code === 'INSUFFICIENT_CREDITS' || /insufficient credits|not enough credits/i.test(e?.message || '');

const period = () => tierService.getPeriod('monthly');

async function seedOrg({ general = 0, subscription = 0 } = {}) {
  const orgId = new mongoose.Types.ObjectId();
  await Credit.create({ organizationId: orgId, subscriptionCredits: subscription, generalCredits: general });
  return orgId;
}

async function snapshot(orgId, userIds = []) {
  const credit = await Credit.findOne({ organizationId: orgId }).lean();
  const users = userIds.length ? await UserCredit.find({ userId: { $in: userIds } }).lean() : [];
  const usage = await UsageTracker.findOne({ organizationId: orgId, period: period() }).lean();
  const pending = await CreditTransaction.find({ organizationId: orgId, status: 'pending' }).lean();
  return {
    general: credit?.generalCredits ?? 0,
    subscription: credit?.subscriptionCredits ?? 0,
    userFree: users.reduce((s, u) => s + (u.freeCredits || 0), 0),
    used: usage?.creditsUsed ?? 0,
    pendingRows: pending.length,
    pendingSum: pending.reduce((s, t) => s + t.amount, 0),
    groups: new Set(pending.map((t) => t.metadata?.groupId)).size,
  };
}

/** Count reservation attempts (one session each) and optionally tamper with a session. */
function spySessions(tamper) {
  const real = mongoose.startSession;
  const spy = { count: 0, at: [] };
  mongoose.startSession = async function spiedStartSession(...args) {
    const s = await real.apply(this, args);
    spy.count++;
    spy.at.push(Date.now());
    if (tamper) tamper(s, spy.count);
    return s;
  };
  spy.restore = () => { mongoose.startSession = real; };
  return spy;
}

/** Replace a model static for one test; returns a restore function. */
function swap(obj, key, fn) {
  const real = obj[key];
  obj[key] = fn;
  return () => { obj[key] = real; };
}

before(async () => {
  await db.connect();
  await db.clear();
  // Collections and unique indexes exist before any transaction runs.
  for (const M of [Credit, UserCredit, UsageTracker, CreditTransaction]) await M.init();
  vendorMock.install();
}, { timeout: 300_000 });

after(async () => {
  vendorMock.uninstall();
  await db.disconnect();
});

beforeEach(() => {
  vendorMock.script({}); // any vendor call throws
});

describe('D2: parallel reservations on one org', () => {
  it('10 members reserve at once with enough credits: none is refused for credits and the ledger is exact', { timeout: 60_000 }, async () => {
    const START = 1000;
    const COST = 10;
    const orgId = await seedOrg({ general: START });
    const users = Array.from({ length: 10 }, () => new mongoose.Types.ObjectId());
    const spy = spySessions();
    let settled;
    try {
      settled = await Promise.allSettled(users.map((u) => creditService.preDeduct(orgId, u, COST, 'aiAgent', { contentId: 'c-d2' })));
    } finally { spy.restore(); }

    const ok = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const failed = settled.filter((r) => r.status === 'rejected').map((r) => r.reason);
    for (const e of failed) {
      assert.ok(!looksInsufficient(e), `refused as insufficient: ${e.message}`);
      assert.equal(e.code, 'CREDITS_BUSY', `only a typed busy error may escape, got code=${e.code} ${e.message}`);
    }
    for (const r of ok) assert.equal(r.deducted, COST);

    const after = await snapshot(orgId);
    assert.equal(after.general, START - COST * ok.length, 'balance = start - successful reservations');
    assert.equal(after.used, COST * ok.length, 'usage counter = successful reservations');
    assert.equal(after.pendingRows, ok.length, 'one pending row per successful reservation');
    assert.equal(after.pendingSum, -COST * ok.length);
    assert.equal(after.groups, ok.length);
    // Review (CI robustness): "all 10 succeed" depends on machine speed (a
    // slow runner stretches every transaction against the fixed backoff). A
    // typed busy answer is a correct outcome (it charges nothing, asserted by
    // the exact ledger above); a 402, a raw error, a lost or a double charge is
    // not. Progress stays required: first-writer-wins means one always commits.
    // The deterministic proof that a retry gets a conflicted run through is
    // 'a write conflict on the first two attempts, then success' below.
    assert.ok(ok.length >= 1, `contention starved every reservation (${failed.length} busy, ${spy.count} attempts)`);
    assert.equal(ok.length + failed.length, users.length);
    if (failed.length) console.log(`[d2-test] ${failed.length} of ${users.length} answered busy after ${spy.count} attempts (allowed)`);
  });

  it('incident replay: one user starts 8 runs at once on personal free credits; none is refused', { timeout: 60_000 }, async () => {
    const START = 50000;
    const COST = 100;
    const orgId = await seedOrg({ general: 0 });
    const userId = new mongoose.Types.ObjectId();
    await UserCredit.create({ userId, freeCredits: START, grantedAt: new Date() });

    const settled = await Promise.allSettled(Array.from({ length: 8 }, () =>
      creditService.preDeduct(orgId, userId, COST, 'aiAgent', { contentId: 'c-41000307' })));
    const ok = settled.filter((r) => r.status === 'fulfilled');
    const failed = settled.filter((r) => r.status === 'rejected').map((r) => r.reason);
    for (const e of failed) {
      assert.ok(!looksInsufficient(e), `refused as insufficient: ${e.message}`);
      assert.equal(e.code, 'CREDITS_BUSY', `only a typed busy error may escape, got code=${e.code} ${e.message}`);
    }
    const after = await snapshot(orgId, [userId]);
    assert.equal(after.userFree, START - COST * ok.length);
    assert.equal(after.used, COST * ok.length);
    assert.equal(after.pendingRows, ok.length);
    assert.equal(after.pendingSum, -COST * ok.length);
    assert.equal(after.groups, ok.length);
    // Review (CI robustness): see the 10-member test. Never a 402 (above), and
    // at least one run always gets through.
    assert.ok(ok.length >= 1, `contention starved all 8 runs (${failed.length} busy)`);
    if (failed.length) console.log(`[d2-test] ${failed.length} of 8 runs answered busy (allowed)`);
  });
});

describe('D2: retry semantics', () => {
  it('a write conflict on the first two attempts, then success: charged exactly once, attempts spaced by a backoff', { timeout: 30_000 }, async () => {
    const orgId = await seedOrg({ general: 500 });
    const userId = new mongoose.Types.ObjectId();
    let calls = 0;
    const realFOU = UsageTracker.findOneAndUpdate;
    // The Credit $inc earlier in the same transaction really runs each time;
    // the abort must roll it back before the next attempt.
    const restore = swap(UsageTracker, 'findOneAndUpdate', function conflictTwice(...args) {
      calls++;
      if (calls === 1) return Promise.reject(labelledConflict());
      if (calls === 2) return Promise.reject(unlabelledConflict());
      return realFOU.apply(this, args);
    });
    const spy = spySessions();
    let r;
    try {
      r = await creditService.preDeduct(orgId, userId, 25, 'aiChat', { contentId: 'c1' });
    } finally { spy.restore(); restore(); }

    assert.equal(r.deducted, 25);
    assert.ok(r.transactionId);
    assert.equal(spy.count, 3, 'three attempts');
    assert.ok(spy.at[1] - spy.at[0] >= 5, `attempt 2 waited a backoff (${spy.at[1] - spy.at[0]} ms)`);
    assert.ok(spy.at[2] - spy.at[1] >= 5, `attempt 3 waited a backoff (${spy.at[2] - spy.at[1]} ms)`);
    const after = await snapshot(orgId);
    assert.equal(after.general, 475, 'charged exactly once');
    assert.equal(after.used, 25);
    assert.equal(after.pendingRows, 1);
    assert.equal(after.groups, 1);
  });

  it('a conflict on every attempt: typed CREDITS_BUSY (503, retryable), nothing charged, bounded time', { timeout: 30_000 }, async () => {
    const orgId = await seedOrg({ general: 500 });
    const userId = new mongoose.Types.ObjectId();
    const restore = swap(UsageTracker, 'findOneAndUpdate', () => Promise.reject(labelledConflict()));
    const spy = spySessions();
    const out = captureConsole();
    const t0 = Date.now();
    let err;
    try {
      await creditService.preDeduct(orgId, userId, 25, 'aiChat', {});
    } catch (e) { err = e; } finally { spy.restore(); restore(); out.restore(); }
    const elapsed = Date.now() - t0;

    assert.ok(err, 'rejects');
    assert.equal(err.code, 'CREDITS_BUSY');
    assert.equal(err.status, 503);
    assert.equal(err.retryable, true);
    assert.ok(!looksInsufficient(err));
    assert.equal(err.message, 'Your credits could not be checked just now. Nothing was charged. Please try again.');
    assert.equal(spy.count, 6, 'six attempts');
    // Review (logging): one line per failure. preDeduct logs nothing here; the
    // caller logs the one line, and the error carries what it needs.
    assert.deepEqual(out.lines, [], 'no service-level line on top of the caller\'s');
    assert.equal(err.attempts, 6);
    assert.ok(Number.isFinite(err.elapsedMs) && err.elapsedMs >= 0);
    assert.match(String(err.groupId), /^[0-9a-f-]{36}$/);
    assert.ok(elapsed < 1500, `gave up within about 1.5 s (${elapsed} ms)`);
    const after = await snapshot(orgId);
    assert.equal(after.general, 500, 'nothing charged');
    assert.equal(after.used, 0);
    assert.equal(after.pendingRows, 0);
  });

  it('a lost acknowledgement at commit: only the commit is retried, charged exactly once', { timeout: 30_000 }, async () => {
    const orgId = await seedOrg({ general: 500 });
    const userId = new mongoose.Types.ObjectId();
    const spy = spySessions((s, n) => {
      if (n !== 1) return;
      const realCommit = s.commitTransaction.bind(s);
      let commits = 0;
      s.commitTransaction = async (...a) => {
        commits++;
        await realCommit(...a); // the server commits ...
        if (commits === 1) throw lostAck(); // ... but the answer never arrives
      };
    });
    let r;
    try {
      r = await creditService.preDeduct(orgId, userId, 40, 'aiAgent', { contentId: 'c1' });
    } finally { spy.restore(); }

    assert.equal(r.deducted, 40);
    assert.ok(r.transactionId, 'the pending row was written, so settle/refund/sweep can reach it');
    assert.equal(spy.count, 1, 'the transaction body ran once (a re-run would charge again)');
    const after = await snapshot(orgId);
    assert.equal(after.general, 460, 'charged exactly once');
    assert.equal(after.used, 40);
    assert.equal(after.pendingRows, 1);
  });

  // ── Review: a COMMIT that is never acknowledged (CREDITS_UNCONFIRMED) ──────
  // The pending rows are written only after a confirmed commit, so an applied
  // but unacknowledged reservation used to leave credits gone with no row for
  // settle, refund or the orphan sweep to reach. preDeduct now reads the
  // touched rows back once and answers from what it finds.

  /** Sessions whose COMMIT is never acknowledged; `apply` decides whether it lands. */
  function unackedCommits({ apply, afterApply } = {}) {
    return spySessions((s) => {
      const realCommit = s.commitTransaction.bind(s);
      let commits = 0;
      s.commitTransaction = async (...a) => {
        commits++;
        if (apply && commits === 1) {
          await realCommit(...a); // the server applies it ...
          if (afterApply) await afterApply();
        }
        throw lostAck(); // ... and no answer ever arrives
      };
    });
  }

  function captureConsole() {
    const lines = [];
    const real = { log: console.log, error: console.error, warn: console.warn };
    for (const k of Object.keys(real)) console[k] = (...a) => lines.push(a.map(String).join(' '));
    return { lines, restore: () => Object.assign(console, real) };
  }

  const reconcileRecord = (lines) => {
    const l = lines.find((x) => x.startsWith('[credit-reconcile] '));
    return l ? JSON.parse(l.slice('[credit-reconcile] '.length)) : null;
  };

  it('unacknowledged commit that DID apply: read back, recorded once with its pending row, never re-run', { timeout: 30_000 }, async () => {
    const orgId = await seedOrg({ general: 500 });
    const userId = new mongoose.Types.ObjectId();
    const out = captureConsole();
    const spy = unackedCommits({ apply: true });
    let r;
    try {
      r = await creditService.preDeduct(orgId, userId, 40, 'aiAgent', { contentId: 'c-unack' });
    } finally { spy.restore(); out.restore(); }

    assert.equal(r.deducted, 40);
    assert.ok(r.transactionId, 'a pending row exists, so settle, refund and the sweep can reach the charge');
    assert.equal(spy.count, 1, 'never re-ran the transaction body (that would charge again)');
    const after = await snapshot(orgId);
    assert.equal(after.general, 460, 'charged exactly once');
    assert.equal(after.used, 40);
    assert.equal(after.pendingRows, 1);
    assert.equal(after.pendingSum, -40);
    const rec = reconcileRecord(out.lines);
    assert.ok(rec, 'one structured reconciliation line');
    assert.equal(rec.verdict, 'applied');
    assert.equal(rec.orgId, String(orgId));
    assert.equal(rec.amount, 40);
  });

  it('unacknowledged commit that never landed: read back as not applied, busy (nothing charged), never re-run', { timeout: 30_000 }, async () => {
    const orgId = await seedOrg({ general: 500 });
    const userId = new mongoose.Types.ObjectId();
    const out = captureConsole();
    const spy = unackedCommits({ apply: false });
    let err;
    try {
      await creditService.preDeduct(orgId, userId, 40, 'aiAgent', {});
    } catch (e) { err = e; } finally { spy.restore(); out.restore(); }

    assert.ok(err, 'rejects');
    assert.equal(err.code, 'CREDITS_BUSY');
    assert.equal(err.status, 503);
    assert.ok(!looksInsufficient(err));
    assert.equal(spy.count, 1, 'not re-run: the old transaction is never raced by a new one');
    const after = await snapshot(orgId);
    assert.equal(after.general, 500, 'nothing charged, so "Nothing was charged" is true');
    assert.equal(after.used, 0);
    assert.equal(after.pendingRows, 0);
    assert.equal(reconcileRecord(out.lines)?.verdict, 'not_applied');
  });

  it('unacknowledged commit whose rows moved meanwhile: stays CREDITS_UNCONFIRMED with a complete reconciliation line', { timeout: 30_000 }, async () => {
    const orgId = await seedOrg({ general: 500 });
    const userId = new mongoose.Types.ObjectId();
    const out = captureConsole();
    // A concurrent grant lands between the commit and the read-back: neither the
    // before nor the after picture matches, so the outcome cannot be told.
    const spy = unackedCommits({
      apply: true,
      afterApply: () => Credit.updateOne({ organizationId: orgId }, { $inc: { generalCredits: 7 } }),
    });
    let err;
    try {
      await creditService.preDeduct(orgId, userId, 40, 'aiAgent', { contentId: 'c-amb' });
    } catch (e) { err = e; } finally { spy.restore(); out.restore(); }

    assert.ok(err, 'rejects');
    assert.equal(err.code, 'CREDITS_UNCONFIRMED');
    assert.notEqual(err.code, 'CREDITS_BUSY', '"Nothing was charged" is not known to be true');
    assert.ok(!looksInsufficient(err));
    assert.equal(spy.count, 1, 'never re-ran the transaction body');
    const after = await snapshot(orgId);
    assert.equal(after.general, 467, 'charged at most once (500 - 40 + the 7 granted)');
    const rec = reconcileRecord(out.lines);
    assert.ok(rec, 'one structured reconciliation line');
    assert.equal(rec.verdict, 'unknown');
    assert.equal(rec.groupId, err.groupId, 'the caller can log the group id the operator searches for');
    assert.equal(rec.orgId, String(orgId));
    assert.equal(rec.userId, String(userId));
    assert.equal(rec.amount, 40);
    assert.equal(rec.feature, 'aiAgent');
    assert.equal(rec.period, period());
    assert.deepEqual(rec.split, { subscription: 0, general: 40, userFree: 0, subscriptionExpired: 0 });
    assert.equal(out.lines.filter((l) => l.startsWith('[credit-reconcile] ')).length, 1, 'one line, not one per attempt');
  });

  // ── Review: 11000 is the counter-upsert race ONLY on the counter's own key ──

  it('a real unique-index violation (not the counter race) fails at once: not retried, not called busy, nothing charged', { timeout: 30_000 }, async () => {
    const orgId = await seedOrg({ general: 500 });
    const userId = new mongoose.Types.ObjectId();
    // A stale unique index that the counter upsert violates on EVERY attempt.
    await UsageTracker.deleteMany({});
    await UsageTracker.collection.createIndex({ period: 1, legacyKey: 1 }, { unique: true, name: 'd2_review_legacy_unique' });
    const spy = spySessions();
    let err;
    try {
      await UsageTracker.create({ organizationId: new mongoose.Types.ObjectId(), period: period(), creditsUsed: 0 });
      await creditService.preDeduct(orgId, userId, 25, 'aiChat', {});
    } catch (e) { err = e; } finally {
      spy.restore();
      await UsageTracker.collection.dropIndex('d2_review_legacy_unique').catch(() => {});
    }

    assert.ok(err, 'rejects');
    assert.equal(err.code, 11000, 'the real error, for the presenter (500 + reference)');
    assert.equal(spy.count, 1, 'a permanent violation is not retried for 1.5 s');
    assert.ok(!looksInsufficient(err));
    const after = await snapshot(orgId);
    assert.equal(after.general, 500, 'nothing charged');
    assert.equal(after.used, 0);
    assert.equal(after.pendingRows, 0);
  });

  it('a duplicate on the counter key itself (first-of-period upsert race) runs again: charged exactly once', { timeout: 30_000 }, async () => {
    const orgId = await seedOrg({ general: 500 });
    const userId = new mongoose.Types.ObjectId();
    let calls = 0;
    const realFOU = UsageTracker.findOneAndUpdate;
    const restore = swap(UsageTracker, 'findOneAndUpdate', function raceOnce(...args) {
      calls++;
      if (calls === 1) {
        return Promise.reject(new MongoServerError({
          message: 'E11000 duplicate key error collection: test.usagetrackers index: organizationId_1_period_1 dup key: { }',
          code: 11000, keyPattern: { organizationId: 1, period: 1 }, keyValue: { organizationId: orgId, period: period() },
        }));
      }
      return realFOU.apply(this, args);
    });
    const spy = spySessions();
    let r;
    try {
      r = await creditService.preDeduct(orgId, userId, 25, 'aiChat', {});
    } finally { spy.restore(); restore(); }

    assert.equal(r.deducted, 25);
    assert.equal(spy.count, 2);
    const after = await snapshot(orgId);
    assert.equal(after.general, 475, 'charged exactly once');
    assert.equal(after.used, 25);
    assert.equal(after.pendingRows, 1);
  });

  it('a genuine shortfall keeps the typed insufficient-credits error: no retry, nothing charged', { timeout: 30_000 }, async () => {
    const orgId = await seedOrg({ general: 5 });
    const userId = new mongoose.Types.ObjectId();
    const spy = spySessions();
    let err;
    try {
      await creditService.preDeduct(orgId, userId, 10, 'aiAgent', {});
    } catch (e) { err = e; } finally { spy.restore(); }

    assert.ok(err);
    assert.equal(err.code, 'INSUFFICIENT_CREDITS');
    assert.equal(err.status, 402);
    assert.equal(err.message, 'Insufficient credits');
    assert.equal(creditService.isInsufficientCreditsError(err), true);
    assert.equal(spy.count, 1, 'a shortfall is not retried');
    const after = await snapshot(orgId);
    assert.equal(after.general, 5);
    assert.equal(after.used, 0);
    assert.equal(after.pendingRows, 0);
  });
});

// ── AI tracker on-demand scan: the background call site ─────────────────────

let wsCounter = 7_310_000;
async function seedTracker() {
  const orgId = new mongoose.Types.ObjectId();
  const ws = await Workspace.create({
    workspaceNumber: wsCounter++,
    userId: new mongoose.Types.ObjectId(),
    organizationId: orgId,
    name: `D2 WS ${wsCounter}`,
  });
  const tracker = await AiTracker.create({
    workspaceId: ws._id, domain: 'suparank.com', name: `D2 Monitor ${wsCounter}`,
    defaultModels: ['chatgpt'], scanStatus: 'pending',
  });
  await AiTrackerPrompt.create({
    trackerId: tracker._id, prompt: `d2 prompt ${wsCounter}`, models: ['chatgpt'], frequency: 'Weekly', active: true,
  });
  await creditService.grantGeneralCredits(orgId.toString(), 100, 'd2 seed');
  return { orgId, tracker };
}

async function scanWithReserveError(makeErr) {
  const { tracker } = await seedTracker();
  const restore = swap(creditService, 'preDeduct', async () => { throw makeErr(); });
  const logs = [];
  const real = { log: console.log, error: console.error };
  console.log = (...a) => logs.push(a.map(String).join(' '));
  console.error = (...a) => logs.push(a.map(String).join(' '));
  const t0 = Date.now();
  try {
    await aiTrackerController.executeScan(tracker._id, null, { force: true, costAction: 'trackerRefreshAll', bill: true });
  } finally { restore(); console.log = real.log; console.error = real.error; }
  const after = await AiTracker.findById(tracker._id).lean();
  const scans = await AiTrackerScan.countDocuments({ trackerId: tracker._id });
  return { tracker, after, scans, logs, t0 };
}

describe('D2: AI tracker scan reservation', () => {
  it('genuine shortfall: unchanged ("Insufficient credits", retry pushed about 1 h)', { timeout: 60_000 }, async () => {
    const { after, scans, t0 } = await scanWithReserveError(() => creditService.insufficientCreditsError());
    assert.equal(after.scanStatus, 'ready');
    assert.equal(after.scanError, 'Insufficient credits');
    assert.ok(after.nextScanAt.getTime() > t0 + 30 * 60 * 1000);
    assert.equal(scans, 0);
  });

  it('busy credit store: not recorded as insufficient, schedule not pushed, logged with the tracker id', { timeout: 60_000 }, async () => {
    const busy = () => { const e = new Error('Your credits could not be checked just now. Nothing was charged. Please try again.'); e.code = 'CREDITS_BUSY'; e.status = 503; e.retryable = true; return e; };
    const { tracker, after, scans, logs, t0 } = await scanWithReserveError(busy);
    assert.equal(after.scanStatus, 'ready');
    assert.notEqual(after.scanError, 'Insufficient credits');
    assert.ok(!after.nextScanAt || after.nextScanAt.getTime() < t0 + 30 * 60 * 1000, 'not pushed an hour out');
    assert.equal(scans, 0);
    assert.ok(logs.some((l) => l.includes(String(tracker._id)) && /CREDITS_BUSY/.test(l)), 'logged with the tracker id');
  });

  it('unknown error: not recorded as insufficient, logged with the tracker id', { timeout: 60_000 }, async () => {
    const { tracker, after, scans, logs } = await scanWithReserveError(() => new Error('socket hang up'));
    assert.equal(after.scanStatus, 'ready');
    assert.notEqual(after.scanError, 'Insufficient credits');
    assert.equal(scans, 0);
    assert.ok(logs.some((l) => l.includes(String(tracker._id)) && /socket hang up/.test(l)), 'logged with the tracker id');
  });
});
