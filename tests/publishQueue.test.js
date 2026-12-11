/**
 * The publish job queue (pub/SPEC.md D14): claim with run-id fencing, the
 * heartbeat, the stale sweep (requeue before a site write, interrupted after
 * one), retry back-off (1 min, 5 min, Retry-After, 3 attempts), one running
 * job per site, one active job per article and site, the schedule requeue,
 * kick and the kill switch. In-memory MongoDB; the runner is a fake, so no
 * adapter, renderer or network is involved.
 *
 *   node --test tests/publishQueue.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const PublishJob = require('../src/models/PublishJob');
const jobQueue = require('../src/services/publish/jobQueue');
const { PublishError, CODES } = require('../src/services/publish/errors');

const { ObjectId } = mongoose.Types;
const T0 = Date.parse('2026-12-10T10:00:00Z');
let clock = T0;
let runner;
const failures = [];
const lost = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(10);
  }
  return false;
}

const ORG = new ObjectId();
const WS = new ObjectId();
function newJob(over = {}) {
  return PublishJob.create({
    organizationId: ORG,
    workspaceId: WS,
    contentId: new ObjectId(),
    connectionId: new ObjectId(),
    provider: 'wordpress',
    mode: 'draft',
    state: 'queued',
    phase: 'send',
    runAt: new Date(clock),
    ...over,
  });
}
const reload = (job) => PublishJob.findById(job._id).lean();

let ownMongod = null;
before(async () => {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] } });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  await connect();
  await PublishJob.init();
}, { timeout: 120000 });

beforeEach(async () => {
  await clear();
  clock = T0;
  failures.length = 0;
  lost.length = 0;
  runner = async () => ({ result: { remoteId: '501', remoteStatus: 'draft', warnings: [] } });
  jobQueue.__resetTestDeps();
  jobQueue.__setTestDeps({
    now: () => clock,
    runner: (job, q) => runner(job, q),
    onFailed: async (job, err, info) => { failures.push({ jobId: String(job._id), code: err.code, final: info.final }); },
    onLost: async (job) => { lost.push({ jobId: String(job._id), phase: job.phase, mode: job.mode }); },
    autoKick: false,
    enabled: () => true,
  });
});

after(async () => {
  jobQueue.__resetTestDeps();
  await disconnect();
  if (ownMongod) await ownMongod.stop();
});

// ─── claim and outcome ────────────────────────────────────────────────────

test('claim: a due job runs once with a fresh run id; its outcome and steps are stored', async () => {
  const job = await newJob();
  const seen = [];
  runner = async (j, q) => {
    seen.push({ state: j.state, runId: j.runId, attempts: j.attempts });
    q.log('render', '1 image(s)');
    return { recordId: new ObjectId(), result: { remoteId: '77', url: null, editUrl: 'https://a.test/edit/77', remoteStatus: 'draft', warnings: ['w1'] } };
  };
  const totals = await jobQueue.tick();
  assert.equal(totals.claimed, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].state, 'running');
  assert.ok(seen[0].runId, 'a run id fences the run');
  assert.equal(seen[0].attempts, 1);
  const row = await reload(job);
  assert.equal(row.state, 'succeeded');
  assert.equal(row.active, false, 'no longer active');
  assert.equal(row.running, false);
  assert.equal(row.result.remoteId, '77');
  assert.deepEqual(row.result.warnings, ['w1']);
  assert.ok(row.recordId);
  assert.ok(row.finishedAt);
  assert.deepEqual(row.steps.map((s) => s.step), ['start', 'render', 'done']);
  // A second tick finds nothing.
  assert.equal((await jobQueue.tick()).claimed, 0);
});

test('claim: a job that is not due yet waits for its runAt', async () => {
  const job = await newJob({ runAt: new Date(T0 + 60 * 1000) });
  assert.equal((await jobQueue.tick()).claimed, 0);
  assert.equal((await reload(job)).state, 'queued');
  clock = T0 + 61 * 1000;
  assert.equal((await jobQueue.tick()).claimed, 1);
  assert.equal((await reload(job)).state, 'succeeded');
});

// ─── fencing ──────────────────────────────────────────────────────────────

test('fencing: a run that lost its job writes nothing, and cannot start a site write', async () => {
  // Run 1 claims, then loses the job to a sweep + a new claim (run 2).
  await newJob();
  const claimed = await jobQueue.claimNext();
  assert.ok(claimed && claimed.runId);
  await PublishJob.updateOne({ _id: claimed._id }, { $set: { runId: 'run-2' } });

  runner = async () => ({ result: { remoteId: '1' } });
  assert.equal(await jobQueue.execute(claimed), 'lost');
  let row = await reload(claimed);
  assert.equal(row.state, 'running', 'the newer run still owns it');
  assert.equal(row.runId, 'run-2');

  // markRemoteWrite is fenced too: the stale run stops before writing.
  let wrote = false;
  runner = async (j, q) => {
    await q.markRemoteWrite();
    wrote = true;
    return { result: {} };
  };
  assert.equal(await jobQueue.execute(claimed), 'lost');
  assert.equal(wrote, false, 'no site write after losing the job');
  row = await reload(claimed);
  assert.equal(row.remoteWriteStarted, false);
  assert.equal(failures.length, 0, 'a lost run says nothing');
});

test('fencing: a job canceled while it runs keeps its canceled state', async () => {
  const job = await newJob();
  const gate = deferred();
  runner = async () => { await gate.promise; return { result: { remoteId: '9' } }; };
  const ticking = jobQueue.tick();
  assert.ok(await until(async () => (await reload(job)).state === 'running'));
  await PublishJob.updateOne({ _id: job._id, state: 'running' }, { $set: { state: 'canceled', finishedAt: new Date() } });
  gate.resolve();
  await ticking;
  const row = await reload(job);
  assert.equal(row.state, 'canceled');
  assert.equal(row.result.remoteId, null, 'the late outcome was not written');
});

test('a lost run (its outcome not saved) tells the service once, so it can undo what the run wrote late', async () => {
  const job = await newJob({ mode: 'schedule', phase: 'send_draft', scheduledAt: new Date(T0 + 10 * 60 * 1000) });
  const gate = deferred();
  runner = async (j) => {
    await gate.promise;
    return { requeue: { phase: 'go_live', runAt: j.scheduledAt }, result: { remoteId: '42', remoteStatus: 'scheduled' } };
  };
  const ticking = jobQueue.tick();
  assert.ok(await until(async () => (await reload(job)).state === 'running'));
  await PublishJob.updateOne({ _id: job._id, state: 'running' }, { $set: { state: 'canceled', finishedAt: new Date() } });
  gate.resolve();
  await ticking;
  assert.equal((await reload(job)).state, 'canceled');
  assert.deepEqual(lost, [{ jobId: String(job._id), phase: 'send_draft', mode: 'schedule' }]);
  assert.equal(failures.length, 0);

  // A run that saves its outcome is not "lost".
  await newJob();
  await jobQueue.tick();
  assert.equal(lost.length, 1);
});

// ─── heartbeat ────────────────────────────────────────────────────────────

test('heartbeat: a running job stamps heartbeatAt and flushes its steps while it works', async () => {
  jobQueue.__setTestDeps({ heartbeatMs: 20 });
  const job = await newJob();
  const gate = deferred();
  runner = async (j, q) => {
    q.log('upload', 'media 1 of 3');
    await gate.promise;
    return { result: { remoteId: '5' } };
  };
  const ticking = jobQueue.tick();
  clock = T0 + 30 * 1000;
  const flushed = await until(async () => {
    const row = await reload(job);
    return row.steps.some((s) => s.step === 'upload') && new Date(row.heartbeatAt).getTime() === T0 + 30 * 1000;
  });
  assert.ok(flushed, 'steps and heartbeat written during the run');
  gate.resolve();
  await ticking;
  assert.equal((await reload(job)).state, 'succeeded');
});

// ─── stale sweep ──────────────────────────────────────────────────────────

test('stale sweep: no site write yet -> requeued; a site write started -> failed PUBLISH_INTERRUPTED; live runs untouched', async () => {
  const old = new Date(T0 - 3 * 60 * 1000);
  const fresh = new Date(T0 - 30 * 1000);
  const before = await newJob({ state: 'running', runId: 'r1', heartbeatAt: old, claimedAt: old, attempts: 1 });
  const wrote = await newJob({ state: 'running', runId: 'r2', heartbeatAt: old, claimedAt: old, attempts: 1, remoteWriteStarted: true });
  const live = await newJob({ state: 'running', runId: 'r3', heartbeatAt: fresh, claimedAt: fresh, attempts: 1 });
  const spent = await newJob({ state: 'running', runId: 'r4', heartbeatAt: old, claimedAt: old, attempts: 3 });

  const out = await jobQueue.sweepStale();
  assert.deepEqual(out, { requeued: 1, failed: 2 });

  const a = await reload(before);
  assert.equal(a.state, 'queued');
  assert.equal(a.runId, null);
  assert.equal(a.active, true);
  assert.equal(a.running, false);
  assert.ok(a.steps.some((s) => s.step === 'requeued'));

  const b = await reload(wrote);
  assert.equal(b.state, 'failed');
  assert.equal(b.error.code, CODES.INTERRUPTED);
  assert.equal(b.error.retryable, false, 'never re-sent on its own');
  assert.doesNotMatch(b.error.message, /—/);

  const c = await reload(spent);
  assert.equal(c.state, 'failed', 'out of attempts: not requeued forever');
  assert.equal(c.error.code, CODES.INTERRUPTED);

  assert.equal((await reload(live)).state, 'running', 'a beating run is left alone');
  assert.deepEqual(failures.map((f) => [f.jobId, f.code, f.final]).sort(), [
    [String(wrote._id), CODES.INTERRUPTED, true],
    [String(spent._id), CODES.INTERRUPTED, true],
  ].sort());
});

test('stale sweep: a run that came back to life (new heartbeat) between read and write is not touched', async () => {
  const old = new Date(T0 - 3 * 60 * 1000);
  const job = await newJob({ state: 'running', runId: 'r1', heartbeatAt: old, claimedAt: old, attempts: 1 });
  // The sweep's update is fenced on the staleness it read.
  const origFind = PublishJob.find.bind(PublishJob);
  PublishJob.find = function patched(...args) {
    const q = origFind(...args);
    const origLean = q.lean.bind(q);
    q.lean = (...a) => {
      const res = origLean(...a);
      return res.then(async (rows) => {
        await PublishJob.collection.updateOne({ _id: job._id }, { $set: { heartbeatAt: new Date(T0) } });
        return rows;
      });
    };
    return q;
  };
  try {
    assert.deepEqual(await jobQueue.sweepStale(), { requeued: 0, failed: 0 });
  } finally {
    PublishJob.find = origFind;
  }
  assert.equal((await reload(job)).state, 'running');
});

// ─── retry back-off ───────────────────────────────────────────────────────

test('retry: 1 minute, then 5 minutes or a longer Retry-After, then failed after 3 attempts', async () => {
  const job = await newJob();
  const errors = [
    new PublishError(CODES.UPSTREAM, undefined, { provider: 'wordpress' }),
    new PublishError(CODES.RATE_LIMITED, undefined, { provider: 'wordpress', retryAfter: 900 }),
    new PublishError(CODES.SITE_UNREACHABLE, undefined, { provider: 'wordpress' }),
  ];
  runner = async (j) => { throw errors[j.attempts - 1]; };

  await jobQueue.tick();
  let row = await reload(job);
  assert.equal(row.state, 'queued');
  assert.equal(row.attempts, 1);
  assert.equal(row.error.code, CODES.UPSTREAM);
  assert.equal(new Date(row.runAt).getTime(), T0 + 60 * 1000, 'first back-off: 1 minute');
  assert.deepEqual(failures.map((f) => f.final), [false]);

  clock = T0 + 60 * 1000;
  await jobQueue.tick();
  row = await reload(job);
  assert.equal(row.attempts, 2);
  assert.equal(row.error.code, CODES.RATE_LIMITED);
  assert.equal(new Date(row.runAt).getTime(), clock + 900 * 1000, 'Retry-After (15 min) beats the 5 minute back-off');

  clock += 900 * 1000;
  await jobQueue.tick();
  row = await reload(job);
  assert.equal(row.state, 'failed');
  assert.equal(row.attempts, 3);
  assert.equal(row.error.code, CODES.SITE_UNREACHABLE);
  assert.deepEqual(failures.map((f) => f.final), [false, false, true]);
});

test('retry: the second back-off is 5 minutes; a non-retryable error fails at once', async () => {
  const job = await newJob();
  runner = async () => { throw new PublishError(CODES.UPSTREAM, undefined, { provider: 'wordpress' }); };
  await jobQueue.tick();
  clock = T0 + 60 * 1000;
  await jobQueue.tick();
  assert.equal(new Date((await reload(job)).runAt).getTime(), clock + 5 * 60 * 1000);

  const bad = await newJob();
  runner = async () => { throw new PublishError(CODES.VALIDATION, 'WordPress did not accept the post.', { provider: 'wordpress' }); };
  await jobQueue.tick();
  const row = await reload(bad);
  assert.equal(row.state, 'failed');
  assert.equal(row.attempts, 1);
  assert.equal(row.error.code, CODES.VALIDATION);
  assert.equal(row.error.message, 'WordPress did not accept the post.');
});

test('retry: an attempt that started a site write makes the next attempt look the post up first', async () => {
  const job = await newJob();
  runner = async (j, q) => {
    await q.markRemoteWrite();
    throw new PublishError(CODES.UPSTREAM, undefined, { provider: 'wordpress' });
  };
  await jobQueue.tick();
  const row = await reload(job);
  assert.equal(row.state, 'queued');
  assert.equal(row.options.lookupFirst, true);
  assert.equal(row.remoteWriteStarted, false, 'reset for the next attempt');
});

test('a write marker stores what a create sends; every attempt that wrote stores when it ended (the lookup window)', async () => {
  const job = await newJob();
  runner = async (j, q) => {
    if (j.attempts === 1) {
      await q.markRemoteWrite({ slug: 'best-crm', title: 'Best CRM' });
      await q.markRemoteWrite(); // an adapter's own call adds nothing
      clock = T0 + 5000;
      throw new PublishError(CODES.UPSTREAM, undefined, { provider: 'wordpress' });
    }
    // Attempt 2: an update first, then a new post with what the article says now.
    await q.markRemoteWrite();
    await q.markRemoteWrite({ slug: 'best-crm-tools', title: 'Best CRM tools' });
    clock = T0 + 70 * 1000;
    throw new PublishError(CODES.VALIDATION, 'WordPress did not accept the post.', { provider: 'wordpress' });
  };
  await jobQueue.tick();
  let row = await reload(job);
  assert.equal(row.state, 'queued');
  assert.deepEqual([row.options.sentSlug, row.options.sentTitle, row.options.wroteUntil], ['best-crm', 'Best CRM', new Date(T0 + 5000).toISOString()]);
  clock = T0 + 65 * 1000;
  await jobQueue.tick();
  row = await reload(job);
  assert.equal(row.state, 'failed');
  assert.deepEqual([row.options.sentSlug, row.options.sentTitle, row.options.wroteUntil], ['best-crm-tools', 'Best CRM tools', new Date(T0 + 70 * 1000).toISOString()]);

  // An attempt that never wrote leaves the window as it was.
  const quiet = await newJob({ options: { wroteUntil: '2026-12-01T00:00:00.000Z' } });
  runner = async () => { throw new PublishError(CODES.VALIDATION, 'WordPress did not accept the post.', { provider: 'wordpress' }); };
  await jobQueue.tick();
  assert.equal((await reload(quiet)).state, 'failed');
  assert.equal((await reload(quiet)).options.wroteUntil, '2026-12-01T00:00:00.000Z');

  // A swept run that started a write ends the window at the sweep; one that did not leaves it.
  const old = new Date(clock - 3 * 60 * 1000);
  const wrote = await newJob({ state: 'running', runId: 'rw', heartbeatAt: old, claimedAt: old, attempts: 1, remoteWriteStarted: true });
  const spent = await newJob({ state: 'running', runId: 'rs', heartbeatAt: old, claimedAt: old, attempts: 3 });
  assert.deepEqual(await jobQueue.sweepStale(), { requeued: 0, failed: 2 });
  assert.equal((await reload(wrote)).options.wroteUntil, new Date(clock).toISOString());
  assert.equal((await reload(spent)).options.wroteUntil, undefined);
});

test('an unexpected error is stored without its message and is not retried', async () => {
  const job = await newJob();
  runner = async () => { throw new Error('boom token=abc123SECRET'); };
  await jobQueue.tick();
  const row = await reload(job);
  assert.equal(row.state, 'failed');
  assert.equal(row.error.code, 'PUBLISH_INTERNAL');
  assert.doesNotMatch(JSON.stringify(row), /SECRET|boom/);
});

// ─── one running job per site, one active job per article and site ───────

test('serialize: two jobs of one site never run together; another site runs alongside', async () => {
  const siteA = new ObjectId();
  const siteB = new ObjectId();
  const a1 = await newJob({ connectionId: siteA });
  const a2 = await newJob({ connectionId: siteA });
  const b1 = await newJob({ connectionId: siteB });
  const gates = new Map([[String(a1._id), deferred()], [String(a2._id), deferred()], [String(b1._id), deferred()]]);
  const runningNow = new Map();
  let maxPerSite = 0;
  const order = [];
  runner = async (j) => {
    const site = String(j.connectionId);
    runningNow.set(site, (runningNow.get(site) || 0) + 1);
    maxPerSite = Math.max(maxPerSite, runningNow.get(site));
    order.push(String(j._id));
    await gates.get(String(j._id)).promise;
    runningNow.set(site, runningNow.get(site) - 1);
    return { result: { remoteId: String(j._id) } };
  };
  const ticking = jobQueue.tick();
  assert.ok(await until(async () => order.length === 2), 'a1 and b1 start');
  assert.deepEqual(order.slice().sort(), [String(a1._id), String(b1._id)].sort());
  assert.equal((await reload(a2)).state, 'queued', 'a2 waits for its site');
  // The database refuses a second running job of a site outright.
  await assert.rejects(
    PublishJob.updateOne({ _id: a2._id }, { $set: { state: 'running', runId: 'x' } }),
    (err) => err && err.code === 11000,
  );
  gates.get(String(b1._id)).resolve();
  gates.get(String(a1._id)).resolve();
  assert.ok(await until(async () => order.length === 3), 'a2 starts once a1 is done');
  gates.get(String(a2._id)).resolve();
  await ticking;
  assert.equal(maxPerSite, 1);
  for (const j of [a1, a2, b1]) assert.equal((await reload(j)).state, 'succeeded');
});

test('one active job per article and site (partial unique index)', async () => {
  const contentId = new ObjectId();
  const connectionId = new ObjectId();
  const first = await newJob({ contentId, connectionId });
  await assert.rejects(newJob({ contentId, connectionId }), (err) => err && err.code === 11000);
  // Another site, or the same site for another article, is fine.
  await newJob({ contentId, connectionId: new ObjectId() });
  await newJob({ contentId: new ObjectId(), connectionId });
  await jobQueue.tick();
  assert.equal((await reload(first)).state, 'succeeded');
  // Finished jobs are history: a new job for the pair may start.
  await newJob({ contentId, connectionId });
});

// ─── schedule ─────────────────────────────────────────────────────────────

test('schedule: the draft phase requeues the job for go-live at scheduledAt with fresh attempts', async () => {
  const goLiveAt = new Date(T0 + 10 * 60 * 1000);
  const job = await newJob({ mode: 'schedule', phase: 'send_draft', scheduledAt: goLiveAt });
  const phases = [];
  runner = async (j) => {
    phases.push(j.phase);
    if (j.phase === 'send_draft') {
      return { requeue: { phase: 'go_live', runAt: j.scheduledAt }, result: { remoteId: '42', remoteStatus: 'scheduled' } };
    }
    return { result: { remoteId: '42', url: 'https://a.test/p/', remoteStatus: 'published' } };
  };
  await jobQueue.tick();
  let row = await reload(job);
  assert.equal(row.state, 'queued');
  assert.equal(row.phase, 'go_live');
  assert.equal(row.attempts, 0);
  assert.equal(new Date(row.runAt).getTime(), goLiveAt.getTime());
  assert.equal(row.result.remoteStatus, 'scheduled');
  assert.equal(row.active, true, 'still the active job of its article and site');

  clock = T0 + 5 * 60 * 1000;
  assert.equal((await jobQueue.tick()).claimed, 0, 'not before its time');
  clock = goLiveAt.getTime() + 1000;
  await jobQueue.tick();
  row = await reload(job);
  assert.equal(row.state, 'succeeded');
  assert.equal(row.result.url, 'https://a.test/p/');
  assert.deepEqual(phases, ['send_draft', 'go_live']);
});

// ─── kick, kill switch, boot ──────────────────────────────────────────────

test('progress: a run shows its phase; a retry and the stale sweep put the control phase back; a go-live run keeps go_live', async () => {
  const job = await newJob({ phase: 'send' });
  runner = async (j, q) => {
    q.setPhase('render');
    q.setPhase('images');
    q.setPhase('go_live'); // never shown: the queue routes on it
    throw new PublishError(CODES.UPSTREAM, undefined, { provider: 'wordpress' });
  };
  await jobQueue.tick();
  let row = await reload(job);
  assert.equal(row.state, 'queued');
  assert.equal(row.phase, 'send', 'waiting for its retry with its control phase');

  clock += 61 * 1000;
  runner = async (j, q) => {
    assert.equal(j.phase, 'send');
    q.setPhase('render');
    q.setPhase('send');
    q.setPhase('verify');
    return { result: { remoteId: '1', remoteStatus: 'published' } };
  };
  await jobQueue.tick();
  row = await reload(job);
  assert.equal(row.state, 'succeeded');
  assert.equal(row.phase, 'verify', 'the last progress step, written before the final state');

  const live = await newJob({ mode: 'schedule', phase: 'go_live' });
  runner = async (j, q) => {
    q.setPhase('verify');
    return { result: { remoteId: '2', remoteStatus: 'published' } };
  };
  await jobQueue.tick();
  assert.equal((await reload(live)).phase, 'go_live', 'a go-live run never changes its phase');

  const at = new Date(clock - 3 * 60 * 1000);
  const stale = await newJob({ mode: 'schedule', state: 'running', phase: 'images', runId: 'old', heartbeatAt: at, claimedAt: at, attempts: 1 });
  await jobQueue.sweepStale();
  row = await reload(stale);
  assert.equal(row.state, 'queued');
  assert.equal(row.phase, 'send_draft', 'a stopped schedule run sends its draft again');
});

test('kick runs the queue right away in the background', async () => {
  jobQueue.__setTestDeps({ autoKick: true });
  const job = await newJob();
  jobQueue.kick();
  assert.ok(await until(async () => (await reload(job)).state === 'succeeded'));
});

test('kill switch: a disabled queue claims nothing; recoverOnBoot sweeps when enabled', async () => {
  jobQueue.__setTestDeps({ enabled: () => false });
  const job = await newJob();
  assert.deepEqual(await jobQueue.tick(), { skipped: 'disabled' });
  assert.equal((await reload(job)).state, 'queued');

  jobQueue.__setTestDeps({ enabled: () => true });
  const old = new Date(T0 - 5 * 60 * 1000);
  const stale = await newJob({ state: 'running', runId: 'dead', heartbeatAt: old, claimedAt: old, attempts: 1 });
  const out = await jobQueue.recoverOnBoot();
  assert.equal(out.requeued, 1);
  assert.equal((await reload(stale)).state, 'queued');
});

test('tick is one pass at a time: a second call joins the running pass and runs what it adds', async () => {
  const first = await newJob();
  const gate = deferred();
  runner = async (j) => {
    if (String(j._id) === String(first._id)) await gate.promise;
    return { result: { remoteId: '1' } };
  };
  const a = jobQueue.tick();
  assert.ok(await until(async () => (await reload(first)).state === 'running'));
  const second = await newJob();
  const b = jobQueue.tick();
  gate.resolve();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra, rb, 'the same pass');
  assert.equal((await reload(second)).state, 'succeeded');
});
