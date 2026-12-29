/**
 * Full reports (editor schema 6, paid plans). The rule-by-rule parity with
 * the frontend normalizeDoc lives in tests/fixtures/reportDesignParity.json
 * (the "Schema 6" cases); this file covers what only the backend does:
 *  - config/proReports names the same types the widget spec added;
 *  - NO SIGNATURE DRIFT: every parity case from before schema 6 is stored,
 *    signed and shown to clients exactly as before it;
 *  - publicDoc: goals a goal table or a drawn goal shows, and nothing an
 *    agency typed but does not show;
 *  - the schema 6 rule of the outdated-editor guard;
 *  - paid plans only: create, copy, save as template, apply to clients and
 *    adding a new full report widget answer 403 UPGRADE_REQUIRED for a free
 *    organization. What a report already has is never blocked.
 * Pure tests first, then a real (in-memory) MongoDB.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const svc = require('../src/services/reportDesignService');
const tierService = require('../src/services/tierService');
const pro = require('../src/config/proReports');
const SPEC = require('../src/config/reportWidgetSpec.json');

const copy = (v) => JSON.parse(JSON.stringify(v));
const clean = (doc) => svc.sanitizeDoc(doc);
const docWith = (blocks, extra = {}) => ({ format: 'a4-portrait', pages: [{ id: 'p1', blocks }], ...extra });
const block = (id, type, props = {}, extra = {}) => ({ id, type, x: 48, y: 48, props, ...extra });
const blockOf = (doc, id) => doc.pages.flatMap((p) => p.blocks).find((b) => b.id === id);
function edited(doc, fn) {
  const c = copy(doc);
  fn(c);
  return c;
}
/** What an editor at schema 5 sends for a doc it loaded: it does not know the new types and drops the blocks. */
const asSchema5Write = (doc) =>
  edited(doc, (d) => {
    for (const p of d.pages) p.blocks = p.blocks.filter((b) => !pro.PRO_WIDGET_TYPES.includes(b.type));
  });

const HEADING = block('h', 'heading', { text: 'Hello' });
const GOALS = [
  { metric: 'gsc.clicks', target: 1000 },
  { metric: 'ai.mentionRate', target: 40 },
];
const withGoals = (blocks) => clean(docWith(blocks, { params: { client: 'Acme', preparedFor: '', goals: GOALS, fields: [] } }));
const publicGoals = (blocks) => svc.publicDoc(withGoals(blocks)).params.goals.map((g) => g.metric);

// ─── The list ────────────────────────────────────────────────────

describe('full reports: the list', () => {
  it('PRO_WIDGET_TYPES are the types the spec added after the icon widget, in spec order', () => {
    const types = Object.keys(SPEC.widgets);
    assert.equal(types.indexOf('icon'), 17);
    assert.deepStrictEqual([...pro.PRO_WIDGET_TYPES], types.slice(18));
    assert.equal(svc.EDITOR_SCHEMA, 6);
  });

  it('TEMPLATE_KEYS take the five full report keys, last', () => {
    assert.deepStrictEqual(svc.TEMPLATE_KEYS.slice(-5), ['pro-monthly', 'pro-executive', 'pro-ai-search', 'pro-work', 'pro-review']);
    for (const k of pro.PRO_TEMPLATE_KEYS) assert.equal(pro.isProTemplateKey(k), true);
    for (const k of ['seo-monthly', 'blank', null, undefined, 'pro-', 7]) assert.equal(pro.isProTemplateKey(k), false, String(k));
  });

  it('proWidgetTypesIn counts hidden blocks and never throws', () => {
    assert.deepStrictEqual([...pro.proWidgetTypesIn(docWith([HEADING, block('a', 'actions'), block('b', 'trend', {}, { hidden: true }), block('c', 'trend')]))], ['actions', 'trend']);
    for (const bad of [null, undefined, 4, 'x', {}, { pages: 'x' }, { pages: [null, {}, { blocks: [null, {}, 3] }] }]) assert.equal(pro.proWidgetTypesIn(bad).size, 0);
  });
});

// ─── No drift ────────────────────────────────────────────────────

describe('full reports: older reports stay as they are', () => {
  it('every parity case from before schema 6 keeps its public signature, with and without a note', () => {
    const { cases } = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'reportDesignParity.json'), 'utf8'));
    const old = cases.filter((c) => !c.name.startsWith('Schema 6:'));
    assert.equal(old.length, 144);
    const signatures = old.map((c) => {
      const doc = clean(c.input);
      return svc.publicSignature(doc) + svc.publicSignature(doc, { note: 'Hi {{contact}}' });
    });
    // Computed by the schema 5 service over the same 144 docs.
    assert.equal(crypto.createHash('sha1').update(signatures.join('\n')).digest('hex'), '730117ae1c71b5d8f4e39aa02fcef819bcc4ac90');
  });

  it('a full report widget changes the public signature; its hidden twin does not', () => {
    const base = clean(docWith([HEADING]));
    const sig = svc.publicSignature(base);
    assert.notEqual(svc.publicSignature(clean(docWith([HEADING, block('a', 'actions', { rows: [{ what: 'Write' }] })]))), sig);
    assert.equal(svc.publicSignature(clean(docWith([HEADING, block('a', 'actions', { rows: [{ what: 'Write' }] }, { hidden: true })]))), sig);
  });
});

// ─── What a client link carries ──────────────────────────────────

describe('full reports: publicDoc', () => {
  it('a goal table and the goal sentences carry every goal', () => {
    assert.deepStrictEqual(publicGoals([block('g', 'goalTable')]), ['gsc.clicks', 'ai.mentionRate']);
    assert.deepStrictEqual(publicGoals([block('g', 'goalTable', {}, { hidden: true })]), []);
    assert.deepStrictEqual(publicGoals([block('t', 'text', { text: '{{headline_goals}}' })]), ['gsc.clicks', 'ai.mentionRate']);
    assert.deepStrictEqual(publicGoals([block('t', 'text', { text: '{{ Reading_Goals }}' })]), ['gsc.clicks', 'ai.mentionRate']);
  });

  it('a strip and a trend carry a goal only while they draw it', () => {
    assert.deepStrictEqual(publicGoals([block('s', 'statStrip', { metrics: ['gsc.clicks'], showGoal: false })]), []);
    assert.deepStrictEqual(publicGoals([block('s', 'statStrip', { metrics: ['gsc.clicks'], showGoal: true })]), ['gsc.clicks']);
    assert.deepStrictEqual(publicGoals([block('t', 'trend', { metric: 'ai.mentionRate', showGoal: true })]), ['ai.mentionRate']);
    assert.deepStrictEqual(publicGoals([block('t', 'trend', { metric: 'ai.mentionRate', showGoal: false })]), []);
    assert.deepStrictEqual(publicGoals([block('t', 'trend', { metric: 'ai.mentionRate', showGoal: true, goal: 55 })]), [], 'its own goal stands in');
    assert.deepStrictEqual(publicGoals([block('d', 'detailTable', { dataset: 'periods', metrics: ['gsc.clicks'] })]), []);
    assert.deepStrictEqual(publicGoals([block('k', 'kpi', { metric: 'gsc.clicks' })]), ['gsc.clicks'], 'a KPI as before');
  });

  it('actions: no hidden column, no row past the limit, no empty row', () => {
    const rows = [
      { what: 'Write', why: 'It ranks 11', owner: 'Dana', due: '15 Jan', effect: '120 clicks', status: 'planned', group: 'January' },
      { what: '  ', why: 'A draft with no name yet' },
      { what: 'Fix', owner: 'Lee' },
      { what: 'Later', why: 'Not on the page' },
    ];
    const pub = (props) => blockOf(svc.publicDoc(clean(docWith([block('a', 'actions', { rows, ...props })]))), 'a').props.rows;
    const all = pub({});
    assert.deepStrictEqual(all.map((r) => r.what), ['Write', 'Fix', 'Later']);
    assert.equal(all[0].owner, 'Dana', 'no column list: every column with a value shows');
    const some = pub({ columns: ['why', 'due'], limit: 2 });
    assert.deepStrictEqual(some.map((r) => r.what), ['Write', 'Fix']);
    assert.deepStrictEqual(some[0], { what: 'Write', why: 'It ranks 11', owner: '', due: '15 Jan', effect: '', status: 'none', group: 'January' });
    assert.ok(!JSON.stringify(some).includes('Lee'));
  });

  it('texts of a number that is not in the strip, and metrics of a table that is not "periods", stay private', () => {
    const doc = clean(
      docWith([
        block('s', 'statStrip', { metrics: ['gsc.clicks'], texts: [{ metric: 'gsc.clicks', note: 'Shown' }, { metric: 'manual.revenue', note: 'Not shown' }] }),
        block('q', 'detailTable', { dataset: 'gsc.queries', metrics: ['manual.revenue'] }),
        block('p', 'detailTable', { dataset: 'periods', metrics: ['manual.revenue'] }),
      ])
    );
    const before = JSON.stringify(doc);
    const out = svc.publicDoc(doc);
    assert.deepStrictEqual(blockOf(out, 's').props.texts.map((t) => t.note), ['Shown']);
    assert.deepStrictEqual(blockOf(out, 'q').props.metrics, []);
    assert.deepStrictEqual(blockOf(out, 'p').props.metrics, ['manual.revenue']);
    assert.equal(JSON.stringify(doc), before, 'the doc is not mutated');
    assert.deepStrictEqual(clean(out).pages, out.pages, 'still a valid doc');
  });

  it('a goal typed on a line that does not draw it, and texts of a number without a goal, stay private', () => {
    const doc = withGoals([
      block('off', 'trend', { showGoal: false, goal: 987654 }),
      block('on', 'trend', { showGoal: true, goal: 987654 }),
      block('g', 'goalTable', { texts: [{ metric: 'gsc.clicks', label: 'Clicks', note: 'Shown' }, { metric: 'ga4.revenue', label: 'Margin plan', note: 'Not shown' }] }),
    ]);
    const out = svc.publicDoc(doc);
    assert.deepStrictEqual([blockOf(out, 'off').props.goal, blockOf(out, 'on').props.goal], [0, 987654]);
    assert.deepStrictEqual(blockOf(out, 'g').props.texts.map((t) => t.label), ['Clicks']);
    assert.deepStrictEqual(clean(out).pages, out.pages, 'still a valid doc');
  });

  it('a field named only in a cut action row stays private', () => {
    const doc = clean(
      docWith([block('a', 'actions', { limit: 1, rows: [{ what: 'Write' }, { what: 'Ask {{deal}}' }] })], {
        params: { client: 'Acme', preparedFor: '', goals: [], fields: [{ key: 'deal', label: 'Deal', value: '$40k' }] },
      })
    );
    assert.deepStrictEqual(svc.publicDoc(doc).params.fields, []);
    assert.deepStrictEqual(svc.publicDoc(edited(doc, (d) => (d.pages[0].blocks[0].props.limit = 2))).params.fields.map((f) => f.key), ['deal']);
  });
});

// ─── Outdated editors ────────────────────────────────────────────

describe('full reports: the outdated-editor guard', () => {
  const stored = clean(docWith([HEADING, block('g', 'goalTable')]));
  const raw = asSchema5Write(edited(stored, (d) => (d.pages[0].blocks[0].props.text = 'Edited')));

  it('refuses a schema 5 write that drops every full report widget', () => {
    assert.equal(svc.isOutdatedEditorWrite(stored, raw, clean(raw), 5), true);
    assert.equal(svc.isOutdatedEditorWrite(stored, raw, clean(raw), 6), false, 'this editor may remove them');
    assert.equal(svc.isOutdatedEditorWrite(stored, stored, stored, 5), false, 'nothing dropped');
    const hidden = clean(docWith([HEADING, block('g', 'goalTable', {}, { hidden: true })]));
    assert.equal(svc.isOutdatedEditorWrite(hidden, asSchema5Write(hidden), clean(asSchema5Write(hidden)), 5), true, 'hidden counts');
  });

  it('a slide title and large quotes count too: a schema 5 tab would reset them', () => {
    for (const b of [block('t', 'heading', { text: 'T', level: 'slide' }), block('q', 'highlights', { frame: 'large' })]) {
      const doc = clean(docWith([b]));
      assert.deepStrictEqual(blockOf(doc, b.id).props[b.type === 'heading' ? 'level' : 'frame'], b.type === 'heading' ? 'slide' : 'large');
      assert.equal(svc.usesV6Features(doc), true, b.type);
      // They are values of old widgets, so they ask for no paid plan.
      assert.equal(pro.proWidgetTypesIn(doc).size, 0);
    }
    assert.equal(svc.usesV6Features(clean(docWith([HEADING, block('q', 'highlights')]))), false);
    for (const bad of [null, {}, { pages: [null, { blocks: [null, { type: 'heading' }, 4] }] }]) assert.equal(svc.usesV6Features(bad), false);
  });

  it('a report without one stays writable by a schema 5 tab', () => {
    const plain = clean(docWith([HEADING]));
    assert.equal(svc.isOutdatedEditorWrite(plain, plain, plain, 5), false);
  });
});

// ─── Paid plans ──────────────────────────────────────────────────

const upgrade = (e) => e.status === 403 && e.code === 'UPGRADE_REQUIRED' && e.message === 'Full reports come with every paid plan.';

describe('full reports: paid plans only', () => {
  const { connect, clear, disconnect } = require('./helpers/memoryMongo');
  const ReportDesign = require('../src/models/ReportDesign');
  const OrgReportTemplate = require('../src/models/OrgReportTemplate');
  const Organization = require('../src/models/Organization');
  const Workspace = require('../src/models/Workspace');
  const templateService = require('../src/services/orgReportTemplateService');
  const controller = require('../src/controllers/reportDesignController');

  const WS = new mongoose.Types.ObjectId();
  const ORG = new mongoose.Types.ObjectId();
  const OWNER = new mongoose.Types.ObjectId();
  const realTier = tierService.getOrgTierConfig;
  let tier = 'free';
  let lookups = 0;

  before(async () => {
    await connect();
    await Promise.all([ReportDesign.init(), OrgReportTemplate.init()]);
    tierService.getOrgTierConfig = async (orgId) => {
      assert.equal(String(orgId), String(ORG));
      lookups += 1;
      return { tier, config: {} };
    };
  });
  after(async () => {
    tierService.getOrgTierConfig = realTier;
    await disconnect();
  });
  beforeEach(async () => {
    await clear();
    await Organization.collection.insertOne({ _id: ORG, name: 'Agency', slug: 'agency-full-reports', ownerId: OWNER });
    tier = 'free';
    lookups = 0;
  });

  const PRO_DOC = docWith([HEADING, block('g', 'goalTable')]);
  const PLAIN_DOC = docWith([HEADING]);
  const create = (doc, extra = {}) => svc.createDesign({ workspaceId: WS, organizationId: ORG, userId: String(OWNER), name: 'Report', doc, ...extra });
  const save = (d, doc, version = d.version) => svc.updateDesign(WS, d.id, { version, doc, editorSchema: 6 }, String(OWNER), { organizationId: ORG });
  const asPaid = async (fn) => {
    tier = 'standard';
    const out = await fn();
    tier = 'free';
    return out;
  };

  it('create: the key and the widgets both count, and nothing is written', async () => {
    await assert.rejects(create(PRO_DOC, { templateKey: 'pro-monthly' }), upgrade);
    await assert.rejects(create(PRO_DOC, { templateKey: 'blank' }), upgrade, 'a changed key opens nothing');
    await assert.rejects(create(PRO_DOC), upgrade);
    await assert.rejects(create(PLAIN_DOC, { templateKey: 'pro-work' }), upgrade);
    await assert.rejects(create(docWith([block('g', 'goalTable', {}, { hidden: true })])), upgrade, 'hidden counts');
    assert.equal(await ReportDesign.countDocuments({}), 0);
  });

  it('create: no organization counts as free; every other report asks no plan at all', async () => {
    await assert.rejects(svc.createDesign({ workspaceId: WS, organizationId: null, name: 'Report', doc: PRO_DOC }), upgrade);
    lookups = 0;
    assert.equal((await create(PLAIN_DOC, { templateKey: 'seo-monthly' })).templateKey, 'seo-monthly');
    assert.equal(lookups, 0);
  });

  it('a paid plan creates, copies, saves as template and applies', async () => {
    tier = 'agency';
    const d = await create(PRO_DOC, { templateKey: 'pro-monthly' });
    assert.equal(d.templateKey, 'pro-monthly');
    assert.equal(JSON.stringify(d.doc), JSON.stringify(clean(PRO_DOC)));
    assert.equal((await svc.duplicateDesign(WS, d.id, { userId: String(OWNER), organizationId: ORG })).templateKey, 'pro-monthly');
    const { template } = await templateService.createTemplate({ organizationId: ORG, workspaceId: WS, userId: String(OWNER), body: { name: 'Deck', designId: d.id } });
    assert.equal(template.baseTemplateKey, 'pro-monthly');
    const made = await create(undefined, { orgTemplateId: template.id });
    assert.equal(blockOf(made.doc, 'g').type, 'goalTable');
  });

  it('after a downgrade the report stays editable, publishable and shareable', async () => {
    const d = await asPaid(() => create(PRO_DOC));
    let v = await save(d, edited(d.doc, (x) => (blockOf(x, 'h').props.text = 'New title')));
    assert.equal(v.version, 2);
    v = await save(v, edited(v.doc, (x) => x.pages[0].blocks.push(copy({ ...blockOf(v.doc, 'g'), id: 'g2' }))));
    assert.equal(blockOf(v.doc, 'g2').type, 'goalTable', 'a second one of a type it has');
    await svc.updateDesign(WS, d.id, { version: v.version, name: 'Renamed' }, String(OWNER), { organizationId: ORG });
    assert.equal(blockOf((await svc.getDesign(WS, d.id)).doc, 'g').type, 'goalTable');
    assert.equal(blockOf((await svc.getDesignForShare(d.id, WS)).doc, 'g').type, 'goalTable');
  });

  it('a free account adds no new full report widget, in the service and over HTTP', async () => {
    const d = await asPaid(() => create(PRO_DOC));
    const more = edited(d.doc, (x) => x.pages[0].blocks.push(block('m', 'matrix')));
    await assert.rejects(save(d, more), upgrade);
    assert.equal((await ReportDesign.findById(d.id).lean()).version, 1, 'nothing written');
    const plain = await create(PLAIN_DOC);
    await assert.rejects(save(plain, PRO_DOC), upgrade);
    await assert.rejects(svc.updateDesign(WS, plain.id, { version: 1, doc: PRO_DOC, editorSchema: 6 }, String(OWNER)), upgrade, 'without the option the stored organization counts');
    await assert.rejects(save(d, more, 0), (e) => e.status === 409, 'a write behind the stored version gets its 409');
    await asPaid(async () => assert.equal(blockOf((await save(plain, PRO_DOC)).doc, 'g').type, 'goalTable'));

    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await controller.updateDesign(
      { workspace: { _id: WS, organizationId: ORG }, user: { userId: String(OWNER) }, params: { designId: d.id }, body: { version: 1, doc: more, editorSchema: 6 } },
      res
    );
    assert.equal(res.statusCode, 403);
    assert.deepStrictEqual(res.body, { error: 'Full reports come with every paid plan.', code: 'UPGRADE_REQUIRED' });
  });

  it('deleting a widget and undoing it later still saves: a full report keeps every type, another report its published ones', async () => {
    const full = await asPaid(() => create(PRO_DOC, { templateKey: 'pro-review' }));
    const gone = await save(full, PLAIN_DOC);
    assert.equal(blockOf((await save(gone, PRO_DOC)).doc, 'g').type, 'goalTable');

    const other = await asPaid(() => create(PRO_DOC));
    await ReportDesign.updateOne({ _id: other.id }, { $set: { published: { doc: clean(PRO_DOC), period: '2026-03', at: new Date(), version: 1 } } });
    const without = await save(other, PLAIN_DOC);
    assert.equal(blockOf((await save(without, PRO_DOC)).doc, 'g').type, 'goalTable');
  });

  it('the same after a downgrade for a report that was never published, and for an agency template', async () => {
    const mixed = await asPaid(() => create(PRO_DOC));
    const without = await save(mixed, PLAIN_DOC);
    assert.equal(blockOf((await save(without, PRO_DOC)).doc, 'g').type, 'goalTable');
    await assert.rejects(save({ ...mixed, version: 3 }, docWith([block('m', 'matrix')])), upgrade, 'a type it never had');

    const make = (extra) => asPaid(() => templateService.createTemplate({ organizationId: ORG, workspaceId: WS, userId: String(OWNER), body: { name: 'Deck', doc: PRO_DOC, ...extra } }));
    const up = (t, version, doc) => templateService.updateTemplate(ORG, t.id, { version, doc, editorSchema: 6 }, String(OWNER));
    const { template } = await make();
    await up(template, 1, PLAIN_DOC);
    assert.equal(blockOf((await up(template, 2, PRO_DOC)).template.doc, 'g').type, 'goalTable');
    await assert.rejects(up(template, 3, docWith([block('m', 'matrix')])), upgrade);
    // Made from a full report: every type is its own.
    const full = (await make({ baseTemplateKey: 'pro-monthly' })).template;
    assert.equal(blockOf((await up(full, 1, docWith([block('m', 'matrix')]))).template.doc, 'm').type, 'matrix');
    // Added while the plan was paid, deleted and undone after it ended.
    const plain = await create(PLAIN_DOC);
    const added = await asPaid(() => save(plain, PRO_DOC));
    assert.equal(blockOf((await save(await save(added, PLAIN_DOC), PRO_DOC)).doc, 'g').type, 'goalTable');
    assert.ok(!('proTypes' in (await ReportDesign.findById((await create(PLAIN_DOC)).id).lean())), 'an ordinary report has no list');
  });

  it('copy and save as template are refused for a free account', async () => {
    const d = await asPaid(() => create(PRO_DOC, { templateKey: 'pro-monthly' }));
    await assert.rejects(svc.duplicateDesign(WS, d.id, { organizationId: ORG }), upgrade);
    const body = { name: 'Deck' };
    const make = (extra) => templateService.createTemplate({ organizationId: ORG, workspaceId: WS, userId: String(OWNER), body: { ...body, ...extra } });
    await assert.rejects(make({ designId: d.id }), upgrade);
    await assert.rejects(make({ doc: PRO_DOC }), upgrade);
    await assert.rejects(make({ doc: PLAIN_DOC, baseTemplateKey: 'pro-work' }), upgrade);
    assert.equal(await OrgReportTemplate.countDocuments({}), 0);
    assert.equal((await make({ doc: PLAIN_DOC })).template.name, 'Deck');
  });

  it('a stored agency template: no new report, no batch, no new widget; its own ones stay editable', async () => {
    const { template } = await asPaid(() => templateService.createTemplate({ organizationId: ORG, workspaceId: WS, userId: String(OWNER), body: { name: 'Deck', doc: PRO_DOC } }));
    await assert.rejects(create(undefined, { orgTemplateId: template.id }), upgrade);
    await Workspace.collection.insertOne({ _id: WS, organizationId: ORG, workspaceNumber: 7, name: 'Client', owner: OWNER });
    const apply = () => templateService.applyTemplate({ organizationId: ORG, templateId: template.id, userId: String(OWNER), body: { workspaceIds: [String(WS)], applyId: 'apply-0001' } });
    await assert.rejects(apply(), upgrade);
    assert.equal(await ReportDesign.countDocuments({}), 0);
    const up = (version, doc) => templateService.updateTemplate(ORG, template.id, { version, doc, editorSchema: 6 }, String(OWNER));
    const kept = await up(1, edited(clean(PRO_DOC), (x) => (blockOf(x, 'h').props.text = 'Edited')));
    assert.equal(kept.docChanged, true);
    await assert.rejects(up(2, docWith([HEADING, block('g', 'goalTable'), block('m', 'matrix')])), upgrade);
    await assert.rejects(
      templateService.updateTemplate(ORG, template.id, { version: 2, doc: asSchema5Write(clean(PRO_DOC)), editorSchema: 5 }, String(OWNER)),
      (e) => e.status === 409 && e.code === 'editor_outdated'
    );
  });

  it('"Update from template" brings no full report widget to a free account, in the preview either', async () => {
    const { template } = await templateService.createTemplate({ organizationId: ORG, workspaceId: WS, userId: String(OWNER), body: { name: 'Deck', doc: PLAIN_DOC } });
    const d = await create(undefined, { orgTemplateId: template.id });
    await asPaid(() => templateService.updateTemplate(ORG, template.id, { version: 1, doc: PRO_DOC, editorSchema: 6 }, String(OWNER)));
    await assert.rejects(svc.updateFromTemplate(WS, ORG, d.id, { version: 1, dryRun: true }), upgrade);
    await assert.rejects(svc.updateFromTemplate(WS, ORG, d.id, { version: 1 }), upgrade);
    await asPaid(async () => assert.equal(blockOf((await svc.updateFromTemplate(WS, ORG, d.id, { version: 1 })).doc, 'g').type, 'goalTable'));
  });

  it('PATCH from a schema 5 tab gets 409 editor_outdated and nothing is written', async () => {
    const d = await asPaid(() => create(PRO_DOC));
    await assert.rejects(
      svc.updateDesign(WS, d.id, { version: 1, doc: asSchema5Write(d.doc), editorSchema: 5 }, String(OWNER), { organizationId: ORG }),
      (e) => e.status === 409 && e.code === 'editor_outdated' && e.version === 1
    );
    assert.deepStrictEqual((await ReportDesign.findById(d.id).lean()).doc, clean(PRO_DOC));
  });
});
