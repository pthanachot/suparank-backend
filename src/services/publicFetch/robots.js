'use strict';

/**
 * robots.txt for the free tools (RFC 9309), on top of the parser and the
 * linear pattern matcher that AI Visits already uses (aiVisits/access).
 *
 *   botRules(text, status)      one BotRule per known bot, for the home page
 *   decide(groups, token, path) which rule decides one path
 *   assertAllowed(url, signal)  throws ROBOTS for a page our crawler must skip
 *
 * A bot follows the groups that name its token exactly (all of them together
 * when a file repeats the token), else the "*" groups. The longest matching
 * rule wins and Allow wins a tie. A 4xx answer allows everything. A 5xx answer
 * or no answer blocks everything.
 */
const { parseRobots, patternMatches } = require('../aiVisits/access');
const { fetchUrl } = require('./fetcher');
const { PublicFetchError, TEXT } = require('./errors');

const MAX_ROBOTS_BYTES = 500 * 1024; // Google reads the first 500 KiB
const CACHE_MS = 10 * 60 * 1000;
const CACHE_MS_FAILED = 60 * 1000;
const CACHE_MAX = 500;
const OUR_TOKEN = 'suparankbot';

const BOT_TOKENS = Object.freeze([
  'googlebot', 'google-extended', 'bingbot', 'gptbot', 'oai-searchbot', 'chatgpt-user', 'claudebot', 'claude-searchbot', 'claude-user',
  'perplexitybot', 'perplexity-user', 'applebot', 'applebot-extended', 'ccbot', 'bytespider', 'meta-externalagent', 'amazonbot', OUR_TOKEN,
]);

/** Apple documents it: with no Applebot group, Applebot follows the Googlebot one. */
const FALLBACK_TOKENS = Object.freeze({ applebot: ['googlebot'] });

/** One spelling per path: %7e and ~ are the same, %C3%A9 and %c3%a9 and é too. */
function normalizePath(path) {
  return String(path)
    .replace(/[^\x00-\x7F]+/g, (s) => { try { return encodeURIComponent(s); } catch { return s; } }) // eslint-disable-line no-control-regex
    .replace(/%([0-9a-f]{2})/gi, (m, hex) => {
      const c = String.fromCharCode(parseInt(hex, 16));
      return /[A-Za-z0-9\-._~]/.test(c) ? c : m.toUpperCase();
    });
}

/** A rule's path in that spelling. "*" and a "$" at the end are the wildcards, any other "$" is a letter. */
const patternOf = (rule) => normalizePath(rule.path).replace(/\$(?!$)/g, '%24');

function groupsFor(groups, token) {
  for (const t of [token, ...(FALLBACK_TOKENS[token] || [])]) {
    const own = groups.filter((g) => g.agents.includes(t));
    if (own.length) return { group: t, rules: own.flatMap((g) => g.rules) };
  }
  const any = groups.filter((g) => g.agents.includes('*'));
  return any.length ? { group: '*', rules: any.flatMap((g) => g.rules) } : { group: null, rules: [] };
}

function decideRules(rules, path) {
  // A real * or $ in the address is what %2A and %24 in a rule mean (RFC 9309 2.2.3).
  const target = normalizePath(path).replace(/\*/g, '%2A').replace(/\$/g, '%24');
  let best = null;
  for (const r of rules) {
    if (!r.path) continue; // "Disallow:" with nothing after it changes nothing
    const pattern = patternOf(r);
    if (best && (pattern.length < best.len || (pattern.length === best.len && (best.allow || !r.allow)))) continue;
    if (patternMatches(pattern, target)) best = { len: pattern.length, allow: r.allow, text: `${r.allow ? 'Allow' : 'Disallow'}: ${r.path}` };
  }
  return best;
}

/** @returns {{ allowed: boolean, group: string|null, rule: string|null }} */
function decide(groups, token, path) {
  const { group, rules } = groupsFor(groups, token);
  const best = decideRules(rules, path);
  return { allowed: best ? best.allow : true, group, rule: best ? best.text.slice(0, 300) : null };
}

/** Is robots.txt with this answer a rule file, "no rules", or "stay away"? 0 = nothing answered. */
function robotsState(status) {
  if (status >= 200 && status < 300) return 'rules';
  if (status >= 300 && status < 500 && status !== 429) return 'open'; // Google: 429 counts as a server error
  return 'closed';
}

/** Does a Disallow close at least one path? Not one without a slash in front, and not one with its own twin among the Allow lines. */
function closesSomething(rules) {
  const opened = new Set(rules.filter((r) => r.allow).map(patternOf));
  return rules.some((r) => !r.allow && /^[/*]/.test(r.path) && !opened.has(patternOf(r)));
}

function botRules(text, status) {
  const state = robotsState(status);
  const groups = state === 'rules' ? parseRobots(text) : [];
  const memo = new Map(); // most bots share the "*" group: read it once
  const out = {};
  for (const token of BOT_TOKENS) {
    if (state === 'closed') { out[token] = { allowed: false, partial: false, group: null, rule: null }; continue; }
    const { group, rules } = groupsFor(groups, token);
    const key = String(group);
    if (!memo.has(key)) {
      const best = decideRules(rules, '/');
      const allowed = best ? best.allow : true;
      memo.set(key, { allowed, partial: allowed && closesSomething(rules), group, rule: best ? best.text.slice(0, 300) : null });
    }
    out[token] = { ...memo.get(key) };
  }
  return out;
}

/** "Sitemap:" lines, absolute, in order, each once. They belong to the file, not to a group. */
function sitemapLines(text, baseUrl) {
  const out = [];
  for (const line of String(text || '').split(/\r\n|\r|\n/)) {
    const m = /^\s*sitemap\s*:\s*(\S+)/i.exec(line);
    if (!m) continue;
    try {
      const u = new URL(m[1], baseUrl);
      u.hash = '';
      if (/^https?:$/.test(u.protocol) && !out.includes(u.href)) out.push(u.href);
    } catch { /* not an address */ }
    if (out.length >= 500) break;
  }
  return out;
}

/** GET <origin>/robots.txt. Never throws. */
async function fetchRobots(origin, { signal = null, timeoutMs = 8000 } = {}) {
  const url = `${origin}/robots.txt`;
  const res = await fetchUrl(url, { accept: 'text/plain,*/*;q=0.8', maxBytes: MAX_ROBOTS_BYTES, maxRedirects: 5, timeoutMs, signal });
  // More than five redirects counts as "no robots.txt" (RFC 9309 2.3.1.2).
  const lost = res.error && res.error.code === 'TOO_MANY_REDIRECTS';
  return {
    url,
    status: res.error && !lost ? 0 : res.status,
    text: !res.error && res.status >= 200 && res.status < 300 ? res.body.toString('utf8').replace(/^\ufeff/, '') : '',
    error: lost ? null : res.error,
  };
}

const cache = new Map(); // origin -> { until, answer: Promise }

function cachedRobots(origin) {
  const now = Date.now();
  const hit = cache.get(origin);
  if (hit && hit.until > now) return hit.answer;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  // Shared by every request that waits for it, so it runs on its own clock.
  const entry = { until: now + CACHE_MS, answer: null };
  entry.answer = fetchRobots(origin).then(({ status, text, error }) => {
    if (error || robotsState(status) === 'closed') entry.until = Date.now() + CACHE_MS_FAILED;
    return { state: robotsState(status), groups: parseRobots(text), error };
  });
  cache.delete(origin);
  cache.set(origin, entry);
  return entry.answer;
}

/** Resolves when our crawler may open `url`, else throws. */
async function assertAllowed(url, signal) {
  if (url.pathname === '/robots.txt') return;
  let onAbort;
  const gaveUp = new Promise((resolve, reject) => {
    onAbort = () => reject(new PublicFetchError('TIMEOUT', TEXT.NOT_STARTED, { notStarted: true }));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  let robots;
  try {
    robots = await Promise.race([cachedRobots(url.origin), gaveUp]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  // The site itself is unreachable: say that, not "blocked by robots.txt".
  if (robots.error && ['DNS', 'PRIVATE', 'REFUSED', 'TLS', 'BAD_URL'].includes(robots.error.code)) {
    throw new PublicFetchError(robots.error.code, robots.error.message);
  }
  if (robots.state === 'closed') throw new PublicFetchError('ROBOTS', TEXT.ROBOTS_DOWN);
  if (!decide(robots.groups, OUR_TOKEN, `${url.pathname}${url.search}`).allowed) throw new PublicFetchError('ROBOTS');
}

module.exports = {
  BOT_TOKENS,
  OUR_TOKEN,
  parseRobots,
  decide,
  botRules,
  sitemapLines,
  fetchRobots,
  assertAllowed,
  _resetCache: () => cache.clear(),
};
