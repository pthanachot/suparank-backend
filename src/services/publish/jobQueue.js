/**
 * The durable publish job queue (pub/SPEC.md D14), on the PublishJob
 * collection. Patterned on the sitemap crawl queue (claim + run-id fencing +
 * heartbeat + per-minute sweep + boot recovery) with the newsletter rule for
 * work that is not safe to repeat: a run that may have written to the site
 * and then stopped is never run again on its own.
 *
 *   claim      findOneAndUpdate(queued, runAt <= now) -> running, a fresh
 *              runId, attempts + 1. The partial unique index on
 *              { connectionId } where running = true lets only one job per
 *              site run at a time, across replicas; jobs of a busy site wait.
 *   heartbeat  every 15 s while running (fenced on runId); a run whose
 *              heartbeat stops matching lost the job and stops before its
 *              next site write (markRemoteWrite is fenced too).
 *   finish     every final write is fenced on { _id, runId, state: running },
 *              so a run that was swept or canceled can never overwrite the
 *              newer state ("say nothing"). Such a lost run calls onLost, so
 *              the service can undo what the run wrote after its cancel.
 *   stale      a running job without a heartbeat for 2 minutes: requeued when
 *              remoteWriteStarted is false, else failed PUBLISH_INTERRUPTED
 *              (never a blind re-POST; the person retries, and a retry looks
 *              the post up first).
 *   retry      PUBLISH_SITE_UNREACHABLE, PUBLISH_UPSTREAM, PUBLISH_RATE_LIMITED
 *              are retried up to 3 attempts, after 1 minute then 5 minutes
 *              (or the provider's Retry-After when longer). An attempt that may
 *              have written makes the next one look the post up first, and
 *              stores when it ended (options.wroteUntil): a post made later
 *              is not from this send.
 *
 * kick() runs a tick right after an enqueue (setImmediate); the per-minute
 * cron calls tick(); recoverOnBoot() sweeps once at startup. One tick at a
 * time per process (a second call joins the running one and asks for one
 * more pass). Kill switch: PUBLISH_JOBS_ENABLED=false.
 *
 * phase: 'send' | 'send_draft' | 'go_live' is what a claimed job runs (the
 * control phase). While it runs, the runner may show its progress there too
 * (q.setPhase: render, lookup, images, send, seo, verify), so the editor's
 * dialog can follow it. A go-live run never changes its phase, and a job
 * that goes back to the queue (retry, stale sweep) gets its control phase
 * back.
 *
 * Test seams: __setTestDeps({ now, runner, onFailed, onLost, enabled,
 * autoKick, heartbeatMs, staleMs, concurrency }).
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const PublishJob = require('../../models/PublishJob');
const { PublishError, CODES, isPublishError, userMessage, scrubSecrets, INTERNAL_CODE, INTERNAL_MESSAGE } = require('./errors');

const HEARTBEAT_MS = 15 * 1000;
const STALE_MS = 2 * 60 * 1000;
const BACKOFF_MS = [60 * 1000, 5 * 60 * 1000];
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;
const CONCURRENCY = 3;
const MAX_JOBS_PER_PASS = 30;
const MAX_STEPS = PublishJob.MAX_STEPS || 40;
const CLAIM_RACE_RETRIES = 5;

const defaultDeps = {
  now: () => Date.now(),
  runner: (job, q) => require('./publishService').runJob(job, q),
  onFailed: (job, err, info) => require('./publishService').onJobFailed(job, err, info),
  onLost: (job) => require('./publishService').onJobLost(job),
  enabled: () => process.env.PUBLISH_JOBS_ENABLED !== 'false',
  autoKick: true,
  heartbeatMs: HEARTBEAT_MS,
  staleMs: STALE_MS,
  concurrency: CONCURRENCY,
};
let deps = { ...defaultDeps };

class LostRunError extends Error {
  constructor() {
    super('the publish run no longer owns its job');
    this.name = 'LostRunError';
    this.lostRun = true;
  }
}

const EMPTY_ERROR = { code: null, message: null, retryable: null, providerStatus: null };

function stepEntry(step, note, ok = true, ms = null, at = deps.now()) {
  return {
    at: new Date(at),
    step: String(step || 'step').slice(0, 60),
    ok: ok !== false,
    ms: Number.isFinite(ms) ? Math.round(ms) : null,
    note: note == null ? null : scrubSecrets(String(note)).slice(0, 300),
  };
}

function pushSteps(steps) {
  return steps.length ? { steps: { $each: steps, $slice: -MAX_STEPS } } : null;
}

function withPush(update, steps) {
  const push = pushSteps(steps);
  if (push) update.$push = push;
  return update;
}

/** Any thrown value as a PublishError; unknown errors are logged without payloads. */
function asPublishError(err) {
  if (isPublishError(err)) return err;
  console.error(`[publish] job failed unexpectedly: ${scrubSecrets((err && err.message) || String(err)).slice(0, 300)}`);
  return new PublishError(INTERNAL_CODE, INTERNAL_MESSAGE, { status: 500, retryable: false });
}

/**
 * The job options a write marker sets: what a create is about to send
 * ({ slug, title }), so a later lookup finds that post even after the article
 * changed. Null when there is nothing to set.
 */
function sentFields(sent) {
  if (!sent || typeof sent !== 'object') return null;
  const out = {};
  if (typeof sent.slug === 'string' && sent.slug) out['options.sentSlug'] = sent.slug.slice(0, 200);
  if (typeof sent.title === 'string' && sent.title) out['options.sentTitle'] = sent.title.slice(0, 500);
  return Object.keys(out).length ? out : null;
}

/** The phase a requeued job runs next (progress phases are only shown while running). */
function controlPhase(job) {
  if (job && job.phase === 'go_live') return 'go_live';
  return job && job.mode === 'schedule' ? 'send_draft' : 'send';
}

function staleOr(cutoff) {
  return [
    { heartbeatAt: { $lt: cutoff } },
    { heartbeatAt: null, claimedAt: { $lt: cutoff } },
    { heartbeatAt: null, claimedAt: null },
  ];
}

async function safeOnFailed(job, err, info) {
  try {
    await deps.onFailed(job, err, info);
  } catch (e) {
    console.error(`[publish] failure hook failed: ${scrubSecrets(e && e.message)}`);
  }
}

/** A run lost its job (canceled or swept while it ran): the service tidies what the run wrote after. */
async function safeOnLost(job) {
  try {
    await deps.onLost(job);
  } catch (e) {
    console.error(`[publish] lost run hook failed: ${scrubSecrets(e && e.message)}`);
  }
}

// ─── claim ────────────────────────────────────────────────────────────────

/**
 * Claims the next due job whose site has no running job. Resolves the
 * claimed job (lean, state running, with its runId) or null.
 */
async function claimNext() {
  for (let i = 0; i < CLAIM_RACE_RETRIES; i += 1) {
    const now = new Date(deps.now());
    const busy = await PublishJob.distinct('connectionId', { state: 'running' });
    const filter = { state: 'queued', runAt: { $lte: now } };
    if (busy.length) filter.connectionId = { $nin: busy };
    try {
      return await PublishJob.findOneAndUpdate(
        filter,
        {
          $set: { state: 'running', runId: crypto.randomUUID(), claimedAt: now, heartbeatAt: now, startedAt: now, remoteWriteStarted: false },
          $inc: { attempts: 1 },
        },
        { sort: { runAt: 1, _id: 1 }, new: true },
      ).lean();
    } catch (err) {
      // Another replica started a job of the same site at the same moment:
      // read the busy sites again.
      if (err && err.code === 11000) continue;
      throw err;
    }
  }
  return null;
}

// ─── run one claimed job ──────────────────────────────────────────────────

async function finishSuccess(job, own, outcome, steps) {
  const now = new Date(deps.now());
  const r = (outcome && outcome.result) || {};
  const result = {
    remoteId: r.remoteId == null ? null : String(r.remoteId),
    url: r.url || null,
    editUrl: r.editUrl || null,
    remoteStatus: r.remoteStatus || null,
    warnings: Array.isArray(r.warnings) ? r.warnings.slice(0, 10).map((w) => String(w).slice(0, 300)) : [],
  };
  const $set = { result, error: EMPTY_ERROR };
  if (outcome && outcome.recordId) $set.recordId = outcome.recordId;
  if (outcome && outcome.requeue) {
    // The next phase (schedule go-live) gets its own attempts.
    Object.assign($set, {
      state: 'queued',
      phase: outcome.requeue.phase,
      runAt: outcome.requeue.runAt ? new Date(outcome.requeue.runAt) : now,
      runId: null,
      claimedAt: null,
      heartbeatAt: null,
      attempts: 0,
      remoteWriteStarted: false,
    });
    steps.push(stepEntry('requeued', `Next: ${outcome.requeue.phase}`));
    const res = await PublishJob.updateOne(own, withPush({ $set }, steps));
    return res.matchedCount ? 'requeued' : 'lost';
  }
  Object.assign($set, { state: 'succeeded', finishedAt: now, heartbeatAt: now });
  steps.push(stepEntry('done', null));
  const res = await PublishJob.updateOne(own, withPush({ $set }, steps));
  return res.matchedCount ? 'succeeded' : 'lost';
}

async function finishFailure(job, own, failure, steps, wroteRemote) {
  const err = asPublishError(failure);
  const nowMs = deps.now();
  const attempts = job.attempts || 1;
  const max = job.maxAttempts || 3;
  const retry = err.retryable === true && attempts < max;
  const error = {
    code: err.code,
    message: scrubSecrets(String(err.message || userMessage(err.code))).slice(0, 300),
    retryable: err.retryable === true,
    providerStatus: Number.isInteger(err.providerStatus) ? err.providerStatus : null,
  };
  steps.push(stepEntry('failed', `${err.code}${retry ? ' (will retry)' : ''}`, false));
  // This attempt may have written to the site, up to now: a later lookup
  // takes posts made until then as possibly ours (options.wroteUntil).
  const wrote = wroteRemote ? { 'options.wroteUntil': new Date(nowMs).toISOString() } : {};
  if (retry) {
    const backoff = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
    const asked = err.retryAfter ? Math.min(err.retryAfter * 1000, MAX_RETRY_AFTER_MS) : 0;
    const runAt = new Date(nowMs + Math.max(backoff, asked));
    const $set = {
      state: 'queued', runAt, runId: null, claimedAt: null, heartbeatAt: null, remoteWriteStarted: false, error,
      // Its control phase back (a progress phase is only shown while it runs).
      phase: controlPhase(job),
      ...wrote,
    };
    // This attempt may have written to the site: the next one looks first.
    if (wroteRemote) $set['options.lookupFirst'] = true;
    const res = await PublishJob.updateOne(own, withPush({ $set }, steps));
    if (!res.matchedCount) return 'lost';
    await safeOnFailed(job, err, { final: false, retryAt: runAt });
    return 'retry';
  }
  const res = await PublishJob.updateOne(own, withPush({ $set: { state: 'failed', finishedAt: new Date(nowMs), error, ...wrote } }, steps));
  if (!res.matchedCount) return 'lost';
  await safeOnFailed({ ...job, remoteWriteStarted: wroteRemote || job.remoteWriteStarted }, err, { final: true });
  return 'failed';
}

/** Runs one claimed job and writes its outcome (fenced). Resolves the outcome word. */
async function execute(job) {
  const own = { _id: job._id, runId: job.runId, state: 'running' };
  const pending = [];
  let lost = false;
  let wroteRemote = false;
  let shownPhase = job.phase || null;
  // Progress writes go out one after another (never out of order) and are
  // fenced like every other write of this run.
  let phaseWrites = Promise.resolve();
  const takeSteps = () => pending.splice(0, pending.length);

  const beat = setInterval(() => {
    const steps = takeSteps();
    PublishJob.updateOne(own, withPush({ $set: { heartbeatAt: new Date(deps.now()) } }, steps))
      .then((r) => { if (!r.matchedCount) lost = true; })
      .catch(() => { pending.unshift(...steps); });
  }, deps.heartbeatMs);
  if (beat.unref) beat.unref();

  const q = {
    runId: job.runId,
    attempt: job.attempts,
    log(step, note, ok = true, ms = null) {
      pending.push(stepEntry(step, note, ok, ms));
      if (pending.length > MAX_STEPS) pending.splice(0, pending.length - MAX_STEPS);
    },
    /**
     * Fenced: throws (and the run stops) when this run no longer owns the
     * job. `sent` ({ slug, title }) is what a create is about to send: it is
     * stored on the job (options.sentSlug / sentTitle) before every create.
     */
    async markRemoteWrite(sent = null) {
      const fields = sentFields(sent);
      if (wroteRemote && !fields) return;
      if (lost) throw new LostRunError();
      const r = await PublishJob.updateOne(own, { $set: { remoteWriteStarted: true, heartbeatAt: new Date(deps.now()), ...fields } });
      if (!r.matchedCount) {
        lost = true;
        throw new LostRunError();
      }
      wroteRemote = true;
    },
    /**
     * Shows what the run is doing now (job.phase) for the progress list.
     * Best effort and never awaited by the caller; a go-live run keeps its
     * phase (the queue routes on it).
     */
    setPhase(phase) {
      const next = typeof phase === 'string' ? phase.trim().slice(0, 40) : '';
      if (!next || next === shownPhase || lost || job.phase === 'go_live' || next === 'go_live') return;
      shownPhase = next;
      phaseWrites = phaseWrites
        .then(() => PublishJob.updateOne(own, { $set: { phase: next } }))
        .then((r) => { if (r && !r.matchedCount) lost = true; })
        .catch(() => {});
    },
    isLost: () => lost,
  };

  q.log('start', `attempt ${job.attempts || 1}${job.phase ? `, ${job.phase}` : ''}`);
  let outcome;
  let failure = null;
  try {
    outcome = await deps.runner(job, q);
  } catch (err) {
    failure = err;
  } finally {
    clearInterval(beat);
  }
  // A late progress write must never land after the final state.
  await phaseWrites;
  let word;
  if (failure && failure.lostRun) {
    word = 'lost';
  } else {
    try {
      word = failure
        ? await finishFailure(job, own, failure, takeSteps(), wroteRemote)
        : await finishSuccess(job, own, outcome, takeSteps());
    } catch (err) {
      // The outcome could not be saved; the stale sweep settles the job.
      console.error(`[publish] saving a job outcome failed: ${scrubSecrets(err && err.message)}`);
      return 'unsaved';
    }
  }
  // Writes the run made after it lost the job (a schedule marked after its
  // cancel) are undone by the service; the run's own outcome is not saved.
  if (word === 'lost') await safeOnLost(job);
  return word;
}

// ─── sweep ────────────────────────────────────────────────────────────────

/**
 * Running jobs whose heartbeat stopped for 2 minutes. Each update is fenced
 * on the run id it read and on the staleness, so a run that came back to
 * life is left alone. Resolves { requeued, failed }. Never throws.
 */
async function sweepStale() {
  const out = { requeued: 0, failed: 0 };
  try {
    const nowMs = deps.now();
    const cutoff = new Date(nowMs - deps.staleMs);
    const stale = await PublishJob.find({ state: 'running', $or: staleOr(cutoff) }).lean();
    for (const job of stale) {
      const own = { _id: job._id, state: 'running', runId: job.runId == null ? null : job.runId, $or: staleOr(cutoff) };
      const outOfAttempts = (job.attempts || 0) >= (job.maxAttempts || 3);
      if (!job.remoteWriteStarted && !outOfAttempts) {
        const r = await PublishJob.updateOne(own, {
          $set: { state: 'queued', runAt: new Date(nowMs), runId: null, claimedAt: null, heartbeatAt: null, phase: controlPhase(job) },
          $push: pushSteps([stepEntry('requeued', 'The run stopped before it wrote to the site. It starts again.', false)]),
        });
        if (r.modifiedCount) out.requeued += 1;
        continue;
      }
      const err = new PublishError(CODES.INTERRUPTED);
      const r = await PublishJob.updateOne(own, {
        $set: {
          state: 'failed',
          finishedAt: new Date(nowMs),
          error: { code: err.code, message: err.message, retryable: false, providerStatus: null },
          // A stopped run that started a site write wrote nothing after now
          // (see finishFailure, options.wroteUntil).
          ...(job.remoteWriteStarted ? { 'options.wroteUntil': new Date(nowMs).toISOString() } : {}),
        },
        $push: pushSteps([stepEntry('interrupted', 'The run stopped and may have written to the site. It is not repeated.', false)]),
      });
      if (r.modifiedCount) {
        out.failed += 1;
        await safeOnFailed(job, err, { final: true });
      }
    }
  } catch (err) {
    console.error(`[publish] stale job sweep failed: ${scrubSecrets(err && err.message)}`);
  }
  return out;
}

// ─── tick, kick, boot ─────────────────────────────────────────────────────

/** Claims and runs due jobs, up to `concurrency` at once, until none is claimable. */
async function drain(totals) {
  const running = new Set();
  let claimed = 0;
  for (;;) {
    while (running.size < deps.concurrency && claimed < MAX_JOBS_PER_PASS) {
      let job;
      try {
        job = await claimNext();
      } catch (err) {
        console.error(`[publish] claiming a job failed: ${scrubSecrets(err && err.message)}`);
        job = null;
      }
      if (!job) break;
      claimed += 1;
      totals.claimed += 1;
      const p = execute(job)
        .then((word) => { totals[word] = (totals[word] || 0) + 1; })
        .catch((err) => console.error(`[publish] job run failed: ${scrubSecrets(err && err.message)}`))
        .finally(() => running.delete(p));
      running.add(p);
    }
    if (!running.size) return;
    // A finished job may free its site for the next queued job of that site.
    await Promise.race(running);
    if (claimed >= MAX_JOBS_PER_PASS) {
      await Promise.all(running);
      return;
    }
  }
}

let current = null;
let again = false;

/**
 * One pass of the queue: sweep stale runs, then run every due job.
 * Resolves the pass totals ({ claimed, succeeded, failed, retry, requeued,
 * lost, swept }) once all claimed jobs finished. Never rejects.
 */
function tick() {
  if (!deps.enabled()) return Promise.resolve({ skipped: 'disabled' });
  if (mongoose.connection.readyState !== 1) return Promise.resolve({ skipped: 'db' });
  if (current) {
    again = true;
    return current;
  }
  current = (async () => {
    const totals = { claimed: 0, swept: null };
    try {
      do {
        again = false;
        totals.swept = await sweepStale();
        await drain(totals);
      } while (again);
    } catch (err) {
      console.error(`[publish] queue tick failed: ${scrubSecrets(err && err.message)}`);
    } finally {
      current = null;
    }
    return totals;
  })();
  return current;
}

/** Right after an enqueue: run the queue without waiting for the cron minute. */
function kick() {
  if (!deps.autoKick || !deps.enabled()) return;
  setImmediate(() => { tick(); });
}

/** Startup: settle runs the previous process left, then run what is due. */
async function recoverOnBoot() {
  if (!deps.enabled()) return { skipped: 'disabled', requeued: 0, failed: 0 };
  const swept = await sweepStale();
  kick();
  return swept;
}

function __setTestDeps(overrides = {}) { deps = { ...deps, ...overrides }; }
function __resetTestDeps() { deps = { ...defaultDeps }; }

module.exports = {
  tick,
  kick,
  recoverOnBoot,
  sweepStale,
  claimNext,
  execute,
  LostRunError,
  HEARTBEAT_MS,
  STALE_MS,
  BACKOFF_MS,
  __setTestDeps,
  __resetTestDeps,
};
