/**
 * Review (leftover 1): aiRunLock.acquire / tryAcquire for the /ai/agent path
 * is atomic and conditional. It used to overwrite any existing lock, including
 * another tab's or a teammate's live run.
 *
 * Against a REAL (in-memory) MongoDB. The handler tests drive the real
 * aiController.agent with the engine and billing stubbed (no network, no charge).
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Content = require('../src/models/Content');
const Workspace = require('../src/models/Workspace');
const BrandVoice = require('../src/models/BrandVoice');
const Avatar = require('../src/models/Avatar');
const Plan = require('../src/models/Plan');
const UsageTracker = require('../src/models/UsageTracker');
const UserUsageTracker = require('../src/models/UserUsageTracker');
const contentController = require('../src/controllers/contentController');
const aiController = require('../src/controllers/aiController');
const writingEngine = require('../src/services/writingEngine');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const threadService = require('../src/services/threadService');
const imageStorage = require('../src/services/imageStorage');
const aiRunLock = require('../src/services/aiRunLock');
const clientPresenter = require('../src/services/clientPresenter');

let restoreImg;
before(async () => {
  await connect();
  await Content.init();
  const orig = imageStorage.isEnabled;
  imageStorage.isEnabled = () => false;
  restoreImg = () => { imageStorage.isEnabled = orig; };
});
after(async () => { restoreImg(); await disconnect(); });
beforeEach(async () => { await clear(); });

const WS = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
let n = 8800;
const TAB_A = 'tabAAAAAAAAA';
const TAB_B = 'tabBBBBBBBBB';
const BLOCKS = [{ id: 'b1', type: 'p', text: 'hello' }];
const BUSY = 'Another AI run is editing this article. Wait for it to finish, then try again.';

async function makeDoc() {
  const contentNumber = n++;
  const doc = await Content.create({ userId: USER, workspaceId: WS, contentNumber, title: 'orig', blocks: BLOCKS });
  return { num: contentNumber, id: doc._id };
}
async function put(contentNumber, body) {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  await contentController.updateContent({
    workspace: { _id: WS, organizationId: null }, params: { contentNumber: String(contentNumber) },
    body, user: { userId: String(USER) },
  }, res);
  return res;
}
const stored = (num) => Content.findOne({ contentNumber: num }).lean();
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test('the copy is plain and has no em dash', () => {
  assert.equal(aiRunLock.RUN_BUSY_MESSAGE, BUSY);
  assert.ok(!/[—–]/.test(aiRunLock.RUN_BUSY_MESSAGE));
});

test('a second writer cannot take a live lock: the first run keeps it, untouched', async () => {
  const { num, id } = await makeDoc();
  assert.deepEqual(await aiRunLock.tryAcquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: 'u1' }), { status: 'acquired' });
  const before1 = (await stored(num)).aiRun;
  const second = await aiRunLock.tryAcquire(Content, id, { runId: 'r2', writerId: TAB_B, userId: 'u2' });
  assert.deepEqual(second, { status: 'busy', runId: 'r1' });
  assert.equal(await aiRunLock.acquire(Content, id, { runId: 'r3', writerId: TAB_B, userId: 'u2' }), false);
  assert.deepEqual((await stored(num)).aiRun, before1, 'the first run\'s lock is byte for byte what it was');
  // The first tab can still save; the second still cannot.
  assert.equal((await put(num, { title: 'A', blocks: BLOCKS, baseRevision: 0, writer: { id: TAB_A, seq: 1 } })).statusCode, 200);
  assert.equal((await put(num, { title: 'B', blocks: BLOCKS, baseRevision: 1, writer: { id: TAB_B, seq: 1 } })).body.code, 'AI_RUN_ACTIVE');
});

test('the same writer cannot stack a second run on its own LIVE lock, but takes over its own ENDED lock', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.tryAcquire(Content, id, { runId: 'r1', writerId: TAB_A });
  assert.equal((await aiRunLock.tryAcquire(Content, id, { runId: 'r2', writerId: TAB_A })).status, 'busy');
  await aiRunLock.markEnded(Content, id, 'r1');
  assert.equal((await aiRunLock.tryAcquire(Content, id, { runId: 'r2', writerId: TAB_A })).status, 'acquired');
  const s = await stored(num);
  assert.equal(s.aiRun.runId, 'r2');
  assert.equal(s.aiRun.ended, false);
});

test('another writer\'s ENDED lock (the owner is still applying and saving) is not taken either; it is free once the owner saves or it expires', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.tryAcquire(Content, id, { runId: 'r1', writerId: TAB_A });
  await aiRunLock.markEnded(Content, id, 'r1');
  assert.deepEqual(await aiRunLock.tryAcquire(Content, id, { runId: 'r2', writerId: TAB_B }), { status: 'busy', runId: 'r1' });
  // Owner's post-run body save releases the lock.
  assert.equal((await put(num, { title: 'A with AI edits', blocks: BLOCKS, baseRevision: 0, writer: { id: TAB_A, seq: 1 } })).statusCode, 200);
  await tick();
  assert.equal((await aiRunLock.tryAcquire(Content, id, { runId: 'r2', writerId: TAB_B })).status, 'acquired');
  // Expiry: a crashed run's lock is free for anyone.
  await Content.updateOne({ _id: id }, { $set: { 'aiRun.expiresAt': new Date(Date.now() - 1) } });
  assert.equal((await aiRunLock.tryAcquire(Content, id, { runId: 'r3', writerId: TAB_A })).status, 'acquired');
  assert.equal((await stored(num)).aiRun.runId, 'r3');
});

test('same user, new writer id (page reload), over an ENDED lock: acquired', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.tryAcquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: 'u1' });
  await aiRunLock.markEnded(Content, id, 'r1', { review: true });
  assert.deepEqual(await aiRunLock.tryAcquire(Content, id, { runId: 'r2', writerId: TAB_B, userId: 'u1' }), { status: 'acquired' });
  const s = await stored(num);
  assert.equal(s.aiRun.runId, 'r2');
  assert.equal(s.aiRun.writerId, TAB_B);
  assert.equal(s.aiRun.ended, false);
});

test('same user, new writer id, over a LIVE streaming lock: busy, lock untouched', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.tryAcquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: 'u1' });
  const before1 = (await stored(num)).aiRun;
  assert.deepEqual(await aiRunLock.tryAcquire(Content, id, { runId: 'r2', writerId: TAB_B, userId: 'u1' }), { status: 'busy', runId: 'r1' });
  assert.deepEqual((await stored(num)).aiRun, before1);
});

test('another user over an ENDED lock within the grace: busy; a lock with no user id is never matched by user', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.tryAcquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: 'u1' });
  await aiRunLock.markEnded(Content, id, 'r1');
  assert.deepEqual(await aiRunLock.tryAcquire(Content, id, { runId: 'r2', writerId: TAB_B, userId: 'u2' }), { status: 'busy', runId: 'r1' });
  assert.deepEqual(await aiRunLock.tryAcquire(Content, id, { runId: 'r2', writerId: TAB_B }), { status: 'busy', runId: 'r1' });
  assert.equal((await stored(num)).aiRun.runId, 'r1');
  // Stored without a user id, requested without one: not "the same user".
  await aiRunLock.release(Content, id, 'r1');
  await aiRunLock.tryAcquire(Content, id, { runId: 'r3', writerId: TAB_A });
  await aiRunLock.markEnded(Content, id, 'r3');
  assert.equal((await aiRunLock.tryAcquire(Content, id, { runId: 'r4', writerId: TAB_B })).status, 'busy');
});

test('body saves keep the writer rule during the grace: the same user under a new writer id still gets AI_RUN_ACTIVE', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.tryAcquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: String(USER) });
  await aiRunLock.markEnded(Content, id, 'r1');
  const r = await put(num, { title: 'reloaded tab types', blocks: BLOCKS, baseRevision: 0, writer: { id: TAB_B, seq: 1 } });
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.code, 'AI_RUN_ACTIVE');
});

test('atomic: of 12 runs that start at the same moment from 12 writers, exactly one gets the lock', async () => {
  const { num, id } = await makeDoc();
  const writers = Array.from({ length: 12 }, (_, i) => `writer${String(i).padStart(6, '0')}`);
  const results = await Promise.all(writers.map((w, i) => aiRunLock.tryAcquire(Content, id, { runId: `run-${i}`, writerId: w })));
  const won = results.filter((r) => r.status === 'acquired');
  assert.equal(won.length, 1, JSON.stringify(results));
  assert.equal(results.filter((r) => r.status === 'busy').length, 11);
  const holder = (await stored(num)).aiRun;
  assert.equal(holder.runId, `run-${results.findIndex((r) => r.status === 'acquired')}`);
  for (const r of results) if (r.status === 'busy') assert.equal(r.runId, holder.runId);
});

test('no writer id (old frontend): no lock, no database call, never "busy"', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.tryAcquire(Content, id, { runId: 'r1', writerId: TAB_A });
  const none = { updateOne() { throw new Error('must not be called'); }, findOne() { throw new Error('must not be called'); } };
  assert.deepEqual(await aiRunLock.tryAcquire(none, id, { runId: 'r2', writerId: undefined }), { status: 'none' });
  assert.deepEqual(await aiRunLock.tryAcquire(none, id, { runId: 'r2', writerId: 'bad id' }), { status: 'none' });
  assert.equal((await stored(num)).aiRun.runId, 'r1');
});

test('a database failure does not block the run (status none, as before)', async () => {
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const broken = { updateOne: async () => { throw new Error('down'); } };
    assert.deepEqual(await aiRunLock.tryAcquire(broken, 'x', { runId: 'r1', writerId: TAB_A }), { status: 'none' });
  } finally { console.warn = origWarn; }
});

// ── the /ai/agent handler ────────────────────────────────────────────────────

// QA R5 E1: an `events` entry that makes the client leave mid-run (an in-app
// exit, a reload or a closed tab): the RESPONSE closes before it was ended.
const LEAVE = Symbol('client leaves');

async function runAgent(num, { body = {}, events = [], user = String(USER), leaveDuringSetup = false, credits = 5 } = {}) {
  const saved = [];
  const calls = { createSession: 0, preDeduct: 0, appendMessage: 0, startAgent: 0, pushes: 0 };
  const closeCbs = [];
  const settles = []; // settled at the stream end (a held run is not)
  const stub = (obj, key, fn) => { saved.push([obj, key, obj[key]]); obj[key] = fn; };
  const real = await Content.findOne({ contentNumber: num });
  stub(Content, 'findByNumber', async () => real);
  stub(Workspace, 'findById', () => ({ select: () => ({ lean: async () => ({ organizationId: 'org1', workspaceNumber: 1 }) }) }));
  stub(BrandVoice, 'findOne', () => ({ lean: async () => null, select: () => ({ lean: async () => null }) }));
  stub(Avatar, 'findOne', () => ({ lean: async () => null }));
  stub(Plan, 'findProposed', async () => null);
  stub(Plan, 'findDraft', async () => null);
  stub(Plan, 'findById', async () => null);
  stub(UsageTracker, 'getCount', async () => 0);
  stub(UserUsageTracker, 'getCount', async () => 0);
  stub(tierService, 'getOrgTierConfig', async () => ({ tier: 'professional', config: {} }));
  stub(tierService, 'incrementQuota', async () => {});
  stub(creditService, 'preDeduct', async () => { calls.preDeduct++; return { transactionId: 'tx1' }; });
  stub(creditService, 'settle', async (txId, actual) => { settles.push({ txId, actual }); return { refunded: 0 }; });
  stub(creditService, 'refund', async () => ({ refunded: 0 }));
  stub(threadService, 'getActiveThreadStamp', async () => null);
  stub(threadService, 'getOrCreateActiveThread', async () => ({ _id: 't1' }));
  stub(threadService, 'appendMessage', async () => {
    calls.appendMessage++;
    // The writer left while the run was being set up: by the time the handler
    // listens, the response is already destroyed (its close has passed).
    if (leaveDuringSetup) res.destroyed = true;
    return { seq: 1, threadId: 't1' };
  });
  stub(threadService, 'recordTurns', async () => {});
  stub(threadService, 'maybeCompactThread', async () => {});
  for (const m of ['pushDocument', 'pushBrief', 'pushContextFiles', 'pushBrandVoice', 'pushImageStyle', 'pushMode', 'pushPlan', 'pushCFSConfig']) {
    stub(writingEngine, m, async () => { calls.pushes++; });
  }
  stub(writingEngine, 'createSession', async () => { calls.createSession++; return `sess-${num}`; });
  stub(writingEngine, 'getEngineCapabilities', async () => ({ imageStorage: 'b2' }));
  const queue = events.map((e) => (e === LEAVE ? LEAVE : Buffer.from(`data: ${JSON.stringify(e)}\n\n`)));
  const read = async () => {
    let next = queue.shift();
    while (next === LEAVE) { closeCbs.forEach((cb) => cb()); next = queue.shift(); }
    return next ? { done: false, value: next } : { done: true };
  };
  stub(writingEngine, 'startAgent', async () => {
    calls.startAgent++;
    return { body: { getReader: () => ({ read, cancel: async () => {} }) } };
  });
  const res = {
    statusCode: 200, jsonBody: null, headersSent: false, chunks: [], ended: false, writableEnded: false,
    status(c) { res.statusCode = c; return res; },
    json(b) { res.jsonBody = b; res.headersSent = true; return res; },
    writeHead(c) { res.statusCode = c; res.headersSent = true; },
    write(c) { res.chunks.push(String(c)); },
    end() { res.ended = true; res.writableEnded = true; },
    // What Node emits when the client goes: the response closes before it ended.
    on(ev, cb) { if (ev === 'close') closeCbs.push(cb); },
  };
  const req = {
    params: { workspaceNumber: '1', contentNumber: String(num) },
    workspace: { _id: WS, organizationId: 'org1' },
    user: { userId: user },
    body: { goal: 'tighten the intro', mode: 'freeform', ...body },
    creditContext: { orgId: 'org1', userId: String(USER), workspaceId: String(WS), deductionEnabled: true, featureKey: 'aiAgent', tier: 'professional', estimatedCredits: credits },
    on: () => {},
  };
  const origWarn = console.warn; const origLog = console.log;
  console.warn = () => {}; console.log = () => {};
  try {
    await aiController.agent(req, res);
  } finally {
    console.warn = origWarn; console.log = origLog;
    for (let i = saved.length - 1; i >= 0; i--) { const [o, k, v] = saved[i]; o[k] = v; }
  }
  return { res, calls, settles };
}

test('/ai/agent: another writer\'s live run refuses the second run with 409 busy BEFORE session setup and credit reservation', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.tryAcquire(Content, id, { runId: 'teammate-run', writerId: TAB_B, userId: 'someone-else' });
  const lockBefore = (await stored(num)).aiRun;

  const { res, calls } = await runAgent(num, { body: { writerId: TAB_A } });
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.jsonBody, { error: BUSY, code: 'busy' });
  assert.deepEqual(calls, { createSession: 0, preDeduct: 0, appendMessage: 0, startAgent: 0, pushes: 0 }, 'nothing was set up, reserved or recorded');
  assert.equal(res.chunks.length, 0);
  assert.deepEqual((await stored(num)).aiRun, lockBefore, 'the running lock is untouched');
  assert.equal(aiController.activeAgentRuns.has(String(id)), false, 'the in-process slot is freed');
  // Same status and code as the existing same-process "live run" rule.
  assert.equal(clientPresenter.ERROR_COPY.busy.status, 409);
});

test('/ai/agent: a free document runs, holds the lock while streaming, and leaves it ended for the owner\'s save', async () => {
  const { num } = await makeDoc();
  const { res, calls } = await runAgent(num, {
    body: { writerId: TAB_A },
    events: [{ type: 'document_diff', documentContent: 'x' }, { type: 'complete', completion: { stopReason: 'done', documentChanged: true } }],
  });
  assert.equal(res.statusCode, 200, JSON.stringify(res.jsonBody));
  assert.equal(calls.startAgent, 1);
  assert.equal(calls.preDeduct, 1);
  assert.equal(res.ended, true);
  const s = await stored(num);
  assert.equal(s.aiRun.writerId, TAB_A);
  assert.equal(s.aiRun.ended, true, 'stored before the response ended (awaited)');
  // The same tab's next run takes over its own ended lock.
  const next = await runAgent(num, { body: { writerId: TAB_A }, events: [{ type: 'complete', completion: { stopReason: 'done' } }] });
  assert.equal(next.res.statusCode, 200);
  assert.equal(next.calls.startAgent, 1);
  // A teammate (another user) is refused during the grace.
  const other = await runAgent(num, { body: { writerId: TAB_B }, user: String(new mongoose.Types.ObjectId()) });
  assert.equal(other.res.statusCode, 409);
  assert.deepEqual(other.res.jsonBody, { error: BUSY, code: 'busy' });
  assert.equal(other.calls.createSession, 0);
  // The same person after a reload (new writer id) is not: the run has ended.
  const reloaded = await runAgent(num, { body: { writerId: 'tabRELOADED1' }, events: [{ type: 'complete', completion: { stopReason: 'done' } }] });
  assert.equal(reloaded.res.statusCode, 200, JSON.stringify(reloaded.res.jsonBody));
  assert.equal(reloaded.calls.startAgent, 1);
});

test('/ai/agent: an old frontend (no writer id) is never refused by the lock and takes none', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.tryAcquire(Content, id, { runId: 'other', writerId: TAB_B });
  const { res, calls } = await runAgent(num, { events: [{ type: 'complete', completion: { stopReason: 'done' } }] });
  assert.equal(res.statusCode, 200);
  assert.equal(calls.startAgent, 1);
  assert.equal((await stored(num)).aiRun.runId, 'other');
});

// ── QA R5 E1: the writer leaves during a run ─────────────────────────────────

const DIFF = { type: 'document_diff', documentContent: '# T\n\nthe AI draft' };
const DONE = { type: 'complete', completion: { stopReason: 'done', documentChanged: true } };
const REOPENED = 'tabREOPENED1'; // the same writer's editor, opened again: a new writer id

test('/ai/agent (E1): the writer leaves mid-run; the run finishes on its own, the lock goes at once, and the reopened editor saves', async () => {
  const { num } = await makeDoc();
  const { res, calls } = await runAgent(num, { body: { writerId: TAB_A }, events: [DIFF, LEAVE, DIFF, DONE] });
  assert.equal(res.statusCode, 200, JSON.stringify(res.jsonBody));
  assert.equal(calls.startAgent, 1);
  assert.equal(res.chunks.filter((c) => c.includes('document_diff')).length, 1, 'nothing is forwarded after the writer left');
  assert.equal((await stored(num)).aiRun, undefined, 'a detached run releases the lock at its end');
  // The catch-up save of the reopened editor (new writer id): accepted at once.
  const save = await put(num, { title: 'orig', blocks: [{ id: 'b1', type: 'p', text: 'the AI draft' }], baseRevision: 0, writer: { id: REOPENED, seq: 1 } });
  assert.equal(save.statusCode, 200, JSON.stringify(save.body));
  assert.equal((await stored(num)).blocks[0].text, 'the AI draft');
});

test('/ai/agent (E1): control: a writer who stays to the end keeps the lock for the grace (another writer id is refused until the owner saves)', async () => {
  const { num } = await makeDoc();
  await runAgent(num, { body: { writerId: TAB_A }, events: [DIFF, DONE] });
  const lock = (await stored(num)).aiRun;
  assert.equal(lock.writerId, TAB_A);
  assert.equal(lock.ended, true);
  const other = await put(num, { title: 'orig', blocks: [{ id: 'b1', type: 'p', text: 'typed elsewhere' }], baseRevision: 0, writer: { id: REOPENED, seq: 1 } });
  assert.equal(other.statusCode, 409);
  assert.equal(other.body.code, 'AI_RUN_ACTIVE');
});

test('/ai/agent (E1): a writer who left while the run was being set up is detached too (the response was already destroyed)', async () => {
  const { num } = await makeDoc();
  const { res, calls } = await runAgent(num, { body: { writerId: TAB_A }, events: [DIFF, DONE], leaveDuringSetup: true });
  assert.equal(calls.startAgent, 1, 'the run still runs');
  assert.equal(res.headersSent, false, 'nothing is written to a response that is gone');
  assert.equal((await stored(num)).aiRun, undefined);
  const save = await put(num, { title: 'orig', blocks: [{ id: 'b1', type: 'p', text: 'the AI draft' }], baseRevision: 0, writer: { id: REOPENED, seq: 1 } });
  assert.equal(save.statusCode, 200, JSON.stringify(save.body));
});

// ── E1 review (lead): a detached review run keeps its credit hold ────────────
// A slash command (review run) whose writer left mid-stream is held like an
// attached one: the reopened editor's catch-up reports the outcome. The hold is
// the credit reservation only; the document lock is gone at the run's end.

const aiRunLedger = require('../src/services/aiRunLedger');
const REVIEW_CMD = { goal: 'humanize it', mode: 'sequential', commandName: 'humanize', outcomeAck: true, writerId: TAB_A };
const FULL = 25; // a full-document command's price
const runIdOf = (res) => {
  for (const c of res.chunks) {
    const m = /"type":"session_init"[^\n]*"runId":"([^"]+)"/.exec(c);
    if (m) return m[1];
  }
  return null;
};

/** /humanize, the writer leaves after the first edit; the run ends on its own. */
async function detachedReviewRun() {
  const { num, id } = await makeDoc();
  const ledgerCredit = []; // what the hold later settles (outcome or timeout)
  aiRunLedger._setCreditService({
    settle: async (txId, actual) => { ledgerCredit.push({ op: 'settle', txId, actual }); return { refunded: 0 }; },
    refund: async (txId) => { ledgerCredit.push({ op: 'refund', txId }); return { refunded: 0 }; },
  });
  const { res, settles } = await runAgent(num, { body: REVIEW_CMD, events: [DIFF, LEAVE, DONE], credits: FULL });
  const runId = runIdOf(res);
  assert.ok(runId, 'session_init carried the runId');
  assert.deepEqual(settles, [], 'held: nothing settled at the stream end');
  assert.equal((await stored(num)).aiRun, undefined, 'the lock is gone at the run end, hold or not');
  return { num, id, runId, ledgerCredit };
}
const reopenedSave = (num) => put(num, { title: 'orig', blocks: [{ id: 'b1', type: 'p', text: 'the AI draft' }], baseRevision: 0, writer: { id: REOPENED, seq: 1 } });

test('E1 review: a detached review run the reopened editor discards within the hold settles to the small fee', async () => {
  try {
    const r = await detachedReviewRun();
    const out = await aiRunLedger.recordOutcome({ runId: r.runId, outcome: 'discarded', userId: String(USER), contentId: r.id });
    assert.equal(out.full, FULL);
    assert.ok(out.fee < FULL, `the small fee (${out.fee})`);
    assert.equal(out.charged, out.fee);
    assert.equal(out.reduced, true);
    assert.deepEqual(r.ledgerCredit, [{ op: 'settle', txId: 'tx1', actual: out.fee }], 'settled once, at the fee');
  } finally { aiRunLedger._setCreditService(null); }
});

test('E1 review: a detached review run the reopened editor applies keeps the full price (its save lands at once)', async () => {
  try {
    const r = await detachedReviewRun();
    const save = await reopenedSave(r.num);
    assert.equal(save.statusCode, 200, JSON.stringify(save.body));
    const out = await aiRunLedger.recordOutcome({ runId: r.runId, outcome: 'applied', userId: String(USER), contentId: r.id });
    assert.equal(out.charged, FULL);
    assert.equal(out.reduced, false);
    assert.deepEqual(r.ledgerCredit, [{ op: 'settle', txId: 'tx1', actual: FULL }]);
  } finally { aiRunLedger._setCreditService(null); }
});

test('E1 review: a detached review run nobody reports on settles the full price when the hold times out', async () => {
  try {
    const r = await detachedReviewRun();
    assert.deepEqual(await aiRunLedger.expireHold(r.runId), { settled: true, credits: FULL });
    assert.deepEqual(r.ledgerCredit, [{ op: 'settle', txId: 'tx1', actual: FULL }]);
    // The reopened editor can still save; the lock never waited for the hold.
    assert.equal((await reopenedSave(r.num)).statusCode, 200);
  } finally { aiRunLedger._setCreditService(null); }
});
