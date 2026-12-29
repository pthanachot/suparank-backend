/**
 * Agency report templates (Report Builder v2): org-wide layouts an agency
 * keeps once and applies to many client workspaces. Behind the
 * workspace-scoped /api/workspace/:workspaceNumber/report-templates routes.
 *
 * Tenancy: every function takes the org from the request's LIVE
 * Workspace.organizationId (req.workspace.organizationId) and scopes every
 * template query by it. Never from ReportDesign.organizationId, which goes
 * stale when a workspace moves to another org. A template of org A is never
 * readable, editable or appliable from a workspace of org B (404), and a
 * personal workspace (no org) has no templates.
 *
 * Roles:
 *  - Manage (create, save a design as a template, edit, rename, delete) =
 *    the org owner, or an active OrgMember admin with accessScope 'all'
 *    (canManageTemplates; the resolveOrgWithAccess(req, res, true) rule).
 *  - Use (list, open, create a design from one, update a linked design,
 *    apply to workspaces) = analysis:use in the URL workspace (route gate).
 *    Bulk apply re-checks EVERY target workspace with resolveWorkspaceRole.
 *
 * Templates are free (no AI, no credits): a template is a layout only.
 * Errors carry err.status (+ err.code), like reportDesignService; the
 * controller maps them to JSON.
 */

const mongoose = require('mongoose');
const OrgReportTemplate = require('../models/OrgReportTemplate');
const ReportDesign = require('../models/ReportDesign');
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const Workspace = require('../models/Workspace');
const { resolveWorkspaceRole } = require('../middleware/permissions');
const { keptProTypes, seenProTypes } = require('../config/proReports');
const reportDesignService = require('./reportDesignService');

const { sanitizeDoc, docTooLarge, docSignature, docShape, TEMPLATE_KEYS, LIMITS } = reportDesignService;

/** Templates per organization. */
const MAX_TEMPLATES_PER_ORG = 50;
/** Description length (characters, after trimming). */
const DESCRIPTION_MAX = 280;
/** Workspaces per bulk apply. */
const MAX_APPLY_WORKSPACES = 100;
/** Client request id of a bulk apply (a UUID fits). */
const APPLY_ID_RE = /^[A-Za-z0-9_-]{8,100}$/;
/** Workspace roles that may receive a design from a bulk apply (analysis:use). */
const APPLY_ROLES = ['owner', 'admin', 'editor'];

/** List projection: no doc body, just enough to count pages. */
const SUMMARY_PROJECTION = 'name description baseTemplateKey version docVersion createdAt updatedAt doc.format doc.pages.id';

// ─── Errors ─────────────────────────────────────────────────────

function _error(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function _isId(v) {
  return mongoose.isObjectIdOrHexString(v);
}

function _notFound() {
  return _error(404, 'This template was deleted.', 'template_gone');
}

function _forbidden() {
  return _error(403, 'Only the agency owner or a full-access admin can manage templates.');
}

function _limitError() {
  return _error(
    422,
    `You can keep up to ${MAX_TEMPLATES_PER_ORG} agency templates. Delete one to add another.`,
    'template_limit'
  );
}

function _nameError() {
  return _error(400, `Name must be 1 to ${LIMITS.nameMax} characters`);
}

function _tooLargeError() {
  return _error(413, 'This template is too large to save', 'doc_too_large');
}

// ─── Access ─────────────────────────────────────────────────────

/**
 * True when `userId` may manage the org's templates: the org owner, or an
 * active, unlocked OrgMember with role admin and accessScope 'all'. A scoped
 * ('assigned') admin, an editor, a viewer or a client may only use them.
 * No org (personal workspace) -> false.
 */
async function canManageTemplates(organizationId, userId) {
  if (!organizationId || !userId || !_isId(organizationId)) return false;
  const org = await Organization.findById(organizationId).select('ownerId').lean();
  if (!org) return false;
  if (org.ownerId && String(org.ownerId) === String(userId)) return true;
  const membership = await OrgMember.findMembershipByOrg(organizationId, userId);
  if (!membership) return false;
  return membership.role === 'admin' && (membership.accessScope || 'all') === 'all';
}

async function _assertCanManage(organizationId, userId) {
  if (!(await canManageTemplates(organizationId, userId))) throw _forbidden();
}

// ─── Serialization ──────────────────────────────────────────────

/**
 * API shape (frontend OrgTemplateSummary; with the doc, OrgTemplate). The
 * doc is re-sanitized on the way out (idempotent), like designs. `usedIn`
 * (the org's live workspaces with a design linked to it) only when given.
 */
function serializeTemplate(t, { withDoc = false, usedIn } = {}) {
  let doc = null;
  let format;
  let pageCount;
  if (withDoc) {
    doc = sanitizeDoc(t.doc);
    format = doc.format;
    pageCount = doc.pages.length;
  } else {
    ({ format, pageCount } = docShape(t.doc));
  }
  const out = {
    id: String(t._id),
    name: typeof t.name === 'string' ? t.name : '',
    description: typeof t.description === 'string' ? t.description : '',
    format,
    pageCount,
    version: Number.isInteger(t.version) ? t.version : 1,
    docVersion: Number.isInteger(t.docVersion) ? t.docVersion : 1,
    baseTemplateKey: TEMPLATE_KEYS.includes(t.baseTemplateKey) ? t.baseTemplateKey : null,
    updatedAt: t.updatedAt || null,
  };
  if (typeof usedIn === 'number') out.usedIn = usedIn;
  if (withDoc) out.doc = doc;
  return out;
}

/**
 * templateId -> number of the org's LIVE workspaces with at least one design
 * linked to it (the card says "Used in N workspaces"). Several linked designs
 * in one workspace (a duplicate, a second report from the template) count
 * once. A workspace moved to another org, or a design left behind by a
 * deleted workspace, does not count.
 */
async function usageCounts(organizationId, templateIds) {
  const counts = new Map();
  for (const [id, wsIds] of await usageWorkspaces(organizationId, templateIds)) counts.set(id, wsIds.length);
  return counts;
}

/**
 * crq M20: templateId -> the ids (strings, sorted) of the org's LIVE
 * workspaces with at least one design linked to it. Same rule as
 * usageCounts (which counts these), so "Used in N workspaces" and the Apply
 * dialog's "Already has this template" always agree.
 */
async function usageWorkspaces(organizationId, templateIds) {
  const out = new Map();
  if (!templateIds.length) return out;
  const wsIds = await Workspace.distinct('_id', { organizationId });
  if (!wsIds.length) return out;
  const rows = await ReportDesign.aggregate([
    { $match: { orgTemplateId: { $in: templateIds }, workspaceId: { $in: wsIds } } },
    { $group: { _id: { t: '$orgTemplateId', w: '$workspaceId' } } },
    { $group: { _id: '$_id.t', ws: { $push: '$_id.w' } } },
  ]);
  for (const r of rows) out.set(String(r._id), r.ws.map(String).sort());
  return out;
}

async function _serializeWithUsage(organizationId, t) {
  const usage = await usageCounts(organizationId, [t._id]);
  return serializeTemplate(t, { withDoc: true, usedIn: usage.get(String(t._id)) || 0 });
}

// ─── Input ──────────────────────────────────────────────────────

function _cleanDescription(v) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw _error(400, 'Description must be text');
  const d = v.trim();
  if (d.length > DESCRIPTION_MAX) throw _error(400, `Description must be ${DESCRIPTION_MAX} characters or fewer`);
  return d;
}

function _cleanBaseKey(v) {
  if (v === undefined || v === null) return null;
  if (!TEMPLATE_KEYS.includes(v)) throw _error(400, 'Unknown template');
  return v;
}

/** A doc that replaces a stored layout must be an object (like a design PATCH). */
function _cleanDocObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw _error(400, 'Invalid doc');
  const clean = sanitizeDoc(v);
  if (docTooLarge(clean)) throw _tooLargeError();
  return clean;
}

// ─── Reads ──────────────────────────────────────────────────────

/**
 * The org's templates, most recently edited first (no docs). With
 * `withUsage` (managers), each summary carries usedIn. No org -> [].
 */
async function listTemplates(organizationId, { withUsage = false } = {}) {
  if (!organizationId || !_isId(organizationId)) return [];
  const rows = await OrgReportTemplate.find({ organizationId })
    .select(SUMMARY_PROJECTION)
    .sort({ updatedAt: -1, _id: -1 })
    .lean();
  if (!withUsage) return rows.map((t) => serializeTemplate(t));
  // crq M20: managers also get WHICH workspaces have it (the Apply dialog
  // marks them before submit). Managers see every workspace of the org.
  const usage = await usageWorkspaces(organizationId, rows.map((t) => t._id));
  return rows.map((t) => {
    const applied = usage.get(String(t._id)) || [];
    return { ...serializeTemplate(t, { usedIn: applied.length }), appliedWorkspaceIds: applied };
  });
}

/** One template with its doc, or 404 template_gone (missing or another org). */
async function getTemplate(organizationId, templateId, { withUsage = false } = {}) {
  const t = await reportDesignService.loadOrgTemplate(organizationId, templateId);
  return withUsage ? _serializeWithUsage(organizationId, t) : serializeTemplate(t, { withDoc: true });
}

// ─── Create ─────────────────────────────────────────────────────

/**
 * Insert a template under the org cap, re-counting after the insert (the
 * early count and the insert are not atomic; same pattern as the design
 * cap): over the cap, the new template is deleted again and the request gets
 * the same 422. At worst two racing creates both get 422.
 */
async function _insertBelowCap(organizationId, fields) {
  const before = await OrgReportTemplate.countDocuments({ organizationId });
  if (before >= MAX_TEMPLATES_PER_ORG) throw _limitError();
  const created = await OrgReportTemplate.create({ ...fields, organizationId });
  const total = await OrgReportTemplate.countDocuments({ organizationId });
  if (total > MAX_TEMPLATES_PER_ORG) {
    await OrgReportTemplate.deleteOne({ _id: created._id, organizationId });
    throw _limitError();
  }
  return created.toObject();
}

/**
 * POST report-templates (managers only).
 *  - { name, description?, designId }: save a design of THIS workspace as a
 *    template (its stored doc; baseTemplateKey = the design's starter). The
 *    design is linked to the new template. With a `doc` as well (the editor
 *    swapped the client's name for {{client}}), the template takes that doc
 *    and the design is still linked, synced to its own current doc (no local
 *    edits: it renders the same for this client).
 *  - { name, description?, doc, baseTemplateKey? }: a template from a doc.
 * A full report (config/proReports) needs a paid plan: 403 UPGRADE_REQUIRED.
 * Returns { template, linkedDesignId }.
 */
async function createTemplate({ organizationId, workspaceId, userId = null, body = {} } = {}) {
  const input = body && typeof body === 'object' ? body : {};
  if (!organizationId || !_isId(organizationId)) throw _forbidden();
  await _assertCanManage(organizationId, userId);

  const name = reportDesignService.cleanName(input.name);
  if (!name) throw _nameError();
  const description = _cleanDescription(input.description);

  let doc;
  let baseTemplateKey;
  let design = null;
  if (input.designId !== undefined && input.designId !== null) {
    if (typeof input.designId !== 'string' || !_isId(input.designId) || !_isId(workspaceId)) {
      throw _error(404, 'Design not found');
    }
    design = await ReportDesign.findOne({ _id: input.designId, workspaceId })
      .select('doc templateKey version')
      .lean();
    if (!design) throw _error(404, 'Design not found');
    doc = input.doc !== undefined ? _cleanDocObject(input.doc) : sanitizeDoc(design.doc);
    // Client Reports v3: this client's name, prepared-for line and goals
    // never become every report's (the design keeps its own params).
    doc = reportDesignService.docForTemplate(doc);
    if (docTooLarge(doc)) throw _tooLargeError();
    baseTemplateKey = TEMPLATE_KEYS.includes(design.templateKey) ? design.templateKey : null;
  } else {
    if (input.doc === undefined) throw _error(400, 'Choose a report or send a layout');
    // Wave 3 (CR3-1, INT-2): the same clearing on the doc path ("Save as
    // template" with the {{client}} swap sends only the doc).
    doc = reportDesignService.docForTemplate(_cleanDocObject(input.doc));
    baseTemplateKey = _cleanBaseKey(input.baseTemplateKey);
  }
  await reportDesignService.assertProAllowed(organizationId, doc, { templateKey: baseTemplateKey });

  const created = await _insertBelowCap(organizationId, {
    name,
    description,
    baseTemplateKey,
    doc,
    version: 1,
    docVersion: 1,
    docSig: docSignature(doc),
    sourceDesignId: design ? design._id : null,
    sourceWorkspaceId: design ? workspaceId : null,
    createdBy: userId || null,
    updatedBy: userId || null,
  });

  let linkedDesignId = null;
  if (design) {
    // Link without a version bump or an updatedAt change: the layout did not
    // change, and an editor open on this design must not get a false 409.
    // The sync signature is the design's OWN stored doc: it has no local
    // edits relative to what it was saved from.
    // crq wave 2: the sync's block ids are the new template's, and the block
    // signatures are the design's own blocks (so none counts as edited in
    // the report; a block the editor swapped to {{client}} in the template
    // counts as a template change). Never a previous template's lists.
    const templateBlockIds = doc.pages.flatMap((p) => p.blocks.map((b) => b.id));
    const linked = await ReportDesign.updateOne(
      { _id: design._id, workspaceId },
      {
        $set: {
          orgTemplateId: created._id,
          orgTemplateDocVersion: created.docVersion,
          // v3 wave 2: the layout only (no params, no recipe), like every sync.
          orgTemplateDocSig: reportDesignService.layoutSignature(design.doc),
          orgTemplateBlockIds: templateBlockIds,
          // Wave 3 (CR3-3): with the page art synced (the design's own).
          orgTemplateBlockSigs: {
            ...reportDesignService.blockSignatures(sanitizeDoc(design.doc), templateBlockIds),
            ...reportDesignService.pageArtSignatures(sanitizeDoc(design.doc)),
          },
        },
      },
      { timestamps: false }
    );
    if (linked.matchedCount) linkedDesignId = String(design._id);
  }
  return {
    template: serializeTemplate(created, { withDoc: true, usedIn: linkedDesignId ? 1 : 0 }),
    linkedDesignId,
  };
}

// ─── Update ─────────────────────────────────────────────────────

/**
 * Wave 3 (INT-6) + wave 4: whether "Update from template" would carry
 * anything new to a linked report: a layout change (layoutSignature: no
 * params, no recipe) or a field key ADDED (it is appended to linked
 * reports). A removed key, a value, a label, the order, client, prepared
 * for and goals change nothing there (each report keeps its own params,
 * see _mergedDoc).
 */
function _fieldKeys(doc) {
  const fields = doc && doc.params && Array.isArray(doc.params.fields) ? doc.params.fields : [];
  return fields.map((f) => f && f.key).filter((k) => typeof k === 'string');
}

function _changesLinkedReports(next, prev) {
  if (reportDesignService.layoutSignature(next) !== reportDesignService.layoutSignature(prev)) return true;
  const before = new Set(_fieldKeys(prev));
  return _fieldKeys(next).some((k) => !before.has(k));
}

/**
 * PATCH report-templates/:templateId (managers only). Optimistic: `version`
 * must be the version the client loaded; a stale one answers 409
 * version_conflict with the current version. Every write bumps `version`;
 * `docVersion` (what linked designs compare against for "Update available")
 * bumps ONLY when the sanitized doc really changes, so an autosave of the
 * same layout or a rename never flags every client report. Wave 3: a
 * changed doc is stored, but docVersion bumps only when the layout changes
 * or (wave 4) a field key is added (_changesLinkedReports); a field value
 * edit or a removed field reaches new reports only. The doc never keeps a client name, prepared-for
 * line or goals (docForTemplate).
 * Returns { template, docChanged } (docChanged: docVersion was bumped).
 */
async function updateTemplate(organizationId, templateId, input = {}, userId = null) {
  const body = input && typeof input === 'object' ? input : {};
  if (!organizationId || !_isId(organizationId)) throw _forbidden();
  await _assertCanManage(organizationId, userId);
  const { version } = body;
  if (!Number.isInteger(version)) throw _error(400, 'version must be an integer');

  const $set = {};
  if (body.name !== undefined) {
    const name = reportDesignService.cleanName(body.name);
    if (!name) throw _nameError();
    $set.name = name;
  }
  if (body.description !== undefined) $set.description = _cleanDescription(body.description);
  let clean = null;
  if (body.doc !== undefined) clean = _cleanDocObject(body.doc);
  if ($set.name === undefined && $set.description === undefined && clean === null) {
    throw _error(400, 'Nothing to update');
  }
  if (!_isId(templateId)) throw _notFound();

  // The stored doc is read only for a doc write: the outdated-editor guard
  // and the pre-upgrade signature check below need it, a rename does not.
  const current = await OrgReportTemplate.findOne({ _id: templateId, organizationId })
    .select(clean !== null ? 'version docSig doc baseTemplateKey proTypes' : 'version docSig')
    .lean();
  if (!current) throw _notFound();
  // An editor from before the canvas upgrade or v3 (or a rolled back
  // frontend) would strip the hidden blocks, groups, guides, styles, params,
  // page art and report images the stored doc uses, one from before schema 4
  // the Dec 19 elements, one from before schema 5 the typed tables and the
  // client logo image blocks (a template never stores the client logo
  // itself): refuse it with 409 editor_outdated, like a design write
  // (level-aware, isOutdatedEditorWrite).
  if (clean !== null && reportDesignService.isOutdatedEditorWrite(current.doc, body.doc, clean, body.editorSchema)) {
    throw reportDesignService.editorOutdatedError(current.version, 'template');
  }
  // Wave 3 (INT-2): a template never stores a client name, prepared-for
  // line or goals (each report sets its own).
  if (clean !== null) clean = reportDesignService.docForTemplate(clean);
  // A free organization keeps what the template has or had, and adds no full
  // report widget to it.
  if (clean !== null) {
    await reportDesignService.assertProAllowed(organizationId, clean, { keep: keptProTypes(current, current.baseTemplateKey) });
  }

  let docChanged = false;
  if (clean !== null) {
    const sig = docSignature(clean);
    // A template stored before a spec change has a docSig over the old
    // sanitizer's output. The same layout saved back (getTemplate re-sanitizes)
    // signs differently but is no layout revision: compare with the stored
    // doc re-sanitized too, so linked designs are not all flagged.
    const storedDoc = sanitizeDoc(current.doc);
    if (sig !== current.docSig && sig !== docSignature(storedDoc)) {
      $set.doc = clean;
      $set.docSig = sig;
      // Wave 3 (INT-6): docVersion ("Update available" on linked reports)
      // bumps only when what an update carries changes: the layout, or
      // (wave 4) a field key added. A field value or label is each
      // report's own, and a removed key stays in linked reports.
      docChanged = _changesLinkedReports(clean, storedDoc);
    }
  }
  $set.updatedBy = userId || null;
  const $inc = docChanged ? { version: 1, docVersion: 1 } : { version: 1 };

  // The version filter also pins the docSig read above: any write in between
  // bumped the version, so a stale comparison can never land.
  const updated = await OrgReportTemplate.findOneAndUpdate(
    { _id: templateId, organizationId, version },
    { $set, $inc, ...($set.doc ? seenProTypes($set.doc) : {}) },
    { new: true }
  ).lean();

  if (!updated) {
    const now = await OrgReportTemplate.findOne({ _id: templateId, organizationId }).select('version').lean();
    if (!now) throw _notFound();
    const err = _error(
      409,
      'This template changed in another tab. Reload to see the latest version.',
      'version_conflict'
    );
    err.version = now.version;
    throw err;
  }
  return { template: await _serializeWithUsage(organizationId, updated), docChanged };
}

// ─── Delete ─────────────────────────────────────────────────────

/**
 * DELETE report-templates/:templateId (managers only). Linked designs keep
 * their layout and are unlinked (no version bump). Returns
 * { id, name, unlinked }.
 */
async function deleteTemplate(organizationId, templateId, userId = null) {
  if (!organizationId || !_isId(organizationId)) throw _forbidden();
  await _assertCanManage(organizationId, userId);
  if (!_isId(templateId)) throw _notFound();
  const removed = await OrgReportTemplate.findOneAndDelete({ _id: templateId, organizationId })
    .select('name')
    .lean();
  if (!removed) throw _notFound();
  const unlinked = await reportDesignService.unlinkTemplate(removed._id);
  return { id: String(removed._id), name: removed.name, unlinked };
}

// ─── Apply to many workspaces ───────────────────────────────────

function _parseApplyBody(input) {
  const body = input && typeof input === 'object' ? input : {};
  const { workspaceIds } = body;
  if (!Array.isArray(workspaceIds) || workspaceIds.some((w) => typeof w !== 'string')) {
    throw _error(400, 'workspaceIds must be a list of workspace ids');
  }
  const ids = [...new Set(workspaceIds.map((w) => w.trim()).filter(Boolean))];
  if (ids.length < 1 || ids.length > MAX_APPLY_WORKSPACES) {
    throw _error(400, `Choose 1 to ${MAX_APPLY_WORKSPACES} workspaces`);
  }
  if (typeof body.applyId !== 'string' || !APPLY_ID_RE.test(body.applyId)) {
    throw _error(400, 'applyId is required');
  }
  let name;
  if (body.name !== undefined && body.name !== null) {
    name = reportDesignService.cleanName(body.name);
    if (!name) throw _nameError();
  }
  for (const key of ['setDefault', 'skipIfLinked']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') throw _error(400, `${key} must be true or false`);
  }
  return {
    ids,
    applyId: body.applyId,
    name,
    setDefault: body.setDefault === true,
    skipIfLinked: body.skipIfLinked !== false,
  };
}

/**
 * After reportDesignService.setDefault(workspaceId, designId) threw: where
 * does the workspace's monthly email design stand? `prev` is the one read
 * just before the call (null: none). setDefault clears the others first,
 * so a failure on its second write leaves NO monthly design: `prev` is then
 * put back. Never throws. Returns
 *   'set'      the new design is the monthly design after all (the write
 *              landed before the error)
 *   'kept'     a re-read shows `prev` (or none, as before) in place
 *   'cleared'  not confirmed: a re-read or the put-back failed, or another
 *              design holds it now (left alone)
 */
async function _settleFailedDefault(workspaceId, designId, prev) {
  const read = () =>
    Promise.resolve()
      .then(() => reportDesignService.getDefaultDesignId(workspaceId))
      .then((id) => (id ? String(id) : null), () => undefined);
  const before = prev ? String(prev) : null;
  let now = await read();
  if (now === String(designId)) return 'set';
  if (now === null && before) {
    try {
      await ReportDesign.updateOne({ _id: prev, workspaceId }, { $set: { isDefault: true } }, { timestamps: false });
    } catch (err) {
      console.error(`[report-templates] could not put back monthly design ${before} in workspace ${String(workspaceId)}:`, err && err.message);
    }
    now = await read();
  }
  return now !== undefined && now === before ? 'kept' : 'cleared';
}

/**
 * POST report-templates/:templateId/apply. Creates a design from the
 * template in each target workspace, sequentially (no transactions: each
 * workspace is its own unit, and one failure never fails the batch).
 * Per target, in order:
 *   not a workspace of this org                    -> failed  not_found
 *   caller's role there not owner/admin/editor     -> skipped no_access
 *   workspace locked or clientLocked               -> skipped workspace_locked
 *   a design from THIS apply (applyId) exists      -> created (idempotent replay)
 *   skipIfLinked and a design from this template   -> skipped already_applied
 *   design cap reached                             -> failed  design_limit
 *   anything else throwing                         -> failed  error
 * A retried or double-submitted apply (same applyId) never creates a second
 * design in a workspace: the { workspaceId, applyId } partial unique index
 * backs the pre-check. The key stored on the design is scoped to the
 * template ("<templateId>:<applyId>"), so the same applyId sent for another
 * template is a new apply of THAT template, never a replay of the first
 * template's design.
 * With setDefault the design (new or replayed) becomes the workspace's
 * monthly email design. That switch runs after the insert and never fails
 * the row: when it throws, the row stays created with a code (the design
 * exists and is audited; a retry with the same applyId answers the same
 * design and tries the switch again). setDefault is two writes (clear the
 * old monthly design, then set the new one), so a failure can land between
 * them; the old monthly design is then put back (_settleFailedDefault). The
 * code says only what a re-read proved:
 *   default_not_set  the monthly email design is the one it was before
 *                    (or there is still none)
 *   default_cleared  that could not be confirmed: the old monthly design
 *                    may be gone, so the email may use the classic layout
 * Workspace names and numbers are returned only where the caller has a role
 * (a foreign or hidden workspace stays anonymous).
 * Returns { results, summary, created, defaults }, for auditing:
 *   created   [{ workspaceId, designId, name }] the designs this call inserted
 *   defaults  [{ workspaceId, designId, name }] the designs this call made the
 *             monthly email design (not already it)
 */
async function applyTemplate({ organizationId, templateId, userId, body } = {}) {
  const { ids, applyId, name, setDefault, skipIfLinked } = _parseApplyBody(body);
  const template = await reportDesignService.loadOrgTemplate(organizationId, templateId);
  // One answer for the whole batch, before any workspace is looked at.
  await reportDesignService.assertProAllowed(organizationId, template.doc, { templateKey: template.baseTemplateKey });
  const designName = name || reportDesignService.cleanName(template.name) || 'Untitled report';
  // The idempotency key as stored: the client's applyId can never contain ':'.
  const applyKey = `${String(template._id)}:${applyId}`;

  const validIds = ids.filter(_isId);
  const workspaces = validIds.length
    ? await Workspace.find({ _id: { $in: validIds }, organizationId }).lean()
    : [];
  const byId = new Map(workspaces.map((w) => [String(w._id), w]));

  const results = [];
  const created = [];
  const defaults = [];

  /**
   * The 'created' row for `design` ({ _id, name, isDefault }), after the
   * optional monthly-design switch. Never throws: a failed switch is logged
   * and the row gets code default_not_set or default_cleared (see above).
   */
  const createdRow = async (row, ws, design) => {
    const out = { ...row, status: 'created', designId: String(design._id) };
    if (!setDefault) return out;
    const log = (what, err) =>
      console.error(
        `[report-templates] apply ${String(template._id)}: monthly design not set in workspace ${String(ws._id)}: ${what}`,
        err ? err.message : ''
      );
    const switched = () => {
      if (design.isDefault !== true) {
        defaults.push({ workspaceId: ws._id, designId: String(design._id), name: design.name });
      }
      return out;
    };
    // The design to put back if the switch fails half way.
    let prev;
    try {
      prev = await reportDesignService.getDefaultDesignId(ws._id);
    } catch (err) {
      // Nothing written yet: the monthly email design is as it was.
      log('could not read the current one', err);
      out.code = 'default_not_set';
      return out;
    }
    try {
      await reportDesignService.setDefault(ws._id, design._id);
      return switched();
    } catch (err) {
      log('the switch failed', err);
    }
    const now = await _settleFailedDefault(ws._id, design._id, prev);
    if (now === 'set') return switched();
    if (now === 'kept') {
      out.code = 'default_not_set';
    } else {
      log(`the previous one (${prev ? String(prev) : 'none'}) is not confirmed in place`);
      out.code = 'default_cleared';
    }
    return out;
  };

  for (const id of ids) {
    const ws = byId.get(id);
    const row = { workspaceId: id, workspaceNumber: null, workspaceName: null };
    if (!ws) {
      results.push({ ...row, status: 'failed', code: 'not_found' });
      continue;
    }
    try {
      const role = await resolveWorkspaceRole(ws, userId);
      if (role) {
        row.workspaceNumber = ws.workspaceNumber;
        row.workspaceName = ws.name;
      }
      if (!APPLY_ROLES.includes(role)) {
        results.push({ ...row, status: 'skipped', code: 'no_access' });
        continue;
      }
      if (ws.locked === true || ws.clientLocked === true) {
        results.push({ ...row, status: 'skipped', code: 'workspace_locked' });
        continue;
      }
      const replay = await ReportDesign.findOne({ workspaceId: ws._id, applyId: applyKey })
        .select('_id name isDefault')
        .lean();
      if (replay) {
        results.push(await createdRow(row, ws, replay));
        continue;
      }
      if (skipIfLinked) {
        // A design of THIS apply never counts as "already applied": a double
        // submit that landed between the replay check above and here is a
        // replay, settled by the duplicate-key path below.
        const linked = await ReportDesign.findOne({
          workspaceId: ws._id,
          orgTemplateId: template._id,
          applyId: { $ne: applyKey },
        })
          .select('_id')
          .lean();
        if (linked) {
          results.push({ ...row, status: 'skipped', code: 'already_applied', designId: String(linked._id) });
          continue;
        }
      }
      let design;
      try {
        design = await reportDesignService.createDesignFromOrgTemplate({
          workspaceId: ws._id,
          organizationId,
          userId,
          name: designName,
          template,
          applyId: applyKey,
        });
      } catch (err) {
        if (err && err.code === 11000) {
          // A concurrent request with the same applyId landed first.
          const winner = await ReportDesign.findOne({ workspaceId: ws._id, applyId: applyKey })
            .select('_id name isDefault')
            .lean();
          if (winner) {
            results.push(await createdRow(row, ws, winner));
            continue;
          }
        }
        throw err;
      }
      // Recorded before the monthly-design switch: the design exists from here
      // on, whatever happens next.
      created.push({ workspaceId: ws._id, designId: design.id, name: design.name });
      results.push(await createdRow(row, ws, { _id: design.id, name: design.name, isDefault: design.isDefault }));
    } catch (err) {
      if (err && err.status === 422 && err.code === 'design_limit') {
        results.push({ ...row, status: 'failed', code: 'design_limit' });
      } else {
        console.error(`[report-templates] apply ${String(template._id)} to workspace ${id} failed:`, err && err.message);
        results.push({ ...row, status: 'failed', code: 'error' });
      }
    }
  }

  const summary = { created: 0, skipped: 0, failed: 0 };
  for (const r of results) summary[r.status] += 1;
  return { results, summary, created, defaults, template: { id: String(template._id), name: template.name } };
}

module.exports = {
  MAX_TEMPLATES_PER_ORG,
  DESCRIPTION_MAX,
  MAX_APPLY_WORKSPACES,
  APPLY_ROLES,
  canManageTemplates,
  serializeTemplate,
  usageCounts,
  usageWorkspaces,
  listTemplates,
  getTemplate,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  applyTemplate,
};
