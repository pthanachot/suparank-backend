'use strict';

/**
 * Where the steps of the journey come from: the records our server keeps
 * anyway (an article, a keyword search, a checkout). One aggregate per
 * collection for a whole batch of accounts, never one query per account.
 *
 * Every function answers with a Map of organization id (string) to a date.
 */
const FeatureDaily = require('../../models/FeatureDaily');
const { countTestPayments } = require('./settings');
const { DAY, dayOf, dayStart, addDays } = require('./dates');

const str = String;
const model = (name) => require(`../../models/${name}`);

/** Every collection whose rows a person makes when setting things up. */
const SETUP = [
  { model: 'Site', by: 'organizationId' },
  { model: 'AiVisitSite', by: 'organizationId' },
  { model: 'Sitemap', by: 'organizationId' },
  { model: 'BrandConfig', by: 'organizationId' },
  { model: 'Avatar', by: 'workspace' },
  // Opening the Custom Voice page makes a voice named Default. That is ours.
  { model: 'BrandVoice', by: 'workspace', match: { $or: [{ chosenAt: { $ne: null } }, { name: { $ne: 'Default' } }] }, at: { $ifNull: ['$chosenAt', '$createdAt'] } },
  { model: 'Content', by: 'workspaceId' },
  { model: 'KeywordResearchHistory', by: 'workspaceId', at: { $min: ['$createdAt', '$searchedAt'] } },
];

/** The first finished result, by feature. */
const VALUE = [
  { f: 'editor', model: 'Content', by: 'workspaceId', match: { analyzedAt: { $ne: null }, score: { $ne: null } }, at: '$analyzedAt' },
  // searchedAt moves on when the same keyword is searched again, createdAt does not.
  { f: 'keyword-research', model: 'KeywordResearchHistory', by: 'workspaceId', at: { $min: ['$createdAt', '$searchedAt'] } },
  { f: 'topical-map', model: 'AiSearchClusterRun', by: 'workspaceId', match: { status: 'done', finishedAt: { $ne: null } }, at: '$finishedAt' },
  { f: 'client-reports', model: 'ReportDesign', by: 'workspaceId' },
  { f: 'client-dashboards', model: 'ClientDashboard', by: 'workspaceId' },
  { f: 'ai-audits', model: 'VisibilityAudit', by: 'organizationId', match: { status: 'done', source: 'agency', finishedAt: { $ne: null } }, at: '$finishedAt' },
  { f: 'sitemap', model: 'Sitemap', by: 'organizationId', match: { crawlStatus: 'completed', crawlCompletedAt: { $ne: null } }, at: '$crawlCompletedAt' },
];

async function earliest(source, orgs) {
  const ids = source.by === 'organizationId' ? orgs.ids : orgs.workspaceIds;
  if (!ids.length) return [];
  const rows = await model(source.model).aggregate([
    { $match: { [source.by]: { $in: ids }, ...source.match } },
    { $group: { _id: `$${source.by}`, at: { $min: source.at || '$createdAt' } } },
  ]);
  return rows.map((r) => ({ org: source.by === 'organizationId' ? str(r._id) : orgs.ofWorkspace.get(str(r._id)), at: r.at }));
}

/** The first finished scan of a tracker. Scans know their tracker, not their workspace. */
async function earliestScan(orgs) {
  if (!orgs.workspaceIds.length) return [];
  const trackers = await model('AiTracker').find({ workspaceId: { $in: orgs.workspaceIds } }).select('workspaceId').lean();
  if (!trackers.length) return [];
  const orgOf = new Map(trackers.map((t) => [str(t._id), orgs.ofWorkspace.get(str(t.workspaceId))]));
  const rows = await model('AiTrackerScan').aggregate([
    { $match: { trackerId: { $in: trackers.map((t) => t._id) }, status: 'ready', completedAt: { $ne: null } } },
    { $group: { _id: '$trackerId', at: { $min: '$completedAt' } } },
  ]);
  return rows.map((r) => ({ org: orgOf.get(str(r._id)), at: r.at }));
}

/** Keeps the earliest of many. Map of organization to { at, f }. */
function keepFirst(lists) {
  const out = new Map();
  for (const { f, rows } of lists) {
    for (const { org, at } of rows) {
      if (!org || !at) continue;
      const before = out.get(org);
      if (!before || at < before.at) out.set(org, { at, f });
    }
  }
  return out;
}

/**
 * @param {ObjectId[]} orgIds
 * @returns {Promise<{ ids, workspaceIds, ofWorkspace: Map<string, string> }>}
 */
async function withWorkspaces(orgIds) {
  const rows = orgIds.length
    ? await model('Workspace').find({ organizationId: { $in: orgIds } }).select('organizationId').lean()
    : [];
  return { ids: orgIds, workspaceIds: rows.map((w) => w._id), ofWorkspace: new Map(rows.map((w) => [str(w._id), str(w.organizationId)])) };
}

async function setup(orgIds) {
  if (!orgIds.length) return new Map();
  const orgs = await withWorkspaces(orgIds);
  return keepFirst(await Promise.all(SETUP.map(async (s) => ({ rows: await earliest(s, orgs) }))));
}

async function value(orgIds) {
  if (!orgIds.length) return new Map();
  const orgs = await withWorkspaces(orgIds);
  return keepFirst(await Promise.all([
    ...VALUE.map(async (s) => ({ f: s.f, rows: await earliest(s, orgs) })),
    (async () => ({ f: 'ai-tracker', rows: await earliestScan(orgs) }))(),
  ]));
}

const HABIT_DAYS = 14; // the day of step 4 and the 13 days after it
const dayExpr = (field) => ({ $dateToString: { format: '%Y-%m-%d', date: field } });

/**
 * Days on which somebody of an organization did something, inside its window.
 * @param {Array<{ org: ObjectId, from: string }>} windows  from = first day
 * @returns {Promise<Map<string, Map<string, Date>>>} organization to day to first time
 */
async function activeDays(windows) {
  const out = new Map();
  if (!windows.length) return out;
  const last = new Map(windows.map((w) => [str(w.org), { from: w.from, to: addDays(w.from, HABIT_DAYS - 1) }]));
  const from = windows.reduce((min, w) => (w.from < min ? w.from : min), windows[0].from);
  const to = [...last.values()].reduce((max, w) => (w.to > max ? w.to : max), '');
  const between = { $gte: dayStart(from), $lt: dayStart(addDays(to, 1)) };
  const orgs = await withWorkspaces(windows.map((w) => w.org));

  const add = (org, day, at) => {
    const w = last.get(org);
    if (!w || !day || day < w.from || day > w.to) return;
    if (!out.has(org)) out.set(org, new Map());
    const days = out.get(org);
    const before = days.get(day);
    if (!before || at < before) days.set(day, at);
  };
  const perDay = (name, match, field, by) => model(name).aggregate([
    { $match: { ...match, [field]: between } },
    { $group: { _id: { by: `$${by}`, d: dayExpr(`$${field}`) }, at: { $min: `$${field}` } } },
  ]);
  const byWorkspace = { workspaceId: { $in: orgs.workspaceIds } };
  const seats = await model('OrgMember').find({ organizationId: { $in: orgs.ids } }).distinct('userId');
  const owners = await model('Organization').find({ _id: { $in: orgs.ids } }).distinct('ownerId');

  const [used, credits, articles, searches, firstSearches, visits] = await Promise.all([
    FeatureDaily.aggregate([
      { $match: { o: { $in: orgs.ids }, d: { $gte: from, $lte: to }, ok: { $gt: 0 }, a: { $ne: '*' } } },
      { $group: { _id: { by: '$o', d: '$d' }, at: { $min: '$ft' } } },
    ]),
    perDay('CreditTransaction', { organizationId: { $in: orgs.ids }, type: 'deduction', userId: { $ne: null } }, 'createdAt', 'organizationId'),
    orgs.workspaceIds.length ? perDay('Content', byWorkspace, 'createdAt', 'workspaceId') : [],
    orgs.workspaceIds.length ? perDay('KeywordResearchHistory', byWorkspace, 'searchedAt', 'workspaceId') : [],
    orgs.workspaceIds.length ? perDay('KeywordResearchHistory', byWorkspace, 'createdAt', 'workspaceId') : [],
    model('UserActivityRollup').find({ userId: { $in: [...owners, ...seats] }, day: between, organizationId: { $in: orgs.ids } })
      .select('day organizationId').lean(),
  ]);
  for (const r of [...used, ...credits]) add(str(r._id.by), r._id.d, r.at || dayStart(r._id.d));
  for (const r of [...articles, ...searches, ...firstSearches]) add(orgs.ofWorkspace.get(str(r._id.by)), r._id.d, r.at);
  // This one knows the day only. The end of it is the honest guess when nothing better is known.
  const now = Date.now();
  for (const r of visits) add(str(r.organizationId), dayOf(r.day), new Date(Math.min(now, dayStart(dayOf(r.day)).getTime() + DAY - 1)));
  return out;
}

/** The time of the third different day, or null. */
function thirdDay(maps) {
  const days = new Map();
  for (const m of maps) for (const [day, at] of m || []) if (!days.has(day) || at < days.get(day)) days.set(day, at);
  const third = [...days.keys()].sort()[2];
  return third ? days.get(third) : null;
}

/** First limit in our own counters. */
async function limits(orgIds) {
  if (!orgIds.length) return new Map();
  const rows = await FeatureDaily.aggregate([
    { $match: { o: { $in: orgIds }, lim: { $gt: 0 } } },
    { $group: { _id: '$o', at: { $min: '$fl' } } },
  ]);
  return new Map(rows.filter((r) => r.at).map((r) => [str(r._id), r.at]));
}

/** First limit or upgrade message in the older events (kept for 90 days). Asked once per job, for everybody. */
async function observedLimits() {
  const rows = await model('ObservationEvent').aggregate([
    { $match: {
      event: { $in: ['quota_denied', 'limit_shown', 'upgrade_clicked'] }, impersonatedBy: null, organizationId: { $ne: null },
      $or: [{ event: { $ne: 'upgrade_clicked' } }, { 'payload.surface': { $type: 'string', $not: /^(profile-menu$|billing-)/ } }],
    } },
    { $group: { _id: '$organizationId', at: { $min: '$createdAt' } } },
  ]);
  return new Map(rows.map((r) => [str(r._id), r.at]));
}

/** The price ids of the live mode, for checkouts that were logged before the log said which mode it was. */
async function livePriceIds() {
  const row = await model('StripePriceCatalog').findOne({ mode: 'live' }).lean();
  if (!row) return [];
  return [...Object.values(row.prices || {}).map((p) => p && p.priceId), ...Object.keys(row.retired || {})].filter(Boolean);
}

/** First checkout that was started for real. */
async function checkouts(orgIds, livePrices) {
  if (!orgIds.length) return new Map();
  const real = countTestPayments() ? {} : { $or: [{ 'meta.live': true }, { 'meta.live': { $exists: false }, 'meta.priceId': { $in: livePrices } }] };
  const rows = await model('AuditLog').aggregate([
    { $match: { organizationId: { $in: orgIds }, action: 'billing.checkout_started', impersonatedBy: null, ...real } },
    { $group: { _id: '$organizationId', at: { $min: '$createdAt' } } },
  ]);
  return new Map(rows.map((r) => [str(r._id), r.at]));
}

module.exports = { setup, value, activeDays, thirdDay, limits, observedLimits, livePriceIds, checkouts, HABIT_DAYS };
