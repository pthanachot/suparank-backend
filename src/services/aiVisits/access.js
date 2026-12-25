/**
 * AI Visits: can AI reach the site? (aiv/SPEC.md section 6, access audit)
 *
 *   fetchPublic(url, opts)     one GET of a public address through the SSRF
 *                              guard: every hop resolved once, checked, and
 *                              connected through a pinned lookup; capped body
 *   parseRobots(text)          RFC 9309 groups
 *   verdictFor(groups, token)  allowed | blocked | partial for the site root
 *   computeAccess(site)        robots.txt + llms.txt, verdict per robots token
 *   getAccess(site, opts)      AccessResponse with the 24 h cache on the site
 *                              (AiVisitSite.access) and a 10 minute compute
 *                              throttle per site (accessCheckedAt)
 *
 * Group selection: the group whose user-agent matches the bot's robots token
 * (case-insensitive, the longest matching value wins; a value matches when the
 * token starts with it, so Applebot-Extended falls back to an Applebot group),
 * else the "*" group, else none. Inside the group the longest matching rule
 * wins and Allow wins a tie. The verdict is for the site root "/": blocked
 * when "/" is disallowed, partial when "/" is allowed but other Disallow
 * rules exist, allowed otherwise. A robots.txt that answers 404, 410 or
 * another plain 4xx allows everything (RFC 9309 2.3.1.3).
 *
 * Unreadable robots.txt: a network error, a timeout, a 5xx, a redirect we
 * cannot follow, or 401/403/429 (usually a firewall or bot protection that
 * stops our check, while real AI bots may get the file). We cannot tell what
 * the file says, so every bot gets the verdict "unknown" (never a guessed
 * allowed or blocked), robots.error says why, and the result is cached for
 * 1 hour instead of 24.
 *
 * Hostile files (C1): rule matching is linear (no regex, star runs
 * collapse), rule values and the number of lines read are capped, and each
 * group is read once per audit, so one robots.txt cannot hold the event loop.
 */

const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');
const AiVisitSite = require('../../models/AiVisitSite');
const { resolveAllowedAddresses, pinnedLookup } = require('../ssrfGuard');
const { AivError } = require('./sites');
const query = require('./query');

// 2: unreadable robots.txt gives "unknown" verdicts (older audits recompute).
const ACCESS_VERSION = 2;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
// An audit that could not read robots.txt is tried again sooner.
const UNREADABLE_TTL_MS = 60 * 60 * 1000;
const COMPUTE_INTERVAL_MS = 10 * 60 * 1000;
// With no audit yet, a claim older than this died with its process (a
// deploy restart mid compute): the next reader may claim again. A compute
// takes at most about 13 s (two parallel 8 s fetches, then the verdicts).
const FIRST_CLAIM_LEASE_MS = 30 * 1000;
// robots.txt limits. Longer Allow/Disallow values have their star runs
// collapsed, then are cut. The line caps sit above anything the 512 KB fetch
// cap lets through (a rule line takes at least 7 bytes, "allow:" and a newline), so a real file is
// always read to the end: AI bot groups are usually appended at the end, and
// dropping them would show a wrong verdict as final (verify round V1-1). The
// whole 512 KB worst case costs about 150 ms; the caps only guard callers
// that pass more text.
const MAX_RULE_PATH = 2048;
const MAX_RULES = 100000;
const MAX_AGENT_LINES = 100000;
// Statuses that usually come from a firewall or bot protection in front of
// the site, not from the file: real AI bots may get a different answer.
const REFUSED_STATUSES = new Set([401, 403, 429]);
const FETCH_TIMEOUT_MS = 8000;
const MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 5;
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Robots tokens that never appear as a request user agent: they only steer
// how crawled content is used (training). Shown as their own rows.
const ROBOTS_ONLY = [
  { id: 'google-extended', name: 'Google-Extended', token: 'Google-Extended', company: 'google', purpose: 'training' },
  { id: 'applebot-extended', name: 'Applebot-Extended', token: 'Applebot-Extended', company: 'apple', purpose: 'training' },
];

const NOTE_BLOCKED_VISITING = 'Blocked but still visiting';
const NOTE_IGNORES = 'Says it may ignore robots.txt';

// ─── safe fetch ───────────────────────────────────────────────────────────

class FetchError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FetchError';
    this.code = code;
  }
}

function headerOf(res, name) {
  const v = res && res.headers ? res.headers[name] : undefined;
  return (Array.isArray(v) ? v.join(', ') : String(v || '')).trim().toLowerCase();
}

function requestOnce(urlStr, addresses, { userAgent, accept, signal, httpRequest }) {
  const url = new URL(urlStr);
  const isHttps = url.protocol === 'https:';
  const request = httpRequest || (isHttps ? https.request : http.request);
  const host = url.hostname.startsWith('[') && url.hostname.endsWith(']') ? url.hostname.slice(1, -1) : url.hostname;
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = request({
        protocol: url.protocol,
        hostname: host,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: {
          'User-Agent': userAgent,
          Accept: accept,
          'Accept-Encoding': 'gzip, deflate, br',
        },
        lookup: pinnedLookup(addresses),
        agent: false,
        signal,
        ...(isHttps && !net.isIP(host) ? { servername: host } : {}),
      }, resolve);
    } catch (err) {
      reject(err);
      return;
    }
    req.on('error', reject);
    req.end();
  });
}

/** The body up to maxBytes (decoded); a longer body is cut, not refused. */
async function readCapped(res, maxBytes) {
  const encoding = headerOf(res, 'content-encoding');
  let stream = res;
  if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(zlib.createGunzip());
  else if (encoding === 'deflate') stream = res.pipe(zlib.createInflate());
  else if (encoding === 'br') stream = res.pipe(zlib.createBrotliDecompress());
  else if (encoding && encoding !== 'identity') {
    res.resume();
    return { text: '', truncated: false };
  }
  if (stream !== res) res.on('error', (err) => stream.destroy(err));
  const chunks = [];
  let total = 0;
  let truncated = false;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (total + buf.length > maxBytes) {
      chunks.push(buf.subarray(0, maxBytes - total));
      total = maxBytes;
      truncated = true;
      break;
    }
    chunks.push(buf);
    total += buf.length;
  }
  if (truncated) res.destroy();
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

/**
 * GET a public address. Every hop (redirects too) is resolved once, every
 * address checked (no private or reserved ranges), and the socket can only
 * connect to those checked addresses.
 * @returns {Promise<{ status: number, body: string, truncated: boolean, contentType: string, url: string }>}
 * @throws {FetchError} code BLOCKED | DNS | TIMEOUT | NETWORK | REDIRECTS
 */
async function defaultFetch(rawUrl, {
  timeoutMs = FETCH_TIMEOUT_MS,
  maxBytes = MAX_BYTES,
  userAgent = BROWSER_UA,
  accept = 'text/plain,text/*;q=0.9,*/*;q=0.8',
  maxRedirects = MAX_REDIRECTS,
  resolver,
  httpRequest,
} = {}) {
  const deadline = AbortSignal.timeout(timeoutMs);
  let current = rawUrl;
  let res;
  try {
    for (let hop = 0; ; hop += 1) {
      let target;
      try {
        target = await resolveAllowedAddresses(current, { resolver });
      } catch (err) {
        if (err && err.code === 'SSRF_BLOCKED') throw new FetchError('BLOCKED', 'This address does not point to a public website.');
        throw new FetchError('DNS', 'We could not find this website. Check the address.');
      }
      if (deadline.aborted) throw new FetchError('TIMEOUT', 'The website did not answer in time.');
      res = await requestOnce(current, target.addresses, { userAgent, accept, signal: deadline, httpRequest });
      const status = res.statusCode || 0;
      const location = status >= 300 && status < 400 ? res.headers.location : null;
      if (!location) break;
      res.resume();
      if (hop >= maxRedirects) throw new FetchError('REDIRECTS', 'The website redirects too many times.');
      try {
        current = new URL(String(location), current).href;
      } catch {
        throw new FetchError('NETWORK', 'The website sent a broken redirect.');
      }
    }
    const body = await readCapped(res, maxBytes);
    return {
      status: res.statusCode || 0,
      body: body.text,
      truncated: body.truncated,
      contentType: headerOf(res, 'content-type'),
      url: current,
    };
  } catch (err) {
    if (res && !res.destroyed) res.destroy();
    if (err instanceof FetchError) throw err;
    if (deadline.aborted) throw new FetchError('TIMEOUT', 'The website did not answer in time.');
    throw new FetchError('NETWORK', 'We could not reach the website.');
  }
}

/**
 * QA rig seam, ignored in production: AI_VISITS_TEST_HOST_MAP is a JSON map
 * { "<host>": "127.0.0.1:<port>" }. A GET to a mapped host goes over plain
 * http to that loopback address with the original Host header, so the rig's
 * fake client site can answer the install check and the robots.txt audit.
 */
function testHostTarget(rawUrl) {
  if (process.env.NODE_ENV === 'production') return null;
  const raw = process.env.AI_VISITS_TEST_HOST_MAP;
  if (!raw) return null;
  let map;
  try {
    map = JSON.parse(raw);
  } catch {
    return null;
  }
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const target = map && typeof map === 'object' ? map[url.hostname] : null;
  if (typeof target !== 'string' || !/^127\.0\.0\.1:\d{1,5}$/.test(target)) return null;
  return { url, target };
}

function mappedFetch({ url, target }, { timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_BYTES, userAgent = BROWSER_UA, accept = 'text/plain,text/*;q=0.9,*/*;q=0.8' } = {}) {
  const [host, port] = target.split(':');
  return new Promise((resolve, reject) => {
    const req = http.request({
      host,
      port: Number(port),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: { Host: url.host, 'User-Agent': userAgent, Accept: accept },
      signal: AbortSignal.timeout(timeoutMs),
    }, (res) => {
      readCapped(res, maxBytes).then((body) => resolve({
        status: res.statusCode || 0,
        body: body.text,
        truncated: body.truncated,
        contentType: headerOf(res, 'content-type'),
        url: url.href,
      }), reject);
    });
    req.on('error', () => reject(new FetchError('NETWORK', 'We could not reach the website.')));
    req.end();
  });
}

let _fetcher = defaultFetch;

/** The fetch every AI Visits outbound GET goes through (test seam: _setFetcher). */
function fetchPublic(url, opts) {
  const mapped = _fetcher === defaultFetch ? testHostTarget(url) : null;
  if (mapped) return mappedFetch(mapped, opts);
  return _fetcher(url, opts);
}

// ─── robots.txt (RFC 9309) ────────────────────────────────────────────────

/**
 * The product token of a user-agent line value. Only its leading letters
 * count, as in Google's parser: "GPTBot/1.0", "GPTBot*" and "GPTBot, CCBot"
 * are all "gptbot". Digits stay, because AI2Bot has one.
 */
function agentToken(value) {
  const v = String(value || '').trim().toLowerCase();
  return /^\*(?:\s|$)/.test(v) ? '*' : /^[a-z0-9_-]*/.exec(v)[0];
}

/**
 * An Allow/Disallow value as stored. A value longer than MAX_RULE_PATH has
 * its star runs collapsed ("**" means "*"), then is cut. What is left after
 * the collapse is at least half literal characters, so a cut value still
 * matches no real path and still counts as a Disallow.
 */
function ruleValue(value) {
  if (value.length <= MAX_RULE_PATH) return value;
  const collapsed = value.replace(/\*+/g, '*');
  return collapsed.length <= MAX_RULE_PATH ? collapsed : collapsed.slice(0, MAX_RULE_PATH);
}

/**
 * Groups of a robots.txt: { agents: [lower case tokens], rules: [{ allow, path }] }.
 * Consecutive user-agent lines share a group; other records (Sitemap,
 * Crawl-delay) do not end a run of user-agent lines; rules before the first
 * user-agent line are ignored. Reading stops after MAX_RULES rule lines or
 * MAX_AGENT_LINES user-agent lines, which a fetched file (512 KB) never reaches.
 */
function parseRobots(text) {
  const groups = [];
  let current = null;
  let inAgents = false;
  let ruleLines = 0;
  let agentLines = 0;
  const lines = String(text || '').replace(/^﻿/, '').split(/\r\n|\r|\n/);
  for (const raw of lines) {
    const hash = raw.indexOf('#');
    const line = (hash >= 0 ? raw.slice(0, hash) : raw).trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const isAgent = key === 'user-agent' || key === 'useragent' || key === 'user agent';
    const isRule = key === 'allow' || key === 'disallow';
    if (!isAgent && !isRule) continue;
    if (ruleLines >= MAX_RULES || agentLines >= MAX_AGENT_LINES) break;
    const value = line.slice(colon + 1).trim();
    if (isAgent) {
      agentLines += 1;
      if (!current || !inAgents) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      const token = agentToken(value);
      if (token) current.agents.push(token);
      inAgents = true;
    } else {
      ruleLines += 1;
      if (current) current.rules.push({ allow: key === 'allow', path: ruleValue(value) });
      inAgents = false;
    }
  }
  return groups;
}

/** The indexes of the groups that apply to `token`, and which kind they are. */
function pickGroups(groups, token) {
  const t = String(token || '').toLowerCase();
  let best = 0;
  for (const g of groups) {
    for (const a of g.agents) {
      if (a !== '*' && a.length > best && t.startsWith(a)) best = a.length;
    }
  }
  const indexes = [];
  if (best > 0) {
    groups.forEach((g, i) => {
      if (g.agents.some((a) => a !== '*' && a.length === best && t.startsWith(a))) indexes.push(i);
    });
    return { rule: 'specific', indexes };
  }
  groups.forEach((g, i) => {
    if (g.agents.includes('*')) indexes.push(i);
  });
  return { rule: indexes.length ? 'wildcard' : 'none', indexes };
}

/** The rules that apply to `token`, and which kind of group they came from. */
function selectGroup(groups, token) {
  const { rule, indexes } = pickGroups(groups, token);
  return { rule, rules: indexes.flatMap((i) => groups[i].rules) };
}

/**
 * Does a robots path pattern match `path`? "*" matches any run of
 * characters, a "$" at the end anchors the end, everything else is literal,
 * and the pattern only has to match the start of the path. No regex: star
 * runs collapse into one, the first literal part must start the path, each
 * later part is taken at its leftmost place after the one before (that is
 * always the best choice when "*" is the only wildcard), and with "$" the
 * last part must end the path. Linear in the pattern and the path, so a
 * hostile pattern cannot backtrack.
 */
function patternMatches(pattern, path) {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).replace(/\*+/g, '*').split('*');
  if (!path.startsWith(parts[0])) return false;
  let pos = parts[0].length;
  const last = parts.length - 1;
  if (last === 0) return !anchored || pos === path.length;
  for (let i = 1; i < last; i += 1) {
    const at = path.indexOf(parts[i], pos);
    if (at < 0) return false;
    pos = at + parts[i].length;
  }
  const tail = parts[last];
  if (!anchored) return path.indexOf(tail, pos) >= 0;
  return path.length - tail.length >= pos && path.endsWith(tail);
}

/** The better of two matches: the longer one, and Allow on a tie. */
function betterMatch(a, b) {
  if (!a) return b;
  if (!b) return a;
  return b.len > a.len || (b.len === a.len && b.allow && !a.allow) ? b : a;
}

/** Is `path` allowed by these rules? Longest match wins; Allow wins a tie; no match allows. */
function isAllowed(rules, path) {
  let best = null;
  for (const r of rules) {
    if (!r.path) continue; // an empty rule has no effect
    if (!patternMatches(r.path, path)) continue;
    best = betterMatch(best, { len: r.path.length, allow: r.allow });
  }
  return best ? best.allow : true;
}

/** One group read for the site root: its best match for "/" and whether it has a Disallow. */
function rootSummary(group) {
  let best = null;
  let narrows = false;
  for (const r of group.rules) {
    if (!r.path) continue;
    if (!r.allow) narrows = true;
    if (patternMatches(r.path, '/')) best = betterMatch(best, { len: r.path.length, allow: r.allow });
  }
  return { best, narrows };
}

/**
 * Verdicts for many tokens at once: { [token]: { verdict, rule } }. Each
 * group is read once, and tokens that select the same groups (most use the
 * "*" group) share one verdict, so the cost does not grow with the tokens.
 */
function verdictsFor(groups, tokens) {
  const summaries = new Map();
  const bySelection = new Map();
  const out = {};
  for (const token of tokens) {
    const { rule, indexes } = pickGroups(groups, token);
    const key = `${rule}:${indexes.join(',')}`;
    let v = bySelection.get(key);
    if (!v) {
      if (rule === 'none') {
        v = { verdict: 'allowed', rule };
      } else {
        let best = null;
        let narrows = false;
        for (const i of indexes) {
          let s = summaries.get(i);
          if (!s) {
            s = rootSummary(groups[i]);
            summaries.set(i, s);
          }
          best = betterMatch(best, s.best);
          narrows = narrows || s.narrows;
        }
        if (best && !best.allow) v = { verdict: 'blocked', rule };
        else v = { verdict: narrows ? 'partial' : 'allowed', rule };
      }
      bySelection.set(key, v);
    }
    out[token] = { ...v };
  }
  return out;
}

/** { verdict: allowed | blocked | partial, rule: specific | wildcard | none } for the site root. */
function verdictFor(groups, token) {
  return verdictsFor(groups, [token])[token];
}

function looksLikeHtml(body, contentType) {
  if (contentType && contentType.includes('text/html')) return true;
  return /^\s*<(!doctype|html|head|body)/i.test(String(body || '').slice(0, 512));
}

// ─── audit ────────────────────────────────────────────────────────────────

/** Every robots token the audit reports: catalog bots (deduped) plus the robots-only rows. */
function auditTokens(view) {
  const tokens = new Map();
  for (const bot of view.bots.values()) {
    if (!bot.robotsToken) continue;
    const key = String(bot.robotsToken).toLowerCase();
    // Stored as Mongo keys (access.verdicts): never a dot or a leading $.
    if (key.includes('.') || key.startsWith('$')) continue;
    if (!tokens.has(key)) tokens.set(key, String(bot.robotsToken));
  }
  for (const r of ROBOTS_ONLY) {
    const key = r.token.toLowerCase();
    if (!tokens.has(key)) tokens.set(key, r.token);
  }
  return tokens;
}

/**
 * Fetch robots.txt and llms.txt of the site and work out a verdict per robots
 * token. Never throws on a network problem: it is reported in robots.error,
 * and an unreadable robots.txt gives every token the verdict "unknown".
 * @returns {Promise<object>} the cached shape stored on AiVisitSite.access
 */
async function computeAccess(site, { now = new Date() } = {}) {
  const view = query.catalogView();
  const base = `https://${site.host}`;
  const robotsUrl = `${base}/robots.txt`;
  const llmsUrl = `${base}/llms.txt`;
  const get = (url) => fetchPublic(url, { timeoutMs: FETCH_TIMEOUT_MS, maxBytes: MAX_BYTES, userAgent: BROWSER_UA })
    .then((res) => ({ res, err: null }), (err) => ({ res: null, err }));
  const [robotsFetch, llmsFetch] = await Promise.all([get(robotsUrl), get(llmsUrl)]);

  const robots = { url: robotsUrl, status: null, found: false, error: null };
  let groups = [];
  let unreadable = false;
  if (robotsFetch.res) {
    const { status, body, contentType } = robotsFetch.res;
    robots.status = status;
    if (status >= 200 && status < 300) {
      if (looksLikeHtml(body, contentType)) {
        // A soft 404: bots get the same page and read it as no rules.
        robots.error = 'robots.txt answered with a web page, not a robots file. AI bots read it as allowing everything.';
      } else {
        robots.found = true;
        groups = parseRobots(body);
      }
    } else if (status >= 500) {
      unreadable = true;
      robots.error = `robots.txt answered with error ${status}. AI bots that follow the rules stop reading the site while it fails.`;
    } else if (REFUSED_STATUSES.has(status)) {
      unreadable = true;
      robots.error = `robots.txt answered with status ${status}. A firewall or bot protection may have blocked our check.`;
    } else if (status >= 300 && status < 400) {
      unreadable = true;
      robots.error = 'robots.txt redirects in a way we could not follow.';
    } else if (status < 400) {
      unreadable = true;
      robots.error = `robots.txt answered with status ${status}, so we could not read it.`;
    }
    // 404, 410 and other 4xx: no robots.txt, everything is allowed.
  } else {
    unreadable = true;
    robots.error = `We could not load robots.txt. ${robotsFetch.err ? robotsFetch.err.message : ''}`.trim();
  }

  const llms = { url: llmsUrl, status: null, found: false };
  if (llmsFetch.res) {
    const { status, body, contentType } = llmsFetch.res;
    llms.status = status;
    llms.found = status >= 200 && status < 300 && String(body || '').trim().length > 0 && !looksLikeHtml(body, contentType);
  }

  const tokens = [...auditTokens(view).keys()];
  let verdicts;
  if (unreadable) {
    verdicts = {};
    for (const key of tokens) verdicts[key] = { verdict: 'unknown', rule: 'none' };
  } else {
    verdicts = verdictsFor(groups, tokens);
  }
  return {
    v: ACCESS_VERSION,
    catalogVersion: view.version,
    checkedAt: now,
    unreadable,
    robots,
    llms,
    verdicts,
  };
}

function isFresh(access, now) {
  if (!access || access.v !== ACCESS_VERSION || !access.checkedAt) return false;
  if (access.catalogVersion !== query.catalogView().version) return false;
  const ttl = access.unreadable ? UNREADABLE_TTL_MS : CACHE_TTL_MS;
  return now.getTime() - new Date(access.checkedAt).getTime() < ttl;
}

function retryAfterSeconds(lastAttempt, now, interval = COMPUTE_INTERVAL_MS) {
  if (!lastAttempt) return 0;
  const wait = new Date(lastAttempt).getTime() + interval - now.getTime();
  return wait > 0 ? Math.ceil(wait / 1000) : 0;
}

/** AccessResponse from a cached audit (null: not computed yet). */
async function toResponse(site, access, { now, stale, canRefresh }) {
  const view = query.catalogView();
  const hits = await query.botHits28d(site, { now });
  const rows = [];
  const byToken = new Map();
  for (const bot of view.bots.values()) {
    if (!bot.robotsToken) continue;
    const key = String(bot.robotsToken).toLowerCase();
    const n = hits.get(bot.id) || 0;
    const existing = byToken.get(key);
    if (existing) {
      existing.hits28d += n;
      existing.ignoresRobots = existing.ignoresRobots || !!bot.ignoresRobots;
      continue;
    }
    const row = {
      id: bot.id,
      name: bot.name,
      company: bot.company || 'other',
      purpose: query.PURPOSES.includes(bot.purpose) ? bot.purpose : 'training',
      token: String(bot.robotsToken),
      hits28d: n,
      ignoresRobots: !!bot.ignoresRobots,
    };
    byToken.set(key, row);
    rows.push(row);
  }
  for (const r of ROBOTS_ONLY) {
    const key = r.token.toLowerCase();
    if (byToken.has(key)) continue;
    const row = { id: r.id, name: r.name, company: r.company, purpose: r.purpose, token: r.token, hits28d: 0, ignoresRobots: false };
    byToken.set(key, row);
    // After the last row of the same company, else at the end.
    let at = -1;
    rows.forEach((x, i) => { if (x.company === r.company) at = i; });
    if (at >= 0) rows.splice(at + 1, 0, row);
    else rows.push(row);
  }
  const verdicts = (access && access.verdicts) || {};
  // A token the stored audit does not know: unknown when robots.txt could
  // not be read, else no rule applied to it.
  const fallback = access && access.unreadable ? { verdict: 'unknown', rule: 'none' } : { verdict: 'allowed', rule: 'none' };
  const bots = access
    ? rows.map((row) => {
      const v = verdicts[row.token.toLowerCase()] || fallback;
      let note = null;
      if (v.verdict === 'blocked' && row.hits28d > 0) note = NOTE_BLOCKED_VISITING;
      else if (row.ignoresRobots) note = NOTE_IGNORES;
      return { ...row, verdict: v.verdict, rule: v.rule, note };
    })
    : [];
  const host = site.host;
  return {
    checkedAt: access && access.checkedAt ? new Date(access.checkedAt).toISOString() : null,
    stale,
    robots: access && access.robots
      ? { url: access.robots.url, status: access.robots.status ?? null, found: !!access.robots.found, error: access.robots.error || null }
      : { url: `https://${host}/robots.txt`, status: null, found: false, error: null },
    llms: access && access.llms
      ? { url: access.llms.url, status: access.llms.status ?? null, found: !!access.llms.found }
      : { url: `https://${host}/llms.txt`, status: null, found: false },
    bots,
    canRefresh,
  };
}

/**
 * GET /:siteId/access (force false) and POST /:siteId/access/refresh (force
 * true). A fresh cache (24 h, 1 h when robots.txt could not be read) is
 * served as is. Otherwise any reader may start a compute, at most once per
 * 10 minutes per site: the claim is an atomic update of accessCheckedAt, so
 * parallel requests compute once. With no audit yet, a claim older than 30 s
 * is free again (its process died). A compute that fails gives its claim
 * back. A refresh inside the wait answers 429 AIV_RATE_LIMITED with
 * retryAfter.
 *
 * A GET that loses the claim gets the audit it has: none yet (checkedAt
 * null, stale false: the UI waits and asks again) or the old one (stale).
 */
async function getAccess(site, { force = false, now = new Date() } = {}) {
  const fresh = isFresh(site.access, now);
  if (fresh && !force) {
    return toResponse(site, site.access, { now, stale: false, canRefresh: retryAfterSeconds(site.accessCheckedAt, now) === 0 });
  }
  const cutoff = new Date(now.getTime() - COMPUTE_INTERVAL_MS);
  const leaseCutoff = new Date(now.getTime() - FIRST_CLAIM_LEASE_MS);
  const claimed = await AiVisitSite.findOneAndUpdate(
    {
      _id: site._id,
      workspaceId: site.workspaceId,
      $or: [
        { accessCheckedAt: null },
        { accessCheckedAt: { $lte: cutoff } },
        { access: null, accessCheckedAt: { $lte: leaseCutoff } },
      ],
    },
    { $set: { accessCheckedAt: now } },
    { new: true },
  ).select('_id').lean();
  if (claimed) {
    let access;
    try {
      access = await computeAccess(site, { now });
      await AiVisitSite.updateOne({ _id: site._id }, { $set: { access, accessCheckedAt: new Date() } });
    } catch (err) {
      // Give the claim back (only if it is still ours), so the next reader
      // can try at once instead of waiting 10 minutes behind a failure.
      await AiVisitSite.updateOne(
        { _id: site._id, accessCheckedAt: now },
        { $set: { accessCheckedAt: site.accessCheckedAt || null } },
      ).catch(() => {});
      throw err;
    }
    return toResponse(site, access, { now, stale: false, canRefresh: false });
  }
  const interval = site.access ? COMPUTE_INTERVAL_MS : FIRST_CLAIM_LEASE_MS;
  const retryAfter = Math.max(1, retryAfterSeconds(site.accessCheckedAt || now, now, interval));
  if (force) {
    const minutes = Math.max(1, Math.ceil(retryAfter / 60));
    throw new AivError(429, 'AIV_RATE_LIMITED', `You can check again in ${minutes} minute${minutes === 1 ? '' : 's'}.`, { retryAfter });
  }
  return toResponse(site, site.access || null, { now, stale: !!site.access, canRefresh: false });
}

module.exports = {
  fetchPublic,
  FetchError,
  parseRobots,
  selectGroup,
  patternMatches,
  isAllowed,
  verdictFor,
  verdictsFor,
  computeAccess,
  getAccess,
  toResponse,
  ROBOTS_ONLY,
  BROWSER_UA,
  CACHE_TTL_MS,
  UNREADABLE_TTL_MS,
  COMPUTE_INTERVAL_MS,
  FIRST_CLAIM_LEASE_MS,
  MAX_RULE_PATH,
  MAX_RULES,
  MAX_AGENT_LINES,
  NOTE_BLOCKED_VISITING,
  NOTE_IGNORES,
  _defaultFetch: defaultFetch,
  _setFetcher: (fn) => { _fetcher = fn || defaultFetch; },
};
