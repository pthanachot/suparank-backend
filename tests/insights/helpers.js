/**
 * People, organizations and records for the tests of our usage statistics.
 * Rows are written past Mongoose, so a test can say when something happened.
 */
process.env.ACCESS_TOKEN_SECRET = 'insights-test-secret';
process.env.ADMIN_EMAILS = 'boss@example.com';
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_insights';
delete process.env.USAGE_TRACKING;
delete process.env.INSIGHTS_COUNT_TEST_PAYMENTS;

const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const db = require('../helpers/memoryMongo');
const trackingNotice = require('../../src/config/trackingNotice');

const model = (name) => require(`../../src/models/${name}`);
const service = (name) => require(`../../src/services/insights/${name}`);
const DAY = 24 * 60 * 60 * 1000;
const HOUR = DAY / 24;
const id = () => new mongoose.Types.ObjectId();
/** Midnight UTC `n` days ago, plus hours. */
const ago = (days, hours = 0) => new Date(Math.floor(Date.now() / DAY) * DAY - days * DAY + hours * HOUR);

let seq = 1000;

async function put(name, doc) {
  const row = { _id: id(), ...doc };
  await model(name).collection.insertOne(row);
  return row;
}

/** An organization with one workspace. */
async function org(ownerId, { at = ago(1), personal = true } = {}) {
  const n = seq += 1;
  const o = await put('Organization', { ownerId, name: `Org ${n}`, slug: `org-${n}`, isPersonal: personal, createdAt: at });
  const w = await put('Workspace', { organizationId: o._id, userId: ownerId, workspaceNumber: seq += 1, name: `Main ${n}`, createdAt: at });
  return { ...o, ws: w };
}

/** A user with an own organization (own: false for none). The user id starts with its time, as in real life. */
async function person({ at = ago(1), email, verified = true, own = true, ...more } = {}) {
  const n = seq += 1;
  const _id = new mongoose.Types.ObjectId(Math.floor(at / 1000).toString(16).padStart(8, '0') + id().toString().slice(8));
  await model('User').collection.insertOne({
    _id, userId: n, email: email || `p${n}@example.com`, verified, status: 'active', tokenVersion: 0, createdAt: at, ...more,
  });
  const o = own ? await org(_id, { at }) : null;
  return { _id, id: String(_id), number: n, email: email || `p${n}@example.com`, org: o, ws: o?.ws, at };
}

const seat = (organizationId, userId, role = 'editor', more = {}) => put('OrgMember', { organizationId, userId, role, status: 'active', createdAt: new Date(), ...more });

const token = (user, claims = {}) => jwt.sign({ userId: String(user._id), tokenVersion: 0, ...claims }, process.env.ACCESS_TOKEN_SECRET, { algorithm: 'HS256', expiresIn: '1h' });

/** A live subscription with these payments: [date, amount, more]. */
const sub = (organizationId, { payments = [], ...more } = {}) => put('Subscription', {
  organizationId, planId: 'standard-monthly', status: 'active', livemode: true, createdAt: ago(1), updatedAt: new Date(),
  paymentHistory: payments.map(([date, amount, p]) => ({ date, amount, status: 'paid', billingReason: 'subscription_create', ...p })), ...more,
});

const profile = (user) => model('JourneyProfile').findOne({ u: user._id, k: { $ne: 'v' } }).lean();
const visitor = (v) => model('JourneyProfile').findOne({ k: 'v', v }).lean();
const refresh = async (...users) => {
  const j = service('journeyService');
  await j.updateAccounts(users.map((u) => u._id), await j.startRun({ full: true }));
};

const INSIGHTS = ['UsageEvent', 'UsageDaily', 'FeatureDaily', 'JourneyProfile'];
async function start() {
  await db.connect();
  for (const name of INSIGHTS) await model(name).syncIndexes();
}

const RELEASE = Object.freeze({ RELEASED_AT: trackingNotice.RELEASED_AT, NOTICE_ENDS_AT: trackingNotice.NOTICE_ENDS_AT });
/** The notice for accounts from before the release: these dates, or over long ago, so that no test depends on today. */
const notice = (RELEASED_AT = new Date(0), NOTICE_ENDS_AT = new Date(0)) => Object.assign(trackingNotice, { RELEASED_AT, NOTICE_ENDS_AT });

/** An empty database and nothing remembered in memory. */
async function reset() {
  await db.clear();
  notice();
  for (const [tier, monthlyPrice] of [['standard', 29], ['professional', 129], ['agency', 299]]) await put('TierConfig', { tier, monthlyPrice, yearlyPrice: monthlyPrice * 10 });
  for (const name of ['addressLimit', 'usageBuffer', 'featureCounters', 'personInfo', 'forgotten', 'journeyService', 'numbers']) service(name)._reset();
  require('../../src/services/analyticsExclusions')._resetCache();
}

const vid = (n) => `visitor-${String(n).padStart(8, '0')}`;

module.exports = { db, model, service, mongoose, DAY, HOUR, id, ago, put, org, person, seat, token, sub, profile, visitor, refresh, start, reset, vid, notice, RELEASE, INSIGHTS };
