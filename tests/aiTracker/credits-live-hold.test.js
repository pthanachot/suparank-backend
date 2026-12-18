/**
 * Tracker review: the orphan credit sweep (03:00 cron, startup) keeps the hold
 * of an AI Tracker scan that is still running. Tracker 2.0 refreshes of a big
 * monitor take 40 to 70 minutes, so a 30-minute-old hold is not an orphan by
 * age alone. A stuck scan (monitor not written for 30 minutes) or a hold over
 * 6 hours old is still refunded. Real in-memory Mongo.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const db = require('./helpers/db');
const ledger = require('./helpers/ledger');
const creditService = require('../../src/services/creditService');

before(async () => {
  await db.connect();
  await db.clear();
}, { timeout: 300_000 });

after(async () => {
  await db.disconnect();
});

describe('orphan sweep and live AI Tracker scans', () => {
  it('tracker review: a 40-minute-old hold of a scan still running (monitor written recently) is kept; a stuck or 6-hour-old one is swept', async () => {
    const AiTracker = require('../../src/models/AiTracker');
    const orgId = new mongoose.Types.ObjectId().toString();
    await creditService.grantGeneralCredits(orgId, 500, 'live scan seed');
    const trackerId = new mongoose.Types.ObjectId();
    await AiTracker.collection.insertOne({ _id: trackerId, workspaceId: new mongoose.Types.ObjectId(), name: 'Live', domain: 'acme.com', scanStatus: 'scanning', updatedAt: new Date() });
    await creditService.preDeduct(orgId, null, 150, 'aiTrackerScan', { feature: 'aiTrackerScan', trackerId: trackerId.toString() });
    const orgOid = new mongoose.Types.ObjectId(orgId);
    await ledger.backdateTransactions(mongoose.connection, { organizationId: orgOid, status: 'pending' }, 40 * 60 * 1000);

    let r = await creditService.sweepOrphanedPendingCredits({ logPrefix: '[test]' });
    assert.equal(r.refundedGroups, 0, 'the refresh is still running: its hold stays');
    assert.equal(r.skippedLive, 1);
    assert.equal((await creditService.getBalance(orgId)).total, 350);

    // The monitor stopped writing 31 minutes ago: stuck, the hold is an orphan.
    await AiTracker.collection.updateOne({ _id: trackerId }, { $set: { updatedAt: new Date(Date.now() - 31 * 60 * 1000) } });
    r = await creditService.sweepOrphanedPendingCredits({ logPrefix: '[test]' });
    assert.equal(r.refundedGroups, 1);
    assert.equal((await creditService.getBalance(orgId)).total, 500);

    // A 7-hour-old hold is swept even if the monitor still says scanning.
    await AiTracker.collection.updateOne({ _id: trackerId }, { $set: { updatedAt: new Date() } });
    await creditService.preDeduct(orgId, null, 30, 'aiTrackerScan', { feature: 'aiTrackerScan', trackerId: trackerId.toString() });
    await ledger.backdateTransactions(mongoose.connection, { organizationId: orgOid, status: 'pending' }, 7 * 60 * 60 * 1000);
    r = await creditService.sweepOrphanedPendingCredits({ logPrefix: '[test]' });
    assert.equal(r.refundedGroups, 1);
    await ledger.assertNoPendingTx({ organizationId: orgId }, 'live-hold');
  });

});
