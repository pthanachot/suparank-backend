/**
 * px/SPEC.md T1 (promptcap D6): moving a workspace brings its active tracker
 * prompts into the target org's pool. A move that would overfill the target
 * is refused with 409 PROMPT_LIMIT_ON_MOVE and nothing moves; a move that
 * fits goes through. Locked workspaces carry no units.
 *
 * In-memory MongoDB, the real controller (audit, client billing and plan
 * lookups stubbed; limits per org through getOrgTierConfig, K2).
 *   node --test tests/workspaceMovePromptCap.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || 'ab'.repeat(32);
process.env.EMAIL_HOST = process.env.EMAIL_HOST || '127.0.0.1';
process.env.EMAIL_PORT = process.env.EMAIL_PORT || '9';

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const User = require('../src/models/User');
const AiTracker = require('../src/models/AiTracker');
const AiTrackerPrompt = require('../src/models/AiTrackerPrompt');
const { OrgLock } = require('../src/services/orgLock');
const auditService = require('../src/services/auditService');
const tierService = require('../src/services/tierService');
const clientBilling = require('../src/services/clientBilling');
const { TIERS } = require('../src/scripts/configTiers');

const { ObjectId } = mongoose.Types;
const tierOf = (t) => TIERS.find((x) => x.tier === t);

const restores = [];
function stub(obj, key, val) {
  const prev = obj[key];
  obj[key] = val;
  restores.push(() => { obj[key] = prev; });
}
function fakeRes() {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.set = () => r;
  return r;
}

let counter = 871000;
const orgTiers = new Map();

async function seed() {
  const ownerId = new ObjectId();
  const user = await User.create({ _id: ownerId, userId: counter++, email: `mv-${counter}@cap.test`, password: 'x', status: 'active', tokenVersion: 0 });
  const source = await Organization.create({ name: 'Source', slug: `src-${counter++}`, ownerId });
  const target = await Organization.create({ name: 'Target', slug: `tgt-${counter++}`, ownerId });
  orgTiers.set(String(source._id), { tier: 'agency', config: tierOf('agency') });
  orgTiers.set(String(target._id), { tier: 'standard', config: { ...tierOf('standard'), maxWorkspaces: 5 } });
  const moving = await Workspace.create({ workspaceNumber: counter++, userId: ownerId, organizationId: source._id, name: 'Moving' });
  await Workspace.create({ workspaceNumber: counter++, userId: ownerId, organizationId: source._id, name: 'Stays' });
  const targetWs = await Workspace.create({ workspaceNumber: counter++, userId: ownerId, organizationId: target._id, name: 'Target WS' });
  return { user, source, target, moving, targetWs };
}
async function prompts(ws, k, extra = {}) {
  const t = await AiTracker.create({ workspaceId: ws._id, name: `T ${counter++}`, domain: 'example.com', defaultModels: ['chatgpt'] });
  await AiTrackerPrompt.insertMany(Array.from({ length: k }, () => ({ trackerId: t._id, prompt: `p ${counter++}`, frequency: 'Weekly', ...extra })));
  return t;
}
async function move(t) {
  const res = fakeRes();
  await require('../src/controllers/workspaceController').moveWorkspace(
    { params: { workspaceId: String(t.moving._id) }, body: { targetOrgId: String(t.target._id) }, user: { userId: t.user._id, email: t.user.email } }, res);
  return res;
}

before(async () => {
  await connect();
  await OrgLock.init();
}, { timeout: 120000 });
after(async () => { await disconnect(); });
beforeEach(async () => {
  await clear();
  orgTiers.clear();
  stub(auditService, 'record', async () => {});
  stub(auditService, 'fromReq', () => {});
  stub(clientBilling, 'cancelForWorkspace', async () => ({ canceled: false }));
  stub(tierService, 'getOrgTierConfig', async (orgId) => orgTiers.get(String(orgId)) || { tier: 'free', config: tierOf('free') });
});
afterEach(() => { while (restores.length) restores.pop()(); });

test('a move into a full pool: 409 PROMPT_LIMIT_ON_MOVE with the numbers, nothing moves', async () => {
  const t = await seed();
  await prompts(t.targetWs, 20);
  await prompts(t.moving, 8);
  const res = await move(t);
  assert.equal(res.statusCode, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, 'PROMPT_LIMIT_ON_MOVE');
  assert.equal(res.body.quota.requestedUnits, 8);
  assert.equal(res.body.quota.usedUnits, 20);
  assert.equal(res.body.quota.limitUnits, 25);
  assert.doesNotMatch(res.body.error, /\u2014/);
  const ws = await Workspace.findById(t.moving._id).lean();
  assert.equal(String(ws.organizationId), String(t.source._id), 'the workspace stayed');
});

test('a move that fits goes through (paused prompts carry no units)', async () => {
  const t = await seed();
  await prompts(t.targetWs, 20);
  await prompts(t.moving, 5);
  await prompts(t.moving, 30, { active: false, pausedBy: 'user' });
  const res = await move(t);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const ws = await Workspace.findById(t.moving._id).lean();
  assert.equal(String(ws.organizationId), String(t.target._id));
});

// Review fix: a weekly-only target counts the moved Daily prompts the way it
// will run them (1 unit each) and converts them on arrival.
test('Standard target: Daily prompts count 1 unit each and arrive Weekly', async () => {
  const t = await seed();
  await prompts(t.targetWs, 18);
  await prompts(t.moving, 5, { frequency: 'Daily' }); // 25 units as Daily, 5 on Standard
  await prompts(t.moving, 1, { frequency: 'Daily', active: false, pausedBy: 'user' });
  const res = await move(t);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const ws = await Workspace.findById(t.moving._id).lean();
  assert.equal(String(ws.organizationId), String(t.target._id));
  assert.equal(await AiTrackerPrompt.countDocuments({ frequency: 'Daily' }), 0, 'active and paused Daily became Weekly');
  assert.equal(await AiTrackerPrompt.countDocuments({ cadenceBeforeClamp: 'Daily' }), 6);
  const cap = await require('../src/services/trackerPromptCapacity').capacity(t.target._id);
  assert.equal(cap.usedUnits, 23);
});

test('Standard target, too full: the refusal names weekly prompts the way the target counts them', async () => {
  const t = await seed();
  await prompts(t.targetWs, 22);
  await prompts(t.moving, 5, { frequency: 'Daily' });
  const res = await move(t);
  assert.equal(res.statusCode, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, 'PROMPT_LIMIT_ON_MOVE');
  assert.equal(res.body.quota.requestedUnits, 5);
  assert.equal(res.body.error, 'This workspace needs room for 5 weekly prompts. The target plan has room for 3. Pause prompts in this workspace or upgrade the target plan first.');
  assert.equal(await AiTrackerPrompt.countDocuments({ frequency: 'Daily' }), 5, 'nothing converted when nothing moved');
});

test('Pro target: Daily prompts keep their cadence and count 5 units', async () => {
  const t = await seed();
  orgTiers.set(String(t.target._id), { tier: 'professional', config: { ...tierOf('professional'), maxAiTrackerDailyPrompts: 2 } });
  await prompts(t.targetWs, 4);
  await prompts(t.moving, 1, { frequency: 'Daily' }); // 4 + 5 = 9 <= 10
  const res = await move(t);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(await AiTrackerPrompt.countDocuments({ frequency: 'Daily' }), 1);
});

test('a busy lock answers the same 409 BUSY whether it is the pool lock or the sites lock', async () => {
  const { OrgLock: Lock } = require('../src/services/orgLock');
  const orgLock = require('../src/services/orgLock');
  const capSvc = require('../src/services/trackerPromptCapacity');
  const realWithLock = orgLock.withLock;
  stub(orgLock, 'withLock', (key, fn) => realWithLock(key, fn, { waitMs: 100 }));
  // Pool lock busy (Standard target has a pool).
  let t = await seed();
  await prompts(t.moving, 2);
  await Lock.create({ key: capSvc.lockKey(t.target._id), owner: 'someone', expiresAt: new Date(Date.now() + 60000) });
  let res = await move(t);
  assert.equal(res.statusCode, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, 'BUSY');
  await clear();
  // Sites lock busy (taken inside the pool lock).
  t = await seed();
  await prompts(t.moving, 2);
  await Lock.create({ key: `sites-create:${t.target._id}`, owner: 'someone', expiresAt: new Date(Date.now() + 60000) });
  res = await move(t);
  assert.equal(res.statusCode, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, 'BUSY');
  const ws = await Workspace.findById(t.moving._id).lean();
  assert.equal(String(ws.organizationId), String(t.source._id), 'nothing moved');
});

test('a locked workspace carries no units', async () => {
  const t = await seed();
  await prompts(t.targetWs, 25);
  await prompts(t.moving, 10);
  await Workspace.updateOne({ _id: t.moving._id }, { $set: { locked: true } });
  const res = await move(t);
  assert.notEqual(res.statusCode, 409);
});
