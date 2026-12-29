'use strict';
/**
 * Speed: the short answers the editor asks for by name, against a real
 * (in-memory) MongoDB. Every field they carry is compared with the whole
 * answer for the same row, and a save writes the same row whichever answer it
 * asked for. Refusals are the same too.
 *   GET ?view=editor | comments      PUT with x-save-answer: body | numbers
 *   Content.findByNumber(..., { versions: false })      GET /benchmark?have=
 * Run: node --test tests/contentShortAnswers.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Content = require('../src/models/Content');
const contentController = require('../src/controllers/contentController');
const analysisController = require('../src/controllers/analysisController');
const imageStorage = require('../src/services/imageStorage');
const aiRunLock = require('../src/services/aiRunLock');

const isEnabled = imageStorage.isEnabled;
before(async () => { await connect(); await Content.init(); imageStorage.isEnabled = () => false; });
after(async () => { imageStorage.isEnabled = isEnabled; await disconnect(); });
beforeEach(clear);

const WS = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
const TAB = 'tabAAAAAAAAA';
let seq = 5200;

const blocks = (n, word = 'text') => Array.from({ length: n }, (_, i) => ({
  id: `b${i}`, type: i === 0 ? 'h1' : 'p', text: `<strong>${word}</strong> number ${i}`,
}));
const audit = (score) => ({
  overallScore: score, summary: 's', contentHash: 'h', createdAt: score, model: 'm',
  criteria: [{ name: 'Clarity', score: 5, status: 'good', feedback: 'fine' }],
});
const FULL_ROW = () => ({
  title: 'A guide', metaTitle: 'Meta', slug: 'a-guide', description: 'About it', blocks: [
    ...blocks(4),
    { id: 'i1', type: 'img', src: 'https://example.com/a.png', alt: 'a', text: '' },
    { id: 'f1', type: 'faq', faqItems: [{ question: 'Q', answer: 'A' }] },
    { id: 't1', type: 'table', tableData: { headers: ['a'], rows: [['1']] } },
  ],
  revision: 7, score: 61, wordCount: 1200, status: 'optimizing', targetWordCount: 1500,
  targetPageUrl: 'https://example.com/old', publishedUrl: 'https://example.com/live',
  citabilitySnapshot: { score: 50, covered: 5, total: 10, at: new Date() },
  comments: [{ id: 'c1', blockId: 'b1', text: 'hi', authorEmail: 'writer@example.com', createdAt: 1 }],
  audits: [audit(40), audit(70)], writingQualityAudits: [audit(30), audit(80)],
  versions: Array.from({ length: 3 }, (_, i) => ({ id: `v${i}`, timestamp: i + 1, label: `Copy ${i}`, blocks: blocks(4, `v${i}`) })),
  reviewList: { total: 1, items: [{ kind: 'x', message: 'm' }] },
  benchmark: { keywords: ['guide'], topNlpTerms: [{ term: 'guide' }] },
  competitorPages: [{ url: 'https://example.org', title: 'Other' }],
  targetKeywords: ['guide'], favoritedBy: [USER],
});

/** raw: stored without Mongoose, as a row from before a field existed. */
async function make(fields, { raw = false } = {}) {
  const contentNumber = seq++;
  const row = { userId: USER, workspaceId: WS, contentNumber, ...fields };
  if (raw) await Content.collection.insertOne({ ...row, createdAt: new Date(), updatedAt: new Date() });
  else await Content.create(row);
  return contentNumber;
}
function resOf() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  // What goes over the wire.
  res.json = (b) => { res.body = JSON.parse(JSON.stringify(b)); return res; };
  return res;
}
const reqOf = (n, extra) => ({ workspace: { _id: WS, organizationId: null }, params: { contentNumber: String(n) }, query: {}, body: {}, user: { userId: String(USER) }, ...extra });
async function get(n, view) {
  const res = resOf();
  await contentController.getContent(reqOf(n, { query: view ? { view } : {} }), res);
  return res;
}
async function put(n, body, answer) {
  const res = resOf();
  await contentController.updateContent(reqOf(n, { body, headers: answer ? { 'x-save-answer': answer } : {} }), res);
  return res;
}
const stored = async (n) => {
  const row = await Content.collection.findOne({ contentNumber: n });
  // Set by the clock or by who the row is.
  const { _id, contentNumber, createdAt, updatedAt, lastBodyEdit, ...rest } = row; // eslint-disable-line no-unused-vars
  return JSON.parse(JSON.stringify(rest));
};

const LATEST_ONLY = ['audits', 'writingQualityAudits'];
const EDITOR_READS = ['title', 'metaTitle', 'slug', 'description', 'blocks', 'revision', 'score', 'wordCount', 'status',
  'citabilitySnapshot', 'targetWordCount', 'targetPageUrl', 'publishedUrl', 'reviewList', 'comments', 'versions', ...LATEST_ONLY];

for (const [name, fields, opts] of [
  ['a full row', FULL_ROW(), {}],
  ['a new empty article', { title: 'New' }, {}],
  ['an old row without revision, score, versions or meta title', { title: 'Old', blocks: [{ id: 'b1', type: 'p' }] }, { raw: true }],
  ['an old row with old versions and comments', {
    blocks: blocks(2), versions: [{ id: 'v', timestamp: 1, blocks: [{ id: 'b1', type: 'p' }] }],
    comments: [{ id: 'c', blockId: 'b1', text: 't', authorEmail: 'w@example.com', createdAt: 1 }],
  }, { raw: true }],
]) {
  test(`GET ?view=editor: each field as in the whole answer (${name})`, async () => {
    const n = await make(fields, opts);
    const whole = (await get(n)).body.content;
    const view = (await get(n, 'editor')).body.content;
    for (const field of EDITOR_READS) {
      const expected = LATEST_ONLY.includes(field) ? (whole[field] || []).slice(-1) : whole[field];
      assert.deepEqual(view[field], expected, field);
    }
    for (const field of ['benchmark', 'competitorPages', 'favoritedBy', 'articleQuotaCtx', 'lastWriter', 'lastBodyEdit']) {
      assert.equal(field in view, false, `${field} is not sent`);
    }
    const comments = (await get(n, 'comments')).body.content;
    assert.deepEqual(comments.comments, whole.comments);
    assert.equal(comments.revision, whole.revision);
    assert.equal('blocks' in comments, false);
  });
}

test('GET: a view keeps the gates, and an unknown view is the whole answer', async () => {
  const n = await make({ ...FULL_ROW(), locked: true });
  for (const view of [undefined, 'editor', 'comments']) {
    const r = await get(n, view);
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.locked, true);
    assert.equal('content' in r.body, false);
    assert.equal((await get(1, view)).statusCode, 404);
  }
  const open = await make(FULL_ROW());
  assert.deepEqual((await get(open, 'constructor')).body, (await get(open)).body);
});

const SAVES = {
  'a text save': { title: 'A guide', slug: 'a-guide', description: 'About it', blocks: blocks(5, 'new'), score: 62, wordCount: 1201, baseRevision: 7, writer: { id: TAB, seq: 1 } },
  'a save with unsafe markup': { blocks: [{ id: 'b1', type: 'p', text: 'x<img src=x onerror=alert(1)>' }], baseRevision: 7, writer: { id: TAB, seq: 1 } },
  'a save of the numbers': { score: 70, wordCount: 1300, writer: { id: TAB, seq: 2 } },
  'a status change': { status: 'done' },
};
for (const [name, body] of Object.entries(SAVES)) {
  test(`PUT: ${name} stores the same row whichever answer it asks for`, async () => {
    const [a, b, c] = [await make(FULL_ROW()), await make(FULL_ROW()), await make(FULL_ROW())];
    const whole = await put(a, body);
    const short = await put(b, body, 'body');
    const numbers = await put(c, body, 'numbers');
    assert.deepEqual([whole.statusCode, short.statusCode, numbers.statusCode], [200, 200, 200]);
    const same = (row) => ({ ...row, citabilitySnapshot: null, citabilityAtDone: null });
    assert.deepEqual(same(await stored(b)), same(await stored(a)));
    assert.deepEqual(same(await stored(c)), same(await stored(a)));
    assert.deepEqual(Object.keys(short.body.content).sort(), ['blocks', 'description', 'revision', 'slug', 'status', 'title']);
    for (const field of Object.keys(short.body.content)) assert.deepEqual(short.body.content[field], whole.body.content[field], field);
    assert.deepEqual(numbers.body.content, { status: whole.body.content.status, revision: whole.body.content.revision });
    assert.equal((await stored(b)).versions.length, 3, 'the versions stay stored');
  });
}

test('PUT: an old row without a revision answers with the new one', async () => {
  const n = await make({ title: 'Old', blocks: [{ id: 'b1', type: 'p', text: 'x' }] }, { raw: true });
  const r = await put(n, { title: 'Old', blocks: blocks(2), baseRevision: 0, writer: { id: TAB, seq: 1 } }, 'body');
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.content.revision, 1);
  assert.equal(r.body.content.slug, '');
});

test('PUT: refusals are the same, the conflict answer still carries the whole article', async () => {
  const text = SAVES['a text save'];
  const cases = {
    'a newer revision': [{ ...FULL_ROW(), revision: 9 }, text, 409],
    'no revision named': [FULL_ROW(), { ...text, baseRevision: undefined }, 428],
    'a done article': [{ ...FULL_ROW(), status: 'done' }, text, 409],
    'an AI run in another tab': [{ ...FULL_ROW(), aiRun: { runId: 'r1', writerId: 'tabBBBBBBBBB', userId: 'u', startedAt: new Date(), expiresAt: new Date(4102444800000), ended: false } }, text, 409],
  };
  for (const [name, [row, body, status]] of Object.entries(cases)) {
    const [a, b] = [await make(row), await make(row)];
    const whole = await put(a, body);
    const short = await put(b, body, 'body');
    assert.equal(whole.statusCode, status, name);
    assert.equal(short.statusCode, status, name);
    const plain = (r) => { const c = { ...r.body }; if (c.content) c.content = { ...c.content, _id: 0, contentNumber: 0, createdAt: 0, updatedAt: 0 }; return c; };
    assert.deepEqual(plain(short), plain(whole), name);
    if (name === 'a newer revision') assert.equal(short.body.content.versions.length, 3);
  }
});

test('PUT: the owner of an ended AI run releases its lock with a short answer too', async () => {
  const row = { ...FULL_ROW(), aiRun: { runId: 'r1', writerId: TAB, userId: String(USER), startedAt: new Date(), expiresAt: new Date(Date.now() + 60000), ended: true } };
  const seen = [];
  const release = aiRunLock.releaseAfterOwnerSave;
  aiRunLock.releaseAfterOwnerSave = (M, saved, ...rest) => { seen.push(saved.aiRun && saved.aiRun.runId); return release(M, saved, ...rest); };
  try {
    const n = await make(row);
    await put(n, SAVES['a text save'], 'body');
    assert.deepEqual(seen, ['r1']);
    for (let i = 0; i < 50 && (await stored(n)).aiRun; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal((await stored(n)).aiRun, undefined);
  } finally { aiRunLock.releaseAfterOwnerSave = release; }
});

test('PUT: an old client that sends its versions gets the whole answer', async () => {
  const n = await make(FULL_ROW());
  const r = await put(n, { ...SAVES['a text save'], versions: [{ id: 'v0', timestamp: 1, blocks: [] }] }, 'body');
  assert.ok(Array.isArray(r.body.content.versions));
});

test('GET /benchmark: the same answer again is short, any change sends all of it', async () => {
  const ask = async (n, have) => {
    const res = resOf();
    await analysisController.getBenchmark({ ...reqOf(n, { query: have === undefined ? {} : { have } }), workspaceRole: 'editor' }, res);
    return res;
  };
  const n = await make({ ...FULL_ROW(), analysisStatus: 'analyzing', analysisRunId: 'r1' });
  const plain = (await ask(n)).body;
  assert.equal('tag' in plain, false, 'asked without have: as before');
  const { tag, ...first } = (await ask(n, 'none')).body;
  assert.deepEqual(first, plain);
  assert.deepEqual((await ask(n, tag)).body, { unchanged: true, tag });
  await Content.collection.updateOne({ contentNumber: n }, { $set: { analysisStatus: 'ready', analyzedAt: new Date() } });
  const done = (await ask(n, tag)).body;
  assert.equal(done.analysisStatus, 'ready');
  assert.notEqual(done.tag, tag);
  await Content.collection.updateOne({ contentNumber: n }, { $set: { locked: true } });
  assert.equal((await ask(n, done.tag)).statusCode, 403, 'the lock comes first');
  assert.equal((await ask(1, done.tag)).statusCode, 404);
});

test('findByNumber without versions: the same document, and saving it keeps them', async () => {
  const n = await make(FULL_ROW());
  const whole = (await Content.findByNumber(WS, n)).toObject();
  const light = await Content.findByNumber(WS, n, undefined, { versions: false });
  const { versions, ...rest } = whole;
  assert.equal(versions.length, 3);
  assert.deepEqual(light.toObject(), rest);
  light.mode = 'plan';
  await light.save();
  const row = await stored(n);
  assert.equal(row.mode, 'plan');
  assert.equal(row.versions.length, 3);
  assert.equal(await Content.findByNumber(WS, 1, undefined, { versions: false }), null);
});
