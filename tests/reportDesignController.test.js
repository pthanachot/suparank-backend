/**
 * Report Builder: /report-designs endpoints against a REAL (in-memory)
 * MongoDB. Controllers are called with a fake req (the route gates,
 * resolveWorkspaceWithRole + requirePermission, are pinned separately by a
 * route-file scan at the bottom).
 *
 * Covers CRUD, the workspace boundary (404 for another workspace's design),
 * optimistic concurrency (409 { code: 'version_conflict', version }), the doc
 * size cap (413), the per-workspace design cap (422), duplicate, and the
 * single monthly default.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const ReportDesign = require('../src/models/ReportDesign');
const Subscription = require('../src/models/Subscription');
const controller = require('../src/controllers/reportDesignController');
const reportDesignService = require('../src/services/reportDesignService');
const auditService = require('../src/services/auditService');
const validateIdParams = require('../src/middleware/validateIdParams');
const SPEC = require('../src/config/reportWidgetSpec.json');

const WS = new mongoose.Types.ObjectId();
const OTHER_WS = new mongoose.Types.ObjectId();
const ORG = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();

let audits = [];
const realFromReq = auditService.fromReq;

before(async () => {
  await connect();
  await ReportDesign.init();
});
after(async () => {
  await disconnect();
});
beforeEach(async () => {
  await clear();
  // crq H4: "Use for monthly emails" needs a paid plan (the org pays here;
  // tests/reportDesignNotesPublish.test.js covers the refusal).
  await Subscription.create({ organizationId: ORG, planId: 'agency-monthly', status: 'active', stripeSubscriptionId: 'sub_rdc_paid' });
  audits = [];
  auditService.fromReq = (req, entry) => {
    audits.push(entry);
  };
});
afterEach(() => {
  auditService.fromReq = realFromReq;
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

async function call(handler, { body, params = {}, workspace } = {}) {
  const res = mkRes();
  await handler(
    {
      workspace: workspace || { _id: WS, organizationId: ORG, workspaceNumber: 7 },
      params: { workspaceNumber: '7', ...params },
      body,
      user: { userId: String(USER) },
    },
    res
  );
  return res;
}

const docOf = (format = 'a4-portrait', blocks = [{ id: 'h1', type: 'heading', x: 48, y: 48, props: { text: 'Hello {{client}}' } }]) => ({
  schemaVersion: 1,
  format,
  theme: { accent: '#2b5be8', font: 'geist' },
  pages: [{ id: 'p1', name: 'Cover', background: 'white', blocks }],
});

const create = (body, opts = {}) => call(controller.createDesign, { body, ...opts });
const list = (opts = {}) => call(controller.listDesigns, opts);
const get = (designId, opts = {}) => call(controller.getDesign, { params: { designId: String(designId) }, ...opts });
const patch = (designId, body, opts = {}) => call(controller.updateDesign, { params: { designId: String(designId) }, body, ...opts });
const del = (designId, opts = {}) => call(controller.deleteDesign, { params: { designId: String(designId) }, ...opts });
const dup = (designId, opts = {}) => call(controller.duplicateDesign, { params: { designId: String(designId) }, ...opts });

async function seedDesigns(n, workspaceId = WS) {
  const doc = reportDesignService.emptyDoc();
  await ReportDesign.insertMany(Array.from({ length: n }, (_, i) => ({ workspaceId, name: `D${i}`, doc })));
}

// ─── CRUD ────────────────────────────────────────────────────────

describe('create', () => {
  it('201 { design } with a sanitized doc, version 1, not default; audited', async () => {
    const r = await create({ name: '  Monthly SEO  ', templateKey: 'seo-monthly', doc: docOf() });
    assert.equal(r.statusCode, 201);
    const d = r.body.design;
    assert.match(d.id, /^[0-9a-f]{24}$/);
    assert.equal(d.name, 'Monthly SEO', 'name trimmed');
    assert.equal(d.templateKey, 'seo-monthly');
    assert.equal(d.isDefault, false);
    assert.equal(d.version, 1);
    assert.equal(d.format, 'a4-portrait');
    assert.equal(d.pageCount, 1);
    assert.ok(d.createdAt && d.updatedAt);
    assert.equal(d.doc.theme.accent, '#2B5BE8', 'doc went through sanitizeDoc');
    assert.deepStrictEqual(d.doc, reportDesignService.sanitizeDoc(docOf()));

    const stored = await ReportDesign.findById(d.id).lean();
    assert.deepStrictEqual(stored.doc, d.doc, 'stored exactly as sanitized');
    assert.equal(String(stored.workspaceId), String(WS));
    assert.equal(String(stored.organizationId), String(ORG));
    assert.equal(String(stored.createdBy), String(USER));
    assert.equal(String(stored.updatedBy), String(USER));

    assert.deepStrictEqual(audits, [{ action: 'report.design_create', resourceId: d.id, meta: { name: 'Monthly SEO', templateKey: 'seo-monthly' } }]);
  });

  it('templateKey is optional (null) and a missing doc becomes the blank doc', async () => {
    const r = await create({ name: 'Blank' });
    assert.equal(r.statusCode, 201);
    assert.equal(r.body.design.templateKey, null);
    assert.deepStrictEqual(r.body.design.doc, reportDesignService.emptyDoc());
  });

  it('400 for a bad name or an unknown template', async () => {
    for (const name of [undefined, '', '   ', 5, 'n'.repeat(SPEC.limits.nameMax + 1)]) {
      const r = await create({ name, doc: docOf() });
      assert.equal(r.statusCode, 400, String(name));
      assert.match(r.body.error, /Name must be 1 to 120 characters/);
    }
    assert.equal((await create({ name: 'n'.repeat(SPEC.limits.nameMax), doc: docOf() })).statusCode, 201);
    for (const templateKey of ['custom', 5, '']) {
      const r = await create({ name: 'X', templateKey, doc: docOf() });
      assert.equal(r.statusCode, 400);
      assert.equal(r.body.error, 'Unknown template');
    }
    assert.equal(await ReportDesign.countDocuments({ name: 'X' }), 0);
  });

  it('413 when the sanitized doc is too large', async () => {
    const huge = {
      pages: Array.from({ length: 8 }, () => ({ blocks: Array.from({ length: 80 }, () => ({ type: 'text', props: { text: 'y'.repeat(4000) } })) })),
    };
    const r = await create({ name: 'Huge', doc: huge });
    assert.equal(r.statusCode, 413);
    assert.equal(r.body.code, 'doc_too_large');
    assert.equal(await ReportDesign.countDocuments({}), 0);
  });

  it(`422 at ${SPEC.limits.maxDesignsPerWorkspace} designs per workspace (other workspaces do not count)`, async () => {
    await seedDesigns(SPEC.limits.maxDesignsPerWorkspace - 1);
    await seedDesigns(5, OTHER_WS);
    assert.equal((await create({ name: 'Last one', doc: docOf() })).statusCode, 201);
    const r = await create({ name: 'One too many', doc: docOf() });
    assert.equal(r.statusCode, 422);
    assert.equal(r.body.code, 'design_limit');
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS }), SPEC.limits.maxDesignsPerWorkspace);
  });
});

describe('list + get', () => {
  it('lists this workspace only, newest edit first, without docs; format and pageCount still right', async () => {
    const a = (await create({ name: 'A', doc: docOf('slide-16x9') })).body.design;
    const b = (await create({ name: 'B', doc: { format: 'a4-landscape', pages: [{}, {}, {}] } })).body.design;
    await create({ name: 'Elsewhere', doc: docOf() }, { workspace: { _id: OTHER_WS, organizationId: ORG } });
    // Touch A so it becomes the most recently edited.
    await new Promise((r) => setTimeout(r, 5));
    await patch(a.id, { version: 1, name: 'A2' });

    const r = await list();
    assert.equal(r.statusCode, 200);
    assert.deepStrictEqual(r.body.designs.map((d) => d.name), ['A2', 'B']);
    const [first, second] = r.body.designs;
    assert.equal(first.format, 'slide-16x9');
    assert.equal(first.pageCount, 1);
    assert.equal(second.format, 'a4-landscape');
    assert.equal(second.pageCount, 3);
    assert.equal(second.id, b.id);
    for (const d of r.body.designs) {
      assert.ok(!('doc' in d), 'summaries carry no doc');
      assert.deepStrictEqual(Object.keys(d).sort(), [
        'createdAt', 'format', 'id', 'isDefault', 'name', 'noteSync', 'orgTemplate', 'pageCount', 'published', 'share',
        'templateKey', 'templateUndo', 'updatedAt', 'version',
      ]);
      assert.equal(d.orgTemplate, null, 'not linked to an agency template');
      assert.equal(d.noteSync, false, 'crq: a new report keeps its own notes');
      assert.equal(d.published, null);
      assert.equal(d.share, null);
      assert.equal(d.templateUndo, null, 'crq wave 2: no template update to undo');
    }
  });

  it('get returns the full design; 404 for another workspace or a missing id', async () => {
    const d = (await create({ name: 'Mine', doc: docOf('letter-portrait') })).body.design;
    const r = await get(d.id);
    assert.equal(r.statusCode, 200);
    assert.deepStrictEqual(r.body.design, d);

    const other = await get(d.id, { workspace: { _id: OTHER_WS, organizationId: ORG } });
    assert.equal(other.statusCode, 404);
    assert.deepStrictEqual(other.body, { error: 'Design not found' });
    assert.equal((await get(new mongoose.Types.ObjectId())).statusCode, 404);
  });

  it('a stored doc from an older spec is re-sanitized on the way out', async () => {
    const raw = await ReportDesign.collection.insertOne({
      workspaceId: WS, name: 'Legacy', version: 3, isDefault: false, templateKey: null,
      doc: { format: 'a4-portrait', theme: { accent: '#abcdef' }, pages: [{ id: 'p1', blocks: [{ id: 'x', type: 'oldWidget' }, { id: 'h', type: 'heading', props: { removedProp: 1 } }] }] },
      createdAt: new Date(), updatedAt: new Date(),
    });
    const r = await get(raw.insertedId);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.design.doc.theme.accent, '#ABCDEF');
    assert.deepStrictEqual(r.body.design.doc.pages[0].blocks.map((b) => b.id), ['h']);
    assert.ok(!('removedProp' in r.body.design.doc.pages[0].blocks[0].props));
  });
});

describe('update (PATCH)', () => {
  it('saves name and doc, bumps the version, keeps createdAt; audit deduped', async () => {
    const d = (await create({ name: 'Draft', doc: docOf() })).body.design;
    const nextDoc = docOf('a4-landscape', [{ id: 'k', type: 'kpi', x: 2000, props: { metric: 'ai.visibility' } }]);
    const r = await patch(d.id, { version: 1, name: ' Final ', doc: nextDoc });
    assert.equal(r.statusCode, 200);
    const u = r.body.design;
    assert.equal(u.version, 2);
    assert.equal(u.name, 'Final');
    assert.equal(u.format, 'a4-landscape');
    assert.deepStrictEqual(u.doc, reportDesignService.sanitizeDoc(nextDoc));
    assert.equal(u.doc.pages[0].blocks[0].x, 1123 - SPEC.widgets.kpi.defaultW, 'geometry clamped server-side');
    assert.equal(new Date(u.createdAt).getTime(), new Date(d.createdAt).getTime());

    const stored = await ReportDesign.findById(d.id).lean();
    assert.equal(stored.version, 2);
    assert.deepStrictEqual(stored.doc, u.doc);

    const update = audits.find((a) => a.action === 'report.design_update');
    assert.equal(update.resourceId, d.id);
    assert.deepStrictEqual(update.meta, { name: 'Final' });
    assert.equal(update.dedupeMinutes, 30, 'autosaves dedupe');
  });

  it('409 { error, code: version_conflict, version } on a stale version; nothing written', async () => {
    const d = (await create({ name: 'Shared', doc: docOf() })).body.design;
    assert.equal((await patch(d.id, { version: 1, name: 'Tab A' })).statusCode, 200);

    const stale = await patch(d.id, { version: 1, name: 'Tab B' });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.code, 'version_conflict');
    assert.equal(stale.body.version, 2);
    assert.equal(typeof stale.body.error, 'string');
    assert.doesNotMatch(stale.body.error, /—/, 'no em dash');
    assert.equal((await ReportDesign.findById(d.id).lean()).name, 'Tab A');

    // Retrying with the current version works.
    const ok = await patch(d.id, { version: stale.body.version, name: 'Tab B' });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.design.version, 3);
  });

  it('400 for a missing or non-integer version, an empty update, a bad name, isDefault or doc', async () => {
    const d = (await create({ name: 'V', doc: docOf() })).body.design;
    for (const version of [undefined, '1', 1.5, null, NaN]) {
      const r = await patch(d.id, { version, name: 'x' });
      assert.equal(r.statusCode, 400, String(version));
      assert.equal(r.body.error, 'version must be an integer');
    }
    assert.equal((await patch(d.id, { version: 1 })).body.error, 'Nothing to update');
    assert.equal((await patch(d.id, { version: 1, name: '  ' })).statusCode, 400);
    assert.equal((await patch(d.id, { version: 1, isDefault: 'yes' })).statusCode, 400);
    for (const doc of [null, 'doc', 5, []]) {
      const r = await patch(d.id, { version: 1, doc });
      assert.equal(r.statusCode, 400);
      assert.equal(r.body.error, 'Invalid doc');
    }
    const stored = await ReportDesign.findById(d.id).lean();
    assert.equal(stored.version, 1, 'no failed request bumped the version');
    assert.equal(stored.doc.pages[0].blocks.length, 1, 'doc untouched');
  });

  it('413 for a too-large doc; 404 for another workspace (even with the right version)', async () => {
    const d = (await create({ name: 'Size', doc: docOf() })).body.design;
    const huge = { pages: Array.from({ length: 8 }, () => ({ blocks: Array.from({ length: 80 }, () => ({ type: 'text', props: { text: 'z'.repeat(4000) } })) })) };
    const r = await patch(d.id, { version: 1, doc: huge });
    assert.equal(r.statusCode, 413);
    assert.equal(r.body.code, 'doc_too_large');

    const other = await patch(d.id, { version: 1, name: 'Hijack' }, { workspace: { _id: OTHER_WS, organizationId: ORG } });
    assert.equal(other.statusCode, 404);
    assert.equal((await ReportDesign.findById(d.id).lean()).name, 'Size');
    assert.equal((await patch(new mongoose.Types.ObjectId(), { version: 1, name: 'x' })).statusCode, 404);
  });
});

describe('monthly default (isDefault)', () => {
  it('one default per workspace: setting B clears A without bumping A; other workspaces untouched', async () => {
    const a = (await create({ name: 'A', doc: docOf() })).body.design;
    const b = (await create({ name: 'B', doc: docOf() })).body.design;
    const elsewhere = (await create({ name: 'E', doc: docOf() }, { workspace: { _id: OTHER_WS, organizationId: ORG } })).body.design;
    await patch(elsewhere.id, { version: 1, isDefault: true }, { workspace: { _id: OTHER_WS, organizationId: ORG } });

    const ra = await patch(a.id, { version: 1, isDefault: true });
    assert.equal(ra.statusCode, 200);
    assert.equal(ra.body.design.isDefault, true);
    assert.equal(ra.body.design.version, 1, 'a flag-only change is not a layout edit: no bump on the target either');
    assert.equal(String(await reportDesignService.getDefaultDesignId(WS)), a.id);
    const aBefore = await ReportDesign.findById(a.id).lean();

    const rb = await patch(b.id, { version: 1, isDefault: true });
    assert.equal(rb.body.design.isDefault, true);
    const rows = await ReportDesign.find({ workspaceId: WS }).lean();
    assert.deepStrictEqual(rows.filter((r) => r.isDefault).map((r) => String(r._id)), [b.id]);
    assert.equal(String(await reportDesignService.getDefaultDesignId(WS)), b.id);

    const aAfter = rows.find((r) => String(r._id) === a.id);
    assert.equal(aAfter.version, aBefore.version, 'clearing the flag is not a layout edit: no version bump');
    assert.equal(aAfter.updatedAt.getTime(), aBefore.updatedAt.getTime(), 'nor an updatedAt change');
    assert.equal(String(await reportDesignService.getDefaultDesignId(OTHER_WS)), elsewhere.id);

    const defaultAudit = audits.filter((x) => x.action === 'report.design_update' && x.meta.isDefault === true);
    assert.ok(defaultAudit.length >= 2 && defaultAudit.every((x) => x.dedupeMinutes === 0), 'default changes always audit');

    // Unset: no default left.
    const off = await patch(b.id, { version: 1, isDefault: false });
    assert.equal(off.body.design.isDefault, false);
    assert.equal(off.body.design.version, 1);
    assert.equal(await reportDesignService.getDefaultDesignId(WS), null);
  });

  it('a flag-only PATCH skips the version check: an editor open in another tab keeps saving (no false 409)', async () => {
    const d = (await create({ name: 'Open in tab A', doc: docOf() })).body.design;
    // Tab A autosaves twice: version 3.
    assert.equal((await patch(d.id, { version: 1, doc: docOf('a4-landscape') })).body.design.version, 2);
    assert.equal((await patch(d.id, { version: 2, name: 'Renamed in A' })).body.design.version, 3);

    // Tab B (Reports home) still holds version 1 and sets the monthly default.
    const flag = await patch(d.id, { version: 1, isDefault: true });
    assert.equal(flag.statusCode, 200, 'a stale version is fine for a flag-only change');
    assert.equal(flag.body.design.isDefault, true);
    assert.equal(flag.body.design.version, 3, 'returns the current version');
    assert.equal(flag.body.design.name, 'Renamed in A');
    assert.equal(String(await reportDesignService.getDefaultDesignId(WS)), d.id);

    // Tab A's next autosave, still on version 3: saved, not a conflict.
    const next = await patch(d.id, { version: 3, doc: docOf('slide-16x9') });
    assert.equal(next.statusCode, 200);
    assert.equal(next.body.design.version, 4);
    assert.equal(next.body.design.isDefault, true, 'the flag survives the layout save');
    const stored = await ReportDesign.findById(d.id).lean();
    assert.equal(stored.version, 4);
    assert.equal(stored.doc.format, 'slide-16x9');

    // A layout change still checks the version.
    const stale = await patch(d.id, { version: 3, name: 'Stale tab' });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.version, 4);
    // So does a layout change that also moves the flag.
    const staleBoth = await patch(d.id, { version: 3, name: 'Stale tab', isDefault: false });
    assert.equal(staleBoth.statusCode, 409);
    assert.equal(String(await reportDesignService.getDefaultDesignId(WS)), d.id, 'nothing written by a stale combined PATCH');
  });

  it('a flag-only PATCH for a design that is not in this workspace is a 404 and never clears the current default', async () => {
    const mine = (await create({ name: 'Mine', doc: docOf() })).body.design;
    await patch(mine.id, { version: 1, isDefault: true });
    const foreign = (await create({ name: 'Theirs', doc: docOf() }, { workspace: { _id: OTHER_WS, organizationId: ORG } })).body.design;

    for (const id of [foreign.id, String(new mongoose.Types.ObjectId())]) {
      const r = await patch(id, { version: 1, isDefault: true });
      assert.equal(r.statusCode, 404, id);
      assert.deepStrictEqual(r.body, { error: 'Design not found' });
    }
    assert.equal(String(await reportDesignService.getDefaultDesignId(WS)), mine.id, 'the existence check runs before setDefault');
    assert.equal((await ReportDesign.findById(foreign.id).lean()).isDefault, false);
  });

  it('list shows the default flag', async () => {
    const a = (await create({ name: 'A', doc: docOf() })).body.design;
    await patch(a.id, { version: 1, isDefault: true });
    const r = await list();
    assert.equal(r.body.designs[0].isDefault, true);
  });
});

describe('delete + duplicate', () => {
  it('delete returns { success: true }; 404 for another workspace and on repeat', async () => {
    const d = (await create({ name: 'Gone', doc: docOf() })).body.design;
    const other = await del(d.id, { workspace: { _id: OTHER_WS, organizationId: ORG } });
    assert.equal(other.statusCode, 404);
    assert.equal(await ReportDesign.countDocuments({ _id: d.id }), 1);

    const r = await del(d.id);
    assert.equal(r.statusCode, 200);
    assert.deepStrictEqual(r.body, { success: true });
    assert.equal(await ReportDesign.countDocuments({ _id: d.id }), 0);
    assert.ok(audits.some((a) => a.action === 'report.design_delete' && a.resourceId === d.id && a.meta.name === 'Gone'));
    assert.equal((await del(d.id)).statusCode, 404);
  });

  it('duplicate: 201 "<name> copy", same doc, version 1, never the default', async () => {
    const src = (await create({ name: 'Exec', templateKey: 'executive-summary', doc: docOf('letter-portrait') })).body.design;
    await patch(src.id, { version: 1, isDefault: true });

    const r = await dup(src.id);
    assert.equal(r.statusCode, 201);
    const copy = r.body.design;
    assert.notEqual(copy.id, src.id);
    assert.equal(copy.name, 'Exec copy');
    assert.equal(copy.templateKey, 'executive-summary');
    assert.equal(copy.version, 1);
    assert.equal(copy.isDefault, false);
    assert.deepStrictEqual(copy.doc, src.doc);
    assert.equal(String(await reportDesignService.getDefaultDesignId(WS)), src.id, 'the source stays the default');
    assert.ok(audits.some((a) => a.action === 'report.design_duplicate' && a.resourceId === copy.id && a.meta.sourceId === src.id));

    const long = (await create({ name: 'L'.repeat(SPEC.limits.nameMax), doc: docOf() })).body.design;
    const longCopy = (await dup(long.id)).body.design;
    assert.equal(longCopy.name.length, SPEC.limits.nameMax, 'cut to nameMax');
  });

  it('duplicate: 404 for another workspace; 422 at the cap', async () => {
    const src = (await create({ name: 'Src', doc: docOf() })).body.design;
    assert.equal((await dup(src.id, { workspace: { _id: OTHER_WS, organizationId: ORG } })).statusCode, 404);
    await seedDesigns(SPEC.limits.maxDesignsPerWorkspace - 1);
    const r = await dup(src.id);
    assert.equal(r.statusCode, 422);
    assert.equal(r.body.code, 'design_limit');
  });
});

describe('design cap under concurrency (re-count after the insert)', () => {
  const CAP = SPEC.limits.maxDesignsPerWorkspace;
  const CAP_ERROR = `You can keep up to ${CAP} designs per workspace. Delete one to add another.`;

  /**
   * A parallel request's insert landed between this request's early check
   * and its own insert: the early check (the first count) still saw room.
   */
  async function withStaleEarlyCheck(fn) {
    const realCount = ReportDesign.countDocuments;
    const counts = [];
    ReportDesign.countDocuments = async function countDocuments(filter) {
      const n = await realCount.call(ReportDesign, filter);
      counts.push(n);
      return counts.length === 1 ? n - 1 : n;
    };
    try {
      return { result: await fn(), counts };
    } finally {
      ReportDesign.countDocuments = realCount;
    }
  }

  it('create: an insert that lands over the cap is deleted again and answers the same 422, with no audit', async () => {
    await seedDesigns(CAP);
    const { result: r, counts } = await withStaleEarlyCheck(() => create({ name: 'Raced', doc: docOf() }));
    assert.equal(r.statusCode, 422);
    assert.deepStrictEqual(r.body, { error: CAP_ERROR, code: 'design_limit' });
    assert.deepStrictEqual(counts, [CAP, CAP + 1], 'early check, then the re-count after the insert');
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS }), CAP, 'rolled back');
    assert.equal(await ReportDesign.countDocuments({ name: 'Raced' }), 0);
    assert.ok(!audits.some((a) => a.action === 'report.design_create'), 'no audit for a rolled-back insert');
  });

  it('duplicate: the same re-count and rollback', async () => {
    await seedDesigns(CAP);
    const src = await ReportDesign.findOne({ workspaceId: WS }).lean();
    const { result: r } = await withStaleEarlyCheck(() => dup(src._id));
    assert.equal(r.statusCode, 422);
    assert.deepStrictEqual(r.body, { error: CAP_ERROR, code: 'design_limit' });
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS }), CAP);
    assert.equal(await ReportDesign.countDocuments({ name: `${src.name} copy` }), 0);
    assert.ok(!audits.some((a) => a.action === 'report.design_duplicate'));
  });

  it('an insert that lands AT the cap stays (the re-count allows exactly the cap)', async () => {
    await seedDesigns(CAP - 1);
    const r = await create({ name: 'Fiftieth', doc: docOf() });
    assert.equal(r.statusCode, 201);
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS }), CAP);
  });

  it('a burst of parallel creates and duplicates one below the cap never leaves the workspace above it', async () => {
    await seedDesigns(CAP - 1);
    await seedDesigns(3, OTHER_WS);
    const src = await ReportDesign.findOne({ workspaceId: WS }).lean();
    const results = await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => create({ name: `Burst ${i}`, doc: docOf() })),
      ...Array.from({ length: 10 }, () => dup(src._id)),
    ]);

    const total = await ReportDesign.countDocuments({ workspaceId: WS });
    assert.ok(total <= CAP, `${total} designs after the burst`);
    for (const r of results) {
      assert.ok(r.statusCode === 201 || (r.statusCode === 422 && r.body.code === 'design_limit'), JSON.stringify(r.body));
    }
    const created = results.filter((r) => r.statusCode === 201);
    assert.equal(total, CAP - 1 + created.length, 'every 201 is a design that stayed');
    const audited = audits.filter((a) => a.action === 'report.design_create' || a.action === 'report.design_duplicate');
    assert.equal(audited.length, created.length);
    assert.equal(await ReportDesign.countDocuments({ workspaceId: OTHER_WS }), 3, 'other workspaces untouched');
  });
});

describe('unexpected failures', () => {
  it('a DB error answers 500 with a short message, never a stack', async () => {
    const realFind = ReportDesign.find;
    ReportDesign.find = () => {
      throw new Error('boom: connection reset');
    };
    const realError = console.error;
    console.error = () => {};
    try {
      const r = await list();
      assert.equal(r.statusCode, 500);
      assert.deepStrictEqual(r.body, { error: 'Failed to load designs' });
    } finally {
      ReportDesign.find = realFind;
      console.error = realError;
    }
  });
});

// ─── Route wiring ────────────────────────────────────────────────

describe('route wiring', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'workspaceRoutes.js'), 'utf8');
  const routeLine = (method, p) =>
    src.split('\n').find((l) => l.startsWith(`router.${method}('/:workspaceNumber${p}',`));

  it('every design route is gated: reads analysis:read, writes analysis:use, no credit gate', () => {
    const expected = [
      ['get', '/report-designs', "rp('analysis', 'read')", 'listDesigns'],
      ['post', '/report-designs', "rp('analysis', 'use')", 'createDesign'],
      ['get', '/report-designs/:designId', "rp('analysis', 'read')", 'getDesign'],
      ['patch', '/report-designs/:designId', "rp('analysis', 'use')", 'updateDesign'],
      ['delete', '/report-designs/:designId', "rp('analysis', 'use')", 'deleteDesign'],
      ['post', '/report-designs/:designId/duplicate', "rp('analysis', 'use')", 'duplicateDesign'],
    ];
    for (const [method, p, gate, handler] of expected) {
      const line = routeLine(method, p);
      assert.ok(line, `missing route ${method.toUpperCase()} ${p}`);
      assert.ok(line.includes(`rwr, ${gate}, reportDesignController.${handler})`), `${method} ${p} gate`);
      assert.ok(!/\brc\(/.test(line), `${method} ${p} must stay free`);
    }
  });

  it(':designId is validated as an ObjectId (400 instead of a CastError 500)', () => {
    assert.ok(validateIdParams.ID_PARAMS.includes('designId'));
  });
});
