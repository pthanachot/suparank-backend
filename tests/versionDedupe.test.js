/**
 * Brand Voice round 4, low pass (L5), against a REAL (in-memory) MongoDB:
 * every AI run stores a "Before AI edit" copy; runs on an unchanged article
 * stored the same text again and again and pushed older automatic copies out
 * on Free (10 slots). An automatic copy whose content equals a version the
 * article already has is not stored again: the existing version comes back
 * (deduped: true) and nothing is removed. Manual versions are always stored.
 * The QA R10 N3 kept-copy rules still hold.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Content = require('../src/models/Content');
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
const USER = new mongoose.Types.ObjectId();
let n = 93000;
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
async function post(contentNumber, body) {
  const res = mkRes();
  // Free: no organization, so no retention window; only the 10-slot cap.
  await versions.createVersion({
    workspace: { _id: WS, organizationId: null },
    params: { contentNumber: String(contentNumber) },
    body, user: { userId: String(USER) },
  }, res);
  return res;
}
const stored = (num) => Content.findOne({ contentNumber: num }).lean();
const row = (i, extra = {}) => ({ id: `r${i}`, label: `Version ${i}`, kind: 'manual', timestamp: 1000 + i, blocks: [P(`v ${i}`)], ...extra });
const auto = (i, label = 'Before restore') => row(i, { label, kind: 'auto' });

test('L5: six identical "Before AI edit" copies store one row; the others return it, deduped', async () => {
  const num = await makeDoc();
  const article = [P('The article text, unchanged by the runs.')];
  const first = await post(num, { blocks: article, label: 'Before AI edit', kind: 'auto' });
  assert.equal(first.statusCode, 201);
  for (let i = 0; i < 5; i += 1) {
    const again = await post(num, { blocks: article, label: 'Before AI edit', kind: 'auto' });
    assert.equal(again.statusCode, 200);
    assert.equal(again.body.deduped, true);
    assert.equal(again.body.version.id, first.body.version.id);
    assert.equal(again.body.evicted, undefined);
  }
  const s = await stored(num);
  assert.equal(s.versions.length, 1);
});

test('L5: at 10 of 10, an identical automatic copy removes nothing', async () => {
  const same = [P('Same text as an older copy.')];
  const versionsNow = [
    ...Array.from({ length: 6 }, (_, i) => row(i)),
    ...Array.from({ length: 3 }, (_, i) => auto(10 + i)),
    { ...auto(20, 'Before AI edit'), blocks: same },
  ];
  const num = await makeDoc({ versions: versionsNow });
  const res = await post(num, { blocks: same, label: 'Before AI edit', kind: 'auto' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.deduped, true);
  assert.equal(res.body.evicted, undefined);
  const s = await stored(num);
  assert.equal(s.versions.length, 10);
  assert.ok(['r10', 'r11', 'r12'].every((id) => s.versions.some((v) => v.id === id)), 'the older automatic copies are kept');
});

test('L5: a manual version is always stored, even with the same content', async () => {
  const same = [P('Same text.')];
  const num = await makeDoc({ versions: [{ ...auto(1, 'Before AI edit'), blocks: same }] });
  const res = await post(num, { blocks: same, label: 'My checkpoint', kind: 'manual' });
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.deduped, undefined);
  assert.equal((await stored(num)).versions.length, 2);
});

test('L5 + QA R10 N3: a copy to keep is stored when its twin is an ordinary automatic copy; a kept twin dedupes', async () => {
  const same = [P('Text before a bulk delete.')];
  const num = await makeDoc({ versions: [{ ...auto(1, 'Before AI edit'), blocks: same }] });
  const keep = await post(num, { blocks: same, label: 'Before bulk delete', kind: 'auto' });
  assert.equal(keep.statusCode, 201);
  assert.equal(keep.body.version.protected, true);
  // Now the twin is kept: another identical automatic copy is not stored.
  const again = await post(num, { blocks: same, label: 'Before bulk delete', kind: 'auto' });
  assert.equal(again.statusCode, 200);
  assert.equal(again.body.deduped, true);
  assert.equal((await stored(num)).versions.length, 2);
});

// ─── Verifier fixes ───────────────────────────────────────────

test('Verifier 1: a table with no columnAligns (filled in when stored) still dedupes', async () => {
  const num = await makeDoc();
  // As the AI and the editor write tables: no columnAligns, no text.
  const table = [{ id: 't1', type: 'table', tableData: { headers: ['Plan', 'Price'], rows: [['Free', '0']] } }];
  // An ordinary copy first (the first "Before AI edit" copy would be kept).
  const first = await post(num, { blocks: table, label: 'Before restore', kind: 'auto' });
  assert.equal(first.statusCode, 201);
  const again = await post(num, { blocks: table, label: 'Before restore', kind: 'auto' });
  assert.equal(again.statusCode, 200);
  assert.equal(again.body.deduped, true);
  assert.equal((await stored(num)).versions.length, 1);
});

test('Verifier 2: a deduped ordinary twin becomes the newest copy, so the next run evicts an older one', async () => {
  const same = [P('The text before run N.')];
  const versionsNow = [
    ...Array.from({ length: 6 }, (_, i) => row(i)),
    // A is the OLDEST automatic copy and holds the same text as run N's copy.
    { ...auto(10, 'Before AI edit'), timestamp: 500, blocks: same },
    auto(11), auto(12), auto(13),
  ];
  const num = await makeDoc({ versions: versionsNow });
  const runN = await post(num, { blocks: same, label: 'Before AI edit · /humanize', kind: 'auto' });
  assert.equal(runN.statusCode, 200);
  assert.equal(runN.body.deduped, true);
  assert.equal(runN.body.version.id, 'r10');
  assert.equal(runN.body.version.label, 'Before AI edit · /humanize');
  assert.ok(runN.body.version.timestamp > 2000, 'refreshed to now');
  // Run N+1 stores new text at 10/10: an older automatic copy goes, never A.
  const runN1 = await post(num, { blocks: [P('After run N.')], label: 'Before AI edit', kind: 'auto' });
  assert.equal(runN1.statusCode, 201);
  assert.notEqual(runN1.body.evicted.id, 'r10');
  assert.ok((await stored(num)).versions.some((v) => v.id === 'r10'), "run N's pre-run text is kept");
});

test('Verifier 2: a manual or kept twin is never refreshed', async () => {
  const same = [P('Manual text.')];
  const num = await makeDoc({ versions: [{ ...row(1), timestamp: 700, blocks: same }] });
  const res = await post(num, { blocks: same, label: 'Before AI edit', kind: 'auto' });
  assert.equal(res.body.deduped, true);
  const s = await stored(num);
  assert.equal(s.versions[0].timestamp, 700);
  assert.equal(s.versions[0].label, 'Version 1');
});

test('Verifier 5: every twin counts; a kept twin listed after an ordinary one still dedupes a copy to keep', async () => {
  const same = [P('Pre-AI original.')];
  const num = await makeDoc({
    versions: [
      { ...auto(1, 'Before restore'), blocks: same },
      { ...auto(2, 'Before AI edit'), protected: true, blocks: same },
    ],
  });
  const res = await post(num, { blocks: same, label: 'Before bulk delete', kind: 'auto' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.deduped, true);
  assert.equal(res.body.version.id, 'r2');
  const s = await stored(num);
  assert.equal(s.versions.length, 2);
  assert.equal(s.versions.find((v) => v.id === 'r2').protected, true, 'the pre-AI original stays kept');
});

test('L5 list order: a refreshed twin comes back first, newest by time', async () => {
  const same = [P('The text before the run.')];
  const num = await makeDoc({ versions: [row(1), row(2), { ...auto(3, 'Before AI edit'), timestamp: 500, blocks: same }] });
  const res = await post(num, { blocks: same, label: 'Before AI edit', kind: 'auto' });
  assert.equal(res.body.deduped, true);
  assert.equal(res.body.versions[0].id, 'r3', 'the refreshed copy is listed first');
  const times = res.body.versions.map((v) => v.timestamp);
  assert.deepEqual(times, [...times].sort((a, b) => b - a), 'newest first');
});
