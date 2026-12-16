/**
 * AI Tracker Retest 4, U17: the credit history.
 *
 * The tester saw "Credits are shared by everyone in this organization" over
 * rows that all said "Personal credits", one row named "avatarCreate", and no
 * way to filter by feature. Now:
 *  - the response counts, over every page, how many runs drew only on the
 *    member's own free credits (pool user_free) and how many on the shared
 *    pool, so the note under the heading can say the right thing;
 *  - every ledger key has a name, and an unknown key is turned into words;
 *  - ?feature= filters on the server, before grouping and paging.
 *
 * Real ledger: a replica-set mongod, the real grantFreeCredits / preDeduct /
 * settle, then the real controller.
 *
 * Run: node --test tests/lowL5CreditHistory.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const db = require('./aiTracker/helpers/db');
const creditService = require('../src/services/creditService');
const creditController = require('../src/controllers/creditController');
const Organization = require('../src/models/Organization');
const User = require('../src/models/User');
const Workspace = require('../src/models/Workspace');
const CreditTransaction = require('../src/models/CreditTransaction');
const { CREDIT_COSTS } = require('../src/config/creditCosts');
const { CREDIT_ACTION_TO_PERMISSION } = require('../src/config/creditActionPermissions');

const { labelFor, humanizeKey, FEATURE_GROUPS, SIMPLE_LABELS } = creditController._history;

after(async () => {
  await db.disconnect();
});
const tick = () => new Promise((r) => setTimeout(r, 5));

function res() {
  return {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

async function history(userId, query) {
  const r = res();
  await creditController.getCreditHistory({ user: { userId: String(userId) }, query }, r);
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  return r.body;
}

describe('U17 labels: every key has a name, none shows raw', () => {
  const gateKeys = ['aiChat', 'aiAgent', 'aiInlineEdit', 'aiTrackerScan', 'writingQualityAudit'];
  const permissionKeys = Object.keys(CREDIT_ACTION_TO_PERMISSION);
  const allKeys = [...new Set([...Object.keys(CREDIT_COSTS), ...permissionKeys, ...gateKeys])];

  it('the reported row: avatarCreate reads "Avatar created"', () => {
    assert.equal(labelFor({ type: 'deduction', metadata: { feature: 'avatarCreate', estimatedTotal: 10 } }), 'Avatar created');
    assert.equal(labelFor({ type: 'deduction', description: 'avatarCreate: 10 credits', metadata: {} }), 'Avatar created');
  });

  it(`every key in creditCosts, creditActionPermissions and the gates gets a non-camelCase label (${allKeys.length} keys)`, () => {
    for (const key of allKeys) {
      const label = labelFor({ type: 'deduction', metadata: { feature: key, estimatedTotal: 5 } }, null);
      assert.ok(label && label !== key, `${key} -> ${label}`);
      assert.doesNotMatch(label, /[a-z][A-Z]/, `${key} -> ${label}`);
    }
  });

  it('every creditCosts key has a hand-written name (not only the fallback)', () => {
    const handled = new Set(['aiTrackerScan', 'aiChat', 'aiChatMessage', 'aiInlineEdit', 'aiAgent']);
    for (const key of Object.keys(CREDIT_COSTS)) {
      assert.ok(SIMPLE_LABELS[key] || handled.has(key), `no name for ${key}`);
    }
  });

  it('an unknown future key is turned into words', () => {
    assert.equal(humanizeKey('seoBriefExport'), 'Seo brief export');
    assert.equal(humanizeKey('aiSummary'), 'AI summary');
    assert.equal(humanizeKey('bulk_import'), 'Bulk import');
    assert.equal(labelFor({ type: 'deduction', metadata: { feature: 'seoBriefExport' } }), 'Seo brief export');
    // A prototype name is not a label.
    assert.equal(labelFor({ type: 'deduction', metadata: { feature: 'constructor' } }), 'Constructor');
  });

  it('every creditCosts key belongs to one filter group', () => {
    const grouped = new Set(Object.values(FEATURE_GROUPS).flat());
    for (const key of [...Object.keys(CREDIT_COSTS), ...gateKeys]) assert.ok(grouped.has(key), `${key} has no filter group`);
  });
});

describe('U17 on the real ledger: a member spending their own free credits (the tester case)', () => {
  const orgId = new mongoose.Types.ObjectId();
  const owner = new mongoose.Types.ObjectId();
  const wsId = new mongoose.Types.ObjectId();
  let all;

  before(async () => {
    await db.connect();
    await db.clear();
    await Organization.collection.insertOne({ _id: orgId, name: 'Free org', slug: 'free-org-l5', ownerId: owner, isPersonal: true });
    await User.collection.insertOne({ _id: owner, userId: 501, email: 'free.tester@example.com', profile: { name: 'Free Tester' } });
    await Workspace.collection.insertOne({ _id: wsId, workspaceNumber: 500001, name: 'My workspace', organizationId: orgId });
    // No org credits at all: every run draws on the member's free credits.
    await creditService.grantFreeCredits(owner.toString(), 200, 'Free-tier initial credits');
    const org = orgId.toString();
    const ws = wsId.toString();
    const run = async (amount, feature, meta = {}) => {
      const r = await creditService.preDeduct(org, owner.toString(), amount, feature, { feature, workspaceId: ws, ...meta });
      await creditService.settle(r.transactionId, amount);
      await tick();
    };
    await run(25, 'aiTrackerScan', { scope: 'all', promptCount: 5, trackerName: 'Pipedrive AI Visibility' });
    await run(5, 'aiTrackerScan', { scope: 'single', promptCount: 1 });
    await run(2, 'brandVoiceTest');
    await run(2, 'avatarTest');
    // Written before avatarCreate was switched off (Dec 2026): the raw key the tester saw.
    await run(10, 'avatarCreate');
    await run(2, 'aiAgent');
    await run(3, 'keywordLookup');
    // An older row with no metadata.feature: only the description names it.
    const legacy = await creditService.preDeduct(org, owner.toString(), 2, 'brandVoiceTest', { workspaceId: ws });
    // 2 credits from one pool: one ledger row.
    await CreditTransaction.updateOne({ _id: legacy.transactionId }, { $unset: { 'metadata.feature': '' } });
    await creditService.settle(legacy.transactionId, 2);
    all = await history(owner, { orgId: org, limit: '50' });
  }, { timeout: 300_000 });

  it('every run is personal, and poolMix says so over the whole list', () => {
    assert.equal(all.items.length, 8);
    assert.ok(all.items.every((i) => i.personal === true));
    assert.deepEqual(all.poolMix, { personal: 8, shared: 0 });
    assert.equal(all.feature, null);
  });

  it('no row shows a raw key', () => {
    for (const i of all.items) assert.doesNotMatch(i.label, /^[a-z]+[A-Z]/, i.label);
    assert.ok(all.items.some((i) => i.label === 'Avatar created'));
  });

  it('feature=brandVoice: only Brand Voice runs, including the description-only row; total and pages follow the filter', async () => {
    const bv = await history(owner, { orgId: orgId.toString(), feature: 'brandVoice', limit: '2' });
    assert.equal(bv.feature, 'brandVoice');
    assert.equal(bv.pagination.total, 4); // brandVoiceTest x2, avatarTest, avatarCreate
    assert.equal(bv.pagination.totalPages, 2);
    assert.equal(bv.items.length, 2);
    const p2 = await history(owner, { orgId: orgId.toString(), feature: 'brandVoice', limit: '2', page: '2' });
    const labels = [...bv.items, ...p2.items].map((i) => i.label).sort();
    assert.deepEqual(labels, ['Avatar created', 'Avatar test', 'Brand voice test', 'Brand voice test']);
    assert.deepEqual(bv.poolMix, { personal: 4, shared: 0 });
  });

  it('feature=tracker, editor and keywords split the rest', async () => {
    const t = await history(owner, { orgId: orgId.toString(), feature: 'tracker' });
    assert.deepEqual(t.items.map((i) => i.label).sort(), ['AI Tracker scan (5 prompts)', 'AI Tracker single-prompt scan']);
    const e = await history(owner, { orgId: orgId.toString(), feature: 'editor' });
    assert.deepEqual(e.items.map((i) => i.label), ['Editor AI command']);
    const k = await history(owner, { orgId: orgId.toString(), feature: 'keywords' });
    assert.deepEqual(k.items.map((i) => i.label), ['Keyword lookup']);
    const c = await history(owner, { orgId: orgId.toString(), feature: 'credits' });
    assert.equal(c.items.length, 0); // the free grant is the user's, not the org's
  });

  it('an unknown filter value is ignored (all rows, feature null), never a 500', async () => {
    for (const bad of ['$where', 'constructor', '__proto__', 'toString']) {
      const x = await history(owner, { orgId: orgId.toString(), feature: bad });
      assert.equal(x.feature, null, bad);
      assert.equal(x.items.length, 8, bad);
    }
  });
});

describe('U17 on the real ledger: a shared pool, then one run spills into personal credits', () => {
  const orgId = new mongoose.Types.ObjectId();
  const owner = new mongoose.Types.ObjectId();
  const wsId = new mongoose.Types.ObjectId();

  before(async () => {
    await Organization.collection.insertOne({ _id: orgId, name: 'Team org', slug: 'team-org-l5', ownerId: owner, isPersonal: false });
    await User.collection.insertOne({ _id: owner, userId: 502, email: 'team.owner@example.com', profile: { name: 'Team Owner' } });
    await Workspace.collection.insertOne({ _id: wsId, workspaceNumber: 500002, name: 'Client', organizationId: orgId });
    const org = orgId.toString();
    await creditService.grantGeneralCredits(org, 30, 'Team top-up');
    await creditService.grantFreeCredits(owner.toString(), 50);
    const run = async (amount, feature) => {
      const r = await creditService.preDeduct(org, owner.toString(), amount, feature, { feature, workspaceId: wsId.toString() });
      await creditService.settle(r.transactionId, amount);
      await tick();
    };
    await run(25, 'aiTrackerScan'); // shared pool only
    await run(10, 'brandVoiceTest'); // 5 shared + 5 personal: not "personal"
    await run(2, 'brandVoiceTest'); // personal only
  }, { timeout: 300_000 });

  it('poolMix counts shared runs (grant included) and personal runs apart', async () => {
    const b = await history(owner, { orgId: orgId.toString() });
    assert.equal(b.items.length, 4);
    assert.deepEqual(b.poolMix, { personal: 1, shared: 3 });
    const personal = b.items.filter((i) => i.personal);
    assert.equal(personal.length, 1);
    assert.equal(personal[0].credits, 2);
  });

  it('feature=credits lists only the plan and top-up rows', async () => {
    const c = await history(owner, { orgId: orgId.toString(), feature: 'credits' });
    assert.deepEqual(c.items.map((i) => i.label), ['Credits added']);
    assert.deepEqual(c.poolMix, { personal: 0, shared: 1 });
  });
});
