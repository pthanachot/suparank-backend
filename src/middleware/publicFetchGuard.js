/**
 * publicFetchGuard: guard for the free page checks (/pages, /status, /site,
 * /sitemap). They cost no vendor money, so there is no Turnstile and no cache.
 * What they can cost is our bandwidth and somebody else's patience, so:
 *
 *   1. switch     PUBLIC_TOOL_FETCH=off answers 404 TOOL_PAUSED
 *   2. honeypot   and strict validation, before anything is counted
 *   3. in flight  MAX_IN_FLIGHT calls per visitor; one more waits a moment
 *   4. units      per visitor per UTC day, then the global day (atomic)
 *
 * The controller gets req.publicFetch = { input, signal, settle }:
 *   signal          aborts when the visitor leaves
 *   settle(unused)  gives the units of URLs that never left our server back
 *                   and sets X-Tool-Units-Remaining
 */
const net = require('net');
const publicToolsService = require('../services/publicToolsService');
const { PAUSED_BODY, CAPACITY_BODY } = require('./publicToolsGuard');

const MAX_IN_FLIGHT = 3;
const MAX_WAITING = 6;
let waitMs = 5000;

const LIMIT_MESSAGE = "You have used today's free page checks. They reset at midnight UTC.";
const BUSY_MESSAGE = 'Your other checks are still running. Wait a few seconds, then try again.';

/**
 * Who a visitor is for the counters. One IPv6 connection owns a whole /64
 * (18 quintillion addresses), so those count as one visitor.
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

const visitors = new Map(); // key -> { active, waiting: [] }

/** Resolves with a release function, or null when the visitor already has too much running. */
function takeTurn(key, gone) {
  let v = visitors.get(key);
  if (!v) { v = { active: 0, waiting: [] }; visitors.set(key, v); }
  const release = () => {
    const next = v.waiting.shift();
    if (next) { next(); return; }
    v.active -= 1;
    if (v.active <= 0 && visitors.get(key) === v) visitors.delete(key);
  };
  const once = () => { let done = false; return () => { if (!done) { done = true; release(); } }; };
  if (v.active < MAX_IN_FLIGHT) { v.active += 1; return Promise.resolve(once()); }
  if (v.waiting.length >= MAX_WAITING) return Promise.resolve(null);
  return new Promise((resolve) => {
    const settle = (value) => { clearTimeout(timer); gone.removeEventListener('abort', giveUp); resolve(value); };
    const start = () => settle(once()); // takes over the slot of the call that ended
    const giveUp = () => { const i = v.waiting.indexOf(start); if (i >= 0) v.waiting.splice(i, 1); settle(null); };
    const timer = setTimeout(giveUp, waitMs);
    gone.addEventListener('abort', giveUp, { once: true });
    v.waiting.push(start);
  });
}

/**
 * @param {{ read: (body: object) => { error: string } | { input: any, units: number } }} o
 *   read validates the body and says what it costs. No network, no database.
 */
function publicFetchGuard({ read }) {
  return async function fetchGuard(req, res, next) {
    let release = null;
    try {
      if (!publicToolsService.fetchAvailable()) return res.status(404).json({ ...PAUSED_BODY });
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      if (body._hp != null && String(body._hp).length > 0) return res.status(400).json({ error: 'invalid request', code: 'BAD_REQUEST' });
      const asked = read(body);
      if (asked.error) return res.status(400).json({ error: asked.error, code: 'BAD_REQUEST' });

      const gone = new AbortController();
      res.on('close', () => { gone.abort(); if (release) release(); });

      const key = visitorKey(req.ip);
      release = await takeTurn(key, gone.signal);
      if (!release) {
        if (res.destroyed) return undefined;
        return res.set('Retry-After', '5').status(429).json({ error: 'too many checks at once', code: 'FETCH_BUSY', message: BUSY_MESSAGE });
      }
      if (gone.signal.aborted) { release(); return undefined; }

      const spent = await publicToolsService.consumeFetchUnits(key, asked.units);
      res.set('X-Tool-Units-Remaining', String(spent.remaining));
      if (!spent.allowed) {
        if (spent.reason === 'global') return res.status(503).json({ ...CAPACITY_BODY });
        return res.status(429).json({ error: 'daily limit reached', code: 'FETCH_LIMIT', message: LIMIT_MESSAGE });
      }
      req.publicFetch = {
        input: asked.input,
        signal: gone.signal,
        settle: async (unused = 0) => {
          const back = Math.min(asked.units, Math.max(0, unused));
          if (!back) return;
          res.set('X-Tool-Units-Remaining', String(spent.remaining + back));
          await publicToolsService.refundFetchUnits(key, back, spent.day).catch(() => {});
        },
      };
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

publicFetchGuard.visitorKey = visitorKey;
publicFetchGuard.MAX_IN_FLIGHT = MAX_IN_FLIGHT;
publicFetchGuard._setWaitMs = (ms) => { waitMs = ms; };
publicFetchGuard._active = () => visitors.size;

module.exports = publicFetchGuard;
