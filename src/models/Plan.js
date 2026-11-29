const mongoose = require('mongoose');

// Per the v4 plan-mode spec (writing-engine plan mode milestone M1):
// Plan is a separate collection (NOT a sub-document on Content) so plan
// history can grow independently of the 16MB document cap on Content.
// Citation refs target stable IDs + anchors_version, never line numbers,
// so they survive Mongo content changes without silent drift.

const differentiatorSchema = new mongoose.Schema(
  {
    competitorPath: { type: String, required: true },  // e.g. "/competitors/notion.com.md"
    gap: { type: String, required: true },
    ourMove: { type: String, required: true },
  },
  { _id: false }
);

const contextRefSchema = new mongoose.Schema(
  {
    path: { type: String, required: true },
    anchor: String,                                    // anchor id from file frontmatter
    anchorsVersion: Number,                            // recorded when citation was made
    quote: String,                                     // alternative to anchor: verbatim text
    reason: { type: String, required: true },
  },
  { _id: false }
);

const keyPointSchema = new mongoose.Schema(
  {
    text: { type: String, required: true },
    evidence: { type: [contextRefSchema], default: [] },
  },
  { _id: false }
);

// Section IDs must be safe slugs — they're used as keys into evidenceMap
// and as JSON Patch path segments. The validator's evidenceMap regex is
// /^\/evidenceMap\/[A-Za-z0-9_-]+$/ — keep the model and validator aligned.
const SECTION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

const plannedSectionSchema = new mongoose.Schema(
  {
    id: {
      type: String,
      required: true,
      match: [SECTION_ID_PATTERN, 'section.id must match /^[A-Za-z0-9_-]+$/'],
    },
    heading: { type: String, required: true },
    headingLevel: { type: Number, required: true, min: 1, max: 6 },
    keyPoints: { type: [keyPointSchema], default: [] },
    wordTarget: { type: Number, default: 0 },
    internalLinks: { type: [String], default: [] },
  },
  { _id: false }
);

const alternativeSchema = new mongoose.Schema(
  {
    label: { type: String, required: true },
    pros: { type: [String], default: [] },
    cons: { type: [String], default: [] },
    chosen: { type: Boolean, default: false },
    reason: { type: String, default: '' },
  },
  { _id: false }
);

const riskSchema = new mongoose.Schema(
  {
    description: { type: String, required: true },
    mitigation: { type: String, default: '' },
    severity: { type: String, enum: ['low', 'medium', 'high'], default: 'medium' },
  },
  { _id: false }
);

const openQuestionSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    question: { type: String, required: true },
    blocking: { type: Boolean, default: false },
    answer: { type: String, default: '' },
  },
  { _id: false }
);

const plannedSourceSchema = new mongoose.Schema(
  {
    url: { type: String, required: true },
    title: { type: String, default: '' },
    snippet: { type: String, default: '' },
    stance: { type: String, enum: ['supports', 'contradicts', 'background'], default: 'background' },
    addedAt: { type: Number, default: () => Date.now() },
  },
  { _id: false }
);

const PLAN_STATUSES = ['draft', 'proposed', 'approved', 'superseded', 'archived'];

const planSchema = new mongoose.Schema(
  {
    contentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Content',
      required: true,
      index: true,
    },
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
      index: true,
    },
    contentNumber: { type: Number, required: true },

    version: { type: Number, required: true, min: 1 },
    parentVersion: { type: Number, default: null },
    status: { type: String, enum: PLAN_STATUSES, default: 'draft' },

    // Strategic frame
    targetAudience: { type: String, default: '' },
    angle: { type: String, default: '' },
    thesis: { type: String, default: '' },
    differentiation: { type: [differentiatorSchema], default: [] },

    // Structural
    sections: { type: [plannedSectionSchema], default: [] },
    wordBudget: { type: Number, default: 0 },
    // B66: limits the WRITER stated ("6 to 8 sections", "1,800 words"). When
    // set they beat the benchmark floors in planValidator and in the engine's
    // mirrored check. 0 = not stated.
    constraints: {
      minSections: { type: Number, default: 0, min: 0 },
      maxSections: { type: Number, default: 0, min: 0 },
      targetWords: { type: Number, default: 0, min: 0 },
    },

    // Evidence — section.id → refs
    // Map allows arbitrary keys; sub-schema not enforced on Map values, so we
    // validate ContextRef shape in planValidator instead.
    evidenceMap: { type: mongoose.Schema.Types.Mixed, default: {} },
    sources: { type: [plannedSourceSchema], default: [] },

    // Deliberation
    alternatives: { type: [alternativeSchema], default: [] },
    risks: { type: [riskSchema], default: [] },
    openQuestions: { type: [openQuestionSchema], default: [] },

    // Verification
    predictedSeoScore: { type: Number, default: 0, min: 0, max: 100 },
    evidenceVerified: { type: Boolean, default: false },

    approvedAt: { type: Number, default: null },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },

    // QA R5 follow-up (N1): the mode the article was in when it entered plan
    // mode for this plan (/plan/enter, /plan/reopen, /plan/fast). Unset on
    // plans made before the field. /plan/withdraw puts the article back in
    // this mode when it sets the plan aside unwritten.
    enteredFromMode: { type: String, enum: ['chat', 'execute'] },

    // QA R6 N13: 'fast' for the one-click outline /plan/fast builds from the
    // brief (and the plans carried from it). The completeness check holds such
    // an outline to the outline rules only (planValidator isQuickOutline).
    // Unset for a plan the planner builds. Not writable by a plan PATCH.
    origin: { type: String, enum: ['fast'] },

    // QA R9 8: why an open plan was archived without the writer discarding it.
    // 'article_has_content': plans are only for new articles, so a draft or
    // proposed plan on an article with content is closed when the editor loads
    // it (closeOpenPlansForExistingArticle). Unset otherwise. Not PATCH-writable.
    closedReason: { type: String, enum: ['article_has_content'] },
  },
  { timestamps: true }
);

// Unique compound prevents the race where two concurrent enter/reopen calls
// both compute the same next version. The unique constraint on E11000 lets
// the controller retry and fall back to the existing draft. (-1 sort is just
// query optimization on top of the same index.)
planSchema.index({ contentId: 1, version: 1 }, { unique: true });
planSchema.index({ contentId: 1, status: 1 });

// Defense-in-depth: only one plan per content may sit in `proposed` or
// `approved` at a time. The controller has TOCTOU guards (findProposed
// before create, etc.) but a concurrent racing approve/propose could still
// leave two plans in the same active status. Partial-filter unique indexes
// turn that race into an E11000 the controller's handleSaveError catches,
// rather than silent corruption that breaks scoring/conformance later.
planSchema.index(
  { contentId: 1 },
  { unique: true, partialFilterExpression: { status: 'proposed' }, name: 'one_proposed_per_content' }
);
planSchema.index(
  { contentId: 1 },
  { unique: true, partialFilterExpression: { status: 'approved' }, name: 'one_approved_per_content' }
);

// --- Static helpers used by controller + tests ---

planSchema.statics.STATUSES = PLAN_STATUSES;

planSchema.statics.findActive = function (contentId) {
  return this.findOne({ contentId, status: 'approved' });
};

planSchema.statics.findDraft = function (contentId) {
  return this.findOne({ contentId, status: 'draft' }).sort({ version: -1 });
};

planSchema.statics.findProposed = function (contentId) {
  return this.findOne({ contentId, status: 'proposed' }).sort({ version: -1 });
};

planSchema.statics.findLatestVersion = async function (contentId) {
  const latest = await this.findOne({ contentId }).sort({ version: -1 }).select('version');
  return latest ? latest.version : 0;
};

planSchema.statics.findHistory = function (contentId) {
  return this.find({ contentId }).sort({ version: -1 });
};

// ─── Status-transition helpers (called from controller) ───────────────────
//
// These are explicit functions, not Mongoose hooks. Hooks would couple Plan
// saves to Content writes silently — easy to trigger unintentionally during
// JSON Patch edits. Explicit calls keep the side effects auditable.

/**
 * Approve a draft/proposed plan. Side effects:
 *   - This plan: status=approved, approvedAt set, approvedBy set
 *   - Any prior approved plan for same content: superseded
 *   - Content: mode=execute, activePlanId=this plan
 */
planSchema.statics.approveAndReconcile = async function (planId, userId) {
  const Content = require('./Content');
  const plan = await this.findById(planId);
  if (!plan) throw new Error('Plan not found');
  if (plan.status !== 'draft' && plan.status !== 'proposed') {
    throw new Error(`Cannot approve plan with status "${plan.status}"`);
  }

  // Supersede prior approved plans for the same content
  await this.updateMany(
    { contentId: plan.contentId, status: 'approved', _id: { $ne: plan._id } },
    { $set: { status: 'superseded' } }
  );

  plan.status = 'approved';
  plan.approvedAt = Date.now();
  if (userId) plan.approvedBy = userId;
  await plan.save();

  await Content.updateOne(
    { _id: plan.contentId },
    { $set: { mode: 'execute', activePlanId: plan._id } }
  );

  return plan;
};

/**
 * The mode an article goes back to on a revived outline when `plan` is set
 * aside (/plan/withdraw) or discarded (/plan/reject): the one it was in before
 * it entered plan mode for `plan` (QA R5 follow-up N1: enteredFromMode). A
 * finished draft sat in chat mode, an unfinished one in execute mode. For a
 * plan made before the field, the caller's `isFinished(revived)` decides:
 * chat when it holds, else execute (planClosure.finishedDraftCheck: only a
 * draft a system limit cut short goes back on the draft path, QA R6 N1).
 */
async function modeBeforePlanning(plan, revived, isFinished) {
  if (plan.enteredFromMode === 'chat' || plan.enteredFromMode === 'execute') return plan.enteredFromMode;
  return (await isFinished(revived)) ? 'chat' : 'execute';
}

/**
 * Reject a draft/proposed plan. Archives it.
 *
 * Revival semantics: if this plan was a revision (parentVersion set) of an
 * approved-then-superseded parent, re-promote the parent. The user is
 * scrapping the revision, not abandoning their previously-blessed plan.
 * (Bug 3 fix — without this, rejecting a revision silently strands the user
 * in chat mode with no active plan even though v1 was approved.)
 *
 * The article goes back to the mode it was in before the revision was planned
 * (modeBeforePlanning; QA R5 follow-up). It always went to execute mode, so a
 * FINISHED draft reopened with /plan/reopen and then discarded landed on the
 * draft path: "Writing your draft." for a typed edit, a repeat "Your draft is
 * ready", and /plan answering 409 until a Reopen. Without `isFinished` (other
 * callers) a plan made before the field revives in execute mode, as before.
 *
 * If no parent to revive: flip Content to chat and null activePlanId.
 *
 * @param {*} planId
 * @param {{isFinished?: (revived: object) => boolean|Promise<boolean>}} [opts]
 * @returns {{plan: PlanDocument, revivedParent: PlanDocument|null, mode: string}}
 */
planSchema.statics.rejectAndReconcile = async function (planId, { isFinished = () => false } = {}) {
  const Content = require('./Content');
  const plan = await this.findById(planId);
  if (!plan) throw new Error('Plan not found');
  if (plan.status !== 'draft' && plan.status !== 'proposed') {
    throw new Error(`Cannot reject plan with status "${plan.status}"`);
  }
  plan.status = 'archived';
  await plan.save();

  // Revival path
  if (plan.parentVersion != null) {
    const parent = await this.findOne({
      contentId: plan.contentId,
      version: plan.parentVersion,
      status: 'superseded',
    });
    if (parent) {
      parent.status = 'approved';
      await parent.save();
      const mode = await modeBeforePlanning(plan, parent, isFinished);
      await Content.updateOne(
        { _id: plan.contentId },
        { $set: { mode, activePlanId: parent._id } }
      );
      return { plan, revivedParent: parent, mode };
    }
  }

  // No revival — fall through to chat mode
  await Content.updateOne(
    { _id: plan.contentId, activePlanId: plan._id },
    { $set: { mode: 'chat', activePlanId: null } }
  );
  await Content.updateOne(
    { _id: plan.contentId, mode: 'plan' },
    { $set: { mode: 'chat' } }
  );

  return { plan, revivedParent: null, mode: 'chat' };
};

/**
 * QA R9 8: close every draft and proposed plan of an article that already has
 * content (services/planClosure.closeIfArticleHasBody decides when). The same
 * outcome as the writer discarding the newest one (rejectAndReconcile): an
 * approved outline it revised comes back, in the mode the article was in
 * before (modeBeforePlanning), else the article goes back to chat mode.
 *
 * Unlike rejectAndReconcile:
 *   - the status flips are conditional updates, not save() (as in
 *     withdrawUnwrittenAndReconcile): a legacy plan that no longer validates
 *     must not leave the article half closed;
 *   - the Content writes pass { timestamps: false }: closing a plan is not an
 *     edit, so the article keeps its updatedAt (the article list's "last
 *     edited" and its order), like contentController's non-edit writes. The
 *     article's blocks, revision and versions are never written.
 * Idempotent: a second call (another tab loading at once) finds nothing open.
 *
 * @param {object} content
 * @param {{isFinished?: (revived: object) => boolean|Promise<boolean>}} [opts]
 * @returns {Promise<{closed: boolean, closedPlans: Array<{_id, version}>,
 *   mode: string, activePlanId?: *, revivedParent: object|null}>}
 *   activePlanId is set only when it changed.
 */
planSchema.statics.closeOpenPlansForExistingArticle = async function (content, { isFinished = () => false } = {}) {
  const Content = require('./Content');
  const contentId = content._id;
  const open = await this.find({ contentId, status: { $in: ['draft', 'proposed'] } }).sort({ version: -1 });
  const closedPlans = [];
  for (const plan of open) {
    const r = await this.updateOne(
      { _id: plan._id, status: { $in: ['draft', 'proposed'] } },
      { $set: { status: 'archived', closedReason: 'article_has_content' } },
    );
    if (r && r.modifiedCount > 0) closedPlans.push({ _id: plan._id, version: plan.version, parentVersion: plan.parentVersion, enteredFromMode: plan.enteredFromMode });
  }
  const noTimestamps = { timestamps: false };

  // Revival, as rejectAndReconcile, from the newest plan closed.
  const newest = closedPlans[0];
  if (newest && newest.parentVersion != null) {
    const parent = await this.findOne({ contentId, version: newest.parentVersion, status: 'superseded' });
    if (parent) {
      const flipped = await this.updateOne({ _id: parent._id, status: 'superseded' }, { $set: { status: 'approved' } })
        .catch((err) => {
          // one_approved_per_content: another outline is approved. Leave that
          // one in place and close to chat mode below.
          console.error(`[plan] close: could not bring back outline v${parent.version}:`, err.message);
          return null;
        });
      if (flipped && flipped.modifiedCount > 0) {
        parent.status = 'approved';
        const mode = await modeBeforePlanning(newest, parent, isFinished);
        await Content.updateOne({ _id: contentId }, { $set: { mode, activePlanId: parent._id } }, noTimestamps);
        return { closed: true, closedPlans: strip(closedPlans), mode, activePlanId: parent._id, revivedParent: parent };
      }
    }
  }

  // No revival: chat mode. activePlanId is cleared only when it pointed at a
  // plan closed here (an approved outline the draft was carried from stays).
  let activePlanId;
  const pointedAtClosed = content.activePlanId
    && closedPlans.some((p) => String(p._id) === String(content.activePlanId));
  if (pointedAtClosed) {
    await Content.updateOne({ _id: contentId, activePlanId: content.activePlanId }, { $set: { mode: 'chat', activePlanId: null } }, noTimestamps);
    activePlanId = null;
  }
  const moved = await Content.updateOne({ _id: contentId, mode: 'plan' }, { $set: { mode: 'chat' } }, noTimestamps);
  const modeClosed = !!moved && moved.modifiedCount > 0;
  // Closed by THIS call: a plan it archived, or plan mode with no plan at all.
  // A call that found a plan another one archived first (two tabs loading at
  // once) closed nothing, so only one load shows the notice.
  // QA R9 final review: a call that found nothing open because another load
  // archived the plan a moment ago (between that load's archive and its mode
  // write) also moves the mode here. Only a mode with no plan ever closed
  // for this reason is this call's close, so two loads still show one notice.
  const closedByAnother = closedPlans.length === 0 && open.length === 0 && modeClosed
    && !!(await this.exists({ contentId, status: 'archived', closedReason: 'article_has_content' }));
  const closed = closedPlans.length > 0 || (open.length === 0 && modeClosed && !closedByAnother);
  const result = { closed, closedPlans: strip(closedPlans), mode: 'chat', revivedParent: null };
  if (activePlanId !== undefined) result.activePlanId = activePlanId;
  // An article outside plan mode keeps its mode (a stray draft beside an
  // approved outline in execute mode).
  if (!modeClosed && !pointedAtClosed && content.mode && content.mode !== 'plan') result.mode = content.mode;
  return result;

  function strip(list) {
    return list.map((p) => ({ _id: p._id, version: p.version }));
  }
};

/**
 * Archive a plan (terminal state from any non-approved status). Reconciles
 * Content.activePlanId if it pointed here.
 */
planSchema.statics.archiveAndReconcile = async function (planId) {
  const Content = require('./Content');
  const plan = await this.findByIdAndUpdate(
    planId,
    { $set: { status: 'archived' } },
    { new: true }
  );
  if (!plan) throw new Error('Plan not found');
  await Content.updateOne(
    { _id: plan.contentId, activePlanId: plan._id },
    { $set: { activePlanId: null } }
  );
  return plan;
};

/**
 * QA B91: set aside an approved outline that has not produced its article yet
 * (content.activePlanId while it differs from articleGeneratedPlanId). While
 * such an outline is active, every AI run on the article is its article write,
 * so an article with no allowance left could not use the AI at all, and no
 * exit led back. Side effects:
 *   - Content goes back to the outline its current draft was written from
 *     (articleGeneratedPlanId, revived from superseded); or, when that outline
 *     is not there to revive (a draft written outside plan mode), to chat mode
 *     with no active plan.
 *   - On the revived outline, the article goes back to the mode it was in
 *     before it was planned again (QA R5 integration F3, follow-up N1): the
 *     unwritten plan's `enteredFromMode`, recorded when the article entered
 *     plan mode for it. A finished draft sat in chat mode and goes back there;
 *     an unfinished one sat in execute mode, so Continue writing picks it up.
 *     Execute mode for a finished draft made every typed edit a draft run
 *     ("Writing your draft.", the "Your draft is ready" toast again) and closed
 *     /plan until a Reopen. Plans made before the field fall back to the
 *     caller's `isFinished(prior)` (see modeBeforePlanning).
 *   - The unwritten outline is archived (it stays in the plan history).
 * The article ends on an outline that already produced its generation (or on
 * none), so no run becomes a free regeneration (isPlanArticleWrite needs
 * execute mode on an outline other than articleGeneratedPlanId).
 *
 * The Content write is conditional on the article still being on that
 * outline, and runs first: a concurrent approve/reopen wins and nothing else
 * changes. Archived before the revival (one approved plan per content).
 *
 * @param {object} content
 * @param {{isFinished?: (prior: object) => boolean|Promise<boolean>}} [opts]
 * @returns {Promise<{withdrawn, restored, mode}|null>} null when the article moved on
 */
planSchema.statics.withdrawUnwrittenAndReconcile = async function (content, { isFinished = () => false } = {}) {
  const Content = require('./Content');
  if (!content || !content.activePlanId) return null;
  const unwritten = await this.findOne({ _id: content.activePlanId, contentId: content._id, status: 'approved' });
  if (!unwritten) return null;
  const prior = content.articleGeneratedPlanId
    ? await this.findOne({ _id: content.articleGeneratedPlanId, contentId: content._id, status: 'superseded' })
    : null;

  const mode = prior ? await modeBeforePlanning(unwritten, prior, isFinished) : 'chat';
  const moved = await Content.findOneAndUpdate(
    { _id: content._id, mode: 'execute', activePlanId: unwritten._id },
    { $set: { mode, activePlanId: prior ? prior._id : null } },
  );
  if (!moved) return null;

  // R5 review (N1): the status flips are plain conditional updates, like
  // approveAndReconcile's updateMany, not doc.save(). save() validates the
  // whole plan, so a legacy plan that no longer validates threw AFTER the
  // Content move and left the article on the old outline while that outline
  // stayed superseded and the unwritten one stayed approved.
  await this.updateOne({ _id: unwritten._id, status: 'approved' }, { $set: { status: 'archived' } });
  unwritten.status = 'archived';
  if (prior) {
    await this.updateOne({ _id: prior._id, status: 'superseded' }, { $set: { status: 'approved' } });
    prior.status = 'approved';
  }
  return { withdrawn: unwritten, restored: prior || null, mode };
};

module.exports = mongoose.model('Plan', planSchema);
module.exports.PLAN_STATUSES = PLAN_STATUSES;
