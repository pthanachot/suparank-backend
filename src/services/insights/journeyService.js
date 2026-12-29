'use strict';

/**
 * The rows of the funnel (JourneyProfile): one per visitor and one per account.
 *
 * The browser part (usageBuffer) writes the visitor and joins it to an account.
 * The account part, updateAccounts(), reads our own records and is run by the
 * jobs. It also fills the past, so nobody has to start a script. Every write
 * is $min, $max or $set of a value that was just counted: running twice,
 * stopping halfway or two servers at once give the same rows.
 */
const mongoose = require('mongoose');
const JourneyProfile = require('../../models/JourneyProfile');
const FeatureDaily = require('../../models/FeatureDaily');
const User = require('../../models/User');
const Organization = require('../../models/Organization');
const Subscription = require('../../models/Subscription');
const AuditLog = require('../../models/AuditLog');
const tierService = require('../tierService');
const { excludedUserIds } = require('../analyticsExclusions');
const { people, tierOf } = require('./personInfo');
const { isForgotten } = require('./forgotten');
const evidence = require('./evidence');
const payments = require('./payments');
const { DAY, dayOf, addDays } = require('./dates');

const BATCH = 200;
const PAUSE_MS = 50;
const YOUNG_DAYS = 45; // accounts this young are looked at every hour
const KEPT_DAYS = 30;
const PLANS = ['free', 'standard', 'professional', 'agency'];
const FIRST_TOUCH = ['ch', 'us', 'um', 'uc', 'rh', 'lp', 'dv', 'ft'];
const NOT_A_VISITOR = { $lt: 'v' }; // 'a' and 'm'

const str = String;
const oid = (id) => new mongoose.Types.ObjectId(str(id));
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const byId = (rows, key = '_id') => new Map(rows.map((r) => [str(r[key]), r]));
const earliest = (dates) => dates.filter(Boolean).reduce((min, d) => (!min || d < min ? d : min), null);

/**
 * Unordered bulk write in parts. When two processes make the same row at the
 * same moment one of them gets "duplicate key": the row is there now, so the
 * same update is sent once more.
 */
async function bulk(ops) {
  const col = JourneyProfile.collection;
  for (let i = 0; i < ops.length; i += 1000) {
    const part = ops.slice(i, i + 1000);
    try {
      await col.bulkWrite(part, { ordered: false });
    } catch (err) {
      const errors = [].concat(err.writeErrors || []);
      if (!errors.length || errors.some((e) => e.code !== 11000)) throw err;
      await col.bulkWrite(errors.map((e) => part[e.index]), { ordered: false });
    }
  }
}

// ─── Accounts ────────────────────────────────────────────────────

/** What every batch of one job needs, read once. */
async function startRun({ full = false } = {}) {
  const [observed, livePrices, priceMap, staff] = await Promise.all([
    full ? evidence.observedLimits() : new Map(),
    evidence.livePriceIds(),
    require('../../controllers/adminController').loadTierPriceMap(),
    excludedUserIds(),
  ]);
  return { now: new Date(), observed, livePrices, priceMap, staff: new Set(staff.map(str)) };
}

/** Answers of the welcome questions. They are keys out of a fixed list, never free text. */
const ANSWER = /^[a-z0-9_]{1,50}$/;
function answersOf(user) {
  const a = user.onboarding || {};
  const one = (v) => (ANSWER.test(v || '') ? v : undefined);
  const rs = (a.referralSources || []).filter((v) => ANSWER.test(v || ''));
  const ob = { bt: one(a.businessType), ts: one(a.teamSize), rl: one(a.role), rs: rs.length ? rs : undefined };
  for (const key of Object.keys(ob)) if (ob[key] === undefined) delete ob[key];
  return Object.keys(ob).length ? ob : null;
}

/** People whose account was made by accepting an invitation. Old accounts have no field for it, but a log line. */
async function invitedAmong(users) {
  const out = new Set(users.filter((u) => u.joinedViaInvite === true).map((u) => str(u._id)));
  const rows = await AuditLog.find({ userId: { $in: users.map((u) => u._id) }, action: 'member.join', 'meta.via': 'invite' })
    .select('userId createdAt').lean();
  const madeAt = new Map(users.map((u) => [str(u._id), +new Date(u.createdAt)]));
  // Somebody with an own account can accept an invitation later. That is not how they came.
  for (const r of rows) if (+r.createdAt - madeAt.get(str(r.userId)) < DAY) out.add(str(r.userId));
  return out;
}

/** Plan, money and payment dates of the organizations of one account. */
function moneyOf(subs, run) {
  const { subMonthlyRevenue } = require('../../controllers/adminController');
  const out = { pl: 'free', mo: 0, te: null, en: null, s12: null };
  const ends = [];
  let going = false;
  for (const sub of subs) {
    const pays = tierService.isPaidSubscription(sub, run.now);
    const plan = pays ? tierOf(sub.planId) : 'free';
    if (PLANS.indexOf(plan) > PLANS.indexOf(out.pl)) out.pl = plan;
    const first = payments.firstPayment(sub);
    out.s12 = earliest([out.s12, first]);
    const te = payments.endOfTrial(sub);
    if (te && (!out.te || te > out.te)) out.te = te;
    if (!first) continue;
    const end = payments.endOfPaying(sub, run.now);
    if (end) ends.push(end);
    else { going = true; if (pays) out.mo += subMonthlyRevenue(sub, run.priceMap); }
  }
  // Paying ends when the last of several subscriptions ends.
  if (!going && ends.length) out.en = ends.reduce((max, d) => (d > max ? d : max));
  return out;
}

/** Which organizations each user stands for: those it already holds, plus its own that nobody else holds. */
async function organizationsOf(users, rows) {
  const owned = await Organization.find({ ownerId: { $in: users.map((u) => u._id) } }).select('ownerId createdAt').sort({ createdAt: 1 }).lean();
  const holders = owned.length
    ? await JourneyProfile.find({ k: 'a', o: { $in: owned.map((o) => o._id) } }).select('u o').lean()
    : [];
  const heldBy = new Map();
  for (const h of holders) for (const o of h.o || []) heldBy.set(str(o), str(h.u));
  const out = new Map(users.map((u) => [str(u._id), { list: [...(rows.get(str(u._id))?.o || [])], first: null, added: false }]));
  for (const o of owned) {
    const mine = out.get(str(o.ownerId));
    mine.first = earliest([mine.first, o.createdAt]);
    const holder = heldBy.get(str(o._id));
    if (holder && holder !== str(o.ownerId)) continue; // it moved here, but it counts where it was
    if (mine.list.some((id) => str(id) === str(o._id))) continue;
    mine.list.push(o._id);
    mine.added = true;
  }
  return out;
}

/**
 * Makes or refreshes the rows of these accounts from our own records.
 * @param {ObjectId[]} userIds  at most BATCH
 * @param {object} run  startRun()
 */
async function updateAccounts(userIds, run) {
  const users = (await User.find({ _id: { $in: userIds }, status: { $ne: 'deleted' } })
    .select('createdAt verified joinedViaInvite lastActive onboarding').lean()).filter((u) => !isForgotten(u._id));
  if (!users.length) return 0;
  const ids = users.map((u) => u._id);
  const rows = byId(await JourneyProfile.find({ u: { $in: ids }, k: NOT_A_VISITOR }).lean(), 'u');
  const [orgs, invited, who] = await Promise.all([organizationsOf(users, rows), invitedAmong(users), people(ids)]);

  // The evidence of a step does not change once it is found: a later one is
  // later. So only accounts without the step are looked up, or with an
  // organization that was not there before.
  const needs = (u, step) => { const row = rows.get(str(u._id)); return !row?.[step] || orgs.get(str(u._id)).added; };
  const orgsOf = (list) => list.flatMap((u) => orgs.get(str(u._id)).list);
  const all = orgsOf(users);

  const started = new Map(); // user -> time of step 4
  for (const u of users) {
    const id = str(u._id);
    const { list, first } = orgs.get(id);
    const created = new Date(u.createdAt);
    started.set(id, list.length && invited.has(id) && first && first > created ? first : created);
  }
  const habitFor = users.filter((u) => {
    const row = rows.get(str(u._id));
    const young = run.now - started.get(str(u._id)) < YOUNG_DAYS * DAY;
    return !row || orgs.get(str(u._id)).added || (young && !row.s8);
  });

  const [setup, value, days, limits, checkouts, subRows] = await Promise.all([
    evidence.setup(orgsOf(users.filter((u) => needs(u, 's6')))),
    evidence.value(orgsOf(users.filter((u) => needs(u, 's7')))),
    evidence.activeDays(habitFor.flatMap((u) => orgs.get(str(u._id)).list.map((org) => ({ org, from: dayOf(started.get(str(u._id))) })))),
    evidence.limits(orgsOf(users.filter((u) => needs(u, 's9')))),
    evidence.checkouts(orgsOf(users.filter((u) => needs(u, 's11'))), run.livePrices),
    all.length ? Subscription.find({ organizationId: { $in: all } }).lean() : [],
  ]);
  const subs = byId(subRows, 'organizationId');

  const ops = [];
  for (const u of users) {
    if (isForgotten(u._id)) continue; // deleted while we were reading
    const id = str(u._id);
    const row = rows.get(id);
    const { list } = orgs.get(id);
    const own = list.map(str);
    const get = (map) => own.map((o) => map.get(o)).filter(Boolean);
    const s4 = started.get(id);
    const min = {};
    const set = { k: list.length ? 'a' : 'm' };
    const unset = {};
    const put = (key, v) => { if (v === null || v === undefined || v === '') unset[key] = ''; else set[key] = v; };

    // A member who later makes an own organization starts again as an account.
    if (row && row.k === 'm' && set.k === 'a') set.s4 = s4;
    else min.s4 = s4;
    if (u.verified) { if (set.s4) set.s5 = s4; else min.s5 = s4; }

    if (list.length) {
      set.o = list;
      min.s6 = earliest(get(setup).map((e) => e.at));
      const first = get(value).reduce((best, e) => (!best || e.at < best.at ? e : best), null);
      if (first && (!row?.s7 || first.at < row.s7)) { min.s7 = first.at; set.ff = first.f; }
      min.s8 = evidence.thirdDay(get(days));
      min.s9 = earliest([...get(limits), ...get(run.observed)]);
      min.s11 = earliest(get(checkouts));

      const money = moneyOf(own.map((o) => subs.get(o)).filter(Boolean), run);
      const s12 = earliest([row?.s12, money.s12]);
      min.s12 = money.s12;
      // Paid once, and now there is no subscription at all: it ended when we first noticed.
      const en = s12 && !money.s12 ? row?.en || run.now : money.en;
      const kept = s12 ? new Date(+s12 + KEPT_DAYS * DAY) : null;
      if (kept && kept <= run.now && (!en || en >= kept)) min.s13 = kept;
      set.pl = money.pl;
      set.mo = money.mo;
      put('te', money.te);
      put('en', en);
    }
    put('ob', answersOf(u));
    const skip = run.staff.has(id) ? 'staff' : who.get(id)?.skip;
    put('x', skip === 'staff' || skip === 'client' ? skip : null);
    for (const key of Object.keys(min)) if (!min[key]) delete min[key];

    ops.push({
      updateOne: {
        filter: { u: u._id, k: NOT_A_VISITOR },
        update: {
          ...(Object.keys(min).length ? { $min: min } : {}),
          $set: set,
          ...(Object.keys(unset).length ? { $unset: unset } : {}),
          ...(u.lastActive ? { $max: { la: dayOf(u.lastActive) } } : {}),
        },
        upsert: true,
      },
    });
  }
  await bulk(ops);
  await copyToVisitors(ids);
  return users.length;
}

/**
 * The visitor rows of these accounts get the time of sign-up and of the first
 * payment, and the word "staff" when the account is staff (or lose it).
 */
async function copyToVisitors(userIds) {
  const visitors = await JourneyProfile.find({ k: 'v', u: { $in: userIds } }).select('v u s1 s4 s12 x').lean();
  if (!visitors.length) return;
  const accounts = byId(await JourneyProfile.find({ u: { $in: userIds }, k: NOT_A_VISITOR }).select('u s4 s12 x').lean(), 'u');
  const ops = [];
  for (const v of visitors) {
    const a = accounts.get(str(v.u));
    if (!a) continue;
    const set = {};
    const unset = {};
    for (const s of ['s4', 's12']) if (a[s] && +a[s] !== +(v[s] || 0)) set[s] = a[s];
    const outside = a.x === 'staff' || a.x === 'client';
    if (outside && v.x !== a.x) set.x = a.x;
    if (!outside && (v.x === 'staff' || v.x === 'client')) {
      if (v.s1 && a.s4 && a.s4 < v.s1) set.x = 'returning';
      else unset.x = '';
    }
    if (!Object.keys(set).length && !Object.keys(unset).length) continue;
    ops.push({ updateOne: { filter: { _id: v._id }, update: {
      ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}),
    } } });
  }
  await bulk(ops);
}

// ─── From the browser ────────────────────────────────────────────

/** Account rows of these users, made when they are missing. Map of user id to row. */
async function ensureProfiles(userIds) {
  const find = (ids) => JourneyProfile.find({ u: { $in: ids }, k: NOT_A_VISITOR }).lean();
  const ids = userIds.map(oid);
  const rows = byId(await find(ids), 'u');
  const missing = ids.filter((id) => !rows.has(str(id)));
  if (missing.length) {
    const run = await startRun();
    for (let i = 0; i < missing.length; i += BATCH) await updateAccounts(missing.slice(i, i + BATCH), run);
    for (const row of await find(missing)) rows.set(str(row.u), row);
  }
  return rows;
}

const joined = new Set(); // 'visitor|user' pairs this process has already looked at
const MAX_JOINED = 20000;

/**
 * Connects visitors with the account they signed in to.
 * @param {Array<[string, string]>} pairs  visitor id and user id
 */
async function joinVisitors(pairs) {
  const news = pairs.filter(([v, u]) => !joined.has(`${v}|${u}`));
  if (!news.length) return;
  const accounts = await ensureProfiles([...new Set(news.map(([, u]) => u))]);
  const visitors = byId(await JourneyProfile.find({ k: 'v', v: { $in: news.map(([v]) => v) } }).lean(), 'v');
  const taken = new Set((await JourneyProfile.find({ k: 'v', u: { $in: news.map(([, u]) => oid(u)) }, x: { $exists: false } }).select('u').lean())
    .map((r) => str(r.u)));

  const ops = [];
  const done = [];
  for (const [v, u] of news) {
    const visitor = visitors.get(v);
    const account = accounts.get(u);
    // No row yet (the day's limit) or no page view yet: the next batch tries again.
    if (!account || !visitor?.s1 || isForgotten(u)) continue;
    done.push(`${v}|${u}`);
    // A shared computer belongs to the first account.
    if (visitor.u) continue;
    visitor.u = account.u;
    const set = { u: account.u };
    if (account.s4) set.s4 = account.s4;
    if (account.s12) set.s12 = account.s12;
    if (!visitor.x) {
      if (account.s4 && account.s4 < visitor.s1) set.x = 'returning'; // an old customer is not a new visitor
      else if (taken.has(u)) set.x = 'device';
      else {
        taken.add(u);
        const min = {};
        for (const s of ['s1', 's2', 's3']) if (visitor[s]) min[s] = visitor[s];
        const first = {};
        for (const key of FIRST_TOUCH) if (visitor[key] && !account[key]) first[key] = visitor[key];
        ops.push({ updateOne: { filter: { _id: account._id }, update: { $min: min, ...(Object.keys(first).length ? { $set: first } : {}) } } });
      }
    }
    ops.push({ updateOne: { filter: { k: 'v', v, u: { $exists: false } }, update: { $set: set } } });
  }
  await bulk(ops);
  if (joined.size + done.length > MAX_JOINED) joined.clear();
  for (const key of done) joined.add(key);
}

/** Step 10 (opened a page with prices, signed in) and the last active day. */
async function markFromBrowser({ plansAt, activeOn, who }) {
  const ops = [...activeOn].map(([u, day]) => ({ updateOne: { filter: { u: oid(u), k: NOT_A_VISITOR }, update: { $max: { la: day } } } }));
  if (plansAt.size) {
    const own = new Set((await JourneyProfile.find({ k: 'a', u: { $in: [...plansAt.keys()].map(oid) } }).select('u').lean()).map((r) => str(r.u)));
    for (const [u, t] of plansAt) {
      const org = who.get(u)?.org;
      if (!own.has(u) && !org) continue;
      // A member's step counts for the account of the organization.
      const filter = own.has(u) ? { k: 'a', u: oid(u) } : { k: 'a', o: oid(org) };
      ops.push({ updateOne: { filter, update: { $min: { s10: new Date(t) } } } });
    }
  }
  await bulk(ops);
}

// ─── Jobs ────────────────────────────────────────────────────────

/** Updates many accounts in small parts with a pause between them. */
async function updateMany(userIds, run) {
  let n = 0;
  for (let i = 0; i < userIds.length; i += BATCH) {
    if (i) await wait(PAUSE_MS);
    n += await updateAccounts(userIds.slice(i, i + BATCH), run);
  }
  return n;
}

/** All user ids, oldest first, 1,000 at a time. */
async function eachUserPage(visit) {
  let after = null;
  for (;;) {
    // Ids only, so the index answers it and no user is read (pictures make them big).
    const page = await User.find(after ? { _id: { $gt: after } } : {}).sort({ _id: 1 }).limit(1000).select('_id').lean();
    if (!page.length) return;
    await visit(page.map((u) => u._id));
    after = page[page.length - 1]._id;
  }
}

/** Accounts without a row: on the first start everybody, later only those a job missed. */
async function fillMissing() {
  const run = await startRun({ full: true });
  let n = 0;
  await eachUserPage(async (ids) => {
    const known = new Set((await JourneyProfile.find({ u: { $in: ids }, k: NOT_A_VISITOR }).select('u').lean()).map((r) => str(r.u)));
    n += await updateMany(ids.filter((id) => !known.has(str(id))), run);
  });
  return n;
}

/** Every hour: young accounts, accounts that did something since yesterday, changed subscriptions. */
async function refreshRecent() {
  const now = Date.now();
  const since = addDays(dayOf(now), -1);
  const [young, activeUsers, activeOrgs, changed] = await Promise.all([
    // An id starts with the time it was made. createdAt has no index.
    User.find({ _id: { $gte: mongoose.Types.ObjectId.createFromTime(Math.floor((now - YOUNG_DAYS * DAY) / 1000)) } }).select('_id').lean(),
    FeatureDaily.distinct('u', { d: { $gte: since } }),
    FeatureDaily.distinct('o', { d: { $gte: since } }),
    Subscription.find({ updatedAt: { $gte: new Date(now - 2 * DAY) } }).select('organizationId').lean(),
  ]);
  const orgIds = [...activeOrgs, ...changed.map((s) => s.organizationId)].filter(Boolean);
  const [holders, owners] = orgIds.length ? await Promise.all([
    JourneyProfile.find({ k: 'a', o: { $in: orgIds } }).select('u').lean(),
    Organization.find({ _id: { $in: orgIds } }).select('ownerId').lean(),
  ]) : [[], []];
  const ids = new Map();
  for (const id of [...young.map((u) => u._id), ...activeUsers, ...holders.map((h) => h.u), ...owners.map((o) => o.ownerId)]) if (id) ids.set(str(id), id);
  return updateMany([...ids.values()], await startRun({ full: true }));
}

/** Every night: all accounts. */
async function refreshAll() {
  const run = await startRun({ full: true });
  let n = 0;
  await eachUserPage(async (ids) => { n += await updateMany(ids, run); });
  return n;
}

/** Test seam. */
const _reset = () => joined.clear();

module.exports = {
  bulk, startRun, updateAccounts, ensureProfiles, joinVisitors, markFromBrowser, fillMissing, refreshRecent, refreshAll, _reset, BATCH,
};
