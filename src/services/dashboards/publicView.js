/**
 * What somebody without an account gets from a client link, and what a signed
 * in client gets in the app: the published state, the brand of the agency and
 * nothing about how it was made.
 *
 * Order for a link: is there one, whose is it, brand, turned off or ended,
 * paused, password. A refusal carries a code and the brand, so the page can
 * show a calm card in the agency's look:
 *   401 password_required | wrong_password    429 too_many_attempts
 *   410 link_revoked | link_expired | dashboard_paused | not_published
 * An address that is not one of ours answers null (404).
 */

const ClientDashboard = require('../../models/ClientDashboard');
const DashboardShare = require('../../models/DashboardShare');
const Organization = require('../../models/Organization');
const Workspace = require('../../models/Workspace');
const brandService = require('../brandService');
const publicReportBrand = require('../publicReportBrand');
const { isPaidOrg } = require('../../middleware/requirePaidPlan');
const { twoLetters } = require('../dashboardData/countries');
const { SUMMARY_METRICS } = require('./tileQueries');
const docs = require('./doc');
const links = require('./share');

const TOKEN_RE = /^[a-f0-9]{64}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTHS_BACK = 12;
const HEX_RE = /^#[0-9a-f]{6}$/i;
// Offboarding states in which an organization's links stop.
const STOPPED = new Set(['suspending', 'suspended', 'purging', 'restoring']);

const MESSAGES = {
  password_required: 'This page needs a password.',
  wrong_password: 'That password is not right.',
  too_many_attempts: 'Too many tries. Wait 15 minutes and try again.',
  link_revoked: 'This link was turned off.',
  link_expired: 'This link has ended.',
  dashboard_paused: 'This page is paused.',
  not_published: 'This page is not ready yet.',
};

class PublicRefusal extends Error {
  constructor(status, code, brand = null) {
    super(MESSAGES[code]);
    this.status = status;
    this.code = code;
    this.brand = brand;
  }
}

// ─── Brand ──────────────────────────────────────────────────────

/** The organization's own name when its plan has white label but no brand is saved yet, else ''. */
async function namelessAgency(organizationId) {
  if (!(await brandService.isWhiteLabelEntitled(organizationId, { strict: true }))) return '';
  const organization = await Organization.findById(organizationId).select('name').lean();
  return (organization && organization.name) || '';
}

/** The brand for the page. Throws 503 BRAND_UNAVAILABLE instead of falling back to our own name. */
async function brandOf(organizationId) {
  const b = await publicReportBrand.publicReportBrand(organizationId);
  const own = b.reportBrand || null;
  const agency = b.isCustom || !organizationId ? '' : await namelessAgency(organizationId);
  if (agency) b.productName = agency;
  return {
    name: (own && own.preparedBy) || b.productName,
    logoUrl: (own && own.logoUrl) || b.logoUrl || null,
    logoIconUrl: (own && own.logoIconUrl) || b.logoIconUrl || null,
    faviconUrl: b.faviconUrl || null,
    primaryColor: (own && own.primaryColor) || b.primaryColor || null,
    supportEmail: b.contactEmail || null,
    // The name of the app for the browser tab and the line at the bottom.
    productName: b.productName,
    hideAttribution: b.hideAttribution,
    isCustom: b.isCustom,
  };
}

/**
 * The brand of a paused page. After a downgrade the plan no longer covers the
 * agency's brand and the normal lookup answers with ours. The client of that
 * agency must not see our name because of it, so this one reads what the
 * agency stored, and without a stored name says the organization's own.
 */
async function pausedBrandOf(organizationId, organization) {
  const { config } = await brandService.getBrandForOrg(organizationId, { strict: true });
  const text = (key) => (config && typeof config[key] === 'string' ? config[key].trim() : '');
  const image = (key) => {
    const value = text(key);
    return /^https:\/\//i.test(value) || brandService.isBrandAssetPath(value) ? value : null;
  };
  const name = text('productName') || (organization && organization.name) || '';
  return {
    name,
    logoUrl: image('logoUrl'),
    logoIconUrl: image('logoIconUrl'),
    faviconUrl: image('faviconUrl'),
    primaryColor: HEX_RE.test(text('primaryColor')) ? text('primaryColor') : null,
    supportEmail: null,
    productName: name,
    hideAttribution: true,
    isCustom: true,
  };
}

// ─── Dates and filters a client may ask for ─────────────────────

/** 'YYYY-MM' of the last 12 whole months, newest first. */
function lastMonths(now = new Date()) {
  return Array.from({ length: MONTHS_BACK }, (_, i) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1 - i, 1)).toISOString().slice(0, 7));
}

/** The range values the link accepts: presets and whole months. One value when the owner locked the dates. */
function rangesOf(doc, now = new Date()) {
  return doc.viewer.dates ? [...docs.PRESETS, ...lastMonths(now)] : [doc.defaults.range];
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400, code: 'DASH_BAD_REQUEST' });
}

function toRange(value) {
  return MONTH_RE.test(value) ? { month: value } : { preset: value };
}

/**
 * The request behind a public data address. What the owner locked is not an
 * error: the page of a client who still has the old settings open keeps
 * working with the owner's values. `engines` are those of the monitor.
 */
function readQuery(doc, query, { engines = null, now = new Date() } = {}) {
  const text = (key) => {
    const value = query[key];
    if (value === undefined || value === '') return null;
    if (typeof value !== 'string' || value.length > 60) throw badRequest('This address is not valid.');
    return value;
  };
  const tabId = text('tab');
  const tab = tabId ? doc.tabs.find((t) => t.id === tabId) : doc.tabs[0];
  if (!tab) throw Object.assign(new Error('This page is no longer part of the dashboard.'), { status: 404, code: 'tab_not_found' });

  let range = { preset: doc.defaults.range };
  const askedRange = text('range');
  if (askedRange && doc.viewer.dates) {
    if (!docs.isPreset(askedRange) && !lastMonths(now).includes(askedRange)) throw badRequest('These dates are not available.');
    range = toRange(askedRange);
  }
  let compare = doc.defaults.compare;
  const askedCompare = text('compare');
  if (askedCompare && doc.viewer.compare) {
    if (!docs.isCompare(askedCompare)) throw badRequest('This comparison is not available.');
    compare = askedCompare;
  }
  const filters = {};
  if (doc.viewer.filters) {
    const engine = text('engine');
    const device = text('device');
    const country = text('country');
    if (engine) {
      if (!docs.ENGINE_RE.test(engine) || (engines && !engines.includes(engine))) throw badRequest('This AI engine is not available.');
      filters.engine = engine;
    }
    if (device) {
      if (!docs.DEVICES.includes(device)) throw badRequest('This device is not available.');
      filters.device = device;
    }
    if (country) {
      if (!docs.COUNTRY_RE.test(country) || !twoLetters(country)) throw badRequest('This country is not available.');
      filters.country = country;
    }
  }
  return { tab, range, compare, filters };
}

// ─── Answers ────────────────────────────────────────────────────

const without = (record, keys) => Object.fromEntries(Object.entries(record).filter(([k]) => !keys.includes(k)));

/** The numbers that the owner left visible in a table, or null when none is hidden. */
function visibleColumns(tile) {
  const all = tile.metrics || [];
  const columns = tile.type === 'table' ? (tile.look?.columns || []).filter((c) => all.includes(c)) : [];
  return columns.length && columns.length < all.length ? columns : null;
}

/** A tile as a client reads it: it does not name what was hidden. */
function readTile(tile) {
  const columns = visibleColumns(tile);
  return columns ? { ...tile, metrics: columns, look: without(tile.look, ['columns']) } : tile;
}

/** The published document behind a question. It has the hidden numbers too: a table is sorted by its first one. */
const publishedDoc = (dashboard) => docs.publicDoc(dashboard.published);

/** The published state for a client's browser. */
function payload(dashboard, brand, { engines = [], now = new Date() } = {}) {
  const full = publishedDoc(dashboard);
  const doc = { ...full, tabs: full.tabs.map((tab) => ({ ...tab, tiles: tab.tiles.map(readTile) })) };
  const meta = dashboard.publishedMeta || {};
  return {
    name: meta.name || dashboard.name,
    clientName: meta.clientName === undefined ? dashboard.clientName : meta.clientName,
    brand,
    doc,
    ranges: rangesOf(doc, now),
    engines: doc.viewer.filters ? engines : [],
    updatedAt: dashboard.publishedAt ? new Date(dashboard.publishedAt).toISOString() : null,
  };
}

const RESULT_KEYS = ['status', 'range', 'previousRange', 'dataThrough', 'settlingFrom', 'currency', 'totals', 'series', 'rows', 'rest', 'truncated', 'notes', 'asOf', 'stale', 'retryAfter'];
const META_KEYS = [
  'own', 'engines', 'engine', 'answers', 'named', 'linked', 'verdict', 'linkVerdict', 'noAnswer', 'questions', 'share', 'text', 'brand', 'rank',
  'date', 'from', 'url', 'position', 'before', 'after', 'potential', 'flag', 'kind', 'metric', 'direction', 'of', 'icon',
];
// A client learns "not here" or "back soon", never what broke at the agency.
const PUBLIC_STATUS = {
  ok: 'ok',
  empty: 'empty',
  not_connected: 'not_connected',
  not_linked: 'not_connected',
  locked: 'not_connected',
  needs_reconnect: 'unavailable',
  busy: 'busy', // comes in a moment: the page asks again
  quota: 'unavailable',
  unavailable: 'unavailable',
  error: 'unavailable',
};

// Notes for the agency: which right is missing, which question was wrong.
const AGENCY_NOTES = new Set(['property_forbidden', 'bad_query']);

/** A Result with only the fields a client's screen uses. */
function publicResult(result) {
  const out = {};
  for (const key of RESULT_KEYS) if (result[key] !== undefined) out[key] = result[key];
  out.status = PUBLIC_STATUS[result.status] || 'unavailable';
  if (out.status !== 'busy') delete out.retryAfter;
  out.notes = (result.notes || []).filter((n) => typeof n === 'string' && /^[a-z0-9_]{1,60}$/.test(n) && !AGENCY_NOTES.has(n));
  if (out.rows) {
    out.rows = out.rows.map(({ key, label, sub, values, previous, change, meta }) => ({
      key,
      label,
      ...(sub === undefined ? {} : { sub }),
      values,
      ...(previous === undefined ? {} : { previous }),
      ...(change === undefined ? {} : { change }),
      ...(meta ? { meta: Object.fromEntries(META_KEYS.filter((k) => meta[k] !== undefined).map((k) => [k, meta[k]])) } : {}),
    }));
  }
  if (result.parts) out.parts = Object.fromEntries(Object.entries(result.parts).map(([k, r]) => [k, publicResult(r)]));
  return out;
}

// What a table draws of a row besides its numbers.
const TABLE_META = ['own', 'engine', 'url', 'flag', 'potential', 'date', 'icon'];

/** A table with only its visible columns. */
function onlyColumns(result, columns) {
  const only = (values) => (values ? Object.fromEntries(Object.entries(values).filter(([k]) => columns.includes(k))) : values);
  const part = (record, keys) => ({ ...record, ...Object.fromEntries(keys.filter((k) => record[k]).map((k) => [k, only(record[k])])) });
  const meta = [...TABLE_META, ...(columns.includes('ai.mentionRate') ? ['verdict'] : []), ...(columns.includes('ai.linkRate') ? ['linkVerdict'] : [])];
  return {
    ...result,
    totals: only(result.totals),
    ...(result.series ? { series: part(result.series, ['values', 'previous']) } : {}),
    ...(result.rest ? { rest: part(result.rest, ['values', 'previous']) } : {}),
    ...(result.rows ? { rows: result.rows.map((r) => ({
      ...part(r, ['values', 'previous', 'change']),
      ...(r.meta ? { meta: Object.fromEntries(meta.filter((k) => r.meta[k] !== undefined).map((k) => [k, r.meta[k]])) } : {}),
    })) } : {}),
    notes: (result.notes || []).filter((n) => n !== 'ga4_no_revenue' || columns.some((c) => /revenue$/i.test(c))),
  };
}

/** The summary: the numbers its sentences use, and the one row its last sentence names. */
function forSummary(result, tile) {
  const { parts, ...out } = result;
  const wanted = tile.metrics?.length ? tile.metrics : SUMMARY_METRICS;
  const of = (metric, row) => row.meta?.metric === metric && (row.values[metric] || 0) > (row.previous?.[metric] || 0);
  const best = (parts?.changes?.rows || []).find((r) => of('gsc.clicks', r));
  return {
    ...out,
    totals: Object.fromEntries(Object.entries(out.totals || {}).filter(([k]) => wanted.includes(k))),
    ...(best ? { parts: { changes: { ...without(parts.changes, ['totals', 'series', 'rest']), rows: [best] } } } : {}),
  };
}

/**
 * A Result with only what its tile draws. A number that the owner hid is not
 * in the answer either: a browser shows its answers to who looks.
 */
function forTile(result, tile) {
  if (!tile || tile.type === 'changes') return result; // there the time before is the news
  const columns = visibleColumns(tile);
  const out = tile.type === 'summary' ? forSummary(result, tile) : columns ? onlyColumns(result, columns) : { ...result };
  const look = tile.look || {};
  if (look.hideDelta) {
    out.totals = Object.fromEntries(Object.entries(out.totals || {}).map(([k, t]) => [k, { ...without(t, ['verdict']), previous: null, change: null, changePct: null }]));
    if (out.rows) out.rows = out.rows.map((r) => ({ ...without(r, ['previous', 'change']), ...(r.meta ? { meta: without(r.meta, ['verdict']) } : {}) }));
  }
  const line = look.compare === false || (look.hideDelta && (tile.type === 'kpi' || tile.type === 'goal'));
  if (line && out.series) out.series = without(out.series, ['previous']);
  if (look.compare === false && out.rows) {
    out.rows = out.rows.map((r) => ({
      ...without(r, ['previous', 'change']), ...(r.meta?.engines ? { meta: { ...r.meta, engines: r.meta.engines.map((e) => without(e, ['before'])) } } : {}),
    }));
  }
  return out;
}

/** The answer for a client's browser. `tiles`: the ones that were asked for. */
function publicAnswer({ generatedAt, results, autoMarks }, tiles = []) {
  const byId = new Map(tiles.map((t) => [t.id, t]));
  return {
    generatedAt,
    results: Object.fromEntries(Object.entries(results).map(([id, r]) => [id, forTile(publicResult(r), byId.get(id))])),
    autoMarks,
  };
}

// ─── The link ───────────────────────────────────────────────────

/**
 * Who owns the link and may it answer? { share, dashboard, workspace, brand },
 * null when the address is not ours, or a PublicRefusal.
 */
async function openLink(token, { password, visitor, askPassword = true } = {}) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const share = await DashboardShare.findByToken(token).lean();
  if (!share) return null;
  const [workspace, dashboard] = await Promise.all([
    Workspace.findById(share.workspaceId).select('workspaceNumber organizationId locked clientLocked').lean(),
    ClientDashboard.findOne({ _id: share.dashboardId, workspaceId: share.workspaceId }).lean(),
  ]);
  if (!workspace || !dashboard) return null;
  const orgId = workspace.organizationId || null;
  const organization = orgId ? await Organization.findById(orgId).select('name lifecycleStatus').lean() : null;
  if (!organization) return null;

  const paused = workspace.locked || workspace.clientLocked || STOPPED.has(organization.lifecycleStatus) || !(await isPaidOrg(orgId));
  const brand = paused ? await pausedBrandOf(orgId, organization) : await brandOf(orgId);
  const state = DashboardShare.linkState(share);
  if (state === 'revoked' || dashboard.deletedAt) throw new PublicRefusal(410, 'link_revoked', brand);
  if (state === 'expired') throw new PublicRefusal(410, 'link_expired', brand);
  if (paused) throw new PublicRefusal(410, 'dashboard_paused', brand);
  if (!dashboard.published) throw new PublicRefusal(410, 'not_published', brand);
  if (askPassword) {
    const answer = await links.checkPassword(share, password, visitor);
    if (answer === 'required') throw new PublicRefusal(401, 'password_required', brand);
    if (answer === 'wrong') throw new PublicRefusal(401, 'wrong_password', brand);
    if (answer === 'locked') throw new PublicRefusal(429, 'too_many_attempts', brand);
  }
  return { share, dashboard, workspace, brand };
}

module.exports = {
  PublicRefusal,
  openLink,
  brandOf,
  payload,
  publishedDoc,
  publicAnswer,
  publicResult,
  readQuery,
  rangesOf,
  lastMonths,
  STOPPED,
};
