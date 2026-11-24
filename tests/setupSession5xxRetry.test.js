'use strict';

// QA B73/B36 (round 4): a 5xx on a FATAL engine push (document, brief, seed,
// non-chat mode) used to abort the run with "Writing Engine: push brief
// failed (500)". setupSession now retries the failed fatal task ONCE on the
// SAME session (it must not recreate the session: the engine session is alive
// on a 5xx), and what is left becomes a neutral, retryable client error.

process.env.SETUP_RETRY_DELAY_MS = '0';

const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
mongoose.set('bufferCommands', false);

const writingEngine = require('../src/services/writingEngine');
const aiController = require('../src/controllers/aiController');
const clientPresenter = require('../src/services/clientPresenter');

const ENGINE_PUSH = ['pushDocument', 'pushBrief', 'pushContextFiles', 'pushBrandVoice', 'pushImageStyle', 'pushMode', 'pushPlan', 'pushCFSConfig'];

function makeContent(id, extra = {}) {
  return {
    _id: { toString: () => id },
    workspaceId: 'w1',
    contentNumber: 7,
    blocks: [{ type: 'p', text: 'Hello world, this is the document body.' }],
    mode: 'chat',
    targetKeywords: ['generative engine optimization'],
    ...extra,
  };
}

function stubEngine(overrides) {
  const saved = { createSession: writingEngine.createSession };
  for (const m of ENGINE_PUSH) saved[m] = writingEngine[m];
  for (const m of ENGINE_PUSH) writingEngine[m] = async () => {};
  Object.assign(writingEngine, overrides);
  return () => {
    writingEngine.createSession = saved.createSession;
    for (const m of ENGINE_PUSH) writingEngine[m] = saved[m];
  };
}

function engine500(what) {
  const e = new Error(`Writing Engine: push ${what} failed (500)`);
  e.status = 500;
  return e;
}

function quiet(fn) {
  const saved = { error: console.error, warn: console.warn, log: console.log };
  const lines = [];
  console.error = (...a) => lines.push(a.map(String).join(' '));
  console.warn = (...a) => lines.push(a.map(String).join(' '));
  console.log = (...a) => lines.push(a.map(String).join(' '));
  return fn(lines).finally(() => Object.assign(console, saved));
}

test('a 500 on the document push is retried once on the SAME session and setup succeeds', async () => {
  let createCalls = 0;
  let docCalls = 0;
  let briefCalls = 0;
  const docSessions = [];
  const restore = stubEngine({
    createSession: async () => { createCalls++; return `sess-${createCalls}`; },
    pushDocument: async (sid) => {
      docCalls++;
      docSessions.push(sid);
      if (docCalls === 1) throw engine500('document');
    },
    pushBrief: async () => { briefCalls++; },
  });
  try {
    await quiet(async (lines) => {
      const res = await aiController.setupSession(makeContent('c-5xx-doc'), { reuseSession: false });
      assert.strictEqual(res.sessionId, 'sess-1');
      assert.strictEqual(createCalls, 1, 'the session is NOT recreated on a 5xx');
      assert.strictEqual(docCalls, 2, 'document pushed twice (500, then ok)');
      assert.deepStrictEqual(docSessions, ['sess-1', 'sess-1'], 'retry targets the same session');
      assert.strictEqual(briefCalls, 1, 'the brief push that succeeded is not repeated');
      assert.ok(lines.some((l) => /transient failure on fatal push/.test(l)), 'the retry is logged');
    });
  } finally {
    restore();
    aiController.contentSessionMap.delete('c-5xx-doc');
  }
});

test('a 500 on the brief push is retried once and setup succeeds', async () => {
  let briefCalls = 0;
  let docCalls = 0;
  const restore = stubEngine({
    createSession: async () => 'sess-b',
    pushDocument: async () => { docCalls++; },
    pushBrief: async () => { briefCalls++; if (briefCalls === 1) throw engine500('brief'); },
  });
  try {
    await quiet(async () => {
      const res = await aiController.setupSession(makeContent('c-5xx-brief'), { reuseSession: false });
      assert.strictEqual(res.sessionId, 'sess-b');
      assert.strictEqual(briefCalls, 2);
      assert.strictEqual(docCalls, 1, 'only the failed task is repeated');
    });
  } finally {
    restore();
    aiController.contentSessionMap.delete('c-5xx-brief');
  }
});

// Phase 6 review: the context files task waits for the ASSEMBLED brief, which
// is handed over before the brief push. So a failed brief push does not cost
// the run its research notes, and the retry must not push them a second time.
test('a brief push that recovers on the retry: context files are pushed exactly once', async () => {
  let briefCalls = 0;
  const ctxPushes = [];
  const restore = stubEngine({
    createSession: async () => 'sess-ctx',
    pushBrief: async () => { briefCalls++; if (briefCalls === 1) throw engine500('brief'); },
    pushContextFiles: async (sid, files) => { ctxPushes.push([sid, Object.keys(files)]); },
  });
  try {
    await quiet(async () => {
      await aiController.setupSession(makeContent('c-5xx-ctx'), { reuseSession: false });
      assert.strictEqual(briefCalls, 2);
      assert.strictEqual(ctxPushes.length, 1, 'context files pushed exactly once (first pass), not repeated by the retry');
      assert.strictEqual(ctxPushes[0][0], 'sess-ctx');
      assert.ok(ctxPushes[0][1].includes('seo-targets.md'));
    });
  } finally {
    restore();
    aiController.contentSessionMap.delete('c-5xx-ctx');
  }
});

test('two 500s end in a neutral retryable error, never the raw engine string', async () => {
  let briefCalls = 0;
  let createCalls = 0;
  const restore = stubEngine({
    createSession: async () => { createCalls++; return 'sess-c'; },
    pushBrief: async () => { briefCalls++; throw engine500('brief'); },
  });
  try {
    await quiet(async (lines) => {
      let caught;
      try {
        await aiController.setupSession(makeContent('c-5xx-twice'), { reuseSession: false });
      } catch (e) { caught = e; }
      assert.ok(caught, 'setup throws');
      assert.strictEqual(briefCalls, 2, 'exactly one retry');
      assert.strictEqual(createCalls, 1, 'no session recreation');
      assert.strictEqual(caught.code, 'ai_start_failed');
      assert.strictEqual(caught.message, 'The AI could not start. Nothing was charged. Try again.');
      assert.strictEqual(caught.retryable, true);
      assert.doesNotMatch(caught.message, /Writing Engine|\(500\)|push brief/);
      assert.ok(lines.some((l) => /setupSession FAILED/.test(l) && /task=brief/.test(l) && /status=500/.test(l)),
        'the failure leaves a timing line with the task and status');

      const p = clientPresenter.presentError(caught, { scope: 'test', log: () => {} });
      assert.strictEqual(p.status, 503, 'answered on a status Cloudflare passes through');
      assert.strictEqual(p.code, 'ai_start_failed');
    });
  } finally {
    restore();
    aiController.contentSessionMap.delete('c-5xx-twice');
  }
});

test('a 4xx on a fatal push is not retried and keeps its own error', async () => {
  let docCalls = 0;
  const restore = stubEngine({
    createSession: async () => 'sess-d',
    pushDocument: async () => {
      docCalls++;
      const e = new Error('Writing Engine: push document failed (400)');
      e.status = 400;
      throw e;
    },
  });
  try {
    await quiet(async () => {
      await assert.rejects(
        () => aiController.setupSession(makeContent('c-4xx'), { reuseSession: false }),
        (e) => e.status === 400 && e.code !== 'ai_start_failed',
      );
      assert.strictEqual(docCalls, 1);
    });
  } finally {
    restore();
    aiController.contentSessionMap.delete('c-4xx');
  }
});

test('a dropped connection on a fatal push is treated like a 5xx', async () => {
  let docCalls = 0;
  const restore = stubEngine({
    createSession: async () => 'sess-e',
    pushDocument: async () => {
      docCalls++;
      if (docCalls === 1) {
        const e = new TypeError('fetch failed');
        e.cause = { code: 'ECONNRESET' };
        throw e;
      }
    },
  });
  try {
    await quiet(async () => {
      await aiController.setupSession(makeContent('c-net'), { reuseSession: false });
      assert.strictEqual(docCalls, 2);
    });
  } finally {
    restore();
    aiController.contentSessionMap.delete('c-net');
  }
});
