/**
 * Who a visitor without an account is, for limits and counters.
 */
const net = require('net');

/**
 * One IPv6 connection owns a whole /64 (18 quintillion addresses), so those
 * count as one visitor. IPv4 stays as it is.
 */
function visitorKey(ip) {
  const s = String(ip || 'unknown').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '').split('%')[0].toLowerCase();
  if (net.isIP(s) !== 6) return s;
  const [left, right = ''] = s.split('::');
  const l = left ? left.split(':') : [];
  const r = right ? right.split(':') : [];
  const full = s.includes('::') ? [...l, ...Array(Math.max(0, 8 - l.length - r.length)).fill('0'), ...r] : l;
  return `${full.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(':')}::/64`;
}

/** The /48 around a /64 from visitorKey. One customer can own all 65,536 of its /64s. null for IPv4. */
function networkKey(visitor) {
  const m = /^([0-9a-f]+:[0-9a-f]+:[0-9a-f]+):[0-9a-f]+::\/64$/.exec(visitor);
  return m ? `${m[1]}::/48` : null;
}

module.exports = { visitorKey, networkKey };
