const mongoose = require('mongoose');
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const WorkspaceMember = require('../models/WorkspaceMember');
const Credit = require('../models/Credit');
const CreditTransaction = require('../models/CreditTransaction');
const User = require('../models/User');
const Workspace = require('../models/Workspace');
const AiTracker = require('../models/AiTracker');
const AiTrackerScan = require('../models/AiTrackerScan');
const Content = require('../models/Content');
const { CREDIT_COSTS } = require('../config/creditCosts');

/**
 * Resolve orgId from query param or authenticated user's personal org.
 *
 * Returns the org id, or null after answering 403/404. `access` (optional
 * out-object) receives who is asking: `{ owner, restricted, workspaceIds }`.
 * A member with accessScope 'assigned' (restricted staff / agency client
 * seats, OrgMember.accessScope) is `restricted`: they see only the workspaces
 * they hold an active, unlocked admin/editor WorkspaceMember row in (the
 * per-workspace role comes from that row). A locked (suspended after a
 * downgrade) membership is refused like a non-member (Retest 3 fix round,
 * VERIFY-3 D2; OrgMember.findMembershipByOrg applies the same filter).
 */
async function _resolveAndAuthorize(req, res, access = null) {
  let orgId = req.query.orgId;

  if (!orgId) {
    const personalOrg = await Organization.findOne({
      ownerId: req.user.userId,
      isPersonal: true,
    })
      .select('_id')
      .lean();
    orgId = personalOrg?._id;
  }

  if (!orgId) {
    res.status(404).json({ error: 'Organization not found' });
    return null;
  }

  // Verify access: owner or member
  const org = await Organization.findById(orgId).lean();
  if (!org) {
    res.status(404).json({ error: 'Organization not found' });
    return null;
  }

  const isOwner = org.ownerId.equals(req.user.userId);
  if (!isOwner) {
    const membership = await OrgMember.findOne({
      organizationId: orgId,
      userId: req.user.userId,
      status: 'active',
    }).lean();
    if (!membership) {
      res.status(403).json({ error: 'Not a member of this organization' });
      return null;
    }
    if (membership.locked === true) {
      res.status(403).json({ error: 'Your access to this organization is suspended.' });
      return null;
    }
    // Phase 7 RBAC: credits.viewBalance = Editor+ (Owner/Admin/Editor). A viewer
    // or external client must NOT see the org's credit balance / billing history.
    if (membership.role !== 'admin' && membership.role !== 'editor') {
      res.status(403).json({ error: 'You do not have access to credit balances for this organization.' });
      return null;
    }
    if (access && membership.accessScope === 'assigned') {
      const rows = await WorkspaceMember.find({
        organizationId: orgId,
        userId: req.user.userId,
        status: 'active',
        locked: { $ne: true },
        role: { $in: ['admin', 'editor'] },
      }).select('workspaceId').lean();
      access.restricted = true;
      access.workspaceIds = (rows || []).map((r) => r.workspaceId).filter(Boolean);
    }
  } else if (access) {
    access.owner = true;
  }

  return orgId;
}

/**
 * GET /api/org/credits?orgId=...
 * Returns the org's credit balance.
 *
 * Review round (REVIEW-BE #7): this used to add the org's last 20 RAW ledger
 * rows (`transactions`) for anyone past the role check, including editors
 * restricted to assigned workspaces, so they saw other workspaces' runs and
 * other members' ids. Nothing reads that list: no frontend page calls
 * /api/org/credits (balances come from /api/org/tier-info, the list from
 * /api/org/credits/history), and no backend test or other app does. So it
 * is gone. The scoped, named list is GET /api/org/credits/history.
 */
const getCredits = async (req, res) => {
  try {
    const orgId = await _resolveAndAuthorize(req, res);
    if (!orgId) return;

    const creditDoc = await Credit.findOne({ organizationId: orgId }).lean();

    const balance = {
      subscription: creditDoc?.subscriptionCredits || 0,
      general: creditDoc?.generalCredits || 0,
      total: (creditDoc?.subscriptionCredits || 0) + (creditDoc?.generalCredits || 0),
      expiresAt: creditDoc?.subscriptionCreditsExpireAt || null,
    };

    res.json({ balance });
  } catch (err) {
    console.error('getCredits error:', err.message);
    res.status(500).json({ error: 'Failed to get credits' });
  }
};

// ─── Credit history (AI Tracker Retest 3, T2) ───────────────────────────
//
// The ledger writes several rows for ONE run (creditService):
//   - preDeduct: one 'deduction' row per pool it drew from, status 'pending',
//     all sharing metadata.groupId (preDeduct l.727-773);
//   - settle: flips the group to 'settled' and, when the run cost less than it
//     held, logs 'refund' rows that point at a pool row via
//     relatedTransactionId (settle l.957-996, _refundToPool l.840-891);
//   - refund (failed run, orphan sweep): flips the group to 'refunded' and logs
//     a 'refund' row per pool (refund l.1044-1074);
//   - refundSettledPart: more 'refund' rows on a settled group (l.1117-1121).
// The history shows ONE row per run: the group's rows are summed, and the
// refund rows tied to them are folded in, so a 25-credit hold that settled at
// 25 reads "charged 25" once, and a failed run reads "refunded 0" once.

const ACTIVE_STATUSES = new Set(['pending', 'settling', 'refunding']);

// The history reads the last 13 months of the ledger (the UI says so).
const HISTORY_WINDOW_DAYS = 400;

/** Credits a cost entry names (0 when the entry is missing). */
function costOf(action) {
  return Number(CREDIT_COSTS[action]?.credits) || 0;
}

/** "5 prompts" / "1 prompt". */
function prompts(n) {
  return `${n} prompt${n === 1 ? '' : 's'}`;
}

/**
 * The feature key a ledger row was written for. preDeduct stores it as
 * metadata.feature and in the description ("aiTrackerScan: 25 credits").
 */
function featureOf(row) {
  const f = row?.metadata?.feature;
  if (typeof f === 'string' && f) return f;
  const m = typeof row?.description === 'string' ? row.description.match(/^([A-Za-z]+):\s/) : null;
  return m ? m[1] : null;
}

const SIMPLE_LABELS = {
  trackerRefreshAll: 'AI Tracker scan',
  trackerRefreshSingle: 'AI Tracker single refresh',
  promptResearch: 'AI Tracker prompt ideas',
  brandVoiceTest: 'Brand voice test',
  avatarTest: 'Avatar test',
  keywordLookup: 'Keyword lookup',
  contentAudit: 'Content audit',
  writingQualityAudit: 'Writing quality check',
  reScore: 'Content re-score',
  importUrl: 'Import from URL',
  internalLinks: 'Internal link suggestions',
  briefOutline: 'New outline',
  imageGenerate: 'AI image',
  articleGenerate: 'Article generation',
};

/**
 * The human action name for one run.
 * - aiTrackerScan: the run's scan says whether it was a single-prompt refresh
 *   (trigger 'single'); otherwise the hold names the prompt count (5 credits a
 *   prompt). A one-prompt run whose scan is gone says "refresh (1 prompt)",
 *   which is true of both kinds.
 * - aiChat: the selection toolbar's inline edit holds 1 (inlineEditCredits),
 *   a chat turn holds the 2-credit ceiling (CHAT_RESERVE_TOKENS).
 * - aiAgent: the editor command class is read from the hold: 25 = a
 *   full-document command (/writer-tone, /humanize...), 2 = a targeted edit,
 *   100 = an article write, 2 + 10 per image = an image command.
 */
function labelFor(group, scanTrigger) {
  const { type } = group;
  if (type === 'subscription_grant') {
    const d = String(group.description || '');
    return /^monthly/i.test(d) ? 'Monthly credits' : 'Plan credits';
  }
  if (type === 'general_grant') return 'Credits added';
  if (type === 'purchase') return 'Credits purchased';
  if (type === 'expiration') return 'Credits expired';
  if (type === 'adjustment') return 'Balance adjustment';
  if (type === 'refund') return 'Credits returned';

  const feature = featureOf(group);
  const held = Number(group.metadata?.estimatedTotal) || group.deducted || 0;
  if (feature === 'aiTrackerScan') {
    // Fix round (VERIFY-3 D3): the hold says what it was for (lane B writes
    // scope / promptCount / trackerName on the tracker preDeduct). The scan
    // match below stays for rows written before that, and is all an older
    // row has once its monitor (and so its scans) is deleted.
    const scope = group.metadata?.scope;
    const count = Number(group.metadata?.promptCount);
    if (scope === 'single') return 'AI Tracker single refresh';
    if (scope === 'all') {
      const per0 = costOf('trackerRefreshAll') || 5;
      const n0 = Number.isFinite(count) && count > 0 ? Math.round(count) : Math.max(1, Math.round(held / per0));
      return `AI Tracker scan (${prompts(n0)})`;
    }
    if (scanTrigger === 'single') return 'AI Tracker single refresh';
    const per = costOf('trackerRefreshAll') || 5;
    const n = Math.max(1, Math.round(held / per));
    if (scanTrigger === 'refresh_all' || scanTrigger === 'manual' || n > 1) return `AI Tracker scan (${prompts(n)})`;
    return `AI Tracker refresh (${prompts(n)})`;
  }
  if (feature === 'aiChat' || feature === 'aiChatMessage' || feature === 'aiInlineEdit') {
    return held <= 1 ? 'Inline rewrite' : 'AI chat message';
  }
  if (feature === 'aiAgent') {
    if (held === costOf('fullDocPass')) return 'Full-document AI command';
    if (held === costOf('articleGenerate')) return 'Article generation';
    const base = costOf('inlineAction');
    const perImage = costOf('imageGenerate');
    if (held > base && perImage > 0 && (held - base) % perImage === 0) return 'AI image command';
    return 'Editor AI command';
  }
  if (feature && SIMPLE_LABELS[feature]) return SIMPLE_LABELS[feature];
  return feature ? `${feature}` : 'Credit change';
}

/**
 * One history item from a grouped run (pure, so it is unit-tested).
 * @param {object} group  { type, statuses, amount, deducted, returned, ... }
 * @returns {{ state: string, credits: number, delta: number, reserved: number|null }}
 */
function stateFor(group) {
  const amount = Number(group.amount) || 0;
  switch (group.type) {
    case 'deduction': {
      const reserved = Math.max(0, -amount);
      const returned = Math.max(0, Number(group.returned) || 0);
      const statuses = group.statuses || [];
      if (statuses.some((s) => ACTIVE_STATUSES.has(s))) {
        return { state: 'held', credits: reserved, delta: -reserved, reserved };
      }
      if (statuses.length > 0 && statuses.every((s) => s === 'refunded')) {
        return { state: 'refunded', credits: 0, delta: 0, reserved };
      }
      const net = Math.max(0, reserved - returned);
      if (net === 0) return { state: 'refunded', credits: 0, delta: 0, reserved };
      return { state: 'charged', credits: net, delta: -net, reserved };
    }
    case 'subscription_grant':
    case 'general_grant':
    case 'purchase':
      return { state: 'granted', credits: Math.abs(amount), delta: Math.abs(amount), reserved: null };
    case 'refund':
      return { state: 'refunded', credits: Math.abs(amount), delta: Math.abs(amount), reserved: null };
    case 'expiration':
      return { state: 'expired', credits: Math.abs(amount), delta: -Math.abs(amount), reserved: null };
    default: // 'adjustment': the sign says which way it went
      return amount >= 0
        ? { state: 'granted', credits: amount, delta: amount, reserved: null }
        : { state: 'charged', credits: -amount, delta: amount, reserved: null };
  }
}

/** The trigger of the scan a tracker reservation funded: the same tracker's
 *  FIRST scan started at or after the hold, within two minutes. executeScan
 *  writes the hold (aiTrackerController l.1596) and then creates the scan doc
 *  (l.1629), and a tracker runs one scan at a time (the atomic claim at
 *  l.1456), so the next scan after a hold is that hold's scan. A run that
 *  failed before its scan doc existed has none within the window, or the
 *  window holds a later run's scan only when that run started within the
 *  same two minutes; the caller then falls back to the hold's prompt count. */
function matchScanTrigger(group, scansByTracker) {
  const trackerId = group.metadata?.trackerId ? String(group.metadata.trackerId) : null;
  if (!trackerId) return null;
  const list = scansByTracker.get(trackerId) || [];
  const at = new Date(group.createdAt).getTime();
  let best = null;
  for (const s of list) {
    const t = new Date(s.startedAt || s.createdAt).getTime();
    const d = t - at;
    // Both stamps come from the same process, hold first (d >= 0).
    if (!Number.isFinite(d) || d < 0 || d > 120000) continue;
    if (!best || d < best.d) best = { d, trigger: s.trigger || null };
  }
  return best ? best.trigger : null;
}

function asObjectId(id) {
  if (!id) return null;
  if (id instanceof mongoose.Types.ObjectId) return id;
  return mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(String(id)) : null;
}

/**
 * GET /api/org/credits/history?orgId=...&page=1&limit=20
 * One item per run, newest first (same RBAC as the balance: owner, or an
 * admin/editor member). Each item names the action, who ran it, the
 * workspace, the credits and the state (held, charged, refunded, granted).
 */
const getCreditHistory = async (req, res) => {
  try {
    const access = { owner: false, restricted: false, workspaceIds: [] };
    const orgId = await _resolveAndAuthorize(req, res, access);
    if (!orgId) return;
    const orgObjectId = asObjectId(orgId);
    if (!orgObjectId) return res.status(404).json({ error: 'Organization not found' });

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const skip = (page - 1) * limit;
    const since = new Date(Date.now() - HISTORY_WINDOW_DAYS * 86_400_000);

    // Fix round (VERIFY-3 D2): a member restricted to assigned workspaces sees
    // only runs funded from those workspaces. Org-level rows (grants,
    // purchases, expiry: no workspaceId) are hidden from them. metadata is
    // Mixed, so workspaceId may be stored as an ObjectId (creditGate's
    // req.workspace._id) or a string (the tracker's toString()): match both.
    const scopeMatch = access.restricted
      ? { 'metadata.workspaceId': { $in: access.workspaceIds.flatMap((id) => [id, String(id)]) } }
      : {};

    // 1. One group per run. Refund rows tied to a run row are left out here
    //    and folded into that run below. Bounded to the last 13 months
    //    (VERIFY-3 D8): $match + a createdAt-only $sort are both served by
    //    the {organizationId, createdAt} index.
    const [facet] = await CreditTransaction.aggregate([
      {
        $match: {
          organizationId: orgObjectId,
          createdAt: { $gte: since },
          $or: [{ type: { $ne: 'refund' } }, { relatedTransactionId: null }],
          ...scopeMatch,
        },
      },
      { $sort: { createdAt: 1 } },
      {
        $group: {
          _id: { $ifNull: ['$metadata.groupId', { $toString: '$_id' }] },
          // Rows of one run share type, user and metadata, so $first is the
          // same whichever of them sorts first; the id tiebreak is $min.
          firstId: { $min: '$_id' },
          createdAt: { $first: '$createdAt' },
          updatedAt: { $max: '$updatedAt' },
          type: { $first: '$type' },
          userId: { $first: '$userId' },
          description: { $first: '$description' },
          metadata: { $first: '$metadata' },
          statuses: { $addToSet: '$status' },
          pools: { $addToSet: '$pool' },
          amount: { $sum: '$amount' },
          rowIds: { $push: '$_id' },
        },
      },
      { $sort: { createdAt: -1, firstId: -1 } },
      { $facet: { items: [{ $skip: skip }, { $limit: limit }], total: [{ $count: 'n' }] } },
    // The group stage reads the org's whole ledger: let a large one spill to
    // disk instead of failing at the 100 MB in-memory stage limit.
    ]).allowDiskUse(true);
    const groups = facet?.items || [];
    const total = facet?.total?.[0]?.n || 0;

    // 2. What settle / refund gave back to each run on this page.
    const rowToGroup = new Map();
    for (const g of groups) for (const id of g.rowIds || []) rowToGroup.set(String(id), g);
    const returned = new Map();
    if (rowToGroup.size > 0) {
      const oldest = groups.reduce((min, g) => (g.createdAt && (!min || g.createdAt < min) ? g.createdAt : min), null);
      const refundRows = await CreditTransaction.find({
        organizationId: orgObjectId,
        type: 'refund',
        relatedTransactionId: { $in: [...rowToGroup.keys()].map(asObjectId).filter(Boolean) },
        ...(oldest ? { createdAt: { $gte: oldest } } : {}),
      }).select('amount relatedTransactionId').lean();
      for (const r of refundRows) {
        const g = rowToGroup.get(String(r.relatedTransactionId));
        if (!g) continue;
        returned.set(g, (returned.get(g) || 0) + Math.abs(Number(r.amount) || 0));
      }
    }

    // 3. Names: who, which workspace, which monitor or article, which scan.
    const ids = (pick) => [...new Set(groups.map(pick).filter(Boolean).map(String))].map(asObjectId).filter(Boolean);
    const userIds = ids((g) => g.userId);
    const workspaceIds = ids((g) => g.metadata?.workspaceId);
    const trackerIds = ids((g) => g.metadata?.trackerId);
    const contentIds = ids((g) => g.metadata?.contentId);
    const trackerGroups = groups.filter((g) => g.metadata?.trackerId);
    const times = trackerGroups.map((g) => new Date(g.createdAt).getTime()).filter(Number.isFinite);
    const [users, workspaces, trackers, contents, scans] = await Promise.all([
      userIds.length ? User.find({ _id: { $in: userIds } }).select('email profile.name').lean() : [],
      workspaceIds.length ? Workspace.find({ _id: { $in: workspaceIds } }).select('name').lean() : [],
      trackerIds.length ? AiTracker.find({ _id: { $in: trackerIds } }).select('name domain').lean() : [],
      contentIds.length ? Content.find({ _id: { $in: contentIds } }).select('title').lean() : [],
      trackerIds.length && times.length
        ? AiTrackerScan.find({
          trackerId: { $in: trackerIds },
          startedAt: { $gte: new Date(Math.min(...times)), $lte: new Date(Math.max(...times) + 120000) },
        }).select('trackerId startedAt createdAt trigger').lean()
        : [],
    ]);
    const byId = (list) => new Map((list || []).map((d) => [String(d._id), d]));
    const userMap = byId(users);
    const wsMap = byId(workspaces);
    const trackerMap = byId(trackers);
    const contentMap = byId(contents);
    const scansByTracker = new Map();
    for (const s of scans || []) {
      const k = String(s.trackerId);
      if (!scansByTracker.has(k)) scansByTracker.set(k, []);
      scansByTracker.get(k).push(s);
    }

    const items = groups.map((g) => {
      const deducted = g.type === 'deduction' ? Math.max(0, -(Number(g.amount) || 0)) : 0;
      const grp = { ...g, deducted, returned: returned.get(g) || 0 };
      const { state, credits, delta, reserved } = stateFor(grp);
      const trigger = featureOf(g) === 'aiTrackerScan' ? matchScanTrigger(g, scansByTracker) : null;
      const user = g.userId ? userMap.get(String(g.userId)) : null;
      const wsId = g.metadata?.workspaceId ? String(g.metadata.workspaceId) : null;
      const tracker = g.metadata?.trackerId ? trackerMap.get(String(g.metadata.trackerId)) : null;
      const content = g.metadata?.contentId ? contentMap.get(String(g.metadata.contentId)) : null;
      const pools = Array.isArray(g.pools) ? g.pools : [];
      return {
        id: String(g._id),
        createdAt: g.createdAt,
        // When the run settled or was refunded (the group's last write).
        updatedAt: g.updatedAt || g.createdAt,
        type: g.type,
        feature: featureOf(g),
        label: labelFor(grp, trigger),
        // The monitor's current name, else the name stored on the hold (the
        // monitor may be deleted), else the article title.
        detail: tracker
          ? (tracker.name || tracker.domain || null)
          : (g.metadata?.trackerName ? String(g.metadata.trackerName) : (content ? (content.title || null) : null)),
        userId: g.userId ? String(g.userId) : null,
        userName: user?.profile?.name || null,
        // A restricted member sees other people's names, never their emails
        // (VERIFY-3 D2; listMembers refuses them the roster altogether).
        userEmail: access.restricted && String(g.userId || '') !== String(req.user.userId)
          ? null
          : (user?.email || null),
        workspaceId: wsId,
        workspaceName: wsId ? (wsMap.get(wsId)?.name || null) : null,
        credits,
        delta,
        reserved,
        state,
        // The run drew only on the member's own free credits.
        personal: pools.length > 0 && pools.every((p) => p === 'user_free'),
        description: g.description || '',
      };
    });

    res.json({
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
      // What the list covers: the window start, and whether it is limited to
      // the caller's assigned workspaces.
      since: since.toISOString(),
      scope: access.restricted ? 'assigned' : 'all',
    });
  } catch (err) {
    console.error('getCreditHistory error:', err.message);
    res.status(500).json({ error: 'Failed to get credit history' });
  }
};

module.exports = {
  getCredits,
  getCreditHistory,
  // Pure helpers, exported for tests (Retest 3 T2).
  _history: { labelFor, stateFor, featureOf, matchScanTrigger },
};
