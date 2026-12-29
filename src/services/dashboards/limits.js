/**
 * What a client link may cost, whoever opens it.
 *
 * Every new question to Google uses limits that the agency and its other
 * clients share. The owner's own dates and pages are a short list and always
 * free. What a visitor picks (country, device) has thousands of combinations,
 * so new ones are counted per link and per organization. Over the limit the
 * page shows what is kept, or says that the number comes later.
 */

const crypto = require('crypto');
const DashboardCounter = require('../../models/DashboardCounter');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
// One page is up to about 15 questions, and each is asked once in some hours.
const LINK_PER_MINUTE = 90;
const LINK_PER_HOUR = 400;
const ORG_PER_HOUR = 2400;

const slotEnd = (windowMs, now) => (Math.floor(now / windowMs) + 1) * windowMs;

/** Adds `by` to the counter of this time slot: { n, left } (left: ms until it starts again). */
async function add(parts, windowMs, { by = 1, now = Date.now() } = {}) {
  const end = slotEnd(windowMs, now);
  const _id = crypto.createHash('sha256').update(JSON.stringify([...parts.map(String), windowMs, end])).digest('hex');
  const write = () => DashboardCounter.findOneAndUpdate(
    { _id }, { $inc: { n: by }, $setOnInsert: { expiresAt: new Date(end) } }, { upsert: true, new: true },
  ).lean();
  let row;
  try {
    row = await write();
  } catch (err) {
    if (err.code !== 11000) throw err; // two first ones at once
    row = await write();
  }
  return { n: row.n, left: end - now };
}

/** true, or the seconds until this link may ask something new again. */
async function mayAsk(linkId, orgId) {
  try {
    // One after the other: a question that is refused does not use up the next counter.
    for (const [parts, windowMs, max] of [
      [['ask', 'link', linkId], MINUTE, LINK_PER_MINUTE], [['ask', 'link', linkId], HOUR, LINK_PER_HOUR], [['ask', 'org', orgId], HOUR, ORG_PER_HOUR],
    ]) {
      const { n, left } = await add(parts, windowMs); // eslint-disable-line no-await-in-loop
      if (n > max) return Math.ceil(left / 1000);
    }
    return true;
  } catch (err) {
    console.warn('[dashboards] questions of a link not counted:', err.message);
    return true;
  }
}

/** The gate of dashboardData/cache.js for a view that a visitor of a link picked. */
const gateFor = (linkId, orgId) => ({ key: String(linkId), ask: () => mayAsk(linkId, orgId) });

module.exports = { add, gateFor, LINK_PER_MINUTE, LINK_PER_HOUR, ORG_PER_HOUR };
