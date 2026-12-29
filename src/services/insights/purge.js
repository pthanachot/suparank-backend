'use strict';

/**
 * A deleted account takes its tracking with it: the rows of the account and of
 * the browsers it signed in with, every event of them, the feature counts of
 * the account and its organizations, and what is still in memory. Also the
 * events of the older path (/api/observe), which the journey reads as well.
 * UsageDaily holds no person and stays.
 */
const mongoose = require('mongoose');
const JourneyProfile = require('../../models/JourneyProfile');
const UsageEvent = require('../../models/UsageEvent');
const FeatureDaily = require('../../models/FeatureDaily');
const ObservationEvent = require('../../models/ObservationEvent');
const User = require('../../models/User');
const Organization = require('../../models/Organization');
const { dayOf, dayStart, addDays } = require('./dates');
const { forget } = require('./forgotten');
const { forgetPerson } = require('./personInfo');
const counters = require('./featureCounters');
const buffer = require('./usageBuffer');

const oid = (v) => new mongoose.Types.ObjectId(String(v));

/**
 * @param {{ userId?: ObjectId|string|null, orgIds?: Array<ObjectId|string> }} who
 * @returns {Promise<{ profiles: number, events: number, features: number }>}
 */
async function purgeInsights({ userId = null, orgIds = [] }) {
  const orgs = orgIds.filter(Boolean).map(oid);
  const u = userId ? oid(userId) : null;
  // First nothing new may come in, then what is being written has to end.
  forget([u, ...orgs]);
  if (u) forgetPerson(u);
  await buffer.drop({ userId: u });
  const visitorIds = u ? (await JourneyProfile.find({ k: 'v', u }).select('v').lean()).map((r) => r.v) : [];
  forget(visitorIds);
  await buffer.drop({ userId: u, visitorIds });
  await counters.drop({ userId: u, orgIds: orgs });

  const none = { deletedCount: 0 };
  const [events, features, profiles] = await Promise.all([
    u ? UsageEvent.deleteMany({ $or: [{ u }, ...(visitorIds.length ? [{ v: { $in: visitorIds } }] : [])] }) : none,
    u || orgs.length ? FeatureDaily.deleteMany({ $or: [...(u ? [{ u }] : []), ...(orgs.length ? [{ o: { $in: orgs } }] : [])] }) : none,
    u ? JourneyProfile.deleteMany({ u }) : none,
    u ? ObservationEvent.deleteMany({ userId: u }) : none,
  ]);
  return { profiles: profiles.deletedCount, events: events.deletedCount, features: features.deletedCount };
}

/** Of these user ids, the ones that no longer have an account. */
async function goneAmong(ids) {
  const list = [...new Map(ids.filter(Boolean).map((id) => [String(id), id])).values()];
  if (!list.length) return [];
  const here = new Set((await User.find({ _id: { $in: list }, status: { $ne: 'deleted' } }).select('_id').lean()).map((r) => String(r._id)));
  return list.filter((id) => !here.has(String(id)));
}

/** Of these organizations, the ones that were deleted. One that moved to a new owner stays. */
async function deletedOrgs(ids) {
  if (!ids.length) return [];
  const here = new Set((await Organization.find({ _id: { $in: ids } }).select('_id').lean()).map((r) => String(r._id)));
  return ids.filter((id) => !here.has(String(id)));
}

/**
 * Every night: rows whose user is gone, for a deletion that did not get this
 * far, or for counts another server still had in memory at that moment.
 */
async function sweepDeleted() {
  let n = 0;
  const purgeAll = async (ids, orgsOf = new Map()) => {
    for (const u of await goneAmong(ids)) {
      await purgeInsights({ userId: u, orgIds: await deletedOrgs(orgsOf.get(String(u)) || []) });
      n += 1;
    }
  };
  let after = null;
  for (;;) {
    const page = await JourneyProfile.find({ u: after ? { $gt: after } : { $exists: true } }).sort({ u: 1 }).limit(1000).select('u o').lean();
    if (!page.length) break;
    after = page[page.length - 1].u;
    await purgeAll(page.map((r) => r.u), new Map(page.filter((r) => r.o).map((r) => [String(r.u), r.o])));
  }
  const since = addDays(dayOf(Date.now()), -2);
  await purgeAll(await FeatureDaily.distinct('u', { d: { $gte: since } }));
  await purgeAll(await UsageEvent.distinct('u', { t: { $gte: dayStart(since) }, u: { $exists: true } }));
  return n;
}

module.exports = { purgeInsights, sweepDeleted };
