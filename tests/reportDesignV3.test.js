/**
 * Client Reports v3 (SPEC-V3 section 2), the backend half of the doc
 * contract. The rule-by-rule parity with the frontend normalizeDoc lives in
 * tests/fixtures/reportDesignParity.json (reportDesignService.test.js); this
 * file covers what only the backend does with the new keys:
 *  - publicDoc keeps params (field labels blanked) and page art, drops the
 *    recipe; publicSignature (the monthly email's approval binding) changes
 *    with what a client sees and not with editor-only parts;
 *  - the level-aware outdated-editor guard (usesV3Features, writerLevel,
 *    isOutdatedEditorWrite) for designs AND agency templates;
 *  - "Update from template" keeps the report's own params and recipe and
 *    appends new template fields; "Save as template" clears per-client params.
 * Pure tests first, then a real (in-memory) MongoDB.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const svc = require('../src/services/reportDesignService');
const monthly = require('../src/services/monthlyReportService');
const SPEC = require('../src/config/reportWidgetSpec.json');

const P = SPEC.limits.assetPathPrefix;
const ASSET = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
const ASSET2 = 'zYxWvUtSrQpOnMlKjIhGfEdCbA987654';

/** A plain v2 layout (no v3 feature): a heading, a text, a logo, a KPI. */
const V2 = {
  format: 'a4-portrait',
  theme: { accent: '#2B5BE8', font: 'geist' },
  pages: [
    {
      id: 'p1',
      name: 'Cover',
      background: 'white',
      blocks: [
        { id: 'h', type: 'heading', x: 48, y: 48, w: 480, h: 48, props: { text: '{{client}}' } },
        { id: 't', type: 'text', x: 48, y: 120, w: 480, h: 96, props: { text: 'Hello' } },
        { id: 'logo', type: 'image', x: 600, y: 40, w: 150, h: 60 },
        { id: 'k', type: 'kpi', x: 48, y: 240, w: 216, h: 128 },
      ],
    },
  ],
};

const PARAMS = {
  client: 'Acme Corp',
  preparedFor: 'Dana Lee, Head of Marketing',
  goals: [{ metric: 'gsc.clicks', target: 20000 }],
  fields: [{ key: 'contact_name', label: 'Contact name', value: 'Dana Lee' }],
};
const RECIPE = { scenario: 'monthly', style: 'clean', detail: 'standard', sections: ['summary', 'search'] };

/** V2 with every v3 feature. */
const V3 = {
  ...V2,
  theme: { accent: '#2B5BE8', font: 'elegant' },
  pages: [
    {
      ...V2.pages[0],
      backgroundImage: { assetId: ASSET, fit: 'cover', opacity: 100, tone: 'dark' },
      blocks: [
        ...V2.pages[0].blocks,
        { id: 'art', type: 'image', x: 400, y: 600, w: 300, h: 200, props: { source: 'url', url: `${P}${ASSET2}` } },
        // Wave 3 (INT-5): the field reaches the public doc only because a visible text uses it.
        { id: 'who', type: 'text', x: 48, y: 900, w: 480, h: 48, props: { text: 'Your contact: {{contact_name}}' } },
      ],
    },
  ],
  params: PARAMS,
  recipe: RECIPE,
};

const clean = (d) => svc.sanitizeDoc(d);
const copy = (v) => JSON.parse(JSON.stringify(v));
const edited = (doc, fn) => {
  const c = copy(doc);
  fn(c);
  return c;
};

// ─── Spec contract ───────────────────────────────────────────────

describe('v3 spec limits and helpers', () => {
  it('the spec carries the v3 limits the sanitizer reads, and the image url allows asset paths', () => {
    assert.ok(SPEC.editorSchema >= 3, 'schema 3 or later (4 since the Dec 19 elements)');
    assert.deepStrictEqual(SPEC.fonts, ['geist', 'system', 'serif', 'grotesk', 'elegant']);
    for (const k of ['paramClientMax', 'paramPreparedForMax', 'maxGoals', 'goalMax', 'maxFields', 'fieldKeyPattern', 'fieldLabelMax', 'fieldValueMax', 'recipeSectionsMax', 'assetIdPattern', 'assetPathPrefix']) {
      assert.ok(SPEC.limits[k] !== undefined, k);
    }
    assert.equal(SPEC.widgets.image.props.url.allowAsset, true);
    assert.equal(svc.ASSET_PATH_PREFIX, '/api/public/report-assets/');
  });

  it('isAssetId, isAssetPath and assetPath', () => {
    assert.equal(svc.isAssetId(ASSET), true);
    assert.equal(svc.isAssetId('short'), false);
    assert.equal(svc.isAssetId(42), false);
    assert.equal(svc.assetPath(ASSET), `${P}${ASSET}`);
    assert.equal(svc.isAssetPath(`${P}${ASSET}`), true);
    for (const bad of [`${P}${ASSET}?x=1`, `${P}`, `https://x.test${P}${ASSET}`, ` ${P}${ASSET}`, null]) assert.equal(svc.isAssetPath(bad), false, String(bad));
  });

  it('a v2 doc normalizes unchanged (no v3 key appears) and every v3 key round-trips idempotently', () => {
    const v2 = clean(V2);
    assert.deepStrictEqual(Object.keys(v2), ['schemaVersion', 'format', 'theme', 'pages']);
    assert.deepStrictEqual(Object.keys(v2.pages[0]), ['id', 'name', 'background', 'blocks']);
    const v3 = clean(V3);
    assert.deepStrictEqual(Object.keys(v3), ['schemaVersion', 'format', 'theme', 'pages', 'params', 'recipe']);
    assert.deepStrictEqual(Object.keys(v3.pages[0]), ['id', 'name', 'background', 'blocks', 'backgroundImage']);
    assert.equal(JSON.stringify(clean(v3)), JSON.stringify(v3));
    assert.deepStrictEqual(v3.params, PARAMS);
    assert.deepStrictEqual(v3.recipe, RECIPE);
  });

  it('the sanitizer never shares objects with its input (params, recipe, page art)', () => {
    const input = copy(V3);
    const out = clean(input);
    out.params.goals[0].target = 1;
    out.params.fields[0].value = 'changed';
    out.recipe.sections.push('x');
    out.pages[0].backgroundImage.opacity = 1;
    assert.deepStrictEqual(input, copy(V3));
  });
});

// ─── publicDoc and publicSignature ───────────────────────────────

describe('publicDoc and publicSignature (v3)', () => {
  it('publicDoc keeps params (field labels blanked) and page art, drops the recipe, and never mutates', () => {
    const doc = clean(V3);
    const before = JSON.stringify(doc);
    const pub = svc.publicDoc(doc);
    assert.equal(JSON.stringify(doc), before);
    assert.deepStrictEqual(Object.keys(pub), ['schemaVersion', 'format', 'theme', 'pages', 'params']);
    assert.ok(!('recipe' in pub));
    assert.deepStrictEqual(pub.params, { ...PARAMS, fields: [{ key: 'contact_name', label: '', value: 'Dana Lee' }] });
    assert.deepStrictEqual(Object.keys(pub.pages[0]), ['id', 'name', 'background', 'blocks', 'backgroundImage']);
    assert.deepStrictEqual(pub.pages[0].backgroundImage, doc.pages[0].backgroundImage);
    assert.notEqual(pub.pages[0].backgroundImage, doc.pages[0].backgroundImage, 'a copy');
    assert.equal(pub.pages[0].blocks.find((b) => b.id === 'art').props.url, `${P}${ASSET2}`);
    // The public doc is itself a valid doc (the frontend normalizes it again).
    assert.deepStrictEqual(clean(pub), pub);
    const json = JSON.stringify(pub);
    for (const secret of ['Contact name', '"scenario"', '"sections"']) assert.ok(!json.includes(secret), secret);
  });

  it('a v2 doc keeps exactly its old public shape', () => {
    const pub = svc.publicDoc(clean(V2));
    assert.deepStrictEqual(Object.keys(pub), ['schemaVersion', 'format', 'theme', 'pages']);
    assert.deepStrictEqual(Object.keys(pub.pages[0]), ['id', 'name', 'background', 'blocks']);
  });

  it('publicSignature changes with what a client sees: client, prepared for, a goal, a field value, page art, an asset image', () => {
    const base = clean(V3);
    const same = svc.publicSignature(base);
    const changes = {
      client: (d) => (d.params.client = 'Acme Inc'),
      preparedFor: (d) => (d.params.preparedFor = ''),
      goal: (d) => (d.params.goals[0].target = 25000),
      goalGone: (d) => (d.params.goals = []),
      fieldValue: (d) => (d.params.fields[0].value = 'Sam'),
      paramsGone: (d) => delete d.params,
      artTone: (d) => (d.pages[0].backgroundImage.tone = 'light'),
      artGone: (d) => delete d.pages[0].backgroundImage,
      artAsset: (d) => (d.pages[0].backgroundImage.assetId = ASSET2),
      assetImage: (d) => (d.pages[0].blocks[4].props.url = `${P}${ASSET}`),
      font: (d) => (d.theme.font = 'grotesk'),
    };
    for (const [name, fn] of Object.entries(changes)) assert.notEqual(svc.publicSignature(edited(base, fn)), same, name);
  });

  it('publicSignature keeps for editor-only parts: the recipe and a field label', () => {
    const base = clean(V3);
    const same = svc.publicSignature(base);
    assert.equal(svc.publicSignature(edited(base, (d) => (d.recipe.style = 'bold'))), same, 'recipe style');
    assert.equal(svc.publicSignature(edited(base, (d) => delete d.recipe)), same, 'recipe gone');
    assert.equal(svc.publicSignature(edited(base, (d) => (d.params.fields[0].label = 'Main contact'))), same, 'field label');
    // Wave 3 (INT-5): a goal no visible KPI shows and a field no visible text uses never reach the client.
    assert.equal(svc.publicSignature(edited(base, (d) => d.params.goals.push({ metric: 'ai.visibility', target: 40 }))), same, 'unshown goal');
    assert.equal(svc.publicSignature(edited(base, (d) => d.params.fields.push({ key: 'po_number', label: 'PO', value: 'PO-1' }))), same, 'unused field');
  });

  it('the approval binding (bindingMatches) notices a params change and not a recipe change', () => {
    const designId = new mongoose.Types.ObjectId();
    const bind = (doc) => ({
      snapshotGeneratedAt: new Date('2026-12-01T00:00:00Z'),
      commentaryHash: 'h',
      manualHash: null,
      designId,
      designVersion: 4,
      designSig: svc.publicSignature(doc),
    });
    const approved = bind(clean(V3));
    assert.equal(monthly.bindingMatches(approved, bind(clean(V3))), true);
    assert.equal(monthly.bindingMatches(approved, bind(edited(clean(V3), (d) => (d.params.client = 'Other client')))), false);
    assert.equal(monthly.bindingMatches(approved, bind(edited(clean(V3), (d) => (d.params.goals = [])))), false);
    assert.equal(monthly.bindingMatches(approved, bind(edited(clean(V3), (d) => (d.recipe.detail = 'detailed')))), true);
  });
});

// ─── Outdated-editor guard ───────────────────────────────────────

describe('the level-aware outdated-editor guard', () => {
  const v2 = clean(V2);
  const v3 = clean(V3);

  it('usesV3Features: false for a v2 doc, true for each v3 feature alone', () => {
    assert.equal(svc.usesV3Features(v2), false);
    assert.equal(svc.usesV3Features(svc.emptyDoc()), false);
    assert.equal(svc.usesV3Features(clean({ ...V2, theme: { font: 'serif' } })), false, 'serif is a v2 font');
    const features = {
      params: (d) => (d.params = { client: 'Acme' }),
      paramsFieldOnly: (d) => (d.params = { fields: [{ key: 'k', label: '', value: '' }] }),
      recipe: (d) => (d.recipe = { scenario: 'monthly' }),
      grotesk: (d) => (d.theme.font = 'grotesk'),
      elegant: (d) => (d.theme.font = 'elegant'),
      pageArt: (d) => (d.pages[0].backgroundImage = { assetId: ASSET }),
      assetImage: (d) => (d.pages[0].blocks[2].props.url = `${P}${ASSET}`),
    };
    for (const [name, fn] of Object.entries(features)) {
      assert.equal(svc.usesV3Features(clean(edited(v2, fn))), true, name);
    }
    // An https image is not a v3 feature.
    assert.equal(svc.usesV3Features(clean(edited(v2, (d) => (d.pages[0].blocks[2].props.url = 'https://cdn.test/x.png')))), false);
  });

  it('writerLevel: the integer editorSchema wins, else 2 for a canvas editor doc, else 1', () => {
    assert.equal(svc.writerLevel(v2, 3), 3);
    assert.equal(svc.writerLevel(v2, 2), 2);
    assert.equal(svc.writerLevel({}, 1), 1);
    assert.equal(svc.writerLevel(v2, undefined), 2, 'every shape/divider/text/image carries the canvas props');
    for (const junk of [null, '3', 3.5, {}]) assert.equal(svc.writerLevel({ pages: [] }, junk), 1, String(junk));
    assert.equal(svc.writerKeepsCanvas(v2, undefined), true);
    assert.equal(svc.writerKeepsCanvas({ pages: [] }, 1), false);
  });

  /** What a v2 editor (schema 2) sends after an edit of a v3 doc: its normalizer dropped every v3 key. */
  const v2Write = edited(v2, (d) => (d.pages[0].blocks[1].props.text = 'Hello there'));

  it('a schema 2 editor stripping the v3 features of the stored doc is refused; schema 3 is not', () => {
    assert.equal(svc.isOutdatedEditorWrite(v3, v2Write, clean(v2Write), 2), true);
    assert.equal(svc.isOutdatedEditorWrite(v3, v2Write, clean(v2Write), undefined), true, 'the doc shows schema 2 only');
    assert.equal(svc.isOutdatedEditorWrite(v3, v2Write, clean(v2Write), 3), false, 'the current editor may remove them');
    assert.equal(svc.isOutdatedEditorWrite(v3, v2Write, clean(v2Write), 4), false);
  });

  it('each v3 feature alone in the stored doc protects it from a schema 2 write', () => {
    const only = {
      params: (d) => (d.params = PARAMS),
      recipe: (d) => (d.recipe = RECIPE),
      font: (d) => (d.theme.font = 'grotesk'),
      pageArt: (d) => (d.pages[0].backgroundImage = { assetId: ASSET }),
      assetImage: (d) => (d.pages[0].blocks[2].props.url = `${P}${ASSET}`),
    };
    for (const [name, fn] of Object.entries(only)) {
      assert.equal(svc.isOutdatedEditorWrite(clean(edited(v2, fn)), v2Write, clean(v2Write), 2), true, name);
    }
  });

  it('a schema 2 editor stays free on v2 docs, and a write that still uses a v3 feature is not refused', () => {
    assert.equal(svc.isOutdatedEditorWrite(v2, v2Write, clean(v2Write), 2), false);
    assert.equal(svc.isOutdatedEditorWrite(null, v2Write, clean(v2Write), 2), false, 'a broken stored doc');
    const keepsParams = edited(v2Write, (d) => (d.params = { client: 'Acme' }));
    assert.equal(svc.isOutdatedEditorWrite(v3, keepsParams, clean(keepsParams), 2), false);
  });

  it('level 1 (no marker, an old doc) is checked against both the canvas and the v3 features', () => {
    // A pre-canvas write: text without `weight`, shape without the canvas props.
    const old = { format: 'a4-portrait', pages: [{ id: 'p1', blocks: [{ id: 't', type: 'text', props: { text: 'Hi' } }] }] };
    assert.equal(svc.writerLevel(old, undefined), 1);
    const storedV3Only = clean({ ...old, params: { client: 'Acme' } });
    assert.equal(svc.isOutdatedEditorWrite(storedV3Only, old, clean(old), undefined), true, 'v3 rule at level 1');
    const storedCanvasOnly = clean({ ...old, pages: [{ id: 'p1', blocks: [{ id: 't', type: 'text', hidden: true, props: { text: 'Hi' } }] }] });
    assert.equal(svc.isOutdatedEditorWrite(storedCanvasOnly, old, clean(old), undefined), true, 'canvas rule at level 1');
    assert.equal(svc.isOutdatedEditorWrite(storedCanvasOnly, old, clean(old), 2), false, 'a canvas editor may unhide');
  });
});

// ─── Agency templates: merge and save ────────────────────────────

describe('mergeKeepLocal keeps the report\'s own params and recipe (v3)', () => {
  const template = clean({
    ...V2,
    params: {
      client: 'Template client',
      preparedFor: 'Template contact',
      goals: [{ metric: 'ai.visibility', target: 50 }],
      fields: [
        { key: 'contact_name', label: 'Template label', value: 'Template value' },
        { key: 'account_manager', label: 'Account manager', value: 'Sam' },
      ],
    },
    recipe: { scenario: 'ai-search', style: 'midnight', detail: 'detailed', sections: ['ai-overview'] },
  });

  it('the design keeps client, prepared for, goals, its fields and its recipe; a new template field is appended', () => {
    const design = clean(V3);
    for (const keepLocal of [true, false]) {
      const merged = svc.mergeKeepLocal(template, design, [], {}, { keepLocal });
      const out = clean(merged.doc);
      assert.deepStrictEqual(out.params, {
        client: 'Acme Corp',
        preparedFor: 'Dana Lee, Head of Marketing',
        goals: [{ metric: 'gsc.clicks', target: 20000 }],
        fields: [
          { key: 'contact_name', label: 'Contact name', value: 'Dana Lee' },
          { key: 'account_manager', label: 'Account manager', value: 'Sam' },
        ],
      }, `keepLocal ${keepLocal}`);
      assert.deepStrictEqual(out.recipe, RECIPE, `keepLocal ${keepLocal}`);
      assert.equal(out.theme.font, 'geist', 'the template theme still wins');
    }
  });

  it('a design without params or recipe gets only the new template fields, never the template client or goals', () => {
    const out = clean(svc.mergeKeepLocal(template, clean(V2), [], {}).doc);
    assert.deepStrictEqual(out.params, {
      client: '',
      preparedFor: '',
      goals: [],
      fields: template.params.fields,
    });
    assert.ok(!('recipe' in out));
    const bare = clean(V2);
    const noFields = clean(svc.mergeKeepLocal(bare, bare, [], {}).doc);
    assert.ok(!('params' in noFields) && !('recipe' in noFields));
  });

  it('appended fields stop at maxFields once sanitized; the inputs are not mutated', () => {
    const many = clean({ ...V2, params: { fields: Array.from({ length: 12 }, (_, i) => ({ key: `t${i}`, label: '', value: String(i) })) } });
    const design = clean({ ...V2, params: { fields: Array.from({ length: 10 }, (_, i) => ({ key: `d${i}`, label: '', value: String(i) })) } });
    const before = [JSON.stringify(many), JSON.stringify(design)];
    const out = clean(svc.mergeKeepLocal(many, design, [], {}).doc);
    assert.equal(out.params.fields.length, SPEC.limits.maxFields);
    assert.deepStrictEqual(out.params.fields.slice(10).map((f) => f.key), ['t0', 't1']);
    assert.deepStrictEqual([JSON.stringify(many), JSON.stringify(design)], before);
  });

  it('page art follows the pages: the template page keeps its art, a local page copy keeps the design\'s', () => {
    const t = clean({ ...V2, pages: [{ ...V2.pages[0], backgroundImage: { assetId: ASSET2 } }] });
    const d = clean({
      ...V2,
      pages: [V2.pages[0], { id: 'local', blocks: [{ id: 'mine', type: 'text', props: { text: 'Mine' } }], backgroundImage: { assetId: ASSET, tone: 'dark' } }],
    });
    const out = clean(svc.mergeKeepLocal(t, d, ['h', 't', 'logo', 'k'], {}).doc);
    assert.equal(out.pages[0].backgroundImage.assetId, ASSET2);
    assert.equal(out.pages[1].id, 'local');
    assert.deepStrictEqual(out.pages[1].backgroundImage, { assetId: ASSET, fit: 'cover', opacity: 100, tone: 'dark' });
  });

  it('docForTemplate clears client, prepared for and goals; keeps fields, recipe and page art', () => {
    const out = svc.docForTemplate(clean(V3));
    assert.deepStrictEqual(out.params, { client: '', preparedFor: '', goals: [], fields: PARAMS.fields });
    assert.deepStrictEqual(out.recipe, RECIPE);
    assert.equal(out.pages[0].backgroundImage.assetId, ASSET);
    const noFields = svc.docForTemplate(clean({ ...V2, params: { client: 'Acme', goals: [{ metric: 'gsc.clicks', target: 5 }] } }));
    assert.ok(!('params' in noFields), 'nothing left: the key is omitted');
    assert.deepStrictEqual(svc.docForTemplate(clean(V2)), clean(V2));
  });
});

// ─── Real database ───────────────────────────────────────────────

describe('v3 writes against a real database', () => {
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
    await Organization.collection.insertOne({ _id: ORG, name: 'Agency', slug: 'agency-v3', ownerId: OWNER });
  });

  const create = (doc) => svc.createDesign({ workspaceId: WS, organizationId: ORG, userId: String(OWNER), name: 'Acme monthly report', doc });

  it('createDesign stores a composed v3 doc as sent; getDesign returns it; the share view drops the recipe', async () => {
    const d = await create(V3);
    assert.equal(JSON.stringify(d.doc), JSON.stringify(clean(V3)));
    const loaded = await svc.getDesign(WS, d.id);
    assert.deepStrictEqual(loaded.doc, clean(V3));
    const share = await svc.getDesignForShare(d.id, WS);
    assert.ok(!('recipe' in share.doc));
    assert.equal(share.doc.params.client, 'Acme Corp');
    assert.equal(share.doc.params.fields[0].label, '');
    assert.equal(share.doc.pages[0].backgroundImage.assetId, ASSET);
    const info = await svc.getDesignExportInfo(d.id, WS);
    assert.deepStrictEqual(info, { format: 'a4-portrait', pageIds: ['p1'], client: 'Acme Corp' });
    assert.equal(await svc.getDesignExportInfo(d.id, new mongoose.Types.ObjectId()), null, 'another workspace');
  });

  it('PATCH: a schema 2 editor dropping v3 features gets 409 editor_outdated and nothing is written; schema 3 saves', async () => {
    const d = await create(V3);
    const strip = edited(clean(V2), (doc) => (doc.pages[0].blocks[1].props.text = 'Edited in an old tab'));
    await assert.rejects(
      svc.updateDesign(WS, d.id, { version: 1, doc: strip, editorSchema: 2 }, String(OWNER)),
      (e) => e.status === 409 && e.code === 'editor_outdated' && e.version === 1
    );
    await assert.rejects(svc.updateDesign(WS, d.id, { version: 1, doc: strip }, String(OWNER)), (e) => e.code === 'editor_outdated');
    const stored = await ReportDesign.findById(d.id).lean();
    assert.equal(stored.version, 1);
    assert.deepStrictEqual(stored.doc.params, PARAMS, 'nothing written');

    const saved = await svc.updateDesign(WS, d.id, { version: 1, doc: strip, editorSchema: 3 }, String(OWNER));
    assert.equal(saved.version, 2);
    assert.ok(!('params' in saved.doc) && !('recipe' in saved.doc));
  });

  it('PATCH: a schema 2 editor still saves a design that never used a v3 feature', async () => {
    const d = await create(V2);
    const next = edited(clean(V2), (doc) => (doc.pages[0].blocks[1].props.text = 'Edited'));
    const saved = await svc.updateDesign(WS, d.id, { version: 1, doc: next, editorSchema: 2 }, String(OWNER));
    assert.equal(saved.version, 2);
  });

  it('agency template PATCH: the same guard (409 editor_outdated for schema 2 stripping v3, schema 3 saves)', async () => {
    const { template } = await templateService.createTemplate({
      organizationId: ORG,
      workspaceId: WS,
      userId: String(OWNER),
      body: { name: 'Agency deck', doc: V3 },
    });
    const strip = clean(V2);
    await assert.rejects(
      templateService.updateTemplate(ORG, template.id, { version: 1, doc: strip, editorSchema: 2 }, String(OWNER)),
      (e) => e.status === 409 && e.code === 'editor_outdated' && /template/.test(e.message)
    );
    const ok = await templateService.updateTemplate(ORG, template.id, { version: 1, doc: strip, editorSchema: 3 }, String(OWNER));
    assert.equal(ok.docChanged, true);
  });

  it('Save as template clears the client, prepared for and goals of the template doc; the design keeps them', async () => {
    const d = await create(V3);
    const { template, linkedDesignId } = await templateService.createTemplate({
      organizationId: ORG,
      workspaceId: WS,
      userId: String(OWNER),
      body: { name: 'From Acme', designId: d.id },
    });
    assert.equal(linkedDesignId, d.id);
    assert.deepStrictEqual(template.doc.params, { client: '', preparedFor: '', goals: [], fields: PARAMS.fields });
    assert.deepStrictEqual(template.doc.recipe, RECIPE);
    const design = await svc.getDesign(WS, d.id);
    assert.deepStrictEqual(design.doc.params, PARAMS);
    assert.equal(design.orgTemplate.localEdits, false, 'the link is synced to its own doc');

    // A design made from the template starts with no client of its own.
    const fresh = await svc.createDesign({ workspaceId: WS, organizationId: ORG, name: 'Globex report', orgTemplateId: template.id });
    assert.deepStrictEqual(fresh.doc.params, { client: '', preparedFor: '', goals: [], fields: PARAMS.fields });
  });

  it('Update from template keeps the report\'s client and goals and appends a field the template added', async () => {
    const { template } = await templateService.createTemplate({
      organizationId: ORG,
      workspaceId: WS,
      userId: String(OWNER),
      body: { name: 'Agency deck', doc: { ...V2, params: { fields: [{ key: 'contact_name', label: 'Contact', value: '' }] } } },
    });
    const d = await svc.createDesign({ workspaceId: WS, organizationId: ORG, name: 'Acme report', orgTemplateId: template.id });
    // The report fills in its own values.
    const own = edited(d.doc, (doc) => {
      doc.params.client = 'Acme Corp';
      doc.params.goals = [{ metric: 'gsc.clicks', target: 20000 }];
      doc.params.fields[0].value = 'Dana Lee';
    });
    const saved = await svc.updateDesign(WS, d.id, { version: 1, doc: own, editorSchema: 3 }, String(OWNER));
    // The agency adds a field and a heading to the template.
    const t2 = edited(template.doc, (doc) => {
      doc.params.fields.push({ key: 'account_manager', label: 'Account manager', value: 'Sam' });
      doc.pages[0].blocks.push({ id: 'new', type: 'text', x: 48, y: 400, w: 400, h: 60, props: { text: 'New in the template' } });
    });
    await templateService.updateTemplate(ORG, template.id, { version: 1, doc: t2, editorSchema: 3 }, String(OWNER));

    const preview = await svc.updateFromTemplate(WS, ORG, d.id, { version: saved.version, dryRun: true });
    const updated = await svc.updateFromTemplate(WS, ORG, d.id, { version: saved.version, resultSig: preview.preview.resultSig });
    assert.deepStrictEqual(updated.doc.params, {
      client: 'Acme Corp',
      preparedFor: '',
      goals: [{ metric: 'gsc.clicks', target: 20000 }],
      fields: [
        { key: 'contact_name', label: 'Contact', value: 'Dana Lee' },
        { key: 'account_manager', label: 'Account manager', value: 'Sam' },
      ],
    });
    assert.ok(updated.doc.pages[0].blocks.some((b) => b.id === 'new'), 'the template layout change arrived');
  });
});
