/**
 * Provider monitor for the SupaRank team (pub/SPEC.md D17).
 *
 * Daily (cron 05:10 UTC, scheduleMonitor) and on the admin "Run checks
 * now" button, every provider gets one PublishProviderStatus row with a
 * level (ok | watch | action_required) and the reasons behind it:
 *   1. version checks (versions.js)
 *   2. changelog feeds: entries not seen before, flagged by feeds.flagEntry
 *   3. the provider status page
 *   4. live traffic signals (PublishSignal, last 7 days)
 *   5. an error spike: 3+ failed jobs with PUBLISH_VALIDATION or
 *      PUBLISH_UNEXPECTED_RESPONSE across 2+ organizations in 24 h
 *   6. connections that broke together: 3+ connections of 2+ organizations
 *      in 24 h, and at least a fifth of the provider's working connections
 * Every 10 minutes (runQuickChecks) checks 3 and 6 run again on their own,
 * so an incident shows within minutes and the customer banner goes away
 * soon after it ends.
 *
 * Alerts: a reason that is new, unacknowledged and watch/action_required
 * raises opsAlert key 'publish.<provider>.<reasonId>' once. The alert
 * resolves when the reason goes away or an admin acknowledges it. A reason
 * that only expired, that escalated to a new id, or whose evidence only
 * turned a day old while nothing recovered (a mass failure nobody fixed, an
 * error spike nobody retried) resolves quietly. An acknowledgement covers
 * the severity it was given at: the same reason at a higher severity
 * alerts again.
 *
 * A check that could not run keeps its reasons from the last good run as
 * they were (first seen, acknowledgement): a network error is never an
 * all-clear. A check that fails on 3 daily runs in a row (2 days) raises
 * 'monitor.<check>.failing', so a blind monitor alerts.
 *
 * Event reasons (a changelog entry, a spec change) are not re-detected on
 * the next run, so they are carried for EVENT_REASON_DAYS and then dropped.
 *
 * Replicas: every replica runs the crons. A provider checked less than
 * MIN_RUN_INTERVAL_MS (QUICK_MIN_INTERVAL_MS for the quick checks) ago is
 * skipped unless `force`, and process-level guards stop one process from
 * stacking runs. A full run claims the first provider's row (runStartedAt,
 * one conditional write), so one full run goes at a time across replicas,
 * then marks the other rows (cleared at the end, ignored after
 * RUN_MARKER_TTL_MS), so the admin page says "running" whichever replica
 * answers. Every write of the reasons compares and sets on the row's
 * `rev`, so runs, quick checks and acknowledgements never overwrite each
 * other. Nothing here throws out of runAll or runQuickChecks; a failed
 * check is stored as lastRunError (plain words).
 *
 * Monitor fetches use their own small client (no signals.capture), so a
 * redirect on a changelog page never shows up as a provider API signal.
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const watch = require('./providerWatch');
const feeds = require('./feeds');
const statusPages = require('./statusPages');
const versions = require('./versions');
const { readCapped, USER_AGENT } = require('../http');

const MONITOR_SCHEDULE = '10 5 * * *';
const QUICK_SCHEDULE = '*/10 * * * *';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MIN_RUN_INTERVAL_MS = 30 * 60 * 1000;
const QUICK_MIN_INTERVAL_MS = 5 * 60 * 1000;
const EVENT_REASON_DAYS = 14;
const SIGNAL_DAYS = 7;
const FETCH_TIMEOUT_MS = 15 * 1000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_FEED_REASONS_PER_RUN = 10;
const MAX_RECENT = 20;
const MAX_SEEN_IDS = 400;
const SPIKE_CODES = ['PUBLISH_VALIDATION', 'PUBLISH_UNEXPECTED_RESPONSE'];
const SPIKE_MIN_FAILURES = 3;
const SPIKE_MIN_ORGS = 2;
const SPIKE_ID = 'traffic.error_spike';
const MASS_FAILURE_ID = 'connections.mass_failure';
const STATUS_INCIDENT_ID = 'status.incident';
// Connections that broke together (D17 extension): a provider-wide auth or
// health change flips many sites of many customers at once.
const MASS_FAILURE_MIN_CONNECTIONS = 3;
const MASS_FAILURE_MIN_ORGS = 2;
const MASS_FAILURE_MIN_SHARE = 0.2;
const MASS_FAILURE_ACTIVE_DAYS = 7;
const MASS_FAILURE_SCAN_LIMIT = 5000;
// A WordPress server is the customer's own site: a signal alerts only when
// sites of this many organizations show it.
const SITE_SIGNAL_MIN_ORGS = 2;
// A check failing on this many daily runs in a row, over this long, alerts.
const BLIND_MIN_RUNS = 3;
const BLIND_MIN_MS = 2 * DAY_MS - HOUR_MS;
const CAS_TRIES = 5;
// A full run marks every provider row with runStartedAt, so the admin page
// says "running" whichever replica answers. A marker this old is a run that
// died and is ignored.
const RUN_MARKER_TTL_MS = 15 * 60 * 1000;
const SEVERITY_RANK = { info: 0, watch: 1, action_required: 2 };
const EVENT_PREFIXES = ['feed.', 'spec.changed.', versions.DOC_CHANGED_PREFIX];

// Which check makes which reasons (by id prefix). When a check could not
// run, its reasons from the last good run stay as they were.
const PART_PREFIXES = Object.freeze({
  versions: ['wp.release.', 'version.', 'spec.'],
  feeds: ['feed.'],
  status: ['status.'],
  signals: ['signal.'],
  traffic: ['traffic.'],
  connections: ['connections.'],
});
const PART_LABELS = {
  versions: 'version check', feeds: 'changelog feed', status: 'status page', signals: 'traffic signals', traffic: 'job traffic', connections: 'connection health',
};
const BLIND_LABELS = {
  versions: 'version check', feeds: 'changelog feed check', status: 'status page check', signals: 'traffic signal check', traffic: 'job traffic check', connections: 'connection health check',
};

const defaultDeps = {
  fetchImpl: (url, opts) => globalThis.fetch(url, opts),
  opsAlert: null, // lazy: services/opsAlert
  now: () => Date.now(),
  connected: () => mongoose.connection.readyState === 1,
  log: console,
};
let deps = { ...defaultDeps };

function __setTestDeps(overrides = {}) {
  deps = { ...deps, ...overrides };
}
function __resetTestDeps() {
  deps = { ...defaultDeps };
  running = null;
  quickRunning = null;
}

function alerts() {
  return deps.opsAlert || require('../../opsAlert');
}

const models = {
  Status: () => require('../../../models/PublishProviderStatus'),
  Signal: () => require('../../../models/PublishSignal'),
  Job: () => require('../../../models/PublishJob'),
  Connection: () => require('../../../models/PublishConnection'),
  Organization: () => require('../../../models/Organization'),
  Workspace: () => require('../../../models/Workspace'),
};

/** A plain error for the admin controller: { status, code, message }. */
class MonitorError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sha(text, len) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, len);
}

function providerName(id) {
  return watch.watchFor(id) ? watch.watchFor(id).name : id;
}

function fmtDay(d) {
  const x = d instanceof Date ? d : new Date(d);
  return Number.isNaN(x.getTime()) ? 'an unknown date' : x.toISOString().slice(0, 10);
}

function startsWithAny(id, prefixes) {
  return typeof id === 'string' && prefixes.some((p) => id.startsWith(p));
}

// ─── fetching ─────────────────────────────────────────────────────────────

/**
 * GET one monitor URL. Redirects are not followed (every URL is a fixed,
 * confirmed address). Returns { ok, status, text, json, error }. Never throws.
 */
async function monitorFetch(url, { maxBytes = DEFAULT_MAX_BYTES, accept = '*/*', json = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await deps.fetchImpl(url, {
      method: 'GET',
      headers: { 'user-agent': USER_AGENT, accept },
      redirect: 'manual',
      signal: controller.signal,
    });
    if (!res || res.status < 200 || res.status >= 300) {
      return { ok: false, status: res ? res.status : 0, text: '', json: null, error: `http_${res ? res.status : 0}` };
    }
    const buf = await readCapped(res, maxBytes);
    const text = buf.toString('utf8');
    let parsed = null;
    if (json) {
      try { parsed = JSON.parse(text); } catch { parsed = null; }
    }
    return { ok: true, status: res.status, text, json: parsed, error: null };
  } catch (err) {
    const error = controller.signal.aborted ? 'timeout' : (err && err.code === 'TOO_LARGE' ? 'too_large' : 'network');
    return { ok: false, status: 0, text: '', json: null, error };
  } finally {
    clearTimeout(timer);
  }
}

// ─── levels and reasons ───────────────────────────────────────────────────

/** The level from reasons: the highest unacknowledged watch / action_required. */
function computeLevel(reasons) {
  let rank = 0;
  for (const r of reasons || []) {
    if (!r || r.acknowledgedAt) continue;
    rank = Math.max(rank, SEVERITY_RANK[r.severity] || 0);
  }
  return rank === 2 ? 'action_required' : rank === 1 ? 'watch' : 'ok';
}

function alertable(r) {
  return !!r && !r.acknowledgedAt && (r.severity === 'watch' || r.severity === 'action_required');
}

function alertKey(provider, reasonId) {
  return `publish.${provider}.${reasonId}`;
}

function isEventReason(r) {
  return !!r && startsWithAny(r.id, EVENT_PREFIXES);
}

function cleanReason(r) {
  return {
    id: String(r.id).slice(0, 120),
    severity: SEVERITY_RANK[r.severity] !== undefined ? r.severity : 'info',
    title: String(r.title || '').slice(0, 300),
    detail: r.detail ? String(r.detail).slice(0, 1000) : null,
    url: r.url || null,
  };
}

/**
 * Fresh reasons merged with the previous ones: firstSeenAt and the
 * acknowledgement carry over by id. An acknowledgement covers the severity
 * it was given at: when the same reason comes back more severe (a
 * WordPress signal that sites of a second organization now show, an info
 * status incident that turned major), it is open again and alerts.
 * A previous reason that is not fresh:
 *   - an event reason stays until EVENT_REASON_DAYS after it first
 *     appeared (`expireEvents` false keeps it as it is);
 *   - any other reason stays, unchanged, when `keep(reason)` says its check
 *     did not run this time; otherwise it is gone.
 * Returns { reasons, expired: [ids of event reasons that expired] }.
 */
function mergeReasons(fresh, prevReasons, now, { keep = () => false, expireEvents = true } = {}) {
  const at = new Date(now);
  const prevById = new Map((prevReasons || []).filter(Boolean).map((r) => [r.id, r]));
  const out = [];
  const seen = new Set();
  const expired = [];
  for (const raw of fresh) {
    if (!raw || !raw.id || seen.has(raw.id)) continue;
    seen.add(raw.id);
    const p = prevById.get(raw.id);
    const reason = cleanReason(raw);
    const rose = !!p && (SEVERITY_RANK[reason.severity] || 0) > (SEVERITY_RANK[p.severity] || 0);
    const acked = !!(p && p.acknowledgedAt) && !rose;
    out.push({
      ...reason,
      firstSeenAt: (p && p.firstSeenAt) || at,
      lastSeenAt: at,
      acknowledgedAt: acked ? p.acknowledgedAt : null,
      acknowledgedBy: acked ? (p.acknowledgedBy || null) : null,
    });
  }
  const cutoff = now - EVENT_REASON_DAYS * DAY_MS;
  for (const p of prevReasons || []) {
    if (!p || !p.id || seen.has(p.id)) continue;
    if (isEventReason(p) && expireEvents) {
      const first = p.firstSeenAt ? new Date(p.firstSeenAt).getTime() : 0;
      if (first < cutoff) {
        expired.push(p.id);
        continue;
      }
    } else if (!keep(p)) {
      continue;
    }
    seen.add(p.id);
    out.push({ ...p });
  }
  return { reasons: out, expired };
}

/**
 * Which previous reasons a run keeps as they were. A full run keeps the
 * reasons of checks that failed, and the ones a check marked `stale` (it
 * ran but could not re-check them). A quick run keeps everything except
 * what its own checks re-checked.
 */
function keepFor(parts, { quick = false } = {}) {
  const failed = [];
  const stale = [];
  const rechecked = [];
  for (const [name, part] of Object.entries(parts)) {
    const prefixes = PART_PREFIXES[name] || [];
    if (!part.ok) {
      failed.push(...prefixes);
      continue;
    }
    rechecked.push(...prefixes);
    if (Array.isArray(part.stale)) stale.push(...part.stale);
  }
  if (quick) return (r) => !startsWithAny(r.id, rechecked) || startsWithAny(r.id, stale);
  return (r) => startsWithAny(r.id, failed) || startsWithAny(r.id, stale);
}

/**
 * Writes `reasons` (built from the row's current ones) and `set` with a
 * compare-and-set on `rev`, retrying on a parallel write. `build(prev,
 * latest)` returns { reasons, expired? }; `latest` is the row as read for
 * this try ({ reasons, rev, versions.verifiedOverride }). `set` is an
 * object or `(latest) => object`. Creates the row when it is missing.
 * Resolves { doc, prevReasons, reasons, expired }.
 */
async function writeReasons(provider, build, set = {}) {
  const Status = models.Status();
  for (let i = 0; i < CAS_TRIES; i += 1) {
    const latest = await Status.findOne({ provider }, { reasons: 1, rev: 1, 'versions.verifiedOverride': 1 }).lean();
    if (!latest) {
      try {
        await Status.updateOne({ provider }, { $setOnInsert: { provider } }, { upsert: true, setDefaultsOnInsert: true });
      } catch (err) {
        if (!(err && err.code === 11000)) throw err;
      }
      continue;
    }
    const prevReasons = latest.reasons || [];
    const built = build(prevReasons, latest);
    const fields = typeof set === 'function' ? set(latest) : set;
    const doc = await Status.findOneAndUpdate(
      { provider, rev: typeof latest.rev === 'number' ? latest.rev : { $exists: false } },
      { $set: { ...fields, reasons: built.reasons, level: computeLevel(built.reasons) }, $inc: { rev: 1 } },
      { new: true },
    ).lean();
    if (doc) return { doc, prevReasons, reasons: built.reasons, expired: built.expired || [] };
  }
  throw new Error(`the ${provider} status row kept changing`);
}

// ─── the parts of one provider run ────────────────────────────────────────

/** A healthy Shopify connection's publicApiVersions, or { list: null, skipped }. */
async function shopifyVersionList() {
  const adapter = watch.adapterOf('shopify');
  if (!adapter || typeof adapter.listApiVersions !== 'function') {
    return { list: null, skipped: 'The Shopify adapter has no version check yet.' };
  }
  const conn = await models.Connection().findOne({ provider: 'shopify', status: 'connected', 'health.status': { $ne: 'error' } })
    .sort({ 'health.lastOkAt': -1 })
    .select('+credentials')
    .lean();
  if (!conn) return { list: null, skipped: 'No healthy Shopify connection was available.' };
  try {
    const list = await adapter.listApiVersions(conn, await contextFor(conn));
    return Array.isArray(list) ? { list, skipped: null } : { list: null, skipped: 'Shopify sent no version list.' };
  } catch (err) {
    // Only the code: a provider message could echo a shop detail.
    deps.log.warn(`[publish-monitor] shopify version list failed: ${(err && err.code) || 'error'}`);
    return { list: null, skipped: 'The version check through a Shopify connection failed.' };
  }
}

/**
 * The adapter context for a monitor read. Uses the connection service's
 * own builder when it has one (token refresh, credential saves); otherwise
 * a read-only context that never saves anything.
 */
async function contextFor(conn) {
  try {
    const cs = require('../connectionService');
    for (const name of ['adapterContext', 'contextFor', 'buildContext']) {
      if (cs && typeof cs[name] === 'function') return await cs[name](conn, { purpose: 'monitor' });
    }
  } catch { /* not there yet: fall through */ }
  return {
    connectionId: String(conn._id),
    log: () => {},
    markRemoteWrite: () => {},
    saveCredentials: async () => {},
    now: () => deps.now(),
  };
}

async function versionPart(cfg, prev, now) {
  const pv = (prev && prev.versions) || {};
  const base = {
    pinned: cfg.pinned, verified: cfg.verified, latest: pv.latest || null, latestReleasedAt: pv.latestReleasedAt || null,
    supportEndsAt: null, supported: null, filesPinned: null, filesSupportEndsAt: null, filesSupported: null,
  };
  if (cfg.versionSource === 'wordpress_core') {
    const verified = versions.higherVersion(pv.verifiedOverride, cfg.verified);
    const r = await versions.checkWordPress({
      url: cfg.versionCheckUrl, verified, releasesUrl: cfg.releasesUrl, releaseNotesTemplate: cfg.releaseNotesTemplate, fetcher: monitorFetch,
    });
    const latest = r.latest || base.latest;
    // We see a release the day after it ships at most: first seen ~ released.
    const latestReleasedAt = r.latest && r.latest !== pv.latest ? new Date(now) : base.latestReleasedAt;
    return { ok: r.ok, reasons: r.reasons, versions: { ...base, verified, latest, latestReleasedAt } };
  }
  if (cfg.versionSource === 'shopify_window') {
    const win = versions.checkShopifyWindow({ pinned: cfg.pinned, now, releaseNotesUrl: cfg.releaseNotesUrl });
    const { list, skipped } = await shopifyVersionList();
    const live = versions.checkShopifyLive({ pinned: cfg.pinned, list, skipped });
    let supported = win.supported;
    if (win.supported !== false) supported = live.ok ? live.supported : (typeof pv.supported === 'boolean' ? pv.supported : win.supported);
    return {
      ok: true,
      // Without the live list nothing is known about it: what the last good
      // read found stays (with its acknowledgement).
      stale: live.ok ? [] : ['version.missing', 'version.unsupported', 'version.newer.'],
      reasons: [...win.reasons, ...live.reasons],
      versions: { ...base, verified: cfg.pinned, latest: live.latest || base.latest, supportEndsAt: win.supportEndsAt, supported },
    };
  }
  if (cfg.versionSource === 'hubspot_window') {
    const win = versions.checkHubspotWindow({ pinned: cfg.pinned, supportedUntil: cfg.supportedUntil, now });
    // Image uploads pin their own Files API version, with its own window.
    const files = cfg.filesVersion ? versions.checkHubspotFilesWindow({ filesVersion: cfg.filesVersion, now }) : null;
    return {
      ok: true,
      reasons: [...win.reasons, ...(files ? files.reasons : [])],
      versions: {
        ...base, verified: cfg.pinned, supportEndsAt: win.supportEndsAt, supported: win.supported,
        filesPinned: cfg.filesVersion || null, filesSupportEndsAt: files ? files.supportEndsAt : null, filesSupported: files ? files.supported : null,
      },
    };
  }
  if (cfg.versionSource === 'webflow_spec') {
    // The spec, and the doc pages of the endpoints the spec does not list
    // (single item updates). A page that cannot be read keeps its hash and
    // fails the version check, so a blind check alerts after 2 days.
    const [r, docs] = await Promise.all([
      versions.checkWebflowSpec({ url: cfg.specUrl, ops: cfg.apiPaths, prevStored: prev && prev.specHash, prevHashes: prev && prev.specHashes, fetcher: monitorFetch }),
      versions.checkDocPages({ name: cfg.name, pages: cfg.docPages, prev: prev && prev.docPages, fetcher: monitorFetch, now }),
    ]);
    return {
      ok: r.ok && docs.ok,
      note: docs.note,
      reasons: [...r.reasons, ...docs.reasons],
      versions: { ...base, verified: cfg.pinned },
      specHash: r.specHash,
      specHashes: r.specHashes,
      docPages: docs.docPages,
    };
  }
  return { ok: true, reasons: [], versions: { ...base, verified: cfg.pinned } };
}

/** A short stable key for a feed entry id (stored in feeds[].seenIds). */
function entryKey(e) {
  return sha(String(e.id || e.url || e.title || ''), 16);
}

function feedReason(cfg, e) {
  return {
    // Keyed by the entry, so one post in two feeds (WordPress dev-notes and
    // rest-api) is one reason and one alert.
    id: `feed.${entryKey(e).slice(0, 12)}`,
    severity: e.severity || 'info',
    title: e.title || `A new ${cfg.name} changelog entry`,
    detail: `New in the ${cfg.name} changelog${e.at ? ` on ${fmtDay(e.at)}` : ''}. Matched: ${e.matched.join(', ')}.`,
    url: e.url || null,
  };
}

/** One reason for the flagged entries past MAX_FEED_REASONS_PER_RUN. */
function moreFeedReason(cfg, rest) {
  const titles = rest.slice(0, 5).map((e) => e.title).filter(Boolean);
  return {
    id: `feed.more.${sha(rest.map(entryKey).sort().join('|'), 12)}`,
    severity: rest.some((e) => e.severity === 'watch') ? 'watch' : 'info',
    title: `${rest.length} more ${cfg.name} changelog entries were flagged.`,
    detail: `Also new: ${titles.join('; ')}${rest.length > titles.length ? '; and more' : ''}.`,
    url: null,
  };
}

/**
 * One feed: flagged entries whose id was never seen become reasons, whatever
 * date they carry (feeds post entries out of date order). The first
 * successful read is a baseline (no reasons), so turning the monitor on does
 * not alert on months of history.
 */
async function onePart(cfg, feed, prevFeeds, now) {
  const prevFeed = (prevFeeds || []).find((f) => f && f.url === feed.defaultUrl) || null;
  const prevSeenList = (prevFeed && Array.isArray(prevFeed.seenIds) && prevFeed.seenIds) || [];
  const firstReadAt = (prevFeed && prevFeed.firstReadAt) || null;
  const res = await feeds.fetchFeed(feed, monitorFetch);
  if (!res.ok) {
    return {
      ok: false,
      failedUrl: feed.defaultUrl,
      reasons: [],
      state: {
        url: feed.defaultUrl,
        lastEntryAt: (prevFeed && prevFeed.lastEntryAt) || null,
        checkedAt: new Date(now),
        ok: false,
        recent: (prevFeed && prevFeed.recent) || [],
        seenIds: prevSeenList,
        firstReadAt,
      },
    };
  }
  const prevSeen = new Set(prevSeenList);
  const hadEntries = !!(prevFeed && (prevFeed.lastEntryAt || (prevFeed.recent || []).length));
  const baseline = !firstReadAt && !prevSeen.size && !hadEntries;
  // A row from before seenIds: the old date watermark decides one last time.
  const legacy = !firstReadAt && !prevSeen.size && hadEntries;
  const lastAt = prevFeed && prevFeed.lastEntryAt ? new Date(prevFeed.lastEntryAt).getTime() : 0;
  const knownUrls = new Set(((prevFeed && prevFeed.recent) || []).map((r) => r.url).filter(Boolean));
  const isNew = (e) => {
    if (legacy) return e.at ? e.at.getTime() > lastAt : (e.url ? !knownUrls.has(e.url) : false);
    return !prevSeen.has(entryKey(e));
  };
  const windowStart = now - EVENT_REASON_DAYS * DAY_MS;
  const fresh = baseline ? [] : res.entries.filter((e) => e.flagged && isNew(e) && (!e.at || e.at.getTime() >= windowStart));
  // Alerts first, then the newest.
  fresh.sort((a, b) => (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0)
    || (b.at ? b.at.getTime() : 0) - (a.at ? a.at.getTime() : 0));
  const reasons = fresh.slice(0, MAX_FEED_REASONS_PER_RUN).map((e) => feedReason(cfg, e));
  const rest = fresh.slice(MAX_FEED_REASONS_PER_RUN);
  if (rest.length) reasons.push(moreFeedReason(cfg, rest));
  const newest = res.entries.reduce((m, e) => (e.at && e.at.getTime() > m ? e.at.getTime() : m), lastAt);
  return {
    ok: true,
    reasons,
    state: {
      url: feed.defaultUrl,
      lastEntryAt: newest ? new Date(newest) : null,
      checkedAt: new Date(now),
      ok: true,
      recent: res.entries.slice(0, MAX_RECENT).map((e) => ({ title: e.title, url: e.url, at: e.at, flagged: e.flagged, severity: e.severity || null, matched: e.matched })),
      seenIds: [...new Set([...res.entries.map(entryKey), ...prevSeenList])].slice(0, MAX_SEEN_IDS),
      firstReadAt: firstReadAt || new Date(now),
    },
  };
}

async function feedsPart(cfg, prev, now) {
  const results = await Promise.all(cfg.feeds.map((f) => onePart(cfg, f, prev && prev.feeds, now)));
  const failedUrls = results.filter((r) => !r.ok).map((r) => r.failedUrl);
  return {
    ok: failedUrls.length === 0,
    note: failedUrls.length ? `Could not read ${failedUrls.join(', ')}.` : null,
    reasons: results.flatMap((r) => r.reasons),
    feeds: results.map((r) => r.state),
  };
}

/**
 * The provider status page. `statusSet` holds the dotted fields to store:
 * a failed read keeps the last good one (indicator, description,
 * checkedAt) and records ok false with the time of the try.
 */
async function statusPart(cfg, now) {
  const at = new Date(now);
  if (!cfg.statusPage) {
    return {
      ok: true,
      reasons: [],
      statusSet: {
        'statusPage.indicator': null, 'statusPage.description': null, 'statusPage.checkedAt': null,
        'statusPage.url': null, 'statusPage.ok': null, 'statusPage.attemptedAt': null,
      },
    };
  }
  const s = await statusPages.fetchStatus(cfg.statusPage, monitorFetch, { publicUrl: cfg.statusPageDefault });
  if (!s.ok) {
    return { ok: false, reasons: [], statusSet: { 'statusPage.ok': false, 'statusPage.attemptedAt': at, 'statusPage.url': s.url } };
  }
  const reasons = [];
  if (s.indicator && s.indicator !== 'none') {
    // A minor incident is common and often on a part we do not use, so it is
    // shown, not alerted. Major and critical incidents alert.
    const serious = s.indicator === 'major' || s.indicator === 'critical';
    reasons.push({
      // One id for the incident whatever the page says: major to critical
      // and back is the same incident (one alert, no "clear again" notice
      // in between). Minor to major raises the severity, so it alerts.
      id: STATUS_INCIDENT_ID,
      severity: serious ? 'watch' : 'info',
      title: s.indicator === 'maintenance' ? `${cfg.name} has maintenance in progress.` : `${cfg.name} reports an incident: ${s.description || s.indicator}.`,
      detail: 'Publishing to this provider may fail until it is resolved. Customers see a banner on the Publish pages.',
      url: s.url,
    });
  }
  return {
    ok: true,
    reasons,
    statusSet: {
      'statusPage.indicator': s.indicator, 'statusPage.description': s.description, 'statusPage.checkedAt': at,
      'statusPage.url': s.url, 'statusPage.ok': true, 'statusPage.attemptedAt': at,
    },
  };
}

const SIGNAL_COPY = {
  deprecation: (n) => `${n} sent a deprecation notice on an endpoint we call.`,
  sunset: (n) => `${n} announced a sunset date for an endpoint we call.`,
  deprecated_reason: (n) => `${n} flagged a deprecated field we use.`,
  version_mismatch: (n) => `${n} answered with another API version than the one we pin.`,
  contract_drift: (n) => `A ${n} response is missing fields we read.`,
  unexpected_status: (n) => `${n} answered an endpoint we call with an unexpected status.`,
};

/**
 * One signal as a reason. `orgs` (WordPress only, else null) is how many
 * organizations' sites showed it: under SITE_SIGNAL_MIN_ORGS it is info.
 */
function signalReason(cfg, sig, now, orgs = null) {
  let severity = sig.kind === 'version_mismatch' ? 'action_required' : 'watch';
  if (sig.kind === 'sunset') {
    const at = Date.parse(String(sig.value || ''));
    if (Number.isFinite(at) && at - now < 30 * DAY_MS) severity = 'action_required';
  }
  const fewSites = orgs !== null && orgs < SITE_SIGNAL_MIN_ORGS;
  if (fewSites) severity = 'info';
  const copy = SIGNAL_COPY[sig.kind] || ((n) => `${n} sent a signal we watch.`);
  const count = Number(sig.count) || 0;
  const sites = !fewSites ? ''
    : ` ${orgs === 1 ? 'Only sites of one organization show it so far.' : 'No connected site is known to show it.'} It alerts when sites of ${SITE_SIGNAL_MIN_ORGS} organizations show it.`;
  return {
    // Sunset severity can rise as the date nears: the id carries it so the
    // escalation alerts again.
    id: `signal.${sig.kind}${sig.kind === 'sunset' ? `.${severity}` : ''}.${sha(sig.key, 10)}`,
    severity,
    title: copy(cfg.name),
    detail: `${sig.value || 'No value'}${sig.endpoint ? ` on ${sig.endpoint}` : ''}. Seen ${count} ${count === 1 ? 'time' : 'times'}, last on ${fmtDay(sig.lastSeenAt)}.${sites}`,
    url: null,
  };
}

/** (signal) -> how many organizations' connections reported it. */
async function signalOrgCounter(rows) {
  const idsOf = (s) => [...(Array.isArray(s.connectionIds) ? s.connectionIds : []), s.sampleConnectionId]
    .filter(Boolean).map(String).filter((x) => mongoose.Types.ObjectId.isValid(x));
  const all = [...new Set(rows.flatMap(idsOf))];
  const conns = all.length ? await models.Connection().find({ _id: { $in: all } }).select('organizationId').lean() : [];
  const orgOf = new Map(conns.map((c) => [String(c._id), String(c.organizationId)]));
  return (s) => new Set(idsOf(s).map((x) => orgOf.get(x)).filter(Boolean)).size;
}

/**
 * '<kind>|<key hash>' of the signal reasons in `prevReasons` that were not
 * info: sites of SITE_SIGNAL_MIN_ORGS organizations showed them on an
 * earlier run. The part of a signal reason id that never changes is its
 * kind (second part) and its key hash (last part).
 */
function wideSignals(prevReasons) {
  const out = new Set();
  for (const r of prevReasons || []) {
    if (!r || typeof r.id !== 'string' || !r.id.startsWith('signal.') || r.severity === 'info') continue;
    const parts = r.id.split('.');
    if (parts.length >= 3) out.add(`${parts[1]}|${parts[parts.length - 1]}`);
  }
  return out;
}

async function signalsPart(cfg, now, prev) {
  const since = new Date(now - SIGNAL_DAYS * DAY_MS);
  const rows = await models.Signal().find({ provider: cfg.id, lastSeenAt: { $gte: since } }).sort({ lastSeenAt: -1 }).limit(50).lean();
  // A WordPress server is the customer's own site: one site's plugin that
  // strips a field is not a WordPress change.
  const orgsOf = cfg.id === 'wordpress' && rows.length ? await signalOrgCounter(rows) : null;
  // Once sites of 2 organizations showed a signal it stays an alert. The
  // stored connections are the first ones that saw it and the last site to
  // see it changes every day, so a later count can read one organization:
  // the alert would close ("clear again") and open the next day.
  const wide = orgsOf ? wideSignals(prev && prev.reasons) : null;
  const orgCount = (s) => {
    if (!orgsOf) return null;
    const n = orgsOf(s);
    return wide.has(`${s.kind}|${sha(s.key, 10)}`) ? Math.max(n, SITE_SIGNAL_MIN_ORGS) : n;
  };
  return { ok: true, reasons: rows.map((s) => signalReason(cfg, s, now, orgCount(s))) };
}

/**
 * 24 h traffic from PublishJob and the D17.5 spike rule. `recovered`: a
 * publish succeeded after the last failure with a spike code in the window
 * (false with no publish at all: customers stopped trying).
 */
async function trafficPart(cfg, now) {
  const since = new Date(now - DAY_MS);
  const groups = await models.Job().aggregate([
    { $match: { provider: cfg.id, state: { $in: ['succeeded', 'failed'] }, action: { $in: ['publish', 'go_live'] }, finishedAt: { $gte: since } } },
    { $group: { _id: { state: '$state', code: '$error.code' }, n: { $sum: 1 }, orgs: { $addToSet: '$organizationId' }, last: { $max: '$finishedAt' } } },
  ]);
  const timeOf = (d) => (d ? new Date(d).getTime() || 0 : 0);
  let publishes = 0;
  let failures = 0;
  let lastSuccess = 0;
  let lastSpikeFailure = 0;
  const byCode = {};
  const failingOrgs = new Set();
  const spikeOrgs = new Set();
  let spikeFailures = 0;
  for (const g of groups) {
    if (g._id.state === 'succeeded') {
      publishes += g.n;
      lastSuccess = Math.max(lastSuccess, timeOf(g.last));
      continue;
    }
    failures += g.n;
    const code = String(g._id.code || 'UNKNOWN').replace(/[.$]/g, '_');
    byCode[code] = (byCode[code] || 0) + g.n;
    for (const o of g.orgs || []) failingOrgs.add(String(o));
    if (SPIKE_CODES.includes(g._id.code)) {
      spikeFailures += g.n;
      lastSpikeFailure = Math.max(lastSpikeFailure, timeOf(g.last));
      for (const o of g.orgs || []) spikeOrgs.add(String(o));
    }
  }
  const reasons = [];
  if (spikeFailures >= SPIKE_MIN_FAILURES && spikeOrgs.size >= SPIKE_MIN_ORGS) {
    const codes = SPIKE_CODES.filter((c) => byCode[c]).map((c) => `${c} ${byCode[c]}`).join(', ');
    reasons.push({
      id: SPIKE_ID,
      severity: 'action_required',
      title: `Possible ${cfg.name} API change. ${spikeFailures} publishes failed in 24 hours across ${spikeOrgs.size} organizations.`,
      detail: `Failure codes: ${codes}. Open the failures list to see the provider messages.`,
      url: null,
    });
  }
  return {
    ok: true,
    reasons,
    recovered: lastSuccess > lastSpikeFailure,
    traffic: { publishes24h: publishes, failures24h: failures, byCode, orgsFailing24h: failingOrgs.size },
  };
}

/** A short, plain code for why a connection broke (no provider text). */
function connectionCode(c) {
  if (c.status === 'needs_reconnect') {
    const r = String(c.statusReason || '').toLowerCase();
    return /^[a-z][a-z0-9_]{1,39}$/.test(r) ? `needs reconnect (${r})` : 'needs reconnect';
  }
  const code = c.health && c.health.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,59}$/.test(code) ? code : 'unknown';
}

/**
 * The mass failure rule over the connections that broke from `since` on and
 * are still broken: flagged for a reconnect since then, or whose health
 * turned to error after a good check from a day before it. At least
 * MASS_FAILURE_MIN_CONNECTIONS of them, across MASS_FAILURE_MIN_ORGS
 * organizations, and at least MASS_FAILURE_MIN_SHARE of the provider's
 * connections that worked this week (a big fleet always has a few broken
 * sites). Resolves { broken, orgs, base } or null.
 */
async function findMassFailure(cfg, now, since) {
  const C = models.Connection();
  const broken = await C.find({
    provider: cfg.id,
    $or: [
      { status: 'needs_reconnect', needsReconnectAt: { $gte: new Date(since) } },
      { status: { $ne: 'needs_reconnect' }, 'health.status': 'error', 'health.lastOkAt': { $gte: new Date(since - DAY_MS) } },
    ],
  }).select('organizationId status statusReason health.code').limit(MASS_FAILURE_SCAN_LIMIT).lean();
  if (broken.length < MASS_FAILURE_MIN_CONNECTIONS) return null;
  const orgs = new Set(broken.map((c) => String(c.organizationId)));
  if (orgs.size < MASS_FAILURE_MIN_ORGS) return null;
  const working = await C.countDocuments({ provider: cfg.id, 'health.lastOkAt': { $gte: new Date(now - MASS_FAILURE_ACTIVE_DAYS * DAY_MS) } });
  const base = Math.max(working, broken.length);
  if (broken.length < MASS_FAILURE_MIN_SHARE * base) return null;
  return { broken, orgs, base };
}

/**
 * Connections that broke together in the last 24 h (findMassFailure) =
 * action_required.
 */
async function connectionsPart(cfg, now) {
  const found = await findMassFailure(cfg, now, now - DAY_MS);
  if (!found) return { ok: true, reasons: [] };
  const { broken, orgs, base } = found;
  const byCode = {};
  for (const c of broken) {
    const code = connectionCode(c);
    byCode[code] = (byCode[code] || 0) + 1;
  }
  const codes = Object.entries(byCode).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ');
  return {
    ok: true,
    reasons: [{
      id: MASS_FAILURE_ID,
      severity: 'action_required',
      title: `${broken.length} ${cfg.name} connections stopped working in 24 hours, across ${orgs.size} organizations.`,
      detail: `That is ${Math.round((100 * broken.length) / base)}% of the ${cfg.name} connections that worked this week. Codes: ${codes}. Many sites failing at once points to a ${cfg.name} change or a problem on our side. Check the provider changelog and the failures list.`,
      url: null,
    }],
  };
}

/** Runs `fn`; a thrown error becomes { ok: false, failed: label }. */
async function safePart(label, fn) {
  try {
    return await fn();
  } catch (err) {
    deps.log.error(`[publish-monitor] ${label} failed: ${(err && err.message) || err}`);
    return { ok: false, failed: label, reasons: [] };
  }
}

/** The failure streak of each check after this daily run: { <part>: { since, runs } }. */
function nextPartFailures(prevFailures, parts, now) {
  const out = {};
  for (const [name, part] of Object.entries(parts)) {
    if (part.ok) continue;
    const p = prevFailures && typeof prevFailures === 'object' ? prevFailures[name] : null;
    const since = p && p.since && !Number.isNaN(new Date(p.since).getTime()) ? new Date(p.since) : new Date(now);
    out[name] = { since, runs: (p && Number(p.runs) > 0 ? Number(p.runs) : 0) + 1 };
  }
  return out;
}

/** 'monitor.<part>.failing' for every check that failed on BLIND_MIN_RUNS daily runs over BLIND_MIN_MS. */
function blindReasons(cfg, partFailures, parts, now) {
  const out = [];
  for (const [name, f] of Object.entries(partFailures || {})) {
    if (f.runs < BLIND_MIN_RUNS || now - new Date(f.since).getTime() < BLIND_MIN_MS) continue;
    const note = parts[name] && parts[name].note ? ` ${parts[name].note}` : '';
    out.push({
      id: `monitor.${name}.failing`,
      severity: 'watch',
      title: `The ${cfg.name} ${BLIND_LABELS[name] || name} has failed since ${fmtDay(f.since)}.`,
      detail: `It failed on ${f.runs} runs in a row. Until it works again, the monitor cannot see changes from this source.${note}`,
      url: null,
    });
  }
  return out;
}

// ─── one provider ─────────────────────────────────────────────────────────

/** The id a watch reason gets when it escalates (version.window.watch -> .action_required). */
function escalatedId(id) {
  return typeof id === 'string' && /(^|\.)watch(\.|$)/.test(id) ? id.replace(/(^|\.)watch(\.|$)/, '$1action_required$2') : null;
}

/**
 * Raise alerts for reasons that became alertable, resolve the ones that
 * stopped. `quiet` ids (expired event reasons) and reasons that escalated
 * to a new id resolve without a "resolved" notice: nothing was fixed.
 */
async function syncAlerts(provider, prevReasons, reasons, { quiet = [] } = {}) {
  const prevById = new Map((prevReasons || []).map((r) => [r.id, r]));
  const nowById = new Map(reasons.map((r) => [r.id, r]));
  const quietIds = new Set(quiet);
  const name = providerName(provider);
  for (const r of reasons) {
    if (!alertable(r) || alertable(prevById.get(r.id))) continue;
    try {
      await alerts().raise({ key: alertKey(provider, r.id), cause: r.severity, detail: `${name}: ${r.title}` });
    } catch (err) {
      deps.log.error(`[publish-monitor] alert for ${provider} failed (non-fatal): ${err && err.message}`);
    }
  }
  for (const p of prevReasons || []) {
    if (!alertable(p) || alertable(nowById.get(p.id))) continue;
    const up = escalatedId(p.id);
    const silent = quietIds.has(p.id) || (up && alertable(nowById.get(up)));
    try {
      if (silent) await alerts().resolve(alertKey(provider, p.id), { quiet: true });
      else await alerts().resolve(alertKey(provider, p.id));
    } catch (err) {
      deps.log.error(`[publish-monitor] resolve for ${provider} failed (non-fatal): ${err && err.message}`);
    }
  }
}

/**
 * Ids of the reasons that left the list only because their evidence turned
 * a day old, while nothing recovered. Their alerts close quietly: a "clear
 * again" notice would be false.
 *   - connections.mass_failure: the connections that broke from a day
 *     before it was first seen on still meet the rule (nobody reconnected).
 *   - traffic.error_spike: no publish succeeded after the last failure with
 *     a spike code (customers stopped trying).
 * Never throws: a failed read keeps the normal notice.
 */
async function agedOutIds(cfg, parts, prevReasons, reasons, now) {
  const gone = (id) => {
    const p = (prevReasons || []).find((r) => r && r.id === id);
    return alertable(p) && !reasons.some((r) => r && r.id === id) ? p : null;
  };
  const out = [];
  if (parts.traffic && parts.traffic.ok && parts.traffic.recovered === false && gone(SPIKE_ID)) out.push(SPIKE_ID);
  const mass = parts.connections && parts.connections.ok ? gone(MASS_FAILURE_ID) : null;
  const first = mass && mass.firstSeenAt ? new Date(mass.firstSeenAt).getTime() : NaN;
  if (Number.isFinite(first)) {
    try {
      if (await findMassFailure(cfg, now, Math.min(first, now) - DAY_MS)) out.push(MASS_FAILURE_ID);
    } catch (err) {
      deps.log.warn(`[publish-monitor] ${cfg.id} connection recheck failed (non-fatal): ${(err && err.message) || err}`);
    }
  }
  return out;
}

function releaseVersionFromId(reasonId) {
  const m = /^wp\.release\.(\d+)_(\d+)$/.exec(String(reasonId || ''));
  return m ? `${m[1]}.${m[2]}` : null;
}

/** A wp.release.<major>_<minor> reason that `verified` covers. */
function releaseCovered(reason, verified) {
  const rv = releaseVersionFromId(reason && reason.id);
  return !!(rv && versions.compareMajorMinor(rv, verified) <= 0);
}

/** The WordPress version we count as verified: the admin override or the code constant. */
function verifiedWordPress(cfg, row) {
  return versions.higherVersion(row && row.versions && row.versions.verifiedOverride, cfg.verified);
}

/**
 * Checks one provider and stores its PublishProviderStatus. Returns the
 * stored row (lean) or null for an unknown provider. A failure inside one
 * check is kept in lastRunError and does not stop the others.
 * `quick` runs only the status page and the connection check (every 10
 * minutes) and leaves everything else on the row as it is.
 */
async function runProvider(id, { quick = false } = {}) {
  const cfg = watch.watchFor(id);
  if (!cfg) return null;
  const now = deps.now();
  const prev = quick ? null : await models.Status().findOne({ provider: id }).lean();

  const tasks = quick
    ? { status: () => statusPart(cfg, now), connections: () => connectionsPart(cfg, now) }
    : {
      versions: () => versionPart(cfg, prev, now),
      feeds: () => feedsPart(cfg, prev, now),
      status: () => statusPart(cfg, now),
      signals: () => signalsPart(cfg, now, prev),
      traffic: () => trafficPart(cfg, now),
      connections: () => connectionsPart(cfg, now),
    };
  const names = Object.keys(tasks);
  const results = await Promise.all(names.map((k) => safePart(`${id} ${PART_LABELS[k]}`, tasks[k])));
  const parts = Object.fromEntries(names.map((k, i) => [k, results[i]]));
  const fresh = names.flatMap((k) => parts[k].reasons || []);

  const set = { ...(parts.status.statusSet || {}) };
  if (quick) {
    set.quickRunAt = new Date(now);
  } else {
    const failed = names.filter((k) => !parts[k].ok);
    const partFailures = nextPartFailures(prev && prev.partFailures, parts, now);
    fresh.push(...blindReasons(cfg, partFailures, parts, now));
    Object.assign(set, {
      lastRunAt: new Date(now),
      lastRunOk: failed.length === 0,
      lastRunError: failed.length ? `Could not complete: ${failed.map((k) => PART_LABELS[k]).join(', ')}. The other checks ran.` : null,
      partFailures,
    });
    const v = parts.versions;
    // Field by field: an admin's "Mark as verified" during this run stays
    // (WordPress versions.verified is set at write time, below).
    if (v.versions) for (const [k, val] of Object.entries(v.versions)) set[`versions.${k}`] = val;
    if (v.specHash !== undefined) set.specHash = v.specHash;
    if (v.specHashes !== undefined) set.specHashes = v.specHashes;
    if (v.docPages !== undefined) set.docPages = v.docPages;
    if (parts.feeds.feeds) set.feeds = parts.feeds.feeds;
    if (parts.traffic.traffic) set.traffic = parts.traffic.traffic;
  }

  const keep = keepFor(parts, { quick });
  // An admin's "Mark as verified" can land while this run reads the latest
  // release. The override stored at write time decides (the compare and set
  // re-reads it): a release it covers is not raised again, and the run never
  // writes back the verified version it read before.
  const wp = !quick && cfg.versionSource === 'wordpress_core';
  const build = (latestReasons, latest) => {
    const verified = wp ? verifiedWordPress(cfg, latest) : null;
    const list = wp ? fresh.filter((r) => !releaseCovered(r, verified)) : fresh;
    return mergeReasons(list, latestReasons, now, { keep, expireEvents: !quick });
  };
  const out = await writeReasons(id, build, wp ? (latest) => ({ ...set, 'versions.verified': verifiedWordPress(cfg, latest) }) : set);
  const quiet = [...out.expired, ...await agedOutIds(cfg, parts, out.prevReasons, out.reasons, now)];
  await syncAlerts(id, out.prevReasons, out.reasons, { quiet });
  return out.doc;
}

// ─── all providers ────────────────────────────────────────────────────────

let running = null;
let quickRunning = null;

/** A full run in this process. */
function isRunning() {
  return !!running;
}

/** True when one of `rows` carries a run marker younger than RUN_MARKER_TTL_MS. */
function markerFresh(rows, now) {
  return (rows || []).some((r) => {
    const at = r && r.runStartedAt ? new Date(r.runStartedAt).getTime() : NaN;
    return Number.isFinite(at) && now - at < RUN_MARKER_TTL_MS;
  });
}

/** A full run in this process or, by its marker, on another replica. Never throws. */
async function isRunningAnywhere() {
  if (isRunning()) return true;
  if (!deps.connected()) return false;
  try {
    const rows = await models.Status().find({ runStartedAt: { $ne: null } }, { runStartedAt: 1 }).lean();
    return markerFresh(rows, deps.now());
  } catch {
    return false;
  }
}

/**
 * Claims the full run with one conditional write on the first provider's
 * row. Every replica fires the daily cron and two admins can press "Run
 * checks now" on two replicas: one run goes at a time, so a run that ends
 * first never clears the marker of a run that is still going, and the
 * outside pages are read once. A marker older than RUN_MARKER_TTL_MS is a
 * run that died and is taken over. Resolves 'claimed', 'held' (another run
 * has it) or 'error' (the run goes on, as when a marker cannot be saved).
 */
async function claimRun(at) {
  const provider = watch.PROVIDER_IDS[0];
  try {
    await models.Status().updateOne(
      { provider, $or: [{ runStartedAt: null }, { runStartedAt: { $lte: new Date(at.getTime() - RUN_MARKER_TTL_MS) } }] },
      { $set: { runStartedAt: at } },
      { upsert: true, setDefaultsOnInsert: true },
    );
    return 'claimed';
  } catch (err) {
    // The row is there and its marker is fresh: the upsert hit the unique provider.
    if (err && err.code === 11000) return 'held';
    deps.log.warn(`[publish-monitor] run claim not saved: ${(err && err.message) || err}`);
    return 'error';
  }
}

/** Marks a full run on every provider row (all replicas read it). Never throws. */
async function setRunMarker(at) {
  try {
    await Promise.all(watch.PROVIDER_IDS.map((provider) => models.Status().updateOne(
      { provider },
      { $set: { runStartedAt: at }, $setOnInsert: { provider } },
      { upsert: true, setDefaultsOnInsert: true },
    ).catch((err) => {
      if (!(err && err.code === 11000)) throw err;
    })));
  } catch (err) {
    deps.log.warn(`[publish-monitor] run marker not saved: ${(err && err.message) || err}`);
  }
}

/** Clears this run's marker (a newer run's marker stays). Never throws. */
async function clearRunMarker(at) {
  try {
    await models.Status().updateMany({ runStartedAt: at }, { $set: { runStartedAt: null } });
  } catch (err) {
    deps.log.warn(`[publish-monitor] run marker not cleared: ${(err && err.message) || err}`);
  }
}

/**
 * Every provider in turn for runAll. `mark()` claims the run before the
 * first provider that is due, so a replica with nothing to do never touches
 * the shared run marker; it resolves false when another run holds the
 * claim. Resolves { ok, ran, notDue, levels }, or { ok: false, skipped:
 * true, reason: 'running' } when another run holds it.
 */
async function runEach(force, mark) {
  const ran = [];
  const notDue = [];
  const levels = {};
  let ok = true;
  for (const id of watch.PROVIDER_IDS) {
    try {
      if (!force) {
        const last = await models.Status().findOne({ provider: id }, { lastRunAt: 1 }).lean();
        if (last && last.lastRunAt && deps.now() - new Date(last.lastRunAt).getTime() < MIN_RUN_INTERVAL_MS) {
          notDue.push(id);
          continue;
        }
      }
      if (!(await mark())) return { ok: false, skipped: true, reason: 'running' };
      const doc = await runProvider(id);
      ran.push(id);
      levels[id] = doc ? doc.level : null;
      if (doc && doc.lastRunOk === false) ok = false;
    } catch (err) {
      ok = false;
      deps.log.error(`[publish-monitor] ${id} run failed: ${(err && err.message) || err}`);
      try {
        await models.Status().updateOne(
          { provider: id },
          { $set: { lastRunAt: new Date(deps.now()), lastRunOk: false, lastRunError: 'The run failed. Check the backend logs.' }, $setOnInsert: { provider: id } },
          { upsert: true },
        );
      } catch { /* already logged */ }
    }
  }
  return { ok, ran, notDue, levels };
}

/**
 * Checks every provider in turn. `force` ignores MIN_RUN_INTERVAL_MS (the
 * admin button). Resolves { ok, ran, notDue, levels } or
 * { ok: false, skipped: true, reason } and never rejects. reason 'running':
 * a run in this process, or another replica's run holds the claim.
 */
async function runAll({ force = false } = {}) {
  if (running) return { ok: false, skipped: true, reason: 'running' };
  if (!deps.connected()) return { ok: false, skipped: true, reason: 'db' };
  running = (async () => {
    // The claim, then the shared marker: the admin page on every replica
    // says "running", and another replica's run waits for this one.
    let startedAt = null;
    const mark = async () => {
      if (startedAt) return true;
      const at = new Date(deps.now());
      if (await claimRun(at) === 'held') return false;
      startedAt = at;
      await setRunMarker(startedAt);
      return true;
    };
    try {
      return await runEach(force, mark);
    } finally {
      if (startedAt) await clearRunMarker(startedAt);
    }
  })();
  try {
    return await running;
  } catch (err) {
    deps.log.error(`[publish-monitor] run failed: ${(err && err.message) || err}`);
    return { ok: false, ran: [], notDue: [], levels: {} };
  } finally {
    running = null;
  }
}

/**
 * The 10 minute checks: every provider's status page and connection health
 * (runProvider quick). A provider another replica checked less than
 * QUICK_MIN_INTERVAL_MS ago is skipped unless `force`. Skipped while a full
 * run is in progress in this process. Resolves { ok, ran, notDue } or
 * { ok: false, skipped: true, reason } and never rejects.
 */
async function runQuickChecks({ force = false } = {}) {
  if (quickRunning || running) return { ok: false, skipped: true, reason: 'running' };
  if (!deps.connected()) return { ok: false, skipped: true, reason: 'db' };
  quickRunning = (async () => {
    const ran = [];
    const notDue = [];
    let ok = true;
    for (const id of watch.PROVIDER_IDS) {
      try {
        if (!force) {
          const last = await models.Status().findOne({ provider: id }, { quickRunAt: 1 }).lean();
          if (last && last.quickRunAt && deps.now() - new Date(last.quickRunAt).getTime() < QUICK_MIN_INTERVAL_MS) {
            notDue.push(id);
            continue;
          }
        }
        await runProvider(id, { quick: true });
        ran.push(id);
      } catch (err) {
        ok = false;
        deps.log.error(`[publish-monitor] quick check of ${id} failed: ${(err && err.message) || err}`);
      }
    }
    return { ok, ran, notDue };
  })();
  try {
    return await quickRunning;
  } catch (err) {
    deps.log.error(`[publish-monitor] quick checks failed: ${(err && err.message) || err}`);
    return { ok: false, ran: [], notDue: [] };
  } finally {
    quickRunning = null;
  }
}

/**
 * Registers the daily run (05:10 UTC) and the 10 minute quick checks on
 * node-cron. Returns { daily, quick } (the cron tasks).
 */
function scheduleMonitor(cron) {
  const daily = cron.schedule(MONITOR_SCHEDULE, () => {
    runAll().catch((e) => console.error('[publish-monitor] cron error:', e && e.message));
  }, { timezone: 'Etc/UTC' });
  const quick = cron.schedule(QUICK_SCHEDULE, () => {
    runQuickChecks().catch((e) => console.error('[publish-monitor] quick cron error:', e && e.message));
  }, { timezone: 'Etc/UTC' });
  return { daily, quick };
}

// ─── admin actions ────────────────────────────────────────────────────────

function userIdOf(adminUser) {
  const raw = adminUser && (adminUser.userId || adminUser._id);
  return raw && mongoose.Types.ObjectId.isValid(String(raw)) ? new mongoose.Types.ObjectId(String(raw)) : null;
}

/**
 * Marks one reason acknowledged and resolves its alert. Returns
 * { provider: ProviderView, reason, alreadyAcknowledged } or throws
 * MonitorError 404 when the reason is not there.
 */
async function acknowledge(provider, reasonId, adminUser) {
  if (!watch.watchFor(provider)) throw new MonitorError(404, 'PROVIDER_NOT_FOUND', 'This provider is not monitored.');
  const id = String(reasonId || '');
  const Status = models.Status();
  const at = new Date(deps.now());
  let doc = await Status.findOneAndUpdate(
    { provider, reasons: { $elemMatch: { id, acknowledgedAt: null } } },
    { $set: { 'reasons.$.acknowledgedAt': at, 'reasons.$.acknowledgedBy': userIdOf(adminUser) }, $inc: { rev: 1 } },
    { new: true },
  ).lean();
  let alreadyAcknowledged = false;
  if (!doc) {
    doc = await Status.findOne({ provider, 'reasons.id': id }).lean();
    if (!doc) throw new MonitorError(404, 'REASON_NOT_FOUND', 'This reason is no longer on the list. Refresh the page.');
    alreadyAcknowledged = true;
  }
  const level = computeLevel(doc.reasons);
  if (level !== doc.level) {
    // Only on the row this acknowledgement wrote: a later writer computed
    // its own level from reasons that already hold the acknowledgement.
    await Status.updateOne({ provider, rev: typeof doc.rev === 'number' ? doc.rev : { $exists: false } }, { $set: { level } });
    doc.level = level;
  }
  try {
    await alerts().resolve(alertKey(provider, id));
  } catch (err) {
    deps.log.error(`[publish-monitor] resolve on acknowledge failed (non-fatal): ${err && err.message}`);
  }
  return { provider: statusView(provider, doc), reason: reasonView(doc.reasons.find((r) => r.id === id)), alreadyAcknowledged };
}

/**
 * Stores an admin-verified WordPress version (versions.verifiedOverride).
 * Release reasons it covers go away and their alerts resolve. Returns
 * { before, after, verified, provider: ProviderView }. The model has no
 * "verified by" field, so `adminUser` is recorded by the controller's
 * AdminAuditLog row, not here.
 */
async function markVerified(provider, version, adminUser) { // eslint-disable-line no-unused-vars
  if (provider !== 'wordpress') {
    throw new MonitorError(400, 'VERIFY_NOT_SUPPORTED', 'Only a WordPress version can be marked as verified.');
  }
  const v = String(version || '').trim();
  if (!versions.majorMinor(v)) throw new MonitorError(400, 'INVALID_VERSION', 'Enter a WordPress version like 7.3 or 7.3.1.');
  const prev = await models.Status().findOne({ provider }, { versions: 1 }).lean();
  const before = (prev && prev.versions && prev.versions.verifiedOverride) || null;
  const effective = versions.higherVersion(v, watch.versionsFor('wordpress').verified);
  const out = await writeReasons(
    provider,
    (latest) => ({ reasons: latest.filter((r) => !releaseCovered(r, effective)) }),
    { 'versions.verifiedOverride': v, 'versions.verified': effective },
  );
  await syncAlerts(provider, out.prevReasons, out.reasons);
  return { before, after: v, verified: effective, provider: statusView(provider, out.doc) };
}

// ─── reads for the admin page ─────────────────────────────────────────────

function reasonView(r) {
  if (!r) return null;
  return {
    id: r.id,
    severity: r.severity,
    title: r.title,
    detail: r.detail || null,
    url: r.url || null,
    firstSeenAt: r.firstSeenAt || null,
    lastSeenAt: r.lastSeenAt || null,
    acknowledged: !!r.acknowledgedAt,
    acknowledgedAt: r.acknowledgedAt || null,
    acknowledgedBy: r.acknowledgedBy ? String(r.acknowledgedBy) : null,
  };
}

function sortReasons(list) {
  return list.slice().sort((a, b) => {
    if (!!a.acknowledgedAt !== !!b.acknowledgedAt) return a.acknowledgedAt ? 1 : -1;
    const s = (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0);
    if (s) return s;
    return new Date(b.lastSeenAt || 0).getTime() - new Date(a.lastSeenAt || 0).getTime();
  });
}

function statusPageView(cfg, sp) {
  if (!sp || (!sp.checkedAt && !sp.attemptedAt)) {
    return { indicator: null, description: null, checkedAt: null, url: cfg ? cfg.statusPageDefault : null, ok: null, attemptedAt: null };
  }
  return {
    indicator: sp.indicator || null,
    description: sp.description || null,
    checkedAt: sp.checkedAt || null,
    url: sp.url || (cfg ? cfg.statusPageDefault : null),
    ok: typeof sp.ok === 'boolean' ? sp.ok : null,
    attemptedAt: sp.attemptedAt || null,
  };
}

/** The provider part of the overview, without the connection counts. */
function statusView(id, doc) {
  const cfg = watch.watchFor(id);
  const d = doc || {};
  const v = d.versions || {};
  const stored = versions.readStoredSpec(d.specHash, d.specHashes);
  return {
    id,
    provider: id,
    name: cfg ? cfg.name : id,
    // The API we call, as the adapter names it (shown next to the pinned version).
    meta: { apiLabel: (cfg && cfg.meta.apiLabel) || null, apiVersion: (cfg && cfg.meta.apiVersion) || null },
    level: d.level || 'ok',
    neverRun: !d.lastRunAt,
    reasons: sortReasons(d.reasons || []).map(reasonView),
    versions: {
      pinned: v.pinned || (cfg && cfg.pinned) || null,
      verified: v.verified || (cfg && cfg.verified) || null,
      verifiedOverride: v.verifiedOverride || null,
      latest: v.latest || null,
      latestReleasedAt: v.latestReleasedAt || null,
      supportEndsAt: v.supportEndsAt || null,
      supported: v.supported === undefined ? null : v.supported,
      filesPinned: v.filesPinned || (cfg && cfg.filesVersion) || null,
      filesSupportEndsAt: v.filesSupportEndsAt || null,
      filesSupported: v.filesSupported === undefined ? null : v.filesSupported,
    },
    feeds: (d.feeds || []).map((f) => ({
      url: f.url,
      lastEntryAt: f.lastEntryAt || null,
      checkedAt: f.checkedAt || null,
      ok: f.ok === undefined ? null : f.ok,
      flaggedCount: (f.recent || []).filter((e) => e.flagged).length,
      recent: (f.recent || []).map((e) => ({
        title: e.title, url: e.url || null, at: e.at || null, flagged: !!e.flagged, severity: e.severity || null, matched: e.matched || [],
      })),
    })),
    statusPage: statusPageView(cfg, d.statusPage),
    specHash: stored ? stored.all : null,
    apiPaths: cfg ? cfg.apiPaths : [],
    traffic: d.traffic || { publishes24h: 0, failures24h: 0, byCode: {}, orgsFailing24h: 0 },
    lastRunAt: d.lastRunAt || null,
    lastRunOk: d.lastRunOk === undefined ? null : d.lastRunOk,
    lastRunError: d.lastRunError || null,
    // The last 10 minute check (status page, connections). Before the first
    // full run (neverRun) the level comes from these checks only.
    quickRunAt: d.quickRunAt || null,
  };
}

/** Connection counts per provider: { total, byStatus, byHealth }. */
async function connectionCounts() {
  const rows = await models.Connection().aggregate([
    { $group: { _id: { p: '$provider', s: '$status', h: '$health.status' }, n: { $sum: 1 } } },
  ]);
  const out = {};
  for (const id of watch.PROVIDER_IDS) {
    out[id] = { total: 0, byStatus: { connected: 0, needs_reconnect: 0, error: 0 }, byHealth: { ok: 0, warning: 0, error: 0, unknown: 0 } };
  }
  for (const r of rows) {
    const c = out[r._id.p];
    if (!c) continue;
    c.total += r.n;
    const s = r._id.s || 'connected';
    c.byStatus[s] = (c.byStatus[s] || 0) + r.n;
    const h = r._id.h || 'unknown';
    c.byHealth[h] = (c.byHealth[h] || 0) + r.n;
  }
  return out;
}

/**
 * WordPress site versions (major.minor) across connections, newest first:
 * [{ version, count, aboveVerified }]. Only WordPress sites report a version.
 */
async function siteVersions(verified) {
  const rows = await models.Connection().aggregate([
    { $match: { provider: 'wordpress' } },
    { $group: { _id: '$detected.platformVersion', n: { $sum: 1 } } },
  ]);
  const buckets = new Map();
  for (const r of rows) {
    const mm = versions.majorMinor(r._id);
    const key = mm ? mm.join('.') : 'unknown';
    buckets.set(key, (buckets.get(key) || 0) + r.n);
  }
  return [...buckets.entries()]
    .map(([version, count]) => ({ version, count, aboveVerified: version !== 'unknown' && versions.compareMajorMinor(version, verified) === 1 }))
    .sort((a, b) => {
      if (a.version === 'unknown') return 1;
      if (b.version === 'unknown') return -1;
      return -versions.compareMajorMinor(a.version, b.version);
    });
}

/**
 * Everything the admin Publishing page shows. Per provider: the status view,
 * `connections` and `siteVersions` ([] for providers whose sites report no
 * version). Top level: `lastRunAt` (the newest provider run), `lastRunOk`
 * (false when the last run of any provider did not complete, null before
 * the first run) and `running` (a full run on any replica).
 */
async function overview() {
  const [rows, counts] = await Promise.all([
    models.Status().find({}).lean(),
    connectionCounts(),
  ]);
  const byId = new Map(rows.map((r) => [r.provider, r]));
  const providers = [];
  for (const id of watch.PROVIDER_IDS) {
    const view = statusView(id, byId.get(id));
    view.connections = counts[id];
    view.siteVersions = id === 'wordpress' ? await siteVersions(view.versions.verified) : [];
    providers.push(view);
  }
  const ran = providers.filter((p) => p.lastRunAt);
  const lastRunAt = ran.reduce((m, p) => (!m || new Date(p.lastRunAt).getTime() > new Date(m).getTime() ? p.lastRunAt : m), null);
  return {
    providers,
    lastRunAt,
    lastRunOk: ran.length ? ran.every((p) => p.lastRunOk !== false) : null,
    running: isRunning() || markerFresh(rows, deps.now()),
    schedule: `${MONITOR_SCHEDULE} UTC`,
    generatedAt: new Date(deps.now()),
  };
}

function clampLimit(limit, fallback, max) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), max);
}

/** Distinct valid ObjectId strings of `field` across `rows`. */
function idsOf(rows, field) {
  return [...new Set(rows.map((r) => (r[field] ? String(r[field]) : '')).filter((x) => mongoose.Types.ObjectId.isValid(x)))];
}

/**
 * The newest failed jobs, optionally for one provider, as
 * { id, provider, code, message, organizationName, workspaceNumber, at }.
 * Names and numbers come from one $in read each; a deleted organization or
 * workspace reads null. No secrets in jobs.
 */
async function recentFailures({ provider, limit } = {}) {
  const filter = { state: 'failed' };
  if (provider) filter.provider = provider;
  const rows = await models.Job().find(filter)
    .sort({ finishedAt: -1, _id: -1 })
    .limit(clampLimit(limit, 50, 100))
    .select('provider organizationId workspaceId error finishedAt updatedAt createdAt')
    .lean();
  const orgIds = idsOf(rows, 'organizationId');
  const wsIds = idsOf(rows, 'workspaceId');
  const [orgs, workspaces] = await Promise.all([
    orgIds.length ? models.Organization().find({ _id: { $in: orgIds } }).select('name').lean() : [],
    wsIds.length ? models.Workspace().find({ _id: { $in: wsIds } }).select('workspaceNumber').lean() : [],
  ]);
  const orgName = new Map(orgs.map((o) => [String(o._id), o.name || null]));
  const wsNumber = new Map(workspaces.map((w) => [String(w._id), typeof w.workspaceNumber === 'number' ? w.workspaceNumber : null]));
  return rows.map((j) => ({
    id: String(j._id),
    provider: j.provider,
    code: (j.error && j.error.code) || null,
    message: (j.error && j.error.message) || null,
    organizationName: orgName.get(String(j.organizationId)) || null,
    workspaceNumber: wsNumber.has(String(j.workspaceId)) ? wsNumber.get(String(j.workspaceId)) : null,
    at: j.finishedAt || j.updatedAt || j.createdAt || null,
  }));
}

/** Live traffic signals for one provider, newest first. */
async function listSignals(provider, { limit } = {}) {
  const rows = await models.Signal().find({ provider })
    .sort({ lastSeenAt: -1 })
    .limit(clampLimit(limit, 100, 200))
    .lean();
  return rows.map((s) => ({
    id: String(s._id),
    kind: s.kind,
    value: s.value || '',
    endpoint: s.endpoint || '',
    count: s.count || 0,
    firstSeenAt: s.firstSeenAt || null,
    lastSeenAt: s.lastSeenAt || null,
  }));
}

/**
 * The status page incident for a customer banner, or null. A read older
 * than statusPages.STATUS_STALE_MS shows nothing (statusPages.bannerFor).
 */
async function incidentFor(provider) {
  try {
    const row = await models.Status().findOne({ provider }, { statusPage: 1 }).lean();
    return statusPages.bannerFor(row && row.statusPage, deps.now());
  } catch {
    return null;
  }
}

module.exports = {
  runAll,
  runQuickChecks,
  runProvider,
  computeLevel,
  acknowledge,
  markVerified,
  overview,
  recentFailures,
  listSignals,
  incidentFor,
  isRunning,
  isRunningAnywhere,
  scheduleMonitor,
  alertKey,
  MonitorError,
  MONITOR_SCHEDULE,
  QUICK_SCHEDULE,
  MIN_RUN_INTERVAL_MS,
  QUICK_MIN_INTERVAL_MS,
  EVENT_REASON_DAYS,
  RUN_MARKER_TTL_MS,
  SPIKE_CODES,
  MAX_FEED_REASONS_PER_RUN,
  BLIND_MIN_RUNS,
  __setTestDeps,
  __resetTestDeps,
  _internals: { mergeReasons, keepFor, writeReasons, monitorFetch, signalReason, trafficPart, connectionsPart, statusView, escalatedId, claimRun },
};
