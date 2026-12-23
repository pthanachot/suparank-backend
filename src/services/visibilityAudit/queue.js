'use strict';

/**
 * AI Audits: which audit runs when, and what happens when one stops
 * (maps/job-model.md 9.4, 9.5, 9.7). The row in MongoDB is the job, so a
 * restart loses nothing.
 *
 *   queued --claim--> running --done write (pipeline.js)--> done
 *     ^                  |
 *     +---- again -------+---- failed (allowance given back)
 *
 * The rule everything rests on: a claim puts a new `runToken` on the row, and
 * every later write asks for { _id, runToken, status: 'running' }. Whoever
 * ends or takes over a run changes that, so the old worker's next write
 * matches nothing and it stops. A failed run is WRITTEN first and only the
 * writer that matched gives the allowance back: a report that was delivered
 * after all is never refunded.
 *
 * A row with `follows` is never claimed. It waits for the audit of the same
 * business that runs already and gets a copy of its report (endFollowers).
 *
 * Who goes first: a visitor who is watching (priority 0) before the agency's
 * own audits (1) before a batch (2). Visitors always have one free place. When
 * they hold all places but one, that one goes to an agency audit first, so a
 * stream of visitors does not hold the agencies up for good. Inside a group the organization with the fewest running audits goes first,
 * so a batch of 25 does not hold up anybody else. The counts are read before
 * the claim, so with several servers one audit more than the limit can run
 * for a while.
 */

const crypto = require('node:crypto');
const mongoose = require('mongoose');
const Organization = require('../../models/Organization');
const VisibilityAudit = require('../../models/VisibilityAudit');
const VisibilityAuditLead = require('../../models/VisibilityAuditLead');
const allowance = require('./allowance');
const config = require('./config');
const events = require('./events');
const leadState = require('./leadState');
const pipeline = require('./pipeline');

const LOG = '[visibility-audit]';
const RETRY_AFTER_MS = [15 * 1000, 60 * 1000];
const SWEEP_LIMIT = 50;
const STOP_WAIT_MS = 5000;
/** Waited this long without a start (audits switched off): ended, the funding goes back. */
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;
/** Nobody can open the links of these organizations (D11), so nothing runs for them. */
const BLOCKED_LIFECYCLE = ['suspending', 'suspended', 'restoring', 'purging'];

/** What the agency reads when an audit did not finish. */
const FAILURES = {
  TOO_FEW_ANSWERS: 'Too few AI answers came back for an honest report.',
  NO_SCORE: 'Too few AI answers came back for a score.',
  ANALYSIS_FAILED: 'The AI answers came back, but they could not be read.',
  INTERRUPTED: 'The audit was interrupted and could not be finished.',
  ORG_INACTIVE: 'The account was not active, so the audit did not run.',
  REMOVED: 'The business asked not to be contacted, so the audit did not run.',
  WAITED_TOO_LONG: 'The audit waited for more than a day, so it was stopped.',
  INTERNAL: 'Something went wrong on our side.',
};

const defaults = {
  run: (audit, job) => pipeline.run(audit, job),
  release: (id) => allowance.release(id),
  onFailed: (audit) => events.onFailed(audit),
  timings: { ...config.JOB, retryAfterMs: RETRY_AFTER_MS },
};
let deps = { ...defaults };

const codedError = (code) => Object.assign(new Error(code), { code });

/** The audits this process runs: id -> { runToken, priority, lost, promise }. */
const running = new Map();
const timers = new Set();
let stopping = false;
let pumping = null;
let pumpAgain = false;

const ready = () => mongoose.connection.readyState === 1;

// ─── Claim ──────────────────────────────────────────────────────────────────

/** Running audits per organization, visitors and agency runs apart. */
async function countRunning() {
  const rows = await VisibilityAudit.aggregate([
    { $match: { status: 'running' } },
    { $group: { _id: { org: '$organizationId', visitor: { $eq: ['$priority', 0] } }, n: { $sum: 1 } } },
  ]);
  return (visitor) => rows.filter((r) => r._id.visitor === visitor).map((r) => ({ org: r._id.org, n: r.n }));
}

/** The next audit, marked as ours, or null. */
async function claimNext() {
  // A switch that is off or missing keys: everything keeps its place.
  if (stopping || !ready() || !config.available()) return null;
  const size = config.concurrentAudits();
  if (running.size >= size) return null;
  const agencyRuns = [...running.values()].filter((r) => r.priority > 0).length;
  const lanes = [{ visitor: true, priority: 0 }];
  if (agencyRuns < Math.max(1, size - 1)) lanes.push({ visitor: false, priority: { $gt: 0 } });
  // The last free place, and no agency audit runs: theirs first.
  if (size > 1 && agencyRuns === 0 && running.size >= size - 1) lanes.reverse();

  const counts = await countRunning();
  const now = new Date();
  for (const { visitor, priority } of lanes) {
    const busy = counts(visitor);
    const levels = busy.length ? config.auditsPerOrg() : 1;
    for (let level = 1; level <= levels; level += 1) {
      const audit = await VisibilityAudit.findOneAndUpdate(
        {
          status: 'queued',
          priority,
          runAt: { $lte: now },
          follows: null,
          organizationId: { $nin: busy.filter((b) => b.n >= level).map((b) => b.org) },
        },
        {
          $set: { status: 'running', runToken: crypto.randomUUID(), claimedAt: now, heartbeatAt: now },
          $inc: { attempts: 1 },
        },
        { sort: { priority: 1, runAt: 1, _id: 1 }, new: true },
      ).lean();
      if (audit) return audit;
    }
  }
  return null;
}

// ─── The end of a run that made no report ───────────────────────────────────

// A second try asks only the cells that failed. A third would find the same.
const mayAskAgain = (audit) => audit.attempts < Math.min(2, deps.timings.maxAttempts);
// Counted from the first start: waiting for a free place costs no try.
const isYoung = (startedAt, now) => !startedAt || now.getTime() - new Date(startedAt).getTime() < deps.timings.maxAgeMs;

/** Try again later, or is this the end? */
function mayRetry(audit, err, now) {
  if (err.final || err.code === 'ORG_INACTIVE' || err.code === 'REMOVED') return false;
  // The run asked job.mayAskAgain first. It has a report to deliver, so it must not fail here.
  if (err.code === 'NO_SCORE') return true;
  if (err.code === 'TOO_FEW_ANSWERS' ? !mayAskAgain(audit) : audit.attempts >= deps.timings.maxAttempts) return false;
  return isYoung(audit.startedAt, now);
}

/**
 * Put a claimed audit back in the queue or fail it.
 * @param {object} audit needs _id, runToken, attempts, startedAt, leadId
 * @param {Error & { code?: string, final?: boolean }} err
 * @param {object} [also] more conditions for the write (the sweep: still stale)
 * @returns {Promise<'requeued'|'failed'|'lost'>} lost: it was not ours any more
 */
async function endRun(audit, err, { also = {}, delay = true } = {}) {
  const now = new Date();
  const code = FAILURES[err.code] ? err.code : 'INTERNAL';
  const mine = { _id: audit._id, runToken: audit.runToken, status: 'running', ...also };
  const error = { code, message: FAILURES[code] };
  const off = { runToken: null, heartbeatAt: null, error };

  if (mayRetry(audit, err, now)) {
    const waits = deps.timings.retryAfterMs;
    const wait = delay ? waits[Math.min(audit.attempts, waits.length) - 1] || 0 : 0;
    const r = await VisibilityAudit.updateOne(mine, { $set: { ...off, status: 'queued', claimedAt: null, runAt: new Date(now.getTime() + wait) } });
    if (!r.matchedCount) return 'lost';
    kickIn(wait);
    return 'requeued';
  }

  return (await fail(mine, code, now)) ? 'failed' : 'lost';
}

/**
 * The end without a report: the row first, then everything that follows it.
 * Each of these has a safety net that runs every minute.
 * @param {object} which the row, with what must still be true about it
 * @returns {Promise<boolean>} false: it was not like that any more
 */
async function fail(which, code, now = new Date()) {
  const set = { status: 'failed', active: false, finishedAt: now, runToken: null, heartbeatAt: null, error: { code, message: FAILURES[code] } };
  // "Open the lead and run it again" is wrong here, and events.onRemoved tells the agency.
  if (code === 'REMOVED') set.notifiedAt = now;
  const failed = await VisibilityAudit.findOneAndUpdate(which, { $set: set }, { new: true }).select('-answers -site').lean();
  if (!failed) return false;
  try { await deps.release(failed._id); } catch (e) { console.error(`${LOG} could not give the allowance back for audit ${failed._id}:`, e.message); }
  try { await leadState.failed(failed); } catch (e) { console.error(`${LOG} could not update the lead of audit ${failed._id}:`, e.message); }
  if (code !== 'REMOVED') deps.onFailed(failed);
  await endFollowers(failed._id);
  return true;
}

/** End audits that nobody has started yet. Answers how many. */
async function cancelQueued(filter, code) {
  const rows = await VisibilityAudit.find({ ...filter, active: true, status: 'queued' }).select('_id').limit(SWEEP_LIMIT).lean();
  let ended = 0;
  for (const { _id } of rows) if (await fail({ _id, status: 'queued' }, code)) ended += 1;
  return ended;
}

/**
 * Give the audits that wait for this one its report, or end them with it.
 * Nothing happens while it is still open. Never throws: the sweep does it again.
 */
async function endFollowers(leaderId) {
  try {
    const rows = await VisibilityAudit.find({ follows: leaderId, active: true }).select('_id').lean();
    if (!rows.length) return;
    const leader = await VisibilityAudit.findById(leaderId).lean();
    if (leader && leader.active) return;
    for (const { _id } of rows) {
      if (!leader || leader.status !== 'done') {
        await fail({ _id, active: true }, (leader && leader.error && FAILURES[leader.error.code] && leader.error.code) || 'INTERNAL');
        continue;
      }
      const done = await VisibilityAudit.findOneAndUpdate({ _id, active: true }, { $set: pipeline.copyOf(leader) }, { new: true }).lean();
      if (!done) continue;
      await leadState.done(done);
      events.onDone(done);
    }
  } catch (err) {
    console.error(`${LOG} could not end the audits that wait for ${leaderId}:`, err.message);
  }
}

// ─── One run ────────────────────────────────────────────────────────────────

/**
 * The row is not ours any more. Mostly somebody else has it. It can also be
 * our own report: the database took the done write and only the reply got
 * lost. Then the steps after it are still to do (all safe to repeat).
 */
async function afterLoss(auditId) {
  const audit = await VisibilityAudit.findOne({ _id: auditId, status: 'done' }).select('-answers -site').lean();
  if (!audit) return 'lost';
  await pipeline.afterDone(audit);
  await endFollowers(audit._id);
  return 'done';
}

/** The business said no while the audit waited (D13). */
async function isRemoved(audit) {
  return Boolean(audit.revokedAt) || Boolean(await VisibilityAuditLead.exists({ _id: audit.leadId, doNotContact: true }));
}

/** Run a claimed audit to its end. Never throws. Answers the outcome (for logs and tests). */
async function runClaimed(audit) {
  const { heartbeatMs, maxRunMs } = deps.timings;
  const id = String(audit._id);
  const entry = running.get(id);
  const endsAt = Date.now() + maxRunMs;
  const mine = { _id: audit._id, runToken: audit.runToken, status: 'running' };
  const lose = () => { entry.lost = true; };

  const job = {
    endsAt,
    isStopped: () => entry.lost,
    mayAskAgain: (startedAt) => mayAskAgain(audit) && isYoung(startedAt, new Date()),
    async write(update) {
      if (entry.lost) throw codedError('RUN_LOST');
      const r = await VisibilityAudit.updateOne(mine, { ...update, $set: { heartbeatAt: new Date(), ...update.$set } });
      if (!r.matchedCount) {
        lose();
        throw codedError('RUN_LOST');
      }
    },
  };

  const beat = setInterval(() => {
    if (entry.lost) return;
    VisibilityAudit.updateOne(mine, { $set: { heartbeatAt: new Date() } })
      .then((r) => { if (!r.matchedCount) lose(); }, () => {}); // a missed beat is nothing, eight are
  }, heartbeatMs);
  let deadlineTimer;
  const deadline = new Promise((_, reject) => {
    deadlineTimer = setTimeout(() => reject(codedError('INTERRUPTED')), maxRunMs);
  });

  try {
    const org = await Organization.findById(audit.organizationId).select('lifecycleStatus').lean();
    if (!org || BLOCKED_LIFECYCLE.includes(org.lifecycleStatus)) throw codedError('ORG_INACTIVE');
    if (await isRemoved(audit)) throw codedError('REMOVED');
    await leadState.running(audit);
    await Promise.race([deps.run(audit, job), deadline]);
    await endFollowers(audit._id);
    return 'done';
  } catch (err) {
    try {
      // Taken over, or given back by stop(): whatever went wrong after that is
      // not this audit's fault.
      if (entry.lost || err.code === 'RUN_LOST') return await afterLoss(audit._id);
      // From here on this process writes nothing for the run but its end.
      lose();
      if (!FAILURES[err.code]) console.error(`${LOG} audit ${id} stopped (attempt ${audit.attempts}):`, err.message);
      else console.warn(`${LOG} audit ${id} stopped (attempt ${audit.attempts}): ${err.code}`);
      // startedAt may be from this attempt: read it for the age limit.
      const row = await VisibilityAudit.findById(audit._id).select('startedAt').lean();
      const outcome = await endRun({ ...audit, startedAt: row && row.startedAt }, err);
      return outcome === 'lost' ? await afterLoss(audit._id) : outcome;
    } catch (e) {
      // The heartbeat stops below, so the sweep takes the audit over.
      console.error(`${LOG} could not end audit ${id}:`, e.message);
      return 'error';
    }
  } finally {
    clearInterval(beat);
    clearTimeout(deadlineTimer);
    // Claimed again by this process in the meantime: that entry is not ours.
    if (running.get(id) === entry) running.delete(id);
    kick();
  }
}

// ─── Pump ───────────────────────────────────────────────────────────────────

async function pumpOnce() {
  for (;;) {
    const audit = await claimNext();
    if (!audit) return;
    const entry = { runToken: audit.runToken, priority: audit.priority, lost: false, promise: null };
    running.set(String(audit._id), entry);
    entry.promise = runClaimed(audit);
  }
}

/**
 * Start what may start. One pass at a time in this process; a call during a
 * pass makes it look once more. Does not wait for the audits.
 */
function pump() {
  if (pumping) {
    pumpAgain = true;
    return pumping;
  }
  pumping = (async () => {
    try {
      do {
        pumpAgain = false;
        await pumpOnce();
      } while (pumpAgain);
    } finally {
      pumping = null;
    }
  })();
  return pumping;
}

/** Look for work soon, off the caller's path. Never throws. */
function kick() {
  if (stopping) return;
  setImmediate(() => {
    if (stopping || !ready()) return;
    pump().catch((err) => console.error(`${LOG} queue pump failed:`, err.message));
  });
}

/** The minute job would find a retry too; this keeps its wait short. */
function kickIn(ms) {
  if (stopping) return;
  const timer = setTimeout(() => { timers.delete(timer); kick(); }, ms);
  timer.unref();
  timers.add(timer);
}

// ─── Runs nobody works on ───────────────────────────────────────────────────

/**
 * Audits whose worker is gone: no heartbeat for two minutes (a crash, a
 * process that hangs, a run over its time limit). They go back in the queue
 * with their answers, or fail when it was the last try. Audits that waited for
 * a day without a start fail too. Then what a crash left behind is put right:
 * audits that follow one that ended, and leads.
 * @returns {Promise<{ requeued: number, failed: number }>}
 */
async function sweepStale({ leadsSinceMs } = {}) {
  const stale = { heartbeatAt: { $lt: new Date(Date.now() - deps.timings.staleMs) } };
  const rows = await VisibilityAudit.find({ active: true, status: 'running', ...stale })
    .select('runToken attempts startedAt leadId').limit(SWEEP_LIMIT).lean();
  const out = { requeued: 0, failed: 0 };
  for (const row of rows) {
    try {
      // `stale` again: a heartbeat since the read means it is alive.
      const outcome = await endRun(row, codedError('INTERRUPTED'), { also: stale, delay: false });
      if (outcome === 'lost') continue;
      out[outcome] += 1;
      const entry = running.get(String(row._id));
      if (entry && entry.runToken === row.runToken) entry.lost = true;
    } catch (err) {
      console.error(`${LOG} stale sweep failed for audit ${row._id}:`, err.message);
    }
  }
  if (rows.length) console.warn(`${LOG} stale audits: ${out.requeued} back in the queue, ${out.failed} failed`);
  const late = { priority: { $in: [0, 1, 2] }, runAt: { $lte: new Date(Date.now() - MAX_WAIT_MS) }, follows: null };
  const ended = await cancelQueued(late, 'WAITED_TOO_LONG');
  if (ended) console.warn(`${LOG} ${ended} audit(s) waited for more than a day and were stopped`);
  for (const leaderId of await VisibilityAudit.distinct('follows', { active: true, follows: { $ne: null } })) await endFollowers(leaderId);
  await leadState.repair({ sinceMs: leadsSinceMs });
  return out;
}

/** After the database is up. Audits of other live servers are left alone. */
async function recoverOnBoot() {
  if (stopping || !ready()) return;
  try { await sweepStale({ leadsSinceMs: 48 * 60 * 60 * 1000 }); } finally { kick(); }
}

/**
 * Shutdown: claim nothing more and give our audits back at once, so the next
 * process goes on without waiting for the sweep. A deploy is not the audit's
 * fault, so the try is given back too. At most 5 seconds.
 * @returns {Promise<number>} audits given back
 */
async function stop() {
  stopping = true;
  for (const t of timers) clearTimeout(t);
  timers.clear();
  let limit;
  const late = new Promise((resolve) => { limit = setTimeout(resolve, STOP_WAIT_MS, 0); });
  const work = (async () => {
    if (pumping) await pumping.catch(() => {}); // a claim on its way is ours too
    const tokens = [...running.values()].map((r) => r.runToken);
    for (const r of running.values()) r.lost = true;
    if (!tokens.length) return 0;
    const r = await VisibilityAudit.updateMany(
      { runToken: { $in: tokens }, status: 'running' },
      { $set: { status: 'queued', runToken: null, heartbeatAt: null, claimedAt: null, runAt: new Date() }, $inc: { attempts: -1 } },
    );
    console.log(`${LOG} shutdown: ${r.modifiedCount} audit(s) given back to the queue`);
    return r.modifiedCount;
  })();
  try { return await Promise.race([work, late]); } finally { clearTimeout(limit); }
}

module.exports = {
  kick,
  pump,
  claimNext,
  sweepStale,
  recoverOnBoot,
  cancelQueued,
  endFollowers,
  stop,
  __test: {
    setDeps: (d) => { deps = { ...deps, ...d, timings: { ...deps.timings, ...(d.timings || {}) } }; },
    running,
    /** Wait until nothing runs and nothing is claimed. */
    async idle() {
      for (let i = 0; i < 200; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        if (pumping) await pumping.catch(() => {});
        const work = [...running.values()].map((r) => r.promise);
        if (work.length) await Promise.all(work);
        else if (!pumping) return;
      }
    },
    reset() {
      deps = { ...defaults };
      stopping = false;
      pumpAgain = false;
      running.clear();
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
  },
};
