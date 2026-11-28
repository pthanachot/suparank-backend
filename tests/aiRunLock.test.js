/**
 * QA Nov 2026 B86: the AI run lock on the content document, against a REAL
 * (in-memory) MongoDB through the real updateContent.
 *
 * While a run started from tab A holds the document, a body-changing save from
 * tab B is refused with 409 AI_RUN_ACTIVE; a body-neutral save from B and every
 * save from A pass; the lock is released by A's first body save after the run,
 * by release(), and by expiry.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Content = require('../src/models/Content');
const contentController = require('../src/controllers/contentController');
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
let n = 8600;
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
const tick = () => new Promise((r) => setTimeout(r, 30));

test('pure rules: active only before expiry; only a different writer is blocked', () => {
  const now = 1_000_000;
  const lock = { runId: 'r1', writerId: TAB_A, expiresAt: new Date(now + 1000) };
  assert.equal(aiRunLock.isActive(lock, now), true);
  assert.equal(aiRunLock.isActive(lock, now + 1000), false, 'expired at expiresAt');
  assert.equal(aiRunLock.isActive(undefined, now), false);
  assert.equal(aiRunLock.isActive({ runId: 'r1', expiresAt: new Date(now + 1000) }, now), false, 'no owner, no lock');
  assert.equal(aiRunLock.blocksWriter(lock, { id: TAB_B, seq: 1 }, now), true);
  assert.equal(aiRunLock.blocksWriter(lock, null, now), true, 'a save with no writer is not the owner');
  assert.equal(aiRunLock.blocksWriter(lock, { id: TAB_A, seq: 9 }, now), false);
  assert.equal(aiRunLock.blocksWriter(lock, { id: TAB_B, seq: 1 }, now + 5000), false, 'expired lock blocks nobody');
});

test('parseWriterId accepts the writer.id shape only', () => {
  assert.equal(aiRunLock.parseWriterId(TAB_A), TAB_A);
  for (const bad of [undefined, null, '', 'short', 'has space here', { $ne: 1 }, 'x'.repeat(65)]) {
    assert.equal(aiRunLock.parseWriterId(bad), null, JSON.stringify(bad));
  }
});

test('acquire without a valid writer id takes no lock (old frontend)', async () => {
  const { num, id } = await makeDoc();
  assert.equal(await aiRunLock.acquire(Content, id, { runId: 'r1', writerId: undefined, userId: 'u' }), false);
  assert.equal((await stored(num)).aiRun, undefined);
  const r = await put(num, { title: 'typed', baseRevision: 0, writer: { id: TAB_B, seq: 1 } });
  assert.equal(r.statusCode, 200);
});

test('another tab: body-changing save is refused with 409 AI_RUN_ACTIVE and nothing is written', async () => {
  const { num, id } = await makeDoc();
  assert.equal(await aiRunLock.acquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: 'u' }), true);
  const r = await put(num, { title: 'typed in tab B', blocks: BLOCKS, baseRevision: 0, writer: { id: TAB_B, seq: 1 } });
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.code, 'AI_RUN_ACTIVE');
  assert.equal(r.body.runId, 'r1');
  // QA R5 B86: the copy says what really happens (no "will be kept" promise).
  assert.equal(r.body.message, 'The AI is editing this article in another tab. Your typing here is not saved yet. It is saved when the AI finishes. If the AI changed the same paragraph, you will choose which version to keep.');
  assert.ok(!r.body.message.includes('—'), 'no em dash in user copy');
  const s = await stored(num);
  assert.equal(s.title, 'orig');
  assert.equal(s.revision || 0, 0, 'revision not bumped by a refused save');
});

test('another tab: a save that does not change the body still passes (score-only autosave)', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.acquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: 'u' });
  // A draft autosave always carries blocks; identical blocks are not a change.
  const same = await put(num, { title: 'orig', blocks: BLOCKS, score: 71, baseRevision: 0, writer: { id: TAB_B, seq: 1 } });
  assert.equal(same.statusCode, 200);
  const scoreOnly = await put(num, { score: 72 });
  assert.equal(scoreOnly.statusCode, 200);
  assert.equal((await stored(num)).score, 72);
});

test('the AI tab itself can save during and after the run; its post-run save releases the lock', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.acquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: 'u' });
  const during = await put(num, { title: 'A during', baseRevision: 0, writer: { id: TAB_A, seq: 1 } });
  assert.equal(during.statusCode, 200);
  await tick();
  assert.ok((await stored(num)).aiRun, 'a save while the run is live keeps the lock');

  await aiRunLock.markEnded(Content, id, 'r1');
  const s1 = await stored(num);
  assert.equal(s1.aiRun.ended, true);
  // Still locked for others during the grace period: the owner has not saved the AI edits yet.
  const b = await put(num, { title: 'B sneaks in', baseRevision: 1, writer: { id: TAB_B, seq: 1 } });
  assert.equal(b.statusCode, 409);
  assert.equal(b.body.code, 'AI_RUN_ACTIVE');

  const post = await put(num, { title: 'A with AI edits', baseRevision: 1, writer: { id: TAB_A, seq: 2 } });
  assert.equal(post.statusCode, 200, 'the owner post-run save succeeds (no revision conflict)');
  await tick();
  const s2 = await stored(num);
  assert.equal(s2.title, 'A with AI edits');
  assert.equal(s2.aiRun, undefined, 'released by the owner save');

  // Tab B, now unlocked, is an ordinary stale writer: the existing revision conflict, not a silent overwrite.
  const b2 = await put(num, { title: 'B after', baseRevision: 1, writer: { id: TAB_B, seq: 2 } });
  assert.equal(b2.statusCode, 409);
  assert.equal(b2.body.error, 'revision_conflict');
  const b3 = await put(num, { title: 'B after reload', baseRevision: 2, writer: { id: TAB_B, seq: 3 } });
  assert.equal(b3.statusCode, 200);
});

test('expiry releases the lock (crash safety) and release() is identity-checked', async () => {
  const { num, id } = await makeDoc();
  const longAgo = Date.now() - aiRunLock.LIVE_TTL_MS - 1000;
  await aiRunLock.acquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: 'u' }, longAgo);
  const r = await put(num, { title: 'B after crash', baseRevision: 0, writer: { id: TAB_B, seq: 1 } });
  assert.equal(r.statusCode, 200, 'an expired lock blocks nobody');

  await aiRunLock.acquire(Content, id, { runId: 'r2', writerId: TAB_A, userId: 'u' });
  await aiRunLock.release(Content, id, 'r1'); // an older run must not drop the newer lock
  assert.equal((await stored(num)).aiRun.runId, 'r2');
  await aiRunLock.extend(Content, id, 'r1');
  await aiRunLock.release(Content, id, 'r2');
  assert.equal((await stored(num)).aiRun, undefined);
});

test('heartbeat extends the expiry of the matching run only', async () => {
  const { num, id } = await makeDoc();
  const t0 = Date.now() - 60_000;
  await aiRunLock.acquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: 'u' }, t0);
  const before1 = new Date((await stored(num)).aiRun.expiresAt).getTime();
  await aiRunLock.extend(Content, id, 'r1');
  const after1 = new Date((await stored(num)).aiRun.expiresAt).getTime();
  assert.ok(after1 > before1 + 30_000);
});

// ═══ REVIEW: data-loss hunt ═══
const aiRunLedger = require('../src/services/aiRunLedger');

test('REVIEW: an identical-body autosave from another tab during the run does not bump the revision, so the AI tab post-run save still lands', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.acquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: 'u' });
  // Tab B autosaves the same body with a score (what an idle second tab sends).
  const b = await put(num, { title: 'orig', blocks: BLOCKS, score: 55, baseRevision: 0, writer: { id: TAB_B, seq: 1 } });
  assert.equal(b.statusCode, 200);
  const mid = await stored(num);
  assert.equal(mid.score, 55, 'the non-body part is saved');
  assert.equal(mid.revision || 0, 0, 'the revision is the body revision: untouched');
  assert.equal(mid.lastWriter, undefined, 'tab B did not become the last writer');
  await aiRunLock.markEnded(Content, id, 'r1');
  const a = await put(num, { title: 'A with AI edits', blocks: BLOCKS, baseRevision: 0, writer: { id: TAB_A, seq: 1 } });
  assert.equal(a.statusCode, 200, 'no revision conflict for the AI tab: ' + JSON.stringify(a.body && a.body.error));
  assert.equal((await stored(num)).title, 'A with AI edits');
});

test('REVIEW: the lock is part of the conditional write (a run that starts between the check and the write still wins)', async () => {
  const { num, id } = await makeDoc();
  // The pre-check sees no lock; the lock is taken before the write.
  const real = aiRunLock.checkSave;
  let calls = 0;
  aiRunLock.checkSave = async (...args) => {
    calls++;
    if (calls === 1) {
      const out = await real(...args);
      await aiRunLock.acquire(Content, id, { runId: 'r-race', writerId: TAB_A, userId: 'u' });
      return out;
    }
    return real(...args);
  };
  try {
    const r = await put(num, { title: 'B typed', blocks: BLOCKS, baseRevision: 0, writer: { id: TAB_B, seq: 1 } });
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'AI_RUN_ACTIVE');
    assert.equal(r.body.runId, 'r-race');
  } finally {
    aiRunLock.checkSave = real;
  }
  const s = await stored(num);
  assert.equal(s.title, 'orig', 'nothing written under the lock');
  assert.equal(s.revision || 0, 0);
});

test('REVIEW: writeFilter matches no lock, an expired lock and the owner; never another writer or a writerless save', async () => {
  const { id } = await makeDoc();
  const hit = async (writer, now) => !!(await Content.findOne({ _id: id, ...aiRunLock.writeFilter(writer, now) }, { _id: 1 }).lean());
  assert.equal(await hit({ id: TAB_B, seq: 1 }), true, 'no lock');
  assert.equal(await hit(null), true, 'no lock, no writer (API save)');
  await aiRunLock.acquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: 'u' });
  assert.equal(await hit({ id: TAB_A, seq: 1 }), true, 'owner');
  assert.equal(await hit({ id: TAB_B, seq: 1 }), false, 'other tab');
  assert.equal(await hit(null), false, 'writerless save');
  assert.equal(await hit({ id: TAB_B, seq: 1 }, Date.now() + aiRunLock.LIVE_TTL_MS + 1), true, 'expired');
});

test('REVIEW: a save without content fields (status, score, published URL) is never blocked by the lock', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.acquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: 'u' });
  const r = await put(num, { score: 80, wordCount: 12 });
  assert.equal(r.statusCode, 200);
  assert.equal((await stored(num)).score, 80);
});

test('REVIEW: the owner save of a CHANGED body after the run is recorded on the run (applied evidence); an unchanged one is not', async () => {
  const store = aiRunLedger.memoryStore();
  aiRunLedger._setStore(store);
  try {
    const { num, id } = await makeDoc();
    await aiRunLedger.startRun({ runId: 'r-own-1', contentId: id, userId: 'u', sessionId: 's', mode: 'sequential', billingClass: 'fullDocPass', reviewRun: true });
    await aiRunLock.acquire(Content, id, { runId: 'r-own-1', writerId: TAB_A, userId: 'u' });
    // During the run: not evidence.
    await put(num, { title: 'typed before', blocks: BLOCKS, baseRevision: 0, writer: { id: TAB_A, seq: 1 } });
    await tick();
    assert.equal(store.rows[0].ownerSavedAt, null);
    await aiRunLock.markEnded(Content, id, 'r-own-1');
    // After the run, body unchanged (a discard followed by an idle autosave): not evidence.
    const same = await put(num, { title: 'typed before', blocks: BLOCKS, baseRevision: 1, writer: { id: TAB_A, seq: 2 } });
    assert.equal(same.statusCode, 200);
    await tick();
    assert.equal(store.rows[0].ownerSavedAt, null);

    await aiRunLock.acquire(Content, id, { runId: 'r-own-1', writerId: TAB_A, userId: 'u' });
    await aiRunLock.markEnded(Content, id, 'r-own-1');
    const changed = await put(num, { title: 'with AI edits', blocks: BLOCKS, baseRevision: 2, writer: { id: TAB_A, seq: 3 } });
    assert.equal(changed.statusCode, 200);
    await tick();
    assert.ok(store.rows[0].ownerSavedAt instanceof Date);
  } finally {
    aiRunLedger._setStore(null);
  }
});
