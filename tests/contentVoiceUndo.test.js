'use strict';

// Brand Voice round 3 (agency report, 7 Dec 2026), the AI-route side:
//  - C1: an Undo reported by the editor resets the AI's memory of the article
//    (the warm engine session is not reused) and the replayed history says
//    the change was undone, without its text.
//  - UX 7.2: the article's own voice and writer (Content.voiceChoice) decide
//    what every AI run uses.

const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
mongoose.set('bufferCommands', false);

const BrandVoice = require('../src/models/BrandVoice');
const Avatar = require('../src/models/Avatar');
const Content = require('../src/models/Content');
const contentVoice = require('../src/services/contentVoice');
const threadService = require('../src/services/threadService');
const writingEngine = require('../src/services/writingEngine');
const aiController = require('../src/controllers/aiController');
const contentVoiceController = require('../src/controllers/contentVoiceController');

const VOICE_A = '64b000000000000000000001';
const VOICE_B = '64b000000000000000000002';
const AVATAR_D = '64b0000000000000000000d1';
const AVATAR_OFF = '64b0000000000000000000d2';
const WS = '64b0000000000000000000ff';

function lean(value) {
  return { lean: async () => value, select() { return this; }, sort() { return this; } };
}

function stub(obj, key, fn) {
  const saved = obj[key];
  obj[key] = fn;
  return () => { obj[key] = saved; };
}

// ── contentVoice ────────────────────────────────────────────────────────

test('choiceOf: unset, none, a voice id, junk; the writer only once chosen', () => {
  assert.deepStrictEqual(contentVoice.choiceOf({}), { voice: 'workspace', avatarId: null, avatarChosen: false });
  assert.deepStrictEqual(contentVoice.choiceOf({ voiceChoice: { voice: 'none' } }).voice, 'none');
  assert.deepStrictEqual(contentVoice.choiceOf({ voiceChoice: { voice: VOICE_A } }).voice, VOICE_A);
  assert.deepStrictEqual(contentVoice.choiceOf({ voiceChoice: { voice: '<script>' } }).voice, 'workspace');
  // A stored avatarId without avatarChosen is not a choice.
  assert.deepStrictEqual(contentVoice.choiceOf({ voiceChoice: { avatarId: AVATAR_D } }).avatarId, null);
  assert.deepStrictEqual(contentVoice.choiceOf({ voiceChoice: { avatarId: AVATAR_D, avatarChosen: true } }).avatarId, AVATAR_D);
});

test('resolveBrandVoice: no voice, the article voice, a deleted voice falls back, the workspace voice', async () => {
  const queries = [];
  const restore = stub(BrandVoice, 'findOne', (q) => {
    queries.push(q);
    if (q._id === VOICE_A) return lean({ _id: VOICE_A, name: 'Expert', active: false, chosenAt: new Date() });
    if (q._id === VOICE_B) return lean(null); // deleted or locked
    if (q.active === true) return lean({ _id: 'ws-voice', name: 'Friendly', active: true, chosenAt: new Date() });
    return lean(null);
  });
  try {
    const none = await contentVoice.resolveBrandVoice({ workspaceId: WS, voiceChoice: { voice: 'none' } });
    assert.deepStrictEqual(none, { brandVoice: null, source: 'article' });
    assert.strictEqual(queries.length, 0, '"none" reads nothing');

    const own = await contentVoice.resolveBrandVoice({ workspaceId: WS, voiceChoice: { voice: VOICE_A } });
    assert.strictEqual(own.source, 'article');
    assert.strictEqual(own.brandVoice._id, VOICE_A, 'an article voice is used even when it is off on the Brand Voice page');
    assert.deepStrictEqual(queries[0].locked, { $ne: true }, 'a voice locked by a downgrade is never used');

    const gone = await contentVoice.resolveBrandVoice({ workspaceId: WS, voiceChoice: { voice: VOICE_B } });
    assert.strictEqual(gone.source, 'workspace');
    assert.strictEqual(gone.brandVoice._id, 'ws-voice');

    const def = await contentVoice.resolveBrandVoice({ workspaceId: WS });
    assert.strictEqual(def.source, 'workspace');
    assert.strictEqual(def.brandVoice._id, 'ws-voice');
  } finally {
    restore();
  }
});

test('loadSessionVoice: the article writer wins over the run avatarId once chosen; before that the run decides', async () => {
  const avatarIds = [];
  const r1 = stub(BrandVoice, 'findOne', () => lean(null));
  const r2 = stub(Avatar, 'findOne', (q) => { avatarIds.push(String(q._id)); return lean({ _id: q._id, name: 'Dana', active: true }); });
  try {
    const chosenNone = { _id: 'c1', workspaceId: WS, contentNumber: 1, voiceChoice: { voice: 'workspace', avatarChosen: true, avatarId: null } };
    const a = await aiController.loadSessionVoice(chosenNone, AVATAR_D);
    assert.strictEqual(a.avatar, null, 'the article chose no writer: a stale tab sending Dana is ignored');
    assert.strictEqual(avatarIds.length, 0);

    const chosenDana = { _id: 'c2', workspaceId: WS, contentNumber: 2, voiceChoice: { voice: 'workspace', avatarChosen: true, avatarId: AVATAR_D } };
    const b = await aiController.loadSessionVoice(chosenDana, undefined);
    assert.strictEqual(String(b.avatar._id), AVATAR_D);

    const notChosen = { _id: 'c3', workspaceId: WS, contentNumber: 3 };
    const c = await aiController.loadSessionVoice(notChosen, AVATAR_OFF);
    assert.strictEqual(String(c.avatar._id), AVATAR_OFF, 'without an article choice the run avatarId is used, as before');
  } finally {
    r1();
    r2();
  }
});

// ── C1: replay ──────────────────────────────────────────────────────────

test('replay: an undone run is a note without its text; partly undone keeps the text after a note', () => {
  const rows = [
    { seq: 1, kind: 'user', text: 'Add a section on ROI after the pricing section', meta: { origin: 'typed', runId: 'r1' } },
    { seq: 2, kind: 'assistant', text: 'I added "How to Measure CRM ROI" with 5 steps: We see it as the digital heart...', meta: { runId: 'r1', runState: 'undone', docWrites: 2 } },
    { seq: 3, kind: 'user', text: 'Rewrite the intro', meta: { origin: 'typed', runId: 'r2' } },
    { seq: 4, kind: 'assistant', text: 'I rewrote the first paragraph.', meta: { runId: 'r2', runState: 'partly_undone', docWrites: 1 } },
    { seq: 5, kind: 'user', text: 'Fix the FAQ', meta: { origin: 'typed', runId: 'r3' } },
    { seq: 6, kind: 'assistant', text: 'Fixed both answers.', meta: { runId: 'r3', runState: 'applied', docWrites: 1 } },
  ];
  const out = threadService.shapeThreadForReplay(rows);
  const undone = out[1].content;
  assert.match(undone, /writer undid this change/);
  assert.doesNotMatch(undone, /digital heart|ROI/, 'the undone text never reaches the model');
  assert.match(out[3].content, /undid part of this change/);
  assert.match(out[3].content, /I rewrote the first paragraph\./);
  assert.strictEqual(out[5].content, 'Fixed both answers.', 'an applied run replays as before');
});

// ── C1: the warm session after an Undo ─────────────────────────────────

test('forgetUndoneRuns: the next freeform run does not reuse the session that remembers the undone edits', async () => {
  const ENGINE_PUSH = ['pushDocument', 'pushBrief', 'pushContextFiles', 'pushBrandVoice', 'pushImageStyle', 'pushMode', 'pushPlan', 'pushCFSConfig', 'seedMessages'];
  const saved = { createSession: writingEngine.createSession };
  for (const m of ENGINE_PUSH) { saved[m] = writingEngine[m]; writingEngine[m] = async () => {}; }
  let created = 0;
  writingEngine.createSession = async () => { created++; return `fresh-${created}`; };
  const content = { _id: { toString: () => 'c-undo' }, workspaceId: 'w1', contentNumber: 9, blocks: [{ type: 'p', text: 'Body text.' }], mode: 'chat' };
  try {
    aiController.rememberSession('c-undo', 'warm-1');
    const reused = await aiController.setupSession(content, { reuseSession: true });
    assert.strictEqual(reused.sessionId, 'warm-1', 'before any Undo the warm session is reused');
    assert.strictEqual(created, 0);

    assert.strictEqual(aiController.forgetUndoneRuns(content, 'test'), true);
    const after = await aiController.setupSession(content, { reuseSession: true });
    assert.strictEqual(after.sessionId, 'fresh-1', 'after an Undo the run starts a fresh session');
    const entry = aiController.contentSessionMap.get('c-undo');
    assert.strictEqual(entry.sessionId, 'fresh-1');
    assert.ok(entry.sessionIds.has('warm-1'), 'a detached run on the old session keeps its tenancy');
    assert.ok(!entry.memoryStale, 'the fresh session is reused by the run after it');

    const again = await aiController.setupSession(content, { reuseSession: true });
    assert.strictEqual(again.sessionId, 'fresh-1');
  } finally {
    writingEngine.createSession = saved.createSession;
    for (const m of ENGINE_PUSH) writingEngine[m] = saved[m];
    aiController.contentSessionMap.delete('c-undo');
  }
});

function mockRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

test('POST /ai/run-state: undone and a redo (applied) reset the warm session; a teammate\'s refused undo keeps it', async () => {
  let answer = 'ok';
  const restoreState = stub(threadService, 'setRunState', async () => answer);
  const content = { _id: { toString: () => 'c-rs' }, contentNumber: 4, workspaceId: 'w1' };
  try {
    const req = (state) => ({ params: { contentNumber: '4' }, body: { runId: 'run-12345678', state }, user: { userId: 'u1' }, workspace: { _id: 'w1' }, _prefetchedContent: content });

    aiController.rememberSession('c-rs', 'warm-rs');
    let res = mockRes();
    await aiController.runState(req('undone'), res);
    assert.deepStrictEqual(res.body, { runState: 'undone' });
    assert.strictEqual(aiController.contentSessionMap.get('c-rs').memoryStale, true);

    // Round 3 trace C1-D7: a redo after a run in between must re-seed too.
    aiController.rememberSession('c-rs', 'warm-rs2');
    res = mockRes();
    await aiController.runState(req('applied'), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(aiController.contentSessionMap.get('c-rs').memoryStale, true);

    // Round 2 trace: a teammate's undo is refused for the record (QA R9), and
    // the warm session is kept: its edit calls are there for the engine's own
    // Undo check, while a fresh one would replay the unmarked row as applied.
    aiController.rememberSession('c-rs', 'warm-rs3');
    answer = 'not_owner';
    res = mockRes();
    await aiController.runState(req('undone'), res);
    assert.strictEqual(res.statusCode, 403);
    assert.ok(!aiController.contentSessionMap.get('c-rs').memoryStale);
  } finally {
    restoreState();
    aiController.contentSessionMap.delete('c-rs');
  }
});

test('GET /ai/voice: stored flag, a deleted chosen voice falls back with missingChoice, locked voices listed', async () => {
  const LOCKED = 'cccccccccccccccccccccccc';
  const content = { _id: 'cv9', workspaceId: WS, contentNumber: 9, voiceChoice: { voice: VOICE_B, avatarChosen: false } };
  const restores = [
    stub(Content, 'findByNumber', async () => content),
    stub(BrandVoice, 'find', () => lean([
      { _id: VOICE_A, name: 'Client A', active: false, chosenAt: new Date() },
      { _id: LOCKED, name: 'Old plan voice', active: true, chosenAt: new Date(), locked: true },
    ])),
    // The chosen VOICE_B is gone; the workspace's voice in use is the locked one.
    stub(BrandVoice, 'findOne', (q) => lean(q && q._id === VOICE_B ? null : { _id: LOCKED, name: 'Old plan voice', active: true, locked: true, settings: {} })),
    stub(Avatar, 'find', () => lean([])),
  ];
  try {
    const res = mockRes();
    await contentVoiceController.getVoice({ params: { contentNumber: '9' }, user: { userId: 'u1' }, workspace: { _id: WS } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.choice.stored, true);
    assert.strictEqual(res.body.missingChoice, true);
    assert.strictEqual(res.body.choice.voice, 'workspace', 'the effective choice');
    const locked = res.body.voices.find((v) => v.id === LOCKED);
    assert.ok(locked && locked.locked === true, 'a locked voice is listed, marked locked');
    assert.ok(!res.body.voices.find((v) => v.id === VOICE_A).locked);
  } finally {
    for (const r of restores) r();
  }
});

// ── UX 7.2: PUT /ai/voice validation ───────────────────────────────────

test('PUT /ai/voice: validation, missing voice, writer switched off, and a saved choice', async () => {
  const updates = [];
  const content = { _id: 'cv1', workspaceId: WS, contentNumber: 5, voiceChoice: undefined };
  const restores = [
    stub(Content, 'findByNumber', async () => content),
    stub(Content, 'updateOne', async (filter, update, opts) => { updates.push({ filter, update, opts }); return { modifiedCount: 1 }; }),
    stub(BrandVoice, 'exists', async (q) => (q._id === VOICE_A ? { _id: VOICE_A } : null)),
    stub(BrandVoice, 'find', () => lean([])),
    stub(BrandVoice, 'findOne', () => lean(null)),
    stub(Avatar, 'find', () => lean([])),
    stub(Avatar, 'findOne', (q) => {
      if (String(q._id) === AVATAR_D) return lean({ _id: AVATAR_D, name: 'Dana', active: true });
      if (String(q._id) === AVATAR_OFF) return lean({ _id: AVATAR_OFF, active: false });
      return lean(null);
    }),
  ];
  const call = async (body) => {
    const res = mockRes();
    await contentVoiceController.putVoice({ params: { contentNumber: '5' }, body, user: { userId: 'u1' }, workspace: { _id: WS } }, res);
    return res;
  };
  try {
    assert.strictEqual((await call({})).statusCode, 400);
    assert.strictEqual((await call({ voice: 'bogus' })).body.code, 'INVALID_VOICE');
    assert.strictEqual((await call({ voice: VOICE_B })).body.code, 'VOICE_NOT_FOUND');
    assert.strictEqual((await call({ avatarId: 42 })).body.code, 'INVALID_AVATAR');
    assert.strictEqual((await call({ avatarId: AVATAR_OFF })).body.code, 'AVATAR_OFF');
    assert.strictEqual(updates.length, 0, 'nothing is saved for a refused choice');

    const ok = await call({ voice: VOICE_A });
    assert.strictEqual(ok.statusCode, 200);
    assert.strictEqual(updates.length, 1);
    const set = updates[0].update.$set;
    assert.strictEqual(set['voiceChoice.voice'], VOICE_A);
    assert.strictEqual(set['voiceChoice.avatarChosen'], false, 'a voice-only change on a new article keeps the run writer rule');
    assert.deepStrictEqual(updates[0].opts, { timestamps: false }, 'not article text: updatedAt and revision stay');
    assert.ok(ok.body.resolved && typeof ok.body.resolved.signature === 'string');

    const writer = await call({ avatarId: AVATAR_D });
    assert.strictEqual(writer.statusCode, 200);
    const set2 = updates[1].update.$set;
    assert.strictEqual(String(set2['voiceChoice.avatarId']), AVATAR_D);
    assert.strictEqual(set2['voiceChoice.avatarChosen'], true);
    assert.ok(!('voiceChoice.voice' in set2) || set2['voiceChoice.voice'] === 'workspace');

    const none = await call({ avatarId: null });
    assert.strictEqual(none.statusCode, 200);
    assert.strictEqual(updates[2].update.$set['voiceChoice.avatarId'], null);
    assert.strictEqual(updates[2].update.$set['voiceChoice.avatarChosen'], true, '"None" is a choice too');
  } finally {
    for (const r of restores) r();
  }
});

test('voice signature changes with the voice settings and the choice, and only then', () => {
  const p1 = { content: 'guide', rules: { perspective: 'they' } };
  const p2 = { content: 'guide', rules: { perspective: 'we' } };
  const c = { voice: 'workspace', avatarId: null, avatarChosen: false };
  assert.strictEqual(contentVoice.voiceSignature(p1, c), contentVoice.voiceSignature({ ...p1 }, { ...c }));
  assert.notStrictEqual(contentVoice.voiceSignature(p1, c), contentVoice.voiceSignature(p2, c));
  assert.notStrictEqual(contentVoice.voiceSignature(p1, c), contentVoice.voiceSignature(p1, { ...c, voice: 'none' }));
});

// ── M3: a Check again list keeps the voice it was checked with ──────────

test('review list: the voice signature is stored with a checked list and read back; junk is dropped', () => {
  const reviewList = require('../src/services/reviewList');
  const list = { total: 0, items: [] };
  const upd = reviewList.reviewListStoreUpdate(list, { runId: 'r', docHash: 'abc123', voiceSignature: 'a1b2c3d4e5f60718293a' });
  const head = upd[0].$set.reviewList.$mergeObjects[0].$literal;
  assert.strictEqual(head.voiceSignature, 'a1b2c3d4e5f60718293a');
  const junk = reviewList.reviewListStoreUpdate(list, { voiceSignature: '<script>' });
  assert.ok(!('voiceSignature' in junk[0].$set.reviewList.$mergeObjects[0].$literal));
  const back = reviewList.storedReviewList({ total: 0, items: [], voiceSignature: 'a1b2c3d4e5f60718293a', checks: {} });
  assert.strictEqual(back.voiceSignature, 'a1b2c3d4e5f60718293a');
});

// ── Round 3 trace N2/N3: the "we" voice and the reader ────────────────────

test('trace N2: a brief asking for second person is no clash with a "we" voice that allows "you"', () => {
  const sessionVoice = require('../src/services/sessionVoice');
  const brief = 'Write in second person and keep it simple.';
  assert.strictEqual(sessionVoice.briefVoiceConflict(brief, { perspective: 'we' }), null);
  const banned = sessionVoice.briefVoiceConflict(brief, { perspective: 'we', avoidWords: ['you', 'your'] });
  assert.ok(banned && /second person/.test(banned.message), 'a "we" voice that bans "you" still clashes');
  assert.ok(sessionVoice.briefVoiceConflict(brief, { perspective: 'they' }), 'a "they" voice still clashes');
});

test('trace N3: a writer that bans "you" makes the voice guide name the reader in the third person', () => {
  const sessionVoice = require('../src/services/sessionVoice');
  const voice = { name: 'Formal', settings: { perspective: 'we', formality: 80, warmth: 50, humor: 20, technicality: 50, sentenceStyle: 'short' } };
  const plain = sessionVoice.sessionVoicePayload(voice, null);
  assert.match(plain.content, /Write "your team" or "your business"/);
  const writer = { name: 'Dana', vocabulary: { avoids: ['you'] } };
  const withWriter = sessionVoice.sessionVoicePayload(voice, writer);
  assert.match(withWriter.content, /Name the reader in the third person/);
  assert.ok(withWriter.rules.avoidWords.includes('you'));
});

// ── Round 2 trace (backend) ────────────────────────────────────────────

test('round 2: a partial run with a reason-less code still says to run it again', () => {
  const runEnd = require('../src/services/runEnd');
  const next = runEnd._nextLine || runEnd.nextLine;
  if (typeof next !== 'function') return; // not exported: covered by the run-end suite
  assert.strictEqual(next({ code: 'no_change', partial: true }), 'Run the command again to finish.');
  assert.strictEqual(next({ code: 'kept_existing', partial: true }), '');
});

test('round 2: a stopped-and-reverted run whose change came back replays without the reverted marker', () => {
  const replay = threadService._replayText || threadService.replayText;
  if (typeof replay !== 'function') return;
  const row = { kind: 'assistant', text: 'Added the ROI section.\n\n(this run was stopped and its changes were reverted)', meta: { reverted: true, runState: 'applied' } };
  assert.strictEqual(replay(row), 'Added the ROI section.');
  assert.match(replay({ ...row, meta: { reverted: true } }), /not in the article now/);
});
