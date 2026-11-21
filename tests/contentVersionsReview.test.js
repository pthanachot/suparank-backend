/**
 * QA round 4, Phase 5 review (real in-memory MongoDB):
 *   - an editor-session PUT (it carries `writer`) that names a content field
 *     without a baseRevision is refused, never written blind;
 *   - an OLD client (deployed before versions got their own endpoints) still
 *     sends its whole `versions` array in the PUT: snapshots the server does
 *     not know and that were just made are appended, nothing is ever deleted;
 *   - version endpoints: workspace scoping, unknown ids, kind pinned on rename.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Content = require('../src/models/Content');
const contentController = require('../src/controllers/contentController');
const versions = require('../src/controllers/contentVersionController');
const imageStorage = require('../src/services/imageStorage');

const restore = [];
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
const OTHER_WS = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
let n = 9000;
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
/** A snapshot as the old client built it: id, label, timestamp, blocks. */
const oldClientSnap = (id, text, ageMs = 2000, label) => ({ id, label: label || 'Version 1', timestamp: Date.now() - ageMs, blocks: [P(text)] });

// ─── 1. no blind overwrite from an editor session ─────────────

test('an editor-session PUT (writer) naming content without baseRevision is refused and writes nothing', async () => {
  const num = await makeDoc();
  await put(num, { blocks: [P('tab A edit')], baseRevision: 0, writer: { id: TAB_A, seq: 1 } });

  for (const body of [
    { blocks: [P('stale tab B')], writer: { id: TAB_B, seq: 1 } },
    { title: 'stale title', writer: { id: TAB_B, seq: 2 } },
    { description: 'stale meta', score: 5, writer: { id: TAB_B, seq: 3 } },
    { blocks: [P('stale tab B')], status: 'draft', writer: { id: TAB_B, seq: 4 } },
  ]) {
    const r = await put(num, body);
    assert.equal(r.statusCode, 428, JSON.stringify(body));
    assert.equal(r.body.code, 'BASE_REVISION_REQUIRED');
  }
  const s = await stored(num);
  assert.equal(s.blocks[0].text, 'tab A edit');
  assert.equal(s.title, 'orig');
  assert.equal(s.revision, 1);
  assert.notEqual(s.score, 5, 'a refused save writes none of its fields');
});

test('writer + non-content fields needs no baseRevision; a writer-less PUT keeps the documented legacy behaviour', async () => {
  const num = await makeDoc();
  assert.equal((await put(num, { score: 50, wordCount: 10, writer: { id: TAB_A, seq: 1 } })).statusCode, 200);
  assert.equal((await put(num, { status: 'done', writer: { id: TAB_A, seq: 2 } })).statusCode, 200);
  assert.equal((await put(num, { status: 'draft', writer: { id: TAB_A, seq: 3 } })).statusCode, 200);
  const r = await put(num, { title: 'api rename' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.content.revision, 1, 'bumped, so an open editor notices');
});

test('same-writer rule: an overlapping save from the same tab passes, an older seq arriving late does not', async () => {
  const num = await makeDoc();
  assert.equal((await put(num, { blocks: [P('one')], baseRevision: 0, writer: { id: TAB_A, seq: 5 } })).statusCode, 200);
  assert.equal((await put(num, { blocks: [P('two')], baseRevision: 0, writer: { id: TAB_A, seq: 6 } })).statusCode, 200);
  const late = await put(num, { blocks: [P('older')], baseRevision: 0, writer: { id: TAB_A, seq: 4 } });
  assert.equal(late.statusCode, 409);
  assert.equal((await stored(num)).blocks[0].text, 'two');
});

// ─── 9. old frontend against the new backend ──────────────────

test('old client: a versions-only PUT with a snapshot the server does not know appends it', async () => {
  const num = await makeDoc();
  await post(num, { blocks: [P('server one')] });
  const known = (await stored(num)).versions[0];

  const r = await put(num, { versions: [oldClientSnap('v1700000000001', 'old tab save'), { id: known.id, label: known.label, timestamp: known.timestamp, blocks: known.blocks }], writer: { id: TAB_A, seq: 1 } });
  assert.equal(r.statusCode, 200);
  const s = await stored(num);
  assert.equal(s.versions.length, 2);
  const added = s.versions.find((v) => v.id === 'v1700000000001');
  assert.ok(added, 'the old tab\'s version is stored');
  assert.equal(added.blocks[0].text, 'old tab save');
  assert.equal(added.kind, 'manual');
  assert.equal(added.seq, 2, 'numbered by the server');
  assert.equal(s.revision, 0, 'not a body revision');
  assert.equal(r.body.content.versions.length, 2, 'the response carries the merged list, so the old tab keeps showing it');
});

test('old client: the autosave that carries the whole document also appends, repeats do not duplicate, and nothing is deleted', async () => {
  const num = await makeDoc();
  for (let i = 0; i < 3; i += 1) await post(num, { blocks: [P(`s${i}`)] });
  const snap = oldClientSnap('v1700000000002', 'kept by old tab', 1000, 'Before AI edit');
  for (let seq = 1; seq <= 3; seq += 1) {
    const cur = await stored(num);
    // The old tab's list: its new snapshot only (stale: it never saw the 3 others).
    const r = await put(num, { title: 't', blocks: [P(`typing ${seq}`)], versions: [snap], baseRevision: cur.revision, writer: { id: TAB_A, seq } });
    assert.equal(r.statusCode, 200);
  }
  const s = await stored(num);
  assert.equal(s.versions.length, 4, '3 server versions survive, 1 appended once');
  assert.equal(s.versions.filter((v) => v.id === snap.id).length, 1);
  assert.equal(s.versions.find((v) => v.id === snap.id).kind, 'auto', 'classified by its label');
});

test('old client: a stale list cannot bring back a version deleted elsewhere (only just-made snapshots are appended)', async () => {
  const num = await makeDoc();
  const made = await post(num, { blocks: [P('to delete')] });
  const v = made.body.version;
  await Content.updateOne({ contentNumber: num }, { $set: { 'versions.0.timestamp': Date.now() - 3 * 60 * 60 * 1000 } });
  await call(versions.deleteVersion, num, { params: { versionId: v.id } });
  const r = await put(num, { versions: [{ id: v.id, label: v.label, timestamp: Date.now() - 3 * 60 * 60 * 1000, blocks: v.blocks }], writer: { id: TAB_B, seq: 1 } });
  assert.equal(r.statusCode, 200);
  assert.equal((await stored(num)).versions.length, 0);
});

test('old client: the cap rules hold (no manual version is evicted; junk entries are ignored; the save itself still succeeds)', async () => {
  const num = await makeDoc({ versions: Array.from({ length: 10 }, (_, i) => legacy(i + 1)) });
  const r = await put(num, {
    title: 'still saved', baseRevision: 0, writer: { id: TAB_A, seq: 1 },
    versions: [oldClientSnap('v1700000000003', 'eleventh'), null, 'x', { id: 'bad id!', timestamp: Date.now(), blocks: [] }, { id: 'v9', timestamp: Date.now() }],
  });
  assert.equal(r.statusCode, 200);
  const s = await stored(num);
  assert.equal(s.title, 'still saved');
  assert.deepEqual(s.versions.map((x) => x.id).sort(), Array.from({ length: 10 }, (_, i) => `old${i + 1}`).sort());
});

test('old client: snapshot HTML from the PUT is sanitised like any other snapshot', async () => {
  const num = await makeDoc();
  await put(num, { versions: [{ id: 'v1700000000004', label: 'x', timestamp: Date.now(), blocks: [P('<img src=x onerror=alert(1)>hi')] }] });
  const s = await stored(num);
  assert.equal(s.versions.length, 1);
  assert.ok(!/onerror/i.test(s.versions[0].blocks[0].text));
});

// ─── 2. endpoints ─────────────────────────────────────────────

test('version endpoints are scoped to the workspace: another workspace cannot read or change by number', async () => {
  const num = await makeDoc();
  const made = await post(num, { blocks: [P('mine')] });
  const other = { _id: OTHER_WS, organizationId: null };
  assert.equal((await call(versions.listVersions, num, { workspace: other })).statusCode, 404);
  assert.equal((await post(num, { blocks: [P('x')] }, { workspace: other })).statusCode, 404);
  assert.equal((await call(versions.renameVersion, num, { workspace: other, params: { versionId: made.body.version.id }, body: { label: 'x' } })).statusCode, 404);
  assert.equal((await call(versions.deleteVersion, num, { workspace: other, params: { versionId: made.body.version.id } })).statusCode, 404);
  assert.equal((await stored(num)).versions.length, 1);
});

test('PATCH on an unknown id is 404; DELETE on an unknown id is a harmless no-op', async () => {
  const num = await makeDoc();
  await post(num, { blocks: [P('keep')] });
  assert.equal((await call(versions.renameVersion, num, { params: { versionId: 'nope' }, body: { label: 'x' } })).statusCode, 404);
  const d = await call(versions.deleteVersion, num, { params: { versionId: 'nope' } });
  assert.equal(d.statusCode, 200);
  assert.equal(d.body.versions.length, 1);
});

test('renaming a version never changes what it is: a manual one named like a safety copy stays manual (never evicted)', async () => {
  const num = await makeDoc({ versions: Array.from({ length: 10 }, (_, i) => legacy(i + 1)) });
  const r = await call(versions.renameVersion, num, { params: { versionId: 'old3' }, body: { label: 'Before AI edit' } });
  assert.equal(r.statusCode, 200);
  const full = await post(num, { blocks: [P('eleventh')] });
  assert.equal(full.statusCode, 409, 'the renamed manual version is not treated as disposable');
  assert.equal((await stored(num)).versions.length, 10);
});

test('a snapshot can be made on a Done article; the snapshot is not a body write', async () => {
  const num = await makeDoc({ status: 'done', revision: 4 });
  const r = await post(num, { blocks: [P('done copy')], label: 'Before restore', kind: 'auto' });
  assert.equal(r.statusCode, 201);
  const s = await stored(num);
  assert.equal(s.revision, 4);
  assert.equal(s.blocks[0].text, 'hello');
});

test('concurrent POSTs at the cap never exceed 10 and never evict a manual version', async () => {
  const rows = Array.from({ length: 9 }, (_, i) => legacy(i + 1));
  rows.push({ id: 'auto1', label: 'Before AI edit', kind: 'auto', timestamp: 500, blocks: [P('auto')] });
  const num = await makeDoc({ versions: rows });
  const results = await Promise.all([1, 2, 3].map((i) => post(num, { blocks: [P(`c${i}`)] })));
  const s = await stored(num);
  assert.equal(s.versions.length, 10);
  for (let i = 1; i <= 9; i += 1) assert.ok(s.versions.some((v) => v.id === `old${i}`), `old${i} survives`);
  assert.equal(results.filter((r) => r.statusCode === 201).length, 1);
  assert.ok(results.filter((r) => r.statusCode !== 201).every((r) => r.statusCode === 409 && r.body.code === 'VERSION_LIMIT'));
  const seqs = s.versions.map((v) => v.seq).filter((x) => x !== undefined);
  assert.equal(new Set(seqs).size, seqs.length, 'numbers are unique');
});
