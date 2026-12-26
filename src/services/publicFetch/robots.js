'use strict';

/**
 * robots.txt for the free tools (RFC 9309), on top of the parser and the
 * linear pattern matcher that AI Visits uses too (services/robotsTxt).
 *
 *   botRules(text, status)      one BotRule per known bot, for the home page
 *   decide(groups, token, path) which rule decides one path
 *   readFile(file, origin, o)   the bot rules and the sitemaps of a fetched file
 *   assertAllowed(url, signal)  throws ROBOTS for a page our crawler must skip
 *
 * A bot follows the groups that name its token exactly (all of them together
 * when a file repeats the token), else the "*" groups. The longest matching
 * rule wins and Allow wins a tie. A 4xx answer allows everything. A 5xx answer
 * or no answer blocks everything.
 *
 * A file may be 500 KB, and it comes from a stranger. Only small amounts of
 * work are done on the app's own thread (ON_THIS_THREAD), the rest in a worker.
 */
const { parseRobots, patternMatches } = require('../robotsTxt');
const { fetchUrl, timer } = require('./fetcher');
const { runInWorker } = require('./parserPool');
const { PublicFetchError, TEXT } = require('./errors');

const MAX_ROBOTS_BYTES = 500 * 1024; // Google reads the first 500 KiB
const CACHE_MS = 10 * 60 * 1000;
const CACHE_MS_FAILED = 60 * 1000;
const CACHE_MAX = 500;
const CACHE_MAX_CHARS = 20 * 1024 * 1024; // all cached rules together
const MAX_OUR_RULES = 10_000; // far above any honest file
const FETCH_WAIT_MS = 20_000;
// At most a few milliseconds each. A normal file has 2 KB.
const ON_THIS_THREAD = Object.freeze({ FILE_CHARS: 16 * 1024, RULES_TIMES_PATH: 2_000_000 });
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

/** The groups a bot follows, as they are: two bots with the same ones share one evaluation. */
function groupsFor(groups, token) {
  for (const t of [token, ...(FALLBACK_TOKENS[token] || [])]) {
    const own = groups.filter((g) => g.agents.includes(t));
    if (own.length) return { group: t, own };
  }
  const any = groups.filter((g) => g.agents.includes('*'));
  return { group: any.length ? '*' : null, own: any };
}

/** The rules of these groups with their patterns. "Disallow:" with nothing after it changes nothing. */
const compile = (own) => own.flatMap((g) => g.rules).filter((r) => r.path).map((r) => ({ allow: r.allow, path: r.path, pattern: patternOf(r) }));

/** A real * or $ in the address is what %2A and %24 in a rule mean (RFC 9309 2.2.3). */
const targetOf = (path) => normalizePath(path).replace(/\*/g, '%2A').replace(/\$/g, '%24');

/** The rule that wins for one address, or null. */
function decideRules(rules, target) {
  let best = null;
  for (const r of rules) {
    const len = r.pattern.length;
    if (best && (len < best.pattern.length || (len === best.pattern.length && (best.allow || !r.allow)))) continue;
    if (patternMatches(r.pattern, target)) best = r;
  }
  return best;
}
const ruleText = (r) => (r ? `${r.allow ? 'Allow' : 'Disallow'}: ${r.path}`.slice(0, 300) : null);

/** @returns {{ allowed: boolean, group: string|null, rule: string|null }} */
function decide(groups, token, path) {
  const { group, own } = groupsFor(groups, token);
  const best = decideRules(compile(own), targetOf(path));
  return { allowed: best ? best.allow : true, group, rule: ruleText(best) };
}

/** Is robots.txt with this answer a rule file, "no rules", or "stay away"? 0 = nothing answered. */
function robotsState(status) {
  if (status >= 200 && status < 300) return 'rules';
  if (status >= 300 && status < 500 && status !== 429) return 'open'; // Google: 429 counts as a server error
  return 'closed';
}

/** Does a Disallow close at least one path? Not one without a slash in front, and not one with its own twin among the Allow lines. */
function closesSomething(rules) {
  const opened = new Set(rules.filter((r) => r.allow).map((r) => r.pattern));
  return rules.some((r) => !r.allow && /^[/*]/.test(r.path) && !opened.has(r.pattern));
}

function botRules(text, status) {
  const state = robotsState(status);
  const groups = state === 'rules' ? parseRobots(text) : [];
  const place = new Map(groups.map((g, i) => [g, i]));
  const memo = new Map(); // bots that follow the same groups, by those groups: read them once
  const out = {};
  for (const token of BOT_TOKENS) {
    if (state === 'closed') { out[token] = { allowed: false, partial: false, group: null, rule: null }; continue; }
    const { group, own } = groupsFor(groups, token);
    const key = own.map((g) => place.get(g)).join();
    if (!memo.has(key)) {
      const rules = compile(own);
      const best = decideRules(rules, '/');
      const allowed = best ? best.allow : true;
      memo.set(key, { allowed, partial: allowed && closesSomething(rules), rule: ruleText(best) });
    }
    const { allowed, partial, rule } = memo.get(key);
    out[token] = { allowed, partial, group, rule };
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

const readRules = (text, status, origin) => ({ bots: botRules(text, status), sitemaps: sitemapLines(text, origin) });

/** What /site shows of a fetched robots.txt. Rejects when the file is too much work. */
async function readFile({ text, status }, origin, { signal = null, visitor = '' } = {}) {
  if (text.length <= ON_THIS_THREAD.FILE_CHARS) return readRules(text, status, origin);
  return runInWorker('robotsFile', { text, status, origin }, { signal, visitor, bytes: text.length });
}

/**
 * The rules our own crawler follows, one per line: "+" allows, "-" does not,
 * then the pattern. One plain text, so the cache knows what it costs and holds
 * nothing of the rest of the file.
 */
const ourRules = (text) => compile(groupsFor(parseRobots(text), OUR_TOKEN).own).slice(0, MAX_OUR_RULES).map((r) => (r.allow ? '+' : '-') + r.pattern).join('\n');

/** May our crawler open this path? `rules` is what ourRules gave. */
function allows(rules, path) {
  if (!rules) return true;
  const best = decideRules(rules.split('\n').map((line) => ({ allow: line[0] === '+', pattern: line.slice(1) })), targetOf(path));
  return best ? best.allow : true;
}

/** GET <origin>/robots.txt. Never throws. */
async function fetchRobots(origin, { signal = null, timeoutMs = 8000, visitor = '', budget = null } = {}) {
  const url = `${origin}/robots.txt`;
  const res = await fetchUrl(url, { accept: 'text/plain,*/*;q=0.8', maxBytes: MAX_ROBOTS_BYTES, maxRedirects: 5, timeoutMs, signal, visitor, budget });
  // More than five redirects counts as "no robots.txt" (RFC 9309 2.3.1.2).
  const lost = res.error && res.error.code === 'TOO_MANY_REDIRECTS';
  return {
    url,
    status: res.error && !lost ? 0 : res.status,
    text: !res.error && res.status >= 200 && res.status < 300 ? res.body.toString('utf8').replace(/^\ufeff/, '') : '',
    error: lost ? null : res.error,
  };
}

/** We ran out of time or room, maybe after a first redirect. That says nothing about the site. */
const isOurs = (error) => !!error && (error.notStarted || [TEXT.NOT_STARTED, TEXT.CUT_SHORT, TEXT.ENOUGH_TODAY, TEXT.YOUR_SHARE_TODAY].includes(error.message));

const cache = new Map(); // origin -> { until, answer: Promise, chars }
let cachedChars = 0;

function forget(origin) {
  const entry = cache.get(origin);
  if (!entry) return;
  cachedChars -= entry.chars;
  cache.delete(origin);
}

async function loadRobots(origin, visitor) {
  // Shared by every request that waits for it, so it runs on its own clock.
  const clock = timer(FETCH_WAIT_MS);
  try {
    const { status, text, error } = await fetchRobots(origin, { signal: clock.signal, visitor });
    const state = robotsState(status);
    if (state !== 'rules' || !text) return { state, rules: '', error };
    if (text.length <= ON_THIS_THREAD.FILE_CHARS) return { state, rules: ourRules(text), error };
    return { state, ...(await runInWorker('ourRules', { text }, { signal: clock.signal, visitor, bytes: text.length })), error };
  } catch (error) {
    return { state: 'unread', rules: '', error }; // the worker could not read the file
  } finally {
    clock.stop();
  }
}

function cachedRobots(origin, visitor) {
  const now = Date.now();
  const hit = cache.get(origin);
  if (hit && hit.until > now) return hit.answer;
  forget(origin);
  const entry = { until: now + CACHE_MS, answer: null, chars: origin.length };
  entry.answer = loadRobots(origin, visitor).then((answer) => {
    if (answer.error || answer.state === 'closed') entry.until = Date.now() + CACHE_MS_FAILED;
    if (cache.get(origin) !== entry) return answer;
    // It failed because of us, not because of the site: the next call may try again.
    if (answer.state === 'unread' || isOurs(answer.error)) { forget(origin); return answer; }
    entry.chars += answer.rules.length;
    cachedChars += answer.rules.length;
    while (cachedChars > CACHE_MAX_CHARS) forget(cache.keys().next().value);
    return answer;
  });
  cache.set(origin, entry);
  cachedChars += entry.chars;
  while (cache.size > CACHE_MAX) forget(cache.keys().next().value);
  return entry.answer;
}

/** Resolves when our crawler may open `url`, else throws. */
async function assertAllowed(url, signal, visitor = '') {
  if (url.pathname === '/robots.txt') return;
  let onAbort;
  const gaveUp = new Promise((resolve, reject) => {
    onAbort = () => reject(new PublicFetchError('TIMEOUT', TEXT.NOT_STARTED, { notStarted: true }));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  const path = `${url.pathname}${url.search}`;
  let robots;
  let allowed;
  try {
    robots = await Promise.race([cachedRobots(url.origin, visitor), gaveUp]);
    const { rules } = robots;
    allowed = rules.length * path.length <= ON_THIS_THREAD.RULES_TIMES_PATH
      ? allows(rules, path)
      : (await Promise.race([runInWorker('allows', { rules, path }, { signal, visitor, bytes: rules.length }), gaveUp])).allowed;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  const { error, state } = robots;
  // The site itself is unreachable, or we did not get to it: say that, not "blocked by robots.txt".
  if (error && (state === 'unread' || isOurs(error) || ['DNS', 'PRIVATE', 'REFUSED', 'TLS', 'BAD_URL'].includes(error.code))) {
    throw new PublicFetchError(error.code, error.message, { notStarted: error.notStarted });
  }
  if (state === 'closed') throw new PublicFetchError('ROBOTS', error ? TEXT.ROBOTS_SILENT : TEXT.ROBOTS_DOWN);
  if (!allowed) throw new PublicFetchError('ROBOTS');
}

module.exports = {
  BOT_TOKENS,
  OUR_TOKEN,
  parseRobots,
  decide,
  botRules,
  sitemapLines,
  readRules,
  readFile,
  ourRules,
  allows,
  fetchRobots,
  isOurs,
  assertAllowed,
  CACHE_MAX_CHARS,
  _resetCache: () => { cache.clear(); cachedChars = 0; },
  _cached: () => ({ files: cache.size, chars: cachedChars }),
};
