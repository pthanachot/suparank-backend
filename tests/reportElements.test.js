/**
 * Dec 19 design elements (editor schema 4, crq/SPEC-ELEMENTS.md): Badge,
 * Callout and Button are shape presets (text, icon, link, fit), Big number
 * and Progress ring are kpi presets (typed values, the ring display), List is
 * a text preset. The rule-by-rule parity with the frontend normalizeDoc lives
 * in tests/fixtures/reportDesignParity.json (the "Dec 19 elements" cases);
 * this file covers what only the backend does with the new props:
 *  - sanitizeDoc keeps valid values, resets invalid ones (https links only)
 *    and always writes every prop, so a schema 3 doc loads with the defaults;
 *  - publicDoc keeps the props (the client link renders the elements) and
 *    publicSignature (the monthly email's approval binding) follows them;
 *  - the schema 4 rule of the outdated-editor guard (usesV4Features,
 *    isOutdatedEditorWrite) for designs AND agency templates: a schema 3 tab
 *    cannot drop the elements, and stays free on a report without them.
 * Pure tests first, then a real (in-memory) MongoDB.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const svc = require('../src/services/reportDesignService');
const SPEC = require('../src/config/reportWidgetSpec.json');

const SHAPE_V4 = ['text', 'textSize', 'textWeight', 'textColor', 'textAlign', 'textValign', 'padding', 'icon', 'iconColor', 'link', 'fit'];
const KPI_V4 = ['source', 'typedValue', 'typedChange', 'typedTrend', 'typedNote', 'display', 'progress'];

/** A one-page doc holding the given blocks. */
const docWith = (blocks, extra = {}) => ({ format: 'a4-portrait', pages: [{ id: 'p1', blocks }], ...extra });
const clean = (doc) => svc.sanitizeDoc(doc);
/** Sanitized props of a one-block doc. */
const propsOf = (type, props) => clean(docWith([{ id: 'b', type, props }])).pages[0].blocks[0].props;
/** Defaults straight from the spec. */
const defaultsOf = (type) => Object.fromEntries(Object.entries(SPEC.widgets[type].props).map(([k, p]) => [k, p.default]));
/** A copy of a doc with `fn` applied to it. */
function edited(doc, fn) {
  const copy = JSON.parse(JSON.stringify(doc));
  fn(copy);
  return copy;
}
/**
 * What an editor at schema 3 sends for a doc it loaded: its normalizer
 * writes only the props its spec knows, so every Dec 19 prop is gone.
 */
function asSchema3Write(doc) {
  return edited(doc, (d) => {
    for (const p of d.pages) {
      for (const b of p.blocks) {
        const keys = b.type === 'shape' ? SHAPE_V4 : b.type === 'kpi' ? KPI_V4 : [];
        for (const k of keys) delete b.props[k];
      }
    }
  });
}

/** A report as a schema 3 editor saves it: a header band, a title, a KPI. */
const V3_DOC = docWith([
  { id: 'band', type: 'shape', x: 0, y: 0, w: 794, h: 120, props: { fill: 'accent', radius: 0 } },
  { id: 'title', type: 'text', x: 40, y: 40, w: 500, h: 50, props: { text: 'Monthly report', size: 'lg', color: 'white' } },
  { id: 'kpi', type: 'kpi', x: 40, y: 200, w: 216, h: 128, props: { metric: 'gsc.clicks' } },
]);

/** The same report with the six elements added. */
const V4_DOC = docWith([
  ...V3_DOC.pages[0].blocks,
  { id: 'badge', type: 'shape', x: 40, y: 140, w: 120, h: 28, props: { radius: 400, text: 'New this month', textSize: 'sm', textWeight: 'semibold', icon: 'sparkles', fit: 'hug' } },
  {
    id: 'callout',
    type: 'shape',
    x: 300,
    y: 200,
    w: 440,
    h: 128,
    props: { fill: '#FFF7E6', text: '**Heads up**\nClicks fell after the core update.', textWeight: 'regular', textAlign: 'left', textValign: 'top', padding: 16, icon: 'lightbulb', iconColor: '#B7791F' },
  },
  {
    id: 'button',
    type: 'shape',
    x: 40,
    y: 360,
    w: 160,
    h: 44,
    props: { fill: 'accent', radius: 999, text: 'Book a call', textColor: 'white', icon: 'arrow-right', iconColor: 'white', link: 'https://example.com/book', fit: 'hug' },
  },
  { id: 'list', type: 'text', x: 40, y: 420, w: 400, h: 120, props: { text: '- Clicks up 12%\n1. Fix page titles\n[x] Add schema' } },
  { id: 'big', type: 'kpi', x: 300, y: 360, w: 216, h: 128, props: { source: 'typed', typedValue: '98%', typedChange: '+12 pts', typedTrend: 'up', typedNote: 'Client survey' } },
  { id: 'ring', type: 'kpi', x: 540, y: 360, w: 216, h: 128, props: { metric: 'gsc.ctr', display: 'ring', progress: 35 } },
]);

/** One valid non-default value per Dec 19 prop. */
const NON_DEFAULT = {
  shape: {
    text: 'Hello',
    textSize: 'xl',
    textWeight: 'bold',
    textColor: 'white',
    textAlign: 'left',
    textValign: 'top',
    padding: 4,
    icon: 'star',
    iconColor: '#112233',
    link: 'https://example.com',
    fit: 'hug',
  },
  kpi: {
    source: 'typed',
    typedValue: '42',
    typedChange: '+5%',
    typedTrend: 'down',
    typedNote: 'From the CRM',
    display: 'ring',
    progress: 1,
  },
};

// ─── sanitizeDoc ─────────────────────────────────────────────────

describe('Dec 19 elements: sanitizeDoc', () => {
  it('V4_PROPS lists the props the elements appended, last in spec order', () => {
    assert.deepStrictEqual(svc.V4_PROPS, { shape: SHAPE_V4, kpi: KPI_V4 });
    for (const [type, keys] of Object.entries(svc.V4_PROPS)) {
      assert.deepStrictEqual(Object.keys(SPEC.widgets[type].props).slice(-keys.length), keys, type);
    }
    // Editor schema 5 (report assets) is the current level; the elements rule is level 4.
    assert.equal(svc.EDITOR_SCHEMA, 5);
    for (const [type, values] of Object.entries(NON_DEFAULT)) {
      for (const [k, v] of Object.entries(values)) assert.notEqual(v, SPEC.widgets[type].props[k].default, `${type}.${k}`);
    }
  });

  it('keeps every new prop with a valid value', () => {
    assert.deepStrictEqual(propsOf('shape', NON_DEFAULT.shape), { ...defaultsOf('shape'), ...NON_DEFAULT.shape });
    assert.deepStrictEqual(propsOf('kpi', NON_DEFAULT.kpi), { ...defaultsOf('kpi'), ...NON_DEFAULT.kpi });
    const button = propsOf('shape', { text: 'Book', link: '  https://example.com/book?ref=report#top  ', fit: 'hug', icon: 'arrow-right' });
    assert.equal(button.link, 'https://example.com/book?ref=report#top', 'trimmed');
    assert.equal(propsOf('shape', { link: `https://example.com/${'a'.repeat(2048 - 20)}` }).link.length, 2048, 'exactly the max is kept');
    for (const icon of SPEC.widgets.icon.props.glyph.values) assert.equal(propsOf('shape', { icon }).icon, icon);
  });

  it('resets invalid values: a link that is not https, an unknown icon, out-of-range padding and progress, long typed strings', () => {
    for (const link of ['http://example.com', 'javascript:alert(1)', 'data:text/html,<b>x</b>', 'mailto:a@example.com', '//example.com', 'HTTPS://EXAMPLE.COM', ' ', 42, null, {}]) {
      assert.equal(propsOf('shape', { link }).link, '', String(link));
    }
    assert.equal(propsOf('shape', { link: `https://example.com/${'a'.repeat(2048)}` }).link, '', 'over the max');
    assert.equal(propsOf('shape', { icon: 'unicorn' }).icon, 'none');
    assert.equal(propsOf('shape', { icon: 'Star' }).icon, 'none');
    assert.equal(propsOf('shape', { padding: 99 }).padding, 48);
    assert.equal(propsOf('shape', { padding: -4 }).padding, 0);
    assert.equal(propsOf('shape', { padding: 12.5 }).padding, 13);
    assert.equal(propsOf('shape', { padding: '8' }).padding, 12);
    assert.equal(propsOf('shape', { fit: 'auto' }).fit, 'fixed');
    assert.equal(propsOf('shape', { textColor: 'red', iconColor: '#12345' }).textColor, 'ink');
    assert.equal(propsOf('shape', { iconColor: '#12345' }).iconColor, 'accent');
    assert.equal(propsOf('shape', { text: 'x'.repeat(650) }).text.length, 600);
    assert.equal(propsOf('shape', { text: '  **Bold**  ' }).text, '  **Bold**  ', 'kept as typed');

    const k = propsOf('kpi', { source: 'typed', typedValue: '9'.repeat(30), typedChange: '+'.repeat(20), typedNote: 'n'.repeat(50), progress: 140 });
    assert.equal(k.typedValue, '9'.repeat(24));
    assert.equal(k.typedChange, '+'.repeat(16));
    assert.equal(k.typedNote, 'n'.repeat(40));
    assert.equal(k.progress, 100);
    assert.equal(propsOf('kpi', { progress: -3 }).progress, 0);
    assert.equal(propsOf('kpi', { progress: 66.5 }).progress, 67);
    assert.deepStrictEqual(
      (({ source, typedTrend, display, typedNote }) => ({ source, typedTrend, display, typedNote }))(propsOf('kpi', { source: 'manual', typedTrend: 'sideways', display: 'donut', typedNote: 7 })),
      { source: 'metric', typedTrend: 'none', display: 'number', typedNote: 'From your team' }
    );
    assert.equal(propsOf('kpi', { typedNote: '' }).typedNote, '', 'an empty note is kept (the team cleared it)');
  });

  it('a schema 3 doc (no new props) loads with every default written in full; old props, blocks and keys stay as saved', () => {
    const out = clean(V3_DOC);
    const [band, title, kpi] = out.pages[0].blocks;
    assert.deepStrictEqual(Object.keys(band.props), Object.keys(SPEC.widgets.shape.props));
    assert.deepStrictEqual(band.props, { ...defaultsOf('shape'), fill: 'accent', radius: 0 });
    assert.equal(band.props.text, '', 'a shape without text gets text ""');
    assert.equal(band.props.link, '');
    assert.equal(band.props.icon, 'none');
    assert.deepStrictEqual(kpi.props, defaultsOf('kpi'));
    assert.equal(kpi.props.source, 'metric');
    assert.equal(kpi.props.typedNote, 'From your team');
    assert.deepStrictEqual(title.props, { ...defaultsOf('text'), text: 'Monthly report', size: 'lg', color: 'white' });
    assert.equal(svc.usesV4Features(out), false);
  });

  it('is idempotent on a doc using every element, and never mutates its input', () => {
    const input = JSON.parse(JSON.stringify(V4_DOC));
    const once = clean(input);
    assert.deepStrictEqual(input, V4_DOC);
    assert.equal(JSON.stringify(clean(once)), JSON.stringify(once));
    const byId = Object.fromEntries(once.pages[0].blocks.map((b) => [b.id, b.props]));
    assert.equal(byId.button.link, 'https://example.com/book');
    assert.equal(byId.button.radius, 400, 'radius clamps as before');
    assert.equal(byId.badge.fit, 'hug');
    assert.equal(byId.big.typedValue, '98%');
    assert.equal(byId.ring.display, 'ring');
    assert.equal(byId.list.text, '- Clicks up 12%\n1. Fix page titles\n[x] Add schema');
  });
});

// ─── publicDoc and publicSignature ───────────────────────────────

describe('Dec 19 elements: publicDoc and publicSignature', () => {
  it('publicDoc keeps every new prop (the client link, Present and the PDF render the elements)', () => {
    const doc = clean(V4_DOC);
    const pub = svc.publicDoc(doc);
    const byId = (d) => Object.fromEntries(d.pages[0].blocks.map((b) => [b.id, b.props]));
    for (const id of ['badge', 'callout', 'button', 'big', 'ring', 'list']) {
      assert.deepStrictEqual(byId(pub)[id], byId(doc)[id], id);
    }
    assert.equal(byId(pub).button.link, 'https://example.com/book');
  });

  it('publicDoc drops a hidden element like any hidden block', () => {
    const doc = edited(clean(V4_DOC), (d) => (d.pages[0].blocks.find((b) => b.id === 'button').hidden = true));
    assert.ok(!svc.publicDoc(doc).pages[0].blocks.some((b) => b.id === 'button'));
  });

  it('publicSignature changes with anything a client sees on an element: text, link, icon, fit, a typed value, the ring', () => {
    const base = clean(V4_DOC);
    const sig = svc.publicSignature(base);
    const prop = (id, key, value) => edited(base, (d) => (d.pages[0].blocks.find((b) => b.id === id).props[key] = value));
    const changes = {
      shapeText: prop('callout', 'text', '**Heads up**\nClicks recovered.'),
      plainShapeText: prop('band', 'text', 'Acme Corp'),
      link: prop('button', 'link', 'https://example.com/other'),
      icon: prop('badge', 'icon', 'star'),
      fit: prop('badge', 'fit', 'fixed'),
      textAlign: prop('callout', 'textAlign', 'center'),
      typedValue: prop('big', 'typedValue', '99%'),
      typedTrend: prop('big', 'typedTrend', 'down'),
      ring: prop('ring', 'display', 'number'),
      progress: prop('ring', 'progress', 80),
      list: prop('list', 'text', '- Clicks up 13%'),
    };
    for (const [name, doc] of Object.entries(changes)) {
      assert.notEqual(svc.publicSignature(doc), sig, name);
    }
    assert.equal(svc.publicSignature(clean(V4_DOC)), sig, 'stable for the same doc');
  });
});

// ─── The guard: usesV4Features ───────────────────────────────────

describe('Dec 19 elements: signatures stored before the deploy still match', () => {
  // A doc as the sanitizer wrote it BEFORE the elements (no V4 props at all).
  const preDeploy = (doc) =>
    edited(clean(doc), (d) => {
      for (const p of d.pages) {
        for (const b of p.blocks) {
          const keys = b.type === 'shape' ? SHAPE_V4 : b.type === 'kpi' ? KPI_V4 : [];
          for (const k of keys) delete b.props[k];
        }
      }
    });
  const layout = docWith([
    { id: 'h', type: 'heading', x: 40, y: 40, w: 400, h: 40, props: { text: 'Hello' } },
    { id: 's', type: 'shape', x: 40, y: 100, w: 300, h: 120, props: { fill: 'accent-soft', radius: 12 } },
    { id: 'k', type: 'kpi', x: 360, y: 100, w: 216, h: 128, props: { metric: 'ai.visibility' } },
  ]);

  it('publicSignature: a monthly email approved before the deploy matches the same report after it', () => {
    const before = preDeploy(layout);
    const after = clean(layout);
    assert.ok('text' in after.pages[0].blocks[1].props, 'after the deploy the sanitizer writes the new props');
    assert.equal(svc.publicSignature(after), svc.publicSignature(before));
    // Using an element changes it (a real change a client sees).
    const used = edited(after, (d) => { d.pages[0].blocks[1].props.text = 'On track'; });
    assert.notEqual(svc.publicSignature(used), svc.publicSignature(before));
  });

  it('hasLocalEdits: a report synced before the deploy and saved again unchanged is not edited', () => {
    const synced = preDeploy(layout);
    const sig = svc.layoutSignature(synced);
    assert.equal(svc.hasLocalEdits({ orgTemplateDocSig: sig, doc: synced }), false, 'as stored');
    assert.equal(svc.hasLocalEdits({ orgTemplateDocSig: sig, doc: clean(layout) }), false, 'saved again after the deploy');
    const realEdit = edited(clean(layout), (d) => { d.pages[0].blocks[2].props.source = 'typed'; d.pages[0].blocks[2].props.typedValue = '38'; });
    assert.equal(svc.hasLocalEdits({ orgTemplateDocSig: sig, doc: realEdit }), true, 'a Big number is a real edit');
  });

  it('Update from template: block signatures recorded before the deploy count unchanged widgets as unchanged', () => {
    const template = clean(layout);
    const design = clean(layout);
    const baseSigs = svc.blockSignatures(preDeploy(layout));
    for (const keepLocal of [true, false]) {
      const m = svc.mergeKeepLocal(template, design, ['h', 's', 'k'], baseSigs, { keepLocal });
      assert.deepEqual([m.keptEditIds, m.replacedEditIds, m.conflictIds, m.unknownEditIds], [[], [], [], []], `keepLocal ${keepLocal}`);
    }
    // A report edit made since is still seen (and kept with keepLocal).
    const edit = edited(design, (d) => { d.pages[0].blocks[1].props.text = 'Our note'; });
    const kept = svc.mergeKeepLocal(template, edit, ['h', 's', 'k'], baseSigs, { keepLocal: true });
    assert.deepEqual(kept.keptEditIds, ['s']);
    assert.deepEqual(kept.conflictIds, [], 'the template did not change the widget');
  });
});

describe('Dec 19 elements: a typed KPI (Big number) never reads as its metric', () => {
  it('_docMetricKeys leaves a typed KPI out (its metric prop is only a default)', () => {
    const reportService = require('../src/services/reportService');
    const synced = clean(docWith([{ id: 'k', type: 'kpi', props: { metric: 'ga4.sessions' } }]));
    const typed = clean(docWith([{ id: 'k', type: 'kpi', props: { metric: 'ga4.sessions', source: 'typed', typedValue: '38' } }]));
    assert.deepEqual([...reportService._docMetricKeys(synced)], ['ga4.sessions']);
    assert.deepEqual([...reportService._docMetricKeys(typed)], []);
  });

  it('publicDoc drops a goal only a typed KPI\'s default metric names (an unused target never reaches a client link)', () => {
    const params = { client: 'Acme', preparedFor: '', goals: [{ metric: 'gsc.clicks', target: 25000 }], fields: [] };
    const synced = clean(docWith([{ id: 'k', type: 'kpi', props: { metric: 'gsc.clicks' } }], { params }));
    const typed = clean(docWith([{ id: 'k', type: 'kpi', props: { metric: 'gsc.clicks', source: 'typed', typedValue: '38' } }], { params }));
    assert.deepEqual(svc.publicDoc(synced).params.goals, [{ metric: 'gsc.clicks', target: 25000 }]);
    const pubTyped = svc.publicDoc(typed).params;
    assert.deepEqual(pubTyped ? pubTyped.goals : [], []);
  });
});

describe('Dec 19 elements: usesV4Features', () => {
  it('false for an empty doc, a schema 3 doc, a doc using v3 features and a list typed in a text block', () => {
    assert.equal(svc.usesV4Features(svc.emptyDoc()), false);
    assert.equal(svc.usesV4Features(clean(V3_DOC)), false);
    const v3 = clean({ ...V3_DOC, theme: { font: 'grotesk' }, params: { client: 'Acme', preparedFor: '', goals: [], fields: [] } });
    assert.equal(svc.usesV3Features(v3), true);
    assert.equal(svc.usesV4Features(v3), false);
    const list = clean(docWith([{ id: 'l', type: 'text', props: { text: '- One\n- Two' } }]));
    assert.equal(svc.usesV4Features(list), false, 'a list is plain text an older editor keeps');
    // A widget at its defaults uses nothing (an inserted plain rectangle or metric KPI).
    assert.equal(svc.usesV4Features(clean(docWith([{ id: 's', type: 'shape' }, { id: 'k', type: 'kpi' }]))), false);
  });

  it('true for a doc using the six elements, and for each new prop alone off its default', () => {
    assert.equal(svc.usesV4Features(clean(V4_DOC)), true);
    for (const [type, values] of Object.entries(NON_DEFAULT)) {
      for (const [key, value] of Object.entries(values)) {
        const doc = clean(docWith([{ id: 'x', type, props: { [key]: value } }]));
        assert.equal(svc.usesV4Features(doc), true, `${type}.${key}`);
      }
    }
  });

  it('a missing prop counts as its default (a doc that was never sanitized)', () => {
    const raw = docWith([{ id: 's', type: 'shape', props: { fill: 'accent' } }, { id: 'k', type: 'kpi', props: { metric: 'gsc.clicks' } }]);
    assert.equal(svc.usesV4Features(raw), false);
    raw.pages[0].blocks[1].props.display = 'ring';
    assert.equal(svc.usesV4Features(raw), true);
  });
});

// ─── The guard: isOutdatedEditorWrite ────────────────────────────

describe('Dec 19 elements: the schema 4 rule of the outdated-editor guard', () => {
  const stored = clean(V4_DOC);

  it('a schema 3 editor saving over a doc that uses an element is refused (its write would drop the element)', () => {
    const raw = asSchema3Write(edited(stored, (d) => (d.pages[0].blocks[1].props.text = 'Edited in an old tab')));
    const cleanWrite = clean(raw);
    assert.equal(svc.usesV4Features(cleanWrite), false, 'the backend fills the defaults back in');
    assert.equal(svc.writerLevel(raw, 3), 3);
    assert.ok(svc.writerLevel(raw, 3) < svc.EDITOR_SCHEMA, 'the endpoint reads the stored doc for a schema 3 write');
    assert.equal(svc.isOutdatedEditorWrite(stored, raw, cleanWrite, 3), true);
  });

  it('each element prop alone in the stored doc protects it from a schema 3 write', () => {
    for (const [type, values] of Object.entries(NON_DEFAULT)) {
      for (const [key, value] of Object.entries(values)) {
        const one = clean(docWith([{ id: 'x', type, props: { [key]: value } }]));
        const raw = asSchema3Write(one);
        assert.equal(svc.isOutdatedEditorWrite(one, raw, clean(raw), 3), true, `${type}.${key}`);
      }
    }
  });

  it('a schema 3 editor stays free on a doc without elements (the live editor before the deploy, or a tab opened before it)', () => {
    const before = clean(V3_DOC);
    const raw = asSchema3Write(edited(before, (d) => (d.pages[0].blocks[1].props.text = 'Edited')));
    assert.equal(svc.isOutdatedEditorWrite(before, raw, clean(raw), 3), false);
    // A stored doc from before the deploy has no Dec 19 key at all.
    assert.equal(svc.isOutdatedEditorWrite(asSchema3Write(before), raw, clean(raw), 3), false);
  });

  it('a schema 3 write that still carries the element props is not refused (nothing is dropped)', () => {
    assert.equal(svc.isOutdatedEditorWrite(stored, stored, clean(stored), 3), false);
  });

  it('schema 4 and above are never refused, also when the write removes the last element', () => {
    const removed = clean(V3_DOC);
    assert.equal(svc.isOutdatedEditorWrite(stored, removed, removed, 4), false);
    assert.equal(svc.isOutdatedEditorWrite(stored, removed, removed, 5), false);
  });

  it('older writers (schema 2, or no marker at all) are refused too when they would drop an element', () => {
    const raw = asSchema3Write(stored);
    assert.equal(svc.isOutdatedEditorWrite(stored, raw, clean(raw), 2), true);
    assert.equal(svc.writerLevel(raw, undefined), 2, 'no marker: the doc shows a canvas editor');
    assert.equal(svc.isOutdatedEditorWrite(stored, raw, clean(raw), undefined), true);
  });
});

// ─── Real database ───────────────────────────────────────────────

describe('Dec 19 elements against a real database', () => {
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
    await Organization.collection.insertOne({ _id: ORG, name: 'Agency', slug: 'agency-elements', ownerId: OWNER });
  });

  const create = (doc) => svc.createDesign({ workspaceId: WS, organizationId: ORG, userId: String(OWNER), name: 'Acme monthly report', doc });

  it('createDesign stores the elements as sent; getDesign and the share view return them', async () => {
    const d = await create(V4_DOC);
    assert.equal(JSON.stringify(d.doc), JSON.stringify(clean(V4_DOC)));
    const loaded = await svc.getDesign(WS, d.id);
    assert.deepStrictEqual(loaded.doc, clean(V4_DOC));
    const share = await svc.getDesignForShare(d.id, WS);
    const button = share.doc.pages[0].blocks.find((b) => b.id === 'button');
    assert.equal(button.props.link, 'https://example.com/book');
    assert.equal(button.props.text, 'Book a call');
  });

  it('PATCH: a schema 3 editor dropping the elements gets 409 editor_outdated and nothing is written; schema 4 saves', async () => {
    const d = await create(V4_DOC);
    const raw = asSchema3Write(edited(clean(V4_DOC), (doc) => (doc.pages[0].blocks[1].props.text = 'Edited in an old tab')));
    await assert.rejects(
      svc.updateDesign(WS, d.id, { version: 1, doc: raw, editorSchema: 3 }, String(OWNER)),
      (e) => e.status === 409 && e.code === 'editor_outdated' && e.version === 1
    );
    const stored = await ReportDesign.findById(d.id).lean();
    assert.equal(stored.version, 1);
    assert.deepStrictEqual(stored.doc, clean(V4_DOC), 'nothing written');

    const saved = await svc.updateDesign(WS, d.id, { version: 1, doc: raw, editorSchema: 4 }, String(OWNER));
    assert.equal(saved.version, 2);
    assert.equal(svc.usesV4Features(saved.doc), false, 'schema 4 may remove every element');
  });

  it('PATCH: a schema 3 editor still saves a design without elements', async () => {
    const d = await create(V3_DOC);
    const raw = asSchema3Write(edited(clean(V3_DOC), (doc) => (doc.pages[0].blocks[1].props.text = 'Edited')));
    const saved = await svc.updateDesign(WS, d.id, { version: 1, doc: raw, editorSchema: 3 }, String(OWNER));
    assert.equal(saved.version, 2);
    assert.equal(saved.doc.pages[0].blocks[1].props.text, 'Edited');
  });

  it('agency template PATCH: the same guard (409 editor_outdated for schema 3 dropping elements, schema 4 saves)', async () => {
    const { template } = await templateService.createTemplate({
      organizationId: ORG,
      workspaceId: WS,
      userId: String(OWNER),
      body: { name: 'Agency deck', doc: V4_DOC },
    });
    const raw = asSchema3Write(clean(V4_DOC));
    await assert.rejects(
      templateService.updateTemplate(ORG, template.id, { version: 1, doc: raw, editorSchema: 3 }, String(OWNER)),
      (e) => e.status === 409 && e.code === 'editor_outdated' && /template/.test(e.message)
    );
    const ok = await templateService.updateTemplate(ORG, template.id, { version: 1, doc: raw, editorSchema: 4 }, String(OWNER));
    assert.equal(ok.docChanged, true);
  });
});
