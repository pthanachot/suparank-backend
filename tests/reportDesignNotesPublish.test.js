/**
 * Client Reports QA pass (crq, 2026-12-16), Lane A2, against a REAL
 * (in-memory) MongoDB. Controllers are called with a fake req like
 * reportDesignController.test.js.
 *
 *  - C3/C4 per-report notes: effectiveNote / noteForShare, PUT notes in both
 *    modes, the noteSync switch (copy on turning it off), new designs false,
 *    legacy designs (field absent) treated as true.
 *  - H3 publish: conflicts, not_generated, future month, layoutChanged,
 *    getPublishedForShare, delete revokes the design links (A1 stub).
 *  - C5 update from template: keepLocal merge, dry run preview, undo.
 *  - H4 isDefault true refused without a paid plan; false always allowed.
 *  - Monthly email binding hashes the default design's effective note.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const ReportDesign = require('../src/models/ReportDesign');
const ReportSnapshot = require('../src/models/ReportSnapshot');
const ReportDelivery = require('../src/models/ReportDelivery');
const OrgReportTemplate = require('../src/models/OrgReportTemplate');
const Subscription = require('../src/models/Subscription');
const controller = require('../src/controllers/reportDesignController');
const deliveryController = require('../src/controllers/reportDeliveryController');
const svc = require('../src/services/reportDesignService');
const reportService = require('../src/services/reportService');
const monthlyReportService = require('../src/services/monthlyReportService');
const reportEmailService = require('../src/services/reportEmailService');
const auditService = require('../src/services/auditService');

const { ObjectId } = mongoose.Types;
const WS = new ObjectId();
const OTHER_WS = new ObjectId();
const FREE_WS = new ObjectId();
const ORG = new ObjectId();
const FREE_ORG = new ObjectId();
const USER = new ObjectId();
const OCT = '2026-10';
const NOV = '2026-11';

const WORKSPACE = { _id: WS, organizationId: ORG, workspaceNumber: 7 };

let audits = [];
const real = {
  fromReq: auditService.fromReq,
  designShareSummaries: reportService.designShareSummaries,
  revokeDesignShares: reportService.revokeDesignShares,
  generateSnapshot: reportService.generateSnapshot,
};

before(async () => {
  await connect();
  await Promise.all([ReportDesign.init(), ReportSnapshot.init(), ReportDelivery.init()]);
});
after(async () => {
  await disconnect();
});
beforeEach(async () => {
  await clear();
  await Subscription.create({ organizationId: ORG, planId: 'agency-monthly', status: 'active', stripeSubscriptionId: 'sub_a2_paid' });
  audits = [];
  auditService.fromReq = (req, entry) => {
    audits.push(entry);
  };
});
afterEach(() => {
  auditService.fromReq = real.fromReq;
  reportService.designShareSummaries = real.designShareSummaries;
  reportService.revokeDesignShares = real.revokeDesignShares;
  reportService.generateSnapshot = real.generateSnapshot;
});

function mkRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b) => {
    res.body = b;
    return res;
  };
  return res;
}

async function call(handler, { body, params = {}, workspace = WORKSPACE } = {}) {
  const res = mkRes();
  await handler(
    { workspace, workspaceRole: 'owner', params: { workspaceNumber: '7', ...params }, body, user: { userId: String(USER) } },
    res
  );
  return res;
}

const heading = (id, text, y = 48) => ({ id, type: 'heading', x: 48, y, props: { text } });
const docOf = (pages) => ({ schemaVersion: 1, format: 'a4-portrait', theme: { accent: '#2b5be8', font: 'geist' }, pages });
const page = (id, blocks, name = '') => ({ id, name, background: 'white', blocks });
const sha1 = (v) => crypto.createHash('sha1').update(JSON.stringify(v)).digest('hex');

const create = (body, opts = {}) => call(controller.createDesign, { body, ...opts });
const get = (id, opts = {}) => call(controller.getDesign, { params: { designId: String(id) }, ...opts });
const list = (opts = {}) => call(controller.listDesigns, opts);
const patch = (id, body, opts = {}) => call(controller.updateDesign, { params: { designId: String(id) }, body, ...opts });
const del = (id, opts = {}) => call(controller.deleteDesign, { params: { designId: String(id) }, ...opts });
const dup = (id, opts = {}) => call(controller.duplicateDesign, { params: { designId: String(id) }, ...opts });
const putNote = (id, period, body, opts = {}) =>
  call(controller.saveNote, { params: { designId: String(id), period }, body, ...opts });
const publish = (id, body, opts = {}) => call(controller.publishDesign, { params: { designId: String(id) }, body, ...opts });
const updFromT = (id, body, opts = {}) => call(controller.updateFromTemplate, { params: { designId: String(id) }, body, ...opts });
const undo = (id, body, opts = {}) => call(controller.undoTemplateUpdate, { params: { designId: String(id) }, body, ...opts });

async function snapshot(period, commentary, workspaceId = WS) {
  return ReportSnapshot.create({
    workspaceId,
    organizationId: ORG,
    period,
    generatedAt: new Date('2026-12-05T10:00:00Z'),
    data: { workspaceName: 'Acme', ...(commentary !== undefined && { commentary }) },
  });
}

/** A design stored before this pass: no noteSync, no notes, no published. */
async function legacyDesign(extra = {}) {
  const { insertedId } = await ReportDesign.collection.insertOne({
    workspaceId: WS, organizationId: ORG, name: 'Legacy', templateKey: null, isDefault: false, version: 1,
    doc: svc.sanitizeDoc(docOf([page('p1', [heading('h1', 'Old')])])),
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  });
  return String(insertedId);
}

async function newDesign(name = 'Pipedrive monthly', doc = docOf([page('p1', [heading('h1', 'Hello {{client}}')])])) {
  const r = await create({ name, doc });
  assert.equal(r.statusCode, 201, JSON.stringify(r.body));
  return r.body.design;
}

// ─── effectiveNote / noteSync defaults ───────────────────────────

describe('effectiveNote and the noteSync default', () => {
  it('legacy (absent) and true show the shared note; false shows the own note; null design = shared', () => {
    const snap = { data: { commentary: 'Shared' } };
    assert.equal(svc.effectiveNote({}, NOV, snap), 'Shared', 'absent = sync on');
    assert.equal(svc.effectiveNote({ noteSync: true, notes: { [NOV]: 'Own' } }, NOV, snap), 'Shared');
    assert.equal(svc.effectiveNote({ noteSync: false, notes: { [NOV]: 'Own' } }, NOV, snap), 'Own');
    assert.equal(svc.effectiveNote({ noteSync: false, notes: { [NOV]: 'Own' } }, OCT, snap), '', 'no own note that month');
    assert.equal(svc.effectiveNote({ noteSync: false }, NOV, snap), '');
    assert.equal(svc.effectiveNote(null, NOV, snap), 'Shared');
    assert.equal(svc.effectiveNote({}, NOV, { data: {} }), '');
    assert.equal(svc.effectiveNote({}, NOV, null), '');
  });

  it('new designs are created with noteSync false and no notes; a legacy design serializes as true', async () => {
    const d = await newDesign();
    assert.equal(d.noteSync, false);
    assert.deepStrictEqual(d.notes, {});
    assert.equal(d.published, null);
    assert.equal(d.templateUndo, null);
    assert.equal((await ReportDesign.findById(d.id).lean()).noteSync, false);

    const id = await legacyDesign();
    const g = await get(id);
    assert.equal(g.body.design.noteSync, true);
    assert.deepStrictEqual(g.body.design.notes, {});
    assert.equal((await ReportDesign.findById(id).lean()).noteSync, undefined, 'a read never writes the field');
  });

  it('duplicate copies noteSync and notes (a legacy source stays synced)', async () => {
    const d = await newDesign();
    await putNote(d.id, NOV, { text: 'Own Nov' });
    const copy = (await dup(d.id)).body.design;
    assert.equal(copy.noteSync, false);
    assert.deepStrictEqual(copy.notes, { [NOV]: 'Own Nov' });
    const legacyCopy = (await dup(await legacyDesign())).body.design;
    assert.equal(legacyCopy.noteSync, true);
    assert.equal((await ReportDesign.findById(legacyCopy.id).lean()).noteSync, undefined);
  });

  it('a design from an agency template (also the bulk apply path) is created with noteSync false', async () => {
    const t = await OrgReportTemplate.create({ organizationId: ORG, name: 'T', doc: docOf([page('p1', [heading('h1', 'T')])]), docSig: 'x' });
    const d = await svc.createDesignFromOrgTemplate({ workspaceId: WS, organizationId: ORG, name: 'From T', template: t.toObject(), applyId: `${t._id}:apply-0001` });
    assert.equal(d.noteSync, false);
    const stored = await ReportDesign.findById(d.id).lean();
    assert.equal(stored.noteSync, false);
    assert.deepStrictEqual(stored.notes, {});
    assert.deepStrictEqual(stored.orgTemplateBlockIds, ['h1']);
  });
});

// ─── PUT notes ───────────────────────────────────────────────────

describe('PUT notes/:period', () => {
  it('own note (sync off): trimmed, stored on the design only, no version or updatedAt bump; "" clears', async () => {
    const d = await newDesign();
    await snapshot(NOV, 'Shared Nov');
    const before = await ReportDesign.findById(d.id).lean();

    const r = await putNote(d.id, NOV, { text: '  Our take for November  ' });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body, { note: { period: NOV, text: 'Our take for November', sync: false } });
    const after1 = await ReportDesign.findById(d.id).lean();
    assert.equal(after1.notes[NOV], 'Our take for November');
    assert.equal(after1.version, before.version);
    assert.equal(after1.updatedAt.getTime(), before.updatedAt.getTime());
    assert.equal((await ReportSnapshot.findOne({ workspaceId: WS, period: NOV }).lean()).data.commentary, 'Shared Nov', 'shared note untouched');
    const audit = audits.find((a) => a.action === 'report.design_note');
    assert.deepStrictEqual(audit.meta, { name: 'Pipedrive monthly', period: NOV, sync: false });
    assert.equal(audit.dedupeMinutes, 30);

    const cleared = await putNote(d.id, NOV, { text: '' });
    assert.equal(cleared.body.note.text, '');
    assert.ok(!(NOV in (await ReportDesign.findById(d.id).lean()).notes));
  });

  it('shared note (sync on, legacy): writes the month snapshot and answers the report; the design is untouched', async () => {
    const id = await legacyDesign();
    await snapshot(NOV, 'Old shared');
    const r = await putNote(id, NOV, { text: 'Everyone sees this' });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.note, { period: NOV, text: 'Everyone sees this', sync: true });
    assert.equal(r.body.report.period, NOV);
    assert.ok(r.body.report.generatedAt);
    assert.equal((await ReportSnapshot.findOne({ workspaceId: WS, period: NOV }).lean()).data.commentary, 'Everyone sees this');
    const stored = await ReportDesign.findById(id).lean();
    assert.equal(stored.version, 1);
    assert.equal(stored.notes, undefined);
  });

  it('shared note for a month with no snapshot generates it with the note', async () => {
    const id = await legacyDesign();
    const calls = [];
    reportService.generateSnapshot = async (workspaceId, period, opts) => {
      calls.push([String(workspaceId), period, opts]);
      return snapshot(period, opts.commentary);
    };
    const r = await putNote(id, OCT, { text: 'First note' });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(calls, [[String(WS), OCT, { commentary: 'First note' }]]);
    assert.equal(r.body.report.period, OCT);
  });

  it('400 for a bad period, a future month, a non-string or too long text; 404 for another workspace', async () => {
    const d = await newDesign();
    for (const period of ['2026-13', 'nov', '2099-01']) {
      assert.equal((await putNote(d.id, period, { text: 'x' })).statusCode, 400, period);
    }
    assert.equal((await putNote(d.id, NOV, { text: 5 })).statusCode, 400);
    assert.equal((await putNote(d.id, NOV, {})).statusCode, 400);
    const long = await putNote(d.id, NOV, { text: 'y'.repeat(1501) });
    assert.equal(long.statusCode, 400);
    assert.doesNotMatch(long.body.error, /—/);
    assert.equal((await putNote(d.id, NOV, { text: 'y'.repeat(1500) })).statusCode, 200);
    const other = await putNote(d.id, NOV, { text: 'x' }, { workspace: { _id: OTHER_WS, organizationId: ORG } });
    assert.equal(other.statusCode, 404);
  });
});

// ─── noteSync switch ─────────────────────────────────────────────

describe('PATCH { noteSync }', () => {
  it('turning sync off makes the own notes the shared notes it showed (flag-only: no version bump); on keeps them', async () => {
    // Wave 2: an older own note (Oct) no longer comes back; a month with a
    // snapshot shows exactly the shared note it showed while synced.
    const id = await legacyDesign({ notes: { [OCT]: 'Old own' } });
    await snapshot(OCT, 'Shared Oct');
    await snapshot(NOV, 'Shared Nov');
    await snapshot('2026-09', '');

    const off = await patch(id, { version: 1, noteSync: false });
    assert.equal(off.statusCode, 200, JSON.stringify(off.body));
    assert.equal(off.body.design.noteSync, false);
    assert.deepStrictEqual(off.body.design.notes, { [OCT]: 'Shared Oct', [NOV]: 'Shared Nov' });
    assert.equal(off.body.design.version, 1);
    assert.equal(
      (await ReportDesign.findById(id).lean()).updatedAt.getTime(),
      new Date('2026-01-01T00:00:00Z').getTime(),
      'not a layout edit: the Reports home order stays'
    );
    const foreign = await patch(id, { version: 1, noteSync: true }, { workspace: { _id: OTHER_WS, organizationId: ORG } });
    assert.equal(foreign.statusCode, 404);
    assert.equal((await ReportDesign.findById(id).lean()).noteSync, false, 'another workspace changes nothing');
    const audit = audits.find((a) => a.action === 'report.design_update' && a.meta.noteSync === false);
    assert.equal(audit.dedupeMinutes, 0);

    const on = await patch(id, { version: 1, noteSync: true });
    assert.equal(on.body.design.noteSync, true);
    assert.deepStrictEqual(on.body.design.notes, { [OCT]: 'Shared Oct', [NOV]: 'Shared Nov' }, 'own notes kept');
  });

  it('turning it off when it is already off copies nothing (what the client sees never changes)', async () => {
    const d = await newDesign();
    await snapshot(NOV, 'Shared Nov');
    const r = await patch(d.id, { version: 99, noteSync: false });
    assert.equal(r.statusCode, 200);
    assert.deepStrictEqual(r.body.design.notes, {});
  });

  it('works with a layout change in the same PATCH; 400 for a non-boolean', async () => {
    const id = await legacyDesign();
    await snapshot(NOV, 'Shared Nov');
    const r = await patch(id, { version: 1, name: 'Renamed', noteSync: false });
    assert.equal(r.body.design.version, 2);
    assert.equal(r.body.design.noteSync, false);
    assert.deepStrictEqual(r.body.design.notes, { [NOV]: 'Shared Nov' });
    const bad = await patch(id, { version: 2, noteSync: 'off' });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.body.error, 'noteSync must be true or false');
  });
});

// ─── noteForShare / publish / getPublishedForShare ───────────────

describe('noteForShare', () => {
  it('the effective note of the design; null when the design is gone or in another workspace', async () => {
    const snap = { data: { commentary: 'Shared' } };
    const legacy = await legacyDesign();
    assert.equal(await svc.noteForShare(legacy, WS, NOV, snap), 'Shared');
    const d = await newDesign();
    await putNote(d.id, NOV, { text: 'Own' });
    assert.equal(await svc.noteForShare(d.id, WS, NOV, snap), 'Own');
    assert.equal(await svc.noteForShare(d.id, WS, OCT, snap), '');
    assert.equal(await svc.noteForShare(d.id, OTHER_WS, NOV, snap), null);
    assert.equal(await svc.noteForShare(String(new ObjectId()), WS, NOV, snap), null);
  });
});

describe('POST publish', () => {
  it('409 version_conflict, 409 not_generated, 400 future month; nothing written', async () => {
    const d = await newDesign();
    await snapshot(NOV, 'Shared');
    const stale = await publish(d.id, { version: 2, period: NOV });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.code, 'version_conflict');
    assert.equal(stale.body.version, 1);

    const missing = await publish(d.id, { version: 1, period: OCT });
    assert.equal(missing.statusCode, 409);
    assert.deepStrictEqual(missing.body, { error: 'Generate October 2026 before you publish it.', code: 'not_generated' });

    assert.equal((await publish(d.id, { version: 1, period: '2099-01' })).statusCode, 400);
    assert.equal((await publish(d.id, { version: 1, period: 'soon' })).statusCode, 400);
    assert.equal((await publish(d.id, { period: NOV })).statusCode, 400);
    assert.equal((await publish(d.id, { version: 1, period: NOV }, { workspace: { _id: OTHER_WS, organizationId: ORG } })).statusCode, 404);
    assert.equal((await ReportDesign.findById(d.id).lean()).published, null);
  });

  it('publishes the doc, month and effective note without a version bump; layoutChanged after an edit; the note is frozen', async () => {
    const d = await newDesign('Exec', docOf([page('p1', [heading('h1', 'Hi'), { ...heading('hid', 'Draft'), hidden: true }], 'Cover')]));
    await snapshot(NOV, 'Shared');
    await putNote(d.id, NOV, { text: 'Own Nov' });
    const before = await ReportDesign.findById(d.id).lean();

    const r = await publish(d.id, { version: 1, period: NOV });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const p = r.body.design.published;
    assert.equal(p.period, NOV);
    assert.equal(p.version, 1);
    assert.equal(p.note, 'Own Nov');
    assert.equal(p.layoutChanged, false);
    assert.ok(!Number.isNaN(Date.parse(p.at)));
    assert.deepStrictEqual(r.body.published, p, 'also at the top level');
    const stored = await ReportDesign.findById(d.id).lean();
    assert.equal(stored.version, 1, 'no version bump');
    assert.equal(stored.updatedAt.getTime(), before.updatedAt.getTime(), 'no updatedAt bump');
    assert.deepStrictEqual(stored.published.doc, svc.sanitizeDoc(before.doc));
    assert.equal(String(stored.published.by), String(USER));
    assert.deepStrictEqual(audits.find((a) => a.action === 'report.design_publish').meta, { name: 'Exec', period: NOV });

    // What the design link shows: public doc (hidden blocks out, page names blank).
    const shared = await svc.getPublishedForShare(d.id, WS);
    assert.equal(shared.published.period, NOV);
    assert.equal(shared.published.note, 'Own Nov');
    assert.equal(shared.published.at, p.at);
    assert.deepStrictEqual(shared.published.doc, svc.publicDoc(svc.sanitizeDoc(before.doc)));
    assert.equal(shared.published.doc.pages[0].name, '');
    assert.deepStrictEqual(shared.published.doc.pages[0].blocks.map((b) => b.id), ['h1']);

    // A later note edit does not change what clients see until the next publish.
    await putNote(d.id, NOV, { text: 'Changed later' });
    assert.equal((await svc.getPublishedForShare(d.id, WS)).published.note, 'Own Nov');
    assert.equal((await get(d.id)).body.design.published.note, 'Own Nov');

    // An invisible edit (a lock) keeps layoutChanged false; a visible one flips it.
    const schema = svc.EDITOR_SCHEMA;
    const locked = await patch(d.id, { version: 1, editorSchema: schema, doc: docOf([page('p1', [{ ...heading('h1', 'Hi'), locked: true }, { ...heading('hid', 'Draft'), hidden: true }], 'Cover')]) });
    assert.equal(locked.statusCode, 200, JSON.stringify(locked.body));
    assert.equal(locked.body.design.published.layoutChanged, false);
    const edited = await patch(d.id, { version: 2, editorSchema: schema, doc: docOf([page('p1', [heading('h1', 'Hi there')])]) });
    assert.equal(edited.statusCode, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.design.published.layoutChanged, true);
    assert.equal(edited.body.design.published.version, 1);

    // Summaries carry { period, at, version } only.
    const summary = (await list()).body.designs.find((x) => x.id === d.id);
    assert.deepStrictEqual(summary.published, { period: NOV, at: p.at, version: 1 });
  });

  it('a legacy (synced) design publishes the shared note', async () => {
    const id = await legacyDesign();
    await snapshot(NOV, 'Shared Nov');
    const r = await publish(id, { version: 1, period: NOV });
    assert.equal(r.body.design.published.note, 'Shared Nov');
  });

  it('getPublishedForShare: null when gone or in another workspace, { published: null } when never published', async () => {
    const d = await newDesign();
    assert.deepStrictEqual(await svc.getPublishedForShare(d.id, WS), { published: null });
    assert.equal(await svc.getPublishedForShare(d.id, OTHER_WS), null);
    assert.equal(await svc.getPublishedForShare(String(new ObjectId()), WS), null);
  });

  it('POST unpublish clears what the link shows; draft and version stay; idempotent; 404 for another workspace', async () => {
    await snapshot(NOV, 'Shared Nov');
    const d = await newDesign();
    const p = await publish(d.id, { version: d.version, period: NOV });
    assert.equal(p.statusCode, 200, JSON.stringify(p.body));
    assert.equal((await svc.getPublishedForShare(d.id, WS)).published.period, NOV);

    const r = await call(controller.unpublishDesign, { params: { designId: String(d.id) } });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.published, null);
    assert.equal(r.body.design.published, null);
    assert.equal(r.body.design.version, d.version);
    assert.deepStrictEqual(await svc.getPublishedForShare(d.id, WS), { published: null });
    const stored = await ReportDesign.findById(d.id).lean();
    assert.equal(stored.published, undefined);
    assert.equal(stored.doc.pages[0].blocks[0].props.text, 'Hello {{client}}');

    const again = await call(controller.unpublishDesign, { params: { designId: String(d.id) } });
    assert.equal(again.statusCode, 200);
    await assert.rejects(svc.unpublishDesign(OTHER_WS, d.id), (e) => e.status === 404);
  });

  it('POST revert puts the published layout back (version +1); 409 not_published, 409 version_conflict, 400 without a version', async () => {
    await snapshot(NOV, 'Shared Nov');
    const d = await newDesign();
    const revert = (body) => call(controller.revertDesign, { params: { designId: String(d.id) }, body });

    const never = await revert({ version: d.version });
    assert.equal(never.statusCode, 409);
    assert.equal(never.body.code, 'not_published');
    assert.equal((await revert({})).statusCode, 400);

    const p = await publish(d.id, { version: d.version, period: NOV });
    assert.equal(p.statusCode, 200, JSON.stringify(p.body));
    const edited = await patch(d.id, { version: d.version, doc: docOf([page('p1', [heading('h1', 'Changed')]), page('p2', [])]) });
    assert.equal(edited.statusCode, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.design.published.layoutChanged, true);

    const stale = await revert({ version: d.version });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.code, 'version_conflict');

    const r = await revert({ version: edited.body.design.version });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.design.version, edited.body.design.version + 1);
    assert.equal(r.body.design.doc.pages.length, 1);
    assert.equal(r.body.design.doc.pages[0].blocks[0].props.text, 'Hello {{client}}');
    assert.equal(r.body.design.published.layoutChanged, false);
    assert.equal(r.body.design.published.period, NOV);
    await assert.rejects(svc.revertToPublished(OTHER_WS, d.id, { version: r.body.design.version }), (e) => e.status === 404);
  });
});

// ─── list share summaries + delete revokes links (A1 contracts) ──

describe('design links (A1 contracts)', () => {
  it('summaries carry share from reportService.designShareSummaries (null when none); a failing lookup never fails the list', async () => {
    const a = await newDesign('A');
    const b = await newDesign('B');
    reportService.designShareSummaries = async (workspaceId) => {
      assert.equal(String(workspaceId), String(WS));
      return new Map([[a.id, { active: true, expiresAt: new Date('2027-03-01T00:00:00Z'), hasPassword: true }]]);
    };
    const r = await list();
    const byId = new Map(r.body.designs.map((x) => [x.id, x]));
    assert.deepStrictEqual(byId.get(a.id).share, { active: true, expiresAt: '2027-03-01T00:00:00.000Z', hasPassword: true });
    assert.equal(byId.get(b.id).share, null);
    assert.ok(!('share' in (await get(a.id)).body.design), 'full designs have no share');

    reportService.designShareSummaries = async () => {
      throw new Error('boom');
    };
    const realError = console.error;
    console.error = () => {};
    try {
      const failed = await list();
      assert.equal(failed.statusCode, 200);
      assert.ok(failed.body.designs.every((x) => x.share === null));
    } finally {
      console.error = realError;
    }
  });

  it('delete soft-revokes the design links (reportService.revokeDesignShares)', async () => {
    const d = await newDesign();
    const revoked = [];
    reportService.revokeDesignShares = async (id) => {
      revoked.push(String(id));
    };
    const r = await del(d.id);
    assert.equal(r.statusCode, 200);
    assert.deepStrictEqual(revoked, [d.id]);
  });
});

// ─── C5 update from template: keepLocal, dry run, undo ───────────

describe('update from template (keepLocal, dryRun, undo)', () => {
  const TPL_V1 = docOf([page('p1', [heading('h1', 'Title v1'), heading('t1', 'Old widget', 200)])]);
  const TPL_V2 = docOf([page('p1', [heading('h1', 'Title v2'), heading('k1', 'New widget', 300)])]);

  async function linkedWithLocalEdits() {
    const t = await OrgReportTemplate.create({ organizationId: ORG, name: 'Agency monthly', doc: svc.sanitizeDoc(TPL_V1), docSig: sha1(svc.sanitizeDoc(TPL_V1)) });
    const d = (await create({ name: 'Acme', orgTemplateId: String(t._id) })).body.design;
    assert.equal(d.orgTemplate.localEdits, false);
    // The agency adds a heading on the template page and a page of its own.
    const local = docOf([
      page('p1', [heading('h1', 'Title v1'), heading('t1', 'Old widget', 200), heading('b_local1', 'Our heading', 500)]),
      page('p_local', [heading('b_local2', 'Our page')]),
    ]);
    const edited = await patch(d.id, { version: 1, doc: local });
    assert.equal(edited.body.design.version, 2);
    // The agency edits its template: h1 changes, t1 removed, k1 added.
    await OrgReportTemplate.updateOne({ _id: t._id }, { $set: { doc: svc.sanitizeDoc(TPL_V2), docVersion: 2, docSig: sha1(svc.sanitizeDoc(TPL_V2)) } });
    return { t, d: edited.body.design };
  }

  it('dry run: preview counts for keepLocal (default) and keepLocal false; nothing written', async () => {
    const { d } = await linkedWithLocalEdits();
    const before = await ReportDesign.findById(d.id).lean();

    const keep = await updFromT(d.id, { version: 2, dryRun: true });
    assert.equal(keep.statusCode, 200, JSON.stringify(keep.body));
    // Wave 2: + the edit counts (none here: no template widget was edited in
    // the report) and the resultSig the update can send back.
    assert.match(keep.body.preview.resultSig, /^[0-9a-f]{40}$/);
    assert.deepStrictEqual(keep.body, {
      preview: {
        pagesAdded: 0, pagesRemoved: 0, blocksUpdated: 1, blocksAdded: 1, blocksRemoved: 1,
        localBlocksKept: 2, localPagesKept: 1, themeChanged: false, formatChanged: false,
        localEditsKept: 0, localEditsReplaced: 0, conflicts: 0, unknownEdits: 0,
        pageArtChanged: 0, pageArtKept: 0, fieldsAdded: 0, // v3 wave 3 (CR3-3)
        resultSig: keep.body.preview.resultSig,
      },
    });
    const drop = await updFromT(d.id, { version: 2, keepLocal: false, dryRun: true });
    assert.deepStrictEqual(drop.body.preview, {
      pagesAdded: 0, pagesRemoved: 1, blocksUpdated: 1, blocksAdded: 1, blocksRemoved: 3,
      localBlocksKept: 0, localPagesKept: 0, themeChanged: false, formatChanged: false,
      localEditsKept: 0, localEditsReplaced: 0, conflicts: 0, unknownEdits: 0,
      pageArtChanged: 0, pageArtKept: 0, fieldsAdded: 0,
      resultSig: drop.body.preview.resultSig,
    });
    assert.notEqual(drop.body.preview.resultSig, keep.body.preview.resultSig);
    const after1 = await ReportDesign.findById(d.id).lean();
    assert.equal(after1.version, 2);
    assert.deepStrictEqual(after1.doc, before.doc);
    assert.equal(after1.templateUndo, null);
    assert.ok(!audits.some((a) => a.action === 'report.design_update_from_template'), 'a dry run is not audited');

    const stale = await updFromT(d.id, { version: 1, dryRun: true });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.code, 'version_conflict');
    assert.equal((await updFromT(d.id, { version: 2, keepLocal: 'yes' })).statusCode, 400);
  });

  it('keepLocal keeps the locally added heading and page; template wins for its own blocks; undo restores doc and link', async () => {
    const { t, d } = await linkedWithLocalEdits();
    const beforeDoc = (await ReportDesign.findById(d.id).lean()).doc;

    const r = await updFromT(d.id, { version: 2 });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const u = r.body.design;
    assert.equal(u.version, 3);
    assert.deepStrictEqual(u.doc.pages.map((p) => p.id), ['p1', 'p_local']);
    assert.deepStrictEqual(u.doc.pages[0].blocks.map((b) => b.id), ['h1', 'k1', 'b_local1'], 't1 (removed by the template) is not kept');
    assert.equal(u.doc.pages[0].blocks[0].props.text, 'Title v2');
    assert.deepStrictEqual(u.doc.pages[1].blocks.map((b) => b.id), ['b_local2']);
    assert.deepStrictEqual(u.orgTemplate, { id: String(t._id), docVersion: 2, localEdits: false });
    assert.equal(u.templateUndo.toVersion, 3);
    assert.ok(!Number.isNaN(Date.parse(u.templateUndo.at)));

    const back = await undo(d.id, { version: 3 });
    assert.equal(back.statusCode, 200, JSON.stringify(back.body));
    const restored = back.body.design;
    assert.equal(restored.version, 4);
    assert.deepStrictEqual(restored.doc, svc.sanitizeDoc(beforeDoc));
    assert.deepStrictEqual(restored.orgTemplate, { id: String(t._id), docVersion: 1, localEdits: true }, 'link fields restored');
    assert.equal(restored.templateUndo, null);
    const stored = await ReportDesign.findById(d.id).lean();
    assert.deepStrictEqual(stored.doc, beforeDoc);
    assert.deepStrictEqual(stored.orgTemplateBlockIds, ['h1', 't1']);
    assert.ok(audits.some((a) => a.action === 'report.design_undo_template_update' && a.resourceId === d.id));

    const again = await undo(d.id, { version: 4 });
    assert.equal(again.statusCode, 409);
    assert.deepStrictEqual(again.body, { error: 'This update can no longer be undone.', code: 'undo_unavailable' });
  });

  it('TB-2: Discard changes after an update from the template puts the link back too (the update is offered again)', async () => {
    const { t, d } = await linkedWithLocalEdits();
    await snapshot(NOV, 'Nov');
    const beforeDoc = (await ReportDesign.findById(d.id).lean()).doc;
    const linkBefore = await ReportDesign.findById(d.id).select('orgTemplateDocVersion orgTemplateDocSig orgTemplateBlockIds orgTemplateBlockSigs').lean();
    const p = await publish(d.id, { version: 2, period: NOV });
    assert.equal(p.statusCode, 200, JSON.stringify(p.body));

    const u = await updFromT(d.id, { version: 2 });
    assert.equal(u.statusCode, 200, JSON.stringify(u.body));
    assert.equal(u.body.design.orgTemplate.docVersion, 2);

    const r = await call(controller.revertDesign, { params: { designId: String(d.id) }, body: { version: 3 } });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.design.doc, svc.sanitizeDoc(beforeDoc));
    assert.equal(r.body.design.orgTemplate.id, String(t._id));
    assert.equal(r.body.design.orgTemplate.docVersion, 1, 'the template update is offered again');
    assert.equal(r.body.design.templateUndo, null);
    const stored = await ReportDesign.findById(d.id).lean();
    assert.equal(stored.orgTemplateDocVersion, linkBefore.orgTemplateDocVersion);
    assert.equal(stored.orgTemplateDocSig, linkBefore.orgTemplateDocSig);
    assert.deepStrictEqual(stored.orgTemplateBlockIds, linkBefore.orgTemplateBlockIds);
    assert.deepStrictEqual(stored.orgTemplateBlockSigs, linkBefore.orgTemplateBlockSigs);
    // The update applies again from here.
    const again = await updFromT(d.id, { version: 4 });
    assert.equal(again.statusCode, 200, JSON.stringify(again.body));
    assert.equal(again.body.design.orgTemplate.docVersion, 2);
  });

  it('keepLocal false replaces the doc with the template doc', async () => {
    const { d } = await linkedWithLocalEdits();
    const r = await updFromT(d.id, { version: 2, keepLocal: false });
    assert.deepStrictEqual(r.body.design.doc, svc.sanitizeDoc(TPL_V2));
    assert.equal(audits.find((a) => a.action === 'report.design_update_from_template').meta.keepLocal, false);
  });

  it('undo is refused after another edit (any version that is not the update\'s)', async () => {
    const { d } = await linkedWithLocalEdits();
    assert.equal((await updFromT(d.id, { version: 2 })).body.design.version, 3);
    const renamed = await patch(d.id, { version: 3, name: 'Renamed after' });
    assert.equal(renamed.body.design.version, 4);
    assert.equal(renamed.body.design.templateUndo, null);
    for (const version of [3, 4]) {
      const r = await undo(d.id, { version });
      assert.equal(r.statusCode, 409, String(version));
      assert.equal(r.body.code, 'undo_unavailable');
    }
    assert.equal((await undo(d.id, {})).statusCode, 400);
    assert.equal((await undo(d.id, { version: 3 }, { workspace: { _id: OTHER_WS, organizationId: ORG } })).statusCode, 404);
  });

  it('mergeKeepLocal without known template ids (a legacy link) keeps every block that is not in the template', () => {
    const tpl = svc.sanitizeDoc(TPL_V2);
    const design = svc.sanitizeDoc(docOf([page('p1', [heading('h1', 'x'), heading('t1', 'y', 200)]), page('p9', [heading('b9', 'z')])]));
    const legacy = svc.mergeKeepLocal(tpl, design, null);
    assert.deepStrictEqual(legacy.localBlockIds, ['t1', 'b9']);
    assert.deepStrictEqual(legacy.localPageIds, ['p9']);
    const known = svc.mergeKeepLocal(tpl, design, ['h1', 't1']);
    assert.deepStrictEqual(known.localBlockIds, ['b9']);
    assert.deepStrictEqual(known.doc.pages.map((p) => p.id), ['p1', 'p9']);
    assert.equal(known.doc.theme.accent, tpl.theme.accent, 'template theme wins');
  });
});

// ─── H4 monthly email switch ─────────────────────────────────────

describe('isDefault and the monthly email plan (H4)', () => {
  it('isDefault true is refused with 403 plan_required on a free workspace; false is always allowed', async () => {
    const free = { _id: FREE_WS, organizationId: FREE_ORG, workspaceNumber: 8 };
    const d = (await create({ name: 'Free report', doc: docOf([page('p1', [])]) }, { workspace: free })).body.design;
    const r = await patch(d.id, { version: 1, isDefault: true }, { workspace: free });
    assert.equal(r.statusCode, 403);
    assert.deepStrictEqual(r.body, { code: 'plan_required', error: 'Monthly emails need the Agency plan.', reason: 'no_paid_plan' });
    assert.equal((await ReportDesign.findById(d.id).lean()).isDefault, false);

    // A default left from a paid past can always be turned off.
    await ReportDesign.updateOne({ _id: d.id }, { $set: { isDefault: true } });
    const off = await patch(d.id, { version: 1, isDefault: false }, { workspace: free });
    assert.equal(off.statusCode, 200);
    assert.equal(off.body.design.isDefault, false);

    const personal = { _id: FREE_WS, organizationId: null, workspaceNumber: 8 };
    assert.equal((await patch(d.id, { version: 1, isDefault: true }, { workspace: personal })).statusCode, 403);

    const paid = await newDesign('Paid report');
    assert.equal((await patch(paid.id, { version: 1, isDefault: true })).statusCode, 200);
  });
});

// ─── Monthly email binding ───────────────────────────────────────

describe('monthly email binding uses the effective note', () => {
  async function defaultDesignWithOwnNote() {
    const d = await newDesign('Monthly');
    await patch(d.id, { version: 1, isDefault: true });
    await putNote(d.id, NOV, { text: 'Own Nov' });
    const snap = (await snapshot(NOV, 'Shared Nov')).toObject();
    return { d, snap };
  }

  it('currentBinding and bindingNote: own note with sync off, shared note when synced or with no default design', async () => {
    const { d, snap } = await defaultDesignWithOwnNote();
    const b = await monthlyReportService.currentBinding(WS, snap, NOV);
    assert.equal(b.commentaryHash, reportEmailService.commentaryHash('Own Nov'));
    assert.equal(String(b.designId), d.id);
    assert.equal(await monthlyReportService.bindingNote(WS, NOV, snap), 'Own Nov');

    await patch(d.id, { version: 1, noteSync: true });
    assert.equal((await monthlyReportService.currentBinding(WS, snap, NOV)).commentaryHash, reportEmailService.commentaryHash('Shared Nov'));

    await patch(d.id, { version: 1, isDefault: false });
    const classic = await monthlyReportService.currentBinding(WS, snap, NOV);
    assert.equal(classic.designId, null);
    assert.equal(classic.commentaryHash, reportEmailService.commentaryHash('Shared Nov'));
  });

  it('approve binds the effective note: the own note passes, the shared note is a stale review', async () => {
    const { d, snap } = await defaultDesignWithOwnNote();
    await ReportDelivery.create({
      workspaceId: WS, organizationId: ORG, period: NOV, status: 'ready_for_review',
      reviewAt: new Date('2026-12-03T13:00:00Z'), sendAt: new Date('2026-12-04T13:00:00Z'), expireAt: new Date('2099-01-01T00:00:00Z'),
    });
    const reviewed = { workspaceId: WS, period: NOV, snapshotGeneratedAt: snap.generatedAt.toISOString(), designId: d.id, designVersion: 1, userId: null };
    await assert.rejects(
      monthlyReportService.approveDelivery({ ...reviewed, commentary: 'Shared Nov' }),
      (err) => err.status === 409 && err.code === 'stale_review'
    );
    const ok = await monthlyReportService.approveDelivery({ ...reviewed, commentary: 'Own Nov' });
    assert.equal(ok.status, 'approved');
    assert.equal(ok.approvedBinding.commentaryHash, reportEmailService.commentaryHash('Own Nov'));
  });

  it('GET report-email sends the effective note as current.commentary (what Approve sends back)', async () => {
    await defaultDesignWithOwnNote();
    await ReportDelivery.create({
      workspaceId: WS, organizationId: ORG, period: NOV, status: 'ready_for_review',
      reviewAt: new Date('2026-12-03T13:00:00Z'), sendAt: new Date('2026-12-04T13:00:00Z'), expireAt: new Date('2099-01-01T00:00:00Z'),
    });
    const realNow = deliveryController.clock.now;
    deliveryController.clock.now = () => new Date('2026-12-04T00:00:00Z');
    try {
      const r = await call(deliveryController.getReportEmail, {});
      assert.equal(r.statusCode, 200, JSON.stringify(r.body));
      assert.equal(r.body.current.period, NOV);
      assert.equal(r.body.current.commentary, 'Own Nov');
      assert.equal(r.body.eligible, true);
    } finally {
      deliveryController.clock.now = realNow;
    }
  });

  it('emailEligibility: paid org eligible; free org and personal workspace not', async () => {
    assert.deepStrictEqual(await deliveryController.emailEligibility(WORKSPACE), { eligible: true });
    const free = await deliveryController.emailEligibility({ _id: FREE_WS, organizationId: FREE_ORG });
    assert.equal(free.eligible, false);
    assert.equal(free.ineligibleReason, 'no_paid_plan');
    assert.equal((await deliveryController.emailEligibility({ _id: FREE_WS, organizationId: null })).eligible, false);
  });
});
