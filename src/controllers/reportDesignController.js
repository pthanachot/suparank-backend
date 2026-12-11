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
 */

const reportDesignService = require('../services/reportDesignService');
const auditService = require('../services/auditService');

/** Map a service error (err.status) to its JSON response. */
function _sendServiceError(res, err) {
  const body = { error: err.message };
  if (err.code) body.code = err.code;
  if (err.status === 409 && typeof err.version === 'number') body.version = err.version;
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
  const design = await reportDesignService.updateDesign(
    req.workspace._id,
    req.params.designId,
    // editorSchema: the editor's marker that it keeps canvas features (the
    // service refuses an older editor's write that would strip them).
    { version: body.version, name: body.name, doc: body.doc, isDefault: body.isDefault, editorSchema: body.editorSchema },
    req.user?.userId || null
  );

  // Autosave fires about once a second while editing: dedupe to one entry
  // per 30 minutes per user per design. A rename or a monthly-default change
  // always writes (the dedupe compares meta).
  const defaultChange = typeof body.isDefault === 'boolean';
  auditService.fromReq(req, {
    action: 'report.design_update',
    resourceId: design.id,
    meta: {
      name: design.name,
      ...(defaultChange && { isDefault: body.isDefault }),
    },
    dedupeMinutes: defaultChange ? 0 : 30,
  });

  res.json({ design });
});

// ─── DELETE ──────────────────────────────────────────────────────

const deleteDesign = _handle('Delete report design', 'Failed to delete design', async (req, res) => {
  const removed = await reportDesignService.deleteDesign(req.workspace._id, req.params.designId);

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
  const design = await reportDesignService.updateFromTemplate(
    req.workspace._id,
    req.workspace.organizationId || null,
    req.params.designId,
    { version: body.version },
    req.user?.userId || null
  );

  auditService.fromReq(req, {
    action: 'report.design_update_from_template',
    resourceId: design.id,
    meta: {
      name: design.name,
      orgTemplateId: design.orgTemplate ? design.orgTemplate.id : null,
      docVersion: design.orgTemplate ? design.orgTemplate.docVersion : null,
    },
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
};
