/**
 * Article allowance — CHECK at create, COUNT once at first real use (QA B24).
 *
 * Before: createContent incremented the article counter the moment a document
 * row existed. Lifetime counters never decrement, so a Free user who opened the
 * setup wizard and abandoned it had spent one of their three lifetime articles
 * on an empty draft.
 *
 * Now: POST /content still runs requireQuota (the limit CHECK), but the counter
 * moves only when the article is first put to work, exactly once per document:
 *   - when its analysis is actually started (createContent's auto-trigger, the
 *     wizard's startAnalysis claim, POST /analyze, reanalyze, free retry), or
 *   - on its first successful AI article generation, if it was never analyzed
 *     (a blank document written by Auto-write).
 * Whichever comes first wins an atomic claim on articleQuotaState
 * ('pending' → 'counted'); the loser matches nothing.
 *
 * Documents created BEFORE this change have no articleQuotaState. They were
 * already counted at create, so the claim can never match them (it filters on
 * the literal 'pending'), and the "first generation is covered by the slot"
 * rule keeps working for them unchanged.
 *
 * Because the count is deferred, the limit is RE-CHECKED at the claim: several
 * drafts can be created under the limit and then started. A claim over the
 * limit is refused (the caller does not start the analysis / the run) and the
 * document stays 'pending', so it can still be started after an upgrade.
 * Same accepted TOCTOU as requireQuota (check, then increment).
 *
 * SAAS-11 (wl-fix, ships DARK behind saasMode): a client-billed workspace has
 * a SECOND article cap, its AgencyPlan's maxArticlesPerMonth. While saasMode
 * is live AND the content's workspace has a live ClientSubscription
 * (workspaceQuotaService.resolveWorkspacePlanLimits is non-null), the claim
 * re-checks that cap and RESERVES the workspace count atomically
 * (reserveWorkspaceCount, `$lt: limit`) before the content claim, so drafts
 * made before the client subscribed and concurrent starts at 4/5 cannot
 * overshoot the plan. The workspace is read from content.workspaceId, not
 * only the create-time context. Otherwise (flag dark, not client-billed, or
 * the lookup failed) every path below is exactly the pre-SAAS-11 one.
 */

const Content = require('../models/Content');
const UserUsageTracker = require('../models/UserUsageTracker');
const tierService = require('./tierService');
const workspaceQuotaService = require('./workspaceQuotaService');
const freeBundle = require('./freeBundle');

const COUNTER_KEY = 'articlesCreated';

/**
 * What createContent persists from req.tierQuota. Periods are NOT stored:
 * a monthly count lands in the month the article is put to work.
 */
function quotaCtxFromReq(tierQuota, quotaSource) {
  if (!tierQuota || tierQuota.counterKey !== COUNTER_KEY) return null;
  return {
    orgId: tierQuota.orgId ? String(tierQuota.orgId) : null,
    userId: tierQuota.userId ? String(tierQuota.userId) : null,
    isUserLevel: !!tierQuota.isUserLevel,
    // null period at create = unlimited org quota: nothing org-level to count.
    orgCounted: tierQuota.period != null,
    lifetime: tierQuota.period === 'lifetime',
    quotaSource: quotaSource === 'free' ? 'free' : null,
    workspaceId: tierQuota.workspaceId ? String(tierQuota.workspaceId) : null,
  };
}

/**
 * Launch pricing (px/SPEC.md P1): the Free refusal names the smallest paid
 * article allowance, read from the tier config so the copy never drifts
 * ("Paid plans start at 10 articles per month.").
 */
function paidPlansStartAt() {
  try {
    const { TIERS } = require('../scripts/configTiers');
    const n = Math.min(...TIERS
      .filter((t) => t.tier !== 'free' && Number(t.maxArticlesPerMonth) > 0)
      .map((t) => Number(t.maxArticlesPerMonth)));
    if (Number.isFinite(n)) return `Paid plans start at ${n} articles per month.`;
  } catch { /* fall through */ }
  return 'Paid plans include more articles every month.';
}

/**
 * Rebuild the incrementQuota argument with CURRENT periods. The org period here
 * is the calendar month; claimArticleSlot swaps in the billing-cycle key
 * (tierService.getArticlePeriod) before it counts.
 */
function tierQuotaFromCtx(ctx) {
  if (!ctx) return null;
  const q = {
    orgId: ctx.orgId,
    userId: ctx.userId,
    counterKey: COUNTER_KEY,
    isUserLevel: !!ctx.isUserLevel,
    period: ctx.orgCounted ? tierService.getPeriod(ctx.lifetime ? 'lifetime' : 'monthly') : null,
  };
  if (ctx.workspaceId) {
    q.workspaceId = ctx.workspaceId;
    q.workspacePeriod = tierService.getPeriod('monthly');
  }
  return q;
}

/** The org (tier) part of checkRoom. Fails OPEN like requireQuota. */
async function _orgRoom(ctx) {
  try {
    if (!ctx || !ctx.orgId) return { ok: true };
    let { tier, config } = await tierService.getOrgTierConfig(ctx.orgId);
    if (ctx.quotaSource === 'free' && tier !== 'free') {
      config = await tierService.getTierConfig('free');
      tier = 'free';
    }
    // P17: a withheld Free bundle has a Free article allowance of 0.
    if (tier === 'free') config = await freeBundle.applyToFreeConfig(config, { userId: ctx.userId });
    const limit = config?.maxArticlesPerMonth;
    if (limit == null) return { ok: true };
    const limitType = config?.articleLimitType || 'monthly';
    // Money review: a paid org's monthly count follows its billing cycle.
    const used = (limitType === 'lifetime' && ctx.userId)
      ? await UserUsageTracker.getCount(ctx.userId, COUNTER_KEY)
      : await tierService.getArticleCount(ctx.orgId, await tierService.getArticlePeriod(ctx.orgId, limitType));
    if (used >= limit) {
      // P17: a withheld Free bundle says why the allowance is 0.
      const withheld = freeBundle.isWithheldLimit(config, 'maxArticlesPerMonth');
      return {
        ok: false,
        payload: {
          error: withheld
            ? freeBundle.WITHHELD_ERROR
            : tier === 'free'
              ? `You've used all ${limit} articles included in the free plan. Upgrade to keep writing. ${paidPlansStartAt()}`
              : `You've reached your plan's article limit (${used} of ${limit} used). Your allowance resets next billing cycle, or upgrade for a higher limit.`,
          code: 'ARTICLE_LIMIT_REACHED',
          quota: { used, limit, tier, limitKey: 'maxArticlesPerMonth', limitType, ...(withheld ? { freeBundleWithheld: true } : {}) },
          upgradeUrl: '/pricing',
        },
      };
    }
    return { ok: true };
  } catch (err) {
    console.error('[article-quota] limit re-check failed (fail open):', err.message);
    return { ok: true };
  }
}

/** The refusal for a client plan's workspace article cap (SAAS-11). */
function _workspaceLimitPayload(limit, used) {
  return {
    error: `This workspace has used all ${limit} articles in its plan this month.`,
    code: 'ARTICLE_LIMIT_REACHED',
    quota: { used, limit, scope: 'workspace', limitKey: 'maxArticlesPerMonth', limitType: 'monthly' },
  };
}

function _workspaceIdOf(content, ctx) {
  const id = content?.workspaceId || ctx?.workspaceId || null;
  return id ? String(id) : null;
}

/**
 * The client plan that caps this workspace right now (SAAS-11), or null when
 * nothing does: saasMode dark, no live ClientSubscription, or a failed lookup
 * (fail open, the pre-SAAS-11 path then runs unchanged).
 * Resolves { workspaceId, limit (null = no article cap), period }.
 */
async function _billedWorkspace(workspaceId) {
  if (!workspaceId) return null;
  try {
    const limits = await workspaceQuotaService.resolveWorkspacePlanLimits(workspaceId);
    if (limits == null) return null;
    const limit = limits[workspaceQuotaService.LIMIT_FOR_COUNTER[COUNTER_KEY]];
    return { workspaceId, limit: limit == null ? null : limit, period: tierService.getPeriod('monthly') };
  } catch (err) {
    console.error('[article-quota] workspace plan lookup failed (fail open):', err.message);
    return null;
  }
}

/**
 * Is there room for one more article under the context's limit right now?
 * Org (tier) limit first, then, only for a client-billed workspace while
 * saasMode is live, the client plan's workspace cap (SAAS-11).
 * Fails OPEN on a config/lookup error, like requireQuota.
 *
 * @param {object} ctx  the stored articleQuotaCtx
 * @param {{ workspaceId?: string }} [opts] the content's workspace
 */
async function checkRoom(ctx, { workspaceId = null } = {}) {
  const org = await _orgRoom(ctx);
  if (!org.ok) return org;
  if (!ctx || !ctx.orgId) return org;
  const wsId = workspaceId ? String(workspaceId) : (ctx.workspaceId ? String(ctx.workspaceId) : null);
  if (!wsId) return org;
  try {
    const room = await workspaceQuotaService.workspaceRoom(wsId, COUNTER_KEY, tierService.getPeriod('monthly'));
    if (room && !room.hasRoom) return { ok: false, payload: _workspaceLimitPayload(room.limit, room.used) };
  } catch (err) {
    console.error('[article-quota] workspace re-check failed (fail open):', err.message);
  }
  return org;
}

/**
 * Count this document's article slot if it has not been counted yet.
 *
 * @param {object} content  needs _id, articleQuotaState, articleQuotaCtx
 * @param {object} [opts]
 * @param {boolean} [opts.enforce=true] re-check the limit before counting
 * @returns {Promise<{ok: boolean, counted: boolean, payload?: object}>}
 *   ok:false → over the limit; the caller must not start the work.
 *   counted:true → THIS call moved the counter.
 */
async function claimArticleSlot(content, { enforce = true } = {}) {
  if (!content || content.articleQuotaState !== 'pending') return { ok: true, counted: false };
  const ctx = content.articleQuotaCtx || null;
  if (enforce) {
    const room = await _orgRoom(ctx);
    if (!room.ok) return { ok: false, counted: false, payload: room.payload };
  }

  // SAAS-11: a client-billed workspace (saasMode live + live client sub) is
  // counted HERE, reserved atomically under its plan cap before the content
  // claim. null → the pre-SAAS-11 path below, unchanged.
  const billed = ctx && ctx.orgId ? await _billedWorkspace(_workspaceIdOf(content, ctx)) : null;
  let reserved = false;
  if (billed) {
    try {
      const ok = await workspaceQuotaService.reserveWorkspaceCount(
        billed.workspaceId, COUNTER_KEY, billed.period, enforce ? billed.limit : null,
      );
      if (!ok) {
        return { ok: false, counted: false, payload: _workspaceLimitPayload(billed.limit, billed.limit) };
      }
      reserved = true;
    } catch (err) {
      // Fail open like the org re-check. The claim below still counts the org
      // (and the workspace through the stored context, as before SAAS-11).
      console.error('[article-quota] workspace reservation failed (fail open):', err.message);
    }
  }

  const claimed = await Content.findOneAndUpdate(
    { _id: content._id, articleQuotaState: 'pending' },
    { $set: { articleQuotaState: 'counted', articleCountedAt: new Date() } },
  );
  if (!claimed) {
    // Someone else counted it: give the workspace count back.
    if (reserved) {
      await workspaceQuotaService.releaseWorkspaceCount(billed.workspaceId, COUNTER_KEY, billed.period)
        .catch((err) => console.error('[article-quota] workspace release failed (non-fatal):', err.message));
    }
    return { ok: true, counted: false };
  }
  try {
    const q = tierQuotaFromCtx(ctx);
    // Money review: the monthly org count lands on the billing-cycle key
    // (the same key _orgRoom and checkArticleAllowance read).
    if (q && q.period && q.period !== 'lifetime') q.period = await tierService.getArticlePeriod(ctx.orgId, 'monthly');
    if (q && reserved) {
      // The workspace side is already counted by the reservation.
      delete q.workspaceId;
      delete q.workspacePeriod;
    }
    if (q) await tierService.incrementQuota(q);
  } catch (err) {
    // The claim stands: a lost increment under-counts once, which is the
    // cheaper failure than double counting on a retry.
    console.error('[article-quota] increment failed after claim (non-fatal):', err.message);
  }
  return { ok: true, counted: true };
}

/**
 * Pre-run check for AI runs that may WRITE an uncounted document (chat, a
 * freeform agent run without auto-write intent). Without it a never-analyzed
 * draft could be written end to end by chat and never take a slot, so a Free
 * user could produce unlimited articles from blank drafts. Counted (or
 * legacy) documents pass untouched; the count itself happens on the first run
 * that actually writes (claimArticleSlot with enforce:false).
 */
async function checkPendingRoom(content) {
  if (!content || content.articleQuotaState !== 'pending') return { ok: true };
  return checkRoom(content.articleQuotaCtx || null, { workspaceId: content.workspaceId || null });
}

module.exports = {
  paidPlansStartAt,
  claimArticleSlot,
  checkPendingRoom,
  quotaCtxFromReq,
  tierQuotaFromCtx,
  checkRoom,
  COUNTER_KEY,
};
