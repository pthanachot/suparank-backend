'use strict';

// QA R11 (stale AI plan): the writer emptied the article and asked the AI for
// a full article from scratch. setupSession skipped the push of an empty
// document, so the REUSED engine session kept the previous article and the
// AI Plan dialog showed "Expand HubSpot CRM Section" for sections that no
// longer existed. Retry Plan planned from the same copy; only a new
// conversation (a fresh session) worked. The emptied document is now pushed
// to a reused session.

const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
mongoose.set('bufferCommands', false);

const writingEngine = require('../src/services/writingEngine');
const aiController = require('../src/controllers/aiController');

const ENGINE_PUSH = ['pushDocument', 'pushBrief', 'pushContextFiles', 'pushBrandVoice', 'pushImageStyle', 'pushMode', 'pushPlan', 'pushCFSConfig'];

function makeContent(id, blocks) {
  return {
    _id: { toString: () => id },
    workspaceId: 'w1',
    contentNumber: 7,
    blocks,
    mode: 'chat',
  };
}

function stubEngine({ pushDocument }) {
  const saved = { createSession: writingEngine.createSession };
  for (const m of ENGINE_PUSH) saved[m] = writingEngine[m];
  for (const m of ENGINE_PUSH) writingEngine[m] = async () => {};
  writingEngine.pushDocument = pushDocument;
  writingEngine.createSession = async () => 'fresh-sess';
  return () => {
    writingEngine.createSession = saved.createSession;
    for (const m of ENGINE_PUSH) writingEngine[m] = saved[m];
  };
}

test('an emptied document reaches the REUSED engine session', async () => {
  const pushed = [];
  const restore = stubEngine({ pushDocument: async (sid, md) => { pushed.push([sid, md]); } });
  try {
    aiController.rememberSession('c-r11-empty', 'warm-sess');
    await aiController.setupSession(makeContent('c-r11-empty', []), { reuseSession: true });
    assert.deepStrictEqual(pushed, [['warm-sess', '']], 'the empty document replaces the previous article');
  } finally {
    restore();
    aiController.contentSessionMap.delete('c-r11-empty');
  }
});

test('a document of empty blocks counts as empty too', async () => {
  const pushed = [];
  const restore = stubEngine({ pushDocument: async (sid, md) => { pushed.push(md); } });
  try {
    aiController.rememberSession('c-r11-blank', 'warm-sess-2');
    await aiController.setupSession(makeContent('c-r11-blank', [{ type: 'p', text: '' }]), { reuseSession: true });
    assert.deepStrictEqual(pushed, [''], 'an editor left with one empty paragraph is an empty document');
  } finally {
    restore();
    aiController.contentSessionMap.delete('c-r11-blank');
  }
});

test('a fresh session starts empty, so an empty document is not pushed', async () => {
  let calls = 0;
  const restore = stubEngine({ pushDocument: async () => { calls++; } });
  try {
    const res = await aiController.setupSession(makeContent('c-r11-fresh', []), { reuseSession: true });
    assert.strictEqual(res.sessionId, 'fresh-sess');
    assert.strictEqual(calls, 0);
  } finally {
    restore();
    aiController.contentSessionMap.delete('c-r11-fresh');
  }
});

test('an older engine that refuses "" (400) does not fail the run', async () => {
  const restore = stubEngine({
    pushDocument: async () => { const e = new Error('content is required'); e.status = 400; throw e; },
  });
  try {
    aiController.rememberSession('c-r11-old', 'warm-old');
    const res = await aiController.setupSession(makeContent('c-r11-old', []), { reuseSession: true });
    assert.strictEqual(res.sessionId, 'warm-old');
  } finally {
    restore();
    aiController.contentSessionMap.delete('c-r11-old');
  }
});

test('a 400 on a real document still fails setup', async () => {
  const restore = stubEngine({
    pushDocument: async () => { const e = new Error('bad'); e.status = 400; throw e; },
  });
  try {
    aiController.rememberSession('c-r11-real', 'warm-real');
    await assert.rejects(() => aiController.setupSession(
      makeContent('c-r11-real', [{ type: 'p', text: 'Hello world, this is the body.' }]),
      { reuseSession: true },
    ));
  } finally {
    restore();
    aiController.contentSessionMap.delete('c-r11-real');
  }
});
