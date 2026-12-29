'use strict';

/**
 * Dates of the Client Dashboard and the reports' `deep` block. Pure.
 *
 * A viewer picks a range once; each source has its own last full day (Search
 * Console about 3 days ago, Analytics yesterday, AI Tracker yesterday or the
 * day of a scan of today), so every source gets its own window from the same
 * request:
 *  - rolling presets (7d, 28d, 90d, 6m, 12m) keep their length and end on the
 *    source's last day. "Last 7 days" is 7 days of clicks, the same number as
 *    on the Sites page, never 4;
 *  - calendar ranges (this month, last month, free dates) keep their dates and
 *    are cut at the source's last day (note range_cut).
 *
 * Comparison:
 *  - previous: whole months against the same number of whole months before
 *    (as the monthly report), a month in progress against the same days of the
 *    month before, everything else against the same number of days just before;
 *  - year: the same dates one year before;
 *  - none, or a window the source no longer keeps: null.
 *
 * Days are 'YYYY-MM-DD' text everywhere. Start and end are both included.
 */

const { CATALOG } = require('./catalog');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAYS = CATALOG.limits.rangeDays;
const COMPARES = Object.keys(CATALOG.compares);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
// Weeks from 100 days, months from 370 days: about 14 to 52 points.
const WEEK_FROM_DAYS = 100;
const MONTH_FROM_DAYS = 370;

function rangeError(message) {
  return Object.assign(new Error(message), { code: 'DASH_BAD_RANGE', status: 400 });
}

const toMs = (day) => Date.parse(`${day}T00:00:00Z`);
const fromMs = (ms) => new Date(ms).toISOString().slice(0, 10);

/** A real calendar day ('2026-02-30' is not one). */
function isDay(value) {
  if (typeof value !== 'string' || !DAY_RE.test(value)) return false;
  const ms = toMs(value);
  return Number.isFinite(ms) && fromMs(ms) === value;
}

const addDays = (day, n) => fromMs(toMs(day) + n * DAY_MS);
/** Days from `start` to `end`, both included. */
const daysIn = (start, end) => Math.round((toMs(end) - toMs(start)) / DAY_MS) + 1;
const minDay = (a, b) => (a < b ? a : b);
const maxDay = (a, b) => (a > b ? a : b);

/** Today in UTC. */
const utcDay = (now = new Date()) => new Date(now).toISOString().slice(0, 10);

function listDays(start, end) {
  const out = [];
  for (let t = toMs(start); t <= toMs(end); t += DAY_MS) out.push(fromMs(t));
  return out;
}

const monthOf = (day) => day.slice(0, 7);
const monthStart = (month) => `${month}-01`;

function monthEnd(month) {
  const [y, m] = month.split('-').map(Number);
  return fromMs(Date.UTC(y, m, 0));
}

/** 'YYYY-MM' moved by n months. */
function shiftMonth(month, n) {
  const [y, m] = month.split('-').map(Number);
  return fromMs(Date.UTC(y, m - 1 + n, 1)).slice(0, 7);
}

/** The same day of the month n months away (31 becomes the month's last day). */
function shiftDayByMonths(day, n) {
  const month = shiftMonth(monthOf(day), n);
  return minDay(`${month}-${day.slice(8)}`, monthEnd(month));
}

const monthsIn = (start, end) => {
  const [y1, m1] = start.split('-').map(Number);
  const [y2, m2] = end.split('-').map(Number);
  return (y2 - y1) * 12 + (m2 - m1) + 1;
};

/**
 * A request from the outside as { preset, days, start, end, wholeMonths }.
 * `days` is set for rolling presets only. start / end are the calendar dates
 * asked for, before any source cut them. Throws DASH_BAD_RANGE.
 */
function parseRange(range, now = new Date()) {
  const today = utcDay(now);
  const r = range && typeof range === 'object' ? range : {};
  if (r.preset !== undefined) {
    const def = Object.prototype.hasOwnProperty.call(CATALOG.presets, r.preset) ? CATALOG.presets[r.preset] : null;
    if (!def) throw rangeError('Unknown date range.');
    if (def.days) {
      return { preset: r.preset, days: def.days, start: addDays(today, -(def.days - 1)), end: today, wholeMonths: false, today };
    }
    const month = shiftMonth(monthOf(today), r.preset === 'last_month' ? -1 : 0);
    return { preset: r.preset, days: null, start: monthStart(month), end: monthEnd(month), wholeMonths: true, today };
  }
  if (r.month !== undefined) {
    if (typeof r.month !== 'string' || !MONTH_RE.test(r.month)) throw rangeError('Unknown month.');
    if (monthStart(r.month) > today) throw rangeError('This month has not started yet.');
    return { preset: null, days: null, start: monthStart(r.month), end: monthEnd(r.month), wholeMonths: true, today };
  }
  if (!isDay(r.start) || !isDay(r.end)) throw rangeError('Send a preset, or a start and an end day.');
  if (r.start > r.end) throw rangeError('The start day is after the end day.');
  if (r.start > today) throw rangeError('The start day is in the future.');
  if (daysIn(r.start, r.end) > MAX_DAYS) throw rangeError(`A range can have at most ${MAX_DAYS} days.`);
  return {
    preset: null, days: null, start: r.start, end: r.end,
    wholeMonths: r.start === monthStart(monthOf(r.start)) && r.end === monthEnd(monthOf(r.end)),
    today,
  };
}

function parseCompare(compare) {
  if (compare === undefined || compare === null) return 'previous';
  if (!COMPARES.includes(compare)) throw rangeError('Unknown comparison.');
  return compare;
}

/**
 * The window of one source for a parsed request, or null when the source has
 * no day of it yet (the 1st of a month in Search Console) or no longer.
 *   lastDay    the source's last full day
 *   oldestDay  the first day the source still keeps (optional)
 * -> { start, end, cut } (cut: days asked for, today included, are missing)
 */
function windowFor(request, { lastDay, oldestDay = null }) {
  let start;
  let end;
  if (request.days) {
    end = lastDay;
    start = addDays(end, -(request.days - 1));
  } else {
    start = request.start;
    end = minDay(request.end, lastDay);
  }
  // The rest of a month that is not over yet is not missing data.
  const asked = { start, end: request.days ? end : minDay(request.end, request.today) };
  if (oldestDay) start = maxDay(start, oldestDay);
  if (start > end) return null;
  return { start, end, cut: start !== asked.start || end !== asked.end };
}

/** The comparison window of a source window, or null (see the file head). */
function previousFor(request, window, compare, { oldestDay = null } = {}) {
  if (!window || compare === 'none') return null;
  let start;
  let end;
  if (compare === 'year') {
    start = shiftDayByMonths(window.start, -12);
    end = window.end === monthEnd(monthOf(window.end)) && request.wholeMonths
      ? monthEnd(shiftMonth(monthOf(window.end), -12))
      : shiftDayByMonths(window.end, -12);
  } else if (request.wholeMonths && window.start === request.start) {
    const n = monthsIn(request.start, request.end);
    start = shiftDayByMonths(window.start, -n);
    end = window.end === request.end ? monthEnd(shiftMonth(monthOf(window.end), -n)) : shiftDayByMonths(window.end, -n);
  } else {
    end = addDays(window.start, -1);
    start = addDays(end, -(daysIn(window.start, window.end) - 1));
  }
  if (oldestDay && start < oldestDay) return null;
  return { start, end };
}

function bucketSize(window) {
  const days = daysIn(window.start, window.end);
  return days >= MONTH_FROM_DAYS ? 'month' : days >= WEEK_FROM_DAYS ? 'week' : 'day';
}

/**
 * The points of a time chart: [{ date, start, end, full }], `date` = the first
 * day of the point.
 *  - weeks are 7 day blocks counted back from the last day, so the newest
 *    point is whole. Days before the first whole block are not drawn: a week of
 *    2 days would read as a drop;
 *  - months are calendar months. A first month that starts late is not drawn;
 *    the running month is (full: false).
 */
function bucketsFor(window, size = bucketSize(window)) {
  if (size === 'day') return listDays(window.start, window.end).map((d) => ({ date: d, start: d, end: d, full: true }));
  const out = [];
  if (size === 'week') {
    for (let end = window.end; addDays(end, -6) >= window.start; end = addDays(end, -7)) {
      const start = addDays(end, -6);
      out.unshift({ date: start, start, end, full: true });
    }
    return out;
  }
  for (let month = monthOf(window.start); month <= monthOf(window.end); month = shiftMonth(month, 1)) {
    const start = maxDay(monthStart(month), window.start);
    const end = minDay(monthEnd(month), window.end);
    if (start !== monthStart(month) && month !== monthOf(window.end)) continue;
    out.push({ date: start, start, end, full: start === monthStart(month) && end === monthEnd(month) });
  }
  return out;
}

/**
 * The comparison days of each point, by position: [{ start, end } | null].
 * Never stretched: a point without a partner is null.
 */
function previousBuckets(buckets, window, previous, size) {
  if (!previous) return null;
  const last = buckets.length - 1;
  // Months line up only when both windows end on the same day of a month.
  if (size === 'month' && previous.end !== shiftDayByMonths(window.end, monthsIn(window.end, previous.end) - 1)
    && !(window.end === monthEnd(monthOf(window.end)) && previous.end === monthEnd(monthOf(previous.end)))) return null;
  return buckets.map((b, i) => {
    if (size === 'day') {
      const day = addDays(previous.start, i);
      return day <= previous.end ? { start: day, end: day } : null;
    }
    if (size === 'week') {
      const end = addDays(previous.end, -7 * (last - i));
      const start = addDays(end, -6);
      return start >= previous.start ? { start, end } : null;
    }
    // Months: the month at the same place, counted from the newest.
    const month = shiftMonth(monthOf(previous.end), -(last - i));
    const start = maxDay(monthStart(month), previous.start);
    const end = minDay(monthEnd(month), previous.end);
    return start <= end && start === monthStart(month) ? { start, end } : null;
  });
}

module.exports = {
  MAX_DAYS,
  isDay,
  addDays,
  daysIn,
  minDay,
  maxDay,
  utcDay,
  listDays,
  monthOf,
  monthStart,
  monthEnd,
  shiftMonth,
  shiftDayByMonths,
  parseRange,
  parseCompare,
  windowFor,
  previousFor,
  bucketSize,
  bucketsFor,
  previousBuckets,
};
