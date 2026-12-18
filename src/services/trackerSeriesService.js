/**
 * Rec 11 — keyword-level AI-visibility series from stored AiTracker scans.
 * Read-only: queries the scans the existing scheduler already produces; no
 * scan-engine involvement. Lives beside aiTrackerScanEngine.js by design.
 *
 * Also the C5 tracking helpers the editor's benchmark poll uses
 * (trackingForContent, trackingEligibility). They run on every 4 s poll, so
 * every query here is lean, narrowly projected and index-backed.
 */

const AiTracker = require('../models/AiTracker');
const AiTrackerPrompt = require('../models/AiTrackerPrompt');
const AiTrackerScan = require('../models/AiTrackerScan');
// Namespace requires (not destructured) so tests can stub them.
const gscSiteResolver = require('./gscSiteResolver');
const tierService = require('./tierService');
const flagService = require('./flagService');
const { can } = require('../middleware/permissions.policy');
const { isMeasured } = require('./aiTrackerVisibility');
// Tracker 2.0 (T4): same "delivered" rule as every other reader. Lazy: the
// view module loads the scan engine.
const promptDelivered = (r) => require('./aiTrackerView').promptDelivered(r);

const SERIES_DAYS = 30;

// AI Search audit B4: only the fields the series needs. The old
// `.select('completedAt results')` pulled every platform's full aiResponse
// (the whole AI answer text) for every prompt of every scan on each poll.
const SERIES_PROJECTION = {
  completedAt: 1,
  trackerId: 1,
  'results.prompt': 1,
  'results.platforms.mentioned': 1,
  'results.platforms.cited': 1,
  'results.platforms.position': 1,
  'results.platforms.error': 1,
  // Google surfaces: needed to skip "no AI Overview / AI Mode answer" results.
  'results.platforms.noAnswer': 1,
  // Tracker 2.0 (T4): carried answers (engine not asked that day).
  'results.platforms.carried': 1,
};

const norm = (s) => String(s == null ? '' : s).trim().toLowerCase();

function cleanPromptList(list) {
  if (!Array.isArray(list)) return [];
  return list.map((p) => String(p == null ? '' : p).trim()).filter(Boolean);
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Same domain rule as the AI Tracker setup handler (aiTrackerController setup).
const TRACKER_DOMAIN_RE = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/;

/** Hostname of a site URL as a tracker domain (www. stripped), or null when invalid. */
function domainFromSiteUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return null;
  let host;
  try {
    host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    return null;
  }
  const domain = host.replace(/^www\./i, '').toLowerCase();
  if (!domain || domain.length > 253 || !TRACKER_DOMAIN_RE.test(domain)) return null;
  return domain;
}

/**
 * The workspace site's domain a new tracker would monitor, or null.
 * Sites fix W1: the oldest UNLOCKED site (a fixed sort, not index order),
 * else the oldest locked one; DOMAIN sites read from their property.
 */
async function resolveSiteDomain(workspaceId) {
  const site = await gscSiteResolver.resolveWorkspaceSite(workspaceId);
  return domainFromSiteUrl(gscSiteResolver.siteHomeUrl(site));
}

/**
 * Phase 11 rule (executeScan step 2a): scheduled scans never run for an
 * org-less workspace or a Free-tier org. Fails open on a tier-lookup error,
 * like the cron does. tierService caches the tier for 5 minutes.
 */
async function recurringScansDenied(workspace) {
  if (!workspace?.organizationId) return true;
  try {
    const { tier } = await tierService.getOrgTierConfig(workspace.organizationId);
    return tier === 'free';
  } catch (err) {
    console.warn('[tracker-series] tier lookup failed:', err.message);
    return false;
  }
}

/** Per-day series from the ready scans of the given trackers (no tracker lookup). */
async function seriesFromScans(trackerIds, prompts, days) {
  const wanted = new Set(cleanPromptList(prompts).map(norm));
  if (wanted.size === 0 || !Array.isArray(trackerIds) || trackerIds.length === 0) {
    return { series: [], lastScanAt: null };
  }
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  const scans = await AiTrackerScan.find({
    trackerId: { $in: trackerIds },
    status: 'ready',
    completedAt: { $gte: cutoff },
  }).select(SERIES_PROJECTION).sort({ completedAt: 1 }).lean();

  const byDay = new Map();
  let lastScanAt = null;

  for (const scan of scans) {
    if (!scan.completedAt) continue;
    const day = new Date(scan.completedAt).toISOString().slice(0, 10);
    const entry = byDay.get(day) || { date: day, mentioned: false, cited: false, position: null };
    let counted = false;
    for (const r of scan.results || []) {
      if (!wanted.has(norm(r.prompt))) continue;
      // Tracker 2.0 (T4): a result whose asked engines all failed is not a
      // delivery (promptDelivered): its carried answers alone do not make the
      // day. On a delivered day the carried answers count like fresh ones (a
      // weekly engine keeps its last answer, so "mentioned" does not flip on
      // the days it is not asked).
      if (!promptDelivered(r)) continue;
      for (const pf of r.platforms || []) {
        // AI Search audit B11: an errored engine produced no answer. Counting
        // it read as "not visible"; skip it like every scan-engine reader does.
        // A day where every engine errored is a gap, not a gray dot.
        // Google surfaces: a noAnswer result (Google showed no AI Overview /
        // AI Mode answer) has nothing to score either: skipped the same way.
        if (!isMeasured(pf)) continue;
        counted = true;
        if (pf.mentioned) entry.mentioned = true;
        if (pf.cited) entry.cited = true;
        if (pf.position != null && (entry.position == null || pf.position < entry.position)) {
          entry.position = pf.position;
        }
      }
    }
    if (!counted) continue;
    lastScanAt = scan.completedAt; // scans are sorted asc → ends at the max
    byDay.set(day, entry);
  }

  return { series: [...byDay.values()], lastScanAt };
}

/**
 * Per-day AI-visibility series for a set of prompt texts (matched
 * case-insensitively on trimmed text).
 *
 * AI Search audit B11: with `opts.trackerId` (the article's linked monitor,
 * Content.trackedTrackerId) only that monitor is read. A second monitor in the
 * workspace tracking the same prompt for another domain no longer leaks into
 * this article's trend. Without it (legacy rows linked before trackedTrackerId
 * existed) every monitor of the workspace is read, as before.
 *
 * Aggregation per day across prompts and platforms:
 *   mentioned = any, cited = any, position = min non-null (1 = best).
 * Platform results with `error: true` or `noAnswer: true` are skipped.
 *
 * → { series: [{date: 'YYYY-MM-DD', mentioned, cited, position}], lastScanAt }
 */
async function getScanSeriesForPrompts(workspaceId, prompts, days = SERIES_DAYS, opts = {}) {
  if (!Array.isArray(prompts) || prompts.length === 0) return { series: [], lastScanAt: null };

  const filter = opts && opts.trackerId ? { _id: opts.trackerId, workspaceId } : { workspaceId };
  const trackers = await AiTracker.find(filter).select('_id').lean();
  if (trackers.length === 0) return { series: [], lastScanAt: null };

  return seriesFromScans(trackers.map((t) => t._id), prompts, days);
}

/**
 * C5: the editor's tracking state for one article.
 *
 * `content` needs: _id, workspaceId, targetKeywords, trackedPrompts,
 * trackedTrackerId. Returns undefined when the article tracks nothing, else
 *   { enabled, prompts, lastScanAt, series, state, missingPrompts,
 *     lockedPrompts, frequency: 'Weekly', scheduledScansFree: true }
 *
 * state (first match wins):
 *   paused_plan          no org or Free tier: the cron refuses scheduled scans
 *   keyword_changed      targetKeywords[0] is no longer trackedPrompts[0]
 *   prompts_locked       a tracked prompt is locked by a plan downgrade
 *   prompts_missing      a tracked prompt was deleted or paused
 *   awaiting_first_scan  no usable scan yet
 *   active
 *
 * Cost per call: one tracker lookup, then the prompt lookup and the projected
 * scan read in parallel. The tier read is cached by tierService. Never
 * throws: a lookup error degrades to an empty series.
 */
async function trackingForContent(workspace, content) {
  const prompts = cleanPromptList(content?.trackedPrompts);
  if (prompts.length === 0) return undefined;

  const tracking = {
    enabled: true,
    prompts,
    lastScanAt: null,
    series: [],
    state: 'awaiting_first_scan',
    missingPrompts: [],
    lockedPrompts: [],
    frequency: 'Weekly',
    // AI Search audit B10 / D7: scheduled weekly scans charge 0 credits.
    scheduledScansFree: true,
  };

  try {
    const workspaceId = workspace?._id || content.workspaceId;
    const linkedId = content.trackedTrackerId || null;

    const [trackers, paused] = await Promise.all([
      AiTracker.find(linkedId ? { _id: linkedId, workspaceId } : { workspaceId }).select('_id').lean(),
      recurringScansDenied(workspace),
    ]);
    const trackerIds = trackers.map((t) => t._id);

    let promptDocs = [];
    if (trackerIds.length > 0) {
      const [docs, series] = await Promise.all([
        // Exact-text, case-insensitive match scoped by the {trackerId, prompt}
        // index prefix: returns at most a few tiny docs.
        AiTrackerPrompt.find({
          trackerId: { $in: trackerIds },
          prompt: { $in: prompts.map((p) => new RegExp(`^${escapeRegex(p)}$`, 'i')) },
        }).select('prompt active locked').lean(),
        seriesFromScans(trackerIds, prompts, SERIES_DAYS),
      ]);
      promptDocs = docs || [];
      tracking.series = series.series;
      tracking.lastScanAt = series.lastScanAt;
    }

    // A prompt counts as present when an active, unlocked copy exists (the scan
    // loop skips `active: false` and `locked: true`). Linked monitor deleted →
    // every prompt is missing.
    const healthy = new Set(
      promptDocs.filter((d) => d.active !== false && d.locked !== true).map((d) => norm(d.prompt)),
    );
    // AI Search re-trace N-B3: a prompt locked by a plan downgrade is not
    // "removed", and Track again cannot unlock it (the POST reports it and
    // changes nothing), so it gets its own list and state instead of
    // prompts_missing, which offered a repair that could never work.
    const locked = new Set(promptDocs.filter((d) => d.locked === true).map((d) => norm(d.prompt)));
    tracking.lockedPrompts = prompts.filter((p) => !healthy.has(norm(p)) && locked.has(norm(p)));
    tracking.missingPrompts = prompts.filter((p) => !healthy.has(norm(p)) && !locked.has(norm(p)));

    const primary = norm((content.targetKeywords || [])[0]);
    if (paused) tracking.state = 'paused_plan';
    // An emptied keyword is not a "change" the writer can re-track to.
    else if (primary && primary !== norm(prompts[0])) tracking.state = 'keyword_changed';
    else if (tracking.lockedPrompts.length > 0) tracking.state = 'prompts_locked';
    else if (tracking.missingPrompts.length > 0) tracking.state = 'prompts_missing';
    else if (!tracking.lastScanAt) tracking.state = 'awaiting_first_scan';
    else tracking.state = 'active';
  } catch (err) {
    console.error('[tracker-series] trackingForContent failed:', err.message);
  }
  return tracking;
}

/**
 * C5: may this role turn on tracking for an article in this workspace?
 * → { allowed: boolean, code: null | 'feature_unavailable' | 'paid_plan_required'
 *                               | 'needs_admin' | 'tracker_setup_required' }
 *
 * Mirrors trackContentKeyword's refusals so the card can explain itself
 * before the click. Cheap: the flag and tier reads are cached; one
 * AiTracker.exists, plus a Site read only for an admin with no monitor yet.
 * Fails open on an unexpected error (the POST re-checks everything).
 */
async function trackingEligibility(workspace, role) {
  try {
    // route gate rf('aiTracker'): flag enabled + implemented (the seed sets no
    // minimumPlan or allowedRoles for it).
    if (!(await flagService.isFlagLive('aiTracker'))) {
      return { allowed: false, code: 'feature_unavailable' };
    }
    // D5: weekly tracking needs a paid org.
    if (await recurringScansDenied(workspace)) {
      return { allowed: false, code: 'paid_plan_required' };
    }
    // Viewers and clients cannot manage prompts at all: someone with more
    // rights has to turn it on.
    if (!can(role, 'tracker.managePrompts')) {
      return { allowed: false, code: 'needs_admin' };
    }
    const hasTracker = await AiTracker.exists({ workspaceId: workspace._id });
    if (hasTracker) return { allowed: true, code: null };
    // D6: only owner/admin may cause a new monitor to be created.
    if (!can(role, 'tracker.manageMonitor')) {
      return { allowed: false, code: 'needs_admin' };
    }
    if (!(await resolveSiteDomain(workspace._id))) {
      return { allowed: false, code: 'tracker_setup_required' };
    }
    return { allowed: true, code: null };
  } catch (err) {
    console.error('[tracker-series] trackingEligibility failed:', err.message);
    return { allowed: true, code: null };
  }
}

module.exports = {
  getScanSeriesForPrompts,
  trackingForContent,
  trackingEligibility,
  resolveSiteDomain,
  domainFromSiteUrl,
  SERIES_DAYS,
};
