/**
 * Admin controller — handles admin-only operations for SupaRank.
 *
 * All routes gated by authenticateToken + validateAdmin middleware.
 */

const User = require('../models/User');
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const Subscription = require('../models/Subscription');
const Credit = require('../models/Credit');
const UserCredit = require('../models/UserCredit');
const CreditTransaction = require('../models/CreditTransaction');
const Workspace = require('../models/Workspace');
const WorkspaceMember = require('../models/WorkspaceMember');
const Content = require('../models/Content');
const UsageTracker = require('../models/UsageTracker');
const UserUsageTracker = require('../models/UserUsageTracker');
const TierConfig = require('../models/TierConfig');
const AiTracker = require('../models/AiTracker');
const AiTrackerCompetitor = require('../models/AiTrackerCompetitor');
const AiTrackerPrompt = require('../models/AiTrackerPrompt');
const AiTrackerScan = require('../models/AiTrackerScan');
const AiTrackerActionState = require('../models/AiTrackerActionState');
const AgentUsageLog = require('../models/AgentUsageLog');
const KeywordResearchHistory = require('../models/KeywordResearchHistory');
const Sitemap = require('../models/Sitemap');
const CrawlPage = require('../models/CrawlPage');
const SitemapRunSnapshot = require('../models/SitemapRunSnapshot');
const Session = require('../models/Session');
const ResetToken = require('../models/ResetToken');
const BrandVoiceTestLog = require('../models/BrandVoiceTestLog');
const Avatar = require('../models/Avatar');
const BrandVoice = require('../models/BrandVoice');
const creditService = require('../services/creditService');
const gscPurge = require('../services/gscPurge');
const tierService = require('../services/tierService');
const Stripe = require('stripe');
const STRIPE_API_VERSION = require('../config/stripeApiVersion');
const tailRiskService = require('../services/tailRiskService');
const { isAdminEmail } = require('../utils/adminEmails');
const adminAudit = require('../services/adminAuditService');
const AUDIT = require('../services/adminAuditActions');

/**
 * Cancel a Stripe subscription for admin delete/reset flows (Phase 11 — fixes
 * HIGH-5.8/6.2). Returns { ok, alreadyGone, error }:
 *   ok=true, alreadyGone=false → canceled now
 *   ok=true, alreadyGone=true  → already gone at Stripe (resource_missing) — the
 *                                desired end state is reached
 *   ok=false                   → the cancel FAILED. The caller MUST NOT pretend
 *                                the customer stopped being billed (a silent
 *                                warn-and-proceed was the original bug).
 * Modeled on updateSubscription's Stripe handling. `_stripe` is injectable for
 * tests; production constructs the real client.
 */
async function cancelStripeSubscription(stripeSubscriptionId, _stripe = null) {
  try {
    const stripe = _stripe || new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: STRIPE_API_VERSION });
    await stripe.subscriptions.cancel(stripeSubscriptionId);
    return { ok: true, alreadyGone: false };
  } catch (err) {
    if (err.code === 'resource_missing') return { ok: true, alreadyGone: true };
    console.error(
      `[admin][ORPHAN] Stripe cancel FAILED for ${stripeSubscriptionId} — the customer may STILL BE BILLED; ` +
        `MANUAL CANCELLATION REQUIRED: ${err.message}`
    );
    return { ok: false, error: err.message };
  }
}

// ─── Canonical MRR pricing (Phase 11) ───────────────────────────
// Single source of truth for admin revenue: prices come from the tier config
// (configTiers → TierConfig monthlyPrice/yearlyPrice/extraSeatPrice), NOT stale
// inline maps. Normalises the pro→professional legacy alias so BOTH real Stripe
// subs (planId 'pro-*') and admin-overridden orgs ('professional-*') price at
// their TRUE tier. Yearly bills at yearlyPrice/12; purchased extra editor seats
// add extraSeatPrice each. Free / unknown plan → 0.
const MRR_TIERS = ['standard', 'professional', 'agency'];

async function loadTierPriceMap() {
  const configs = await Promise.all(MRR_TIERS.map((t) => tierService.getTierConfig(t)));
  const map = {};
  MRR_TIERS.forEach((t, i) => {
    map[t] = configs[i] || null;
    // A null config here (TierConfig not synced / lookup failure) makes every sub
    // on that tier price at $0 — surface it rather than silently under-reporting MRR.
    if (!configs[i]) console.warn(`[admin] MRR: no TierConfig for '${t}' — subs on this tier will price at $0`);
  });
  return map;
}

function subMonthlyRevenue(sub, priceMap) {
  if (!sub?.planId || sub.planId === 'free') return 0;
  // px/SPEC.md P11: a trial pays nothing yet, so it is not revenue.
  if (sub.status === 'trialing') return 0;
  const [rawTier, billing] = sub.planId.split('-');
  const tier = rawTier === 'pro' ? 'professional' : rawTier; // normalise legacy alias
  const cfg = priceMap[tier];
  if (!cfg) return 0;
  // Agency yearly is closed (yearlyPrice null): a legacy yearly sub is priced
  // at 12 x monthly / 12 rather than $0.
  let mrr = billing === 'yearly'
    ? (cfg.yearlyPrice != null ? Math.round(cfg.yearlyPrice / 12) : (cfg.monthlyPrice || 0))
    : (cfg.monthlyPrice || 0);
  const extra = sub.purchasedExtraSeats || 0;
  if (extra > 0) mrr += extra * (cfg.extraSeatPrice || 0);
  // P6: extra client workspaces ($19/mo each on Agency).
  const clients = sub.purchasedExtraClients || 0;
  if (clients > 0) mrr += clients * (cfg.extraClientPrice || 0);
  return mrr;
}

// ─── User lookup (for frontend admin auth verification) ─────

// ─── Plan re-evaluation after an admin plan change (BIL-18, LIFE-5) ──
// An admin override or reset changes the tier outside Stripe, so no webhook
// re-runs the side effects. Re-run them here: drop the tier cache, re-apply
// (or lift) downgrade locks, and reconcile the offboarding lifecycle (a comp
// during wind-down must recover the org instead of letting it be suspended).
// Best-effort: the plan change itself already succeeded. `planReevaluation`
// is exported so tests can stub it; `connected` skips the DB-backed steps
// when there is no database (unit tests).
const planReevaluation = {
  connected: () => require('mongoose').connection.readyState === 1,
  async run(orgId) {
    const out = { tierCacheCleared: false, locksApplied: false, lifecycleReconciled: false, errors: [] };
    try {
      // Tier cache plus the caches derived from it (tenant host -> org +
      // entitlement, brand), so a tenant host and the brand follow the
      // admin's plan change at once (D5). Never throws.
      tierService.invalidateOrgEntitlement(orgId || null);
      out.tierCacheCleared = true;
    } catch (err) {
      out.errors.push(`tier cache: ${err.message}`);
    }
    if (!orgId || !planReevaluation.connected()) return out;
    try {
      await require('../services/downgradeService').applyLocksForOrg(orgId);
      out.locksApplied = true;
    } catch (err) {
      out.errors.push(`locks: ${err.message}`);
    }
    try {
      await require('../services/lifecycleService').reconcile(orgId);
      out.lifecycleReconciled = true;
    } catch (err) {
      out.errors.push(`lifecycle: ${err.message}`);
    }
    if (out.errors.length) console.error(`[admin] plan re-evaluation for org ${orgId} incomplete:`, out.errors.join('; '));
    return out;
  },
};

const userLookup = async (req, res) => {
  try {
    // Phase 19B: an impersonation session must never be reported as admin — even
    // the frontend shell. Unlike the real admin data routes (adminMiddleware →
    // validateAdmin), this route is authenticateToken-only, so it enforces the
    // impersonation block itself.
    if (req.user?.impersonatedBy) {
      return res.status(403).json({ valid: false, error: 'Admin access required' });
    }

    const user = await User.findById(req.user.userId).select('userId email roles status verified');

    if (!user) {
      return res.status(404).json({ valid: false, error: 'User not found' });
    }

    if (user.status !== 'active') {
      return res.status(403).json({ valid: false, error: 'User account not active' });
    }

    // Env-only admin allowlist (ADMIN_EMAILS + ADMIN_EMAILS_2..5), matching the
    // real data gate (validateAdmin). Role claims are deliberately NOT honored
    // here: before Phase 2 they were, which let a role-holder load the admin
    // shell that then 403'd on every tab. The shell now renders only for
    // accounts the gate will actually admit.
    if (user.verified !== true || !isAdminEmail(user.email)) {
      return res.status(403).json({ valid: false, error: 'Admin access required' });
    }

    res.json({
      valid: true,
      user: {
        userId: user._id.toString(),
        email: user.email,
        roles: [...(user.roles || []), 'admin'],
        status: user.status,
      },
    });
  } catch (error) {
    console.error('[admin] userLookup error:', error.message);
    res.status(500).json({ valid: false, error: 'Lookup failed' });
  }
};

// ─── Dashboard stats ────────────────────────────────────────

const getDashboardStats = async (req, res) => {
  try {
    const now = new Date();
    const thirtyDaysAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);

    const [
      totalUsers,
      newUsersThisMonth,
      totalOrganizations,
      activeSubscriptions,
      totalWorkspaces,
      totalContent,
      tailRiskOrgs,
    ] = await Promise.all([
      User.countDocuments(),
      User.countDocuments({ createdAt: { $gte: thirtyDaysAgo } }),
      Organization.countDocuments(),
      Subscription.countDocuments({ status: { $in: ['active', 'trialing'] } }),
      Workspace.countDocuments(),
      Content.countDocuments(),
      // Phase 14: >200-articles/mo negative-margin tail cohort (watchable tile).
      // Non-fatal: a telemetry tile must never 500 the whole dashboard — but log
      // the failure so a broken query is observable, not a permanent silent 0.
      tailRiskService.countHighVolumeOrgs().catch((e) => {
        console.error('[admin] tailRisk cohort query failed:', e.message);
        return 0;
      }),
    ]);

    // Revenue estimate from active subscriptions — priced from the canonical
    // tier config (fixes the pre-v4.1 bug where real 'pro-*' subs matched no
    // branch → Pro counted as $0, and Pro/Agency were mis-priced at $79/$199).
    const subscriptions = await Subscription.find({
      status: { $in: ['active', 'trialing'] },
    })
      .select('planId status purchasedExtraSeats purchasedExtraClients')
      .lean();

    const priceMap = await loadTierPriceMap();
    let monthlyRevenue = 0;
    for (const sub of subscriptions) monthlyRevenue += subMonthlyRevenue(sub, priceMap);

    // Credit stats
    const creditTxs = await CreditTransaction.countDocuments({
      createdAt: { $gte: thirtyDaysAgo },
    });

    res.json({
      totalUsers,
      newUsersThisMonth,
      totalOrganizations,
      activeSubscriptions,
      totalWorkspaces,
      totalContent,
      monthlyRevenue,
      creditTransactions: creditTxs,
      tailRiskOrgs,
    });
  } catch (error) {
    console.error('[admin] getDashboardStats error:', error.message);
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
};

// ─── Users list ─────────────────────────────────────────────

const getUsers = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 50;
    const search = req.query.search || '';
    const status = req.query.status || 'all';
    const sortBy = req.query.sortBy || 'createdAt';
    const sortOrder = req.query.sortOrder === 'asc' ? 1 : -1;

    const filter = {};
    if (status !== 'all') filter.status = status;
    if (search) {
      filter.$or = [
        { email: { $regex: search, $options: 'i' } },
        { 'profile.name': { $regex: search, $options: 'i' } },
      ];
    }

    const [users, total] = await Promise.all([
      User.find(filter)
        .select('userId email profile status verified roles lastLogin createdAt')
        .sort({ [sortBy]: sortOrder })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      User.countDocuments(filter),
    ]);

    // Batch-enrich with all org memberships + owned orgs
    // Owner role is implicit (not stored in OrgMember), so query both sources
    const userIds = users.map((u) => u._id);
    const [allMemberships, ownedOrgs] = await Promise.all([
      OrgMember.find({ userId: { $in: userIds }, status: 'active' })
        .select('userId organizationId role')
        .lean(),
      Organization.find({ ownerId: { $in: userIds } })
        .select('ownerId name')
        .lean(),
    ]);

    // Collect all org IDs from both memberships and owned orgs
    const memberOrgIds = allMemberships.map((m) => m.organizationId.toString());
    const ownedOrgIds = ownedOrgs.map((o) => o._id.toString());
    const allOrgIds = [...new Set([...memberOrgIds, ...ownedOrgIds])];

    const [allOrgs, allSubs] = await Promise.all([
      Organization.find({ _id: { $in: allOrgIds } }).select('name').lean(),
      Subscription.find({ organizationId: { $in: allOrgIds } }).select('organizationId planId status').lean(),
    ]);

    const orgMap = Object.fromEntries(allOrgs.map((o) => [o._id.toString(), o]));
    const subMap = Object.fromEntries(allSubs.map((s) => [s.organizationId.toString(), s]));

    // Build a map of ownerId -> [orgIds] for fast lookup
    const ownerOrgMap = new Map();
    for (const o of ownedOrgs) {
      const ownerStr = o.ownerId.toString();
      if (!ownerOrgMap.has(ownerStr)) ownerOrgMap.set(ownerStr, []);
      ownerOrgMap.get(ownerStr).push(o._id.toString());
    }

    const enriched = users.map((user) => {
      const userIdStr = user._id.toString();

      // Start with owned orgs (role: 'owner')
      const seenOrgIds = new Set();
      const organizations = [];

      const userOwnedOrgIds = ownerOrgMap.get(userIdStr) || [];
      for (const orgIdStr of userOwnedOrgIds) {
        seenOrgIds.add(orgIdStr);
        const org = orgMap[orgIdStr];
        const sub = subMap[orgIdStr];
        organizations.push({
          id: orgIdStr,
          name: org?.name || 'Unknown',
          plan: sub?.planId?.split('-')[0] || 'free',
          role: 'owner',
        });
      }

      // Add member orgs (skip if already added as owner)
      const memberships = allMemberships.filter((m) => m.userId.toString() === userIdStr);
      for (const m of memberships) {
        const orgIdStr = m.organizationId.toString();
        if (seenOrgIds.has(orgIdStr)) continue;
        seenOrgIds.add(orgIdStr);
        const org = orgMap[orgIdStr];
        const sub = subMap[orgIdStr];
        organizations.push({
          id: m.organizationId,
          name: org?.name || 'Unknown',
          plan: sub?.planId?.split('-')[0] || 'free',
          role: m.role,
        });
      }

      return {
        id: user._id,
        userId: user.userId,
        email: user.email,
        nickname: user.profile?.name || 'N/A',
        status: user.status || 'active',
        verified: user.verified || false,
        roles: user.roles || [],
        organizations,
        lastLogin: user.lastLogin,
        createdAt: user.createdAt,
      };
    });

    res.json({
      users: enriched,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('[admin] getUsers error:', error.message);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
};

// ─── Subscriptions list ─────────────────────────────────────

const getSubscriptions = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 50;
    const status = req.query.status || 'all';
    const search = req.query.search || '';
    const plan = req.query.plan || 'all';
    const sortBy = req.query.sortBy || 'createdAt';
    const sortOrder = req.query.sortOrder === 'asc' ? 1 : -1;

    const filter = {};
    if (status !== 'all') filter.status = status;
    if (plan !== 'all') {
      // 'professional' subs are stored with BOTH the legacy `pro-*` and the
      // newer `professional-*` planId prefixes (stripeCatalog: the professional
      // tier's canonical prefix is `pro-*`; Subscription.js enum lists both).
      // The old `^${plan}` regex matched only `professional-*`, hiding every
      // real Stripe `pro-*` Professional customer from the admin list. Match
      // both aliases for that tier; every other plan keeps the original prefix
      // match unchanged (no `pro` bleed — no other tier planId starts with "pro").
      filter.planId = (plan === 'professional' || plan === 'pro')
        ? { $regex: '^(pro|professional)', $options: 'i' }
        : { $regex: `^${plan}`, $options: 'i' };
    }

    // Build sort
    const sortField = ['createdAt', 'currentPeriodEnd', 'planId'].includes(sortBy) ? sortBy : 'createdAt';

    // If searching, find matching user/org IDs first
    let userIdFilter = null;
    let orgIdFilter = null;
    if (search) {
      const [matchingUsers, matchingOrgs] = await Promise.all([
        User.find({
          $or: [
            { email: { $regex: search, $options: 'i' } },
            { 'profile.name': { $regex: search, $options: 'i' } },
          ],
        }).select('_id').lean(),
        Organization.find({
          name: { $regex: search, $options: 'i' },
        }).select('_id').lean(),
      ]);
      userIdFilter = matchingUsers.map((u) => u._id);
      orgIdFilter = matchingOrgs.map((o) => o._id);

      filter.$or = [
        ...(userIdFilter.length ? [{ userId: { $in: userIdFilter } }] : []),
        ...(orgIdFilter.length ? [{ organizationId: { $in: orgIdFilter } }] : []),
      ];
      // If no matches at all, return empty
      if (!filter.$or.length) {
        return res.json({
          subscriptions: [],
          pagination: { page, limit, total: 0, pages: 0 },
        });
      }
    }

    const [subscriptions, total] = await Promise.all([
      Subscription.find(filter)
        .sort({ [sortField]: sortOrder })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Subscription.countDocuments(filter),
    ]);

    // Enrich with user/org info
    const enriched = await Promise.all(
      subscriptions.map(async (sub) => {
        const user = await User.findById(sub.userId).select('email profile').lean();
        const org = await Organization.findById(sub.organizationId).select('name').lean();

        return {
          id: sub._id,
          subId: sub._id,
          userId: sub.userId,
          organizationId: sub.organizationId,
          user: {
            email: user?.email || 'Unknown',
            nickname: user?.profile?.name || 'N/A',
          },
          organization: org?.name || 'Unknown',
          planId: sub.planId,
          plan: sub.planId?.split('-')[0] || 'free',
          status: sub.status,
          currentPeriodEnd: sub.currentPeriodEnd,
          cancelAtPeriodEnd: sub.cancelAtPeriodEnd || false,
          autoRenew: !sub.canceledAt,
          stripeSubscriptionId: sub.stripeSubscriptionId || null,
          createdAt: sub.createdAt,
        };
      })
    );

    res.json({
      subscriptions: enriched,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error('[admin] getSubscriptions error:', error.message);
    res.status(500).json({ error: 'Failed to fetch subscriptions' });
  }
};

// ─── Credit management ──────────────────────────────────────

const manageUserCredits = async (req, res) => {
  try {
    const { userId } = req.params;
    const { action, reason } = req.body;
    // Coerce to Number: a string amount would string-concatenate on the 'add'
    // path (100 + "50" → "10050"). Number.isFinite also rejects Infinity/NaN.
    const amount = Number(req.body.amount);

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Valid amount required' });
    }

    const user = await User.findOne({ userId: parseInt(userId) });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Get or create UserCredit
    const userCredit = await UserCredit.getOrCreateForUser(user._id);
    const previousBalance = userCredit.freeCredits;

    if (action === 'add') {
      userCredit.freeCredits += amount;
    } else if (action === 'subtract') {
      userCredit.freeCredits = Math.max(0, userCredit.freeCredits - amount);
    } else if (action === 'set') {
      userCredit.freeCredits = amount;
    } else {
      return res.status(400).json({ error: 'Invalid action. Use: add, subtract, set' });
    }

    await userCredit.save();

    // Log the transaction
    await CreditTransaction.logTransaction({
      orgId: null,
      userId: user._id,
      type: 'general_grant',
      amount: action === 'subtract' ? -amount : amount,
      pool: 'user_free',
      description: reason || `Admin ${action}: ${amount} credits`,
      balanceAfter: userCredit.freeCredits,
    });

    // Compute total balance including org credits
    const membership = await OrgMember.findOne({ userId: user._id, status: 'active' })
      .select('organizationId')
      .lean();
    let orgCredits = 0;
    if (membership) {
      const credit = await Credit.findOne({ organizationId: membership.organizationId }).lean();
      orgCredits = (credit?.subscriptionCredits || 0) + (credit?.generalCredits || 0);
    }

    adminAudit.fromReq(req, {
      action: AUDIT.USER_CREDITS, targetType: 'user', targetId: userId,
      ...adminAudit.withDiff({ freeCredits: previousBalance }, { freeCredits: userCredit.freeCredits }),
      meta: { op: action, amount, reason: reason || null },
    });
    res.json({
      previousBalance,
      newBalance: orgCredits + userCredit.freeCredits,
      newFreeBalance: userCredit.freeCredits,
      action,
      amount,
    });
  } catch (error) {
    console.error('[admin] manageUserCredits error:', error.message);
    res.status(500).json({ error: 'Failed to manage credits' });
  }
};

// ─── Organizations list ─────────────────────────────────────

const getOrganizations = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 50;
    const search = req.query.search || '';

    const filter = {};
    if (search) {
      filter.$or = [
        { name: { $regex: search, $options: 'i' } },
        { slug: { $regex: search, $options: 'i' } },
      ];
    }

    const [orgs, total] = await Promise.all([
      Organization.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Organization.countDocuments(filter),
    ]);

    const enriched = await Promise.all(
      orgs.map(async (org) => {
        const [memberCount, workspaceCount, sub, owner, credit] = await Promise.all([
          OrgMember.countDocuments({ organizationId: org._id, status: 'active' }),
          Workspace.countDocuments({ organizationId: org._id }),
          Subscription.findOne({
            organizationId: org._id,
            status: { $in: ['active', 'trialing'] },
          })
            .select('planId status')
            .lean(),
          User.findById(org.ownerId).select('email profile').lean(),
          Credit.findOne({ organizationId: org._id }).lean(),
        ]);

        return {
          id: org._id,
          name: org.name,
          slug: org.slug,
          owner: owner?.email || 'Unknown',
          memberCount,
          workspaceCount,
          plan: sub?.planId?.split('-')[0] || 'free',
          subscriptionStatus: sub?.status || 'none',
          isPersonal: org.isPersonal || false,
          credits: {
            subscription: credit?.subscriptionCredits || 0,
            general: credit?.generalCredits || 0,
            total: (credit?.subscriptionCredits || 0) + (credit?.generalCredits || 0),
          },
          createdAt: org.createdAt,
        };
      })
    );

    res.json({
      organizations: enriched,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error('[admin] getOrganizations error:', error.message);
    res.status(500).json({ error: 'Failed to fetch organizations' });
  }
};

// ─── Organization detail ────────────────────────────────────

const getOrganizationDetail = async (req, res) => {
  try {
    const { orgId } = req.params;

    const org = await Organization.findById(orgId).lean();
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    // Resolve tier from subscription (orgs have no free tier — free belongs to individual users)
    const activeSub = await Subscription.findOne({
      organizationId: orgId,
      status: { $in: ['active', 'trialing'] },
    })
      .select('planId')
      .lean();
    const tierName = activeSub?.planId ? activeSub.planId.split('-')[0] : null;
    const normalized = tierName && tierName !== 'free'
      ? (tierName === 'pro' ? 'professional' : tierName)
      : null;

    const [owner, members, subscription, credit, workspaces, tierConfig] = await Promise.all([
      User.findById(org.ownerId).select('email profile userId status').lean(),
      OrgMember.find({ organizationId: orgId }).select('userId email role status locked').lean(),
      Subscription.findOne({ organizationId: orgId }).lean(),
      Credit.findOne({ organizationId: orgId }).lean(),
      Workspace.find({ organizationId: orgId }).select('name workspaceNumber locked members createdAt').lean(),
      normalized ? TierConfig.findOne({ tier: normalized }).lean() : Promise.resolve(null),
    ]);

    // Current period usage
    const now = new Date();
    const period = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const [monthlyUsage, lifetimeUsage] = await Promise.all([
      UsageTracker.findOne({ organizationId: orgId, period }).lean(),
      UsageTracker.findOne({ organizationId: orgId, period: 'lifetime' }).lean(),
    ]);

    // Enrich members with profile info
    const enrichedMembers = await Promise.all(
      members.map(async (m) => {
        const user = await User.findById(m.userId).select('profile status').lean();
        return { ...m, name: user?.profile?.name || 'N/A', userStatus: user?.status };
      })
    );

    // Recent credit transactions
    const recentTransactions = await CreditTransaction.find({ organizationId: orgId })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    res.json({
      organization: {
        id: org._id,
        name: org.name,
        slug: org.slug,
        isPersonal: org.isPersonal,
        avatar: org.avatar,
        createdAt: org.createdAt,
      },
      owner: owner
        ? {
            id: owner._id,
            userId: owner.userId,
            email: owner.email,
            name: owner.profile?.name || 'N/A',
            status: owner.status,
          }
        : null,
      members: enrichedMembers,
      subscription: subscription
        ? {
            id: subscription._id,
            planId: subscription.planId,
            plan: subscription.planId?.split('-')[0] || 'free',
            status: subscription.status,
            currentPeriodStart: subscription.currentPeriodStart,
            currentPeriodEnd: subscription.currentPeriodEnd,
            cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
            canceledAt: subscription.canceledAt,
            purchasedExtraSeats: subscription.purchasedExtraSeats,
            stripeCustomerId: subscription.stripeCustomerId,
            stripeSubscriptionId: subscription.stripeSubscriptionId,
            defaultPaymentMethod: subscription.defaultPaymentMethod,
          }
        : null,
      credits: {
        subscription: credit?.subscriptionCredits || 0,
        general: credit?.generalCredits || 0,
        total: (credit?.subscriptionCredits || 0) + (credit?.generalCredits || 0),
        expiresAt: credit?.subscriptionCreditsExpireAt || null,
        lastResetAt: credit?.lastResetAt || null,
      },
      usage: {
        monthly: monthlyUsage || {},
        lifetime: lifetimeUsage || {},
      },
      tierConfig: tierConfig || null,
      workspaces,
      recentTransactions,
    });
  } catch (error) {
    console.error('[admin] getOrganizationDetail error:', error.message);
    res.status(500).json({ error: 'Failed to fetch organization detail' });
  }
};

// ─── Update organization ────────────────────────────────────

const updateOrganization = async (req, res) => {
  try {
    const { orgId } = req.params;
    const { name } = req.body;

    const org = await Organization.findById(orgId);
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    const oldName = org.name;
    if (name && name.trim() && name.trim() !== org.name) {
      org.name = name.trim();
      org.slug = await Organization.generateSlug(name.trim(), org.ownerId);
    }

    await org.save();
    adminAudit.fromReq(req, {
      action: AUDIT.ORG_UPDATE, targetType: 'org', targetId: orgId,
      ...adminAudit.withDiff({ name: oldName }, { name: org.name }),
    });
    res.json({ success: true, organization: { id: org._id, name: org.name, slug: org.slug } });
  } catch (error) {
    console.error('[admin] updateOrganization error:', error.message);
    res.status(500).json({ error: 'Failed to update organization' });
  }
};

// ─── Manage org credits ─────────────────────────────────────

const manageOrgCredits = async (req, res) => {
  try {
    const { orgId } = req.params;
    const { action, pool, reason } = req.body;
    // Coerce to Number (see manageUserCredits): a string amount string-concatenates
    // on the 'add' path.
    const amount = Number(req.body.amount);

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Valid amount required' });
    }
    if (!['subscription', 'general'].includes(pool)) {
      return res.status(400).json({ error: 'Pool must be "subscription" or "general"' });
    }
    if (!['add', 'subtract', 'set'].includes(action)) {
      return res.status(400).json({ error: 'Action must be "add", "subtract", or "set"' });
    }

    const org = await Organization.findById(orgId);
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    const credit = await Credit.getOrCreateForOrg(orgId);
    const field = pool === 'subscription' ? 'subscriptionCredits' : 'generalCredits';
    const previousBalance = credit[field];

    if (action === 'add') {
      credit[field] += amount;
    } else if (action === 'subtract') {
      credit[field] = Math.max(0, credit[field] - amount);
    } else if (action === 'set') {
      credit[field] = amount;
    }

    if (action !== 'subtract') credit.lowBalanceNotifiedAt = null; // re-arm credits_low
    await credit.save();

    await CreditTransaction.logTransaction({
      orgId,
      userId: null,
      type: action === 'subtract' ? 'adjustment' : 'general_grant',
      amount: action === 'subtract' ? -amount : amount,
      pool,
      description: reason || `Admin ${action}: ${amount} ${pool} credits`,
      balanceAfter: credit[field],
    });

    adminAudit.fromReq(req, {
      action: AUDIT.ORG_CREDITS, targetType: 'org', targetId: orgId,
      ...adminAudit.withDiff({ [pool]: previousBalance }, { [pool]: credit[field] }),
      meta: { op: action, pool, amount, reason: reason || null },
    });
    res.json({
      previousBalance,
      newBalance: credit[field],
      totalOrgCredits: credit.subscriptionCredits + credit.generalCredits,
      pool,
      action,
      amount,
    });
  } catch (error) {
    console.error('[admin] manageOrgCredits error:', error.message);
    res.status(500).json({ error: 'Failed to manage org credits' });
  }
};

// ─── Entitlement overrides (px/SPEC.md P6, D18) ─────────────

const OVERRIDE_NUMBER_FIELDS = [
  'maxWorkspaces', 'maxExtraClients', 'maxAiTrackerDailyPrompts', 'maxAiTrackerPromptsPerMonth',
  'maxSeats', 'maxArticlesPerMonth', 'creditsPerMonth', 'clientViewers',
  'maxVisibilityAuditsPerMonth', // AI Audits (aud/SPEC.md D1)
];
const OVERRIDE_CUSTOM_FLAGS = ['whiteLabel', 'brandedReports', 'monthlyClientEmails'];

/**
 * PUT /api/admin/organizations/:orgId/entitlement-overrides { overrides }
 * Deals above 40 clients (and other admin exceptions): numbers (or null for
 * unlimited) and custom flags, applied last by tierService.getOrgTierConfig.
 * `overrides: null` clears them. Admin only, audited.
 */
const updateEntitlementOverrides = async (req, res) => {
  try {
    const { orgId } = req.params;
    const raw = req.body?.overrides;
    let clean = null;
    if (raw !== null) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return res.status(400).json({ error: 'overrides must be an object or null' });
      }
      clean = {};
      for (const [k, v] of Object.entries(raw)) {
        if (k === 'custom') {
          if (!v || typeof v !== 'object' || Array.isArray(v)) return res.status(400).json({ error: 'custom must be an object' });
          for (const [flag, on] of Object.entries(v)) {
            if (!OVERRIDE_CUSTOM_FLAGS.includes(flag) || typeof on !== 'boolean') {
              return res.status(400).json({ error: `custom.${flag} is not an overridable flag` });
            }
          }
          clean.custom = { ...v };
        } else if (OVERRIDE_NUMBER_FIELDS.includes(k)) {
          if (v !== null && !(Number.isInteger(v) && v >= 0 && v <= 100000)) {
            return res.status(400).json({ error: `${k} must be a whole number of 0 or more, or null` });
          }
          clean[k] = v;
        } else {
          return res.status(400).json({ error: `${k} is not an overridable field` });
        }
      }
      if (Object.keys(clean).length === 0) clean = null;
    }
    const org = await Organization.findById(orgId).select('entitlementOverrides').lean();
    if (!org) return res.status(404).json({ error: 'Organization not found' });
    await Organization.updateOne({ _id: orgId }, { $set: { entitlementOverrides: clean } });
    tierService.invalidateOrgEntitlement(orgId);
    require('../services/downgradeService').applyLocksForOrg(orgId).catch((err) =>
      console.error(`[admin] entitlement override lock error for org=${orgId}:`, err.message));
    adminAudit.fromReq(req, {
      action: AUDIT.ORG_ENTITLEMENTS,
      targetType: 'org',
      targetId: orgId,
      ...adminAudit.withDiff({ entitlementOverrides: org.entitlementOverrides || null }, { entitlementOverrides: clean }),
    });
    res.json({ success: true, entitlementOverrides: clean });
  } catch (error) {
    if (error?.name === 'CastError') return res.status(400).json({ error: 'Invalid orgId' });
    console.error('[admin] updateEntitlementOverrides error:', error.message);
    res.status(500).json({ error: 'Failed to update entitlement overrides' });
  }
};

// ─── Refund by usage (px/SPEC.md P12) ───────────────────────

/**
 * POST /api/admin/subscriptions/:subId/refund { confirm: true } — refunds the
 * last paid invoice under the usage policy (refundPolicy.computeRefund), then
 * cancels the subscription at once. The owner sees the same numbers in the
 * cancel dialog (GET /billing/refund-preview). Admin only, audited.
 */
const refundSubscription = async (req, res) => {
  try {
    const { subId } = req.params;
    const sub = await Subscription.findById(subId);
    if (!sub) return res.status(404).json({ error: 'Subscription not found' });
    if (!sub.stripeSubscriptionId) return res.status(400).json({ error: 'This subscription has no Stripe record.' });

    const refundPolicy = require('../services/billing/refundPolicy');
    const preview = await refundPolicy.computeRefund(sub.organizationId, { sub: sub.toObject() });
    if (req.body?.confirm !== true) return res.json({ preview, executed: false });
    if (!preview.eligible || !(preview.refundAmount > 0)) {
      return res.status(409).json({ error: 'No refund is due under the usage policy.', code: preview.reason || 'NOT_ELIGIBLE', preview });
    }

    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: STRIPE_API_VERSION });
    const paymentIntentOf = async (invoice) => {
      if (invoice?.paymentIntentId) return invoice.paymentIntentId;
      if (!invoice?.invoiceId) return null;
      const inv = await stripe.invoices.retrieve(invoice.invoiceId, { expand: ['payments'] });
      const direct = inv?.payment_intent;
      let pi = direct ? (typeof direct === 'string' ? direct : direct.id)
        : ((inv?.payments?.data || []).map((p) => p?.payment?.payment_intent).find(Boolean) || null);
      if (pi && typeof pi !== 'string') pi = pi.id;
      return pi || null;
    };

    // Review fix: one refund per paid invoice of the period (plan payment and
    // its prorations), each its share of the total. Every payment is found
    // BEFORE any money moves.
    const parts = (preview.invoices?.length ? preview.invoices : [{ ...preview.invoice, refundAmount: preview.refundAmount }])
      .filter((p) => p && Number(p.refundAmount) > 0);
    for (const part of parts) {
      part.paymentIntentId = await paymentIntentOf(part);
      if (!part.paymentIntentId) {
        return res.status(409).json({ error: `Could not find the payment of invoice ${part.invoiceId}.`, code: 'PAYMENT_NOT_FOUND', preview });
      }
    }

    const refunds = [];
    for (const part of parts) {
      const refund = await stripe.refunds.create(
        {
          payment_intent: part.paymentIntentId,
          amount: Math.round(part.refundAmount * 100),
          reason: 'requested_by_customer',
          metadata: { suparank_reason: 'usage_policy', organizationId: String(sub.organizationId), usage: String(preview.usage?.share ?? '') },
        },
        { idempotencyKey: `usage-refund-${sub._id}-${part.invoiceId}` }
      );
      refunds.push({ id: refund.id, invoiceId: part.invoiceId, paymentIntentId: part.paymentIntentId, amount: part.refundAmount });
    }
    try {
      await stripe.subscriptions.cancel(sub.stripeSubscriptionId, { prorate: false });
    } catch (err) {
      if (err?.code !== 'resource_missing') throw err;
    }

    for (const r of refunds) {
      sub.refunds.push({
        refundId: r.id,
        invoiceId: r.invoiceId,
        paymentIntentId: r.paymentIntentId,
        amount: r.amount,
        currency: preview.currency,
        usage: preview.usage?.share ?? null,
        reason: 'usage_policy',
        actorUserId: req.user?.userId || null,
      });
    }
    // Money review: a full refund of everything ever paid leaves a founding
    // member who paid nothing; the slot goes back to the 50 (the same rule as
    // an unpaid trial, webhookController.releaseUnpaidFounding).
    let foundingReleased = null;
    if (preview.fullRefund && sub.foundingLock?.slot) {
      const everPaid = (sub.paymentHistory || []).filter((p) => p && p.status === 'paid' && Number(p.amount) > 0);
      const refundedIds = new Set((preview.invoices || []).map((i) => i.invoiceId));
      if (everPaid.length && everPaid.every((p) => refundedIds.has(p.invoiceId))) {
        try {
          const FoundingSlot = require('../models/FoundingSlot');
          await FoundingSlot.deleteOne({ organizationId: sub.organizationId, slot: sub.foundingLock.slot });
          foundingReleased = sub.foundingLock.slot;
          sub.foundingLock = null;
        } catch (err) {
          console.error(`[admin] founding slot release failed for sub=${subId}:`, err.message);
        }
      }
    }
    await sub.save();

    adminAudit.fromReq(req, {
      action: AUDIT.SUB_REFUND,
      targetType: 'sub',
      targetId: subId,
      meta: {
        refundIds: refunds.map((r) => r.id),
        amount: preview.refundAmount,
        usage: preview.usage?.share ?? null,
        invoiceIds: refunds.map((r) => r.invoiceId),
        ...(foundingReleased != null ? { foundingSlotReleased: foundingReleased } : {}),
      },
    });
    res.json({
      executed: true,
      refund: { id: refunds[0]?.id || null, amount: preview.refundAmount, currency: preview.currency },
      refunds,
      preview,
    });
  } catch (error) {
    console.error('[admin] refundSubscription error:', error.message);
    res.status(500).json({ error: 'Failed to refund the subscription' });
  }
};

// ─── Update subscription (admin override) ───────────────────

const updateSubscription = async (req, res) => {
  try {
    const { subId } = req.params;
    const { action } = req.body;

    const sub = await Subscription.findById(subId);
    if (!sub) return res.status(404).json({ error: 'Subscription not found' });

    const VALID_ACTIONS = ['cancel_at_period_end', 'reactivate', 'cancel_immediately'];
    if (!VALID_ACTIONS.includes(action)) {
      return res.status(400).json({ error: 'Invalid action' });
    }

    if (sub.stripeSubscriptionId) {
      // Stripe is the source of truth: call it first, persist only on success.
      // Credits expiry, usage reset, and customer email are owned by the
      // webhook handlers (subscription.updated / subscription.deleted).
      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: STRIPE_API_VERSION });
      try {
        if (action === 'cancel_at_period_end') {
          await stripe.subscriptions.update(sub.stripeSubscriptionId, {
            cancel_at_period_end: true,
          });
          sub.cancelAtPeriodEnd = true;
          // canceledAt is set by the subscription.updated webhook — the sub
          // is only scheduled to cancel, not canceled yet.
        } else if (action === 'reactivate') {
          if (sub.status === 'canceled') {
            return res.status(409).json({
              error:
                'Subscription is already terminated at Stripe and cannot be reactivated. Create a new subscription instead.',
            });
          }
          await stripe.subscriptions.update(sub.stripeSubscriptionId, {
            cancel_at_period_end: false,
          });
          sub.cancelAtPeriodEnd = false;
          sub.canceledAt = null;
        } else if (action === 'cancel_immediately') {
          await stripe.subscriptions.cancel(sub.stripeSubscriptionId);
          sub.status = 'canceled';
          sub.canceledAt = new Date();
        }
      } catch (stripeError) {
        if (stripeError.code === 'resource_missing') {
          // Already gone at Stripe — reconcile the local record.
          sub.status = 'canceled';
          sub.canceledAt = sub.canceledAt || new Date();
          sub.cancelAtPeriodEnd = false;
          await sub.save();
          if (action === 'reactivate') {
            return res.status(409).json({
              error:
                'Subscription no longer exists at Stripe and cannot be reactivated. Create a new subscription instead.',
            });
          }
          // For cancel actions the desired end state is reached — respond normally.
          return res.json({
            success: true,
            subscription: {
              id: sub._id,
              status: sub.status,
              cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
              canceledAt: sub.canceledAt,
            },
          });
        }
        console.error('[admin] updateSubscription Stripe error:', stripeError.message);
        return res.status(503).json({ error: `Stripe error: ${stripeError.message}` });
      }
    } else {
      // Manual/legacy subscription with no Stripe record — DB-only override.
      console.log(`[admin] manual (non-Stripe) subscription override: sub=${subId} action=${action}`);
      if (action === 'cancel_at_period_end') {
        sub.cancelAtPeriodEnd = true;
        sub.canceledAt = new Date();
      } else if (action === 'reactivate') {
        sub.cancelAtPeriodEnd = false;
        sub.canceledAt = null;
        if (sub.status === 'canceled') sub.status = 'active';
      } else if (action === 'cancel_immediately') {
        sub.status = 'canceled';
        sub.canceledAt = new Date();
        await creditService.expireSubscriptionCredits(sub.organizationId);
      }
    }

    await sub.save();
    // Manual subs get no webhook: re-run the tier side effects (BIL-18).
    if (!sub.stripeSubscriptionId) await planReevaluation.run(sub.organizationId);

    adminAudit.fromReq(req, { action: AUDIT.SUB_UPDATE, targetType: 'sub', targetId: subId, meta: { op: action, status: sub.status } });
    res.json({
      success: true,
      subscription: {
        id: sub._id,
        status: sub.status,
        cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
        canceledAt: sub.canceledAt,
      },
    });
  } catch (error) {
    console.error('[admin] updateSubscription error:', error.message);
    res.status(500).json({ error: 'Failed to update subscription' });
  }
};

// ─── User detail ────────────────────────────────────────────

const getUserDetail = async (req, res) => {
  try {
    const { userId } = req.params;

    const user = await User.findOne({ userId: parseInt(userId) })
      .select('userId email profile status verified roles lastLogin createdAt')
      .lean();
    if (!user) return res.status(404).json({ error: 'User not found' });

    const [userCredit, userUsage, freeTier, memberships, ownedOrgs] = await Promise.all([
      UserCredit.findOne({ userId: user._id }).lean(),
      UserUsageTracker.findOne({ userId: user._id }).lean(),
      TierConfig.findOne({ tier: 'free' }).lean(),
      OrgMember.find({ userId: user._id, status: 'active' }).select('organizationId role status locked').lean(),
      Organization.find({ ownerId: user._id }).select('_id name slug').lean(),
    ]);

    // Enrich owned orgs (owner role is implicit, not in OrgMember)
    const seenOrgIds = new Set();
    const enrichedOrgs = [];

    for (const ownedOrg of ownedOrgs) {
      const orgIdStr = ownedOrg._id.toString();
      seenOrgIds.add(orgIdStr);
      const sub = await Subscription.findOne({ organizationId: ownedOrg._id }).select('planId status').lean();
      enrichedOrgs.push({
        id: ownedOrg._id,
        name: ownedOrg.name,
        slug: ownedOrg.slug || '',
        plan: sub?.planId?.split('-')[0] || 'free',
        planStatus: sub?.status || 'none',
        role: 'owner',
        status: 'active',
        locked: false,
      });
    }

    // Enrich member orgs (skip if already added as owner)
    for (const m of memberships) {
      const orgIdStr = m.organizationId.toString();
      if (seenOrgIds.has(orgIdStr)) continue;
      seenOrgIds.add(orgIdStr);
      const [org, sub] = await Promise.all([
        Organization.findById(m.organizationId).select('name slug').lean(),
        Subscription.findOne({ organizationId: m.organizationId }).select('planId status').lean(),
      ]);
      enrichedOrgs.push({
        id: m.organizationId,
        name: org?.name || 'Unknown',
        slug: org?.slug || '',
        plan: sub?.planId?.split('-')[0] || 'free',
        planStatus: sub?.status || 'none',
        role: m.role,
        status: m.status,
        locked: m.locked || false,
      });
    }

    res.json({
      user: {
        id: user._id,
        userId: user.userId,
        email: user.email,
        nickname: user.profile?.name || 'N/A',
        status: user.status || 'active',
        verified: user.verified || false,
        roles: user.roles || [],
        lastLogin: user.lastLogin,
        createdAt: user.createdAt,
      },
      freeCredits: {
        balance: userCredit?.freeCredits || 0,
        grantedAt: userCredit?.grantedAt || null,
      },
      usage: userUsage || {},
      freeTierConfig: freeTier || null,
      organizations: enrichedOrgs,
    });
  } catch (error) {
    console.error('[admin] getUserDetail error:', error.message);
    res.status(500).json({ error: 'Failed to fetch user detail' });
  }
};

// ─── Manage user quota (UserUsageTracker) ───────────────────

const VALID_COUNTERS = ['articlesCreated', 'keywordSearches', 'auditsRun', 'aiTrackerPromptsCreated', 'creditsUsed', 'visibilityAuditsRun'];

const manageUserQuota = async (req, res) => {
  try {
    const { userId } = req.params;
    const { counter, action, reason } = req.body;
    // Coerce to Number (see manageUserCredits): a string amount string-concatenates
    // on the 'add' path.
    const amount = Number(req.body.amount);

    if (!VALID_COUNTERS.includes(counter)) {
      return res.status(400).json({ error: `Invalid counter. Use: ${VALID_COUNTERS.join(', ')}` });
    }
    if (!['add', 'subtract'].includes(action)) {
      return res.status(400).json({ error: 'Action must be "add" or "subtract"' });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Valid positive amount required' });
    }

    const user = await User.findOne({ userId: parseInt(userId) });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const inc = action === 'subtract' ? -amount : amount;

    // Get current value first to enforce minimum 0
    const current = await UserUsageTracker.getCount(user._id, counter);
    const newValue = Math.max(0, current + inc);
    const actualInc = newValue - current;

    if (actualInc !== 0) {
      await UserUsageTracker.increment(user._id, counter, actualInc);
    }

    adminAudit.fromReq(req, {
      action: AUDIT.USER_QUOTA, targetType: 'user', targetId: userId,
      ...adminAudit.withDiff({ [counter]: current }, { [counter]: newValue }),
      meta: { op: action, amount },
    });
    res.json({
      counter,
      previousValue: current,
      newValue,
      action,
      amount,
      reason: reason || '',
    });
  } catch (error) {
    console.error('[admin] manageUserQuota error:', error.message);
    res.status(500).json({ error: 'Failed to manage user quota' });
  }
};

// ─── Manage org quota (UsageTracker) ────────────────────────

const manageOrgQuota = async (req, res) => {
  try {
    const { orgId } = req.params;
    const { counter, period, action, reason } = req.body;
    // Coerce to Number (see manageUserCredits): a string amount string-concatenates
    // on the 'add' path.
    const amount = Number(req.body.amount);

    if (!VALID_COUNTERS.includes(counter)) {
      return res.status(400).json({ error: `Invalid counter. Use: ${VALID_COUNTERS.join(', ')}` });
    }
    if (!period || (!/^\d{4}-\d{2}$/.test(period) && period !== 'lifetime')) {
      return res.status(400).json({ error: 'Period must be "YYYY-MM" or "lifetime"' });
    }
    if (!['add', 'subtract'].includes(action)) {
      return res.status(400).json({ error: 'Action must be "add" or "subtract"' });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Valid positive amount required' });
    }

    const org = await Organization.findById(orgId);
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    const inc = action === 'subtract' ? -amount : amount;

    // Get current value to enforce minimum 0
    const current = await UsageTracker.getCount(orgId, counter, period);
    const newValue = Math.max(0, current + inc);
    const actualInc = newValue - current;

    if (actualInc !== 0) {
      await UsageTracker.increment(orgId, counter, period, actualInc);
    }

    adminAudit.fromReq(req, {
      action: AUDIT.ORG_QUOTA, targetType: 'org', targetId: orgId,
      ...adminAudit.withDiff({ [counter]: current }, { [counter]: newValue }),
      meta: { op: action, period, amount },
    });
    res.json({
      counter,
      period,
      previousValue: current,
      newValue,
      action,
      amount,
      reason: reason || '',
    });
  } catch (error) {
    console.error('[admin] manageOrgQuota error:', error.message);
    res.status(500).json({ error: 'Failed to manage org quota' });
  }
};

// ─── Reset org to free plan (refund scenario) ───────────────

const resetOrgToFree = async (req, res) => {
  try {
    const { orgId } = req.params;

    const org = await Organization.findById(orgId);
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    const oldSub = await Subscription.findOne({ organizationId: orgId }).lean();
    const oldPlanId = oldSub?.planId || 'free';

    if (oldPlanId === 'free') {
      return res.status(400).json({ error: 'Organization is already on free plan' });
    }

    const summary = { oldPlanId, stripeCanceled: false, creditsExpired: 0, usageReset: false };

    // 1. Cancel Stripe subscription FIRST. If it genuinely fails, ABORT before
    // touching anything local — otherwise we'd mark the sub 'canceled' while the
    // customer keeps being billed (HIGH-6.2). Nothing is mutated yet, so the
    // admin can safely retry once Stripe is reachable.
    if (oldSub?.stripeSubscriptionId) {
      const result = await cancelStripeSubscription(oldSub.stripeSubscriptionId);
      if (!result.ok) {
        return res.status(503).json({
          error:
            'Could not cancel the Stripe subscription — reset aborted so the record is not marked canceled while still billing. Retry when Stripe is reachable.',
        });
      }
      // already-gone at Stripe ≠ canceled by this action (matches cascadeDelete).
      summary.stripeCanceled = !result.alreadyGone;
      console.log(`[admin] Stripe subscription ${oldSub.stripeSubscriptionId} ${result.alreadyGone ? 'already gone' : 'canceled'} for org ${orgId} (reset to free)`);
    }

    // 2. Expire all subscription credits
    const expireResult = await creditService.expireSubscriptionCredits(orgId);
    summary.creditsExpired = expireResult?.expired || 0;

    // 3. Reset monthly usage counters (org has no free tier, so stale counters
    //    would only block the user when they re-subscribe to a new paid plan)
    const now = new Date();
    const currentPeriod = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    await UsageTracker.deleteMany({ organizationId: orgId, period: currentPeriod });
    summary.usageReset = true;

    // 4. Update subscription record to free
    //    Keep stripeSubscriptionId and period dates as audit trail — only change plan/status
    const sub = await Subscription.findOne({ organizationId: orgId });
    if (sub) {
      sub.planId = 'free';
      sub.status = 'canceled';
      sub.canceledAt = new Date();
      sub.cancelAtPeriodEnd = false;
      await sub.save();
    }

    // 5. Log the reset
    await CreditTransaction.logTransaction({
      orgId,
      userId: null,
      type: 'adjustment',
      amount: 0,
      pool: 'subscription',
      description: `Admin reset to free: ${oldPlanId} → free`,
      metadata: {
        adminEmail: req.user?.email,
        oldPlanId,
        stripeCanceled: summary.stripeCanceled,
        creditsExpired: summary.creditsExpired,
        usageReset: summary.usageReset,
      },
      balanceAfter: 0,
    });

    // BIL-18: a sub without a Stripe id never gets the subscription.deleted
    // webhook, so locks and lifecycle are re-evaluated here (idempotent when
    // the webhook also runs).
    summary.reevaluation = await planReevaluation.run(orgId);

    console.log(`[admin] Org ${orgId} reset to free from ${oldPlanId} by ${req.user?.email}`, summary);

    adminAudit.fromReq(req, {
      action: AUDIT.ORG_RESET_FREE, targetType: 'org', targetId: orgId,
      before: { planId: oldPlanId }, after: { planId: 'free' }, meta: summary,
    });
    res.json({ success: true, summary });
  } catch (error) {
    console.error('[admin] resetOrgToFree error:', error.message);
    res.status(500).json({ error: 'Failed to reset org to free plan' });
  }
};

// ─── Arbitrary plan override (DB only, no billing effect) ────

// Canonical plan ids are `pro-*` (see stripePrices.js — real Stripe subs use
// these). `professional-*` is accepted as a legacy alias so existing overrides
// don't break; both resolve to the same tier/price via subMonthlyRevenue's
// pro→professional normalisation.
const VALID_PLAN_IDS = [
  'free',
  'standard-monthly', 'standard-yearly',
  'pro-monthly', 'pro-yearly',
  'professional-monthly', 'professional-yearly', // legacy alias, still accepted
  'agency-monthly', 'agency-yearly',
];

const overrideOrgPlan = async (req, res) => {
  try {
    const { orgId } = req.params;
    const { planId } = req.body;

    if (!VALID_PLAN_IDS.includes(planId)) {
      return res.status(400).json({ error: `Invalid planId. Use: ${VALID_PLAN_IDS.join(', ')}` });
    }

    const org = await Organization.findById(orgId);
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    // Only change planId in subscription record — nothing else is touched.
    // Stripe, credits, usage, billing period all stay exactly as they are.
    let sub = await Subscription.findOne({ organizationId: orgId });
    const oldPlanId = sub?.planId || 'free';

    // BE-BIL: overriding to free marks the row 'canceled', and the webhook's
    // terminal-status guard then ignores every later Stripe event for it. With
    // a live Stripe subscription that would keep charging an org that has
    // nothing. Reset to free cancels on Stripe first: use that instead.
    if (
      planId === 'free' &&
      sub?.stripeSubscriptionId &&
      !tierService.TERMINAL_STATUSES.includes(sub.status)
    ) {
      return res.status(409).json({
        error: 'This organization has a live Stripe subscription. Use Reset to free so it is canceled in Stripe first.',
        code: 'STRIPE_SUBSCRIPTION_LIVE',
      });
    }

    if (sub) {
      sub.planId = planId;
      if (planId === 'free') {
        // Orgs have no free tier — mark as canceled so it doesn't appear active.
        sub.status = 'canceled';
        sub.canceledAt = new Date();
        sub.cancelAtPeriodEnd = false;
      } else {
        // Ensure the subscription is active so the paid plan is actually usable.
        sub.status = 'active';
      }
      await sub.save();
    } else {
      sub = await Subscription.create({
        organizationId: orgId,
        userId: org.ownerId,
        planId,
        status: planId === 'free' ? 'canceled' : 'active',
      });
    }

    // BIL-18 / LIFE-5: the override changes the tier with no webhook behind
    // it. Re-apply locks and reconcile the lifecycle so a comp during wind-down
    // recovers the org. Note: an org that also has a live Stripe subscription
    // gets this planId overwritten by the next Stripe event (no comp record
    // exists outside the Subscription row yet; see the wl-fix report).
    const reevaluation = await planReevaluation.run(orgId);

    console.log(`[admin] Arbitrary plan override for org ${orgId}: ${oldPlanId} → ${planId} by ${req.user?.email}`);

    adminAudit.fromReq(req, {
      action: AUDIT.ORG_PLAN_OVERRIDE, targetType: 'org', targetId: orgId,
      ...adminAudit.withDiff({ planId: oldPlanId }, { planId }),
    });
    res.json({
      success: true,
      oldPlanId,
      newPlanId: planId,
      reevaluation,
      // The next Stripe event for this subscription replaces the override.
      stripeManaged: !!sub.stripeSubscriptionId,
      subscription: {
        id: sub._id,
        planId: sub.planId,
        plan: sub.planId?.split('-')[0] || 'free',
        status: sub.status,
      },
    });
  } catch (error) {
    console.error('[admin] overrideOrgPlan error:', error.message);
    res.status(500).json({ error: 'Failed to override org plan' });
  }
};

// ─── Subscription stats ─────────────────────────────────────

const getSubscriptionStats = async (req, res) => {
  try {
    const subscriptions = await Subscription.find().select('planId status purchasedExtraSeats purchasedExtraClients foundingLock').lean();
    const priceMap = await loadTierPriceMap();

    let activeCount = 0;
    let pastDueCount = 0;
    let canceledCount = 0;
    let trialingCount = 0;
    let monthlyRevenue = 0;
    let foundingCount = 0;
    let extraClientsCount = 0;
    const planDistribution = {};

    for (const sub of subscriptions) {
      if (sub.status === 'active') activeCount++;
      else if (sub.status === 'past_due') pastDueCount++;
      else if (sub.status === 'canceled') canceledCount++;
      else if (sub.status === 'trialing') trialingCount++;

      // Plan distribution (only non-free)
      if (sub.planId && sub.planId !== 'free') {
        planDistribution[sub.planId] = (planDistribution[sub.planId] || 0) + 1;
      }

      // MRR from active subs — canonical tier pricing (see helper). P11:
      // trialing subs are counted, not priced (they pay nothing yet).
      if (sub.status === 'active') {
        monthlyRevenue += subMonthlyRevenue(sub, priceMap);
      }
      if (sub.foundingLock?.slot && ['active', 'trialing', 'past_due'].includes(sub.status)) foundingCount++;
      if (sub.status === 'active') extraClientsCount += sub.purchasedExtraClients || 0;
    }

    res.json({
      activeCount,
      pastDueCount,
      canceledCount,
      trialingCount,
      monthlyRevenue,
      planDistribution,
      foundingCount,
      extraClientsCount,
    });
  } catch (error) {
    console.error('[admin] getSubscriptionStats error:', error.message);
    res.status(500).json({ error: 'Failed to fetch subscription stats' });
  }
};

// ─── Credit stats & listings ────────────────────────────────

const getCreditStats = async (req, res) => {
  try {
    // Account-level stats (UserCredit)
    const userCredits = await UserCredit.find({ freeCredits: { $gt: 0 } }).lean();
    const totalFreeCredits = userCredits.reduce((sum, uc) => sum + uc.freeCredits, 0);
    const usersWithCredits = userCredits.length;
    const avgCreditsPerUser = usersWithCredits ? Math.round(totalFreeCredits / usersWithCredits) : 0;

    // Org-level stats (Credit)
    const orgCredits = await Credit.find().lean();
    let totalSubscriptionCredits = 0;
    let totalGeneralCredits = 0;
    let orgsWithCredits = 0;
    for (const c of orgCredits) {
      totalSubscriptionCredits += c.subscriptionCredits || 0;
      totalGeneralCredits += c.generalCredits || 0;
      if ((c.subscriptionCredits || 0) + (c.generalCredits || 0) > 0) orgsWithCredits++;
    }
    const totalOrgCredits = totalSubscriptionCredits + totalGeneralCredits;
    const avgCreditsPerOrg = orgsWithCredits ? Math.round(totalOrgCredits / orgsWithCredits) : 0;

    // Recent transactions (last 10)
    const recentTxs = await CreditTransaction.find()
      .sort({ createdAt: -1 })
      .limit(10)
      .lean();

    const enrichedTxs = await Promise.all(
      recentTxs.map(async (tx) => {
        const org = tx.organizationId
          ? await Organization.findById(tx.organizationId).select('name').lean()
          : null;
        const user = tx.userId
          ? await User.findById(tx.userId).select('email').lean()
          : null;
        return {
          id: tx._id,
          type: tx.type,
          amount: tx.amount,
          pool: tx.pool,
          description: tx.description,
          balanceAfter: tx.balanceAfter,
          status: tx.status,
          organizationName: org?.name || null,
          userEmail: user?.email || null,
          createdAt: tx.createdAt,
        };
      })
    );

    res.json({
      account: { totalFreeCredits, usersWithCredits, avgCreditsPerUser },
      organization: {
        totalSubscriptionCredits,
        totalGeneralCredits,
        totalCredits: totalOrgCredits,
        orgsWithCredits,
        avgCreditsPerOrg,
      },
      recentTransactions: enrichedTxs,
    });
  } catch (error) {
    console.error('[admin] getCreditStats error:', error.message);
    res.status(500).json({ error: 'Failed to fetch credit stats' });
  }
};

const getCreditAccounts = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 50;
    const search = req.query.search || '';
    const sortBy = req.query.sortBy || 'freeCredits';
    const sortOrder = req.query.sortOrder === 'asc' ? 1 : -1;

    // Find users (optionally filtered by search)
    const userFilter = {};
    if (search) {
      userFilter.$or = [
        { email: { $regex: search, $options: 'i' } },
        { 'profile.name': { $regex: search, $options: 'i' } },
      ];
    }

    const users = await User.find(userFilter)
      .select('userId email profile status createdAt')
      .lean();

    // Bulk fetch user credits
    const userIds = users.map((u) => u._id);
    const credits = await UserCredit.find({ userId: { $in: userIds } }).lean();
    const creditMap = {};
    for (const c of credits) creditMap[c.userId.toString()] = c;

    // Merge and sort
    let merged = users.map((u) => {
      const uc = creditMap[u._id.toString()];
      return {
        userId: u.userId,
        objId: u._id,
        email: u.email,
        nickname: u.profile?.name || 'N/A',
        status: u.status,
        freeCredits: uc?.freeCredits || 0,
        grantedAt: uc?.grantedAt || null,
        createdAt: u.createdAt,
      };
    });

    // Sort
    const sortKey = ['freeCredits', 'email', 'createdAt'].includes(sortBy) ? sortBy : 'freeCredits';
    merged.sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === 'string') return sortOrder * av.localeCompare(bv);
      return sortOrder * (av - bv);
    });

    const total = merged.length;
    merged = merged.slice((page - 1) * limit, page * limit);

    res.json({
      users: merged,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error('[admin] getCreditAccounts error:', error.message);
    res.status(500).json({ error: 'Failed to fetch credit accounts' });
  }
};

const getCreditOrganizations = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 50;
    const search = req.query.search || '';
    const sortBy = req.query.sortBy || 'total';
    const sortOrder = req.query.sortOrder === 'asc' ? 1 : -1;

    const orgFilter = {};
    if (search) {
      orgFilter.$or = [
        { name: { $regex: search, $options: 'i' } },
        { slug: { $regex: search, $options: 'i' } },
      ];
    }

    const orgs = await Organization.find(orgFilter)
      .select('name slug ownerId createdAt')
      .lean();

    const orgIds = orgs.map((o) => o._id);
    const ownerIds = [...new Set(orgs.map((o) => o.ownerId?.toString()).filter(Boolean))];

    const [credits, subs, owners] = await Promise.all([
      Credit.find({ organizationId: { $in: orgIds } }).lean(),
      Subscription.find({
        organizationId: { $in: orgIds },
        status: { $in: ['active', 'trialing'] },
      }).select('organizationId planId').lean(),
      User.find({ _id: { $in: ownerIds } }).select('email').lean(),
    ]);

    const creditMap = {};
    for (const c of credits) creditMap[c.organizationId.toString()] = c;
    const subMap = {};
    for (const s of subs) subMap[s.organizationId.toString()] = s;
    const ownerMap = {};
    for (const o of owners) ownerMap[o._id.toString()] = o;

    let merged = orgs.map((org) => {
      const c = creditMap[org._id.toString()];
      const s = subMap[org._id.toString()];
      const owner = org.ownerId ? ownerMap[org.ownerId.toString()] : null;
      const subCredits = c?.subscriptionCredits || 0;
      const genCredits = c?.generalCredits || 0;
      return {
        orgId: org._id,
        name: org.name,
        slug: org.slug,
        plan: s?.planId?.split('-')[0] || 'none',
        planId: s?.planId || null,
        owner: owner?.email || 'Unknown',
        subscriptionCredits: subCredits,
        generalCredits: genCredits,
        total: subCredits + genCredits,
        subscriptionCreditsExpireAt: c?.subscriptionCreditsExpireAt || null,
        lastResetAt: c?.lastResetAt || null,
        createdAt: org.createdAt,
      };
    });

    // Sort
    const sortKey = ['total', 'subscriptionCredits', 'generalCredits', 'name', 'createdAt'].includes(sortBy)
      ? sortBy
      : 'total';
    merged.sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === 'string') return sortOrder * av.localeCompare(bv);
      return sortOrder * (av - bv);
    });

    const total = merged.length;
    merged = merged.slice((page - 1) * limit, page * limit);

    res.json({
      organizations: merged,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error('[admin] getCreditOrganizations error:', error.message);
    res.status(500).json({ error: 'Failed to fetch credit organizations' });
  }
};

const bulkManageCredits = async (req, res) => {
  try {
    const { targetType, targets, operation, pool, reason } = req.body;
    // Coerce to Number (see manageUserCredits): a string amount string-concatenates
    // on the 'add' path. Explicit null-check keeps a missing amount a 400 (0 is allowed).
    const amount = Number(req.body.amount);

    if (!['user', 'organization'].includes(targetType)) {
      return res.status(400).json({ error: 'targetType must be "user" or "organization"' });
    }
    if (!Array.isArray(targets) || !targets.length) {
      return res.status(400).json({ error: 'targets must be a non-empty array' });
    }
    if (targets.length > 200) {
      return res.status(400).json({ error: 'Maximum 200 targets per bulk operation' });
    }
    if (!['add', 'subtract', 'set'].includes(operation)) {
      return res.status(400).json({ error: 'operation must be "add", "subtract", or "set"' });
    }
    if (req.body.amount == null || !Number.isFinite(amount) || amount < 0) {
      return res.status(400).json({ error: 'Valid amount required' });
    }
    if (targetType === 'organization' && !['subscription', 'general'].includes(pool)) {
      return res.status(400).json({ error: 'pool must be "subscription" or "general" for organizations' });
    }

    const results = [];
    let succeeded = 0;
    let failed = 0;

    for (const targetId of targets) {
      try {
        if (targetType === 'user') {
          // Find user by numeric userId
          const user = await User.findOne({ userId: parseInt(targetId) });
          if (!user) { results.push({ targetId, success: false, error: 'User not found' }); failed++; continue; }
          const uc = await UserCredit.getOrCreateForUser(user._id);
          const prev = uc.freeCredits;
          if (operation === 'add') uc.freeCredits += amount;
          else if (operation === 'subtract') uc.freeCredits = Math.max(0, uc.freeCredits - amount);
          else if (operation === 'set') uc.freeCredits = amount;
          await uc.save();
          await CreditTransaction.logTransaction({
            orgId: null, userId: user._id,
            type: operation === 'subtract' ? 'adjustment' : 'general_grant',
            amount: operation === 'subtract' ? -amount : amount,
            pool: 'user_free',
            description: reason || `Bulk ${operation}: ${amount} credits`,
            balanceAfter: uc.freeCredits,
            metadata: { adminEmail: req.user?.email, bulk: true },
          });
          results.push({ targetId, success: true, previousBalance: prev, newBalance: uc.freeCredits });
          succeeded++;
        } else {
          // Organization
          const org = await Organization.findById(targetId);
          if (!org) { results.push({ targetId, success: false, error: 'Organization not found' }); failed++; continue; }
          const credit = await Credit.getOrCreateForOrg(targetId);
          const field = pool === 'subscription' ? 'subscriptionCredits' : 'generalCredits';
          const prev = credit[field];
          if (operation === 'add') credit[field] += amount;
          else if (operation === 'subtract') credit[field] = Math.max(0, credit[field] - amount);
          else if (operation === 'set') credit[field] = amount;
          if (operation !== 'subtract') credit.lowBalanceNotifiedAt = null; // re-arm credits_low
          await credit.save();
          await CreditTransaction.logTransaction({
            orgId: targetId, userId: null,
            type: operation === 'subtract' ? 'adjustment' : 'general_grant',
            amount: operation === 'subtract' ? -amount : amount,
            pool,
            description: reason || `Bulk ${operation}: ${amount} ${pool} credits`,
            balanceAfter: credit[field],
            metadata: { adminEmail: req.user?.email, bulk: true },
          });
          results.push({ targetId, success: true, previousBalance: prev, newBalance: credit[field] });
          succeeded++;
        }
      } catch (err) {
        results.push({ targetId, success: false, error: err.message });
        failed++;
      }
    }

    adminAudit.fromReq(req, {
      action: AUDIT.CREDITS_BULK, targetType, targetId: null,
      meta: { operation, amount, pool: pool || null, processed: targets.length, succeeded, failed },
    });
    res.json({ processed: targets.length, succeeded, failed, results });
  } catch (error) {
    console.error('[admin] bulkManageCredits error:', error.message);
    res.status(500).json({ error: 'Failed to process bulk credits' });
  }
};

const exportCreditTransactions = async (req, res) => {
  try {
    const { startDate, endDate, type, pool } = req.query;

    const filter = {};
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) filter.createdAt.$lte = new Date(endDate + 'T23:59:59.999Z');
    }
    if (type && type !== 'all') filter.type = type;
    if (pool && pool !== 'all') filter.pool = pool;

    const transactions = await CreditTransaction.find(filter)
      .sort({ createdAt: -1 })
      .limit(10000)
      .lean();

    // Enrich with org/user names
    const orgIds = [...new Set(transactions.map((t) => t.organizationId?.toString()).filter(Boolean))];
    const userIds = [...new Set(transactions.map((t) => t.userId?.toString()).filter(Boolean))];
    const [orgs, users] = await Promise.all([
      Organization.find({ _id: { $in: orgIds } }).select('name').lean(),
      User.find({ _id: { $in: userIds } }).select('email').lean(),
    ]);
    const orgMap = {};
    for (const o of orgs) orgMap[o._id.toString()] = o.name;
    const userMap = {};
    for (const u of users) userMap[u._id.toString()] = u.email;

    // Build CSV
    const header = 'Date,Transaction ID,Organization,User,Type,Amount,Pool,Balance After,Description,Status';
    const escCsv = (val) => {
      let s = String(val ?? '');
      // Neutralize spreadsheet formula injection: a value starting with =,+,-,@,
      // tab, or CR is executed as a formula by Excel/Sheets. Org names and
      // descriptions are user-controlled, so prefix with ' to keep it text.
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = transactions.map((tx) =>
      [
        tx.createdAt ? new Date(tx.createdAt).toISOString() : '',
        tx._id,
        escCsv(orgMap[tx.organizationId?.toString()] || ''),
        escCsv(userMap[tx.userId?.toString()] || ''),
        tx.type,
        tx.amount,
        tx.pool,
        tx.balanceAfter ?? '',
        escCsv(tx.description),
        tx.status,
      ].join(',')
    );

    const csv = [header, ...rows].join('\n');
    const filename = `credit-transactions-${new Date().toISOString().split('T')[0]}.csv`;

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename=${filename}`);
    res.send(csv);
  } catch (error) {
    console.error('[admin] exportCreditTransactions error:', error.message);
    res.status(500).json({ error: 'Failed to export transactions' });
  }
};

// ─── Cascade delete helpers ─────────────────────────────────

/**
 * Delete all workspace-dependent data for the given workspace IDs,
 * then delete the workspaces themselves.
 */
async function cascadeDeleteWorkspaces(workspaceIds) {
  if (!workspaceIds.length) return { workspaces: 0 };

  // Find all AI trackers in these workspaces
  const trackers = await AiTracker.find({ workspaceId: { $in: workspaceIds } }).select('_id').lean();
  const trackerIds = trackers.map((t) => t._id);

  // Delete tracker sub-documents
  if (trackerIds.length) {
    await Promise.all([
      AiTrackerCompetitor.deleteMany({ trackerId: { $in: trackerIds } }),
      AiTrackerPrompt.deleteMany({ trackerId: { $in: trackerIds } }),
      AiTrackerScan.deleteMany({ trackerId: { $in: trackerIds } }),
      // Action Items' done / dismissed states (UX audit H7).
      AiTrackerActionState.deleteMany({ trackerId: { $in: trackerIds } }),
    ]);
  }

  // Sitemap children (CrawlPage keyed by sitemapId) — collect ids and delete the
  // pages before the sitemaps. Omitting these orphaned crawl pages on admin-side
  // workspace deletion, mirroring the workspaceController bug.
  const sitemapIds = (await Sitemap.find({ workspaceId: { $in: workspaceIds } }).select('_id').lean()).map((s) => s._id);
  if (sitemapIds.length) {
    await CrawlPage.deleteMany({ sitemapId: { $in: sitemapIds } });
    await SitemapRunSnapshot.deleteMany({ sitemapId: { $in: sitemapIds } });
  }

  // GA4 / Bing links and IndexNow rows of their sites, while the sites still
  // exist (ints SPEC decision 12). Never throws.
  await require('../services/integrationsPurge').deleteWorkspaceIntegrations(workspaceIds);

  // Delete workspace-level data. Search Console rows (Site, GscPeriodStat,
  // Opportunity, ContentOutcome) go through gscPurge, which never throws.
  await Promise.all([
    AiTracker.deleteMany({ workspaceId: { $in: workspaceIds } }),
    Content.deleteMany({ workspaceId: { $in: workspaceIds } }),
    AgentUsageLog.deleteMany({ workspaceId: { $in: workspaceIds } }),
    KeywordResearchHistory.deleteMany({ workspaceId: { $in: workspaceIds } }),
    gscPurge.deleteWorkspaceGscData(workspaceIds),
    Sitemap.deleteMany({ workspaceId: { $in: workspaceIds } }),
    // Brand voices and avatars are scoped by `workspace` (ORG-6: deleted with
    // their workspace, never by author across other orgs).
    BrandVoice.deleteMany({ workspace: { $in: workspaceIds } }),
    Avatar.deleteMany({ workspace: { $in: workspaceIds } }),
    // AI Search Clusters runs; an active run's credit hold is refunded.
    require('../services/aiSearchClusters/runner').purgeRuns({ workspaceId: { $in: workspaceIds } }),
    // Client dashboards and their links.
    require('../models/DashboardShare').deleteMany({ workspaceId: { $in: workspaceIds } }),
    require('../models/DashboardSchedule').deleteMany({ workspaceId: { $in: workspaceIds } }),
    require('../models/DashboardMail').deleteMany({ workspaceId: { $in: workspaceIds } }),
    require('../models/ClientDashboard').deleteMany({ workspaceId: { $in: workspaceIds } }),
    require('../models/DashboardDataCache').deleteMany({ workspaceId: { $in: workspaceIds } }),
  ]);

  const wsResult = await Workspace.deleteMany({ _id: { $in: workspaceIds } });
  return { workspaces: wsResult.deletedCount };
}

/**
 * Cascade-delete an organization and all its data.
 * Cancels Stripe subscription immediately if one exists.
 * Returns deletion counts.
 */
async function cascadeDeleteOrganization(orgId, { actorId = null } = {}) {
  const counts = { stripeSubscriptionCanceled: false, workspaces: 0, members: 0, stripeOrphaned: null };

  // D20: the shared teardown first (report links, schedules, grants, invites,
  // client billing, custom domains, sender domain, tenant templates, brand),
  // while the workspaces still exist. Never throws; failures are reported.
  const teardown = await require('../services/orgTeardown').teardownOrganization(orgId, {
    actorId,
    reason: 'admin_delete',
  });
  counts.teardownOk = teardown.ok;
  if (!teardown.ok) counts.teardownFailed = teardown.steps.filter((s) => !s.ok).map((s) => s.step);

  // Cancel Stripe subscription first. Unlike reset-to-free, a delete PROCEEDS
  // even if the cancel fails (we can't leave an un-deletable org) — but we
  // surface the orphaned subscription id (counts.stripeOrphaned) and the helper
  // logs a loud [ORPHAN] error, so the still-billing sub is traced, not silently
  // dropped (HIGH-5.8).
  const sub = await Subscription.findOne({ organizationId: orgId }).lean();
  if (sub?.stripeSubscriptionId) {
    const result = await cancelStripeSubscription(sub.stripeSubscriptionId);
    counts.stripeSubscriptionCanceled = result.ok && !result.alreadyGone;
    if (!result.ok) counts.stripeOrphaned = sub.stripeSubscriptionId;
    else console.log(`[admin] Stripe subscription ${sub.stripeSubscriptionId} canceled for org ${orgId}`);
  }

  // Search Console: revoke the Google grant (shared-account rule), then delete
  // the connection, sites, period rows and GSC-derived rows. Runs before the
  // workspaces go because Opportunity/ContentOutcome are found by workspace.
  // GA4 / Bing connections and links, IndexNow rows first (ints SPEC decision 12).
  const intCounts = await require('../services/integrationsPurge').deleteOrgIntegrations(orgId);
  counts.ga4GrantRevoked = !!intCounts.ga4GrantRevoked;
  const gscCounts = await gscPurge.deleteOrgGscData(orgId);
  counts.gscConnections = gscCounts.gscConnections || 0;
  counts.gscGrantRevoked = !!gscCounts.gscGrantRevoked;

  // Cascade-delete workspaces
  const workspaces = await Workspace.find({ organizationId: orgId }).select('_id').lean();
  const wsIds = workspaces.map((w) => w._id);
  const wsResult = await cascadeDeleteWorkspaces(wsIds);
  counts.workspaces = wsResult.workspaces;

  // Delete org-level data
  const [membersResult] = await Promise.all([
    OrgMember.deleteMany({ organizationId: orgId }),
    Subscription.deleteMany({ organizationId: orgId }),
    Credit.deleteMany({ organizationId: orgId }),
    CreditTransaction.deleteMany({ organizationId: orgId }),
    UsageTracker.deleteMany({ organizationId: orgId }),
    // No Site.deleteMany by org id here: deleteOrgGscData above already
    // deleted the org's sites and re-homed (or kept) the sites of workspaces
    // moved to another org before the N2 fix.
    // Report Builder agency templates (org-scoped)
    require('../models/OrgReportTemplate').deleteMany({ organizationId: orgId }),
    // AI Search Clusters runs by org too (belt and braces): this also takes
    // runs whose workspace was deleted earlier by another path.
    require('../models/AiSearchClusterRun').deleteMany({ organizationId: orgId }),
    // The same for client dashboards, their links and kept answers.
    require('../models/DashboardShare').deleteMany({ organizationId: orgId }),
    require('../models/DashboardSchedule').deleteMany({ organizationId: orgId }),
    require('../models/DashboardMail').deleteMany({ organizationId: orgId }),
    require('../models/ClientDashboard').deleteMany({ organizationId: orgId }),
    require('../models/DashboardDataCache').deleteMany({ organizationId: orgId }),
  ]);
  counts.members = membersResult.deletedCount;

  await Organization.deleteOne({ _id: orgId });
  return counts;
}

// ─── Admin delete organization ──────────────────────────────

const updateUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const { status } = req.body;

    const user = await User.findOne({ userId: parseInt(userId) });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const VALID_STATUSES = ['active', 'suspended', 'deleted'];
    if (status && !VALID_STATUSES.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}` });
    }

    // Self-target guard (LOW-5.7): don't let an admin suspend/deactivate their
    // own login account (they'd 401 on their next request and lock themselves out).
    if (
      status && status !== 'active' &&
      String(user._id) === String(req.user.userId)
    ) {
      return res.status(400).json({ error: 'You cannot suspend or deactivate your own account.' });
    }

    const oldStatus = user.status;
    if (status) user.status = status;

    await user.save();
    console.log(`[admin] Updated user "${user.email}" (userId=${userId}) status=${status} by admin ${req.user.email}`);

    adminAudit.fromReq(req, {
      action: AUDIT.USER_UPDATE, targetType: 'user', targetId: user.userId,
      ...adminAudit.withDiff({ status: oldStatus }, { status: user.status }),
    });
    res.json({ success: true, user: { userId: user.userId, email: user.email, status: user.status } });
  } catch (error) {
    console.error('[admin] updateUser error:', error.message);
    res.status(500).json({ error: 'Failed to update user' });
  }
};

const adminDeleteOrganization = async (req, res) => {
  try {
    const { orgId } = req.params;
    const org = await Organization.findById(orgId);
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    console.log(`[admin] Deleting organization "${org.name}" (${orgId}) by admin ${req.user.email}`);
    const deleted = await cascadeDeleteOrganization(orgId, { actorId: req.user?.userId || null });

    adminAudit.fromReq(req, { action: AUDIT.ORG_DELETE, targetType: 'org', targetId: orgId, meta: { name: org.name, ...deleted } });
    res.json({ success: true, deleted });
  } catch (error) {
    console.error('[admin] adminDeleteOrganization error:', error.message);
    res.status(500).json({ error: 'Failed to delete organization' });
  }
};

// ─── Admin delete user ──────────────────────────────────────

const adminDeleteUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const user = await User.findOne({ userId: parseInt(userId) }).lean();
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Self-target guard (LOW-5.7): deleting your own account is a footgun —
    // admin identity is env-based, so you'd keep the ADMIN_EMAILS slot but lose
    // the login account. Refuse.
    if (String(user._id) === String(req.user.userId)) {
      return res.status(400).json({ error: 'You cannot delete your own account.' });
    }

    console.log(`[admin] Deleting user "${user.email}" (userId=${userId}) by admin ${req.user.email}`);

    const deleted = {
      ownedOrgs: 0, memberships: 0, workspaces: 0, stripeCanceled: 0, stripeOrphaned: [],
      // ORG-6: other people who lost access with the user's owned orgs.
      ownedOrgOtherMembers: 0, teardownFailed: [],
    };

    // 1. Cascade-delete all organizations the user OWNS (shared teardown first).
    const ownedOrgs = await Organization.find({ ownerId: user._id }).select('_id').lean();
    for (const org of ownedOrgs) {
      deleted.ownedOrgOtherMembers += await OrgMember.countDocuments({ organizationId: org._id, userId: { $ne: user._id }, status: 'active' });
      const orgCounts = await cascadeDeleteOrganization(org._id, { actorId: req.user?.userId || null });
      deleted.ownedOrgs++;
      deleted.workspaces += orgCounts.workspaces;
      if (orgCounts.stripeSubscriptionCanceled) deleted.stripeCanceled++;
      if (orgCounts.stripeOrphaned) deleted.stripeOrphaned.push(orgCounts.stripeOrphaned);
      if (orgCounts.teardownFailed) deleted.teardownFailed.push({ orgId: org._id, steps: orgCounts.teardownFailed });
    }

    // CRT-3: the other orgs this user belonged to, read before the
    // memberships go, so each owner is told to reconnect data sources the user
    // connected (connectorDeparture never throws).
    const ownedIds = new Set(ownedOrgs.map((o) => String(o._id)));
    const departedOrgIds = new Map();
    for (const m of [
      ...(await OrgMember.find({ userId: user._id }).select('organizationId').lean()),
      ...(await WorkspaceMember.find({ userId: user._id }).select('organizationId').lean()),
    ]) {
      if (m?.organizationId && !ownedIds.has(String(m.organizationId))) departedOrgIds.set(String(m.organizationId), m.organizationId);
    }

    // 2. Remove memberships from non-owned orgs (org-wide and per-workspace).
    const membershipResult = await OrgMember.deleteMany({ userId: user._id });
    deleted.memberships = membershipResult.deletedCount;
    const wsMembershipResult = await WorkspaceMember.deleteMany({ userId: user._id });
    deleted.workspaceMemberships = wsMembershipResult.deletedCount;
    if (departedOrgIds.size) {
      const { noticeConnectorDeparture } = require('../services/connectorDeparture');
      for (const organizationId of departedOrgIds.values()) {
        await noticeConnectorDeparture({
          organizationId,
          userId: user._id,
          email: user.email || '',
          reason: 'account_deleted',
          actorId: req.user?.userId || null,
        });
      }
    }

    // 3. Delete orphan workspaces: created by the user with NO org. ORG-6: a
    //    workspace the user created inside someone else's org belongs to that
    //    org and stays (Workspace.userId is the creator, not the owner).
    const orphanWs = await Workspace.find({
      userId: user._id,
      $or: [{ organizationId: null }, { organizationId: { $exists: false } }],
    }).select('_id').lean();
    if (orphanWs.length) {
      const orphanIds = orphanWs.map((w) => w._id);
      const wsResult = await cascadeDeleteWorkspaces(orphanIds);
      deleted.workspaces += wsResult.workspaces;
    }

    // 4. ORG-6: content, brand voices and avatars the user authored inside
    //    other orgs are those orgs' data and stay. Their author fields are
    //    required, so the ids are kept as a historical reference. Everything in
    //    the user's own orgs and orphan workspaces went with the cascades above.

    // 5. Delete user-level data
    await Promise.all([
      UserCredit.deleteMany({ userId: user._id }),
      UserUsageTracker.deleteMany({ userId: user._id }),
      Session.deleteMany({ userId: user._id }),
      ResetToken.deleteMany({ userId: user._id }),
      BrandVoiceTestLog.deleteMany({ userId: user._id }),
    ]);

    // 6. Delete the user document
    await User.deleteOne({ _id: user._id });

    // 7. Our own usage statistics of the account. A miss is repeated every
    //    night (services/insights/purge.sweepDeleted).
    try {
      await require('../services/insights/purge').purgeInsights({ userId: user._id, orgIds: ownedOrgs.map((o) => o._id) });
    } catch (err) {
      console.error('[admin] usage statistics not deleted yet:', err.message);
    }

    adminAudit.fromReq(req, { action: AUDIT.USER_DELETE, targetType: 'user', targetId: user.userId, meta: { email: user.email, ...deleted } });
    res.json({ success: true, deleted });
  } catch (error) {
    console.error('[admin] adminDeleteUser error:', error.message);
    res.status(500).json({ error: 'Failed to delete user' });
  }
};

module.exports = {
  cancelStripeSubscription, // exported for unit tests (Phase 11)
  planReevaluation, // exported for unit tests (BIL-18)
  cascadeDeleteOrganization, // exported for unit tests (D20)
  cascadeDeleteWorkspaces, // exported for unit tests (AI Search Clusters cascade)
  userLookup,
  getDashboardStats,
  getUsers,
  getSubscriptions,
  getSubscriptionStats,
  manageUserCredits,
  getOrganizations,
  getOrganizationDetail,
  updateOrganization,
  manageOrgCredits,
  updateSubscription,
  refundSubscription,
  updateEntitlementOverrides,
  subMonthlyRevenue, // exported for tests (P11: trialing is not revenue)
  loadTierPriceMap, // for services/insights/journeyService: money per account
  getUserDetail,
  manageUserQuota,
  manageOrgQuota,
  resetOrgToFree,
  overrideOrgPlan,
  updateUser,
  adminDeleteOrganization,
  adminDeleteUser,
  getCreditStats,
  getCreditAccounts,
  getCreditOrganizations,
  bulkManageCredits,
  exportCreditTransactions,
};
