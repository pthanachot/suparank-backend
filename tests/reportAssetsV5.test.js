/**
 * Editor schema 5 (crq/SPEC-ASSETS.md section 2): the client logo
 * (doc.params.clientLogo, image source "clientLogo") and typed tables
 * (table source "typed" + typedRows). The rule-by-rule parity with the
 * frontend normalizeDoc lives in tests/fixtures/reportDesignParity.json (the
 * "Schema 5" cases); this file covers what only the backend does:
 *  - sanitizeParams keeps a valid client logo last, drops anything else;
 *  - publicDoc keeps the client logo only when a visible image shows it, and
 *    typed rows only on a typed table;
 *  - NO SIGNATURE DRIFT: tests/fixtures/reportV5Signatures.json holds the
 *    signatures the sanitizer computed BEFORE this change (backend 70dfa79)
 *    for a report with data tables, logos, an uploaded image and params. The
 *    same layout must keep the same publicSignature (approved monthly
 *    emails), hasLocalEdits (template links) and block sync signatures;
 *  - the schema 5 rule of the outdated-editor guard (designs and templates);
 *  - per-client rules: templates never store the client logo, "Update from
 *    template" keeps the report's own, the bulk apply never carries one,
 *    the create form's own logo is kept;
 *  - a typed table is never a metric (reportService._docMetricKeys).
 * Pure tests first, then a real (in-memory) MongoDB.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const svc = require('../src/services/reportDesignService');
const SPEC = require('../src/config/reportWidgetSpec.json');

const GOLDEN = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'reportV5Signatures.json'), 'utf8'));

const LOGO = 'Lg7Hk2Mn9Pq4Rs8Tv3Wx6Yz1';
const LOGO2 = 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8';

const docWith = (blocks, extra = {}) => ({ format: 'a4-portrait', pages: [{ id: 'p1', blocks }], ...extra });
const clean = (doc) => svc.sanitizeDoc(doc);
const copy = (v) => JSON.parse(JSON.stringify(v));
function edited(doc, fn) {
  const c = copy(doc);
  fn(c);
  return c;
}
const blockOf = (doc, id) => doc.pages.flatMap((p) => p.blocks).find((b) => b.id === id);
/** What an editor at schema 4 sends for a doc it loaded: its spec has no V5 table props, no clientLogo source, no params.clientLogo. */
function asSchema4Write(doc) {
  return edited(doc, (d) => {
    if (d.params) delete d.params.clientLogo;
    for (const p of d.pages) {
      for (const b of p.blocks) {
        if (b.type === 'table') {
          delete b.props.source;
          delete b.props.typedRows;
        }
        if (b.type === 'image' && b.props.source === 'clientLogo') b.props.source = 'brandLogo';
      }
    }
  });
}

const TYPED = 'Page\tLeads\tCTR\n/pricing\t1,204\t3.4%\n/blog/seo\t88\t1.2%';
const typedTable = (props = {}) => ({ id: 'tt', type: 'table', x: 40, y: 40, w: 700, h: 300, props: { source: 'typed', typedRows: TYPED, limit: 20, ...props } });
const clientLogoImage = (extra = {}) => ({ id: 'cl', type: 'image', x: 560, y: 40, w: 180, h: 60, props: { source: 'clientLogo', fit: 'contain' }, ...extra });

// ─── sanitizeDoc ─────────────────────────────────────────────────

describe('schema 5: sanitizeDoc', () => {
  it('EDITOR_SCHEMA is 5 or later; V5_PROPS are the table props appended last in spec order; image.source takes clientLogo', () => {
    assert.ok(svc.EDITOR_SCHEMA >= 5);
    assert.deepStrictEqual(svc.V5_PROPS, { table: ['source', 'typedRows'] });
    assert.deepStrictEqual(Object.keys(SPEC.widgets.table.props).slice(-2), ['source', 'typedRows']);
    assert.deepStrictEqual(SPEC.widgets.table.props.source, { kind: 'enum', values: ['dataset', 'typed'], default: 'dataset' });
    assert.deepStrictEqual(SPEC.widgets.table.props.typedRows, { kind: 'text', max: 6000, default: '' });
    assert.deepStrictEqual(SPEC.widgets.image.props.source.values, ['brandLogo', 'url', 'clientLogo']);
  });

  it('params.clientLogo: kept last when it is an asset id, alone it keeps the params', () => {
    assert.deepStrictEqual(clean(docWith([], { params: { clientLogo: LOGO } })).params, { client: '', preparedFor: '', goals: [], fields: [], clientLogo: LOGO });
    const out = clean(docWith([], { params: { clientLogo: LOGO, fields: [{ key: 'contact', label: 'Contact', value: 'Dana' }], client: 'Acme' } }));
    assert.deepStrictEqual(Object.keys(out.params), ['client', 'preparedFor', 'goals', 'fields', 'clientLogo']);
    assert.equal(JSON.stringify(clean(out)), JSON.stringify(out), 'idempotent, key order included');
  });

  it('params.clientLogo: anything but an exact asset id is dropped (never trimmed); empty params are then omitted', () => {
    for (const bad of [` ${LOGO}`, `${LOGO} `, `/api/public/report-assets/${LOGO}`, 'short', 'x'.repeat(65), 42, null, {}, ['a'], true, '']) {
      assert.equal(clean(docWith([], { params: { clientLogo: bad } })).params, undefined, JSON.stringify(bad));
      assert.deepStrictEqual(clean(docWith([], { params: { client: 'Acme', clientLogo: bad } })).params, { client: 'Acme', preparedFor: '', goals: [], fields: [] });
    }
  });

  it('image source clientLogo is kept; typed tables keep their rows as typed (sliced at 6000); a table from before schema 5 gets the defaults last', () => {
    const d = clean(docWith([clientLogoImage(), typedTable({ typedRows: `  ${TYPED}\r\n` }), { id: 'old', type: 'table', props: { dataset: 'ai.prompts' } }]));
    assert.equal(blockOf(d, 'cl').props.source, 'clientLogo');
    assert.equal(blockOf(d, 'tt').props.typedRows, `  ${TYPED}\r\n`);
    assert.equal(blockOf(d, 'tt').props.source, 'typed');
    assert.deepStrictEqual(Object.keys(blockOf(d, 'old').props).slice(-2), ['source', 'typedRows']);
    assert.equal(blockOf(d, 'old').props.source, 'dataset');
    assert.equal(blockOf(d, 'old').props.typedRows, '');
    assert.equal(clean(docWith([typedTable({ typedRows: 'a'.repeat(7000) })])).pages[0].blocks[0].props.typedRows.length, 6000);
    assert.equal(clean(docWith([typedTable({ source: 'Typed' })])).pages[0].blocks[0].props.source, 'dataset');
  });
});

// ─── publicDoc ───────────────────────────────────────────────────

describe('schema 5: publicDoc', () => {
  const params = { client: 'Acme', preparedFor: '', goals: [], fields: [], clientLogo: LOGO };

  it('keeps the client logo only when a VISIBLE image shows it', () => {
    assert.equal(svc.publicDoc(clean(docWith([clientLogoImage()], { params }))).params.clientLogo, LOGO);
    const hidden = svc.publicDoc(clean(docWith([clientLogoImage({ hidden: true })], { params })));
    assert.deepStrictEqual(hidden.params, { client: 'Acme', preparedFor: '', goals: [], fields: [] });
    const none = svc.publicDoc(clean(docWith([{ id: 'l', type: 'image', props: { source: 'brandLogo' } }], { params })));
    assert.equal(none.params.clientLogo, undefined);
    // A client logo alone, not shown: no params at all on the client link.
    assert.equal(svc.publicDoc(clean(docWith([], { params: { clientLogo: LOGO } }))).params, undefined);
    // Shown and alone: the params carry it, last.
    const alone = svc.publicDoc(clean(docWith([clientLogoImage()], { params: { clientLogo: LOGO } })));
    assert.deepStrictEqual(alone.params, { client: '', preparedFor: '', goals: [], fields: [], clientLogo: LOGO });
  });

  it('typed rows cross only on a typed table; a field named only by rows a client never sees stays private', () => {
    const doc = clean(
      docWith(
        [
          typedTable(),
          { id: 'ds', type: 'table', props: { dataset: 'gsc.topQueries', source: 'dataset', typedRows: 'Secret\t{{deal}}' } },
        ],
        { params: { client: 'Acme', preparedFor: '', goals: [], fields: [{ key: 'deal', label: 'Deal', value: '$40k' }] } }
      )
    );
    const pub = svc.publicDoc(doc);
    assert.equal(blockOf(pub, 'tt').props.typedRows, TYPED);
    assert.equal(blockOf(pub, 'ds').props.typedRows, '');
    assert.deepStrictEqual(pub.params.fields, []);
    assert.equal(blockOf(doc, 'ds').props.typedRows, 'Secret\t{{deal}}', 'the stored doc is not mutated');
  });
});

// ─── No signature drift ──────────────────────────────────────────

describe('schema 5: signatures stored before the deploy still match (golden values from the pre-change sanitizer)', () => {
  const after = clean(GOLDEN.doc);

  it('the golden doc is a real schema 4 report: data tables, logos, an upload, params without a client logo', () => {
    assert.equal(GOLDEN.editorSchema, 4);
    const tables = GOLDEN.stored.pages.flatMap((p) => p.blocks).filter((b) => b.type === 'table');
    assert.ok(tables.length >= 3);
    for (const t of tables) assert.ok(!('source' in t.props) && !('typedRows' in t.props), 'stored before schema 5');
    const now = after.pages.flatMap((p) => p.blocks).filter((b) => b.type === 'table');
    for (const t of now) assert.deepStrictEqual([t.props.source, t.props.typedRows], ['dataset', '']);
    assert.notEqual(svc.layoutSignature(after), GOLDEN.layoutSignature, 'the sanitized doc itself changed (tables gained props)');
  });

  it('publicSignature: a monthly email approved before the deploy matches the same report after it (with and without a note)', () => {
    assert.equal(svc.publicSignature(GOLDEN.doc), GOLDEN.publicSignature);
    assert.equal(svc.publicSignature(GOLDEN.stored), GOLDEN.publicSignature, 'the stored doc');
    assert.equal(svc.publicSignature(after), GOLDEN.publicSignature, 'saved again by a schema 5 editor');
    assert.equal(svc.publicSignature(after, { note: GOLDEN.note }), GOLDEN.publicSignatureWithNote);
  });

  it('publicSignature still changes with what a client sees: a typed table, a shown client logo; not with an unseen logo or hidden rows', () => {
    const typed = edited(after, (d) => Object.assign(blockOf(d, 'q').props, { source: 'typed', typedRows: TYPED }));
    assert.notEqual(svc.publicSignature(typed), GOLDEN.publicSignature);
    const logoShown = edited(after, (d) => {
      d.params.clientLogo = LOGO;
      blockOf(d, 'logo').props.source = 'clientLogo';
    });
    assert.notEqual(svc.publicSignature(logoShown), GOLDEN.publicSignature);
    const otherLogo = edited(logoShown, (d) => (d.params.clientLogo = LOGO2));
    assert.notEqual(svc.publicSignature(otherLogo), svc.publicSignature(logoShown), 'a new client logo is a change clients see');
    const unseen = edited(after, (d) => (d.params.clientLogo = LOGO));
    assert.equal(svc.publicSignature(unseen), GOLDEN.publicSignature, 'a logo no block shows is not on the client link');
    const hiddenRows = edited(after, (d) => (blockOf(d, 'q').props.typedRows = 'Draft\t1'));
    assert.equal(svc.publicSignature(hiddenRows), GOLDEN.publicSignature, 'rows on a dataset table are not shown');
  });

  it('hasLocalEdits: a report synced before the deploy is not edited, as stored or saved again unchanged', () => {
    const link = { orgTemplateDocSig: GOLDEN.layoutSignature };
    assert.equal(svc.hasLocalEdits({ ...link, doc: GOLDEN.stored }), false, 'as stored');
    assert.equal(svc.hasLocalEdits({ ...link, doc: after }), false, 'saved again after the deploy');
    // Its own client logo is a per-report value, never a layout edit.
    assert.equal(svc.hasLocalEdits({ ...link, doc: edited(after, (d) => (d.params.clientLogo = LOGO)) }), false, 'a client logo is not an edit');
    // Real edits are still seen.
    assert.equal(svc.hasLocalEdits({ ...link, doc: edited(after, (d) => Object.assign(blockOf(d, 'm').props, { source: 'typed', typedRows: TYPED })) }), true, 'typed table');
    assert.equal(svc.hasLocalEdits({ ...link, doc: edited(after, (d) => (blockOf(d, 'logo').props.source = 'clientLogo')) }), true, 'logo block switched');
    assert.equal(svc.hasLocalEdits({ ...link, doc: edited(after, (d) => (blockOf(d, 'q').props.limit = 5)) }), true, 'table limit');
  });

  it('Update from template: block signatures recorded before the deploy count unchanged widgets as unchanged (tables and V4 shapes alike)', () => {
    const ids = after.pages.flatMap((p) => p.blocks.map((b) => b.id));
    for (const keepLocal of [true, false]) {
      const m = svc.mergeKeepLocal(after, after, ids, GOLDEN.blockSignatures, { keepLocal });
      assert.deepEqual([m.keptEditIds, m.replacedEditIds, m.conflictIds, m.unknownEditIds], [[], [], [], []], `keepLocal ${keepLocal}`);
    }
    // A report edit made since is still seen and kept; the template did not change the widget.
    const edit = edited(after, (d) => Object.assign(blockOf(d, 'q').props, { source: 'typed', typedRows: TYPED }));
    const kept = svc.mergeKeepLocal(after, edit, ids, GOLDEN.blockSignatures, { keepLocal: true });
    assert.deepEqual(kept.keptEditIds, ['q']);
    assert.deepEqual(kept.conflictIds, []);
    assert.equal(blockOf(kept.doc, 'q').props.source, 'typed');
    // The template typed the table: a template change, no local edit.
    const fromTemplate = svc.mergeKeepLocal(edit, after, ids, GOLDEN.blockSignatures, { keepLocal: true });
    assert.deepEqual([fromTemplate.keptEditIds, fromTemplate.conflictIds], [[], []]);
    assert.equal(blockOf(fromTemplate.doc, 'q').props.source, 'typed');
  });

  it('preV5Block / preV5Doc give back the stored schema 4 form exactly, key order included, without mutating', () => {
    const before = JSON.stringify(after);
    assert.equal(JSON.stringify(svc.preV5Doc(after)), JSON.stringify(GOLDEN.stored));
    assert.equal(JSON.stringify(after), before);
    const typed = clean(docWith([typedTable()]));
    assert.equal(svc.preV5Block(typed.pages[0].blocks[0]), typed.pages[0].blocks[0], 'a typed table keeps its props (same object)');
    const shape = after.pages[0].blocks[0];
    assert.equal(svc.preV5Block(shape), shape, 'other widgets are untouched');
    for (const junk of [null, 7, 'x', [], { type: 'table' }, { type: 'table', props: null }]) assert.equal(svc.preV5Block(junk), junk);
    for (const junk of [null, 'doc', {}, { pages: 'x' }]) assert.equal(svc.preV5Doc(junk), junk);
  });
});

// ─── The guard ───────────────────────────────────────────────────

describe('schema 5: usesV5Features and the outdated-editor guard', () => {
  const FEATURES = {
    clientLogoParam: (d) => (d.params = { ...(d.params || { client: '', preparedFor: '', goals: [], fields: [] }), clientLogo: LOGO }),
    clientLogoImage: (d) => d.pages[0].blocks.push(clientLogoImage()),
    hiddenClientLogoImage: (d) => d.pages[0].blocks.push(clientLogoImage({ hidden: true })),
    typedTable: (d) => d.pages[0].blocks.push(typedTable()),
    rowsKeptOnDatasetTable: (d) => d.pages[0].blocks.push({ id: 'k', type: 'table', props: { source: 'dataset', typedRows: 'a\tb' } }),
    emptyTypedTable: (d) => d.pages[0].blocks.push(typedTable({ typedRows: '' })),
  };

  it('false for the golden schema 4 report, an empty doc, a raw doc without the props', () => {
    assert.equal(svc.usesV5Features(clean(GOLDEN.doc)), false);
    assert.equal(svc.usesV5Features(GOLDEN.stored), false);
    assert.equal(svc.usesV5Features(svc.emptyDoc()), false);
    for (const junk of [null, 'x', {}, { pages: [null, { blocks: [null, { type: 'table' }] }] }]) assert.equal(svc.usesV5Features(junk), false);
  });

  it('true for each feature alone', () => {
    for (const [name, fn] of Object.entries(FEATURES)) {
      assert.equal(svc.usesV5Features(clean(edited(clean(GOLDEN.doc), fn))), true, name);
    }
  });

  it('a schema 4 editor saving over a doc that uses a feature is refused; one that keeps it, or a doc without one, is not', () => {
    for (const [name, fn] of Object.entries(FEATURES)) {
      const stored = clean(edited(clean(GOLDEN.doc), fn));
      const raw = asSchema4Write(edited(stored, (d) => (blockOf(d, 'intro').props.text = 'Edited in an old tab')));
      assert.equal(svc.usesV5Features(clean(raw)), false, `${name}: the old write drops it`);
      assert.equal(svc.isOutdatedEditorWrite(stored, raw, clean(raw), 4), true, name);
      assert.equal(svc.isOutdatedEditorWrite(stored, raw, clean(raw), 3), true, `${name}: older still`);
      assert.equal(svc.isOutdatedEditorWrite(stored, raw, clean(raw), 5), false, `${name}: schema 5 may remove it`);
      assert.equal(svc.isOutdatedEditorWrite(stored, stored, clean(stored), 4), false, `${name}: nothing dropped`);
    }
    const plain = clean(GOLDEN.doc);
    const raw = asSchema4Write(edited(plain, (d) => (blockOf(d, 'intro').props.text = 'Edited')));
    assert.equal(svc.isOutdatedEditorWrite(plain, raw, clean(raw), 4), false, 'a report without schema 5 features stays writable');
    assert.equal(svc.isOutdatedEditorWrite(GOLDEN.stored, raw, clean(raw), 4), false, 'stored before the deploy');
  });
});

// ─── Per-client rules ────────────────────────────────────────────

describe('schema 5: the client logo is per client', () => {
  const withLogo = clean(docWith([clientLogoImage(), typedTable()], { params: { client: 'Acme', preparedFor: 'Dana', goals: [], fields: [{ key: 'contact', label: 'Contact', value: 'Dana' }], clientLogo: LOGO } }));

  it('docForTemplate clears it and keeps the client logo image blocks and typed tables', () => {
    const t = svc.docForTemplate(withLogo);
    assert.deepStrictEqual(t.params, { client: '', preparedFor: '', goals: [], fields: [{ key: 'contact', label: 'Contact', value: 'Dana' }] });
    assert.equal(blockOf(t, 'cl').props.source, 'clientLogo');
    assert.equal(blockOf(t, 'tt').props.source, 'typed');
    assert.equal(svc.docForTemplate(clean(docWith([], { params: { clientLogo: LOGO } }))).params, undefined, 'a logo alone leaves no params');
  });

  it('Update from template keeps the report\'s own client logo, in both modes; a template never brings one', () => {
    const template = svc.docForTemplate(withLogo);
    for (const keepLocal of [true, false]) {
      const m = svc.mergeKeepLocal(template, withLogo, null, null, { keepLocal });
      const out = clean(m.doc);
      assert.equal(out.params.clientLogo, LOGO, `keepLocal ${keepLocal}`);
      assert.deepStrictEqual(Object.keys(out.params), ['client', 'preparedFor', 'goals', 'fields', 'clientLogo']);
      const none = clean(svc.mergeKeepLocal(edited(template, (d) => (d.params.clientLogo = LOGO2)), edited(withLogo, (d) => delete d.params.clientLogo), null, null, { keepLocal }).doc);
      assert.equal(none.params.clientLogo, undefined, 'the template\'s value never reaches a report');
    }
  });

  it('paramsFromTemplate: the create form\'s own client logo is kept, the template\'s never', () => {
    const tp = { client: '', preparedFor: '', goals: [], fields: [], clientLogo: LOGO2 };
    assert.equal(svc.paramsFromTemplate(tp, { client: 'Acme', clientLogo: LOGO }).clientLogo, LOGO);
    assert.equal(svc.paramsFromTemplate(tp, { client: 'Acme' }).clientLogo, undefined);
    assert.equal(clean(docWith([], { params: svc.paramsFromTemplate(null, { clientLogo: 'not an id' }) })).params, undefined);
  });
});

describe('schema 5: a typed table never reads as Search Console or a metric', () => {
  it('_docMetricKeys and the public goals ignore tables, typed or not', () => {
    const reportService = require('../src/services/reportService');
    const doc = clean(docWith([typedTable(), { id: 'q', type: 'table', props: { dataset: 'gsc.topQueries' } }], { params: { client: 'Acme', preparedFor: '', goals: [{ metric: 'gsc.clicks', target: 10 }], fields: [] } }));
    assert.deepEqual([...reportService._docMetricKeys(doc)], []);
    assert.deepEqual(svc.publicDoc(doc).params.goals, []);
  });
});

// ─── Real database ───────────────────────────────────────────────

describe('schema 5 against a real database', () => {
  const { connect, clear, disconnect } = require('./helpers/memoryMongo');
  const ReportDesign = require('../src/models/ReportDesign');
  const OrgReportTemplate = require('../src/models/OrgReportTemplate');
  const Organization = require('../src/models/Organization');
  const templateService = require('../src/services/orgReportTemplateService');

  const WS = new mongoose.Types.ObjectId();
  const ORG = new mongoose.Types.ObjectId();
  const OWNER = new mongoose.Types.ObjectId();

  before(async () => {
    await connect();
    await Promise.all([ReportDesign.init(), OrgReportTemplate.init()]);
  });
  after(async () => {
    await disconnect();
  });
  beforeEach(async () => {
    await clear();
    await Organization.collection.insertOne({ _id: ORG, name: 'Agency', slug: 'agency-assets-v5', ownerId: OWNER });
  });

  const V5_DOC = docWith([clientLogoImage(), typedTable(), { id: 'h', type: 'heading', props: { text: 'Hello' } }], {
    params: { client: 'Acme', preparedFor: '', goals: [], fields: [], clientLogo: LOGO },
  });
  const create = (doc) => svc.createDesign({ workspaceId: WS, organizationId: ORG, userId: String(OWNER), name: 'Acme monthly report', doc });

  it('createDesign stores the client logo and the typed table as sent; the share view shows the logo only while a block does', async () => {
    const d = await create(V5_DOC);
    assert.equal(JSON.stringify(d.doc), JSON.stringify(clean(V5_DOC)));
    const share = await svc.getDesignForShare(d.id, WS);
    assert.equal(share.doc.params.clientLogo, LOGO);
    assert.equal(blockOf(share.doc, 'tt').props.typedRows, TYPED);
    const saved = await svc.updateDesign(WS, d.id, { version: 1, doc: edited(clean(V5_DOC), (doc) => (blockOf(doc, 'cl').hidden = true)), editorSchema: 5 }, String(OWNER));
    assert.equal(saved.doc.params.clientLogo, LOGO, 'the report keeps it');
    assert.equal((await svc.getDesignForShare(d.id, WS)).doc.params.clientLogo, undefined, 'clients no longer get it');
  });

  it('PATCH: a schema 4 editor dropping them gets 409 editor_outdated and nothing is written; schema 5 saves', async () => {
    const d = await create(V5_DOC);
    const raw = asSchema4Write(edited(clean(V5_DOC), (doc) => (blockOf(doc, 'h').props.text = 'Edited in an old tab')));
    await assert.rejects(svc.updateDesign(WS, d.id, { version: 1, doc: raw, editorSchema: 4 }, String(OWNER)), (e) => e.status === 409 && e.code === 'editor_outdated' && e.version === 1);
    const stored = await ReportDesign.findById(d.id).lean();
    assert.deepStrictEqual(stored.doc, clean(V5_DOC), 'nothing written');
    const saved = await svc.updateDesign(WS, d.id, { version: 1, doc: raw, editorSchema: 5 }, String(OWNER));
    assert.equal(saved.version, 2);
    assert.equal(svc.usesV5Features(saved.doc), false, 'schema 5 may remove them');
  });

  it('a template never stores the client logo; a report made from it gets the create form\'s; the bulk apply path gets none; templates keep the guard', async () => {
    const { template } = await templateService.createTemplate({ organizationId: ORG, workspaceId: WS, userId: String(OWNER), body: { name: 'Agency deck', doc: V5_DOC } });
    const storedT = await OrgReportTemplate.findById(template.id).lean();
    assert.equal(storedT.doc.params, undefined, 'no client name, no client logo');
    assert.equal(blockOf(storedT.doc, 'cl').props.source, 'clientLogo', 'the placeholder block stays');

    const own = await svc.createDesign({ workspaceId: WS, organizationId: ORG, userId: String(OWNER), name: 'Beta report', orgTemplateId: template.id, params: { client: 'Beta', clientLogo: LOGO2 } });
    assert.equal(own.doc.params.clientLogo, LOGO2);
    assert.equal(own.orgTemplate.localEdits, false);

    // The bulk apply creates through createDesignFromOrgTemplate without params.
    const bulk = await svc.createDesignFromOrgTemplate({ workspaceId: WS, organizationId: ORG, userId: String(OWNER), name: 'Gamma report', template: storedT });
    assert.equal(bulk.doc.params, undefined);

    const raw = asSchema4Write(clean(storedT.doc));
    await assert.rejects(
      templateService.updateTemplate(ORG, template.id, { version: 1, doc: raw, editorSchema: 4 }, String(OWNER)),
      (e) => e.status === 409 && e.code === 'editor_outdated' && /template/.test(e.message)
    );
    const ok = await templateService.updateTemplate(ORG, template.id, { version: 1, doc: { ...raw, params: { clientLogo: LOGO } }, editorSchema: 5 }, String(OWNER));
    assert.equal(ok.docChanged, true);
    assert.equal((await OrgReportTemplate.findById(template.id).lean()).doc.params, undefined, 'a template write never stores a client logo');
  });

  it('no drift in stored links: a design and a template stored before the deploy read as unchanged, and saving the same layout changes nothing', async () => {
    const t = await OrgReportTemplate.create({
      organizationId: ORG,
      name: 'Old deck',
      // As the old sanitizer stored it (preV5Doc: no V5 table props).
      doc: svc.preV5Doc(svc.docForTemplate(GOLDEN.stored)),
      version: 1,
      docVersion: 3,
      docSig: 'stored-before-schema-5',
    });
    const storedTemplateDoc = (await OrgReportTemplate.findById(t._id).lean()).doc;
    // The template doc as the old sanitizer stored it: tables without the V5 props.
    assert.ok(!('source' in blockOf(storedTemplateDoc, 'q').props));
    const d = await ReportDesign.create({
      workspaceId: WS,
      organizationId: ORG,
      name: 'Acme monthly report',
      doc: GOLDEN.stored,
      version: 1,
      orgTemplateId: t._id,
      orgTemplateDocVersion: 3,
      orgTemplateDocSig: GOLDEN.layoutSignature,
      orgTemplateBlockIds: GOLDEN.stored.pages.flatMap((p) => p.blocks.map((b) => b.id)),
      orgTemplateBlockSigs: { ...GOLDEN.blockSignatures, ...GOLDEN.pageArtSignatures },
    });
    const loaded = await svc.getDesign(WS, String(d._id));
    assert.equal(loaded.orgTemplate.localEdits, false, 'as stored');
    const saved = await svc.updateDesign(WS, String(d._id), { version: 1, doc: loaded.doc, editorSchema: 5 }, String(OWNER));
    assert.equal(saved.orgTemplate.localEdits, false, 'saved again by a schema 5 editor');
    const list = await svc.listDesigns(WS);
    assert.equal(list.find((x) => x.id === String(d._id)).orgTemplate.localEdits, false, 'the Reports home agrees');

    // The template saved back with the same layout: no new docVersion, linked reports are not flagged.
    const same = await templateService.getTemplate(ORG, String(t._id));
    const res = await templateService.updateTemplate(ORG, String(t._id), { version: 1, doc: same.doc, editorSchema: 5 }, String(OWNER));
    assert.equal(res.docChanged, false);
    assert.equal((await OrgReportTemplate.findById(t._id).lean()).docVersion, 3);

    // "Update from template" sees no edits on any widget.
    const preview = await svc.updateFromTemplate(WS, ORG, String(d._id), { version: 2, dryRun: true });
    assert.equal(preview.preview.localEditsKept + preview.preview.conflicts + preview.preview.unknownEdits, 0);
  });
});
