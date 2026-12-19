/**
 * Client Reports v3, wave 3 (SPEC-V3 section 14): lane B's review fixes.
 *  - CR3-1 / INT-2: an agency template never stores a client name, a
 *    prepared-for line or goals (create by design, create by doc, update),
 *    and a report made from a template never takes them (with or without
 *    the create form's params, bulk apply included);
 *  - INT-6: docVersion ("Update available") bumps only when the layout or
 *    the set of field keys changes;
 *  - CR3-3: "Update from template" with keepLocal keeps the report's own
 *    page art, still takes the template's new art where the report kept the
 *    old one, and the preview counts page art and new fields;
 *  - INT-5: the public doc keeps only the goals a visible KPI or scorecard
 *    shows and the fields a visible text or the note uses;
 *  - SEC-4: a 300 MB stored-bytes budget per workspace, and "Remove from
 *    library" deletes an image nothing in the org uses;
 *  - CR3-4 / INT-3: deleting a workspace keeps (moves to the org) the images
 *    another workspace's reports, sent emails or an agency template use.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const svc = require('../src/services/reportDesignService');

const clean = (d) => svc.sanitizeDoc(d);
const copy = (v) => JSON.parse(JSON.stringify(v));
const edited = (doc, fn) => {
  const c = copy(doc);
  fn(c);
  return c;
};

const ART_A = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ART_B = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const ART_C = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
const art = (assetId, tone = 'light') => ({ assetId, fit: 'cover', opacity: 100, tone });

/** A cover and a KPI page; p1 can carry page art. */
const BASE = {
  format: 'a4-portrait',
  theme: { accent: '#2B5BE8', font: 'geist' },
  pages: [
    {
      id: 'p1',
      name: 'Cover',
      background: 'white',
      blocks: [
        { id: 'name', type: 'heading', x: 48, y: 200, w: 698, h: 160, props: { text: '{{client}}', level: 'h1' } },
        { id: 'prep', type: 'text', x: 48, y: 400, w: 480, h: 96, props: { text: 'Prepared for {{prepared_for}}' } },
      ],
    },
    {
      id: 'p2',
      name: 'Numbers',
      background: 'white',
      blocks: [{ id: 'k1', type: 'kpi', x: 48, y: 48, w: 216, h: 128, props: { metric: 'gsc.clicks' } }],
    },
  ],
};
const PARAMS = {
  client: 'Acme Inc',
  preparedFor: 'Dana Lee, CMO',
  goals: [{ metric: 'gsc.clicks', target: 20000 }],
  fields: [{ key: 'account_manager', label: 'Account manager', value: 'Sam' }],
};

// ─── INT-5: publicDoc (pure) ─────────────────────────────────────

describe('publicDoc keeps only the goals and fields the client pages use (INT-5)', () => {
  const doc = clean({
    ...BASE,
    pages: [
      ...BASE.pages,
      {
        id: 'p3',
        name: '',
        background: 'white',
        blocks: [
          { id: 'draft', type: 'text', x: 48, y: 48, w: 480, h: 96, hidden: true, props: { text: 'Renewal: {{renewal_price}}' } },
          { id: 'am', type: 'text', x: 48, y: 200, w: 480, h: 96, props: { text: 'Your manager: {{ Account_Manager }}' } },
          { id: 'sc', type: 'scorecard', x: 48, y: 400, w: 698, h: 112, props: { metrics: ['gsc.impressions', 'gsc.ctr'] } },
          { id: 'hk', type: 'kpi', x: 48, y: 600, w: 216, h: 128, hidden: true, props: { metric: 'manual.revenue' } },
        ],
      },
    ],
    params: {
      client: 'Acme Inc',
      preparedFor: 'Dana Lee',
      goals: [
        { metric: 'gsc.clicks', target: 20000 },
        { metric: 'gsc.ctr', target: 4 },
        { metric: 'manual.revenue', target: 250000 },
        { metric: 'ai.visibility', target: 50 },
      ],
      fields: [
        { key: 'account_manager', label: 'Account manager', value: 'Sam' },
        { key: 'renewal_price', label: 'Renewal', value: '$4,000 a month from March' },
        { key: 'po_number', label: 'PO', value: 'PO-77' },
      ],
    },
  });

  it('goals: only metrics a visible KPI or scorecard shows; fields: only keys a visible text names (any case and spacing)', () => {
    const pub = svc.publicDoc(doc);
    assert.deepStrictEqual(pub.params, {
      client: 'Acme Inc',
      preparedFor: 'Dana Lee',
      goals: [
        { metric: 'gsc.clicks', target: 20000 },
        { metric: 'gsc.ctr', target: 4 },
      ],
      fields: [{ key: 'account_manager', label: '', value: 'Sam' }],
    });
    assert.ok(!JSON.stringify(pub).includes('4,000'), 'the hidden draft value never leaves');
    assert.ok(!JSON.stringify(pub).includes('250000'), 'the unused revenue target never leaves');
  });

  it('a field the note uses stays (opts.note); the params key is omitted when nothing is left', () => {
    const pub = svc.publicDoc(doc, { note: 'Your PO is {{po_number}}.' });
    assert.deepStrictEqual(pub.params.fields.map((f) => f.key), ['account_manager', 'po_number']);
    const bare = clean({ ...BASE, pages: [{ id: 'p1', blocks: [] }], params: { fields: [{ key: 'x', value: 'secret' }], goals: [{ metric: 'gsc.clicks', target: 5 }] } });
    assert.ok(!('params' in svc.publicDoc(bare)), 'nothing shown: no params at all');
  });

  it('publicSignature (the approval binding) ignores an unused field value or goal, and follows a used one', () => {
    const sig = svc.publicSignature(doc);
    assert.equal(svc.publicSignature(edited(doc, (d) => (d.params.fields[1].value = '$5,000'))), sig, 'hidden-only field');
    assert.equal(svc.publicSignature(edited(doc, (d) => (d.params.goals[2].target = 1))), sig, 'unshown goal');
    assert.notEqual(svc.publicSignature(edited(doc, (d) => (d.params.fields[0].value = 'Alex'))), sig, 'shown field');
    assert.notEqual(svc.publicSignature(edited(doc, (d) => (d.params.goals[0].target = 1))), sig, 'shown goal');
    // A field only the note uses counts when the note is passed.
    const noted = { note: 'PO {{po_number}}' };
    assert.notEqual(svc.publicSignature(edited(doc, (d) => (d.params.fields[2].value = 'PO-78')), noted), svc.publicSignature(doc, noted));
  });
});

// ─── CR3-3: page art in the merge and the preview (pure) ─────────

describe('"Update from template" and page art (CR3-3)', () => {
  const T1 = clean(BASE);
  const sync = (templateDoc) => ({ ...svc.blockSignatures(templateDoc), ...svc.pageArtSignatures(templateDoc) });
  const merge = (templateDoc, designDoc, baseDoc, keepLocal = true) => {
    const merged = svc.mergeKeepLocal(templateDoc, designDoc, Object.keys(svc.blockSignatures(baseDoc)), sync(baseDoc), { keepLocal });
    const written = clean(merged.doc);
    return { merged, written, preview: svc.templateUpdatePreview(designDoc, written, merged) };
  };
  const headingChanged = (d) => (d.pages[0].blocks[0].props.text = 'Monthly report for {{client}}');

  it('pageArtSignatures: one "art:<page>" entry per page WITH art (a key no block id can take)', () => {
    assert.deepStrictEqual(svc.pageArtSignatures(T1), {});
    const withArt = clean(edited(BASE, (d) => (d.pages[1].backgroundImage = art(ART_A))));
    assert.deepStrictEqual(Object.keys(svc.pageArtSignatures(withArt)), ['art:p2']);
  });

  it('keepLocal: the letterhead the report added stays when the template changes a heading (the finding)', () => {
    const design = clean(edited(BASE, (d) => (d.pages[0].backgroundImage = art(ART_A, 'dark'))));
    const t2 = clean(edited(BASE, headingChanged));
    const { written, preview } = merge(t2, design, T1);
    assert.deepStrictEqual(written.pages[0].backgroundImage, art(ART_A, 'dark'));
    assert.equal(written.pages[0].blocks[0].props.text, 'Monthly report for {{client}}');
    assert.equal(preview.pageArtChanged, 0);
    assert.equal(preview.pageArtKept, 1);
    assert.equal(preview.blocksUpdated, 1);
  });

  it('keepLocal: a report that kept the old template art takes the new one; one that changed it keeps its own', () => {
    const tA = clean(edited(BASE, (d) => (d.pages[0].backgroundImage = art(ART_A))));
    const tB = clean(edited(BASE, (d) => (d.pages[0].backgroundImage = art(ART_B))));
    // Never touched: the template's new letterhead arrives.
    let r = merge(tB, tA, tA);
    assert.equal(r.written.pages[0].backgroundImage.assetId, ART_B);
    assert.equal(r.preview.pageArtChanged, 1, 'the dialog has something to say');
    assert.equal(r.preview.pageArtKept, 0);
    // Changed in the report (C): kept.
    const own = clean(edited(BASE, (d) => (d.pages[0].backgroundImage = art(ART_C))));
    r = merge(tB, own, tA);
    assert.equal(r.written.pages[0].backgroundImage.assetId, ART_C);
    assert.equal(r.preview.pageArtKept, 1);
    // Removed in the report: stays removed.
    r = merge(tB, T1, tA);
    assert.ok(!('backgroundImage' in r.written.pages[0]));
    // keepLocal off: the template's art everywhere.
    r = merge(tB, own, tA, false);
    assert.equal(r.written.pages[0].backgroundImage.assetId, ART_B);
    assert.equal(r.preview.pageArtChanged, 1);
    assert.equal(r.preview.pageArtKept, 0);
  });

  it('the preview counts template art and new template fields, so it never reads "already matches" then changes pages', () => {
    const tArt = clean(edited(BASE, (d) => (d.pages[1].backgroundImage = art(ART_B))));
    let r = merge(tArt, T1, T1);
    assert.equal(r.preview.pageArtChanged, 1);
    assert.equal(r.preview.blocksUpdated + r.preview.blocksAdded + r.preview.blocksRemoved, 0);
    const tField = clean({ ...BASE, params: { fields: [{ key: 'po_number', label: 'PO', value: '' }] } });
    const design = clean({ ...BASE, params: PARAMS });
    r = merge(tField, design, T1);
    assert.equal(r.preview.fieldsAdded, 1);
    assert.deepStrictEqual(r.written.params.fields.map((f) => f.key), ['account_manager', 'po_number']);
    assert.equal(merge(T1, design, T1).preview.fieldsAdded, 0);
  });
});

// ─── Real database ───────────────────────────────────────────────

describe('wave 3 against a real database', () => {
  const { connect, clear, disconnect } = require('./helpers/memoryMongo');
  const ReportDesign = require('../src/models/ReportDesign');
  const ReportShare = require('../src/models/ReportShare');
  const ReportAsset = require('../src/models/ReportAsset');
  const OrgReportTemplate = require('../src/models/OrgReportTemplate');
  const Organization = require('../src/models/Organization');
  const Workspace = require('../src/models/Workspace');
  const templateService = require('../src/services/orgReportTemplateService');
  const assetService = require('../src/services/reportAssetService');

  const ORG = new mongoose.Types.ObjectId();
  const OWNER = new mongoose.Types.ObjectId();
  const WS = new mongoose.Types.ObjectId();
  const WS_B = new mongoose.Types.ObjectId();
  const WS_OTHER_ORG = new mongoose.Types.ObjectId();

  before(async () => {
    await connect();
    await Promise.all([ReportDesign.init(), OrgReportTemplate.init(), ReportAsset.init()]);
  });
  after(async () => {
    await disconnect();
  });
  beforeEach(async () => {
    await clear();
    await Organization.collection.insertOne({ _id: ORG, name: 'Agency', slug: 'agency-w3', ownerId: OWNER });
    await Workspace.collection.insertMany([
      { _id: WS, name: 'Acme', organizationId: ORG, workspaceNumber: 9301 },
      { _id: WS_B, name: 'Globex', organizationId: ORG, workspaceNumber: 9302 },
      { _id: WS_OTHER_ORG, name: 'Elsewhere', organizationId: new mongoose.Types.ObjectId(), workspaceNumber: 9303 },
    ]);
  });

  const createTemplate = (body, workspaceId = WS) =>
    templateService.createTemplate({ organizationId: ORG, workspaceId, userId: String(OWNER), body: { name: 'Agency monthly', ...body } });
  const design = (doc, workspaceId = WS) =>
    svc.createDesign({ workspaceId, organizationId: ORG, userId: String(OWNER), name: 'Acme report', doc });

  // ── CR3-1 / INT-2 ──

  it('every template write clears client, prepared for and goals and keeps the fields (by design, by doc, update)', async () => {
    const cleared = { client: '', preparedFor: '', goals: [], fields: PARAMS.fields };
    const d = await design({ ...BASE, params: PARAMS });
    const byDesign = (await createTemplate({ designId: d.id })).template;
    assert.deepStrictEqual(byDesign.doc.params, cleared);
    // The {{client}} swap path sends only the doc (the finding's path).
    const byDoc = (await createTemplate({ doc: { ...BASE, params: PARAMS } })).template;
    assert.deepStrictEqual(byDoc.doc.params, cleared);
    assert.deepStrictEqual((await OrgReportTemplate.findById(byDoc.id).lean()).doc.params, cleared);
    // The template editor's Report details.
    const r = await templateService.updateTemplate(ORG, byDoc.id, { version: 1, doc: { ...BASE, params: { ...PARAMS, client: 'Typed in the template' } }, editorSchema: 3 }, String(OWNER));
    assert.deepStrictEqual(r.template.doc.params, cleared);
    // Client and goals only: no params key at all.
    const none = (await createTemplate({ doc: { ...BASE, params: { client: 'Acme Inc', goals: PARAMS.goals } } })).template;
    assert.ok(!('params' in none.doc));
  });

  it('a template that still holds a client (stored before) never passes it on: bulk apply, create without and with params', async () => {
    const legacyDoc = clean({ ...BASE, params: PARAMS });
    const legacy = await OrgReportTemplate.create({
      organizationId: ORG,
      name: 'Legacy',
      doc: legacyDoc,
      docSig: svc.docSignature(legacyDoc),
      version: 1,
      docVersion: 1,
    });
    const loaded = await svc.loadOrgTemplate(ORG, legacy._id);
    const bulk = await svc.createDesignFromOrgTemplate({ workspaceId: WS_B, organizationId: ORG, name: 'Globex report', template: loaded });
    assert.deepStrictEqual(bulk.doc.params, { client: '', preparedFor: '', goals: [], fields: PARAMS.fields });
    const noParams = await svc.createDesign({ workspaceId: WS_B, organizationId: ORG, name: 'Globex 2', orgTemplateId: String(legacy._id) });
    assert.equal(noParams.doc.params.client, '');
    assert.equal(noParams.orgTemplate.localEdits, false);
    const withParams = await svc.createDesign({
      workspaceId: WS_B,
      organizationId: ORG,
      name: 'Globex 3',
      orgTemplateId: String(legacy._id),
      params: { client: 'Globex', fields: [{ key: 'account_manager', value: 'Alex' }] },
    });
    assert.deepStrictEqual(withParams.doc.params, {
      client: 'Globex',
      preparedFor: '',
      goals: [],
      fields: [{ key: 'account_manager', label: 'Account manager', value: 'Alex' }],
    });
  });

  // ── INT-6 ──

  it('docVersion bumps for a layout or field-key change, not for a field value or label (the doc is still stored)', async () => {
    const t = (await createTemplate({ doc: { ...BASE, params: { fields: PARAMS.fields } } })).template;
    const d = await svc.createDesign({ workspaceId: WS_B, organizationId: ORG, name: 'Globex', orgTemplateId: t.id, params: { client: 'Globex' } });
    let version = 1;
    const write = async (doc) => {
      const r = await templateService.updateTemplate(ORG, t.id, { version, doc, editorSchema: 3 }, String(OWNER));
      version = r.template.version;
      return r;
    };
    let r = await write({ ...BASE, params: { fields: [{ key: 'account_manager', label: 'Manager', value: 'Alex' }] } });
    assert.equal(r.docChanged, false);
    assert.equal(r.template.docVersion, 1, 'no "Update available" on linked reports');
    assert.equal((await OrgReportTemplate.findById(t.id).lean()).doc.params.fields[0].value, 'Alex', 'new reports get the new default');
    const link = (await svc.getDesign(WS_B, d.id)).orgTemplate;
    assert.equal(link.docVersion, 1);
    // A new field key reaches linked reports: bump.
    r = await write({ ...BASE, params: { fields: [...PARAMS.fields, { key: 'po_number', label: 'PO', value: '' }] } });
    assert.equal(r.docChanged, true);
    assert.equal(r.template.docVersion, 2);
    // A layout change: bump.
    r = await write(edited({ ...BASE, params: { fields: [...PARAMS.fields, { key: 'po_number', label: 'PO', value: '' }] } }, (x) => (x.pages[0].blocks[1].props.text = 'For {{prepared_for}}')));
    assert.equal(r.template.docVersion, 3);
    // Field order only: same key set, no bump.
    r = await write(edited({ ...BASE, params: { fields: [{ key: 'po_number', label: 'PO', value: '' }, ...PARAMS.fields] } }, (x) => (x.pages[0].blocks[1].props.text = 'For {{prepared_for}}')));
    assert.equal(r.template.docVersion, 3);
  });

  // ── CR3-3 end to end ──

  it('Update from template (keep my edits) keeps the report letterhead; the dry run says so', async () => {
    const t = (await createTemplate({ doc: BASE })).template;
    const d = await svc.createDesign({ workspaceId: WS_B, organizationId: ORG, name: 'Globex', orgTemplateId: t.id });
    const withArt = edited(d.doc, (x) => (x.pages[0].backgroundImage = art(ART_A, 'dark')));
    const saved = await svc.updateDesign(WS_B, d.id, { version: 1, doc: withArt, editorSchema: 3 }, String(OWNER));
    await templateService.updateTemplate(ORG, t.id, { version: 1, doc: edited(BASE, (x) => (x.pages[0].blocks[0].props.text = 'Report for {{client}}')), editorSchema: 3 }, String(OWNER));
    const { preview } = await svc.updateFromTemplate(WS_B, ORG, d.id, { version: saved.version, dryRun: true });
    assert.equal(preview.pageArtKept, 1);
    assert.equal(preview.pageArtChanged, 0);
    const updated = await svc.updateFromTemplate(WS_B, ORG, d.id, { version: saved.version, resultSig: preview.resultSig });
    assert.deepStrictEqual(updated.doc.pages[0].backgroundImage, art(ART_A, 'dark'));
    assert.equal(updated.doc.pages[0].blocks[0].props.text, 'Report for {{client}}');
  });

  // ── INT-5 through the share read paths ──

  it('the published link keeps the fields its note uses and drops the rest', async () => {
    const doc = clean({ ...BASE, params: { ...PARAMS, fields: [...PARAMS.fields, { key: 'po_number', label: 'PO', value: 'PO-77' }, { key: 'secret', label: 'S', value: 'hush' }] } });
    const d = await design(doc);
    await ReportDesign.updateOne({ _id: d.id }, { $set: { published: { doc, period: '2026-11', note: 'PO {{po_number}}', at: new Date(), version: 1 } } });
    const { published } = await svc.getPublishedForShare(d.id, WS);
    assert.deepStrictEqual(published.doc.params.fields.map((f) => f.key), ['po_number']);
    assert.deepStrictEqual(published.doc.params.goals, PARAMS.goals, 'the clicks KPI shows the goal');
    const live = await svc.getDesignForShare(d.id, WS, { note: '' });
    assert.deepStrictEqual(live.doc.params.fields, []);
  });

  // ── SEC-4 ──

  const row = (extra = {}) => ({
    assetId: assetService.newAssetId(), workspaceId: WS, organizationId: ORG, kind: 'upload', mime: 'image/png',
    bytes: Buffer.from([1]), size: 1, width: 1, height: 1, hiddenAt: null, createdAt: new Date(), ...extra,
  });
  // A 1 x 1 PNG (the service reads the signature and the IHDR header).
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');

  it('a workspace stores at most 300 MB of images (hidden ones included): 409 asset_storage', async () => {
    assert.equal(assetService.STORAGE_MAX_BYTES, 300 * 1024 * 1024);
    await ReportAsset.collection.insertOne(row({ size: assetService.STORAGE_MAX_BYTES - 10, hiddenAt: new Date() }));
    await assert.rejects(assetService.uploadAsset({ workspaceId: WS, bytes: PNG, mime: 'image/png' }), (e) => {
      assert.equal(e.status, 409);
      assert.equal(e.code, 'asset_storage');
      assert.equal(e.message, 'This workspace has used its 300 MB of report images. Remove images you no longer use.');
      assert.ok(!/[—;]/.test(e.message));
      return true;
    });
    assert.equal(await ReportAsset.countDocuments({ workspaceId: WS }), 1, 'nothing stored');
    assert.equal(await assetService.storedBytes(WS), assetService.STORAGE_MAX_BYTES - 10);
    // Another workspace has its own budget.
    assert.ok((await assetService.uploadAsset({ workspaceId: WS_B, bytes: PNG, mime: 'image/png' })).id);
    // Under the budget it works.
    await ReportAsset.deleteMany({ workspaceId: WS });
    await ReportAsset.collection.insertOne(row({ size: assetService.STORAGE_MAX_BYTES - 1000 }));
    assert.ok((await assetService.uploadAsset({ workspaceId: WS, bytes: PNG, mime: 'image/png' })).id);
  });

  it('Remove from library hides (wave 4); the purge an hour later deletes it when nothing uses it, keeps it when a report, published doc, sent email or template of the org does', async () => {
    const ids = {};
    for (const k of ['unused', 'ownReport', 'otherReport', 'published', 'frozen', 'template', 'imageBlock', 'otherOrg']) {
      ids[k] = assetService.newAssetId();
      await ReportAsset.collection.insertOne(row({ assetId: ids[k] }));
    }
    const pageWithArt = (assetId) => ({ ...BASE, pages: [{ ...BASE.pages[0], backgroundImage: art(assetId) }] });
    await design(pageWithArt(ids.ownReport), WS);
    await design(pageWithArt(ids.otherReport), WS_B);
    const pub = await design(BASE, WS_B);
    await ReportDesign.updateOne({ _id: pub.id }, { $set: { published: { doc: clean(pageWithArt(ids.published)), period: '2026-11' } } });
    await ReportShare.collection.insertOne({ workspaceId: WS_B, frozen: { doc: clean(pageWithArt(ids.frozen)), note: '' } });
    await createTemplate({ doc: pageWithArt(ids.template) });
    await design(
      { ...BASE, pages: [{ id: 'p1', blocks: [{ id: 'img', type: 'image', x: 0, y: 0, w: 100, h: 100, props: { url: svc.assetPath(ids.imageBlock) } }] }] },
      WS_B
    );
    await design(pageWithArt(ids.otherOrg), WS_OTHER_ORG);

    const removedAt = new Date();
    for (const k of Object.keys(ids)) {
      assert.deepStrictEqual(await assetService.removeAsset(WS, ids[k], { now: removedAt }), { removed: true, purged: 0 }, k);
      assert.ok(await assetService.getPublicAsset(ids[k]), `${k} still served`);
    }
    assert.deepStrictEqual(await assetService.listAssets(WS), []);
    // An hour later: only the images nothing of this org uses go.
    const later = new Date(removedAt.getTime() + assetService.PURGE_AFTER_MS);
    assert.deepStrictEqual(await assetService.purgeHiddenAssets(WS, { now: later }), { purged: 2 });
    for (const k of ['ownReport', 'otherReport', 'published', 'frozen', 'template', 'imageBlock']) {
      assert.ok(await assetService.getPublicAsset(ids[k]), `${k} still served`);
    }
    for (const k of ['unused', 'otherOrg']) assert.equal(await assetService.getPublicAsset(ids[k]), null, `${k} gone`);
  });

  // ── CR3-4 / INT-3 ──

  it('deleting a workspace keeps (moves to the org) every image another workspace, a sent email or a template uses', async () => {
    const deletion = require('../src/services/deletionService');
    const orgTeardown = require('../src/services/orgTeardown');
    const realTeardown = orgTeardown.teardownWorkspace;
    orgTeardown.teardownWorkspace = async () => ({ ok: true, steps: [] });
    try {
      const ids = {};
      for (const k of ['unused', 'ownOnly', 'otherReport', 'published', 'undo', 'frozen', 'template']) {
        ids[k] = assetService.newAssetId();
        await ReportAsset.collection.insertOne(row({ assetId: ids[k], hiddenAt: k === 'template' ? new Date() : null }));
      }
      const pageWithArt = (assetId) => clean({ ...BASE, pages: [{ ...BASE.pages[0], backgroundImage: art(assetId) }] });
      await design(pageWithArt(ids.ownOnly), WS);
      await design(pageWithArt(ids.otherReport), WS_B);
      const p = await design(BASE, WS_B);
      await ReportDesign.updateOne({ _id: p.id }, { $set: { published: { doc: pageWithArt(ids.published), period: '2026-11' }, templateUndo: { doc: pageWithArt(ids.undo) } } });
      await ReportShare.collection.insertOne({ workspaceId: WS_B, frozen: { doc: pageWithArt(ids.frozen), note: '' } });
      // Template art uploaded while editing the template from WS (the finding).
      await createTemplate({ doc: pageWithArt(ids.template) });

      const counts = await deletion.deleteWorkspaceData(WS);
      assert.equal(counts.reportAssetsKept, 5);
      assert.ok(!counts.errors, JSON.stringify(counts.errors));
      for (const k of ['otherReport', 'published', 'undo', 'frozen', 'template']) {
        const a = await ReportAsset.findOne({ assetId: ids[k] }).lean();
        assert.ok(a, `${k} kept`);
        assert.equal(a.workspaceId, null, `${k} moved off the deleted workspace`);
        assert.equal(String(a.organizationId), String(ORG));
        assert.ok(await assetService.getPublicAsset(ids[k]), `${k} still served`);
      }
      for (const k of ['unused', 'ownOnly']) assert.equal(await ReportAsset.countDocuments({ assetId: ids[k] }), 0, `${k} deleted`);
      assert.equal(await Workspace.countDocuments({ _id: WS }), 0, 'the workspace is gone');
    } finally {
      orgTeardown.teardownWorkspace = realTeardown;
    }
  });

  it('a workspace with no org keeps nothing; the org deletion removes the images it kept', async () => {
    const lone = new mongoose.Types.ObjectId();
    await Workspace.collection.insertOne({ _id: lone, name: 'Personal', organizationId: null, workspaceNumber: 9304 });
    await ReportAsset.collection.insertOne(row({ workspaceId: lone, organizationId: null }));
    assert.deepStrictEqual(await assetService.keepReferencedAssets(lone), { kept: 0 });
    const kept = row({ workspaceId: null });
    await ReportAsset.collection.insertOne(kept);
    const orgTeardown = require('../src/services/orgTeardown');
    const filter = await orgTeardown.orgScopedFilter(ORG, ReportAsset);
    assert.equal(await ReportAsset.countDocuments(filter), 1, 'the org sweep reaches an image with no workspace');
  });
});
