/**
 * QA Nov 2026 round 4 (B71, B51, B62, B32, B72), against a REAL (in-memory)
 * MongoDB:
 *   - versions are a server-owned sub-resource (atomic push / pull, server
 *     numbering, cap that never evicts a manual version);
 *   - PUT /content/:n ignores a `versions` array (old clients) instead of
 *     replacing the stored list;
 *   - `revision` / `lastWriter` move only for saves that carry a content field;
 *   - blocks are not inflated with an empty faqItems.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Content = require('../src/models/Content');
const contentController = require('../src/controllers/contentController');
const versions = require('../src/controllers/contentVersionController');
const imageStorage = require('../src/services/imageStorage');
const tierService = require('../src/services/tierService');

let restore = [];
before(async () => {
  await connect();
  await Content.init();
  const orig = imageStorage.isEnabled;
  imageStorage.isEnabled = () => false;
  restore.push(() => { imageStorage.isEnabled = orig; });
});
after(async () => { restore.forEach((f) => f()); await disconnect(); });
beforeEach(async () => { await clear(); });

const WS = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
let n = 7000;
const TAB_A = 'tabAAAAAAAAA';
const TAB_B = 'tabBBBBBBBBB';
const P = (text, id = 'b1') => ({ id, type: 'p', text });

async function makeDoc(extra = {}) {
  const contentNumber = n++;
  await Content.create({ userId: USER, workspaceId: WS, contentNumber, title: 'orig', blocks: [P('hello')], ...extra });
  return contentNumber;
}
function mkRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}
async function call(handler, contentNumber, { body = {}, params = {}, workspace } = {}) {
  const res = mkRes();
  await handler({
    workspace: workspace || { _id: WS, organizationId: null },
    params: { contentNumber: String(contentNumber), ...params },
    body, user: { userId: String(USER) },
  }, res);
  return res;
}
const put = (num, body) => call(contentController.updateContent, num, { body });
const post = (num, body, opts = {}) => call(versions.createVersion, num, { body, ...opts });
const stored = (num) => Content.findOne({ contentNumber: num }).lean();
const legacy = (i, label) => ({ id: `old${i}`, label: label || `Version ${i}`, timestamp: 1000 + i, blocks: [P(`old ${i}`)] });

// ─── Version endpoints ────────────────────────────────────────

test('POST adds a snapshot at the top, numbered by the server, without touching revision or lastWriter', async () => {
  const num = await makeDoc();
  await put(num, { title: 'edited', baseRevision: 0, writer: { id: TAB_A, seq: 1 } });
  const before1 = await stored(num);

  const r = await post(num, { blocks: [P('snap one')] });
  assert.equal(r.statusCode, 201);
  assert.equal(r.body.version.seq, 1);
  assert.equal(r.body.version.label, 'Version 1');
  assert.equal(r.body.version.kind, 'manual');

  const r2 = await post(num, { blocks: [P('snap two')], label: 'Before AI edit', kind: 'auto' });
  assert.equal(r2.body.version.seq, 2);
  assert.deepEqual(r2.body.versions.map((v) => v.seq), [2, 1]);

  const s = await stored(num);
  assert.equal(s.versions.length, 2);
  assert.equal(s.revision, before1.revision, 'a version write is not a body revision');
  assert.deepEqual(s.lastWriter, before1.lastWriter);
});

test('B62: an automatic snapshot takes a number too, so the next manual label matches its number; numbers are never reused', async () => {
  const num = await makeDoc();
  await post(num, { blocks: [P('a')] });
  await post(num, { blocks: [P('b')] });
  const auto = await post(num, { blocks: [P('c')], label: 'Before restore', kind: 'auto' });
  assert.equal(auto.body.version.seq, 3);
  const manual = await post(num, { blocks: [P('d')] });
  assert.equal(manual.body.version.seq, 4);
  assert.equal(manual.body.version.label, 'Version 4');

  await call(versions.deleteVersion, num, { params: { versionId: manual.body.version.id } });
  const next = await post(num, { blocks: [P('e')] });
  assert.equal(next.body.version.seq, 5, 'the deleted number 4 is not handed out again');
  assert.equal(next.body.version.label, 'Version 5');
});

test('B62: on a document stored before the counter, numbering starts above every existing row', async () => {
  const num = await makeDoc({ versions: [legacy(4, 'Before AI edit'), legacy(7), legacy(2)] });
  const r = await post(num, { blocks: [P('new')] });
  assert.equal(r.body.version.seq, 8);
  assert.equal(r.body.version.label, 'Version 8');
  assert.deepEqual(versions.initialSeq([{}, {}, {}, {}]), 4, 'at least the row count');
});

test('two concurrent POSTs both persist with distinct numbers', async () => {
  const num = await makeDoc();
  const [a, b] = await Promise.all([post(num, { blocks: [P('A')] }), post(num, { blocks: [P('B')] })]);
  assert.equal(a.statusCode, 201);
  assert.equal(b.statusCode, 201);
  const s = await stored(num);
  assert.equal(s.versions.length, 2);
  assert.deepEqual(s.versions.map((v) => v.seq).sort(), [1, 2]);
});

test('a retried POST with the same client id does not store the snapshot twice', async () => {
  const num = await makeDoc();
  const first = await post(num, { id: 'client-id-1', blocks: [P('x')] });
  const again = await post(num, { id: 'client-id-1', blocks: [P('x')] });
  assert.equal(first.statusCode, 201);
  assert.equal(again.statusCode, 200);
  assert.equal(again.body.version.seq, first.body.version.seq);
  assert.equal((await stored(num)).versions.length, 1);
});

test('cap: 10 manual versions refuse an 11th of either kind and delete nothing', async () => {
  const num = await makeDoc({ versions: Array.from({ length: 10 }, (_, i) => legacy(i + 1)) });
  for (const body of [{ blocks: [P('m')] }, { blocks: [P('a')], label: 'Before AI edit', kind: 'auto' }]) {
    const r = await post(num, body);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'VERSION_LIMIT');
    assert.doesNotMatch(r.body.error, /—/);
  }
  const s = await stored(num);
  assert.deepEqual(s.versions.map((v) => v.id), Array.from({ length: 10 }, (_, i) => `old${i + 1}`));
});

test('cap: when full, the oldest AUTOMATIC snapshot makes room and manual versions are never evicted', async () => {
  const rows = Array.from({ length: 10 }, (_, i) => legacy(i + 1));
  rows[2] = legacy(3, 'Before AI edit');          // automatic, older
  rows[6] = { ...legacy(7, 'Before restore'), kind: 'auto' }; // automatic, newer
  const num = await makeDoc({ versions: rows });

  const r = await post(num, { blocks: [P('safety')], label: 'My edits before loading the latest', kind: 'auto' });
  assert.equal(r.statusCode, 201);
  assert.equal(r.body.evicted.id, 'old3');
  let s = await stored(num);
  assert.equal(s.versions.length, 10);
  assert.equal(s.versions.some((v) => v.id === 'old3'), false);
  for (const i of [1, 2, 4, 5, 6, 8, 9, 10]) assert.ok(s.versions.some((v) => v.id === `old${i}`), `manual old${i} kept`);

  // A manual save at the cap also only displaces an automatic one.
  const m = await post(num, { blocks: [P('manual')] });
  assert.equal(m.statusCode, 201);
  assert.equal(m.body.evicted.id, 'old7');
  s = await stored(num);
  assert.equal(s.versions.length, 10);
});

test('POST sanitises snapshot HTML and validates input', async () => {
  const num = await makeDoc();
  const r = await post(num, { blocks: [P('<script>alert(1)</script>ok')], label: `  ${'x'.repeat(300)}  ` });
  assert.equal(r.statusCode, 201);
  assert.equal(r.body.version.blocks[0].text, 'ok');
  assert.equal(r.body.version.label.length, 120);
  assert.equal((await post(num, { blocks: 'nope' })).statusCode, 400);
  assert.equal((await post(num, { id: 'bad id!', blocks: [] })).statusCode, 400);
  assert.equal((await post(999999, { blocks: [] })).statusCode, 404);
});

test('POST applies the tier retention window (org workspaces) to AUTOMATIC copies only and reports them (QA R5 B124)', async () => {
  const DAY = 86400000;
  const num = await makeDoc({ versions: [
    { id: 'fresh', label: 'Version 2', timestamp: Date.now() - DAY, blocks: [P('f')] },
    { id: 'staleAuto', seq: 3, label: 'Before AI edit', timestamp: Date.now() - 40 * DAY, blocks: [P('a')] },
    { id: 'staleManual', label: 'Version 1', timestamp: Date.now() - 40 * DAY, blocks: [P('s')] },
  ] });
  const orig = tierService.getOrgTierConfig;
  tierService.getOrgTierConfig = async () => ({ tier: 'free', config: { contentVersionHistoryDays: 7 } });
  try {
    const r = await post(num, { blocks: [P('n')] }, { workspace: { _id: WS, organizationId: new mongoose.Types.ObjectId() } });
    assert.equal(r.statusCode, 201);
    // A manual version is only ever deleted by the writer.
    assert.deepEqual((await stored(num)).versions.map((v) => v.id).slice(1), ['fresh', 'staleManual']);
    assert.deepEqual(r.body.expired, [{ id: 'staleAuto', label: 'Before AI edit', seq: 3 }]);
    assert.equal(r.body.retentionDays, 7);
    // Nothing expired: no `expired` key at all.
    const again = await post(num, { blocks: [P('m')] }, { workspace: { _id: WS, organizationId: new mongoose.Types.ObjectId() } });
    assert.equal(again.statusCode, 201);
    assert.equal('expired' in again.body, false);
  } finally { tierService.getOrgTierConfig = orig; }
});

test('PATCH renames one snapshot; DELETE pulls one; neither touches the others or the revision', async () => {
  const num = await makeDoc();
  const a = (await post(num, { blocks: [P('a')] })).body.version;
  const b = (await post(num, { blocks: [P('b')] })).body.version;
  const rev = (await stored(num)).revision;

  const ren = await call(versions.renameVersion, num, { params: { versionId: a.id }, body: { label: ' Launch draft ' } });
  assert.equal(ren.statusCode, 200);
  assert.equal(ren.body.version.label, 'Launch draft');
  assert.equal(ren.body.version.seq, a.seq, 'the number is stable across a rename');
  assert.equal((await call(versions.renameVersion, num, { params: { versionId: a.id }, body: { label: '  ' } })).statusCode, 400);
  assert.equal((await call(versions.renameVersion, num, { params: { versionId: 'nope' }, body: { label: 'x' } })).statusCode, 404);

  const del = await call(versions.deleteVersion, num, { params: { versionId: b.id } });
  assert.equal(del.statusCode, 200);
  assert.deepEqual(del.body.versions.map((v) => v.id), [a.id]);
  const s = await stored(num);
  assert.equal(s.versions[0].label, 'Launch draft');
  assert.equal(s.revision, rev);

  const list = await call(versions.listVersions, num);
  assert.deepEqual(list.body.versions.map((v) => v.id), [a.id]);
});

// ─── PUT no longer owns versions (B71 / B51) ──────────────────

test('B71: a PUT carrying a shorter (stale) versions array does not delete stored versions', async () => {
  const num = await makeDoc();
  for (let i = 0; i < 7; i += 1) await post(num, { blocks: [P(`v${i}`)] });
  // Stale tab B "keeps mine": whole document plus its 6-item list.
  const stale = (await stored(num)).versions.slice(1).map(({ id, label, timestamp, blocks }) => ({ id, label, timestamp, blocks }));
  const r = await put(num, { title: 'mine', blocks: [P('tab B text')], versions: stale, baseRevision: 0, writer: { id: TAB_B, seq: 1 } });
  assert.equal(r.statusCode, 200);
  const s = await stored(num);
  assert.equal(s.versions.length, 7, 'v7 survives Keep mine');
  assert.equal(r.body.content.versions.length, 7);
});

test('old client: PUT { versions: [] } wipes nothing, and a versions-only PUT does not move the revision', async () => {
  const num = await makeDoc();
  await post(num, { blocks: [P('keep me')] });
  const r = await put(num, { versions: [], writer: { id: TAB_A, seq: 1 } });
  assert.equal(r.statusCode, 200);
  const s = await stored(num);
  assert.equal(s.versions.length, 1);
  assert.equal(s.revision, 0);
  assert.equal(s.lastWriter, undefined);
});

// ─── revision is the body revision (B32 / B03 W1, W2) ─────────

test('B32: saves without a content field never bump revision or lastWriter', async () => {
  const num = await makeDoc();
  await put(num, { title: 'body', baseRevision: 0, writer: { id: TAB_A, seq: 1 } });
  for (const body of [
    { score: 41, wordCount: 900, writer: { id: TAB_B, seq: 1 } },
    { score: 42, wordCount: 901, baseRevision: 0, writer: { id: TAB_B, seq: 2 } }, // stale base: still not a conflict
    { publishedUrl: 'https://example.com/a' },
    { approvedOutline: { sections: [] }, outlineEdit: { depth: 'unedited' } },
    { status: 'done' },
  ]) {
    const r = await put(num, body);
    assert.equal(r.statusCode, 200, JSON.stringify(body));
    assert.equal(r.body.content.revision, 1, JSON.stringify(body));
  }
  const s = await stored(num);
  assert.equal(s.revision, 1);
  assert.deepEqual(s.lastWriter, { id: TAB_A, seq: 1 }, 'a non-body write does not take over lastWriter');
  assert.equal(s.score, 42);
  assert.equal(s.status, 'done');
});

test('B32: a done article opened four times (content-less autosaves, and body echoes) stays on its revision', async () => {
  const num = await makeDoc({ status: 'done', revision: 96 });
  for (let i = 1; i <= 2; i += 1) {
    assert.equal((await put(num, { score: 10 + i, wordCount: 1, baseRevision: 96, writer: { id: TAB_A, seq: i } })).statusCode, 200);
  }
  // An unchanged body on a done article is dropped, so it is not a body write either.
  for (let i = 3; i <= 4; i += 1) {
    const r = await put(num, { title: 'orig', blocks: [P('hello')], score: 10 + i, baseRevision: 96, writer: { id: TAB_A, seq: i } });
    assert.equal(r.statusCode, 200);
  }
  const s = await stored(num);
  assert.equal(s.revision, 96);
  assert.equal(s.score, 14);
});

test('B03 W1/W2: a non-body write from a stale tab cannot launder its next body save', async () => {
  const num = await makeDoc();
  // Tab A edits the body (revision 1).
  await put(num, { blocks: [P('tab A edit')], baseRevision: 0, writer: { id: TAB_A, seq: 1 } });
  // Stale tab B (loaded at 0) makes a non-body write, then autosaves its old body.
  await put(num, { publishedUrl: 'https://example.com/b', writer: { id: TAB_B, seq: 1 } });
  const stale = await put(num, { blocks: [P('hello')], baseRevision: 0, writer: { id: TAB_B, seq: 2 } });
  assert.equal(stale.statusCode, 409, 'the same-writer clause must not match: tab B never wrote the body');
  assert.equal((await stored(num)).blocks[0].text, 'tab A edit');
});

test('body saves still bump, still conflict on a stale base, and same-writer ordering still works', async () => {
  const num = await makeDoc();
  const a = await put(num, { title: 'a', baseRevision: 0, writer: { id: TAB_A, seq: 1 } });
  assert.equal(a.body.content.revision, 1);
  const overlap = await put(num, { title: 'a2', baseRevision: 0, writer: { id: TAB_A, seq: 2 } });
  assert.equal(overlap.statusCode, 200);
  assert.equal((await put(num, { title: 'b', baseRevision: 0, writer: { id: TAB_B, seq: 1 } })).statusCode, 409);
  assert.equal((await put(num, { title: 'legacy' })).body.content.revision, 3, 'no baseRevision: accepted and bumped, as before');
});

// ─── B72: no inflated faqItems ────────────────────────────────

test('B72: a saved block comes back without an empty faqItems, and a real FAQ keeps its items', async () => {
  const num = await makeDoc();
  const r = await put(num, {
    blocks: [P('plain'), { id: 'f1', type: 'faq', faqItems: [{ question: 'q', answer: 'a' }] }],
    baseRevision: 0,
  });
  assert.equal(r.statusCode, 200);
  assert.equal('faqItems' in r.body.content.blocks[0], false);
  assert.equal(r.body.content.blocks[1].faqItems.length, 1);
  const s = await stored(num);
  assert.equal('faqItems' in s.blocks[0], false);
  // Byte-for-byte what the editor holds.
  assert.equal(JSON.stringify(r.body.content.blocks[0]), JSON.stringify(P('plain')));
});

test('B72: a done article whose stored blocks still carry faqItems: [] accepts an echo without it', async () => {
  const num = await makeDoc({ status: 'done' });
  await Content.collection.updateOne({ contentNumber: num }, { $set: { blocks: [{ id: 'b1', type: 'p', text: 'hello', faqItems: [] }] } });
  const r = await put(num, { blocks: [P('hello')], score: 5, baseRevision: 0 });
  assert.equal(r.statusCode, 200, 'identical content is not an edit of a done article');
  const changed = await put(num, { blocks: [P('changed')], baseRevision: 0 });
  assert.equal(changed.statusCode, 409);
  assert.equal(changed.body.code, 'ARTICLE_DONE');
});
