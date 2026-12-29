/**
 * Report Builder designs (feat/report-builder). A design is a canvas layout;
 * the numbers come from the monthly ReportSnapshot, so every route is free.
 *
 * Workspace-scoped (after resolveWorkspaceWithRole + requirePermission):
 *   GET    /:workspaceNumber/report-designs                       analysis:read
 *   POST   /:workspaceNumber/report-designs                       analysis:use
 *   GET    /:workspaceNumber/report-designs/:designId             analysis:read
 *   PATCH  /:workspaceNumber/report-designs/:designId             analysis:use
 *   DELETE /:workspaceNumber/report-designs/:designId             analysis:use
 *   POST   /:workspaceNumber/report-designs/:designId/duplicate   analysis:use
 *   POST   /:workspaceNumber/report-designs/:designId/update-from-template   analysis:use
 *
 * Agency templates (v2): POST also accepts { name, orgTemplateId } (doc
 * copied from the template server-side), and update-from-template { version }
 * replaces a linked design's doc with its template's current doc (404
 * { code: 'template_gone' } when the template is gone or in another org).
 * Every design carries orgTemplate: { id, docVersion, localEdits? } | null.
 *
 * Responses: list { designs: ReportDesignSummary[] } (no docs); every other
 * success { design } (with its doc), DELETE { success: true }.
 * Errors { error, code? }: 400 invalid body, 404 not in this workspace,
 * 409 { error, code: 'version_conflict', version } stale PATCH, 413 doc too
 * large, 422 design cap reached.
 *
 * Client Reports QA pass (crq, 2026-12-16):
 *   PUT    /:workspaceNumber/report-designs/:designId/notes/:period         analysis:use
 *          { text } -> { note: { period, text, sync }, report? }
 *   POST   /:workspaceNumber/report-designs/:designId/publish               members:manage
 *          { version, period } -> { design, published }
 *   POST   /:workspaceNumber/report-designs/:designId/undo-template-update  analysis:use
 *          { version } -> { design } | 409 undo_unavailable
 * PATCH also takes { noteSync } (flag-only like isDefault); isDefault true
 * answers 403 { code: 'plan_required' } when the workspace cannot send
 * monthly emails. update-from-template takes { keepLocal?, dryRun? }; a dry
 * run answers { preview } and writes nothing.
 *
 * Wave 2:
 *   PUT notes takes { sync? }: the mode the note was typed in; when the
 *     design's mode differs, 409 { code: 'note_mode_changed', error, sync }.
 *   DELETE of a design with a live client link or isDefault needs
 *     members:manage: 403 { code: 'needs_admin', error } otherwise.
 *   update-from-template: the preview adds localEditsKept,
 *     localEditsReplaced, conflicts, unknownEdits and resultSig; the update
 *     takes { resultSig? } (409 { code: 'template_changed' } when the doc to
 *     write is not the previewed one).
 *
 * Client Reports v3 wave 2: POST { name, orgTemplateId, params? } where
 *   params = { client?, preparedFor?, goals?: [{ metric, target }],
 *   fields?: [{ key, value, label? }] } fills the new report's params from
 *   the template's (reportDesignService.paramsFromTemplate); 400
 *   { code: 'invalid_params' } when params is not an object. Template links
 *   ignore params and recipe for localEdits.
 */

const reportDesignService = require('../services/reportDesignService');
const auditService = require('../services/auditService');
const { roleHasPermission } = require('../middleware/orgWideManage');

/**
 * The report snapshot as GET /reports/:period sends it (reportController
 * _serialize): period, generatedAt and the presented data. reportService is
 * required lazily (it requires reportDesignService).
 */
function _serializeReport(snapshot) {
  const reportService = require('../services/reportService');
  const s = snapshot && typeof snapshot.toObject === 'function' ? snapshot.toObject() : snapshot;
  // The logos of the brands and websites it names (siteIcons), read now.
  return require('../services/siteIcons').withSiteIcons({
    period: s.period,
    generatedAt: s.generatedAt,
    ...(reportService.presentReportData(s.data || {}) || {}),
  });
}

/**
 * H4: monthly emails need an eligible workspace (the GET report-email
 * `eligible` rule). Returns the 403 body when not eligible, else null.
 */
async function _monthlyEmailRefusal(workspace) {
  // Lazy: the delivery controller pulls in the whole email stack.
  const { emailEligibility, MONTHLY_EMAIL_PLAN_TEXT } = require('./reportDeliveryController');
  const e = await emailEligibility(workspace);
  if (e.eligible) return null;
  return {
    code: 'plan_required',
    // px/SPEC.md P8: monthly client emails are an Agency feature.
    error: e.ineligibleMessage || MONTHLY_EMAIL_PLAN_TEXT,
    ...(e.ineligibleReason && { reason: e.ineligibleReason }),
  };
}

/** Map a service error (err.status) to its JSON response. */
function _sendServiceError(res, err) {
  const body = { error: err.message };
  if (err.code) body.code = err.code;
  if (err.status === 409 && typeof err.version === 'number') body.version = err.version;
  // note_mode_changed: the design's note mode now (crq wave 2).
  if (err.status === 409 && typeof err.sync === 'boolean') body.sync = err.sync;
  return res.status(err.status).json(body);
}

/** Run a handler; service errors with a status map to JSON, the rest to 500. */
function _handle(label, failMessage, fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err && err.status) return _sendServiceError(res, err);
      console.error(`${label} error:`, err);
      return res.status(500).json({ error: failMessage });
    }
  };
}

// ─── LIST ────────────────────────────────────────────────────────

const listDesigns = _handle('List report designs', 'Failed to load designs', async (req, res) => {
  const designs = await reportDesignService.listDesigns(req.workspace._id);
  res.json({ designs });
});

// ─── CREATE ──────────────────────────────────────────────────────

const createDesign = _handle('Create report design', 'Failed to create design', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  // { name, orgTemplateId }: the server copies the agency template's doc
  // (the client doc is ignored); the template must be in this workspace's org.
  const design = await reportDesignService.createDesign({
    workspaceId: req.workspace._id,
    organizationId: req.workspace.organizationId || null,
    userId: req.user?.userId || null,
    name: body.name,
    templateKey: body.templateKey,
    doc: body.doc,
    orgTemplateId: body.orgTemplateId === undefined ? null : body.orgTemplateId,
    // v3 wave 2: { name, orgTemplateId, params } fills the new report's
    // client, prepared for, goals and field values from the create form.
    params: body.params === undefined ? null : body.params,
  });

  auditService.fromReq(req, {
    action: 'report.design_create',
    resourceId: design.id,
    meta: {
      name: design.name,
      templateKey: design.templateKey,
      ...(design.orgTemplate && { orgTemplateId: design.orgTemplate.id }),
    },
  });

  res.status(201).json({ design });
});

// ─── GET ONE ─────────────────────────────────────────────────────

const getDesign = _handle('Get report design', 'Failed to load design', async (req, res) => {
  const design = await reportDesignService.getDesign(req.workspace._id, req.params.designId);
  res.json({ design });
});

// ─── UPDATE ──────────────────────────────────────────────────────

const updateDesign = _handle('Update report design', 'Failed to save design', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (!Number.isInteger(body.version)) {
    return res.status(400).json({ error: 'version must be an integer' });
  }
  if (body.isDefault === true) {
    // H4: "Use for monthly emails" only where monthly emails can go out.
    // Turning it off (false) is always allowed.
    const refusal = await _monthlyEmailRefusal(req.workspace);
    if (refusal) return res.status(403).json(refusal);
  }
  const design = await reportDesignService.updateDesign(
    req.workspace._id,
    req.params.designId,
    // editorSchema: the editor's marker that it keeps canvas features (the
    // service refuses an older editor's write that would strip them).
    {
      version: body.version,
      name: body.name,
      doc: body.doc,
      isDefault: body.isDefault,
      noteSync: body.noteSync,
      editorSchema: body.editorSchema,
    },
    req.user?.userId || null,
    { organizationId: req.workspace.organizationId || null }
  );

  // Autosave fires about once a second while editing: dedupe to one entry
  // per 30 minutes per user per design. A rename or a monthly-default change
  // always writes (the dedupe compares meta).
  const defaultChange = typeof body.isDefault === 'boolean';
  const syncChange = typeof body.noteSync === 'boolean';
  auditService.fromReq(req, {
    action: 'report.design_update',
    resourceId: design.id,
    meta: {
      name: design.name,
      ...(defaultChange && { isDefault: body.isDefault }),
      ...(syncChange && { noteSync: body.noteSync }),
    },
    dedupeMinutes: defaultChange || syncChange ? 0 : 30,
  });

  res.json({ design });
});

// ─── DELETE ──────────────────────────────────────────────────────

const deleteDesign = _handle('Delete report design', 'Failed to delete design', async (req, res) => {
  // crq wave 2: deleting kills the report's client links and can stop the
  // monthly email, so a report with a live link or the monthly email is
  // deleted only by owners and admins (members:manage, the share routes'
  // gate); an editor gets 403 needs_admin for it and still deletes others.
  const canDeleteProtected = await roleHasPermission(req.workspaceRole, 'members', 'manage');
  const removed = await reportDesignService.deleteDesign(req.workspace._id, req.params.designId, { canDeleteProtected });

  auditService.fromReq(req, {
    action: 'report.design_delete',
    resourceId: removed.id,
    meta: { name: removed.name, ...(removed.isDefault && { wasDefault: true }) },
  });

  res.json({ success: true });
});

// ─── DUPLICATE ───────────────────────────────────────────────────

const duplicateDesign = _handle('Duplicate report design', 'Failed to duplicate design', async (req, res) => {
  const design = await reportDesignService.duplicateDesign(req.workspace._id, req.params.designId, {
    userId: req.user?.userId || null,
    organizationId: req.workspace.organizationId || null,
  });

  auditService.fromReq(req, {
    action: 'report.design_duplicate',
    resourceId: design.id,
    meta: { name: design.name, sourceId: String(req.params.designId) },
  });

  res.status(201).json({ design });
});

// ─── UPDATE FROM AGENCY TEMPLATE ─────────────────────────────────

const updateFromTemplate = _handle('Update report design from template', 'Failed to update the design', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (!Number.isInteger(body.version)) {
    return res.status(400).json({ error: 'version must be an integer' });
  }
  // crq C5: keepLocal (default true) keeps the blocks and pages added in
  // this report; dryRun answers { preview } and writes nothing. resultSig
  // (wave 2, optional): the preview's, so the update writes exactly what was
  // previewed (409 template_changed otherwise).
  const result = await reportDesignService.updateFromTemplate(
    req.workspace._id,
    req.workspace.organizationId || null,
    req.params.designId,
    { version: body.version, keepLocal: body.keepLocal, dryRun: body.dryRun, resultSig: body.resultSig },
    req.user?.userId || null
  );
  if (body.dryRun === true) return res.json({ preview: result.preview });
  const design = result;

  auditService.fromReq(req, {
    action: 'report.design_update_from_template',
    resourceId: design.id,
    meta: {
      name: design.name,
      orgTemplateId: design.orgTemplate ? design.orgTemplate.id : null,
      docVersion: design.orgTemplate ? design.orgTemplate.docVersion : null,
      ...(body.keepLocal === false && { keepLocal: false }),
    },
  });

  res.json({ design });
});

// ─── UNDO UPDATE FROM TEMPLATE (crq C5) ──────────────────────────

const undoTemplateUpdate = _handle('Undo report template update', 'Failed to undo the update', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (!Number.isInteger(body.version)) {
    return res.status(400).json({ error: 'version must be an integer' });
  }
  const design = await reportDesignService.undoTemplateUpdate(
    req.workspace._id,
    req.params.designId,
    { version: body.version },
    req.user?.userId || null
  );

  auditService.fromReq(req, {
    action: 'report.design_undo_template_update',
    resourceId: design.id,
    meta: {
      name: design.name,
      orgTemplateId: design.orgTemplate ? design.orgTemplate.id : null,
      docVersion: design.orgTemplate ? design.orgTemplate.docVersion : null,
    },
  });

  res.json({ design });
});

// ─── NOTE PER REPORT AND MONTH (crq C3/C4) ───────────────────────

const saveNote = _handle('Save report note', 'Failed to save the note', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  // sync (optional): the mode the note was typed in; another mode now
  // answers 409 note_mode_changed (crq wave 2).
  const result = await reportDesignService.saveNote(
    req.workspace._id,
    req.params.designId,
    req.params.period,
    body.text,
    { sync: body.sync }
  );

  // The editor autosaves notes while typing: one entry per 30 minutes per
  // user, design, month and mode (the dedupe compares meta).
  auditService.fromReq(req, {
    action: 'report.design_note',
    resourceId: String(req.params.designId),
    meta: { name: result.name, period: result.note.period, sync: result.note.sync },
    dedupeMinutes: 30,
  });

  res.json({
    note: result.note,
    ...(result.snapshot && { report: await _serializeReport(result.snapshot) }),
  });
});

// ─── PUBLISH (crq H3) ────────────────────────────────────────────

const publishDesign = _handle('Publish report design', 'Failed to publish the report', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (!Number.isInteger(body.version)) {
    return res.status(400).json({ error: 'version must be an integer' });
  }
  const design = await reportDesignService.publishDesign(
    req.workspace._id,
    req.params.designId,
    { version: body.version, period: body.period },
    req.user?.userId || null
  );

  auditService.fromReq(req, {
    action: 'report.design_publish',
    resourceId: design.id,
    meta: { name: design.name, period: design.published ? design.published.period : body.period },
  });

  res.json({ design, published: design.published });
});

// UX lane 1: the client link stops showing the report until the next publish.
const unpublishDesign = _handle('Unpublish report design', 'Failed to unpublish the report', async (req, res) => {
  const design = await reportDesignService.unpublishDesign(req.workspace._id, req.params.designId);

  auditService.fromReq(req, {
    action: 'report.design_unpublish',
    resourceId: design.id,
    meta: { name: design.name },
  });

  res.json({ design, published: null });
});

// UX lane 1: the layout goes back to the published one (drafts dropped).
const revertDesign = _handle('Revert report design', 'Failed to discard the changes', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (!Number.isInteger(body.version)) {
    return res.status(400).json({ error: 'version must be an integer' });
  }
  const design = await reportDesignService.revertToPublished(
    req.workspace._id,
    req.params.designId,
    { version: body.version },
    req.user?.userId || null
  );

  auditService.fromReq(req, {
    action: 'report.design_revert',
    resourceId: design.id,
    meta: { name: design.name },
  });

  res.json({ design });
});

module.exports = {
  listDesigns,
  createDesign,
  getDesign,
  updateDesign,
  deleteDesign,
  duplicateDesign,
  updateFromTemplate,
  undoTemplateUpdate,
  saveNote,
  publishDesign,
  unpublishDesign,
  revertDesign,
};
