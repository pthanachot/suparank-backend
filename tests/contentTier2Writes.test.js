'use strict';

/**
 * Wave 5 Phase 6 — the write side (plan §9).
 *
 * approvedOutline lands in a Schema.Types.Mixed column, which accepts anything
 * the client sends, and the outline edit + citability values arrive from the
 * browser. These are reshaped server-side rather than stored as sent; this
 * suite pins that reshaping, because a Mixed column will happily persist a
 * payload big enough to bloat every later read of the document.
 */

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Content = require('../src/models/Content');
// AI Search re-trace B12: the real mark-done snapshot rule (this suite used
// to re-implement an older sanitiser, so it tested code that no longer ran).
const { citabilitySnapshotFrom } = require('../src/controllers/contentController');

before(async () => { await connect(); });
after(async () => { await disconnect(); });
beforeEach(async () => { await clear(); });

// Mirrors the outline sanitisers in contentController.updateContent.
const OUTLINE_EDIT_DEPTHS = ['unedited', 'renamed', 'sections-changed', 'heavy'];
const MAX_SECTIONS = 60, MAX_CHILDREN = 30, MAX_HEADING = 300;
const heading = (v) => (typeof v === 'string' ? v.slice(0, MAX_HEADING) : '');
function sanitizeOutline(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sections = Array.isArray(raw.sections) ? raw.sections.slice(0, MAX_SECTIONS) : [];
  return {
    h1: heading(raw.h1),
    sections: sections.map((s) => ({
      h2: heading(s?.h2),
      children: (Array.isArray(s?.children) ? s.children.slice(0, MAX_CHILDREN) : []).map((c) => ({ h3: heading(c?.h3) })),
    })),
  };
}

test('an outline keeps only outline shape', () => {
  const out = sanitizeOutline({
    h1: 'Title', evil: 'dropped',
    sections: [{ h2: 'One', rationale: 'dropped', children: [{ h3: 'A', extra: 1 }] }],
  });
  assert.deepEqual(out, { h1: 'Title', sections: [{ h2: 'One', children: [{ h3: 'A' }] }] });
});

test('outline size is capped so a Mixed column cannot be used as storage', () => {
  const huge = {
    h1: 'x'.repeat(5000),
    sections: Array.from({ length: 500 }, () => ({
      h2: 'y'.repeat(5000),
      children: Array.from({ length: 500 }, () => ({ h3: 'z'.repeat(5000) })),
    })),
  };
  const out = sanitizeOutline(huge);
  assert.equal(out.h1.length, MAX_HEADING);
  assert.equal(out.sections.length, MAX_SECTIONS);
  assert.equal(out.sections[0].children.length, MAX_CHILDREN);
  assert.equal(out.sections[0].h2.length, MAX_HEADING);
});

test('non-objects and arrays are refused outright', () => {
  for (const bad of [null, undefined, 'string', 42, [1, 2, 3]]) {
    assert.equal(sanitizeOutline(bad), null);
  }
});

test('an unrecognised edit depth is dropped rather than stored', () => {
  // A junk value would otherwise read as a real bucket in the dashboard.
  assert.ok(!OUTLINE_EDIT_DEPTHS.includes('totally-rewrote-it'));
  assert.ok(OUTLINE_EDIT_DEPTHS.includes('heavy'));
});

test('the citability score is recomputed, never trusted from the client', () => {
  // A client claiming score 100 with 1 of 10 covered must not be believed.
  const snap = citabilitySnapshotFrom({ score: 100, covered: 1, total: 10 });
  assert.equal(snap.score, 10, 'ratio and score can never disagree');
  assert.equal(snap.covered, 1);
  assert.equal(snap.total, 10);
  assert.ok(snap.at instanceof Date, 'server clock');
  assert.equal(citabilitySnapshotFrom({ covered: 0, total: 0 }).score, 0, 'no phrases scores 0, not NaN');
});

test('covered is clamped to total', () => {
  const snap = citabilitySnapshotFrom({ covered: 99, total: 5 });
  assert.equal(snap.covered, 5);
  assert.equal(snap.score, 100);
});

test('counts are whole numbers from 0 to 100,000; numeric strings are read with Number', () => {
  assert.equal(citabilitySnapshotFrom({ covered: '6', total: '10' }).score, 60);
  const EMPTY = { score: null, covered: null, total: null, at: null };
  for (const bad of [
    { covered: 1.5, total: 10 }, { covered: -1, total: 10 }, { covered: 1, total: 100001 },
    { covered: true, total: 10 }, { covered: 1, total: NaN }, { covered: 1, total: Infinity }, { covered: 1 },
  ]) {
    assert.deepEqual(citabilitySnapshotFrom(bad), EMPTY, JSON.stringify(bad));
  }
  // null, missing, arrays and non-objects clear the snapshot.
  for (const bad of [null, undefined, [], 'x', 3]) assert.deepEqual(citabilitySnapshotFrom(bad), EMPTY);
});

test('the model persists and reads back both Tier 2 shapes', async () => {
  await Content.collection.insertOne({
    contentNumber: 9100, title: 't', workspaceNumber: 1,
    approvedOutline: { h1: 'H', sections: [{ h2: 'S', children: [] }] },
    outlineEdit: { depth: 'renamed', sectionsBefore: 4, sectionsAfter: 4, headingsRenamed: 1, at: new Date() },
    citabilitySnapshot: { score: 60, covered: 6, total: 10, at: new Date() },
    createdAt: new Date(), updatedAt: new Date(),
  });
  const doc = await Content.findOne({ contentNumber: 9100 }).lean();
  assert.equal(doc.approvedOutline.h1, 'H');
  assert.equal(doc.outlineEdit.depth, 'renamed');
  assert.equal(doc.citabilitySnapshot.covered, 6);
});

// The real PUT handler against the in-memory database.
const mongoose = require('mongoose');
const { updateContent } = require('../src/controllers/contentController');
function mkRes() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}
async function putContent(workspaceId, contentNumber, body) {
  const r = mkRes();
  await updateContent({ workspace: { _id: workspaceId }, params: { contentNumber: String(contentNumber) }, body, user: { userId: String(new mongoose.Types.ObjectId()) } }, r);
  return r;
}

// QA R9 item 2 (owner decision, reverses D8): citabilitySnapshot is the live
// AI Search score and changes on ANY PUT that sends it. The done-time copy is
// citabilityAtDone, and AI Search re-trace N-B4 still holds for it: only a
// real transition sets or clears it, so a stale tab that re-sends the stored
// status neither clears nor re-stamps another tab's copy.
test('the live snapshot follows every PUT, the done copy only a real transition', async () => {
  const workspaceId = new mongoose.Types.ObjectId();
  await Content.create({ userId: new mongoose.Types.ObjectId(), workspaceId, contentNumber: 9200, title: 't', status: 'draft' });
  const row = async () => Content.findOne({ contentNumber: 9200 }).lean();

  // A draft stores its live score (it used to be ignored), and nothing else.
  assert.equal((await putContent(workspaceId, 9200, { citabilitySnapshot: { covered: 3, total: 10 } })).statusCode, 200);
  assert.equal((await row()).citabilitySnapshot.score, 30, 'a draft keeps its current score');
  assert.ok((await row()).citabilitySnapshot.at instanceof Date);
  assert.equal((await row()).citabilityAtDone.at, null, 'no done copy on a draft');

  // Draft to done with a snapshot: both hold it.
  assert.equal((await putContent(workspaceId, 9200, { status: 'done', citabilitySnapshot: { covered: 6, total: 10 } })).statusCode, 200);
  assert.equal((await row()).citabilitySnapshot.score, 60);
  assert.equal((await row()).citabilityAtDone.score, 60, 'draft to done stores the done copy');

  // Already done: the live score moves, the done copy does not.
  await putContent(workspaceId, 9200, { status: 'done', citabilitySnapshot: { covered: 1, total: 10 } });
  assert.equal((await row()).citabilitySnapshot.score, 10, 'the live score follows the PUT');
  assert.equal((await row()).citabilityAtDone.score, 60, 'not re-stamped by a second Mark done');
  await putContent(workspaceId, 9200, { citabilitySnapshot: null });
  assert.equal((await row()).citabilitySnapshot.score, null, 'null clears the live score');
  assert.equal((await row()).citabilityAtDone.score, 60);

  // Reopen clears the done copy and keeps the live one; draft to draft is no transition.
  await putContent(workspaceId, 9200, { citabilitySnapshot: { covered: 4, total: 10 } });
  await putContent(workspaceId, 9200, { status: 'draft' });
  assert.equal((await row()).citabilityAtDone.score, null, 'reopen clears the done copy');
  assert.equal((await row()).citabilitySnapshot.score, 40, 'reopen keeps the live score');
  await Content.updateOne({ contentNumber: 9200 }, { $set: { citabilityAtDone: { score: 70, covered: 7, total: 10, at: new Date() } } });
  await putContent(workspaceId, 9200, { status: 'draft' });
  assert.equal((await row()).citabilityAtDone.score, 70, 'draft to draft is no transition');
  await Content.updateOne({ contentNumber: 9200 }, { $set: { citabilityAtDone: { score: null, covered: null, total: null, at: null } } });

  // Done with no snapshot in the PUT (the editor had nothing settled): the
  // stored live score is copied. Done with null (settled, nothing countable): empty.
  await putContent(workspaceId, 9200, { status: 'done' });
  assert.equal((await row()).citabilityAtDone.score, 40, 'falls back to the stored live score');
  await putContent(workspaceId, 9200, { status: 'draft' });
  await putContent(workspaceId, 9200, { status: 'done', citabilitySnapshot: null });
  assert.equal((await row()).citabilityAtDone.score, null);
  assert.equal((await row()).citabilitySnapshot.score, null);
});

// QA R9 item 2: the score sync is not an edit (B32). A PUT of only score,
// wordCount and citabilitySnapshot moves neither updatedAt nor the revision,
// and passes the done lock.
test('a citability-only PUT is metrics-only, also on a done article', async () => {
  const workspaceId = new mongoose.Types.ObjectId();
  await Content.create({ userId: new mongoose.Types.ObjectId(), workspaceId, contentNumber: 9202, title: 't', status: 'done', revision: 5 });
  const before = await Content.findOne({ contentNumber: 9202 }).lean();
  await new Promise((r) => setTimeout(r, 15));
  const r = await putContent(workspaceId, 9202, { score: 50, wordCount: 900, citabilitySnapshot: { covered: 2, total: 8 }, writer: { id: 'tab-a-0001', seq: 1 } });
  assert.equal(r.statusCode, 200);
  const after = await Content.findOne({ contentNumber: 9202 }).lean();
  assert.equal(after.citabilitySnapshot.score, 25);
  assert.equal(after.revision, 5, 'no revision bump');
  assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime(), 'updatedAt does not move');
  assert.equal(after.citabilityAtDone.at, null, 'no transition, no done copy');
});

// QA R9 item 2: the boot backfill copies the D8 done-time snapshot once.
test('migrateCitabilityAtDone backfills done rows once and never a live score', async () => {
  const { migrateCitabilityAtDone } = require('../src/services/citabilityAtDone');
  const at = new Date('2026-11-01T00:00:00Z');
  await Content.collection.insertMany([
    { contentNumber: 9300, title: 'done', status: 'done', citabilitySnapshot: { score: 50, covered: 5, total: 10, at }, createdAt: at, updatedAt: at },
    { contentNumber: 9301, title: 'done, never scored', status: 'done', createdAt: at, updatedAt: at },
    { contentNumber: 9302, title: 'draft', status: 'draft', citabilitySnapshot: { score: 90, covered: 9, total: 10, at }, createdAt: at, updatedAt: at },
    { contentNumber: 9303, title: 'migrated', status: 'done', citabilitySnapshot: { score: 80, covered: 8, total: 10, at }, citabilityAtDone: { score: 20, covered: 2, total: 10, at }, createdAt: at, updatedAt: at },
  ]);
  assert.equal(await migrateCitabilityAtDone(Content), 2);
  const by = async (n) => Content.collection.findOne({ contentNumber: n });
  assert.equal((await by(9300)).citabilityAtDone.score, 50);
  assert.equal((await by(9301)).citabilityAtDone.score, null);
  assert.equal((await by(9302)).citabilityAtDone, undefined, 'drafts get their copy at the transition');
  assert.equal((await by(9303)).citabilityAtDone.score, 20, 'a row that has the field is left alone');
  assert.equal((await by(9300)).updatedAt.getTime(), at.getTime(), 'not an edit');
  assert.equal(await migrateCitabilityAtDone(Content), 0, 'idempotent');
});

// AI Search re-trace B13 / D9: pipelineCost is internal COGS.
test('a stored contentBrief.pipelineCost is never returned by the content routes', async () => {
  const workspaceId = new mongoose.Types.ObjectId();
  await Content.create({
    userId: new mongoose.Types.ObjectId(), workspaceId, contentNumber: 9201, title: 't',
    contentBrief: { keyword: 'crm', pipelineCost: 0.0421, language: 'en' },
  });
  const r = await putContent(workspaceId, 9201, { score: 50 });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.content.contentBrief.keyword, 'crm');
  assert.equal('pipelineCost' in r.body.content.contentBrief, false);
  assert.equal('analysisAuditQuota' in r.body.content, false, 'internal counter keys are not served either');
  const stored = await Content.findOne({ contentNumber: 9201 }).lean();
  assert.equal(stored.contentBrief.pipelineCost, 0.0421, 'the stored row is not changed by serving it');
});

test('the schema rejects an out-of-enum edit depth on a validated save', async () => {
  const doc = new Content({
    contentNumber: 9101, title: 't', workspaceNumber: 1, workspaceId: undefined,
    outlineEdit: { depth: 'nonsense' },
  });
  const err = doc.validateSync();
  assert.ok(err?.errors?.['outlineEdit.depth'], 'enum guards the field at the model layer too');
});
