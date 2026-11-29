'use strict';

/**
 * QA R9 item 8: plan mode only for new, empty articles.
 *
 * Plan mode on an article that already had content caused more QA bugs than
 * any other feature (N1, N13, N17, B91, B99, B100, B108), and its outline
 * could not be used there. So:
 *   - entering a plan (/plan, /fast-plan, /reopen) and writing one (Write the
 *     draft) are refused on an article with content (refusePlanOnArticleWithBody);
 *   - a plan left open on such an article is closed the first time the editor
 *     loads it (GET /plan) or an AI run starts on it (closeIfArticleHasBody).
 *     Closing never touches the article itself: not its blocks, its revision,
 *     its versions, its credits or its updatedAt.
 * "Has content" is services/articleBody.js (the saved blocks, first H1 left out).
 * The new-article flow (New article, plan, Write the draft) is unchanged.
 */

const { hasArticleBody } = require('./articleBody');

const PLAN_NEW_ARTICLES_ONLY = 'PLAN_NEW_ARTICLES_ONLY';
// What an editor (an old one too: planErrors shows `error` verbatim when it
// does not know the code) tells the writer when a plan action is refused.
const PLAN_NEW_ARTICLES_ONLY_MESSAGE = 'Plans are only used for new articles. To change this article, ask the AI chat, for example ‘Add a section about pricing’.';
// The one line the editor shows when it finds an open plan closed (owner's copy).
const PLAN_CLOSED_NOTICE = 'Plans are only used for new articles. Your article was not changed.';
const PLAN_CLOSED_REASON = 'article_has_content';

/**
 * The mode to go back to for an article whose plan was made before
 * enteredFromMode was recorded (withdraw, reject and this close, via Plan's
 * modeBeforePlanning): the revived outline already produced a draft, so the
 * draft path (execute mode) is only for one a system limit cut short
 * (articleGenIncomplete, QA B39), where Continue writing picks it up; every
 * other draft goes back to chat mode on its outline.
 * QA R6 (N1): this used to match the draft's headings against the outline
 * (the run-end rule). Article 1's finished draft had its headings edited since,
 * read as unfinished, went back on the draft path, and the next typed question
 * wrote the outline's "missing" sections (67 to 112 blocks).
 * QA R9 8: moved here from planController so the close can use it.
 */
function finishedDraftCheck(content) {
  return () => content.articleGenIncomplete !== true;
}

/**
 * Answers 409 PLAN_NEW_ARTICLES_ONLY and returns true when the article has
 * content. For /plan/enter, /plan/fast, /plan/reopen and /plan/approve, right
 * after the content is resolved and before anything else.
 */
function refusePlanOnArticleWithBody(content, res) {
  if (!content || !hasArticleBody(content.blocks)) return false;
  res.status(409).json({ error: PLAN_NEW_ARTICLES_ONLY_MESSAGE, code: PLAN_NEW_ARTICLES_ONLY });
  return true;
}

// Not while a run is working on the article: its outcome may still depend on
// the plan. The document lock (an ended run's grace period does not count)
// and this process's run registry (a run with no lock), as /plan/withdraw.
function runInFlight(content) {
  const aiRunLock = require('./aiRunLock');
  const { activeAgentRuns } = require('../controllers/aiController');
  return (aiRunLock.isActive(content.aiRun) && !content.aiRun.ended)
    || (!!activeAgentRuns && activeAgentRuns.has(String(content._id)));
}

/**
 * Close the open plan of an article that has content. Never throws: a close
 * that fails is logged and the caller goes on as before (the engine still gets
 * chat mode for such an article, agentBilling.engineSessionMode).
 *
 * @param {object} content the Content document (updated in memory on a close)
 * @param {{ Plan?: object }} [deps] for tests
 * @returns {Promise<{closed: boolean, busy?: boolean, failed?: boolean,
 *   closedPlans?: Array<{_id: *, version: number}>, mode?: string}>}
 */
async function closeIfArticleHasBody(content, deps = {}) {
  if (!content || !hasArticleBody(content.blocks)) return { closed: false };
  const Plan = deps.Plan || require('../models/Plan');
  try {
    const open = await Plan.findOne({ contentId: content._id, status: { $in: ['draft', 'proposed'] } }).select('_id');
    if (!open && content.mode !== 'plan') return { closed: false };
    if (runInFlight(content)) return { closed: false, busy: true };
    const result = await Plan.closeOpenPlansForExistingArticle(content, { isFinished: finishedDraftCheck(content) });
    // The caller's later reads (GET /plan's answer, the run gates, the mode
    // pushed to the engine) see the article as it is now. Also when another
    // tab closed the plan a moment earlier and nothing was left to close here.
    content.mode = result.mode;
    if (result.activePlanId !== undefined) content.activePlanId = result.activePlanId;
    if (!result.closed) return { closed: false };
    console.log(`[plan] closed an open plan on an article with content content=${content.contentNumber} `
      + `plans=${result.closedPlans.map((p) => p.version).join(',') || 'none'} mode=${result.mode}`);
    return result;
  } catch (err) {
    console.error(`[plan] could not close the open plan of content=${content && content.contentNumber}:`, err && err.message);
    return { closed: false, failed: true };
  }
}

/** GET /plan's `closedOnLoad`: set only on the request that closed the plan. */
function closedOnLoadOf(result) {
  if (!result || !result.closed) return null;
  const plans = Array.isArray(result.closedPlans) ? result.closedPlans : [];
  return {
    reason: PLAN_CLOSED_REASON,
    message: PLAN_CLOSED_NOTICE,
    planIds: plans.map((p) => String(p._id)),
    ...(plans.length > 0 ? { version: plans[0].version } : {}),
  };
}

/**
 * The SSE event /ai/agent and /ai/chat send when THEY closed the plan (the
 * editor had not loaded GET /plan since): the editor re-reads the plan and
 * shows the notice. An older editor ignores an unknown event type.
 */
function planClosedEvent() {
  return { type: 'plan_closed', reason: PLAN_CLOSED_REASON, message: PLAN_CLOSED_NOTICE };
}

/**
 * Whether the engine is told the article has content (`articleHasBody` on
 * POST /agent and /chat). The engine then offers no planning tools in chat
 * mode and answers an outline request in text. Not for a run that writes the
 * whole article (Auto-write, Regenerate, a plan's draft): that is the new
 * article flow, which keeps its planning.
 */
function engineArticleHasBody(content, { articleWrite = false } = {}) {
  return !articleWrite && !!content && hasArticleBody(content.blocks);
}

module.exports = {
  PLAN_NEW_ARTICLES_ONLY,
  PLAN_NEW_ARTICLES_ONLY_MESSAGE,
  PLAN_CLOSED_NOTICE,
  PLAN_CLOSED_REASON,
  finishedDraftCheck,
  refusePlanOnArticleWithBody,
  closeIfArticleHasBody,
  closedOnLoadOf,
  planClosedEvent,
  engineArticleHasBody,
};
