/**
 * QA round 5, phase p1 (saving, versions, deletes, comments), against the REAL
 * controllers and an in-memory MongoDB. Converted from the round-5 validation
 * repro tests (which asserted the bugs); these assert the fixes.
 *   B124  manual versions never expire; expired automatic copies are reported;
 *         restoring a version never deletes that version
 *   B111  a command-labelled automatic copy is still automatic (classifier)
 *   B89   DELETE /content is refused while an AI run holds the article
 *   B32   the content-less score sync does not move updatedAt ("last edited")
 *   comments: edit/delete only by the author or an editor; B31 replies
 *   review rounds 1-2: size limits on comments and replies, and a byte budget
 *         so comments can never push an article to MongoDB's 16 MB limit
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Content = require('../src/models/Content');
const User = require('../src/models/User');
const AiThread = require('../src/models/AiThread');
const contentController = require('../src/controllers/contentController');
const versions = require('../src/controllers/contentVersionController');
const aiRunLock = require('../src/services/aiRunLock');
const imageStorage = require('../src/services/imageStorage');
const tierService = require('../src/services/tierService');
const { TIERS } = require('../src/scripts/configTiers');

const FREE = TIERS.find((t) => t.tier === 'free');
const restore = [];
before(async () => {
  await connect();
  await Content.init();
  const origImg = imageStorage.isEnabled;
  imageStorage.isEnabled = () => false;
  const origTier = tierService.getOrgTierConfig;
  tierService.getOrgTierConfig = async () => ({ tier: 'free', config: FREE });
  restore.push(() => { imageStorage.isEnabled = origImg; tierService.getOrgTierConfig = origTier; });
});
after(async () => { restore.forEach((f) => f()); await disconnect(); });
beforeEach(async () => { await clear(); });

const WS = new mongoose.Types.ObjectId();
const ORG = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
let n = 55124000;
const P = (text, id = 'b1') => ({ id, type: 'p', text });
const T = (iso) => new Date(iso).getTime();

function mkRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}
async function call(handler, contentNumber, { body = {}, params = {}, role = 'owner', userId = USER } = {}) {
  const res = mkRes();
  await handler({
    workspace: { _id: WS, organizationId: ORG },
    workspaceRole: role,
    params: { contentNumber: String(contentNumber), ...params },
    body, user: { userId: String(userId) }, headers: {}, ip: '127.0.0.1', get: () => '',
  }, res);
  return res;
}
async function at(iso, fn) {
  const real = Date.now;
  Date.now = () => T(iso);
  try { return await fn(); } finally { Date.now = real; }
}
async function makeDoc(extra = {}) {
  const contentNumber = n++;
  await Content.create({ userId: USER, workspaceId: WS, contentNumber, title: 'AI Search Optimization: A QA Test Guide', blocks: [P('hello')], ...extra });
  return contentNumber;
}
const stored = (num) => Content.findOne({ contentNumber: num }).lean();
const ids = (list) => list.map((v) => v.id);

// ─── B124: retention ──────────────────────────────────────────

test('B124: Save version at 7.01 days keeps the manual Versions 2-4 (the tester timeline)', async () => {
  const num = await makeDoc({ versionSeq: 8, versions: [
    { id: 'v8', seq: 8, kind: 'auto', label: 'Before AI edit', timestamp: T('2026-11-24T17:50:00Z'), blocks: [P('8')] },
    { id: 'v4', seq: 4, kind: 'manual', label: 'Version 4', timestamp: T('2026-11-17T18:27:00Z'), blocks: [P('4')] },
    { id: 'v3', seq: 3, kind: 'manual', label: 'Version 3', timestamp: T('2026-11-17T18:23:00Z'), blocks: [P('3')] },
    { id: 'v2', seq: 2, kind: 'manual', label: 'Version 2', timestamp: T('2026-11-17T18:19:00Z'), blocks: [P('2')] },
  ] });
  assert.equal(FREE.contentVersionHistoryDays, 7);
  const r = await at('2026-11-24T18:36:00Z', () => call(versions.createVersion, num, { body: { blocks: [P('mine')] } }));
  assert.equal(r.statusCode, 201);
  assert.deepEqual(ids(r.body.versions), [r.body.version.id, 'v8', 'v4', 'v3', 'v2']);
  assert.equal('expired' in r.body, false, 'nothing expired, so nothing is reported');
});

test('B124: an old manual version renamed by the writer survives an automatic snapshot', async () => {
  const num = await makeDoc({ versions: [
    { id: 'm1', kind: 'manual', label: 'Launch draft (named by writer)', timestamp: T('2026-11-10T09:00:00Z'), blocks: [P('m')] },
    { id: 'a1', kind: 'auto', label: 'Before AI edit', timestamp: T('2026-11-24T09:00:00Z'), blocks: [P('a')] },
  ] });
  const r = await at('2026-11-24T10:00:00Z', () => call(versions.createVersion, num, { body: { blocks: [P('x')], label: 'Before AI edit', kind: 'auto' } }));
  assert.equal(r.statusCode, 201);
  assert.ok(r.body.versions.some((v) => v.id === 'm1'));
});

test('B124: automatic copies past the window expire and the POST reports them, with the window', async () => {
  const num = await makeDoc({ versions: [
    { id: 'old1', seq: 1, kind: 'auto', label: 'Before AI edit · /facts', timestamp: T('2026-11-10T09:00:00Z'), blocks: [P('1')] },
    { id: 'old2', seq: 2, kind: 'auto', label: 'Before restore', timestamp: T('2026-11-12T09:00:00Z'), blocks: [P('2')] },
    { id: 'm3', seq: 3, kind: 'manual', label: 'Version 3', timestamp: T('2026-11-11T09:00:00Z'), blocks: [P('3')] },
    { id: 'new4', seq: 4, kind: 'auto', label: 'Before AI edit', timestamp: T('2026-11-24T09:00:00Z'), blocks: [P('4')] },
  ] });
  const r = await at('2026-11-24T10:00:00Z', () => call(versions.createVersion, num, { body: { blocks: [P('x')] } }));
  assert.equal(r.statusCode, 201);
  assert.deepEqual(r.body.expired, [
    { id: 'old1', label: 'Before AI edit · /facts', seq: 1 },
    { id: 'old2', label: 'Before restore', seq: 2 },
  ]);
  assert.equal(r.body.retentionDays, 7);
  assert.deepEqual(ids((await stored(num)).versions), [r.body.version.id, 'm3', 'new4']);
});

test('B124: restoring an expired-but-listed automatic copy never deletes it (keepId)', async () => {
  const num = await makeDoc({ versions: [
    { id: 'gone-soon', kind: 'auto', label: 'Before AI edit', timestamp: T('2026-11-10T09:00:00Z'), blocks: [P('restore me')] },
    { id: 'other-old', kind: 'auto', label: 'Before AI edit', timestamp: T('2026-11-11T09:00:00Z'), blocks: [P('o')] },
  ] });
  const r = await at('2026-11-24T10:00:00Z', () => call(versions.createVersion, num, {
    body: { blocks: [P('current')], label: 'Before restore', kind: 'auto', keepId: 'gone-soon' },
  }));
  assert.equal(r.statusCode, 201);
  const s = await stored(num);
  assert.ok(s.versions.some((v) => v.id === 'gone-soon'), 'the version being restored is still listed');
  assert.deepEqual(ids(r.body.expired), ['other-old'], 'the window still applies to the others');
});

test('B124: at the cap, the copy made before a restore never evicts the version being restored', async () => {
  const rows = [];
  // The oldest automatic copy is the one being restored.
  rows.push({ id: 'restoring', kind: 'auto', label: 'Before AI edit', timestamp: T('2026-11-24T08:00:00Z'), blocks: [P('r')] });
  rows.push({ id: 'next-auto', kind: 'auto', label: 'Before AI edit', timestamp: T('2026-11-24T08:30:00Z'), blocks: [P('n')] });
  for (let i = 1; i <= 8; i++) rows.push({ id: `m${i}`, kind: 'manual', label: `Version ${i}`, timestamp: T('2026-11-24T09:00:00Z') + i, blocks: [P(`m${i}`)] });
  const num = await makeDoc({ versions: rows });
  const r = await at('2026-11-24T10:00:00Z', () => call(versions.createVersion, num, {
    body: { blocks: [P('current')], label: 'Before restore', kind: 'auto', keepId: 'restoring' },
  }));
  assert.equal(r.statusCode, 201);
  assert.equal(r.body.evicted.id, 'next-auto');
  assert.ok((await stored(num)).versions.some((v) => v.id === 'restoring'));
});

test('B124: when the only automatic copy is the one being restored and the rest are manual, nothing is removed', async () => {
  const rows = [{ id: 'restoring', kind: 'auto', label: 'Before AI edit', timestamp: T('2026-11-24T08:00:00Z'), blocks: [P('r')] }];
  for (let i = 1; i <= 9; i++) rows.push({ id: `m${i}`, kind: 'manual', label: `Version ${i}`, timestamp: T('2026-11-24T09:00:00Z') + i, blocks: [P(`m${i}`)] });
  const num = await makeDoc({ versions: rows });
  const r = await at('2026-11-24T10:00:00Z', () => call(versions.createVersion, num, {
    body: { blocks: [P('current')], label: 'Before restore', kind: 'auto', keepId: 'restoring' },
  }));
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.code, 'VERSION_LIMIT');
  assert.equal((await stored(num)).versions.length, 10);
});

// ─── B111: command labels stay automatic ──────────────────────

test('B111: "Before AI edit · /humanize" is classified automatic, so the cap still evicts it first', async () => {
  assert.equal(versions.kindOf({ label: 'Before AI edit · /humanize' }), 'auto');
  assert.equal(versions.kindOf({ label: 'Before AI editorial' }), 'manual', 'a prefix match needs the space');
  const rows = [{ id: 'cmd', label: 'Before AI edit · /humanize', timestamp: T('2026-11-24T08:00:00Z'), blocks: [P('c')] }];
  for (let i = 1; i <= 9; i++) rows.push({ id: `m${i}`, label: `Version ${i}`, timestamp: T('2026-11-24T09:00:00Z') + i, blocks: [P(`m${i}`)] });
  const num = await makeDoc({ versions: rows });
  const r = await at('2026-11-24T10:00:00Z', () => call(versions.createVersion, num, { body: { blocks: [P('x')] } }));
  assert.equal(r.statusCode, 201);
  assert.deepEqual(r.body.evicted, { id: 'cmd', label: 'Before AI edit · /humanize', seq: undefined });
});

// ─── B89: delete while an AI run holds the article ────────────

test('B89: DELETE is refused (409 AI_RUN_ACTIVE) while an AI run holds the article; nothing is removed', async () => {
  const num = await makeDoc();
  const doc = await stored(num);
  await AiThread.create({ workspaceId: WS, contentId: doc._id });
  assert.equal(await aiRunLock.acquire(Content, doc._id, { runId: 'run-1', writerId: 'tabAAAAAAAAA', userId: 'u1' }), true);
  const del = await call(contentController.deleteContent, num);
  assert.equal(del.statusCode, 409);
  assert.equal(del.body.code, 'AI_RUN_ACTIVE');
  assert.doesNotMatch(del.body.error, /[—–]/);
  assert.equal(await Content.countDocuments({ contentNumber: num }), 1, 'the article is still there');
  assert.equal(await AiThread.countDocuments({ contentId: doc._id }), 1, 'its conversations are untouched');
});

test('B89: once the run lets go the delete goes through (and the conversations go with it)', async () => {
  const num = await makeDoc();
  const doc = await stored(num);
  await AiThread.create({ workspaceId: WS, contentId: doc._id });
  assert.equal(await aiRunLock.acquire(Content, doc._id, { runId: 'run-1', writerId: 'tabAAAAAAAAA', userId: 'u1' }), true);
  await aiRunLock.release(Content, doc._id, 'run-1');
  const del = await call(contentController.deleteContent, num);
  assert.equal(del.statusCode, 200);
  assert.equal(await Content.countDocuments({ contentNumber: num }), 0);
  assert.equal(await AiThread.countDocuments({ contentId: doc._id }), 0);
});

test('B89: the article list carries articleQuotaState (the delete confirm only warns about a slot that was used)', async () => {
  await makeDoc({ articleQuotaState: 'pending', articleQuotaCtx: { orgId: 'o', userId: 'u' } });
  await makeDoc({ articleQuotaState: 'counted', articleQuotaCtx: { orgId: 'o', userId: 'u' } });
  const res = mkRes();
  await contentController.listContents({ workspace: { _id: WS }, query: {}, user: { userId: String(USER) } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.contents.map((c) => c.articleQuotaState).sort(), ['counted', 'pending']);
  assert.ok(res.body.contents.every((c) => !('articleQuotaCtx' in c)), 'the internal quota context never leaves');
});

test('B89: an expired lock (crashed run) does not block the delete; an unknown article is still 404', async () => {
  const num = await makeDoc({ aiRun: { runId: 'old', writerId: 'tabAAAAAAAAA', userId: 'u1', startedAt: new Date(Date.now() - 600000), expiresAt: new Date(Date.now() - 1000), ended: true } });
  assert.equal((await call(contentController.deleteContent, num)).statusCode, 200);
  assert.equal((await call(contentController.deleteContent, 999)).statusCode, 404);
});

// ─── B32: the score sync is not an edit ───────────────────────

test('B32: a score/word-count-only PUT moves neither the revision nor updatedAt', async () => {
  const num = await makeDoc({ score: 56, wordCount: 1800, revision: 12 });
  const before1 = await stored(num);
  await new Promise((r) => setTimeout(r, 30));
  const put = await call(contentController.updateContent, num, { body: { score: 59, wordCount: 1809, writer: { id: 'tabAAAAAAAAA', seq: 1 } } });
  assert.equal(put.statusCode, 200);
  const s = await stored(num);
  assert.equal(s.score, 59);
  assert.equal(s.wordCount, 1809);
  assert.equal(s.revision, 12);
  assert.equal(s.updatedAt.getTime(), before1.updatedAt.getTime(), 'opening a draft must not mark it just edited');
});

test('B32: a done article (score sync for B80) keeps its updatedAt too; a body edit or a status change still moves it', async () => {
  const done = await makeDoc({ status: 'done', score: 79, revision: 3 });
  const d0 = await stored(done);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await call(contentController.updateContent, done, { body: { score: 70, wordCount: 1, writer: { id: 'tabAAAAAAAAA', seq: 1 } } })).statusCode, 200);
  const d1 = await stored(done);
  assert.equal(d1.score, 70, 'the done lock never refuses a content-less save');
  assert.equal(d1.updatedAt.getTime(), d0.updatedAt.getTime());

  const draft = await makeDoc();
  const b0 = await stored(draft);
  await new Promise((r) => setTimeout(r, 30));
  await call(contentController.updateContent, draft, { body: { blocks: [P('typed')], baseRevision: 0, writer: { id: 'tabAAAAAAAAA', seq: 1 } } });
  const b1 = await stored(draft);
  assert.ok(b1.updatedAt > b0.updatedAt, 'a real edit is still "last edited"');
  await new Promise((r) => setTimeout(r, 30));
  await call(contentController.updateContent, draft, { body: { status: 'done', score: 80 } });
  assert.ok((await stored(draft)).updatedAt > b1.updatedAt, 'marking done is still a change');
});

// ─── Comments: author or editor ───────────────────────────────

const VIEWER = new mongoose.Types.ObjectId();
const OTHER = new mongoose.Types.ObjectId();
async function makeUsers() {
  await User.create({ _id: VIEWER, userId: 820001, email: 'viewer@r5.test', name: 'Vee', status: 'active', roles: ['member'], tokenVersion: 0 });
  await User.create({ _id: OTHER, userId: 820002, email: 'other@r5.test', name: 'Otto', status: 'active', roles: ['member'], tokenVersion: 0 });
}
const comment = (id, extra = {}) => ({ id, blockId: 'b1', text: `comment ${id}`, authorEmail: 'other@r5.test', createdAt: 1, ...extra });

test('comments: a new comment records its author id', async () => {
  await makeUsers();
  const num = await makeDoc();
  const r = await call(contentController.addComment, num, { body: { blockId: 'b1', text: 'hi' }, role: 'viewer', userId: VIEWER });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.comment.authorId, String(VIEWER));
  assert.equal(r.body.comment.authorEmail, 'viewer@r5.test');
});

test("comments: a viewer or client cannot delete or reword someone else's comment; it stays", async () => {
  await makeUsers();
  const num = await makeDoc({ comments: [comment('c1', { authorId: String(OTHER) })] });
  for (const role of ['viewer', 'client']) {
    const del = await call(contentController.deleteComment, num, { params: { commentId: 'c1' }, role, userId: VIEWER });
    assert.equal(del.statusCode, 403, role);
    assert.equal(del.body.code, 'COMMENT_NOT_YOURS');
    const edit = await call(contentController.updateComment, num, { params: { commentId: 'c1' }, body: { text: 'rewritten' }, role, userId: VIEWER });
    assert.equal(edit.statusCode, 403, role);
  }
  const s = await stored(num);
  assert.equal(s.comments.length, 1);
  assert.equal(s.comments[0].text, 'comment c1');
});

test('comments: resolving and reopening stay open to every commenter', async () => {
  await makeUsers();
  const num = await makeDoc({ comments: [comment('c1', { authorId: String(OTHER) })] });
  const r = await call(contentController.updateComment, num, { params: { commentId: 'c1' }, body: { resolvedAt: 123 }, role: 'client', userId: VIEWER });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.comment.resolvedAt, 123);
});

test('comments: the author may delete their own; an editor (owner, admin, editor) may delete anyone\'s', async () => {
  await makeUsers();
  const num = await makeDoc({ comments: [comment('mine', { authorId: String(VIEWER) }), comment('a'), comment('b'), comment('c')] });
  assert.equal((await call(contentController.deleteComment, num, { params: { commentId: 'mine' }, role: 'viewer', userId: VIEWER })).statusCode, 200);
  for (const [role, id] of [['owner', 'a'], ['admin', 'b'], ['editor', 'c']]) {
    assert.equal((await call(contentController.deleteComment, num, { params: { commentId: id }, role, userId: VIEWER })).statusCode, 200, role);
  }
  assert.equal((await stored(num)).comments.length, 0);
});

test('comments: a comment from before authorId is matched on the author\'s current email', async () => {
  await makeUsers();
  const num = await makeDoc({ comments: [comment('legacy-mine', { authorEmail: 'Viewer@R5.test' }), comment('legacy-other')] });
  assert.equal((await call(contentController.deleteComment, num, { params: { commentId: 'legacy-other' }, role: 'viewer', userId: VIEWER })).statusCode, 403);
  assert.equal((await call(contentController.deleteComment, num, { params: { commentId: 'legacy-mine' }, role: 'viewer', userId: VIEWER })).statusCode, 200);
  assert.deepEqual(ids((await stored(num)).comments), ['legacy-other']);
});

test('comments: deleting a comment that is already gone is still a harmless 200; an empty reword is a 400', async () => {
  await makeUsers();
  const num = await makeDoc({ comments: [comment('c1', { authorId: String(VIEWER) })] });
  assert.equal((await call(contentController.deleteComment, num, { params: { commentId: 'nope' }, role: 'viewer', userId: VIEWER })).statusCode, 200);
  assert.equal((await call(contentController.updateComment, num, { params: { commentId: 'c1' }, body: { text: '  ' }, role: 'viewer', userId: VIEWER })).statusCode, 400);
  assert.equal((await call(contentController.deleteComment, 999, { params: { commentId: 'c1' }, role: 'viewer', userId: VIEWER })).statusCode, 404);
});

// ─── B31: replies ─────────────────────────────────────────────

test('B31: anyone who may comment can reply; the reply is stored under its comment with its author', async () => {
  await makeUsers();
  const num = await makeDoc({ comments: [comment('c1', { authorId: String(OTHER) }), comment('c2')] });
  const r = await call(contentController.addReply, num, { params: { commentId: 'c1' }, body: { text: '  Agreed, fixing it.  ' }, role: 'client', userId: VIEWER });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.reply.text, 'Agreed, fixing it.');
  assert.equal(r.body.reply.authorId, String(VIEWER));
  assert.equal(r.body.reply.authorEmail, 'viewer@r5.test');
  assert.equal(r.body.comment.id, 'c1');
  assert.equal(r.body.comment.replies.length, 1);
  const s = await stored(num);
  assert.equal(s.comments[0].replies.length, 1);
  assert.equal(s.comments[1].replies.length, 0, 'only the named comment gets the reply');
});

test('B31: an empty reply is a 400; a reply to an unknown comment is a 404', async () => {
  await makeUsers();
  const num = await makeDoc({ comments: [comment('c1')] });
  assert.equal((await call(contentController.addReply, num, { params: { commentId: 'c1' }, body: { text: '   ' }, userId: VIEWER })).statusCode, 400);
  assert.equal((await call(contentController.addReply, num, { params: { commentId: 'c1' }, body: {}, userId: VIEWER })).statusCode, 400);
  assert.equal((await call(contentController.addReply, num, { params: { commentId: 'nope' }, body: { text: 'x' }, userId: VIEWER })).statusCode, 404);
});

test('B31: the reply route is POST comments/:commentId/replies with the comment gate and lock, and no done guard', () => {
  const router = require('../src/routes/workspaceRoutes');
  const layer = router.stack.find((l) => l.route && l.route.path === '/:workspaceNumber/content/:contentNumber/comments/:commentId/replies' && l.route.methods.post);
  assert.ok(layer, 'route registered');
  const add = router.stack.find((l) => l.route && l.route.path === '/:workspaceNumber/content/:contentNumber/comments' && l.route.methods.post);
  assert.equal(layer.route.stack.length, add.route.stack.length, 'rwr, rp, rejectIfLocked, handler: same as adding a comment');
  assert.equal(layer.route.stack.map((s) => s.handle.doneGuard).find(Boolean), undefined, 'replies stay open on a done article');
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/routes/workspaceRoutes.js'), 'utf8');
  assert.match(src, /comments\/:commentId\/replies', rwr, rp\('content', 'comment'\), rejectIfLocked\(null, contentLockResolver\), contentController\.addReply/);
});

// ─── Review round 1: limits on comments and replies ───────────

test('review: a comment, a reworded comment or a reply over 5,000 characters is a plain 400 and stores nothing', async () => {
  await makeUsers();
  const num = await makeDoc({ comments: [comment('c1', { authorId: String(VIEWER) })] });
  const long = 'x'.repeat(5001);
  const add = await call(contentController.addComment, num, { body: { blockId: 'b1', text: long }, role: 'viewer', userId: VIEWER });
  assert.equal(add.statusCode, 400);
  assert.equal(add.body.error, 'A comment can be at most 5,000 characters.');
  const edit = await call(contentController.updateComment, num, { params: { commentId: 'c1' }, body: { text: long }, role: 'viewer', userId: VIEWER });
  assert.equal(edit.statusCode, 400);
  assert.equal(edit.body.error, 'A comment can be at most 5,000 characters.');
  const rep = await call(contentController.addReply, num, { params: { commentId: 'c1' }, body: { text: long }, role: 'viewer', userId: VIEWER });
  assert.equal(rep.statusCode, 400);
  assert.equal(rep.body.error, 'A reply can be at most 5,000 characters.');
  for (const msg of [add.body.error, rep.body.error]) assert.doesNotMatch(msg, /[—–]/);
  // Exactly at the limit is fine.
  const atLimit = await call(contentController.addReply, num, { params: { commentId: 'c1' }, body: { text: 'y'.repeat(5000) }, role: 'viewer', userId: VIEWER });
  assert.equal(atLimit.statusCode, 200);
  const s = await stored(num);
  assert.equal(s.comments.length, 1);
  assert.equal(s.comments[0].text, 'comment c1');
  assert.equal(s.comments[0].replies.length, 1);
});

test('review: a long quoted selection is shortened (not refused); an oversized blockId is refused', async () => {
  await makeUsers();
  const num = await makeDoc();
  const r = await call(contentController.addComment, num, { body: { blockId: 'b1', text: 'see this', selectedText: 'q'.repeat(9000) }, role: 'viewer', userId: VIEWER });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.comment.selectedText.length, 5000);
  const bad = await call(contentController.addComment, num, { body: { blockId: 'b'.repeat(300), text: 'x' }, role: 'viewer', userId: VIEWER });
  assert.equal(bad.statusCode, 400);
  assert.equal((await stored(num)).comments.length, 1);
});

test('review: a comment takes at most 100 replies; the 101st is a plain 400; two racing at 99 cannot both land', async () => {
  await makeUsers();
  const replies = (n) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, text: `r${i}`, authorEmail: 'a@r5.test', createdAt: i }));
  const num = await makeDoc({ comments: [comment('full', { replies: replies(99) }), comment('race', { replies: replies(99) })] });
  const hundredth = await call(contentController.addReply, num, { params: { commentId: 'full' }, body: { text: 'the 100th' }, userId: VIEWER });
  assert.equal(hundredth.statusCode, 200);
  assert.equal(hundredth.body.comment.replies.length, 100);
  const over = await call(contentController.addReply, num, { params: { commentId: 'full' }, body: { text: 'one more' }, userId: VIEWER });
  assert.equal(over.statusCode, 400);
  assert.equal(over.body.code, 'TOO_MANY_REPLIES');
  assert.equal(over.body.error, 'This comment has 100 replies, which is the limit. Start a new comment to go on.');
  const [a, b] = await Promise.all([
    call(contentController.addReply, num, { params: { commentId: 'race' }, body: { text: 'A' }, userId: VIEWER }),
    call(contentController.addReply, num, { params: { commentId: 'race' }, body: { text: 'B' }, userId: VIEWER }),
  ]);
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 400]);
  const s = await stored(num);
  assert.equal(s.comments.find((c) => c.id === 'full').replies.length, 100);
  assert.equal(s.comments.find((c) => c.id === 'race').replies.length, 100);
  // An unknown comment is still a 404, not the limit message.
  assert.equal((await call(contentController.addReply, num, { params: { commentId: 'nope' }, body: { text: 'x' }, userId: VIEWER })).statusCode, 404);
});

// ─── Review round 2: a byte budget on comment writes ──────────

const BUDGET = 8 * 1024 * 1024;
const COMMENTS_FULL = 'This article has too many comments to add more. Delete some old comments first.';
/** The stored article's size, measured the way the write filter measures it. */
async function storedBytes(num) {
  const [row] = await Content.aggregate([{ $match: { contentNumber: num } }, { $project: { size: { $bsonSize: '$$ROOT' } } }]);
  return row.size;
}
// The verifier's flood: 5,000 Thai characters (3 bytes each in UTF-8) with a
// 5,000-character quote, about 30 KB a comment. 280 of them pass the budget.
const THAI = 'ก'.repeat(5000);
const floodComment = (i) => ({ id: `flood${i}`, blockId: 'b1', text: THAI, selectedText: THAI, authorId: String(VIEWER), authorEmail: 'viewer@r5.test', createdAt: i });
async function flood(num, count = 280) {
  // Written straight to the collection: 280 requests would only be slower.
  await Content.collection.updateOne({ contentNumber: num }, { $push: { comments: { $each: Array.from({ length: count }, (_, i) => floodComment(i)) } } });
}

test('review round 2: an article past the comment budget refuses a new comment, a reply and a reword (409) and stores nothing; resolving and the owner\'s edits still work', async () => {
  await makeUsers();
  const num = await makeDoc({ comments: [comment('mine', { authorId: String(VIEWER) })] });
  await flood(num);
  const size = await storedBytes(num);
  assert.ok(size > BUDGET && size < BUDGET + 200 * 1024, `flooded to ${size} bytes`);

  const add = await call(contentController.addComment, num, { body: { blockId: 'b1', text: 'one more' }, role: 'viewer', userId: VIEWER });
  assert.equal(add.statusCode, 409);
  assert.equal(add.body.code, 'COMMENTS_FULL');
  assert.equal(add.body.error, COMMENTS_FULL);
  const rep = await call(contentController.addReply, num, { params: { commentId: 'mine' }, body: { text: 'a reply' }, role: 'viewer', userId: VIEWER });
  assert.equal(rep.statusCode, 409);
  assert.equal(rep.body.code, 'COMMENTS_FULL');
  const edit = await call(contentController.updateComment, num, { params: { commentId: 'mine' }, body: { text: THAI }, role: 'viewer', userId: VIEWER });
  assert.equal(edit.statusCode, 409);
  assert.equal(edit.body.code, 'COMMENTS_FULL');
  assert.equal(edit.body.error, 'This article has too many comments to change this one. Delete some old comments first.');
  for (const msg of [add.body.error, edit.body.error]) assert.doesNotMatch(msg, /[—–]/);
  const resolve = await call(contentController.updateComment, num, { params: { commentId: 'mine' }, body: { resolvedAt: 5 }, role: 'viewer', userId: VIEWER });
  assert.equal(resolve.statusCode, 200, 'resolving does not grow the article');

  const s = await stored(num);
  assert.equal(s.comments.length, 281);
  const mine = s.comments.find((c) => c.id === 'mine');
  assert.equal(mine.text, 'comment mine');
  assert.equal(mine.replies.length, 0);
  assert.equal(mine.resolvedAt, 5);

  // The point of the budget: the owner's edits still have room.
  const longer = Array.from({ length: 15 }, (_, i) => P(`Paragraph ${i} `.repeat(60), `p${i}`));
  const save = await call(contentController.updateContent, num, { body: { blocks: longer, baseRevision: 0, writer: { id: 'tabAAAAAAAAA', seq: 1 } } });
  assert.equal(save.statusCode, 200);
  assert.equal((await stored(num)).blocks.length, 15);
});

test('review round 2: deleting old comments makes room again; a normal article was never refused', async () => {
  await makeUsers();
  const num = await makeDoc();
  assert.equal((await call(contentController.addComment, num, { body: { blockId: 'b1', text: 'before the flood' }, role: 'viewer', userId: VIEWER })).statusCode, 200);
  await flood(num);
  assert.equal((await call(contentController.addComment, num, { body: { blockId: 'b1', text: 'x' }, role: 'viewer', userId: VIEWER })).statusCode, 409);
  for (let i = 0; i < 5; i++) {
    assert.equal((await call(contentController.deleteComment, num, { params: { commentId: `flood${i}` }, role: 'viewer', userId: VIEWER })).statusCode, 200);
  }
  assert.ok((await storedBytes(num)) < BUDGET);
  const again = await call(contentController.addComment, num, { body: { blockId: 'b1', text: 'room again' }, role: 'viewer', userId: VIEWER });
  assert.equal(again.statusCode, 200);
  assert.equal((await stored(num)).comments.at(-1).text, 'room again');
});

test('review round 2: the budget is part of the write, so parallel comments on an article just under it cannot all land', async () => {
  await makeUsers();
  const num = await makeDoc({ comments: [comment('filler', { text: 'f' })] });
  // Grow one ASCII comment so the stored article is exactly 1,000 bytes under.
  const grow = BUDGET - 1000 - (await storedBytes(num));
  await Content.collection.updateOne({ contentNumber: num, 'comments.id': 'filler' }, { $set: { 'comments.$.text': 'f'.repeat(1 + grow) } });
  assert.equal(await storedBytes(num), BUDGET - 1000);

  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => call(contentController.addComment, num, {
    body: { blockId: 'b1', text: `parallel ${i} `.repeat(200) }, role: 'viewer', userId: VIEWER,
  })));
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409, 409, 409, 409]);
  const s = await stored(num);
  assert.equal(s.comments.length, 2);
  assert.ok((await storedBytes(num)) < BUDGET + 5000, 'past the budget by one comment at most');
});

test('review round 2: a reply to a deleted comment is a 404 that says so (COMMENT_NOT_FOUND); an unknown article is a plain 404', async () => {
  await makeUsers();
  const num = await makeDoc({ comments: [comment('c1')] });
  const gone = await call(contentController.addReply, num, { params: { commentId: 'nope' }, body: { text: 'x' }, userId: VIEWER });
  assert.equal(gone.statusCode, 404);
  assert.equal(gone.body.code, 'COMMENT_NOT_FOUND');
  const noArticle = await call(contentController.addReply, 999, { params: { commentId: 'c1' }, body: { text: 'x' }, userId: VIEWER });
  assert.equal(noArticle.statusCode, 404);
  assert.equal(noArticle.body.code, undefined);
  assert.equal((await call(contentController.addComment, 999, { body: { blockId: 'b1', text: 'x' }, userId: VIEWER })).statusCode, 404);
});
