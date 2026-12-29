'use strict';

/** Days of the tracking are UTC days, written as 'YYYY-MM-DD'. */
const DAY = 24 * 60 * 60 * 1000;

const dayOf = (date) => new Date(date).toISOString().slice(0, 10);
const dayStart = (day) => new Date(`${day}T00:00:00.000Z`);
const addDays = (day, n) => dayOf(dayStart(day).getTime() + n * DAY);

/** Every day from `from` to `to`, both included. */
function daysBetween(from, to) {
  const out = [];
  for (let day = from; day <= to; day = addDays(day, 1)) out.push(day);
  return out;
}

/** The Monday of the week this day is in. */
function weekOf(day) {
  const weekday = (dayStart(day).getUTCDay() + 6) % 7;
  return addDays(day, -weekday);
}

/** dayOf(Date.now()), made for the hot path: one string per day, not per request. */
let today = '';
let tomorrowAt = 0;
function todayOf(now) {
  if (now >= tomorrowAt || now < tomorrowAt - DAY) {
    today = dayOf(now);
    tomorrowAt = dayStart(today).getTime() + DAY;
  }
  return today;
}

/** The same day `n` months later (31 January plus 1 month is the end of February). */
function addMonths(date, n) {
  const d = new Date(date);
  const wanted = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(wanted, last));
  return d;
}

module.exports = { DAY, dayOf, dayStart, addDays, daysBetween, weekOf, todayOf, addMonths };
