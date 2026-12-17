/**
 * Report Builder v2: agency templates (OrgReportTemplate) against a REAL
 * (in-memory) MongoDB, through the REAL route chains of workspaceRoutes.js
 * (resolveWorkspaceWithRole + requirePermission + controller), with the
 * Permission grid seeded from configPermissions.
 *
 * Covers:
 *  - roles: owner, full-access admin, scoped admin, editor, scoped editor,
 *    viewer, client, outsider, locked member; canManage from the server
 *  - cross-org isolation: a template of org A is never listed, read, edited,
 *    deleted, used or applied from a workspace of org B; a target workspace
 *    in another org is not_found; a moved workspace loses the template
 *  - create (doc / designId / designId + doc), the org cap (422 with the
 *    re-count rollback), validation
 *  - docVersion bumps only on a real doc change; version on every write
 *  - delete unlinks designs (no version bump)
 *  - designs from a template, serialize orgTemplate + localEdits, duplicate
 *  - update-from-template: keeps name/isDefault, resets the link,
 *    template_gone, version_conflict
 *  - bulk apply: per-item results, partial failure, locked workspaces
 *    skipped, design cap respected, idempotency by applyId (replay and a
 *    concurrent double submit), skipIfLinked, setDefault, audits; an applyId
 *    reused for another template is a new apply; a failed monthly-design
 *    switch keeps the row created (default_not_set), puts the old monthly
 *    design back when it failed half way, and says default_cleared when
 *    that cannot be confirmed; each switch is audited on its own workspace
 *  - usedIn counts workspaces, not linked designs
 *  - the per-user rate limit on apply (real express), route wiring
 *  - org deletion paths remove templates
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const Workspace = require('../src/models/Workspace');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const Permission = require('../src/models/Permission');
const ReportDesign = require('../src/models/ReportDesign');
const OrgReportTemplate = require('../src/models/OrgReportTemplate');
const Subscription = require('../src/models/Subscription');
const { MATRIX, ROLE_NAMES } = require('../src/scripts/configPermissions');
const { clearPermissionCache } = require('../src/middleware/permissions');
const validateIdParams = require('../src/middleware/validateIdParams');
const reportDesignService = require('../src/services/reportDesignService');
const templateService = require('../src/services/orgReportTemplateService');
const auditService = require('../src/services/auditService');
const router = require('../src/routes/workspaceRoutes');

const { ObjectId } = mongoose.Types;
const SPEC = require('../src/config/reportWidgetSpec.json');

// ─── World ───────────────────────────────────────────────────────

const U = {
  OWNER_A: new ObjectId(),
  ADMIN_ALL: new ObjectId(),
  ADMIN_SCOPED: new ObjectId(),
  EDITOR: new ObjectId(),
  EDITOR_SCOPED: new ObjectId(),
  VIEWER: new ObjectId(),
  CLIENT: new ObjectId(),
  LOCKED_ADMIN: new ObjectId(),
  OUTSIDER: new ObjectId(),
  OWNER_B: new ObjectId(),
  OWNER_P: new ObjectId(),
};
const ORG_A = new ObjectId();
const ORG_B = new ObjectId();
const WS = {
  A1: { _id: new ObjectId(), n: 501001 },
  A2: { _id: new ObjectId(), n: 501002 },
  A3: { _id: new ObjectId(), n: 501003 }, // locked (downgrade)
  A4: { _id: new ObjectId(), n: 501004 }, // clientLocked (client billing)
  B1: { _id: new ObjectId(), n: 601001 },
  P1: { _id: new ObjectId(), n: 701001 }, // personal (no org)
};

async function seedWorld() {
  await Permission.insertMany(
    MATRIX.flatMap(([resource, action, ...flags]) =>
      ROLE_NAMES.map((role, i) => ({ role, resource, action, allowed: flags[i] })))
  );
  await Organization.insertMany([
    { _id: ORG_A, name: 'Agency A', slug: 'agency-a', ownerId: U.OWNER_A },
    { _id: ORG_B, name: 'Agency B', slug: 'agency-b', ownerId: U.OWNER_B },
  ]);
  // crq H4: agency A pays, so "Use for monthly emails" (isDefault) is allowed.
  await Subscription.create({ organizationId: ORG_A, planId: 'agency-monthly', status: 'active', stripeSubscriptionId: 'sub_tpl_a' });
  await Workspace.insertMany([
    { _id: WS.A1._id, workspaceNumber: WS.A1.n, userId: U.OWNER_A, organizationId: ORG_A, name: 'Acme' },
    { _id: WS.A2._id, workspaceNumber: WS.A2.n, userId: U.OWNER_A, organizationId: ORG_A, name: 'Globex' },
    { _id: WS.A3._id, workspaceNumber: WS.A3.n, userId: U.OWNER_A, organizationId: ORG_A, name: 'Locked Co', locked: true },
    { _id: WS.A4._id, workspaceNumber: WS.A4.n, userId: U.OWNER_A, organizationId: ORG_A, name: 'Unpaid Co', clientLocked: true },
    { _id: WS.B1._id, workspaceNumber: WS.B1.n, userId: U.OWNER_B, organizationId: ORG_B, name: 'Rival Client' },
    { _id: WS.P1._id, workspaceNumber: WS.P1.n, userId: U.OWNER_P, organizationId: null, name: 'Solo' },
  ]);
  const om = (userId, role, accessScope = 'all', extra = {}) => ({
    organizationId: ORG_A, ownerId: U.OWNER_A, userId, email: `${String(userId)}@a.test`, role, accessScope, ...extra,
  });
  await OrgMember.insertMany([
    om(U.ADMIN_ALL, 'admin'),
    om(U.ADMIN_SCOPED, 'admin', 'assigned'),
    om(U.EDITOR, 'editor'),
    om(U.EDITOR_SCOPED, 'editor', 'assigned'),
    om(U.VIEWER, 'viewer'),
    om(U.CLIENT, 'viewer', 'assigned'),
    om(U.LOCKED_ADMIN, 'admin', 'all', { locked: true }),
  ]);
  const wm = (workspaceId, userId, role) => ({
    workspaceId, organizationId: ORG_A, userId, email: `${String(userId)}@a.test`, role,
  });
  await WorkspaceMember.insertMany([
    wm(WS.A1._id, U.ADMIN_SCOPED, 'admin'),
    wm(WS.A1._id, U.EDITOR_SCOPED, 'editor'),
    wm(WS.A2._id, U.EDITOR_SCOPED, 'viewer'),
    wm(WS.A1._id, U.CLIENT, 'client'),
  ]);
}

let audits;
let records;
const real = {
  fromReq: auditService.fromReq,
  record: auditService.record,
  createFromTemplate: reportDesignService.createDesignFromOrgTemplate,
  setDefault: reportDesignService.setDefault,
  getDefaultDesignId: reportDesignService.getDefaultDesignId,
  designUpdateOne: ReportDesign.updateOne,
};

before(async () => {
  await connect();
  await Promise.all([ReportDesign.init(), OrgReportTemplate.init(), Workspace.init(), OrgMember.init()]);
});
after(async () => {
  await disconnect();
});
beforeEach(async () => {
  await clear();
  clearPermissionCache();
  await seedWorld();
  audits = [];
  records = [];
  auditService.fromReq = (req, entry) => {
    audits.push({ ...entry, workspaceId: String(req.workspace?._id || '') });
  };
  auditService.record = (entry) => {
    records.push(entry);
  };
});
afterEach(() => {
  auditService.fromReq = real.fromReq;
  auditService.record = real.record;
  reportDesignService.createDesignFromOrgTemplate = real.createFromTemplate;
  reportDesignService.setDefault = real.setDefault;
  reportDesignService.getDefaultDesignId = real.getDefaultDesignId;
  ReportDesign.updateOne = real.designUpdateOne;
});

// ─── Route-chain harness ─────────────────────────────────────────

function mkRes() {
  const res = { statusCode: 200, body: undefined, ended: false, headers: {} };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b) => {
    res.body = b;
    res.ended = true;
    return res;
  };
  res.end = () => {
    res.ended = true;
    return res;
  };
  res.set = (k, v) => {
    res.headers[k] = v;
    return res;
  };
  res.setHeader = res.set;
  return res;
}

function layerFor(method, p) {
  return router.stack.find((l) => l.route && l.route.path === `/:workspaceNumber${p}` && l.route.methods[method]);
}

/**
 * Run a route's real handler chain (every gate + the controller). The rate
 * limiter (a handler with resetKey) is skipped here; it has its own test.
 */
async function hit(method, p, { user, ws, params = {}, body } = {}) {
  const layer = layerFor(method, p);
  assert.ok(layer, `route ${method.toUpperCase()} ${p} is registered`);
  const req = {
    method: method.toUpperCase(),
    params: { workspaceNumber: String(ws.n), ...params },
    body,
    user: { userId: String(user), email: 'actor@a.test' },
    ip: '127.0.0.1',
  };
  const res = mkRes();
  for (const { handle } of layer.route.stack) {
    if (typeof handle.resetKey === 'function') continue;
    let nextCalled = false;
    await handle(req, res, (err) => {
      if (err) throw err;
      nextCalled = true;
    });
    if (!nextCalled) break;
  }
  return res;
}

const T = '/report-templates';
const T1 = '/report-templates/:templateId';
const APPLY = '/report-templates/:templateId/apply';
const listT = (user, ws = WS.A1) => hit('get', T, { user, ws });
const getT = (user, id, ws = WS.A1) => hit('get', T1, { user, ws, params: { templateId: String(id) } });
const createT = (user, body, ws = WS.A1) => hit('post', T, { user, ws, body });
const patchT = (user, id, body, ws = WS.A1) => hit('patch', T1, { user, ws, body, params: { templateId: String(id) } });
const deleteT = (user, id, ws = WS.A1) => hit('delete', T1, { user, ws, params: { templateId: String(id) } });
const applyT = (user, id, body, ws = WS.A1) => hit('post', APPLY, { user, ws, body, params: { templateId: String(id) } });
const createD = (user, body, ws = WS.A1) => hit('post', '/report-designs', { user, ws, body });
const getD = (user, id, ws = WS.A1) => hit('get', '/report-designs/:designId', { user, ws, params: { designId: String(id) } });
const listD = (user, ws = WS.A1) => hit('get', '/report-designs', { user, ws });
const patchD = (user, id, body, ws = WS.A1) => hit('patch', '/report-designs/:designId', { user, ws, body, params: { designId: String(id) } });
const dupD = (user, id, ws = WS.A1) => hit('post', '/report-designs/:designId/duplicate', { user, ws, params: { designId: String(id) } });
const updFromT = (user, id, body, ws = WS.A1) =>
  hit('post', '/report-designs/:designId/update-from-template', { user, ws, body, params: { designId: String(id) } });

const docOf = (text = 'Hello {{client}}', format = 'a4-portrait') => ({
  schemaVersion: 1,
  format,
  theme: { accent: '#2b5be8', font: 'geist' },
  pages: [{ id: 'p1', name: 'Cover', background: 'white', blocks: [{ id: 'h1', type: 'heading', x: 48, y: 48, props: { text } }] }],
});
const sha1 = (v) => crypto.createHash('sha1').update(JSON.stringify(v)).digest('hex');
const HUGE = {
  pages: Array.from({ length: 8 }, () => ({ blocks: Array.from({ length: 80 }, () => ({ type: 'text', props: { text: 'y'.repeat(4000) } })) })),
};

/** A template of org A made by the owner through the API. */
async function makeTemplate(body = {}, user = U.OWNER_A, ws = WS.A1) {
  const r = await createT(user, { name: 'Agency Monthly', doc: docOf(), baseTemplateKey: 'seo-monthly', ...body }, ws);
  assert.equal(r.statusCode, 201, JSON.stringify(r.body));
  return r.body.template;
}

const MANAGE_ERROR = 'Only the agency owner or a full-access admin can manage templates.';
const GONE = { error: 'This template was deleted.', code: 'template_gone' };

// ─── Roles ───────────────────────────────────────────────────────

describe('roles', () => {
  it('list: owner and full-access admin manage; scoped admin, editor, scoped editor only use; viewer, client, outsider, locked member are refused', async () => {
    const tpl = await makeTemplate();
    const expectations = [
      [U.OWNER_A, WS.A1, 200, true],
      [U.ADMIN_ALL, WS.A1, 200, true],
      [U.ADMIN_SCOPED, WS.A1, 200, false],
      [U.EDITOR, WS.A1, 200, false],
      [U.EDITOR_SCOPED, WS.A1, 200, false],
      [U.VIEWER, WS.A1, 403],
      [U.CLIENT, WS.A1, 403],
      [U.OUTSIDER, WS.A1, 403],
      [U.LOCKED_ADMIN, WS.A1, 403],
      [U.EDITOR_SCOPED, WS.A2, 403], // a viewer grant there
      [U.ADMIN_SCOPED, WS.A2, 403], // no grant there
    ];
    for (const [user, ws, status, canManage] of expectations) {
      const r = await listT(user, ws);
      const who = `${Object.keys(U).find((k) => U[k] === user)} in ${ws.n}`;
      assert.equal(r.statusCode, status, who);
      if (status !== 200) {
        assert.ok(!r.body.templates, `${who} sees no templates`);
        continue;
      }
      assert.equal(r.body.canManage, canManage, who);
      assert.deepStrictEqual(r.body.templates.map((t) => t.id), [tpl.id], who);
      assert.equal('usedIn' in r.body.templates[0], canManage, `${who}: usedIn only for managers`);
      assert.ok(!('doc' in r.body.templates[0]), 'the list carries no docs');
    }
  });

  it('get one: users can open a template (with its doc); viewers and clients cannot', async () => {
    const tpl = await makeTemplate();
    for (const user of [U.OWNER_A, U.ADMIN_ALL, U.ADMIN_SCOPED, U.EDITOR, U.EDITOR_SCOPED]) {
      const r = await getT(user, tpl.id);
      assert.equal(r.statusCode, 200);
      assert.deepStrictEqual(r.body.template.doc, reportDesignService.sanitizeDoc(docOf()));
    }
    for (const user of [U.VIEWER, U.CLIENT, U.OUTSIDER]) {
      assert.equal((await getT(user, tpl.id)).statusCode, 403);
    }
  });

  it('manage (create, edit, delete) is for the owner and full-access admins only: 403 for scoped admins and editors, nothing written', async () => {
    const tpl = await makeTemplate();
    const byAdmin = await createT(U.ADMIN_ALL, { name: 'From admin', doc: docOf() });
    assert.equal(byAdmin.statusCode, 201);

    for (const user of [U.ADMIN_SCOPED, U.EDITOR, U.EDITOR_SCOPED]) {
      const c = await createT(user, { name: 'Nope', doc: docOf() });
      assert.equal(c.statusCode, 403);
      assert.deepStrictEqual(c.body, { error: MANAGE_ERROR });
      const p = await patchT(user, tpl.id, { version: 1, name: 'Hijack' });
      assert.equal(p.statusCode, 403);
      const d = await deleteT(user, tpl.id);
      assert.equal(d.statusCode, 403);
    }
    for (const user of [U.VIEWER, U.CLIENT]) {
      assert.equal((await createT(user, { name: 'Nope', doc: docOf() })).statusCode, 403);
      assert.equal((await deleteT(user, tpl.id)).statusCode, 403);
    }
    assert.equal(await OrgReportTemplate.countDocuments({ name: 'Nope' }), 0);
    const stored = await OrgReportTemplate.findById(tpl.id).lean();
    assert.equal(stored.name, 'Agency Monthly');
    assert.equal(stored.version, 1);

    // The full-access admin may edit and delete.
    assert.equal((await patchT(U.ADMIN_ALL, tpl.id, { version: 1, name: 'Renamed' })).statusCode, 200);
    assert.equal((await deleteT(U.ADMIN_ALL, byAdmin.body.template.id)).statusCode, 204);
  });

  it('a 403 for a non-manager comes before any existence check (no probing of template ids)', async () => {
    const missing = new ObjectId();
    assert.equal((await patchT(U.EDITOR, missing, { version: 1, name: 'x' })).statusCode, 403);
    assert.equal((await deleteT(U.EDITOR, missing)).statusCode, 403);
    assert.deepStrictEqual((await deleteT(U.OWNER_A, missing)).body, GONE);
  });

  it('a personal workspace (no org) has no templates and cannot manage any', async () => {
    const tpl = await makeTemplate();
    const r = await listT(U.OWNER_P, WS.P1);
    assert.equal(r.statusCode, 200);
    assert.deepStrictEqual(r.body, { templates: [], canManage: false });
    assert.equal((await createT(U.OWNER_P, { name: 'Mine', doc: docOf() }, WS.P1)).statusCode, 403);
    assert.deepStrictEqual((await getT(U.OWNER_P, tpl.id, WS.P1)).body, GONE);
    const d = await createD(U.OWNER_P, { name: 'From A', orgTemplateId: tpl.id }, WS.P1);
    assert.equal(d.statusCode, 404);
    assert.equal(d.body.code, 'template_gone');
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS.P1._id }), 0);
  });

  it('canManageTemplates: owner and active full-access admin only', async () => {
    const yes = [U.OWNER_A, U.ADMIN_ALL];
    const no = [U.ADMIN_SCOPED, U.EDITOR, U.EDITOR_SCOPED, U.VIEWER, U.CLIENT, U.LOCKED_ADMIN, U.OUTSIDER, U.OWNER_B];
    for (const u of yes) assert.equal(await templateService.canManageTemplates(ORG_A, String(u)), true);
    for (const u of no) assert.equal(await templateService.canManageTemplates(ORG_A, String(u)), false);
    assert.equal(await templateService.canManageTemplates(null, String(U.OWNER_A)), false);
    assert.equal(await templateService.canManageTemplates(new ObjectId(), String(U.OWNER_A)), false);
  });
});

// ─── Cross-org isolation ─────────────────────────────────────────

describe('cross-org isolation', () => {
  it('a template of org A is never listed, read, edited, deleted, used, updated from or applied from a workspace of org B', async () => {
    const tpl = await makeTemplate();
    const own = await makeTemplate({ name: 'B only' }, U.OWNER_B, WS.B1);

    const list = await listT(U.OWNER_B, WS.B1);
    assert.equal(list.statusCode, 200);
    assert.equal(list.body.canManage, true, 'B owner manages B');
    assert.deepStrictEqual(list.body.templates.map((t) => t.id), [own.id]);
    assert.deepStrictEqual((await listT(U.OWNER_A)).body.templates.map((t) => t.id), [tpl.id]);

    assert.deepStrictEqual((await getT(U.OWNER_B, tpl.id, WS.B1)).body, GONE);
    const p = await patchT(U.OWNER_B, tpl.id, { version: 1, name: 'Stolen', doc: docOf('pwned') }, WS.B1);
    assert.equal(p.statusCode, 404);
    assert.equal((await deleteT(U.OWNER_B, tpl.id, WS.B1)).statusCode, 404);
    const d = await createD(U.OWNER_B, { name: 'Copy', orgTemplateId: tpl.id }, WS.B1);
    assert.deepStrictEqual(d.body, GONE);
    const a = await applyT(U.OWNER_B, tpl.id, { workspaceIds: [String(WS.B1._id)], applyId: 'apply-cross-org-1' }, WS.B1);
    assert.deepStrictEqual(a.body, GONE);

    const stored = await OrgReportTemplate.findById(tpl.id).lean();
    assert.equal(stored.name, 'Agency Monthly');
    assert.equal(stored.version, 1);
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS.B1._id }), 0);
  });

  it('apply: a target workspace in another org is failed not_found and stays anonymous', async () => {
    const tpl = await makeTemplate();
    const r = await applyT(U.OWNER_A, tpl.id, { workspaceIds: [String(WS.B1._id)], applyId: 'apply-foreign-ws' });
    assert.equal(r.statusCode, 200);
    assert.deepStrictEqual(r.body.results, [
      { workspaceId: String(WS.B1._id), workspaceNumber: null, workspaceName: null, status: 'failed', code: 'not_found' },
    ]);
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS.B1._id }), 0);
  });

  it('a workspace moved to another org loses its old org template (update-from-template is template_gone; usedIn stops counting it)', async () => {
    const tpl = await makeTemplate();
    const design = (await createD(U.OWNER_A, { name: 'Linked', orgTemplateId: tpl.id }, WS.A2)).body.design;
    assert.equal((await getT(U.OWNER_A, tpl.id)).body.template.usedIn, 1);

    await Workspace.updateOne({ _id: WS.A2._id }, { $set: { organizationId: ORG_B, userId: U.OWNER_B } });
    const r = await updFromT(U.OWNER_B, design.id, { version: 1 }, WS.A2);
    assert.deepStrictEqual(r.body, GONE);
    assert.equal((await getT(U.OWNER_A, tpl.id)).body.template.usedIn, 0);
    // ReportDesign.organizationId is stale (still org A) but authorizes nothing.
    assert.equal(String((await ReportDesign.findById(design.id).lean()).organizationId), String(ORG_A));
  });
});

// ─── Create ──────────────────────────────────────────────────────

describe('create', () => {
  it('from a doc: 201 with the sanitized doc, version 1, docVersion 1; docSig stored; audited', async () => {
    const r = await createT(U.OWNER_A, {
      name: '  Agency Monthly  ', description: '  For every client.  ', doc: docOf('Hi', 'slide-16x9'), baseTemplateKey: 'ai-visibility',
    });
    assert.equal(r.statusCode, 201);
    const t = r.body.template;
    assert.match(t.id, /^[0-9a-f]{24}$/);
    assert.deepStrictEqual(Object.keys(t).sort(), [
      'baseTemplateKey', 'description', 'doc', 'docVersion', 'format', 'id', 'name', 'pageCount', 'updatedAt', 'usedIn', 'version',
    ]);
    assert.equal(t.name, 'Agency Monthly');
    assert.equal(t.description, 'For every client.');
    assert.equal(t.baseTemplateKey, 'ai-visibility');
    assert.equal(t.format, 'slide-16x9');
    assert.equal(t.pageCount, 1);
    assert.equal(t.version, 1);
    assert.equal(t.docVersion, 1);
    assert.equal(t.usedIn, 0);
    assert.deepStrictEqual(t.doc, reportDesignService.sanitizeDoc(docOf('Hi', 'slide-16x9')));

    const stored = await OrgReportTemplate.findById(t.id).lean();
    assert.equal(String(stored.organizationId), String(ORG_A), 'org from the live workspace');
    assert.deepStrictEqual(stored.doc, t.doc);
    assert.equal(stored.docSig, sha1(stored.doc));
    assert.equal(String(stored.createdBy), String(U.OWNER_A));
    assert.equal(stored.sourceDesignId, null);

    assert.deepStrictEqual(audits, [{ action: 'report.template_create', resourceId: t.id, meta: { name: 'Agency Monthly' }, workspaceId: String(WS.A1._id) }]);
  });

  it('from a design of this workspace: copies its doc and starter, links the design without a version bump', async () => {
    const d = (await createD(U.EDITOR, { name: 'Acme monthly', templateKey: 'executive-summary', doc: docOf('Acme report') })).body.design;
    const before = await ReportDesign.findById(d.id).lean();
    await new Promise((r) => setTimeout(r, 5));

    const r = await createT(U.ADMIN_ALL, { name: 'Exec', designId: d.id });
    assert.equal(r.statusCode, 201);
    const t = r.body.template;
    assert.deepStrictEqual(t.doc, d.doc);
    assert.equal(t.baseTemplateKey, 'executive-summary');
    assert.equal(t.usedIn, 1);

    const linked = await ReportDesign.findById(d.id).lean();
    assert.equal(String(linked.orgTemplateId), t.id);
    assert.equal(linked.orgTemplateDocVersion, 1);
    assert.equal(linked.version, before.version, 'linking is not a layout edit');
    assert.equal(linked.updatedAt.getTime(), before.updatedAt.getTime());
    const stored = await OrgReportTemplate.findById(t.id).lean();
    assert.equal(String(stored.sourceDesignId), d.id);
    assert.equal(String(stored.sourceWorkspaceId), String(WS.A1._id));

    const g = await getD(U.EDITOR, d.id);
    assert.deepStrictEqual(g.body.design.orgTemplate, { id: t.id, docVersion: 1, localEdits: false });
    assert.equal(audits.at(-1).action, 'report.template_create');
    assert.deepStrictEqual(audits.at(-1).meta, { name: 'Exec', fromDesignId: d.id });
  });

  it('from a design with an edited doc ({{client}} swap): the template takes the doc, the design is linked with no local edits', async () => {
    const d = (await createD(U.OWNER_A, { name: 'Acme', doc: docOf('Acme report') })).body.design;
    const r = await createT(U.OWNER_A, { name: 'Generic', designId: d.id, doc: docOf('{{client}} report') });
    assert.equal(r.statusCode, 201);
    assert.equal(r.body.template.doc.pages[0].blocks[0].props.text, '{{client}} report');
    const g = (await getD(U.OWNER_A, d.id)).body.design;
    assert.equal(g.doc.pages[0].blocks[0].props.text, 'Acme report', 'the design itself is unchanged');
    assert.deepStrictEqual(g.orgTemplate, { id: r.body.template.id, docVersion: 1, localEdits: false });
  });

  it('a design of another workspace (or org) is 404 and nothing is created', async () => {
    const elsewhere = (await createD(U.OWNER_A, { name: 'Globex', doc: docOf() }, WS.A2)).body.design;
    const foreign = (await createD(U.OWNER_B, { name: 'Rival', doc: docOf() }, WS.B1)).body.design;
    for (const designId of [elsewhere.id, foreign.id, String(new ObjectId()), 'nope', 5]) {
      const r = await createT(U.OWNER_A, { name: 'Steal', designId });
      assert.equal(r.statusCode, 404, String(designId));
      assert.deepStrictEqual(r.body, { error: 'Design not found' });
    }
    assert.equal(await OrgReportTemplate.countDocuments({}), 0);
    assert.equal((await ReportDesign.findById(foreign.id).lean()).orgTemplateId, null);
  });

  it('400 for a bad name, description, starter or doc; 413 for a too-large doc', async () => {
    for (const name of [undefined, '', '  ', 7, 'n'.repeat(SPEC.limits.nameMax + 1)]) {
      const r = await createT(U.OWNER_A, { name, doc: docOf() });
      assert.equal(r.statusCode, 400, String(name));
      assert.equal(r.body.error, `Name must be 1 to ${SPEC.limits.nameMax} characters`);
    }
    const long = await createT(U.OWNER_A, { name: 'X', description: 'd'.repeat(281), doc: docOf() });
    assert.equal(long.statusCode, 400);
    assert.equal(long.body.error, 'Description must be 280 characters or fewer');
    assert.equal((await createT(U.OWNER_A, { name: 'X', description: 5, doc: docOf() })).statusCode, 400);
    assert.equal((await createT(U.OWNER_A, { name: 'X', description: 'd'.repeat(280), doc: docOf() })).statusCode, 201);
    assert.equal((await createT(U.OWNER_A, { name: 'Y', doc: docOf(), baseTemplateKey: 'custom' })).body.error, 'Unknown template');
    assert.equal((await createT(U.OWNER_A, { name: 'Y' })).statusCode, 400, 'neither a design nor a doc');
    for (const doc of [null, 'doc', [], 4]) {
      const r = await createT(U.OWNER_A, { name: 'Y', doc });
      assert.equal(r.statusCode, 400);
      assert.equal(r.body.error, 'Invalid doc');
    }
    const huge = await createT(U.OWNER_A, { name: 'Huge', doc: HUGE });
    assert.equal(huge.statusCode, 413);
    assert.equal(huge.body.code, 'doc_too_large');
    assert.equal(await OrgReportTemplate.countDocuments({ name: { $in: ['Y', 'Huge'] } }), 0);
  });

  it(`422 template_limit at ${templateService.MAX_TEMPLATES_PER_ORG} per org (other orgs do not count)`, async () => {
    const MAX = templateService.MAX_TEMPLATES_PER_ORG;
    const doc = reportDesignService.emptyDoc();
    const row = (organizationId, i) => ({ organizationId, name: `T${i}`, doc, docSig: sha1(doc) });
    await OrgReportTemplate.insertMany(Array.from({ length: MAX - 1 }, (_, i) => row(ORG_A, i)));
    await OrgReportTemplate.insertMany(Array.from({ length: 3 }, (_, i) => row(ORG_B, i)));
    assert.equal((await createT(U.OWNER_A, { name: 'Last', doc: docOf() })).statusCode, 201);
    const r = await createT(U.OWNER_A, { name: 'Over', doc: docOf() });
    assert.equal(r.statusCode, 422);
    assert.deepStrictEqual(r.body, {
      error: `You can keep up to ${MAX} agency templates. Delete one to add another.`,
      code: 'template_limit',
    });
    assert.equal(await OrgReportTemplate.countDocuments({ organizationId: ORG_A }), MAX);
    assert.equal((await createT(U.OWNER_B, { name: 'B fine', doc: docOf() }, WS.B1)).statusCode, 201);
  });

  it('a create that lands over the cap (racing the early count) is rolled back with the same 422 and no audit', async () => {
    const MAX = templateService.MAX_TEMPLATES_PER_ORG;
    const doc = reportDesignService.emptyDoc();
    await OrgReportTemplate.insertMany(Array.from({ length: MAX }, (_, i) => ({ organizationId: ORG_A, name: `T${i}`, doc, docSig: sha1(doc) })));
    const realCount = OrgReportTemplate.countDocuments;
    const counts = [];
    OrgReportTemplate.countDocuments = async function countDocuments(filter) {
      const n = await realCount.call(OrgReportTemplate, filter);
      counts.push(n);
      return counts.length === 1 ? n - 1 : n; // a parallel insert landed after the early count
    };
    try {
      const r = await createT(U.OWNER_A, { name: 'Raced', doc: docOf() });
      assert.equal(r.statusCode, 422);
      assert.equal(r.body.code, 'template_limit');
    } finally {
      OrgReportTemplate.countDocuments = realCount;
    }
    assert.deepStrictEqual(counts, [MAX, MAX + 1]);
    assert.equal(await OrgReportTemplate.countDocuments({ organizationId: ORG_A }), MAX);
    assert.equal(await OrgReportTemplate.countDocuments({ name: 'Raced' }), 0);
    assert.ok(!audits.some((a) => a.action === 'report.template_create'));
  });
});

// ─── List + get ──────────────────────────────────────────────────

describe('list + get', () => {
  it('lists the org templates newest edit first, without docs; usedIn counts LIVE org workspaces with a linked design', async () => {
    const a = await makeTemplate({ name: 'A', doc: docOf('a', 'a4-landscape') });
    const b = await makeTemplate({ name: 'B', doc: { format: 'letter-portrait', pages: [{}, {}, {}] }, baseTemplateKey: null });
    await new Promise((r) => setTimeout(r, 5));
    await patchT(U.OWNER_A, a.id, { version: 1, name: 'A2' });

    await createD(U.OWNER_A, { name: 'a in A1', orgTemplateId: a.id }, WS.A1);
    // A second linked design in the same workspace: still one workspace.
    await createD(U.OWNER_A, { name: 'a in A1 again', orgTemplateId: a.id }, WS.A1);
    await createD(U.OWNER_A, { name: 'a in A2', orgTemplateId: a.id }, WS.A2);
    await createD(U.OWNER_A, { name: 'b in A1', orgTemplateId: b.id }, WS.A1);
    // A design left behind by a deleted workspace does not count.
    const ghostWs = new ObjectId();
    await ReportDesign.create({ workspaceId: ghostWs, name: 'ghost', doc: reportDesignService.emptyDoc(), orgTemplateId: a.id });

    const r = await listT(U.OWNER_A);
    assert.deepStrictEqual(r.body.templates.map((t) => t.name), ['A2', 'B']);
    const [ta, tb] = r.body.templates;
    assert.deepStrictEqual(Object.keys(ta).sort(), [
      'appliedWorkspaceIds', 'baseTemplateKey', 'description', 'docVersion', 'format', 'id', 'name', 'pageCount', 'updatedAt', 'usedIn', 'version',
    ]);
    assert.equal(ta.format, 'a4-landscape');
    assert.equal(ta.usedIn, 2, 'two workspaces (three designs)');
    // crq M20: which workspaces, same rule as the count (no ghost workspace, each once).
    assert.deepStrictEqual(ta.appliedWorkspaceIds, [String(WS.A1._id), String(WS.A2._id)].sort());
    assert.deepStrictEqual(r.body.templates[1].appliedWorkspaceIds, [String(WS.A1._id)]);
    assert.deepStrictEqual(
      Object.fromEntries(await templateService.usageWorkspaces(ORG_A, [new ObjectId(a.id), new ObjectId(b.id)])),
      { [a.id]: [String(WS.A1._id), String(WS.A2._id)].sort(), [b.id]: [String(WS.A1._id)] }
    );
    assert.equal((await getT(U.OWNER_A, a.id)).body.template.usedIn, 2, 'get one counts the same way');
    assert.deepStrictEqual(
      Object.fromEntries(await templateService.usageCounts(ORG_A, [new ObjectId(a.id), new ObjectId(b.id)])),
      { [a.id]: 2, [b.id]: 1 }
    );
    assert.equal(ta.version, 2);
    assert.equal(tb.format, 'letter-portrait');
    assert.equal(tb.pageCount, 3);
    assert.equal(tb.baseTemplateKey, null);
    assert.equal(tb.usedIn, 1);

    const editorView = await listT(U.EDITOR);
    assert.ok(editorView.body.templates.every((t) => !('usedIn' in t)));
    assert.ok(editorView.body.templates.every((t) => !('appliedWorkspaceIds' in t)), 'which workspaces: managers only');
  });

  it('get: 404 template_gone for a missing id, a malformed id, or another org', async () => {
    const t = await makeTemplate();
    assert.deepStrictEqual((await getT(U.OWNER_A, new ObjectId())).body, GONE);
    await assert.rejects(templateService.getTemplate(ORG_A, 'not-an-id'), (e) => e.status === 404 && e.code === 'template_gone');
    assert.equal((await getT(U.OWNER_B, t.id, WS.B1)).statusCode, 404);
    const own = await getT(U.EDITOR, t.id);
    assert.ok(!('usedIn' in own.body.template), 'usedIn only for managers');
  });

  it(':templateId is validated as an ObjectId at the router (400 instead of a CastError 500)', () => {
    assert.ok(validateIdParams.ID_PARAMS.includes('templateId'));
  });
});

// ─── Update (docVersion only on a real doc change) ───────────────

describe('update (PATCH)', () => {
  it('a rename bumps version only; the same doc again bumps version only; a real doc change bumps docVersion', async () => {
    const t = await makeTemplate();
    const renamed = await patchT(U.OWNER_A, t.id, { version: 1, name: 'Renamed', description: 'Monthly pack' });
    assert.equal(renamed.statusCode, 200);
    assert.equal(renamed.body.template.version, 2);
    assert.equal(renamed.body.template.docVersion, 1, 'a rename is not a layout revision');
    assert.equal(renamed.body.template.description, 'Monthly pack');

    // Same layout after sanitizing (accent case differs): autosave of an unchanged doc.
    const same = docOf();
    same.theme.accent = '#2B5BE8';
    const unchanged = await patchT(U.OWNER_A, t.id, { version: 2, doc: same });
    assert.equal(unchanged.body.template.version, 3);
    assert.equal(unchanged.body.template.docVersion, 1, 'no real doc change, no docVersion bump');
    const sigBefore = (await OrgReportTemplate.findById(t.id).lean()).docSig;

    const changed = await patchT(U.OWNER_A, t.id, { version: 3, doc: docOf('New headline') });
    assert.equal(changed.statusCode, 200);
    assert.equal(changed.body.template.version, 4);
    assert.equal(changed.body.template.docVersion, 2);
    assert.equal(changed.body.template.doc.pages[0].blocks[0].props.text, 'New headline');
    const stored = await OrgReportTemplate.findById(t.id).lean();
    assert.notEqual(stored.docSig, sigBefore);
    assert.equal(stored.docSig, sha1(stored.doc));
    assert.equal(stored.name, 'Renamed', 'name kept');

    // Changing it back is a real change too.
    const back = await patchT(U.OWNER_A, t.id, { version: 4, doc: docOf() });
    assert.equal(back.body.template.docVersion, 3);

    const updates = audits.filter((a) => a.action === 'report.template_update');
    assert.ok(updates.length >= 1 && updates.every((a) => a.dedupeMinutes === 30));
    assert.deepStrictEqual(updates[0].meta, { name: 'Renamed', description: 'Monthly pack' });
  });

  it('409 version_conflict with the current version on a stale write; nothing written; retry works', async () => {
    const t = await makeTemplate();
    assert.equal((await patchT(U.OWNER_A, t.id, { version: 1, doc: docOf('Tab A') })).statusCode, 200);
    const stale = await patchT(U.OWNER_A, t.id, { version: 1, doc: docOf('Tab B') });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.code, 'version_conflict');
    assert.equal(stale.body.version, 2);
    assert.doesNotMatch(stale.body.error, /[—–]/, 'no em or en dash');
    const stored = await OrgReportTemplate.findById(t.id).lean();
    assert.equal(stored.doc.pages[0].blocks[0].props.text, 'Tab A');
    assert.equal(stored.docVersion, 2);
    const ok = await patchT(U.OWNER_A, t.id, { version: 2, doc: docOf('Tab B') });
    assert.equal(ok.body.template.version, 3);
    assert.equal(ok.body.template.docVersion, 3);
  });

  it('400 for a bad version, an empty update, a bad name, description or doc; 413 too large; nothing bumped', async () => {
    const t = await makeTemplate();
    for (const version of [undefined, '1', 1.5, null]) {
      const r = await patchT(U.OWNER_A, t.id, { version, name: 'x' });
      assert.equal(r.statusCode, 400);
      assert.equal(r.body.error, 'version must be an integer');
    }
    assert.equal((await patchT(U.OWNER_A, t.id, { version: 1 })).body.error, 'Nothing to update');
    assert.equal((await patchT(U.OWNER_A, t.id, { version: 1, name: ' ' })).statusCode, 400);
    assert.equal((await patchT(U.OWNER_A, t.id, { version: 1, description: 'x'.repeat(281) })).statusCode, 400);
    for (const doc of [null, 'x', []]) {
      assert.equal((await patchT(U.OWNER_A, t.id, { version: 1, doc })).body.error, 'Invalid doc');
    }
    assert.equal((await patchT(U.OWNER_A, t.id, { version: 1, doc: HUGE })).statusCode, 413);
    const stored = await OrgReportTemplate.findById(t.id).lean();
    assert.equal(stored.version, 1);
    assert.equal(stored.docVersion, 1);
  });

  // ─── Canvas upgrade: outdated editors and pre-upgrade signatures ──

  /** sanitizeDoc output without the props the canvas upgrade appended (what the old sanitizer stored). */
  const preUpgrade = (raw) => {
    const d = reportDesignService.sanitizeDoc(raw);
    for (const p of d.pages) for (const b of p.blocks) for (const k of reportDesignService.CANVAS_PROPS[b.type] || []) delete b.props[k];
    return d;
  };

  const HIDDEN_DOC = {
    format: 'a4-portrait',
    pages: [
      {
        id: 'p1',
        name: 'Cover',
        blocks: [
          { id: 'title', type: 'text', x: 40, y: 40, w: 500, h: 60, props: { text: 'Monthly report' } },
          { id: 'draft', type: 'text', x: 40, y: 120, w: 500, h: 40, hidden: true, props: { text: 'Internal draft note' } },
        ],
      },
    ],
  };

  it('an old editor saving a template with a hidden block gets 409 editor_outdated and nothing is written; editorSchema 2 saves', async () => {
    const t = await makeTemplate({ doc: HIDDEN_DOC });
    const before = await OrgReportTemplate.findById(t.id).lean();
    assert.equal(before.doc.pages[0].blocks[1].hidden, true);

    // A pre-upgrade tab: its normalizer drops `hidden` and the appended props.
    const old = preUpgrade(HIDDEN_DOC);
    delete old.pages[0].blocks[1].hidden;
    const refused = await patchT(U.OWNER_A, t.id, { version: 1, doc: old });
    assert.equal(refused.statusCode, 409);
    assert.deepStrictEqual(refused.body, {
      error: 'This template was saved by a newer version of the editor. Reload the page to keep editing.',
      code: 'editor_outdated',
      version: 1,
    });
    const kept = await OrgReportTemplate.findById(t.id).lean();
    assert.equal(kept.version, 1);
    assert.equal(kept.docVersion, 1);
    assert.equal(JSON.stringify(kept.doc), JSON.stringify(before.doc), 'hidden draft kept');
    assert.equal(kept.docSig, before.docSig);

    // The current editor sends editorSchema 2 (through the controller): the
    // same doc, which unhides the draft, saves as a real layout change.
    const saved = await patchT(U.OWNER_A, t.id, { version: 1, doc: old, editorSchema: 2 });
    assert.equal(saved.statusCode, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.template.version, 2);
    assert.equal(saved.body.template.docVersion, 2);
    const after = await OrgReportTemplate.findById(t.id).lean();
    assert.ok(!('hidden' in after.doc.pages[0].blocks[1]));
  });

  it('a template stored before the canvas upgrade, saved back unchanged from getTemplate, is no layout revision', async () => {
    // A text and a shape: both gained props in the upgrade (a heading did not).
    const raw = docOf();
    raw.pages[0].blocks.push(
      { id: 't1', type: 'text', x: 48, y: 160, w: 400, h: 60, props: { text: 'Summary' } },
      { id: 's1', type: 'shape', x: 48, y: 260, w: 300, h: 120, props: {} }
    );
    const t = await makeTemplate({ doc: raw });
    const legacyDoc = preUpgrade(raw);
    await OrgReportTemplate.updateOne(
      { _id: t.id },
      { $set: { doc: legacyDoc, docSig: reportDesignService.docSignature(legacyDoc) } }
    );

    const loaded = await getT(U.OWNER_A, t.id);
    assert.equal(loaded.statusCode, 200);
    // getTemplate re-sanitizes, so the doc the editor holds now signs differently.
    assert.notEqual(reportDesignService.docSignature(loaded.body.template.doc), reportDesignService.docSignature(legacyDoc));

    const r = await templateService.updateTemplate(ORG_A, t.id, { version: 1, doc: loaded.body.template.doc, editorSchema: 2 }, String(U.OWNER_A));
    assert.equal(r.docChanged, false);
    assert.equal(r.template.version, 2);
    assert.equal(r.template.docVersion, 1, 'no docVersion bump: linked designs see no update');
    const stored = await OrgReportTemplate.findById(t.id).lean();
    assert.equal(stored.docVersion, 1);
    assert.equal(stored.docSig, reportDesignService.docSignature(legacyDoc), 'stored signature untouched');

    // A real edit still bumps it.
    const edited = JSON.parse(JSON.stringify(loaded.body.template.doc));
    edited.pages[0].blocks[0].props.text = 'Edited headline';
    const r2 = await templateService.updateTemplate(ORG_A, t.id, { version: 2, doc: edited, editorSchema: 2 }, String(U.OWNER_A));
    assert.equal(r2.docChanged, true);
    assert.equal(r2.template.docVersion, 2);
  });
});

// ─── Delete ──────────────────────────────────────────────────────

describe('delete', () => {
  it('204; linked designs keep their layout and are unlinked with no version bump; other templates untouched', async () => {
    const t = await makeTemplate();
    const other = await makeTemplate({ name: 'Other' });
    const d1 = (await createD(U.OWNER_A, { name: 'd1', orgTemplateId: t.id }, WS.A1)).body.design;
    const d2 = (await createD(U.OWNER_A, { name: 'd2', orgTemplateId: t.id }, WS.A2)).body.design;
    const keep = (await createD(U.OWNER_A, { name: 'keep', orgTemplateId: other.id }, WS.A1)).body.design;
    const beforeD1 = await ReportDesign.findById(d1.id).lean();

    const r = await deleteT(U.OWNER_A, t.id);
    assert.equal(r.statusCode, 204);
    assert.equal(r.ended, true);
    assert.equal(r.body, undefined, 'no body on 204');
    assert.equal(await OrgReportTemplate.countDocuments({ _id: t.id }), 0);

    for (const id of [d1.id, d2.id]) {
      const d = await ReportDesign.findById(id).lean();
      assert.equal(d.orgTemplateId, null);
      assert.equal(d.orgTemplateDocVersion, null);
      assert.equal(d.orgTemplateDocSig, null);
      assert.deepStrictEqual(d.doc, beforeD1.doc, 'layout kept');
      assert.equal(d.version, 1, 'no version bump');
    }
    assert.equal((await ReportDesign.findById(d1.id).lean()).updatedAt.getTime(), beforeD1.updatedAt.getTime());
    assert.equal((await getD(U.OWNER_A, d1.id)).body.design.orgTemplate, null);
    assert.equal(String((await ReportDesign.findById(keep.id).lean()).orgTemplateId), other.id);

    const audit = audits.find((a) => a.action === 'report.template_delete');
    assert.deepStrictEqual(audit.meta, { name: 'Agency Monthly', unlinked: 2 });
    assert.deepStrictEqual((await deleteT(U.OWNER_A, t.id)).body, GONE, 'repeat is 404');
  });
});

// ─── Designs from a template ─────────────────────────────────────

describe('POST report-designs with orgTemplateId', () => {
  it('201: the server copies the template doc and starter (client doc and templateKey ignored) and links the design', async () => {
    const t = await makeTemplate({ baseTemplateKey: 'ai-visibility' });
    const r = await createD(U.EDITOR, { name: 'Acme AI', orgTemplateId: t.id, doc: docOf('client sent this'), templateKey: 'blank' });
    assert.equal(r.statusCode, 201);
    const d = r.body.design;
    assert.deepStrictEqual(d.doc, t.doc);
    assert.equal(d.templateKey, 'ai-visibility');
    assert.equal(d.name, 'Acme AI');
    assert.equal(d.isDefault, false);
    assert.equal(d.version, 1);
    assert.deepStrictEqual(d.orgTemplate, { id: t.id, docVersion: 1, localEdits: false });
    const stored = await ReportDesign.findById(d.id).lean();
    assert.equal(stored.orgTemplateDocSig, sha1(stored.doc));
    assert.equal(stored.applyId, null);
    const audit = audits.find((a) => a.action === 'report.design_create');
    assert.deepStrictEqual(audit.meta, { name: 'Acme AI', templateKey: 'ai-visibility', orgTemplateId: t.id });
  });

  it('400 for a malformed orgTemplateId, 404 template_gone for a missing one, 403 for a viewer, 422 at the design cap', async () => {
    const t = await makeTemplate();
    for (const orgTemplateId of ['abc', 5, '']) {
      const r = await createD(U.OWNER_A, { name: 'X', orgTemplateId });
      assert.equal(r.statusCode, 400, String(orgTemplateId));
      assert.equal(r.body.error, 'Unknown template');
    }
    assert.deepStrictEqual((await createD(U.OWNER_A, { name: 'X', orgTemplateId: String(new ObjectId()) })).body, GONE);
    assert.equal((await createD(U.VIEWER, { name: 'X', orgTemplateId: t.id })).statusCode, 403);
    const doc = reportDesignService.emptyDoc();
    await ReportDesign.insertMany(Array.from({ length: SPEC.limits.maxDesignsPerWorkspace }, (_, i) => ({ workspaceId: WS.A1._id, name: `D${i}`, doc })));
    const full = await createD(U.OWNER_A, { name: 'Over', orgTemplateId: t.id });
    assert.equal(full.statusCode, 422);
    assert.equal(full.body.code, 'design_limit');
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS.A1._id }), SPEC.limits.maxDesignsPerWorkspace);
  });

  it('serialize: localEdits follows the stored doc (get and list), unlinked designs say null, duplicates stay linked without the applyId', async () => {
    const t = await makeTemplate();
    const plain = (await createD(U.OWNER_A, { name: 'Plain', doc: docOf() })).body.design;
    const d = (await createD(U.OWNER_A, { name: 'Linked', orgTemplateId: t.id })).body.design;

    let list = (await listD(U.OWNER_A)).body.designs;
    assert.equal(list.find((x) => x.id === plain.id).orgTemplate, null);
    assert.deepStrictEqual(list.find((x) => x.id === d.id).orgTemplate, { id: t.id, docVersion: 1, localEdits: false });

    await patchD(U.OWNER_A, d.id, { version: 1, doc: docOf('Edited for Acme') });
    assert.equal((await getD(U.OWNER_A, d.id)).body.design.orgTemplate.localEdits, true);
    list = (await listD(U.OWNER_A)).body.designs;
    assert.equal(list.find((x) => x.id === d.id).orgTemplate.localEdits, true);
    // A rename alone is not a layout edit.
    await patchD(U.OWNER_A, d.id, { version: 2, doc: docOf() });
    await patchD(U.OWNER_A, d.id, { version: 3, name: 'Renamed' });
    assert.equal((await getD(U.OWNER_A, d.id)).body.design.orgTemplate.localEdits, false, 'edited back to the template doc');

    await ReportDesign.updateOne({ _id: d.id }, { $set: { applyId: 'bulk-apply-xyz' } });
    const copy = (await dupD(U.OWNER_A, d.id)).body.design;
    assert.deepStrictEqual(copy.orgTemplate, { id: t.id, docVersion: 1, localEdits: false });
    assert.equal((await ReportDesign.findById(copy.id).lean()).applyId, null, 'a copy never inherits the applyId');
    assert.equal((await getT(U.OWNER_A, t.id)).body.template.usedIn, 1, 'the copy is in the same workspace');
    await createD(U.OWNER_A, { name: 'Linked in Globex', orgTemplateId: t.id }, WS.A2);
    assert.equal((await getT(U.OWNER_A, t.id)).body.template.usedIn, 2);
  });

  it('hasLocalEdits: a linked design without a signature counts as edited', () => {
    const doc = reportDesignService.emptyDoc();
    assert.equal(reportDesignService.hasLocalEdits({ doc, orgTemplateDocSig: null }), true);
    assert.equal(reportDesignService.hasLocalEdits({ doc, orgTemplateDocSig: reportDesignService.docSignature(doc) }), false);
    assert.equal(reportDesignService.docSignature(doc), sha1(doc));
  });

  it('a design created while its template is being deleted ends up unlinked (no pointer to a dead template)', async () => {
    const t = await makeTemplate();
    const loaded = await reportDesignService.loadOrgTemplate(ORG_A, t.id);
    await OrgReportTemplate.deleteOne({ _id: t.id }); // the delete won the race
    const d = await reportDesignService.createDesignFromOrgTemplate({
      workspaceId: WS.A1._id, organizationId: ORG_A, userId: U.OWNER_A, name: 'Late', template: loaded,
    });
    assert.equal(d.orgTemplate, null);
    assert.equal((await ReportDesign.findById(d.id).lean()).orgTemplateId, null);
  });
});

// ─── Update from template ────────────────────────────────────────

describe('update-from-template', () => {
  async function linkedDesign() {
    const t = await makeTemplate();
    const d = (await createD(U.EDITOR, { name: 'Acme monthly', orgTemplateId: t.id })).body.design;
    await patchD(U.EDITOR, d.id, { version: 1, isDefault: true });
    await patchT(U.OWNER_A, t.id, { version: 1, doc: docOf('Template v2') });
    return { t, d };
  }

  it('replaces the doc with the template doc, keeps name and isDefault, resets the link, bumps the version; audited', async () => {
    const { t, d } = await linkedDesign();
    const listed = (await listD(U.EDITOR)).body.designs.find((x) => x.id === d.id);
    assert.equal(listed.orgTemplate.docVersion, 1, 'synced to v1; the template is now at v2');

    const r = await updFromT(U.EDITOR, d.id, { version: 1 });
    assert.equal(r.statusCode, 200);
    const u = r.body.design;
    assert.equal(u.doc.pages[0].blocks[0].props.text, 'Template v2');
    assert.equal(u.name, 'Acme monthly');
    assert.equal(u.isDefault, true);
    assert.equal(u.version, 2);
    assert.deepStrictEqual(u.orgTemplate, { id: t.id, docVersion: 2, localEdits: false });
    assert.equal(String(await reportDesignService.getDefaultDesignId(WS.A1._id)), d.id);
    const audit = audits.find((a) => a.action === 'report.design_update_from_template');
    assert.deepStrictEqual(audit.meta, { name: 'Acme monthly', orgTemplateId: t.id, docVersion: 2 });
  });

  it('keepLocal false discards local edits to template widgets (the default keeps them, crq wave 2)', async () => {
    const { d } = await linkedDesign();
    await patchD(U.EDITOR, d.id, { version: 1, doc: docOf('My own words') });
    assert.equal((await getD(U.EDITOR, d.id)).body.design.orgTemplate.localEdits, true);
    const preview = (await updFromT(U.EDITOR, d.id, { version: 2, dryRun: true })).body.preview;
    assert.equal(preview.localEditsKept, 1, 'by default the edited widget stays');
    const r = await updFromT(U.EDITOR, d.id, { version: 2, keepLocal: false });
    assert.equal(r.body.design.doc.pages[0].blocks[0].props.text, 'Template v2');
    assert.equal(r.body.design.orgTemplate.localEdits, false);
  });

  it('409 version_conflict on a stale version (doc untouched); 400 without a version', async () => {
    const { d } = await linkedDesign();
    await patchD(U.EDITOR, d.id, { version: 1, name: 'Other tab' });
    const r = await updFromT(U.EDITOR, d.id, { version: 1 });
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'version_conflict');
    assert.equal(r.body.version, 2);
    assert.equal((await ReportDesign.findById(d.id).lean()).doc.pages[0].blocks[0].props.text, 'Hello {{client}}');
    const bad = await updFromT(U.EDITOR, d.id, {});
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.body.error, 'version must be an integer');
  });

  it('404 template_gone when the design is not linked or its template was deleted; 404 Design not found for another workspace', async () => {
    const { t, d } = await linkedDesign();
    const plain = (await createD(U.EDITOR, { name: 'Plain', doc: docOf() })).body.design;
    assert.deepStrictEqual((await updFromT(U.EDITOR, plain.id, { version: 1 })).body, GONE);
    assert.deepStrictEqual((await updFromT(U.OWNER_A, d.id, { version: 1 }, WS.A2)).body, { error: 'Design not found' });

    await deleteT(U.OWNER_A, t.id);
    const r = await updFromT(U.EDITOR, d.id, { version: 1 });
    assert.equal(r.statusCode, 404);
    assert.deepStrictEqual(r.body, GONE);
    assert.equal((await ReportDesign.findById(d.id).lean()).version, 1, 'nothing written');
  });

  it('a template row that lost its org link (another org) is template_gone even though the design still points at it', async () => {
    const { t, d } = await linkedDesign();
    await OrgReportTemplate.updateOne({ _id: t.id }, { $set: { organizationId: ORG_B } });
    assert.deepStrictEqual((await updFromT(U.EDITOR, d.id, { version: 1 })).body, GONE);
  });

  it('viewers and clients cannot update from a template', async () => {
    const { d } = await linkedDesign();
    assert.equal((await updFromT(U.VIEWER, d.id, { version: 1 })).statusCode, 403);
    assert.equal((await updFromT(U.CLIENT, d.id, { version: 1 })).statusCode, 403);
  });
});

// ─── Bulk apply ──────────────────────────────────────────────────

describe('apply to many workspaces', () => {
  const ids = (...list) => list.map((w) => String(w._id));

  it('per-item results in request order: created, locked skipped, foreign and unknown not_found; audits per workspace + one apply audit', async () => {
    const t = await makeTemplate();
    const unknown = String(new ObjectId());
    const r = await applyT(U.OWNER_A, t.id, {
      workspaceIds: [...ids(WS.A1, WS.A2, WS.A3, WS.A4, WS.B1), unknown, 'garbage', String(WS.A1._id)],
      applyId: 'apply-0001',
    });
    assert.equal(r.statusCode, 200);
    const [a1, a2, a3, a4, b1, u, g] = r.body.results;
    assert.equal(r.body.results.length, 7, 'duplicate ids are applied once');
    assert.equal(a1.status, 'created');
    assert.equal(a1.workspaceNumber, WS.A1.n);
    assert.equal(a1.workspaceName, 'Acme');
    assert.match(a1.designId, /^[0-9a-f]{24}$/);
    assert.equal(a2.status, 'created');
    assert.deepStrictEqual(a3, { workspaceId: String(WS.A3._id), workspaceNumber: WS.A3.n, workspaceName: 'Locked Co', status: 'skipped', code: 'workspace_locked' });
    assert.deepStrictEqual(a4, { workspaceId: String(WS.A4._id), workspaceNumber: WS.A4.n, workspaceName: 'Unpaid Co', status: 'skipped', code: 'workspace_locked' });
    for (const row of [b1, u, g]) {
      assert.equal(row.status, 'failed');
      assert.equal(row.code, 'not_found');
      assert.equal(row.workspaceName, null);
      assert.equal(row.workspaceNumber, null);
    }
    assert.deepStrictEqual(r.body.summary, { created: 2, skipped: 2, failed: 3 });
    assert.deepStrictEqual(Object.keys(r.body).sort(), ['results', 'summary']);

    for (const [ws, row] of [[WS.A1, a1], [WS.A2, a2]]) {
      const d = await ReportDesign.findById(row.designId).lean();
      assert.equal(String(d.workspaceId), String(ws._id));
      assert.equal(String(d.orgTemplateId), t.id);
      assert.equal(d.applyId, `${t.id}:apply-0001`, 'the stored key is scoped to the template');
      assert.equal(d.name, 'Agency Monthly', 'defaults to the template name');
      assert.equal(d.isDefault, false);
    }
    for (const ws of [WS.A3, WS.A4, WS.B1]) assert.equal(await ReportDesign.countDocuments({ workspaceId: ws._id }), 0);

    assert.deepStrictEqual(
      records.map((x) => [x.action, String(x.workspaceId), x.meta]),
      [
        ['report.design_create', String(WS.A1._id), { name: 'Agency Monthly', orgTemplateId: t.id, bulk: true }],
        ['report.design_create', String(WS.A2._id), { name: 'Agency Monthly', orgTemplateId: t.id, bulk: true }],
      ]
    );
    assert.ok(records.every((x) => String(x.organizationId) === String(ORG_A) && x.resourceId));
    const applyAudit = audits.find((a) => a.action === 'report.template_apply');
    assert.deepStrictEqual(applyAudit.meta, { name: 'Agency Monthly', applyId: 'apply-0001', created: 2, skipped: 2, failed: 3 });
    assert.equal(applyAudit.resourceId, t.id);
  });

  it('idempotent by applyId: a retry answers the same designs and creates nothing (even at the design cap)', async () => {
    const t = await makeTemplate();
    const body = { workspaceIds: ids(WS.A1, WS.A2), applyId: 'retry-same-id', name: 'Monthly pack' };
    const first = await applyT(U.OWNER_A, t.id, body);
    assert.deepStrictEqual(first.body.summary, { created: 2, skipped: 0, failed: 0 });
    records = [];
    // Fill A1 up to the cap: a replay must still answer created (it creates nothing).
    const doc = reportDesignService.emptyDoc();
    await ReportDesign.insertMany(Array.from({ length: SPEC.limits.maxDesignsPerWorkspace - 1 }, (_, i) => ({ workspaceId: WS.A1._id, name: `F${i}`, doc })));

    const again = await applyT(U.OWNER_A, t.id, body);
    assert.deepStrictEqual(again.body, first.body, 'same answer');
    assert.equal(await ReportDesign.countDocuments({ applyId: `${t.id}:retry-same-id` }), 2);
    assert.equal(records.length, 0, 'no second design_create audit');
    assert.equal((await ReportDesign.findById(first.body.results[0].designId).lean()).name, 'Monthly pack');
  });

  it('a concurrent double submit (same applyId) creates exactly one design per workspace; both answers agree', async () => {
    const t = await makeTemplate();
    const body = { workspaceIds: ids(WS.A1, WS.A2), applyId: 'double-click-1' };
    const [x, y] = await Promise.all([applyT(U.OWNER_A, t.id, body), applyT(U.OWNER_A, t.id, body)]);
    for (const ws of [WS.A1, WS.A2]) {
      assert.equal(await ReportDesign.countDocuments({ workspaceId: ws._id }), 1, `one design in ${ws.n}`);
    }
    assert.deepStrictEqual(x.body.summary, { created: 2, skipped: 0, failed: 0 });
    assert.deepStrictEqual(y.body.summary, { created: 2, skipped: 0, failed: 0 });
    assert.deepStrictEqual(x.body.results.map((r) => r.designId), y.body.results.map((r) => r.designId));
    assert.equal(records.filter((rec) => rec.action === 'report.design_create').length, 2, 'audited once per real insert');
  });

  it('the partial unique index rejects a second design with the same applyId in a workspace', async () => {
    const doc = reportDesignService.emptyDoc();
    await ReportDesign.create({ workspaceId: WS.A1._id, name: 'one', doc, applyId: 'idx-1' });
    await assert.rejects(ReportDesign.create({ workspaceId: WS.A1._id, name: 'two', doc, applyId: 'idx-1' }), (e) => e.code === 11000);
    // Same applyId in another workspace, and any number of nulls, are fine.
    await ReportDesign.create({ workspaceId: WS.A2._id, name: 'three', doc, applyId: 'idx-1' });
    await ReportDesign.insertMany([{ workspaceId: WS.A1._id, name: 'n1', doc }, { workspaceId: WS.A1._id, name: 'n2', doc }]);
  });

  it('skipIfLinked (default true) skips workspaces that already have this template; false creates another', async () => {
    const t = await makeTemplate();
    const existing = (await createD(U.OWNER_A, { name: 'Mine', orgTemplateId: t.id }, WS.A1)).body.design;
    const r = await applyT(U.OWNER_A, t.id, { workspaceIds: ids(WS.A1, WS.A2), applyId: 'skip-linked-1' });
    assert.deepStrictEqual(r.body.results[0], {
      workspaceId: String(WS.A1._id), workspaceNumber: WS.A1.n, workspaceName: 'Acme', status: 'skipped', code: 'already_applied', designId: existing.id,
    });
    assert.equal(r.body.results[1].status, 'created');

    const forced = await applyT(U.OWNER_A, t.id, { workspaceIds: ids(WS.A1), applyId: 'skip-linked-2', skipIfLinked: false });
    assert.equal(forced.body.results[0].status, 'created');
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS.A1._id, orgTemplateId: t.id }), 2);
  });

  it('setDefault makes each created design the monthly email design (clearing the old default), audited on each workspace', async () => {
    const t = await makeTemplate();
    const old = (await createD(U.OWNER_A, { name: 'Old default', doc: docOf() }, WS.A1)).body.design;
    await patchD(U.OWNER_A, old.id, { version: 1, isDefault: true });
    const r = await applyT(U.OWNER_A, t.id, { workspaceIds: ids(WS.A1, WS.A2), applyId: 'set-default-1', setDefault: true });
    for (const [ws, row] of [[WS.A1, r.body.results[0]], [WS.A2, r.body.results[1]]]) {
      assert.equal(String(await reportDesignService.getDefaultDesignId(ws._id)), row.designId);
    }
    assert.equal((await ReportDesign.findById(old.id).lean()).isDefault, false);
    assert.equal(audits.find((a) => a.action === 'report.template_apply').meta.setDefault, true);

    // The switch is in each client's own log, as the single-report PATCH writes it.
    const updates = records.filter((x) => x.action === 'report.design_update');
    const meta = { name: 'Agency Monthly', isDefault: true, orgTemplateId: t.id, applyId: 'set-default-1', bulk: true };
    assert.deepStrictEqual(
      updates.map((x) => [String(x.workspaceId), x.resourceId, x.meta]),
      [
        [String(WS.A1._id), r.body.results[0].designId, meta],
        [String(WS.A2._id), r.body.results[1].designId, meta],
      ]
    );
    assert.ok(updates.every((x) => String(x.organizationId) === String(ORG_A) && !x.dedupeMinutes));
  });

  it('a retry that switches the monthly design audits the switch; a retry that changes nothing writes no audit', async () => {
    const t = await makeTemplate();
    const body = { workspaceIds: ids(WS.A1, WS.A2), applyId: 'default-later-1' };
    const first = await applyT(U.OWNER_A, t.id, body);
    assert.ok(!records.some((x) => x.action === 'report.design_update'), 'no switch, no design_update');
    records = [];

    const again = await applyT(U.OWNER_A, t.id, { ...body, setDefault: true });
    assert.deepStrictEqual(again.body.results.map((x) => x.designId), first.body.results.map((x) => x.designId));
    assert.deepStrictEqual(
      records.map((x) => [x.action, String(x.workspaceId), x.resourceId, x.meta.isDefault]),
      [
        ['report.design_update', String(WS.A1._id), first.body.results[0].designId, true],
        ['report.design_update', String(WS.A2._id), first.body.results[1].designId, true],
      ]
    );
    for (const [ws, row] of [[WS.A1, first.body.results[0]], [WS.A2, first.body.results[1]]]) {
      assert.equal(String(await reportDesignService.getDefaultDesignId(ws._id)), row.designId);
    }
    records = [];
    await applyT(U.OWNER_A, t.id, { ...body, setDefault: true });
    assert.deepStrictEqual(records, [], 'already the monthly design: nothing to audit');
  });

  it('the same applyId for another template is a new apply: that template is added and set, the first one is left alone', async () => {
    const t1 = await makeTemplate({ name: 'First' });
    const t2 = await makeTemplate({ name: 'Second', doc: docOf('Second layout for {{client}}') });
    const targets = ids(WS.A1, WS.A2);
    const first = await applyT(U.OWNER_A, t1.id, { workspaceIds: targets, applyId: 'reused-0001' });
    assert.deepStrictEqual(first.body.summary, { created: 2, skipped: 0, failed: 0 });
    records = [];

    const second = await applyT(U.OWNER_A, t2.id, { workspaceIds: targets, applyId: 'reused-0001', setDefault: true });
    assert.deepStrictEqual(second.body.summary, { created: 2, skipped: 0, failed: 0 });
    for (const [i, ws] of [WS.A1, WS.A2].entries()) {
      const row = second.body.results[i];
      const firstId = first.body.results[i].designId;
      assert.equal(row.status, 'created');
      assert.notEqual(row.designId, firstId, 'a new design, not the first template one');
      assert.equal(String((await ReportDesign.findById(row.designId).lean()).orgTemplateId), t2.id);
      assert.equal(String(await reportDesignService.getDefaultDesignId(ws._id)), row.designId);
      assert.equal((await ReportDesign.findById(firstId).lean()).isDefault, false, 'the first template design is not the monthly design');
      assert.equal(await ReportDesign.countDocuments({ workspaceId: ws._id }), 2);
    }
    assert.equal(records.filter((x) => x.action === 'report.design_create').length, 2);

    // Each template's own retry is still a replay.
    assert.deepStrictEqual((await applyT(U.OWNER_A, t1.id, { workspaceIds: targets, applyId: 'reused-0001' })).body, first.body);
    assert.deepStrictEqual(
      (await applyT(U.OWNER_A, t2.id, { workspaceIds: targets, applyId: 'reused-0001', setDefault: true })).body,
      second.body
    );
    assert.equal(await ReportDesign.countDocuments({}), 4);
  });

  it('a failed monthly-design switch after the insert keeps the row created (default_not_set) and audited; a retry answers the same single design', async () => {
    const t = await makeTemplate();
    const old = (await createD(U.OWNER_A, { name: 'Old default', doc: docOf() }, WS.A1)).body.design;
    await patchD(U.OWNER_A, old.id, { version: 1, isDefault: true });
    records = [];
    reportDesignService.setDefault = async () => {
      throw new Error('boom: write conflict');
    };
    const body = { workspaceIds: ids(WS.A1), applyId: 'default-fails-1', setDefault: true };
    const realError = console.error;
    const logged = [];
    console.error = (...a) => logged.push(a.join(' '));
    let first;
    let again;
    let afterFirst;
    try {
      first = await applyT(U.OWNER_A, t.id, body);
      afterFirst = records.slice();
      again = await applyT(U.OWNER_A, t.id, body);
    } finally {
      console.error = realError;
    }

    assert.equal(first.statusCode, 200);
    assert.equal(first.body.results.length, 1);
    const [row] = first.body.results;
    assert.equal(row.status, 'created');
    assert.equal(row.code, 'default_not_set');
    assert.match(row.designId, /^[0-9a-f]{24}$/);
    assert.deepStrictEqual(first.body.summary, { created: 1, skipped: 0, failed: 0 });
    assert.ok(!JSON.stringify(first.body).includes('boom'), 'no internal error text in the answer');
    assert.ok(logged.some((l) => l.includes('boom')));
    assert.equal((await ReportDesign.findById(old.id).lean()).isDefault, true, 'the monthly design did not change');
    assert.deepStrictEqual(
      afterFirst.map((x) => [x.action, String(x.workspaceId), x.resourceId]),
      [['report.design_create', String(WS.A1._id), row.designId]],
      'the design is audited; no switch is'
    );

    // The retry: one row for the workspace, the same design, nothing new.
    assert.deepStrictEqual(again.body, first.body);
    assert.equal(records.length, afterFirst.length, 'no second design_create');
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS.A1._id, orgTemplateId: t.id }), 1);

    // Once the write works again, the same retry switches it.
    reportDesignService.setDefault = real.setDefault;
    records = [];
    const fixed = await applyT(U.OWNER_A, t.id, body);
    assert.deepStrictEqual(fixed.body.results.map((x) => [x.status, x.code, x.designId]), [['created', undefined, row.designId]]);
    assert.equal(String(await reportDesignService.getDefaultDesignId(WS.A1._id)), row.designId);
    assert.deepStrictEqual(records.map((x) => x.action), ['report.design_update']);
  });

  it('a concurrent double submit whose monthly-design switch fails still answers one created row per workspace', async () => {
    const t = await makeTemplate();
    reportDesignService.setDefault = async () => {
      throw new Error('boom: write conflict');
    };
    const body = { workspaceIds: ids(WS.A1, WS.A2), applyId: 'double-default-1', setDefault: true };
    const realError = console.error;
    console.error = () => {};
    let x;
    let y;
    try {
      [x, y] = await Promise.all([applyT(U.OWNER_A, t.id, body), applyT(U.OWNER_A, t.id, body)]);
    } finally {
      console.error = realError;
    }
    for (const r of [x, y]) {
      assert.deepStrictEqual(r.body.results.map((row) => [row.workspaceId, row.status, row.code]), [
        [String(WS.A1._id), 'created', 'default_not_set'],
        [String(WS.A2._id), 'created', 'default_not_set'],
      ]);
      assert.deepStrictEqual(r.body.summary, { created: 2, skipped: 0, failed: 0 });
    }
    assert.deepStrictEqual(x.body.results.map((r) => r.designId), y.body.results.map((r) => r.designId));
    assert.equal(records.filter((rec) => rec.action === 'report.design_create').length, 2, 'audited once per real insert');
  });

  // Regression review (finding 13): setDefault is two writes (clear the old
  // monthly design, then set the new one). A failure between them must not
  // leave the workspace without a monthly design while the row says nothing
  // changed.
  describe('a monthly-design switch that fails half way', () => {
    /** Old default in A1, then apply with setDefault; console.error captured. */
    async function applyWithOldDefault(applyId) {
      const t = await makeTemplate();
      const old = (await createD(U.OWNER_A, { name: 'Old default', doc: docOf() }, WS.A1)).body.design;
      await patchD(U.OWNER_A, old.id, { version: 1, isDefault: true });
      records = [];
      const body = { workspaceIds: ids(WS.A1), applyId, setDefault: true };
      return { t, old, body };
    }
    async function quietly(fn) {
      const realError = console.error;
      const logged = [];
      console.error = (...a) => logged.push(a.join(' '));
      try {
        return { out: await fn(), logged };
      } finally {
        console.error = realError;
      }
    }
    /** Make "set isDefault true" fail for the designs `fails` says. */
    function failSet(fails, { afterWrite = false } = {}) {
      const tried = [];
      ReportDesign.updateOne = function (filter, update, ...rest) {
        if (update && update.$set && update.$set.isDefault === true) {
          const id = String(filter._id);
          tried.push(id);
          if (fails(id)) {
            if (afterWrite) {
              return real.designUpdateOne.call(this, filter, update, ...rest).then(() => {
                throw new Error('boom: socket closed after the write');
              });
            }
            return Promise.reject(new Error('boom: primary stepped down'));
          }
        }
        return real.designUpdateOne.call(this, filter, update, ...rest);
      };
      return tried;
    }

    it('the old monthly design is put back and the row says default_not_set; the retry switches it', async () => {
      const { t, old, body } = await applyWithOldDefault('half-way-1');
      const tried = failSet((id) => id !== old.id);
      const { out: first, logged } = await quietly(() => applyT(U.OWNER_A, t.id, body));

      const [row] = first.body.results;
      assert.deepStrictEqual([row.status, row.code], ['created', 'default_not_set']);
      assert.deepStrictEqual(tried, [row.designId, old.id], 'the new design was tried, then the old one put back');
      assert.equal(String(await reportDesignService.getDefaultDesignId(WS.A1._id)), old.id, 'the monthly email keeps its design');
      assert.equal((await ReportDesign.findById(old.id).lean()).isDefault, true);
      assert.equal((await ReportDesign.findById(row.designId).lean()).isDefault, false);
      assert.deepStrictEqual(records.map((x) => x.action), ['report.design_create'], 'no switch is audited');
      assert.ok(logged.some((l) => l.includes('boom')));
      assert.ok(!JSON.stringify(first.body).includes('boom'));

      // Try again (same applyId) once the write works: the same design is set.
      ReportDesign.updateOne = real.designUpdateOne;
      records = [];
      const again = await applyT(U.OWNER_A, t.id, body);
      assert.deepStrictEqual(again.body.results.map((x) => [x.status, x.code, x.designId]), [['created', undefined, row.designId]]);
      assert.equal(String(await reportDesignService.getDefaultDesignId(WS.A1._id)), row.designId);
      assert.deepStrictEqual(records.map((x) => x.action), ['report.design_update']);
      assert.equal(await ReportDesign.countDocuments({ workspaceId: WS.A1._id, orgTemplateId: t.id }), 1);
    });

    it('when the old monthly design cannot be put back, the row says default_cleared (never "unchanged")', async () => {
      const { t, old, body } = await applyWithOldDefault('half-way-2');
      failSet(() => true);
      const { out: first, logged } = await quietly(() => applyT(U.OWNER_A, t.id, body));

      const [row] = first.body.results;
      assert.deepStrictEqual([row.status, row.code], ['created', 'default_cleared']);
      assert.deepStrictEqual(first.body.summary, { created: 1, skipped: 0, failed: 0 });
      assert.equal(await reportDesignService.getDefaultDesignId(WS.A1._id), null, 'the workspace really has no monthly design now');
      assert.equal((await ReportDesign.findById(old.id).lean()).isDefault, false);
      assert.deepStrictEqual(records.map((x) => x.action), ['report.design_create']);
      assert.ok(logged.some((l) => l.includes(old.id)), 'the log names the design that lost the monthly email');

      ReportDesign.updateOne = real.designUpdateOne;
      records = [];
      const again = await applyT(U.OWNER_A, t.id, body);
      assert.deepStrictEqual(again.body.results.map((x) => [x.status, x.code, x.designId]), [['created', undefined, row.designId]]);
      assert.equal(String(await reportDesignService.getDefaultDesignId(WS.A1._id)), row.designId);
      assert.deepStrictEqual(records.map((x) => x.action), ['report.design_update']);
    });

    it('a switch whose write landed before the error is a switch: no code, and it is audited', async () => {
      const { t, old, body } = await applyWithOldDefault('half-way-3');
      failSet((id) => id !== old.id, { afterWrite: true });
      const { out: first } = await quietly(() => applyT(U.OWNER_A, t.id, body));
      const [row] = first.body.results;
      assert.deepStrictEqual([row.status, row.code], ['created', undefined]);
      assert.equal(String(await reportDesignService.getDefaultDesignId(WS.A1._id)), row.designId);
      assert.deepStrictEqual(records.map((x) => [x.action, x.resourceId]), [
        ['report.design_create', row.designId],
        ['report.design_update', row.designId],
      ]);
    });

    it('no monthly design before and none after: default_not_set (nothing was lost)', async () => {
      const t = await makeTemplate();
      failSet(() => true);
      const body = { workspaceIds: ids(WS.A1), applyId: 'half-way-4', setDefault: true };
      const { out } = await quietly(() => applyT(U.OWNER_A, t.id, body));
      assert.deepStrictEqual(out.body.results.map((x) => [x.status, x.code]), [['created', 'default_not_set']]);
      assert.equal(await reportDesignService.getDefaultDesignId(WS.A1._id), null);
    });

    it('the current monthly design cannot be read: nothing is written and the row says default_not_set', async () => {
      const { t, old, body } = await applyWithOldDefault('half-way-5');
      let switches = 0;
      reportDesignService.setDefault = async (...a) => {
        switches += 1;
        return real.setDefault(...a);
      };
      reportDesignService.getDefaultDesignId = async () => {
        throw new Error('boom: read timed out');
      };
      const { out } = await quietly(() => applyT(U.OWNER_A, t.id, body));
      reportDesignService.getDefaultDesignId = real.getDefaultDesignId;
      assert.deepStrictEqual(out.body.results.map((x) => [x.status, x.code]), [['created', 'default_not_set']]);
      assert.equal(switches, 0, 'no write without knowing what to put back');
      assert.equal(String(await reportDesignService.getDefaultDesignId(WS.A1._id)), old.id);
    });
  });

  it('respects the design cap: a full workspace fails design_limit while the others are created', async () => {
    const t = await makeTemplate();
    const doc = reportDesignService.emptyDoc();
    await ReportDesign.insertMany(Array.from({ length: SPEC.limits.maxDesignsPerWorkspace }, (_, i) => ({ workspaceId: WS.A2._id, name: `F${i}`, doc })));
    const r = await applyT(U.OWNER_A, t.id, { workspaceIds: ids(WS.A2, WS.A1), applyId: 'cap-apply-1' });
    assert.equal(r.statusCode, 200);
    assert.deepStrictEqual(r.body.results.map((x) => [x.status, x.code]), [['failed', 'design_limit'], ['created', undefined]]);
    assert.deepStrictEqual(r.body.summary, { created: 1, skipped: 0, failed: 1 });
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS.A2._id }), SPEC.limits.maxDesignsPerWorkspace);
  });

  it('an unexpected error in one workspace fails that row only (never a 500 for the batch)', async () => {
    const t = await makeTemplate();
    reportDesignService.createDesignFromOrgTemplate = async (args) => {
      if (String(args.workspaceId) === String(WS.A1._id)) throw new Error('boom: socket closed');
      return real.createFromTemplate(args);
    };
    const realError = console.error;
    const logged = [];
    console.error = (...a) => logged.push(a.join(' '));
    try {
      const r = await applyT(U.OWNER_A, t.id, { workspaceIds: ids(WS.A1, WS.A2), applyId: 'partial-fail-1' });
      assert.equal(r.statusCode, 200);
      assert.deepStrictEqual(r.body.results.map((x) => [x.status, x.code]), [['failed', 'error'], ['created', undefined]]);
      assert.deepStrictEqual(r.body.summary, { created: 1, skipped: 0, failed: 1 });
      assert.ok(!JSON.stringify(r.body).includes('boom'), 'no internal error text in the answer');
    } finally {
      console.error = realError;
    }
    assert.ok(logged.some((l) => l.includes('boom')));
  });

  it('every target is re-checked with the caller role: a scoped editor creates where they edit and is no_access elsewhere', async () => {
    const t = await makeTemplate();
    const r = await applyT(U.EDITOR_SCOPED, t.id, { workspaceIds: ids(WS.A1, WS.A2, WS.A3), applyId: 'scoped-editor-1' });
    assert.equal(r.statusCode, 200);
    const [a1, a2, a3] = r.body.results;
    assert.equal(a1.status, 'created');
    // A2: a viewer grant. Visible to them, but no access to create.
    assert.deepStrictEqual(a2, { workspaceId: String(WS.A2._id), workspaceNumber: WS.A2.n, workspaceName: 'Globex', status: 'skipped', code: 'no_access' });
    // A3: no grant at all. Same code, and the workspace stays anonymous (and its lock state hidden).
    assert.deepStrictEqual(a3, { workspaceId: String(WS.A3._id), workspaceNumber: null, workspaceName: null, status: 'skipped', code: 'no_access' });
    assert.equal(await ReportDesign.countDocuments({ workspaceId: WS.A2._id }), 0);

    // A scoped admin (admin grant on A1 only): A1 already has a design from this template.
    const scopedAdmin = await applyT(U.ADMIN_SCOPED, t.id, { workspaceIds: ids(WS.A1, WS.A2), applyId: 'scoped-admin-1' });
    assert.deepStrictEqual(scopedAdmin.body.results.map((x) => [x.status, x.code]), [['skipped', 'already_applied'], ['skipped', 'no_access']]);
    const forced = await applyT(U.ADMIN_SCOPED, t.id, { workspaceIds: ids(WS.A1, WS.A2), applyId: 'scoped-admin-2', skipIfLinked: false });
    assert.deepStrictEqual(forced.body.results.map((x) => [x.status, x.code]), [['created', undefined], ['skipped', 'no_access']]);
  });

  it('viewers and clients cannot apply (route gate)', async () => {
    const t = await makeTemplate();
    for (const user of [U.VIEWER, U.CLIENT, U.OUTSIDER]) {
      const r = await applyT(user, t.id, { workspaceIds: ids(WS.A1), applyId: 'viewer-apply-1' });
      assert.equal(r.statusCode, 403);
    }
    assert.equal(await ReportDesign.countDocuments({}), 0);
  });

  it('400 for a bad body; 404 template_gone for a missing template', async () => {
    const t = await makeTemplate();
    const bad = [
      [{ applyId: 'valid-apply-1' }, 'workspaceIds must be a list of workspace ids'],
      [{ workspaceIds: 'x', applyId: 'valid-apply-1' }, 'workspaceIds must be a list of workspace ids'],
      [{ workspaceIds: [5], applyId: 'valid-apply-1' }, 'workspaceIds must be a list of workspace ids'],
      [{ workspaceIds: [], applyId: 'valid-apply-1' }, 'Choose 1 to 100 workspaces'],
      [{ workspaceIds: Array.from({ length: 101 }, () => String(new ObjectId())), applyId: 'valid-apply-1' }, 'Choose 1 to 100 workspaces'],
      [{ workspaceIds: ids(WS.A1) }, 'applyId is required'],
      [{ workspaceIds: ids(WS.A1), applyId: 'short' }, 'applyId is required'],
      [{ workspaceIds: ids(WS.A1), applyId: 'has spaces in it' }, 'applyId is required'],
      [{ workspaceIds: ids(WS.A1), applyId: 'valid-apply-1', name: '  ' }, `Name must be 1 to ${SPEC.limits.nameMax} characters`],
      [{ workspaceIds: ids(WS.A1), applyId: 'valid-apply-1', setDefault: 'yes' }, 'setDefault must be true or false'],
      [{ workspaceIds: ids(WS.A1), applyId: 'valid-apply-1', skipIfLinked: 1 }, 'skipIfLinked must be true or false'],
    ];
    for (const [body, error] of bad) {
      const r = await applyT(U.OWNER_A, t.id, body);
      assert.equal(r.statusCode, 400, JSON.stringify(body).slice(0, 80));
      assert.equal(r.body.error, error);
    }
    const ok100 = await applyT(U.OWNER_A, t.id, { workspaceIds: [...ids(WS.A1), ...Array.from({ length: 99 }, () => String(new ObjectId()))], applyId: 'hundred-1' });
    assert.equal(ok100.statusCode, 200, '100 is allowed');
    assert.deepStrictEqual(ok100.body.summary, { created: 1, skipped: 0, failed: 99 });
    assert.deepStrictEqual((await applyT(U.OWNER_A, new ObjectId(), { workspaceIds: ids(WS.A1), applyId: 'missing-tpl-1' })).body, GONE);
  });
});

// ─── Rate limit (real express) ───────────────────────────────────

describe('apply rate limit', () => {
  it('10 applies a minute per user, then 429 with Retry-After; other users keep their own bucket', async () => {
    const layer = layerFor('post', APPLY);
    const limiter = layer.route.stack[0].handle;
    assert.equal(typeof limiter.resetKey, 'function', 'the first handler is the rate limiter');
    const app = express();
    app.use((req, _res, next) => {
      req.user = { userId: req.headers['x-user'] };
      next();
    });
    app.post('/apply', limiter, (_req, res) => res.json({ ok: true }));
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    const url = `http://127.0.0.1:${server.address().port}/apply`;
    const realLog = console.log;
    const realWarn = console.warn;
    console.log = () => {};
    console.warn = () => {};
    try {
      const post = (user) => fetch(url, { method: 'POST', headers: { 'x-user': user } });
      for (let i = 0; i < 10; i += 1) assert.equal((await post('rate-user-1')).status, 200, `call ${i + 1}`);
      const limited = await post('rate-user-1');
      assert.equal(limited.status, 429);
      assert.ok(Number(limited.headers.get('retry-after')) > 0);
      assert.equal((await limited.json()).error, 'rate_limited');
      assert.equal((await post('rate-user-2')).status, 200, 'per user, not global');
    } finally {
      console.log = realLog;
      console.warn = realWarn;
      await limiter.resetKey('rate-user-1');
      await limiter.resetKey('rate-user-2');
      await new Promise((r) => server.close(r));
    }
  });
});

// ─── Org deletion paths ──────────────────────────────────────────

describe('org deletion removes templates', () => {
  it('organizationController.deleteOrganization deletes the org templates only', async () => {
    const organizationController = require('../src/controllers/organizationController');
    const lonely = await Organization.create({ name: 'Empty Agency', slug: 'empty-agency', ownerId: U.OWNER_A });
    const doc = reportDesignService.emptyDoc();
    await OrgReportTemplate.insertMany([
      { organizationId: lonely._id, name: 'gone', doc, docSig: sha1(doc) },
      { organizationId: ORG_B, name: 'stays', doc, docSig: sha1(doc) },
    ]);
    const res = mkRes();
    await organizationController.deleteOrganization({ params: { orgId: String(lonely._id) }, user: { userId: String(U.OWNER_A) }, ip: '127.0.0.1' }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(await OrgReportTemplate.countDocuments({ organizationId: lonely._id }), 0);
    assert.equal(await OrgReportTemplate.countDocuments({ organizationId: ORG_B }), 1);
  });

  it('adminController.adminDeleteOrganization cascades to the org templates', async () => {
    const adminController = require('../src/controllers/adminController');
    const adminAudit = require('../src/services/adminAuditService');
    const realAdminAudit = adminAudit.fromReq;
    adminAudit.fromReq = () => {};
    const realLog = console.log;
    console.log = () => {};
    try {
      const doc = reportDesignService.emptyDoc();
      await OrgReportTemplate.insertMany([
        { organizationId: ORG_A, name: 'gone', doc, docSig: sha1(doc) },
        { organizationId: ORG_B, name: 'stays', doc, docSig: sha1(doc) },
      ]);
      const res = mkRes();
      await adminController.adminDeleteOrganization({ params: { orgId: String(ORG_A) }, user: { userId: 'admin', email: 'ops@x.test' } }, res);
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    } finally {
      adminAudit.fromReq = realAdminAudit;
      console.log = realLog;
    }
    assert.equal(await OrgReportTemplate.countDocuments({ organizationId: ORG_A }), 0);
    assert.equal(await OrgReportTemplate.countDocuments({ organizationId: ORG_B }), 1);
  });
});

// ─── Route wiring ────────────────────────────────────────────────

describe('route wiring', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'workspaceRoutes.js'), 'utf8');
  const routeLine = (method, p) => src.split('\n').find((l) => l.startsWith(`router.${method}('/:workspaceNumber${p}',`));

  it('every template route is gated by rwr + analysis:use, free (no rc / rf); apply has its own limiter of 10', () => {
    const expected = [
      ['get', T, 'listTemplates', ''],
      ['post', T, 'createTemplate', ''],
      ['get', T1, 'getTemplate', ''],
      ['patch', T1, 'updateTemplate', ''],
      ['delete', T1, 'deleteTemplate', ''],
      ['post', APPLY, 'applyTemplate', 'applyTemplateLimiter, '],
    ];
    for (const [method, p, handler, prefix] of expected) {
      const line = routeLine(method, p);
      assert.ok(line, `missing route ${method.toUpperCase()} ${p}`);
      assert.ok(line.includes(`'/:workspaceNumber${p}', ${prefix}rwr, rp('analysis', 'use'), orgReportTemplateController.${handler})`), `${method} ${p} gate`);
      assert.ok(!/\brc\(|\brf\(/.test(line), `${method} ${p} must stay free`);
    }
    assert.ok(/const applyTemplateLimiter = perUserLimiter\(10\);/.test(src));
  });

  it('update-from-template is gated like the other design writes', () => {
    const line = routeLine('post', '/report-designs/:designId/update-from-template');
    assert.ok(line && line.includes("rwr, rp('analysis', 'use'), reportDesignController.updateFromTemplate)"));
  });
});
