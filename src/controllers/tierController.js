const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const Subscription = require('../models/Subscription');
const Workspace = require('../models/Workspace');
const Avatar = require('../models/Avatar');
const BrandVoice = require('../models/BrandVoice');
const UsageTracker = require('../models/UsageTracker');
const Credit = require('../models/Credit');
const UserCredit = require('../models/UserCredit');
const UserUsageTracker = require('../models/UserUsageTracker');
const tierService = require('../services/tierService');
const freeBundle = require('../services/freeBundle');
const seatService = require('../services/seatService');
const trackerPromptCapacity = require('../services/trackerPromptCapacity');
const systemSettings = require('../services/systemSettingsService');
const Site = require('../models/Site');
const Sitemap = require('../models/Sitemap');
const { ACTIVE_ACTIONS, CHAT_RESERVE_TOKENS } = require('../config/creditCosts');
const { resolveCredits, agentRunCostShape, FREE_SAMPLE_POOL_CREDITS, INLINE_EDIT_PRICE_KEY, inlineEditCredits, REPLY_ONLY_PRICE_KEY, replyOnlyChatCredits } = require('../config/creditRules');
const creditService = require('../services/creditService');
const { pinnedOrgId, refuseOutsidePin } = require('../utils/orgPin');

// BIL-7 / C12: fields a redacted reader never gets. Prices, the plan's
// marketing name and the white-label / SaaS switches say what the agency buys
// from SupaRank and for how much. The remaining limits stay: the app gates
// features on them for every role.
// Launch pricing: the extra-client price and the effective overlay (add-ons,
// trial) are the agency's SupaRank deal too (px/SPEC.md K2).
// AI Audits is the agency's own sales tool (aud/SPEC.md D3): clients and
// workspace-scoped members do not read that it exists.
const REDACTED_CONFIG_FIELDS = ['monthlyPrice', 'yearlyPrice', 'extraSeatPrice', 'extraClientPrice', 'displayName', 'custom', 'description', 'stripePriceIds', 'effective', 'maxVisibilityAuditsPerMonth', 'visibilityAuditLimitType'];

function redactConfig(config) {
  if (!config) return config;
  const out = { ...config };
  for (const k of REDACTED_CONFIG_FIELDS) delete out[k];
  return out;
}

/**
 * BIL-7 / C12 / D35: who gets the redacted tier-info. Clients and viewers see
 * their workspaces, not the agency's SupaRank plan, prices or org-wide usage.
 * Fails closed: anything other than an active, unlocked admin or editor is
 * redacted. D35: a workspace-scoped ('assigned') admin or editor is NOT
 * redacted. They spend the org's credits, so they keep the balance and the
 * quota numbers the editor pre-flights against (see isPlanHiddenReader).
 */
function isRedactedReader(membership) {
  if (!membership) return true;
  if (membership.status !== 'active' || membership.locked === true) return true;
  return !(membership.role === 'admin' || membership.role === 'editor');
}

/**
 * D35: a workspace-scoped admin or editor never receives prices, plan names
 * or Stripe ids, even though they keep the balance and usage.
 */
function isPlanHiddenReader(membership) {
  return !!membership && membership.accessScope === 'assigned';
}

/**
 * GET /api/org/tier-info?orgId=...
 *
 * Returns the organisation's tier, full TierConfig, and current usage.
 * If orgId is not provided, resolves from the authenticated user's
 * personal org or first owned org.
 */
const getTierInfo = async (req, res) => {
  try {
    let orgId = req.query.orgId;

    // KR-41: a malformed orgId (repeated as ?orgId=a&orgId=b → an array, or
    // not an ObjectId — see the CastError branch below) was reported as 500
    // "Failed to get tier info". It is a client error; say so.
    if (orgId !== undefined && typeof orgId !== 'string') {
      return res.status(400).json({ error: 'Invalid orgId' });
    }

    // D36: a tenant-pinned session (D11) reads only the pinned org. With no
    // orgId it defaults to the pinned org, never the personal org.
    orgId = pinnedOrgId(req, orgId);
    if (orgId && refuseOutsidePin(req, res, orgId)) return;

    // If no orgId supplied, try personal org
    if (!orgId) {
      const personalOrg = await Organization.findOne({
        ownerId: req.user.userId,
        isPersonal: true,
      })
        .select('_id')
        .lean();
      orgId = personalOrg?._id;
    }

    // Still nothing? Try first org the user owns
    if (!orgId) {
      const anyOrg = await Organization.findOne({ ownerId: req.user.userId })
        .select('_id')
        .lean();
      orgId = anyOrg?._id;
    }

    if (!orgId) {
      return res.json({ tier: 'free', config: null, usage: {} });
    }

    // Verify access: user must be owner or member
    const org = await Organization.findById(orgId).lean();
    if (!org) {
      return res.status(404).json({ error: 'Organization not found' });
    }
    const isOwner = org.ownerId.equals(req.user.userId);
    // Phase 7 RBAC: credits.viewBalance = Editor+ (Owner/Admin/Editor, active).
    // tier-info also serves viewers/clients (tier + usage), so we don't 403 them
    // here — we redact the ORG credit balance below instead of exposing it.
    let canViewOrgCredits = isOwner;
    let redacted = false;
    let planHidden = false;
    if (!isOwner) {
      const membership = await OrgMember.findOne({
        organizationId: orgId,
        userId: req.user.userId,
      }).lean();
      if (!membership) {
        return res.status(403).json({ error: 'Not a member of this organization' });
      }
      redacted = isRedactedReader(membership);
      canViewOrgCredits = !redacted;
      planHidden = !redacted && isPlanHiddenReader(membership);
    }

    const { tier, config } = await tierService.getOrgTierConfig(orgId);

    if (!config) {
      return res.json({ ...(redacted ? { redacted: true } : {}), tier, config: null, usage: {} });
    }

    // ── Gather usage data ──

    const now = new Date();
    const monthPeriod = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    // Avatars and brand voices belong to workspaces: every one of the org, a
    // locked one too (the tracker pool below counts unlocked workspaces only).
    const inWorkspaces = async () => {
      const wsIds = await Workspace.find({ organizationId: orgId }).distinct('_id');
      return Promise.all([
        Avatar.countDocuments({ workspace: { $in: wsIds }, locked: { $ne: true } }),
        BrandVoice.countDocuments({ workspace: { $in: wsIds }, locked: { $ne: true } }),
      ]);
    };

    // Money review: a paid org's monthly article count follows its billing
    // cycle, the same key the article gates read (tierService.getArticlePeriod).
    // null: the calendar month, or the read failed.
    const articleCycle = async () => {
      if ((config.articleLimitType || 'monthly') === 'lifetime') return null;
      try {
        const articlePeriod = await tierService.getArticlePeriod(orgId, 'monthly', now);
        if (!tierService.isCyclePeriod(articlePeriod)) return null;
        return { period: articlePeriod, used: await tierService.getArticleCount(orgId, articlePeriod) };
      } catch (err) {
        console.error('[tier-info] article cycle usage failed (calendar month shown):', err.message);
        return null;
      }
    };

    // px/SPEC.md T1 / contract K4: the AI Tracker ACTIVE-prompt pool (paid
    // plans). usage.aiTrackerPromptsCreated stays (now the churn guard), so
    // an older frontend keeps rendering during the deploy window. Free has
    // no pool and keeps its lifetime entry only. Best effort: no entry when
    // the count fails.
    const trackerPool = async () => {
      if (tier === 'free') return null;
      try {
        const cap = await trackerPromptCapacity.capacity(orgId, { tierInfo: { tier, config } });
        return cap.limitUnits != null ? trackerPromptCapacity.usageEntry(cap) : null;
      } catch (e) {
        console.error('[tier-info] tracked prompts read failed:', e.message);
        return null;
      }
    };

    // AI Audits (aud/SPEC.md D1): the one Free audit counts on the org OWNER,
    // not on the reader (the same counter visibilityAudit/allowance uses).
    // null: the reader's own row is the right one. { failed }: no entry.
    const auditsOfOwner = async () => {
      if (redacted || planHidden || isOwner || config.visibilityAuditLimitType !== 'lifetime') return null;
      try {
        return { used: await UserUsageTracker.getCount(org.ownerId, 'visibilityAuditsRun') };
      } catch (e) {
        console.error('[tier-info] AI Audits usage read failed:', e.message);
        return { failed: true };
      }
    };

    // QA B112 (R6): the credit pools are already net of any run still in
    // progress (preDeduct takes its reservation at the start), so a command
    // waiting minutes for the writer's answer read as charged. `held` says how
    // much of the gap is a hold that settles at the run's end; the editor shows
    // the balance with it added back. `total` stays what can be spent now.
    // Best effort: no figure (null) when the read fails.
    const heldCredits = () => creditService.getHeld(orgId, req.user.userId, { orgPools: canViewOrgCredits })
      .catch((e) => { console.error('[tier-info] held credits read failed:', e.message); return null; });

    // None of these needs the answer of another one, so they run together.
    // QA B42: credits are deducted at the ORG level (creditService.preDeduct
    // increments UsageTracker{org, period: getPeriod(creditLimitType)}), so a
    // lifetime credit limit (Free) lives on the org's 'lifetime' row, not the
    // per-user tracker the other lifetime counters use. Reading the user row
    // made creditsUsed read 0 forever on Free.
    const [
      monthlyUsage, userLifetimeUsage, orgLifetimeUsage, sub,
      seatUsage, [avatarCount, brandVoiceCount], wsCount, siteCount, sitemapCount,
      cycle, trackedPrompts, ownerAudits, creditDoc, userCreditDoc, held, freeTierConfig,
    ] = await Promise.all([
      UsageTracker.getUsage(orgId, monthPeriod),
      UserUsageTracker.getUsage(req.user.userId),
      UsageTracker.getUsage(orgId, 'lifetime'),
      // Extra seats from the paid subscription (D4: past_due in grace still pays)
      Subscription.findOne({
        organizationId: orgId,
        ...tierService.paidStatusQuery(),
      }).lean(),
      // Total counts (live from documents, unlocked only for consistency with creation checks)
      // Phase 9: editor seats (org-wide) vs free client viewers (assigned) —
      // counted separately, both include pending invites.
      seatService.getSeatUsage(orgId),
      inWorkspaces(),
      Workspace.countDocuments({ organizationId: orgId, locked: { $ne: true } }),
      // Same plain org-scoped counts the creation gates use (sitesController /
      // sitemapController) — the meter must never disagree with the 429.
      Site.countDocuments({ organizationId: orgId }),
      Sitemap.countDocuments({ organizationId: orgId }),
      articleCycle(),
      trackerPool(),
      auditsOfOwner(),
      Credit.findOne({ organizationId: orgId }).lean(),
      UserCredit.findOne({ userId: req.user.userId }).lean(),
      heldCredits(),
      tierService.getTierConfig('free'),
    ]);
    const extraSeats = sub?.purchasedExtraSeats || 0;

    // Build usage response keyed by counter name
    // Lifetime quotas are now user-level, so read from userLifetimeUsage.
    // Org-level counters: incremented per org even when the limit is lifetime.
    const ORG_LEVEL_COUNTERS = new Set(['creditsUsed']);
    function usageEntry(counterKey, limitKey, limitTypeKey) {
      const limit = config[limitKey];
      const limitType = config[limitTypeKey] || 'monthly';
      const lifetimeSource = ORG_LEVEL_COUNTERS.has(counterKey) ? orgLifetimeUsage : userLifetimeUsage;
      const source = limitType === 'lifetime' ? lifetimeSource : monthlyUsage;
      const used = source?.[counterKey] ?? 0;
      return {
        used,
        limit,
        limitType,
        period: limitType === 'lifetime' ? 'lifetime' : monthPeriod,
      };
    }

    // `maxSeats: null` means unlimited (e.g. a future tier). Treat null
    // additions correctly so the limit stays null rather than becoming the
    // raw extraSeats count, which would mis-render as a finite cap.
    const seatsLimit = config.maxSeats != null ? config.maxSeats + extraSeats : null;

    const articlesEntry = usageEntry('articlesCreated', 'maxArticlesPerMonth', 'articleLimitType');
    if (cycle) {
      articlesEntry.used = cycle.used;
      articlesEntry.period = cycle.period;
    }

    const usage = {
      articlesCreated: articlesEntry,
      keywordSearches: usageEntry('keywordSearches', 'maxKeywordLookupsPerMonth', 'keywordLimitType'),
      auditsRun: usageEntry('auditsRun', 'maxAuditsPerMonth', 'auditLimitType'),
      aiTrackerPromptsCreated: usageEntry('aiTrackerPromptsCreated', 'maxAiTrackerPromptsPerMonth', 'aiTrackerPromptLimitType'),
      creditsUsed: usageEntry('creditsUsed', 'creditsPerMonth', 'creditLimitType'),
      // Total counts (not periodic)
      // seatUsage.seatsUsed already includes the owner (+1) and pending invites.
      seats: { used: seatUsage.seatsUsed, limit: seatsLimit, baseLimit: config.maxSeats, extraSeats },
      clientViewers: { used: seatUsage.viewersUsed, limit: config.clientViewers }, // null limit = unlimited
      brandVoices: { used: brandVoiceCount, limit: config.maxBrandVoices },
      avatars: { used: avatarCount, limit: config.maxAvatars },
      workspaces: { used: wsCount, limit: config.maxWorkspaces },
      // Previously enforced-but-invisible: users met these caps as a bare 429.
      // The `?? 3` mirrors sitemapController's own fallback for a missing
      // config value — entry and gate must state the same number.
      sites: { used: siteCount, limit: config.maxSites },
      sitemaps: { used: sitemapCount, limit: config.maxSitemaps ?? 3 },
    };

    if (trackedPrompts) usage.trackedPrompts = trackedPrompts;

    // AI Audits: a missing limit is 0, never unlimited. No entry when the
    // owner's count could not be read.
    if (!redacted && !planHidden && !ownerAudits?.failed) {
      const entry = usageEntry('visibilityAuditsRun', 'maxVisibilityAuditsPerMonth', 'visibilityAuditLimitType');
      if (entry.limit === undefined) entry.limit = 0;
      if (ownerAudits) entry.used = ownerAudits.used;
      usage.visibilityAuditsRun = entry;
    }

    // ── Credit balance (org + user free) ──
    const userFree = userCreditDoc?.freeCredits || 0;
    // Editor+ see the full org balance; viewers/clients see only their own
    // user_free sample pool (org subscription/general balances are redacted — a
    // viewer must not learn the org's billing posture). Mirrors creditController.
    // The one-time sample-pool grant size, so the UI can draw a denominator it
    // doesn't have to invent (the settings card once hardcoded 300 against this
    // 200). Balances can legitimately EXCEED the cap — admins top up user_free
    // directly — so consumers must clamp, never assume used = cap - balance.
    const userFreeCap = FREE_SAMPLE_POOL_CREDITS;
    const creditBalance = canViewOrgCredits ? {
      subscription: creditDoc?.subscriptionCredits || 0,
      general: creditDoc?.generalCredits || 0,
      userFree,
      userFreeCap,
      total: (creditDoc?.subscriptionCredits || 0) + userFree + (creditDoc?.generalCredits || 0),
      expiresAt: creditDoc?.subscriptionCreditsExpireAt || null,
      held,
    } : {
      subscription: null,
      general: null,
      userFree,
      userFreeCap,
      total: userFree,
      expiresAt: null,
      held, // own pool only (orgPools: false above)
    };

    // Always include free-tier lifetime usage so paid users can see
    // remaining free slots for the quota source selector.
    // Reuse userLifetimeUsage (already fetched above) for user-level counters.
    // px/SPEC.md T1 (promptcap D10): a paid organization cannot spend personal
    // free slots on tracker prompts (the routes drop quotaSource 'free'), so
    // the tracker slot is served only on Free.
    const freeQuotaSlots = freeTierConfig ? {
      articlesCreated: {
        used: userLifetimeUsage?.articlesCreated ?? 0,
        limit: freeTierConfig.maxArticlesPerMonth ?? 2,
      },
      keywordSearches: {
        used: userLifetimeUsage?.keywordSearches ?? 0,
        limit: freeTierConfig.maxKeywordLookupsPerMonth ?? 20,
      },
      ...(tier === 'free' ? {
        aiTrackerPromptsCreated: {
          used: userLifetimeUsage?.aiTrackerPromptsCreated ?? 0,
          limit: freeTierConfig.maxAiTrackerPromptsPerMonth ?? 5,
        },
      } : {}),
      auditsRun: {
        used: userLifetimeUsage?.auditsRun ?? 0,
        limit: freeTierConfig.maxAuditsPerMonth ?? 5,
      },
    } : null;

    // Phase 6b (cost transparency): a read-only, tier-aware credit-cost map so
    // the editor can show "~N ⚡" per action and pre-flight affordability. Built
    // from ACTIVE_ACTIONS via the resolver — never the raw spec objects — so no
    // internal metadata (markupClass/notes) or inactive/roadmap prices leak, and
    // Free-bundle actions correctly resolve to 0.
    const creditCosts = {};
    for (const action of ACTIVE_ACTIONS) {
      // QA B42: chat is quoted at what the route RESERVES (its upper tier), not
      // its floor, so "~N ⚡" means "settles at or below N" like every other
      // price, and the menu's affordability check matches the server's 402.
      const ctx = action === 'aiChatMessage' ? { tier, tokens: CHAT_RESERVE_TOKENS } : { tier };
      try { creditCosts[action] = resolveCredits(action, ctx); } catch { /* skip unresolvable */ }
    }
    // The selection toolbar's inline edit: the exact number the route reserves
    // and settles (creditRules.inlineEditCredits), so the chip cannot disagree.
    try { creditCosts[INLINE_EDIT_PRICE_KEY] = inlineEditCredits({ tier }); } catch { /* skip unresolvable */ }
    // QA B81 (R6): a text-deliverable chat command (/meta-description) is
    // reserved and settled at this price (0); its menu label reads it.
    creditCosts[REPLY_ONLY_PRICE_KEY] = replyOnlyChatCredits({ tier });

    // Phase 3: actions whose AGENT-RUN price is not the single number above.
    // /image is base + per-image, so creditCosts.imageGenerate (10) is the
    // per-image price — right for the one-shot generate-image endpoint, but
    // neither what an /image run costs nor what it reserves. Published as a
    // sibling map rather than by making creditCosts polymorphic: every
    // existing consumer keeps reading a number, and the ones that care render
    // the shape ("2 + 10 ⚡/image") and pre-flight against worstCase — which is
    // exactly the reservation, so a client that gates on it never starts a run
    // the deduction then refuses.
    const creditCostShapes = {};
    for (const action of ACTIVE_ACTIONS) {
      try {
        const shape = agentRunCostShape(action, { tier });
        if (shape) creditCostShapes[action] = shape;
      } catch { /* skip unresolvable */ }
    }

    // Slash commands the server refuses (403 COMMAND_DISABLED). Read from the
    // SAME in-memory settings cache the enforcement gate reads, so the palette
    // and the gate cannot disagree — before this, the editor's list was a
    // build-time literal and an admin toggle needed a frontend rebuild to
    // become visible. Sync, no DB hit.
    const disabledCommands = systemSettings.getSettings().disabledAgentCommands;
    // Pricing launch S5: ghost-text autocomplete runtime switch (env +
    // SystemSettings). The editor stops calling it without a rebuild.
    const ghostTextEnabled = systemSettings.isGhostTextEnabled();

    // QA retest 4 (R2): Free has no scheduled AI Tracker scans (the scheduler
    // refuses on the tier), but its stored config says 'weekly'. Served as
    // 'manual'; the stored value stays (the TierConfig enum and the seed).
    // Every reader compares with 'daily' only, so nothing that read 'weekly'
    // changes behaviour.
    const servedConfig = tier === 'free' && config && config.aiTrackerRefreshInterval
      ? { ...config, aiTrackerRefreshInterval: 'manual' }
      : config;

    // P17: this reader's account got no Free bundle (repeat device or
    // email). Their Free allowances read 0 and the app shows a trial CTA.
    const freeBundleWithheld = await freeBundle.isWithheld({ req });
    if (freeBundleWithheld) freeBundle.zeroWithheldUsage(usage, freeQuotaSlots, tier);

    if (redacted) {
      // C12: { redacted: true, tier, features... } with no prices, plan name or
      // org usage. creditBalance is the reader's own sample pool only (the org
      // pools are already null above); freeQuotaSlots are the reader's own.
      return res.json({
        redacted: true,
        tier,
        config: redactConfig(servedConfig),
        usage: {},
        creditBalance,
        freeQuotaSlots,
        creditCosts,
        creditCostShapes,
        disabledCommands,
        freeBundleWithheld,
        ghostTextEnabled,
      });
    }

    res.json({
      tier,
      // D35: assigned admins/editors get the limits, not prices or plan name.
      config: planHidden ? redactConfig(servedConfig) : servedConfig,
      usage, creditBalance, freeQuotaSlots,
      creditCosts, creditCostShapes, disabledCommands, ghostTextEnabled,
      freeBundleWithheld,
    });
  } catch (err) {
    // KR-41: Organization.findById('not-an-id') throws a CastError.
    if (err?.name === 'CastError') {
      return res.status(400).json({ error: 'Invalid orgId' });
    }
    console.error('getTierInfo error:', err.message);
    res.status(500).json({ error: 'Failed to get tier info' });
  }
};

module.exports = {
  getTierInfo,
  _isRedactedReader: isRedactedReader,
  _isPlanHiddenReader: isPlanHiddenReader,
  _redactConfig: redactConfig,
};
