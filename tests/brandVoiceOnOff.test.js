'use strict';
/**
 * Brand Voice QA round 3 (M7 and the two-tabs check), through the controller
 * with an in-memory BrandVoice model: a voice can be turned off; a save never
 * turns back on a voice someone switched off; deleting the voice in use
 * passes the role on only to a chosen voice nobody switched off; a stale tab
 * gets 409; a duplicate past the plan limit gets 403 QUOTA_EXCEEDED.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

// No B2 in tests: the archival upload is best effort and must not reach the network.
const storagePath = require.resolve(path.join(__dirname, '../src/services/imageStorage'));
require.cache[storagePath] = {
  id: storagePath,
  filename: storagePath,
  loaded: true,
  exports: {
    uploadBuffer: async () => { throw new Error('B2 not configured (test stub)'); },
    uploadImage: async () => '',
    deleteObject: async () => {},
    deleteAllWithPrefix: async () => 0,
  },
};

const BrandVoice = require('../src/models/BrandVoice');
const tierService = require('../src/services/tierService');
const controller = require('../src/controllers/brandVoiceController');

/* ── In-memory model ─────────────────────────────────────────────────── */

let store = [];
let nextId = 1;
const id = () => String(nextId++).padStart(24, '0');

function matches(doc, filter) {
  return Object.entries(filter || {}).every(([k, cond]) => {
    if (k === '$or') return cond.some((f) => matches(doc, f));
    const v = doc[k];
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
      if ('$ne' in cond) return String(v) !== String(cond.$ne) && v !== cond.$ne;
      if ('$in' in cond) return cond.$in.some((x) => (x === null ? v === null || v === undefined : v === x));
      if ('$lt' in cond) return v < cond.$lt;
      if ('$gt' in cond) return v > cond.$gt;
      return false;
    }
    if (cond === null) return v === null || v === undefined;
    if (cond instanceof Date) return v instanceof Date && v.getTime() === cond.getTime();
    return String(v) === String(cond);
  });
}

function hydrate(raw) {
  const doc = { ...raw };
  Object.defineProperties(doc, {
    save: { value: async () => { const i = store.findIndex((d) => d._id === doc._id); store[i] = { ...plain(doc), updatedAt: new Date() }; Object.assign(doc, { updatedAt: store[i].updatedAt }); return doc; } },
    markModified: { value: () => {} },
    deleteOne: { value: async () => { store = store.filter((d) => d._id !== doc._id); } },
    toObject: { value: () => plain(doc) },
  });
  return doc;
}
function plain(doc) {
  const out = {};
  for (const k of Object.keys(doc)) out[k] = doc[k];
  return out;
}
function query(result) {
  const p = Promise.resolve(result ? hydrate(result) : null);
  p.lean = async () => (result ? { ...result } : null);
  p.select = () => ({ lean: async () => (result ? { ...result } : null) });
  return p;
}

function installModel() {
  BrandVoice.findOne = (filter) => query(store.find((d) => matches(d, filter)) || null);
  BrandVoice.find = (filter) => {
    const rows = () => store.filter((d) => matches(d, filter)).map((d) => ({ ...d }));
    return {
      sort: () => ({ lean: async () => rows().sort((a, b) => a.createdAt - b.createdAt) }),
      select: () => ({ lean: async () => rows() }),
    };
  };
  BrandVoice.countDocuments = async (filter) => store.filter((d) => matches(d, filter)).length;
  BrandVoice.updateMany = async (filter, update) => {
    for (const d of store) if (matches(d, filter)) Object.assign(d, update.$set);
    return {};
  };
  BrandVoice.updateOne = async (filter, update) => {
    const d = store.find((x) => matches(x, filter));
    if (d) Object.assign(d, update.$set);
    return { modifiedCount: d ? 1 : 0 };
  };
  BrandVoice.findOneAndUpdate = async (filter, update) => {
    const d = store.find((x) => matches(x, filter));
    if (!d) return null;
    Object.assign(d, update.$set, { updatedAt: new Date() });
    return hydrate(d);
  };
  BrandVoice.create = async (data) => {
    const d = { _id: id(), createdAt: new Date(), updatedAt: new Date(), revision: 0, switchedOffAt: null, chosenAt: null, locked: false, ...data };
    store.push(d);
    return hydrate(d);
  };
}

const WS = { _id: 'ws1' };
const SETTINGS = { formality: 60, warmth: 70, humor: 25, technicality: 40, perspective: 'we', sentenceStyle: 'mixed', formattingHabits: [], useWords: [], avoidWords: [] };

function seed(fields) {
  const d = { _id: id(), workspace: 'ws1', name: 'Voice', active: false, chosenAt: null, switchedOffAt: null, revision: 0, locked: false, settings: { ...SETTINGS }, imageStyle: '', createdAt: new Date(Date.now() - 1000 * (10 - store.length)), updatedAt: new Date(), ...fields };
  store.push(d);
  return d;
}

function res() {
  const r = { statusCode: 200, body: null, headersSent: false };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; r.headersSent = true; return r; };
  r.set = () => r;
  return r;
}
const req = (params, body = {}, workspace = WS) => ({ params, body, workspace, user: { userId: 'u1' }, query: {} });

test.beforeEach(() => {
  store = [];
  installModel();
});

/* ── Toggle: on and off ──────────────────────────────────────────────── */

test('toggle { active: false } turns the voice off, records switchedOffAt, and leaves no voice in use', async () => {
  const v = seed({ name: 'Sales', active: true, chosenAt: new Date() });
  const r = res();
  await controller.toggleBrandVoice(req({ brandVoiceId: v._id }, { active: false }), r);
  assert.strictEqual(r.statusCode, 200);
  assert.strictEqual(r.body.brandVoice.active, false);
  assert.ok(store[0].switchedOffAt instanceof Date);
  assert.strictEqual(r.body.activeVoiceId, null);
});

test('toggle with no body still turns the voice on (older callers), clears switchedOffAt and turns the others off', async () => {
  const a = seed({ name: 'A', active: true, chosenAt: new Date() });
  const b = seed({ name: 'B', switchedOffAt: new Date() });
  const r = res();
  await controller.toggleBrandVoice(req({ brandVoiceId: b._id }, {}), r);
  assert.strictEqual(r.body.brandVoice.active, true);
  assert.strictEqual(store.find((d) => d._id === b._id).switchedOffAt, null);
  assert.strictEqual(store.find((d) => d._id === a._id).active, false);
  assert.strictEqual(r.body.activeVoiceId, b._id);
});

test('toggle refuses an active value that is not true or false', async () => {
  const v = seed({});
  const r = res();
  await controller.toggleBrandVoice(req({ brandVoiceId: v._id }, { active: 'off' }), r);
  assert.strictEqual(r.statusCode, 400);
});

/* ── Save: never turns a switched-off voice back on ──────────────────── */

test('saving a voice someone switched off keeps it off, even with no voice in use', async () => {
  const v = seed({ name: 'Sales', switchedOffAt: new Date(), chosenAt: new Date() });
  const r = res();
  await controller.saveBrandVoice(req({ brandVoiceId: v._id }, { name: 'Sales 2', settings: SETTINGS, imageStyle: '', baseRevision: 0 }), r);
  assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.brandVoice.active, false);
  assert.strictEqual(r.body.brandVoice.name, 'Sales 2');
  assert.strictEqual(r.body.brandVoice.revision, 1);
});

test('UX issue 4: a first save of a voice that is off keeps it off, even with no voice in use', async () => {
  const v = seed({ name: 'Fresh' });
  const r = res();
  await controller.saveBrandVoice(req({ brandVoiceId: v._id }, { name: 'Fresh', settings: SETTINGS, imageStyle: '' }), r);
  assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.brandVoice.active, false);
  assert.strictEqual(store[0].active, false);
  assert.ok(store[0].chosenAt instanceof Date, 'a save still records the choice');
});

test('UX issue 4: saving a voice that is on keeps it on, and never touches the other voices', async () => {
  const on = seed({ name: 'On', active: true, chosenAt: new Date() });
  const off = seed({ name: 'Off', chosenAt: new Date() });
  const r = res();
  await controller.saveBrandVoice(req({ brandVoiceId: on._id }, { name: 'On', settings: SETTINGS, imageStyle: '' }), r);
  assert.strictEqual(r.body.brandVoice.active, true);
  const r2 = res();
  await controller.saveBrandVoice(req({ brandVoiceId: off._id }, { name: 'Off', settings: SETTINGS, imageStyle: '' }), r2);
  assert.strictEqual(r2.body.brandVoice.active, false);
  assert.deepStrictEqual(store.filter((d) => d.active).map((d) => d.name), ['On']);
});

test('UX issue 4: a save ignores an active value in the body', async () => {
  const v = seed({ name: 'Quiet' });
  const r = res();
  await controller.saveBrandVoice(req({ brandVoiceId: v._id }, { name: 'Quiet', settings: SETTINGS, imageStyle: '', active: true }), r);
  assert.strictEqual(r.body.brandVoice.active, false);
});

test('a stale tab gets 409 VOICE_CHANGED with the stored copy, and nothing is written', async () => {
  const v = seed({ name: 'Renamed elsewhere', revision: 3 });
  const r = res();
  await controller.saveBrandVoice(req({ brandVoiceId: v._id }, { name: 'Old name', settings: SETTINGS, imageStyle: '', baseRevision: 2 }), r);
  assert.strictEqual(r.statusCode, 409);
  assert.strictEqual(r.body.code, 'VOICE_CHANGED');
  assert.strictEqual(r.body.brandVoice.name, 'Renamed elsewhere');
  assert.strictEqual(store[0].name, 'Renamed elsewhere');
  // Overwrite: the same save with the stored revision goes through.
  const r2 = res();
  await controller.saveBrandVoice(req({ brandVoiceId: v._id }, { name: 'Old name', settings: SETTINGS, imageStyle: '', baseRevision: 3 }), r2);
  assert.strictEqual(r2.statusCode, 200);
  assert.strictEqual(store[0].name, 'Old name');
  assert.strictEqual(store[0].revision, 4);
});

/* ── Delete: who takes over ──────────────────────────────────────────── */

test('deleting the voice in use passes it to the oldest chosen voice nobody switched off, and says which', async () => {
  const inUse = seed({ name: 'In use', active: true, chosenAt: new Date() });
  seed({ name: 'Switched off', chosenAt: new Date(), switchedOffAt: new Date() });
  const next = seed({ name: 'Next', chosenAt: new Date() });
  const r = res();
  await controller.deleteBrandVoice(req({ brandVoiceId: inUse._id }), r);
  assert.strictEqual(r.statusCode, 200);
  assert.strictEqual(r.body.wasActive, true);
  assert.deepStrictEqual(r.body.activeVoice, { _id: next._id, name: 'Next' });
  assert.strictEqual(store.find((d) => d._id === next._id).active, true);
});

test('deleting the voice in use with only a switched-off voice left leaves none in use', async () => {
  const inUse = seed({ name: 'In use', active: true, chosenAt: new Date() });
  seed({ name: 'Switched off', chosenAt: new Date(), switchedOffAt: new Date() });
  const r = res();
  await controller.deleteBrandVoice(req({ brandVoiceId: inUse._id }), r);
  assert.strictEqual(r.body.activeVoice, null);
  assert.ok(store.every((d) => !d.active));
});

/* ── Duplicate ───────────────────────────────────────────────────────── */

test('duplicate copies the settings, starts off, and is named "(copy)"', async () => {
  const v = seed({ name: 'Sales', active: true, chosenAt: new Date(), imageStyle: 'editorial', settings: { ...SETTINGS, useWords: ['folks'] } });
  const r = res();
  await controller.duplicateBrandVoice(req({ brandVoiceId: v._id }), r);
  assert.strictEqual(r.statusCode, 201);
  assert.strictEqual(r.body.brandVoice.name, 'Sales (copy)');
  assert.strictEqual(r.body.brandVoice.active, false);
  assert.strictEqual(r.body.brandVoice.imageStyle, 'editorial');
  assert.deepStrictEqual(r.body.brandVoice.settings.useWords, ['folks']);
});

test('duplicate past the plan limit answers 403 QUOTA_EXCEEDED with the limit', async () => {
  const realConfig = tierService.getOrgTierConfig;
  tierService.getOrgTierConfig = async () => ({ tier: 'free', config: { maxBrandVoices: 1, displayName: 'Free' } });
  try {
    const v = seed({ name: 'Only' });
    const r = res();
    await controller.duplicateBrandVoice(req({ brandVoiceId: v._id }, {}, { _id: 'ws1', organizationId: 'org1' }), r);
    assert.strictEqual(r.statusCode, 403);
    assert.strictEqual(r.body.code, 'QUOTA_EXCEEDED');
    assert.match(r.body.error, /allows 1 custom voice per workspace/);
    assert.strictEqual(store.length, 1);
  } finally {
    tierService.getOrgTierConfig = realConfig;
  }
});

/* ── UX pass (integration): one Default per workspace ───────────────── */

test('two first visits at once create one Default voice, not two', async () => {
  const r1 = res();
  const r2 = res();
  await Promise.all([
    controller.getBrandVoice(req({}), r1),
    controller.getBrandVoice(req({}), r2),
  ]);
  assert.strictEqual(r1.statusCode, 200);
  assert.strictEqual(r2.statusCode, 200);
  assert.strictEqual(store.filter((d) => d.workspace === 'ws1').length, 1);
  assert.strictEqual(String(r1.body.brandVoice._id), String(r2.body.brandVoice._id));
  assert.strictEqual(store[0].active, false);
});

test('the list and the page voice read at once still make one Default', async () => {
  const r1 = res();
  const r2 = res();
  await Promise.all([
    controller.listBrandVoices(req({}), r1),
    controller.getBrandVoice(req({}), r2),
  ]);
  assert.strictEqual(store.filter((d) => d.workspace === 'ws1').length, 1);
  assert.strictEqual(r1.body.voices.length, 1);
});
