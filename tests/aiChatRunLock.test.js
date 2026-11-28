/**
 * QA Nov 2026 B86, chat turns: /ai/chat edits the document live, so it takes
 * the same document lock as /ai/agent while it streams. Against a REAL
 * (in-memory) MongoDB through the real chat handler and the real updateContent;
 * the engine and the billing services are stubbed (no network, no charge).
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
const contentController = require('../src/controllers/contentController');
const aiController = require('../src/controllers/aiController');
const writingEngine = require('../src/services/writingEngine');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const threadService = require('../src/services/threadService');
const imageStorage = require('../src/services/imageStorage');
const aiRunLock = require('../src/services/aiRunLock');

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
let n = 8700;
const TAB_A = 'tabAAAAAAAAA';
const TAB_B = 'tabBBBBBBBBB';
const BLOCKS = [{ id: 'b1', type: 'p', text: 'hello' }];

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
const sse = (e) => Buffer.from(`data: ${JSON.stringify(e)}\n\n`);

/**
 * Start a chat turn whose engine stream the test drives: push(event) delivers
 * one SSE event, finish() ends the stream, fail(err) breaks it.
 */
async function startChat(num, { body = {}, engineStart } = {}) {
  const saved = [];
  const stub = (obj, key, fn) => { saved.push([obj, key, obj[key]]); obj[key] = fn; };
  const queue = [];
  let wake = null;
  const feed = (item) => { queue.push(item); if (wake) { const w = wake; wake = null; w(); } };
  const reader = {
    read: async () => {
      while (!queue.length) await new Promise((r) => { wake = r; });
      const item = queue.shift();
      if (item.error) throw item.error;
      return item.done ? { done: true } : { done: false, value: item.value };
    },
    cancel: async () => {},
  };

  const real = await Content.findOne({ contentNumber: num });
  stub(Content, 'findByNumber', async () => real);
  stub(Workspace, 'findById', () => ({ select: () => ({ lean: async () => ({ workspaceNumber: 1 }) }) }));
  stub(BrandVoice, 'findOne', () => ({ lean: async () => null, select: () => ({ lean: async () => null }) }));
  stub(Avatar, 'findOne', () => ({ lean: async () => null }));
  stub(Plan, 'findProposed', async () => null);
  stub(Plan, 'findDraft', async () => null);
  stub(Plan, 'findById', async () => null);
  stub(tierService, 'getOrgTierConfig', async () => ({ tier: 'professional', config: {} }));
  stub(creditService, 'preDeduct', async () => ({ transactionId: 'tx1' }));
  stub(creditService, 'settle', async () => ({ refunded: 0 }));
  stub(creditService, 'refund', async () => ({ refunded: 0 }));
  stub(threadService, 'getActiveThreadStamp', async () => null);
  stub(threadService, 'getOrCreateActiveThread', async () => ({ _id: 't1' }));
  stub(threadService, 'appendMessage', async () => ({ seq: 1, threadId: 't1' }));
  stub(threadService, 'recordTurns', async () => {});
  stub(threadService, 'maybeCompactThread', async () => {});
  for (const m of ['pushDocument', 'pushBrief', 'pushContextFiles', 'pushBrandVoice', 'pushImageStyle', 'pushMode', 'pushPlan', 'pushCFSConfig']) {
    stub(writingEngine, m, async () => {});
  }
  stub(writingEngine, 'createSession', async () => 'sess-1');
  let started;
  const streamStarted = new Promise((r) => { started = r; });
  stub(writingEngine, 'sendChatMessageStream', async () => {
    started();
    if (engineStart) await engineStart();
    return { body: { getReader: () => reader } };
  });

  const closeCbs = [];
  const res = {
    statusCode: 200, headersSent: false, chunks: [], ended: false,
    status(c) { res.statusCode = c; return res; },
    json(b) { res.jsonBody = b; return res; },
    writeHead() { res.headersSent = true; },
    write(c) { res.chunks.push(String(c)); },
    end() { res.ended = true; },
    // QA R5 E1: what Node emits when the client goes (leave() below).
    on(ev, cb) { if (ev === 'close') closeCbs.push(cb); },
  };
  const req = {
    params: { workspaceNumber: '1', contentNumber: String(num) },
    workspace: { _id: WS, organizationId: 'org1' },
    user: { userId: String(USER) },
    body: { prompt: 'tighten the intro', ...body },
    creditContext: { orgId: 'org1', deductionEnabled: true, featureKey: 'aiChat', tier: 'professional', estimatedCredits: 2 },
    on: () => {},
  };
  const finished = aiController.chat(req, res).finally(() => {
    for (let i = saved.length - 1; i >= 0; i--) { const [o, k, v] = saved[i]; o[k] = v; }
  });
  return {
    res, finished, streamStarted,
    push: (e) => feed({ value: sse(e) }),
    finish: () => feed({ done: true }),
    fail: (error) => feed({ error }),
    // The writer leaves mid-turn (an in-app exit, a reload, a closed tab).
    leave: () => closeCbs.forEach((cb) => cb()),
  };
}

test('a chat turn with a writer id locks the document while it streams, then keeps it for the grace until the owner saves', async () => {
  const { num } = await makeDoc();
  const chat = await startChat(num, { body: { writerId: TAB_A } });
  await chat.streamStarted;
  await tick();

  const during = await stored(num);
  assert.ok(during.aiRun, 'lock recorded');
  assert.equal(during.aiRun.writerId, TAB_A);
  assert.equal(during.aiRun.ended, false);

  // Another tab cannot change the body; its score-only save still passes.
  const b = await put(num, { title: 'typed in tab B', blocks: BLOCKS, baseRevision: 0, writer: { id: TAB_B, seq: 1 } });
  assert.equal(b.statusCode, 409);
  assert.equal(b.body.code, 'AI_RUN_ACTIVE');
  assert.ok(!b.body.message.includes('—'), 'no em dash in user copy');
  assert.equal((await put(num, { score: 61 })).statusCode, 200);
  // The chat tab itself saves the live edits as they land.
  const a1 = await put(num, { title: 'A live edit', blocks: BLOCKS, baseRevision: 0, writer: { id: TAB_A, seq: 1 } });
  assert.equal(a1.statusCode, 200);
  await tick();
  assert.ok((await stored(num)).aiRun, 'a save while the stream is live keeps the lock');

  chat.push({ type: 'document_diff', patches: [] });
  chat.push({ type: 'complete', completion: { stopReason: 'done' } });
  chat.finish();
  await chat.finished;
  await tick();

  const ended = await stored(num);
  assert.equal(ended.aiRun.ended, true, 'stream end marks the lock ended');
  const left = new Date(ended.aiRun.expiresAt).getTime() - Date.now();
  assert.ok(left > 0 && left <= aiRunLock.GRACE_MS, `short grace, got ${left}ms`);
  const b2 = await put(num, { title: 'B sneaks in', blocks: BLOCKS, baseRevision: 1, writer: { id: TAB_B, seq: 2 } });
  assert.equal(b2.statusCode, 409);
  assert.equal(b2.body.code, 'AI_RUN_ACTIVE');

  const a2 = await put(num, { title: 'A with chat edits', blocks: BLOCKS, baseRevision: 1, writer: { id: TAB_A, seq: 2 } });
  assert.equal(a2.statusCode, 200, 'the owner save lands: ' + JSON.stringify(a2.body && a2.body.error));
  await tick();
  const done = await stored(num);
  assert.equal(done.title, 'A with chat edits');
  assert.equal(done.aiRun, undefined, 'released by the owner\'s first body save');
});

test('a chat turn that wrote nothing releases the lock at stream end', async () => {
  const { num } = await makeDoc();
  const chat = await startChat(num, { body: { writerId: TAB_A } });
  await chat.streamStarted;
  await tick();
  assert.ok((await stored(num)).aiRun);
  chat.push({ type: 'text_delta', textDelta: 'Just an answer.' });
  chat.push({ type: 'complete', completion: { stopReason: 'done' } });
  chat.finish();
  await chat.finished;
  await tick();
  assert.equal((await stored(num)).aiRun, undefined);
  const b = await put(num, { title: 'B types', blocks: BLOCKS, baseRevision: 0, writer: { id: TAB_B, seq: 1 } });
  assert.equal(b.statusCode, 200);
});

test('no writer id (old frontend) and replyOnly turns take no lock', async () => {
  const { num } = await makeDoc();
  for (const body of [{}, { writerId: 'bad id' }, { writerId: TAB_A, replyOnly: true }]) {
    const chat = await startChat(num, { body });
    await chat.streamStarted;
    await tick();
    assert.equal((await stored(num)).aiRun, undefined, JSON.stringify(body));
    chat.push({ type: 'complete', completion: { stopReason: 'done' } });
    chat.finish();
    await chat.finished;
  }
});

test('the engine refusing the turn before the stream releases the lock at once', async () => {
  const { num } = await makeDoc();
  const origErr = console.error;
  console.error = () => {};
  try {
    const chat = await startChat(num, {
      body: { writerId: TAB_A },
      engineStart: async () => { throw new Error('Writing Engine chat failed (502): bad gateway'); },
    });
    await chat.finished;
  } finally { console.error = origErr; }
  await tick();
  assert.equal((await stored(num)).aiRun, undefined);
});

test('a stream that breaks midway keeps the lock for the grace (edits may be unsaved), not for ever', async () => {
  const { num } = await makeDoc();
  const origErr = console.error;
  console.error = () => {};
  try {
    const chat = await startChat(num, { body: { writerId: TAB_A } });
    await chat.streamStarted;
    chat.push({ type: 'document_diff', patches: [] });
    chat.fail(new Error('socket hang up'));
    await chat.finished;
  } finally { console.error = origErr; }
  await tick();
  const s = await stored(num);
  assert.equal(s.aiRun.ended, true);
  assert.ok(new Date(s.aiRun.expiresAt).getTime() - Date.now() <= aiRunLock.GRACE_MS);
});

test('a chat turn never takes over a lock that is in force (an agent run keeps its own)', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.acquire(Content, id, { runId: 'agent-run', writerId: TAB_B, userId: 'u' });
  const chat = await startChat(num, { body: { writerId: TAB_A } });
  await chat.streamStarted;
  await tick();
  assert.equal((await stored(num)).aiRun.runId, 'agent-run');
  chat.push({ type: 'document_diff', patches: [] });
  chat.finish();
  await chat.finished;
  await tick();
  const s = await stored(num);
  assert.equal(s.aiRun.runId, 'agent-run', 'the chat turn end does not touch the agent lock');
  assert.equal(s.aiRun.ended, false);
});

test('holdForStream: replaces only this writer\'s own ended lock; end and release are idempotent', async () => {
  const { num, id } = await makeDoc();
  // Same writer, live (a detached agent run from this tab): not replaced.
  await aiRunLock.acquire(Content, id, { runId: 'agent-run', writerId: TAB_A, userId: 'u' });
  assert.equal(await aiRunLock.holdForStream(Content, id, { runId: 'chat-1', writerId: TAB_A }), null);
  // Same writer, ended (the grace of its previous turn): replaced.
  await aiRunLock.markEnded(Content, id, 'agent-run');
  const h = await aiRunLock.holdForStream(Content, id, { runId: 'chat-1', writerId: TAB_A });
  assert.ok(h);
  assert.equal((await stored(num)).aiRun.runId, 'chat-1');
  // Another writer's ended lock: not replaced.
  assert.equal(await aiRunLock.holdForStream(Content, id, { runId: 'chat-2', writerId: TAB_B }), null);
  await h.end({ wrote: true });
  await h.release(); // no-op after end
  assert.equal((await stored(num)).aiRun.ended, true);
  // An expired lock is free for anyone.
  await Content.updateOne({ _id: id }, { $set: { 'aiRun.expiresAt': new Date(Date.now() - 1000) } });
  const h2 = await aiRunLock.holdForStream(Content, id, { runId: 'chat-3', writerId: TAB_B });
  assert.ok(h2);
  await h2.release();
  assert.equal((await stored(num)).aiRun, undefined);
  assert.equal(await aiRunLock.holdForStream(Content, id, { runId: 'chat-4', writerId: 'short' }), null);
});

test('QA R5 E1: a chat turn whose writer leaves mid-stream releases the lock at once, and the reopened editor saves', async () => {
  const { num } = await makeDoc();
  const chat = await startChat(num, { body: { writerId: TAB_A } });
  await chat.streamStarted;
  await tick();
  assert.equal((await stored(num)).aiRun.writerId, TAB_A);
  chat.push({ type: 'document_diff', patches: [] });
  await tick();
  chat.leave();
  await tick();
  assert.equal((await stored(num)).aiRun, undefined, 'nobody is left to save the live edits: no lock to wait out');
  const reopened = await put(num, { title: 'saved by the reopened editor', blocks: BLOCKS, baseRevision: 0, writer: { id: 'tabREOPENED1', seq: 1 } });
  assert.equal(reopened.statusCode, 200, JSON.stringify(reopened.body));
  chat.push({ type: 'complete', completion: { stopReason: 'done' } });
  chat.finish();
  await chat.finished;
  await tick();
  assert.equal((await stored(num)).aiRun, undefined, 'the end of the turn takes no lock back');
});

// ── QA R8 N19 (chat): the lock and the base check come before the setup ──────

test('N19: a chat turn from a tab that is a revision behind is refused before any setup, and leaves no lock', async () => {
  const { num } = await makeDoc();
  // Another tab's save landed first (revision 0 -> 1).
  assert.equal((await put(num, { title: 'changed elsewhere', blocks: BLOCKS, baseRevision: 0, writer: { id: 'tabBBBBBBBBB', seq: 1 } })).statusCode, 200);
  let setups = 0;
  const origCreate = writingEngine.createSession;
  const chat = await startChat(num, { body: { writerId: TAB_A, baseRevision: 0 } });
  writingEngine.createSession = async () => { setups++; return 'sess-1'; };
  try { await chat.finished; } finally { writingEngine.createSession = origCreate; }
  assert.equal(chat.res.statusCode, 409);
  assert.equal(chat.res.jsonBody.code, 'STALE_DOCUMENT');
  assert.equal(chat.res.jsonBody.error, 'revision_conflict');
  assert.equal(chat.res.jsonBody.revision, 1);
  assert.equal(chat.res.jsonBody.content.title, 'changed elsewhere');
  assert.equal(setups, 0, 'no engine session was set up');
  assert.equal(chat.res.headersSent, false, 'no stream was opened');
  assert.equal((await stored(num)).aiRun, undefined, 'released before the answer, so the turn can be sent again at once');
});

test('N19: the chat lock is in force while the session is being set up, so another tab cannot save under the turn', async () => {
  const { num } = await makeDoc();
  let release;
  const gate = new Promise((r) => { release = r; });
  const origCreate = writingEngine.createSession;
  const chat = await startChat(num, { body: { writerId: TAB_A, baseRevision: 0 } });
  // startChat stubbed createSession synchronously; hold the setup open here.
  writingEngine.createSession = async () => { await gate; return 'sess-1'; };
  try {
    await tick();
    const during = await stored(num);
    assert.equal(during.aiRun && during.aiRun.writerId, TAB_A, 'locked before the stored document is read for the engine');
    const other = await put(num, { title: 'typed in another tab', blocks: BLOCKS, baseRevision: 0, writer: { id: 'tabBBBBBBBBB', seq: 1 } });
    assert.equal(other.statusCode, 409);
    assert.equal(other.body.code, 'AI_RUN_ACTIVE');
  } finally {
    release();
    writingEngine.createSession = origCreate;
  }
  await chat.streamStarted;
  chat.push({ type: 'complete', completion: { stopReason: 'done' } });
  chat.finish();
  await chat.finished;
});
