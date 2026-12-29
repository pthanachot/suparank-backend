/**
 * Client Reports v3, wave 2 (SPEC-V3 section 13), the backend contract
 * additions:
 *  - the "hero" heading level is a v3 feature (usesV3Features), so a schema 2
 *    editor that would turn it back into h2 gets 409 editor_outdated;
 *  - a template link's "edited" state ignores params and recipe
 *    (layoutSignature, hasLocalEdits): a report's own client name, goals,
 *    field values or recipe never read as local edits, older whole-doc
 *    signatures still match, and "Update from template" keeps working;
 *  - create from an agency template with parameters (POST report-designs
 *    { name, orgTemplateId, params }): paramsFromTemplate, through the
 *    service and the controller, the link starts not edited.
 * Report image removal (DELETE report-assets/:assetId) and the Figma error
 * mapping through a real fetch live in reportAsset.test.js.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const svc = require('../src/services/reportDesignService');
const SPEC = require('../src/config/reportWidgetSpec.json');

const clean = (d) => svc.sanitizeDoc(d);
const copy = (v) => JSON.parse(JSON.stringify(v));
const edited = (doc, fn) => {
  const c = copy(doc);
  fn(c);
  return c;
};

/** A plain v2 cover: an h1 client name, a text, a logo. */
const V2 = {
  format: 'a4-portrait',
  theme: { accent: '#2B5BE8', font: 'geist' },
  pages: [
    {
      id: 'p1',
      name: 'Cover',
      background: 'white',
      blocks: [
        { id: 'name', type: 'heading', x: 48, y: 200, w: 698, h: 160, props: { text: '{{client}}', level: 'h1' } },
        { id: 't', type: 'text', x: 48, y: 400, w: 480, h: 96, props: { text: 'Hello' } },
        { id: 'logo', type: 'image', x: 600, y: 40, w: 150, h: 60 },
      ],
    },
  ],
};
const withHero = (doc) => edited(doc, (d) => (d.pages[0].blocks[0].props.level = 'hero'));

// ─── Hero heading ────────────────────────────────────────────────

describe('the hero heading level (wave 2)', () => {
  it('the spec lists hero; the sanitizer keeps it and turns near misses into h2', () => {
    // "slide" is a level of editor schema 6 (tests/reportFullReports.test.js).
    assert.deepStrictEqual(SPEC.widgets.heading.props.level.values, ['display', 'h1', 'h2', 'h3', 'eyebrow', 'hero', 'slide']);
    assert.equal(clean(withHero(V2)).pages[0].blocks[0].props.level, 'hero');
    for (const near of ['HERO', 'Hero', ' hero', 'hero ', 'heros', 80, null, ['hero']]) {
      const d = clean(edited(V2, (x) => (x.pages[0].blocks[0].props.level = near)));
      assert.equal(d.pages[0].blocks[0].props.level, 'h2', JSON.stringify(near));
    }
  });

  it('usesV3Features: a hero heading alone is a v3 feature; every other level is not', () => {
    assert.equal(svc.usesV3Features(clean(V2)), false);
    assert.equal(svc.usesV3Features(clean(withHero(V2))), true);
    for (const level of ['display', 'h1', 'h2', 'h3', 'eyebrow']) {
      assert.equal(svc.usesV3Features(clean(edited(V2, (d) => (d.pages[0].blocks[0].props.level = level)))), false, level);
    }
    // A text block whose text says "hero" is nothing special.
    assert.equal(svc.usesV3Features(clean(edited(V2, (d) => (d.pages[0].blocks[1].props.text = 'hero')))), false);
    // A hidden hero heading still counts (the old editor would still rewrite it).
    assert.equal(svc.usesV3Features(clean(edited(withHero(V2), (d) => (d.pages[0].blocks[0].hidden = true)))), true);
  });

  it('the guard: a schema 2 write that turned the hero back into h2 is refused; schema 3 is not; a v2 doc stays free', () => {
    const stored = clean(withHero(V2));
    // What a v2 editor sends: its normalizer made the unknown level h2.
    const old = edited(clean(V2), (d) => (d.pages[0].blocks[1].props.text = 'Edited in an old tab'));
    assert.equal(svc.isOutdatedEditorWrite(stored, old, clean(old), 2), true);
    assert.equal(svc.isOutdatedEditorWrite(stored, old, clean(old), undefined), true, 'the doc shows schema 2 only');
    assert.equal(svc.isOutdatedEditorWrite(stored, old, clean(old), 3), false);
    assert.equal(svc.isOutdatedEditorWrite(clean(V2), old, clean(old), 2), false);
  });
});

// ─── Template link signatures ────────────────────────────────────

const PARAMS = {
  client: 'Acme Corp',
  preparedFor: 'Dana Lee',
  goals: [{ metric: 'gsc.clicks', target: 20000 }],
  fields: [{ key: 'contact_name', label: 'Contact name', value: 'Dana Lee' }],
};
const RECIPE = { scenario: 'monthly', style: 'clean', detail: 'standard', sections: ['summary'] };

describe('layoutSignature and hasLocalEdits ignore params and recipe (pure)', () => {
  const base = clean({ ...V2, params: PARAMS, recipe: RECIPE });
  const link = { orgTemplateId: 'x', orgTemplateDocSig: svc.layoutSignature(base) };

  it('layoutSignature = docSignature without params and recipe, the same for stored and sanitized docs; inputs not mutated', () => {
    const before = JSON.stringify(base);
    assert.equal(svc.layoutSignature(base), svc.docSignature(clean(V2)));
    assert.notEqual(svc.layoutSignature(base), svc.docSignature(base));
    assert.equal(JSON.stringify(base), before);
    assert.equal(svc.layoutSignature(clean(V2)), svc.docSignature(clean(V2)), 'no params: the same as the doc signature');
    assert.equal(svc.layoutSignature(null), svc.docSignature(null));
    assert.equal(svc.layoutSignature(undefined), svc.docSignature(undefined));
  });

  it('a change of client, prepared for, goals, field values or labels, or the recipe is not a local edit', () => {
    const changes = {
      client: (d) => (d.params.client = 'Globex'),
      preparedFor: (d) => (d.params.preparedFor = ''),
      goal: (d) => (d.params.goals = [{ metric: 'ai.visibility', target: 40 }]),
      fieldValue: (d) => (d.params.fields[0].value = 'Sam'),
      fieldLabel: (d) => (d.params.fields[0].label = 'Contact'),
      newField: (d) => d.params.fields.push({ key: 'k2', label: '', value: 'v' }),
      noParams: (d) => delete d.params,
      recipe: (d) => (d.recipe.style = 'bold'),
      noRecipe: (d) => delete d.recipe,
    };
    assert.equal(svc.hasLocalEdits({ ...link, doc: base }), false);
    for (const [name, fn] of Object.entries(changes)) {
      assert.equal(svc.hasLocalEdits({ ...link, doc: clean(edited(base, fn)) }), false, name);
    }
  });

  it('a layout change still is: text, theme, a page, page art, a hero level', () => {
    const changes = {
      text: (d) => (d.pages[0].blocks[1].props.text = 'Changed'),
      theme: (d) => (d.theme.font = 'elegant'),
      page: (d) => d.pages.push({ id: 'p2', blocks: [] }),
      pageArt: (d) => (d.pages[0].backgroundImage = { assetId: 'AbCdEfGhIjKlMnOpQrStUvWxYz012345' }),
      hero: (d) => (d.pages[0].blocks[0].props.level = 'hero'),
    };
    for (const [name, fn] of Object.entries(changes)) {
      assert.equal(svc.hasLocalEdits({ ...link, doc: clean(edited(base, fn)) }), true, name);
    }
    assert.equal(svc.hasLocalEdits({ orgTemplateId: 'x', doc: base }), true, 'no signature: unknown, counts as edited');
  });

  it('a link signed over the whole doc before wave 2 still matches its doc; a pre-v3 link ignores params added later', () => {
    // Wave 1 link: whole-doc signature with params.
    assert.equal(svc.hasLocalEdits({ orgTemplateId: 'x', orgTemplateDocSig: svc.docSignature(base), doc: base }), false);
    // Pre-v3 link: the doc had no params; the report then fills them in.
    const preV3 = { orgTemplateId: 'x', orgTemplateDocSig: svc.docSignature(clean(V2)) };
    assert.equal(svc.hasLocalEdits({ ...preV3, doc: base }), false);
    assert.equal(svc.hasLocalEdits({ ...preV3, doc: clean(edited(base, (d) => (d.pages[0].blocks[1].props.text = 'X'))) }), true);
  });

  it('a pre-canvas link (props at defaults left out) still matches with params added', () => {
    const preCanvas = svc.preCanvasDoc(clean(V2));
    const sig = svc.docSignature(preCanvas);
    assert.notEqual(sig, svc.docSignature(clean(V2)), 'the canvas props differ');
    assert.equal(svc.hasLocalEdits({ orgTemplateId: 'x', orgTemplateDocSig: sig, doc: base }), false);
  });
});

// ─── paramsFromTemplate (pure) ───────────────────────────────────

describe('paramsFromTemplate', () => {
  const T = {
    client: 'Template client',
    preparedFor: 'Template contact',
    goals: [{ metric: 'ai.visibility', target: 50 }],
    fields: [
      { key: 'contact_name', label: 'Contact name', value: 'Template contact' },
      { key: 'account_manager', label: 'Account manager', value: 'Sam' },
    ],
  };
  const run = (input, tp = T) => svc.sanitizeParams(svc.paramsFromTemplate(tp, input));

  it('client and prepared for from the input; field values replaced by key in template order; other keys appended', () => {
    assert.deepStrictEqual(run({
      client: 'Acme Corp',
      preparedFor: 'Dana Lee',
      fields: [
        { key: 'po_number', label: 'PO number', value: 'PO-77' },
        { key: 'account_manager', value: 'Alex' },
        { key: 'contact_name', value: 'Dana Lee', label: 'Ignored label' },
      ],
    }), {
      client: 'Acme Corp',
      preparedFor: 'Dana Lee',
      goals: [{ metric: 'ai.visibility', target: 50 }],
      fields: [
        { key: 'contact_name', label: 'Contact name', value: 'Dana Lee' },
        { key: 'account_manager', label: 'Account manager', value: 'Alex' },
        { key: 'po_number', label: 'PO number', value: 'PO-77' },
      ],
    });
  });

  it('goals: the input\'s when one is valid, else the template\'s', () => {
    assert.deepStrictEqual(run({ goals: [{ metric: 'gsc.clicks', target: 20000 }] }).goals, [{ metric: 'gsc.clicks', target: 20000 }]);
    for (const none of [undefined, [], [{ metric: 'nope', target: 1 }], [{ metric: 'gsc.clicks', target: 0 }], 'gsc.clicks']) {
      assert.deepStrictEqual(run({ goals: none }).goals, T.goals, JSON.stringify(none));
    }
  });

  it('the template client never carries over; empty strings are kept as empty; non-strings become empty', () => {
    const out = run({});
    assert.equal(out.client, '');
    assert.equal(out.preparedFor, '');
    assert.deepStrictEqual(out.fields, T.fields);
    assert.deepStrictEqual(run({ client: 42, preparedFor: { a: 1 } }).client, '');
  });

  it('a field entry with a non-string value keeps the template value; an empty string clears it', () => {
    const out = run({ fields: [{ key: 'contact_name' }, { key: 'account_manager', value: '' }] });
    assert.deepStrictEqual(out.fields.map((f) => f.value), ['Template contact', '']);
  });

  it('invalid input entries are skipped, the first entry per key wins, rule 10 slices and caps', () => {
    const out = run({
      client: 'C'.repeat(SPEC.limits.paramClientMax + 20),
      fields: [
        null,
        'contact_name',
        { key: 'Bad Key', value: 'x' },
        { key: 'contact_name', value: 'First' },
        { key: 'contact_name', value: 'Second' },
        { key: 'extra', value: 'v'.repeat(SPEC.limits.fieldValueMax + 5), label: 7 },
        ...Array.from({ length: 20 }, (_, i) => ({ key: `k${i}`, value: String(i) })),
      ],
    });
    assert.equal(out.client.length, SPEC.limits.paramClientMax);
    assert.equal(out.fields.length, SPEC.limits.maxFields);
    assert.deepStrictEqual(out.fields.slice(0, 3).map((f) => [f.key, f.label, f.value.length]), [
      ['contact_name', 'Contact name', 5],
      ['account_manager', 'Account manager', 3],
      ['extra', '', SPEC.limits.fieldValueMax],
    ]);
    assert.equal(out.fields[0].value, 'First');
  });

  it('a template without params: only the input\'s values; all empty is omitted', () => {
    assert.deepStrictEqual(run({ client: 'Acme', fields: [{ key: 'k', label: 'K', value: 'v' }] }, null), {
      client: 'Acme',
      preparedFor: '',
      goals: [],
      fields: [{ key: 'k', label: 'K', value: 'v' }],
    });
    assert.equal(run({}, null), null);
  });

  it('never mutates its inputs', () => {
    const t = copy(T);
    const input = { client: 'A', goals: [{ metric: 'gsc.clicks', target: 5 }], fields: [{ key: 'contact_name', value: 'B' }] };
    const before = JSON.stringify([t, input]);
    const out = svc.paramsFromTemplate(t, input);
    out.goals[0].target = 999;
    out.fields[0].value = 'changed';
    assert.equal(JSON.stringify([t, input]), before);
  });
});

// ─── Real database ───────────────────────────────────────────────

describe('wave 2 against a real database', () => {
  const { connect, clear, disconnect } = require('./helpers/memoryMongo');
  const ReportDesign = require('../src/models/ReportDesign');
  const OrgReportTemplate = require('../src/models/OrgReportTemplate');
  const Organization = require('../src/models/Organization');
  const templateService = require('../src/services/orgReportTemplateService');
  const controller = require('../src/controllers/reportDesignController');
  const auditService = require('../src/services/auditService');

  const WS = new mongoose.Types.ObjectId();
  const ORG = new mongoose.Types.ObjectId();
  const OWNER = new mongoose.Types.ObjectId();
  const realFromReq = auditService.fromReq;
  let audits;

  before(async () => {
    await connect();
    await Promise.all([ReportDesign.init(), OrgReportTemplate.init()]);
  });
  after(async () => {
    await disconnect();
  });
  beforeEach(async () => {
    await clear();
    await Organization.collection.insertOne({ _id: ORG, name: 'Agency', slug: 'agency-w2', ownerId: OWNER });
    audits = [];
    auditService.fromReq = (_req, entry) => audits.push(entry);
  });
  afterEach(() => {
    auditService.fromReq = realFromReq;
  });

  const TEMPLATE_DOC = {
    ...V2,
    params: {
      goals: [{ metric: 'ai.visibility', target: 50 }],
      fields: [
        { key: 'contact_name', label: 'Contact name', value: '' },
        { key: 'account_manager', label: 'Account manager', value: 'Sam' },
      ],
    },
    recipe: RECIPE,
  };
  const makeTemplate = async (doc = TEMPLATE_DOC) =>
    (await templateService.createTemplate({ organizationId: ORG, workspaceId: WS, userId: String(OWNER), body: { name: 'Agency monthly', doc } })).template;
  const fromTemplate = (template, extra = {}) =>
    svc.createDesign({ workspaceId: WS, organizationId: ORG, userId: String(OWNER), name: 'Acme report', orgTemplateId: template.id, ...extra });

  it('create with params: client, prepared for, goals and field values from the form; layout and recipe from the template; not edited', async () => {
    const template = await makeTemplate();
    const d = await fromTemplate(template, {
      params: {
        client: 'Acme Corp',
        preparedFor: 'Dana Lee, Head of Marketing',
        goals: [{ metric: 'gsc.clicks', target: 20000 }],
        fields: [{ key: 'contact_name', value: 'Dana Lee' }, { key: 'po_number', label: 'PO number', value: 'PO-77' }],
      },
    });
    assert.deepStrictEqual(d.doc.params, {
      client: 'Acme Corp',
      preparedFor: 'Dana Lee, Head of Marketing',
      goals: [{ metric: 'gsc.clicks', target: 20000 }],
      fields: [
        { key: 'contact_name', label: 'Contact name', value: 'Dana Lee' },
        { key: 'account_manager', label: 'Account manager', value: 'Sam' },
        { key: 'po_number', label: 'PO number', value: 'PO-77' },
      ],
    });
    assert.deepStrictEqual(d.doc.recipe, RECIPE);
    assert.deepStrictEqual(d.doc.pages, template.doc.pages);
    assert.equal(d.orgTemplate.id, template.id);
    assert.equal(d.orgTemplate.localEdits, false, 'the link stays not edited');
    const list = await svc.listDesigns(WS);
    assert.equal(list.find((x) => x.id === d.id).orgTemplate.localEdits, false);
    const stored = await ReportDesign.findById(d.id).lean();
    assert.equal(stored.orgTemplateDocSig, svc.layoutSignature(template.doc));
    assert.deepStrictEqual(stored.orgTemplateBlockIds, ['name', 't', 'logo']);
  });

  it('create with params: no goals in the form gives none (wave 3: a template stores no goals); null or absent params copy the template', async () => {
    const template = await makeTemplate();
    assert.deepStrictEqual(template.doc.params.goals, [], 'wave 3: the template write cleared them');
    const a = await fromTemplate(template, { params: { client: 'Acme' } });
    assert.deepStrictEqual(a.doc.params.goals, []);
    assert.deepStrictEqual(a.doc.params.fields, template.doc.params.fields);
    for (const params of [null, undefined]) {
      const b = await fromTemplate(template, { params });
      assert.deepStrictEqual(b.doc, template.doc);
    }
  });

  it('create with params that end up empty omits the key (a template without params)', async () => {
    const bare = await makeTemplate(V2);
    const d = await fromTemplate(bare, { params: { client: '', goals: [{ metric: 'nope', target: 3 }] } });
    assert.ok(!('params' in d.doc));
    const e = await fromTemplate(bare, { params: { client: 'Acme' } });
    assert.deepStrictEqual(e.doc.params, { client: 'Acme', preparedFor: '', goals: [], fields: [] });
  });

  it('params that are not an object: 400 invalid_params, nothing created; params without a template are ignored', async () => {
    const template = await makeTemplate();
    for (const bad of ['Acme', 42, true, [{ client: 'Acme' }]]) {
      await assert.rejects(fromTemplate(template, { params: bad }), (e) => e.status === 400 && e.code === 'invalid_params', JSON.stringify(bad));
    }
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS }), 0);
    const plain = await svc.createDesign({ workspaceId: WS, organizationId: ORG, name: 'Plain', doc: V2, params: { client: 'Ignored' } });
    assert.ok(!('params' in plain.doc));
  });

  it('the controller passes params through and audits the link', async () => {
    const template = await makeTemplate();
    const res = { statusCode: 200, body: undefined };
    res.status = (c) => ((res.statusCode = c), res);
    res.json = (b) => ((res.body = b), res);
    const req = {
      workspace: { _id: WS, organizationId: ORG, workspaceNumber: 7 },
      user: { userId: String(OWNER) },
      params: { workspaceNumber: '7' },
      body: { name: 'Acme report', orgTemplateId: template.id, params: { client: 'Acme Corp', fields: [{ key: 'contact_name', value: 'Dana' }] } },
    };
    await controller.createDesign(req, res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.design.doc.params.client, 'Acme Corp');
    assert.equal(res.body.design.doc.params.fields[0].value, 'Dana');
    assert.equal(res.body.design.orgTemplate.localEdits, false);
    assert.equal(audits[0].action, 'report.design_create');
    assert.equal(audits[0].meta.orgTemplateId, template.id);

    const bad = { statusCode: 200, body: undefined };
    bad.status = (c) => ((bad.statusCode = c), bad);
    bad.json = (b) => ((bad.body = b), bad);
    await controller.createDesign({ ...req, body: { ...req.body, params: 'Acme' } }, bad);
    assert.equal(bad.statusCode, 400);
    assert.deepStrictEqual(bad.body, { error: 'params must be an object', code: 'invalid_params' });
  });

  it('a report editing only its params stays not edited; a layout edit is; Update from template keeps the params and re-syncs', async () => {
    const template = await makeTemplate();
    const d = await fromTemplate(template, { params: { client: 'Acme Corp' } });
    const own = edited(d.doc, (doc) => {
      doc.params.preparedFor = 'Dana Lee';
      doc.params.goals = [{ metric: 'gsc.clicks', target: 9000 }];
      doc.params.fields[0].value = 'Dana Lee';
      doc.recipe.style = 'bold';
    });
    const saved = await svc.updateDesign(WS, d.id, { version: 1, doc: own, editorSchema: 3 }, String(OWNER));
    assert.equal(saved.orgTemplate.localEdits, false, 'per-report values are not edits');
    assert.equal((await svc.listDesigns(WS))[0].orgTemplate.localEdits, false);

    const layout = edited(saved.doc, (doc) => (doc.pages[0].blocks[1].props.text = 'Our own intro'));
    const saved2 = await svc.updateDesign(WS, d.id, { version: saved.version, doc: layout, editorSchema: 3 }, String(OWNER));
    assert.equal(saved2.orgTemplate.localEdits, true, 'a layout edit still counts');

    // The agency changes the template; the update keeps the report's params and its own text.
    const t2 = edited(template.doc, (doc) => (doc.pages[0].blocks[0].props.level = 'hero'));
    await templateService.updateTemplate(ORG, template.id, { version: 1, doc: t2, editorSchema: 3 }, String(OWNER));
    const preview = await svc.updateFromTemplate(WS, ORG, d.id, { version: saved2.version, dryRun: true });
    const updated = await svc.updateFromTemplate(WS, ORG, d.id, { version: saved2.version, resultSig: preview.preview.resultSig });
    assert.equal(updated.doc.pages[0].blocks[0].props.level, 'hero', 'the template change arrived');
    assert.equal(updated.doc.pages[0].blocks[1].props.text, 'Our own intro', 'the local edit was kept');
    assert.deepStrictEqual(updated.doc.params, saved.doc.params);
    assert.equal(updated.doc.recipe.style, 'bold');
    // After the update the link is synced to the written doc: no local edits.
    assert.equal(updated.orgTemplate.localEdits, false);
    // A params change after it still is not an edit.
    const again = edited(updated.doc, (doc) => (doc.params.client = 'Acme Inc'));
    const saved3 = await svc.updateDesign(WS, d.id, { version: updated.version, doc: again, editorSchema: 3 }, String(OWNER));
    assert.equal(saved3.orgTemplate.localEdits, false);
  });

  it('Save as template links the source design by layout: a later client change is not an edit', async () => {
    const d = await svc.createDesign({ workspaceId: WS, organizationId: ORG, name: 'Acme', doc: { ...V2, params: PARAMS, recipe: RECIPE } });
    const { linkedDesignId } = await templateService.createTemplate({
      organizationId: ORG,
      workspaceId: WS,
      userId: String(OWNER),
      body: { name: 'From Acme', designId: d.id },
    });
    assert.equal(linkedDesignId, d.id);
    const loaded = await svc.getDesign(WS, d.id);
    assert.equal(loaded.orgTemplate.localEdits, false);
    const next = edited(loaded.doc, (doc) => (doc.params.client = 'Acme Holdings'));
    const saved = await svc.updateDesign(WS, d.id, { version: loaded.version, doc: next, editorSchema: 3 }, String(OWNER));
    assert.equal(saved.orgTemplate.localEdits, false);
  });

  it('a hero heading is protected from a schema 2 save (409 editor_outdated), schema 3 saves', async () => {
    const d = await svc.createDesign({ workspaceId: WS, organizationId: ORG, name: 'Hero cover', doc: withHero(V2) });
    const old = edited(clean(V2), (doc) => (doc.pages[0].blocks[1].props.text = 'Old tab'));
    await assert.rejects(
      svc.updateDesign(WS, d.id, { version: 1, doc: old, editorSchema: 2 }, String(OWNER)),
      (e) => e.status === 409 && e.code === 'editor_outdated'
    );
    assert.equal((await ReportDesign.findById(d.id).lean()).doc.pages[0].blocks[0].props.level, 'hero', 'nothing written');
    const ok = await svc.updateDesign(WS, d.id, { version: 1, doc: old, editorSchema: 3 }, String(OWNER));
    assert.equal(ok.version, 2);
  });
});
