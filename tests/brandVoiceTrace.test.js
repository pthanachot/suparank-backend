'use strict';
/**
 * Brand Voice QA round 3, the independent trace (D1, D5 to D9, D13, N1, N2,
 * N5), through the controller with in-memory BrandVoice and Avatar models,
 * a stubbed engine (global fetch) and stubbed billing. No network, no DB.
 *
 *  - D1: a contraction or "let's" in Never use bans only itself; a base
 *    pronoun bans its family (contractions too); nothing is expanded into the
 *    voice's own person, in the check, the repair and the prompts.
 *  - D5: the avatar two-tabs check is part of the write (409, never 500).
 *  - D6: a copy nobody chose never takes over when the voice in use goes.
 *  - D7: a copy of a voice with clashing lists keeps all but the clash.
 *  - D9: the draft reserves its slot first, keeps it for a page fetch, never
 *    charges a client that left, and reads the count before charging.
 *  - D13: racing creates, deletes and save/switch keep the invariants.
 *  - N1: "Rewrite samples" forces new samples. N2: the topic's source is
 *    stored. N5: the test prompt asks for every always-use word, once.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { EventEmitter } = require('events');
const mongoose = require('mongoose');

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
const Avatar = require('../src/models/Avatar');
const BrandVoiceTestLog = require('../src/models/BrandVoiceTestLog');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const costLedger = require('../src/services/costLedgerService');
const draftSource = require('../src/services/voiceDraftSource');
const { checkVoiceOutput, findWords, formsOf, buildRepairPrompt } = require('../src/services/voiceOutputCheck');
const { cleanVoiceSettings } = require('../src/services/sessionVoice');
const { generateBrandVoiceMarkdown } = require('../src/services/brandVoiceMarkdown');
const { wasChosen, CHOSEN_AT_SINCE } = require('../src/services/activeBrandVoice');
const controller = require('../src/controllers/brandVoiceController');

const {
  wordListRules, buildTestSystemPrompt, buildPreviewSystemPrompt, keptWithinLimit, planAvatarPreviews,
  generateAvatarPreviews,
} = controller._test;

/* ── In-memory models ────────────────────────────────────────────────── */

let nextId = 1;
const newId = () => String(nextId++).padStart(24, '0');

function matchCond(v, cond) {
  if (cond === null) return v === null || v === undefined;
  if (cond instanceof Date) return v instanceof Date && v.getTime() === cond.getTime();
  if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
    return Object.entries(cond).every(([op, x]) => {
      if (op === '$ne') return x === null ? !(v === null || v === undefined) : String(v) !== String(x);
      if (op === '$in') return x.some((y) => (y === null ? v === null || v === undefined : String(v) === String(y)));
      if (op === '$lte') return v instanceof Date ? v.getTime() <= new Date(x).getTime() : v <= x;
      if (op === '$gte') return v instanceof Date ? v.getTime() >= new Date(x).getTime() : v >= x;
      return false;
    });
  }
  return String(v) === String(cond);
}

function matches(doc, filter) {
  return Object.entries(filter || {}).every(([k, cond]) => {
    if (k === '$or') return cond.some((f) => matches(doc, f));
    return matchCond(doc[k], cond);
  });
}

function makeModel(Model, defaults) {
  // saveError: when set, every hydrated doc's save() throws it (a __v mismatch).
  const state = { store: [], saveError: null };
  const plain = (doc) => {
    const out = {};
    for (const k of Object.keys(doc)) out[k] = doc[k];
    return out;
  };
  const hydrate = (raw) => {
    const doc = { ...raw };
    Object.defineProperties(doc, {
      save: {
        value: async () => {
          if (state.saveError) throw state.saveError;
          const i = state.store.findIndex((d) => d._id === doc._id);
          if (i === -1) throw new mongoose.Error.DocumentNotFoundError({ _id: doc._id });
          state.store[i] = { ...plain(doc), updatedAt: new Date() };
          doc.updatedAt = state.store[i].updatedAt;
          return doc;
        },
      },
      markModified: { value: () => {} },
      deleteOne: { value: async () => { state.store = state.store.filter((d) => d._id !== doc._id); } },
      toObject: { value: () => plain(doc) },
      toJSON: { value: () => plain(doc) },
    });
    return doc;
  };
  const chain = (rows, single) => {
    const out = () => (single ? (rows[0] ? { ...rows[0] } : null) : rows.map((r) => ({ ...r })));
    const c = {
      sort: () => c,
      select: () => c,
      limit: () => c,
      lean: async () => out(),
      then: (ok, bad) => Promise.resolve(single ? (rows[0] ? hydrate(rows[0]) : null) : rows.map(hydrate)).then(ok, bad),
      catch: (bad) => c.then(undefined, bad),
    };
    return c;
  };
  Model.findOne = (filter) => chain(state.store.filter((d) => matches(d, filter)), true);
  Model.find = (filter) => chain(state.store.filter((d) => matches(d, filter)).sort((a, b) => a.createdAt - b.createdAt), false);
  Model.countDocuments = async (filter) => state.store.filter((d) => matches(d, filter)).length;
  Model.updateMany = async (filter, update) => {
    let n = 0;
    for (const d of state.store) if (matches(d, filter)) { Object.assign(d, update.$set); n += 1; }
    return { modifiedCount: n };
  };
  Model.updateOne = async (filter, update) => {
    const d = state.store.find((x) => matches(x, filter));
    if (d) Object.assign(d, update.$set);
    return { modifiedCount: d ? 1 : 0 };
  };
  Model.findOneAndUpdate = async (filter, update) => {
    const d = state.store.find((x) => matches(x, filter));
    if (!d) return null;
    Object.assign(d, update.$set, { updatedAt: new Date() });
    return hydrate(d);
  };
  Model.findOneAndDelete = async (filter) => {
    const d = state.store.find((x) => matches(x, filter));
    if (!d) return null;
    state.store = state.store.filter((x) => x !== d);
    return hydrate(d);
  };
  Model.deleteOne = async (filter) => {
    const before = state.store.length;
    state.store = state.store.filter((d) => !matches(d, filter));
    return { deletedCount: before - state.store.length };
  };
  Model.create = async (data) => {
    const d = { _id: newId(), createdAt: new Date(), updatedAt: new Date(), ...defaults, ...data };
    state.store.push(d);
    return hydrate(d);
  };
  Object.defineProperty(Model, 'collection', {
    configurable: true,
    value: { insertOne: async (doc) => { state.store.push({ ...doc }); return { acknowledged: true }; } },
  });
  return state;
}

const voices = makeModel(BrandVoice, { revision: 0, switchedOffAt: null, chosenAt: null, locked: false, active: false });
const avatars = makeModel(Avatar, { revision: 0, locked: false, active: true, uploads: [] });

const WS = { _id: 'ws1' };
const SETTINGS = { formality: 60, warmth: 70, humor: 25, technicality: 40, perspective: 'we', sentenceStyle: 'mixed', formattingHabits: [], useWords: [], avoidWords: [] };

function seedVoice(fields) {
  const d = {
    _id: newId(), workspace: 'ws1', name: 'Voice', active: false, chosenAt: null, switchedOffAt: null, revision: 0, locked: false,
    settings: { ...SETTINGS }, imageStyle: '', createdAt: new Date(Date.now() - 1000 * (20 - voices.store.length)), updatedAt: new Date(), ...fields,
  };
  voices.store.push(d);
  return d;
}

function seedAvatar(fields) {
  const d = {
    _id: newId(), workspace: 'ws1', name: 'Sarah', revision: 0, locked: false, active: true, uploads: [], traits: [],
    vocabulary: { uses: [], avoids: [] }, toneOverrides: { formality: null, warmth: null, humor: null },
    generatedSample: '', generatedComparison: '', previewsStale: false, previewsGenerating: false,
    previewRegenCount: 0, previewRegenWindowStart: null, createdAt: new Date(), updatedAt: new Date(), ...fields,
  };
  avatars.store.push(d);
  return d;
}

function res() {
  const r = new EventEmitter();
  Object.assign(r, { statusCode: 200, body: undefined, headersSent: false, writableEnded: false, destroyed: false });
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; r.headersSent = true; return r; };
  r.set = () => r;
  return r;
}
const req = (params, body = {}, extra = {}) => ({ params, body, workspace: WS, user: { userId: 'u1' }, query: {}, ...extra });

// Test slots and billing (as brandVoiceTestRepair).
let logs;
let charges;
let failUsage;
const realFetch = global.fetch;
const realTier = tierService.getOrgTierConfig;

test.beforeEach(() => {
  voices.store = [];
  avatars.store = [];
  voices.saveError = null;
  avatars.saveError = null;
  logs = [];
  charges = 0;
  failUsage = false;
  BrandVoiceTestLog.countDocuments = async () => {
    if (failUsage) throw new Error('database read failed');
    return logs.length;
  };
  BrandVoiceTestLog.findOne = () => ({ sort: () => ({ select: () => ({ lean: async () => null }) }) });
  BrandVoiceTestLog.create = async () => { const l = { _id: `log${logs.length + 1}-${Math.random()}` }; logs.push(l); return l; };
  BrandVoiceTestLog.deleteOne = async ({ _id }) => { logs = logs.filter((l) => l._id !== _id); };
  creditService.deductForRequest = async () => { charges += 1; };
  costLedger.recordForWorkspace = () => {};
});

test.afterEach(() => {
  global.fetch = realFetch;
  tierService.getOrgTierConfig = realTier;
});

function sse(texts) {
  const body = texts.map((t) => `data: ${JSON.stringify({ type: 'text_delta', textDelta: t })}\n\n`).join('')
    + `data: ${JSON.stringify({ type: 'usage', usage: { input_tokens: 10, output_tokens: 20 }, model: 'm' })}\n\n`;
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/* ── D1: pronouns in a never-use list ─────────────────────────────────── */

test('D1: a "we" voice that never uses "let\'s" still writes we, our and us', () => {
  const text = "We think our plan suits us. Let's start. We'll finish soon.";
  const check = checkVoiceOutput(text, { perspective: 'we', avoidWords: ["let's"] });
  assert.deepStrictEqual(check.bannedFound.map((b) => [b.word, b.matches]), [["let's", ["Let's"]]]);
  // A contraction never bans the family, whatever the perspective.
  assert.deepStrictEqual(formsOf("let's", { perspective: 'we' }), ["let's"]);
  assert.deepStrictEqual(formsOf("let's"), ["let's"]);
});

test('D1: a "you" voice with "you\'re", and a "they" voice with "they\'re", ban only the contraction', () => {
  const you = checkVoiceOutput("You know your team. You're ready, and yours is next.", { perspective: 'you', avoidWords: ["you're"] });
  assert.deepStrictEqual(you.bannedFound.map((b) => b.matches), [["You're"]]);
  const they = checkVoiceOutput("They plan. Their team ships. They're quick.", { perspective: 'they', avoidWords: ["they're"] });
  assert.deepStrictEqual(they.bannedFound.map((b) => b.matches), [["They're"]]);
});

test('D1: a base pronoun of another person bans its family, contractions included', () => {
  const check = checkVoiceOutput("Your team will love it. You're set. We help.", { perspective: 'we', avoidWords: ['you'] });
  assert.deepStrictEqual(check.bannedFound[0].matches.sort(), ['You\'re', 'Your'].sort());
  // "theirs" is a base pronoun: it bans "they're" in a "we" voice.
  assert.strictEqual(findWords("They're here.", ['theirs'], { perspective: 'we' }).length, 1);
  // With no perspective known (an avatar alone), a base pronoun still bans its family.
  assert.strictEqual(findWords('Your call.', ['you']).length, 1);
});

test('D1: nothing is expanded into the voice\'s own person, even from a base pronoun', () => {
  const check = checkVoiceOutput('We did it ourselves. Our team and us.', { perspective: 'we', avoidWords: ['ourselves'] });
  assert.deepStrictEqual(check.bannedFound.map((b) => b.matches), [['ourselves']]);
});

test('D1: the repair keeps the voice\'s own pronouns and never asks for the third person for a contraction', () => {
  const banned = checkVoiceOutput("We know. Let's go.", { perspective: 'we', avoidWords: ["let's"] }).bannedFound;
  const prompt = buildRepairPrompt('# Guide', banned, { perspective: 'we' });
  assert.match(prompt, /Remove every one of these words or phrases, in every form: "let's"\./);
  assert.doesNotMatch(prompt, /third person/);
  assert.match(prompt, /This voice writes as "we"\. Keep "we", "our" and "us" wherever they fit\. Only "let's" is banned\./);
  assert.doesNotMatch(prompt, /—/);
  // A banned "you" in a "we" voice still gets the reader line and every form.
  const you = checkVoiceOutput('Your plan.', { perspective: 'we', avoidWords: ['you'] }).bannedFound;
  const p2 = buildRepairPrompt('# Guide', you, { perspective: 'we' });
  assert.match(p2, /third person/);
  assert.match(p2, /you're/);
});

test('D1: the preview and test prompts say the same thing', () => {
  const lines = wordListRules({ perspective: 'we', avoidWords: ["let's", 'synergy'] }, { mustUse: false });
  assert.match(lines[0], /^Never use these, in any form \(plurals, verb forms and capitals\): "let's", "synergy"\.$/);
  assert.match(lines[1], /Keep "we", "our" and "us"/);
  const withYou = wordListRules({ perspective: 'we', avoidWords: ['you'] }, { mustUse: false });
  assert.match(withYou[0], /every form of a banned pronoun, such as "your" for "you"/);
  assert.strictEqual(withYou.length, 1);
});

test('D1: the samples (checkAndRepair) store only the contraction as still banned', async () => {
  global.fetch = async () => { throw new Error('engine down'); };
  const out = await controller._test.checkAndRepair({ text: "We planned it. Let's go.", guide: 'g', rules: { perspective: 'we', avoidWords: ["let's"] } });
  assert.deepStrictEqual(out.check.bannedFound.map((b) => b.word), ["let's"]);
});

/* ── N5: the test prompt asks for every always-use word ───────────────── */

test('N5 + round 4 (M5): the test prompt never says "leave it out" and never forces an always-use word in', () => {
  const rules = { perspective: 'you', sentenceStyle: 'mixed', useWords: ['folks'], avoidWords: [] };
  const testPrompt = buildTestSystemPrompt('# G', 'rewrite', rules);
  assert.doesNotMatch(testPrompt, /leave it out/);
  // Round 4: "heads-up" was forced into a client's text.
  assert.doesNotMatch(testPrompt, /at least once/);
  // ce10: optional, at most once each, plain words.
  assert.match(testPrompt, /Always-use words are optional\./);
  assert.match(buildTestSystemPrompt('# G', 'write'), /Never add a sentence, a feature or a claim just to fit one in\./);
  assert.match(buildPreviewSystemPrompt('# G', rules), /If one does not fit, leave it out\./);
});

/* ── D5: the avatar two-tabs check is atomic ──────────────────────────── */

test('D5: two saves from the same revision: one is written, the other gets 409 AVATAR_CHANGED', async () => {
  const a = seedAvatar({ name: 'Sarah' });
  const r1 = res();
  const r2 = res();
  await Promise.all([
    controller.updateAvatar(req({ avatarId: a._id }, { name: 'Tab one', baseRevision: 0 }), r1),
    controller.updateAvatar(req({ avatarId: a._id }, { name: 'Tab two', baseRevision: 0 }), r2),
  ]);
  const codes = [r1.statusCode, r2.statusCode].sort();
  assert.deepStrictEqual(codes, [200, 409]);
  const loser = r1.statusCode === 409 ? r1 : r2;
  const winner = r1.statusCode === 200 ? r1 : r2;
  assert.strictEqual(loser.body.code, 'AVATAR_CHANGED');
  assert.strictEqual(loser.body.avatar.name, winner.body.avatar.name);
  assert.strictEqual(avatars.store[0].name, winner.body.avatar.name);
  assert.strictEqual(avatars.store[0].revision, 1);
});

test('D5: a save without baseRevision still can not overwrite a save that landed meanwhile', async () => {
  const a = seedAvatar({ name: 'Sarah' });
  const real = Avatar.findOneAndUpdate;
  Avatar.findOneAndUpdate = async (filter, update, opts) => {
    // Another tab's save lands between this save's read and its write.
    avatars.store[0].revision = 1;
    avatars.store[0].name = 'Other tab';
    Avatar.findOneAndUpdate = real;
    return real(filter, update, opts);
  };
  const r = res();
  await controller.updateAvatar(req({ avatarId: a._id }, { name: 'Mine' }), r);
  assert.strictEqual(r.statusCode, 409);
  assert.strictEqual(r.body.avatar.name, 'Other tab');
  assert.strictEqual(avatars.store[0].name, 'Other tab');
});

test('D5: a Mongoose VersionError is a 409, never a 500', async () => {
  const a = seedAvatar({ name: 'Sarah' });
  const real = Avatar.findOneAndUpdate;
  Avatar.findOneAndUpdate = async () => { throw new mongoose.Error.VersionError({ _doc: { _id: a._id } }, 1, ['uploads']); };
  try {
    const r = res();
    await controller.updateAvatar(req({ avatarId: a._id }, { name: 'Mine', baseRevision: 0 }), r);
    assert.strictEqual(r.statusCode, 409);
    assert.strictEqual(r.body.code, 'AVATAR_CHANGED');
  } finally {
    Avatar.findOneAndUpdate = real;
  }
  // Every other avatar route answers a VersionError with 409 too.
  const realFind = Avatar.findOne;
  Avatar.findOne = () => ({ then: (ok) => Promise.resolve({ active: true, save: async () => { throw new mongoose.Error.VersionError({ _doc: { _id: a._id } }, 1, []); } }).then(ok) });
  try {
    const r = res();
    await controller.toggleAvatar(req({ avatarId: a._id }), r);
    assert.strictEqual(r.statusCode, 409);
    assert.strictEqual(r.body.code, 'AVATAR_CHANGED');
  } finally {
    Avatar.findOne = realFind;
  }
});

/* ── D6: who takes over when the voice in use is deleted ──────────────── */

test('D6: a copy nobody saved or turned on never takes over', async () => {
  const inUse = seedVoice({ name: 'Sales', active: true, chosenAt: new Date(), settings: { ...SETTINGS, useWords: ['folks'] } });
  const r = res();
  await controller.duplicateBrandVoice(req({ brandVoiceId: inUse._id }), r);
  assert.strictEqual(r.statusCode, 201);
  const copyId = r.body.brandVoice._id;
  const del = res();
  await controller.deleteBrandVoice(req({ brandVoiceId: inUse._id }), del);
  assert.strictEqual(del.statusCode, 200);
  assert.strictEqual(del.body.wasActive, true);
  assert.strictEqual(del.body.activeVoice, null);
  assert.strictEqual(voices.store.find((v) => v._id === copyId).active, false);
});

test('D6: a customized voice from before chosenAt existed still takes over; a newer one needs chosenAt', () => {
  const custom = { ...SETTINGS, useWords: ['folks'] };
  assert.strictEqual(wasChosen({ settings: custom, createdAt: new Date('2026-11-01T00:00:00Z') }), true);
  assert.strictEqual(wasChosen({ settings: custom, createdAt: new Date(CHOSEN_AT_SINCE.getTime() + 1000) }), false);
  assert.strictEqual(wasChosen({ settings: custom, createdAt: new Date(), chosenAt: new Date() }), true);
  assert.strictEqual(wasChosen({ settings: custom }), true); // no createdAt: an old record
});

test('D6: deleting the voice in use hands it to a legacy chosen voice', async () => {
  const inUse = seedVoice({ name: 'In use', active: true, chosenAt: new Date() });
  const legacy = seedVoice({ name: 'Legacy', createdAt: new Date('2026-10-01T00:00:00Z'), settings: { ...SETTINGS, useWords: ['folks'] } });
  const r = res();
  await controller.deleteBrandVoice(req({ brandVoiceId: inUse._id }), r);
  assert.deepStrictEqual(r.body.activeVoice, { _id: legacy._id, name: 'Legacy' });
});

/* ── D7: a copy of a voice whose lists clash ──────────────────────────── */

test('D7: the copy keeps every setting and leaves out only the clashing words', async () => {
  const old = seedVoice({
    name: 'Old',
    settings: { ...SETTINGS, perspective: 'we', formality: 80, useWords: ['folks', 'synergy'], avoidWords: ['our', 'synergy', 'leverage'] },
  });
  const r = res();
  await controller.duplicateBrandVoice(req({ brandVoiceId: old._id }), r);
  assert.strictEqual(r.statusCode, 201);
  const s = r.body.brandVoice.settings;
  assert.strictEqual(s.formality, 80); // not the defaults (35)
  assert.strictEqual(s.perspective, 'we');
  assert.deepStrictEqual(s.useWords, ['folks']);
  assert.deepStrictEqual(s.avoidWords, ['synergy', 'leverage']);
  assert.deepStrictEqual(r.body.leftOut, ['synergy', 'our']);
  // The same cleaning the editor's AI applies (sessionVoice).
  assert.deepStrictEqual(cleanVoiceSettings(old.settings).leftOut, ['synergy', 'our']);
});

/* ── Tracer fix 1: a switched-off voice never blocks a writer's lists ── */

test('Tracer 1: a switched-off fallback voice warns but never blocks; a voice switched on blocks and is named', async () => {
  const sales = seedVoice({ name: 'Sales', active: false, chosenAt: new Date(), settings: { ...SETTINGS, perspective: 'you' } });
  const a = seedAvatar({ name: 'Dana', role: 'Coach' });
  const off = res();
  await controller.updateAvatar(req({ avatarId: a._id }, { vocabulary: { uses: [], avoids: ['you', 'your'] } }), off);
  assert.strictEqual(off.statusCode, 200, JSON.stringify(off.body));
  // The untouched auto-created Default is nobody's voice: no block either.
  voices.store = [];
  seedVoice({ name: 'Default', active: false, chosenAt: null, createdAt: new Date(), settings: { formality: 35, warmth: 70, humor: 25, technicality: 40, perspective: 'you', sentenceStyle: 'mixed', formattingHabits: ['questions-as-headings', 'short-paragraphs', 'no-intro-filler'], useWords: [], avoidWords: [] } });
  const dflt = res();
  await controller.updateAvatar(req({ avatarId: a._id }, { vocabulary: { uses: [], avoids: ['you'] } }), dflt);
  assert.strictEqual(dflt.statusCode, 200, JSON.stringify(dflt.body));
  // Verifier fix: fails if the untouched Default were used as the avatar's voice.
  assert.strictEqual(await require('../src/services/activeBrandVoice').findAvatarVoice('ws1'), null);
  // Switched on: the rule is enforced, and the message names the voice.
  voices.store = [];
  seedVoice({ ...sales, active: true });
  const on = res();
  await controller.updateAvatar(req({ avatarId: a._id }, { vocabulary: { uses: [], avoids: ['your'] } }), on);
  assert.strictEqual(on.statusCode, 400);
  assert.match(on.body.error, /The brand voice "Sales" writes as "you"\./);
  assert.doesNotMatch(on.body.error, /active brand voice/);
});

test('Tracer 8: the avatar switch sets the state it is sent; no body still flips', async () => {
  const a = seedAvatar({ name: 'Dana', active: true });
  const keep = res();
  await controller.toggleAvatar(req({ avatarId: a._id }, { active: true }), keep);
  assert.strictEqual(keep.statusCode, 200);
  assert.strictEqual(avatars.store.find((x) => x._id === a._id).active, true, 'a stale tab asking for "on" never flips it off');
  const off = res();
  await controller.toggleAvatar(req({ avatarId: a._id }, { active: false }), off);
  assert.strictEqual(avatars.store.find((x) => x._id === a._id).active, false);
  const flip = res();
  await controller.toggleAvatar(req({ avatarId: a._id }, {}), flip);
  assert.strictEqual(avatars.store.find((x) => x._id === a._id).active, true);
});

/* ── D9: the draft's slot, charge and client ──────────────────────────── */

const DRAFT_JSON = JSON.stringify({ formality: 30, warmth: 80, humor: 40, technicality: 20, perspective: 'we', sentenceStyle: 'short', useWords: ['folks'], summary: 'Friendly — and short.' });
const LONG = Array.from({ length: 80 }, (_, i) => (i === 3 ? 'folks' : `word${i}`)).join(' ');
const draftCtx = { creditContext: { deductionEnabled: true, estimatedCredits: 2 } };

test('D9a: when the count can not be read the draft is not charged (the model ran: the slot stays)', async () => {
  global.fetch = async () => { failUsage = true; return sse([DRAFT_JSON]); };
  const r = res();
  await controller.draftVoiceFromSource(req({}, { text: LONG }, draftCtx), r);
  assert.strictEqual(r.statusCode, 500);
  assert.strictEqual(charges, 0);
  failUsage = false;
  assert.strictEqual(logs.length, 1);
});

test('D9b: a draft whose browser left while the model ran is never charged, sends nothing, and keeps its slot', async () => {
  const r = res();
  let signalStopped = false;
  global.fetch = async (url, opts) => {
    // The page went away while the model ran: the response closes.
    r.destroyed = true;
    r.emit('close');
    signalStopped = opts.signal.aborted;
    throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  };
  await controller.draftVoiceFromSource(req({}, { text: LONG }, draftCtx), r);
  assert.ok(signalStopped, 'the model call is stopped');
  assert.strictEqual(charges, 0);
  assert.strictEqual(r.body, undefined);
  assert.strictEqual(logs.length, 1); // the call was made: it counts
});

test('D9b (retrace): a client that left before the model call gives the slot back, and no model runs', async () => {
  const r = res();
  let modelCalls = 0;
  global.fetch = async () => { modelCalls += 1; return sse([DRAFT_JSON]); };
  const realCreate = BrandVoiceTestLog.create;
  BrandVoiceTestLog.create = async (doc) => {
    const out = await realCreate(doc);
    // The page goes away while the slot is taken.
    r.destroyed = true;
    r.emit('close');
    return out;
  };
  try {
    await controller.draftVoiceFromSource(req({}, { text: LONG }, draftCtx), r);
  } finally {
    BrandVoiceTestLog.create = realCreate;
  }
  assert.strictEqual(modelCalls, 0);
  assert.strictEqual(charges, 0);
  assert.strictEqual(r.body, undefined);
  assert.strictEqual(logs.length, 0);
});

test('D9c: the slot is reserved before the page is fetched', async () => {
  logs = Array.from({ length: 10 }, (_, i) => ({ _id: `old${i}` }));
  const realFetchPage = draftSource.fetchReadableText;
  let fetched = 0;
  draftSource.fetchReadableText = async () => { fetched += 1; return { host: 'example.com', title: 'T', text: LONG }; };
  try {
    const r = res();
    await controller.draftVoiceFromSource(req({}, { url: 'https://example.com/' }, draftCtx), r);
    assert.strictEqual(r.statusCode, 429);
    assert.strictEqual(fetched, 0);
  } finally {
    draftSource.fetchReadableText = realFetchPage;
  }
});

test('Round 4 (reverses D9c): a refused page gives its test back, is not charged, and reports the count', async () => {
  const realFetchPage = draftSource.fetchReadableText;
  controller._test.draftFetches.clear();
  try {
    // Refused before any request (localhost, a blocked or unknown address).
    draftSource.fetchReadableText = async () => { throw new draftSource.DraftSourceError('That address can’t be read. Use a public web page.'); };
    const blocked = res();
    await controller.draftVoiceFromSource(req({}, { url: 'http://localhost:3000/' }, draftCtx), blocked);
    assert.strictEqual(blocked.statusCode, 400);
    assert.strictEqual(blocked.body.remaining, 10);
    assert.strictEqual(logs.length, 0);
    // Fetched, but too little text: the slot goes back too.
    draftSource.fetchReadableText = async (url, deps) => {
      deps.onRequest?.();
      throw new draftSource.DraftSourceError('That page has too little text to learn from. Try an article or an About page.', { fetched: true });
    };
    const thin = res();
    await controller.draftVoiceFromSource(req({}, { url: 'https://example.com/' }, draftCtx), thin);
    assert.strictEqual(thin.statusCode, 400);
    assert.match(thin.body.error, /too little text/);
    assert.strictEqual(thin.body.remaining, 10);
    assert.strictEqual(logs.length, 0);
    assert.strictEqual(charges, 0);
  } finally {
    draftSource.fetchReadableText = realFetchPage;
    controller._test.draftFetches.clear();
  }
});

test('Verifier H: parallel drafts never overshoot the 20 page fetches an hour', async () => {
  const realFetchPage = draftSource.fetchReadableText;
  controller._test.draftFetches.clear();
  let fetched = 0;
  draftSource.fetchReadableText = async () => {
    fetched += 1;
    throw new draftSource.DraftSourceError(draftSource.LOAD_FAILED, { fetched: true });
  };
  // Each person has their own test slots: only the page limit can refuse.
  BrandVoiceTestLog.countDocuments = async () => 0;
  try {
    // 25 people of one workspace at once (each with their own test slots).
    await Promise.all(Array.from({ length: 25 }, (_, i) => controller.draftVoiceFromSource(
      req({}, { url: `https://example.com/${i}` }, { ...draftCtx, user: { userId: `p${i}` } }), res())));
    assert.strictEqual(fetched, 20);
  } finally {
    draftSource.fetchReadableText = realFetchPage;
    controller._test.draftFetches.clear();
  }
});

test('Tracer 9: addresses refused before any request (DNS) count toward the page limit too', async () => {
  const realFetchPage = draftSource.fetchReadableText;
  controller._test.draftFetches.clear();
  let attempts = 0;
  draftSource.fetchReadableText = async () => {
    attempts += 1;
    throw new draftSource.DraftSourceError('Could not load that page. Check the address and try again.', { fetched: false });
  };
  try {
    for (let i = 0; i < controller._test.DRAFT_FETCH_LIMIT; i += 1) {
      await controller.draftVoiceFromSource(req({}, { url: `https://internal-${i}.example/` }, draftCtx), res());
    }
    assert.strictEqual(attempts, 20);
    const over = res();
    await controller.draftVoiceFromSource(req({}, { url: 'https://internal-x.example/' }, draftCtx), over);
    assert.strictEqual(over.statusCode, 429);
    assert.strictEqual(attempts, 20, 'no DNS lookup past the limit');
    assert.strictEqual(logs.length, 0);
  } finally {
    draftSource.fetchReadableText = realFetchPage;
    controller._test.draftFetches.clear();
  }
});

test('Round 4: page fetches for drafts are held to 20 per workspace per hour (429, no slot, no fetch)', async () => {
  const realFetchPage = draftSource.fetchReadableText;
  controller._test.draftFetches.clear();
  let fetched = 0;
  draftSource.fetchReadableText = async (url, deps) => {
    fetched += 1;
    deps.onRequest?.();
    throw new draftSource.DraftSourceError(draftSource.LOAD_FAILED, { fetched: true });
  };
  try {
    for (let i = 0; i < controller._test.DRAFT_FETCH_LIMIT; i += 1) {
      await controller.draftVoiceFromSource(req({}, { url: 'https://example.com/' }, draftCtx), res());
    }
    assert.strictEqual(fetched, 20);
    assert.strictEqual(logs.length, 0);
    const over = res();
    const headers = {};
    over.set = (k, v) => { headers[k] = v; return over; };
    const creates = [];
    const realCreate = BrandVoiceTestLog.create;
    BrandVoiceTestLog.create = async (doc) => { creates.push(doc); return realCreate(doc); };
    try {
      await controller.draftVoiceFromSource(req({}, { url: 'https://example.com/' }, draftCtx), over);
    } finally {
      BrandVoiceTestLog.create = realCreate;
    }
    assert.strictEqual(over.statusCode, 429);
    assert.strictEqual(over.body.code, 'DRAFT_FETCH_LIMIT');
    // Tracer fix: refused before a slot is taken; Retry-After is the time left.
    assert.strictEqual(creates.length, 0);
    const retry = Number(headers['Retry-After']);
    assert.ok(retry > 3500 && retry <= 3600, String(retry));
    assert.match(over.body.error, /20 web pages an hour/);
    assert.doesNotMatch(over.body.error, /—/);
    assert.strictEqual(fetched, 20);
    assert.strictEqual(logs.length, 0);
    // Pasted text keeps its own rules: not held by the page limit.
    global.fetch = async () => sse([DRAFT_JSON]);
    const pasted = res();
    await controller.draftVoiceFromSource(req({}, { text: LONG }, draftCtx), pasted);
    assert.strictEqual(pasted.statusCode, 200);
    // Another workspace has its own count.
    const other = res();
    await controller.draftVoiceFromSource(req({}, { url: 'https://example.com/' }, { ...draftCtx, workspace: { _id: 'ws2' } }), other);
    assert.strictEqual(other.statusCode, 400);
    assert.strictEqual(fetched, 21);
  } finally {
    draftSource.fetchReadableText = realFetchPage;
    controller._test.draftFetches.clear();
  }
});

test('D9c: a bad address is refused with no slot taken and no fetch', async () => {
  const r = res();
  await controller.draftVoiceFromSource(req({}, { url: 'not a url' }, draftCtx), r);
  assert.strictEqual(r.statusCode, 400);
  assert.match(r.body.error, /Enter a web address/);
  assert.strictEqual(logs.length, 0);
});

test('D9: an unusable answer keeps the slot for a page and for pasted text; neither is charged', async () => {
  global.fetch = async () => sse(['I cannot help with that.']);
  const realFetchPage = draftSource.fetchReadableText;
  draftSource.fetchReadableText = async () => ({ host: 'example.com', title: 'T', text: LONG });
  try {
    const page = res();
    await controller.draftVoiceFromSource(req({}, { url: 'https://example.com/' }, draftCtx), page);
    assert.strictEqual(page.statusCode, 503);
    assert.strictEqual(page.body.error, 'Could not draft a voice from this page. Nothing was charged. It still counts as one test.');
    assert.strictEqual(logs.length, 1);
    const pasted = res();
    await controller.draftVoiceFromSource(req({}, { text: LONG }, draftCtx), pasted);
    assert.strictEqual(pasted.statusCode, 503);
    assert.strictEqual(pasted.body.error, 'Could not draft a voice from this text. Nothing was charged. It still counts as one test.');
    assert.strictEqual(pasted.body.remaining, 8);
    assert.strictEqual(logs.length, 2);
    assert.strictEqual(charges, 0);
  } finally {
    draftSource.fetchReadableText = realFetchPage;
  }
});

test('D9 (retrace): prose answers can not make free model calls: the window fills and then refuses', async () => {
  let modelCalls = 0;
  global.fetch = async () => { modelCalls += 1; return sse(['Here is a lovely description of this voice in prose.']); };
  for (let i = 0; i < 12; i += 1) {
    await controller.draftVoiceFromSource(req({}, { text: LONG }, draftCtx), res());
  }
  assert.strictEqual(modelCalls, 10);
  assert.strictEqual(logs.length, 10);
  assert.strictEqual(charges, 0);
  const refused = res();
  await controller.draftVoiceFromSource(req({}, { text: LONG }, draftCtx), refused);
  assert.strictEqual(refused.statusCode, 429);
});

test('D9 (retrace): an engine that fails (throws or answers non-OK) gives a pasted draft its slot back', async () => {
  global.fetch = async () => new Response('upstream down', { status: 500 });
  const r1 = res();
  await controller.draftVoiceFromSource(req({}, { text: LONG }, draftCtx), r1);
  assert.strictEqual(r1.statusCode, 503);
  assert.strictEqual(r1.body.error, 'Could not draft a voice from this text. Nothing was charged. Please try again.');
  assert.strictEqual(logs.length, 0);
  global.fetch = async () => { throw new Error('connect ECONNREFUSED'); };
  const r2 = res();
  await controller.draftVoiceFromSource(req({}, { text: LONG }, draftCtx), r2);
  assert.strictEqual(r2.statusCode, 503);
  assert.strictEqual(logs.length, 0);
  assert.strictEqual(charges, 0);
});

test('D9: a good draft is charged once and returns the settings, the count and a clean summary', async () => {
  global.fetch = async () => sse([DRAFT_JSON]);
  const r = res();
  await controller.draftVoiceFromSource(req({}, { text: LONG }, draftCtx), r);
  assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
  assert.strictEqual(charges, 1);
  assert.strictEqual(logs.length, 1);
  // Round 4 (M10): measured from the text, not the model's "we" and "short".
  // LONG has no pronoun: "they". One sentence of 80 words: 'detailed'.
  // "folks" appears once: not repeated, so not kept.
  assert.strictEqual(r.body.settings.perspective, 'they');
  assert.strictEqual(r.body.settings.sentenceStyle, 'detailed');
  assert.deepStrictEqual(r.body.settings.useWords, []);
  assert.deepStrictEqual(r.body.settings.avoidWords, []);
  assert.strictEqual(r.body.detected.perspective, 'they');
  assert.strictEqual(r.body.summary, 'Friendly, and short.');
  assert.strictEqual(r.body.quota.remaining, 9);
});

/* ── D13: races ───────────────────────────────────────────────────────── */

test('D13: two copies made at once at limit - 1: one is kept, the other gets 403', async () => {
  tierService.getOrgTierConfig = async () => ({ tier: 'pro', config: { maxBrandVoices: 2, displayName: 'Pro' } });
  const v = seedVoice({ name: 'Sales' });
  const r1 = res();
  const r2 = res();
  const ws = { _id: 'ws1', organizationId: 'org1' };
  await Promise.all([
    controller.duplicateBrandVoice(req({ brandVoiceId: v._id }, {}, { workspace: ws }), r1),
    controller.duplicateBrandVoice(req({ brandVoiceId: v._id }, {}, { workspace: ws }), r2),
  ]);
  assert.deepStrictEqual([r1.statusCode, r2.statusCode].sort(), [201, 403]);
  assert.strictEqual(voices.store.length, 2);
  assert.strictEqual((r1.statusCode === 403 ? r1 : r2).body.code, 'QUOTA_EXCEEDED');
});

test('D13: keptWithinLimit removes only the records past the limit', async () => {
  seedVoice({ name: 'A' });
  const b = seedVoice({ name: 'B' });
  const c = seedVoice({ name: 'C' });
  assert.strictEqual(await keptWithinLimit(BrandVoice, 'ws1', b, 2), true);
  assert.strictEqual(await keptWithinLimit(BrandVoice, 'ws1', c, 2), false);
  assert.deepStrictEqual(voices.store.map((v) => v.name), ['A', 'B']);
  assert.strictEqual(await keptWithinLimit(BrandVoice, 'ws1', c, null), true);
});

test('D13: two tabs deleting the last two voices leave at least one', async () => {
  const a = seedVoice({ name: 'A', active: true, chosenAt: new Date() });
  const b = seedVoice({ name: 'B', chosenAt: new Date() });
  const r1 = res();
  const r2 = res();
  await Promise.all([
    controller.deleteBrandVoice(req({ brandVoiceId: a._id }), r1),
    controller.deleteBrandVoice(req({ brandVoiceId: b._id }), r2),
  ]);
  assert.ok(voices.store.length >= 1);
  assert.ok([r1, r2].filter((r) => r.statusCode === 200).length <= 1);
  for (const r of [r1, r2]) if (r.statusCode !== 200) assert.match(r.body.error, /last brand voice/);
});

test('D13: a take-over after a delete steps back for a voice switched on meanwhile', async () => {
  const inUse = seedVoice({ name: 'In use', active: true, chosenAt: new Date() });
  seedVoice({ name: 'Next', chosenAt: new Date() });
  const switched = seedVoice({ name: 'Switched', chosenAt: new Date() });
  const real = BrandVoice.updateOne;
  let first = true;
  BrandVoice.updateOne = async (filter, update) => {
    const out = await real(filter, update);
    if (first) {
      first = false;
      // Another tab turns "Switched" on right after the take-over's write.
      Object.assign(voices.store.find((v) => v._id === switched._id), { active: true, chosenAt: new Date() });
    }
    return out;
  };
  try {
    const r = res();
    await controller.deleteBrandVoice(req({ brandVoiceId: inUse._id }), r);
    assert.strictEqual(r.statusCode, 200);
    assert.deepStrictEqual(r.body.activeVoice, { _id: switched._id, name: 'Switched' });
    assert.deepStrictEqual(voices.store.filter((v) => v.active).map((v) => v.name), ['Switched']);
  } finally {
    BrandVoice.updateOne = real;
  }
});

test('D13: a first save that lands after another voice was switched on gives way', async () => {
  const fresh = seedVoice({ name: 'Fresh' });
  const other = seedVoice({ name: 'Other', chosenAt: new Date(Date.now() - 60_000) });
  const real = BrandVoice.findOneAndUpdate;
  let first = true;
  BrandVoice.findOneAndUpdate = async (filter, update, opts) => {
    if (first) {
      first = false;
      // The switch of "Other" lands between the save's check and its write.
      for (const v of voices.store) v.active = false;
      Object.assign(voices.store.find((v) => v._id === other._id), { active: true, chosenAt: new Date() });
    }
    return real(filter, update, opts);
  };
  try {
    const r = res();
    await controller.saveBrandVoice(req({ brandVoiceId: fresh._id }, { name: 'Fresh', settings: SETTINGS, imageStyle: '' }), r);
    assert.strictEqual(r.statusCode, 200);
    assert.strictEqual(r.body.brandVoice.active, false);
    assert.deepStrictEqual(voices.store.filter((v) => v.active).map((v) => v.name), ['Other']);
  } finally {
    BrandVoice.findOneAndUpdate = real;
  }
});

test('D13: a switch sweeps again, so a save that landed during it is turned off', async () => {
  const fresh = seedVoice({ name: 'Fresh' });
  const target = seedVoice({ name: 'Target', chosenAt: new Date(Date.now() - 60_000) });
  const real = BrandVoice.updateMany;
  let first = true;
  BrandVoice.updateMany = async (filter, update) => {
    const out = await real(filter, update);
    if (first) {
      first = false;
      // A first save of "Fresh" turns it on right after the switch's first sweep.
      Object.assign(voices.store.find((v) => v._id === fresh._id), { active: true, chosenAt: new Date(Date.now() - 1000) });
    }
    return out;
  };
  try {
    const r = res();
    await controller.toggleBrandVoice(req({ brandVoiceId: target._id }, { active: true }), r);
    assert.strictEqual(r.statusCode, 200);
    assert.deepStrictEqual(voices.store.filter((v) => v.active).map((v) => v.name), ['Target']);
  } finally {
    BrandVoice.updateMany = real;
  }
});

/* ── N1: Rewrite samples ──────────────────────────────────────────────── */

test('N1: "Rewrite samples" writes new samples even when nothing that shapes them changed', () => {
  const avatar = {
    role: 'CMO', generatedSample: 'x', generatedComparison: 'y', previewsStale: false, previewsGenerating: false,
    previewTopic: 'crm', previewRegenCount: 0, previewRegenWindowStart: null, previewSourceHash: '',
  };
  avatar.toObject = () => ({ ...avatar });
  const first = planAvatarPreviews(avatar, null);
  assert.strictEqual(first.status, 'generating');
  avatar.previewSourceHash = first.contextHash;
  assert.strictEqual(planAvatarPreviews(avatar, null).status, 'unchanged');
  assert.strictEqual(planAvatarPreviews(avatar, null, { force: true }).status, 'generating');
  // The hourly limit still holds.
  Object.assign(avatar, { previewRegenCount: 10, previewRegenWindowStart: new Date() });
  assert.strictEqual(planAvatarPreviews(avatar, null, { force: true }).status, 'rate_limited');
});

test('N1: the avatar save takes rewriteSamples and answers "generating"', async () => {
  global.fetch = async () => { throw new Error('engine down'); };
  const a = seedAvatar({ role: 'CMO', generatedSample: 'x', generatedComparison: 'y', previewTopic: 'crm' });
  const plan = planAvatarPreviews({ ...a, toObject: () => ({ ...a }) }, null);
  avatars.store[0].previewSourceHash = plan.contextHash;
  const r = res();
  await controller.updateAvatar(req({ avatarId: a._id }, { role: 'CMO', baseRevision: 0, rewriteSamples: true }), r);
  assert.strictEqual(r.statusCode, 200);
  assert.strictEqual(r.body.previewStatus, 'generating');
});

/* ── N2: the samples' topic says where it came from ───────────────────── */

test('N2: samples on the general topic are stored as such (previewTopicSource "none")', async () => {
  global.fetch = async () => sse(['A plain opening line.']);
  const avatar = { _id: 'a1', workspace: 'ws1', previewRegenCount: 0, previewRegenWindowStart: null };
  const status = await generateAvatarPreviews(avatar, '# Guide', { topic: 'choosing the right tools for a small business', topicSource: 'none' });
  assert.strictEqual(status, 'success');
  assert.strictEqual(avatar.previewTopicSource, 'none');
  assert.strictEqual(avatar.previewTopic, 'choosing the right tools for a small business');
});

/* ── Retrace: background sample saves ─────────────────────────────────── */
// doc.save() carried a __v filter, so an upload during the sample run made it
// throw after the answer had gone: samples lost, previewsGenerating stuck true.

const versionError = (id) => new mongoose.Error.VersionError({ _doc: { _id: id } }, 1, ['previewBannedWords']);

test('retrace: a save\'s samples are stored by id and workspace, with no version filter, even when save() would fail', async () => {
  global.fetch = async () => sse(['A plain opening line.']);
  const a = seedAvatar({ role: 'CMO' });
  avatars.saveError = versionError(a._id); // an upload landed during the run
  const calls = [];
  const realUpdateOne = Avatar.updateOne;
  Avatar.updateOne = async (filter, update) => { calls.push({ filter, update }); return realUpdateOne(filter, update); };
  try {
    const r = res();
    await controller.updateAvatar(req({ avatarId: a._id }, { role: 'CMO', tagline: 'Plain words', baseRevision: 0 }), r);
    assert.strictEqual(r.statusCode, 200);
    assert.strictEqual(r.body.previewStatus, 'generating');
  } finally {
    Avatar.updateOne = realUpdateOne;
  }
  const stored = avatars.store[0];
  assert.strictEqual(stored.generatedSample, 'A plain opening line.');
  assert.strictEqual(stored.previewsGenerating, false);
  assert.strictEqual(stored.previewsStale, false);
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(Object.keys(calls[0].filter).sort(), ['_id', 'workspace']);
  assert.strictEqual(calls[0].update.$set.previewsGenerating, false);
});

test('retrace: a failed sample write still clears previewsGenerating (no endless polling)', async () => {
  global.fetch = async () => sse(['A plain opening line.']);
  const a = seedAvatar({ role: 'CMO' });
  const realUpdateOne = Avatar.updateOne;
  let n = 0;
  Avatar.updateOne = async (filter, update) => {
    n += 1;
    if (n === 1) throw new Error('write failed');
    return realUpdateOne(filter, update);
  };
  try {
    await controller.updateAvatar(req({ avatarId: a._id }, { role: 'CMO', tagline: 'Plain words', baseRevision: 0 }), res());
  } finally {
    Avatar.updateOne = realUpdateOne;
  }
  assert.strictEqual(n, 2);
  assert.strictEqual(avatars.store[0].previewsGenerating, false);
  assert.strictEqual(avatars.store[0].previewsStale, true);
});

test('retrace: a sample run that fails before writing clears previewsGenerating too', async () => {
  global.fetch = async () => { throw new Error('engine down'); };
  const a = seedAvatar({ role: 'CMO' });
  await controller.updateAvatar(req({ avatarId: a._id }, { role: 'CMO', tagline: 'Plain words', baseRevision: 0 }), res());
  assert.strictEqual(avatars.store[0].previewsGenerating, false);
  assert.strictEqual(avatars.store[0].previewsStale, true);
});

test('retrace: a new avatar\'s samples are stored the same way', async () => {
  global.fetch = async () => {
    // An upload lands while the samples are written.
    avatars.saveError = versionError('any');
    return sse(['A plain opening line.']);
  };
  const r = res();
  await controller.createAvatar(req({}, { name: 'Sam', role: 'CMO' }), r);
  assert.strictEqual(r.statusCode, 201);
  assert.strictEqual(r.body.previewStatus, 'generating');
  const stored = avatars.store.find((x) => x.name === 'Sam');
  assert.strictEqual(stored.generatedSample, 'A plain opening line.');
  assert.strictEqual(stored.previewsGenerating, false);
});

/* ── Retrace nit: "yourselves" bans the reader's pronoun in the guide ─── */

test('retrace: a "we" voice that never uses "yourselves" writes the reader in the third person', () => {
  const md = generateBrandVoiceMarkdown({ perspective: 'we', avoidWords: ['yourselves'] });
  assert.match(md, /This voice never uses "you" or "your"\. Name the reader in the third person/);
});
