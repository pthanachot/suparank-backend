const mongoose = require('mongoose');
const { PRO_TYPES_FIELD } = require('../config/proReports');

/**
 * Agency report template (Report Builder v2, "Agency templates").
 *
 * An org-wide report layout the agency keeps once and applies to many client
 * workspaces. Never named ReportTemplate: on the frontend that name already
 * means the four code starters (TemplateKey).
 *
 * `doc` is ALWAYS reportDesignService.sanitizeDoc output, the same shape as
 * ReportDesign.doc (see that model for the doc schema and its caps).
 *
 * Two counters, on purpose:
 *  - `version`    optimistic concurrency. Bumped on EVERY write (rename,
 *                 description, doc). A PATCH must send the version it loaded;
 *                 a stale one answers 409.
 *  - `docVersion` the layout's revision. Bumped ONLY when the sanitized doc
 *                 really changes (its `docSig` differs). Linked designs store
 *                 the docVersion they were synced to, so the Reports home can
 *                 show "Update available" without every autosave or rename
 *                 flagging every client report.
 * `docSig` is sha1(JSON.stringify(doc)) of the stored doc
 * (reportDesignService.docSignature).
 *
 * `sourceDesignId` / `sourceWorkspaceId` are provenance only (the design it
 * was saved from); nothing authorizes on them. Every lookup is scoped by
 * `organizationId`, taken from the live Workspace.organizationId of the
 * request, never from a design's denormalized organizationId.
 *
 * Cap: orgReportTemplateService.MAX_TEMPLATES_PER_ORG per organization.
 */
const orgReportTemplateSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    // One of reportDesignService.TEMPLATE_KEYS (the code starter it grew
    // from) or null. Copied onto designs created from this template.
    baseTemplateKey: { type: String, default: null },
    doc: { type: mongoose.Schema.Types.Mixed, required: true },
    version: { type: Number, default: 1 },
    docVersion: { type: Number, default: 1 },
    docSig: { type: String, required: true },
    // The full report widget types this template has held (config/proReports).
    proTypes: PRO_TYPES_FIELD,
    sourceDesignId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ReportDesign',
      default: null,
    },
    sourceWorkspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  // minimize: false keeps the sanitized doc exactly as sent (no empty
  // objects dropped on save), so docSig stays the hash of what is stored.
  { timestamps: true, minimize: false }
);

// The template list: an org's templates, most recently edited first.
orgReportTemplateSchema.index({ organizationId: 1, updatedAt: -1 });

module.exports = mongoose.model('OrgReportTemplate', orgReportTemplateSchema);
