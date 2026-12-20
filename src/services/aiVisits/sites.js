/**
 * AI Visits: tracked websites (aiv/SPEC.md sections 2 D3/D7 and 6).
 *
 *   normalizeHost(raw)                 user input (URL or host) -> bare host, or an error
 *   normalizeExtraHosts(list, host)    the same for the extra hosts list (max 10, deduped)
 *   siteStatus(site, now)              paused | waiting | live | quiet
 *   toSiteDto(site, { canManage })     the AiVisitSite shape of FE lib/types.ts
 *   listSites(workspace, opts)         SitesResponse
 *   createSite(...)                    plan limit per ORG under orgLock
 *   overLimitSiteIds(orgId, maxSites)  sites past the plan limit (downgrade, workspace move)
 *   updateSite / deleteSite / rotateSecret
 *
 * Plan limit (review C15, V2-3): maxAiVisitSites counts the org's sites in
 * workspaces that exist and are not locked. When the org has more (a
 * downgrade, a workspace move), the oldest are kept and the rest are over the
 * limit, as is every site of a workspace a downgrade locked or a failed purge
 * deleted (such a site never takes a slot from a live one). The ingest treats
 * an over-limit site as paused (keys.contextFor) and the DTO says
 * overPlanLimit: true.
 *
 * A tracked site is its own row (AiVisitSite), not a Site (D4). Keys come
 * from services/aiVisits/keys.js (lane A): the server key is shown once at
 * create and rotate, and managers can open the sealed copy later (install).
 *
 * Errors are AivError { status, code, message, extra }: the controller turns
 * them into { error, code, ...extra }.
 */

const net = require('net');
const AiVisitSite = require('../../models/AiVisitSite');
const AiVisitDay = require('../../models/AiVisitDay');
const AiVisitPage = require('../../models/AiVisitPage');
const Workspace = require('../../models/Workspace');
const tierService = require('../tierService');
const domainService = require('../domainService');
const { withLock, LockBusyError } = require('../orgLock');
const { isBlockedHostname } = require('../ssrfGuard');

const MAX_EXTRA_HOSTS = 10;
const LABEL_MAX = 100;
const HOST_MAX = 253;
const RAW_HOST_MAX = 2048;
const LIVE_WINDOW_MS = 48 * 60 * 60 * 1000;
// Schema defaults of TierConfig (the Free values) when a tier row predates the fields.
const DEFAULT_MAX_SITES = 1;
const DEFAULT_DAILY_CAP = 2000;
const DEFAULT_PLATFORM_HOSTS = 'app.suparank.ai,suparank.ai,www.suparank.ai';
const DEFAULT_FALLBACK_ORIGIN = 'wl.suparank.ai';

// Labels of a-z 0-9 and hyphens, at least two labels, an alphabetic TLD of
// 2+ chars or a punycode TLD (the domainService FQDN rule).
const FQDN = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

class AivError extends Error {
  constructor(status, code, message, extra = null) {
    super(message);
    this.name = 'AivError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/**
 * A lane module of services/aiVisits (keys, catalog, aggregator, snippets).
 * A module that is not built yet answers 503 AIV_NOT_READY instead of
 * crashing the route file at load time.
 */
function aivModule(name) {
  try {
    return require(`./${name}`);
  } catch (err) {
    // Only the module itself missing (not one of its own requires).
    if (err && err.code === 'MODULE_NOT_FOUND' && String(err.message || '').startsWith(`Cannot find module './${name}'`)) {
      throw new AivError(503, 'AIV_NOT_READY', 'AI Visits is not ready yet. Try again in a few minutes.');
    }
    throw err;
  }
}

/** Run fn(module) when the optional module exists (best effort, never throws). */
function tryModule(name, fn) {
  let mod = null;
  try {
    mod = require(`./${name}`);
  } catch {
    return;
  }
  try {
    fn(mod);
  } catch (err) {
    console.error(`[aiVisits] ${name} call failed:`, err.message);
  }
}

const iso = (d) => (d ? new Date(d).toISOString() : null);

// ─── hosts ────────────────────────────────────────────────────────────────

function platformHosts() {
  const raw = process.env.PLATFORM_HOSTS || DEFAULT_PLATFORM_HOSTS;
  const hosts = raw.split(',').map((h) => h.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean);
  const fallback = (process.env.CF_FALLBACK_ORIGIN || DEFAULT_FALLBACK_ORIGIN).trim().toLowerCase().replace(/\.$/, '');
  if (fallback) hosts.push(fallback);
  try {
    const { appUrl } = require('../../config/appUrl');
    const appHost = new URL(appUrl()).hostname.toLowerCase();
    if (appHost) hosts.push(appHost);
  } catch { /* no app URL configured */ }
  return [...new Set(hosts.map((h) => h.replace(/^www\./, '')))];
}

function isPlatformHost(host) {
  return platformHosts().some((p) => host === p || host.endsWith(`.${p}`));
}

/**
 * Normalize a website address typed by a user: a URL or a bare host. Lower
 * case, no scheme, credentials, path, port or "www.", IDN as punycode.
 * @returns {{ ok: true, host: string } | { ok: false, error: string }}
 */
function normalizeHost(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'Enter the website address, for example example.com.' };
  }
  const trimmed = raw.trim();
  if (trimmed.length > RAW_HOST_MAX || /[\s,]/.test(trimmed)) {
    return { ok: false, error: 'Enter one website address, for example example.com.' };
  }
  let host = domainService.normalizeHostInput(trimmed);
  host = host.replace(/^www\./, '');
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (net.isIP(bare) || /^[\d.]+$/.test(bare) || bare.includes(':')) {
    return { ok: false, error: 'Use the domain name of the website, not an IP address.' };
  }
  if (!host || host.length > HOST_MAX || !FQDN.test(host)) {
    return { ok: false, error: 'Enter a valid website address, for example example.com.' };
  }
  if (isBlockedHostname(host) || host.endsWith('.localhost')) {
    return { ok: false, error: 'This address is not on the public internet. Enter the live website address.' };
  }
  if (isPlatformHost(host)) {
    return { ok: false, error: 'This address belongs to the platform. Enter your own website address.' };
  }
  return { ok: true, host };
}

/**
 * The extra hosts list of a site (staging or other domains of the same site):
 * every entry normalized like the main host, duplicates and the main host
 * itself removed, at most MAX_EXTRA_HOSTS.
 * @returns {{ ok: true, hosts: string[] } | { ok: false, error: string }}
 */
function normalizeExtraHosts(list, mainHost) {
  if (!Array.isArray(list)) return { ok: false, error: 'Extra hosts must be a list of website addresses.' };
  if (list.length > MAX_EXTRA_HOSTS * 3) return { ok: false, error: `You can add up to ${MAX_EXTRA_HOSTS} extra hosts.` };
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string') return { ok: false, error: 'Extra hosts must be a list of website addresses.' };
    if (!raw.trim()) continue;
    const r = normalizeHost(raw);
    if (!r.ok) return { ok: false, error: `${raw.trim().slice(0, 80)}: ${r.error}` };
    if (r.host === mainHost || out.includes(r.host)) continue;
    out.push(r.host);
  }
  if (out.length > MAX_EXTRA_HOSTS) return { ok: false, error: `You can add up to ${MAX_EXTRA_HOSTS} extra hosts.` };
  return { ok: true, hosts: out };
}

/** A label: trimmed text, at most LABEL_MAX chars, null when empty. */
function cleanLabel(raw) {
  if (raw == null) return { ok: true, label: null };
  if (typeof raw !== 'string') return { ok: false, error: 'The label must be text.' };
  // eslint-disable-next-line no-control-regex
  const label = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (label.length > LABEL_MAX) return { ok: false, error: `The label can be at most ${LABEL_MAX} characters.` };
  return { ok: true, label: label || null };
}

// ─── DTO ──────────────────────────────────────────────────────────────────

/** paused (enabled false) | waiting (no event yet) | live (event in the last 48 h) | quiet. */
function siteStatus(site, now = Date.now()) {
  if (site.enabled === false) return 'paused';
  if (!site.lastEventAt) return 'waiting';
  return now - new Date(site.lastEventAt).getTime() < LIVE_WINDOW_MS ? 'live' : 'quiet';
}

function checkDto(check) {
  if (!check || (!check.requestedAt && !check.receivedAt)) return null;
  return {
    requestedAt: iso(check.requestedAt),
    receivedAt: iso(check.receivedAt),
    source: check.source || null,
    fetchStatus: typeof check.fetchStatus === 'number' ? check.fetchStatus : null,
    fetchError: check.fetchError || null,
    tagOnPage: check.tagOnPage || null,
  };
}

function pluginDto(plugin) {
  if (!plugin || (!plugin.at && !plugin.version)) return null;
  return {
    version: plugin.version || null,
    wp: plugin.wp || null,
    php: plugin.php || null,
    cache: plugin.cache || null,
    at: iso(plugin.at),
  };
}

/**
 * The AiVisitSite of FE lib/types.ts. Keys (public key, server key hint) only
 * for managers. overPlanLimit (also read from a row that updateSite or
 * rotateSecret marked) is sent only when true.
 */
function toSiteDto(site, { canManage = false, now = Date.now(), overPlanLimit = site.overPlanLimit === true } = {}) {
  const lastBySource = {};
  for (const [source, at] of Object.entries(site.lastBySource || {})) {
    if (at && AiVisitSite.SOURCES.includes(source)) lastBySource[source] = iso(at);
  }
  const dto = {
    id: String(site._id),
    host: site.host,
    label: site.label || null,
    extraHosts: Array.isArray(site.extraHosts) ? [...site.extraHosts] : [],
    enabled: site.enabled !== false,
    createdAt: iso(site.createdAt) || iso(now),
    firstEventAt: iso(site.firstEventAt),
    lastEventAt: iso(site.lastEventAt),
    lastBotAt: iso(site.lastBotAt),
    lastRefAt: iso(site.lastRefAt),
    lastBySource,
    status: siteStatus(site, now),
    check: checkDto(site.check),
    plugin: pluginDto(site.plugin),
  };
  if (overPlanLimit) dto.overPlanLimit = true;
  if (canManage) {
    dto.publicKey = site.publicKey;
    dto.secretHint = site.secretHint || null;
  }
  return dto;
}

// The list never needs the cached audit, the recent events or key material.
const LIST_SELECT = '-access -recent -secretHash -secretSealed';

/** maxAiVisitSites / aiVisitsDailyEventCap of the org's plan (schema defaults when absent). */
async function planLimits(orgId) {
  const { tier, config } = orgId ? await tierService.getOrgTierConfig(orgId) : { tier: null, config: null };
  const cfg = config || {};
  return {
    tier,
    maxSites: cfg.maxAiVisitSites === undefined ? DEFAULT_MAX_SITES : cfg.maxAiVisitSites,
    dailyEventCap: cfg.aiVisitsDailyEventCap === undefined ? DEFAULT_DAILY_CAP : cfg.aiVisitsDailyEventCap,
  };
}

/**
 * The org's tracked sites, split by their workspace: `live` (it exists and is
 * not locked) and `idle` (a downgrade locked it, or a purge that failed half
 * way deleted it, review C44: nobody can open such a site).
 * @returns {Promise<{ live: object[], idle: object[] }>} lean rows (_id, createdAt, workspaceId)
 */
async function orgSites(orgId) {
  const rows = await AiVisitSite.find({ organizationId: orgId }).select('_id createdAt workspaceId').lean();
  const wsIds = [...new Map(rows.filter((r) => r.workspaceId).map((r) => [String(r.workspaceId), r.workspaceId])).values()];
  const open = wsIds.length ? await Workspace.find({ _id: { $in: wsIds }, locked: { $ne: true } }).distinct('_id') : [];
  const openSet = new Set(open.map(String));
  const live = [];
  const idle = [];
  for (const s of rows) (s.workspaceId && openSet.has(String(s.workspaceId)) ? live : idle).push(s);
  return { live, idle };
}

/**
 * Tracked sites of the org past its plan limit (review C15, V2-3). Same rule
 * as Sites (gscService.overPlanLimitIds, oldest kept) over the sites of live
 * workspaces: by createdAt, then by _id; the ones past maxSites are over, and
 * so is every site of a locked or deleted workspace, which never takes a
 * slot. null (unlimited) puts none over.
 * @returns {Promise<Set<string>>}
 */
async function overLimitSiteIds(orgId, maxSites) {
  const out = new Set();
  const max = maxSites == null ? NaN : Number(maxSites);
  if (!orgId || !Number.isFinite(max)) return out;
  const { live, idle } = await orgSites(orgId);
  live.sort((a, b) => {
    const t = new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
    return t || String(a._id).localeCompare(String(b._id));
  });
  live.forEach((s, i) => {
    if (i >= max) out.add(String(s._id));
  });
  for (const s of idle) out.add(String(s._id));
  return out;
}

/** Sites that count against maxAiVisitSites: the org's, in workspaces that exist and are not locked. */
async function countUsedSites(orgId) {
  return (await orgSites(orgId)).live.length;
}

/** Marks a lean row overPlanLimit (for toSiteDto) when the org is past its limit. Best effort. */
async function markOverPlanLimit(row) {
  if (!row || !row.organizationId) return row;
  try {
    const { maxSites } = await planLimits(row.organizationId);
    if ((await overLimitSiteIds(row.organizationId, maxSites)).has(String(row._id))) row.overPlanLimit = true;
  } catch (err) {
    console.error('[aiVisits] plan limit check failed:', err.message);
  }
  return row;
}

/**
 * GET /:wn/ai-visits. Managers see the org's plan limit and how many sites
 * the org tracks (in workspaces that exist and are not locked); other readers (agency
 * clients among them) only see this workspace's count, like tier-info hides
 * org usage from them. Every reader sees which sites are over the limit (they
 * collect nothing).
 */
async function listSites(workspace, { canManage = false } = {}) {
  const orgId = workspace.organizationId || null;
  const rows = await AiVisitSite.find({ workspaceId: workspace._id })
    .select(LIST_SELECT)
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  const now = Date.now();
  const limits = canManage ? await planLimits(orgId) : null;
  let over = new Set();
  if (orgId && rows.length) {
    try {
      over = await overLimitSiteIds(orgId, (limits || (await planLimits(orgId))).maxSites);
    } catch (err) {
      console.error('[aiVisits] plan limit check failed:', err.message);
    }
  }
  const sites = rows.map((s) => toSiteDto(s, { canManage, now, overPlanLimit: over.has(String(s._id)) }));
  if (!canManage) {
    return { sites, canManage, limits: { maxSites: null, used: rows.length, dailyEventCap: null } };
  }
  const used = orgId ? await countUsedSites(orgId) : rows.length;
  return { sites, canManage, limits: { maxSites: limits.maxSites, used, dailyEventCap: limits.dailyEventCap } };
}

/** One tracked site of the workspace (lean), or AIV_NOT_FOUND. */
async function findSite(workspace, siteId, { select = null } = {}) {
  const q = AiVisitSite.findOne({ _id: siteId, workspaceId: workspace._id });
  if (select) q.select(select);
  const site = await q.lean();
  if (!site) throw new AivError(404, 'AIV_NOT_FOUND', 'This website is not tracked in this workspace.');
  return site;
}

/** Stored fields of a new server key. A server without its encryption key answers 503. */
function newKeyFields(keys, secret) {
  let secretSealed;
  try {
    secretSealed = keys.sealSecret(secret);
  } catch (err) {
    console.error('[aiVisits] sealing a server key failed:', err.message);
    throw new AivError(503, 'AIV_NOT_CONFIGURED', 'Tracking keys cannot be created right now. Try again later.');
  }
  return {
    secretHash: keys.hashSecret(secret),
    secretSealed,
    secretHint: keys.hint(secret),
  };
}

/**
 * POST /:wn/ai-visits { host, label? }. The plan limit counts the tracked
 * sites of the ORG in workspaces that exist and are not locked (a site in a
 * workspace a downgrade locked or a failed purge deleted never blocks adding
 * one where the user can work) and is
 * checked under withLock('aiv-create:<org>') so two parallel requests cannot
 * both pass it.
 * @returns {Promise<{ site: object, secret: string }>} site is the saved row (lean)
 */
async function createSite({ workspace, userId = null, body }) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const host = normalizeHost(input.host);
  if (!host.ok) throw new AivError(400, 'AIV_BAD_HOST', host.error);
  const label = cleanLabel(input.label);
  if (!label.ok) throw new AivError(400, 'AIV_BAD_BODY', label.error);
  const orgId = workspace.organizationId;
  if (!orgId) throw new AivError(403, 'ORG_REQUIRED', 'This workspace needs an organization.');

  const keys = aivModule('keys');
  const limits = await planLimits(orgId);
  const secret = keys.generateSecret();
  const keyFields = newKeyFields(keys, secret);
  const publicKey = keys.generatePublicKey();
  let created;
  try {
    created = await withLock(`aiv-create:${orgId}`, async () => {
      const dup = await AiVisitSite.exists({ workspaceId: workspace._id, host: host.host });
      if (dup) throw new AivError(409, 'AIV_EXISTS', 'This website is already tracked in this workspace.');
      const used = await countUsedSites(orgId);
      if (limits.maxSites != null && used >= limits.maxSites) {
        throw new AivError(
          429,
          'QUOTA_EXCEEDED',
          `Your plan tracks up to ${limits.maxSites} website${limits.maxSites === 1 ? '' : 's'}. Upgrade to track more.`,
          { quota: { limit: limits.maxSites, used, limitKey: 'maxAiVisitSites', tier: limits.tier } },
        );
      }
      return AiVisitSite.create({
        organizationId: orgId,
        workspaceId: workspace._id,
        host: host.host,
        label: label.label,
        publicKey,
        ...keyFields,
        createdBy: userId || null,
      });
    });
  } catch (err) {
    if (err instanceof LockBusyError) {
      throw new AivError(409, 'AIV_BUSY', 'Another website is being added right now. Try again in a moment.');
    }
    if (err && err.code === 11000) {
      throw new AivError(409, 'AIV_EXISTS', 'This website is already tracked in this workspace.');
    }
    throw err;
  }
  return { site: created.toObject(), secret };
}

/**
 * PATCH /:wn/ai-visits/:siteId { label?, extraHosts?, enabled? }.
 * @returns {Promise<object>} the updated row (lean)
 */
async function updateSite(site, body) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  if (!input) throw new AivError(400, 'AIV_BAD_BODY', 'Send the fields to change.');
  const $set = {};
  if (Object.prototype.hasOwnProperty.call(input, 'label')) {
    const label = cleanLabel(input.label);
    if (!label.ok) throw new AivError(400, 'AIV_BAD_BODY', label.error);
    $set.label = label.label;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'extraHosts')) {
    const extra = normalizeExtraHosts(input.extraHosts, site.host);
    if (!extra.ok) throw new AivError(400, 'AIV_BAD_HOSTS', extra.error);
    $set.extraHosts = extra.hosts;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'enabled')) {
    if (typeof input.enabled !== 'boolean') throw new AivError(400, 'AIV_BAD_BODY', 'enabled must be true or false.');
    $set.enabled = input.enabled;
  }
  if (!Object.keys($set).length) throw new AivError(400, 'AIV_BAD_BODY', 'Nothing to change. Send label, extraHosts or enabled.');
  const updated = await AiVisitSite.findOneAndUpdate(
    { _id: site._id, workspaceId: site.workspaceId },
    { $set },
    { new: true },
  ).select(LIST_SELECT).lean();
  if (!updated) throw new AivError(404, 'AIV_NOT_FOUND', 'This website is not tracked in this workspace.');
  // The ingest caches the site context (hosts, enabled) with the key.
  tryModule('keys', (keys) => keys.invalidate(String(site._id)));
  return markOverPlanLimit(updated);
}

/**
 * DELETE /:wn/ai-visits/:siteId: the site row first (its keys stop working),
 * then the ingest forgets it (buffered events, cached keys) so a later flush
 * cannot re-create rows, then its day and page rows.
 */
async function deleteSite(site) {
  await AiVisitSite.deleteOne({ _id: site._id, workspaceId: site.workspaceId });
  const id = String(site._id);
  tryModule('aggregator', (aggregator) => aggregator.forgetSite(id));
  tryModule('keys', (keys) => keys.invalidate(id));
  const [days, pages] = await Promise.all([
    AiVisitDay.deleteMany({ siteId: site._id }),
    AiVisitPage.deleteMany({ siteId: site._id }),
  ]);
  return { days: days.deletedCount || 0, pages: pages.deletedCount || 0 };
}

/**
 * Daily sweep (index.js cron): deletes every tracked site whose workspace no
 * longer exists, with its day and page rows and its keys. A workspace delete
 * whose AI Visits purge failed leaves such rows behind; ingest and the plan
 * count already ignore them, and this removes them for good.
 * @returns {Promise<{ sites: number, days: number, pages: number }>}
 */
async function sweepOrphanSites() {
  const Workspace = require('../../models/Workspace');
  const out = { sites: 0, days: 0, pages: 0 };
  const workspaceIds = await AiVisitSite.distinct('workspaceId');
  if (!workspaceIds.length) return out;
  const alive = new Set((await Workspace.find({ _id: { $in: workspaceIds } }).select('_id').lean()).map((w) => String(w._id)));
  const gone = workspaceIds.filter((id) => !alive.has(String(id)));
  if (!gone.length) return out;
  const orphans = await AiVisitSite.find({ workspaceId: { $in: gone } }).select('_id workspaceId').lean();
  for (const site of orphans) {
    const r = await deleteSite(site);
    out.sites += 1;
    out.days += r.days;
    out.pages += r.pages;
  }
  return out;
}

/**
 * POST /:wn/ai-visits/:siteId/rotate: a new server key. The old one stops
 * working at once (key cache invalidated); the public key stays.
 * @returns {Promise<{ site: object, secret: string }>}
 */
async function rotateSecret(site) {
  const keys = aivModule('keys');
  const secret = keys.generateSecret();
  const updated = await AiVisitSite.findOneAndUpdate(
    { _id: site._id, workspaceId: site.workspaceId },
    { $set: newKeyFields(keys, secret) },
    { new: true },
  ).select(LIST_SELECT).lean();
  if (!updated) throw new AivError(404, 'AIV_NOT_FOUND', 'This website is not tracked in this workspace.');
  tryModule('keys', (k) => k.invalidate(String(site._id)));
  return { site: await markOverPlanLimit(updated), secret };
}

module.exports = {
  AivError,
  aivModule,
  tryModule,
  normalizeHost,
  normalizeExtraHosts,
  cleanLabel,
  siteStatus,
  toSiteDto,
  planLimits,
  overLimitSiteIds,
  countUsedSites,
  listSites,
  findSite,
  createSite,
  updateSite,
  deleteSite,
  sweepOrphanSites,
  rotateSecret,
  MAX_EXTRA_HOSTS,
  LIVE_WINDOW_MS,
  LIST_SELECT,
};
