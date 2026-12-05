/**
 * QA R10 N3 / M6, against a REAL (in-memory) MongoDB:
 *   - kept ("protected") automatic copies survive the cap and the plan's
 *     window; at most 3 per article; the oldest kept copy turns ordinary;
 *   - the article's first "Before AI edit" copy, the conflict copies and the
 *     bulk delete copy are kept; later "Before AI edit" copies are not;
 *   - the 409 at the cap counts kept copies as not removable;
 *   - PUT /content/:n keeps a "Before large deletion" copy before a save that
 *     drops the article below 20% of its stored words, once, and never
 *     refuses the save.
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
const DAY = 86400000;
let n = 91000;
const P = (text, id = 'b1') => ({ id, type: 'p', text });
const words = (count, word = 'word') => Array.from({ length: count }, () => word).join(' ');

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
const post = (num, body, opts = {}) => call(versions.createVersion, num, { body, ...opts });
const put = (num, body) => call(contentController.updateContent, num, { body });
const stored = (num) => Content.findOne({ contentNumber: num }).lean();
const row = (i, extra = {}) => ({ id: `r${i}`, label: `Version ${i}`, kind: 'manual', timestamp: 1000 + i, blocks: [P(`v ${i}`)], ...extra });
const kept = (i, label = 'Before bulk delete') => row(i, { label, kind: 'auto', protected: true });
const auto = (i, label = 'Before AI edit') => row(i, { label, kind: 'auto' });

// ─── which copies are kept ────────────────────────────────────

test('the first "Before AI edit" copy is kept; the next ones are ordinary automatic copies', async () => {
  const num = await makeDoc();
  const first = await post(num, { blocks: [P('original')], label: 'Before AI edit · /humanize', kind: 'auto' });
  assert.equal(first.statusCode, 201);
  assert.equal(first.body.version.protected, true);
  const second = await post(num, { blocks: [P('after run 1')], label: 'Before AI edit', kind: 'auto' });
  assert.equal(second.body.version.protected, undefined);
  const s = await stored(num);
  assert.deepEqual(s.versions.map((v) => !!v.protected), [false, true]);
});

test('conflict copies, "Before bulk delete" and a client-asked copy are kept; a manual version is never flagged', async () => {
  const num = await makeDoc();
  for (const label of ['Their version before you kept yours', 'My edits before loading the latest', 'Before bulk delete']) {
    const r = await post(num, { blocks: [P(label)], label, kind: 'auto' });
    assert.equal(r.body.version.protected, true, label);
  }
  const manual = await post(num, { blocks: [P('m')], protected: true });
  assert.equal(manual.body.version.kind, 'manual');
  assert.equal(manual.body.version.protected, undefined);
  // "Before restore" is not kept unless asked.
  const restoreCopy = await post(num, { blocks: [P('r')], label: 'Before restore', kind: 'auto' });
  assert.equal(restoreCopy.body.version.protected, undefined);
});

test('the new labels are automatic labels for old rows without a kind', () => {
  assert.equal(versions.kindOf({ label: 'Before bulk delete' }), 'auto');
  assert.equal(versions.kindOf({ label: 'Before large deletion' }), 'auto');
  assert.equal(versions.isProtected({ label: 'Version 3', kind: 'manual', protected: true }), false);
});

// ─── cap and eviction ─────────────────────────────────────────

test('eleven AI runs: the pre-AI original survives the cap, later copies make room', async () => {
  const num = await makeDoc();
  await post(num, { blocks: [P('the writer original')], label: 'Before AI edit', kind: 'auto' });
  for (let i = 1; i <= 12; i += 1) {
    const r = await post(num, { blocks: [P(`after run ${i}`)], label: 'Before AI edit', kind: 'auto' });
    assert.equal(r.statusCode, 201, `run ${i}`);
  }
  const s = await stored(num);
  assert.equal(s.versions.length, 10);
  assert.ok(s.versions.some((v) => v.blocks[0].text === 'the writer original' && v.protected === true));
});

test('cap: when full, a kept copy is never evicted; the oldest ordinary automatic copy is', async () => {
  const rows = [kept(1, 'Their version before you kept yours'), auto(2), ...Array.from({ length: 8 }, (_, i) => row(i + 3))];
  const num = await makeDoc({ versions: rows });
  const r = await post(num, { blocks: [P('m')] });
  assert.equal(r.statusCode, 201);
  assert.equal(r.body.evicted.id, 'r2');
  assert.ok((await stored(num)).versions.some((v) => v.id === 'r1'));
});

test('409: full of manual versions and kept copies refuses a new automatic or manual copy and deletes nothing', async () => {
  const rows = [kept(1), kept(2, 'Before AI edit'), ...Array.from({ length: 8 }, (_, i) => row(i + 3))];
  const num = await makeDoc({ versions: rows });
  for (const body of [{ blocks: [P('m')] }, { blocks: [P('a')], label: 'Before AI edit', kind: 'auto' }, { blocks: [P('x')], label: 'Before restore', kind: 'auto' }]) {
    const r = await post(num, body);
    assert.equal(r.statusCode, 409, JSON.stringify(body.label));
    assert.equal(r.body.code, 'VERSION_LIMIT');
  }
  assert.deepEqual((await stored(num)).versions.map((v) => v.id), rows.map((v) => v.id));
});

test('kept cap 3: a 4th kept copy turns the oldest kept one ordinary', async () => {
  const num = await makeDoc({ versions: [kept(3), kept(1), kept(2)] });
  const r = await post(num, { blocks: [P('new')], label: 'Before bulk delete', kind: 'auto' });
  assert.equal(r.statusCode, 201);
  const s = await stored(num);
  const flags = Object.fromEntries(s.versions.map((v) => [v.id, !!v.protected]));
  assert.deepEqual(flags, { [r.body.version.id]: true, r1: false, r2: true, r3: true });
  assert.equal(s.versions.filter((v) => v.protected).length, 3);
});

test('kept cap 3 at a full list: the demoted kept copy makes room, the count stays at 3', async () => {
  const rows = [kept(1), kept(2), kept(3), ...Array.from({ length: 7 }, (_, i) => row(i + 4))];
  const num = await makeDoc({ versions: rows });
  const r = await post(num, { blocks: [P('new')], label: 'My edits before loading the latest', kind: 'auto' });
  assert.equal(r.statusCode, 201);
  assert.equal(r.body.evicted.id, 'r1');
  const s = await stored(num);
  assert.equal(s.versions.length, 10);
  assert.deepEqual(s.versions.filter((v) => v.protected).map((v) => v.id).sort(), [r.body.version.id, 'r2', 'r3'].sort());
});

// ─── retention window ─────────────────────────────────────────

test('retention: a kept copy past the plan window does not expire; an ordinary automatic one does', async () => {
  const num = await makeDoc({ versions: [
    { id: 'oldKept', seq: 1, kind: 'auto', protected: true, label: 'Before AI edit', timestamp: Date.now() - 40 * DAY, blocks: [P('orig')] },
    { id: 'oldAuto', seq: 2, kind: 'auto', label: 'Before AI edit', timestamp: Date.now() - 40 * DAY, blocks: [P('a')] },
  ] });
  const orig = tierService.getOrgTierConfig;
  tierService.getOrgTierConfig = async () => ({ tier: 'free', config: { contentVersionHistoryDays: 7 } });
  try {
    const r = await post(num, { blocks: [P('n')] }, { workspace: { _id: WS, organizationId: new mongoose.Types.ObjectId() } });
    assert.equal(r.statusCode, 201);
    assert.deepEqual(r.body.expired.map((v) => v.id), ['oldAuto']);
    assert.ok((await stored(num)).versions.some((v) => v.id === 'oldKept'));
  } finally { tierService.getOrgTierConfig = orig; }
});

// ─── PUT: Before large deletion ───────────────────────────────

test('M6: a save that drops below 20% of 200+ stored words keeps the stored body first, once, and still saves', async () => {
  const big = [P(words(150, 'alpha'), 'b1'), P(words(100, 'beta'), 'b2')];
  const num = await makeDoc({ blocks: big });
  const r = await put(num, { blocks: [P('', 'b3')], baseRevision: 0, writer: { id: 'tabAAAAAAAAA', seq: 1 } });
  assert.equal(r.statusCode, 200);
  let s = await stored(num);
  assert.equal(s.blocks.length, 1);
  assert.equal(s.blocks[0].text, '');
  assert.equal(s.versions.length, 1);
  assert.equal(s.versions[0].label, 'Before large deletion');
  assert.equal(s.versions[0].kind, 'auto');
  assert.equal(s.versions[0].protected, true);
  assert.deepEqual(s.versions[0].blocks.map((b) => b.text), big.map((b) => b.text));

  // The stored body is now the short one: the next saves keep nothing more.
  await put(num, { blocks: [P('x', 'b3')], baseRevision: 1, writer: { id: 'tabAAAAAAAAA', seq: 2 } });
  s = await stored(num);
  assert.equal(s.versions.length, 1);
});

test('M6: a conflicting (stale) big drop keeps the copy once and the save answers 409 as before', async () => {
  const num = await makeDoc({ blocks: [P(words(300))], revision: 4 });
  const a = await put(num, { blocks: [P('gone')], baseRevision: 2, writer: { id: 'tabBBBBBBBBB', seq: 1 } });
  const b = await put(num, { blocks: [P('gone')], baseRevision: 2, writer: { id: 'tabBBBBBBBBB', seq: 2 } });
  assert.equal(a.statusCode, 409);
  assert.equal(b.statusCode, 409);
  const s = await stored(num);
  assert.equal(s.versions.length, 1, 'the same stored revision is kept once');
  assert.equal(s.blocks[0].text, words(300));
});

test('M6: when the editor already kept this body ("Before bulk delete"), the PUT adds no second copy', async () => {
  const big = [P(words(300))];
  const num = await makeDoc({ blocks: big });
  const kept = await post(num, { blocks: big, label: 'Before bulk delete', kind: 'auto', protected: true });
  assert.equal(kept.statusCode, 201);
  const r = await put(num, { blocks: [P('')], baseRevision: 0 });
  assert.equal(r.statusCode, 200);
  const s = await stored(num);
  assert.deepEqual(s.versions.map((v) => v.label), ['Before bulk delete']);
});

test('M6: small articles and ordinary edits keep nothing', async () => {
  const small = await makeDoc({ blocks: [P(words(150))] });
  await put(small, { blocks: [P('')], baseRevision: 0 });
  assert.equal((await stored(small)).versions.length, 0);

  const big = await makeDoc({ blocks: [P(words(500))] });
  await put(big, { blocks: [P(words(120))], baseRevision: 0 }); // 24% left
  assert.equal((await stored(big)).versions.length, 0);
  await put(big, { title: 'only the title', baseRevision: 1 });
  assert.equal((await stored(big)).versions.length, 0);
});
