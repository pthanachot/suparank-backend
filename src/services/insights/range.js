'use strict';

/** The time range of an admin page: whole UTC days, and the same number of days just before. */
const { resolveRange } = require('../usageAnalyticsService');
const { DAY, dayOf, dayStart, addDays, daysBetween, weekOf } = require('./dates');

const MAX_DAYS = 366;
const WEEKS_OVER_DAYS = 92; // a longer range is drawn per week

function period(first, last) {
  return { first, last, from: dayStart(first), to: new Date(dayStart(last).getTime() + DAY - 1), days: daysBetween(first, last).length };
}

/**
 * @param {{ days?, from?, to? }} query  as analyticsRange.js in the admin area sends it
 * @throws {RangeError} with a sentence for the reader
 */
function readRange({ days, from, to } = {}, now = new Date()) {
  for (const v of [days, from, to]) if (v !== undefined && typeof v !== 'string' && typeof v !== 'number') throw new RangeError('days, from and to must each be given once');
  const asked = resolveRange({ days, from, to, source: 'rollup', now });
  const last = dayOf(from === undefined ? now : asked.to);
  const first = from === undefined ? addDays(last, 1 - asked.days) : dayOf(asked.from);
  const range = period(first, last);
  if (range.days > MAX_DAYS) throw new RangeError(`a range can be at most ${MAX_DAYS} days`);
  return { range, previous: period(addDays(first, -range.days), addDays(first, -1)) };
}

const asJson = ({ from, to, days }) => ({ from: from.toISOString(), to: to.toISOString(), days });

/** Points of a line: one per day, or one per week in a long range. */
function pointsOf(range) {
  const every = range.days > WEEKS_OVER_DAYS ? 'week' : 'day';
  const days = daysBetween(range.first, range.last);
  const slots = every === 'day' ? days : [...new Set(days.map(weekOf))];
  const at = new Map(slots.map((s, i) => [s, i]));
  return { every, size: slots.length, indexOf: (day) => at.get(every === 'day' ? day : weekOf(day)) };
}

module.exports = { readRange, asJson, pointsOf, MAX_DAYS };
