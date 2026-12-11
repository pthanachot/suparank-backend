/**
 * Customer facing connection health (pub/SPEC.md D15) and the remote status
 * sync of sent posts (D16).
 *
 * checkConnection(conn) runs the adapter's cheap read-only healthCheck
 * through the adapter context (token refresh, one retry), then:
 *   - ok: health ok, failures reset. A connection that needed a reconnect
 *     and works again is connected again. Recovery is silent.
 *   - the sign-in is refused: the adapter context already flipped the
 *     connection to needs_reconnect (only while the refused credential is
 *     the stored one) and told the managers once.
 *   - anything else counts as a failure; the second one in a row turns
 *     health to 'error' and tells the managers once (an atomic flip, so two
 *     replicas never notify twice). Rate limits and our own configuration
 *     problems are not the site's fault and do not count.
 * The connection `status` stays 'connected' on health errors, so a site
 * that was down for a while can still be published to (the job retries).
 * What a check stores is conditional on the credential it used still being
 * the stored one: a reconnect made during the check is never marked by it.
 *
 * runHealthChecks() is the 6-hourly cron; syncRemoteStatuses() the daily
 * one. Both are sequential with a small concurrency cap and never throw.
 * Every replica runs them: a connection is claimed before it is checked,
 * and the sync's record writes are compare-and-set (applyRemoteStatus).
 */

const mongoose = require('mongoose');
const PublishConnection = require('../../models/PublishConnection');
const PublishRecord = require('../../models/PublishRecord');
const Workspace = require('../../models/Workspace');
const Organization = require('../../models/Organization');
const OrgMember = require('../../models/OrgMember');
const WorkspaceMember = require('../../models/WorkspaceMember');
const Permission = require('../../models/Permission');
const notificationService = require('../notificationService');
const registry = require('./providers');
const { PublishError, CODES, isPublishError, userMessage, scrubSecrets, INTERNAL_MESSAGE } = require('./errors');

const FAILURES_BEFORE_ERROR = 2;
const CHECK_CONCURRENCY = 4;
// The cron runs every 6 h; a connection someone tested in the last 5 h is skipped.
const RECHECK_AFTER_MS = 5 * 60 * 60 * 1000;
const SYNC_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;
const MAX_MESSAGE_CHARS = 300;
// Codes that say nothing about the customer's site.
const NOT_THE_SITE = new Set([CODES.NOT_CONFIGURED, CODES.RATE_LIMITED]);
const DEFAULT_MANAGER_ROLES = ['owner', 'admin'];

const defaultDeps = { now: () => Date.now() };
let deps = { ...defaultDeps };

function connectionService() {
  return require('./connectionService');
}

function cleanMessage(msg) {
  return scrubSecrets(String(msg || '')).replace(/\s+/g, ' ').trim().slice(0, MAX_MESSAGE_CHARS) || null;
}

// ─── who hears about it ───────────────────────────────────────────────────

/**
 * User ids of the workspace's managers: the roles the Permission grid lets
 * do publish:manage (owner and admin). Org-wide members use their org role,
 * 'assigned' members their role in this workspace.
 */
async function workspaceManagerIds(workspace) {
  if (!workspace) return [];
  let roles = await Permission.find({ resource: 'publish', action: 'manage', allowed: true }).distinct('role').catch(() => []);
  if (!roles || !roles.length) roles = DEFAULT_MANAGER_ROLES;
  const allowed = new Set(roles);
  const ids = new Map();
  const add = (id) => { if (id) ids.set(String(id), id); };

  if (!workspace.organizationId) {
    if (allowed.has('owner')) add(workspace.userId);
    return [...ids.values()];
  }
  const org = await Organization.findById(workspace.organizationId).select('ownerId').lean();
  if (org && allowed.has('owner')) add(org.ownerId);
  const members = await OrgMember.find({ organizationId: workspace.organizationId, status: 'active', locked: { $ne: true } })
    .select('userId role accessScope').lean();
  const assigned = members.filter((m) => m.accessScope === 'assigned');
  const wsRoles = new Map();
  if (assigned.length) {
    const rows = await WorkspaceMember.find({
      // wl-fix MEM-10: only grants written by the workspace's current org count.
      workspaceId: workspace._id, organizationId: workspace.organizationId, userId: { $in: assigned.map((m) => m.userId) }, status: 'active', locked: { $ne: true },
    }).select('userId role').lean();
    for (const r of rows) wsRoles.set(String(r.userId), r.role);
  }
  for (const m of members) {
    const role = m.accessScope === 'assigned' ? wsRoles.get(String(m.userId)) : m.role;
    if (role && allowed.has(role)) add(m.userId);
  }
  return [...ids.values()];
}

/** What went wrong in the last two checks, by the code of the last one. */
function brokenBody(code) {
  if (code === CODES.SITE_UNREACHABLE) return 'We could not reach this site in the last two checks. Open Connections to test it.';
  if (code === CODES.BLOCKED) {
    return 'The site blocked our last two checks. A firewall or security plugin may be in the way. Open Connections to test it.';
  }
  return 'The site answered with an error in the last two checks. Open Connections to test it.';
}

/**
 * One in-app notice to the workspace managers that a connection broke.
 * kind: 'reconnect' (sign-in refused) or 'error' (failed twice in a row,
 * `code` of the last failure). Never throws.
 */
async function notifyConnectionBroken(conn, { kind = 'error', code = null } = {}) {
  try {
    const workspace = await Workspace.findById(conn.workspaceId).select('workspaceNumber organizationId userId').lean();
    if (!workspace) return 0;
    const ids = await workspaceManagerIds(workspace);
    const name = conn.name || registry.providerName(conn.provider);
    const platform = registry.providerName(conn.provider);
    const title = kind === 'reconnect' ? `Reconnect ${name}` : `${name} has a connection problem`;
    const body = kind === 'reconnect'
      ? `${platform} no longer accepts the saved sign-in. Connect the site again to keep publishing.`
      : brokenBody(code);
    const link = `/workspace/${workspace.workspaceNumber}/publish/connections`;
    for (const userId of ids) {
      await notificationService.emit({ userId, type: 'publish.connection_broken', title, body, link });
    }
    return ids.length;
  } catch (err) {
    console.error(`[publish] connection notice failed: ${scrubSecrets(err && err.message)}`);
    return 0;
  }
}

// ─── one check ────────────────────────────────────────────────────────────

async function loadForCheck(input) {
  if (input && input._id && typeof input.credentials === 'string') return input;
  const id = input && input._id ? input._id : input;
  if (!mongoose.Types.ObjectId.isValid(String(id))) return null;
  return PublishConnection.findById(id).select('+credentials').lean();
}

/**
 * The adapter's answer (or failure) as { ok, warn, code, message, detected,
 * account, sealed }. `sealed` is the credential blob the check ended with
 * (a token refreshed during the check replaces the one it started with).
 */
async function probe(conn) {
  let ctx = null;
  const out = await probeWith(conn, (c) => { ctx = c; });
  return { ...out, sealed: ctx && typeof ctx.sealed === 'string' ? ctx.sealed : conn.credentials };
}

async function probeWith(conn, keepCtx) {
  const adapter = registry.getAdapter(conn.provider);
  if (!adapter || typeof adapter.healthCheck !== 'function') {
    return { ok: false, code: CODES.NOT_CONFIGURED, message: userMessage(CODES.NOT_CONFIGURED) };
  }
  try {
    const ctx = await connectionService().adapterContext(conn, { adapter });
    keepCtx(ctx);
    const res = await ctx.run(async (c, cx) => {
      const r = await adapter.healthCheck(c, cx);
      // A refused sign-in reported as a value takes the same refresh, retry
      // and reconnect path as a thrown one.
      if (r && r.ok === false && r.code === CODES.AUTH_FAILED) {
        throw new PublishError(CODES.AUTH_FAILED, r.message || undefined, { provider: conn.provider });
      }
      return r;
    });
    if (res && res.ok === false) {
      const code = typeof res.code === 'string' && res.code ? res.code : CODES.UNEXPECTED_RESPONSE;
      return { ok: false, code, message: cleanMessage(res.message) || userMessage(code, conn.provider) };
    }
    return {
      ok: true,
      warn: !!(res && res.code),
      code: res && res.code ? String(res.code) : null,
      message: res && res.code ? cleanMessage(res.message) : null,
      detected: res && res.detected && typeof res.detected === 'object' ? res.detected : null,
      account: res && res.account && typeof res.account === 'object' ? res.account : null,
      // Shopify reports the app's current scopes (write_files added later turns image import on).
      scopes: res && Array.isArray(res.scopes) ? res.scopes.filter((s) => s != null).map(String).slice(0, 50) : null,
    };
  } catch (err) {
    if (isPublishError(err)) return { ok: false, code: err.code, message: cleanMessage(err.message) || userMessage(err.code, conn.provider) };
    console.error(`[publish] health check of a ${conn.provider} connection failed: ${scrubSecrets(err && err.message)}`);
    return { ok: false, code: CODES.UPSTREAM, message: INTERNAL_MESSAGE };
  }
}

/**
 * Checks one connection now and stores what it found (D15).
 * `input`: a connection id or a lean connection (with +credentials).
 * "Test connection" checks a connection that needs a reconnect too; the
 * cron skips those (runHealthChecks), so repeated refused sign-ins never
 * trip a site's login lockout.
 * Resolves { ok, code, message, checkedAt }. Never throws.
 */
async function checkConnection(input) {
  const checkedAt = new Date(deps.now());
  let conn;
  try {
    conn = await loadForCheck(input);
  } catch {
    conn = null;
  }
  if (!conn) return { ok: false, code: CODES.NOT_FOUND, message: 'This connection was not found.', checkedAt };
  const out = await probe(conn);
  try {
    await record(conn, out, checkedAt);
  } catch (err) {
    console.error(`[publish] saving a health check failed: ${scrubSecrets(err && err.message)}`);
  }
  return { ok: out.ok, code: out.code || null, message: out.message || null, checkedAt };
}

async function record(conn, out, at) {
  // A check speaks for the credential it used. A reconnect stored meanwhile
  // (new credential, health reset) is never marked by the old one's result.
  const used = out.sealed === undefined ? conn.credentials : out.sealed;
  const same = { _id: conn._id, credentials: used == null ? null : used };
  if (out.ok) {
    const $set = {
      health: {
        status: out.warn ? 'warning' : 'ok', checkedAt: at, lastOkAt: at, consecutiveFailures: 0, code: out.code, message: out.message,
      },
    };
    if (out.detected) $set.detected = { ...(conn.detected || {}), ...out.detected };
    if (out.account && typeof out.account.label === 'string') $set['account.label'] = out.account.label.slice(0, 200);
    if (out.scopes && out.scopes.length) $set.scopes = out.scopes;
    if (conn.status !== 'connected') {
      // The stored sign-in works again (for example a firewall stopped
      // refusing it): connected again, silently.
      Object.assign($set, { status: 'connected', statusReason: null, needsReconnectAt: null });
    }
    await PublishConnection.updateOne(same, { $set });
    return;
  }
  if (NOT_THE_SITE.has(out.code)) {
    await PublishConnection.updateOne(same, { $set: { 'health.checkedAt': at } });
    return;
  }
  const after = await PublishConnection.findOneAndUpdate(
    same,
    {
      $inc: { 'health.consecutiveFailures': 1 },
      $set: { 'health.checkedAt': at, 'health.code': out.code, 'health.message': out.message },
    },
    { new: true },
  ).lean();
  if (!after) return;
  const failures = (after.health && after.health.consecutiveFailures) || 0;
  if (out.code === CODES.AUTH_FAILED || failures >= FAILURES_BEFORE_ERROR) {
    // Flip once: only the update that changes the status tells anyone.
    const flipped = await PublishConnection.updateOne(
      { ...same, 'health.status': { $ne: 'error' } },
      { $set: { 'health.status': 'error' } },
    );
    // A refused sign-in was announced by the reconnect flip already.
    if (flipped.modifiedCount && out.code !== CODES.AUTH_FAILED) await notifyConnectionBroken(after, { kind: 'error', code: out.code });
  }
}

// ─── crons ────────────────────────────────────────────────────────────────

async function eachLimited(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i];
      i += 1;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/**
 * Every replica runs the cron at the same minute: a connection is checked by
 * the one run that claims it (stamps health.checkedAt while it is still due),
 * so one failed round counts as one failure (D15) and the site is asked once.
 */
async function claimForCheck(id, cutoff) {
  try {
    const r = await PublishConnection.updateOne(
      { _id: id, status: { $ne: 'needs_reconnect' }, $or: [{ 'health.checkedAt': null }, { 'health.checkedAt': { $lt: cutoff } }] },
      { $set: { 'health.checkedAt': new Date(deps.now()) } },
    );
    return r.matchedCount > 0;
  } catch (err) {
    console.error(`[publish] claiming a health check failed: ${scrubSecrets(err && err.message)}`);
    return false;
  }
}

/**
 * The 6-hourly cron: every connection not flagged for a reconnect and not
 * checked in the last 5 hours, least recently checked first.
 * Resolves { checked, ok, failed }. Never throws.
 */
async function runHealthChecks({ limit = 200 } = {}) {
  const totals = { checked: 0, ok: 0, failed: 0 };
  try {
    const cutoff = new Date(deps.now() - RECHECK_AFTER_MS);
    const due = await PublishConnection.find({
      status: { $ne: 'needs_reconnect' },
      $or: [{ 'health.checkedAt': null }, { 'health.checkedAt': { $lt: cutoff } }],
    }).sort({ 'health.checkedAt': 1, _id: 1 }).limit(Math.max(1, Math.min(Number(limit) || 200, 2000))).select('_id').lean();
    await eachLimited(due, CHECK_CONCURRENCY, async (row) => {
      if (!(await claimForCheck(row._id, cutoff))) return;
      const res = await checkConnection(row._id);
      totals.checked += 1;
      if (res.ok) totals.ok += 1; else totals.failed += 1;
    });
  } catch (err) {
    console.error(`[publish] health checks failed: ${scrubSecrets(err && err.message)}`);
  }
  return totals;
}

/**
 * The daily cron (D16): records still a remote draft or scheduled, sent in
 * the last 60 days, are checked; a post the client published in their CMS
 * gets its live URL recorded (publishService.recordLive, trackUrl from the
 * record's last send). Resolves { checked, live, missing, failed }.
 */
async function syncRemoteStatuses({ limit = 300 } = {}) {
  const totals = { checked: 0, live: 0, missing: 0, failed: 0 };
  try {
    const cutoff = new Date(deps.now() - SYNC_MAX_AGE_MS);
    const records = await PublishRecord.find({
      remoteStatus: { $in: ['draft', 'scheduled'] },
      remoteId: { $nin: [null, ''] },
      connectionDeleted: { $ne: true },
      $or: [{ lastSentAt: { $gte: cutoff } }, { lastSentAt: null, createdAt: { $gte: cutoff } }],
    }).sort({ lastSentAt: 1, _id: 1 }).limit(Math.max(1, Math.min(Number(limit) || 300, 2000))).lean();

    const byConnection = new Map();
    for (const r of records) {
      const key = String(r.connectionId);
      if (!byConnection.has(key)) byConnection.set(key, []);
      byConnection.get(key).push(r);
    }
    const publishService = require('./publishService');
    for (const [connectionId, list] of byConnection) {
      const conn = await PublishConnection.findById(connectionId).select('+credentials').lean();
      if (!conn || conn.status === 'needs_reconnect') continue;
      const adapter = registry.getAdapter(conn.provider);
      if (!adapter || typeof adapter.getStatus !== 'function') continue;
      let ctx;
      try {
        ctx = await connectionService().adapterContext(conn, { adapter });
      } catch {
        totals.failed += list.length;
        continue;
      }
      for (const rec of list) {
        try {
          const status = await ctx.run((c, cx) => adapter.getStatus(c, rec.remoteId, cx));
          totals.checked += 1;
          const outcome = await publishService.applyRemoteStatus(rec, conn, status);
          if (outcome === 'live') totals.live += 1;
          if (outcome === 'missing') totals.missing += 1;
        } catch (err) {
          totals.failed += 1;
          // A refused sign-in flagged the connection: stop asking this site.
          if (isPublishError(err) && err.code === CODES.AUTH_FAILED) break;
        }
      }
    }
  } catch (err) {
    console.error(`[publish] remote status sync failed: ${scrubSecrets(err && err.message)}`);
  }
  return totals;
}

function __setTestDeps(overrides = {}) { deps = { ...deps, ...overrides }; }
function __resetTestDeps() { deps = { ...defaultDeps }; }

module.exports = {
  checkConnection,
  runHealthChecks,
  syncRemoteStatuses,
  notifyConnectionBroken,
  workspaceManagerIds,
  FAILURES_BEFORE_ERROR,
  RECHECK_AFTER_MS,
  SYNC_MAX_AGE_MS,
  __setTestDeps,
  __resetTestDeps,
};
