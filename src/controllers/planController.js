/**
 * Plan controller — M1 of the writing-engine plan-mode build.
 *
 * Endpoints (all under /api/workspace/:workspaceNumber/content/:contentNumber):
 *   POST   /plan/enter      — flip to mode=plan, ensure a draft Plan exists
 *   GET    /plan            — current plan (proposed > draft > active)
 *   PATCH  /plan            — apply JSON Patch ops (user or agent)
 *   POST   /plan/approve    — approved + mode=execute + activePlanId set
 *   POST   /plan/reject     — archived + mode=chat
 *   POST   /plan/reopen     — supersede current, create new draft v+1
 *   POST   /plan/continue   — no state change; returns current draft for resume
 *   GET    /plan/history    — version list
 *
 * Auth + workspace/content scoping match the existing analysisController
 * pattern (workspace members OR owner).
 */

const Content = require('../models/Content');
const Plan = require('../models/Plan');
const AgentUsageLog = require('../models/AgentUsageLog');
const planValidator = require('../services/planValidator');
const { PLAN_ORIGIN_FAST } = planValidator;
const { applyPatch } = require('../services/jsonPatch');
const { buildSkeleton, buildValidatorBrief } = require('../services/planSkeleton');
const { benchmarkToContentBrief } = require('../services/benchmarkToContentBrief');
const writingEngine = require('../services/writingEngine');
const { statedConstraints } = require('../services/writerConstraints');
// QA R9 8: plans are only for new, empty articles (services/planClosure.js).
const { hasArticleBody } = require('../services/articleBody');
const {
  refusePlanOnArticleWithBody, closeIfArticleHasBody, closedOnLoadOf, finishedDraftCheck,
} = require('../services/planClosure');

// ─── Error mapping (Bug 5 fix) ────────────────────────────────────────
//
// Mongoose ValidationError carries structured per-field info — surface it as
// 400 instead of the generic 500. Also catches subdoc match-pattern failures
// (e.g. section.id slug pattern). Returns true if it handled the error.
function handleSaveError(err, res) {
  if (err && err.name === 'ValidationError') {
    const failures = Object.entries(err.errors || {}).map(([path, e]) => ({
      path,
      message: e.message,
      kind: e.kind,
    }));
    if (!res.headersSent) {
      res.status(400).json({ error: 'Validation failed', failures });
    }
    return true;
  }
  if (err && err.name === 'CastError') {
    if (!res.headersSent) {
      res.status(400).json({ error: 'Invalid input', path: err.path });
    }
    return true;
  }
  return false;
}

// Mongo duplicate-key error from the unique (contentId, version) index. Used
// by the enter/reopen race retry (Bug 1 fix).
function isDuplicateKey(err) {
  return err && err.code === 11000;
}


// F1/B1: the workspace + role are already resolved by the rwr middleware on
// every plan route (req.workspace). The old legacy `members[] OR userId`
// re-query here IGNORED that and 404'd every org-scoped teammate (modern
// membership lives in OrgMember). Scope content to the resolved workspace.
async function resolveContent(req, res) {
  const { contentNumber } = req.params;
  const content = await Content.findByNumber(req.workspace._id, contentNumber, undefined, { versions: false });
  if (!content) {
    res.status(404).json({ error: 'Content not found' });
    return null;
  }
  // B4: locked content (e.g. paid-created content on a downgraded free tier)
  // must not leak its data or accept AI/plan mutations. Same gate as
  // contentController.getContent — closes the plan-route bypass of that gate.
  if (content.locked) {
    res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });
    return null;
  }
  return content;
}


// B44: would rejecting this draft bring an approved outline back? Computed
// here, by the same rule Plan.rejectAndReconcile applies, so the client can
// label its exit ("Discard plan" vs "Back to the approved outline") without
// guessing from parentVersion (reopen sets parentVersion for ANY prior, while
// revival needs a superseded parent).
async function rejectRevivesApproved(plan) {
  if (!plan || plan.parentVersion == null) return false;
  if (plan.status !== 'draft' && plan.status !== 'proposed') return false;
  const parent = await Plan.findOne({
    contentId: plan.contentId,
    version: plan.parentVersion,
    status: 'superseded',
  }).select('_id');
  return !!parent;
}

// ─── Section heading hygiene (QA B66) ────────────────────────────────
// A reopened plan came back with three sections listed twice and the article
// title added as a section. Approve refuses such a plan, but only at the end;
// the edit that causes it is refused here, where the planner can still fix it.

// Same identity the engine joins plan and document on: lower-cased words with
// punctuation dropped for Latin headings, the full text for other scripts.
function headingKey(heading) {
  const text = String(heading || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (/[^\x00-\x7f]/.test(text.replace(/[\u2010-\u2027\u2030-\u205e]/g, ''))) return `text:${text}`;
  const slug = text.replace(/[^a-z0-9._\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  return slug || `text:${text}`;
}

function headingCounts(sections) {
  const counts = new Map();
  for (const sec of Array.isArray(sections) ? sections : []) {
    if (!sec || !sec.heading) continue;
    const k = headingKey(sec.heading);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return counts;
}

/**
 * Problems a change INTRODUCES. A plan that already has a repeated heading (a
 * plan saved before this check) can still be edited, including to fix it: only
 * a change that adds a repeat, or adds a section named like the article title,
 * is refused.
 */
function introducedHeadingProblems(before, after, title) {
  const failures = [];
  const was = headingCounts(before);
  const now = headingCounts(after);
  const titleKey = title ? headingKey(title) : '';
  const named = new Set();
  for (const sec of Array.isArray(after) ? after : []) {
    if (!sec || !sec.heading) continue;
    const k = headingKey(sec.heading);
    if (named.has(k)) continue;
    named.add(k);
    if (now.get(k) > Math.max(1, was.get(k) || 0)) {
      failures.push({
        rule: 'sections.heading.duplicate',
        message: `The plan already has a section called "${sec.heading}". Change that section instead of adding it again.`,
      });
    }
    if (titleKey && k === titleKey && !was.has(k)) {
      failures.push({
        rule: 'sections.heading.title',
        message: `"${sec.heading}" is the article title, so it cannot also be a section.`,
      });
    }
  }
  return failures;
}

// An FAQ section heading, by the one FAQ heading rule (services/faqHeading.js,
// twin of the engine's seo.IsFAQHeadingText): QA R5 F8, a planned "Questions
// and answers" or "F.A.Q." section is the FAQ too.
const { isFaqHeadingText } = require('../services/faqHeading');

/**
 * Fit a generated outline to the writer's stated limits and drop repeats and
 * the title. Returns a new array; the input is not changed.
 */
function fitSectionsToConstraints(sections, constraints, title) {
  const titleKey = title ? headingKey(title) : '';
  const seen = new Set();
  let out = [];
  // The article's length as the generator split it over its sections.
  let planned = 0;
  let generated = 0;
  for (const sec of Array.isArray(sections) ? sections : []) {
    if (!sec || !sec.heading) continue;
    planned += Number(sec.wordTarget) || 0;
    generated++;
    const k = headingKey(sec.heading);
    if (seen.has(k) || (titleKey && k === titleKey)) continue;
    seen.add(k);
    out.push({ ...sec });
  }
  const max = Number(constraints && constraints.maxSections) || 0;
  if (max > 0 && out.length > max) {
    // Keep the closing section (usually the conclusion) and a planned FAQ,
    // then the first sections, in plan order. QA B66: keeping "the first
    // max-1 and the last" cut an FAQ placed just before the conclusion first.
    // The FAQ is only kept over a body section when at least one body section
    // still fits (a maximum of 3 or more).
    if (max === 1) {
      out = out.slice(0, 1);
    } else {
      const keep = new Set([out.length - 1]);
      const faq = out.findIndex((sec) => isFaqHeadingText(sec.heading));
      if (faq !== -1 && max >= 3) keep.add(faq);
      for (let i = 0; i < out.length && keep.size < max; i++) keep.add(i);
      out = out.filter((_, i) => keep.has(i));
    }
  }
  // The article's words go to the sections that are kept: the writer's
  // stated total, else (when a section was cut, or dropped as a repeat or as
  // the title) the length the generator split over all of them. QA R5
  // follow-up (B66, stage 2 test): a cut to 4 of 6 sections kept each
  // section's 158-word share, so the outline came to 634 of 950 words and
  // failed its own word budget check.
  const words = Number(constraints && constraints.targetWords) || 0;
  const target = words > 0 ? words : (out.length < generated ? planned : 0);
  if (target > 0 && out.length > 0) out = shareWords(out, target, planned);
  return out;
}

// QA R5 follow-up (N1): the mode an article leaves for plan mode, kept on the
// plan as `enteredFromMode` so /plan/withdraw can put the article back in it.
// Only chat and execute are modes to go back to.
function enteredFrom(mode) {
  return mode === 'chat' || mode === 'execute' ? { enteredFromMode: mode } : {};
}

/**
 * Split target words over the fitted sections. The FAQ keeps its share of the
 * article as the outline gave it (planned is the outline's total), so a cut
 * does not inflate it; the other sections share the rest in proportion to
 * their own targets. Without any targets, an even split. Each section gets at
 * least 40 words, rounded to 10.
 */
function shareWords(sections, target, planned) {
  const wt = (sec) => Number(sec.wordTarget) || 0;
  const round10 = (n) => Math.max(40, Math.round(n / 10) * 10);
  const kept = sections.reduce((n, sec) => n + wt(sec), 0);
  if (kept <= 0) return sections.map((sec) => ({ ...sec, wordTarget: round10(target / sections.length) }));
  const faq = sections.length > 1 ? sections.findIndex((sec) => isFaqHeadingText(sec.heading) && wt(sec) > 0) : -1;
  const faqWords = faq === -1 ? 0 : round10((wt(sections[faq]) * target) / (planned > 0 ? planned : kept));
  const others = kept - (faq === -1 ? 0 : wt(sections[faq]));
  const rest = target - faqWords;
  return sections.map((sec, i) => ({
    ...sec,
    wordTarget: i === faq ? faqWords
      : round10(others > 0 ? (wt(sec) / others) * rest : rest / (sections.length - 1)),
  }));
}

// ─── POST /plan/enter ─────────────────────────────────────────────────

const enter = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    // QA R9 8: no plan on an article that already has content.
    if (refusePlanOnArticleWithBody(content, res)) return;

    // 409: another tab/session is awaiting approval — don't start a parallel one.
    const proposed = await Plan.findProposed(content._id);
    if (proposed) {
      return res.status(409).json({
        error: 'A plan is awaiting approval for this content',
        code: 'PLAN_PROPOSED',
        planId: proposed._id,
      });
    }

    // 409: content is in execute mode. Starting a fresh plan would silently
    // abandon the active one. Caller must explicitly /plan/reopen (carries
    // forward) or pass ?force=true to start clean. (Bug 7 fix.)
    const force = req.query && req.query.force === 'true';
    const wasExecuteMode = content.mode === 'execute';
    if (wasExecuteMode && !force) {
      return res.status(409).json({
        error:
          'This article already has an approved outline. Reopen the plan to change it.',
        code: 'IN_EXECUTE_MODE',
        activePlanId: content.activePlanId,
      });
    }

    // Force-clear when transitioning out of execute mode: don't leave a
    // stale activePlanId pointing at the abandoned approved plan, and
    // mark that plan as superseded so reads don't treat it as current.
    // (Bug #1 from second-round review.)
    if (wasExecuteMode && force && content.activePlanId) {
      await Plan.updateOne(
        { _id: content.activePlanId, status: 'approved' },
        { $set: { status: 'superseded' } }
      );
      content.activePlanId = null;
    }

    const priorMode = content.mode || 'chat';
    if (content.mode !== 'plan') {
      content.mode = 'plan';
      await content.save();
    }
    const modeChanged = priorMode !== 'plan';

    // Reuse an in-progress draft if there is one
    let plan = await Plan.findDraft(content._id);
    if (plan && modeChanged && enteredFrom(priorMode).enteredFromMode) {
      // N1: the article just left `priorMode` for this draft.
      await Plan.updateOne({ _id: plan._id }, { $set: enteredFrom(priorMode) });
      plan.enteredFromMode = priorMode;
    }
    if (!plan) {
      // QA B99: a drafted article is back in chat mode with its approved plan
      // still active. /plan there used to start an EMPTY plan, so "add one
      // section, keep everything else" reached a planner that could not see
      // the outline. The new draft starts from the approved outline instead.
      // The approved plan is NOT superseded: it stays the article's plan until
      // the new one is approved (approve supersedes it), and discarding the
      // new draft leaves the article in chat mode on that plan, as before.
      let carryFrom = null;
      if (content.activePlanId) {
        const active = await Plan.findById(content.activePlanId);
        if (active && active.status === 'approved') carryFrom = active;
      }
      // Race-safe create: a concurrent enter call may have already created
      // a draft at the version we computed. The unique (contentId, version)
      // index (Bug 1 fix) returns E11000; we retry by re-reading the latest
      // version or falling back to the now-existing draft.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const latest = await Plan.findLatestVersion(content._id);
          plan = await Plan.create({
            ...buildSkeleton({
              content,
              version: latest + 1,
              parentVersion: carryFrom ? carryFrom.version : null,
              carryFrom,
            }),
            ...enteredFrom(priorMode),
          });
          break;
        } catch (err) {
          if (!isDuplicateKey(err)) throw err;
          const existing = await Plan.findDraft(content._id);
          if (existing) {
            plan = existing;
            break;
          }
          // Race winner created at same version but it's not a draft — bump and retry
        }
      }
      if (!plan) {
        return res.status(503).json({
          error: 'Could not allocate a plan version (too many concurrent writes)',
        });
      }
    }

    res.status(200).json({
      plan,
      mode: content.mode,
      event: {
        type: 'plan_entered',
        planId: plan._id,
        version: plan.version,
        modeChanged: modeChanged ? { from: priorMode, to: 'plan' } : null,
      },
    });
  } catch (err) {
    if (handleSaveError(err, res)) return;
    console.error('plan/enter error:', err);
    res.status(500).json({ error: err.message || 'Failed to enter plan mode' });
  }
};

// ─── GET /plan ────────────────────────────────────────────────────────

const get = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    // QA R9 8: the editor reads this on every load, so this is where an open
    // plan on an article with content is closed (the article is not changed).
    // `closedOnLoad` is set only on the request that closed it, so the editor
    // says so once; `articleHasBody` is the server's view of the saved blocks.
    // Both are additive; an older client ignores them.
    const closure = await closeIfArticleHasBody(content);
    const extra = { articleHasBody: hasArticleBody(content.blocks), closedOnLoad: closedOnLoadOf(closure) };

    // B44: `mode` is the server's own answer (the client used to infer it from
    // the plan's status), and `rejectRevivesApproved` labels the exit control.
    // Both are additive; an older client ignores them.
    const mode = content.mode || 'chat';
    const proposed = await Plan.findProposed(content._id);
    if (proposed) {
      return res.json({ plan: proposed, kind: 'proposed', mode, rejectRevivesApproved: await rejectRevivesApproved(proposed), ...extra });
    }

    const draft = await Plan.findDraft(content._id);
    if (draft) {
      return res.json({ plan: draft, kind: 'draft', mode, rejectRevivesApproved: await rejectRevivesApproved(draft), ...extra });
    }

    if (content.activePlanId) {
      const active = await Plan.findById(content.activePlanId);
      if (active) return res.json({ plan: active, kind: 'approved', mode, rejectRevivesApproved: false, ...extra });
    }

    res.json({ plan: null, kind: null, mode, rejectRevivesApproved: false, ...extra });
  } catch (err) {
    console.error('plan/get error:', err);
    res.status(500).json({ error: err.message || 'Failed to get plan' });
  }
};

// ─── PATCH /plan ──────────────────────────────────────────────────────

const patch = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    const { ops } = req.body || {};
    const opCheck = planValidator.validateOps(ops);
    if (!opCheck.ok) {
      return res.status(400).json({
        error: 'Invalid patch ops',
        failures: opCheck.failures,
      });
    }

    // Only the latest draft or proposed plan is patchable
    let plan = await Plan.findProposed(content._id);
    if (!plan) plan = await Plan.findDraft(content._id);
    if (!plan) {
      return res.status(404).json({
        error: 'No editable plan exists. Call /plan/enter first.',
        code: 'NO_DRAFT',
      });
    }

    // CE10 stale-outline guard: hand edits address sections by position, so
    // the editor may send the outline it edited (`expectSections`). When the
    // stored outline differs (another tab, an AI run), nothing is applied.
    if (Array.isArray(req.body && req.body.expectSections)
        && !planValidator.sameOutline(req.body.expectSections, plan.toObject().sections)) {
      return res.status(409).json({
        error: 'The outline changed since this card was shown. Nothing was saved. Check it and try again.',
        code: 'PLAN_CHANGED',
      });
    }

    // Apply patch to a plain object copy, then assign back. Mongoose Mixed
    // fields (evidenceMap) need markModified to persist.
    const pojo = plan.toObject();
    // evidenceMap is declared `{ type: Mixed, default: {} }`, but Mongoose's
    // `minimize` (on by default) STRIPS empty objects on save — so the default
    // is applied in memory, dropped on write, and comes back `undefined`. Every
    // `add /evidenceMap/<sectionId>` then failed with "parent is null/undefined"
    // (jsonPatch requires an existing parent), which is a hard block: plan mode
    // requires evidence on key points, so the agent could never land a section.
    // Observed live as 26 turns of identical 400s and a plan with 0 sections.
    // Materialise the parent here, at the only place that patches it.
    if (!pojo.evidenceMap || typeof pojo.evidenceMap !== 'object') pojo.evidenceMap = {};
    try {
      applyPatch(pojo, ops);
    } catch (patchErr) {
      return res.status(400).json({ error: patchErr.message });
    }

    // CE10 Critical 1: a section added with only a heading is a section.
    pojo.sections = planValidator.normalizeSections(pojo.sections);

    // B66: refuse a change that adds a repeated section or the title as a section.
    const headingFailures = introducedHeadingProblems(plan.toObject().sections, pojo.sections, content.title);
    if (headingFailures.length > 0) {
      return res.status(400).json({
        error: headingFailures.map((f) => f.message).join(' '),
        code: 'PLAN_SECTION_REPEATED',
        failures: headingFailures,
      });
    }

    // Reassign whitelisted fields only — never trust the patch to touch
    // status/version/contentId/etc even if the validator missed something.
    const writableFields = [
      'targetAudience', 'angle', 'thesis', 'differentiation',
      'sections', 'wordBudget', 'constraints', 'evidenceMap', 'sources',
      'alternatives', 'risks', 'openQuestions',
    ];
    for (const f of writableFields) plan[f] = pojo[f];
    plan.markModified('evidenceMap');
    await plan.save();

    res.json({ plan });
  } catch (err) {
    if (handleSaveError(err, res)) return;
    console.error('plan/patch error:', err);
    res.status(500).json({ error: err.message || 'Failed to patch plan' });
  }
};

// ─── POST /plan/approve ───────────────────────────────────────────────

const approve = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    // QA R9 8: "Write the draft" is only for a new article.
    if (refusePlanOnArticleWithBody(content, res)) return;

    let plan = await Plan.findProposed(content._id);
    if (!plan) plan = await Plan.findDraft(content._id);
    if (!plan) {
      return res.status(404).json({ error: 'No plan to approve' });
    }

    // CE10 Critical 1: checks warn, they never block. Only an outline with no
    // sections, or a section with no heading, is refused; the rest (word
    // total, FAQ place, sources, section count) comes back as `warnings`.
    // Brief must be built from Content's real fields, NOT content.contentBrief
    // (that's a different shape from the analysis pipeline). See Bug #3.
    const brief = buildValidatorBrief(content);
    const check = planValidator.checkPlanForWriting(plan.toObject(), brief);
    if (!check.ok) {
      return res.status(400).json({
        error: 'The outline cannot be written yet',
        failures: check.blockers,
      });
    }

    // QA B91: approving puts the article in execute mode on this outline, and
    // from then on EVERY AI run on it is the outline's article write
    // (isPlanArticleWrite: slot-gated whatever the request says). With no
    // article left to write it, that approve locked the article's AI. So the
    // draft run's own allowance check runs here first, on the article as it
    // would be after the approve, and a refusal changes nothing.
    const { checkArticleAllowance } = require('./aiController');
    const after = {
      ...(typeof content.toObject === 'function' ? content.toObject() : content),
      mode: 'execute',
      activePlanId: plan._id,
    };
    let gate;
    try {
      gate = await checkArticleAllowance(req, after);
    } catch (e) {
      console.error('plan/approve allowance check failed:', e.message);
      return res.status(503).json({
        error: 'Your article allowance could not be checked, so the outline was not approved. Try again in a moment.',
        code: 'ALLOWANCE_CHECK_FAILED',
      });
    }
    if (gate.blocked) return res.status(429).json(gate.payload);

    const approved = await Plan.approveAndReconcile(plan._id, req.user.userId);
    // M5: standardize the event envelope so the frontend's reducer can
    // unify plan_approved + mode_changed handling across endpoints.
    res.json({
      plan: approved,
      mode: 'execute',
      warnings: check.warnings,
      event: {
        type: 'plan_approved',
        planId: approved._id,
        version: approved.version,
        modeChanged: { from: 'plan', to: 'execute' },
      },
    });
  } catch (err) {
    if (handleSaveError(err, res)) return;
    console.error('plan/approve error:', err);
    res.status(500).json({ error: err.message || 'Failed to approve plan' });
  }
};

// finishedDraftCheck (the mode a revived outline goes back to) moved to
// services/planClosure.js in QA R9 (item 8), which closes plans with it too.

// ─── POST /plan/withdraw ──────────────────────────────────────────────
//
// QA B91: the way out for an article that was approved onto a new outline
// before approve checked the allowance. Every AI run under that unwritten
// outline is its article write, so with no article left the article's AI was
// refused for good, and Reopen / Back to the approved outline only led back to
// the same outline. This puts the article back on the outline its current
// draft was written from (or in the normal editor when the draft did not come
// from an outline) and archives the unwritten one; see
// Plan.withdrawUnwrittenAndReconcile. No credits, no article slot: nothing is
// written.
const withdraw = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    const { isPlanArticleWrite } = require('../config/agentBilling');
    if (!isPlanArticleWrite(content)) {
      return res.status(409).json({
        error: 'This article has no unwritten outline to set aside.',
        code: 'NOTHING_TO_WITHDRAW',
      });
    }
    // Not while a run is writing the article: it would land on an outline
    // that is gone. The document lock (an ended run's grace period does not
    // count) and this process's run registry (a run with no lock).
    const aiRunLock = require('../services/aiRunLock');
    const { activeAgentRuns } = require('./aiController');
    if ((aiRunLock.isActive(content.aiRun) && !content.aiRun.ended) || activeAgentRuns.has(String(content._id))) {
      return res.status(409).json({ error: aiRunLock.RUN_BUSY_MESSAGE, code: 'busy' });
    }
    // QA R5 integration (F3) + follow-up (N1): the article goes back to the
    // mode it was in before it was planned again (the plan's enteredFromMode).
    // For a plan made before that was recorded, only a draft a system limit
    // cut short goes back on the draft path; any other goes back to chat mode
    // on its outline (QA R6 N1, finishedDraftCheck).
    const result = await Plan.withdrawUnwrittenAndReconcile(content, { isFinished: finishedDraftCheck(content) });
    if (!result) {
      return res.status(409).json({
        error: 'The outline changed in the meantime. Reload the page and try again.',
        code: 'PLAN_CHANGED',
      });
    }
    const { mode } = result;
    res.json({
      // The plan the article is on now, as /plan/reject reports it, so the
      // editor's reducer needs nothing new: the revived outline (in chat or
      // execute mode), or null when there was none to go back to (chat mode).
      plan: result.restored,
      currentPlan: result.restored,
      mode,
      event: {
        type: 'plan_withdrawn',
        planId: result.withdrawn._id,
        version: result.withdrawn.version,
        modeChanged: { from: 'execute', to: mode },
        revivedPlanId: result.restored ? result.restored._id : null,
      },
    });
  } catch (err) {
    if (handleSaveError(err, res)) return;
    console.error('plan/withdraw error:', err);
    res.status(500).json({ error: 'Failed to set the outline aside' });
  }
};

// ─── GET /plan/approvable ─────────────────────────────────────────────
//
// B44: the same completeness check approve runs, with no state change. The
// editor asks this BEFORE its "use an article?" dialog and before it archives
// the current draft, so a writer is never asked to spend an article on a plan
// the server is about to refuse (a reopened plan with duplicate headings, for
// example). Always 200: { ok, failures }.
const approvable = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    let plan = await Plan.findProposed(content._id);
    if (!plan) plan = await Plan.findDraft(content._id);
    if (!plan) return res.json({ ok: false, failures: [{ rule: 'no_plan', message: 'There is no plan to write from yet.' }], warnings: [] });
    // CE10 Critical 1: `failures` are the blockers only; `warnings` never stop
    // "Write anyway (N warnings)".
    const check = planValidator.checkPlanForWriting(
      typeof plan.toObject === 'function' ? plan.toObject() : plan,
      buildValidatorBrief(content)
    );
    res.json({ ok: check.ok, failures: check.blockers || [], warnings: check.warnings || [] });
  } catch (err) {
    console.error('plan/approvable error:', err);
    res.status(500).json({ error: 'Failed to check the plan' });
  }
};

// ─── POST /plan/reject ────────────────────────────────────────────────

const reject = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    let plan = await Plan.findProposed(content._id);
    if (!plan) plan = await Plan.findDraft(content._id);
    if (!plan) {
      return res.status(404).json({ error: 'No plan to reject' });
    }

    // rejectAndReconcile now returns {plan, revivedParent, mode}. If parent was
    // an approved plan that this revision superseded, it's re-promoted (Bug 3
    // fix) and the content goes back to the mode it was in before the
    // revision was planned (QA R5 follow-up: a finished draft reopened from
    // chat mode goes back to chat mode, not to the draft path).
    const priorMode = 'plan';
    const { plan: rejected, revivedParent, mode } = await Plan.rejectAndReconcile(plan._id, { isFinished: finishedDraftCheck(content) });
    const nextMode = mode || (revivedParent ? 'execute' : 'chat');
    res.json({
      plan: rejected,
      // B44: the plan the article is on NOW. `plan` above is the archived
      // revision (kept for older clients); a client that stored it showed the
      // discarded sections under the execute banner. The revived outline (in
      // chat or execute mode), or null when there was none to go back to.
      currentPlan: revivedParent || null,
      mode: nextMode,
      revivedPlanId: revivedParent ? revivedParent._id : null,
      event: {
        type: 'plan_rejected',
        planId: rejected._id,
        version: rejected.version,
        modeChanged: { from: priorMode, to: nextMode },
        revivedPlanId: revivedParent ? revivedParent._id : null,
      },
    });
  } catch (err) {
    if (handleSaveError(err, res)) return;
    console.error('plan/reject error:', err);
    res.status(500).json({ error: err.message || 'Failed to reject plan' });
  }
};

// ─── POST /plan/reopen ────────────────────────────────────────────────

const reopen = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    // QA R9 8: reopening puts the article in plan mode, so not with content.
    if (refusePlanOnArticleWithBody(content, res)) return;

    const { strategy = 'carry-forward', feedback = '' } = req.body || {};
    if (!['carry-forward', 'clean-slate'].includes(strategy)) {
      return res.status(400).json({ error: `Unknown strategy "${strategy}"` });
    }

    // Find the plan to supersede — prefer proposed, then approved, then draft
    const prior =
      (await Plan.findProposed(content._id)) ||
      (await Plan.findOne({ contentId: content._id, status: 'approved' })) ||
      (await Plan.findDraft(content._id));

    // N1: the mode the article leaves for plan mode. Reopened from plan mode,
    // it is still the one the current planning began from, kept on the plan
    // being planned (a proposed or draft outline; while a B99 draft is open
    // the approved outline is `prior`, so the draft is looked up).
    let entry = enteredFrom(content.mode || 'chat');
    if (content.mode === 'plan') {
      const planning = prior && prior.status !== 'approved' ? prior : await Plan.findDraft(content._id);
      entry = enteredFrom(planning && planning.enteredFromMode);
    }

    // B44: reopening a revision that was itself reopened from an approved
    // outline must keep pointing at that approved (now superseded) outline.
    // Pointing at the archived draft instead left the approved v1 stranded:
    // discarding the second revision dropped the article to chat mode.
    let revivalVersion = prior ? prior.version : null;
    if (prior) {
      if (prior.status !== 'approved' && (await rejectRevivesApproved(prior))) {
        revivalVersion = prior.parentVersion;
      }
      // Only approved parents become 'superseded' (preserved for revival in
      // reject-after-reopen). Draft/proposed parents were never blessed —
      // they're archived. (Bug 3 fix companion to rejectAndReconcile.)
      prior.status = prior.status === 'approved' ? 'superseded' : 'archived';
      await prior.save();
    }

    // Race-safe create with unique (contentId, version) index (Bug 1 fix).
    // On E11000 we first check whether a parallel reopen already produced a
    // child of the same prior — if so, return that instead of creating a
    // duplicate revision (Bug #2 from second-round review). Only if no such
    // child exists do we retry with a higher version.
    let newPlan = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const latest = await Plan.findLatestVersion(content._id);
        newPlan = await Plan.create({
          ...buildSkeleton({
            content,
            version: latest + 1,
            parentVersion: revivalVersion,
            carryFrom: strategy === 'carry-forward' ? prior : null,
          }),
          ...entry,
        });
        break;
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
        if (prior) {
          const sibling = await Plan.findOne({
            contentId: content._id,
            parentVersion: revivalVersion,
            status: 'draft',
          }).sort({ version: -1 });
          if (sibling) {
            newPlan = sibling;
            break;
          }
        }
        // No sibling reopen — somebody else bumped the version; loop and retry
      }
    }
    if (!newPlan) {
      return res.status(503).json({
        error: 'Could not allocate a plan version (too many concurrent writes)',
      });
    }

    await Content.updateOne(
      { _id: content._id },
      { $set: { mode: 'plan', activePlanId: null } }
    );

    res.json({
      plan: newPlan,
      feedback,
      mode: 'plan',
      rejectRevivesApproved: await rejectRevivesApproved(newPlan),
      event: {
        type: 'plan_reopened',
        planId: newPlan._id,
        version: newPlan.version,
        strategy,
        modeChanged: { from: content.mode || 'unknown', to: 'plan' },
      },
    });
  } catch (err) {
    if (handleSaveError(err, res)) return;
    console.error('plan/reopen error:', err);
    res.status(500).json({ error: err.message || 'Failed to reopen plan' });
  }
};

// ─── POST /plan/continue ──────────────────────────────────────────────
// No state change. Returns the current draft so the editor can resume.
// (Actual agent continuation is wired in M3+.)

const continueResume = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    if (content.mode !== 'plan') {
      return res.status(409).json({
        error: `Content is in mode "${content.mode}", not "plan"`,
        code: 'NOT_IN_PLAN_MODE',
      });
    }

    const draft = await Plan.findDraft(content._id);
    if (!draft) {
      return res.status(404).json({ error: 'No draft plan to continue' });
    }

    res.json({ plan: draft, mode: content.mode });
  } catch (err) {
    console.error('plan/continue error:', err);
    res.status(500).json({ error: err.message || 'Failed to continue plan' });
  }
};

// ─── GET /plan/history ────────────────────────────────────────────────

const history = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    const plans = await Plan.findHistory(content._id);
    res.json({ plans });
  } catch (err) {
    console.error('plan/history error:', err);
    res.status(500).json({ error: err.message || 'Failed to fetch plan history' });
  }
};

// ─── POST /plan/fast ──────────────────────────────────────────────────
//
// One-click plan seeding. Builds a brief from the content's benchmark,
// asks the writing-engine's /api/session/{id}/fast-plan generator for a
// section-skeleton derived from brief.subtopics, persists the result as
// a draft Plan (mode → plan), and returns the saved plan with a
// fast_plan_proposed event payload the frontend can render as a banner.
//
// Unlike /plan/enter (which creates an EMPTY draft and lets the agent
// build from zero), /plan/fast frontloads the section structure so the
// agent only has to fill strategic frame + evidence — far less back-
// and-forth.
const fast = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    // QA R9 8: before any draft is made or the engine is called.
    if (refusePlanOnArticleWithBody(content, res)) return;

    // 409 if a proposed plan is already pending — same guard as /plan/enter.
    const proposed = await Plan.findProposed(content._id);
    if (proposed) {
      return res.status(409).json({
        error: 'A plan is awaiting approval for this content',
        code: 'PLAN_PROPOSED',
        planId: proposed._id,
      });
    }

    // Get or create a draft Plan. If there's already a draft with
    // substantive content, refuse — don't clobber user/agent work.
    let plan = await Plan.findDraft(content._id);
    if (plan && (plan.thesis || plan.angle || (plan.sections || []).length > 0)) {
      return res.status(409).json({
        error: 'A draft plan already has substantive content. Use /plan/reopen if you want to start fresh.',
        code: 'PLAN_DRAFT_IN_PROGRESS',
        planId: plan._id,
      });
    }

    // N1: the mode the article leaves for plan mode (see enter).
    const entry = content.mode === 'plan' ? {} : enteredFrom(content.mode || 'chat');
    if (content.mode !== 'plan') {
      content.mode = 'plan';
      await content.save();
    }
    if (plan && entry.enteredFromMode) {
      await Plan.updateOne({ _id: plan._id }, { $set: entry });
      plan.enteredFromMode = entry.enteredFromMode;
    }

    // Bug #B fix: mirror /plan/enter's race-safe Plan.create loop.
    // Two concurrent /plan/fast calls would otherwise collide on the
    // unique (contentId, version) index and one would crash with E11000.
    if (!plan) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const latest = await Plan.findLatestVersion(content._id);
          plan = await Plan.create({ ...buildSkeleton({ content, version: latest + 1 }), ...entry });
          break;
        } catch (err) {
          if (!isDuplicateKey(err)) throw err;
          // The race winner may have created a draft at our target version.
          // If so, adopt it. Otherwise bump and retry.
          const existing = await Plan.findDraft(content._id);
          if (existing) {
            plan = existing;
            break;
          }
        }
      }
      if (!plan) {
        return res.status(503).json({
          error: 'Could not allocate a plan version (too many concurrent writes)',
        });
      }
    }

    // Ask the writing-engine for a sectioned skeleton from the brief.
    // generateFastPlan reads the brief from the request body, not the
    // session — so we don't pushBrief here (Bug #D cleanup).
    const brief = benchmarkToContentBrief(content);
    let generated = null;
    let generatorFailed = false;
    // CE10: the article's voice rules travel with the brief, so the outline's
    // headings follow its habits (questions as headings). Resolved the way
    // every editor AI path resolves them; a lookup failure only drops the
    // rules (the outline is still made, as before).
    let voiceRules = null;
    try {
      const { loadSessionVoice } = require('./aiController');
      const sessionVoice = require('../services/sessionVoice');
      const avatarId = typeof req.body?.avatarId === 'string' ? req.body.avatarId : null;
      const sources = await loadSessionVoice(content, avatarId);
      const payload = sessionVoice.sessionVoicePayload(sources.brandVoice, sources.avatar);
      voiceRules = (payload && payload.rules) || null;
    } catch (voiceErr) {
      console.warn('[plan/fast] voice lookup failed, outline made without voice rules:', voiceErr.message);
    }
    try {
      const sessionId = await writingEngine.createSession();
      const resp = await writingEngine.generateFastPlan(sessionId, { brief, rules: voiceRules });
      generated = resp && resp.plan;
    } catch (err) {
      generatorFailed = true;
      console.error('[plan/fast] writing-engine generator failed:', err.message);
      // Fall through with the empty skeleton — the user can still iterate.
    }

    if (generated && Array.isArray(generated.sections) && generated.sections.length > 0) {
      // Merge generator output into the draft. Only overwrite empty
      // fields so we don't clobber any user edits between draft create
      // and fast call.
      const fields = ['targetAudience', 'angle', 'thesis'];
      for (const f of fields) {
        if (!plan[f] && generated[f]) plan[f] = generated[f];
      }
      if ((plan.sections || []).length === 0 && Array.isArray(generated.sections)) {
        // B66: the generator knows nothing of the writer's limits. Limits typed
        // with the request are recorded on the plan, and the outline is fitted
        // to them (and cleaned of repeats and the title) before it is saved.
        const stated = statedConstraints(
          plan.constraints,
          typeof req.body?.instructions === 'string' ? req.body.instructions
            : (typeof req.body?.goal === 'string' ? req.body.goal : '')
        );
        if (stated) plan.constraints = stated;
        plan.sections = fitSectionsToConstraints(generated.sections, plan.constraints, content.title);
        const fittedWords = Number(plan.constraints && plan.constraints.targetWords) || 0;
        if (fittedWords > 0) plan.wordBudget = fittedWords;
        // QA R6 N13: this is the one-click outline. "Write the draft" checks it
        // with the outline rules (planValidator isQuickOutline), not with the
        // researched-plan rules it can never meet (frame, approaches, risks,
        // key points, evidence).
        plan.origin = PLAN_ORIGIN_FAST;
      }
      try {
        await plan.save();
      } catch (err) {
        if (handleSaveError(err, res)) return;
        throw err;
      }
    }

    res.status(200).json({
      plan,
      mode: content.mode,
      // 16a: the draft is always usable, but a 200 with 0 sections used to hide
      // WHY — a writing-engine outage looked identical to a legitimately empty
      // skeleton. Surface the generator outcome so the FE can show "couldn't
      // auto-build a plan, start from scratch" instead of a silent blank.
      ...(generatorFailed && { warning: 'plan_generator_unavailable' }),
      event: {
        type: 'fast_plan_proposed',
        planId: plan._id,
        version: plan.version,
        sections: (plan.sections || []).length,
        generated: !generatorFailed && !!(generated && Array.isArray(generated.sections) && generated.sections.length > 0),
      },
    });
  } catch (err) {
    if (handleSaveError(err, res)) return;
    console.error('plan/fast error:', err);
    res.status(500).json({ error: err.message || 'Failed to generate fast plan' });
  }
};

// ─── GET /plan/estimate ───────────────────────────────────────────────
//
// Cost-estimate UI: returns the workspace's rolling p25/p50/p75 of token
// spend for plan-mode runs at this content's contentType, plus a small
// sampleSize so the frontend can hide the band when the data is thin.
//
// Why "workspace" scope: pricing varies per Anthropic API key, and the
// agent's prompt is workspace-bound. Aggregating globally would mix
// experimental and production usage.

const estimate = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    const band = await AgentUsageLog.computeBand(content.workspaceId, {
      contentType: content.contentType || '',
      mode: 'plan',
    });
    res.json({
      contentType: content.contentType || '',
      mode: 'plan',
      ...band,
    });
  } catch (err) {
    console.error('plan/estimate error:', err);
    res.status(500).json({ error: err.message || 'Failed to compute estimate' });
  }
};

module.exports = {
  rejectRevivesApproved,
  headingKey, introducedHeadingProblems, fitSectionsToConstraints,
  enter,
  fast,
  get,
  patch,
  approve,
  withdraw,
  approvable,
  reject,
  reopen,
  continueResume,
  history,
  estimate,
};
