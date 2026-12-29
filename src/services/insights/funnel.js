'use strict';

/**
 * The funnel, its breakdown, the weeks and the list of accounts that stopped
 * at a step. Reads JourneyProfile only.
 *
 * Visitors (steps 1 to 4) are people who accepted analytics cookies. Accounts
 * (steps 4 to 13) are everyone. The two are never subtracted from each other.
 */
const JourneyProfile = require('../../models/JourneyProfile');
const FeatureDaily = require('../../models/FeatureDaily');
const User = require('../../models/User');
const { DAY, dayOf, dayStart, addDays, weekOf } = require('./dates');
const { asJson } = require('./range');
const { ENOUGH, round, share, shareOf, median, meta } = require('./numbers');
const { DEVICES, LABELS } = require('./labels');

// [step, field, days a person has for it]. Contract 3.7.
const VISITORS = [['visited', 's1', 0], ['interest', 's2', 7], ['signup_start', 's3', 7], ['account', 's4', 7]];
const ACCOUNTS = [['account', 's4', 0], ['verified', 's5', 1], ['setup', 's6', 7], ['value', 's7', 14],
  ['habit', 's8', 14], ['checkout', 's11', 30], ['paid', 's12', 7], ['kept', 's13', 31]];
// Shown beside the main line. Skipping them is not a loss.
const BESIDE = [['limit', 's9'], ['plans', 's10']];

const WORDS = {
  visited: [1, 'Visited the site', 'browser'], interest: [2, 'Showed interest', 'browser'], signup_start: [3, 'Started sign-up', 'browser'],
  account: [4, 'Account created', 'server'], verified: [5, 'Email confirmed', 'server'], setup: [6, 'Set up', 'server'], value: [7, 'First value', 'server'],
  habit: [8, 'Active on 3 days', 'server'], limit: [9, 'Met a limit', 'server'], plans: [10, 'Opened plans or billing', 'browser'],
  checkout: [11, 'Started checkout', 'server'], paid: [12, 'Paid', 'server'], kept: [13, 'Still paying after 30 days', 'server'],
};
const SHOWN = ['account', 'setup', 'value', 'habit', 'checkout', 'paid', 'kept']; // in breakdown and weeks
const STUCK = ['setup', 'value', 'habit', 'checkout', 'paid', 'kept'];
const at = Object.fromEntries(ACCOUNTS.map(([id], j) => [id, j]));

// ─── The rules of counting ───────────────────────────────────────

/** The furthest step a row reached. A later step counts for the earlier ones, so numbers never go up. */
function reached(r, S) {
  for (let j = S.length - 1; j > 0; j--) if (r[S[j][1]]) return j;
  return 0;
}

/** When the clock of step j starts: the latest earlier step that has a time. For the habit always step 4. */
function start(r, S, j) {
  if (S[j][0] === 'habit') return +r.s4;
  for (let i = j - 1; i >= 0; i--) if (r[S[i][1]]) return +r[S[i][1]];
  return NaN;
}

/** Until when a row has time for step j. A running trial gives time until 3 days after its end. */
function limit(r, S, j) {
  const end = start(r, S, j) + S[j][2] * DAY;
  return S[j][0] === 'paid' && r.te ? Math.max(end, +r.te + 3 * DAY) : end;
}

/** Stopped before step j: still has time ('running') or not ('lost'). */
function stateAt(r, S, j, now) {
  if (S[j][0] === 'kept' && r.en) return 'lost';
  return now < limit(r, S, j) ? 'running' : 'lost';
}

/** Counts of every main step. */
function tally(rows, S, now) {
  const steps = S.map(() => ({ count: 0, direct: 0, running: 0, lost: 0, hours: [], over: 0, made: 0 }));
  for (const r of rows) {
    const far = reached(r, S);
    for (let j = 0; j <= far; j++) steps[j].count += 1;
    if (far + 1 < S.length) steps[far + 1][stateAt(r, S, far + 1, now)] += 1;
    for (let j = 0; j < S.length; j++) {
      const own = r[S[j][1]];
      if (own) steps[j].direct += 1;
      if (!j) continue;
      const before = r[S[j - 1][1]];
      if (own && before && own >= before) steps[j].hours.push((own - before) / 3600000);
      if (far >= j - 1) {
        const end = limit(r, S, j);
        if (now >= end) {
          steps[j].over += 1;
          if (own ? +own <= end : far > j) steps[j].made += 1;
        }
      }
    }
  }
  return steps;
}

function stepJson(id, over = {}) {
  const [n, label, source] = WORDS[id];
  return {
    id, n, label, source, optional: false, count: 0, direct: 0, running: 0, lost: 0, shareOfPrevious: null, shareOfAll: null,
    medianHours: null, previousCount: 0, inTime: null, biggestLoss: false, ...over,
  };
}

const hoursOf = (list) => { const m = median(list); return m === null ? null : round(m, 1); };

/** The steps of one block, with the period before next to them. */
function block(rows, before, S, now) {
  const [mine, old] = [tally(rows, S, now), tally(before, S, now)];
  const total = mine[0].count;
  let worst = 0;
  let worstAt = -1;
  for (let j = 1; j < S.length; j++) {
    const base = mine[j - 1].count;
    if (base >= ENOUGH && mine[j].lost > 0 && mine[j].lost / base > worst) { worst = mine[j].lost / base; worstAt = j; }
  }
  return S.map(([id], j) => stepJson(id, {
    count: mine[j].count,
    direct: mine[j].direct,
    running: mine[j].running,
    lost: mine[j].lost,
    shareOfPrevious: j ? share(mine[j].count, mine[j - 1].count) : null,
    shareOfAll: share(mine[j].count, total),
    medianHours: j ? hoursOf(mine[j].hours) : null,
    previousCount: old[j].count,
    inTime: j ? { now: shareOf(mine[j].made, mine[j].over), before: shareOf(old[j].made, old[j].over) } : null,
    biggestLoss: j === worstAt,
  }));
}

/** Met a limit, opened the plans: how many did, and how long after sign-up. */
function besides(rows, before) {
  return BESIDE.map(([id, s]) => {
    const have = rows.filter((r) => r[s]);
    return stepJson(id, {
      optional: true,
      count: have.length,
      direct: have.length,
      shareOfAll: share(have.length, rows.length),
      medianHours: hoursOf(have.filter((r) => r[s] >= r.s4).map((r) => (r[s] - r.s4) / 3600000)),
      previousCount: before.filter((r) => r[s]).length,
    });
  });
}

// ─── Reading ─────────────────────────────────────────────────────

const field = (key) => ({ projection: { _id: 0, ...Object.fromEntries(key.map((k) => [k, 1])) } });
const STEPS_V = ['s1', 's2', 's3', 's4'];
const STEPS_A = ['s4', 's5', 's6', 's7', 's8', 's9', 's10', 's11', 's12', 's13', 'te', 'en'];

/** Rows of one kind whose first step is in the period. Read without Mongoose: there can be tens of thousands. */
function rowsOf(k, period, filters, more = []) {
  const first = k === 'v' ? 's1' : 's4';
  const where = { k, [first]: { $gte: period.from, $lte: period.to }, x: { $exists: false } };
  if (filters.channel) where.ch = filters.channel;
  if (filters.device) where.dv = Object.keys(DEVICES).find((d) => DEVICES[d] === filters.device);
  if (filters.plan) where.pl = filters.plan;
  if (filters.tool) where.ft = filters.tool;
  return JourneyProfile.collection.find(where, { ...field([...(k === 'v' ? STEPS_V : STEPS_A), ...more]), batchSize: 10000 }).toArray();
}

/** Visitors have no plan. With this filter their block is empty and says so with null. */
const visitorsOf = (period, filters, more) => (filters.plan ? null : rowsOf('v', period, filters, more));

async function notes(range, accounts, now) {
  const inRange = (s) => ({ [s]: { $gte: range.from, $lte: range.to } });
  const [codes, members, out] = await Promise.all([
    FeatureDaily.aggregate([
      { $match: { d: { $gte: range.first, $lte: range.last }, f: 'account', a: 'code' } },
      { $group: { _id: null, n: { $sum: '$ok' } } },
    ]),
    JourneyProfile.countDocuments({ k: 'm', ...inRange('s4'), x: { $exists: false } }),
    JourneyProfile.aggregate([
      { $match: { $or: [{ k: 'v', ...inRange('s1') }, { k: 'a', ...inRange('s4') }, { k: 'm', ...inRange('s4') }], x: { $exists: true } } },
      { $group: { _id: '$x', n: { $sum: 1 } } },
    ]),
  ]);
  const excluded = { returning: 0, device: 0, staff: 0, client: 0 };
  for (const { _id, n } of out) excluded[_id] = n;
  return { codesRequested: codes[0]?.n || 0, inTrial: accounts.filter((r) => r.te && +r.te > now && !r.s12).length, members, excluded };
}

/** 5.1 GET /funnel */
async function funnel({ range, previous, filters }) {
  const now = Date.now();
  const [visitors, oldVisitors, accounts, oldAccounts, about] = await Promise.all([
    visitorsOf(range, filters), visitorsOf(previous, filters), rowsOf('a', range, filters), rowsOf('a', previous, filters), meta(),
  ]);
  const main = block(accounts, oldAccounts, ACCOUNTS, now);
  main.splice(at.checkout, 0, ...besides(accounts, oldAccounts));
  const seen = visitors && block(visitors, oldVisitors, VISITORS, now);
  if (seen) Object.assign(seen[3], { label: 'Created an account', source: 'browser' });
  return {
    range: asJson(range),
    previous: asJson(previous),
    meta: about,
    filters,
    visitors: seen && { counts: 'visitors', source: 'browser', total: visitors.length, steps: seen },
    accounts: { counts: 'accounts', source: 'server', total: accounts.length, steps: main },
    notes: await notes(range, accounts, now),
  };
}

// How to read a dimension from a row. `visitors: false`: a visitor does not have it.
const DIMENSIONS = {
  channel: { fields: ['ch'], of: (r) => r.ch },
  landing: { fields: ['lp'], of: (r) => r.lp },
  device: { fields: ['dv'], of: (r) => DEVICES[r.dv] },
  tool: { fields: ['ft'], of: (r) => r.ft },
  campaign: { fields: ['uc'], of: (r) => r.uc },
  referrer: { fields: ['rh'], of: (r) => r.rh },
  feature: { fields: ['ff'], of: (r) => r.ff, visitors: false },
  plan: { fields: ['pl'], of: (r) => r.pl, visitors: false },
  businessType: { fields: ['ob'], of: (r) => r.ob?.bt, visitors: false },
  teamSize: { fields: ['ob'], of: (r) => r.ob?.ts, visitors: false },
  role: { fields: ['ob'], of: (r) => r.ob?.rl, visitors: false },
  // One account can name several.
  referral: { fields: ['ob'], of: (r) => r.ob?.rs, visitors: false },
};
const BREAKDOWNS = ['channel', 'landing', 'device', 'tool', 'feature', 'plan', 'businessType', 'teamSize', 'role', 'referral'];
const NO_VALUE = { feature: 'None yet', campaign: 'No campaign or not known', referrer: 'No referrer or not known', tool: 'No tool or not known',
  businessType: 'Not answered', teamSize: 'Not answered', role: 'Not answered', referral: 'Not answered' };

/**
 * Visitors and accounts by one dimension: Map of key (or null) to what
 * `countAccount` made of the accounts, and the visitors.
 */
function grouped(by, visitors, accounts, emptyCounts, countAccount) {
  const groups = new Map();
  const group = (key) => {
    const k = key || null;
    if (!groups.has(k)) groups.set(k, { key: k, visitors: 0, signedUp: 0, ...emptyCounts() });
    return groups.get(k);
  };
  const { of } = DIMENSIONS[by];
  for (const r of visitors || []) {
    const g = group(of(r));
    g.visitors += 1;
    if (r.s4) g.signedUp += 1;
  }
  for (const r of accounts) {
    const keys = of(r);
    for (const key of Array.isArray(keys) ? keys : [keys]) countAccount(group(key), r);
  }
  return groups;
}

const labelFor = (by, key) => (key === null ? NO_VALUE[by] || 'Not known' : LABELS[by](key));

/** What a row says about visitors. Null: this dimension or filter has none, or nobody in the "not known" row. */
function visitorFields(g, counted) {
  if (!counted || (g.key === null && !g.visitors)) return { visitors: null, visitorsSignedUp: null, signUpShare: null };
  return { visitors: g.visitors, visitorsSignedUp: g.signedUp, signUpShare: share(g.signedUp, g.visitors) };
}

/** Most accounts first, then most visitors. "Not known" stays at the end, also when the list is cut. */
function inOrder(groups, accountsOf, max) {
  const rows = [...groups.values()].filter((g) => g.key !== null)
    .sort((a, b) => accountsOf(b) - accountsOf(a) || b.visitors - a.visitors || (a.key < b.key ? -1 : 1));
  const none = groups.get(null);
  return none ? [...rows.slice(0, max - 1), none] : rows.slice(0, max);
}

/** 5.2 GET /funnel/breakdown */
async function breakdown({ range, previous, filters, by }) {
  const dim = DIMENSIONS[by];
  const [visitors, accounts, about] = await Promise.all([
    dim.visitors === false ? null : visitorsOf(range, filters, dim.fields), rowsOf('a', range, filters, dim.fields), meta(),
  ]);
  const groups = grouped(by, visitors, accounts, () => ({ counts: Object.fromEntries(SHOWN.map((s) => [s, 0])) }), (g, r) => {
    const far = reached(r, ACCOUNTS);
    for (const s of SHOWN) if (far >= at[s]) g.counts[s] += 1;
  });
  return {
    range: asJson(range), previous: asJson(previous), meta: about, filters, by, total: groups.size,
    rows: inOrder(groups, (g) => g.counts.account, 50).map((g) => ({
      key: g.key, label: labelFor(by, g.key), ...visitorFields(g, visitors), counts: g.counts, paidShare: share(g.counts.paid, g.counts.account),
    })),
  };
}

/** 5.3 GET /funnel/cohorts */
async function cohorts({ weeks, filters }) {
  const now = Date.now();
  const thisWeek = weekOf(dayOf(now));
  const mondays = Array.from({ length: weeks }, (_, i) => addDays(thisWeek, -7 * (weeks - 1 - i)));
  const [accounts, about] = await Promise.all([rowsOf('a', { from: dayStart(mondays[0]), to: new Date(now) }, filters), meta()]);
  const byWeek = new Map(mondays.map((m) => [m, []]));
  for (const r of accounts) byWeek.get(weekOf(dayOf(r.s4)))?.push(r);
  return {
    meta: about, filters, weeks,
    rows: mondays.map((week) => {
      const steps = tally(byWeek.get(week), ACCOUNTS, now);
      return {
        week,
        counts: Object.fromEntries(SHOWN.map((s) => [s, steps[at[s]].count])),
        running: Object.fromEntries(SHOWN.slice(1).map((s) => [s, steps[at[s]].running > 0])),
      };
    }),
  };
}

/** 'amber@example.com' to 'a***@example.com'. */
function masked(email) {
  const [name, host] = String(email || '').split('@');
  return host ? `${name.slice(0, 1)}***@${host}` : '***';
}

/** 5.4 GET /funnel/stuck */
async function stuck({ range, filters, step, state, page, limit: size }) {
  const now = Date.now();
  const j = at[step];
  const [accounts, about] = await Promise.all([rowsOf('a', range, filters, ['u', 'la', 'pl', 'ch', 'ff']), meta()]);
  const list = accounts.filter((r) => reached(r, ACCOUNTS) === j - 1)
    .map((r) => ({ ...r, state: stateAt(r, ACCOUNTS, j, now) }))
    .filter((r) => state === 'all' || r.state === state)
    .sort((a, b) => b.s4 - a.s4 || (String(a.u) < String(b.u) ? -1 : 1));
  const shown = list.slice((page - 1) * size, page * size);
  const users = new Map((await User.find({ _id: { $in: shown.map((r) => r.u) } }).select('userId email').lean()).map((u) => [String(u._id), u]));
  const lastStep = (r) => { for (let i = j - 1; i >= 0; i--) if (r[ACCOUNTS[i][1]]) return r[ACCOUNTS[i][1]]; return r.s4; };
  return {
    range: asJson(range), meta: about, filters, step, after: ACCOUNTS[j - 1][0], state, page, limit: size,
    total: list.length, pages: Math.ceil(list.length / size),
    rows: shown.filter((r) => users.has(String(r.u))).map((r) => ({
      account: users.get(String(r.u)).userId,
      email: masked(users.get(String(r.u)).email),
      createdAt: r.s4.toISOString(),
      reachedAt: lastStep(r).toISOString(),
      lastActiveDay: r.la || null,
      plan: r.pl || 'free',
      channel: r.ch || null,
      firstFeature: r.ff || null,
      state: r.state,
    })),
  };
}

module.exports = {
  funnel, breakdown, cohorts, stuck, rowsOf, visitorsOf, grouped, visitorFields, inOrder, labelFor, reached, tally, masked,
  DIMENSIONS, BREAKDOWNS, STUCK, ACCOUNTS, VISITORS, at,
};
