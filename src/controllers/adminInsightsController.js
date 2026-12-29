'use strict';

/**
 * Admin area, page Analytics: funnel, features, buttons and sources
 * (routes/adminInsightsRoutes). Reads only, except open(), which writes to the
 * admin log before it shows an email address.
 */
const User = require('../models/User');
const AdminAuditLog = require('../models/AdminAuditLog');
const ACTIONS = require('../services/adminAuditActions');
const { CHANNELS } = require('../config/trafficChannels');
const { FEATURES } = require('../config/featureCatalog');
const { readRange } = require('../services/insights/range');
const { remember } = require('../services/insights/numbers');
const { DEVICES, PLANS } = require('../services/insights/labels');
const funnel = require('../services/insights/funnel');
const features = require('../services/insights/features');
const buttons = require('../services/insights/buttons');
const sources = require('../services/insights/sources');

const PAGE = /^\/(\(other\)|[a-z0-9\-/[\]]{0,119})$/;
const TOOL = /^[a-z0-9\-/]{1,113}$/;

/** A question we cannot answer. The text goes to the reader. */
class BadRequest extends Error {}

/** One of a fixed list, or null when it is not given. */
function oneOf(query, name, list) {
  const v = query[name];
  if (v === undefined || v === '') return null;
  if (typeof v !== 'string' || !list.includes(v)) throw new BadRequest(`${name} must be one of: ${list.join(', ')}`);
  return v;
}

function needed(query, name, list) {
  const v = oneOf(query, name, list);
  if (!v) throw new BadRequest(`${name} is missing. It must be one of: ${list.join(', ')}`);
  return v;
}

function number(query, name, fallback, min, max) {
  const v = query[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new BadRequest(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

function filtersOf(query) {
  const tool = query.tool === undefined || query.tool === '' ? null : query.tool;
  if (tool !== null && (typeof tool !== 'string' || !TOOL.test(tool))) throw new BadRequest('tool is not the name of a tool');
  return {
    channel: oneOf(query, 'channel', CHANNELS.map((c) => c.key)),
    device: oneOf(query, 'device', Object.values(DEVICES)),
    plan: oneOf(query, 'plan', Object.keys(PLANS)),
    tool,
  };
}

/** An answer that is made at most once in 5 minutes per address. */
const answer = (make) => async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const work = make(req);
    if (!work) return res.status(404).json({ error: 'Not found' });
    return res.json(await remember(req.originalUrl, work));
  } catch (err) {
    if (err instanceof RangeError || err instanceof BadRequest) return res.status(400).json({ error: err.message });
    console.error('[insights] admin answer failed:', err.message);
    return res.status(500).json({ error: 'Could not read the numbers' });
  }
};

const getFunnel = answer((req) => {
  const q = { ...readRange(req.query), filters: filtersOf(req.query) };
  return () => funnel.funnel(q);
});

const getBreakdown = answer((req) => {
  const q = { ...readRange(req.query), filters: filtersOf(req.query), by: needed(req.query, 'by', funnel.BREAKDOWNS) };
  return () => funnel.breakdown(q);
});

const getCohorts = answer((req) => {
  const q = { weeks: number(req.query, 'weeks', 8, 4, 26), filters: filtersOf(req.query) };
  return () => funnel.cohorts(q);
});

const getStuck = answer((req) => {
  const q = {
    ...readRange(req.query),
    filters: filtersOf(req.query),
    step: needed(req.query, 'step', funnel.STUCK),
    state: oneOf(req.query, 'state', ['all', 'running', 'lost']) || 'all',
    page: number(req.query, 'page', 1, 1, 100000),
    limit: number(req.query, 'limit', 25, 10, 100),
  };
  return () => funnel.stuck(q);
});

/** The list and the detail of one feature share this work. */
const allFeatures = (q) => remember(`features ${q.range.first} ${q.range.last}`, () => features.features(q));

const getFeatures = answer((req) => {
  const q = readRange(req.query);
  return () => allFeatures(q);
});

const getFeature = answer((req) => {
  const { key } = req.params;
  if (!FEATURES.some((f) => f.key === key)) return null;
  const q = readRange(req.query);
  return async () => features.feature({ ...q, key, list: await allFeatures(q) });
});

const getButtonPages = answer((req) => {
  const q = readRange(req.query);
  return () => buttons.pages(q);
});

const getButtons = answer((req) => {
  const { page } = req.query;
  if (typeof page !== 'string' || !PAGE.test(page)) throw new BadRequest('page is missing or not a page of the website');
  const q = { ...readRange(req.query), page, device: oneOf(req.query, 'device', Object.values(DEVICES)) };
  return () => buttons.buttons(q);
});

const getSources = answer((req) => {
  const q = { ...readRange(req.query), by: oneOf(req.query, 'by', sources.BY) || 'channel' };
  return () => sources.sources(q);
});

/**
 * Shows the email address of one account. The line in the admin log comes
 * first and must be written: without it there is no address.
 */
const openAccount = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const account = Number(req.params.account);
    if (!Number.isSafeInteger(account) || account < 1) return res.status(400).json({ error: 'This is not the number of an account' });
    const user = await User.findOne({ userId: account, status: { $ne: 'deleted' } }).select('userId email').lean();
    if (!user) return res.status(404).json({ error: 'Account not found' });
    await AdminAuditLog.create({
      actorUserId: req.user.userId,
      actorEmail: req.user.email || '',
      action: ACTIONS.INSIGHTS_ACCOUNT_OPEN,
      targetType: 'user',
      targetId: String(user.userId),
      ip: req.ip || null,
    });
    return res.json({ account: user.userId, email: user.email });
  } catch (err) {
    console.error('[insights] account not opened:', err.message);
    return res.status(500).json({ error: 'Could not open the account' });
  }
};

module.exports = {
  getFunnel, getBreakdown, getCohorts, getStuck, getFeatures, getFeature, getButtonPages, getButtons, getSources, openAccount,
};
