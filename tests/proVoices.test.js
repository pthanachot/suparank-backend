'use strict';

/**
 * Custom Voice (Dec 2026): pro voices in a workspace, through the real router,
 * the real models and a real (in-memory) database.
 *
 *  - Who may use one: every paid plan, trials and the past-due grace included.
 *    Free reads the list and is refused the rest. Roles as for a custom voice.
 *  - One voice in use: a pro voice ends the custom one, a custom voice ends
 *    the pro one, also when people press at the same moment.
 *  - The AI path: every run asks contentVoice.resolveBrandVoice, and what the
 *    writing engine is sent holds the pro voice's guide and rules.
 *  - A downgrade: the workspace and the articles fall back, and say so.
 *
 * Signing in, workspace access and file storage are stubbed.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const mongoose = require('mongoose');
const db = require('./helpers/memoryMongo');

const httpFetch = globalThis.fetch;
const oid = () => new mongoose.Types.ObjectId();

/* ── Stubs, set before the router loads ───────────────────────────────── */

const userId = oid();
let role = 'admin';
let workspaceId = null;

const auth = require('../src/middleware/auth');
auth.authenticateToken = (req, _res, next) => { req.user = { userId: String(userId) }; next(); };
const permissions = require('../src/middleware/permissions');
permissions.resolveWorkspaceWithRole = async (req, _res, next) => {
  req.workspace = await Workspace.findById(workspaceId);
  req.workspaceRole = role;
  next();
};
const imageStorage = require('../src/services/imageStorage');
imageStorage.uploadBuffer = async () => {};
imageStorage.deleteObject = async () => {};

const catalogue = require('../src/config/proVoices');
const Workspace = require('../src/models/Workspace');
const BrandVoice = require('../src/models/BrandVoice');
const Avatar = require('../src/models/Avatar');
const Content = require('../src/models/Content');
const Subscription = require('../src/models/Subscription');
const TierConfig = require('../src/models/TierConfig');
const tierService = require('../src/services/tierService');
const proVoice = require('../src/services/proVoice');
const activeBrandVoice = require('../src/services/activeBrandVoice');
const contentVoice = require('../src/services/contentVoice');
const sessionVoice = require('../src/services/sessionVoice');
const writingEngine = require('../src/services/writingEngine');
const aiController = require('../src/controllers/aiController');
const contentVoiceController = require('../src/controllers/contentVoiceController');
const workspaceController = require('../src/controllers/workspaceController');
const router = require('../src/routes/brandVoiceRoutes');

/* ── Three voices of our own: these tests do not depend on the real texts ── */

const entry = (slug, name, over = {}) => ({
  slug,
  name,
  role: 'Example writer',
  group: 'Business',
  promise: 'Says one thing well.',
  bestFor: ['Long reads', 'Short notes', 'News posts'],
  traits: ['Calm', 'Exact', 'Warm'],
  rules: ['Opens with the fact.', 'Uses short words.', 'Shows the sum.', 'Ends on the next step.'],
  notFor: 'Legal text.',
  settings: {
    formality: 40, warmth: 50, humor: 20, technicality: 30, perspective: 'you', sentenceStyle: 'mixed',
    formattingHabits: ['short-paragraphs'], useWords: ['roughly'], avoidWords: ['synergy', 'delve', 'leverage'],
  },
  sample: 'A short sample.',
  guide: `GUIDE OF ${slug}. Open with the number.`,
  ...over,
});
const ONE = entry('voice-one', 'Ada Example');
const TWO = entry('voice-two', 'Ben Example');
const restoreCatalogue = catalogue._test.use([ONE, TWO]);

/* ── The app ──────────────────────────────────────────────────────────── */

let server;
let base;

test.before(async () => {
  await db.connect();
  // The shipped permission rows decide who reads the voices.
  await require('../src/scripts/configPermissions').syncPermissions();
  await TierConfig.collection.insertMany([
    { tier: 'free', maxBrandVoices: 1, maxAvatars: 1 },
    { tier: 'professional', maxBrandVoices: 5, maxAvatars: 5 },
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api/workspaces', router);
  const guard = [permissions.resolveWorkspaceWithRole];
  app.get('/api/workspaces/:workspaceNumber/content/:contentNumber/ai/voice', guard, contentVoiceController.getVoice);
  app.put('/api/workspaces/:workspaceNumber/content/:contentNumber/ai/voice', auth.authenticateToken, guard, contentVoiceController.putVoice);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/workspaces/7`;
});

test.after(async () => {
  globalThis.fetch = httpFetch;
  restoreCatalogue();
  await new Promise((resolve) => server.close(resolve));
  await db.clear();
  await db.disconnect();
});

let orgId;
const old = (min) => new Date(Date.now() - min * 60_000);

/** Put the workspace's organization on a paid plan, or take it away. */
async function setPlan(sub) {
  await Subscription.collection.deleteMany({ organizationId: orgId });
  if (sub) await Subscription.collection.insertOne({ organizationId: orgId, planId: 'pro-monthly', status: 'active', currentPeriodStart: old(60), ...sub });
  tierService.invalidateOrgEntitlement(orgId);
}

test.beforeEach(async () => {
  role = 'admin';
  orgId = oid();
  await Promise.all([Workspace, BrandVoice, Avatar, Content].map((M) => M.deleteMany({})));
  const ws = await Workspace.create({ workspaceNumber: 7, userId, organizationId: orgId, name: 'WS' });
  workspaceId = ws._id;
  await setPlan({});
});

async function call(method, path, body) {
  const res = await httpFetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}
const togglePro = (slug, active = true) => call('PATCH', `/brand-voice/pro-voices/${slug}/toggle`, { active });
const toggleCustom = (id, active = true) => call('PATCH', `/brand-voice/voices/${id}/toggle`, { active });

const SETTINGS = {
  formality: 80, warmth: 20, humor: 10, technicality: 60, perspective: 'we', sentenceStyle: 'detailed',
  formattingHabits: [], useWords: ['clients'], avoidWords: ['cheap'],
};
const seedVoice = (name, over = {}) => BrandVoice.create({
  workspace: workspaceId, createdBy: userId, name, active: false, chosenAt: old(30), settings: SETTINGS, content: `# ${name}`, ...over,
});
const seedContent = (over = {}) => Content.create({
  workspaceId, userId, createdBy: userId, contentNumber: 3, title: 'An article', ...over,
});

/** What is in use, straight from the database, by both stores. */
async function stored() {
  const [ws, voices] = await Promise.all([
    Workspace.findById(workspaceId).lean(),
    BrandVoice.find({ workspace: workspaceId, active: true }).lean(),
  ]);
  return { pro: ws.proVoice ? ws.proVoice.slug : null, custom: voices.map((v) => v.name) };
}

/* ── Who may use one ──────────────────────────────────────────────────── */

test('every paid plan is covered: trials and the past-due grace too, a failed first trial payment and Free not', async () => {
  const cases = [
    ['active', {}, true],
    ['trialing', { status: 'trialing', trialStartedAt: old(60), trialEndsAt: new Date(Date.now() + 1e7) }, true],
    ['past due, in the grace', { status: 'past_due', pastDueSince: old(60) }, true],
    ['past due for too long', { status: 'past_due', pastDueSince: new Date(Date.now() - 40 * 86_400_000), currentPeriodStart: new Date(Date.now() - 60 * 86_400_000) }, false],
    ['a trial that never paid', { status: 'past_due', pastDueSince: old(60), trialStartedAt: old(600), trialConvertedAt: null }, false],
    ['canceled', { status: 'canceled' }, false],
    ['no subscription', null, false],
  ];
  for (const [name, sub, entitled] of cases) {
    await setPlan(sub);
    const list = await call('GET', '/brand-voice/pro-voices');
    assert.strictEqual(list.status, 200, name);
    assert.strictEqual(list.body.entitled, entitled, name);
    assert.strictEqual(list.body.voices.length, 2, `${name}: everyone sees the voices`);
    assert.strictEqual((await togglePro(ONE.slug)).status, entitled ? 200 : 403, name);
    await proVoice.switchOff(workspaceId, ONE.slug);
  }
  // A workspace of no organization (old data) counts as Free.
  await Workspace.collection.updateOne({ _id: workspaceId }, { $set: { organizationId: null } });
  assert.strictEqual((await call('GET', '/brand-voice/pro-voices')).body.entitled, false);
  assert.strictEqual((await togglePro(ONE.slug)).status, 403);
});

test('Free is refused on, off and copy with PRO_VOICES_LOCKED, and nothing is written', async () => {
  await setPlan(null);
  for (const r of [await togglePro(ONE.slug), await togglePro(ONE.slug, false), await call('POST', `/brand-voice/pro-voices/${ONE.slug}/copy`)]) {
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.body.code, 'PRO_VOICES_LOCKED');
    assert.strictEqual(r.body.error, 'Pro voices come with every paid plan. Upgrade to use one.');
  }
  assert.deepStrictEqual(await stored(), { pro: null, custom: [] });
  assert.strictEqual(await BrandVoice.countDocuments({}), 0);
});

test('roles: who can read the voices reads them, only who can manage voices switches or copies', async () => {
  role = 'viewer';
  assert.strictEqual((await call('GET', '/brand-voice/pro-voices')).status, 200);
  for (const r of [await togglePro(ONE.slug), await call('POST', `/brand-voice/pro-voices/${ONE.slug}/copy`)]) {
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.body.action, 'brandVoice.manage');
  }
  role = 'client';
  assert.strictEqual((await call('GET', '/brand-voice/pro-voices')).status, 403, 'an outside client reads no voices');
  assert.deepStrictEqual(await stored(), { pro: null, custom: [] });
});

test('the list never holds the writing guide', async () => {
  const { body } = await call('GET', '/brand-voice/pro-voices');
  assert.deepStrictEqual(body.voices.map((v) => v.id), ['pro:voice-one', 'pro:voice-two']);
  assert.doesNotMatch(JSON.stringify(body), /GUIDE OF|"guide"/);
});

test('an unknown voice is a 404 on every plan, and a body that is no switch is a 400', async () => {
  for (const sub of [{}, null]) {
    await setPlan(sub);
    for (const slug of ['no-such-voice', '__proto__', 'constructor', 'pro:voice-one']) {
      const r = await togglePro(slug);
      assert.strictEqual(r.status, 404, slug);
      assert.strictEqual(r.body.code, 'PRO_VOICE_NOT_FOUND');
      assert.strictEqual((await call('POST', `/brand-voice/pro-voices/${slug}/copy`)).status, 404);
    }
  }
  await setPlan({});
  assert.strictEqual((await togglePro(ONE.slug, 'yes')).status, 400);
  assert.strictEqual((await togglePro(ONE.slug, null)).status, 400);
});

/* ── One voice in use ─────────────────────────────────────────────────── */

test('a pro voice goes on: every custom voice goes off, and every reader of the voice in use agrees', async () => {
  const sales = await seedVoice('Sales', { active: true });
  await seedVoice('Support');
  const updatedAt = (await BrandVoice.findById(sales._id).lean()).updatedAt.getTime();

  const on = await togglePro(ONE.slug);
  assert.deepStrictEqual(on.body, { inUse: 'voice-one', activeVoiceId: 'pro:voice-one' });
  assert.deepStrictEqual(await stored(), { pro: 'voice-one', custom: [] });
  const ws = await Workspace.findById(workspaceId).lean();
  assert.strictEqual(ws.proVoice.by, String(userId));
  assert.ok(ws.proVoice.chosenAt instanceof Date);
  assert.strictEqual((await BrandVoice.findById(sales._id).lean()).updatedAt.getTime(), updatedAt, 'a switch is not an edit');

  const inUse = await activeBrandVoice.findActiveVoice(workspaceId);
  assert.strictEqual(inUse._id, 'pro:voice-one');
  assert.strictEqual(inUse.pro, true);
  const forWriters = await activeBrandVoice.findAvatarVoice(workspaceId);
  assert.strictEqual(forWriters.voice._id, 'pro:voice-one', 'a writer sample follows the pro voice');
  assert.strictEqual(forWriters.switchedOff, false);

  const page = await call('GET', '/brand-voice/pro-voices');
  assert.strictEqual(page.body.inUse, 'voice-one');
  assert.strictEqual(page.body.paused, null);
  const voices = await call('GET', '/brand-voice/voices');
  assert.deepStrictEqual(voices.body.voices.map((v) => v.active), [false, false]);
  assert.deepStrictEqual(voices.body.proVoice, { id: 'pro:voice-one', slug: 'voice-one', name: 'Ada Example', role: 'Example writer' });
  assert.strictEqual(voices.body.used, 2, 'a pro voice does not count against the voice limit');

  // Another pro voice takes over; switching the first one off in an old tab changes nothing.
  assert.strictEqual((await togglePro(TWO.slug)).body.inUse, 'voice-two');
  assert.strictEqual((await togglePro(ONE.slug, false)).body.inUse, 'voice-two');
  // Off: no voice is in use, and no custom voice comes back by itself.
  assert.deepStrictEqual((await togglePro(TWO.slug, false)).body, { inUse: null, activeVoiceId: null });
  assert.deepStrictEqual(await stored(), { pro: null, custom: [] });
});

test('no body means on, as for a custom voice', async () => {
  const r = await call('PATCH', `/brand-voice/pro-voices/${ONE.slug}/toggle`);
  assert.strictEqual(r.body.inUse, 'voice-one');
});

test('a custom voice goes on: the pro voice ends', async () => {
  const sales = await seedVoice('Sales');
  await togglePro(ONE.slug);
  const r = await toggleCustom(sales._id);
  assert.strictEqual(r.body.brandVoice.active, true);
  assert.strictEqual(r.body.activeVoiceId, String(sales._id));
  assert.deepStrictEqual(await stored(), { pro: null, custom: ['Sales'] });
  assert.strictEqual((await call('GET', '/brand-voice/pro-voices')).body.inUse, null);
});

test('a custom voice that goes off leaves the pro voice in use', async () => {
  const sales = await seedVoice('Sales');
  await togglePro(ONE.slug);
  const r = await toggleCustom(sales._id, false);
  assert.strictEqual(r.body.activeVoiceId, 'pro:voice-one');
  assert.deepStrictEqual(await stored(), { pro: 'voice-one', custom: [] });
});

test('the same voice pressed twice, or on and off in turn, ends as the last press says', async () => {
  const sales = await seedVoice('Sales');
  const both = await Promise.all([toggleCustom(sales._id), toggleCustom(sales._id)]);
  for (const r of both) assert.deepStrictEqual([r.status, r.body.activeVoiceId], [200, String(sales._id)]);
  assert.deepStrictEqual(await stored(), { pro: null, custom: ['Sales'] });
  assert.strictEqual((await toggleCustom(sales._id, false)).body.activeVoiceId, null);
  assert.strictEqual((await toggleCustom(sales._id)).body.brandVoice.switchedOffAt, null);
  assert.deepStrictEqual(await stored(), { pro: null, custom: ['Sales'] });
});

test('people press at the same moment: exactly one voice is in use, every time', async () => {
  const sales = await seedVoice('Sales');
  const support = await seedVoice('Support');
  const presses = [
    () => togglePro(ONE.slug), () => togglePro(TWO.slug), () => toggleCustom(sales._id), () => toggleCustom(support._id),
  ];
  for (let round = 0; round < 40; round += 1) {
    // Two to four of them, in a new order each round.
    const order = presses.slice(round % 4).concat(presses.slice(0, round % 4)).slice(0, 2 + (round % 3));
    const answers = await Promise.all(order.map((press) => press()));
    for (const a of answers) assert.strictEqual(a.status, 200);
    const now = await stored();
    assert.strictEqual((now.pro ? 1 : 0) + now.custom.length, 1, `round ${round}: ${JSON.stringify(now)}`);
  }
});

test('the same moment to the millisecond: still exactly one', async (t) => {
  const sales = await seedVoice('Sales');
  const support = await seedVoice('Support');
  const groups = [
    () => [togglePro(ONE.slug), toggleCustom(sales._id)],
    () => [toggleCustom(sales._id), toggleCustom(support._id)],
    () => [togglePro(ONE.slug), togglePro(TWO.slug), toggleCustom(support._id)],
  ];
  for (let round = 0; round < 30; round += 1) {
    // The clock stands still, so every choice of the round has the same time.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + round * 1000 });
    try {
      await Promise.all(groups[round % 3]());
    } finally {
      t.mock.timers.reset();
    }
    const now = await stored();
    assert.strictEqual((now.pro ? 1 : 0) + now.custom.length, 1, `round ${round}: ${JSON.stringify(now)}`);
  }
});

/**
 * Run `fn` before every write on the voices and the workspaces, whatever
 * method the code uses. Returns the way back.
 */
function beforeEachWrite(t, fn) {
  const undo = [];
  for (const [Model, side] of [[BrandVoice, 'voice'], [Workspace, 'workspace']]) {
    for (const name of ['updateOne', 'updateMany', 'findOneAndUpdate']) {
      const real = Model.collection[name];
      const m = t.mock.method(Model.collection, name, async function write(filter, update, ...rest) {
        await fn({ side, name, filter, update });
        return real.call(this, filter, update, ...rest);
      });
      undo.push(() => m.mock.restore());
    }
  }
  return () => undo.forEach((u) => u());
}
/** The write that puts this custom voice on. */
const turnsOn = (id) => ({ side, filter, update }) => side === 'voice' && String(filter._id) === String(id) && update.$set?.active === true;

test('the later press stays, also when the earlier one is written last', async (t) => {
  const sales = await seedVoice('Sales');
  const support = await seedVoice('Support');
  const cases = [
    ['another custom voice', () => toggleCustom(support._id), { pro: null, custom: ['Support'] }, String(support._id)],
    ['a pro voice', () => togglePro(ONE.slug), { pro: 'voice-one', custom: [] }, 'pro:voice-one'],
  ];
  for (const [name, later, expected, id] of cases) {
    let letGo;
    const gate = new Promise((resolve) => { letGo = resolve; });
    let reached;
    const waiting = new Promise((resolve) => { reached = resolve; });
    const isSales = turnsOn(sales._id);
    // "Sales" is pressed first. Its own write waits until the other switch is done.
    const undo = beforeEachWrite(t, async (w) => { if (isSales(w)) { reached(); await gate; } });
    const first = toggleCustom(sales._id);
    await waiting;
    assert.strictEqual((await later()).status, 200);
    letGo();
    const answer = await first;
    undo();
    assert.deepStrictEqual(await stored(), expected, name);
    // The page of the one who lost is told which voice is on.
    assert.deepStrictEqual([answer.status, answer.body.brandVoice.active, answer.body.activeVoiceId], [200, false, id], name);
  }
});

test('whatever order the writes land in, and with a clock that stands still: exactly one voice is in use', async (t) => {
  const sales = await seedVoice('Sales');
  const support = await seedVoice('Support');
  const groups = [
    () => [toggleCustom(sales._id), toggleCustom(support._id)],
    () => [togglePro(ONE.slug), toggleCustom(sales._id)],
    () => [togglePro(ONE.slug), toggleCustom(support._id), togglePro(TWO.slug), toggleCustom(sales._id)],
  ];
  const undo = beforeEachWrite(t, () => new Promise((resolve) => { setTimeout(resolve, Math.random() * 4); }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    for (let round = 0; round < 60; round += 1) {
      const answers = await Promise.all(groups[round % 3]());
      for (const a of answers) assert.strictEqual(a.status, 200);
      const now = await stored();
      assert.strictEqual((now.pro ? 1 : 0) + now.custom.length, 1, `round ${round}: ${JSON.stringify(now)}`);
    }
  } finally {
    t.mock.timers.reset();
    undo();
  }
});

test('a switch wins over what stands, also when that was chosen by a server whose clock runs ahead', async () => {
  const ahead = new Date(Date.now() + 60_000);
  const sales = await seedVoice('Sales', { active: true, chosenAt: ahead });
  const support = await seedVoice('Support');
  await toggleCustom(support._id);
  assert.deepStrictEqual(await stored(), { pro: null, custom: ['Support'] });
  await BrandVoice.updateMany({ workspace: workspaceId }, { $set: { active: true, chosenAt: ahead } });
  await togglePro(ONE.slug);
  assert.deepStrictEqual(await stored(), { pro: 'voice-one', custom: [] });
  await Workspace.updateOne({ _id: workspaceId }, { $set: { 'proVoice.chosenAt': ahead } });
  await toggleCustom(sales._id);
  assert.deepStrictEqual(await stored(), { pro: null, custom: ['Sales'] });
});

test('a save during a switch does not keep the old voice on', async (t) => {
  const sales = await seedVoice('Sales', { active: true });
  const support = await seedVoice('Support');
  const isSupport = turnsOn(support._id);
  let saved = null;
  const undo = beforeEachWrite(t, async (w) => {
    if (saved || !isSupport(w)) return;
    // Someone saves the voice in use just now. A save is no press of the switch.
    saved = true;
    const r = await call('PUT', `/brand-voice/voices/${sales._id}`, { settings: { ...SETTINGS, humor: 33 } });
    assert.strictEqual(r.status, 200);
  });
  await toggleCustom(support._id);
  undo();
  assert.strictEqual(saved, true);
  assert.deepStrictEqual(await stored(), { pro: null, custom: ['Support'] });
});

test('deleting a custom voice while a pro voice is in use puts no other voice in use', async () => {
  const sales = await seedVoice('Sales', { active: true });
  await seedVoice('Support');
  await togglePro(ONE.slug);
  const r = await call('DELETE', `/brand-voice/voices/${sales._id}`);
  assert.deepStrictEqual(r.body, { success: true, wasActive: false, activeVoice: null });
  assert.deepStrictEqual(await stored(), { pro: 'voice-one', custom: [] });
});

test('GET and PUT /brand-voice keep working on the custom record while a pro voice is in use', async () => {
  await seedVoice('Sales', { active: true });
  await togglePro(ONE.slug);
  const got = await call('GET', '/brand-voice');
  assert.strictEqual(got.status, 200);
  assert.strictEqual(got.body.brandVoice.name, 'Sales');
  assert.strictEqual(got.body.brandVoice.active, false);
  const saved = await call('PUT', '/brand-voice', { settings: { ...SETTINGS, humor: 44 } });
  assert.strictEqual(saved.status, 200);
  assert.strictEqual(saved.body.brandVoice.settings.humor, 44);
  assert.deepStrictEqual(await stored(), { pro: 'voice-one', custom: [] }, 'a save changes no switch');
});

/* ── A copy ───────────────────────────────────────────────────────────── */

test('a copy is an editable custom voice: switched off, named, with the settings and without the hidden guide', async () => {
  await togglePro(ONE.slug);
  const r = await call('POST', `/brand-voice/pro-voices/${ONE.slug}/copy`);
  assert.strictEqual(r.status, 201);
  const v = r.body.brandVoice;
  assert.strictEqual(v.name, 'Ada Example copy');
  assert.strictEqual(v.active, false);
  assert.strictEqual(v.chosenAt, null);
  assert.ok(mongoose.Types.ObjectId.isValid(v._id));
  for (const [k, value] of Object.entries(ONE.settings)) assert.deepStrictEqual(v.settings[k], value, k);
  assert.doesNotMatch(JSON.stringify(v), /GUIDE OF/);
  assert.deepStrictEqual(await stored(), { pro: 'voice-one', custom: [] }, 'the pro voice stays in use');

  assert.strictEqual((await call('POST', `/brand-voice/pro-voices/${ONE.slug}/copy`)).body.brandVoice.name, 'Ada Example copy 2');
  // It saves and switches like any custom voice.
  const saved = await call('PUT', `/brand-voice/voices/${v._id}`, { name: 'Ours', settings: { ...v.settings, humor: 5 }, baseRevision: v.revision });
  assert.strictEqual(saved.status, 200);
  assert.strictEqual((await toggleCustom(v._id)).body.activeVoiceId, v._id);
});

test('a copy counts against the voice limit, also when two are made at once', async () => {
  for (let i = 0; i < 4; i += 1) await seedVoice(`Voice ${i}`);
  const both = await Promise.all([0, 1].map(() => call('POST', `/brand-voice/pro-voices/${ONE.slug}/copy`)));
  assert.strictEqual(await BrandVoice.countDocuments({ workspace: workspaceId }), 5);
  const refused = both.find((r) => r.status === 403) || await call('POST', `/brand-voice/pro-voices/${ONE.slug}/copy`);
  assert.strictEqual(refused.body.code, 'QUOTA_EXCEEDED');
  assert.match(refused.body.error, /allows 5 custom voices per workspace/);
  // At the limit, a pro voice can still be used.
  assert.strictEqual((await togglePro(TWO.slug)).body.inUse, 'voice-two');
});

/* ── The article ──────────────────────────────────────────────────────── */

test('an article picks a pro voice; every AI run on it gets that voice', async () => {
  await seedVoice('Sales', { active: true });
  const c = await seedContent();
  const put = await call('PUT', '/content/3/ai/voice', { voice: 'pro:voice-two' });
  assert.strictEqual(put.status, 200);
  assert.strictEqual(put.body.choice.voice, 'pro:voice-two');
  assert.deepStrictEqual(put.body.resolved.voice, {
    id: 'pro:voice-two', name: 'Ben Example', source: 'article', pro: true, slug: 'voice-two', role: 'Example writer',
  });
  assert.strictEqual(put.body.missingChoice, undefined);
  assert.strictEqual(put.body.entitled, true);
  assert.strictEqual(put.body.proVoiceInUse, null, 'the workspace keeps its own voice');
  assert.deepStrictEqual(put.body.proVoices[0], {
    id: 'pro:voice-one', slug: 'voice-one', name: 'Ada Example', role: 'Example writer', group: 'Business', promise: 'Says one thing well.',
  });
  assert.deepStrictEqual(put.body.voices.map((v) => [v.name, v.active]), [['Sales', true]]);

  const content = await Content.findById(c._id).lean();
  const sources = await aiController.loadSessionVoice(content, undefined);
  assert.strictEqual(sources.brandVoice._id, 'pro:voice-two');
  // Back to the workspace's voice, and to none.
  assert.strictEqual((await call('PUT', '/content/3/ai/voice', { voice: 'workspace' })).body.resolved.voice.name, 'Sales');
  assert.strictEqual((await call('PUT', '/content/3/ai/voice', { voice: 'none' })).body.resolved.voice, null);
});

test('an article that follows the workspace gets the pro voice in use, and its signature moves', async () => {
  await seedVoice('Sales', { active: true });
  await seedContent();
  const before = (await call('GET', '/content/3/ai/voice')).body;
  await togglePro(ONE.slug);
  const after = (await call('GET', '/content/3/ai/voice')).body;
  assert.deepStrictEqual([after.resolved.voice.id, after.resolved.voice.source], ['pro:voice-one', 'workspace']);
  assert.strictEqual(after.proVoiceInUse.name, 'Ada Example');
  assert.deepStrictEqual(after.voices.map((v) => v.active), [false]);
  assert.notStrictEqual(after.resolved.signature, before.resolved.signature);
  // Two pro voices with the same settings still differ: their guides do.
  await togglePro(TWO.slug);
  assert.notStrictEqual((await call('GET', '/content/3/ai/voice')).body.resolved.signature, after.resolved.signature);
});

test('PUT refuses a pro voice that does not exist, one the plan does not cover, and junk', async () => {
  await seedContent();
  const gone = await call('PUT', '/content/3/ai/voice', { voice: 'pro:no-such-voice' });
  assert.deepStrictEqual([gone.status, gone.body.code], [404, 'VOICE_NOT_FOUND']);
  for (const junk of ['pro:', 'pro:../x', 'PRO:voice-one', `pro:${'a'.repeat(80)}`]) {
    assert.strictEqual((await call('PUT', '/content/3/ai/voice', { voice: junk })).status, 400, junk);
  }
  await setPlan(null);
  const locked = await call('PUT', '/content/3/ai/voice', { voice: 'pro:voice-one' });
  assert.deepStrictEqual([locked.status, locked.body.code], [403, 'PRO_VOICES_LOCKED']);
  const got = await call('GET', '/content/3/ai/voice');
  assert.strictEqual(got.body.entitled, false);
  assert.strictEqual(got.body.proVoices.length, 2, 'Free sees them, locked');
  assert.strictEqual(got.body.choice.voice, 'workspace');
});

/* ── A downgrade ──────────────────────────────────────────────────────── */

test('after a downgrade the workspace and the article fall back and say so; paying again brings both back', async () => {
  // Someone switched "Sales" off by hand, so it never comes back by itself.
  await seedVoice('Sales', { switchedOffAt: old(20) });
  const c = await seedContent({ voiceChoice: { voice: 'pro:voice-two' } });
  await togglePro(ONE.slug);
  await setPlan(null);

  assert.strictEqual(await activeBrandVoice.findActiveVoice(workspaceId), null);
  const page = (await call('GET', '/brand-voice/pro-voices')).body;
  assert.deepStrictEqual([page.entitled, page.inUse, page.paused], [false, null, 'voice-one']);
  assert.strictEqual((await call('GET', '/brand-voice/voices')).body.proVoice, null);

  const article = (await call('GET', '/content/3/ai/voice')).body;
  assert.strictEqual(article.missingChoice, true);
  assert.deepStrictEqual(article.missing, { id: 'pro:voice-two', name: 'Ben Example', reason: 'plan' });
  assert.strictEqual(article.resolved.voice, null);
  const run = await contentVoice.resolveBrandVoice(await Content.findById(c._id).lean());
  assert.deepStrictEqual(run, { brandVoice: null, source: 'workspace', missing: true });

  // Paying again: nothing was lost.
  await setPlan({});
  assert.strictEqual((await activeBrandVoice.findActiveVoice(workspaceId))._id, 'pro:voice-one');
  assert.strictEqual((await call('GET', '/content/3/ai/voice')).body.resolved.voice.id, 'pro:voice-two');

  // A custom voice switched on while on Free is the newer choice: it stays.
  await setPlan(null);
  const sales = await BrandVoice.findOne({ name: 'Sales' });
  await toggleCustom(sales._id);
  const fallback = await contentVoice.resolveBrandVoice(await Content.findById(c._id).lean());
  assert.deepStrictEqual([fallback.brandVoice.name, fallback.missing], ['Sales', true]);
  await setPlan({});
  assert.deepStrictEqual(await stored(), { pro: null, custom: ['Sales'] });
});

const listed = async () => Object.fromEntries((await call('GET', '/brand-voice/voices')).body.voices.map((v) => [v.name, v.active]));

test('after a downgrade the custom voice used last stands in, for every reader, and nothing is written', async () => {
  // "Older" was used first, "House" last. "Draft" was only saved, and later.
  const older = await seedVoice('Older');
  const house = await seedVoice('House', { imageStyle: 'editorial' });
  await seedVoice('Draft', { chosenAt: new Date() });
  await toggleCustom(older._id);
  await toggleCustom(house._id);
  await togglePro(ONE.slug);
  const c = await seedContent();
  const before = await BrandVoice.find({ workspace: workspaceId }).lean();
  await setPlan(null);

  const inUse = await activeBrandVoice.findActiveVoice(workspaceId);
  assert.deepStrictEqual([inUse.name, inUse.active], ['House', true]);
  const forWriters = await activeBrandVoice.findAvatarVoice(workspaceId);
  assert.deepStrictEqual([forWriters.voice.name, forWriters.switchedOff], ['House', false]);
  const run = await aiController.loadSessionVoice(await Content.findById(c._id).lean(), undefined);
  assert.deepStrictEqual([run.brandVoice.name, run.brandVoice.imageStyle], ['House', 'editorial']);

  assert.deepStrictEqual(await listed(), { Older: false, House: true, Draft: false });
  assert.strictEqual((await call('GET', '/brand-voice/pro-voices')).body.paused, 'voice-one');
  const single = (await call('GET', '/brand-voice')).body.brandVoice;
  assert.deepStrictEqual([single.name, single.active], ['House', true]);
  const article = (await call('GET', '/content/3/ai/voice')).body;
  assert.strictEqual(article.resolved.voice.name, 'House');
  assert.deepStrictEqual(article.voices.filter((v) => v.active).map((v) => v.name), ['House']);

  assert.deepStrictEqual(await BrandVoice.find({ workspace: workspaceId }).lean(), before, 'reading writes nothing');
  assert.deepStrictEqual(await stored(), { pro: 'voice-one', custom: [] });
  // A save changes no switch, and its answer shows the voice as the list does.
  const saved = await call('PUT', `/brand-voice/voices/${house._id}`, { settings: SETTINGS });
  assert.strictEqual(saved.body.brandVoice.active, true);
  const stale = await call('PUT', `/brand-voice/voices/${house._id}`, { settings: SETTINGS, baseRevision: 0 });
  assert.deepStrictEqual([stale.status, stale.body.brandVoice.active], [409, true]);

  await setPlan({});
  assert.strictEqual((await activeBrandVoice.findActiveVoice(workspaceId))._id, 'pro:voice-one');
  assert.deepStrictEqual(await listed(), { Older: false, House: false, Draft: false });
});

test('a voice from before the turns stands in too, but no locked, untouched or switched-off one', async () => {
  await seedVoice('House', { active: true });
  await seedVoice('Off by hand', { chosenAt: old(5), switchedOffAt: old(3) });
  await seedVoice('Locked', { chosenAt: old(4), locked: true });
  await seedVoice('Never chosen', { chosenAt: null });
  await togglePro(ONE.slug);
  await setPlan(null);
  assert.strictEqual((await activeBrandVoice.findActiveVoice(workspaceId)).name, 'House');
  await BrandVoice.deleteOne({ name: 'House' });
  assert.strictEqual(await activeBrandVoice.findActiveVoice(workspaceId), null);
  assert.deepStrictEqual(Object.values(await listed()), [false, false, false]);
});

test('the voice that stands in can be switched off, and no other one steps in', async () => {
  const other = await seedVoice('Other');
  const house = await seedVoice('House');
  await toggleCustom(other._id);
  await toggleCustom(house._id);
  await togglePro(ONE.slug);
  await setPlan(null);
  const off = await toggleCustom(house._id, false);
  assert.deepStrictEqual([off.body.brandVoice.active, off.body.activeVoiceId], [false, null]);
  assert.deepStrictEqual(await listed(), { Other: false, House: false });
  // The pro voice was not switched off: paying again brings it back.
  await setPlan({});
  assert.strictEqual((await activeBrandVoice.findActiveVoice(workspaceId))._id, 'pro:voice-one');
});

test('a save is no switch while a pro voice is paused: it puts no voice in use and takes none out', async () => {
  const fresh = await seedVoice('Fresh', { chosenAt: null });
  await togglePro(ONE.slug);
  await setPlan(null);
  const save = (v) => call('PUT', `/brand-voice/voices/${v._id}`, { settings: SETTINGS });
  assert.strictEqual((await save(fresh)).body.brandVoice.active, false);
  assert.deepStrictEqual(await listed(), { Fresh: false });
  assert.strictEqual(await activeBrandVoice.findActiveVoice(workspaceId), null);

  // Used before the turns, and before a choice was recorded at all.
  for (const over of [{ chosenAt: old(30) }, { chosenAt: null, createdAt: new Date('2026-11-01T00:00:00Z') }]) {
    const house = await seedVoice('House', over);
    assert.deepStrictEqual(await listed(), { Fresh: false, House: true });
    assert.strictEqual((await save(house)).body.brandVoice.active, true);
    assert.deepStrictEqual(await listed(), { Fresh: false, House: true });
    await BrandVoice.deleteOne({ _id: house._id });
  }
});

test('deleting the voice that stands in says which one is used now', async () => {
  const other = await seedVoice('Other');
  const house = await seedVoice('House');
  await seedVoice('Never chosen', { chosenAt: null });
  await toggleCustom(other._id);
  await toggleCustom(house._id);
  await togglePro(ONE.slug);
  await setPlan(null);
  const first = await call('DELETE', `/brand-voice/voices/${house._id}`);
  assert.deepStrictEqual(first.body, { success: true, wasActive: true, activeVoice: { _id: String(other._id), name: 'Other' } });
  const second = await call('DELETE', `/brand-voice/voices/${other._id}`);
  assert.deepStrictEqual(second.body, { success: true, wasActive: true, activeVoice: null });
  assert.deepStrictEqual(await stored(), { pro: 'voice-one', custom: [] });
});

test('a slug this version does not know (a newer version wrote it) is no voice, never an error', async () => {
  await seedVoice('Sales', { active: true });
  await Workspace.updateOne({ _id: workspaceId }, { $set: { proVoice: { slug: 'voice-from-later', chosenAt: new Date(), by: '' } } });
  await seedContent({ voiceChoice: { voice: 'pro:voice-from-later' } });
  assert.strictEqual((await activeBrandVoice.findActiveVoice(workspaceId)).name, 'Sales');
  const page = await call('GET', '/brand-voice/pro-voices');
  assert.deepStrictEqual([page.status, page.body.inUse, page.body.paused], [200, null, null]);
  const article = (await call('GET', '/content/3/ai/voice')).body;
  assert.deepStrictEqual(article.missing, { id: 'pro:voice-from-later', name: '', reason: 'gone' });
  assert.strictEqual(article.resolved.voice.name, 'Sales');
});

test('an article whose custom voice was deleted or locked says which of the two', async () => {
  const locked = await seedVoice('Old voice', { locked: true });
  const c = await seedContent({ voiceChoice: { voice: String(locked._id) } });
  assert.deepStrictEqual((await call('GET', '/content/3/ai/voice')).body.missing, { id: String(locked._id), name: 'Old voice', reason: 'plan' });
  await BrandVoice.deleteOne({ _id: locked._id });
  assert.deepStrictEqual((await call('GET', '/content/3/ai/voice')).body.missing, { id: String(locked._id), name: '', reason: 'gone' });
  assert.ok(c);
});

/* ── What the AI is sent ──────────────────────────────────────────────── */

test('the engine is sent the guide first, then the settings, then the writer, and the checkable rules', async () => {
  const writer = await Avatar.create({
    workspace: workspaceId, createdBy: userId, name: 'Mia', active: true, role: 'Coach', vocabulary: { uses: [], avoids: ['you', 'grind'] }, toneOverrides: { humor: 90 },
  });
  const c = await seedContent({ voiceChoice: { voice: 'pro:voice-one', avatarId: writer._id, avatarChosen: true } });
  const sources = await aiController.loadSessionVoice(await Content.findById(c._id).lean(), undefined);
  assert.strictEqual(sources.brandVoice._id, 'pro:voice-one');
  // A voice that writes as "they", so this writer's ban on "you" holds for the whole session.
  const voice = proVoice.asVoice({ ...ONE, settings: { ...ONE.settings, perspective: 'they' } }, workspaceId);
  const payload = sessionVoice.sessionVoicePayload(voice, sources.avatar);

  const at = (text) => {
    const i = payload.content.indexOf(text);
    assert.notStrictEqual(i, -1, `missing: ${text}`);
    return i;
  };
  assert.ok(payload.content.startsWith('# Brand Voice Guide\n\nGUIDE OF voice-one. Open with the number.\n'));
  const order = [at('GUIDE OF voice-one'), at('never write "you" or "your"'), at('Follow these style rules'), at('## Tone'), at('\n---\n'), at('# Writer Avatar: Mia')];
  assert.deepStrictEqual(order, [...order].sort((a, b) => a - b));
  assert.strictEqual(payload.rules.voiceName, 'Ada Example');
  assert.strictEqual(payload.rules.avatarName, 'Mia');
  assert.strictEqual(payload.rules.humor, 90, 'the writer still sets its own tone');
  assert.strictEqual(payload.rules.perspective, 'they');
  assert.deepStrictEqual(payload.rules.useWords, ['roughly']);
  for (const w of ['synergy', 'delve', 'leverage', 'you', 'grind']) assert.ok(payload.rules.avoidWords.includes(w), w);

  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push({ url: String(url), body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({}), text: async () => '' }; };
  try {
    await writingEngine.pushBrandVoice('s1', payload.content, payload.rules);
  } finally {
    globalThis.fetch = httpFetch;
  }
  assert.match(sent[0].url, /\/api\/session\/s1\/brand-voice$/);
  assert.deepStrictEqual(sent[0].body, { content: payload.content, rules: payload.rules });
});

test('a custom voice is sent exactly as before', async () => {
  const v = (await seedVoice('Sales')).toObject();
  const { content } = sessionVoice.sessionVoicePayload(v, null);
  assert.ok(content.startsWith('# Brand Voice Guide\n\nFollow these style rules in everything you write'));
  // Only a pro voice has a guide of its own: a stored field of that name is not read.
  assert.strictEqual(sessionVoice.sessionVoicePayload({ ...v, guide: 'INJECTED' }, null).content, content);
});

/* ── Around it ────────────────────────────────────────────────────────── */

test('the workspace answers do not carry the choice, and the export names it', async () => {
  await togglePro(ONE.slug);
  const ws = await Workspace.findById(workspaceId);
  const seen = workspaceController._presentWorkspace(ws, 'client');
  assert.deepStrictEqual(['proVoice' in seen, 'voiceTurn' in seen], [false, false]);
  const { serializeWorkspace } = require('../src/services/exportService');
  const manifest = (await serializeWorkspace(workspaceId)).find((e) => e.name.endsWith('manifest.json'));
  const { proVoice: exported } = JSON.parse(manifest.data);
  assert.deepStrictEqual([exported.id, exported.name], ['pro:voice-one', 'Ada Example']);
});

test('a failed read of the choice is an error, never "no voice"', async (t) => {
  t.mock.method(Workspace, 'findById', () => ({ select: () => ({ lean: async () => { throw new Error('db down'); } }) }));
  await assert.rejects(activeBrandVoice.findActiveVoice(workspaceId), /db down/);
});
