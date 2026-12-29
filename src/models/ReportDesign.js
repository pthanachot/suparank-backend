const mongoose = require('mongoose');
const { PRO_TYPES_FIELD } = require('../config/proReports');

/**
 * Report Builder design (feat/report-builder).
 *
 * A design is a LAYOUT only: a canvas document of fixed-size pages holding
 * absolutely positioned widgets. The numbers always come from the workspace's
 * monthly ReportSnapshot for whichever period is viewed, shared or exported,
 * so a design never stores report data and rendering stays free.
 *
 * `doc` is ALWAYS the output of reportDesignService.sanitizeDoc (the exact
 * mirror of the frontend normalizeDoc in components/report-builder/spec.ts,
 * both driven by src/config/reportWidgetSpec.json). Every write path
 * sanitizes, and every read path re-sanitizes (idempotent), so a doc saved
 * under an older widget spec still renders.
 *
 * doc shape:
 *   {
 *     schemaVersion: 1,
 *     format: 'a4-portrait' | 'a4-landscape' | 'letter-portrait' | 'slide-16x9',
 *     theme: { accent: '#RRGGBB' | null,     // null = the agency brand color
 *              font: 'geist' | 'system' | 'serif' | 'grotesk' | 'elegant' },
 *     pages: [{ id, name, background,        // color token or '#RRGGBB'
 *               blocks: [{ id, type, x, y, w, h,   // integer page px
 *                          locked?: true,          // key present only when true
 *                          props: { ...per widget type, see the spec } }],
 *               backgroundImage?: { assetId, fit, opacity, tone } }],  // v3 page art (ReportAsset)
 *     params?: { client, preparedFor, goals: [{ metric, target }],     // v3, omitted when empty
 *                fields: [{ key, label, value }] },
 *     recipe?: { scenario, style, detail, sections: [] }              // v3, editor-only
 *   }
 *   Caps (spec limits): 30 pages, 80 blocks per page, 600 blocks in all,
 *   400,000 JSON characters per doc, 50 designs per workspace.
 *
 * `version` drives optimistic concurrency: every PATCH must send the version
 * it loaded, and a successful write increments it (a stale tab gets 409).
 * `isDefault` marks the workspace's "Use for monthly emails" design: the
 * monthly cron puts its id on the share it emails. At most one per workspace
 * (reportDesignService.setDefault clears the others).
 *
 * `templateKey` records which starter the design was cloned from
 * ('seo-monthly' | 'ai-visibility' | 'executive-summary' | 'blank'), or null.
 *
 * Agency templates (v2): a design created from (or saved as) an
 * OrgReportTemplate is LINKED to it:
 *   orgTemplateId          the template, or null (never put it in templateKey)
 *   orgTemplateDocVersion  the template docVersion this design was last synced to
 *   orgTemplateDocSig      sha1 of the doc written at that sync; the design has
 *                          local edits when sha1(doc) differs from it
 * `applyId` is "<templateId>:<client apply id>" of the bulk "apply to
 * workspaces" request that created the design (null otherwise), so a reused
 * client id for another template is a new apply. The partial unique index below makes a
 * retried or double-submitted apply create at most one design per workspace.
 * Deleting a template unlinks its designs (the three link fields go null).
 *   orgTemplateBlockIds    block ids of the TEMPLATE doc at that sync (crq C5),
 *                          or absent/null (unknown: linked before it existed).
 *                          "Save as template" sets it too (wave 2). "Update from template" with
 *                          keepLocal keeps a design block only when its id is in
 *                          neither the new template doc nor this list, so a
 *                          widget the template removed is not kept as "added".
 *   orgTemplateBlockSigs   { blockId: sha1 of the block's JSON } of the
 *                          TEMPLATE blocks at that sync (crq wave 2), or
 *                          absent/null (unknown). "Update from template"
 *                          compares a block of both docs with it: the design
 *                          changed it (keepLocal keeps the design's version)
 *                          and/or the template changed it (a conflict when
 *                          both did). Set and cleared with orgTemplateBlockIds.
 *
 * Client Reports QA pass (crq, 2026-12-16), all outside `doc` (sanitizeDoc
 * is unchanged):
 *   notes         { 'YYYY-MM': string } this report's own note per month
 *                 (max 1500 characters each). Used when noteSync is false.
 *   noteSync      true: the report shows the workspace's shared month note
 *                 (ReportSnapshot.data.commentary). ABSENT on designs made
 *                 before this pass = true (the old behavior, so no note a
 *                 client sees disappears). New designs are created false.
 *                 No schema default on purpose: absent must stay absent.
 *   published     { doc, period, note, at, by, version } | null: what the
 *                 design's client link shows (doc sanitized at publish, the
 *                 month, the effective note then, the design version).
 *   templateUndo  { doc, linkFields, fromVersion, toVersion, at } | null:
 *                 the state before the last "Update from template". Undo
 *                 works only while version === toVersion.
 */
const reportDesignSchema = new mongoose.Schema(
  {
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
      index: true,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
      index: true,
    },
    name: { type: String, required: true, trim: true },
    templateKey: { type: String, default: null },
    doc: { type: mongoose.Schema.Types.Mixed, required: true },
    isDefault: { type: Boolean, default: false },
    version: { type: Number, default: 1 },
    orgTemplateId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'OrgReportTemplate',
      default: null,
      index: true,
    },
    orgTemplateDocVersion: { type: Number, default: null },
    orgTemplateDocSig: { type: String, default: null },
    orgTemplateBlockIds: { type: [String], default: undefined },
    orgTemplateBlockSigs: { type: mongoose.Schema.Types.Mixed, default: undefined },
    applyId: { type: String, default: null },
    notes: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    noteSync: { type: Boolean },
    published: { type: mongoose.Schema.Types.Mixed, default: null },
    templateUndo: { type: mongoose.Schema.Types.Mixed, default: null },
    // The full report widget types this report has held (config/proReports).
    proTypes: PRO_TYPES_FIELD,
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
  // objects dropped on save).
  { timestamps: true, minimize: false }
);

// Reports home lists a workspace's designs, most recently edited first.
reportDesignSchema.index({ workspaceId: 1, updatedAt: -1 });
// One design per workspace per bulk apply. PARTIAL (not sparse): applyId
// defaults to null, and a sparse unique index would still collide on the
// nulls (same reasoning as Workspace.clientProvisionedSubId).
reportDesignSchema.index(
  { workspaceId: 1, applyId: 1 },
  { unique: true, partialFilterExpression: { applyId: { $type: 'string' } } }
);

module.exports = mongoose.model('ReportDesign', reportDesignSchema);
