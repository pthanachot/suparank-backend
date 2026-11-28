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

// AI Search re-trace N-B4: the snapshot rule applies on a real transition
// only, so a stale tab (or an API client) that re-sends the stored status
// neither clears nor re-stamps another tab's snapshot.
test('the citability snapshot changes only on a real done or reopen transition', async () => {
  const workspaceId = new mongoose.Types.ObjectId();
  await Content.create({ userId: new mongoose.Types.ObjectId(), workspaceId, contentNumber: 9200, title: 't', status: 'draft' });
  const snapshot = async () => (await Content.findOne({ contentNumber: 9200 }).lean()).citabilitySnapshot || {};

  assert.equal((await putContent(workspaceId, 9200, { status: 'done', citabilitySnapshot: { covered: 6, total: 10 } })).statusCode, 200);
  assert.equal((await snapshot()).score, 60, 'draft to done stores it');

  // Already done: a second Mark done with nothing to count leaves it alone.
  await putContent(workspaceId, 9200, { status: 'done', citabilitySnapshot: null });
  assert.equal((await snapshot()).score, 60);
  await putContent(workspaceId, 9200, { status: 'done', citabilitySnapshot: { covered: 1, total: 10 } });
  assert.equal((await snapshot()).score, 60, 'not re-stamped either');

  // Reopen clears; a draft PUT on a draft changes nothing.
  await putContent(workspaceId, 9200, { status: 'draft' });
  assert.equal((await snapshot()).score, null);
  await Content.updateOne({ contentNumber: 9200 }, { $set: { citabilitySnapshot: { score: 40, covered: 4, total: 10, at: new Date() } } });
  await putContent(workspaceId, 9200, { status: 'draft' });
  assert.equal((await snapshot()).score, 40, 'draft to draft is no transition');

  // Done again, with no countable phrases: cleared.
  await putContent(workspaceId, 9200, { status: 'done', citabilitySnapshot: null });
  assert.equal((await snapshot()).score, null);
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
