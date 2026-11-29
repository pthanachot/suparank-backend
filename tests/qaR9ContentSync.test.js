/**
 * QA R9 item 6: a second tab gets no notice after an AI edit.
 *
 * GET /content/:n/sync (services/contentSync, controllers/contentSyncController)
 * against a REAL (in-memory) MongoDB through the real updateContent, plus the
 * route wiring, the limiter and the global skip list.
 *   - the body goes out only to a caller that is behind (and not twice: seen)
 *   - the AI run lock is reported relative to the caller (mine, streaming)
 *     and never with a writer or user id
 *   - lastBodyEdit is stamped on every body write: 'ai' for the lock owner,
 *     'person' otherwise, never on a metrics-only or dropped-body write
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Content = require('../src/models/Content');
const contentController = require('../src/controllers/contentController');
const { getSyncState } = require('../src/controllers/contentSyncController');
const contentSync = require('../src/services/contentSync');
const imageStorage = require('../src/services/imageStorage');
const aiRunLock = require('../src/services/aiRunLock');
const { skip } = require('../src/middleware/apiRateLimit');

let restore = [];
before(async () => {
  await connect();
  await Content.init();
  const origEnabled = imageStorage.isEnabled;
  imageStorage.isEnabled = () => false;
  restore.push(() => { imageStorage.isEnabled = origEnabled; });
});
after(async () => { for (const r of restore) r(); restore = []; await disconnect(); });
beforeEach(async () => { await clear(); delete process.env.CONTENT_SYNC_POLL_MS; });

const WS = new mongoose.Types.ObjectId();
const USER = String(new mongoose.Types.ObjectId());
const TEAMMATE = String(new mongoose.Types.ObjectId());
const TAB_A = 'tabAAAAAAAAA';
const TAB_B = 'tabBBBBBBBBB';
const BLOCKS = [{ id: 'b1', type: 'p', text: 'hello' }];
let n = 9600;

async function makeDoc(extra = {}) {
  const contentNumber = n++;
  const doc = await Content.create({ userId: USER, workspaceId: WS, contentNumber, title: 'orig', blocks: BLOCKS, ...extra });
  return { num: contentNumber, id: doc._id };
}
function mockRes() {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  return res;
}
async function put(num, body, userId = USER) {
  const res = mockRes();
  await contentController.updateContent({
    workspace: { _id: WS, organizationId: null }, params: { contentNumber: String(num) }, body, user: { userId },
  }, res);
  return res;
}
async function sync(num, query = {}, userId = USER) {
  const res = mockRes();
  await getSyncState({ workspace: { _id: WS }, params: { contentNumber: String(num) }, query, user: { userId } }, res);
  return res;
}
const stored = (num) => Content.findOne({ contentNumber: num }).lean();

// ─── pure rules ───────────────────────────────────────────────

test('poll interval: 3 s by default, clamped, 0 or "off" turns the sync off', () => {
  assert.equal(contentSync.syncPollMs({}), 3000);
  assert.equal(contentSync.syncPollMs({ CONTENT_SYNC_POLL_MS: '5000' }), 5000);
  assert.equal(contentSync.syncPollMs({ CONTENT_SYNC_POLL_MS: '10' }), 1000);
  assert.equal(contentSync.syncPollMs({ CONTENT_SYNC_POLL_MS: '999999' }), 60000);
  assert.equal(contentSync.syncPollMs({ CONTENT_SYNC_POLL_MS: '0' }), 0);
  assert.equal(contentSync.syncPollMs({ CONTENT_SYNC_POLL_MS: 'off' }), 0);
  assert.equal(contentSync.syncPollMs({ CONTENT_SYNC_POLL_MS: 'junk' }), 3000);
});

test('rev and seen: whole numbers only; the body only for a caller that is behind and was not sent it', () => {
  assert.equal(contentSync.parseRev('12'), 12);
  for (const bad of [undefined, '', '-1', '1.5', 'x', ['1'], { $gt: 1 }]) assert.equal(contentSync.parseRev(bad), null, JSON.stringify(bad));
  assert.equal(contentSync.needsBody(4, null, 4), false);
  assert.equal(contentSync.needsBody(3, null, 4), true);
  assert.equal(contentSync.needsBody(null, null, 4), true);
  assert.equal(contentSync.needsBody(3, 4, 4), false, 'already sent revision 4');
  assert.equal(contentSync.needsBody(3, 4, 5), true, 'a newer one is sent');
});

test('checkSave says when the writer owns the lock (ownLock), on both owner answers only', async () => {
  const { id, num } = await makeDoc();
  const filter = { workspaceId: WS, contentNumber: num };
  const changes = () => true;
  assert.equal((await aiRunLock.checkSave(Content, filter, { id: TAB_A, seq: 1 }, changes)).ownLock, undefined, 'no lock');
  await aiRunLock.acquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: USER });
  assert.deepEqual(await aiRunLock.checkSave(Content, filter, { id: TAB_A, seq: 1 }, changes), { status: 'free', ownLock: true });
  assert.equal((await aiRunLock.checkSave(Content, filter, { id: TAB_B, seq: 1 }, changes)).ownLock, undefined);
  await aiRunLock.markEnded(Content, id, 'r1');
  const owner = await aiRunLock.checkSave(Content, filter, { id: TAB_A, seq: 2 }, changes);
  assert.equal(owner.status, 'owner');
  assert.equal(owner.ownLock, true);
});

// ─── the endpoint ─────────────────────────────────────────────

test('a tab that is behind gets the body; a current tab gets only the revision (no body read)', async () => {
  const { num } = await makeDoc();
  const saved = await put(num, { title: 'orig', blocks: [{ id: 'b1', type: 'p', text: 'changed in tab A' }], baseRevision: 0, writer: { id: TAB_A, seq: 1 } });
  assert.equal(saved.statusCode, 200);

  const behind = await sync(num, { rev: '0', writer: TAB_B });
  assert.equal(behind.statusCode, 200);
  assert.equal(behind.headers['Cache-Control'], 'no-store');
  assert.equal(behind.body.revision, 1);
  assert.equal(behind.body.content.revision, 1);
  assert.equal(behind.body.content.blocks[0].text, 'changed in tab A');
  assert.equal(behind.body.content.title, 'orig');
  assert.deepEqual(behind.body.lastEdit && { source: behind.body.lastEdit.source, byYou: behind.body.lastEdit.byYou, byThisTab: behind.body.lastEdit.byThisTab },
    { source: 'person', byYou: true, byThisTab: false });
  assert.equal(behind.body.aiRun, null);
  assert.equal(behind.body.pollMs, 3000);

  // The current tab: one projected read, no blocks.
  const projections = [];
  const orig = Content.findOne;
  Content.findOne = function (filter, projection, ...rest) { projections.push(projection); return orig.call(this, filter, projection, ...rest); };
  try {
    const current = await sync(num, { rev: '1', writer: TAB_A });
    assert.equal(current.body.revision, 1);
    assert.equal('content' in current.body, false);
    assert.equal(current.body.lastEdit.byThisTab, true, 'tab A made the last write');
    assert.equal(projections.length, 1);
    assert.equal(projections[0].blocks, undefined, 'the poll never reads the body when the tab is current');
  } finally { Content.findOne = orig; }
});

test('seen: a body already sent (the tab could not take it yet) is not sent again', async () => {
  const { num } = await makeDoc();
  await put(num, { title: 'new', baseRevision: 0, writer: { id: TAB_A, seq: 1 } });
  const again = await sync(num, { rev: '0', seen: '1', writer: TAB_B });
  assert.equal(again.body.revision, 1);
  assert.equal('content' in again.body, false);
  await put(num, { title: 'newer', baseRevision: 1, writer: { id: TAB_A, seq: 2 } });
  const newer = await sync(num, { rev: '0', seen: '1', writer: TAB_B });
  assert.equal(newer.body.content.title, 'newer', 'a newer revision is sent');
});

test('the AI run lock, relative to the caller: mine, streaming, ended; never a writer or user id', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.acquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: USER });
  const b = await sync(num, { rev: '0', writer: TAB_B });
  assert.equal(b.body.aiRun.mine, false);
  assert.equal(b.body.aiRun.streaming, true);
  assert.ok(Date.parse(b.body.aiRun.startedAt) > 0);
  const a = await sync(num, { rev: '0', writer: TAB_A });
  assert.equal(a.body.aiRun.mine, true);
  const wire = JSON.stringify(b.body) + JSON.stringify(a.body);
  assert.equal(wire.includes(TAB_A), false, 'the owner writer id is never sent');
  assert.equal(wire.includes(USER), false, 'nor the user id');
  assert.equal(wire.includes('r1'), false, 'nor the run id');

  await aiRunLock.markEnded(Content, id, 'r1');
  assert.equal((await sync(num, { rev: '0', writer: TAB_B })).body.aiRun.streaming, false, 'ended: the grace still holds the lock');
  await aiRunLock.release(Content, id, 'r1');
  assert.equal((await sync(num, { rev: '0', writer: TAB_B })).body.aiRun, null);
  // A caller with no (or a malformed) writer id is never the owner.
  await aiRunLock.acquire(Content, id, { runId: 'r2', writerId: TAB_A, userId: USER });
  assert.equal((await sync(num, { rev: '0' })).body.aiRun.mine, false);
  assert.equal((await sync(num, { rev: '0', writer: { $ne: 'x' } })).body.aiRun.mine, false);
});

test('lastBodyEdit: the AI tab\'s save is an AI edit; a teammate\'s save is not by you', async () => {
  const { num, id } = await makeDoc();
  await aiRunLock.acquire(Content, id, { runId: 'r1', writerId: TAB_A, userId: USER });
  await aiRunLock.markEnded(Content, id, 'r1');
  const ai = await put(num, { title: 'orig', blocks: [{ id: 'b1', type: 'p', text: 'AI wrote this.' }], baseRevision: 0, writer: { id: TAB_A, seq: 1 } });
  assert.equal(ai.statusCode, 200);
  assert.equal('lastBodyEdit' in ai.body.content, false, 'never in the PUT answer');
  const s1 = await stored(num);
  assert.equal(s1.lastBodyEdit.source, 'ai');
  assert.equal(s1.lastBodyEdit.userId, USER);
  const seenByB = await sync(num, { rev: '0', writer: TAB_B });
  assert.equal(seenByB.body.lastEdit.source, 'ai');
  assert.equal(seenByB.body.lastEdit.byYou, true);
  assert.equal(seenByB.body.lastEdit.byThisTab, false);

  // A teammate (another account) types: person, and not by you.
  const typed = await put(num, { title: 'orig', blocks: [{ id: 'b1', type: 'p', text: 'Teammate typed.' }], baseRevision: 1, writer: { id: TAB_B, seq: 1 } }, TEAMMATE);
  assert.equal(typed.statusCode, 200);
  const seenByA = await sync(num, { rev: '1', writer: TAB_A }, USER);
  assert.equal(seenByA.body.lastEdit.source, 'person');
  assert.equal(seenByA.body.lastEdit.byYou, false);
  assert.equal(seenByA.body.content.blocks[0].text, 'Teammate typed.');
});

test('no stamp on a write that changes no body: metrics only, or a done article\'s unchanged autosave', async () => {
  const { num } = await makeDoc();
  await put(num, { title: 'orig', blocks: BLOCKS, baseRevision: 0, writer: { id: TAB_A, seq: 1 } });
  const first = await stored(num);
  assert.ok(first.lastBodyEdit && first.lastBodyEdit.at);

  await put(num, { score: 61, wordCount: 1, writer: { id: TAB_A, seq: 2 } });
  const afterMetrics = await stored(num);
  assert.equal(afterMetrics.revision, first.revision);
  assert.equal(new Date(afterMetrics.lastBodyEdit.at).getTime(), new Date(first.lastBodyEdit.at).getTime());

  // Mark done, then an autosave of the same body: dropContent, a non-body write.
  await put(num, { title: 'orig', blocks: BLOCKS, status: 'done', baseRevision: first.revision, writer: { id: TAB_A, seq: 3 } });
  const done = await stored(num);
  const echo = await put(num, { title: 'orig', blocks: BLOCKS, score: 70, baseRevision: done.revision, writer: { id: TAB_A, seq: 4 } });
  assert.equal(echo.statusCode, 200);
  const afterEcho = await stored(num);
  assert.equal(afterEcho.revision, done.revision, 'no revision bump');
  assert.equal(afterEcho.score, 70);
  assert.equal(new Date(afterEcho.lastBodyEdit.at).getTime(), new Date(done.lastBodyEdit.at).getTime(), 'not stamped');
  assert.equal(new Date(afterEcho.updatedAt).getTime(), new Date(done.updatedAt).getTime(), 'still metrics only: updatedAt unmoved');
});

test('the body is the one GET returns (old image URLs migrated), and status, score and word count ride along', async () => {
  const orig = imageStorage.migratePublicUrl;
  imageStorage.migratePublicUrl = (src) => (src === 'https://old.example/x.png' ? '/api/b2-image/x.png' : null);
  try {
    const { num } = await makeDoc({ blocks: [{ id: 'i1', type: 'img', src: 'https://old.example/x.png', alt: 'a' }, ...BLOCKS], score: 44, wordCount: 120, revision: 2 });
    const getRes = mockRes();
    await contentController.getContent({ workspace: { _id: WS }, params: { contentNumber: String(num) } }, getRes);
    const s = await sync(num, { rev: '1', writer: TAB_B });
    assert.equal(s.body.content.blocks[0].src, '/api/b2-image/x.png');
    assert.deepEqual(JSON.parse(JSON.stringify(s.body.content.blocks)), JSON.parse(JSON.stringify(getRes.body.content.blocks)));
    assert.equal(s.body.status, 'draft');
    assert.equal(s.body.score, 44);
    assert.equal(s.body.wordCount, 120);
    assert.equal('lastBodyEdit' in getRes.body.content, false);
  } finally { imageStorage.migratePublicUrl = orig; }
});

test('404 for a missing article, 403 { locked } for a locked one, and the kill switch', async () => {
  assert.equal((await sync(999999, { rev: '0' })).statusCode, 404);
  assert.equal((await sync(999999, { rev: '0' })).body.error, 'Content not found');
  const { num } = await makeDoc({ locked: true });
  const locked = await sync(num, { rev: '0' });
  assert.equal(locked.statusCode, 403);
  assert.equal(locked.body.locked, true);
  process.env.CONTENT_SYNC_POLL_MS = '0';
  const off = await sync(num, { rev: '0' });
  assert.equal(off.statusCode, 200);
  assert.deepEqual(off.body, { disabled: true, pollMs: 0 });
});

// ─── wiring and limits ────────────────────────────────────────

const router = require('../src/routes/workspaceRoutes');
const routeLayer = (suffix, method) => router.stack.find((l) => l.route && l.route.path === `/:workspaceNumber/content/:contentNumber/${suffix}` && l.route.methods[method]);

test('GET .../sync: own limiter, workspace + content:read, then the handler', () => {
  const l = routeLayer('sync', 'get');
  assert.ok(l, 'route exists');
  assert.equal(l.route.stack.length, 4);
  assert.equal(l.route.stack[3].handle, getSyncState);
  // score-terms carries its own limiter too (5 = limiter, rwr, rf, rp, handler).
  assert.equal(routeLayer('score-terms', 'post').route.stack.length, 5);
});

test('global skip list: the sync poll and score-terms skip it; other content routes do not', () => {
  assert.equal(skip({ originalUrl: '/api/workspace/351204/content/36939623/sync?rev=3&writer=abcdefgh' }), true);
  assert.equal(skip({ originalUrl: '/api/workspace/351204/content/36939623/sync' }), true);
  assert.equal(skip({ originalUrl: '/api/workspace/351204/content/36939623/score-terms' }), true);
  assert.equal(skip({ originalUrl: '/api/workspace/351204/content/36939623' }), false);
  assert.equal(skip({ originalUrl: '/api/workspace/351204/content/36939623/syncx' }), false);
  assert.equal(skip({ originalUrl: '/api/workspace/351204/content/36939623/versions' }), false);
  assert.equal(skip({ originalUrl: '/api/other/content/1/sync' }), false);
});

test('the sync limiter: a JSON 429 with Retry-After past 120 a minute per user, other users unaffected', async () => {
  const limiter = routeLayer('sync', 'get').route.stack[0].handle;
  const app = express();
  app.use((req, _res, next) => { req.user = { userId: req.headers['x-user'] }; next(); });
  app.get('/s', limiter, (_req, res) => res.json({ ok: true }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const hit = (u) => fetch(`${base}/s`, { headers: { 'x-user': u } });
    for (let i = 0; i < 120; i++) assert.equal((await hit('limit-u1')).status, 200);
    const limited = await hit('limit-u1');
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal((await limited.json()).error, 'rate_limited');
    assert.equal((await hit('limit-u2')).status, 200);
  } finally { server.close(); }
});
