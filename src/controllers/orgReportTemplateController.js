/**
 * Agency report templates (Report Builder v2). Org-wide layouts, reached
 * through any workspace of the org: the org is ALWAYS the live
 * req.workspace.organizationId (set by resolveWorkspaceWithRole), never a
 * URL param and never a design's organizationId.
 *
 * Workspace-scoped (after resolveWorkspaceWithRole + requirePermission
 * analysis:use, so viewers and clients never reach them):
 *   GET    /:workspaceNumber/report-templates                      use
 *   POST   /:workspaceNumber/report-templates                      manage
 *   GET    /:workspaceNumber/report-templates/:templateId          use
 *   PATCH  /:workspaceNumber/report-templates/:templateId          manage
 *   DELETE /:workspaceNumber/report-templates/:templateId          manage
 *   POST   /:workspaceNumber/report-templates/:templateId/apply    use (+ per-user rate limit)
 * Manage = org owner or a full-access ('all') org admin, checked in the
 * service (403 otherwise). Free: no credit or plan gate.
 *
 * Responses: list { templates, canManage } (no docs; usedIn for managers);
 * get/create/patch { template } (with its doc); DELETE 204; apply
 * { results, summary }. Errors { error, code? }: 400 invalid body, 403 not a
 * manager, 404 { code: 'template_gone' } missing or another org's template,
 * 409 { code: 'version_conflict', version } stale PATCH, 413 doc too large,
 * 422 { code: 'template_limit' } org cap reached.
 */

const orgReportTemplateService = require('../services/orgReportTemplateService');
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

const _orgOf = (req) => req.workspace?.organizationId || null;
const _userOf = (req) => req.user?.userId || null;
const _body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

// ─── LIST ────────────────────────────────────────────────────────

const listTemplates = _handle('List report templates', 'Failed to load templates', async (req, res) => {
  const orgId = _orgOf(req);
  if (!orgId) return res.json({ templates: [], canManage: false });
  const canManage = await orgReportTemplateService.canManageTemplates(orgId, _userOf(req));
  const templates = await orgReportTemplateService.listTemplates(orgId, { withUsage: canManage });
  res.json({ templates, canManage });
});

// ─── GET ONE ─────────────────────────────────────────────────────

const getTemplate = _handle('Get report template', 'Failed to load the template', async (req, res) => {
  const orgId = _orgOf(req);
  const canManage = orgId ? await orgReportTemplateService.canManageTemplates(orgId, _userOf(req)) : false;
  const template = await orgReportTemplateService.getTemplate(orgId, req.params.templateId, { withUsage: canManage });
  res.json({ template });
});

// ─── CREATE ──────────────────────────────────────────────────────

const createTemplate = _handle('Create report template', 'Failed to save the template', async (req, res) => {
  const { template, linkedDesignId } = await orgReportTemplateService.createTemplate({
    organizationId: _orgOf(req),
    workspaceId: req.workspace?._id || null,
    userId: _userOf(req),
    body: _body(req),
  });

  auditService.fromReq(req, {
    action: 'report.template_create',
    resourceId: template.id,
    meta: { name: template.name, ...(linkedDesignId && { fromDesignId: linkedDesignId }) },
  });

  res.status(201).json({ template });
});

// ─── UPDATE ──────────────────────────────────────────────────────

const updateTemplate = _handle('Update report template', 'Failed to save the template', async (req, res) => {
  const body = _body(req);
  if (!Number.isInteger(body.version)) {
    return res.status(400).json({ error: 'version must be an integer' });
  }
  const { template } = await orgReportTemplateService.updateTemplate(
    _orgOf(req),
    req.params.templateId,
    // editorSchema: the editor's marker that it keeps canvas features (the
    // service refuses an older editor's write that would strip them).
    { version: body.version, name: body.name, description: body.description, doc: body.doc, editorSchema: body.editorSchema },
    _userOf(req)
  );

  // The template editor autosaves about once a second (each a new
  // docVersion): dedupe to one entry per 30 minutes per user per template.
  // A rename or a description change always writes (the dedupe compares meta).
  auditService.fromReq(req, {
    action: 'report.template_update',
    resourceId: template.id,
    meta: { name: template.name, description: template.description },
    dedupeMinutes: 30,
  });

  res.json({ template });
});

// ─── DELETE ──────────────────────────────────────────────────────

const deleteTemplate = _handle('Delete report template', 'Failed to delete the template', async (req, res) => {
  const removed = await orgReportTemplateService.deleteTemplate(_orgOf(req), req.params.templateId, _userOf(req));

  auditService.fromReq(req, {
    action: 'report.template_delete',
    resourceId: removed.id,
    meta: { name: removed.name, unlinked: removed.unlinked },
  });

  res.status(204).end();
});

// ─── APPLY TO MANY WORKSPACES ────────────────────────────────────

const applyTemplate = _handle('Apply report template', 'Failed to apply the template', async (req, res) => {
  const orgId = _orgOf(req);
  const out = await orgReportTemplateService.applyTemplate({
    organizationId: orgId,
    templateId: req.params.templateId,
    userId: _userOf(req),
    body: _body(req),
  });

  // Per-workspace entries are recorded on THAT workspace (fromReq would pin
  // them all to the URL workspace).
  const recordOn = (workspaceId, action, resourceId, meta) =>
    auditService.record({
      organizationId: orgId,
      workspaceId,
      userId: _userOf(req),
      actorEmail: req.user?.email || '',
      action,
      resourceId,
      meta,
      ip: req.ip || null,
      impersonatedBy: req.user?.impersonatedBy || null,
    });
  // One design_create per design this call inserted.
  for (const c of out.created) {
    recordOn(c.workspaceId, 'report.design_create', c.designId, { name: c.name, orgTemplateId: out.template.id, bulk: true });
  }
  // One design_update per monthly email design this call switched: the same
  // action (never deduped) a single-report PATCH of isDefault writes, so the
  // client's own log shows why its monthly email layout changed.
  for (const d of out.defaults || []) {
    recordOn(d.workspaceId, 'report.design_update', d.designId, {
      name: d.name,
      isDefault: true,
      orgTemplateId: out.template.id,
      applyId: _body(req).applyId,
      bulk: true,
    });
  }
  auditService.fromReq(req, {
    action: 'report.template_apply',
    resourceId: out.template.id,
    meta: {
      name: out.template.name,
      applyId: _body(req).applyId,
      ...out.summary,
      ...(_body(req).setDefault === true && { setDefault: true }),
    },
  });

  res.json({ results: out.results, summary: out.summary });
});

module.exports = {
  listTemplates,
  getTemplate,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  applyTemplate,
};
