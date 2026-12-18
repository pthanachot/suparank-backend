/**
 * Downgrade locking service — static locking on tier changes.
 *
 * When an org's tier changes (up or down), this service re-evaluates all
 * lockable resources and locks excess beyond the new tier's limits.
 *
 * Two kinds of resources:
 *
 * 1. QUOTA resources (articles, keywords, etc.): controlled by UsageTracker
 *    counters. Users keep ALL existing resources — they just can't create
 *    beyond their plan limit. Articles are NEVER locked.
 *
 * 2. CAPACITY resources (workspaces, brand voices, seats): represent active
 *    slots. Excess beyond the new tier's limit IS locked on tier change.
 *    Once locked, resources stay locked until the next tier change.
 */

const Content = require('../models/Content');
const Workspace = require('../models/Workspace');
const Avatar = require('../models/Avatar');
const BrandVoice = require('../models/BrandVoice');
const OrgMember = require('../models/OrgMember');
const WorkspaceMember = require('../models/WorkspaceMember');
const Subscription = require('../models/Subscription');
const AiTracker = require('../models/AiTracker');
const AiTrackerPrompt = require('../models/AiTrackerPrompt');
const KeywordResearchHistory = require('../models/KeywordResearchHistory');
const Organization = require('../models/Organization');
const tierService = require('./tierService');
const seatService = require('./seatService');
const notificationService = require('./notificationService');

// ─── Helpers ────────────────────────────────────────────────────

/**
 * Get all workspace IDs belonging to an organization.
 */
async function getOrgWorkspaceIds(orgId) {
  return Workspace.find({ organizationId: orgId }).distinct('_id');
}

/** Drop exempt (client-billed) workspace ids from a list. */
function withoutExempt(wsIds, exempt) {
  if (!exempt || exempt.size === 0) return wsIds;
  return wsIds.filter((id) => !exempt.has(String(id)));
}

/**
 * Generic lock function: given a list of sorted resource IDs,
 * unlock the first `limit` and lock the rest via bulkWrite.
 */
async function applyLocks(Model, allIds, limit) {
  if (allIds.length === 0) return;

  const unlockIds = allIds.slice(0, limit);
  const lockIds = allIds.slice(limit);

  const ops = [];
  if (unlockIds.length > 0) {
    ops.push({
      updateMany: {
        filter: { _id: { $in: unlockIds } },
        update: { $set: { locked: false } },
      },
    });
  }
  if (lockIds.length > 0) {
    ops.push({
      updateMany: {
        filter: { _id: { $in: lockIds } },
        update: { $set: { locked: true } },
      },
    });
  }

  if (ops.length > 0) {
    await Model.bulkWrite(ops, { ordered: false });
  }
}

/**
 * BIL-4 / WSP-6: like applyLocks, but ids in `exempt` (a Set of string ids)
 * are never locked and are ranked into the unlocked set first, right after
 * `pinnedFirst` ids (the default workspace). Exempt rows still use slots, so
 * an agency's own extra resources lock before a paying client's.
 */
async function applyLocksRanked(Model, sortedIds, limit, exempt, pinnedFirst = new Set()) {
  if (!exempt || exempt.size === 0) return applyLocks(Model, sortedIds, limit);
  if (sortedIds.length === 0) return;
  const key = (id) => String(id);
  const pinned = sortedIds.filter((id) => pinnedFirst.has(key(id)));
  const ex = sortedIds.filter((id) => !pinnedFirst.has(key(id)) && exempt.has(key(id)));
  const rest = sortedIds.filter((id) => !pinnedFirst.has(key(id)) && !exempt.has(key(id)));
  const ranked = [...pinned, ...ex, ...rest];
  const unlockIds = [];
  const lockIds = [];
  ranked.forEach((id, i) => {
    if (i < limit || exempt.has(key(id))) unlockIds.push(id);
    else lockIds.push(id);
  });
  const ops = [];
  if (unlockIds.length > 0) {
    ops.push({ updateMany: { filter: { _id: { $in: unlockIds } }, update: { $set: { locked: false } } } });
  }
  if (lockIds.length > 0) {
    ops.push({ updateMany: { filter: { _id: { $in: lockIds } }, update: { $set: { locked: true } } } });
  }
  if (ops.length > 0) await Model.bulkWrite(ops, { ordered: false });
}

/**
 * BIL-4 / WSP-6: workspaces a client pays for through the agency's Connect
 * account (a live ClientSubscription). Tier capacity locks never apply to
 * them: the client keeps access through a downgrade, through past_due (which
 * is not a downgrade at all, D4) and through the agency's wind-down grace
 * (lifecycleService locks them at suspend via clientLocked).
 * Only exists while saasMode created client subscriptions; empty otherwise.
 * One rule with BE-SAAS: clientBilling.clientBilledWorkspaceIds (C5 module).
 * @returns {Promise<Set<string>>}
 */
async function getClientBilledWorkspaceIds(orgId) {
  const ids = await require('./clientBilling').clientBilledWorkspaceIds(orgId);
  return new Set((ids || []).filter(Boolean).map(String));
}

/**
 * BIL-4: client members (viewer/client role, accessScope 'assigned') whose
 * every workspace grant is on a client-billed workspace. They are the paying
 * client's own logins, so tier caps do not lock them. Editor roles are never
 * exempt (seat caps stay enforced for agency staff).
 * @returns {Promise<Set<string>>} OrgMember ids
 */
async function getClientBilledMemberIds(orgId, clientBilledWsIds) {
  if (!clientBilledWsIds || clientBilledWsIds.size === 0) return new Set();
  const assigned = await OrgMember.find({
    organizationId: orgId,
    accessScope: 'assigned',
    role: { $nin: seatService.EDITOR_ROLES },
  }).select('_id userId').lean();
  if (assigned.length === 0) return new Set();
  const grants = await WorkspaceMember.find({
    organizationId: orgId,
    userId: { $in: assigned.map((m) => m.userId) },
  }).select('userId workspaceId').lean();
  const byUser = new Map();
  for (const g of grants) {
    const k = String(g.userId);
    if (!byUser.has(k)) byUser.set(k, []);
    byUser.get(k).push(String(g.workspaceId));
  }
  const exempt = new Set();
  for (const m of assigned) {
    const ws = byUser.get(String(m.userId)) || [];
    if (ws.length > 0 && ws.every((w) => clientBilledWsIds.has(w))) exempt.add(String(m._id));
  }
  return exempt;
}

// ─── Per-resource lock functions ────────────────────────────────

// Articles are NEVER locked — they are quota-controlled via UsageTracker.
// Users keep all existing articles; they just can't create beyond their limit.

async function unlockAllArticles(orgId) {
  const wsIds = await getOrgWorkspaceIds(orgId);
  if (wsIds.length > 0) {
    await Content.updateMany(
      { workspaceId: { $in: wsIds }, locked: true },
      { $set: { locked: false } }
    );
  }
}

async function lockWorkspaces(orgId, limit, exemptWorkspaceIds = null) {
  if (limit === null || limit === undefined) {
    await Workspace.updateMany(
      { organizationId: orgId, locked: true },
      { $set: { locked: false } }
    );
    return;
  }

  // Default workspace gets priority (isDefault: -1 sorts true first), then oldest
  const workspaces = await Workspace.find({ organizationId: orgId })
    .sort({ isDefault: -1, createdAt: 1 })
    .select('_id isDefault')
    .lean();

  // BIL-4: client-billed workspaces rank right after the default one and are
  // never locked.
  const pinned = new Set(workspaces.filter((w) => w.isDefault).map((w) => String(w._id)));
  await applyLocksRanked(Workspace, workspaces.map((w) => w._id), limit, exemptWorkspaceIds, pinned);
}

async function lockBrandVoiceConfigs(orgId, limit, exemptWorkspaceIds = null) {
  const wsIds = withoutExempt(await getOrgWorkspaceIds(orgId), exemptWorkspaceIds);

  if (limit === null || limit === undefined) {
    if (wsIds.length > 0) {
      await BrandVoice.updateMany(
        { workspace: { $in: wsIds }, locked: true },
        { $set: { locked: false } }
      );
    }
    return;
  }

  if (wsIds.length === 0) return;

  // Apply limit PER WORKSPACE (each workspace gets `limit` brand voices)
  await Promise.all(wsIds.map(async (wsId) => {
    const voices = await BrandVoice.find({ workspace: wsId })
      .sort({ createdAt: 1 })
      .select('_id')
      .lean();
    await applyLocks(BrandVoice, voices.map((v) => v._id), limit);
  }));
}

async function lockAvatars(orgId, limit, exemptWorkspaceIds = null) {
  const wsIds = withoutExempt(await getOrgWorkspaceIds(orgId), exemptWorkspaceIds);

  if (limit === null || limit === undefined) {
    if (wsIds.length > 0) {
      await Avatar.updateMany(
        { workspace: { $in: wsIds }, locked: true },
        { $set: { locked: false } }
      );
    }
    return;
  }

  if (wsIds.length === 0) return;

  // Apply limit PER WORKSPACE (each workspace gets `limit` avatars)
  await Promise.all(wsIds.map(async (wsId) => {
    const avatars = await Avatar.find({ workspace: wsId })
      .sort({ createdAt: 1 })
      .select('_id')
      .lean();
    await applyLocks(Avatar, avatars.map((a) => a._id), limit);
  }));
}

/**
 * Split an org's members into the two seat classes with the ONE shared rule
 * (seatService.memberConsumesSeat, MEM-5 / BIL-3), so this lock pass and the
 * listMembers lock pass agree: org role admin/editor is a seat, and so is an
 * 'assigned' member holding an admin/editor workspace grant. Everyone else is
 * a free client viewer. Both lists are oldest first (createdAt).
 */
async function classifyMembers(orgId) {
  const EDITOR_ROLES = seatService.EDITOR_ROLES;
  const fields = '_id userId role accessScope createdAt';
  const [roleSeats, others] = await Promise.all([
    OrgMember.find({ organizationId: orgId, role: { $in: EDITOR_ROLES } }).sort({ createdAt: 1 }).select(fields).lean(),
    OrgMember.find({ organizationId: orgId, role: { $nin: EDITOR_ROLES } }).sort({ createdAt: 1 }).select(fields).lean(),
  ]);
  // Grants only matter for workspace-scoped view-only members.
  const needsGrants = (others || []).some((m) => m.accessScope === 'assigned');
  const editGrantUserIds = needsGrants ? await seatService.getEditGrantUserIds(orgId) : new Set();
  const grantSeats = [];
  const viewers = [];
  for (const m of others || []) {
    if (seatService.memberConsumesSeat(m, editGrantUserIds)) grantSeats.push(m);
    else viewers.push(m);
  }
  const seats = grantSeats.length === 0
    ? (roleSeats || [])
    : [...(roleSeats || []), ...grantSeats].sort(
      (a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
    );
  return { seats, viewers };
}

async function unlockIds(Model, ids) {
  if (!ids.length) return;
  await Model.updateMany({ _id: { $in: ids }, locked: true }, { $set: { locked: false } });
}

async function lockMembers(orgId, maxSeats, clientViewers, { exemptMemberIds = null } = {}) {
  // Phase 9: two independent classes. EDITOR SEATS are capped at maxSeats
  // (the owner takes 1). CLIENT VIEWERS are capped at clientViewers (no owner
  // offset). null cap = unlimited → unlock that class. Locking oldest-first
  // (createdAt) within each class so the newest excess locks.
  const { seats, viewers } = await classifyMembers(orgId);

  // ── Editor seats ──
  if (maxSeats === null || maxSeats === undefined) {
    await unlockIds(OrgMember, seats.map((m) => m._id));
  } else {
    const memberSlots = Math.max(0, maxSeats - 1); // owner takes 1 implicit seat
    await applyLocks(OrgMember, seats.map((m) => m._id), memberSlots);
  }

  // ── Client viewers ──
  if (clientViewers === null || clientViewers === undefined) {
    await unlockIds(OrgMember, viewers.map((m) => m._id));
  } else {
    // BIL-4: a paying client's own logins are ranked first and never locked.
    await applyLocksRanked(OrgMember, viewers.map((v) => v._id), clientViewers, exemptMemberIds);
  }
}

// BIL-1: resetAiTrackerPlatforms was removed. It cleared every monitor's
// defaultModels and per-prompt models on a downgrade, and nothing restored them
// on re-upgrade (one failed renewal wiped the engine choices for good). The
// engine cap is enforced at scan time instead: clampEnginesToTier works on an
// in-memory copy and per-prompt models only ever narrow.

// ─── Free-tier plan-origin locking ──────────────────────────────
//
// When an org downgrades to free, lock all resources created while on a paid
// plan. Users can only access resources they created on the free tier.
// On upgrade back to any paid tier, unlock those resources.

async function lockPaidCreatedResources(orgId, { exemptWorkspaceIds = null } = {}) {
  // BIL-4: content in a client-billed workspace stays open for that client.
  const wsIds = withoutExempt(await getOrgWorkspaceIds(orgId), exemptWorkspaceIds);
  if (wsIds.length === 0) return;

  // Resolve AI Tracker IDs for prompt locking
  const trackerIds = await AiTracker.find({ workspaceId: { $in: wsIds } }).distinct('_id');

  // F20-06: when locking AI Tracker prompts, preserve the N most-recent
  // paid-created per tracker (where N = free tier's per-monitor cap). Pre-fix
  // ALL paid-created prompts were locked uniformly — a Pro user with 50
  // hand-crafted prompts lost access to all of them on downgrade, with no
  // way to keep their most recent work. Other resources (workspaces,
  // brand voices) already do this kind of sort-then-slice preservation.
  // The unlock-list filter below also applies — only paid-created within
  // the preserve window stay unlocked.
  let preserveCount = 0;
  try {
    const freeConfig = await tierService.getTierConfig('free');
    if (freeConfig?.maxAiTrackerPromptsPerMonitor != null) {
      preserveCount = freeConfig.maxAiTrackerPromptsPerMonitor;
    }
  } catch (e) {
    console.warn(`[downgradeService] lockPaid: could not load free tier config (${e.message}); falling back to all-lock for AI Tracker prompts`);
  }

  // Build the AiTrackerPrompt ops. When preserveCount > 0 we go per-tracker;
  // otherwise we fall back to the original uniform-lock for back-compat.
  let aiTrackerPromptOps = [];
  if (trackerIds.length > 0) {
    if (preserveCount > 0) {
      // Per-tracker: find paid-created prompts, sort newest-first, keep
      // first `preserveCount` unlocked, lock the rest.
      for (const tid of trackerIds) {
        const all = await AiTrackerPrompt.find({ trackerId: tid, createdOnPlan: 'paid' })
          .sort({ createdAt: -1 })
          .select('_id')
          .lean();
        if (all.length === 0) continue;
        const keepIds = all.slice(0, preserveCount).map((p) => p._id);
        const lockIds = all.slice(preserveCount).map((p) => p._id);
        // Unlock the keep set (reverses any previous lock from a prior downgrade
        // cycle so the user gets their preserve back).
        if (keepIds.length > 0) {
          aiTrackerPromptOps.push({
            name: `AiTrackerPrompt-keep-${tid}`,
            op: AiTrackerPrompt.updateMany({ _id: { $in: keepIds } }, { $set: { locked: false } }),
          });
        }
        if (lockIds.length > 0) {
          aiTrackerPromptOps.push({
            name: `AiTrackerPrompt-lock-${tid}`,
            op: AiTrackerPrompt.updateMany({ _id: { $in: lockIds } }, { $set: { locked: true } }),
          });
        }
      }
    } else {
      // Fallback: lock all paid-created (legacy behavior).
      aiTrackerPromptOps.push({
        name: 'AiTrackerPrompt-all',
        op: AiTrackerPrompt.updateMany(
          { trackerId: { $in: trackerIds }, createdOnPlan: 'paid' },
          { $set: { locked: true } }
        ),
      });
    }
  }

  // F20-02: Promise.allSettled instead of Promise.all so a transient DB
  // failure on one resource type doesn't abort the others. Pre-fix
  // Promise.all rejected on first failure leaving the org in a half-locked
  // state (Content+BrandVoice locked, Avatar+Tracker not). With allSettled,
  // all writes attempt; failures are logged and re-thrown as a composite
  // so the caller can retry or alert. Each updateMany is itself idempotent.
  const ops = [
    { name: 'Content', op: Content.updateMany(
      { workspaceId: { $in: wsIds }, createdOnPlan: 'paid' },
      { $set: { locked: true } }
    ) },
    { name: 'BrandVoice', op: BrandVoice.updateMany(
      { workspace: { $in: wsIds }, createdOnPlan: 'paid' },
      { $set: { locked: true } }
    ) },
    { name: 'Avatar', op: Avatar.updateMany(
      { workspace: { $in: wsIds }, createdOnPlan: 'paid' },
      { $set: { locked: true } }
    ) },
    { name: 'KeywordResearchHistory', op: KeywordResearchHistory.updateMany(
      { workspaceId: { $in: wsIds }, createdOnPlan: 'paid' },
      { $set: { locked: true } }
    ) },
    ...aiTrackerPromptOps,
  ];
  const results = await Promise.allSettled(ops.map((o) => o.op));
  const failures = [];
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      console.error(`[downgradeService] lockPaid: ${ops[i].name} failed:`, r.reason?.message || r.reason);
      failures.push(ops[i].name);
    }
  });
  if (failures.length > 0) {
    throw new Error(`lockPaidCreatedResources partial failure for org ${orgId}: ${failures.join(', ')}`);
  }

  console.log(`[downgradeService] Locked paid-created resources for org ${orgId} (preserved ${preserveCount}/tracker)`);

  // How many CONTENT docs actually transitioned unlocked→locked this run.
  // updateMany is idempotent, so modifiedCount is 0 on a repeat run — the caller
  // notifies the owner only when a downgrade genuinely locked something new,
  // never on an idempotent re-lock. Found by name, not index, so reordering the
  // ops array can't silently point this at the wrong resource.
  const contentIdx = ops.findIndex((o) => o.name === 'Content');
  const contentResult = results[contentIdx];
  return {
    contentLockedCount:
      contentResult && contentResult.status === 'fulfilled'
        ? (contentResult.value?.modifiedCount || 0)
        : 0,
  };
}

async function unlockPaidCreatedResources(orgId) {
  const wsIds = await getOrgWorkspaceIds(orgId);
  if (wsIds.length === 0) return;

  const trackerIds = await AiTracker.find({ workspaceId: { $in: wsIds } }).distinct('_id');

  // F20-02: Promise.allSettled — same rationale as lockPaidCreatedResources.
  const ops = [
    { name: 'Content', op: Content.updateMany(
      { workspaceId: { $in: wsIds }, createdOnPlan: 'paid', locked: true },
      { $set: { locked: false } }
    ) },
    { name: 'BrandVoice', op: BrandVoice.updateMany(
      { workspace: { $in: wsIds }, createdOnPlan: 'paid', locked: true },
      { $set: { locked: false } }
    ) },
    { name: 'Avatar', op: Avatar.updateMany(
      { workspace: { $in: wsIds }, createdOnPlan: 'paid', locked: true },
      { $set: { locked: false } }
    ) },
    { name: 'KeywordResearchHistory', op: KeywordResearchHistory.updateMany(
      { workspaceId: { $in: wsIds }, createdOnPlan: 'paid', locked: true },
      { $set: { locked: false } }
    ) },
    ...(trackerIds.length > 0 ? [{ name: 'AiTrackerPrompt', op: AiTrackerPrompt.updateMany(
      { trackerId: { $in: trackerIds }, createdOnPlan: 'paid', locked: true },
      { $set: { locked: false } }
    ) }] : []),
  ];
  const results = await Promise.allSettled(ops.map((o) => o.op));
  const failures = [];
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      console.error(`[downgradeService] unlockPaid: ${ops[i].name} failed:`, r.reason?.message || r.reason);
      failures.push(ops[i].name);
    }
  });
  if (failures.length > 0) {
    throw new Error(`unlockPaidCreatedResources partial failure for org ${orgId}: ${failures.join(', ')}`);
  }
}

// ─── Main orchestrator ──────────────────────────────────────────

/**
 * Apply resource locks for an organization based on its current tier.
 *
 * Called on every subscription event (checkout, update, delete, reactivation).
 * Handles both upgrades (unlocks more) and downgrades (locks excess).
 *
 * @param {string} orgId - Organization ID
 */
async function applyLocksForOrg(orgId) {
  const { tier, config } = await tierService.getOrgTierConfig(orgId);
  if (!config) {
    console.warn(`[downgradeService] No tier config found for org ${orgId}, skipping lock`);
    return;
  }

  // Extra seats from the paid subscription (D4: past_due in grace still pays,
  // so purchased seats do not drop to 0 during dunning).
  const sub = await Subscription.findOne({
    organizationId: orgId,
    ...tierService.paidStatusQuery(),
  }).lean();
  const extraSeats = sub?.purchasedExtraSeats || 0;

  // BIL-4 / WSP-6: client-billed workspaces and their client logins are exempt
  // from tier capacity locks. A lookup failure must not block the lock pass:
  // fall back to no exemptions (the pre-fix behavior) and log it.
  let exemptWorkspaceIds = new Set();
  let exemptMemberIds = new Set();
  try {
    exemptWorkspaceIds = await getClientBilledWorkspaceIds(orgId);
    exemptMemberIds = await getClientBilledMemberIds(orgId, exemptWorkspaceIds);
  } catch (err) {
    console.error(`[downgradeService] client-billed exemption lookup failed for org ${orgId}:`, err.message);
  }

  // F20-03: retry the plan-origin lock with exponential backoff. The Stripe
  // webhook caller is fire-and-forget, so once Stripe gets 200 it never
  // retries — without this internal retry, a transient DB blip on the
  // first attempt left the org's tier updated but locks unapplied
  // permanently. lockPaidCreatedResources is idempotent (updateMany with
  // explicit $set), so retrying is safe.
  const planOriginOp = tier === 'free'
    ? (id) => lockPaidCreatedResources(id, { exemptWorkspaceIds })
    : unlockPaidCreatedResources;
  const MAX_ATTEMPTS = 3;
  let lastErr = null;
  let planResult = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      planResult = await planOriginOp(orgId);
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      console.warn(`[downgradeService] plan-origin lock attempt ${attempt + 1}/${MAX_ATTEMPTS} failed for org ${orgId}: ${e.message}`);
      if (attempt < MAX_ATTEMPTS - 1) {
        await new Promise((r) => setTimeout(r, 500 * Math.pow(2, attempt)));
      }
    }
  }
  if (lastErr) {
    console.error(`[downgradeService] plan-origin lock EXHAUSTED retries for org ${orgId}:`, lastErr.message);
    // Re-throw so the caller (webhook) can log/alert and so any operational
    // reconciliation tooling can detect the inconsistency.
    throw lastErr;
  }

  // null `maxSeats` means unlimited — preserve null so lockMembers unlocks
  // everything. Without this guard, `null + extraSeats` evaluates to
  // `extraSeats`, mis-treating unlimited tiers as a finite cap and locking
  // members beyond `extraSeats - 1`. Mirrors F-26/F-31 null-handling.
  const effectiveMaxSeats = config.maxSeats != null ? config.maxSeats + extraSeats : null;

  await Promise.all([
    // Quota resources: unlock any previously locked articles (cleanup)
    // Skip for free tier — lockPaidCreatedResources already handled article locks
    ...(tier !== 'free' ? [unlockAllArticles(orgId)] : []),
    // Capacity resources: lock excess beyond new tier limits
    lockWorkspaces(orgId, config.maxWorkspaces, exemptWorkspaceIds),
    lockBrandVoiceConfigs(orgId, config.maxBrandVoices, exemptWorkspaceIds),
    lockAvatars(orgId, config.maxAvatars, exemptWorkspaceIds),
    lockMembers(orgId, effectiveMaxSeats, config.clientViewers, { exemptMemberIds }),
  ]);

  // Lifetime UsageTracker counters are NOT reset on tier change.
  //
  // The lifetime counter only increments when the user is on a tier that
  // uses lifetime limits (e.g. Free). When on a paid tier (e.g. Standard),
  // requireQuota increments the monthly counter instead, leaving lifetime
  // untouched. This means the lifetime counter naturally preserves the
  // correct count across upgrade/downgrade cycles:
  //
  //   Free (create 2/3) → Standard (create 10) → Free: counter still 2, 1 left
  //   New free user: counter=0, can create 3

  console.log(`[downgradeService] Applied locks for org ${orgId} (tier: ${config.tier || config.displayName})`);

  // px/SPEC.md T1: clamp the AI Tracker active-prompt pool to the new plan
  // (both directions), AFTER lockWorkspaces because locked workspaces drop
  // out of the count. Paid tiers only: the Free path above is unchanged.
  // Best effort: a failure here must not fail the lock pass (the 03:00 cron
  // reconciles again before any scan).
  if (tier !== 'free') {
    try {
      await require('./trackerPromptCapacity').reconcile(orgId, { reason: 'tier_change', tierInfo: { tier, config } });
    } catch (err) {
      console.error(`[downgradeService] prompt pool reconcile failed (non-fatal) for org ${orgId}:`, err.message);
    }
  }

  // In-app notification: a downgrade to free just locked paid-created content.
  // Sent to the ORG OWNER only — this is a billing consequence they alone can
  // fix (by upgrading), and a per-member fan-out over every locked item would be
  // noise a viewer can't act on anyway. Gated on modifiedCount so an idempotent
  // re-run of the webhook never re-notifies. Best-effort, never throws — a
  // notification failure must not fail the lock (which Stripe won't retry).
  // DEFERRED (refinement): a per-owner-of-locked-content fan-out (so each
  // affected member's own owner hears about their locked work) is a later nicety.
  if (tier === 'free' && planResult?.contentLockedCount > 0) {
    try {
      const org = await Organization.findById(orgId).select('ownerId').lean();
      if (org?.ownerId) {
        await notificationService.emit({
          userId: org.ownerId,
          type: 'content.locked',
          title: 'Some content was locked',
          body: `Your plan change locked ${planResult.contentLockedCount} item${planResult.contentLockedCount === 1 ? '' : 's'}. Upgrade to restore access.`,
          link: '/settings/billing',
        });
      }
    } catch (err) {
      console.error(`[downgradeService] lock notification failed (non-fatal) for org ${orgId}:`, err.message);
    }
  }
}

module.exports = {
  applyLocksForOrg,
  lockMembers, // exported for Phase 9 tests
  lockPaidCreatedResources, // exported for tests/notificationEvents idempotency check
  lockWorkspaces, // exported for BIL-4 tests
  getClientBilledWorkspaceIds,
  getClientBilledMemberIds,
  classifyMembers, // MEM-5: the seat split the lock pass uses
};
