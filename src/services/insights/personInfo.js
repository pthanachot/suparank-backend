'use strict';

/**
 * Who is behind a user id, for the tracking: organization, plan, and a reason
 * not to count this person. Asked only when a buffer is written, never during
 * a request, and for many people with a handful of queries.
 */
const User = require('../../models/User');
const Organization = require('../../models/Organization');
const OrgMember = require('../../models/OrgMember');
const WorkspaceMember = require('../../models/WorkspaceMember');
const Workspace = require('../../models/Workspace');
const Subscription = require('../../models/Subscription');
const tierService = require('../tierService');
const { excludedUserIds } = require('../analyticsExclusions');
const { isForgotten } = require('./forgotten');

const TTL_MS = 5 * 60 * 1000;
const MAX = 5000;

/** A small cache: entries live 5 minutes, the oldest go first when it is full. */
function cache() {
  const map = new Map();
  return {
    get(key) {
      const hit = map.get(key);
      return hit && Date.now() - hit.at < TTL_MS ? hit.value : undefined;
    },
    set(key, value) {
      map.delete(key);
      map.set(key, { value, at: Date.now() });
      if (map.size > MAX) map.delete(map.keys().next().value);
    },
    delete: (key) => map.delete(key),
    clear: () => map.clear(),
  };
}

const personCache = cache();
const planCache = cache();

const GONE = Object.freeze({ org: null, plan: 'free', skip: 'gone' });

/** 'pro-yearly' to 'professional'. */
function tierOf(planId) {
  const tier = String(planId || 'free').split('-')[0];
  return tier === 'pro' ? 'professional' : tier;
}

const PLAN_FIELDS = 'organizationId planId status pastDueSince currentPeriodStart trialStartedAt trialEndsAt trialConvertedAt';

/** The plan of every organization: Map of id to free, standard, professional or agency. */
async function plansOf(orgIds) {
  const out = new Map();
  const ask = [];
  for (const id of new Set(orgIds.filter(Boolean).map(String))) {
    const hit = planCache.get(id);
    if (hit) out.set(id, hit);
    else ask.push(id);
  }
  if (ask.length) {
    const subs = await Subscription.find({ organizationId: { $in: ask } }).select(PLAN_FIELDS).lean();
    const paid = new Map(subs.filter((s) => tierService.isPaidSubscription(s)).map((s) => [String(s.organizationId), tierOf(s.planId)]));
    for (const id of ask) {
      const plan = paid.get(id) || 'free';
      planCache.set(id, plan);
      out.set(id, plan);
    }
  }
  return out;
}

const groupBy = (rows, key) => {
  const map = new Map();
  for (const row of rows) {
    const id = String(row[key]);
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(row);
  }
  return map;
};

/**
 * True for a person whose every access is a client seat of somebody else's
 * agency. An assigned member's own row says 'viewer'; the role that counts is
 * the one on each workspace. An owner is a customer, never a client.
 */
function onlyClient(owned, orgSeats, workspaceSeats) {
  if (owned.length || (!orgSeats.length && !workspaceSeats.length)) return false;
  const perOrg = groupBy(workspaceSeats, 'organizationId');
  const seatIsClient = (seat) => {
    if (seat.role === 'client') return true;
    if ((seat.accessScope || 'all') !== 'assigned') return false;
    const grants = perOrg.get(String(seat.organizationId)) || [];
    return grants.length > 0 && grants.every((g) => g.role === 'client');
  };
  if (!orgSeats.every(seatIsClient)) return false;
  const known = new Set(orgSeats.map((s) => String(s.organizationId)));
  return workspaceSeats.filter((g) => !known.has(String(g.organizationId))).every((g) => g.role === 'client');
}

async function load(ids) {
  const [users, staff, owned, orgSeats, workspaceSeats] = await Promise.all([
    User.find({ _id: { $in: ids } }).select('status activeWorkspaceId createdAt').lean(),
    excludedUserIds(),
    Organization.find({ ownerId: { $in: ids } }).select('ownerId isPersonal').sort({ createdAt: 1 }).lean(),
    OrgMember.find({ userId: { $in: ids }, status: 'active' }).select('userId organizationId role accessScope').lean(),
    WorkspaceMember.find({ userId: { $in: ids }, status: 'active' }).select('userId organizationId role').lean(),
  ]);
  const active = users.map((u) => u.activeWorkspaceId).filter(Boolean);
  const workspaces = active.length ? await Workspace.find({ _id: { $in: active } }).select('organizationId').lean() : [];
  const orgOfWorkspace = new Map(workspaces.map((w) => [String(w._id), w.organizationId]));
  const userById = new Map(users.map((u) => [String(u._id), u]));
  const staffIds = new Set(staff.map(String));
  const ownedBy = groupBy(owned, 'ownerId');
  const seatsOf = groupBy(orgSeats, 'userId');
  const grantsOf = groupBy(workspaceSeats, 'userId');

  const found = new Map();
  for (const id of ids) {
    const user = userById.get(id);
    if (!user || user.status === 'deleted') { found.set(id, GONE); continue; }
    const mine = ownedBy.get(id) || [];
    const seats = seatsOf.get(id) || [];
    const grants = grantsOf.get(id) || [];
    const org = (user.activeWorkspaceId && orgOfWorkspace.get(String(user.activeWorkspaceId)))
      || (mine.find((o) => o.isPersonal) || mine[0])?._id
      || seats[0]?.organizationId || grants[0]?.organizationId || null;
    const skip = staffIds.has(id) ? 'staff' : onlyClient(mine, seats, grants) ? 'client' : null;
    found.set(id, { org: org ? String(org) : null, plan: 'free', skip, createdAt: user.createdAt });
  }
  const plans = await plansOf([...found.values()].map((p) => p.org));
  for (const [id, person] of found) {
    if (person !== GONE) found.set(id, { ...person, plan: plans.get(person.org) || 'free' });
  }
  return found;
}

/**
 * @param {Array<string|ObjectId>} userIds
 * @returns {Promise<Map<string, { org: string|null, plan: string, skip: 'staff'|'client'|'gone'|null, createdAt?: Date }>>}
 */
async function people(userIds) {
  const out = new Map();
  const ask = [];
  for (const id of new Set(userIds.filter(Boolean).map(String))) {
    const hit = isForgotten(id) ? GONE : personCache.get(id);
    if (hit) out.set(id, hit);
    else ask.push(id);
  }
  for (let i = 0; i < ask.length; i += 1000) {
    for (const [id, person] of await load(ask.slice(i, i + 1000))) {
      personCache.set(id, person);
      // Deleted while we were asking: the answer from before does not count.
      out.set(id, isForgotten(id) ? GONE : person);
    }
  }
  return out;
}

const personInfo = async (userId) => (await people([userId])).get(String(userId));

function forgetPerson(userId) { personCache.delete(String(userId)); }

/** Test seam. */
function _reset() { personCache.clear(); planCache.clear(); }

module.exports = { people, personInfo, plansOf, onlyClient, tierOf, PLAN_FIELDS, forgetPerson, _reset };
