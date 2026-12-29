'use strict';

/**
 * How much one address may tell us in a day. POST /api/track is open to the
 * world, and the limit of 120 requests a minute alone would still let one
 * computer use up the raw rows of the day for everybody, or make up thousands
 * of visitors that stay for 13 months.
 *
 * In the memory of this process only, and gone at midnight UTC. The address is
 * not kept: the key is a hash with a salt that is new at every start.
 */
const crypto = require('crypto');
const { visitorKey, networkKey } = require('../../utils/visitorKey');
const { dayOf } = require('./dates');

const MAX_EVENTS = 50000;
const MAX_VISITORS = 1000; // a whole university behind one address stays under this
const MAX_HELD = 100000; // addresses and visitors in memory; past that only the limit for everybody counts

const salt = crypto.randomBytes(16);
let day = '';
let addresses = new Map(); // key -> { events, visitors }
let seen = new Set(); // visitors of today, without the address they came from
let said = false;

/** One IPv6 customer can own a whole /48, so that is one address. */
function keyOf(ip) {
  const visitor = visitorKey(ip);
  return crypto.createHash('sha256').update(salt).update(networkKey(visitor) || visitor).digest('base64url').slice(0, 16);
}

function startDay(now) {
  const today = dayOf(now);
  if (day === today) return;
  day = today;
  addresses = new Map();
  seen = new Set();
  said = false;
}

function used(ip) {
  const key = keyOf(ip);
  let a = addresses.get(key);
  if (!a) {
    a = { events: 0, visitors: 0 };
    if (addresses.size < MAX_HELD) addresses.set(key, a);
  }
  return a;
}

/**
 * @param {string} ip       req.ip
 * @param {string} visitor  visitor id
 * @param {number} events   how many events the batch has
 * @returns {boolean} false when this address has had its share of today
 */
function take(ip, visitor, events, now = Date.now()) {
  startDay(now);
  const a = used(ip);
  const news = !seen.has(visitor) && seen.size < MAX_HELD;
  if (a.events + events > MAX_EVENTS || (news && a.visitors >= MAX_VISITORS)) {
    // Without the address.
    if (!said) console.warn('[insights] one address has reached its limit of page views and clicks for today. When this comes every day, all visitors may share one address here: check TRUST_PROXY_HOPS');
    said = true;
    return false;
  }
  a.events += events;
  if (news) {
    a.visitors += 1;
    seen.add(visitor);
  }
  return true;
}

/** Test seams. */
function _set(ip, values) { startDay(Date.now()); Object.assign(used(ip), values); }
const _keys = () => [...addresses.keys()];
function _reset() { day = ''; startDay(Date.now()); }

module.exports = { take, MAX_EVENTS, MAX_VISITORS, _set, _keys, _reset };
