'use strict';

// CE10 agency report (10 Dec 2026), lane L5:
//  - Major 8: the writer switched on in Brand Voice ("Active avatar") is the
//    writer of a NEW article (stored as the article's own choice, so a later
//    pick of "None" stays None). A workspace with no writer on keeps the old
//    behaviour (no stored choice).
//  - Minor: "Draft from a web page" takes a bare domain (acequiz.ai) and adds
//    https://. The SSRF guard still checks the result.
// No DB, no network: models are stubbed, DNS is injected.

const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');

const Avatar = require('../src/models/Avatar');
const Content = require('../src/models/Content');
const contentVoice = require('../src/services/contentVoice');
const contentController = require('../src/controllers/contentController');
const auditService = require('../src/services/auditService');
const { checkUrl, fetchReadableText, DraftSourceError } = require('../src/services/voiceDraftSource');

const WS = '64b0000000000000000000ff';
const MAYA = '64b0000000000000000000a1';
const OLD = '64b0000000000000000000a2';

function query(value) {
  return { lean: async () => value, select() { return this; }, sort() { return this; } };
}

function stub(obj, key, fn) {
  const saved = obj[key];
  obj[key] = fn;
  return () => { obj[key] = saved; };
}

// ── Major 8: the default writer ─────────────────────────────────────────

test('pickDefaultAvatar: the writer switched on most recently; off or locked writers never', () => {
  const a = { _id: OLD, active: true, createdAt: new Date('2026-12-01') };
  const b = { _id: MAYA, active: true, createdAt: new Date('2026-11-01'), activatedAt: new Date('2026-12-09') };
  assert.strictEqual(contentVoice.pickDefaultAvatar([a, b])._id, MAYA);
  // Never toggled: the newest writer (a new writer starts switched on).
  assert.strictEqual(contentVoice.pickDefaultAvatar([a, { _id: 'x', active: true, createdAt: new Date('2026-12-05') }])._id, 'x');
  assert.strictEqual(contentVoice.pickDefaultAvatar([{ ...b, active: false }]), null);
  assert.strictEqual(contentVoice.pickDefaultAvatar([{ ...b, locked: true }]), null);
  assert.strictEqual(contentVoice.pickDefaultAvatar([]), null);
});

test('initialVoiceChoice: the switched-on writer as the article\'s own choice; none on, nothing stored; a failed read never throws', async () => {
  const seen = [];
  let restore = stub(Avatar, 'find', (q) => { seen.push(q); return query([{ _id: new mongoose.Types.ObjectId(MAYA), active: true, createdAt: new Date() }]); });
  try {
    const c = await contentVoice.initialVoiceChoice(WS);
    assert.strictEqual(String(c.avatarId), MAYA);
    assert.strictEqual(c.avatarChosen, true);
    assert.strictEqual(c.voice, 'workspace');
    // Only switched-on, unlocked writers of this workspace are read.
    assert.deepStrictEqual(seen[0], { workspace: WS, active: true, locked: { $ne: true } });
    // Stored as a choice: runs use it, the editor names it.
    assert.deepStrictEqual(contentVoice.choiceOf({ voiceChoice: c }), { voice: 'workspace', avatarId: MAYA, avatarChosen: true });
    assert.strictEqual(contentVoice.effectiveAvatarId({ voiceChoice: c }, undefined), MAYA);
  } finally { restore(); }

  restore = stub(Avatar, 'find', () => query([]));
  try { assert.strictEqual(await contentVoice.initialVoiceChoice(WS), undefined); } finally { restore(); }

  restore = stub(Avatar, 'find', () => ({ select() { return this; }, lean: async () => { throw new Error('db down'); } }));
  try { assert.strictEqual(await contentVoice.initialVoiceChoice(WS), undefined); } finally { restore(); }
});

test('an article whose user then picked "None" stays None (the default never overrides a choice)', () => {
  const none = { voiceChoice: { voice: 'workspace', avatarId: null, avatarChosen: true } };
  assert.strictEqual(contentVoice.effectiveAvatarId(none, MAYA), null);
});

function mkRes() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

async function createWith(avatars) {
  const created = [];
  const restores = [
    stub(Content, 'getNextContentNumber', async () => 7),
    stub(Content, 'create', async (doc) => { created.push(doc); return { _id: 'c1', ...doc }; }),
    stub(Avatar, 'find', () => query(avatars)),
    stub(auditService, 'fromReq', () => {}),
  ];
  const res = mkRes();
  try {
    await contentController.createContent({ user: { userId: 'u1' }, workspace: { _id: WS }, body: { title: 'Quiz makers' } }, res);
  } finally { restores.forEach((r) => r()); }
  return { res, doc: created[0] };
}

test('createContent: a new article starts with the switched-on writer (Maya Chen), else with no stored choice', async () => {
  const withMaya = await createWith([{ _id: new mongoose.Types.ObjectId(MAYA), active: true, createdAt: new Date() }]);
  assert.strictEqual(withMaya.res.statusCode, 201);
  assert.strictEqual(String(withMaya.doc.voiceChoice.avatarId), MAYA);
  assert.strictEqual(withMaya.doc.voiceChoice.avatarChosen, true);

  const none = await createWith([]);
  assert.strictEqual(none.res.statusCode, 201);
  assert.strictEqual(none.doc.voiceChoice, undefined);
});

// ── Minor: a bare domain for "Draft from a web page" ─────────────────────

test('checkUrl: a bare domain gets https://; full addresses stay as typed', () => {
  assert.strictEqual(checkUrl('acequiz.ai'), 'https://acequiz.ai/');
  assert.strictEqual(checkUrl('  acequiz.ai/about?x=1 '), 'https://acequiz.ai/about?x=1');
  assert.strictEqual(checkUrl('www.acequiz.ai:8443/a'), 'https://www.acequiz.ai:8443/a');
  assert.strictEqual(checkUrl('http://acequiz.ai/'), 'http://acequiz.ai/');
  assert.strictEqual(checkUrl('HTTPS://AceQuiz.ai'), 'https://acequiz.ai/');
});

test('checkUrl: no dot, spaces, other schemes and protocol-relative values are still refused', () => {
  for (const bad of ['acequiz', 'ace quiz.ai', 'javascript:alert(1)', 'mailto:a@b.co', 'ftp://acequiz.ai', 'localhost:3000', '//acequiz.ai', '.ai', 'data:text/html,x', '']) {
    assert.throws(() => checkUrl(bad), DraftSourceError, bad);
  }
});

test('a bare private address is still refused by the SSRF guard (nothing is fetched)', async () => {
  let requested = false;
  await assert.rejects(
    fetchReadableText('127.0.0.1/admin', { resolver: async () => [{ address: '127.0.0.1' }], httpRequest: () => { requested = true; throw new Error('no'); } }),
    (err) => err instanceof DraftSourceError && /public web page/.test(err.message),
  );
  await assert.rejects(
    fetchReadableText('internal.corp', { resolver: async () => [{ address: '10.0.0.5' }], httpRequest: () => { requested = true; throw new Error('no'); } }),
    (err) => err instanceof DraftSourceError && /public web page/.test(err.message),
  );
  assert.strictEqual(requested, false);
});

test('toggleAvatar: switching a writer on stamps activatedAt (it becomes the new-article default); off leaves it', async () => {
  const brandVoiceController = require('../src/controllers/brandVoiceController');
  const doc = { _id: MAYA, active: false, activatedAt: undefined, save: async () => {} };
  const restore = stub(Avatar, 'findOne', async () => doc);
  try {
    const res = mkRes();
    await brandVoiceController.toggleAvatar({ workspace: { _id: WS }, params: { avatarId: MAYA }, body: { active: true } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(doc.active, true);
    assert.ok(doc.activatedAt instanceof Date);
    const at = doc.activatedAt;
    // Already on: no new stamp. Off: the stamp stays (the writer is skipped as off).
    await brandVoiceController.toggleAvatar({ workspace: { _id: WS }, params: { avatarId: MAYA }, body: { active: true } }, mkRes());
    assert.strictEqual(doc.activatedAt, at);
    await brandVoiceController.toggleAvatar({ workspace: { _id: WS }, params: { avatarId: MAYA }, body: { active: false } }, mkRes());
    assert.strictEqual(doc.active, false);
    assert.strictEqual(doc.activatedAt, at);
  } finally { restore(); }
});
