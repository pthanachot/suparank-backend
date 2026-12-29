/**
 * When the e-mail of a dashboard goes out, and for which period. Pure, all in
 * UTC (the screen shows the time of the person who looks).
 *
 *   month   on `day` (4 to 28) for the last full calendar month: '2026-12'
 *   week    on `weekday` for the last 7 days: '2026-W53', the ISO week of the
 *           send time, so there is one e-mail in a week whatever day is chosen
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// After downtime a missed e-mail is still sent for this long.
const CATCH_UP_MS = 3 * DAY_MS;

const DEFAULTS = Object.freeze({ on: false, every: 'month', day: 5, weekday: 1, hourUtc: 13 });
const DAY_MIN = 4;
const DAY_MAX = 28;
const TIMING_KEYS = ['every', 'day', 'weekday', 'hourUtc'];

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const two = (n) => String(n).padStart(2, '0');
const monthKey = (ms) => new Date(ms).toISOString().slice(0, 7);

/** '2027-01-01' -> '2026-W53': the week belongs to the year of its Thursday. */
function weekKey(ms) {
  const d = new Date(ms);
  const thursday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const year = new Date(thursday).getUTCFullYear();
  return `${year}-W${two(Math.floor((thursday - Date.UTC(year, 0, 1)) / DAY_MS / 7) + 1)}`;
}

/** The send time `n` periods after the one of the current month or week. */
function slot(schedule, now, n) {
  const d = new Date(now);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  if (schedule.every === 'week') {
    const monday = d.getUTCDate() - ((d.getUTCDay() + 6) % 7);
    const sendAt = Date.UTC(y, m, monday + ((schedule.weekday + 6) % 7) + 7 * n, schedule.hourUtc);
    return { period: weekKey(sendAt), sendAt: new Date(sendAt) };
  }
  return { period: monthKey(Date.UTC(y, m + n - 1, 1)), sendAt: new Date(Date.UTC(y, m + n, schedule.day, schedule.hourUtc)) };
}

/** The newest send time that has come: { period, sendAt }. */
function lastSlot(schedule, now) {
  const here = slot(schedule, now, 0);
  return here.sendAt <= now ? here : slot(schedule, now, -1);
}

/** What is due: { period, sendAt, late }, or null when it is off or its time was before it was turned on. */
function dueSlot(schedule, now) {
  if (!schedule.on || !schedule.activeFrom) return null;
  const last = lastSlot(schedule, now);
  if (last.sendAt < new Date(schedule.activeFrom)) return null;
  return { ...last, late: isTooLate(last.sendAt, now) };
}

/** The next send time after now for a period that has no e-mail yet (`done`: a Set of periods). */
function nextSlot(schedule, now, done = new Set()) {
  if (!schedule.on) return null;
  for (let n = 0; n <= 3; n += 1) {
    const s = slot(schedule, now, n);
    if (s.sendAt > now && !done.has(s.period)) return s;
  }
  return null;
}

const isTooLate = (sendAt, now) => now.getTime() - new Date(sendAt).getTime() > CATCH_UP_MS;

/** The dates of the numbers, as the data service and the client link write them. */
const rangeOf = (every, period) => (every === 'week' ? { preset: '7d' } : { month: period });
const rangeParam = (every, period) => (every === 'week' ? '7d' : period);

/** The period the "test" and the preview show: what would go out now. */
const samplePeriod = (every, now) => (every === 'week' ? weekKey(now.getTime()) : slot({ ...DEFAULTS, every }, now, 0).period);

/** 'December 2026', or 'Week of Dec 28, 2026' (its Monday) for the list of what was sent. */
function periodLabel(period) {
  const month = /^(\d{4})-(\d{2})$/.exec(period);
  if (month) return `${MONTHS[Number(month[2]) - 1]} ${month[1]}`;
  const week = /^(\d{4})-W(\d{2})$/.exec(period);
  if (!week) return period;
  const jan4 = new Date(Date.UTC(Number(week[1]), 0, 4));
  const monday = new Date(jan4.getTime() - (((jan4.getUTCDay() + 6) % 7) - 7 * (Number(week[2]) - 1)) * DAY_MS);
  return `Week of ${MONTHS[monday.getUTCMonth()].slice(0, 3)} ${monday.getUTCDate()}, ${monday.getUTCFullYear()}`;
}

const wholeIn = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/** The timing fields of a request, checked. Null when one is wrong. */
function readTiming(body, base = DEFAULTS) {
  const out = Object.fromEntries(TIMING_KEYS.map((k) => [k, body[k] === undefined ? base[k] : body[k]]));
  const ok = ['month', 'week'].includes(out.every) && wholeIn(out.day, DAY_MIN, DAY_MAX) && wholeIn(out.weekday, 0, 6) && wholeIn(out.hourUtc, 0, 23);
  return ok ? out : null;
}

/** Did a change move the send time that is in use? The day of the month does not matter for a weekly e-mail. */
function movesTime(before, after) {
  const keys = after.every === 'week' ? ['every', 'weekday', 'hourUtc'] : ['every', 'day', 'hourUtc'];
  return keys.some((k) => before[k] !== after[k]);
}

module.exports = {
  HOUR_MS,
  DAY_MS,
  CATCH_UP_MS,
  DAY_MIN,
  DAY_MAX,
  DEFAULTS,
  TIMING_KEYS,
  weekKey,
  dueSlot,
  nextSlot,
  isTooLate,
  rangeOf,
  rangeParam,
  samplePeriod,
  periodLabel,
  readTiming,
  movesTime,
};
