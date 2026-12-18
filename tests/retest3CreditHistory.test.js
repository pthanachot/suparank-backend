/**
 * AI Tracker Retest 3, T2: the credit history.
 *
 * The tracker charged what it quoted (25 + 5); the rest of the 80 credits the
 * tester saw leave were another tester's Brand Voice runs in the same pool.
 * Nobody could see that. GET /api/org/credits/history now shows ONE row per
 * run, with the action, who ran it, the workspace and the state.
 *
 * Real ledger: a replica-set mongod (creditService runs transactions), the
 * real preDeduct / settle / refund, then the real controller.
 *
 * Run: node --test tests/retest3CreditHistory.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const db = require('./aiTracker/helpers/db');
const creditService = require('../src/services/creditService');
const creditController = require('../src/controllers/creditController');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const User = require('../src/models/User');
const Workspace = require('../src/models/Workspace');
const AiTracker = require('../src/models/AiTracker');
const AiTrackerScan = require('../src/models/AiTrackerScan');
const Content = require('../src/models/Content');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const CreditTransaction = require('../src/models/CreditTransaction');

const { labelFor, stateFor } = creditController._history;

// One mongod for every suite below (the first suite's before() connects).
after(async () => {
  await db.disconnect();
});
// Real runs of one tracker are minutes apart; keep the stamps distinct here.
const tick = () => new Promise((r) => setTimeout(r, 5));

function res() {
  return {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

describe('stateFor / labelFor (pure)', () => {
  it('a held reservation is "held" with the held amount', () => {
    assert.deepEqual(stateFor({ type: 'deduction', amount: -25, statuses: ['pending'] }),
      { state: 'held', credits: 25, delta: -25, reserved: 25 });
  });
  it('a settled run is "charged" net of what settle gave back', () => {
    assert.deepEqual(stateFor({ type: 'deduction', amount: -25, statuses: ['settled'], returned: 5 }),
      { state: 'charged', credits: 20, delta: -20, reserved: 25 });
  });
  it('a refunded run is "refunded 0"', () => {
    assert.deepEqual(stateFor({ type: 'deduction', amount: -5, statuses: ['refunded'], returned: 5 }),
      { state: 'refunded', credits: 0, delta: 0, reserved: 5 });
  });
  it('a run settled at 0 reads as refunded, not charged 0', () => {
    assert.equal(stateFor({ type: 'deduction', amount: -5, statuses: ['settled'], returned: 5 }).state, 'refunded');
  });
  it('grants are "granted"', () => {
    assert.equal(stateFor({ type: 'subscription_grant', amount: 1000 }).state, 'granted');
    assert.equal(labelFor({ type: 'subscription_grant', description: 'Monthly credits granted (2026-12)' }), 'Monthly credits');
  });
  it('labels editor runs from the hold', () => {
    assert.equal(labelFor({ type: 'deduction', metadata: { feature: 'aiAgent', estimatedTotal: 25 } }), 'Full-document AI command');
    assert.equal(labelFor({ type: 'deduction', metadata: { feature: 'aiAgent', estimatedTotal: 2 } }), 'Editor AI command');
    assert.equal(labelFor({ type: 'deduction', metadata: { feature: 'aiChat', estimatedTotal: 1 } }), 'Inline rewrite');
    assert.equal(labelFor({ type: 'deduction', metadata: { feature: 'aiChat', estimatedTotal: 2 } }), 'AI chat message');
    assert.equal(labelFor({ type: 'deduction', metadata: { feature: 'brandVoiceTest', estimatedTotal: 2 } }), 'Brand voice test');
  });
  it('labels tracker runs by the scan trigger, else by the prompt count', () => {
    const scan = { type: 'deduction', metadata: { feature: 'aiTrackerScan', estimatedTotal: 25 } };
    assert.equal(labelFor(scan, 'refresh_all'), 'AI Tracker scan (5 prompts)');
    assert.equal(labelFor(scan, null), 'AI Tracker scan (5 prompts)');
    const one = { type: 'deduction', metadata: { feature: 'aiTrackerScan', estimatedTotal: 5 } };
    assert.equal(labelFor(one, 'single'), 'AI Tracker single-prompt scan');
    assert.equal(labelFor(one, null), 'AI Tracker scan (1 prompt)');
  });
  it('fix round D3: metadata.scope wins over the scan match (a deleted monitor has no scans)', () => {
    assert.equal(labelFor({ type: 'deduction', metadata: { feature: 'aiTrackerScan', estimatedTotal: 5, scope: 'single' } }, null), 'AI Tracker single-prompt scan');
    assert.equal(labelFor({ type: 'deduction', metadata: { feature: 'aiTrackerScan', estimatedTotal: 25, scope: 'all', promptCount: 5 } }, null), 'AI Tracker scan (5 prompts)');
    assert.equal(labelFor({ type: 'deduction', metadata: { feature: 'aiTrackerScan', estimatedTotal: 5, scope: 'all', promptCount: 1 } }, null), 'AI Tracker scan (1 prompt)');
  });
  it('pricing launch: old rows keep the price they were charged at (P15 raised refresh to 15, article to 0)', () => {
    // A launch-priced hold stamps its per-prompt price: 45 held = 3 prompts at 15.
    assert.equal(labelFor({ type: 'deduction', metadata: { feature: 'aiTrackerScan', estimatedTotal: 45, perPromptCredits: 15 } }, null), 'AI Tracker scan (3 prompts)');
    // An old 100-credit article write is still an article write.
    assert.equal(labelFor({ type: 'deduction', metadata: { feature: 'aiAgent', estimatedTotal: 100 } }), 'Article generation');
    // A 0 hold is not read as an article write (articleGenerate costs 0 now).
    assert.notEqual(labelFor({ type: 'deduction', metadata: { feature: 'aiAgent', estimatedTotal: 0 }, deducted: 0 }), 'Article generation');
  });
  it('falls back to the description prefix when metadata has no feature', () => {
    assert.equal(labelFor({ type: 'deduction', description: 'brandVoiceTest: 2 credits', metadata: {} }), 'Brand voice test');
  });
});

describe('GET /api/org/credits/history on the real ledger (report case, shared QA workspace)', () => {
  const orgId = new mongoose.Types.ObjectId();
  const owner = new mongoose.Types.ObjectId(); // the tracker tester
  const bvTester = new mongoose.Types.ObjectId(); // the Brand Voice tester (editor)
  const viewer = new mongoose.Types.ObjectId();
  const wsId = new mongoose.Types.ObjectId();
  const trackerId = new mongoose.Types.ObjectId();
  const contentId = new mongoose.Types.ObjectId();
  let body;

  before(async () => {
    await db.connect();
    await db.clear();
    // Raw inserts: the controller only reads these.
    await Organization.collection.insertOne({ _id: orgId, name: 'QA org', ownerId: owner, isPersonal: false });
    await OrgMember.collection.insertMany([
      { organizationId: orgId, userId: bvTester, role: 'editor', status: 'active' },
      { organizationId: orgId, userId: viewer, role: 'viewer', status: 'active' },
    ]);
    await User.collection.insertMany([
      { _id: owner, userId: 1, email: 'tracker.tester@example.com', profile: { name: 'Tracker Tester' } },
      { _id: bvTester, userId: 2, email: 'bv.tester@example.com', profile: { name: 'Brand Voice Tester' } },
    ]);
    await Workspace.collection.insertOne({ _id: wsId, workspaceNumber: 100001, name: 'QA workspace', organizationId: orgId });
    await AiTracker.collection.insertOne({ _id: trackerId, workspaceId: wsId, name: 'Pipedrive AI Visibility', domain: 'pipedrive.com' });
    await Content.collection.insertOne({ _id: contentId, workspaceId: wsId, title: 'CRM guide' });

    await creditService.grantGeneralCredits(orgId.toString(), 49876, 'QA top-up');
    const ws = wsId.toString();

    // 21:36 full scan: hold 25 (5 prompts), the scan doc, settle 25.
    const scan = await creditService.preDeduct(orgId.toString(), owner.toString(), 25, 'aiTrackerScan',
      { feature: 'aiTrackerScan', trackerId: trackerId.toString(), estimatedCredits: 25, workspaceId: ws });
    await AiTrackerScan.collection.insertOne({ trackerId, startedAt: new Date(), trigger: 'refresh_all', status: 'ready', results: [] });
    await creditService.settle(scan.transactionId, 25);

    // Brand Voice tester, same pool, same minutes: /writer-tone (25), an
    // editor run (2), a voice test (2), an inline rewrite (1).
    const tone = await creditService.preDeduct(orgId.toString(), bvTester.toString(), 25, 'aiAgent',
      { contentId: contentId.toString(), feature: 'aiAgent', workspaceId: ws });
    await creditService.settle(tone.transactionId, 25);
    const edit = await creditService.preDeduct(orgId.toString(), bvTester.toString(), 2, 'aiAgent',
      { contentId: contentId.toString(), feature: 'aiAgent', workspaceId: ws });
    await creditService.settle(edit.transactionId, 2);
    const bv = await creditService.preDeduct(orgId.toString(), bvTester.toString(), 2, 'brandVoiceTest',
      { feature: 'brandVoiceTest', workspaceId: ws });
    await creditService.settle(bv.transactionId, 2);
    const inline = await creditService.preDeduct(orgId.toString(), bvTester.toString(), 1, 'aiChat',
      { contentId: contentId.toString(), feature: 'aiInlineEdit', workspaceId: ws });
    await creditService.settle(inline.transactionId, 1);

    // 21:54 single refresh: hold 5, scan trigger 'single', settle 5.
    await tick();
    const single = await creditService.preDeduct(orgId.toString(), owner.toString(), 5, 'aiTrackerScan',
      { feature: 'aiTrackerScan', trackerId: trackerId.toString(), estimatedCredits: 5, workspaceId: ws });
    await AiTrackerScan.collection.insertOne({ trackerId, startedAt: new Date(), trigger: 'single', status: 'ready', results: [] });
    await creditService.settle(single.transactionId, 5);

    // A failed scan: hold 25, refunded in full.
    await tick();
    const failed = await creditService.preDeduct(orgId.toString(), owner.toString(), 25, 'aiTrackerScan',
      { feature: 'aiTrackerScan', trackerId: trackerId.toString(), estimatedCredits: 25, workspaceId: ws });
    await creditService.refund(failed.transactionId);

    // A scan where 4 of 5 prompts delivered: hold 25, settle 20.
    await tick();
    const partial = await creditService.preDeduct(orgId.toString(), owner.toString(), 25, 'aiTrackerScan',
      { feature: 'aiTrackerScan', trackerId: trackerId.toString(), estimatedCredits: 25, workspaceId: ws });
    await creditService.settle(partial.transactionId, 20);

    // A Brand Voice editor run still waiting for its outcome: held.
    await creditService.preDeduct(orgId.toString(), bvTester.toString(), 2, 'aiAgent',
      { contentId: contentId.toString(), feature: 'aiAgent', workspaceId: ws });

    const r = res();
    await creditController.getCreditHistory({ user: { userId: owner.toString() }, query: { orgId: orgId.toString(), limit: '50' } }, r);
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    body = r.body;
  }, { timeout: 300_000 });

  it('one row per run, newest first (9 runs + the top-up)', () => {
    assert.equal(body.items.length, 10);
    assert.equal(body.pagination.total, 10);
    const times = body.items.map((i) => new Date(i.createdAt).getTime());
    assert.deepEqual(times, [...times].sort((a, b) => b - a));
  });

  it('the 21:36 scan reads "AI Tracker scan (5 prompts)", charged 25, by the tracker tester', () => {
    const scans = body.items.filter((i) => i.label === 'AI Tracker scan (5 prompts)');
    const charged25 = scans.find((i) => i.state === 'charged' && i.credits === 25);
    assert.ok(charged25, JSON.stringify(scans));
    assert.equal(charged25.userName, 'Tracker Tester');
    assert.equal(charged25.userEmail, 'tracker.tester@example.com');
    assert.equal(charged25.workspaceName, 'QA workspace');
    assert.equal(charged25.detail, 'Pipedrive AI Visibility');
    assert.equal(charged25.reserved, 25);
  });

  it('the single refresh reads "AI Tracker single-prompt scan", charged 5', () => {
    const it1 = body.items.find((i) => i.label === 'AI Tracker single-prompt scan');
    assert.ok(it1);
    assert.equal(it1.state, 'charged');
    assert.equal(it1.credits, 5);
  });

  it('Brand Voice runs are named and attributed to the other tester', () => {
    const byLabel = (l) => body.items.filter((i) => i.label === l);
    assert.equal(byLabel('Full-document AI command')[0].credits, 25);
    assert.equal(byLabel('Brand voice test')[0].credits, 2);
    assert.equal(byLabel('Inline rewrite')[0].credits, 1);
    for (const i of body.items.filter((x) => x.userId === bvTester.toString())) {
      assert.equal(i.userName, 'Brand Voice Tester');
    }
    assert.equal(byLabel('Full-document AI command')[0].detail, 'CRM guide');
  });

  it('a refunded failed run shows once, as refunded 0', () => {
    const refunded = body.items.filter((i) => i.state === 'refunded');
    assert.equal(refunded.length, 1);
    assert.equal(refunded[0].credits, 0);
    assert.equal(refunded[0].reserved, 25);
    assert.equal(refunded[0].delta, 0);
  });

  it('a partly delivered scan shows the settled amount (20), not the hold (25)', () => {
    const partial = body.items.filter((i) => i.label === 'AI Tracker scan (5 prompts)' && i.credits === 20);
    assert.equal(partial.length, 1);
    assert.equal(partial[0].state, 'charged');
  });

  it('the run still in progress shows as held', () => {
    const held = body.items.filter((i) => i.state === 'held');
    assert.equal(held.length, 1);
    assert.equal(held[0].credits, 2);
    assert.equal(held[0].label, 'Editor AI command');
  });

  it('the rows add up to the balance change', async () => {
    const spent = body.items.filter((i) => i.state !== 'granted').reduce((s, i) => s - i.delta, 0);
    const balance = await creditService.getBalance(orgId.toString());
    assert.equal(spent, 25 + 25 + 2 + 2 + 1 + 5 + 0 + 20 + 2);
    assert.equal(balance.total, 49876 - spent);
    const grant = body.items.find((i) => i.state === 'granted');
    assert.equal(grant.label, 'Credits added');
    assert.equal(grant.credits, 49876);
  });

  it('pages through runs, not raw rows', async () => {
    const r = res();
    await creditController.getCreditHistory({ user: { userId: owner.toString() }, query: { orgId: orgId.toString(), page: '4', limit: '3' } }, r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.items.length, 1);
    assert.equal(r.body.pagination.totalPages, 4);
    assert.equal(r.body.items[0].label, 'Credits added');
  });

  it('an editor member sees it; a viewer is refused (403)', async () => {
    const ed = res();
    await creditController.getCreditHistory({ user: { userId: bvTester.toString() }, query: { orgId: orgId.toString() } }, ed);
    assert.equal(ed.statusCode, 200);
    const v = res();
    await creditController.getCreditHistory({ user: { userId: viewer.toString() }, query: { orgId: orgId.toString() } }, v);
    assert.equal(v.statusCode, 403);
    assert.equal(v.body.items, undefined);
  });
});

describe('fix round (VERIFY-3): scope label, locked and restricted members, 13-month window', () => {
  const orgId = new mongoose.Types.ObjectId();
  const owner = new mongoose.Types.ObjectId();
  const restricted = new mongoose.Types.ObjectId(); // editor, accessScope 'assigned' to wsA only
  const locked = new mongoose.Types.ObjectId(); // full editor, suspended after a downgrade
  const other = new mongoose.Types.ObjectId(); // another member who ran things in both workspaces
  const wsA = new mongoose.Types.ObjectId();
  const wsB = new mongoose.Types.ObjectId();
  const deletedTracker = new mongoose.Types.ObjectId(); // no AiTracker doc, no scans: deleted
  let owners;
  let scoped;

  before(async () => {
    await Organization.collection.insertOne({ _id: orgId, name: 'Agency', slug: 'agency-fix-round', ownerId: owner, isPersonal: false });
    await OrgMember.collection.insertMany([
      { organizationId: orgId, userId: restricted, role: 'editor', status: 'active', accessScope: 'assigned' },
      { organizationId: orgId, userId: locked, role: 'editor', status: 'active', locked: true },
      { organizationId: orgId, userId: other, role: 'editor', status: 'active' },
    ]);
    await WorkspaceMember.collection.insertMany([
      { organizationId: orgId, workspaceId: wsA, userId: restricted, email: 'r@example.com', role: 'editor', status: 'active' },
      // A viewer seat in wsB does not open wsB's credit rows.
      { organizationId: orgId, workspaceId: wsB, userId: restricted, email: 'r@example.com', role: 'viewer', status: 'active' },
    ]);
    await User.collection.insertMany([
      { _id: owner, userId: 11, email: 'owner@example.com', profile: { name: 'Owner' } },
      { _id: restricted, userId: 12, email: 'r@example.com', profile: { name: 'Restricted Editor' } },
      { _id: other, userId: 13, email: 'other@example.com', profile: { name: 'Other Member' } },
    ]);
    await Workspace.collection.insertMany([
      { _id: wsA, workspaceNumber: 1001, name: 'Client A', organizationId: orgId },
      { _id: wsB, workspaceNumber: 1002, name: 'Client B', organizationId: orgId },
    ]);
    const org = orgId.toString();
    await creditService.grantGeneralCredits(org, 1000, 'Agency top-up');
    // Lane B's metadata on a tracker hold of a monitor since deleted (no scan doc).
    const single = await creditService.preDeduct(org, other.toString(), 5, 'aiTrackerScan', {
      feature: 'aiTrackerScan', trackerId: deletedTracker.toString(), estimatedCredits: 5, workspaceId: wsA.toString(),
      scope: 'single', promptCount: 1, trackerName: 'Pipedrive AI Visibility',
    });
    await creditService.settle(single.transactionId, 5);
    await tick();
    const all = await creditService.preDeduct(org, owner.toString(), 25, 'aiTrackerScan', {
      feature: 'aiTrackerScan', trackerId: deletedTracker.toString(), estimatedCredits: 25, workspaceId: wsA.toString(),
      scope: 'all', promptCount: 5, trackerName: 'Pipedrive AI Visibility',
    });
    await creditService.settle(all.transactionId, 25);
    // creditGate stores req.workspace._id: an ObjectId in metadata.
    await tick();
    const bvA = await creditService.preDeduct(org, restricted.toString(), 2, 'brandVoiceTest', { feature: 'brandVoiceTest', workspaceId: wsA });
    await creditService.settle(bvA.transactionId, 2);
    await tick();
    const bvB = await creditService.preDeduct(org, other.toString(), 2, 'brandVoiceTest', { feature: 'brandVoiceTest', workspaceId: wsB });
    await creditService.settle(bvB.transactionId, 2);
    // A run older than 13 months: outside the window.
    const old = await creditService.preDeduct(org, owner.toString(), 2, 'brandVoiceTest', { feature: 'brandVoiceTest', workspaceId: wsA });
    await creditService.settle(old.transactionId, 2);
    await CreditTransaction.collection.updateMany(
      { 'metadata.groupId': (await CreditTransaction.findById(old.transactionId).lean()).metadata.groupId },
      { $set: { createdAt: new Date(Date.now() - 500 * 86_400_000) } },
    );

    const r1 = res();
    await creditController.getCreditHistory({ user: { userId: owner.toString() }, query: { orgId: org } }, r1);
    assert.equal(r1.statusCode, 200, JSON.stringify(r1.body));
    owners = r1.body;
    const r2 = res();
    await creditController.getCreditHistory({ user: { userId: restricted.toString() }, query: { orgId: org } }, r2);
    assert.equal(r2.statusCode, 200, JSON.stringify(r2.body));
    scoped = r2.body;
  }, { timeout: 300_000 });

  it('D3: scope on the hold names the run, and trackerName survives a deleted monitor', () => {
    const single = owners.items.find((i) => i.label === 'AI Tracker single-prompt scan');
    assert.ok(single, JSON.stringify(owners.items.map((i) => i.label)));
    assert.equal(single.detail, 'Pipedrive AI Visibility');
    const all = owners.items.find((i) => i.label === 'AI Tracker scan (5 prompts)');
    assert.ok(all);
    assert.equal(all.detail, 'Pipedrive AI Visibility');
  });

  it('D8: the owner sees the last 13 months only (5 rows: 4 runs + the top-up)', () => {
    assert.equal(owners.items.length, 5);
    assert.equal(owners.scope, 'all');
    assert.ok(new Date(owners.since).getTime() < Date.now() - 399 * 86_400_000);
  });

  it('D2: a restricted editor sees only runs funded from their assigned workspace', () => {
    assert.equal(scoped.scope, 'assigned');
    assert.deepEqual(
      scoped.items.map((i) => i.workspaceName).sort(),
      ['Client A', 'Client A', 'Client A'],
    );
    assert.equal(scoped.items.some((i) => i.state === 'granted'), false, 'org-level grant hidden');
    assert.equal(scoped.pagination.total, 3);
  });

  it('D2: other people keep their name but lose their email; own rows keep it', () => {
    const others = scoped.items.filter((i) => i.userId !== restricted.toString());
    assert.ok(others.length >= 2);
    for (const i of others) {
      assert.equal(i.userEmail, null);
      assert.ok(i.userName);
    }
    const own = scoped.items.find((i) => i.userId === restricted.toString());
    assert.equal(own.userEmail, 'r@example.com');
  });

  it('D2: a locked (suspended) member is refused, history and balance', async () => {
    const h = res();
    await creditController.getCreditHistory({ user: { userId: locked.toString() }, query: { orgId: orgId.toString() } }, h);
    assert.equal(h.statusCode, 403);
    assert.equal(h.body.items, undefined);
    const b = res();
    await creditController.getCredits({ user: { userId: locked.toString() }, query: { orgId: orgId.toString() } }, b);
    assert.equal(b.statusCode, 403);
    assert.equal(b.body.balance, undefined);
  });

  it('REVIEW-BE #7: GET /credits returns the balance only, no raw ledger rows, for a restricted editor and the owner', async () => {
    for (const userId of [restricted, owner]) {
      const r = res();
      await creditController.getCredits({ user: { userId: userId.toString() }, query: { orgId: orgId.toString() } }, r);
      assert.equal(r.statusCode, 200);
      assert.deepEqual(Object.keys(r.body), ['balance']);
      // 1,000 top-up minus the five runs (5 + 25 + 2 + 2 + the 2 backdated).
      assert.equal(r.body.balance.total, 1000 - 5 - 25 - 2 - 2 - 2);
      // No other member's id or email, and no other workspace, anywhere.
      const text = JSON.stringify(r.body);
      for (const s of [other.toString(), 'other@example.com', 'owner@example.com', wsB.toString()]) {
        assert.equal(text.includes(s), false, `${s} leaked`);
      }
    }
  });
});
