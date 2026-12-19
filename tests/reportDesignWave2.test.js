/**
 * Client Reports QA pass (crq), wave 2 (fixer BY), against a REAL
 * (in-memory) MongoDB. Controllers are called with a fake req like
 * reportDesignNotesPublish.test.js; the Permission grid is seeded from
 * configPermissions so the delete gate reads the real members:manage rule.
 *
 *  1. PUT notes { sync }: 409 note_mode_changed when the note was typed in
 *     the other mode (two tabs), nothing written; race with the switch.
 *  2. Turning "Same note in all reports" OFF: every month with a snapshot
 *     shows exactly the shared note it showed (no older own note comes
 *     back); months without a snapshot keep their own notes; race-safe.
 *  3. C5: the agency's edits to the template's OWN widgets (block
 *     signatures at each sync): kept / replaced / conflicts / unknownEdits,
 *     preview == write (resultSig), link lists set, copied, restored, cleared.
 *  4. listDesigns summaries carry templateUndo.
 *  5. DELETE of a design with a live client link or the monthly email needs
 *     members:manage (403 needs_admin for an editor).
 *  6. An own-note design that becomes the monthly email design gets the
 *     shared notes in its EMPTY months.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const ReportDesign = require('../src/models/ReportDesign');
const ReportSnapshot = require('../src/models/ReportSnapshot');
const OrgReportTemplate = require('../src/models/OrgReportTemplate');
const Organization = require('../src/models/Organization');
const Permission = require('../src/models/Permission');
const Subscription = require('../src/models/Subscription');
const { MATRIX, ROLE_NAMES } = require('../src/scripts/configPermissions');
const controller = require('../src/controllers/reportDesignController');
const svc = require('../src/services/reportDesignService');
const templateService = require('../src/services/orgReportTemplateService');
const reportService = require('../src/services/reportService');
const auditService = require('../src/services/auditService');

const { ObjectId } = mongoose.Types;
const WS = new ObjectId();
const OTHER_WS = new ObjectId();
const ORG = new ObjectId();
const USER = new ObjectId();
const AUG = '2026-08';
const SEP = '2026-09';
const OCT = '2026-10';
const NOV = '2026-11';

const WORKSPACE = { _id: WS, organizationId: ORG, workspaceNumber: 7 };

let audits = [];
const real = {
  fromReq: auditService.fromReq,
  designShareSummaries: reportService.designShareSummaries,
  updateCommentary: reportService.updateCommentary,
  designUpdateOne: ReportDesign.updateOne,
  designBulkWrite: ReportDesign.bulkWrite,
};

before(async () => {
  await connect();
  await Promise.all([ReportDesign.init(), ReportSnapshot.init(), OrgReportTemplate.init(), Organization.init()]);
});
after(async () => {
  await disconnect();
});
beforeEach(async () => {
  await clear();
  await Permission.insertMany(
    MATRIX.flatMap(([resource, action, ...flags]) => ROLE_NAMES.map((role, i) => ({ role, resource, action, allowed: flags[i] })))
  );
  await Organization.create({ _id: ORG, name: 'Agency', slug: `agency-${String(ORG)}`, ownerId: USER });
  await Subscription.create({ organizationId: ORG, planId: 'agency-monthly', status: 'active', stripeSubscriptionId: 'sub_by_paid' });
  audits = [];
  auditService.fromReq = (req, entry) => {
    audits.push(entry);
  };
});
afterEach(() => {
  auditService.fromReq = real.fromReq;
  reportService.designShareSummaries = real.designShareSummaries;
  reportService.updateCommentary = real.updateCommentary;
  ReportDesign.updateOne = real.designUpdateOne;
  ReportDesign.bulkWrite = real.designBulkWrite;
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

async function call(handler, { body, params = {}, workspace = WORKSPACE, role = 'owner' } = {}) {
  const res = mkRes();
  await handler(
    { workspace, workspaceRole: role, params: { workspaceNumber: '7', ...params }, body, user: { userId: String(USER) } },
    res
  );
  return res;
}

const heading = (id, text, y = 48, x = 48) => ({ id, type: 'heading', x, y, props: { text } });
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
const updFromT = (id, body, opts = {}) => call(controller.updateFromTemplate, { params: { designId: String(id) }, body, ...opts });
const undo = (id, body, opts = {}) => call(controller.undoTemplateUpdate, { params: { designId: String(id) }, body, ...opts });

async function snapshot(period, commentary) {
  return ReportSnapshot.create({
    workspaceId: WS,
    organizationId: ORG,
    period,
    generatedAt: new Date('2026-12-05T10:00:00Z'),
    data: { workspaceName: 'Acme', ...(commentary !== undefined && { commentary }) },
  });
}

const sharedNote = async (period) => ((await ReportSnapshot.findOne({ workspaceId: WS, period }).lean()) || {}).data?.commentary;
const stored = (id) => ReportDesign.findById(id).lean();

/** A design stored before the crq pass: no noteSync (= synced), no published. */
async function legacyDesign(extra = {}) {
  const { insertedId } = await ReportDesign.collection.insertOne({
    workspaceId: WS, organizationId: ORG, name: 'Legacy', templateKey: null, isDefault: false, version: 1,
    doc: svc.sanitizeDoc(docOf([page('p1', [heading('h1', 'Old')])])),
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  });
  return String(insertedId);
}

async function ownNoteDesign(name = 'Own notes') {
  const r = await create({ name, doc: docOf([page('p1', [heading('h1', 'Hi')])]) });
  assert.equal(r.statusCode, 201, JSON.stringify(r.body));
  assert.equal(r.body.design.noteSync, false);
  return r.body.design;
}

// ─── 1. Note mode race ───────────────────────────────────────────

describe('1. PUT notes { sync }: the mode the note was typed in', () => {
  it('own-note design, note typed as "all reports": 409 note_mode_changed, nothing written', async () => {
    const d = await ownNoteDesign();
    await snapshot(NOV, 'Shared Nov');
    await putNote(d.id, NOV, { text: 'Own Nov' });

    const r = await putNote(d.id, NOV, { text: 'Typed while synced', sync: true });
    assert.equal(r.statusCode, 409);
    assert.deepStrictEqual(r.body, {
      error: 'This note changed to this report only in another tab. Reload to see it.',
      code: 'note_mode_changed',
      sync: false,
    });
    assert.equal(await sharedNote(NOV), 'Shared Nov', 'the shared note is untouched');
    assert.equal((await stored(d.id)).notes[NOV], 'Own Nov', 'the own note is untouched');
    assert.equal(audits.filter((a) => a.action === 'report.design_note').length, 1, 'the refused save is not audited');
  });

  it('synced design, note typed as "this report only": 409 with sync true, nothing written', async () => {
    const id = await legacyDesign();
    await snapshot(NOV, 'Shared Nov');
    const r = await putNote(id, NOV, { text: 'Typed as own', sync: false });
    assert.equal(r.statusCode, 409);
    assert.deepStrictEqual(r.body, {
      error: 'This note changed to all reports in another tab. Reload to see it.',
      code: 'note_mode_changed',
      sync: true,
    });
    assert.equal(await sharedNote(NOV), 'Shared Nov');
    assert.equal((await stored(id)).notes, undefined);
  });

  it('the matching mode saves as before; without sync the current mode is used; 400 for a non-boolean', async () => {
    const d = await ownNoteDesign();
    const legacy = await legacyDesign();
    await snapshot(NOV, 'Shared Nov');

    const own = await putNote(d.id, NOV, { text: 'Own', sync: false });
    assert.equal(own.statusCode, 200, JSON.stringify(own.body));
    assert.deepStrictEqual(own.body, { note: { period: NOV, text: 'Own', sync: false } });
    const shared = await putNote(legacy, NOV, { text: 'Shared typed', sync: true });
    assert.equal(shared.statusCode, 200, JSON.stringify(shared.body));
    assert.deepStrictEqual(shared.body.note, { period: NOV, text: 'Shared typed', sync: true });
    assert.equal(await sharedNote(NOV), 'Shared typed');

    const noSync = await putNote(d.id, NOV, { text: 'No sync field' });
    assert.deepStrictEqual(noSync.body, { note: { period: NOV, text: 'No sync field', sync: false } });

    for (const sync of ['yes', null, 1]) {
      const bad = await putNote(d.id, NOV, { text: 'x', sync });
      assert.equal(bad.statusCode, 400, String(sync));
      assert.equal(bad.body.error, 'sync must be true or false');
    }
    assert.equal((await stored(d.id)).notes[NOV], 'No sync field');
  });

  it('race: the switch lands between the read and the own-note write -> 409, the note is not written anywhere', async () => {
    const d = await ownNoteDesign();
    await snapshot(NOV, 'Shared Nov');
    let flipped = false;
    ReportDesign.updateOne = async function updateOne(...args) {
      if (!flipped) {
        flipped = true;
        // Another tab turns "Same note in all reports" on right now.
        await ReportDesign.collection.updateOne({ _id: new ObjectId(d.id) }, { $set: { noteSync: true } });
      }
      return real.designUpdateOne.apply(ReportDesign, args);
    };
    const r = await putNote(d.id, NOV, { text: 'Own typed', sync: false });
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'note_mode_changed');
    assert.equal(r.body.sync, true);
    assert.equal(await sharedNote(NOV), 'Shared Nov');
    assert.ok(!(NOV in ((await stored(d.id)).notes || {})));
  });

  it('race: the switch to own notes lands while the shared note is written -> 409 sync false', async () => {
    const id = await legacyDesign();
    await snapshot(NOV, 'Shared Nov');
    reportService.updateCommentary = async (...args) => {
      await ReportDesign.collection.updateOne({ _id: new ObjectId(id) }, { $set: { noteSync: false } });
      return real.updateCommentary(...args);
    };
    const r = await putNote(id, NOV, { text: 'Typed synced', sync: true });
    assert.equal(r.statusCode, 409);
    assert.deepStrictEqual(r.body, {
      error: 'This note changed to this report only in another tab. Reload to see it.',
      code: 'note_mode_changed',
      sync: false,
    });
  });
});

// ─── 2. Turning sync off ─────────────────────────────────────────

describe('2. turning "Same note in all reports" off', () => {
  it('every month with a snapshot shows the shared note it showed; months without one keep their own note', async () => {
    const id = await legacyDesign({ notes: { [OCT]: 'Old own Oct', [SEP]: 'Own Sep, no snapshot', [AUG]: 'Old own Aug' } });
    await snapshot(OCT, 'Shared Oct');
    await snapshot(NOV, 'Shared Nov');
    await snapshot(AUG, '');
    const snaps = new Map((await ReportSnapshot.find({ workspaceId: WS }).lean()).map((s) => [s.period, s]));
    const before = await stored(id);
    const shown = (design) => [AUG, OCT, NOV].map((p) => svc.effectiveNote(design, p, snaps.get(p)));
    const shownBefore = shown(before);

    const off = await patch(id, { version: 1, noteSync: false });
    assert.equal(off.statusCode, 200, JSON.stringify(off.body));
    assert.deepStrictEqual(off.body.design.notes, { [OCT]: 'Shared Oct', [NOV]: 'Shared Nov', [SEP]: 'Own Sep, no snapshot' });
    const after1 = await stored(id);
    assert.deepStrictEqual(shown(after1), shownBefore, 'what the report shows is unchanged');
    assert.deepStrictEqual(shownBefore, ['', 'Shared Oct', 'Shared Nov']);
    assert.ok(!(AUG in after1.notes), 'an empty shared note removes the own note');
    assert.equal(after1.version, 1);
    assert.equal(after1.updatedAt.getTime(), before.updatedAt.getTime());

    // Turning it on and off again copies again (the shared note changed meanwhile).
    await patch(id, { version: 1, noteSync: true });
    await ReportSnapshot.updateOne({ workspaceId: WS, period: OCT }, { $set: { 'data.commentary': 'Shared Oct v2' } });
    await putNote(id, OCT, { text: 'Shared Oct v3', sync: true });
    const again = await patch(id, { version: 1, noteSync: false });
    assert.equal(again.body.design.notes[OCT], 'Shared Oct v3');
  });

  it('race-safe: an own note saved in another tab right after the switch is not overwritten', async () => {
    const id = await legacyDesign({ notes: { [OCT]: 'Old own Oct' } });
    await snapshot(OCT, 'Shared Oct');
    await snapshot(NOV, 'Shared Nov');
    let raced = false;
    ReportDesign.bulkWrite = async function bulkWrite(...args) {
      if (!raced) {
        raced = true;
        // Tab B (now in own-note mode) saves October before the copy lands.
        await ReportDesign.collection.updateOne({ _id: new ObjectId(id) }, { $set: { [`notes.${OCT}`]: 'Typed in tab B' } });
      }
      return real.designBulkWrite.apply(ReportDesign, args);
    };
    const r = await patch(id, { version: 1, noteSync: false });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual((await stored(id)).notes, { [OCT]: 'Typed in tab B', [NOV]: 'Shared Nov' });
  });
});

// ─── 3. C5: edits to the template's own widgets ──────────────────

describe('3. update from template keeps the agency edits to template widgets', () => {
  const TPL_V1 = docOf([page('p1', [heading('h1', 'Title v1'), heading('s1', 'Sub v1', 200), heading('u1', 'Untouched', 300)])]);
  // v2: h1 and u1 changed by the agency's template; s1 unchanged.
  const TPL_V2 = docOf([page('p1', [heading('h1', 'Title v2'), heading('s1', 'Sub v1', 200), heading('u1', 'Untouched v2', 300)])]);
  // In the report: h1 retitled, s1 moved, u1 untouched, one widget added.
  const EDITED = docOf([page('p1', [
    heading('h1', 'Our title'), heading('s1', 'Sub v1', 200, 120), heading('u1', 'Untouched', 300), heading('b_local', 'Ours', 500),
  ])]);

  async function setup() {
    const clean1 = svc.sanitizeDoc(TPL_V1);
    const t = await OrgReportTemplate.create({ organizationId: ORG, name: 'Agency monthly', doc: clean1, docSig: sha1(clean1) });
    const created = (await create({ name: 'Acme', orgTemplateId: String(t._id) })).body.design;
    const linked = await stored(created.id);
    assert.deepStrictEqual(linked.orgTemplateBlockIds, ['h1', 's1', 'u1']);
    assert.deepStrictEqual(linked.orgTemplateBlockSigs, svc.blockSignatures(clean1));
    assert.deepStrictEqual(Object.keys(linked.orgTemplateBlockSigs), ['h1', 's1', 'u1']);
    const edited = await patch(created.id, { version: 1, doc: EDITED });
    assert.equal(edited.statusCode, 200, JSON.stringify(edited.body));
    const clean2 = svc.sanitizeDoc(TPL_V2);
    await OrgReportTemplate.updateOne({ _id: t._id }, { $set: { doc: clean2, docVersion: 2, docSig: sha1(clean2) } });
    return { t, d: edited.body.design };
  }

  const blocks = (doc) => Object.fromEntries(doc.pages.flatMap((p) => p.blocks.map((b) => [b.id, b])));

  it('preview: keepLocal keeps both edits (one conflict); keepLocal false replaces them; the 9 counts keep their meaning', async () => {
    const { d } = await setup();
    const keep = await updFromT(d.id, { version: 2, dryRun: true });
    assert.equal(keep.statusCode, 200, JSON.stringify(keep.body));
    const { resultSig, ...counts } = keep.body.preview;
    assert.match(resultSig, /^[0-9a-f]{40}$/);
    assert.deepStrictEqual(counts, {
      pagesAdded: 0, pagesRemoved: 0,
      blocksUpdated: 1, // u1 only: h1 and s1 keep the report's version
      blocksAdded: 0, blocksRemoved: 0, localBlocksKept: 1, localPagesKept: 0, themeChanged: false, formatChanged: false,
      localEditsKept: 2, localEditsReplaced: 0, conflicts: 1, unknownEdits: 0,
      pageArtChanged: 0, pageArtKept: 0, fieldsAdded: 0, // v3 wave 3 (CR3-3)
    });

    const drop = await updFromT(d.id, { version: 2, keepLocal: false, dryRun: true });
    const { resultSig: dropSig, ...dropCounts } = drop.body.preview;
    assert.notEqual(dropSig, resultSig);
    assert.deepStrictEqual(dropCounts, {
      pagesAdded: 0, pagesRemoved: 0, blocksUpdated: 3, blocksAdded: 0, blocksRemoved: 1,
      localBlocksKept: 0, localPagesKept: 0, themeChanged: false, formatChanged: false,
      localEditsKept: 0, localEditsReplaced: 2, conflicts: 0, unknownEdits: 0,
      pageArtChanged: 0, pageArtKept: 0, fieldsAdded: 0,
    });
    assert.equal((await stored(d.id)).version, 2, 'a dry run writes nothing');
  });

  it('the update writes exactly the previewed doc; the new sync base makes the conflict go away next time', async () => {
    const { t, d } = await setup();
    const preview = (await updFromT(d.id, { version: 2, dryRun: true })).body.preview;
    const r = await updFromT(d.id, { version: 2, resultSig: preview.resultSig });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const after1 = await stored(d.id);
    assert.equal(svc.docSignature(after1.doc), preview.resultSig, 'the stored doc is the previewed one');
    const b = blocks(after1.doc);
    assert.deepStrictEqual(Object.keys(b), ['h1', 's1', 'u1', 'b_local']);
    assert.equal(b.h1.props.text, 'Our title', 'edited in the report: kept');
    assert.equal(b.s1.x, 120, 'moved in the report: kept');
    assert.equal(b.u1.props.text, 'Untouched v2', 'only the template changed it: template version');
    assert.equal(b.b_local.props.text, 'Ours');
    assert.deepStrictEqual(after1.orgTemplateBlockSigs, svc.blockSignatures(svc.sanitizeDoc(TPL_V2)), 'base = the template at this sync');
    assert.deepStrictEqual(r.body.design.orgTemplate, { id: String(t._id), docVersion: 2, localEdits: false });

    // Same template again: the report's two edits still differ from the
    // template (kept), but the template did not change them since this sync.
    const next = (await updFromT(d.id, { version: 3, dryRun: true })).body.preview;
    assert.equal(next.localEditsKept, 2);
    assert.equal(next.conflicts, 0);
    assert.equal(next.blocksUpdated, 0);
  });

  it('a template change after the preview: 409 template_changed with the old resultSig, nothing written', async () => {
    const { t, d } = await setup();
    const preview = (await updFromT(d.id, { version: 2, dryRun: true })).body.preview;
    const v3 = svc.sanitizeDoc(docOf([page('p1', [heading('h1', 'Title v3'), heading('s1', 'Sub v1', 200), heading('u1', 'Untouched v3', 300)])]));
    await OrgReportTemplate.updateOne({ _id: t._id }, { $set: { doc: v3, docVersion: 3, docSig: sha1(v3) } });
    const before = await stored(d.id);

    const r = await updFromT(d.id, { version: 2, resultSig: preview.resultSig });
    assert.equal(r.statusCode, 409);
    assert.deepStrictEqual(r.body, { error: 'The template changed since you reviewed this update. Review it again.', code: 'template_changed' });
    const after1 = await stored(d.id);
    assert.equal(after1.version, 2);
    assert.deepStrictEqual(after1.doc, before.doc);
    assert.equal(after1.templateUndo, null);

    const stale = await updFromT(d.id, { version: 1, resultSig: preview.resultSig });
    assert.equal(stale.body.code, 'version_conflict', 'a stale version is still a version conflict');
    assert.equal((await updFromT(d.id, { version: 2, resultSig: 5 })).statusCode, 400);
    // Without resultSig the update applies the latest template (as before).
    assert.equal((await updFromT(d.id, { version: 2 })).statusCode, 200);
  });

  it('a link from before wave 2 (no signatures): the template version wins and differing blocks count as unknownEdits', async () => {
    const { d } = await setup();
    await ReportDesign.collection.updateOne({ _id: new ObjectId(d.id) }, { $unset: { orgTemplateBlockSigs: '' } });
    const keep = (await updFromT(d.id, { version: 2, dryRun: true })).body.preview;
    assert.equal(keep.unknownEdits, 3, 'h1, s1, u1 all differ; nobody can tell who changed them');
    assert.equal(keep.localEditsKept, 0);
    assert.equal(keep.conflicts, 0);
    assert.equal(keep.localBlocksKept, 1);
    const r = await updFromT(d.id, { version: 2, resultSig: keep.resultSig });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const b = blocks(r.body.design.doc);
    assert.equal(b.h1.props.text, 'Title v2');
    assert.equal(b.s1.x, 48);
  });

  it('undo restores the old signatures; duplicate copies them; unlink clears them', async () => {
    const { t, d } = await setup();
    const before = await stored(d.id);
    assert.equal((await updFromT(d.id, { version: 2 })).statusCode, 200);
    const back = await undo(d.id, { version: 3 });
    assert.equal(back.statusCode, 200, JSON.stringify(back.body));
    assert.deepStrictEqual((await stored(d.id)).orgTemplateBlockSigs, before.orgTemplateBlockSigs);

    const copy = (await dup(d.id)).body.design;
    assert.deepStrictEqual((await stored(copy.id)).orgTemplateBlockSigs, before.orgTemplateBlockSigs);

    await svc.unlinkTemplate(t._id);
    const unlinked = await stored(d.id);
    assert.equal(unlinked.orgTemplateBlockSigs, null);
    assert.equal(unlinked.orgTemplateBlockIds, null);
  });

  it('"save as template" links with the new template\'s ids and the design\'s own block signatures', async () => {
    const { d } = await setup();
    const r = await templateService.createTemplate({ organizationId: ORG, workspaceId: WS, userId: USER, body: { name: 'Saved', designId: d.id } });
    assert.equal(r.linkedDesignId, d.id);
    const linked = await stored(d.id);
    assert.equal(String(linked.orgTemplateId), r.template.id);
    assert.deepStrictEqual(linked.orgTemplateBlockIds, ['h1', 's1', 'u1', 'b_local'], 'never the previous template\'s list');
    assert.deepStrictEqual(linked.orgTemplateBlockSigs, svc.blockSignatures(svc.sanitizeDoc(EDITED)));
    const preview = (await updFromT(d.id, { version: 2, dryRun: true })).body.preview;
    assert.equal(preview.localEditsKept, 0, 'nothing counts as edited right after');
    assert.equal(preview.blocksUpdated, 0);
  });

  it('bulk apply links with the signatures too', async () => {
    const clean1 = svc.sanitizeDoc(TPL_V1);
    const t = await OrgReportTemplate.create({ organizationId: ORG, name: 'T', doc: clean1, docSig: sha1(clean1) });
    const d = await svc.createDesignFromOrgTemplate({ workspaceId: WS, organizationId: ORG, name: 'Applied', template: t.toObject(), applyId: `${t._id}:apply-by-0001` });
    assert.deepStrictEqual((await stored(d.id)).orgTemplateBlockSigs, svc.blockSignatures(clean1));
  });

  it('mergeKeepLocal and blockSignatures (pure)', () => {
    const tpl = svc.sanitizeDoc(TPL_V2);
    const base = svc.blockSignatures(svc.sanitizeDoc(TPL_V1));
    const design = svc.sanitizeDoc(EDITED);
    const m = svc.mergeKeepLocal(tpl, design, ['h1', 's1', 'u1'], base);
    assert.deepStrictEqual(m.keptEditIds, ['h1', 's1']);
    assert.deepStrictEqual(m.conflictIds, ['h1']);
    assert.deepStrictEqual(m.replacedEditIds, []);
    assert.deepStrictEqual(m.unknownEditIds, []);
    assert.deepStrictEqual(m.localBlockIds, ['b_local']);
    const off = svc.mergeKeepLocal(tpl, design, ['h1', 's1', 'u1'], base, { keepLocal: false });
    assert.deepStrictEqual(off.doc, tpl, 'without keepLocal the result is the template doc');
    assert.deepStrictEqual(off.replacedEditIds, ['h1', 's1']);
    assert.deepStrictEqual(off.localBlockIds, []);
    // Any valid id is an own key, "__proto__" included; ids can be limited.
    const odd = svc.sanitizeDoc(docOf([page('p1', [heading('__proto__', 'x'), heading('constructor', 'y', 200)])]));
    const sigs = svc.blockSignatures(odd);
    assert.deepStrictEqual(Object.keys(sigs), ['__proto__', 'constructor']);
    assert.equal(Object.getPrototypeOf(sigs), Object.prototype);
    assert.deepStrictEqual(Object.keys(svc.blockSignatures(odd, ['constructor'])), ['constructor']);
    const viaProto = svc.mergeKeepLocal(odd, odd, ['__proto__'], {}, {});
    assert.deepStrictEqual(viaProto.unknownEditIds, [], 'an id missing from the base is unknown, never read from the prototype');
  });
});

// ─── 4. Summaries carry templateUndo ─────────────────────────────

describe('4. listDesigns summaries carry templateUndo', () => {
  it('{ toVersion, at } right after an update from template; null after any other save', async () => {
    const clean = svc.sanitizeDoc(docOf([page('p1', [heading('h1', 'T1')])]));
    const t = await OrgReportTemplate.create({ organizationId: ORG, name: 'T', doc: clean, docSig: sha1(clean) });
    const d = (await create({ name: 'Linked', orgTemplateId: String(t._id) })).body.design;
    const plain = await ownNoteDesign('Plain');
    const clean2 = svc.sanitizeDoc(docOf([page('p1', [heading('h1', 'T2')])]));
    await OrgReportTemplate.updateOne({ _id: t._id }, { $set: { doc: clean2, docVersion: 2, docSig: sha1(clean2) } });
    const updated = (await updFromT(d.id, { version: 1 })).body.design;

    const byId = new Map((await list()).body.designs.map((x) => [x.id, x]));
    assert.deepStrictEqual(byId.get(d.id).templateUndo, updated.templateUndo);
    assert.equal(byId.get(d.id).templateUndo.toVersion, 2);
    assert.ok(!Number.isNaN(Date.parse(byId.get(d.id).templateUndo.at)));
    assert.equal(byId.get(plain.id).templateUndo, null);

    await patch(d.id, { version: 2, name: 'Renamed' });
    assert.equal((await list()).body.designs.find((x) => x.id === d.id).templateUndo, null);
  });
});

// ─── 5. Delete needs members:manage for a linked or monthly report ─

describe('5. delete: a client link or the monthly email needs an owner or admin', () => {
  const NEEDS_ADMIN = {
    error: 'Only owners and admins can delete a report that has a client link or sends the monthly email.',
    code: 'needs_admin',
  };
  const liveLinkFor = (...ids) => {
    reportService.designShareSummaries = async () =>
      new Map(ids.map(([id, active]) => [id, { active, expiresAt: null, hasPassword: false }]));
  };

  it('an editor deletes a plain report, or one whose link is no longer live', async () => {
    const a = await ownNoteDesign('A');
    const b = await ownNoteDesign('B');
    liveLinkFor([b.id, false]);
    assert.equal((await del(a.id, { role: 'editor' })).statusCode, 200);
    assert.equal((await del(b.id, { role: 'editor' })).statusCode, 200);
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS }), 0);
  });

  it('an editor gets 403 needs_admin for a report with a live link or the monthly email; owners and admins delete them', async () => {
    const linked = await ownNoteDesign('Linked');
    const monthly = await ownNoteDesign('Monthly');
    await patch(monthly.id, { version: 1, isDefault: true });
    liveLinkFor([linked.id, true]);

    for (const id of [linked.id, monthly.id]) {
      const r = await del(id, { role: 'editor' });
      assert.equal(r.statusCode, 403, id);
      assert.deepStrictEqual(r.body, NEEDS_ADMIN);
    }
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS }), 2, 'nothing deleted');
    assert.ok(!audits.some((a) => a.action === 'report.design_delete'));

    assert.equal((await del(linked.id, { role: 'admin' })).statusCode, 200);
    assert.equal((await del(monthly.id, { role: 'owner' })).statusCode, 200);
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS }), 0);
  });

  it('an editor: 404 for another workspace; a report made the monthly design meanwhile is not deleted (403)', async () => {
    const d = await ownNoteDesign('Racing');
    assert.equal((await del(d.id, { role: 'editor', workspace: { _id: OTHER_WS, organizationId: ORG } })).statusCode, 404);
    reportService.designShareSummaries = async () => {
      // Another tab makes it the monthly email design during the check.
      await ReportDesign.collection.updateOne({ _id: new ObjectId(d.id) }, { $set: { isDefault: true } });
      return new Map();
    };
    const r = await del(d.id, { role: 'editor' });
    assert.equal(r.statusCode, 403);
    assert.deepStrictEqual(r.body, NEEDS_ADMIN);
    assert.equal(await ReportDesign.countDocuments({ _id: d.id }), 1);
  });

  it('a failing link lookup never lets an editor delete on a guess (500); an owner never needs it', async () => {
    const d = await ownNoteDesign('Lookup');
    reportService.designShareSummaries = async () => {
      throw new Error('boom');
    };
    const realError = console.error;
    console.error = () => {};
    try {
      const r = await del(d.id, { role: 'editor' });
      assert.equal(r.statusCode, 500);
      assert.equal(await ReportDesign.countDocuments({ _id: d.id }), 1);
    } finally {
      console.error = realError;
    }
    assert.equal((await del(d.id, { role: 'owner' })).statusCode, 200);
  });
});

// ─── 6. Monthly email default fills empty own notes ──────────────

describe('6. an own-note report that becomes the monthly email design', () => {
  it('gets the shared note of each month where its own note is empty; own notes are never overwritten', async () => {
    const d = await ownNoteDesign('Monthly');
    await snapshot(OCT, 'Shared Oct');
    await snapshot(NOV, 'Shared Nov');
    await snapshot(SEP, '');
    await putNote(d.id, NOV, { text: 'Own Nov' });
    const before = await stored(d.id);

    const r = await patch(d.id, { version: 1, isDefault: true });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.design.isDefault, true);
    assert.deepStrictEqual(r.body.design.notes, { [OCT]: 'Shared Oct', [NOV]: 'Own Nov' }, 'the response carries the filled notes');
    const after1 = await stored(d.id);
    assert.deepStrictEqual(after1.notes, { [NOV]: 'Own Nov', [OCT]: 'Shared Oct' });
    assert.equal(after1.version, before.version, 'no version bump');
  });

  it('also with a layout save in the same PATCH, and through setDefault (the bulk apply path)', async () => {
    const a = await ownNoteDesign('A');
    const b = await ownNoteDesign('B');
    await snapshot(OCT, 'Shared Oct');
    const r = await patch(a.id, { version: 1, name: 'A renamed', isDefault: true });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.design.version, 2);
    assert.deepStrictEqual(r.body.design.notes, { [OCT]: 'Shared Oct' });

    assert.equal(await svc.setDefault(WS, new ObjectId(b.id)), 1);
    assert.deepStrictEqual((await stored(b.id)).notes, { [OCT]: 'Shared Oct' });
    assert.equal(await svc.setDefault(WS, new ObjectId(b.id)), 0, 'nothing left to fill');
  });

  it('a synced report is left alone; a failing fill never fails the switch', async () => {
    const id = await legacyDesign();
    await snapshot(OCT, 'Shared Oct');
    const r = await patch(id, { version: 1, isDefault: true });
    assert.equal(r.statusCode, 200);
    assert.equal((await stored(id)).notes, undefined);

    const d = await ownNoteDesign('Fails');
    ReportDesign.bulkWrite = async () => {
      throw new Error('write failed');
    };
    const logged = [];
    const realError = console.error;
    console.error = (...a) => logged.push(a.join(' '));
    try {
      const f = await patch(d.id, { version: 1, isDefault: true });
      assert.equal(f.statusCode, 200, JSON.stringify(f.body));
      assert.equal(f.body.design.isDefault, true);
    } finally {
      console.error = realError;
    }
    assert.equal((await stored(d.id)).isDefault, true);
    assert.ok(logged.some((l) => l.includes('filling the empty notes')));
  });
});

// The design fetched by id still answers the same shape (guard against a
// serialization slip).
describe('full design', () => {
  it('still carries templateUndo and notes', async () => {
    const d = await ownNoteDesign();
    const g = (await get(d.id)).body.design;
    assert.equal(g.templateUndo, null);
    assert.deepStrictEqual(g.notes, {});
  });
});
