'use strict';
/**
 * QA Retest 4, S9: a tab opened before a scan never noticed it.
 *
 * The tab now asks the cheap scan-status route whether a scan runs, and
 * compares the monitor's `updatedAt` there with the one its dashboard was
 * loaded with: a newer stamp means a scan or a single refresh ran elsewhere
 * (even one that started and ended between two checks), so it re-reads the
 * dashboard. Both bodies must carry the same stamp.
 *
 * Pure: AiTracker.findOne is stubbed, no database.
 */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const AiTracker = require('../../src/models/AiTracker');
const aiTrackerController = require('../../src/controllers/aiTrackerController');

const realFindOne = AiTracker.findOne;
afterEach(() => { AiTracker.findOne = realFindOne; });

const STAMP = new Date('2026-12-08T07:45:12.345Z');

function trackerDoc(over = {}) {
  return new AiTracker({
    workspaceId: new mongoose.Types.ObjectId(),
    domain: 'example.com',
    name: 'Example monitor',
    defaultModels: ['chatgpt'],
    scanStatus: 'ready',
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: STAMP,
    ...over,
  });
}

function fakeRes() {
  return { body: null, statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

describe('S9: the monitor stamp in the scan-status poll and the dashboard', () => {
  it('GET /scan (legacy route) returns updatedAt as ISO', async () => {
    const doc = trackerDoc();
    AiTracker.findOne = async () => doc;
    const res = fakeRes();
    await aiTrackerController.getScanStatus({ workspace: { _id: doc.workspaceId } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, 'ready');
    assert.equal(res.body.updatedAt, STAMP.toISOString());
  });

  it('GET /monitors/:id/scan returns the same stamp, also mid-scan', async () => {
    // A live scan: written moments ago (an older one would be recovered as stuck).
    const fresh = new Date(Date.now() - 60 * 1000);
    const doc = trackerDoc({ scanStatus: 'scanning', scanScope: 'single', updatedAt: fresh });
    AiTracker.findOne = async () => doc;
    const res = fakeRes();
    await aiTrackerController.getMonitorScanStatus({ workspace: { _id: doc.workspaceId }, params: { monitorId: doc._id.toString() } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, 'scanning');
    assert.equal(res.body.scanScope, 'single');
    assert.equal(res.body.updatedAt, fresh.toISOString());
  });

  it('trace round: a scan stuck for over 30 minutes is recovered by the status read (no endless poll)', async () => {
    const db = require('./helpers/db');
    await db.connect();
    try {
      AiTracker.findOne = realFindOne;
      const workspaceId = new mongoose.Types.ObjectId();
      const stuck = await AiTracker.create({ workspaceId, domain: 'example.com', name: 'S9 stuck', scanStatus: 'scanning' });
      const live = await AiTracker.create({ workspaceId: new mongoose.Types.ObjectId(), domain: 'example.org', name: 'S9 live', scanStatus: 'scanning' });
      // Age the stuck one past 30 minutes (the collection write keeps the stamp as set).
      await AiTracker.collection.updateOne({ _id: stuck._id }, { $set: { updatedAt: new Date(Date.now() - 31 * 60 * 1000) } });

      const res = fakeRes();
      await aiTrackerController.getMonitorScanStatus({ workspace: { _id: workspaceId }, params: { monitorId: stuck._id.toString() } }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.status, 'failed');
      assert.match(res.body.error, /automatically recovered/);

      const res2 = fakeRes();
      await aiTrackerController.getMonitorScanStatus({ workspace: { _id: live.workspaceId }, params: { monitorId: live._id.toString() } }, res2);
      assert.equal(res2.body.status, 'scanning', 'a scan written recently is left alone');
    } finally {
      await db.disconnect();
    }
  });

  it("the dashboard's tracker state carries the same stamp", () => {
    const state = trackerDoc().toTrackerState();
    assert.equal(state.updatedAt, STAMP.toISOString());
  });

  it('a scan write (the shape executeScan ends with) moves the stamp the poll serves', async () => {
    const db = require('./helpers/db');
    await db.connect();
    try {
      AiTracker.findOne = realFindOne;
      const workspaceId = new mongoose.Types.ObjectId();
      const created = await AiTracker.create({ workspaceId, domain: 'example.com', name: 'S9 stamp', scanStatus: 'ready' });
      const before = created.updatedAt.getTime();
      await new Promise((r) => setTimeout(r, 5));
      // A single refresh ends like this and does not move lastScanAt.
      await AiTracker.findByIdAndUpdate(created._id, {
        $set: { scanStatus: 'ready', scanProgress: 100, scanError: null, scanScope: 'all', scanPromptId: null },
      });
      const res = fakeRes();
      await aiTrackerController.getScanStatus({ workspace: { _id: workspaceId } }, res);
      assert.ok(Date.parse(res.body.updatedAt) > before, 'the poll stamp is newer than the one loaded before the scan');
      const reread = await AiTracker.findById(created._id);
      assert.equal(reread.toTrackerState().updatedAt, res.body.updatedAt, 'dashboard and poll agree after the write');
      assert.equal(reread.lastScanAt, null);
    } finally {
      await db.disconnect();
    }
  });

  it('a monitor without a stamp says null (never a crash)', async () => {
    const doc = trackerDoc({ updatedAt: undefined });
    doc.updatedAt = undefined;
    AiTracker.findOne = async () => doc;
    const res = fakeRes();
    await aiTrackerController.getScanStatus({ workspace: { _id: doc.workspaceId } }, res);
    assert.equal(res.body.updatedAt, null);
    assert.equal(doc.toTrackerState().updatedAt, null);
  });
});
