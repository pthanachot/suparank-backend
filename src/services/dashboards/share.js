/**
 * The client link of a dashboard: make it, change it, turn it off and on,
 * check its password, count its views.
 *
 * One link for life: turning it on again, or giving an ended link a new end
 * date, keeps the address. Only `rotateLink` makes a new address, and the old
 * one then never comes back.
 */

const crypto = require('crypto');
const DashboardShare = require('../../models/DashboardShare');
const { networkKey } = require('../../utils/visitorKey');
const limits = require('./limits');

const DAY_MS = 24 * 60 * 60 * 1000;
// How long a turned off or ended link still answers its page, and can come back.
const GRACE_DAYS = 30;
const EXPIRY_DAYS = Object.freeze([30, 90, 365]);
// Of a new password. Links with a shorter one from before keep it.
const PASSWORD_MIN = 6;

function fail(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

// The report service owns these rules (length, hashing, header form). Loaded
// on first use: it brings the report engine along.
const rules = () => require('../reportService');
const sealer = () => require('../reportEmailService');

function seal(rawToken) {
  try {
    return sealer().sealSecret(rawToken);
  } catch (err) {
    console.error('[dashboards] could not seal a link token:', err.message);
    return null;
  }
}

/** The raw token when the sealed copy opens and matches the hash, else null. */
function reveal(row) {
  if (!row || !row.tokenEnc) return null;
  const raw = sealer().openSecret(row.tokenEnc);
  return raw && DashboardShare.hashToken(raw) === row.tokenHash ? raw : null;
}

const endsAfter = (validUntil) => (validUntil ? new Date(new Date(validUntil).getTime() + GRACE_DAYS * DAY_MS) : DashboardShare.NEVER_EXPIRES_AT);

/** { validUntil, expiresAt, passwordHash } for the options given. An option left out stays as it is. */
async function readOptions({ password, expiresIn }, now = new Date()) {
  const set = {};
  if (expiresIn !== undefined) {
    if (expiresIn !== null && !EXPIRY_DAYS.includes(expiresIn)) {
      throw fail(400, 'invalid_expiry', 'Choose 30 days, 90 days, 1 year or no end date.');
    }
    set.validUntil = expiresIn === null ? null : new Date(now.getTime() + expiresIn * DAY_MS);
    set.expiresAt = endsAfter(set.validUntil);
  }
  if (password !== undefined) {
    if (password === null || password === '') set.passwordHash = null;
    else {
      const short = typeof password === 'string' && password.trim().length < PASSWORD_MIN;
      const problem = short ? `Use at least ${PASSWORD_MIN} characters for the password.` : rules().sharePasswordError(password);
      if (problem) throw fail(400, 'invalid_password', problem);
      set.passwordHash = await rules().hashSharePassword(password);
    }
  }
  return set;
}

/** The newest link of a dashboard that was not replaced, whatever its state, or null. */
function currentLink(dashboardId) {
  return DashboardShare.findOne({ dashboardId, replaced: { $ne: true }, expiresAt: { $gt: new Date() } })
    .sort({ createdAt: -1, _id: -1 })
    .lean();
}

/**
 * What the app shows about a link. `address` false leaves the address out
 * (roles that may not share).
 */
function linkInfo(row, { baseUrl = '', address = false } = {}) {
  if (!row) return null;
  const state = DashboardShare.linkState(row);
  const raw = address && state === 'live' ? reveal(row) : null;
  return {
    active: state === 'live',
    state: state === 'revoked' ? 'off' : state,
    ...(address ? { url: raw ? `${baseUrl}/r/live/${raw}` : null, canRestore: state === 'revoked' && canComeBack(row) } : {}),
    hasPassword: Boolean(row.passwordHash),
    expiresAt: row.validUntil ? new Date(row.validUntil).toISOString() : null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    views: row.views || 0,
    lastViewedAt: row.lastViewAt ? new Date(row.lastViewAt).toISOString() : null,
  };
}

function canComeBack(row, now = new Date()) {
  return Boolean(row) && !row.replaced && Boolean(row.revokedAt)
    && now.getTime() - new Date(row.revokedAt).getTime() < GRACE_DAYS * DAY_MS
    && (!row.validUntil || new Date(row.validUntil).getTime() > now.getTime());
}

const isDuplicate = (err) => Boolean(err) && err.code === 11000;

async function insertLink({ dashboardId, workspaceId, organizationId, userId, passwordHash = null, validUntil = null }) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const row = await DashboardShare.create({
    dashboardId,
    workspaceId,
    organizationId: organizationId || null,
    tokenHash: DashboardShare.hashToken(rawToken),
    tokenEnc: seal(rawToken),
    passwordHash,
    validUntil,
    expiresAt: endsAfter(validUntil),
    createdBy: userId || null,
  });
  return row.toObject();
}

/**
 * Turn the link on. Makes one when there is none. A link that is on, off or
 * ended keeps its address and takes the options given.
 */
async function turnOn(dashboard, { password, expiresIn, userId = null } = {}) {
  const now = new Date();
  const set = await readOptions({ password, expiresIn }, now);
  const known = await currentLink(dashboard._id);
  if (known && reveal(known)) {
    const ended = known.validUntil && new Date(known.validUntil) <= now;
    // An ended link without a new end date runs without one.
    if (ended && set.validUntil === undefined) set.validUntil = null;
    const validUntil = set.validUntil === undefined ? known.validUntil : set.validUntil;
    try {
      const row = await DashboardShare.findOneAndUpdate(
        { _id: known._id, replaced: { $ne: true } },
        { $set: { ...set, revokedAt: null, expiresAt: endsAfter(validUntil) } },
        { new: true }
      ).lean();
      if (row) return { row, created: false };
    } catch (err) {
      if (!isDuplicate(err)) throw err;
    }
  }
  try {
    // A link we cannot show again (its sealed copy does not open) is replaced.
    if (known) await retire({ _id: known._id }, now);
    // One past its last day that the TTL index has not removed yet.
    else await DashboardShare.deleteMany({ dashboardId: dashboard._id, revokedAt: null, expiresAt: { $lte: now } });
    const row = await insertLink({
      dashboardId: dashboard._id,
      workspaceId: dashboard.workspaceId,
      organizationId: dashboard.organizationId,
      userId,
      passwordHash: set.passwordHash === undefined && known ? known.passwordHash : set.passwordHash || null,
      validUntil: set.validUntil || null,
    });
    return { row, created: true };
  } catch (err) {
    // Two people pressed Share at once: both get the same link.
    if (!isDuplicate(err)) throw err;
    const row = await currentLink(dashboard._id);
    if (!row) throw err;
    return { row, created: false };
  }
}

function retire(filter, now = new Date()) {
  return DashboardShare.updateMany(filter, {
    $set: { revokedAt: now, replaced: true, expiresAt: new Date(now.getTime() + GRACE_DAYS * DAY_MS) },
  });
}

/** Change password or end date of the link. 404 no_share without one that is on. */
async function changeLink(dashboard, options) {
  const set = await readOptions(options);
  const known = await currentLink(dashboard._id);
  if (!known || known.revokedAt) throw fail(404, 'no_share', 'This dashboard has no link.');
  if (Object.keys(set).length === 0) return known;
  const row = await DashboardShare.findOneAndUpdate({ _id: known._id, revokedAt: null }, { $set: set }, { new: true }).lean();
  if (!row) throw fail(404, 'no_share', 'This dashboard has no link.');
  return row;
}

/** Turn the link off. Its address can come back for 30 days. Returns the ids turned off. */
async function turnOff(dashboardId) {
  const now = new Date();
  const rows = await DashboardShare.find({ dashboardId, revokedAt: null }).select('_id').lean();
  const ids = rows.map((r) => r._id);
  if (ids.length) {
    await DashboardShare.updateMany(
      { _id: { $in: ids }, revokedAt: null },
      { $set: { revokedAt: now, expiresAt: new Date(now.getTime() + GRACE_DAYS * DAY_MS) } }
    );
  }
  return ids;
}

/** Undo of turnOff: the same address works again. */
async function restoreLink(dashboardId, { ids = null } = {}) {
  const gone = () => fail(409, 'restore_unavailable', 'This link can no longer be turned back on.');
  const row = ids
    ? await DashboardShare.findOne({ _id: { $in: ids }, dashboardId, replaced: { $ne: true } }).lean()
    : await currentLink(dashboardId);
  if (row && !row.revokedAt && DashboardShare.linkState(row) === 'live') return row;
  if (!canComeBack(row)) throw gone();
  try {
    const back = await DashboardShare.findOneAndUpdate(
      { _id: row._id, revokedAt: row.revokedAt, replaced: { $ne: true } },
      { $set: { revokedAt: null, expiresAt: endsAfter(row.validUntil) } },
      { new: true }
    ).lean();
    if (back) return back;
  } catch (err) {
    if (!isDuplicate(err)) throw err;
  }
  throw gone();
}

/** A new address with the same password and end date. The old one stops at once, for good. */
async function rotateLink(dashboard, { userId = null } = {}) {
  const known = await currentLink(dashboard._id);
  if (!known || known.revokedAt) throw fail(404, 'no_share', 'This dashboard has no link.');
  await retire({ dashboardId: dashboard._id, revokedAt: null });
  const validUntil = known.validUntil && new Date(known.validUntil) > new Date() ? known.validUntil : null;
  try {
    return await insertLink({
      dashboardId: dashboard._id,
      workspaceId: dashboard.workspaceId,
      organizationId: dashboard.organizationId,
      userId,
      passwordHash: known.passwordHash,
      validUntil,
    });
  } catch (err) {
    // Two people asked for a new address at once: both get the same one.
    const row = isDuplicate(err) ? await currentLink(dashboard._id) : null;
    if (!row) throw err;
    return row;
  }
}

/** Map<dashboard id, row>: the newest link of each dashboard of a workspace. */
async function linksOf(workspaceId) {
  const rows = await DashboardShare.find({ workspaceId, replaced: { $ne: true }, expiresAt: { $gt: new Date() } })
    .sort({ createdAt: -1, _id: -1 })
    .lean();
  const out = new Map();
  for (const row of rows) if (!out.has(String(row.dashboardId))) out.set(String(row.dashboardId), row);
  return out;
}

// ─── Password ───────────────────────────────────────────────────
//
// Ten wrong tries in 15 minutes close the password check for that visitor, and
// many from everywhere close it for the link: a few strangers must not keep the
// client out. The counters are in the database, so a restart or a second
// process opens nothing. A try is counted BEFORE the slow compare and given
// back when it was right, so many tries at once cannot all slip through.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_WRONG = 10;
const MAX_WRONG_LINK = 40;
const MAX_KEYS = 10000;

// A page asks for each tab and each range: a password that was right a moment
// ago is not compared again (bcrypt is slow on purpose), and a stranger's wrong
// tries never lock out somebody who is already in. Every good call starts the
// time again, so an open page stays open.
const PASSED_MS = 60 * 60 * 1000;
const passed = new Map(); // proof -> until
const comparing = new Map(); // visitor and proof -> promise: an office that opens the page at once is one try
const processSecret = crypto.randomBytes(32);
const proofOf = (share, password) => crypto.createHmac('sha256', processSecret).update(`${share.passwordHash}\n${password}`).digest('base64');

function trim(map, isOld) {
  if (map.size < MAX_KEYS) return;
  for (const [key, value] of map) if (isOld(value)) map.delete(key);
  while (map.size >= MAX_KEYS) map.delete(map.keys().next().value);
}

function letIn(proof) {
  const now = Date.now();
  passed.delete(proof);
  trim(passed, (until) => until <= now);
  passed.set(proof, now + PASSED_MS);
  return 'ok';
}

async function tryPassword(share, password, visitor) {
  // An IPv6 customer owns thousands of addresses: their network is one visitor.
  const who = networkKey(visitor) || visitor;
  const counters = [['password', share._id, who], ['password', share._id]];
  // The visitor first: tries of somebody who is already closed out do not count for the link.
  if ((await limits.add(counters[0], WINDOW_MS)).n > MAX_WRONG) return 'locked';
  if ((await limits.add(counters[1], WINDOW_MS)).n > MAX_WRONG_LINK) return 'locked';
  const right = await require('bcrypt').compare(password, share.passwordHash).catch(() => false);
  if (!right) return 'wrong';
  await Promise.all(counters.map((c) => limits.add(c, WINDOW_MS, { by: -1 })));
  return 'ok';
}

/** 'ok' | 'required' | 'wrong' | 'locked' for the value of the x-report-password header. */
async function checkPassword(share, headerValue, visitor = 'unknown') {
  if (!share.passwordHash) return 'ok';
  const password = rules().decodeLinkPassword(headerValue);
  if (password === undefined || password === '') return 'required';
  if (typeof password !== 'string' || password.length > 128) return 'wrong';
  const proof = proofOf(share, password);
  if (passed.get(proof) > Date.now()) return letIn(proof);
  const key = `${visitor}|${proof}`;
  if (!comparing.has(key)) comparing.set(key, tryPassword(share, password, visitor).finally(() => comparing.delete(key)));
  const answer = await comparing.get(key);
  return answer === 'ok' ? letIn(proof) : answer;
}

// ─── Views ──────────────────────────────────────────────────────

const VIEW_GAP_MS = 30 * 60 * 1000;
const seen = new Map(); // keyed hash of link + visitor -> until. Never leaves this process.

/**
 * Count an open, once per visitor and half hour, so a reload is not a new
 * view. Only the count and the time are stored. Never rejects. Returns true
 * when it was counted.
 */
async function countView(share, visitor) {
  const now = Date.now();
  const key = crypto.createHmac('sha256', processSecret).update(`${share._id}\n${visitor}`).digest('base64');
  if (seen.get(key) > now) return false;
  trim(seen, (until) => until <= now);
  seen.set(key, now + VIEW_GAP_MS);
  try {
    await DashboardShare.updateOne({ _id: share._id }, { $inc: { views: 1 }, $set: { lastViewAt: new Date(now) } }, { timestamps: false });
    return true;
  } catch (err) {
    console.warn('[dashboards] view not counted:', err.message);
    return false;
  }
}

/** For tests. */
function _reset() {
  passed.clear();
  seen.clear();
}

module.exports = {
  EXPIRY_DAYS,
  GRACE_DAYS,
  PASSWORD_MIN,
  MAX_WRONG,
  MAX_WRONG_LINK,
  currentLink,
  linkInfo,
  turnOn,
  changeLink,
  turnOff,
  restoreLink,
  rotateLink,
  linksOf,
  checkPassword,
  countView,
  _reset,
};
